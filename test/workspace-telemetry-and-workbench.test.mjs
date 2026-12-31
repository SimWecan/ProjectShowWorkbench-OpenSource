import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createWorkspaceTelemetry, deriveTaskHealth } from "../server/orchestrator/telemetry.mjs";
import { buildFocusWindowSpec, focusClientWindow } from "../server/platform/index.mjs";
import { createApp } from "../server/app.mjs";
import {
  computeBezierPath,
  clampAnchorY,
  classifyLinkState,
  buildLinkDescriptors,
} from "../web/console/flow-lines.js";
import {
  selectWorkbenchTasks,
  sortCardsByAnchorY,
  formatCompactNumber,
  createTwoStepGuard,
  createCardAutoCollapseManager,
  AUTO_COLLAPSE_IDLE_MS,
} from "../web/console/worker-board.js";

function initTempGitRepo(prefix = "ps-telemetry-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "secret"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "ok.js"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "secret", "outside.txt"), "do not touch\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("telemetry engine detects real git numstat diffs, allowedPaths out-of-scope alert, and fs.watch events", async () => {
  const repoDir = initTempGitRepo();
  const project = { id: "proj_tel", name: "TelRepo", rootPath: repoDir, defaultBranch: "main" };
  const task = {
    id: "task_tel_1",
    projectId: project.id,
    title: "仅允许改动 src/**",
    status: "running",
    assignee: "m_cursor",
    contract: { allowedPaths: ["src/**"], forbiddenPaths: [] },
    runs: [],
  };

  const events = [];
  const telemetry = createWorkspaceTelemetry({
    getProject: (id) => (id === project.id ? project : null),
    listProjectTasks: (id) => (id === project.id ? { tasks: [task] } : { tasks: [] }),
    getTask: (id) => (id === task.id ? task : null),
    getLedgerSummary: () => ({ totals: { totalTokens: 4200, cost: 0.012 }, symbol: "¥", currency: "CNY" }),
    onTelemetry: (snap) => events.push(snap),
    debounceMs: 60,
  });

  try {
    const initial = telemetry.watchProject(project.id);
    assert.equal(initial.projectId, project.id);
    assert.equal(initial.workspace.branch, "main");
    assert.equal(initial.workspace.dirty, false);
    assert.equal(initial.tasks[task.id].health, "working");
    assert.equal(initial.tasks[task.id].scopeBlocked, false);
    assert.equal(initial.projectTokens.totalTokens, 4200);

    // 在允许范围内修改 src/ok.js
    fs.writeFileSync(path.join(repoDir, "src", "ok.js"), "export const v = 2;\nexport const w = 3;\n", "utf8");
    const inScope = telemetry.refreshTaskTelemetry(task.id);
    assert.equal(inScope.taskTelemetry.health, "working");
    assert.equal(inScope.taskTelemetry.scopeBlocked, false);
    assert.ok(inScope.taskTelemetry.changedFiles.includes("src/ok.js"));
    assert.ok(inScope.taskTelemetry.addedLines >= 2);
    assert.equal(inScope.projectTelemetry.summary.alertCount, 0);

    // 故意越界修改 secret/outside.txt，验证红灯告警
    fs.writeFileSync(path.join(repoDir, "secret", "outside.txt"), "tampered\n", "utf8");
    const oos = telemetry.refreshTaskTelemetry(task.id);
    assert.equal(oos.taskTelemetry.scopeBlocked, true);
    assert.equal(oos.taskTelemetry.health, "alert");
    assert.ok(oos.taskTelemetry.outOfScopeFiles.includes("secret/outside.txt"));
    assert.match(oos.taskTelemetry.monitorSummary, /越界告警/);
    assert.equal(oos.projectTelemetry.summary.alertCount, 1);

    // 验证 fs.watch 防抖触发真实事件
    const beforeCount = events.length;
    fs.writeFileSync(path.join(repoDir, "root-watch-probe.txt"), "hello watch\n", "utf8");
    await new Promise((r) => setTimeout(r, 260));
    assert.ok(events.length > beforeCount, "expected fs.watch to emit debounced workspace.telemetry snapshot");
    const latest = events[events.length - 1];
    assert.ok(latest.workspace.changedFiles.includes("root-watch-probe.txt"));
  } finally {
    telemetry.dispose();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("deriveTaskHealth classifies alert, review, working, done, and idle accurately", () => {
  assert.equal(deriveTaskHealth({ status: "running" }, { scopeBlocked: true }), "alert");
  assert.equal(deriveTaskHealth({ status: "verify_failed" }, null), "alert");
  assert.equal(deriveTaskHealth({ status: "pending_review" }, { scopeBlocked: false }), "review");
  assert.equal(deriveTaskHealth({ status: "running" }, { scopeBlocked: false }), "working");
  assert.equal(deriveTaskHealth({ status: "done" }, null), "done");
  assert.equal(deriveTaskHealth({ status: "ready" }, null), "idle");
});

test("buildFocusWindowSpec and focusClientWindow enforce safe argv and reject shell injection", () => {
  const guiSpec = buildFocusWindowSpec(
    { id: "m_cur", name: "Cursor", kind: "gui", launchTarget: "Cursor" },
    { platform: "darwin" }
  );
  assert.equal(guiSpec.mode, "macos_activate");
  assert.equal(guiSpec.bin, "osascript");
  assert.deepEqual(guiSpec.args, ["-e", 'tell application "Cursor" to activate']);

  const dryRes = focusClientWindow(
    { id: "m_cur", name: "Cursor", kind: "gui", launchTarget: "Cursor" },
    { platform: "darwin", dryRun: true }
  );
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.mode, "macos_activate");

  const apiRes = focusClientWindow(
    { id: "m_api", name: "DeepSeek", kind: "api", model: "deepseek-chat" },
    { platform: "darwin", dryRun: true }
  );
  assert.equal(apiRes.ok, true);
  assert.equal(apiRes.mode, "focus_console");

  assert.throws(
    () => buildFocusWindowSpec({ id: "bad1", name: "Bad", kind: "gui", launchTarget: "Cursor; rm -rf /" }, { platform: "darwin" }),
    /非法控制字符/
  );
  assert.throws(
    () => buildFocusWindowSpec({ id: "bad2", name: "BadUrl", kind: "gui", launchTarget: "javascript:alert(1)" }, { platform: "darwin" }),
    /白名单/
  );
});

test("HTTP E2E telemetry and focus-window endpoints enforce auth and return real workspace data", async () => {
  const repoDir = initTempGitRepo("ps-http-tel-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-http-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  try {
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    const pRes = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "TelHttpProj", rootPath: repoDir }),
    });
    const pJson = await pRes.json();
    assert.equal(pRes.status, 201);
    const projectId = pJson.project.id;

    const tRes = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "HTTP 遥测任务",
        contract: { goal: "测试遥测", allowedPaths: ["src/**"] },
      }),
    });
    const tJson = await tRes.json();
    assert.equal(tRes.status, 201);
    const taskId = tJson.task.id;

    // 绑定执行者并切至 running，使任务进入工作区遥测集合
    const mRes = await fetch(`${base}/api/members`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "m_focus_test",
        name: "Cursor",
        kind: "gui",
        launchTarget: "Cursor",
      }),
    });
    assert.equal(mRes.status, 201);

    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/assign`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ memberId: "m_focus_test" }),
    });

    // 未鉴权必须返回 401
    const unauth = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/telemetry`);
    assert.equal(unauth.status, 401);

    // 鉴权获取工程遥测
    const telRes = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/telemetry`, {
      headers: { Authorization: `Bearer ${info.token}` },
    });
    assert.equal(telRes.status, 200);
    const telJson = await telRes.json();
    assert.equal(telJson.ok, true);
    assert.equal(telJson.telemetry.workspace.branch, "main");
    assert.ok(telJson.telemetry.tasks[taskId]);

    // 开启 watch 与单任务刷新
    const wRes = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/telemetry/watch`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    assert.equal(wRes.status, 200);

    const taskTelRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/telemetry`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    assert.equal(taskTelRes.status, 200);
    const taskTelJson = await taskTelRes.json();
    assert.equal(taskTelJson.ok, true);
    assert.equal(taskTelJson.taskTelemetry.taskId, taskId);

    // 验证精确窗口唤起端点
    const focusRes = await fetch(`${base}/api/members/m_focus_test/focus-window`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ taskId, projectId }),
    });
    assert.equal(focusRes.status, 200);
    const focusJson = await focusRes.json();
    assert.equal(focusJson.ok, true);
    assert.equal(focusJson.dryRun, true);
    assert.ok(focusJson.spec?.bin);
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("flow-lines.js pure geometry, clamping, and link descriptor planning", () => {
  const pathStr = computeBezierPath(120, 100, 420, 240);
  assert.match(pathStr, /^M 120\.0 100\.0 C [0-9.-]+ 100\.0, [0-9.-]+ 240\.0, 420\.0 240\.0$/);

  const container = { top: 100, bottom: 500, height: 400 };
  assert.deepEqual(clampAnchorY({ top: 40, height: 20 }, container, 12), { y: 112, clamped: "top" });
  assert.deepEqual(clampAnchorY({ top: 530, height: 20 }, container, 12), { y: 488, clamped: "bottom" });
  assert.deepEqual(clampAnchorY({ top: 200, height: 20 }, container, 12), { y: 210, clamped: null });

  assert.equal(classifyLinkState({ status: "running" }, { scopeBlocked: true }), "alert");
  assert.equal(classifyLinkState({ status: "pending_review" }, null), "review");
  assert.equal(classifyLinkState({ status: "running" }, null), "working");
  assert.equal(classifyLinkState({ status: "ready", assignee: "m1" }, null), "idle_assigned");

  const links = buildLinkDescriptors({
    tasks: [
      { id: "t1", status: "running" },
      { id: "t2", status: "pending_review" },
    ],
    telemetryByTask: { t1: { health: "working" }, t2: { health: "review" } },
    selectedTaskId: "t2",
    visibleCardIds: new Set(["t1", "t2"]),
    reviewTargetTaskId: "t2",
  });
  assert.equal(links.length, 3);
  assert.ok(links.some((l) => l.kind === "left_to_center" && l.taskId === "t1" && l.state === "working"));
  assert.ok(links.some((l) => l.kind === "left_to_center" && l.taskId === "t2" && l.state === "review"));
  assert.ok(links.some((l) => l.kind === "center_to_right" && l.taskId === "t2" && l.state === "review"));
});

test("worker-board.js filters pure runtime cards and sorts by left anchor Y to minimize line crossings", () => {
  const tasks = [
    { id: "t_done", status: "done", assignee: "m1" },
    { id: "t_draft", status: "draft", assignee: null },
    { id: "t_low", status: "running", assignee: "m1" },
    { id: "t_high", status: "pending_review", assignee: "m2" },
    { id: "t_assigned", status: "ready", assignee: "m3" },
  ];
  const active = selectWorkbenchTasks(tasks, {});
  assert.deepEqual(
    active.map((t) => t.id),
    ["t_low", "t_high"]
  );

  const yMap = new Map([
    ["t_low", 420],
    ["t_high", 140],
    ["t_assigned", 260],
  ]);
  const expanded = selectWorkbenchTasks(tasks, {}, "t_assigned");
  const sorted = sortCardsByAnchorY(expanded, yMap, {});
  assert.deepEqual(
    sorted.map((t) => t.id),
    ["t_high", "t_assigned", "t_low"]
  );
  assert.equal(formatCompactNumber(15400), "15.4K");
});

test("P3.3 中栏待机只保留实时任务和告警，显式查看不变更任务", () => {
  const idle = [
    { id: "draft", status: "draft" },
    { id: "ready", status: "ready", assignee: "worker" },
    { id: "blocked", status: "blocked" },
    { id: "done", status: "done", activeRunId: "old" },
    { id: "cancelled", status: "cancelled" },
  ];
  const original = structuredClone(idle);
  assert.deepEqual(selectWorkbenchTasks(idle), []);
  for (const task of idle) {
    assert.deepEqual(selectWorkbenchTasks(idle, {}, task.id), [task]);
  }
  assert.deepEqual(selectWorkbenchTasks(idle, {}, "removed"), []);
  const live = { id: "run", status: "running" };
  const tasks = [...idle, live];
  assert.deepEqual(selectWorkbenchTasks(tasks, {}, live.id), [live]);
  assert.deepEqual(selectWorkbenchTasks(tasks, {}, "draft"), [idle[0], live]);
  assert.deepEqual(selectWorkbenchTasks(tasks, { ready: { scopeBlocked: true } }), [idle[1], live]);
  assert.deepEqual(idle, original);
});

test("P3.3 拖入中栏只展开详情，审批中心常驻，派工保留独立按钮", () => {
  const html = fs.readFileSync("web/console.html", "utf8");
  const js = fs.readFileSync("web/console/main.js", "utf8");
  const interactionsJs = fs.readFileSync("web/console/task-interactions.js", "utf8");
  const board = fs.readFileSync("web/console/worker-board.js", "utf8");
  assert.doesNotMatch(html, /pane-right-contract|contract-box|data-right-tab|worker-quick-chip/);
  assert.match(html, /class="pane-body" id="pane-right-inbox"/);
  assert.match(html, /id="approval-heading"/);
  assert.doesNotMatch(board + js + interactionsJs, /quick-dispatch|dispatchTaskToWorkbench|onDispatchTask/);
  assert.match(js, /import\("\/web\/console\/task-interactions\.js"\)/);
  assert.match(js, /createTaskInteractions\(/);
  const gestures = interactionsJs.slice(interactionsJs.indexOf("function attachTaskRowGestures"), interactionsJs.indexOf("function closeDragGhost"));
  assert.match(gestures, /if \(!g.longPressed\)/);
  assert.match(gestures, /"pointercancel", cancelTaskGesture/);
  assert.match(gestures, /if \(overBoard\) \{\s+showTaskDetails\(task.id\)/);
  assert.doesNotMatch(gestures, /assign-and-dispatch|transition|api\("POST"/);
  assert.match(interactionsJs, /function buildTaskDetails[\s\S]+buildExecutorEditor\(cur\)[\s\S]+assign-and-dispatch/);
  assert.match(board, /buildTaskDetails\(task\)/);
});

test("console.html and main.js wire workbench DOM, SVG overlay, and workspace.telemetry SSE", () => {
  const html = fs.readFileSync(path.resolve("web/console.html"), "utf8");
  const js = fs.readFileSync(path.resolve("web/console/main.js"), "utf8");

  for (const id of [
    'id="app-shell"',
    'id="flow-lines-svg"',
    'id="chat-launch"',
    'id="classic-chat"',
    'id="mini-input"',
    'id="mini-log"',
    'id="telemetry-bar"',
    'id="worker-board-viewport"',
    'id="worker-board"',
    'id="chat-viewport"',
    'id="cmd-input"',
    'id="btn-stop-run"',
    'id="queue-dock"',
  ]) {
    assert.ok(html.includes(id), `console.html missing ${id}`);
  }

  assert.doesNotMatch(html, /data-stage-view=|id="dock-items"|AI 派工坞/);
  assert.doesNotMatch(html.slice(html.indexOf('<main class="stage">'), html.indexOf('</main>')), /id="chat-viewport"|id="cmd-input"/);
  assert.match(html, /id="classic-chat"[\s\S]*id="chat-viewport"[\s\S]*id="cmd-input"/);
  assert.match(js, /command-dock\.js/);
  assert.ok(js.includes('/web/console/flow-lines.js'), "main.js should load flow-lines.js");
  assert.ok(js.includes('/web/console/worker-board.js'), "main.js should load worker-board.js");
  assert.ok(js.includes('es.addEventListener("workspace.telemetry"'), "main.js should listen to workspace.telemetry SSE");
  assert.ok(js.includes('/focus-window'), "main.js should call /api/members/:id/focus-window");
  assert.ok(js.includes('/telemetry'), "main.js should fetch workspace telemetry");
  assert.ok(js.includes('/stop'), "main.js should call /api/tasks/:id/stop");
  assert.ok(js.includes('/withdraw'), "main.js should call /api/tasks/:id/withdraw");
});

test("createTwoStepGuard enforces anti-misclick two-step confirmation with expiry window", () => {
  const guard = createTwoStepGuard({ windowMs: 3500 });
  const first = guard.armOrConfirm("withdraw:t1", 1000);
  assert.deepEqual(first, { confirmed: false, armed: true });
  assert.equal(guard.isArmed("withdraw:t1", 2500), true);

  // 超时后自动失效，重新点击不会误触发执行，而是重新进入待确认态
  assert.equal(guard.isArmed("withdraw:t1", 5000), false);
  const reArmed = guard.armOrConfirm("withdraw:t1", 5000);
  assert.deepEqual(reArmed, { confirmed: false, armed: true });

  // 窗口内二次点击立即确认并清除武装态
  const confirmed = guard.armOrConfirm("withdraw:t1", 6200);
  assert.deepEqual(confirmed, { confirmed: true, armed: false });
  assert.equal(guard.isArmed("withdraw:t1", 6300), false);
});

test("selectWorkbenchTasks hides withdrawn tasks even when historical runs exist", () => {
  const tasks = [
    { id: "t_withdrawn", status: "ready", assignee: null, activeRunId: null, runs: [{ id: "run_old" }] },
    { id: "t_active", status: "running", assignee: "m1", activeRunId: "run_1", runs: [{ id: "run_1" }] },
  ];
  const visible = selectWorkbenchTasks(tasks, { t_withdrawn: { changedCount: 3 } });
  assert.deepEqual(visible.map((t) => t.id), ["t_active"]);
});

test("HTTP E2E task stop and withdraw endpoints abort running execution, clear center card, and protect done tasks", async () => {
  const repoDir = initTempGitRepo("ps-http-stop-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-http-stop-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  try {
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    const pJson = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "StopWithdrawProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    const mRes = await fetch(`${base}/api/members`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "m_stop_gui", name: "Cursor", kind: "gui", launchTarget: "Cursor" }),
    });
    assert.equal(mRes.status, 201);

    const tJson = await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "误派发可停止可撤回任务",
        contract: { goal: "测试停止与撤回", allowedPaths: ["src/**"] },
      }),
    })).json();
    const taskId = tJson.task.id;

    // 1. 推进到 ready 并通过 worktree 派工进入 running
    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ nextStatus: "ready" }),
    });
    const dispRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ clientId: "m_stop_gui" }),
    });
    assert.equal(dispRes.status, 200);
    const dispJson = await dispRes.json();
    assert.equal(dispJson.task.status, "running");

    // 2. 未鉴权停止/撤回必须 401
    assert.equal((await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/stop`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/withdraw`, { method: "POST" })).status, 401);

    // 3. 停止执行：running -> ready，保留执行者绑定与历史 run
    const stopRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/stop`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "user_stopped_test" }),
    });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.ok, true);
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.task.status, "ready");
    assert.equal(stopJson.task.assignee, "m_stop_gui");

    // 4. 撤回卡片：解除绑定并清空 activeRunId，彻底从中栏移除
    const wdRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/withdraw`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ reason: "user_withdrawn_test" }),
    });
    assert.equal(wdRes.status, 200);
    const wdJson = await wdRes.json();
    assert.equal(wdJson.ok, true);
    assert.equal(wdJson.withdrawn, true);
    assert.equal(wdJson.task.status, "ready");
    assert.equal(wdJson.task.assignee, null);
    assert.equal(wdJson.task.activeRunId, null);
    assert.equal(selectWorkbenchTasks([wdJson.task]).length, 0);

    // 5. 已完成任务禁止撤回（409）
    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/approve`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    const doneWd = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/withdraw`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    assert.equal(doneWd.status, 409);
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P3.6 createCardAutoCollapseManager auto-collapses after 20s idle, pauses on hover/lock, and auto-expands on click or state change", () => {
  assert.equal(AUTO_COLLAPSE_IDLE_MS, 20_000);
  let fakeNow = 1000;
  let nextId = 1;
  const timers = new Map();
  const collapsedEvents = [];

  const mgr = createCardAutoCollapseManager({
    idleMs: AUTO_COLLAPSE_IDLE_MS,
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, runAt: fakeNow + ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    onAutoCollapse: (taskId) => collapsedEvents.push(taskId),
  });

  function advanceBy(ms) {
    fakeNow += ms;
    for (const [id, t] of [...timers.entries()]) {
      if (t.runAt <= fakeNow) {
        timers.delete(id);
        t.fn();
      }
    }
  }

  // 1. 卡片进入 running 态：初始展开，19.9s 仍保持展开，满 20s 自动收拢
  mgr.sync([{ id: "t1", stateKey: "running|working|ok", lockExpanded: false }]);
  assert.equal(mgr.isCollapsed("t1"), false);
  advanceBy(19_900);
  assert.equal(mgr.isCollapsed("t1"), false);
  advanceBy(100);
  assert.equal(mgr.isCollapsed("t1"), true);
  assert.deepEqual(collapsedEvents, ["t1"]);

  // 2. 状态变化（如进入 pending_review 或越界 alert）自动重新展开并重置 20s 计时
  const changed = mgr.sync([{ id: "t1", stateKey: "pending_review|review|ok", lockExpanded: false }]);
  assert.equal(changed, true);
  assert.equal(mgr.isCollapsed("t1"), false);

  // 3. 悬停/聚焦 pin 期间不收拢，移出 unpin 后重新按 20s 计时
  advanceBy(15_000);
  mgr.pin("t1");
  advanceBy(30_000);
  assert.equal(mgr.isCollapsed("t1"), false);
  mgr.unpin("t1");
  advanceBy(19_900);
  assert.equal(mgr.isCollapsed("t1"), false);
  advanceBy(100);
  assert.equal(mgr.isCollapsed("t1"), true);

  // 4. 用户点击展开或详情编辑锁定（lockExpanded）立即展开且不收拢
  assert.equal(mgr.expand("t1"), true);
  assert.equal(mgr.isCollapsed("t1"), false);
  mgr.sync([{ id: "t1", stateKey: "pending_review|review|ok", lockExpanded: true }]);
  advanceBy(40_000);
  assert.equal(mgr.isCollapsed("t1"), false);

  // 5. 移除任务后清理计时器不泄露
  mgr.sync([]);
  assert.equal(timers.size, 0);
});

test("P3.6 workbench compact card CSS, expand/jump controls, and flow-lines transition tracking are wired", () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const board = fs.readFileSync(new URL("../web/console/worker-board.js", import.meta.url), "utf8");
  const flow = fs.readFileSync(new URL("../web/console/flow-lines.js", import.meta.url), "utf8");
  const main = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");

  assert.match(html, /\.worker-card\.is-compact\b/);
  assert.match(html, /\.worker-card-collapsible\b/);
  assert.match(html, /\.worker-compact-telemetry\b/);
  assert.match(board, /data-card-collapsed=/);
  assert.match(board, /data-action="expand-card"/);
  assert.match(board, /compact-jump/);
  assert.match(flow, /function trackTransition\(/);
  assert.match(flow, /transitionstart/);
  assert.match(main, /onCardTransition:\s*\(\)\s*=>\s*flowLines\?\.trackTransition/);
});

test("Approval info routes from middle workbench card click to upper-right Approval Center and stays out of middle pane", () => {
  const mainJs = fs.readFileSync(path.resolve("web/console/main.js"), "utf8");
  const consoleHtml = fs.readFileSync(path.resolve("web/console.html"), "utf8");

  // 1. Middle-pane buildTaskDetails (delegated to task-interactions.js) must NOT contain approval or merge buttons.
  assert.match(mainJs, /function buildTaskDetails\(cur\)\s*\{\s*return taskInteractions\?\.buildTaskDetails\(cur\);\s*\}/, "main.js must keep thin buildTaskDetails proxy");
  const interactionsJs = fs.readFileSync(path.resolve("web/console/task-interactions.js"), "utf8");
  const buildDetailsMatch = interactionsJs.match(/function buildTaskDetails\(cur\)[\s\S]*?\n\}/);
  assert.ok(buildDetailsMatch, "buildTaskDetails(cur) must exist in task-interactions.js");
  assert.doesNotMatch(buildDetailsMatch[0], /\/merge\b/, "middle-pane buildTaskDetails must not render merge approval controls");
  assert.doesNotMatch(buildDetailsMatch[0], /\/approve\b/, "middle-pane buildTaskDetails must not render approve controls");
  assert.doesNotMatch(buildDetailsMatch[0], /用户确认合并/, "middle-pane buildTaskDetails must not render merge button label");
  assert.doesNotMatch(buildDetailsMatch[0], /审批通过 → 标为完成/, "middle-pane buildTaskDetails must not render approve button label");

  // 2. openTaskReviewFromBoard must route to Approval Center without expanding middle-pane task details.
  const reviewMatch = mainJs.match(/async function openTaskReviewFromBoard\(taskId\)[\s\S]*?\n  \}/);
  assert.ok(reviewMatch, "openTaskReviewFromBoard must exist in main.js");
  assert.doesNotMatch(reviewMatch[0], /showTaskDetails\(/, "openTaskReviewFromBoard must not expand middle-pane task details");
  assert.match(reviewMatch[0], /state\.approvalFocusTaskId\s*=\s*task\.id/, "openTaskReviewFromBoard must focus approval task in right inbox");
  assert.match(reviewMatch[0], /pane-right-inbox/, "openTaskReviewFromBoard must scroll upper-right approval center");

  // 3. Clicking a middle-pane status card (onSelectTask) opens & focuses upper-right Approval Center.
  const onSelectMatch = mainJs.match(/onSelectTask:\s*\(taskId\)\s*=>\s*\{[\s\S]*?\n      \},/);
  assert.ok(onSelectMatch, "workerBoard onSelectTask handler must exist");
  assert.match(onSelectMatch[0], /state\.approvalFocusTaskId\s*=\s*taskId/, "onSelectTask must set approvalFocusTaskId");
  assert.match(onSelectMatch[0], /state\.panels\.inspector\s*=\s*true/, "onSelectTask must ensure right inspector is open");
  assert.match(onSelectMatch[0], /renderInbox\(\)/, "onSelectTask must refresh right approval center");
  assert.match(onSelectMatch[0], /pane-right-inbox/, "onSelectTask must scroll upper-right approval center");

  // 4. main.js delegates renderInbox to inbox-panel.js, which renders focused task approval card + merge/approve controls + prioritizes matching interactions.
  assert.match(mainJs, /import\("\/web\/console\/inbox-panel\.js"\)/, "main.js must load inbox-panel.js");
  assert.match(mainJs, /function renderInbox\(\)\s*\{\s*inboxPanel\?\.renderInbox\(\);\s*\}/, "main.js must keep thin renderInbox proxy");
  const inboxJs = fs.readFileSync(path.resolve("web/console/inbox-panel.js"), "utf8");
  const renderInboxMatch = inboxJs.match(/function renderInbox\(\)[\s\S]*?\n  return \{/);
  assert.ok(renderInboxMatch, "renderInbox must exist in inbox-panel.js");
  assert.match(renderInboxMatch[0], /inbox-task-approval/, "renderInbox must render focused task approval card");
  assert.match(renderInboxMatch[0], /\/merge\b/, "renderInbox must host user merge confirmation control");
  assert.match(renderInboxMatch[0], /\/approve\b/, "renderInbox must host approve completion control");
  assert.match(renderInboxMatch[0], /matchedInteractions/, "renderInbox must prioritize interactions belonging to the focused task");

  // 5. Styling for focused approval card exists in console.html.
  assert.match(consoleHtml, /\.inbox-card\.is-focused\b/, "console.html must define .inbox-card.is-focused style");
  assert.match(consoleHtml, /\.inbox-task-head\b/, "console.html must define .inbox-task-head style");
});

test("Task tree status filter bar wires done, draft, running, pending_review, and issue filters with ancestor preservation", () => {
  const html = fs.readFileSync(path.resolve("web/console.html"), "utf8");
  const js = fs.readFileSync(path.resolve("web/console/main.js"), "utf8");

  assert.match(html, /id="task-filter-bar"/);
  for (const key of ["all", "running", "pending_review", "draft", "done", "issue"]) {
    assert.ok(html.includes(`data-task-filter="${key}"`), `console.html missing task filter button: ${key}`);
    assert.ok(html.includes(`data-filter-count="${key}"`), `console.html missing task filter count: ${key}`);
  }
  assert.match(html, /\.task-filter-bar\b/);
  assert.match(html, /#pane-left-tasks\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(html, /#task-tree-box\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(html, /\.task-row\.is-filter-context\b/);
  const flowJs = fs.readFileSync(path.resolve("web/console/flow-lines.js"), "utf8");
  assert.match(flowJs, /#task-tree-box/);

  assert.match(js, /taskStatusFilter:\s*"all"/);
  assert.match(js, /function matchesTaskStatusFilter\(/);
  assert.match(js, /function renderTaskFilterBar\(/);
  assert.match(js, /document\.getElementById\("task-filter-bar"\)\?\.addEventListener\("click"/);
  assert.match(js, /is-filter-context/);
  assert.match(js, /显示全部任务/);
});
