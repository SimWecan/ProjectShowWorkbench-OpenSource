import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { createSecurity, isLoopbackAddress, isLocalPidAlive, RUNTIME_SERVICE_NAME } from "../server/core/security.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpGetJson(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: "close",
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = { raw: text };
          }
          resolve({ status: res.statusCode, headers: res.headers, data });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function reserveLoopbackPort() {
  return new Promise((resolve, reject) => {
    const blocker = net.createServer();
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", () => {
      const addr = blocker.address();
      resolve({
        blocker,
        port: typeof addr === "object" && addr ? addr.port : 0,
        close: () => new Promise((done) => blocker.close(done)),
      });
    });
  });
}

function connectSse(port, authValue) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buffer = "";
    let closed = false;
    let closeResolve;
    const closedPromise = new Promise((r) => {
      closeResolve = r;
    });
    const waiters = [];

    function dispatchEvent(evt) {
      events.push(evt);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.eventName === evt.event) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(evt);
        }
      }
    }

    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/stream",
        method: "GET",
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          "x-ps-token": authValue,
          Accept: "text/event-stream",
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`SSE failed with HTTP ${res.statusCode}`));
        }
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let idx;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const rawFrame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!rawFrame.trim() || rawFrame.startsWith(":")) continue;
            let eventName = "message";
            const dataLines = [];
            for (const line of rawFrame.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            const rawData = dataLines.join("\n");
            let parsed = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {}
            dispatchEvent({
              event: eventName,
              data: parsed,
              receivedBeforeClose: !closed,
            });
          }
        });
        res.on("end", () => {
          closed = true;
          closeResolve();
        });
        res.on("close", () => {
          closed = true;
          closeResolve();
        });

        resolve({
          events,
          closedPromise,
          waitForEvent(eventName, timeoutMs = 4000) {
            const existing = events.find((e) => e.event === eventName);
            if (existing) return Promise.resolve(existing);
            return new Promise((resEvt, rejEvt) => {
              const timer = setTimeout(() => {
                rejEvt(new Error(`Timed out waiting for SSE event: ${eventName}`));
              }, timeoutMs);
              waiters.push({ eventName, resolve: resEvt, timer });
            });
          },
          close() {
            req.destroy();
          },
        });
      }
    );
    req.on("error", (err) => {
      if (!closed) {
        closed = true;
        closeResolve();
      }
      reject(err);
    });
    req.end();
  });
}

