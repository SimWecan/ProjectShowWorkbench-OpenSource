/**
 * server/core/port-guard.mjs — 端口探测、动态避让绑定、runtime.json 原子落盘与后台冲突巡检迁移核心
 *
 * 设计要点：
 * 1. 启动探测默认端口（7899），空闲优先绑定，被占用时顺序避让至空闲端口（兜底 OS 临时端口 0），消除 TOCTOU 竞争；
 * 2. 仅写非敏感运行态元数据到 <dataDir>/runtime.json（原子 write+rename，权限 0600，绝不写入 Token/密钥）；
 * 3. 后台周期巡检当前监听与 /health 身份（service + pid）：检测到端口冲突或监听失效时，
 *    严格按「先启新监听 → 验证新监听健康 → 原子更新 runtime.json 并通知迁移 → 优雅排空旧监听」四步无损切换。
 */

import { PROJECTSHOW_VERSION } from "./version.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 7899;
export const DEFAULT_SCAN_RANGE = 20;
export const DEFAULT_WATCH_INTERVAL_MS = 15_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
export const RUNTIME_FILE_NAME = "runtime.json";

const SERVICE_NAME = "projectshow-command-center";

function normalizePort(value, fallback = DEFAULT_PORT) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw Object.assign(new Error(`无效端口号: ${value}`), { statusCode: 400 });
  }
  return n;
}

export function getRuntimeFilePath(dataDir) {
  return path.join(path.resolve(dataDir), RUNTIME_FILE_NAME);
}

/** 主动探测单个回环端口是否空闲（exclusive: true，避免共享端口误判） */
export function probePortAvailable(port, host = DEFAULT_HOST) {
  const targetPort = normalizePort(port, DEFAULT_PORT);
  return new Promise((resolve) => {
    const tester = net.createServer();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    tester.once("error", (err) => {
      finish({ available: false, port: targetPort, host, code: err?.code || "ERROR", error: err?.message || String(err) });
    });
    tester.listen({ port: targetPort, host, exclusive: true }, () => {
      const addr = tester.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : targetPort;
      tester.close(() => finish({ available: true, port: boundPort, host }));
    });
  });
}

/** 构造端口探测候选序列：优先默认端口，其次顺序偏移避让，最后 OS 临时端口 0 兜底 */
export function buildPortCandidates({
  preferredPort = DEFAULT_PORT,
  excludePorts = [],
  scanRange = DEFAULT_SCAN_RANGE,
} = {}) {
  const pref = normalizePort(preferredPort, DEFAULT_PORT);
  const excluded = new Set(
    (Array.isArray(excludePorts) ? excludePorts : [])
      .map((p) => Number(p))
      .filter((p) => Number.isInteger(p) && p > 0)
  );
  if (pref === 0) return [0];
  const candidates = [];
  const limit = Math.max(0, Math.min(200, Math.floor(Number(scanRange) || DEFAULT_SCAN_RANGE)));
  for (let offset = 0; offset <= limit; offset += 1) {
    const candidate = pref + offset;
    if (candidate > 65535) break;
    if (!excluded.has(candidate)) candidates.push(candidate);
  }
  candidates.push(0);
  return candidates;
}

/** 仅做探测选口（供外部工具或单测查询） */
export async function selectAvailablePort({
  host = DEFAULT_HOST,
  preferredPort = DEFAULT_PORT,
  excludePorts = [],
  scanRange = DEFAULT_SCAN_RANGE,
} = {}) {
  const pref = normalizePort(preferredPort, DEFAULT_PORT);
  const candidates = buildPortCandidates({ preferredPort: pref, excludePorts, scanRange });
  for (const candidate of candidates) {
    const probe = await probePortAvailable(candidate, host);
    if (probe.available) {
      return {
        host,
        port: probe.port,
        preferredPort: pref,
        avoided: pref > 0 && probe.port !== pref,
      };
    }
  }
  throw Object.assign(new Error(`无法在 ${host} 上找到可用端口（首选 ${pref}）`), { code: "NO_AVAILABLE_PORT" });
}

