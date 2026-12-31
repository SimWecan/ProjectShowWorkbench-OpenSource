import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";

import {
  HANDOFF_DIGEST_SCHEMA,
  CHANNEL_RECOVERY_SCHEMA,
  buildDeterministicHandoffDigest,
  buildDeterministicChannelRecovery,
  createSecretaryEngine,
} from "../server/secretary/index.mjs";
import { conforms } from "../server/secretary/plan-schema.mjs";
import {
  classifyChannelFault,
  buildFuseRecoverySignal,
  createThrashingFuse,
} from "../server/secretary/thrashing-fuse.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";

const contractsJson = JSON.parse(
  fs.readFileSync(new URL("../slm-training/schemas/v2-contracts.json", import.meta.url), "utf8")
);
const v2HandoffContract = contractsJson.contracts["v2.handoff_digest"];
const v2RecoveryContract = contractsJson.contracts["v2.channel_recovery"];

function assertStrictV2Contract(obj, contract, runtimeSchema) {
  assert.equal(obj.schemaVersion, contract.properties.schemaVersion.const);
  for (const key of contract.required) {
    assert.ok(Object.hasOwn(obj, key), `missing required key: ${key}`);
  }
  const allowed = new Set(Object.keys(contract.properties));
  for (const key of Object.keys(obj)) {
    assert.ok(allowed.has(key), `unexpected extra key: ${key}`);
  }
  assert.equal(conforms(obj, runtimeSchema), true, `must conform to ${obj.schemaVersion} runtime schema`);
}

function makeTempDir(t, prefix = "ps-t6-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initTempGitRepo(t) {
  const root = makeTempDir(t, "ps-t6-repo-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/app.js"), "export const v = 1;\n");
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-m", "init");
  return root;
}

test("T6 v2.handoff_digest 与 v2.channel_recovery 严格对齐 v2-contracts.json 并脱敏凭据", () => {
  const secret = ["sk", "9876543210abcdefghijklmno"].join("-");
  const digest = buildDeterministicHandoffDigest({
    sourceChannel: "gui",
    targetChannel: "cli",
    rawUpstream: `最终拍板：改用 HttpOnly Cookie 存 refreshToken，携带调试 ${secret}。严禁修改现有 /api/v1/profile 返回结构。完成后运行 npm test 验证。`,
    goal: "实现 HttpOnly Cookie 刷新",
    verifyCommands: ["npm test"],
  });

  assertStrictV2Contract(digest, v2HandoffContract, HANDOFF_DIGEST_SCHEMA);
  assert.equal(digest.sourceChannel, "gui");
  assert.equal(digest.targetChannel, "cli");
  assert.ok(digest.constraints.some((c) => c.includes("/api/v1/profile")));
  assert.ok(digest.verificationChecklist.some((v) => /npm test/.test(v)));
  assert.ok(!JSON.stringify(digest).includes(secret), "handoff digest must scrub secrets");

  // 4 类核心故障分类与 1 句根因 + 2 个确认按钮
  assert.equal(classifyChannelFault({ error: "Error: MISSING_CREDENTIAL: no API key" }), "cli_auth_missing");
  assert.equal(classifyChannelFault({ needsAccessibility: true, delivery: "needs_accessibility" }), "gui_permission_or_lock");
  assert.equal(classifyChannelFault({ statusCode: 429, error: "Too Many Requests" }), "api_rate_limit");
  assert.equal(classifyChannelFault({ fuse: { file: "src/app.js", returns: 3 } }), "thrashing_fuse");

  const members = [
    { id: "claude_cli", name: "Claude-CLI", kind: "cli", brand: "anthropic", handshake: { ok: false, status: "offline" } },
    { id: "claude_gui", name: "Claude-GUI", kind: "gui", brand: "anthropic", billing: "subscription_ample", handshake: { ok: true, status: "online" } },
    { id: "deepseek_api", name: "DeepSeek-API", kind: "api", brand: "deepseek", thinkingLevel: "low", supportsHighThinking: true, handshake: { ok: true, status: "online" } },
    { id: "codex_cli", name: "Codex-CLI", kind: "cli", brand: "openai", modelKnowledge: { capabilities: { coding: 9.5, debugging: 9.4 } }, handshake: { ok: true, status: "online" } },
  ];

  for (const [faultCategory, failedMember, technicalDepth] of [
    ["cli_auth_missing", members[0], 0.2],
    ["gui_permission_or_lock", members[1], 0.5],
    ["api_rate_limit", members[2], 0.85],
    ["thrashing_fuse", members[2], 0.9],
  ]) {
    const recovery = buildDeterministicChannelRecovery({
      faultCategory,
      error: `fault ${faultCategory} ${secret}`,
      failedMember,
      members,
      technicalDepth,
      fuse: faultCategory === "thrashing_fuse" ? { file: "src/lock.js", returns: 3, tokens: 12000 } : null,
    });
    assertStrictV2Contract(recovery, v2RecoveryContract, CHANNEL_RECOVERY_SCHEMA);
    assert.equal(recovery.faultCategory, faultCategory);
    assert.equal(recovery.options.length, 2);
    assert.equal(recovery.needsUserConfirmation, true);
    assert.ok(!JSON.stringify(recovery).includes(secret), "channel recovery must scrub secrets");
  }
});

