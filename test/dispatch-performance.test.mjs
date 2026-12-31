import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { sendTaskList } from "../server/core/http.mjs";
import { createWorkspaceTelemetry } from "../server/orchestrator/telemetry.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dispatch-perf-"));
  const cleanup = [];
  t.after(async () => {
    try { for (const fn of cleanup.reverse()) await fn(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const rootPath = path.join(dir, "repo");
  fs.mkdirSync(rootPath);
  const git = (...args) => execFileSync("git", args, { cwd: rootPath });
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(rootPath, "README.md"), "sample");
  git("add", ".");
  git("commit", "-qm", "initial");
  const launchTarget = path.join(dir, "Demo.app");
  fs.mkdirSync(launchTarget);
  return {
    cleanup, rootPath, dataDir: path.join(dir, "data"),
    setup(o, defaultBranch = "main") {
      o.registerProject({ id: "demo", name: "demo", rootPath, defaultBranch });
      const m = o.upsertMember({ name: "Demo", kind: "gui", launchTarget, brand: "other" });
      o.createTask("demo", { id: "root", title: "Group", status: "ready" });
      o.createTask("demo", { id: "first", parentId: "root", title: "First", status: "draft" });
      return m.id;
    },
  };
}

function dispatchFixture(t, defaultBranch) {
  const { dataDir, setup, cleanup } = fixture(t);
  let sends = 0, saves = 0, beforeSend;
  const o = createOrchestrator({
    dataDir, dryRunLaunch: true,
    sendGuiSessionTask() {
      sends++;
      beforeSend = o.storage.loadSnapshot();
      return new Promise(() => {}); // Stop at the boundary before asynchronous delivery updates.
    },
  });
  cleanup.push(() => o.dispose());
  const memberId = setup(o, defaultBranch);
  const save = o.storage.saveSnapshot;
  o.storage.saveSnapshot = snapshot => { saves++; return save(snapshot); };
  return {
    dispatch: (id = "first") => o.dispatchTaskToMember(id, { memberId }),
    o, memberId,
    check(expectedSends) {
      assert.equal(saves, 1);
      assert.equal(sends, expectedSends);
      const disk = JSON.parse(fs.readFileSync(o.storage.snapshotPath, "utf8"));
      assert.deepEqual(o.storage.loadSnapshot(), disk);
      if (expectedSends) assert.deepEqual(beforeSend, disk);
      const task = disk.tasks.find(t => t.id === "first");
      assert.equal(task.assignee, memberId);
      return { task, events: o.storage.readEvents().filter(e => e.taskId === task.id) };
    },
  };
}

test("草稿派工只保存一次完整快照，投递前已持久化运行、尝试和各步审计", t => {
  const f = dispatchFixture(t);
  const { run } = f.dispatch();
  const { task, events } = f.check(1);
  assert.equal(task.status, "running");
  assert.equal(task.activeRunId, run.id);
  assert.equal(task.runs.at(-1).id, run.id);
  const started = events.find(e => e.type === "task.delivery_started");
  assert.ok(started?.attemptId);
  assert.equal(task.supervision.attemptId, started.attemptId);
  assert.deepEqual(events.filter(e => e.type === "task.transition").map(e => e.to), ["ready", "running"]);
  for (const type of ["task.assigned", "task.dispatched"]) assert.ok(events.some(e => e.type === type));
});

test("受理回执位于落盘与投递之间，客户端断开不影响投递，排队不启动执行器", t => {
  const { dataDir, setup, cleanup } = fixture(t);
  const order = [];
  const o = createOrchestrator({
    dataDir, dryRunLaunch: true,
    sendGuiSessionTask() {
      order.push("send");
      return new Promise(() => {});
    },
  });
  cleanup.push(() => o.dispose());
  const memberId = setup(o);
  assert.throws(() => o.dispatchTaskToMember("first", { memberId }, receipt => {
    const saved = o.storage.loadSnapshot().tasks.find(t => t.id === "first");
    assert.ok(receipt.accepted);
    assert.equal(saved.status, "running");
    assert.equal(saved.supervision.attemptId, receipt.task.supervision.attemptId);
    assert.equal(saved.runs.at(-1).baseCommit, receipt.run.baseCommit);
    order.push("accepted");
    throw new Error("client disconnected");
  }), /client disconnected/);
  o.createTask("demo", { id: "second", title: "Second", status: "ready" });
  const second = o.dispatchTaskToMember("second", { memberId }, receipt => {
    assert.ok(receipt.queued);
    assert.equal(o.storage.loadSnapshot().guiSessionQueue[0].taskId, "second");
    order.push("queued");
  });
  assert.equal(second.position, 1);
  assert.throws(() => o.dispatchTaskToMember("missing", { memberId }, () => order.push("invalid")), /任务不存在/);
  assert.deepEqual(order, ["accepted", "send", "queued"]);
});

test("原生检出在大量文件下保留完整内容与执行位，未跟踪文件和本地 Git 配置不受影响", t => {
  const { dataDir, rootPath, setup, cleanup } = fixture(t);
  const o = createOrchestrator({ dataDir, dryRunLaunch: true, sendGuiSessionTask: () => new Promise(() => {}) });
  cleanup.push(() => o.dispose());
  const memberId = setup(o);
  const git = (...args) => execFileSync("git", args, { cwd: rootPath, encoding: "utf8" }).trim();
  git("config", "checkout.workers", "1");
  const src = path.join(rootPath, "src");
  fs.mkdirSync(src);
  for (let i = 0; i < 520; i++) fs.writeFileSync(path.join(src, `模块 ${i}.js`), String(i));
  git("add", "src");
  git("update-index", "--chmod=+x", "src/模块 0.js");
  git("commit", "-qm", "many files");
  fs.writeFileSync(path.join(rootPath, "README.md"), "uncommitted");
  fs.writeFileSync(path.join(src, "private"), "untracked");
  const { run } = o.dispatchTaskToMember("first", { memberId });
  const wt = run.worktreePath;
  assert.equal(fs.readdirSync(path.join(wt, "src")).length, 520);
  assert.equal(fs.readFileSync(path.join(wt, "src/模块 519.js"), "utf8"), "519");
  assert.equal(fs.readFileSync(path.join(wt, "README.md"), "utf8"), "sample");
  assert.equal(git("-C", wt, "status", "--porcelain"), "");
  assert.match(git("-C", wt, "ls-files", "-s", "--", "src/模块 0.js"), /^100755 /);
  assert.equal(git("config", "--local", "checkout.workers"), "1");
  assert.equal(git("rev-parse", run.checkpoints[0]), git("rev-parse", "HEAD"));
  assert.equal(fs.readFileSync(path.join(rootPath, "README.md"), "utf8"), "uncommitted");
});

test("窗口已满时草稿进入就绪队列，不创建第二个工作区", t => {
  const f = dispatchFixture(t);
  f.dispatch();
  f.o.createTask("demo", { id: "second", title: "Second", status: "draft" });
  assert.ok(f.dispatch("second").queued);
  const snapshot = f.o.storage.loadSnapshot();
  const queued = snapshot.tasks.find(t => t.id === "second");
  assert.equal(queued.status, "ready");
  assert.equal(queued.assignee, f.memberId);
  assert.equal(queued.runs.length, 0);
  assert.ok(snapshot.guiSessionQueue.some(q => q.taskId === queued.id));
});

test("工作区创建失败仍持久化已完成的绑定和状态变化，不投递", t => {
  const f = dispatchFixture(t, "missing-branch");
  assert.throws(f.dispatch, { statusCode: 500 });
  const { task, events } = f.check(0);
  assert.equal(task.status, "ready");
  assert.equal(task.runs.length, 0);
  assert.ok(!events.some(e => e.type === "task.delivery_started"));
});

test("首个检查点固定到隔离基线，后续检查点重新取 HEAD，主工作区保持原样", t => {
  const { o, dispatch } = dispatchFixture(t);
  const { run } = dispatch();
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const root = path.dirname(path.dirname(run.worktreePath));
  const base = git(root, "rev-parse", "HEAD");
  assert.equal(run.baseCommit, base);
  assert.equal(run.commitBase, base);
  assert.equal(git(run.worktreePath, "branch", "--show-current"), run.branch);
  assert.equal(git(root, "rev-parse", run.checkpoints[0]), base);
  fs.writeFileSync(path.join(run.worktreePath, "README.md"), "only in worktree");
  git(run.worktreePath, "commit", "-qam", "checkpoint");
  const cp = o.checkpointTaskRun("first");
  assert.notEqual(cp.commit, base);
  assert.equal(cp.commit, git(run.worktreePath, "rev-parse", "HEAD"));
  assert.equal(git(root, "rev-parse", cp.ref), cp.commit);
  assert.equal(git(root, "rev-parse", run.checkpoints[0]), base);
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  assert.equal(fs.readFileSync(path.join(root, "README.md"), "utf8"), "sample");
});

test("释放窗口先保存停止状态，再将出队和下一棒合并落盘，失败跳过且不重复投递", t => {
  const { dataDir, setup, cleanup } = fixture(t);
  const other = fixture(t), bad = fixture(t);
  const deliveries = [], events = [];
  const o = createOrchestrator({
    dataDir, dryRunLaunch: true,
    onEvent: name => events.push(name),
    sendGuiSessionTask() {
      deliveries.push(o.storage.loadSnapshot());
      return new Promise(() => {});
    },
  });
  cleanup.push(() => o.dispose());
  const memberId = setup(o);
  o.registerProject({ id: "other", name: "other", rootPath: other.rootPath });
  o.registerProject({ id: "bad", name: "bad", rootPath: bad.rootPath, defaultBranch: "missing" });
  const dispatch = id => o.dispatchTaskToMember(id, { memberId });
  dispatch("first");
  for (const id of ["second", "broken", "last"]) {
    o.createTask(id === "broken" ? "bad" : "other", { id, title: id, status: "ready" });
    assert.ok(dispatch(id).queued);
  }
  const save = o.storage.saveSnapshot, writes = [];
  o.storage.saveSnapshot = s => { save(s); writes.push(o.storage.loadSnapshot()); };
  events.length = 0;
  o.stopTask("first");
  assert.equal(writes.length, 2);
  const stopped = writes[0].tasks.find(t => t.id === "first");
  assert.equal(stopped.status, "ready");
  assert.ok(stopped.runs.at(-1).stoppedAt);
  assert.equal(stopped.supervision.phase, "stopped");
  assert.deepEqual(writes[0].guiSessionQueue.map(q => q.taskId), ["second", "broken", "last"]);
  assert.deepEqual(writes[1], deliveries[1]);
  assert.equal(deliveries[1].tasks.find(t => t.id === "second").status, "running");
  assert.deepEqual(deliveries[1].guiSessionQueue.map(q => q.taskId), ["broken", "last"]);
  assert.ok(!events.includes("workspace.telemetry"), "接力不应同步扫描 Git");
  o.stopTask("second");
  assert.ok(events.includes("gui.session_queue_dispatch_failed"));
  assert.equal(deliveries.length, 3);
  assert.equal(deliveries[2].tasks.find(t => t.id === "last").status, "running");
  assert.deepEqual(deliveries[2].guiSessionQueue, []);
  assert.equal(deliveries[2].tasks.find(t => t.id === "broken").runs.length, 0);
  const history = o.storage.readEvents();
  assert.deepEqual(history.filter(e => e.type === "gui.session_queue_dequeue").map(e => e.taskId),
    ["second", "broken", "last"]);
  assert.equal(history.filter(e => e.type === "task.stopped").length, 2);
});

test("定时监测复用历史验收证据，保留在途和手动点检的真实 Git 结果", t => {
  const { rootPath, cleanup } = fixture(t);
  const project = { id: "demo", rootPath };
  const tasks = ["done", "cancelled", "running"].map(status => ({
    id: status, status, projectId: project.id, assignee: "member", activeRunId: "run",
    runs: [{ id: "run", worktreePath: rootPath }],
    evidence: { changedFiles: ["archived.txt"], totalAdded: 7, verifiedAt: "2025-01-01T00:00:00Z" },
  }));
  const telemetry = createWorkspaceTelemetry({
    getProject: () => project, listProjectTasks: () => ({ tasks }),
    getTask: id => tasks.find(t => t.id === id),
  });
  cleanup.push(() => telemetry.dispose());
  fs.appendFileSync(path.join(rootPath, "README.md"), "updated");
  const sample = telemetry.getProjectTelemetry(project.id);
  for (const id of ["done", "cancelled"]) {
    assert.deepEqual(sample.tasks[id].changedFiles, ["archived.txt"]);
    assert.equal(sample.tasks[id].addedLines, 7);
    assert.equal(sample.tasks[id].measuredAt, tasks[0].evidence.verifiedAt);
  }
  assert.deepEqual(sample.tasks.running.changedFiles, ["README.md"]);
  const fresh = telemetry.refreshTaskTelemetry("done");
  assert.deepEqual(fresh.taskTelemetry.changedFiles, ["README.md"]);
  assert.deepEqual(fresh.projectTelemetry.tasks.cancelled.changedFiles, ["archived.txt"]);
});

if (process.env.PROJECTSHOW_PIPELINE_LIVE === "1") {
  test("千行任务树打开详情、选择队头、绑定与派工保留无关行", async t => {
    const { chromium } = createRequire(import.meta.url)("playwright-core");
    const { dataDir, setup, cleanup } = fixture(t);
    const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true });
    setup(app.orchestrator);
    app.orchestrator.updateUiLayout({ workspaceProfileOnboarded: true, onboardingTour: { dismissed: true } });
    const { port } = await app.start();
    cleanup.push(() => app.stop());
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    cleanup.push(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    cleanup.push(() => page.unrouteAll({ behavior: "wait" }));
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => sessionStorage.setItem("ps-active-project-v1", "demo"));
    await page.addInitScript(() => {
      window.EventSource = class extends EventSource {
        constructor(...args) { super(...args); window.testStream = this; }
      };
    });
    let unblockList;
    const listGate = new Promise(resolve => { unblockList = resolve; });
    cleanup.push(unblockList);
    await page.route("**/api/projects/demo/tasks", async route => {
      const response = await route.fetch();
      const json = await response.json();
      if (json.tasks.some(t => t.id === "first" && t.status === "running")) await listGate;
      for (let i = 1; i < 1000; i++) {
        json.tasks.push({ id: "extra" + i, projectId: "demo", title: "Extra " + i, parentId: "root", status: "ready" });
      }
      await route.fulfill({ response, json });
    });
    await page.goto("http://127.0.0.1:" + port + "/console");
    const first = page.locator('.task-row[data-task-id="first"]');
    const chevron = page.locator('.task-row[data-task-id="root"] .task-tree-chevron');
    await chevron.click();
    assert.equal(await first.count(), 0);
    await page.locator('[data-task-filter="draft"]').click();
    assert.equal(await first.count(), 1);
    await page.locator('[data-task-filter="done"]').click();
    await page.getByRole("button", { name: "显示全部任务" }).click();
    assert.equal(await first.count(), 0);
    await chevron.click();
    const tree = page.locator("#task-tree-box"), rows = tree.locator(".task-row");
    const last = tree.locator('[data-task-id="extra999"]');
    assert.ok(await rows.count() < 80);
    assert.equal(await last.count(), 0);
    await first.press("End");
    await last.waitFor();
    assert.ok(await last.evaluate(el => el === document.activeElement));
    assert.equal(await first.count(), 0);
    await last.press("ArrowUp");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.taskId), "extra998");
    await page.keyboard.press("Home");
    await first.waitFor();
    assert.equal(await last.count(), 0);
    await tree.evaluate(el => el.scrollTop = el.scrollHeight / 2);
    await tree.locator('[data-task-id="extra500"]').waitFor();
    assert.ok(await rows.count() < 80);
    await tree.evaluate(el => el.scrollTop = 0);
    await first.waitFor();
    const neighbor = await tree.locator('[data-task-id="extra2"]').elementHandle();
    const original = await first.elementHandle();
    await first.press("Enter");
    assert.equal(await original.getAttribute("aria-expanded"), "true");
    await first.press("Enter");
    assert.equal(await original.getAttribute("aria-expanded"), "false");
    assert.ok(await original.evaluate(row => row.isConnected));
    await page.locator(".dp-open").click();
    const picker = page.locator(".dp-picker");
    assert.equal(await picker.locator("option").count(), 1);
    await picker.focus();
    await picker.selectOption("extra999");
    await page.locator(".dp-node").filter({ hasText: "Extra 999" }).waitFor();
    await page.locator("#dp-designer .dp-close").click();
    await page.locator('.task-row[data-task-id="root"]').press("Enter");
    await page.getByRole("button", { name: "指派 AI 顺序执行子任务" }).click();
    const modal = page.locator(".tree-modal-card");
    assert.equal(await modal.locator("select:focus").count(), 1);
    assert.equal(await modal.locator(".tree-preview-item").count(), 50);
    await modal.locator(".tree-preview-list button").click();
    assert.equal(await modal.locator(".tree-preview-item").count(), 100);
    await modal.locator("[type=checkbox]").uncheck();
    assert.match(await modal.locator("summary").textContent(), /跳过 1 项/);
    assert.match(await modal.locator(".tree-preview-head").textContent(), /999 项/);
    await modal.locator("[value=single]").check();
    await page.route("**/api/tasks/root/assign-and-dispatch", route =>
      route.fulfill({ status: 409, json: { error: "窗口已满" } }));
    await modal.locator(".btn-primary").click();
    await modal.getByText("窗口已满", { exact: true }).waitFor();
    assert.ok(await modal.locator(".btn-primary").isEnabled());
    assert.ok(await modal.locator("[value=single]").isChecked());
    await page.keyboard.press("Escape");
    await modal.waitFor({ state: "detached" });

    let writes = 0, release;
    const delayed = new Promise(resolve => { release = resolve; });
    cleanup.push(release);
    await page.route("**/api/tasks/first/assign", async route => {
      writes++;
      await delayed;
      await route.continue();
    });
    await first.click({ button: "right" });
    const badge = page.locator(".task-ai-badge").first();
    await badge.evaluate(b => { b.click(); b.click(); });
    await page.locator('.task-ai-badges[aria-busy="true"]').waitFor();
    const other = page.locator('.task-row[data-task-id="extra1"]');
    await other.press("Enter");
    release();
    await first.locator(".task-assignee").waitFor();
    assert.equal(writes, 1);
    assert.equal(await other.getAttribute("aria-expanded"), "true");
    await first.press("Enter");
    // Keep the request open. Neither a click nor a progress event is a durable receipt.
    const single = page.getByRole("button", { name: "分配并派工", exact: true });
    const path = "**/api/tasks/first/assign-and-dispatch";
    let reject;
    const hold = new Promise(resolve => { reject = resolve; });
    cleanup.push(reject);
    await page.route(path, async route => {
      await hold;
      await route.fulfill({ status: 409, json: { error: "检出已取消" } });
    }, { times: 1 });
    const sent = page.waitForRequest(r => r.url().endsWith("/assign-and-dispatch"));
    await single.click();
    const { progressId } = (await sent).postDataJSON();
    assert.ok(progressId);
    const pending = page.locator('.task-details button[aria-busy="true"]');
    const signal = data => page.evaluate(data => window.testStream.dispatchEvent(
      new MessageEvent("task.checkout", { data: JSON.stringify(data) })), data);
    const progress = { taskId: "first", projectId: "demo", progressId };
    try {
      assert.ok(await pending.isDisabled());
      await signal({ ...progress, projectId: "other" });
      await signal({ ...progress, progressId: "previous" });
      assert.equal(await pending.textContent(), "正在派工…");
      await signal(progress);
      assert.equal(await pending.textContent(), "正在检出工作区…");
      assert.equal(await first.locator(".st-running").count(), 0);
    } finally { reject(); }
    await single.waitFor();
    await signal(progress);
    assert.ok(await single.isEnabled());
    assert.equal(await first.locator(".st-running").count(), 0);
    const accepted = page.waitForResponse(r => r.url().endsWith("/assign-and-dispatch"));
    await page.getByRole("button", { name: "分配并派工", exact: true }).click();
    assert.equal((await accepted).status(), 202);
    // Even a stalled full list must not hold back the durable POST receipt.
    try { await first.locator(".st-running").waitFor(); }
    finally { unblockList(); }
    assert.ok(await neighbor.evaluate(row => row.isConnected));
    await first.press("End");
    await last.waitFor();
    await page.locator('[data-flow-task="first"].flow-kind-left_to_center .is-clamped').first().waitFor({ state: "attached" });
    await last.click({ delay: 580 });
    await page.locator(".task-ai-popover").waitFor();
    await page.keyboard.press("Escape");
    await last.dblclick();
    await page.locator(".drag-ghost").waitFor();
    await page.keyboard.press("Escape");
    await last.press("Enter");
    await page.locator('[data-worker-task-id="extra999"] .task-details').waitFor();
    await page.setViewportSize({ width: 1400, height: 700 });
    await tree.evaluate(el => {
      el.style.setProperty("--font-tasks", "18px");
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForFunction(() => {
      const box = document.querySelector("#task-tree-box");
      const row = box.querySelector('[data-task-id="extra999"]');
      const rect = row?.getBoundingClientRect(), bounds = box.getBoundingClientRect();
      return rect && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    });
    await last.press("Home");
    await first.locator(".st-running").waitFor();
    assert.equal(await last.count(), 0);
    assert.ok(await rows.count() < 80);
    assert.deepEqual(errors, []);
  });
}

