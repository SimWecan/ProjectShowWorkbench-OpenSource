import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CONTEXT_LIMIT_TOKENS,
  DEFAULT_INPUT_BUDGET_TOKENS,
  DEGRADED_INPUT_BUDGET_TOKENS,
  resolveTokenBudget,
  computeOutputBudget,
  compressStructuredPayload,
  compressFor4KBudget,
  prioritizeMembers,
} from "../server/secretary/context-budget.mjs";
import {
  LocalRuntimeGuard,
  DEFAULT_RSS_HARD_LIMIT_BYTES,
  DEFAULT_RSS_SOFT_LIMIT_BYTES,
  DEFAULT_TTFT_TARGET_MS,
} from "../server/secretary/runtime-guard.mjs";
import { LocalMetrics } from "../server/secretary/local-metrics.mjs";
import { LocalSlmProvider } from "../server/secretary/local-slm.mjs";
import { modelReadout } from "../web/console/local-monitor.js";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

const encodeCodePoints = async (messages) =>
  Array.from(messages.map((m) => m.content).join("|"), (c) => c.codePointAt(0));

test("T40-1 4K 严格上下文压缩器：严格守恒 4096 窗口、保护决策字段并支持结构化 JSON 安全压缩", async () => {
  // 预算配额钳制：绝不挤占最小输出保留区
  const clamped = resolveTokenBudget({ contextLimit: 4096, inputBudget: 4050, minOutputTokens: 256 });
  assert.equal(clamped.inputBudget, 3840);
  assert.equal(computeOutputBudget(3840, { contextLimit: 4096, requestedMaxTokens: 1400 }), 256);
  assert.equal(computeOutputBudget(2500, { contextLimit: 4096, requestedMaxTokens: 1400 }), 1400);

  // 成员优先级排序：在线且有能力/额度充裕优先，已耗尽成员靠后
  const ordered = prioritizeMembers([
    { id: "m_exhausted", name: "Exhausted", online: true, capabilities: { coding: 9 }, billing: "subscription_capped", quotaStatus: "exhausted" },
    { id: "m_ample", name: "Ample", online: true, capabilities: { coding: 8 }, billing: "subscription_ample", quotaStatus: "ample" },
  ]);
  assert.equal(ordered[0].id, "m_ample");

  // 规划上下文在降载预算（1600）下仍严格 <= 1600 且保留 W_user / 成员能力 / 额度状态
  let capturedUser = "";
  const fitDegraded = await compressFor4KBudget({
    systemPrompt: "你是内嵌项目助理。",
    inputBudget: DEGRADED_INPUT_BUDGET_TOKENS,
    requestedMaxTokens: 512,
    localInput: {
      request: "开头硬性要求：" + "背景详情".repeat(600) + "：结尾必达目标",
      memory: "冗余记忆".repeat(400),
      context: {
        delegationMode: "suggest",
        workMode: "discuss",
        W_user: { quality: 0.4, cost: 0.2, quota: 0.2, speed: 0.1, habit: 0.1 },
        technicalDepth: 0.75,
        audienceMode: "pro_dev",
        project: { id: "p1", name: "ProjectShow" },
        selectedTaskId: "tsk_1",
        liveUiContext: { noise: "x".repeat(5000) },
        recentSession: [{ summary: "old".repeat(300) }],
        availableMembers: [
          {
            id: "m1",
            name: "Codex",
            kind: "cli",
            online: true,
            billing: "subscription_capped",
            priceIndex: 3,
            quotaAbundance: 20,
            quotaStatus: "tight",
            capabilities: { coding: 9.2, debugging: 8.8 },
            affinity: { firstPassRate: 0.9, sampleCount: 10, sampleEnough: true },
          },
        ],
      },
    },
  }, async (messages) => {
    capturedUser = messages[1].content;
    return encodeCodePoints(messages);
  });

  assert.ok(fitDegraded.tokens.length <= DEGRADED_INPUT_BUDGET_TOKENS);
  assert.ok(fitDegraded.budget.totalPlannedTokens <= CONTEXT_LIMIT_TOKENS);
  assert.equal(fitDegraded.budget.contextLimit, CONTEXT_LIMIT_TOKENS);
  assert.equal(fitDegraded.budget.inputBudget, DEGRADED_INPUT_BUDGET_TOKENS);
  assert.equal(fitDegraded.budget.compressed, true);
  assert.match(capturedUser, /"W_user"/);
  assert.match(capturedUser, /"quotaStatus":"tight"/);
  assert.match(capturedUser, /"coding":9\.2/);
  assert.match(capturedUser, /开头硬性要求/);
  assert.match(capturedUser, /结尾必达目标/);

  // 结构化 JSON 安全压缩（allowStructuredCompression: true）
  const dummySecret = ["sk", "proj", "0123456789abcdef0123456789"].join("-");
  const hugePayload = {
    taskId: "tsk_40",
    projectId: "proj_40",
    sourceChannel: "gui",
    targetChannel: "cli",
    goal: "修复路由并发问题",
    technicalDepth: 0.8,
    audienceMode: "pro_dev",
    rawUpstream: `KEY=${dummySecret} ` + "上游长日志".repeat(1200),
    logs: Array.from({ length: 40 }, (_, i) => `log-line-${i}-${"a".repeat(80)}`),
    files: Array.from({ length: 20 }, (_, i) => `server/file_${i}.mjs`),
  };
  const compDirect = compressStructuredPayload(hugePayload, { level: 2 });
  assert.equal(compDirect.payload.taskId, "tsk_40");
  assert.equal(compDirect.payload.goal, "修复路由并发问题");
  assert.equal(compDirect.payload.rawUpstream, undefined);
  assert.ok(compDirect.droppedFields.includes("rawUpstream"));
  assert.ok(compDirect.payload.files.length <= 6);

  let structuredSent = "";
  const fitStructured = await compressFor4KBudget({
    systemPrompt: "输出压缩交接 JSON。",
    structuredInput: true,
    allowStructuredCompression: true,
    inputBudget: 1200,
    requestedMaxTokens: 360,
    messages: [{ role: "user", content: JSON.stringify(hugePayload) }],
  }, async (messages) => {
    structuredSent = messages[1].content;
    return encodeCodePoints(messages);
  });
  assert.ok(fitStructured.tokens.length <= 1200);
  assert.equal(fitStructured.clipped, true);
  assert.ok(fitStructured.budget.stage.startsWith("structured_level_"));
  const parsedSent = JSON.parse(structuredSent);
  assert.equal(parsedSent.taskId, "tsk_40");
  assert.equal(parsedSent.sourceChannel, "gui");
  assert.equal(parsedSent.targetChannel, "cli");
  assert.ok(!structuredSent.includes(dummySecret), "结构化压缩结果必须脱敏");

  // 严格证据模式（默认 allowStructuredCompression=false）超预算必须明确拒绝
  await assert.rejects(
    compressFor4KBudget({
      systemPrompt: "严格技能",
      structuredInput: true,
      inputBudget: DEFAULT_INPUT_BUDGET_TOKENS,
      messages: [{ role: "user", content: JSON.stringify(hugePayload) }],
    }, encodeCodePoints),
    /2500/
  );
});

