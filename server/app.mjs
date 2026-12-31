/**
 * server/app.mjs — 组合根：装配 core、orchestrator 与 HTTP 路由，仅监听 127.0.0.1
 */

import { createPortGuard } from "./core/port-guard.mjs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRouter, sendError } from "./core/http.mjs";
import { createSecurity, isLoopbackAddress, RUNTIME_SERVICE_NAME } from "./core/security.mjs";
import { createStreamHub } from "./core/stream-hub.mjs";
import { scrubSecrets } from "./core/protocol.mjs";
import { PROJECTSHOW_VERSION } from "./core/version.mjs";
import { createOrchestrator } from "./orchestrator/index.mjs";
import { registerAiToolRoutes } from "./routes/ai-tools.mjs";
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
  preferredPort = Number(port) || 7899,
  fallbackReason,
  watchPortConflicts, watchIntervalMs, drainTimeoutMs, scanRange, fallbackPortSpan,
  probeHealth, detectConflict, onPortMigrated,
  commitPolling,
  guiPolling,
} = {}) {
  if (!isLoopbackAddress(host)) throw new Error("Refusing to bind non-loopback host");
  if (host === "[::1]") host = "::1";
  const resolvedDataDir = path.resolve(dataDir || path.join(REPO_ROOT, "data"));
  const security = createSecurity({ dataDir: resolvedDataDir, token });
  // Reconciliation can publish lost dispatches before storage is exposed.
  let streamHub;
  const startupEvents = [];
  const orchestrator = createOrchestrator({
    dataDir: resolvedDataDir,
    dryRunLaunch,
    ...(commitPolling ? { commitPolling } : {}),
    ...(guiPolling ? { guiPolling } : {}),
    onEvent(name, payload) {
      if (streamHub) streamHub.broadcast(name, payload);
      else startupEvents.push([name, payload]);
    },
  });
  streamHub = createStreamHub({
    dbPath: orchestrator.storage.dbPath,
    getProgress: orchestrator.streamProgress,
  });
  for (const [name, payload] of startupEvents) streamHub.broadcast(name, payload);
  startupEvents.length = 0;
  const router = createRouter();
  const stagedServerStates = new WeakMap();
  const getRuntimeInfo = () => portGuard.getInfo().runtime || { host, preferredPort };
  function buildRuntimeEndpoint(state, { includeProof = true } = {}) {
    const activePort = state.activePort;
    const urlHost = state.host === "::1" ? "[::1]" : state.host;
    const baseUrl = activePort ? `http://${urlHost}:${activePort}` : null;
    const payload = {
      service: RUNTIME_SERVICE_NAME,
      version: PROJECTSHOW_VERSION,
      pid: process.pid,
      host: state.host,
      activePort,
      preferredPort: state.preferredPort,
      fallbackReason: state.fallbackReason,
      migrationEpoch: state.migrationEpoch,
      previousPort: state.previousPort,
      url: baseUrl,
      consoleUrl: baseUrl ? `${baseUrl}/console` : null,
      healthUrl: baseUrl ? `${baseUrl}/health` : null,
      startedAt: state.startedAt,
      migratedAt: state.migratedAt,
    };
    if (includeProof && activePort) {
      payload.tokenProof = security.signRuntimeProof({
        host: state.host,
        activePort,
        pid: process.pid,
        preferredPort: state.preferredPort,
        migrationEpoch: state.migrationEpoch,
        service: RUNTIME_SERVICE_NAME,
      });
    }
    return payload;
  }

  function getRuntimeEndpoint({ req, includeProof = true } = {}) {
    const reqServer = req?.socket?.server;
    const state = (reqServer && stagedServerStates.get(reqServer)) || getRuntimeInfo();
    return buildRuntimeEndpoint(state, { includeProof });
  }

  registerApiRoutes(router, { orchestrator, streamHub, dryRunLaunch, security, getRuntimeEndpoint });
  registerAiToolRoutes(router, { orchestrator, getRuntimeInfo });
  registerLedgerRoutes(router, { orchestrator });
  registerWebRoutes(router, { security, orchestrator });

  async function handleHttpRequest(req, res) {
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
  }

  const createHttpServer = () => http.createServer(handleHttpRequest);
  const watchEnabled = typeof watchPortConflicts === "boolean"
    ? watchPortConflicts
    : Number(port) !== 0;

  const portGuard = createPortGuard({
    host,
    preferredPort: port,
    dataDir: resolvedDataDir,
    createHttpServer,
    watchEnabled,
    watchIntervalMs,
    drainTimeoutMs,
    announcedPort: preferredPort,
    fallbackReason,
    scanRange: scanRange ?? fallbackPortSpan,
    async verifyCandidate(server, next, verifier = security.verifyEndpointLive) {
      stagedServerStates.set(server, next);
      try {
        return await verifier({ host: next.host, port: next.port, expectedPid: process.pid, minEpoch: next.migrationEpoch });
      } finally {
        stagedServerStates.delete(server);
      }
    },
    ...(typeof probeHealth === "function" ? { probeHealth } : {}),
    ...(typeof detectConflict === "function" ? { detectConflict } : {}),
    onAudit: (ev) => {
      try { orchestrator.storage.appendEvent(ev); } catch {}
    },
    onRebound(ev) {
      const endpoint = getRuntimeEndpoint();
      const { previousPort, activePort, migrationEpoch, fallbackReason } = endpoint;
      streamHub.broadcast("runtime.port_migrated", endpoint);
      orchestrator.storage.appendEvent({ type: "runtime.port_migrated", previousPort, activePort, migrationEpoch, fallbackReason });
      onPortMigrated?.(ev);
    },
  });

  async function start() {
    const bound = await portGuard.start();
    return {
      ...bound.runtime,
      port: bound.port,
      preferredPort: bound.preferredPort,
      avoided: bound.avoided,
      url: bound.url,
      runtimePath: bound.runtimePath,
      dataDir: resolvedDataDir,
      dryRunLaunch: Boolean(dryRunLaunch),
      token: security.token,
    };
  }

  async function stop() {
    const cleanup = orchestrator.dispose();
    streamHub.closeAll();
    await Promise.all([portGuard.stop(), cleanup]);
  }

  return {
    get server() {
      return portGuard.getServer();
    },
    portGuard,
    getRuntimeInfo,
    getRuntimeEndpoint,
    migratePort({ fallbackReason, ...options } = {}) {
      return portGuard.migratePort({ reason: fallbackReason, ...options });
    },
    orchestrator,
    security,
    dataDir: resolvedDataDir,
    start,
    stop,
  };
}
