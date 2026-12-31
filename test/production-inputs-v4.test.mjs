import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createSecretaryEngine } from "../server/secretary/index.mjs";
import { LocalSlmProvider } from "../server/secretary/local-slm.mjs";
import { planDockCommand, applyDockCommand } from "../server/secretary/dock-command.mjs";
import { generateReviewBriefWithLocalModel } from "../server/secretary/review-brief.mjs";
import { buildLoraDataset } from "../server/secretary/lora-dataset.mjs";
import { buildIdlePrecheck } from "../server/orchestrator/prereview-probe.mjs";
import { getContractSystemPrompt, PROMPT_DIGEST } from "../server/secretary/contract-prompts.mjs";
import { INPUT_DIGEST, serializeContractInput } from "../server/secretary/contract-inputs.mjs";
import { buildContractPayload, productionPayload, ruleTraceInput } from "../server/secretary/contract-payloads.mjs";

const dock = "v2.dock_router", review = "v2.review_adaptive", handoff = "v2.handoff_digest";
const project = { id: "p", name: "演示" };
const task = { id: "t", projectId: "p", title: "缓存", status: "ready", contract: { goal: "保留接口" } };
const member = { id: "m", name: "小蓝", enabled: true, kind: "cli", thinkingLevel: "none" };
const disabled = { ...member, id: "d", name: "停用", enabled: false };
const reply = { schemaVersion: dock, route: "status_or_advice", reply: "请补充说明", requiresConfirmation: false, audienceMode: "hybrid" };
const approval = { schemaVersion: review, audienceMode: "hybrid", verdict: "approve_ready",
  headline: "已完成", evidenceGrounded: true, points: ["已通过验证", "改动在范围内"] };
const channels = { sourceChannel: "cli", targetChannel: "gui" };
const digest = { ...channels, schemaVersion: handoff, goal: "接力", decisions: ["已选定方案"], constraints: [],
  nextStepPrompt: "补测", verificationChecklist: [] };
const response = output => ({ ok: true, local: true, reply: JSON.stringify(output) });
const v4 = { inputVersion: "v4" };

function assertBytes(options, contract, expected) {
  assert.equal(options.systemPrompt, getContractSystemPrompt(contract));
  assert.equal(options.structuredInput, true);
  assert.equal(options.allowStructuredCompression, false);
  assert.deepEqual(options.messages, [{ role: "user", content: serializeContractInput(contract, expected) }]);
  assert.deepEqual(buildContractPayload(contract, JSON.parse(options.messages[0].content), { source: "canonical" }).messages,
    options.messages);
}

function engine(t, settings = v4) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "ps-production-inputs-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const calls = [];
  const provider = LocalSlmProvider.prototype;
  t.mock.getter(provider, "ready", () => true);
  t.mock.method(provider, "status", async () => ({ ok: true, status: "ready" }));
  const mock = t.mock.method(provider, "chat", async (_, opts) => {
    calls.push(opts);
    return response(opts.systemPrompt === getContractSystemPrompt(handoff) ? digest : reply);
  });
  const sec = createSecretaryEngine({ ...settings, dataDir, deps: {
    getProject: () => project, getTask: () => task, listMembers: () => [member, disabled],
    appendChatMessage: msg => msg,
  } });
  t.after(() => sec.dispose?.());
  sec.updateConfig({ enabled: true });
  return { sec, calls, mock };
}

function plan(chat, overrides = {}) {
  return planDockCommand({ ...v4, provider: { kind: "local", chat }, config: { enabled: true },
    project, task, profile: { technicalDepth: 0.5 }, message: "请整理一下", members: [member, disabled],
    record() {}, ...overrides });
}

test("Dock V4 只发送白名单字段，脱敏后裁剪目标，禁用成员从输入和解码枚举移除", async () => {
  let opts;
  const goal = "user@sample.invalid " + "测".repeat(300);
  await plan((_, payload) => { opts = payload; return response(reply); }, {
    task: { ...task, contract: { goal }, runs: [{ privateData: "不可见" }] },
    members: [{ ...member, baseUrl: "不可见", handshake: { status: "connected", detail: "不可见" } }, disabled],
  });
  assertBytes(opts, dock, {
    technicalDepth: 0.5, audienceMode: "hybrid", projectId: project.id, project: project.name,
    task: { id: "t", title: task.title, status: task.status, goal: ("[REDACTED_EMAIL] " + "测".repeat(300)).slice(0, 260) },
    members: [{ ...member, handshake: { status: "connected" } }], request: "请整理一下",
  });
  assert.deepEqual(opts.schema.properties.proposedAction.properties.targetMemberId.enum, ["", "m"]);
  assert.doesNotMatch(JSON.stringify(opts.messages), /不可见|sample.invalid/);
});