/** 在真实 http.Server 上直接按候选序列绑定，避免 probe→listen 间隙的 TOCTOU 竞争 */
export async function listenWithFallback(
  createHttpServer,
  {
    host = DEFAULT_HOST,
    preferredPort = DEFAULT_PORT,
    excludePorts = [],
    scanRange = DEFAULT_SCAN_RANGE,
  } = {}
) {
  if (typeof createHttpServer !== "function") {
    throw new TypeError("listenWithFallback requires createHttpServer()");
  }
  const pref = normalizePort(preferredPort, DEFAULT_PORT);
  const candidates = buildPortCandidates({ preferredPort: pref, excludePorts, scanRange });
  let lastErr = null;

  for (const candidate of candidates) {
    const server = createHttpServer();
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({ port: candidate, host, exclusive: true });
      });
      const addr = server.address();
      const boundHost = typeof addr === "object" && addr ? addr.address : host;
      const boundPort = typeof addr === "object" && addr ? addr.port : candidate;
      return {
        server,
        host: boundHost,
        port: boundPort,
        preferredPort: pref,
        avoided: pref > 0 && boundPort !== pref,
      };
    } catch (err) {
      lastErr = err;
      try { server.close(); } catch {}
      if (err?.code === "EADDRINUSE" || err?.code === "EACCES") {
        continue;
      }
      throw err;
    }
  }

  throw lastErr || Object.assign(new Error(`所有候选端口均不可用（首选 ${pref}）`), { code: "EADDRINUSE" });
}

/** 原子落盘 <dataDir>/runtime.json（仅非敏感运行态字段，0600 权限，防半截写坏） */
export function writeRuntimeState(dataDir, state) {
  const filePath = getRuntimeFilePath(dataDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const urlHost = state.host === "::1" ? "[::1]" : state.host || DEFAULT_HOST;
  const port = Number(state.port ?? state.activePort);
  const payload = {
    version: PROJECTSHOW_VERSION,
    activePort: Number(state.port ?? state.activePort),
    migrationEpoch: Number(state.migrations || 0),
    fallbackReason: state.fallbackReason || null,
    previousPort: state.previousPort ?? null,
    migratedAt: state.migratedAt ?? null,
    service: SERVICE_NAME,
    instanceId: String(state.instanceId || ""),
    pid: Number(state.pid || process.pid),
    host: String(state.host || DEFAULT_HOST),
    port,
    preferredPort: Number(state.preferredPort ?? DEFAULT_PORT),
    avoided: Boolean(state.avoided),
    url: `http://${urlHost}:${port}`,
    consoleUrl: `http://${urlHost}:${port}/console`,
    healthUrl: `http://${urlHost}:${port}/health`,
    startedAt: String(state.startedAt || new Date().toISOString()),
    updatedAt: new Date().toISOString(),
    migrations: Math.max(0, Math.floor(Number(state.migrations || 0))),
    status: String(state.status || "listening"),
  };
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  return { filePath, runtime: payload };
}

export function readRuntimeState(dataDir) {
  const filePath = getRuntimeFilePath(dataDir);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 仅当磁盘 runtime.json 仍归属当前进程/实例时清理，防止旧实例误删新实例记录 */
export function removeRuntimeState(dataDir, { pid = process.pid, instanceId = "" } = {}) {
  const filePath = getRuntimeFilePath(dataDir);
  const current = readRuntimeState(dataDir);
  if (!current) return false;
  if (Number(current.pid) !== Number(pid)) return false;
  if (instanceId && current.instanceId !== instanceId) return false;
  try {
    fs.rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 通过 /health 核验目标监听确实是当前 ProjectShow 进程且健康在线 */
export function verifyListenerHealth({
  host = DEFAULT_HOST,
  port,
  expectedPid = process.pid,
  timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = http.request(
      {
        host,
        port,
        path: "/health",
        method: "GET",
        agent: false,
        headers: { Host: `${host === "::1" ? "[::1]" : host}:${port}`, Connection: "close" },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (raw.length < 8192) raw += chunk;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            return finish({ ok: false, reason: "health_http_error", statusCode: res.statusCode });
          }
          let body = null;
          try { body = JSON.parse(raw); } catch {}
          if (!body || body.ok !== true || body.service !== SERVICE_NAME) {
            return finish({ ok: false, reason: "foreign_service", statusCode: res.statusCode, body });
          }
          if (expectedPid !== null && expectedPid !== undefined && Number(body.pid) !== Number(expectedPid)) {
            return finish({ ok: false, reason: "foreign_pid", expectedPid, actualPid: body.pid });
          }
          finish({ ok: true, statusCode: 200, pid: body.pid, version: body.version || "" });
        });
      }
    );
    req.setTimeout(Math.max(200, Number(timeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS), () => {
      req.destroy(new Error("health_timeout"));
      finish({ ok: false, reason: "health_timeout" });
    });
    req.on("error", (err) => {
      finish({ ok: false, reason: "health_connect_error", code: err?.code || "", error: err?.message || String(err) });
    });
    req.end();
  });
}

function trackServerSockets(server) {
  const sockets = new Set();
  const onConnection = (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  server.on("connection", onConnection);
  return sockets;
}

/** 优雅排空旧监听：停止接收新连接 → 关闭空闲长连接 → 等待在途请求结束 → 超时后清理残余连接 */
export function gracefulDrainServer(server, sockets = new Set(), { drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS } = {}) {
  const startedAt = Date.now();
  if (!server) return Promise.resolve({ drained: true, forcedSockets: 0, durationMs: 0 });
  return new Promise((resolve) => {
    let finished = false;
    let forcedSockets = 0;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ drained: true, forcedSockets, durationMs: Date.now() - startedAt });
    };
    const timer = setTimeout(() => {
      forcedSockets = sockets.size;
      try { server.closeAllConnections?.(); } catch {}
      for (const sock of sockets) {
        try { sock.destroy(); } catch {}
      }
      done();
    }, Math.max(50, Number(drainTimeoutMs) || DEFAULT_DRAIN_TIMEOUT_MS));
    timer.unref?.();

    try {
      server.close(() => done());
      server.closeIdleConnections?.();
      if (!server.listening && sockets.size === 0) done();
    } catch {
      done();
    }
  });
}