test("T40-2 2GB RSS / 600ms TTFT 运行时守卫状态机：软预警降载、硬超限阻断、冷唤醒豁免与自动复原", () => {
  const guard = new LocalRuntimeGuard({
    rssHardLimitBytes: DEFAULT_RSS_HARD_LIMIT_BYTES,
    rssSoftLimitBytes: DEFAULT_RSS_SOFT_LIMIT_BYTES,
    ttftTargetMs: DEFAULT_TTFT_TARGET_MS,
    ttftBreachStreakLimit: 2,
    cooldownMs: 30_000,
  });

  // 初始健康态
  let adm = guard.beforeInference({ rssBytes: 1_650_000_000, now: 1000 });
  assert.equal(adm.allowed, true);
  assert.equal(adm.state, "healthy");
  assert.equal(adm.inputBudget, DEFAULT_INPUT_BUDGET_TOKENS);

  // 1.85GB–2.0GB 软预警：允许推理但自动收紧至 1600 / 512
  adm = guard.beforeInference({ rssBytes: 1_900_000_000, now: 2000 });
  assert.equal(adm.allowed, true);
  assert.equal(adm.state, "degraded_rss");
  assert.equal(adm.tightened, true);
  assert.equal(adm.inputBudget, DEGRADED_INPUT_BUDGET_TOKENS);
  assert.equal(adm.maxOutputTokens, 512);

  // > 2GB 硬护栏：阻断新推理与保活心跳，建议降级确定性规则
  adm = guard.beforeInference({ rssBytes: 2_080_000_000, now: 3000 });
  assert.equal(adm.allowed, false);
  assert.equal(adm.guarded, true);
  assert.equal(adm.reason, "rss_limit_exceeded");
  assert.equal(adm.fallbackRecommended, true);
  const ka = guard.beforeKeepalive({ rssBytes: 2_080_000_000, now: 3100 });
  assert.equal(ka.allowed, false);
  assert.equal(ka.reason, "rss_limit_exceeded");

  // RSS 回落至安全水位后自动恢复健康
  adm = guard.beforeInference({ rssBytes: 1_500_000_000, now: 4000 });
  assert.equal(adm.allowed, true);
  assert.equal(adm.state, "healthy");
  assert.equal(adm.inputBudget, DEFAULT_INPUT_BUDGET_TOKENS);

  // 冷唤醒加载权重的一次性 750ms TTFT 不触发热态降载
  guard.recordInference({ ttftMs: 750, woke: true }, 5000);
  assert.equal(guard.snapshot(5000).lastTtftMs, 750);
  assert.equal(guard.snapshot(5000).ttftDegraded, false);
  assert.equal(guard.snapshot(5000).ttftBreachStreak, 0);

  // 热态连续 2 次 TTFT > 600ms → 切入 degraded_ttft 收紧上下文预算至 1600
  guard.recordInference({ ttftMs: 660, woke: false }, 6000);
  assert.equal(guard.snapshot(6000).ttftDegraded, false);
  guard.recordInference({ ttftMs: 720, woke: false }, 7000);
  const degraded = guard.snapshot(7000);
  assert.equal(degraded.state, "degraded_ttft");
  assert.equal(degraded.ttftDegraded, true);
  assert.equal(degraded.effectiveInputBudget, DEGRADED_INPUT_BUDGET_TOKENS);
  assert.equal(degraded.effectiveMaxOutputTokens, 512);
  assert.equal(degraded.p95TtftMs, 720);

  // 热态 TTFT 回到 <= 600ms 后自动恢复正常预算
  guard.recordInference({ ttftMs: 260, woke: false }, 8000);
  const recovered = guard.snapshot(8000);
  assert.equal(recovered.state, "healthy");
  assert.equal(recovered.ttftDegraded, false);
  assert.equal(recovered.effectiveInputBudget, DEFAULT_INPUT_BUDGET_TOKENS);
});