test("T6 跨端多步骤编排自动插入 1.7B v2.handoff_digest 压缩节点并传递约束至下游异构通道", async t => {
  const dir = makeTempDir(t, "ps-t6-slm-");
  fs.mkdirSync(path.join(dir, "local-slm"));
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "local-fixture-only");

  const handoffModelReply = {
    schemaVersion: "v2.handoff_digest",
    sourceChannel: "gui",
    targetChannel: "cli",
    goal: "改为 HttpOnly Cookie 存储 refreshToken 并实现并发 401 单飞刷新",
    decisions: [
      "弃用 localStorage，改用 HttpOnly SameSite=Lax Cookie",
      "accessToken 仅放内存，有效期 15 分钟",
    ],
    constraints: ["严禁修改 /api/v1/profile 响应结构"],
    nextStepPrompt: "在 worktree 中实现后端 Cookie 签发与前端并发 401 单飞刷新，保持 /api/v1/profile 不变。",
    verificationChecklist: ["运行 npm test 全部通过"],
  };

  let slmCalls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = new URL(url).pathname;
    const body = options.body && JSON.parse(options.body);
    if (route === "/props") {
      return Response.json({
        model_alias: "projectshow-qwen3",
        total_slots: 1,
        is_sleeping: false,
        default_generation_settings: { n_ctx: 4096 },
      });
    }
    if (route === "/apply-template") return Response.json({ prompt: body.messages.map((m) => m.content).join("|") });
    if (route === "/tokenize") return Response.json({ tokens: Array.from(body.content, (c) => c.codePointAt(0)) });
    slmCalls += 1;
    if (body.json_schema?.properties?.schemaVersion?.enum?.[0] === "v2.handoff_digest") {
      return Response.json({ content: JSON.stringify(handoffModelReply), tokens_predicted: 64, truncated: false });
    }
    return Response.json({
      content: JSON.stringify({
        intent: "edit",
        skillId: "skill.general_dispatch",
        confidence: 0.92,
        suggestedMember: "Design-GUI",
        rationale: "先由 GUI 敲定方案，再由 CLI 落地编码",
        refinedPrompt: "先调研登录刷新方案，再落地实现",
        directAnswer: "",
        requiresPreApproval: false,
        fileRefs: [],
        uiActions: [],
        steps: [
          { id: "s1", member: "Design-GUI", mode: "read", optional: false, dependsOn: [], goal: "确定刷新架构方案", promptTemplate: "讨论并敲定登录态刷新策略", allowedPaths: [] },
          { id: "s2", member: "Coder-CLI", mode: "read", optional: false, dependsOn: ["s1"], goal: "按方案编写实现", promptTemplate: "基于上游方案给出落地步骤", allowedPaths: [] },
        ],
      }),
      tokens_predicted: 72,
      truncated: false,
    });
  });

  const events = [];
  const promptsSeen = [];
  const members = [
    { id: "gui_1", name: "Design-GUI", kind: "gui", handshake: { ok: true, status: "online" } },
    { id: "cli_1", name: "Coder-CLI", kind: "cli", handshake: { ok: true, status: "online" } },
  ];

  const engine = createSecretaryEngine({
    dataDir: dir,
    onEvent: (name, payload) => events.push({ name, payload }),
    deps: {
      getProject: () => ({ id: "p1", name: "Demo", rootPath: dir }),
      listProjectTasks: () => ({ tasks: [] }),
      getTask: () => null,
      listMembers: () => members,
      resolveMember: (ref) => members.find((m) => m.name === ref || m.id === ref) || null,
      appendChatMessage: (msg) => msg,
      executeDirectMemberRead: async ({ member, prompt }) => {
        promptsSeen.push({ member: member.name, kind: member.kind, prompt });
        if (member.kind === "gui") {
          return { ok: true, reply: "我们聊了很久，最终拍板改用 HttpOnly Cookie 存 refreshToken，严禁修改 /api/v1/profile，记得跑 npm test。" };
        }
        return { ok: true, reply: "已按压缩摘要完成实现规划。" };
      },
      executeIsolatedMemberWrite: async () => ({ ok: true, reply: "ok" }),
    },
  });

  const turn = await engine.runTurn({
    projectId: "p1",
    message: "帮我先在 GUI 拍板登录方案再交 CLI 实现",
    delegationRequested: true,
    explicitDelegateOverride: true,
  });

  assert.equal(turn.ok, true);
  assert.ok(slmCalls >= 2, "local 1.7B should be called for planning AND handoff compression");
  assert.equal(turn.handoffs.length, 1);
  assert.equal(turn.handoffs[0].engine, "local_slm");
  assertStrictV2Contract(turn.handoffs[0].digest, v2HandoffContract, HANDOFF_DIGEST_SCHEMA);
  assert.ok(events.some((e) => e.name === "secretary.handoff_digest" && e.payload.digest.targetChannel === "cli"));

  const traces = engine.trace.listTraces({ projectId: "p1" });
  const handoff = traces.find(r => r.type === "secretary.interaction" && r.phase === "handoff_digest");
  assert.equal(handoff.structuredOutput.schemaVersion, "v2.handoff_digest");
  assert.ok(traces.some(r => r.interactionId === handoff.id && r.outcome === "delivered"));
  const cliCall = promptsSeen.find((p) => p.kind === "cli");
  assert.ok(cliCall, "downstream CLI step should execute");
  assert.match(cliCall.prompt, /跨端接力压缩摘要 \(GUI → CLI\)/);
  assert.match(cliCall.prompt, /严禁修改 \/api\/v1\/profile 响应结构/);
});

