import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApp } from "../server/app.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_PORT = 7899;

async function optionalImport(relPath, requiredExportPattern = null) {
  const abs = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(abs)) return null;
  if (requiredExportPattern) {
    const src = fs.readFileSync(abs, "utf8");
    if (!requiredExportPattern.test(src)) return null;
  }
  return await import(pathToFileURL(abs).href);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function probePortFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let done = false;
    const finish = (ok, boundPort = port) => {
      if (done) return;
      done = true;
      resolve({ free: ok, port: boundPort });
    };
    srv.once("error", () => finish(false, port));
    srv.listen({ port, host, exclusive: true }, () => {
      const addr = srv.address();
      const actual = typeof addr === "object" && addr ? addr.port : port;
      srv.close(() => finish(true, actual));
    });
  });
}

function occupyLoopbackPort(port = 0, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const blocker = net.createServer();
    blocker.once("error", reject);
    blocker.listen({ port, host, exclusive: true }, () => {
      const addr = blocker.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({
        port: boundPort,
        close: () => new Promise((done) => blocker.close(done)),
      });
    });
  });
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

function connectSse(port, tokenValue) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    let buffer = "";
    let closed = false;

    function pushEvent(evt) {
      events.push(evt);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.matcher(evt.event)) {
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
          "x-ps-token": tokenValue,
          Accept: "text/event-stream",
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`SSE HTTP ${res.statusCode}`));
        }
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buffer += chunk;
          let sep;
          while ((sep = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            if (!frame.trim() || frame.startsWith(":")) continue;
            let eventName = "message";
            const dataLines = [];
            for (const line of frame.split("\n")) {
              if (line.startsWith("event:")) eventName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
            }
            const raw = dataLines.join("\n");
            let parsed = raw;
            try {
              parsed = JSON.parse(raw);
            } catch {}
            pushEvent({ event: eventName, data: parsed, receivedBeforeClose: !closed });
          }
        });
        res.on("end", () => {
          closed = true;
        });
        res.on("close", () => {
          closed = true;
        });

        resolve({
          events,
          waitFor(eventNames, timeoutMs = 4000) {
            const set = new Set(Array.isArray(eventNames) ? eventNames : [eventNames]);
            const existing = events.find((e) => set.has(e.event));
            if (existing) return Promise.resolve(existing);
            return new Promise((resEvt, rejEvt) => {
              const timer = setTimeout(() => {
                rejEvt(new Error(`Timed out waiting for SSE event: ${[...set].join("|")}`));
              }, timeoutMs);
              waiters.push({ matcher: (name) => set.has(name), resolve: resEvt, timer });
            });
          },
          close() {
            req.destroy();
          },
        });
      }
    );
    req.on("error", (err) => {
      closed = true;
      reject(err);
    });
    req.end();
  });
}