test("共享成员的队列不重复通知，批次不夺走排队任务，改绑后原队列立即补位", t => {
  const { o, memberId, dispatch } = dispatchFixture(t);
  const second = fixture(t);
  o.registerProject({ id: "other", name: "other", rootPath: second.rootPath });
  const alt = o.upsertMember({ name: "Other", kind: "gui", launchTarget: "Other", brand: "other" });
  o.createTask("other", { id: "busy", title: "独立工程", status: "ready" });
  o.createTask("other", { id: "waiting", title: "独立工程排队", status: "ready" });
  dispatch("busy");
  assert.equal(dispatch().position, 1);
  assert.equal(dispatch("waiting").position, 2);
  assert.equal(dispatch().unchanged, true);
  const events = o.storage.readEvents().filter(e => e.type === "gui.session_queued");
  assert.equal(events.length, 2);
  const view = pid => o.listProjectTasks(pid, { withQueue: true }).tasks;
  assert.deepEqual(view("other").find(t => t.id === "waiting").guiQueue, { position: 2, queueLength: 2 });
  assert.deepEqual(o.listGuiSessionQueue("other").map(q => q.taskId), ["waiting"]);
  assert.equal(o.listGuiSessionQueue("other")[0].memberId, memberId);
  assert.ok(!o.storage.loadSnapshot().tasks.some(t => t.guiQueue));
  assert.throws(() => o.startSubtreeBatch("root", { memberId: alt.id }), { statusCode: 409 });
  assert.equal(o.listSubtreeBatches("demo").length, 0);
  o.assignTask("first", { memberId: alt.id });
  assert.equal(o.listGuiSessionQueue("demo").length, 0);
  assert.deepEqual(o.storage.loadSnapshot().guiSessionQueue.map(q => q.taskId), ["waiting"]);
  assert.deepEqual(view("other").find(t => t.id === "waiting").guiQueue, { position: 1, queueLength: 1 });
  o.stopTask("busy");
  assert.equal(view("other").find(t => t.id === "waiting").status, "running");
  const first = view("demo").find(t => t.id === "first");
  assert.equal(first.assignee, alt.id);
  assert.equal(first.runs.length, 0);
  assert.equal(first.guiQueue, undefined);
});

