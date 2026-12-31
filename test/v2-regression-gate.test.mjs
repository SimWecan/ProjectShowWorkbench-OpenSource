import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createInspirationStore } from "../server/orchestrator/inspirations.mjs";
import { buildDeterministicReviewBrief } from "../server/secretary/review-brief.mjs";
import { buildReleaseBundle } from "../scripts/package-release.mjs";
import { createThrashingFuse } from "../server/secretary/thrashing-fuse.mjs";
import { scanSecretsInText } from "../server/orchestrator/prereview-probe.mjs";
import { consoleIssues, consoleSizes, secretIssues } from "../scripts/ci-check.mjs";
import { supervisionRows } from "../web/console/command-dock.js";
import { buildLinkDescriptors, buildLoopPulseDescriptor, currentCollisions } from "../web/console/flow-lines.js";
import { createCardAutoCollapseManager } from "../web/console/worker-board.js";
import { summarizeReviewState, buildReworkPayload } from "../web/console/review-panel.js";
import { filterInspirations, isInspirationTriggerText, formatInspirationSource } from "../web/console/inspirations.js";
import { createFileBrowser } from "../web/console/file-browser.js";
import { createTreeImport } from "../web/console/tree-import.js";
import { createSecretaryCardRenderer } from "../web/console/secretary-cards.js";

