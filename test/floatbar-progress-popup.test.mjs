import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  buildInteractionNotice,
  buildTaskProgressNotice,
  selectTaskQuickView,
} from "../web/floatbar/progress.js";

const ROOT = path.resolve(import.meta.dirname, "..");

function task(overrides = {}) {
  return {
    id: "task-t12",
    projectId: "project-a",
    title: "T12 桌面互动球进度弹窗",
    status: "running",
    updatedAt: "2026-12-19T08:00:00.000Z",
    runs: [{ id: "run-1" }],
    ...overrides,
  };
}

test("T12 task SSE notices cover progress, review, failure, confirmation and completion", () => {
  const cases = [
    ["task.dispatched", task(), "running", "tasks", 4000],
    ["task.updated", task({ status: "pending_review" }), "review", "tasks", 4000],
    ["task.updated", task({ status: "failed" }), "error", "tasks", 5000],
    ["task.updated", task({ status: "verify_failed" }), "error", "tasks", 5000],
    ["task.updated", task({ status: "merge_conflict" }), "error", "tasks", 5000],
    ["task.updated", task({ status: "waiting_user" }), "waiting", "inbox", 5000],
    ["task.updated", task({ status: "done" }), "success", "tasks", 3500],
  ];
  for (const [eventName, value, tone, focus, durationMs] of cases) {
    const notice = buildTaskProgressNotice({ eventName, payload: { task: value }, projectId: "project-a" });
    assert.ok(notice, `${eventName}/${value.status} should notify`);
    assert.equal(notice.taskId, value.id);
    assert.equal(notice.tone, tone);
    assert.equal(notice.focus, focus);
    assert.equal(notice.durationMs, durationMs);
    assert.ok(notice.durationMs >= 3000 && notice.durationMs <= 5000);
    assert.ok(notice.title.length > 0);
    assert.ok(notice.message.includes(value.title));
  }

  const rework = buildTaskProgressNotice({
    eventName: "task.updated",
    payload: { task: task({ reworkHistory: [{ round: 1 }] }) },
    projectId: "project-a",
    previousTask: task({ status: "verify_failed" }),
  });
  assert.match(rework.message, /重新执行/);
});

test("T12 notices ignore irrelevant, duplicate and cross-project events", () => {
  assert.equal(buildTaskProgressNotice({
    eventName: "task.updated",
    payload: { task: task({ status: "draft" }) },
    projectId: "project-a",
  }), null);
  assert.equal(buildTaskProgressNotice({
    eventName: "task.updated",
    payload: { task: task({ projectId: "project-b" }) },
    projectId: "project-a",
  }), null);
  assert.equal(buildTaskProgressNotice({
    eventName: "task.updated",
    payload: { task: task() },
    projectId: "project-a",
    previousTask: task(),
  }), null);
  assert.equal(buildTaskProgressNotice({ eventName: "task.updated", payload: null, projectId: "project-a" }), null);
  assert.equal(buildTaskProgressNotice({ eventName: "task.updated", payload: { task: task() }, projectId: "" }), null);
});

test("T12 interaction notices and active-task quick view are scoped and actionable", () => {
  const interaction = buildInteractionNotice({
    eventName: "interaction.created",
    payload: { id: "req-1", projectId: "project-a", taskId: "task-t12", title: "需要确认命令执行" },
    projectId: "project-a",
  });
  assert.equal(interaction.tone, "waiting");
  assert.equal(interaction.focus, "inbox");
  assert.equal(interaction.durationMs, 5000);
  assert.equal(interaction.key, "interaction:req-1");
  assert.equal(buildInteractionNotice({
    eventName: "interaction.resolved",
    payload: { id: "req-1", projectId: "project-a" },
    projectId: "project-a",
  }), null);
  assert.equal(buildInteractionNotice({
    eventName: "interaction.created",
    payload: { id: "req-1", projectId: "project-b" },
    projectId: "project-a",
  }), null);

  const tasks = [
    task({ id: "running", status: "running", title: "正在执行" }),
    task({ id: "review", status: "pending_review", title: "等待验收" }),
    task({ id: "waiting", status: "waiting_user", title: "等待确认" }),
    task({ id: "failed", status: "failed", title: "执行失败" }),
    task({ id: "done", status: "done", title: "已完成" }),
    task({ id: "other", projectId: "project-b", status: "running", title: "其他工程" }),
  ];
  const quickView = selectTaskQuickView(tasks, "project-a");
  assert.deepEqual(quickView.map((item) => item.taskId), ["waiting", "failed", "review", "running"]);
  assert.equal(quickView[0].focus, "inbox");
  assert.ok(quickView.every((item) => item.title && item.statusLabel));
  assert.equal(selectTaskQuickView([], "project-a").length, 0);
});

