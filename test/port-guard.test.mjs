import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_PORT,
  buildPortCandidates,
  probePortAvailable,
  selectAvailablePort,
  writeRuntimeState,
  readRuntimeState,
  removeRuntimeState,
  verifyListenerHealth,
  createPortGuard,
} from "../server/core/port-guard.mjs";
import { createApp } from "../server/app.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTmpDir(t, prefix = "ps-t20-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function occupyPort(t, host = "127.0.0.1", port = 0) {
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen({ port, host, exclusive: true }, resolve);
  });
  t.after(() => new Promise((resolve) => blocker.close(() => resolve())));
  const addr = blocker.address();
  return { server: blocker, port: addr.port, host: addr.address };
}

test("T20 候选端口序列与 runtime.json 原子落盘、0600 权限及跨实例防误删", (t) => {
  const candidates = buildPortCandidates({ preferredPort: DEFAULT_PORT, excludePorts: [7900], scanRange: 3 });
  assert.deepEqual(candidates, [7899, 7901, 7902, 0]);
  assert.deepEqual(buildPortCandidates({ preferredPort: 0 }), [0]);

  const dataDir = makeTmpDir(t, "ps-t20-rt-");
  const { filePath, runtime } = writeRuntimeState(dataDir, {
    instanceId: "inst_a",
    pid: process.pid,
    host: "127.0.0.1",
    port: 7899,
    preferredPort: 7899,
    avoided: false,
  });

  assert.equal(fs.existsSync(filePath), true);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  const loaded = readRuntimeState(dataDir);
  assert.equal(loaded.port, 7899);
  assert.equal(loaded.url, "http://127.0.0.1:7899");
  assert.equal(loaded.healthUrl, "http://127.0.0.1:7899/health");
  assert.equal(loaded.token, undefined, "runtime.json must never store auth tokens");

  // 不同 instanceId 或 PID 不能误删他人 runtime.json
  assert.equal(removeRuntimeState(dataDir, { pid: process.pid + 1, instanceId: "inst_a" }), false);
  assert.equal(removeRuntimeState(dataDir, { pid: process.pid, instanceId: "inst_other" }), false);
  assert.equal(fs.existsSync(filePath), true);

  // 同 PID + 同 instanceId 正常清理
  assert.equal(removeRuntimeState(dataDir, { pid: process.pid, instanceId: "inst_a" }), true);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(runtime.service, "projectshow-command-center");
});

test("T20 启动探测优先绑定空闲首选端口，首选端口被占用时自动避让并落盘 runtime.json", async (t) => {
  const dataDir1 = makeTmpDir(t, "ps-t20-free-");
  // Keep the free-port probe outside the concurrent clients’ ephemeral range.
  const freePick = await selectAvailablePort({ host: "127.0.0.1", preferredPort: 22170 });
  const preferredPort = freePick.port;

  // 1) 首选端口空闲：优先精确绑定首选端口
  const app1 = createApp({
    host: "127.0.0.1",
    port: preferredPort,
    dataDir: dataDir1,
    dryRunLaunch: true,
    watchPortConflicts: false,
  });
  const info1 = await app1.start();
  try {
    assert.equal(info1.port, preferredPort);
    assert.equal(info1.avoided, false);
    const rt1 = readRuntimeState(dataDir1);
    assert.equal(rt1.port, preferredPort);
    assert.equal(rt1.preferredPort, preferredPort);
    assert.equal(rt1.avoided, false);
    assert.equal(rt1.pid, process.pid);
    const health1 = await verifyListenerHealth({ host: info1.host, port: info1.port, expectedPid: process.pid });
    assert.equal(health1.ok, true);

    // 2) 首选端口已被 app1 占用：app2 必须自动避让至其他空闲端口并正常响应 /health
    const dataDir2 = makeTmpDir(t, "ps-t20-avoid-");
    const probeBusy = await probePortAvailable(preferredPort, "127.0.0.1");
    assert.equal(probeBusy.available, false);

    const app2 = createApp({
      host: "127.0.0.1",
      port: preferredPort,
      dataDir: dataDir2,
      dryRunLaunch: true,
      watchPortConflicts: false,
    });
    const info2 = await app2.start();
    try {
      assert.notEqual(info2.port, preferredPort);
      assert.equal(info2.preferredPort, preferredPort);
      assert.equal(info2.avoided, true);
      const rt2 = readRuntimeState(dataDir2);
      assert.equal(rt2.port, info2.port);
      assert.equal(rt2.avoided, true);
      const health2 = await verifyListenerHealth({ host: info2.host, port: info2.port, expectedPid: process.pid });
      assert.equal(health2.ok, true);
    } finally {
      await app2.stop();
      assert.equal(readRuntimeState(dataDir2), null, "runtime.json should be cleaned on stop");
    }
  } finally {
    await app1.stop();
    assert.equal(readRuntimeState(dataDir1), null);
  }
});