if (process.env.PROJECTSHOW_PIPELINE_LIVE === "1") {
  test("跨工程窗口排队同步到树和详情，置顶和取消无需轮询，批次预览阻止重复派工", async t => {
    const { dataDir, setup, cleanup } = fixture(t);
    const second = fixture(t);
    const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true });
    const o = app.orchestrator;
    const memberId = setup(o);
    o.registerProject({ id: "other", name: "other", rootPath: second.rootPath });
    for (const id of ["active", "second"]) o.createTask("other", { id, title: id, status: "ready" });
    o.updateUiLayout({ workspaceProfileOnboarded: true, onboardingTour: { dismissed: true } });
    const { port } = await app.start();
    cleanup.push(() => app.stop());
    for (const id of ["active", "second", "first"]) o.dispatchTaskToMember(id, { memberId });
    const { chromium } = createRequire(import.meta.url)("playwright-core");
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    cleanup.push(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    let polls = 0;
    page.on("pageerror", err => errors.push(err.message));
    page.on("request", req => { if (req.url().endsWith("/gui-session-queue")) polls++; });
    await page.addInitScript(() => sessionStorage.setItem("ps-active-project-v1", "demo"));
    await page.goto("http://127.0.0.1:" + port + "/console");
    const row = id => page.locator('.task-row[data-task-id="' + id + '"]');
    const btn = name => page.getByRole("button", { name, exact: true });
    await row("first").getByText("排队 #2").waitFor();
    await row("root").press("Enter");
    await btn("指派 AI 顺序执行子任务").click();
    const dialog = page.locator(".tree-modal-card");
    assert.match(await dialog.locator(".tree-modal-error").innerText(), /First.*等待窗口/);
    assert.ok(await dialog.locator(".btn-primary").isDisabled());
    await dialog.locator(".tree-modal-actions button").first().click();
    await row("first").press("Enter");
    await btn("优先下一位").waitFor();
    assert.equal(await btn("分配并派工").count(), 0);
    await btn("优先下一位").click();
    await row("first").getByText("排队 #1").waitFor();
    assert.equal(await btn("优先下一位").count(), 0);
    await page.locator("#project-select").selectOption("other");
    await row("second").getByText("排队 #2").waitFor();
    assert.equal(await row("first").count(), 0);
    o.cancelGuiSessionQueue("first");
    await row("second").getByText("排队 #1").waitFor();
    await row("second").press("Enter");
    await btn("移出队列").click();
    await btn("分配并派工").waitFor();
    assert.equal(o.listGuiSessionQueue().length, 0);
    await page.locator("#project-select").selectOption("demo");
    await row("root").press("Enter");
    await btn("指派 AI 顺序执行子任务").click();
    await dialog.locator("[value=manual]").check();
    await dialog.locator(".btn-primary").click();
    await btn("暂停后续").waitFor();
    await btn("暂停后续").click();
    await btn("恢复批次").waitFor();
    assert.equal(o.listSubtreeBatches("demo")[0].status, "paused");
    assert.equal(polls, 0);
    assert.deepEqual(errors, []);
  });
}

