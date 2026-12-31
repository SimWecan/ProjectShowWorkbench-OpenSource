import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import { createSecretaryEngine } from "../server/secretary/index.mjs";
import { LocalSlmProvider } from "../server/secretary/local-slm.mjs";
import { SecretaryProvider } from "../server/secretary/provider.mjs";
import { ExternalApiProvider } from "../server/secretary/external-api-provider.mjs";
import { conforms, planSchema } from "../server/secretary/plan-schema.mjs";

const plan = {
  intent: "explain", skillId: "skill.general_dispatch", confidence: 0.9,
  suggestedMember: "", rationale: "本地回答", refinedPrompt: "", directAnswer: "42",
  requiresPreApproval: false, steps: [], fileRefs: [], uiActions: [],
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-slm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "local-slm"));
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "local-fixture-only");
  const calls = [];
  const mock = { sleeping: true, context: 4096, plan, dir, calls };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = new URL(url).pathname;
    assert.equal(new URL(url).hostname, "127.0.0.1");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer local-fixture-only");
    const body = options.body && JSON.parse(options.body);
    calls.push({ route, body });
    if (route === "/props") return Response.json({
      model_alias: "projectshow-qwen3", total_slots: 1, is_sleeping: mock.sleeping,
      default_generation_settings: { n_ctx: mock.context },
    });
    mock.sleeping = false;
    if (route === "/apply-template") {
      return Response.json({ prompt: "template:" + body.messages.map(m => m.content).join("|") });
    }
    if (route === "/tokenize") return Response.json({ tokens: Array.from(body.content, c => c.codePointAt(0)) });
    assert.equal(route, "/completion");
    if (mock.onCompletion) return mock.onCompletion(options.signal);
    return Response.json({ content: JSON.stringify(mock.plan), tokens_predicted: 40, truncated: false });
  });
  return mock;
}

test("P1.2 两个后端共用契约，模型不能添加字段、虚构成员或越过建议档", () => {
  assert.ok(LocalSlmProvider.prototype instanceof SecretaryProvider);
  assert.ok(ExternalApiProvider.prototype instanceof SecretaryProvider);
  const schema = planSchema([{ name: "Worker" }], false);
  assert.ok(conforms(plan, schema));
  assert.ok(!conforms({ ...plan, extra: 1 }, schema));
  assert.ok(!conforms({ ...plan, suggestedMember: "phantom" }, schema));
  assert.ok(!conforms({ ...plan, confidence: 1.3 }, schema));
  assert.deepEqual(schema.properties.steps.items.properties.mode.enum, ["read"]);
});