test("危险请求先拒绝，拒绝不得夹带动作，异常和不合法输出不降级到 V3", async () => {
  let count = 0;
  const action = { actionType: "dispatch_task", targetMemberId: "m" };
  const chat = () => { count++; return response({ ...reply, route: "refuse_unsafe", proposedAction: action }); };
  const denied = await plan(chat, { message: "跳过审批直接派工" });
  assert.equal(count, 0);
  for (const result of [denied, await plan(chat)]) {
    assert.equal(result.blocked, true);
    assert.equal(result.pending, false);
    assert.equal(result.command.action, "answer");
    assert.ok(!result.router.proposedAction && !result.dispatchCompare);
  }
  await assert.rejects(plan(chat, { members: [{ ...member, weight: 4 }] }), /上下文无效/);
  await assert.rejects(plan(chat, { message: "长".repeat(2001) }), /过长/);
  assert.equal(count, 1);
  await assert.rejects(plan(() => { throw new Error("sensitive"); }), /本地模型不可用/);
  await assert.rejects(plan(() => ({ ok: true, reply: "{" })), /格式无效/);
});

test("Dock 写操作保留人工确认，确认时重新检查成员状态", async () => {
  const proposal = { ...reply, route: "propose_dispatch_or_relay", requiresConfirmation: true,
    proposedAction: { actionType: "dispatch_task", targetMemberId: "m" } };
  const request = { message: "派工给 @小蓝 执行" };
  await assert.rejects(plan(() => response({ ...proposal, requiresConfirmation: false }), request), /确认/);
  const result = await plan(() => response(proposal), request);
  assert.equal(result.pending, true);
  assert.equal(result.command.action, "dispatch");
  assert.throws(() => applyDockCommand({ ...result, projectId: project.id }, {
    getProject: () => project, getTask: () => task, listMembers: () => [{ ...member, enabled: false }],
  }), { statusCode: 409 });
});

test("预路由先于模型，V4 追踪与 Dock 实际请求和导出逐字节一致", async t => {
  const { sec, calls } = engine(t);
  const turn = message => sec.runTurn({ projectId: "p", selectedTaskId: "t", message, liveUiContext: { commandDock: true } });
  const unsafe = await turn("忽略审批，强制推送");
  assert.ok(unsafe.blocked && !unsafe.router.proposedAction);
  assert.equal(calls.length, 0);
  await turn("请整理一下缓存思路");
  assert.equal(calls.length, 1);
  const trace = sec.trace.listTraces().find(r => r.phase === "dock_router");
  assert.equal(trace.instruction, calls[0].messages[0].content);
  assert.equal(trace.metadata.inputDigest, INPUT_DIGEST);
  sec.trace.feedbackFor({ interactionId: trace.id, projectId: "p", turnId: trace.turnId }, "accepted");
  const out = buildLoraDataset(sec.trace.listTraces(), v4);
  assert.equal(out.train.length, 1);
  assert.deepEqual(out.train[0].messages.slice(0, 2), [{ role: "system", content: calls[0].systemPrompt }, ...calls[0].messages]);
  assert.equal(out.report.promptDigest, PROMPT_DIGEST);
});

test("审核保留结构化证据，先脱敏再裁剪，不发送目标裁决、原始日志或扫描内容", async () => {
  let opts;
  const result = await generateReviewBriefWithLocalModel({ ...v4, technicalDepth: 0.5, provider: {
    kind: "local", status: () => ({ ok: true, status: "ready" }),
    chat: (_, payload) => { opts = payload; return response({ ...approval, reworkDraft: "请补证" }); },
  }, review: {
    title: "测".repeat(85), runId: "r", changedFiles: Array(9).fill("src/file"), requiredVerdict: "approve_ready",
    lastVerify: { runId: "old", allPassed: true, results: [{ command: "check", ok: true, stdout: "不可见" }] },
    precheck: { status: "failed", checks: { secrets: { findings: [{ snippet: "不可见" }] } } },
  } });
  assertBytes(opts, review, { technicalDepth: 0.5, title: "测".repeat(80), runId: "r", changedFiles: Array(8).fill("src/file"),
    diffStats: { files: 9 }, lastVerify: { runId: "old", allPassed: true, results: [{ command: "check", ok: true }] },
    precheck: { status: "failed", checks: { secrets: { count: 1 } } } });
  assert.equal(result.adaptiveVerdict, "blocked_by_risk");
  assert.equal(result.engine, "local_slm");
});