test("GUI 窗口绑定和等待回复一次落盘，投递前仍有可恢复快照", async t => {
  const { dataDir, setup, cleanup } = fixture(t);
  let before;
  const o = createOrchestrator({
    dataDir, dryRunLaunch: true,
    async sendGuiSessionTask() {
      before = o.storage.loadSnapshot();
      return { ok: true, delivery: "ax_pending_completion", appName: "Sandbox" };
    },
  });
  cleanup.push(() => o.dispose());
  const memberId = setup(o);
  const save = o.storage.saveSnapshot;
  let saves = 0;
  o.storage.saveSnapshot = s => { saves++; return save(s); };
  o.dispatchTaskToMember("first", { memberId });
  assert.equal(before.tasks.find(t => t.id === "first").supervision.phase, "monitoring");
  await new Promise(resolve => setImmediate(resolve));
  const saved = o.storage.loadSnapshot().tasks.find(t => t.id === "first");
  assert.equal(saves, 2);
  assert.equal(saved.supervision.phase, "awaiting_reply");
  assert.ok(saved.supervision.guiSession.anchorText);
  assert.deepEqual(saved.runs[0].delivery.guiSession, saved.supervision.guiSession);
  o.stopTask("first");
});

test("大列表按客户端能力压缩，禁用压缩、队列投影和事件游标保持兼容", async t => {
  const { dataDir, setup, cleanup } = fixture(t);
  const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true });
  const o = app.orchestrator;
  const memberId = setup(o);
  const { port, token } = await app.start();
  cleanup.push(() => app.stop());
  const get = encoding => fetch("http://127.0.0.1:" + port + "/api/projects/demo/tasks", {
    headers: { "x-ps-token": token, "Accept-Encoding": encoding },
  });
  const small = await get("gzip");
  assert.equal(small.status, 200);
  assert.equal(small.headers.get("content-encoding"), null);
  const start = await small.json();
  o.dispatchTaskToMember("first", { memberId });
  o.createTask("demo", { id: "next", title: "Waiting", goal: "工程任务".repeat(8000) });
  assert.equal(o.dispatchTaskToMember("next", { memberId }).position, 1);
  const plain = await get("gzip;q=0, identity");
  assert.equal(plain.headers.get("content-encoding"), null);
  const original = await plain.json();
  assert.ok(original.streamId > start.streamId);
  const zipped = await get("br, GZIP;q=0.8");
  assert.equal(zipped.headers.get("content-encoding"), "gzip");
  assert.match(zipped.headers.get("vary"), /accept-encoding/i);
  assert.equal(zipped.headers.get("cache-control"), "no-store");
  assert.ok(+zipped.headers.get("content-length") < +plain.headers.get("content-length") / 2);
  const result = await zipped.json();
  assert.ok(result.streamId >= original.streamId);
  assert.deepEqual(result.tasks.find(task => task.id === "next").guiQueue, { position: 1, queueLength: 1 });
  assert.deepEqual(result, { ...original, streamId: result.streamId });
  o.stopTask("first");
});

