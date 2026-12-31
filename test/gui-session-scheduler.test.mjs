import test from "node:test";
import assert from "node:assert/strict";

import {
  createGuiSessionScheduler,
  resolveGuiSessionConfig,
} from "../server/orchestrator/gui-session-scheduler.mjs";

function makeHarness({ members = {}, tasks = {}, queue = [] } = {}) {
  const taskMap = new Map(Object.entries(tasks));
  const memberMap = new Map(Object.entries(members));
  const events = [];
  const persists = [];
  const dispatched = [];
  const scheduler = createGuiSessionScheduler({
    queue,
    getTask: id => taskMap.get(id) || null,
    listTasks: () => [...taskMap.values()],
    getMember: id => memberMap.get(id) || null,
    dispatchQueued: (taskId, memberId) => {
      const t = taskMap.get(taskId);
      if (!t || t.status !== "ready") throw new Error("任务非 ready，拒绝补位派发");
      t.status = "running";
      dispatched.push({ taskId, memberId });
      // 模拟状态迁移回调重入（不得导致重入死循环或重复派发）
      scheduler.notifyTaskTransition(taskId, "running");
    },
    onEvent: (type, payload) => events.push({ type, payload }),
    onPersist: ev => persists.push(ev || { type: "snapshot" }),
  });
  return { taskMap, memberMap, queue, events, persists, dispatched, scheduler };
}

test("resolveGuiSessionConfig：默认串行（有效槽位 1）、显式 true 才多窗口、串行模式有效槽位恒为 1", () => {
  assert.deepEqual(resolveGuiSessionConfig({}), {
    maxConcurrentGuiSessions: 3, queueWhenFull: true, supportsMultiWindowConcurrent: false, effectiveLimit: 1,
  });
  assert.equal(resolveGuiSessionConfig({ supportsMultiWindowConcurrent: true }).effectiveLimit, 3, "显式开启 true 才走多窗口并发");
  assert.equal(resolveGuiSessionConfig({ maxConcurrentGuiSessions: 0 }).maxConcurrentGuiSessions, 3);
  assert.equal(resolveGuiSessionConfig({ maxConcurrentGuiSessions: 11 }).maxConcurrentGuiSessions, 3);
  const serial = resolveGuiSessionConfig({ maxConcurrentGuiSessions: 5, supportsMultiWindowConcurrent: false });
  assert.equal(serial.effectiveLimit, 1);
});

test("容量口径：running/waiting_user/disconnected 占槽，pending_review/done/ready/failed 释放", () => {
  const { scheduler } = makeHarness({
    members: { g1: { id: "g1", kind: "gui", name: "G1" } },
    tasks: {
      a: { id: "a", status: "running", assignee: "g1" },
      b: { id: "b", status: "waiting_user", assignee: "g1" },
      c: { id: "c", status: "disconnected", assignee: "g1" },
      d: { id: "d", status: "pending_review", assignee: "g1" },
      e: { id: "e", status: "done", assignee: "g1" },
      f: { id: "f", status: "ready", assignee: "g1" },
      g: { id: "g", status: "failed", assignee: "g1" },
      h: { id: "h", status: "running", assignee: "other" },
      i: { id: "i", status: "running", assignee: "other", activeRunId: "r1", runs: [{ id: "r1", clientId: "g1" }] },
    },
  });
  assert.equal(scheduler.activeCount("g1"), 4);
});

test("未满直接放行、超限排队幂等且文案精确、queueWhenFull=false 拒绝、不支持多窗口自动串行", () => {
  const { taskMap, queue, events, scheduler } = makeHarness({
    members: {
      g1: { id: "g1", kind: "gui", name: "Gemini", maxConcurrentGuiSessions: 2, queueWhenFull: true, supportsMultiWindowConcurrent: true },
      g2: { id: "g2", kind: "gui", name: "NoQueue", maxConcurrentGuiSessions: 1, queueWhenFull: false, supportsMultiWindowConcurrent: true },
      g3: { id: "g3", kind: "gui", name: "Kimi", supportsMultiWindowConcurrent: false },
    },
    tasks: {
      a: { id: "a", status: "running", assignee: "g1" },
      b: { id: "b", status: "running", assignee: "g1" },
      c: { id: "c", status: "ready", assignee: "g1" },
      d0: { id: "d0", status: "running", assignee: "g2" },
      d: { id: "d", status: "ready", assignee: "g2" },
      e: { id: "e", status: "running", assignee: "g3" },
      f: { id: "f", status: "ready", assignee: "g3" },
    },
  });

  taskMap.get("a").status = "pending_review";
  assert.equal(scheduler.checkCapacityOrEnqueue("c", "g1").queued, false, "释放一个槽位后不再排队");
  taskMap.get("a").status = "running";

  const q1 = scheduler.checkCapacityOrEnqueue("c", "g1");
  assert.equal(q1.queued, true);
  assert.equal(q1.position, 1);
  assert.equal(q1.message, "排队中，第 1 位（等待 @Gemini 空闲会话窗口）");
  assert.equal(taskMap.get("c").status, "ready", "排队任务保持 ready");
  assert.equal(queue.length, 1);

  const q1Again = scheduler.checkCapacityOrEnqueue("c", "g1");
  assert.equal(q1Again.position, 1);
  assert.equal(queue.length, 1, "重复派工幂等不重复入队");
  assert.ok(events.some(e => e.type === "gui.session_queued" && e.payload.position === 1));

  const reject = scheduler.checkCapacityOrEnqueue("d", "g2");
  assert.equal(reject.queued, false);
  assert.equal(reject.rejectCode, "GUI_SESSION_LIMIT");
  assert.match(reject.message, /并发会话已达上限/);

  const serialQ = scheduler.checkCapacityOrEnqueue("f", "g3");
  assert.equal(serialQ.queued, true, "不支持多窗口的客户端第 2 个任务自动串行排队");
  assert.match(serialQ.note, /客户端不支持多窗口同时执行/);
});