test("P1.2 状态查询不唤醒，模板精确计入预算，替换客户端参数无效，支持禁用", async t => {
  const http = globalThis.fetch;
  const mock = fixture(t);
  const app = createSecretaryApp({ dataDir: mock.dir, port: 0, dryRunLaunch: true });
  const { port, token } = await app.start();
  const api = async (route, body, method = body ? "POST" : "GET", authenticated = true) => {
    const res = await http("http://127.0.0.1:" + port + "/api/secretary/" + route, {
      method, headers: { "x-ps-token": authenticated ? token : "", "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    assert.equal((await api("local/wake", {}, "POST", false)).status, 401);
    const cfg = (await api("config")).data.config;
    assert.equal(cfg.provider, "local");
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.externalApiEnabled, false);
    assert.equal((await api("config", { provider: "custom" }, "PUT")).status, 409);
    assert.equal((await api("discover", {})).status, 409);
    assert.equal((await api("local/status")).data.sleeping, true);
    assert.deepEqual(mock.calls.map(c => c.route), ["/props"]);
    assert.equal((await api("local/wake", {})).data.sleeping, false);
    mock.sleeping = true;
    const result = await api("turn", {
      message: "首条要求" + "中文🧠".repeat(5000) + "末尾约束",
      liveUiContext: { ignore: "ui".repeat(20000) },
      baseUrl: "https://example.invalid", schema: {}, explicitDelegateOverride: true,
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.local.woke, true);
    assert.equal(result.data.local.requestClipped, true);
    assert.equal(result.data.plan.delegationMode, "suggest");
    const input = mock.calls.at(-1).body;
    assert.ok(input.prompt.length <= 2500 && input.prompt.length >= 2498);
    assert.equal(input.prompt.length, result.data.local.inputTokens);
    assert.equal(input.json_schema.additionalProperties, false);
    assert.ok(input.n_predict + input.prompt.length <= 4096);
    const rendered = String.fromCodePoint(...input.prompt);
    assert.match(rendered, /template:.*ProjectShow/);
    assert.match(rendered, /首条要求/);
    assert.match(rendered, /末尾约束/);
    assert.doesNotMatch(JSON.stringify(result.data), /local-fixture-only/);
    assert.equal((await api("config", { enabled: false }, "PUT")).data.config.enabled, false);
    assert.equal((await api("turn", { message: "不执行" })).status, 409);
  } finally { await app.stop(); }
});

test("P1.2 非法模型输出、运行参数不匹配均不转发，显式 @成员 直通", async t => {
  const mock = fixture(t);
  const engine = createSecretaryEngine({ dataDir: mock.dir, deps: {
    listMembers: () => [{ name: "Worker", kind: "api" }], appendChatMessage: entry => entry,
  } });
  assert.equal((await engine.intercept({
    message: "@Worker 直通", parsedCommand: { explicitAt: true, memberId: "worker" },
  })).handled, false);
  assert.equal(mock.calls.length, 0);
  const direct = await engine.runTurn({ message: "17+25" });
  assert.equal(direct.status, "completed");
  assert.equal(direct.plan.suggestedMember, "");
  mock.plan = { ...plan, extra: "invalid" };
  const result = await engine.intercept({ message: "@秘书 请解释" });
  assert.equal(result.handled, true);
  assert.match(result.result.error, /契约/);
  mock.context = 8192;
  assert.equal((await engine.localStatus()).ok, false);
  const before = mock.calls.length;
  assert.equal((await engine.runTurn({ message: "不应推理" })).ok, false);
  assert.deepEqual(mock.calls.slice(before).map(c => c.route), ["/props"]);
});

test("P1.2 规划中可以按 turnId 中止，不产生待派工计划", async t => {
  const mock = fixture(t);
  let started, turnId;
  const completion = new Promise(resolve => { started = resolve; });
  mock.onCompletion = signal => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    started();
  });
  const engine = createSecretaryEngine({
    dataDir: mock.dir, deps: { listMembers: () => [] },
    onEvent: (type, event) => { if (type === "secretary.turn_started") turnId = event.turnId; },
  });
  const pending = engine.runTurn({ message: "停止测试" });
  await completion;
  assert.equal(engine.getTurn(turnId).status, "planning");
  engine.cancelTurn(turnId);
  assert.equal((await pending).stopped, true);
  assert.equal(engine.getTurn(turnId), null);
});

test("P3.1 真实接口协议推送解码过程，状态查询不唤醒模型，事件不带请求或答复", async t => {
  const mock = fixture(t);
  const frames = [];
  const engine = createSecretaryEngine({
    dataDir: mock.dir, deps: { listMembers: () => [], appendChatMessage: m => m },
    onEvent: (type, event) => { if (type === "secretary.local.metrics") frames.push(event); },
  });
  const content = JSON.stringify({ ...plan, directAnswer: "保密回答" });
  mock.onCompletion = () => new Response([
    { content: content.slice(0, 5), tokens_predicted: 1, timings: { predicted_per_second: 1e6 } },
    { content: content.slice(5), tokens_predicted: 39, timings: { predicted_per_second: 70 } },
    { content: "", stop: true, prompt: "保密输入", tokens_predicted: 40, timings: { predicted_per_second: 71.6 } },
  ].map(row => "data: " + JSON.stringify(row) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
  const result = await engine.runTurn({ message: "保密输入" });
  assert.equal(result.plan.directAnswer, "保密回答");
  assert.equal(result.local.tokensPerSecond, 71.6);
  assert.equal(mock.calls.at(-1).body.stream, true);
  assert.equal(mock.calls.at(-1).body.timings_per_token, true);
  assert.ok(frames.some(f => f.inference.phase === "generating" && f.inference.tokensPerSecond === 70));
  assert.equal(frames.at(-1).inference.phase, "completed");
  mock.sleeping = true;
  const status = await engine.localStatus();
  assert.equal(mock.calls.at(-1).route, "/props");
  assert.equal(status.status, "sleeping");
  assert.equal(status.metrics.rssBytes, null);
  assert.deepEqual(status.metrics.inference, frames.at(-1).inference);
  assert.doesNotMatch(JSON.stringify([frames, status.metrics]), /保密|fixture-only|1000000[.,}]/);
});
