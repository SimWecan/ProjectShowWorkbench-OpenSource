import test from "node:test";
import assert from "node:assert/strict";
import { decodeRate, LocalMetrics, readCompletion } from "../server/secretary/local-metrics.mjs";
import { modelReadout } from "../web/console/local-monitor.js";

function stream(events) {
  const text = events.map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join("");
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (const b of bytes) controller.enqueue(Uint8Array.of(b));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

test("P3.1 只用解码计时，跳过首 token 的无效瞬时速度及缺失值", () => {
  assert.equal(decodeRate({ predicted_per_second: 1e6, predicted_n: 1 }), null);
  assert.equal(decodeRate({ predicted_per_second: 66.55, predicted_n: 80, prompt_ms: 2000 }), 66.55);
  assert.equal(decodeRate({ predicted_n: 32, predicted_ms: 500 }), 64);
  assert.equal(decodeRate({ predicted_n: 3, predicted_ms: 0 }), null);
  assert.equal(decodeRate({ predicted_per_second: Infinity }), null);
  assert.equal(decodeRate(), null);
});

test("P3.1 跨字节解析中文流，监视器仅收到计数和速度，半截响应不可交付", async () => {
  const rows = [
    { content: "使", tokens_predicted: 1, timings: { predicted_per_second: 1e6 } },
    { content: "用", tokens_predicted: 2, timings: { predicted_per_second: 65.1 } },
    { content: "", stop: true, tokens_predicted: 2, prompt: "private", timings: { predicted_per_second: 65.1 } },
  ];
  const values = [];
  const result = await readCompletion(stream(rows), (...v) => values.push(v));
  assert.equal(result.content, "使用");
  assert.deepEqual(values, [[1, null], [2, 65.1]]);
  await assert.rejects(readCompletion(stream(rows.slice(0, 1)), () => {}), /不完整/);
  assert.equal((await readCompletion(Response.json({ content: "兼容" }))).content, "兼容");
});

test("P3.1 采样峰值与当前 RSS 分开，已取消的请求释放计时器且不沿用旧速度", async () => {
  const events = [];
  const samples = [1680000000, 1550000000];
  const monitor = new LocalMetrics("", data => events.push(data), async () => samples.shift() ?? null);
  assert.equal(monitor.snapshot().inference, null);
  const turn = monitor.begin(performance.now() - 100);
  turn.generating(741);
  turn.progress(2, 62);
  await new Promise(resolve => setImmediate(resolve));
  const result = await turn.finish("completed", { timings: { predicted_per_second: 67.1 }, tokens_predicted: 75 });
  assert.ok(result.latencyMs >= 100);
  assert.equal(result.tokensPerSecond, 67.1);
  assert.equal(result.peakRssBytes, 1680000000);
  assert.equal(result.rssBytes, 1550000000);
  assert.equal(events.find(e => e.inference.tokensPerSecond === 62).inference.phase, "generating");
  assert.equal(events[0].inference.inputTokens, null);
  const ui = modelReadout({ status: "sleeping", context: 4096 }, { ...monitor.snapshot(), rssBytes: 8900000 });
  assert.equal(ui.state, "休眠");
  assert.equal(ui.period, "上轮");
  assert.equal(ui.context, "741 / 4096");
  assert.equal(ui.rss, "8.9");
  assert.equal(ui.peak, "1680.0");
  const next = monitor.begin(performance.now());
  next.generating(2500);
  assert.equal(monitor.snapshot().inference.tokensPerSecond, null);
  await next.finish("cancelled");
  assert.equal(monitor.snapshot().inference.phase, "cancelled");
  assert.equal(modelReadout({ status: "ready" }, monitor.snapshot()).rate, "—");
  assert.equal(modelReadout({ status: "offline" }, null).rss, "—");
  assert.ok(events.every(e => e.costUsd === 0));
});

test("P3.1 并发等待的请求不会覆盖正在解码的请求", async () => {
  const monitor = new LocalMetrics("", null, async () => null);
  const active = monitor.begin(performance.now());
  active.generating(330);
  active.progress(3, 54);
  const queued = monitor.begin(performance.now());
  assert.equal(monitor.snapshot().inference.inputTokens, 330);
  await active.finish("completed");
  assert.equal(monitor.snapshot().inference.phase, "preparing");
  await queued.finish("failed");
  assert.equal(monitor.snapshot().inference.phase, "failed");
});
