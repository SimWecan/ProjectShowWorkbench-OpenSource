import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LocalSlmProvider } from "../server/secretary/local-slm.mjs";
import { modelReadout } from "../web/console/local-monitor.js";

function createMockSlmFixture(t, { rssBytes = 1_520_000_000, sleeping = false, standbyAfterMs = 15, keepaliveIntervalMs = 1000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lowpower-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "local-slm"), { recursive: true });
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "low-power-test-key");

  const mock = { sleeping, rssBytes, calls: [] };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = new URL(url).pathname;
    const body = options?.body ? JSON.parse(options.body) : null;
    mock.calls.push({ route, body });
    if (route === "/props") {
      return Response.json({
        model_alias: "projectshow-qwen3",
        total_slots: 1,
        is_sleeping: mock.sleeping,
        default_generation_settings: { n_ctx: 4096 },
      });
    }
    if (route === "/tokenize") {
      mock.sleeping = false;
      return Response.json({ tokens: [1] });
    }
    throw new Error(`Unexpected route: ${route}`);
  });

  const provider = new LocalSlmProvider({
    dataDir: dir,
    standbyAfterMs,
    keepaliveIntervalMs,
    rssLimitBytes: 2_000_000_000,
    readRss: async () => mock.rssBytes,
  });
  t.after(() => provider.dispose());
  return { provider, mock };
}

test("P3.5 start-local-slm.sh configures long-duration low-power resident wake and q8_0 KV cache", () => {
  const script = fs.readFileSync(new URL("../scripts/start-local-slm.sh", import.meta.url), "utf8");
  assert.match(script, /PROJECTSHOW_SLM_IDLE_SECONDS:-1800/);
  assert.match(script, /PROJECTSHOW_SLM_KV_TYPE:-q8_0/);
  assert.match(script, /--cache-type-k "\$kv_type" --cache-type-v "\$kv_type"/);
  assert.match(script, /--no-cache-idle-slots --no-cache-prompt/);
  assert.match(script, /--cache-ram 0/);
  assert.match(script, /--threads-http "\$http_threads"/);
});

test("P3.5 LocalSlmProvider transitions to low-power standby, sends lightweight keepalive pulse, and enforces RSS <= 2GB guard", async (t) => {
  const { provider, mock } = createMockSlmFixture(t, {
    sleeping: true,
    rssBytes: 1_580_000_000,
    standbyAfterMs: 25,
    keepaliveIntervalMs: 1000,
  });

  // 深度休眠态下 keepaliveTick 不强行唤醒模型
  const skipSleep = await provider.keepaliveTick({ force: true });
  assert.equal(skipSleep.skipped, "sleeping");
  assert.deepEqual(mock.calls.map((c) => c.route), ["/props"]);

  // 主动唤醒后进入热就绪态
  const woke = await provider.probeHandshake();
  assert.equal(woke.ok, true);
  assert.equal(woke.sleeping, false);
  assert.equal(woke.status, "ready");
  assert.equal(woke.keepalive.mode, "low_power_resident");
  assert.equal(woke.keepalive.kvCacheType, "q8_0");

  // 超过 standbyAfterMs 无新推理后，状态切换为低强度待命（standby）
  await new Promise((r) => setTimeout(r, 40));
  const st = await provider.status();
  assert.equal(st.ok, true);
  assert.equal(st.sleeping, false);
  assert.equal(st.status, "standby");
  assert.equal(st.powerMode, "low_power_standby");
  assert.equal(st.metrics.rssBytes, 1_580_000_000);

  // 低频保活心跳发送轻量单 token /tokenize，保持热驻留
  const beforeCalls = mock.calls.length;
  const ping = await provider.keepaliveTick({ now: Date.now() + 5000 });
  assert.equal(ping.ok, true);
  assert.equal(ping.pinged, true);
  assert.equal(ping.pings, 1);
  assert.equal(mock.calls.at(-1).route, "/tokenize");
  assert.deepEqual(mock.calls.at(-1).body, { content: "." });
  assert.ok(mock.calls.length > beforeCalls);

  // RSS 突破 2GB 硬护栏时，立即触发保护暂停保活脉冲，允许 llama-server 自然休眠释放内存
  mock.rssBytes = 2_150_000_000;
  const beforeGuardCalls = mock.calls.length;
  const guarded = await provider.keepaliveTick({ force: true });
  assert.equal(guarded.ok, false);
  assert.equal(guarded.guarded, true);
  assert.equal(guarded.reason, "rss_limit_exceeded");
  assert.equal(mock.calls.length, beforeGuardCalls, "RSS 超限时绝不可再发送唤醒心跳");
  assert.equal(provider.keepaliveInfo().rssGuardTriggered, true);
});

test("P3.5 local-monitor readout displays 「低强度待命」 vs 「推理中」 and RSS guard notice", () => {
  const standbyUi = modelReadout(
    {
      status: "standby",
      powerMode: "low_power_standby",
      context: 4096,
      idleSeconds: 1800,
      keepalive: { mode: "low_power_resident", rssGuardTriggered: false },
    },
    { rssBytes: 1_540_000_000, inference: null }
  );
  assert.equal(standbyUi.phase, "standby");
  assert.equal(standbyUi.state, "低强度待命");
  assert.equal(standbyUi.caption, "低强度保活热待命");
  assert.match(standbyUi.idle, /低功耗常驻.*30 分钟/);
  assert.equal(standbyUi.rss, "1540.0");

  // 推理开始时覆盖待命态，切换为「推理中」
  const activeUi = modelReadout(
    { status: "standby", powerMode: "low_power_standby", context: 4096, idleSeconds: 1800 },
    {
      rssBytes: 1_690_000_000,
      inference: { id: 1, phase: "generating", inputTokens: 640, outputTokens: 28, tokensPerSecond: 78.4, latencyMs: 360 },
    }
  );
  assert.equal(activeUi.phase, "generating");
  assert.equal(activeUi.state, "推理中");
  assert.equal(activeUi.rate, "78.4");

  // RSS 护栏触发提示
  const guardUi = modelReadout(
    {
      status: "standby",
      context: 4096,
      idleSeconds: 1800,
      keepalive: { mode: "low_power_resident", rssGuardTriggered: true },
    },
    { rssBytes: 2_050_000_000, inference: null }
  );
  assert.match(guardUi.idle, /RSS 超限降频/);
});
