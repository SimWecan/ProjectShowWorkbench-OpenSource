/**
 * server/app.mjs — 组合根：装配 core、orchestrator 与 HTTP 路由，仅监听 127.0.0.1
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRouter, sendError } from "./core/http.mjs";
import { createSecurity } from "./core/security.mjs";
import { createStreamHub } from "./core/stream-hub.mjs";
import { scrubSecrets } from "./core/protocol.mjs";
import { createOrchestrator } from "./orchestrator/index.mjs";
import { registerApiRoutes } from "./routes/api.mjs";
import { registerLedgerRoutes } from "./routes/ledger.mjs";
import { registerWebRoutes } from "./routes/web.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(__dirname);

export function createApp({
  host = "127.0.0.1",
  port = 7899,
  dataDir = path.join(REPO_ROOT, "data"),
  token,
  dryRunLaunch = false,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir || path.join(REPO_ROOT, "data"));
  const security = createSecurity({ dataDir: resolvedDataDir, token });
  const streamHub = createStreamHub();
  const orchestrator = createOrchestrator({
    dataDir: resolvedDataDir,
    dryRunLaunch,
    onEvent: (name, payload) => streamHub.broadcast(name, payload),
  });
  const router = createRouter();

  registerApiRoutes(router, { orchestrator, streamHub, dryRunLaunch });
  registerLedgerRoutes(router, { orchestrator });
  registerWebRoutes(router, { security, orchestrator });

  const server = http.createServer(async (req, res) => {
    try {
      if (!security.isLoopbackHostHeader(req.headers.host)) {
        return sendError(res, 403, "Forbidden Host header (loopback only)");
      }
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const matched = router.match(req.method || "GET", url.pathname);
      if (!matched) {
        return sendError(res, 404, `Not Found: ${req.method} ${url.pathname}`);
      }
      if (!matched.options?.public && !security.verifyToken(req)) {
        return sendError(res, 401, "Unauthorized: missing or invalid token");
      }
      await matched.handler(req, res, matched.params, url);
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      sendError(res, code, scrubSecrets(err?.message || "Internal Server Error"));
    }
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    const addr = server.address();
    return {
      host: typeof addr === "object" && addr ? addr.address : host,
      port: typeof addr === "object" && addr ? addr.port : port,
      dataDir: resolvedDataDir,
      dryRunLaunch: Boolean(dryRunLaunch),
      token: security.token,
    };
  }

  async function stop() {
    orchestrator.dispose();
    streamHub.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }

  return {
    server,
    orchestrator,
    security,
    dataDir: resolvedDataDir,
    start,
    stop,
  };
}
