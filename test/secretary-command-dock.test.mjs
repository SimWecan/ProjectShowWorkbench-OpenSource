import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import { applyDockCommand, dockIntent } from "../server/secretary/dock-command.mjs";

function fixture(t, provider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-command-"));
  fs.mkdirSync(path.join(dir, "local-slm"));
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "local-fixture-only");
  const app = createSecretaryApp({ dataDir: dir, port: 0, dryRunLaunch: true }, provider);
  t.after(async () => {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const mock = { calls: 0, result: {} };
  let input;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    mock.calls++;
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, "127.0.0.1");
    if (pathname === "/props") return Response.json({
      model_alias: "projectshow-qwen3", total_slots: 1, is_sleeping: false, default_generation_settings: { n_ctx: 4096 },
    });
    if (pathname === "/apply-template") {
      input = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
      return Response.json({ prompt: "command" });
    }
    if (pathname === "/tokenize") return Response.json({ tokens: [1, 2] });
    assert.equal(pathname, "/completion");
    // The simulated model answers from the request, not the first allowed action.
    const schema = JSON.parse(options.body).json_schema;
    assert.equal(schema.properties.route.enum.length, 5);
    const type = [
      [/^打开账本/, "ledger"], [/^查看审批/, "approvals"], [/^打开工程树/, "tree"], [/灵感/, "inspiration"],
      [/^新建任务/, "create"], [/^改名/, "rename"], [/^更新当前/, "goal"], [/^分配/, "assign"],
      [/^(派工|让 )/, "dispatch_task"],
    ].find(([pattern]) => pattern.test(input.request))?.[1] || "answer";
    const content = JSON.stringify({
      schemaVersion: "v2.dock_router", audienceMode: "hybrid", reply: "模型回答",
      route: type === "answer" ? "status_or_advice" : type === "dispatch_task" ? "propose_dispatch_or_relay" : "local_ui_or_task",
      requiresConfirmation: ["create", "rename", "goal", "assign", "dispatch_task"].includes(type),
      proposedAction: { actionType: type, targetMemberId: input.members[0].id, instructionSummary: "模型提取" },
      ...mock.result,
    });
    return Response.json({ content, tokens_predicted: 10, truncated: false });
  });
  const o = app.orchestrator, sec = o.secretary;
  o.registerProject({ id: "p", name: "演示", rootPath: dir });
  const task = o.createTask("p", { id: "t", title: "旧标题", goal: "保留目标" });
  o.memberRegistry.upsert({ name: "Worker", kind: "api", provider: "custom", model: "test", baseUrl: "http://127.0.0.1:1" });
  const send = (message, extra) => sec.runTurn({
    projectId: "p", selectedTaskId: "t", message, liveUiContext: { commandDock: true }, ...extra,
  });
  return { mock, task, sec, send, o, tasks: () => o.listProjectTasks("p").tasks };
}

test("P3.2 只读面板与问答不发确认卡，否定或多成员指令不会启动派工", async t => {
  const { send, sec, task } = fixture(t);
  for (const [message, action] of [
    ["打开账本", "ledger"], ["查看审批中心", "approvals"], ["打开工程树", "tree"],
    ["灵感", "inspiration"], ["【灵感】", "inspiration"], ["打开灵感窗口", "inspiration"], ["查看灵感", "inspiration"],
    ["如何派工给 @Worker？", "answer"], ["先不要派工给 @Worker", "answer"],
    ["派工给 @Worker 和 @Other", "answer"], ["派工给 @虚构成员", "answer"],
    ["新建任务「」", "answer"], ["新建任务", "answer"], ["派工", "answer"],
    ["派工给 @Worker2", "answer"], ["创建任务树", "answer"],
  ]) {
    const res = await send(message);
    assert.equal(res.command.action, action, message);
    assert.equal(res.pending, false);
    assert.equal(sec.getTurn(res.turnId), null);
  }
  assert.equal(dockIntent("新建任务「打开账本和派工」"), "create");
  assert.equal(task.assignee, null);
  assert.equal(task.runs.length, 0);
});