const read = file => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
const html = read("web/console.html");
const entry = "web/console/main.js";
const main = read(entry);
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-v2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("P3.3 三栏顺序、任务树筛选分组和指令窗接入", () => {
  assert.match(html, /id="panel-sidebar"[\s\S]*id="task-tree-box"[\s\S]*id="worker-board-viewport"[\s\S]*id="panel-inspector"[\s\S]*id="panel-dock"/);
  const keys = [...html.matchAll(/data-task-filter="(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(keys, ["all", "running", "pending_review", "draft", "done", "issue"]);
  assert.deepEqual([...html.matchAll(/data-filter-count="(\w+)"/g)].map(m => m[1]), keys);
  const predicate = main.match(/function matchesTaskStatusFilter\([\s\S]*?\n  }/)[0];
  const matches = vm.runInNewContext("(" + predicate + ")");
  for (const [key, statuses] of Object.entries({
    running: ["running", "waiting_user"], pending_review: ["pending_review"],
    draft: ["draft", "ready"], done: ["done"],
    issue: ["blocked", "verify_failed", "merge_conflict", "failed", "disconnected", "cancelled"],
  })) {
    for (const status of statuses) {
      assert.deepEqual(keys.filter(k => matches({ status }, k)), ["all", key]);
    }
  }
  assert.match(main, /isContextOnly \? " is-filter-context"/);
  assert.match(main, /createCommandDock\(\{[\s\S]*?getState: \(\) => state/);
  assert.match(main, /function renderTasksAndBoard\(\)/);
});

test("P3.6 交互暂停计时，离开后满 20 秒收拢，送审立即重开", () => {
  let now = 0, timer;
  const manager = createCardAutoCollapseManager({
    now: () => now,
    setTimer(fn, ms) { return timer = { fn, due: now + ms }; },
    clearTimer(id) { if (id === timer) timer = null; },
  });
  manager.sync([{ id: "a", stateKey: "running" }]);
  assert.equal(timer.due, 20_000);
  now = 19_999;
  manager.pin("a");
  assert.equal(timer, null);
  now += 5000;
  manager.unpin("a");
  assert.equal(timer.due, now + 20_000);
  assert.equal(manager.isCollapsed("a"), false);
  now = timer.due;
  timer.fn();
  assert.equal(manager.isCollapsed("a"), true);
  manager.sync([{ id: "a", stateKey: "pending_review" }]);
  assert.equal(manager.isCollapsed("a"), false);
  manager.clearAll();
});

test("P4.1–P4.3 接管任务送审、验证失败打回、通过后合入方向与 SSE 绑定", () => {
  const task = { id: "a", projectId: "p", title: "验收", status: "pending_review",
    supervision: { phase: "review", memberName: "Coder" } };
  const tasks = [task];
  const [row] = supervisionRows({ tasks, currentProjectId: "p" });
  assert.match(row.text, /@Coder.*待验收/);
  const links = buildLinkDescriptors({ tasks, visibleCardIds: new Set([row.id]), reviewTargetTaskId: row.id });
  assert.deepEqual(links.map(l => l.kind), ["left_to_center", "center_to_right"]);
  const review = { changedFiles: ["web/a.js"], lastVerify: { allPassed: false } };
  assert.equal(summarizeReviewState(review).verdict, "reject");
  assert.equal(buildReworkPayload({ reason: " " }).ok, false);
  assert.equal(buildReworkPayload({ reason: " 补测试 " }).reason, "补测试");
  review.lastVerify.allPassed = true;
  assert.equal(summarizeReviewState(review).verdict, "caution");
  review.lastVerify = { allPassed: true, passedCount: 1, totalCount: 1 };
  assert.equal(summarizeReviewState(review).verdict, "approve");
  for (const [event, mode, direction] of [
    ["task.rejected_rework", "rework_return", "reverse"], ["task.merged", "merge_complete", "forward"],
  ]) {
    const pulse = buildLoopPulseDescriptor({ taskId: row.id, mode, centerPoint: { x: 20, y: 10 }, rightPoint: { x: 80, y: 10 } });
    assert.equal(pulse.direction, direction);
    const listener = main.split('es.addEventListener("' + event + '"')[1].split("es.addEventListener")[0];
    assert.ok(listener.includes('triggerLoopPulse(d.taskId, "' + mode + '"'));
  }
});

test("P6.1 同文件冲突红弧仅连接当前轮次，两端保留原工作连线", () => {
  const tasks = ["a", "b"].map(id => ({ id, projectId: "p", status: "running", activeRunId: id + "1" }));
  const telemetry = { projectId: "p", tasks: { a: tasks[0], b: tasks[1] },
    collisions: [{ taskId: "a", runId: "a1", peerTaskId: "b", peerRunId: "b1", files: ["x.js"] }] };
  const links = buildLinkDescriptors({ tasks, collisions: currentCollisions(telemetry, tasks), visibleCardIds: new Set(["a", "b"]) });
  assert.equal(links.filter(l => l.kind === "left_to_center").length, 2);
  assert.equal(links.find(l => l.kind === "collision").state, "alert");
  tasks[1].activeRunId = "b2";
  assert.deepEqual(currentCollisions(telemetry, tasks), []);
});

test("P6.2 同一轮反复回退达到实耗阈值只熔断一次", async t => {
  const run = { id: "r", worktreePath: tempDir(t) };
  const task = { id: "a", projectId: "p", activeRunId: run.id, status: "running",
    supervision: { attemptId: "one", runId: run.id, phase: "monitoring" } };
  const trips = [];
  const usage = { attemptId: "one", threshold: 100, tokens: 99 };
  const fuse = createThrashingFuse({ getTask: () => task, getTaskCost: () => ({ fuseUsage: usage }),
    onTrip: (_, signal) => trips.push(signal) });
  t.after(() => fuse.dispose());
  for (const content of ["a", "b", "a", "b", "a", "b"]) {
    fs.writeFileSync(path.join(run.worktreePath, "sample"), content);
    fuse.observe(task, run, ["sample"]);
  }
  await Promise.resolve();
  assert.equal(trips.length, 0);
  usage.tokens++;
  fuse.check("a");
  fuse.check("a");
  assert.deepEqual(trips.map(s => s.runId), ["r"]);
  assert.match(read("server/orchestrator/index.mjs"), /onFuse: .*stopTask\(task.id, \{ reason: "thrashing_fuse"/);
});

test("P6.3 预检与入库扫描同时拦截，诊断不泄露原值", () => {
  const value = "ghp_" + "zA7x".repeat(9);
  const source = "ok\n" + value;
  const findings = scanSecretsInText(source);
  assert.equal(findings[0].kind, "github_token");
  assert.equal(findings[0].line, 2);
  const review = {
    changedFiles: ["app.js"], lastVerify: { allPassed: true },
    precheck: { status: "failed", checks: { secrets: { status: "failed", findings } } },
  };
  const reviewBrief = buildDeterministicReviewBrief(review);
  assert.equal(summarizeReviewState({ ...review, reviewBrief }).verdict, "reject");
  assert.match(reviewBrief.points[1], /密钥/);
  const file = "test/core-orchestrator.test.mjs";
  const issues = secretIssues(file, read(file) + "\n" + source);
  assert.ok(issues.some(msg => msg.includes("github_token")));
  assert.ok(!JSON.stringify([issues, findings, reviewBrief]).includes(value));
  assert.ok(secretIssues("settings.json", JSON.stringify({ apiKey: "x".repeat(24) })).length);
  assert.ok(secretIssues(".env", "DEPLOY_TOKEN=" + "z".repeat(30)).length);
  assert.deepEqual(secretIssues("safe.js", "const apiKey = process.env.API_KEY"), []);
});

test("P6.6 指令窗文本进入灵感收件箱，重复捕获不新增", async t => {
  const store = createInspirationStore({ dataDir: tempDir(t) });
  const { matched, seedText } = isInspirationTriggerText("记录灵感：为任务树添加筛选快捷键");
  assert.equal(matched, true);
  const saved = await store.capture({ source: "hotkey", content: seedText }, { waitForClassification: true });
  assert.equal(formatInspirationSource(saved.item.source), "热键");
  const duplicate = await store.capture({ source: "manual", content: seedText });
  assert.equal(duplicate.deduped, true);
  assert.deepEqual(filterInspirations(store.list().items).map(item => item.id), [saved.item.id]);
  assert.match(main, /"inspiration.updated"[\s\S]*?handleRemoteUpdate/);
});

test("发布包保留控制台的全部依赖，入口和所有模块符合体积基线", t => {
  const { files, stageDir } = buildReleaseBundle({ outDir: tempDir(t) });
  const web = new Map();
  for (const file of files) {
    if (/^web\/.*\.(?:[cm]?js|html|css)$/.test(file.path)) {
      web.set(file.path, fs.readFileSync(path.join(stageDir, file.path), "utf8"));
    }
  }
  assert.deepEqual(consoleIssues(web), []);
  // The browser loads main.js as a classic script despite package.json's module type.
  new vm.Script(web.get(entry), { filename: entry });
  for (const [label, bytes, limit] of consoleSizes(web)) assert.ok(bytes <= limit, label);
});

test("门禁拒绝断开的 DOM、缺失模块、孤立脚本和超限入口", () => {
  const sources = new Map([
    ["web/console.html", '<script src="/web/console/main.js"></script>'],
    [entry, 'import("./gone.js"); document.getElementById("missing"); byId("absent");'],
    ["web/console/orphan.js", ""],
  ]);
  const issues = consoleIssues(sources);
  for (const key of ["#missing", "#absent", "gone.js", "orphan.js"]) {
    assert.ok(issues.some(msg => msg.includes(key)), key);
  }
  sources.set(entry, "测".repeat(80_000));
  assert.ok(consoleSizes(sources).some(([, size, max]) => size > max));
});

test("拆分后的模块在真实 HTML ID 上挂载，预览、引用、导入与设置操作仍连通", async t => {
  for (const factory of [createFileBrowser, createTreeImport, createSecretaryCardRenderer]) {
    assert.ok(main.includes("= " + factory.name + "("), factory.name);
  }
  // Only expose IDs present in the shipped HTML. No synthetic fallback for a missing control.
  function element() {
    const classes = new Set();
    const listeners = new Map();
    return {
      children: [], style: {}, value: "",
      classList: {
        add: cls => classes.add(cls), remove: cls => classes.delete(cls),
        contains: cls => classes.has(cls), toggle: (cls, on) => on ? classes.add(cls) : classes.delete(cls),
      },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.append(node); },
      addEventListener(type, fn) { listeners.set(type, fn); },
      click() { return listeners.get("click")({ target: this }); },
    };
  }
  const nodes = new Map([...html.matchAll(/\sid="([\w-]+)"/g)].map(m => [m[1], element()]));
  const byId = id => nodes.get(id);
  globalThis.document = { getElementById: byId, createElement: element, createTextNode: element, createDocumentFragment: element };
  globalThis.window = element();
  t.after(() => { delete globalThis.document; delete globalThis.window; });

  const state = { currentProjectId: "demo", minimized: {}, panels: {}, projects: [], fileNodes: [], leftTab: "files" };
  const requests = [], statuses = [];
  const options = {
    state, setStatus: msg => statuses.push(msg), formatBytes: String, applyPanels() {},
    async api(method, url, body) {
      requests.push({ method, url, body });
      if (method === "GET") return { file: { name: "a.js", relPath: "a.js", ext: ".js", kind: "text", content: "let x = 1" } };
      return { htmlPath: "/demo/tasks.html", tasks: [{ id: "x", title: "任务", status: "ready" }], taskCount: 1 };
    },
  };
  let focused = false;
  const browser = createFileBrowser({ ...options, focusChatInput() { focused = true; } });
  state.fileNodes = [{ name: "a.js", path: "a.js" }];
  browser.renderFiles();
  await byId("file-tree-box").children[0].click();
  assert.equal(browser.getPreviewPath(), "a.js");
  assert.ok(byId("file-preview-modal").classList.contains("open"), statuses.at(-1));
  byId("fp-ref-chat").click();
  assert.equal(byId("cmd-input").value.trim(), "#a.js");
  assert.ok(focused);

  let refreshed = false;
  const picker = createTreeImport({
    ...options, TASK_STATUS_LABELS: { ready: "就绪" }, createTaskCheckIcon: element,
    renderTasksAndBoard() {}, renderTreeHtmlBinding() {}, refreshProjectData() { refreshed = true; },
  });
  state.treeHtml = { path: "/demo/tasks.html" };
  await picker.previewBoundOrPickedHtml();
  assert.ok(byId("tree-preview-modal").classList.contains("open"), statuses.at(-1));
  assert.equal(state.tasks, undefined);
  byId("tp-mode").value = "merge";
  await byId("btn-tp-confirm-import").click();
  assert.deepEqual(requests.slice(1).map(r => r.url), [
    "/api/projects/demo/tree/preview-html", "/api/projects/demo/tree/import-html",
  ]);
  assert.equal(requests.at(-1).body.mode, "merge");
  assert.ok(refreshed);
  assert.equal(state.leftTab, "tasks");
  assert.equal(state.tasks[0].id, "x");
  assert.equal(typeof window.__psOnHtmlFilePicked, "function");

  let tab;
  const render = createSecretaryCardRenderer({ ...options, openSettingsModal: target => { tab = target; } });
  render({ cardType: "setup_card" }).children[0].children[0].click();
  assert.equal(tab, "secretary");
});