test("T21-1: /health 与 GET /api/runtime/endpoint 暴露端口公告与优选端口回退原因且不泄露凭据", async () => {
  const occupied = await reserveLoopbackPort();
  const dataDir = makeTempDir("ps-t21-fallback-");
  const app = createApp({
    host: "127.0.0.1",
    port: occupied.port,
    preferredPort: occupied.port,
    dataDir,
    dryRunLaunch: true,
  });

  try {
    const info = await app.start();
    assert.notEqual(info.activePort, occupied.port);
    assert.equal(info.preferredPort, occupied.port);
    assert.equal(info.fallbackReason, "preferred_port_in_use");
    assert.equal(info.migrationEpoch, 0);

    // 1. 公开 /health 不需要鉴权，暴露核心端口公告字段，绝不泄露 token 或 tokenProof
    const health = await httpGetJson(info.activePort, "/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.service, RUNTIME_SERVICE_NAME);
    assert.equal(health.data.pid, process.pid);
    assert.equal(health.data.activePort, info.activePort);
    assert.equal(health.data.preferredPort, occupied.port);
    assert.equal(health.data.fallbackReason, "preferred_port_in_use");
    assert.equal(health.data.migrationEpoch, 0);
    assert.equal(health.data.token, undefined);
    assert.equal(health.data.tokenProof, undefined);

    // 2. /api/runtime/endpoint 必须鉴权，无令牌返回 401
    const unauth = await httpGetJson(info.activePort, "/api/runtime/endpoint");
    assert.equal(unauth.status, 401);

    const wrongCred = await httpGetJson(info.activePort, "/api/runtime/endpoint", {
      "x-ps-token": ["wrong", "cred", "value"].join("_"),
    });
    assert.equal(wrongCred.status, 401);

    // 3. 携带有效令牌通过三种方式（Header / Bearer / Cookie）均可获取含防伪签名的端点公告
    const viaHeader = await httpGetJson(info.activePort, "/api/runtime/endpoint", {
      "x-ps-token": info.token,
    });
    assert.equal(viaHeader.status, 200);
    assert.equal(viaHeader.data.ok, true);
    assert.equal(viaHeader.data.activePort, info.activePort);
    assert.equal(viaHeader.data.preferredPort, occupied.port);
    assert.equal(viaHeader.data.fallbackReason, "preferred_port_in_use");
    assert.equal(viaHeader.data.migrationEpoch, 0);
    assert.equal(viaHeader.data.pid, process.pid);
    assert.equal(viaHeader.data.verified.loopbackOnly, true);
    assert.equal(viaHeader.data.verified.pidMatchesLocalProcess, true);
    assert.equal(viaHeader.data.verified.tokenVerified, true);
    assert.equal(typeof viaHeader.data.tokenProof, "string");
    assert.ok(viaHeader.data.tokenProof.length === 64);

    const proofCheck = app.security.verifyRuntimeProof(viaHeader.data, {
      expectedPid: process.pid,
      expectedPort: info.activePort,
      minEpoch: 0,
    });
    assert.equal(proofCheck.ok, true);

    const viaBearer = await httpGetJson(
      info.activePort,
      `/api/runtime/endpoint?expectedPid=${process.pid}`,
      { Authorization: `Bearer ${info.token}` }
    );
    assert.equal(viaBearer.status, 200);

    const viaCookie = await httpGetJson(info.activePort, "/api/runtime/endpoint", {
      Cookie: `ps_token=${encodeURIComponent(info.token)}`,
    });
    assert.equal(viaCookie.status, 200);

    // 4. expectedPid 不匹配时返回 409 PID_MISMATCH（防端口劫持）
    const mismatchPid = await httpGetJson(
      info.activePort,
      `/api/runtime/endpoint?expectedPid=${process.pid + 99999}`,
      { "x-ps-token": info.token }
    );
    assert.equal(mismatchPid.status, 409);
    assert.equal(mismatchPid.data.ok, false);
    assert.equal(mismatchPid.data.code, "PID_MISMATCH");
    assert.equal(mismatchPid.data.actualPid, process.pid);
  } finally {
    await app.stop();
    await occupied.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T21-2: 同机 PID 与 Token HMAC 防伪校验拦截非回环、伪造签名、降级 Epoch 与本机劫持假服务", async () => {
  const dataDir = makeTempDir("ps-t21-security-");
  const testSecret = ["t21", "unit", "auth", Date.now().toString(16)].join("_");
  const security = createSecurity({ dataDir, token: testSecret });

  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("localhost"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("0.0.0.0"), false);
  assert.equal(isLoopbackAddress("192.168.1.50"), false);
  assert.equal(isLocalPidAlive(process.pid), true);
  assert.equal(isLocalPidAlive(99999999), false);

  const validEndpoint = {
    service: RUNTIME_SERVICE_NAME,
    host: "127.0.0.1",
    activePort: 17899,
    preferredPort: 7899,
    migrationEpoch: 2,
    pid: process.pid,
    tokenProof: security.signRuntimeProof({
      host: "127.0.0.1",
      activePort: 17899,
      preferredPort: 7899,
      migrationEpoch: 2,
      pid: process.pid,
    }),
  };

  assert.equal(
    security.verifyRuntimeProof(validEndpoint, { expectedPid: process.pid, minEpoch: 2 }).ok,
    true
  );

  // 非回环主机拒绝
  const badHost = security.verifyRuntimeProof({ ...validEndpoint, host: "192.168.1.50" });
  assert.equal(badHost.ok, false);
  assert.equal(badHost.reason, "non_loopback_host");

  // 伪造签名拒绝
  const badProof = security.verifyRuntimeProof({
    ...validEndpoint,
    tokenProof: "0".repeat(64),
  });
  assert.equal(badProof.ok, false);
  assert.equal(badProof.reason, "invalid_token_proof");

  // PID 不匹配拒绝
  const badPid = security.verifyRuntimeProof(validEndpoint, {
    expectedPid: process.pid + 1,
  });
  assert.equal(badPid.ok, false);
  assert.equal(badPid.reason, "pid_mismatch");

  // Epoch 降级回放拒绝
  const badEpoch = security.verifyRuntimeProof(validEndpoint, {
    expectedPid: process.pid,
    minEpoch: 3,
  });
  assert.equal(badEpoch.ok, false);
  assert.equal(badEpoch.reason, "epoch_downgrade");

  // 启动一个本机假冒 HTTP 服务模拟端口劫持：返回伪造 tokenProof，应被 verifyEndpointLive 拦截
  const rogueServer = http.createServer((_req, res) => {
    const body = JSON.stringify({
      ok: true,
      service: RUNTIME_SERVICE_NAME,
      host: "127.0.0.1",
      activePort: roguePort,
      preferredPort: 7899,
      migrationEpoch: 5,
      pid: process.pid,
      tokenProof: "f".repeat(64),
    });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  });

  let roguePort = 0;
  await new Promise((resolve) => {
    rogueServer.listen(0, "127.0.0.1", () => {
      const addr = rogueServer.address();
      roguePort = typeof addr === "object" && addr ? addr.port : 0;
      resolve();
    });
  });

  try {
    const rogueCheck = await security.verifyEndpointLive({
      host: "127.0.0.1",
      port: roguePort,
      expectedPid: process.pid,
      minEpoch: 1,
    });
    assert.equal(rogueCheck.ok, false);
    assert.equal(rogueCheck.reason, "invalid_token_proof");
  } finally {
    await new Promise((resolve) => rogueServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T21-3: 热迁移先校验同机 PID+Token，再于排空旧监听前通过 SSE 广播 runtime.port_migrated；防劫持失败则中止迁移", async () => {
  const dataDir = makeTempDir("ps-t21-migrate-");
  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    preferredPort: 7899,
    dataDir,
    dryRunLaunch: true,
  });

  let sseClient = null;
  try {
    const started = await app.start();
    const oldPort = started.activePort;

    // 1. 建立旧端口 SSE 连接并确认 hello 携带 runtimeEndpoint
    sseClient = await connectSse(oldPort, started.token);
    const helloEvt = await sseClient.waitForEvent("hello", 3000);
    assert.equal(helloEvt.data.runtimeEndpoint.activePort, oldPort);
    assert.equal(helloEvt.data.runtimeEndpoint.preferredPort, 7899);
    assert.equal(helloEvt.data.runtimeEndpoint.migrationEpoch, 0);

    // 2. 模拟端口劫持检测失败：migratePort 必须中止，不广播 runtime.port_migrated，且旧端口保持不变
    const aborted = await app.migratePort({
      targetPort: 0,
      fallbackReason: "simulated_hijack",
      verifyEndpoint: async () => ({ ok: false, reason: "pid_mismatch" }),
    });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.migrated, false);
    assert.equal(aborted.phase, "verify");
    assert.equal(aborted.error, "pid_mismatch");
    assert.equal(aborted.activePort, oldPort);
    assert.equal(aborted.migrationEpoch, 0);
    assert.equal(
      sseClient.events.some((e) => e.event === "runtime.port_migrated"),
      false
    );

    const healthStillOld = await httpGetJson(oldPort, "/health");
    assert.equal(healthStillOld.status, 200);
    assert.equal(healthStillOld.data.activePort, oldPort);
    assert.equal(healthStillOld.data.migrationEpoch, 0);

    // 3. 真实安全热迁移：默认使用 security.verifyEndpointLive 校验新端口 PID + Token HMAC
    const migratedEventPromise = sseClient.waitForEvent("runtime.port_migrated", 4000);
    const result = await app.migratePort({
      targetPort: 0,
      fallbackReason: "port_conflict",
      drainTimeoutMs: 1500,
    });

    assert.equal(result.ok, true);
    assert.equal(result.migrated, true);
    assert.equal(result.previousPort, oldPort);
    assert.notEqual(result.activePort, oldPort);
    assert.equal(result.preferredPort, 7899);
    assert.equal(result.fallbackReason, "port_conflict");
    assert.equal(result.migrationEpoch, 1);

    // 验证旧 SSE 客户端在旧监听排空关闭前收到了 runtime.port_migrated 事件
    const migratedEvt = await migratedEventPromise;
    assert.equal(migratedEvt.receivedBeforeClose, true);
    assert.equal(migratedEvt.data.previousPort, oldPort);
    assert.equal(migratedEvt.data.activePort, result.activePort);
    assert.equal(migratedEvt.data.preferredPort, 7899);
    assert.equal(migratedEvt.data.fallbackReason, "port_conflict");
    assert.equal(migratedEvt.data.migrationEpoch, 1);
    assert.equal(migratedEvt.data.pid, process.pid);

    // 客户端可使用本地 token 验证 SSE 迁移事件的防伪签名
    const sseProofCheck = app.security.verifyRuntimeProof(migratedEvt.data, {
      expectedPid: process.pid,
      expectedPort: result.activePort,
      minEpoch: 1,
    });
    assert.equal(sseProofCheck.ok, true);

    // 验证新端口上的 /health 与 /api/runtime/endpoint 均已切换到新 epoch
    const newHealth = await httpGetJson(result.activePort, "/health");
    assert.equal(newHealth.status, 200);
    assert.equal(newHealth.data.activePort, result.activePort);
    assert.equal(newHealth.data.preferredPort, 7899);
    assert.equal(newHealth.data.fallbackReason, "port_conflict");
    assert.equal(newHealth.data.migrationEpoch, 1);

    const liveCheck = await app.security.verifyEndpointLive({
      host: "127.0.0.1",
      port: result.activePort,
      expectedPid: process.pid,
      minEpoch: 1,
    });
    assert.equal(liveCheck.ok, true);
    assert.equal(liveCheck.endpoint.activePort, result.activePort);
    assert.equal(liveCheck.endpoint.migrationEpoch, 1);

    // 验证审计事件已落盘且不含 tokenProof 明文
    const auditEvents = app.orchestrator.storage.readEvents(50);
    const migrateAudit = auditEvents.find((e) => e.type === "runtime.port_migrated");
    assert.ok(migrateAudit);
    assert.equal(migrateAudit.previousPort, oldPort);
    assert.equal(migrateAudit.activePort, result.activePort);
    assert.equal(migrateAudit.migrationEpoch, 1);
    assert.equal(migrateAudit.tokenProof, undefined);

    // 验证旧端口已完成排空关闭
    await assert.rejects(() => httpGetJson(oldPort, "/health"));
  } finally {
    sseClient?.close();
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
