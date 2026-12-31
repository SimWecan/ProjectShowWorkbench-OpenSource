import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/app.mjs";
import {
  isLoopbackHost,
  parsePortMigratedEvent,
  buildMigratedPageUrl,
  consumePortMigrationNotice,
  createRuntimePortSync,
} from "../web/floatbar/port-sync.js";
import {
  readRuntimeEndpointFile,
  resolveRuntimeEndpoint,
  loadLocalToken,
  callLocalApi,
  handleToolCall,
} from "../mcp-tools/mcp-server.mjs";
import {
  resolveHookEndpoint,
  postHookInteraction,
} from "../mcp-tools/hook.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("T22-1: web/floatbar/port-sync.js 校验回环地址、无感切源保留 hash、同源重连 SSE 与防旧 epoch 回退", async () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("192.168.1.9"), false);
  assert.equal(isLoopbackHost("evil.example"), false);

  // 拒绝非回环切源与非法端口
  const badHost = parsePortMigratedEvent(
    { host: "192.168.1.9", activePort: 7900, migrationEpoch: 1 },
    "http://127.0.0.1:7899"
  );
  assert.equal(badHost.ok, false);
  assert.equal(badHost.reason, "non_loopback_host");

  const badUrl = parsePortMigratedEvent(
    { url: "https://evil.example:7900", activePort: 7900, migrationEpoch: 1 },
    "http://127.0.0.1:7899"
  );
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.reason, "non_loopback_host");

  // 合法跨端口迁移：保留路径、查询与 #tasks hash，写入一次性提示标记并可消费清除
  const nextUrl = buildMigratedPageUrl(
    "http://127.0.0.1:7899/console?view=board#tasks",
    "http://127.0.0.1:7901",
    { previousPort: 7899, activePort: 7901 }
  );
  assert.equal(nextUrl, "http://127.0.0.1:7901/console?view=board&ps_port_migrated=7899-7901#tasks");

  let replacedTo = "";
  const notice = consumePortMigrationNotice({
    location: { href: nextUrl },
    history: {
      replaceState: (_s, _t, u) => {
        replacedTo = u;
      },
    },
  });
  assert.ok(notice);
  assert.equal(notice.previousPort, 7899);
  assert.equal(notice.activePort, 7901);
  assert.match(notice.message, /7899 → 7901/);
  assert.equal(replacedTo, "/console?view=board#tasks");

  // 同源迁移 -> 触发 SSE 重连但不整页跳转；低 epoch 丢弃
  let reconnected = 0;
  let navigatedUrl = "";
  const hostMessages = [];
  const notices = [];
  let beforeSwitchCount = 0;

  const sameOriginSync = createRuntimePortSync({
    getOrigin: () => "http://127.0.0.1:7899",
    getHref: () => "http://127.0.0.1:7899/console#inbox",
    navigate: (u) => {
      navigatedUrl = u;
    },
    notifyHost: (m) => hostMessages.push(m),
    onNotice: (m) => notices.push(m),
    onBeforeSwitch: () => {
      beforeSwitchCount += 1;
    },
    onReconnectSse: () => {
      reconnected += 1;
    },
    switchDelayMs: 0,
  });

  const sameRes = sameOriginSync.handleMigrationEvent({
    host: "127.0.0.1",
    activePort: 7899,
    previousPort: 7899,
    migrationEpoch: 2,
    fallbackReason: "refresh",
  });
  assert.equal(sameRes.ok, true);
  assert.equal(sameRes.action, "reconnect_sse");
  assert.equal(reconnected, 1);
  assert.equal(navigatedUrl, "");
  assert.equal(hostMessages[0].action, "runtime_port_migrated");
  assert.equal(notices.length, 1);

  // 旧 epoch 应被忽略
  const staleRes = sameOriginSync.handleMigrationEvent({
    host: "127.0.0.1",
    activePort: 7905,
    previousPort: 7899,
    migrationEpoch: 1,
  });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.reason, "stale_epoch");
  assert.equal(navigatedUrl, "");

  // 新 epoch 跨端口迁移 -> 先关闭旧 SSE 再无感切源
  const crossRes = sameOriginSync.handleMigrationEvent({
    host: "127.0.0.1",
    activePort: 7905,
    previousPort: 7899,
    migrationEpoch: 3,
    fallbackReason: "port_conflict",
  });
  assert.equal(crossRes.ok, true);
  assert.equal(crossRes.action, "switch_origin");
  assert.equal(beforeSwitchCount, 1);
  assert.equal(navigatedUrl, "http://127.0.0.1:7905/console?ps_port_migrated=7899-7905#inbox");

  // SSE 断线自检：通知宿主并探测 /api/runtime/endpoint 发现新端口自动切源
  let probeNav = "";
  const probeHostMsgs = [];
  const probeSync = createRuntimePortSync({
    getOrigin: () => "http://127.0.0.1:7899",
    getHref: () => "http://127.0.0.1:7899/floatbar",
    navigate: (u) => {
      probeNav = u;
    },
    notifyHost: (m) => probeHostMsgs.push(m),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ host: "127.0.0.1", activePort: 7912, previousPort: 7899, migrationEpoch: 4 }),
    }),
    switchDelayMs: 0,
  });
  const errRes = await probeSync.notifyStreamError();
  assert.equal(errRes.ok, true);
  assert.equal(errRes.action, "switch_origin");
  assert.equal(probeHostMsgs[0].action, "runtime_port_rediscover");
  assert.equal(probeNav, "http://127.0.0.1:7912/floatbar?ps_port_migrated=7899-7912");
});