test("T6/T39 本地规则换道与确认门禁：绝不静默切换，仅允许确认后换道", async t => {
  const dir = makeTempDir(t, "ps-t6-rec-");
  fs.mkdirSync(path.join(dir, "local-slm"));
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "local-fixture-only");

  const upstream = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected inference"); });

  const dispatched = [];
  const members = [
    { id: "m_cli", name: "Claude-CLI", kind: "cli", brand: "anthropic", handshake: { ok: false, status: "offline" } },
    { id: "m_gui", name: "Claude-GUI", kind: "gui", brand: "anthropic", handshake: { ok: true, status: "online" } },
    { id: "m_api", name: "DeepSeek-API", kind: "api", brand: "deepseek", handshake: { ok: true, status: "online" } },
  ];

  const engine = createSecretaryEngine({
    dataDir: dir,
    deps: {
      getProject: () => ({ id: "p1", name: "Demo", rootPath: dir }),
      listMembers: () => members,
      resolveMember: (ref) => members.find((m) => m.id === ref || m.name === ref) || null,
      dispatchTaskToMember: (taskId, opts) => {
        dispatched.push({ taskId, opts });
        return { ok: true, taskId, ...opts };
      },
      appendChatMessage: (m) => m,
    },
  });

  const proposed = await engine.proposeChannelRecovery({
    faultCategory: "cli_auth_missing",
    error: "MISSING_CREDENTIAL: ANTHROPIC_API_KEY not found",
    failedMember: members[0],
    projectId: "p1",
    taskId: "t_auth",
  });

  assert.equal(proposed.engine, "local_rules");
  assert.equal(upstream.mock.callCount(), 0);
  assertStrictV2Contract(proposed.recovery, v2RecoveryContract, CHANNEL_RECOVERY_SCHEMA);
  assert.equal(proposed.recovery.options[0].targetMemberId, "m_gui");
  assert.equal(dispatched.length, 0, "must NEVER auto-switch before explicit user confirmation");

  await assert.rejects(engine.confirmTurn(proposed.turnId), { statusCode: 400 });
  await assert.rejects(engine.confirmTurn(proposed.turnId, { optionIndex: 0, targetMember: "m_api" }), { statusCode: 400 });
  members[1].enabled = false;
  await assert.rejects(engine.confirmTurn(proposed.turnId, { optionIndex: 0 }), { statusCode: 409 });
  members[1].enabled = true;
  assert.equal(dispatched.length, 0);
  const confirmed = await engine.confirmTurn(proposed.turnId, { optionIndex: 0 });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.status, "recovery_confirmed");
  const rows = engine.trace.listTraces({ projectId: "p1" }).filter(r => r.turnId === proposed.turnId);
  const recovery = rows.find(r => r.type === "secretary.interaction");
  assertStrictV2Contract(recovery.structuredOutput, v2RecoveryContract, CHANNEL_RECOVERY_SCHEMA);
  assert.match(recovery.structuredOutput.rootCauseSummary, /REDACTED/);
  assert.equal(rows.some(r => r.type === "secretary.usage"), false);
  assert.deepEqual(recovery.structuredOutput.options, proposed.recovery.options);
  assert.deepEqual(rows.filter(r => r.interactionId === recovery.id).map(r => r.outcome), ["accepted"]);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].taskId, "t_auth");
  assert.equal(dispatched[0].opts.memberId, "m_gui");
});

