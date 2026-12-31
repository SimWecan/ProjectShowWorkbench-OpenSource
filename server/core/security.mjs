/**
 * core/security.mjs — 本机回环校验、主令牌签发、鉴权与运行时端点防伪校验（同机 PID + Token HMAC）
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const RUNTIME_SERVICE_NAME = "projectshow-command-center";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_VERIFY_BODY_BYTES = 64 * 1024;

export function isLoopbackAddress(host) {
  if (typeof host !== "string") return false;
  const normalized = host.trim().toLowerCase();
  if (!normalized) return false;
  return LOOPBACK_HOSTS.has(normalized);
}

export function isLocalPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createSecurity({ dataDir, token: explicitToken } = {}) {
  let token = explicitToken || "";
  if (!token && dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tokenPath = path.join(dataDir, ".token");
    if (fs.existsSync(tokenPath)) {
      token = fs.readFileSync(tokenPath, "utf8").trim();
    }
    if (!token) {
      token = `ps_${crypto.randomBytes(24).toString("hex")}`;
      fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
    }
  }
  if (!token) {
    token = `ps_${crypto.randomBytes(24).toString("hex")}`;
  }

  function isLoopbackHostHeader(hostHeader) {
    if (!hostHeader) return true;
    const raw = String(hostHeader).trim().toLowerCase();
    const hostOnly = raw.startsWith("[")
      ? raw.slice(0, raw.indexOf("]") + 1)
      : raw.split(":")[0];
    return isLoopbackAddress(hostOnly);
  }

  function extractToken(req) {
    const hdr = req.headers["x-ps-token"];
    if (typeof hdr === "string" && hdr.trim()) return hdr.trim();
    const auth = req.headers["authorization"];
    if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7).trim();
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.ps_token) return cookies.ps_token;
    return "";
  }

  function verifyTokenValue(provided) {
    return timingSafeEqualString(provided, token);
  }

  function verifyToken(req) {
    return verifyTokenValue(extractToken(req));
  }

  function buildSessionCookieHeader() {
    return `ps_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`;
  }

  function signRuntimeProof({
    host = "127.0.0.1",
    port,
    activePort,
    pid = process.pid,
    preferredPort = 7899,
    migrationEpoch = 0,
    service = RUNTIME_SERVICE_NAME,
  } = {}) {
    const resolvedPort = Number(activePort ?? port);
    const canonical = [
      "projectshow:runtime:v1",
      String(host).trim().toLowerCase(),
      resolvedPort,
      Number(pid),
      Number(preferredPort),
      Number(migrationEpoch),
      String(service || RUNTIME_SERVICE_NAME),
    ].join(":");
    return crypto.createHmac("sha256", token).update(canonical).digest("hex");
  }

  function verifyRuntimeProof(
    endpoint,
    {
      expectedPid,
      expectedHost,
      expectedPort,
      minEpoch = 0,
      requireLivePid = true,
    } = {}
  ) {
    if (!endpoint || typeof endpoint !== "object") {
      return { ok: false, reason: "invalid_payload" };
    }
    const service = String(endpoint.service || "");
    if (service !== RUNTIME_SERVICE_NAME) {
      return { ok: false, reason: "service_mismatch" };
    }
    const host = String(endpoint.host || "").trim().toLowerCase();
    if (!isLoopbackAddress(host)) {
      return { ok: false, reason: "non_loopback_host" };
    }
    if (expectedHost !== undefined && expectedHost !== null) {
      if (host !== String(expectedHost).trim().toLowerCase()) {
        return { ok: false, reason: "host_mismatch" };
      }
    }
    const activePort = Number(endpoint.activePort ?? endpoint.port);
    if (!Number.isInteger(activePort) || activePort < 1 || activePort > 65535) {
      return { ok: false, reason: "invalid_port" };
    }
    if (expectedPort !== undefined && expectedPort !== null && activePort !== Number(expectedPort)) {
      return { ok: false, reason: "port_mismatch" };
    }
    const preferredPort = Number(endpoint.preferredPort);
    if (!Number.isInteger(preferredPort) || preferredPort < 0 || preferredPort > 65535) {
      return { ok: false, reason: "invalid_preferred_port" };
    }
    const migrationEpoch = Number(endpoint.migrationEpoch);
    if (!Number.isInteger(migrationEpoch) || migrationEpoch < 0) {
      return { ok: false, reason: "invalid_migration_epoch" };
    }
    if (migrationEpoch < Number(minEpoch || 0)) {
      return { ok: false, reason: "epoch_downgrade" };
    }
    const pid = Number(endpoint.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      return { ok: false, reason: "invalid_pid" };
    }
    if (expectedPid !== undefined && expectedPid !== null && pid !== Number(expectedPid)) {
      return { ok: false, reason: "pid_mismatch" };
    }
    if (requireLivePid && !isLocalPidAlive(pid)) {
      return { ok: false, reason: "pid_not_alive" };
    }
    const proof = typeof endpoint.tokenProof === "string" ? endpoint.tokenProof.trim() : "";
    if (!proof) {
      return { ok: false, reason: "missing_token_proof" };
    }
    const expectedProof = signRuntimeProof({
      host,
      activePort,
      pid,
      preferredPort,
      migrationEpoch,
      service,
    });
    if (!timingSafeEqualString(proof, expectedProof)) {
      return { ok: false, reason: "invalid_token_proof" };
    }
    return {
      ok: true,
      host,
      activePort,
      preferredPort,
      pid,
      migrationEpoch,
    };
  }

  async function verifyEndpointLive({
    host = "127.0.0.1",
    port,
    expectedPid = process.pid,
    minEpoch = 0,
    timeoutMs = 2000,
  } = {}) {
    const normalizedHost = String(host || "").trim().toLowerCase();
    if (!isLoopbackAddress(normalizedHost)) {
      return { ok: false, reason: "non_loopback_host" };
    }
    const numericPort = Number(port);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      return { ok: false, reason: "invalid_port" };
    }

    const reqHost = normalizedHost === "::1" ? "[::1]" : normalizedHost;
    const query =
      expectedPid !== undefined && expectedPid !== null
        ? `?expectedPid=${encodeURIComponent(String(expectedPid))}`
        : "";

    const response = await new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const req = http.request(
        {
          host: normalizedHost === "[::1]" ? "::1" : normalizedHost,
          port: numericPort,
          method: "GET",
          path: `/api/runtime/endpoint${query}`,
          agent: false,
          timeout: timeoutMs,
          headers: {
            Host: `${reqHost}:${numericPort}`,
            "x-ps-token": token,
            Connection: "close",
          },
        },
        (res) => {
          const chunks = [];
          let totalBytes = 0;
          res.on("data", (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes <= MAX_VERIFY_BODY_BYTES) {
              chunks.push(chunk);
            }
          });
          res.on("end", () => {
            if (totalBytes > MAX_VERIFY_BODY_BYTES) {
              return done({ ok: false, reason: "response_too_large", statusCode: res.statusCode || 0 });
            }
            const raw = Buffer.concat(chunks).toString("utf8");
            let body = null;
            try {
              body = raw ? JSON.parse(raw) : null;
            } catch {
              return done({ ok: false, reason: "invalid_json", statusCode: res.statusCode || 0 });
            }
            done({ ok: true, statusCode: res.statusCode || 0, body });
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error("timeout"));
        done({ ok: false, reason: "timeout" });
      });
      req.on("error", (err) => {
        done({ ok: false, reason: "connect_error", error: err?.message || String(err) });
      });
      req.end();
    });

    if (!response.ok) {
      return response;
    }

    if (response.statusCode === 401 || response.statusCode === 403) {
      return { ok: false, reason: "token_rejected", statusCode: response.statusCode, body: response.body };
    }
    if (response.statusCode === 409) {
      return { ok: false, reason: "pid_mismatch", statusCode: response.statusCode, body: response.body };
    }
    if (response.statusCode !== 200 || !response.body?.ok) {
      return { ok: false, reason: "unexpected_status", statusCode: response.statusCode, body: response.body };
    }

    const proofCheck = verifyRuntimeProof(response.body, {
      expectedPid,
      expectedHost: normalizedHost,
      expectedPort: numericPort,
      minEpoch,
      requireLivePid: true,
    });
    if (!proofCheck.ok) {
      return {
        ok: false,
        reason: proofCheck.reason,
        statusCode: response.statusCode,
        body: response.body,
      };
    }

    return {
      ok: true,
      statusCode: response.statusCode,
      endpoint: response.body,
    };
  }

  return {
    token,
    isLoopbackHostHeader,
    verifyTokenValue,
    verifyToken,
    buildSessionCookieHeader,
    signRuntimeProof,
    verifyRuntimeProof,
    verifyEndpointLive,
  };
}