test("任务块由实际内容校验，未变化时仍更新进度、绑定和游标，乱序或缩短不复用旧行", async () => {
  const tasks = Array.from({ length: 160 }, (_, id) => ({ id, title: "节点 " + id, updatedAt: 10 }));
  const data = { ok: true, tasks, streamId: 1, progress: { doneLeaves: 0 }, treeHtml: null };
  const get = async header => {
    let body;
    await sendTaskList({ headers: { "x-ps-tree": header } }, {
      setHeader(name, value) { if (name === "Vary") assert.match(value, /X-PS-Tree/i); },
      writeHead(status) { assert.equal(status, 200); },
      end(json) { body = JSON.parse(json); },
    }, data);
    return body;
  };
  assert.deepEqual(await get(), data);
  assert.deepEqual(await get("v2."), data);
  const { blocks } = await get("v1.");
  assert.deepEqual(blocks.flatMap(b => b[1]), tasks);
  const header = "v1." + blocks.map(b => b[0]).join(".");
  Object.assign(data, { streamId: 9, progress: { doneLeaves: 1 }, treeHtml: { path: "new.html" } });
  const unchanged = await get(header);
  assert.deepEqual(unchanged, { blocks: blocks.map(([hash]) => [hash]), ok: true,
    streamId: 9, progress: data.progress, treeHtml: data.treeHtml });

  tasks[70].guiQueue = { position: 2, queueLength: 3 };
  const changed = await get(header);
  assert.deepEqual(changed.blocks.map(b => b.length), [1, 2, 1]);
  assert.deepEqual(changed.blocks.flatMap((b, i) => b[1] ?? blocks[i][1]), tasks);
  tasks.splice(128);
  tasks.reverse();
  assert.deepEqual((await get(header)).blocks.flatMap(b => b[1]), tasks);
  tasks.pop();
  assert.deepEqual(await get(header), data);
  tasks.push({ id: 500, title: "x".repeat(8 * 1024 * 1024) });
  assert.equal((await get(header)).tasks.length, 128);
});

