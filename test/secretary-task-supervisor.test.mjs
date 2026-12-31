import test from "node:test";
import assert from "node:assert/strict";
import { createTaskSupervisor, waitForGuiResult } from "../server/secretary/task-supervisor.mjs";
import { buildLinkDescriptors } from "../web/console/flow-lines.js";
import { supervisionRows } from "../web/console/command-dock.js";

test("复用工作区时仅跟踪当前派工，GUI 占位回复不会提前送审或自动通过", () => {
  const task = { id: "a", projectId: "p", activeRunId: "run_01", status: "running" };
  const events = [];
  const supervisor = createTaskSupervisor({
    getTask: () => task,
    getApprovalPolicy: () => "direct_trust",
    approveTaskCompletion: () => assert.fail("不能自动通过"),
    onEvent: (name, data) => events.push({ name, ...data }),
  });
  const start = () => supervisor.start(task, { id: task.activeRunId }, "Worker", true);
  start();
  const previous = task.supervision.attemptId;
  start();
  assert.equal(supervisor.isCurrent(task, previous), false);
  assert.equal(supervisor.isCurrent(task, task.supervision.attemptId), true);
  for (const delivery of ["ax_pasted_only", "ax_sent_pending_reply", "ax_replied_partial", "ax_pending_completion"]) {
    supervisor.finish(task, { ok: true, delivery, reply: "尚未结束的内容" }, "Worker");
    assert.equal(task.status, "running");
    assert.equal(task.supervision.phase, delivery === "ax_pasted_only" ? "awaiting_send" : "awaiting_reply");
  }
  assert.ok(events.every(e => e.name === "secretary.task_status" && e.projectId === "p" && e.taskId === "a"));
  assert.doesNotMatch(JSON.stringify(events), /尚未结束的内容/);
});

test("GUI 完整正文需连续稳定两次，超时或停派后不接受迟到回复", async () => {
  const controller = new AbortController();
  const stream = [{ text: "一" }, { text: "一", suppressed: true }, { text: "二" }, { text: "二" }];
  const read = async () => ({ ok: true, ...stream.shift() });
  const options = { interval: 1, attempts: 4 };
  const result = await waitForGuiResult(read, controller.signal, options);
  assert.equal(result.text, "二");
  assert.equal(await waitForGuiResult(read, controller.signal, options), null);
  await assert.rejects(waitForGuiResult(async () => {
    controller.abort();
    return { ok: true, text: "迟到" };
  }, controller.signal, options), { name: "AbortError" });
});

test("并行验收只连到各自审批卡，选中运行任务或越界告警不会触发送审", () => {
  const tasks = ["running", "pending_review", "pending_review", "failed", "done", "pending_review"]
    .map((status, i) => ({ id: "t" + i, status }));
  const visibleCardIds = new Set(tasks.map(t => t.id));
  const reviewTargetTaskIds = new Set([...visibleCardIds].slice(0, -1));
  const links = () => buildLinkDescriptors({
    tasks, selectedTaskId: "t0", visibleCardIds, reviewTargetTaskIds,
    telemetryByTask: { t0: { scopeBlocked: true }, t1: { scopeBlocked: true } },
  }).filter(link => link.kind === "center_to_right").map(link => [link.taskId, link.state]);
  assert.deepEqual(links(), [["t1", "alert"], ["t2", "review"]]);
  tasks[1].status = "done";
  assert.deepEqual(links(), [["t2", "review"]]);
  visibleCardIds.delete("t2");
  assert.deepEqual(links(), []);
});

test("助手只展示当前工程的派工和实测变更，不串用上一个工程的遥测", () => {
  const tasks = ["p", "q"].map(id => ({
    projectId: id, id, title: id, status: "running",
    supervision: { phase: "monitoring", memberName: "Worker", updatedAt: "2026-12-01" },
  }));
  const telemetry = { projectId: "p", tasks: { p: {
    hasWorktree: true, changedCount: 5, outOfScopeCount: 1, scopeBlocked: true,
  } } };
  const rows = () => supervisionRows({ currentProjectId: "p", tasks, telemetry });
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].alert, true);
  assert.match(rows()[0].text, /5 个文件.*越界 1/);
  telemetry.projectId = "q";
  assert.doesNotMatch(rows()[0].text, /文件|越界/);
});