test("T40-3 LocalSlmProvider 集成：2GB RSS 推理前拦截、热态 600ms TTFT 自动降载与首字超时熔断", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t40-slm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "local-slm"), { recursive: true });
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "t40-guard-key");

  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["intent", "skillId", "confidence", "suggestedMember", "rationale", "refinedPrompt", "directAnswer", "requiresPreApproval", "steps", "fileRefs", "uiActions"],
    properties: {
      intent: { type: "string" }, skillId: { type: "string" }, confidence: { type: "number" },
      suggestedMember: { type: "string" }, rationale: { type: "string" }, refinedPrompt: { type: "string" },
      directAnswer: { type: "string" }, requiresPreApproval: { type: "boolean" },
      steps: { type: "array" }, fileRefs: { type: "array" }, uiActions: { type: "array" },
    },
  };
  const validReply = JSON.stringify({
    intent: "explain", skillId: "skill.general_dispatch", confidence: 0.9,
    suggestedMember: "", rationale: "正常", refinedPrompt: "", directAnswer: "ok",
    requiresPreApproval: false, steps: [], fileRefs: [], uiActions: [],
  });

  const mock = {
    rssBytes: 2_120_000_000,
    promptMs: 740,
    stallCompletion: false,
    calls: [],
  };

  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = new URL(url).pathname;
    const body = options?.body ? JSON.parse(options.body) : null;
    mock.calls.push({ route, body });
    if (route === "/props") {
      return Response.json({
        model_alias: "projectshow-qwen3",
        total_slots: 1,
        is_sleeping: false,
        default_generation_settings: { n_ctx: 4096 },
      });
    }
    if (route === "/apply-template") {
      return Response.json({ prompt: body.messages.map((m) => m.content).join("|") });
    }
    if (route === "/tokenize") {
      return Response.json({ tokens: Array.from(body.content, (c) => c.codePointAt(0)) });
    }
    if (route === "/completion") {
      if (mock.stallCompletion) {
        return new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      return Response.json({
        content: validReply,
        tokens_predicted: 24,
        truncated: false,
        timings: { prompt_ms: mock.promptMs, predicted_n: 24, predicted_per_second: 72 },
      });
    }
    throw new Error(`Unexpected route: ${route}`);
  });

  const provider = new LocalSlmProvider({
    dataDir: dir,
    rssLimitBytes: 2_000_000_000,
    ttftTargetMs: 600,
    readRss: async () => mock.rssBytes,
  });
  t.after(() => provider.dispose());

  // 1. RSS > 2GB：推理前直接阻断，绝不向 llama-server 发送 /completion
  const blocked = await provider.chat({}, {
    systemPrompt: "sys",
    messages: [{ role: "user", content: "测试" }],
    schema,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.guarded, true);
  assert.equal(blocked.guardReason, "rss_limit_exceeded");
  assert.equal(blocked.fallbackRecommended, true);
  assert.equal(mock.calls.filter((c) => c.route === "/completion").length, 0);

  // 2. RSS 回落至 1.5GB，连续 2 轮热态 prompt_ms=740ms (>600ms) → 自动进入 TTFT 降载态
  mock.rssBytes = 1_500_000_000;
  for (let i = 0; i < 2; i += 1) {
    const res = await provider.chat({}, {
      systemPrompt: "sys",
      localInput: { request: "简短问题", context: {}, memory: "" },
      schema,
    });
    assert.equal(res.ok, true);
    assert.equal(res.local.ttftMs, 740);
    assert.ok(res.local.budget.totalPlannedTokens <= CONTEXT_LIMIT_TOKENS);
  }
  assert.equal(provider.runtimeGuardStatus().state, "degraded_ttft");

  // 第 3 轮携带超长输入：自动按降载预算 <= 1600 token 裁剪且 n_predict <= 512
  mock.promptMs = 240;
  const r3 = await provider.chat({}, {
    systemPrompt: "sys",
    localInput: { request: "头" + "长输入".repeat(1200) + "尾", context: {}, memory: "" },
    schema,
  });
  assert.equal(r3.ok, true);
  const compCall = mock.calls.filter((c) => c.route === "/completion").at(-1);
  assert.ok(compCall.body.prompt.length <= DEGRADED_INPUT_BUDGET_TOKENS);
  assert.ok(compCall.body.n_predict <= 512);
  assert.ok(compCall.body.prompt.length + compCall.body.n_predict <= CONTEXT_LIMIT_TOKENS);
  // 本轮 TTFT 回到 240ms <= 600ms，守卫自动恢复健康态
  assert.equal(provider.runtimeGuardStatus().state, "healthy");

  // 3. 热态首字硬超时熔断（ttftAbortMs）
  mock.stallCompletion = true;
  const stalled = await provider.chat({}, {
    systemPrompt: "sys",
    localInput: { request: "卡住测试", context: {}, memory: "" },
    schema,
    ttftAbortMs: 35,
  });
  assert.equal(stalled.ok, false);
  assert.equal(stalled.guarded, true);
  assert.equal(stalled.guardReason, "ttft_timeout_exceeded");
  assert.equal(stalled.fallbackRecommended, true);
  assert.equal(provider.runtimeGuardStatus().ttftAborts, 1);
  assert.equal(provider.runtimeGuardStatus().ttftDegraded, true);
});