test("P3.2 新建需确认且只写入一次，改标题和目标互相独立，支持取消", async t => {
  const { send, sec, task, tasks } = fixture(t);
  const create = await send("新建任务「核对用量」", { selectedTaskId: null });
  assert.equal(create.status, "awaiting_confirm");
  await assert.rejects(sec.confirmTurn(create.turnId, { onlyReadSteps: true }), /只读/);
  assert.equal(tasks().length, 1);
  const res = await sec.confirmTurn(create.turnId, { promptOverride: "改写" });
  await assert.rejects(sec.confirmTurn(create.turnId), /过期/);
  assert.equal(tasks().length, 2);
  const created = tasks().find(x => x.id === res.taskId);
  assert.equal(created.title, "核对用量");
  assert.equal(created.status, "draft");
  const cancelled = await send("改名为「不生效」");
  sec.cancelTurn(cancelled.turnId);
  await assert.rejects(sec.confirmTurn(cancelled.turnId), /过期/);
  assert.equal(task.title, "旧标题");
  await sec.confirmTurn((await send("改名为「新标题」")).turnId);
  assert.equal(task.title, "新标题");
  assert.equal(task.contract.goal, "保留目标");
  await sec.confirmTurn((await send("更新当前任务目标为检查报表")).turnId);
  assert.equal(task.contract.goal, "检查报表");
  assert.equal(task.title, "新标题");
});

test("P3.2 分配只绑定，明确派工才可启动，确认时复查依赖与成员", async t => {
  const { send, sec, task, o } = fixture(t);
  const assign = await send("分配给 @Worker，不要派工");
  assert.equal(assign.command.action, "assign");
  assert.equal(task.assignee, null);
  await sec.confirmTurn(assign.turnId, { targetMember: "Other" });
  assert.equal(task.assignee, assign.command.memberId);
  assert.equal(task.runs.length, 0);
  const dispatch = await send("让 @Worker执行这个任务");
  const turn = sec.getTurn(dispatch.turnId);
  assert.equal(turn.command.action, "dispatch");
  const calls = [];
  const deps = {
    getProject: () => ({ id: "p" }), getTask: id => id === "t" ? task : null,
    listMembers: () => o.memberRegistry.list(), dispatchTaskToMember: (...args) => calls.push(args),
  };
  assert.throws(() => applyDockCommand(turn, { ...deps, listMembers: () => [] }), /成员已变化/);
  assert.throws(() => applyDockCommand(turn, { ...deps, getTask: () => ({ ...task, dependsOn: ["upstream"] }) }), /依赖/);
  assert.equal(calls.length, 0);
  applyDockCommand(turn, deps);
  assert.deepEqual(calls, [["t", { memberId: task.assignee, mode: "develop" }]]);
});

test("P3.2 拒绝跨工程、模型越权、过期任务和停用后的确认", async t => {
  const { send, mock, sec, task, o } = fixture(t);
  await assert.rejects(send("改名为「其他」", { projectId: null }), /失效/);
  assert.equal(mock.calls, 0);
  mock.result = { route: "propose_dispatch_or_relay", requiresConfirmation: true,
    proposedAction: { actionType: "dispatch_task" } };
  assert.equal((await send("打开账本")).command.action, "ledger");
  assert.equal(mock.calls, 0);
  await assert.rejects(send("打开账本分析上月支出"), /派工不一致/);
  mock.result = { taskId: "other" };
  await assert.rejects(send("新建任务「测试」"));
  mock.result = {};
  const stale = await send("改名为「其他」");
  o.transitionTask(task.id, "ready");
  await assert.rejects(sec.confirmTurn(stale.turnId), /已变更/);
  const disabled = await send("改名为「其他」");
  sec.updateConfig({ enabled: false });
  await assert.rejects(sec.confirmTurn(disabled.turnId), /停用/);
  assert.equal(task.title, "旧标题");
  assert.equal(task.runs.length, 0);
});

test("T8 指令的确认、取消和过期重试只反馈对应交互，双方案分别归因", async t => {
  const { send, sec, o } = fixture(t);
  const create = await send("新建任务「本地核验」");
  await sec.confirmTurn(create.turnId);
  await assert.rejects(sec.confirmTurn(create.turnId), /过期/);
  o.memberRegistry.upsert({ name: "Other", kind: "api", provider: "custom", model: "test", baseUrl: "http://127.0.0.1:1" });
  const dispatch = await send("派工给 @Worker");
  assert.ok(dispatch.dispatchCompare);
  sec.cancelTurn(dispatch.turnId);
  const rows = sec.trace.listTraces({ projectId: "p" });
  const interactions = rows.filter(r => r.type === "secretary.interaction");
  assert.equal(interactions.length, 3);
  for (const row of interactions) {
    assert.equal(row.structuredOutput.schemaVersion, "v2." + row.phase);
    const feedback = rows.filter(r => r.interactionId === row.id);
    assert.deepEqual(feedback.map(r => r.outcome), [row.turnId === create.turnId ? "accepted" : "cancelled"]);
    assert.equal(feedback[0].taskId, "t");
  }
});