test("T22-2: mcp-server.mjs 与 hook.mjs 从 data/runtime.json 动态发现端口，校验同机 PID，并在热迁移断连后自动切源重试", async () => {
  const dataDir = makeTempDir("ps-t22-mcp-");
  const app = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true });

  try {
    const started = await app.start();
    const livePort = started.port;

    // 1. 写入包含无效/非回环或死亡 PID 的 runtime.json 均应被安全忽略
    fs.writeFileSync(
      path.join(dataDir, "runtime.json"),
      JSON.stringify({ host: "192.168.1.10", activePort: livePort, pid: process.pid }),
      "utf8"
    );
    assert.equal(readRuntimeEndpointFile({ dataDir }), null);

    fs.writeFileSync(
      path.join(dataDir, "runtime.json"),
      JSON.stringify({ host: "127.0.0.1", activePort: livePort, pid: 99999999 }),
      "utf8"
    );
    assert.equal(readRuntimeEndpointFile({ dataDir }), null);

    // 2. 写入真实活跃 runtime.json -> mcp-server 与 hook 自动发现真实端口与 .token
    fs.writeFileSync(
      path.join(dataDir, "runtime.json"),
      JSON.stringify({
        host: "127.0.0.1",
        activePort: livePort,
        preferredPort: 7899,
        fallbackReason: "preferred_port_in_use",
        migrationEpoch: 1,
        pid: process.pid,
        url: `http://127.0.0.1:${livePort}`,
      }),
      "utf8"
    );

    const mcpEndpoint = resolveRuntimeEndpoint({ dataDir, env: {} });
    assert.equal(mcpEndpoint.source, "runtime.json");
    assert.equal(mcpEndpoint.activePort, livePort);
    assert.equal(mcpEndpoint.baseUrl, `http://127.0.0.1:${livePort}`);
    assert.equal(loadLocalToken({ dataDir, env: {} }), started.token);

    const hookEndpoint = resolveHookEndpoint({ "data-dir": dataDir }, { env: {} });
    assert.equal(hookEndpoint.source, "runtime.json");
    assert.equal(hookEndpoint.baseUrl, `http://127.0.0.1:${livePort}`);

    // 3. 真实本地 API 握手：无需传 PROJECTSHOW_URL 或 PROJECTSHOW_TOKEN，直接凭 runtime.json + .token 连通
    const projectsRes = await callLocalApi("GET", "/api/projects", null, { dataDir, env: {} });
    assert.equal(projectsRes.status, 200);
    assert.equal(projectsRes.data.ok, true);
    assert.equal(projectsRes.baseUrl, `http://127.0.0.1:${livePort}`);

    const claimRes = await handleToolCall("td_claim_task", { clientId: "Codex" }, { dataDir, env: {} });
    assert.ok(Array.isArray(claimRes.content));
    const claimBody = JSON.parse(claimRes.content[0].text);
    assert.equal(typeof claimBody, "object");

    // 4. 模拟旧端口已关闭（热迁移后）但调用方仍持有旧 URL：callLocalApi 与 postHookInteraction 应重读 runtime.json 并自动切源重试成功
    const stalePort = 1; // 不可达回环端口
    const retriedMcp = await callLocalApi("GET", "/api/projects", null, {
      dataDir,
      env: { PROJECTSHOW_URL: `http://127.0.0.1:${stalePort}` },
    });
    assert.equal(retriedMcp.status, 200);
    assert.equal(retriedMcp.data.ok, true);
    assert.equal(retriedMcp.baseUrl, `http://127.0.0.1:${livePort}`);

    const attemptedUrls = [];
    const hookResp = await postHookInteraction(
      { clientId: "Codex", kind: "permission", title: "test" },
      {
        args: { "data-dir": dataDir, url: `http://127.0.0.1:${stalePort}` },
        env: {},
        fetchImpl: async (url) => {
          attemptedUrls.push(url);
          if (url.includes(`:${stalePort}/`)) {
            throw new Error("ECONNREFUSED");
          }
          return {
            status: 200,
            text: async () => JSON.stringify({ ok: true, decision: { action: "allow_once" } }),
          };
        },
      }
    );
    assert.equal(hookResp.status, 200);
    assert.deepEqual(attemptedUrls, [
      `http://127.0.0.1:${stalePort}/api/interactions/wait`,
      `http://127.0.0.1:${livePort}/api/interactions/wait`,
    ]);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T22-3: 控制台、悬浮条与 macOS/Windows 桌面宿主均接入动态端口寻址与热迁移同步契约", () => {
  const consoleJs = fs.readFileSync(path.join(REPO_ROOT, "web/console/main.js"), "utf8");
  const floatbarJs = fs.readFileSync(path.join(REPO_ROOT, "web/floatbar/main.js"), "utf8");
  const macHost = fs.readFileSync(path.join(REPO_ROOT, "hosts/mac/ProjectShowHost.swift"), "utf8");
  const macCapture = fs.readFileSync(path.join(REPO_ROOT, "hosts/mac/InspirationCapture.swift"), "utf8");
  const winHost = fs.readFileSync(path.join(REPO_ROOT, "hosts/win/ProjectShowHost.ps1"), "utf8");

  // 控制台与悬浮条接线检查
  assert.match(consoleJs, /\/web\/floatbar\/port-sync\.js/);
  assert.match(consoleJs, /runtime\.port_migrated/);
  assert.match(consoleJs, /consumePortMigrationNotice/);
  assert.match(floatbarJs, /\/web\/floatbar\/port-sync\.js/);
  assert.match(floatbarJs, /runtime\.port_migrated/);
  assert.match(floatbarJs, /consumePortMigrationNotice/);

  // macOS 宿主接线检查
  assert.match(macHost, /discoverRuntimeBaseUrl/);
  assert.match(macHost, /runtime\.json/);
  assert.match(macHost, /isLocalPidRunning/);
  assert.match(macHost, /runtime_port_migrated/);
  assert.match(macHost, /runtime_port_rediscover/);
  assert.match(macHost, /switchRuntimeBaseUrl/);
  assert.match(macCapture, /discoverRuntimeBaseUrl/);
  assert.match(macCapture, /func updateBaseUrl/);

  // Windows 宿主接线检查
  assert.match(winHost, /Get-ProjectShowRuntimeUrl/);
  assert.match(winHost, /runtime\.json/);
  assert.match(winHost, /Sync-RuntimeBaseUrl/);
  assert.match(winHost, /Close-TaskStream/);
  assert.match(winHost, /Test-LoopbackHost/);
});