test("T20 后台周期巡检检测到端口冲突时严格执行「先启新监听 → 验证健康 → 更新 runtime.json → 优雅排空旧监听」", async (t) => {
  const dataDir = makeTmpDir(t, "ps-t20-migrate-");
  const timeline = [];
  let releaseInflight = null;
  let inflightStartedResolve = null;
  const inflightStarted = new Promise((resolve) => { inflightStartedResolve = resolve; });

  const createHttpServer = () => http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "projectshow-command-center", pid: process.pid }));
      return;
    }
    if (req.url === "/slow") {
      inflightStartedResolve?.();
      releaseInflight = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, completedGracefully: true }));
      };
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let simulatedConflict = false;
  let migrationDoneResolve = null;
  const migrationDone = new Promise((resolve) => { migrationDoneResolve = resolve; });

  const guard = createPortGuard({
    host: "127.0.0.1",
    preferredPort: 0,
    dataDir,
    createHttpServer,
    watchEnabled: true,
    watchIntervalMs: 220,
    drainTimeoutMs: 3000,
    detectConflict: ({ port }) => {
      if (simulatedConflict) {
        simulatedConflict = false;
        timeline.push(`conflict_detected:${port}`);
        return { conflict: true, reason: "foreign_pid" };
      }
      return null;
    },
    probeHealth: async (args) => {
      const res = await verifyListenerHealth(args);
      timeline.push(`health_checked:${args.port}:${res.ok}`);
      return res;
    },
    onRebound: async (ev) => {
      timeline.push(`rebound:${ev.previousPort}->${ev.port}`);
      // 在旧监听排空之前，新监听必须已经可用且 runtime.json 已指向新端口
      const rt = readRuntimeState(dataDir);
      assert.equal(rt.port, ev.port);
      assert.equal(rt.migrations, 1);
      const newHealth = await verifyListenerHealth({ host: ev.host, port: ev.port, expectedPid: process.pid });
      assert.equal(newHealth.ok, true, "new listener must already be healthy before old listener drains");
      migrationDoneResolve?.(ev);
    },
  });

  const started = await guard.start();
  const oldPort = started.port;

  try {
    // 在旧监听上发起一个在途慢请求，验证优雅排空不会粗暴掐断在途请求
    const slowPromise = new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: oldPort, path: "/slow", agent: false }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on("error", reject);
    });
    await inflightStarted;

    // 触发后台巡检冲突，等待自动迁移到新监听
    simulatedConflict = true;
    const rebound = await migrationDone;
    assert.notEqual(rebound.port, oldPort);
    assert.equal(rebound.previousPort, oldPort);

    // 放行旧监听上的在途请求，确认其完整返回 200
    releaseInflight?.();
    const slowResult = await slowPromise;
    assert.equal(slowResult.status, 200);
    assert.equal(slowResult.body.completedGracefully, true);

    // 等待旧监听优雅排空完成，确认旧端口已释放而新端口持续健康
    for (let i = 0; i < 40; i += 1) {
      const oldFree = await probePortAvailable(oldPort, "127.0.0.1");
      if (oldFree.available) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal((await probePortAvailable(oldPort, "127.0.0.1")).available, true, "old listener should be drained and closed");
    assert.equal((await verifyListenerHealth({ host: "127.0.0.1", port: rebound.port, expectedPid: process.pid })).ok, true);

    const conflictIdx = timeline.findIndex((e) => e.startsWith("conflict_detected:"));
    const healthIdx = timeline.findIndex((e, idx) => idx > conflictIdx && e === `health_checked:${rebound.port}:true`);
    const reboundIdx = timeline.findIndex((e) => e === `rebound:${oldPort}->${rebound.port}`);
    assert.ok(conflictIdx >= 0 && healthIdx > conflictIdx && reboundIdx > healthIdx, `expected conflict -> new health -> rebound order, got ${JSON.stringify(timeline)}`);
  } finally {
    await guard.stop();
  }
});