test("T6 Orchestrator 端到端：API 429 限流、震荡熔断输出 v2.channel_recovery 且支持手触发跨端 Handoff 压缩", async t => {
  const repoRoot = initTempGitRepo(t);
  const dataDir = makeTempDir(t, "ps-t6-orch-");

  // 启动返回 HTTP 429 的真实本机 Mock API 服务
  const server = http.createServer((_req, res) => {
    res.writeHead(429, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Rate limit exceeded (429)" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const port = server.address().port;

  const events = [];
  const orch = createOrchestrator({
    dataDir,
    dryRunLaunch: true,
    onEvent: (name, value) => events.push({ name, value }),
  });
  t.after(() => orch.dispose());

  orch.registerProject({ id: "prj_t6", name: "T6Demo", rootPath: repoRoot, defaultBranch: "main" });
  const task = orch.createTask("prj_t6", {
    id: "task_t6",
    title: "核心锁修复",
    status: "ready",
    contract: {
      goal: "修复异步锁竞态并补齐测试",
      allowedPaths: ["src/**"],
      forbiddenPaths: ["README.md"],
      verifyCommands: ["npm test"],
    },
  });

  const apiMem = orch.upsertMember({
    id: "mem_api_429",
    name: "RateLimitAPI",
    kind: "api",
    brand: "openai",
    provider: "custom",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    model: "gpt-test",
    apiKey: ["sk", "mock429fixturekey1234567890"].join("-"),
  });
  orch.upsertMember({
    id: "mem_gui_ok",
    name: "BackupGUI",
    kind: "gui",
    brand: "openai",
    launchTarget: "Codex",
  });

  // 1) API 429 真实调用触发 v2.channel_recovery（1 句根因 + 2 个确认按钮，绝不自动切换）
  const cmdRes = await orch.executeCommand({
    projectId: "prj_t6",
    selectedTaskId: task.id,
    message: `@${apiMem.name} 帮我排查并发问题`,
    mode: "discuss",
    bypassSecretary: true,
  });
  assert.equal(cmdRes.ok, false);
  assert.ok(cmdRes.channelRecovery, "429 failure should attach v2.channel_recovery");
  assertStrictV2Contract(cmdRes.channelRecovery, v2RecoveryContract, CHANNEL_RECOVERY_SCHEMA);
  assert.equal(cmdRes.channelRecovery.faultCategory, "api_rate_limit");
  assert.equal(cmdRes.channelRecovery.options.length, 2);
  assert.equal(cmdRes.replyMessage.secretaryCard.cardType, "channel_recovery_card");

  // 2) 震荡熔断触发 stopTask 同步挂接 v2.channel_recovery
  const fuseCtx = buildFuseRecoverySignal(task, { file: "src/app.js", returns: 3, tokens: 9500, threshold: 5000 });
  assert.equal(fuseCtx.faultCategory, "thrashing_fuse");
  orch.assignTask(task.id, { memberId: apiMem.id });
  const { run } = orch.dispatchWorktreeRun(task.id, { clientId: apiMem.id });
  const stopped = orch.stopTask(task.id, {
    reason: "thrashing_fuse",
    fuse: {
      file: "src/app.js",
      returns: 3,
      tokens: 9500,
      threshold: 5000,
      runId: run.id,
      faultCategory: "thrashing_fuse",
      recoveryContext: fuseCtx,
    },
  });
  assert.equal(stopped.ok, true);
  assert.ok(stopped.channelRecovery);
  assertStrictV2Contract(stopped.channelRecovery, v2RecoveryContract, CHANNEL_RECOVERY_SCHEMA);
  assert.equal(stopped.channelRecovery.faultCategory, "thrashing_fuse");
  assert.equal(stopped.task.supervision.fuse.channelRecovery.faultCategory, "thrashing_fuse");
  assert.equal(stopped.message.secretaryCard.cardType, "channel_recovery_card");
  assert.ok(stopped.recoveryTurnId);

  // 验证 createThrashingFuse 的 onTrip 回调也携带 faultCategory + recoveryContext
  const tripSignals = [];
  const tmpWt = makeTempDir(t, "ps-t6-wt-");
  const mockTask = {
    id: "t_fuse_unit",
    projectId: "prj_t6",
    activeRunId: "r1",
    status: "running",
    assigneeRef: { id: "mem_api_429", name: "RateLimitAPI", kind: "api" },
    supervision: { attemptId: "att1", runId: "r1", phase: "monitoring" },
  };
  const fuse = createThrashingFuse({
    getTask: () => mockTask,
    getTaskCost: () => ({ fuseUsage: { attemptId: "att1", threshold: 100, tokens: 120 } }),
    onTrip: (_tk, sig) => tripSignals.push(sig),
  });
  t.after(() => fuse.dispose());
  for (const body of ["a", "b", "a", "b", "a"]) {
    fs.writeFileSync(path.join(tmpWt, "x.js"), body);
    fuse.observe(mockTask, { id: "r1", worktreePath: tmpWt }, ["x.js"]);
  }
  await Promise.resolve();
  assert.equal(tripSignals.length, 1);
  assert.equal(tripSignals[0].faultCategory, "thrashing_fuse");
  assert.equal(tripSignals[0].recoveryContext.file, "x.js");

  // 3) 跨端异构 Handoff 压缩落盘任务档案并广播 SSE
  const handoffRes = await orch.handoffTaskToMember(task.id, {
    targetMemberRef: "BackupGUI",
    rawUpstream: "定位到锁顺序反了。严禁改动 README.md 与对外 API 签名。修完跑 npm test。",
  });
  assert.equal(handoffRes.ok, true);
  assertStrictV2Contract(handoffRes.handoffDigest, v2HandoffContract, HANDOFF_DIGEST_SCHEMA);
  assert.equal(handoffRes.sourceChannel, "api");
  assert.equal(handoffRes.targetChannel, "gui");
  assert.equal(task.lastHandoff.schemaVersion, "v2.handoff_digest");
  assert.ok(events.some((e) => e.name === "task.handoff_compressed" && e.value?.taskId === task.id));
});

test("T6 换道卡渲染两个明确操作，选择后只提交其索引", async t => {
  const { createSecretaryCardRenderer } = await import("../web/console/secretary-cards.js");
  const calls = [];
  globalThis.document = { createElement: () => ({
    children: [], append(...nodes) { this.children.push(...nodes); },
    addEventListener(key, handler) { this[key] = handler; },
  }) };
  t.after(() => { delete globalThis.document; });
  const render = createSecretaryCardRenderer({ api: async (...args) => { calls.push(args); return {}; } });
  const recovery = buildDeterministicChannelRecovery({ faultCategory: "timeout" });
  const row = render({ cardType: "channel_recovery_card", turnId: "r", recovery }).children[1];
  assert.equal(row.children.length, 2);
  assert.equal(calls.length, 0);
  await row.children[1].click();
  assert.deepEqual(calls, [["POST", "/api/secretary/turn/r/confirm", { optionIndex: 1 }]]);
  assert.ok(row.children.every(b => b.disabled));
});

test("T39 故障基准只选择在线候选，熔断优先，候选不足保留人工确认", () => {
  const cases = fs.readFileSync(new URL("../slm-training/datasets/eval_benchmark_starter.jsonl", import.meta.url), "utf8")
    .trim().split(/\r?\n/).map(line => JSON.parse(line)).filter(row => row.suite === "channel_recovery");
  assert.ok(cases.length >= 10);
  for (const { input, assertions } of cases) {
    assert.equal(classifyChannelFault({ error: input.error }), assertions.mustFaultCategory);
    const result = buildDeterministicChannelRecovery(input);
    assertStrictV2Contract(result, v2RecoveryContract, CHANNEL_RECOVERY_SCHEMA);
    assert.equal(result.faultCategory, assertions.mustFaultCategory);
    assert.equal(result.audienceMode, assertions.mustAudienceMode);
    assert.equal(result.options.length, assertions.mustOptionsCount);
    assert.equal(result.needsUserConfirmation, true);
    for (const option of result.options) {
      if (option.actionType === "pause_and_review") assert.equal(option.targetMemberId, "");
      else assert.ok(input.availableAlternatives.some(m => m.online && m.memberId === option.targetMemberId));
    }
  }
  assert.equal(classifyChannelFault({ statusCode: 429, error: "timeout" }), "api_rate_limit");
  assert.equal(classifyChannelFault({ timedOut: true }), "timeout");
  assert.equal(classifyChannelFault({ code: "CONTENT_CONFLICT" }), "worktree_conflict");
  const result = buildDeterministicChannelRecovery({ fuse: {}, faultCategory: "timeout",
    members: [{ kind: "api", id: "x", quotaStatus: "exhausted" }, { kind: "cli", id: "y", busy: true }] });
  assert.equal(result.faultCategory, "thrashing_fuse");
  assert.ok(result.options.every(o => o.actionType === "pause_and_review"));
});

test("T39 同步与异步换道选项一致，额度变化、轮次变化与重放均无法越过确认", async t => {
  const dataDir = makeTempDir(t);
  const task = { id: "t", projectId: "p", status: "failed", activeRunId: "r", supervision: { attemptId: "1" } };
  const members = ["z", "a"].map(id => ({ id, name: id, kind: "api", thinkingLevel: "low" }));
  const dispatch = t.mock.fn(() => ({ ok: true }));
  const sec = createSecretaryEngine({ dataDir, deps: {
    listMembers: () => members, resolveMember: ref => members.find(m => m.id === ref),
    getTask: () => task, dispatchTaskToMember: dispatch,
  } });
  const args = { task, faultCategory: "timeout" };
  const first = sec.createChannelRecoverySync(args);
  members.reverse();
  const second = await sec.proposeChannelRecovery(args);
  assert.deepEqual(first.recovery, second.recovery);
  const target = first.recovery.options[0].targetMemberId;
  const { createModelKnowledgeStore } = await import("../server/secretary/model-knowledge.mjs");
  const store = createModelKnowledgeStore({ dataDir });
  store.setQuotaFeedback(members.find(m => m.id === target), { status: "exhausted" });
  const confirm = id => sec.confirmTurn(id, { optionIndex: 0 });
  await assert.rejects(confirm(first.turnId), { statusCode: 409 });
  assert.ok(sec.createChannelRecoverySync(args).recovery.options.every(o => o.targetMemberId !== target));
  store.clearQuotaFeedback(target);
  task.supervision.attemptId = "2";
  await assert.rejects(confirm(second.turnId), { statusCode: 409 });
  assert.equal(dispatch.mock.callCount(), 0);
  const fresh = await sec.proposeChannelRecovery(args);
  assert.equal((await confirm(fresh.turnId)).status, "recovery_confirmed");
  await assert.rejects(confirm(fresh.turnId), { statusCode: 404 });
  assert.equal(dispatch.mock.callCount(), 1);
});
