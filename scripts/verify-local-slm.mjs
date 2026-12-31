// macOS integration benchmark. Does not touch the running ProjectShow instance.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const dir = "data/local-slm";
const port = 17892;
const base = `http://127.0.0.1:${port}`;
const idle = Number(process.env.PROJECTSHOW_SLM_IDLE_SECONDS || 60);
execFileSync("clang", ["-O2", "scripts/slm-memory.c", "-o", dir + "/slm-memory"]);
const report = { timestamp: new Date().toISOString(), idleSeconds: idle, sampleMs: 50, phases: {} };
const start = performance.now();
const log = fs.openSync(dir + "/verify.log", "w", 0o600);
const child = spawn("bash", ["scripts/start-local-slm.sh"], {
  env: { ...process.env, PROJECTSHOW_SLM_PORT: String(port) }, stdio: ["ignore", log, log],
});
fs.closeSync(log);
const exited = once(child, "exit");
const monitor = spawn(dir + "/slm-memory", [String(child.pid)]);
let phase = "load";
let latest;
let key;
createInterface({ input: monitor.stdout }).on("line", line => {
  const [rss, footprint, peak] = line.split(" ").map(Number);
  latest = { rss, footprint, peak };
  const stage = report.phases[phase] ??= { rssMax: 0, footprintMax: 0, samples: 0 };
  stage.samples++;
  stage.rssMax = Math.max(stage.rssMax, rss);
  stage.footprintMax = Math.max(stage.footprintMax, footprint);
});
async function request(path, body) {
  const r = await fetch(base + path, {
    method: body ? "POST" : "GET", signal: AbortSignal.timeout(60000),
    headers: { "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}) },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error(data.error?.message || r.statusText), { status: r.status });
  return data;
}
async function api(path, body) {
  for (let i = 0; ; i++) {
    try { return await request(path, body); }
    catch (error) {
      if (error.cause?.code !== "EADDRNOTAVAIL" || i >= 6) throw error;
      await delay(200);
    }
  }
}
async function chat() {
  const t = performance.now();
  const r = await api("/v1/chat/completions", {
    model: "projectshow-qwen3", temperature: 0, max_tokens: 48,
    messages: [{ role: "user", content: "请仅输出一个数字，17+25等于多少？" }],
  });
  assert.match(r.choices[0].message.content, /42/);
  return { elapsedMs: Math.round(performance.now() - t), ...r.usage, tokensPerSecond: r.timings.predicted_per_second };
}
try {
  while (true) {
    assert.equal(child.exitCode, null, "Server exited. See data/local-slm/verify.log");
    assert.ok(performance.now() - start < 90000, "Startup timeout");
    if ((await api("/health").catch(() => null))?.status === "ok") break;
    await delay(150);
  }
  key = fs.readFileSync(dir + "/.api-key", "utf8").trim();
  const props = await api("/props");
  report.loadMs = Math.round(performance.now() - start);
  report.build = props.build_info;
  report.quant = props.model_ftype;
  report.context = props.default_generation_settings.n_ctx;
  assert.equal(props.total_slots, 1);
  assert.equal(report.context, 4096);
  assert.equal(props.model_alias, "projectshow-qwen3");
  phase = "chat";
  report.first = await chat();
  phase = "long";
  // Use exact token IDs so tokenization cannot move the boundary.
  const { tokens } = await api("/tokenize", { content: " ProjectShow 本地模型验收。".repeat(1200) });
  assert.ok(tokens.length > 4096);
  const near = await api("/completion", { prompt: tokens.slice(0, 3968), n_predict: 64, temperature: 0, ignore_eos: true });
  report.near = { input: near.tokens_evaluated, output: near.tokens_predicted, truncated: near.truncated };
  assert.deepEqual(report.near, { input: 3968, output: 64, truncated: false });
  // Ask for more than the remaining 64 tokens to verify the hard stop.
  const long = await api("/completion", { prompt: tokens.slice(0, 4032), n_predict: 128, temperature: 0, ignore_eos: true });
  report.long = { input: long.tokens_evaluated, output: long.tokens_predicted, truncated: long.truncated };
  assert.equal(long.tokens_evaluated, 4032);
  assert.equal(long.tokens_predicted, 64);
  assert.equal(long.truncated, true);
  await assert.rejects(api("/completion", { prompt: tokens.slice(0, 4097), n_predict: 1 }), e => {
    report.overLimit = { status: e.status, reason: e.message.slice(0, 200) };
    return [400, 413].includes(e.status) && /context|exceed|too long/i.test(e.message);
  });
  const waitStart = performance.now();
  await delay(250);
  assert.ok(latest, "Memory monitor unavailable");
  report.active = latest;
  console.log("Loaded and tested", JSON.stringify(report));
  phase = "idleWait";
  while (!(await api("/props")).is_sleeping) {
    assert.ok(performance.now() - waitStart < (idle + 15) * 1000, "No idle unload");
    await delay(400);
  }
  report.sleepAfterMs = Math.round(performance.now() - waitStart);
  assert.ok(report.sleepAfterMs >= (idle - 2) * 1000);
  await delay(1500);
  phase = "sleep";
  await delay(500);
  report.asleep = latest;
  assert.ok((await api("/props")).is_sleeping);
  assert.ok(report.active.rss - report.asleep.rss > 500_000_000, "Weights still resident");
  phase = "wake";
  report.wake = await chat();
  await delay(200);
  const restored = await api("/props");
  assert.equal(restored.is_sleeping, false);
  assert.equal(restored.default_generation_settings.n_ctx, 4096);
  report.restored = latest;
  report.peakBytes = Math.max(latest.peak, ...Object.values(report.phases).map(p => p.rssMax));
  report.withinBudget = report.peakBytes <= 2_000_000_000;
  console.log(JSON.stringify(report, null, 2));
  fs.writeFileSync(dir + "/benchmark.json", JSON.stringify(report, null, 2) + "\n");
  assert.ok(report.withinBudget, "Over 2 GB");
} finally {
  if (child.exitCode === null) child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(timer);
  monitor.kill();
}
