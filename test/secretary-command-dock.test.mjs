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
  t.mock.method(globalThis, "fetch", async (url, options) => {
    mock.calls++;
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, "127.0.0.1");
    if (pathname === "/props") return Response.json({
      model_alias: "projectshow-qwen3", total_slots: 1, is_sleeping: false, default_generation_settings: { n_ctx: 4096 },
    });
    if (pathname === "/apply-template") return Response.json({ prompt: "command" });
    if (pathname === "/tokenize") return Response.json({ tokens: [1, 2] });
    assert.equal(pathname, "/completion");
    const action = JSON.parse(options.body).json_schema.properties.action.enum[0];
    const content = JSON.stringify({ action, member: "Worker", text: "模型提取", ...mock.result });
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
  mock.result = { action: "dispatch" };
  await assert.rejects(send("打开账本"));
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

test("P3.2 Lite 模式下指令窗不会降级到外接 API", async t => {
  const { send, mock } = fixture(t, "external-api");
  await assert.rejects(send("打开账本"), /Lite/);
  assert.equal(mock.calls, 0);
});