if (process.env.PROJECTSHOW_PIPELINE_LIVE === "1") {
  test("切换工程时任务行不等待遥测，回访只复用本工程已核验的块", async t => {
    const { chromium } = createRequire(import.meta.url)("playwright-core");
    const { dataDir, setup, cleanup, rootPath } = fixture(t);
    const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true });
    const o = app.orchestrator;
    setup(o);
    const other = path.join(path.dirname(rootPath), "other");
    fs.mkdirSync(other);
    o.registerProject({ id: "other", name: "other", rootPath: other });
    for (const pid of ["demo", "other"]) {
      for (let i = 0; i < 128; i++) o.createTask(pid, { id: pid + i, title: pid + i });
    }
    o.updateUiLayout({ workspaceProfileOnboarded: true, onboardingTour: { status: "skipped" } });
    const { port } = await app.start();
    cleanup.push(() => app.stop());
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    cleanup.push(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.addInitScript(() => sessionStorage.setItem("ps-active-project-v1", "demo"));
    let release;
    const slow = new Promise(resolve => { release = resolve; });
    cleanup.push(release);
    await page.route("**/api/projects/demo/telemetry/watch", async route => {
      await slow;
      await route.continue();
    });
    await page.goto("http://127.0.0.1:" + port + "/console");
    await page.locator('[data-task-id="demo0"].task-row').waitFor();
    const select = async pid => {
      const response = page.waitForResponse(r => r.url().endsWith("/projects/" + pid + "/tasks"));
      await page.selectOption("#project-select", pid);
      await page.locator('[data-task-id="' + pid + '0"].task-row').waitFor();
      return response;
    };
    const second = await select("other");
    release();
    assert.equal(second.request().headers()["x-ps-tree"], "v1.");
    o.updateTask("demo0", { title: "回访后更新" });
    const back = await select("demo");
    assert.ok(back.request().headers()["x-ps-tree"].length > 3);
    const sizes = (await back.json()).blocks.map(b => b.length);
    assert.equal(sizes[0], 2);
    assert.ok(sizes.includes(1));
    await page.locator('.task-row[data-task-id="demo0"]').filter({ hasText: "回访后更新" }).waitFor();
    assert.equal(await page.locator('.task-row[data-task-id="other0"]').count(), 0);
  });
}