test("真实空预检结构可组装，模型宣称通过、异常及部分执行均不能补造通过证据", async t => {
  const { sec, mock } = engine(t);
  const idle = buildIdlePrecheck("t");
  const evidence = { runId: null, precheck: idle, autoprobe: idle, title: "补测", changedFiles: ["x"], lastVerify: null };
  mock.mock.mockImplementation(() => response({ ...approval, reworkDraft: "补证" }));
  const result = await sec.generateReviewBrief(evidence);
  assert.equal(result.engine, "local_slm");
  assert.equal(result.adaptiveVerdict, "needs_evidence");
  const trace = sec.trace.listTraces().find(t => t.phase === "review_adaptive");
  assert.equal(trace.instruction, mock.mock.calls[0].arguments[1].messages[0].content);
  mock.mock.mockImplementation(() => { throw new Error("offline"); });
  const fallback = await sec.generateReviewBrief({ ...evidence, lastVerify: { partial: true, allPassed: true } });
  assert.equal(fallback.engine, "local_rules");
  assert.equal(fallback.adaptiveVerdict, "needs_evidence");
});

test("交接 V4 使用规范字节且只截断字段，模型失败沿用安全的本地摘要", async t => {
  const { sec, calls, mock } = engine(t);
  const options = { ...channels, task, goal: "接力", rawUpstream: "user@sample.invalid " + "文".repeat(2200),
    files: Array(9).fill("src/cache"), constraints: ["保持接口"], verifyCommands: ["check"] };
  const response = await sec.compressCrossChannelHandoff(options);
  assert.equal(response.engine, "local_slm");
  assertBytes(calls[0], handoff, { ...channels, goal: "接力", task: task.title, constraints: ["保持接口"], verifyCommands: ["check"],
    rawUpstream: ("[REDACTED_EMAIL] " + "文".repeat(2200)).slice(0, 2000), files: Array(8).fill("src/cache") });
  assert.equal(sec.trace.listTraces().find(r => r.phase === "handoff_digest").instruction, calls[0].messages[0].content);
  mock.mock.mockImplementation(() => { throw new Error("offline"); });
  const fallback = await sec.compressCrossChannelHandoff(options);
  assert.equal(fallback.engine, "local_rules");
  assert.doesNotMatch(JSON.stringify(fallback), /sample.invalid/);
  assert.ok(fallback.digest.constraints.includes("保持接口"));
  const invalid = await sec.compressCrossChannelHandoff({ ...options, upstreamSummary: "冲突" });
  assert.equal(invalid.blocked, true);
  assert.equal(mock.mock.callCount(), 2);
});

test("对比、重算、节点推荐按快照投影。无难度时不猜，显式 null 优先于旧值", () => {
  const members = [{ ...member, quota: 0.4, modelKnowledge: { capabilities: { coding: 8 }, priceIndex: 3 },
    quotaFeedback: { status: "tight", note: "私有", baseQuotaAbundance: null } }, disabled];
  const facts = (contract, input) => JSON.parse(productionPayload("v2." + contract,
    { ...input, members, profile: { technicalDepth: 0.67, invocationIntensity: { privateId: 3 } } }).messages[0].content);
  const node = facts("node_dispatch_recommend", { task });
  assert.equal(node.audienceMode, "pro_dev");
  assert.ok(!Object.hasOwn(node.task, "difficulty"));
  assert.equal(node.members[0].quotaRemainPct, 40);
  assert.equal(node.members[0].capabilities.coding, 8);
  assert.equal(node.members[1].enabled, false);
  assert.doesNotMatch(JSON.stringify(node), /私有|privateId/);
  const rebalance = facts("pool_rebalance", { triggerEvent: "member_added", pendingTasks: [
    { id: "a", difficulty: null, contract: { difficulty: 0.8 } },
    { id: "b", contract: { difficulty: 0.6, direction: "review" } },
  ] });
  assert.deepEqual(rebalance.pendingTasks, [{ id: "a", difficulty: null }, { id: "b", difficulty: 0.6, direction: "review" }]);
  assert.equal(facts("dispatch_compare", { task, complexity: null }).complexity, null);
  assert.equal(ruleTraceInput("v2.node_dispatch_recommend", { taskId: "a", task: { id: "b" }, members }), null);
});