test("排水补位按 FIFO、自动跳过失效项、防重入、优先下一位与移出队列保留绑定", () => {
  const { taskMap, queue, scheduler, dispatched } = makeHarness({
    members: { g1: { id: "g1", kind: "gui", name: "G1", maxConcurrentGuiSessions: 1 } },
    tasks: {
      active: { id: "active", status: "running", assignee: "g1" },
      q1: { id: "q1", status: "ready", assignee: "g1" },
      q2: { id: "q2", status: "ready", assignee: "g1" },
      q3: { id: "q3", status: "ready", assignee: "g1" },
      stale: { id: "stale", status: "ready", assignee: "someone_else" },
      gone: { id: "gone", status: "cancelled", assignee: "g1" },
    },
  });

  for (const id of ["q1", "q2", "q3", "stale", "gone"]) {
    assert.equal(scheduler.checkCapacityOrEnqueue(id, "g1").queued, true);
  }
  // stale 因 assignee 不匹配入队后会被 prune 清理；先手动模拟外部改绑
  assert.deepEqual(queue.map(q => q.taskId), ["q1", "q2", "q3", "stale", "gone"]);

  // q3 优先下一位 -> 成为队首
  const pr = scheduler.prioritizeQueued("q3");
  assert.equal(pr.ok, true);
  assert.deepEqual(queue.slice(0, 2).map(q => q.taskId), ["q3", "q1"]);

  // 取消 q2（移出队列）：任务仍 ready 且保留 assignee
  const cancel = scheduler.cancelQueued("q2");
  assert.equal(cancel.removed, 1);
  assert.equal(taskMap.get("q2").status, "ready");
  assert.equal(taskMap.get("q2").assignee, "g1");
  assert.ok(!queue.some(q => q.taskId === "q2"));

  // 释放 active 槽位 -> drain 应先跳过失效项 stale/gone，派发 q3
  taskMap.get("active").status = "pending_review";
  const n1 = scheduler.drainQueue("g1");
  assert.equal(n1, 1);
  assert.deepEqual(dispatched.map(d => d.taskId), ["q3"]);
  assert.equal(taskMap.get("q3").status, "running");
  assert.deepEqual(queue.map(q => q.taskId), ["q1"], "槽位再次占满后 q1 继续保留在队列中");
  assert.ok(!queue.some(q => q.taskId === "stale" || q.taskId === "gone"), "失效队列项被清理");

  // q3 完成后自动补位 q1
  taskMap.get("q3").status = "done";
  scheduler.notifyTaskTransition("q3", "done");
  assert.deepEqual(dispatched.map(d => d.taskId), ["q3", "q1"]);
  assert.equal(queue.length, 0);
});

test("重启恢复：清理无效项并在空闲槽位立即补位；dispose 后不再派发", () => {
  const queue = [
    { taskId: "doneTask", memberId: "g1", projectId: "p", enqueuedAt: "2026-12-26T00:00:00Z" },
    { taskId: "next", memberId: "g1", projectId: "p", enqueuedAt: "2026-12-26T00:00:01Z" },
  ];
  const { scheduler, dispatched } = makeHarness({
    queue,
    members: { g1: { id: "g1", kind: "gui", name: "G1", supportsMultiWindowConcurrent: true } },
    tasks: {
      doneTask: { id: "doneTask", status: "done", assignee: "g1" },
      next: { id: "next", status: "ready", assignee: "g1" },
    },
  });
  scheduler.restoreOnStartup({ deferMs: 0 });
  assert.deepEqual(dispatched.map(d => d.taskId), ["next"]);
  assert.equal(queue.length, 0);

  const q2 = scheduler.checkCapacityOrEnqueue("doneTask", "g1");
  assert.equal(q2.queued, false);
  scheduler.dispose();
  assert.equal(scheduler.drainQueue("g1"), 0);
});