test("T8 审核简报按返工轮次反馈，后一次审批不会覆盖已打回的反馈", async t => {
  const { sec, o, task } = fixture(t);
  for (const status of ["ready", "running", "pending_review"]) o.transitionTask(task.id, status);
  const first = await o.generateTaskReviewBrief(task.id);
  o.rejectTaskRework(task.id, { reason: "补测试", redeliver: false });
  o.transitionTask(task.id, "pending_review");
  const second = await o.generateTaskReviewBrief(task.id);
  o.approveTaskCompletion(task.id);
  o.approveTaskCompletion(task.id);
  const rows = sec.trace.listTraces({ projectId: "p" });
  const refs = [first, second].map(x => x.brief.traceRef);
  assert.notEqual(refs[0].interactionId, refs[1].interactionId);
  assert.equal(rows.filter(r => r.type === "secretary.feedback").length, 2);
  for (const [i, ref] of refs.entries()) {
    assert.equal(rows.find(r => r.id === ref.interactionId).structuredOutput.schemaVersion, "v2.review_adaptive");
    assert.equal(rows.find(r => r.interactionId === ref.interactionId).outcome, i ? "approved" : "rejected");
  }
});

test("T8 返工后未重生成简报或直接信任被拒，都不能为旧简报补记采纳", async t => {
  const { sec, o, task } = fixture(t);
  for (const status of ["ready", "running", "pending_review"]) o.transitionTask(task.id, status);
  await o.generateTaskReviewBrief(task.id);
  o.rejectTaskRework(task.id, { reason: "补证据", redeliver: false });
  o.approveTaskCompletion(task.id);
  const next = o.createTask("p", { id: "trust", title: "自动任务" });
  for (const status of ["ready", "running", "pending_review"]) o.transitionTask(next.id, status);
  await o.generateTaskReviewBrief(next.id);
  assert.throws(() => o.approveTaskCompletion(next.id, { approvedBy: "direct_trust" }), /用户/);
  assert.equal(next.status, "pending_review");
  const feedback = sec.trace.listTraces({ projectId: "p" }).filter(r => r.type === "secretary.feedback");
  assert.deepEqual(feedback.map(r => r.outcome), ["rejected"]);
});

test("P3.2 Lite 模式下指令窗不会降级到外接 API", async t => {
  const { send, mock } = fixture(t, "external-api");
  assert.equal((await send("打开账本")).modelUsed, false);
  await assert.rejects(send("新建任务「整理账本」"), /Lite/);
  assert.equal(mock.calls, 0);
});

test("T5 推荐保持只读，备选仅可选一次，派工前校验任务版本和成员", async t => {
  const { o, send, sec, task } = fixture(t);
  o.memberRegistry.upsert({ name: "Beta", kind: "cli", cliCommand: "echo" });
  const result = await send("请推荐性价比方案");
  assert.equal(result.pending, false);
  assert.equal(result.canSelect, true);
  assert.equal(task.runs.length, 0);
  await assert.rejects(sec.confirmTurn(result.turnId), /待确认/);
  assert.throws(() => sec.selectDispatch(result.turnId, "other"), /失效/);
  const { command } = sec.selectDispatch(result.turnId, "alternative");
  assert.equal(command.memberId, result.dispatchCompare.alternative.memberId);
  assert.equal(command.thinkingLevel, result.dispatchCompare.alternative.thinkingLevel);
  assert.throws(() => sec.selectDispatch(result.turnId, "primary"), /失效/);
  assert.equal(task.runs.length, 0);
  o.transitionTask(task.id, "ready");
  await assert.rejects(sec.confirmTurn(result.turnId), /已变更/);
  const next = await send("请推荐性价比方案");
  sec.cancelTurn(next.turnId);
  assert.throws(() => sec.selectDispatch(next.turnId, "primary"), /失效/);
  assert.equal(task.runs.length, 0);
});

test("T37 指令窗不从标题推算难度，确认前重新读取额度且不得擅自换人", async t => {
  const { o, send, sec, task } = fixture(t);
  o.memberRegistry.upsert({ name: "Beta", kind: "cli", cliCommand: "echo" });
  task.title = "超复杂跨模块架构重构";
  const result = await send("请推荐性价比方案");
  assert.equal(result.dispatchCompare.estimatedComplexity, null);
  assert.equal(result.dispatchCompare.needsUserConfirmation, true);
  const { command } = sec.selectDispatch(result.turnId, "primary");
  const feedback = await send("@" + command.memberName + " 额度已耗尽，2小时后恢复");
  assert.equal(feedback.quotaFeedback?.status, "exhausted");
  await assert.rejects(sec.confirmTurn(result.turnId), /不可用|离线|额度/);
  assert.equal(task.runs.length, 0);
  assert.equal(task.assignee, null);
});