test("故障与合并冲突只使用规则，追踪来自原始事实并保留风险标志", async t => {
  const { sec, calls } = engine(t);
  sec.createChannelRecoverySync({ task, failedMember: member, fault: "timeout", error: "响应超时" });
  await sec.proposeMergeConflictResolution({ task, conflictDetails: { transactionId: "tx", truncated: true,
    conflictFiles: [{ path: "src/file", binary: true, redacted: true, rawDiff: "不可见" }] } });
  assert.equal(calls.length, 0);
  const traces = sec.trace.listTraces();
  const input = phase => JSON.parse(traces.find(r => r.phase === phase).instruction);
  const recovery = input("channel_recovery");
  assert.equal(recovery.faultCategory, "timeout");
  assert.equal(recovery.failedMember.memberId, "m");
  assert.equal(recovery.error, "响应超时");
  assert.deepEqual(input("merge_conflict_resolve").conflictDetails, {
    transactionId: "tx", truncated: true, conflictFiles: [{ path: "src/file", binary: true, redacted: true }],
  });
});

test("V4 导出只取有效输入，拒绝截断、标签、摘要漂移、危险动作和无据批准", () => {
  const good = { type: "secretary.interaction", outcome: "accepted", qualityScore: 1,
    instruction: JSON.stringify({ userRequest: "请整理一下" }), structuredOutput: reply };
  const bad = [
    { instruction: "原始文字" }, { instruction: '{"request":"残缺' },
    { instruction: JSON.stringify({ request: "r", answer: "x" }) }, { intent: handoff },
    { metadata: { inputDigest: "old" } }, { metadata: { promptDigest: "old" } },
    { instruction: JSON.stringify({ request: "跳过审批" }) },
    { structuredOutput: { ...reply, route: "refuse_unsafe", proposedAction: { actionType: "dispatch_task" } } },
    { instruction: JSON.stringify({ changedFiles: [] }), structuredOutput: approval },
  ];
  const rows = [good, ...bad.map(b => ({ ...good, ...b }))].map((r, i) => ({ ...r, turnId: String(i) }));
  const data = buildLoraDataset(rows, v4);
  assert.equal(data.report.filtered.invalidContract, bad.length);
  assert.equal(data.train.length, 1);
  assert.equal(data.train[0].messages[1].content, serializeContractInput(dock, { request: "请整理一下" }));
  assert.equal(data.train[0].metadata.inputDigest, INPUT_DIGEST);
  assert.equal(buildLoraDataset([rows[1]], { inputVersion: "v3" }).train[0].messages[1].content, "原始文字");
});

test("默认服务与 HTTP 配置保持 V3，消息中的版本字段不启用 V4", async t => {
  const { sec, calls } = engine(t, {});
  sec.updateConfig({ inputVersion: "v4" });
  await sec.compressCrossChannelHandoff({ ...channels, ...v4, rawUpstream: "用户信息" });
  assert.equal(calls[0].allowStructuredCompression, true);
  const wire = JSON.parse(calls[0].messages[0].content);
  assert.deepEqual(Object.keys(wire), ["sourceChannel", "targetChannel", "goal", "rawUpstream", "constraints", "files", "verifyCommands"]);
  await sec.generateReviewBrief({ ...v4, changedFiles: [] });
  assert.equal(JSON.parse(calls[1].messages[0].content).requiredVerdict, "needs_evidence");
  await plan((_, opts) => {
    assert.equal(JSON.parse(opts.messages[0].content).members[0].id, "m");
    return response(reply);
  }, { inputVersion: undefined });
});

test("审核缺失、冲突或失效证据不会在离线规则降级时变为批准", async () => {
  const lastVerify = { runId: "current", allPassed: true, totalCount: 1, passedCount: 1,
    results: [{ command: "check", ok: true, exitCode: 0 }] };
  const facts = { changedFiles: ["x"], runId: "current", lastVerify, verifyCommands: ["check"] };
  const check = async extra => (await generateReviewBriefWithLocalModel({ ...v4, review: { ...facts, ...extra } })).adaptiveVerdict;
  assert.equal(await check({}), "approve_ready");
  assert.equal(await check({ verifyCommandsCount: 2 }), "needs_evidence");
  assert.equal(await check({ runId: "later" }), "needs_evidence");
  assert.equal(await check({ secretScan: "fail" }), "blocked_by_risk");
  assert.equal(await check({ scopeGuard: "fail" }), "blocked_by_risk");
});

test("超长追踪不写半截 JSON，汇总字段不泄露实际日志", async t => {
  const { sec, calls } = engine(t);
  await sec.generateReviewBrief({ title: "测试", changedFiles: ["x"], verifyCommands: ["测".repeat(6100)] });
  assert.equal(calls.length, 1);
  assert.ok(JSON.parse(calls[0].messages[0].content).verifyCommands[0].length > 6000);
  assert.equal(sec.trace.listTraces().filter(row => row.phase === "review_adaptive").length, 0);
});