test("T12 floatbar markup and behavior provide timed clickable popup plus hover/right-click overview", () => {
  const html = fs.readFileSync(path.join(ROOT, "web/floatbar.html"), "utf8");
  const main = fs.readFileSync(path.join(ROOT, "web/floatbar/main.js"), "utf8");
  for (const id of ["fb-progress-popup", "fb-progress-open", "fb-progress-close", "fb-task-overview", "fb-task-overview-list"]) {
    assert.match(html, new RegExp(`id=["']${id}["']`));
  }
  assert.match(html, /aria-live=["']polite["']/);
  assert.match(main, /task\.dispatched/);
  assert.match(main, /interaction\.created/);
  assert.match(main, /showProgressNotice/);
  assert.match(main, /showTaskOverview/);
  assert.match(main, /mouseenter/);
  assert.match(main, /contextmenu/);
  assert.match(main, /clearTimeout\(popupTimer\)/);
  assert.match(main, /overlay_resize/);
  assert.match(main, /openConsole\(notice\.focus/);
  assert.doesNotMatch(main, /innerHTML\s*=/);
});

test("T12 native hosts expand or present transient surfaces and restore without stopping background work", () => {
  const mac = fs.readFileSync(path.join(ROOT, "hosts/mac/ProjectShowHost.swift"), "utf8");
  assert.match(mac, /overlay_resize/);
  assert.match(mac, /floatOverlayRestoreFrame/);
  assert.match(mac, /resizeFloatPanelForOverlay/);
  assert.match(mac, /presentConsole\(focus:/);
  assert.match(mac, /floatOverlayRestoreFrame = nil/);

  const win = fs.readFileSync(path.join(ROOT, "hosts/win/ProjectShowHost.ps1"), "utf8");
  assert.match(win, /Show-TaskProgressPopup/);
  assert.match(win, /Show-TaskOverview/);
  assert.match(win, /Add_MouseEnter/);
  assert.match(win, /Add_MouseRightClick|MouseButtons.*Right/);
  assert.match(win, /TaskStream\.ps1/);
  assert.match(win, /Start-TaskStream/);
  assert.match(win, /Stop-TaskStream/);
  assert.doesNotMatch(win, /Invoke-RestMethod[^\n]*\/api\/projects/);
  assert.match(win, /Interval\s*=\s*4000/);
  assert.match(win, /Start-Process "\$BaseUrl\/console#tasks"/);
});

test("T12 same run can re-enter running, waiting and failure without duplicating repeated frames", () => {
  let previousTask = null;
  const notices = [];
  for (const status of ["running", "running", "waiting_user", "running", "waiting_user", "running", "failed", "running", "failed"]) {
    const incoming = task({ status, activeRunId: "one" });
    const notice = buildTaskProgressNotice({
      projectId: incoming.projectId, eventName: "task.updated", payload: { task: incoming }, previousTask,
    });
    if (notice) notices.push(notice.tone);
    previousTask = incoming;
  }
  assert.deepEqual(notices, ["running", "waiting", "running", "waiting", "running", "error", "running", "error"]);
  const main = fs.readFileSync(path.join(ROOT, "web/floatbar/main.js"), "utf8");
  assert.doesNotMatch(main, /recentNoticeKeys/);
  assert.match(main, /notice\.key\.startsWith\("interaction:"\)/);
});

test("T12 vertical dock keeps the bar height and right click pins a hover preview", () => {
  const mac = fs.readFileSync(path.join(ROOT, "hosts/mac/ProjectShowHost.swift"), "utf8");
  assert.match(mac, /minHeight = targetSizeFor\(mode: floatMode, edge: floatDockEdge\)\.height/);
  assert.match(mac, /height: max\(minHeight,/);
  const main = fs.readFileSync(path.join(ROOT, "web/floatbar/main.js"), "utf8");
  assert.match(main, /if \(overviewPinned\) return hideOverview\(\)/);
  assert.match(main, /if \(!overviewPinned && !overviewEl.hidden\)/);
  assert.match(main, /fb-overview-close/);
});

test("T12 Windows reads scoped SSE frames asynchronously and stops the stream with the host", () => {
  const stream = fs.readFileSync(path.join(ROOT, "hosts/win/TaskStream.ps1"), "utf8");
  assert.match(stream, /GetStreamAsync\("\$BaseUrl\/stream"\)/);
  assert.match(stream, /ReadLineAsync\(\)/);
  assert.match(stream, /AllowAutoRedirect = \$false/);
  assert.match(stream, /projectId -cne \$script:TaskProjectId/);
  assert.match(stream, /previous\.status -ne \$task\.status/);
  assert.match(stream, /TaskHttp\.Dispose\(\)/);
  assert.doesNotMatch(stream, /Invoke-RestMethod|Get-Content|\.token\b/);
  for (const event of ["task.updated", "task.dispatched", "interaction.created"]) assert.ok(stream.includes(event));
});