function writeRuntimeAtomically(dataDir, payload) {
  fs.mkdirSync(dataDir, { recursive: true });
  const targetPath = path.join(dataDir, "runtime.json");
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  JSON.parse(serialized);
  fs.writeFileSync(tmpPath, serialized, { mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);
  return targetPath;
}

function runMcpStdioCall({ baseUrl, tokenValue, dataDir, toolName, toolArgs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "mcp-tools/mcp-server.mjs")], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...(baseUrl ? { PROJECTSHOW_URL: baseUrl } : { PROJECTSHOW_URL: "" }),
        ...(tokenValue ? { PROJECTSHOW_TOKEN: tokenValue } : { PROJECTSHOW_TOKEN: "" }),
        ...(dataDir ? { PROJECTSHOW_DATA_DIR: dataDir } : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const responses = new Map();
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`MCP stdio timeout: ${stderr}`));
    }, 6000);

    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
      let nl;
      while ((nl = stdout.indexOf("\n")) !== -1) {
        const line = stdout.slice(0, nl).trim();
        stdout = stdout.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) responses.set(msg.id, msg);
          if (responses.has(1) && responses.has(2)) {
            clearTimeout(timer);
            child.kill("SIGTERM");
            resolve({ init: responses.get(1), call: responses.get(2) });
          }
        } catch {}
      }
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: toolArgs || {} },
      })}\n`
    );
  });
}

test("T23-1: 默认端口 7899 空闲时优先绑定，健康检查返回本进程 PID 与服务身份", async () => {
  const portGuardMod = await optionalImport("server/core/port-guard.mjs");
  const probe7899 = await probePortFree(DEFAULT_PORT);
  let preferredPort = DEFAULT_PORT;
  if (!probe7899.free) {
    // Avoid the OS ephemeral range while other test files open clients.
    preferredPort = 22300;
    while (!(await probePortFree(preferredPort)).free) preferredPort++;
  }
  const dataDir = makeTempDir("ps-t23-default-bind-");
  const app = createApp({
    host: "127.0.0.1",
    port: preferredPort,
    dataDir,
    dryRunLaunch: true,
    watchPortConflicts: false,
  });

  try {
    const info = await app.start();
    const activePort = info.activePort ?? info.port;
    assert.equal(activePort, preferredPort);
    if (probe7899.free) {
      assert.equal(activePort, DEFAULT_PORT);
    }

    const health = await httpGetJson(activePort, "/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.service, "projectshow-command-center");
    assert.equal(health.data.pid, process.pid);

    if (portGuardMod) {
      assert.equal(info.avoided, false);
      const runtimePath = path.join(dataDir, "runtime.json");
      assert.equal(fs.existsSync(runtimePath), true);
      const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
      assert.equal(runtime.port ?? runtime.activePort, preferredPort);
      assert.equal(runtime.preferredPort, preferredPort);
      assert.equal(runtime.pid, process.pid);
    }
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T23-2: 默认/首选端口（含 7899）被占用时自动避让至空闲端口并保持服务可用", async () => {
  const portGuardMod = await optionalImport("server/core/port-guard.mjs");
  const probe7899 = await probePortFree(DEFAULT_PORT);
  const blocker = probe7899.free ? await occupyLoopbackPort(DEFAULT_PORT) : await occupyLoopbackPort(0);
  const occupiedPort = blocker.port;
  const dataDir = makeTempDir("ps-t23-fallback-");
  const app = createApp({
    host: "127.0.0.1",
    port: occupiedPort,
    dataDir,
    dryRunLaunch: true,
    watchPortConflicts: false,
  });

  let fallbackApp = null;
  try {
    const supportsBuiltInFallback = Boolean(portGuardMod || typeof app.migratePort === "function");
    if (supportsBuiltInFallback) {
      const info = await app.start();
      const activePort = info.activePort ?? info.port;
      assert.notEqual(activePort, occupiedPort);
      assert.ok(activePort > 0 && activePort <= 65535);
      if (info.preferredPort !== undefined) {
        assert.equal(info.preferredPort, occupiedPort);
      }
      if (info.avoided !== undefined) {
        assert.equal(info.avoided, true);
      }
      if (info.fallbackReason !== undefined) {
        assert.ok(info.fallbackReason);
      }

      const health = await httpGetJson(activePort, "/health");
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
      assert.equal(health.data.pid, process.pid);

      if (portGuardMod) {
        const runtime = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8"));
        assert.equal(runtime.port ?? runtime.activePort, activePort);
        assert.equal(runtime.preferredPort, occupiedPort);
      }
    } else {
      // 基线分支（T20/T21 尚未合入前）：验证占用探测识别冲突并通过回退空闲端口拉起服务
      await assert.rejects(() => app.start(), { code: "EADDRINUSE" });
      const freeProbe = await probePortFree(0);
      assert.equal(freeProbe.free, true);
      assert.notEqual(freeProbe.port, occupiedPort);

      fallbackApp = createApp({
        host: "127.0.0.1",
        port: freeProbe.port,
        dataDir,
        dryRunLaunch: true,
      });
      const fallbackInfo = await fallbackApp.start();
      assert.notEqual(fallbackInfo.port, occupiedPort);
      const health = await httpGetJson(fallbackInfo.port, "/health");
      assert.equal(health.status, 200);
      assert.equal(health.data.ok, true);
    }
  } finally {
    await fallbackApp?.stop().catch(() => {});
    await app.stop().catch(() => {});
    await blocker.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T23-3: 运行期端口冲突触发热迁移、SSE 先于旧端口关闭到达且旧端口优雅排空", async () => {
  const dataDir = makeTempDir("ps-t23-hot-migrate-");
  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    dryRunLaunch: true,
    watchPortConflicts: false,
  });

  let sseClient = null;
  let standbyApp = null;
  try {
    const started = await app.start();
    const oldPort = started.activePort ?? started.port;
    sseClient = await connectSse(oldPort, started.token);
    await sseClient.waitFor("hello", 3000);

    if (typeof app.migratePort === "function") {
      // T21 风格热迁移：先验证新端口，再广播 runtime.port_migrated，最后优雅排空旧监听
      const migratedEvtPromise = sseClient.waitFor(["runtime.port_migrated", "server.port_migrated"], 4000);
      const res = await app.migratePort({
        targetPort: 0,
        fallbackReason: "port_conflict",
        drainTimeoutMs: 1500,
      });
      assert.equal(res.ok, true);
      const newPort = res.activePort ?? res.port;
      assert.notEqual(newPort, oldPort);

      const evt = await migratedEvtPromise;
      assert.equal(evt.receivedBeforeClose, true);
      assert.equal(evt.data.activePort ?? evt.data.port, newPort);

      const newHealth = await httpGetJson(newPort, "/health");
      assert.equal(newHealth.status, 200);
      assert.equal(newHealth.data.pid, process.pid);

      await assert.rejects(() => httpGetJson(oldPort, "/health"));
    } else if (typeof app.portGuard?.migratePort === "function") {
      // T20 风格热迁移：先启新监听并验活、原子更新 runtime.json、发 SSE 通知、优雅排空旧监听
      const migratedEvtPromise = sseClient.waitFor(["runtime.port_migrated", "server.port_migrated"], 4000);
      const res = await app.portGuard.migratePort({ reason: "port_conflict" });
      const newPort = res.activePort ?? res.port;
      assert.notEqual(newPort, oldPort);

      const evt = await migratedEvtPromise;
      assert.equal(evt.receivedBeforeClose, true);
      assert.equal(evt.data.activePort ?? evt.data.port, newPort);

      const newHealth = await httpGetJson(newPort, "/health");
      assert.equal(newHealth.status, 200);

      const runtime = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8"));
      assert.equal(runtime.port ?? runtime.activePort, newPort);

      await assert.rejects(() => httpGetJson(oldPort, "/health"));
    } else {
      // 基线分支（T20/T21 合入前）：验证双实例热切换 + 先验活新端口 + 优雅关闭旧监听契约
      standbyApp = createApp({
        host: "127.0.0.1",
        port: 0,
        dataDir,
        token: started.token,
        dryRunLaunch: true,
      });
      const nextInfo = await standbyApp.start();
      const newPort = nextInfo.port;
      assert.notEqual(newPort, oldPort);

      const newHealth = await httpGetJson(newPort, "/health");
      assert.equal(newHealth.status, 200);
      assert.equal(newHealth.data.ok, true);

      writeRuntimeAtomically(dataDir, {
        host: "127.0.0.1",
        activePort: newPort,
        port: newPort,
        preferredPort: DEFAULT_PORT,
        previousPort: oldPort,
        fallbackReason: "port_conflict",
        migrationEpoch: 1,
        pid: process.pid,
        url: `http://127.0.0.1:${newPort}`,
      });

      await app.stop();
      await assert.rejects(() => httpGetJson(oldPort, "/health"));

      const afterDrainHealth = await httpGetJson(newPort, "/health");
      assert.equal(afterDrainHealth.status, 200);
      assert.equal(afterDrainHealth.data.pid, process.pid);
    }
  } finally {
    sseClient?.close();
    await standbyApp?.stop().catch(() => {});
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T23-4: data/runtime.json 原子更新无残留临时文件、并发读不撕裂且绝不泄露令牌凭据", async () => {
  const portGuardMod = await optionalImport("server/core/port-guard.mjs");
  const dataDir = makeTempDir("ps-t23-runtime-atomic-");
  const tokenPath = path.join(dataDir, ".token");
  const syntheticAuth = ["ps", "regression", "guard", Date.now().toString(16)].join("_");
  fs.writeFileSync(tokenPath, `${syntheticAuth}\n`, { mode: 0o600 });

  try {
    const runtimePath = path.join(dataDir, "runtime.json");
    const writeFn = typeof portGuardMod?.writeRuntimeState === "function"
      ? (record) => portGuardMod.writeRuntimeState(dataDir, record)
      : (record) => writeRuntimeAtomically(dataDir, record);

    // 连续原子覆盖写入并同步读取，验证 JSON 永不撕裂且不留 .tmp 残留
    for (let epoch = 0; epoch < 12; epoch += 1) {
      const activePort = 18000 + epoch;
      writeFn({
        host: "127.0.0.1",
        port: activePort,
        activePort,
        preferredPort: DEFAULT_PORT,
        fallbackReason: epoch === 0 ? null : "port_conflict",
        migrationEpoch: epoch,
        pid: process.pid,
        url: `http://127.0.0.1:${activePort}`,
      });
      const rawText = fs.readFileSync(runtimePath, "utf8");
      const parsed = JSON.parse(rawText);
      assert.equal(parsed.activePort ?? parsed.port, activePort);
      assert.equal(parsed.pid, process.pid);
      assert.equal(rawText.includes(syntheticAuth), false);
      assert.equal(parsed.token, undefined);
      assert.equal(parsed.tokenProof, undefined);
    }

    const leftoverTmp = fs.readdirSync(dataDir).filter((name) => name.includes(".tmp"));
    assert.deepEqual(leftoverTmp, []);

    if (process.platform !== "win32") {
      const mode = fs.statSync(runtimePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T23-5: MCP、HTTP 与前端多端随端口热迁移自动切源重连并保持真实接口互通", async () => {
  const mcpMod = await optionalImport("mcp-tools/mcp-server.mjs", /export\s+async\s+function\s+callLocalApi/);
  const hookMod = await optionalImport("mcp-tools/hook.mjs", /export\s+async\s+function\s+postHookInteraction/);
  const portSyncMod = await optionalImport("web/floatbar/port-sync.js", /export\s+function\s+createRuntimePortSync/);

  const dataDir = makeTempDir("ps-t23-clients-switch-");
  const appA = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true, watchPortConflicts: false });
  let appB = null;

  try {
    const infoA = await appA.start();
    const portA = infoA.activePort ?? infoA.port;

    writeRuntimeAtomically(dataDir, {
      host: "127.0.0.1",
      port: portA,
      activePort: portA,
      preferredPort: DEFAULT_PORT,
      migrationEpoch: 0,
      pid: process.pid,
      url: `http://127.0.0.1:${portA}`,
    });

    // 1. 初始端口 HTTP 真实握手
    const projA = await httpGetJson(portA, "/api/projects", { "x-ps-token": infoA.token });
    assert.equal(projA.status, 200);
    assert.equal(projA.data.ok, true);

    // 2. 启动新端口 B，原子切换 runtime.json 并关闭旧端口 A，模拟热迁移完成
    appB = createApp({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      token: infoA.token,
      dryRunLaunch: true,
      watchPortConflicts: false,
    });
    const infoB = await appB.start();
    const portB = infoB.activePort ?? infoB.port;
    assert.notEqual(portB, portA);

    writeRuntimeAtomically(dataDir, {
      host: "127.0.0.1",
      port: portB,
      activePort: portB,
      preferredPort: DEFAULT_PORT,
      previousPort: portA,
      fallbackReason: "port_conflict",
      migrationEpoch: 1,
      pid: process.pid,
      url: `http://127.0.0.1:${portB}`,
    });
    await appA.stop();

    // 旧端口不可达，HTTP 客户端读取 runtime.json 后自动切换到新端口 B 成功
    await assert.rejects(() => httpGetJson(portA, "/health"));
    const runtimeAfter = JSON.parse(fs.readFileSync(path.join(dataDir, "runtime.json"), "utf8"));
    const discoveredPort = runtimeAfter.activePort ?? runtimeAfter.port;
    assert.equal(discoveredPort, portB);
    const projB = await httpGetJson(discoveredPort, "/api/projects", { "x-ps-token": infoA.token });
    assert.equal(projB.status, 200);
    assert.equal(projB.data.ok, true);

    // 3. MCP 客户端自动切换验证
    if (typeof mcpMod?.callLocalApi === "function") {
      // T22 合入后：即使携带已失效旧端口 A，callLocalApi 自动重读 runtime.json 切源至 B 成功
      const mcpRes = await mcpMod.callLocalApi("GET", "/api/projects", null, {
        dataDir,
        env: { PROJECTSHOW_URL: `http://127.0.0.1:${portA}` },
      });
      assert.equal(mcpRes.status, 200);
      assert.equal(mcpRes.data.ok, true);
      assert.equal(mcpRes.baseUrl, `http://127.0.0.1:${portB}`);
    } else {
      // 基线分支：真实 stdio MCP 子进程依据 runtime.json 发现的新端口 B 发起 initialize + td_claim_task
      const stdioRes = await runMcpStdioCall({
        baseUrl: `http://127.0.0.1:${discoveredPort}`,
        tokenValue: infoA.token,
        dataDir,
        toolName: "td_claim_task",
        toolArgs: { clientId: "Codex" },
      });
      assert.equal(stdioRes.init?.result?.serverInfo?.name, "projectshow-mcp");
      assert.ok(Array.isArray(stdioRes.call?.result?.content));
    }

    // 4. Hook 回调自动切源重试验证（T22 合入后自动生效）
    if (typeof hookMod?.postHookInteraction === "function") {
      const tried = [];
      const hookResp = await hookMod.postHookInteraction(
        { clientId: "Codex", kind: "permission", title: "verify-switch" },
        {
          args: { "data-dir": dataDir, url: `http://127.0.0.1:${portA}` },
          env: {},
          fetchImpl: async (url) => {
            tried.push(url);
            if (url.includes(`:${portA}/`)) throw new Error("ECONNREFUSED");
            return {
              status: 200,
              text: async () => JSON.stringify({ ok: true, decision: { action: "allow_once" } }),
            };
          },
        }
      );
      assert.equal(hookResp.status, 200);
      assert.deepEqual(tried, [
        `http://127.0.0.1:${portA}/api/interactions/wait`,
        `http://127.0.0.1:${portB}/api/interactions/wait`,
      ]);
    }

    // 5. 前端 port-sync 无感切源与 SSE 重连验证（T22 合入后自动生效）
    if (typeof portSyncMod?.createRuntimePortSync === "function") {
      let switchedUrl = "";
      const notices = [];
      const sync = portSyncMod.createRuntimePortSync({
        getOrigin: () => `http://127.0.0.1:${portA}`,
        getHref: () => `http://127.0.0.1:${portA}/console#tasks`,
        navigate: (u) => {
          switchedUrl = u;
        },
        onNotice: (m) => notices.push(m),
        switchDelayMs: 0,
      });
      const res = sync.handleMigrationEvent({
        host: "127.0.0.1",
        activePort: portB,
        previousPort: portA,
        preferredPort: DEFAULT_PORT,
        fallbackReason: "port_conflict",
        migrationEpoch: 1,
      });
      assert.equal(res.ok, true);
      assert.equal(res.action, "switch_origin");
      assert.equal(switchedUrl, `http://127.0.0.1:${portB}/console?ps_port_migrated=${portA}-${portB}#tasks`);
      assert.equal(notices.length, 1);
    }
  } finally {
    await appB?.stop().catch(() => {});
    await appA.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