test("T20 新监听健康校验失败时中止迁移并保留原监听与 runtime.json", async (t) => {
  const dataDir = makeTmpDir(t, "ps-t20-rollback-");
  const createHttpServer = () => http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: "projectshow-command-center", pid: process.pid }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let failHealthForNewPort = false;
  let originalPort = 0;
  const guard = createPortGuard({
    host: "127.0.0.1",
    preferredPort: 0,
    dataDir,
    createHttpServer,
    watchEnabled: false,
    probeHealth: async (args) => {
      if (failHealthForNewPort && args.port !== originalPort) {
        return { ok: false, reason: "simulated_unhealthy" };
      }
      return verifyListenerHealth(args);
    },
  });

  const info = await guard.start();
  originalPort = info.port;
  try {
    failHealthForNewPort = true;
    const res = await guard.migratePort({ reason: "simulated_conflict" });
    assert.equal(res.ok, false);
    assert.equal(res.phase, "health_check");
    assert.equal(guard.getInfo().port, originalPort);
    assert.equal(readRuntimeState(dataDir).port, originalPort);
    assert.equal((await verifyListenerHealth({ host: "127.0.0.1", port: originalPort, expectedPid: process.pid })).ok, true);
  } finally {
    await guard.stop();
  }
});

test("T20 CLI 入口 server/index.mjs 在首选端口被占用时自动避让、写入 runtime.json 并在 SIGTERM 时清理", async (t) => {
  const blocker = await occupyPort(t, "127.0.0.1", 0);
  const tmpData = makeTmpDir(t, "ps-t20-cli-");

  const child = spawn(process.execPath, [path.join(REPO_ROOT, "server/index.mjs")], {
    env: {
      ...process.env,
      PROJECTSHOW_HOST: "127.0.0.1",
      PROJECTSHOW_PORT: String(blocker.port),
      PROJECTSHOW_DATA_DIR: tmpData,
      PROJECTSHOW_DRY_RUN: "1",
      PROJECTSHOW_PORT_WATCH: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const out = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`CLI startup timeout: ${buf}`)), 6000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("[ProjectShow] listening on")) {
          clearTimeout(timer);
          resolve(buf);
        }
      });
      child.stderr.on("data", (chunk) => { buf += chunk.toString("utf8"); });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early (${code}): ${buf}`));
      });
    });

    const rt = readRuntimeState(tmpData);
    assert.ok(rt, "server/index.mjs must write data/runtime.json");
    assert.equal(rt.pid, child.pid);
    assert.equal(rt.preferredPort, blocker.port);
    assert.equal(rt.avoided, true);
    assert.notEqual(rt.port, blocker.port);
    assert.match(out, new RegExp(`http://127\\.0\\.0\\.1:${rt.port}`));

    const health = await verifyListenerHealth({ host: "127.0.0.1", port: rt.port, expectedPid: child.pid });
    assert.equal(health.ok, true);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }

  assert.equal(readRuntimeState(tmpData), null, "server/index.mjs should clean runtime.json on SIGTERM");
});

test("T20 巡检超时先复核，未发现冲突时保留监听，确认身份冲突后仍迁移", async t => {
  const dataDir = makeTmpDir(t, "ps-t20-reprobe-");
  const results = ["health_timeout", "ok", "health_timeout", "health_timeout", "foreign_pid", "ok"];
  const guard = createPortGuard({
    preferredPort: 0, dataDir, watchEnabled: false,
    createHttpServer: () => http.createServer(),
    probeHealth: async () => {
      const reason = results.shift();
      return reason === "ok" ? { ok: true } : { ok: false, reason };
    },
  });
  const { port } = await guard.start();
  t.after(() => guard.stop());
  assert.equal((await guard.inspectOnce()).ok, true);
  assert.equal(results.length, 4);
  assert.deepEqual(await guard.inspectOnce(), { ok: false, conflict: false, reason: "health_timeout" });
  assert.equal(readRuntimeState(dataDir).activePort, port);
  assert.equal(guard.getInfo().migrations, 0);
  const migrated = await guard.inspectOnce();
  assert.equal(migrated.reason, "foreign_pid");
  assert.equal(migrated.migrated, true);
  assert.notEqual(migrated.activePort, port);
  assert.equal(results.length, 0);
});