test("同一工程在途统计合并读取，保留各窗口序号，完成后刷新重新核验", async t => {
  const { dataDir, setup, cleanup } = fixture(t);
  const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true });
  const o = app.orchestrator;
  setup(o);
  const { port, token } = await app.start();
  cleanup.push(() => app.stop());
  const headers = { "x-ps-token": token, "content-type": "application/json" };
  const url = "http://127.0.0.1:" + port + "/api/projects/demo/telemetry";
  const watch = switchSeq => fetch(url + "/watch", {
    headers, method: "POST", body: JSON.stringify({ switchSeq }),
  }).then(r => r.json());
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const read = o.watchProjectTelemetry;
  const spy = t.mock.method(o, "watchProjectTelemetry", async (...args) => {
    started();
    await gate;
    return read(...args);
  });
  const first = watch(7);
  await ready;
  try {
    const requested = () => new Promise(resolve => app.server.once("request", req => req.on("end", resolve)));
    const joined = requested(), second = watch(11);
    await joined;
    const refreshing = new Promise(resolve => app.server.once("request", resolve));
    const refresh = fetch(url, { headers }).then(r => r.json());
    await refreshing;
    release();
    const [a, b, c] = await Promise.all([first, second, refresh]);
    assert.equal(spy.mock.callCount(), 1);
    assert.deepEqual([a.switchSeq, b.switchSeq], [7, 11]);
    assert.equal(a.telemetry.projectId, "demo");
    assert.deepEqual(b.telemetry, a.telemetry);
    assert.deepEqual(c.telemetry, a.telemetry);
    await watch(12);
    assert.equal(spy.mock.callCount(), 2);
  } finally { release(); }
});