/**
 * 创建端口守卫控制器：
 * - start(): 优先默认端口 / 动态避让绑定 + 原子落盘 runtime.json + 启动后台周期巡检
 * - inspectOnce(): 核验监听与 /health 身份，发现冲突时先启新监听 → 验健康 → 原子落盘 → 优雅排空旧监听
 * - migratePort(): 显式或巡检触发的零中断迁移流程
 * - stop(): 停止巡检、优雅排空监听并安全清理 runtime.json
 */
export function createPortGuard({
  host = DEFAULT_HOST,
  preferredPort = DEFAULT_PORT,
  dataDir,
  createHttpServer,
  announcedPort = preferredPort,
  fallbackReason = null,
  verifyCandidate,
  onRebound = () => {},
  onAudit = () => {},
  watchEnabled = true,
  watchIntervalMs = DEFAULT_WATCH_INTERVAL_MS,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
  healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  scanRange = DEFAULT_SCAN_RANGE,
  probeHealth = verifyListenerHealth,
  detectConflict = null,
} = {}) {
  if (!dataDir) throw new Error("createPortGuard requires dataDir");
  if (typeof createHttpServer !== "function") throw new Error("createPortGuard requires createHttpServer()");

  const resolvedDataDir = path.resolve(dataDir);
  const normalizedPreferred = normalizePort(preferredPort, DEFAULT_PORT);
  const instanceId = `ps_${crypto.randomBytes(6).toString("hex")}`;

  let activeServer = null;
  let activeSockets = new Set();
  let activeHost = host;
  let activePort = null;
  let avoided = false;
  let startedAt = null;
  let migrations = 0;
  let currentRuntime = null;
  let watchTimer = null;
  let migrating = false;
  let migrationPromise = null;
  let disposed = false;

  function persistRuntime(status = "listening", overrides = {}) {
    if (activePort === null) return null;
    const written = writeRuntimeState(resolvedDataDir, {
      instanceId,
      pid: process.pid,
      host: activeHost,
      port: activePort,
      preferredPort: announcedPort,
      avoided,
      startedAt,
      migrations,
      status,
      fallbackReason: currentRuntime?.fallbackReason || fallbackReason || (avoided ? "preferred_port_in_use" : null),
      previousPort: currentRuntime?.previousPort,
      migratedAt: currentRuntime?.migratedAt,
      ...overrides,
    });
    currentRuntime = written.runtime;
    return written;
  }

  function startWatchLoop() {
    if (disposed || !watchEnabled || watchTimer) return;
    const interval = Math.max(200, Number(watchIntervalMs) || DEFAULT_WATCH_INTERVAL_MS);
    watchTimer = setInterval(() => {
      inspectOnce().catch(() => {});
    }, interval);
    watchTimer.unref?.();
  }

  function stopWatchLoop() {
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  async function start() {
    if (activeServer && activeServer.listening) {
      return getInfo();
    }
    disposed = false;
    const bound = await listenWithFallback(createHttpServer, {
      host,
      preferredPort: normalizedPreferred,
      scanRange,
    });
    activeServer = bound.server;
    activeSockets = trackServerSockets(activeServer);
    activeHost = bound.host;
    activePort = bound.port;
    avoided = bound.avoided;
    startedAt = new Date().toISOString();

    let written;
    try {
      written = persistRuntime("listening");
    } catch (err) {
      await gracefulDrainServer(activeServer, activeSockets, { drainTimeoutMs });
      activeServer = null;
      throw err;
    }
    onAudit({
      type: "server.port_bound",
      host: activeHost,
      port: activePort,
      preferredPort: announcedPort,
      avoided,
      runtimePath: written.filePath,
    });
    startWatchLoop();
    return getInfo();
  }

  async function migratePort({ reason = "port_conflict", excludePorts = [], targetPort, verifyEndpoint, drainTimeoutMs: drainMs = drainTimeoutMs } = {}) {
    if (disposed || !activeServer) return { ok: false, skipped: "not_running" };
    if (migrating && migrationPromise) return migrationPromise;

    migrating = true;
    const oldServer = activeServer;
    const oldSockets = activeSockets;
    const oldPort = activePort;
    const oldHost = activeHost;

    const run = (async () => {
      // 1. 先启新监听（显式避开冲突端口）
      const nextPreferred = targetPort ?? normalizedPreferred;
      const excluded = [...new Set([oldPort, ...excludePorts].filter((p) => Number.isInteger(p) && p > 0))];
      let candidate = null;
      try {
        candidate = await listenWithFallback(createHttpServer, {
          host: oldHost,
          preferredPort: nextPreferred,
          excludePorts: excluded,
          scanRange,
        });
      } catch (err) {
        onAudit({ type: "server.port_migration_failed", phase: "bind", previousPort: oldPort, reason, error: err?.message || String(err) });
        return { ok: false, phase: "bind", error: err?.message || String(err) };
      }

      const newSockets = trackServerSockets(candidate.server);

      // 2. 验证新监听健康（必须 200 + 本进程 PID + ProjectShow 服务身份）
      const health = await Promise.resolve().then(() => probeHealth({
        host: candidate.host,
        port: candidate.port,
        expectedPid: process.pid,
        timeoutMs: healthTimeoutMs,
      })).catch(err => ({ ok: false, reason: err.message }));
      if (!health?.ok) {
        await gracefulDrainServer(candidate.server, newSockets, { drainTimeoutMs: 500 });
        onAudit({
          type: "server.port_migration_failed",
          phase: "health_check",
          previousPort: oldPort,
          attemptedPort: candidate.port,
          reason,
          healthReason: health?.reason || "unhealthy",
        });
        return { ok: false, phase: "health_check", health };
      }

      // Verify the staged listener and publish its address before retiring the old one.
      const next = {
        host: candidate.host, port: candidate.port, activePort: candidate.port,
        previousPort: oldPort, preferredPort: announcedPort, startedAt,
        avoided: candidate.port !== announcedPort, fallbackReason: reason,
        migrations: migrations + 1, migrationEpoch: migrations + 1, migratedAt: new Date().toISOString(),
      };
      let written;
      let phase = "verify";
      try {
        if (verifyCandidate) {
          const result = await verifyCandidate(candidate.server, next, verifyEndpoint);
          if (!result?.ok) throw new Error(result?.reason || "endpoint_verification_failed");
        }
        if (disposed) throw new Error("stopping");
        phase = "publish";
        written = persistRuntime("listening", next);
      } catch (err) {
        await gracefulDrainServer(candidate.server, newSockets, { drainTimeoutMs: 500 });
        onAudit({ type: "server.port_migration_failed", phase, previousPort: oldPort, reason });
        return { ok: false, migrated: false, phase, error: err.message, activePort: oldPort, migrationEpoch: migrations };
      }
      activeServer = candidate.server;
      activeSockets = newSockets;
      activeHost = next.host;
      activePort = next.port;
      avoided = next.avoided;
      migrations = next.migrations;
      const eventPayload = {
        ...next,
        url: written.runtime.url,
        consoleUrl: written.runtime.consoleUrl,
        healthUrl: written.runtime.healthUrl,
        reason,
        migrations,
        runtime: written.runtime,
      };
      onAudit({ type: "server.port_migrated", ...eventPayload });
      try {
        await onRebound(eventPayload);
      } catch {}

      // 4. 最后优雅排空旧监听（确保新监听已稳定承接后再释放旧端口）
      const drain = await gracefulDrainServer(oldServer, oldSockets, { drainTimeoutMs: drainMs });
      onAudit({
        type: "server.old_listener_drained",
        previousPort: oldPort,
        port: activePort,
        forcedSockets: drain.forcedSockets,
        durationMs: drain.durationMs,
      });

      return { ok: true, migrated: true, ...eventPayload, drain };
    })().finally(() => {
      migrating = false;
      migrationPromise = null;
    });

    migrationPromise = run;
    return run;
  }

  async function inspectOnce() {
    if (disposed || !activeServer || activePort === null) {
      return { ok: true, skipped: "not_running" };
    }
    if (migrating) {
      return { ok: true, skipped: "migrating" };
    }

    const inspected = activeServer;
    let conflictReason = "";
    if (!activeServer.listening) {
      conflictReason = "listener_closed";
    } else {
      if (typeof detectConflict === "function") {
        const externalCheck = await Promise.resolve(
          detectConflict({ host: activeHost, port: activePort, server: activeServer, runtime: currentRuntime })
        ).catch(() => null);
        if (externalCheck && externalCheck.conflict) {
          conflictReason = String(externalCheck.reason || "external_conflict");
        }
      }
      if (!conflictReason) {
        const probe = () => probeHealth({
          host: activeHost,
          port: activePort,
          expectedPid: process.pid,
          timeoutMs: healthTimeoutMs,
        });
        let health = await probe();
        // The probe and the listener share an event loop. A sleep or a long
        // synchronous operation can time out both without a port collision.
        if (health?.reason === "health_timeout" && inspected.listening) {
          health = await probe();
        }
        if (disposed || inspected !== activeServer || migrating) {
          return { ok: true, skipped: "listener_changed" };
        }
        if (health?.reason === "health_timeout" && inspected.listening) {
          onAudit({ type: "server.health_timeout", port: activePort });
          return { ok: false, conflict: false, reason: health.reason };
        }
        if (!health?.ok) {
          conflictReason = String(health?.reason || "health_probe_failed");
        }
      }
      if (!conflictReason) {
        const disk = readRuntimeState(resolvedDataDir);
        if (!disk) {
          persistRuntime("listening");
        } else if (Number(disk.pid) !== process.pid && Number(disk.port) === activePort) {
          conflictReason = "runtime_file_conflict";
        }
      }
    }

    if (!conflictReason) {
      return { ok: true, conflict: false, host: activeHost, port: activePort };
    }

    const migrated = await migratePort({ reason: conflictReason });
    return { ...migrated, conflict: true, reason: conflictReason };
  }

  async function stop() {
    disposed = true;
    stopWatchLoop();
    if (migrationPromise) {
      try { await migrationPromise; } catch {}
    }
    const srv = activeServer;
    const socks = activeSockets;
    activeServer = null;
    activeSockets = new Set();
    if (srv) {
      await gracefulDrainServer(srv, socks, { drainTimeoutMs });
    }
    removeRuntimeState(resolvedDataDir, { pid: process.pid, instanceId });
  }

  function getInfo() {
    return {
      host: activeHost,
      port: activePort ?? normalizedPreferred,
      preferredPort: announcedPort,
      avoided,
      instanceId,
      pid: process.pid,
      migrations,
      runtimePath: getRuntimeFilePath(resolvedDataDir),
      runtime: currentRuntime ? { ...currentRuntime } : null,
      url: currentRuntime?.url ?? null,
      consoleUrl: currentRuntime?.consoleUrl ?? null,
      healthUrl: currentRuntime?.healthUrl ?? null,
    };
  }

  return {
    start,
    stop,
    inspectOnce,
    migratePort,
    getInfo,
    getServer: () => activeServer,
  };
}