test("T40-4 LocalMetrics 首字 TTFT 采样、HTTP /api/secretary/local/guard 鉴权与前端监控读数", async (t) => {
  // LocalMetrics 精确记录首字 ttftMs 并触发 onFirstToken
  let firstTokenCaptured = null;
  const monitor = new LocalMetrics("", null, async () => 1_500_000_000);
  const turn = monitor.begin(performance.now(), { onFirstToken: (ms) => { firstTokenCaptured = ms; } });
  turn.generating(512);
  await new Promise((r) => setTimeout(r, 15));
  turn.progress(1, null);
  assert.ok(Number.isFinite(firstTokenCaptured) && firstTokenCaptured >= 10);
  const done = await turn.finish("completed", { tokens_predicted: 12, timings: { predicted_per_second: 80 } });
  assert.equal(done.ttftMs, firstTokenCaptured);

  // 前端 modelReadout 展示 TTFT 与降载保护提示
  const ttftUi = modelReadout(
    {
      status: "standby",
      context: 4096,
      idleSeconds: 1800,
      keepalive: { mode: "low_power_resident", rssGuardTriggered: false },
      guard: { state: "degraded_ttft", ttftDegraded: true, lastTtftMs: 680 },
    },
    { rssBytes: 1_600_000_000, inference: null }
  );
  assert.equal(ttftUi.ttft, 680);
  assert.equal(ttftUi.guardState, "degraded_ttft");
  assert.match(ttftUi.idle, /TTFT 降载保护/);

  // HTTP /api/secretary/local/guard 鉴权与状态返回
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t40-http-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "local-slm"), { recursive: true });
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "http-guard-key");
  const app = createSecretaryApp({ dataDir: dir, port: 0, dryRunLaunch: true });
  const { port, token } = await app.start();
  t.after(() => app.stop());

  const unauth = await fetch(`http://127.0.0.1:${port}/api/secretary/local/guard`);
  assert.equal(unauth.status, 401);

  const auth = await fetch(`http://127.0.0.1:${port}/api/secretary/local/guard`, {
    headers: { "x-ps-token": token },
  });
  assert.equal(auth.status, 200);
  const body = await auth.json();
  assert.equal(body.ok, true);
  assert.equal(body.guard.state, "healthy");
  assert.equal(body.guard.rssLimitBytes, DEFAULT_RSS_HARD_LIMIT_BYTES);
  assert.equal(body.guard.ttftTargetMs, DEFAULT_TTFT_TARGET_MS);
});
