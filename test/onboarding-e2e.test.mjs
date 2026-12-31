import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.mjs";
import { consoleIssues, consoleSizes } from "../scripts/ci-check.mjs";
import { ONBOARDING_STEPS, createOnboardingTour } from "../web/console/onboarding-tour.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(prefix = "ps-onboard-e2e-repo-") {
  const dir = makeTempDir(prefix);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "e2e@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow E2E"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# E2E Onboarding Repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeClassList() {
  const set = new Set();
  return {
    add(k) { set.add(k); },
    remove(k) { set.delete(k); },
    contains(k) { return set.has(k); },
    toggle(k, force) { const on = force === undefined ? !set.has(k) : Boolean(force); on ? set.add(k) : set.delete(k); return on; },
  };
}

function makeEl(id = "", { rect = null, dataset = {}, tagName = "DIV" } = {}) {
  const listeners = new Map();
  const attrs = {};
  let text = "";
  return {
    id,
    tagName: String(tagName || "DIV").toUpperCase(),
    className: "",
    type: "",
    value: "",
    selected: false,
    hidden: false,
    disabled: false,
    get textContent() { return text; },
    set textContent(v) { text = String(v ?? ""); if (text === "") this.children = []; },
    style: {},
    dataset: { ...dataset },
    classList: makeClassList(),
    attrs,
    children: [],
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] ?? null; },
    addEventListener(ev, fn) { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
    append(...nodes) { for (const n of nodes) if (n && typeof n === "object") this.children.push(n); },
    click() { for (const fn of listeners.get("click") || []) fn({ preventDefault() {}, stopPropagation() {} }); },
    trigger(ev, payload = {}) { for (const fn of listeners.get(ev) || []) fn({ preventDefault() {}, stopPropagation() {}, target: this, ...payload }); },
    getBoundingClientRect() { return rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    focus() {},
  };
}

function findNodes(root, pred, out = []) {
  if (!root || typeof root !== "object") return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) findNodes(ch, pred, out);
  return out;
}

function makeConsoleDomEnv() {
  const stepBtns = ONBOARDING_STEPS.map((s) => makeEl("", { dataset: { onboardStep: s.id }, tagName: "BUTTON" }));
  const revisitBtns = ONBOARDING_STEPS.map((s) => makeEl("", { dataset: { onboardRevisit: s.id }, tagName: "BUTTON" }));
  const card = makeEl("ps-onboard-card", { rect: { left: 0, top: 0, right: 376, bottom: 280, width: 376, height: 280 } });
  card.hidden = true;
  const body = makeEl("ps-onboard-body");
  body.className = "ps-onboard-body";
  card.append(body);
  card.querySelector = (sel) => (sel === ".ps-onboard-body" ? body : null);
  card.querySelectorAll = (sel) => (sel === "[data-onboard-step]" ? stepBtns : []);

  const spot = makeEl("ps-onboard-spotlight");
  spot.hidden = true;

  const byIdMap = {
    "ps-onboard-spotlight": spot,
    "ps-onboard-card": card,
    "ps-onboard-kicker": makeEl("ps-onboard-kicker"),
    "ps-onboard-prog": makeEl("ps-onboard-prog"),
    "ps-onboard-bar-fill": makeEl("ps-onboard-bar-fill"),
    "ps-onboard-title": makeEl("ps-onboard-title"),
    "ps-onboard-state": makeEl("ps-onboard-state"),
    "ps-onboard-desc": makeEl("ps-onboard-desc"),
    "ps-onboard-hint": makeEl("ps-onboard-hint"),
    "ps-onboard-miss": makeEl("ps-onboard-miss"),
    "ps-onboard-action": makeEl("ps-onboard-action"),
    "ps-onboard-prev": makeEl("ps-onboard-prev"),
    "ps-onboard-skip-step": makeEl("ps-onboard-skip-step"),
    "ps-onboard-next": makeEl("ps-onboard-next"),
    "ps-onboard-skip-all": makeEl("ps-onboard-skip-all"),
    "ps-onboard-close": makeEl("ps-onboard-close"),
    "settings-onboarding-status": makeEl("settings-onboarding-status"),
    "btn-onboarding-reopen-all": makeEl("btn-onboarding-reopen-all", { tagName: "BUTTON" }),
    "btn-onboarding-reset": makeEl("btn-onboarding-reset", { tagName: "BUTTON" }),
    "cmd-input": makeEl("cmd-input", { tagName: "TEXTAREA" }),
  };

  const targetRects = {
    ".project-picker": { left: 48, top: 8, right: 240, bottom: 38, width: 192, height: 30 },
    "#panel-launcher": { left: 280, top: 54, right: 920, bottom: 106, width: 640, height: 52 },
    "#panel-left-foot": { left: 10, top: 680, right: 260, bottom: 760, width: 250, height: 80 },
    "#btn-import-tree-html": { left: 18, top: 710, right: 120, bottom: 740, width: 102, height: 30 },
    "#task-tree-box": { left: 12, top: 110, right: 260, bottom: 420, width: 248, height: 310 },
    "#worker-board .detail-card": { left: 310, top: 140, right: 860, bottom: 520, width: 550, height: 380 },
  };

  const doc = {
    activeElement: null,
    createElement: (tag) => makeEl("", { tagName: tag }),
    getElementById: (id) => byIdMap[id] || findNodes(card, (n) => n.id === id)[0] || null,
    querySelector: (sel) => (targetRects[sel] ? makeEl(sel.slice(1), { rect: targetRects[sel] }) : null),
    querySelectorAll: (sel) => (sel === "[data-onboard-revisit]" ? revisitBtns : []),
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { origin: "http://127.0.0.1:7899" },
    addEventListener() {},
    removeEventListener() {},
  };

  return {
    doc,
    win,
    byIdMap,
    stepBtns,
    revisitBtns,
    card,
    spot,
    findInPanel: (pred) => findNodes(body, pred),
  };
}

function makeAuthedApi(base, token) {
  return async function api(method, route, body) {
    const headers = { "x-ps-token": token };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const resp = await fetch(`${base}${route}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await resp.json();
    if (!resp.ok) {
      const err = new Error(data.error || `HTTP ${resp.status}`);
      err.statusCode = resp.status;
      err.details = data;
      throw err;
    }
    return data;
  };
}

test("T99 E2E：首次自动弹出、跳过后重启静默持久化、设置页随时重开/分步重温/重置与 4 步实况感知闭环", async (t) => {
  const dataDir = makeTempDir("ps-onboard-full-e2e-data-");
  const repoDir = initTempGitRepo("ps-onboard-full-e2e-repo-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  // ── 阶段 1：全新实例首次自动弹出与跳过持久化 ───────────────────────────
  let app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  let info = await app.start();
  try {
    const base = `http://${info.host}:${info.port}`;
    const api = makeAuthedApi(base, info.token);
    const env = makeConsoleDomEnv();
    let profileModalOpen = true;

    const tour = createOnboardingTour({
      api,
      doc: env.doc,
      win: env.win,
      isProfileModalOpen: () => profileModalOpen,
    });

    const st0 = await api("GET", "/api/onboarding/status");
    assert.equal(st0.onboarding.shouldAutoOpen, true);
    assert.equal(st0.onboarding.isLegacyUser, false);

    // T28 双模式弹窗打开期间不得抢弹
    assert.equal(tour.syncFromServer(st0.onboarding), false);
    assert.equal(tour.isOpen(), false);

    // 完成双模式选择后自动弹出第 1 步
    profileModalOpen = false;
    const modeRes = await api("POST", "/api/ui/layout", {
      workspaceProfile: "developer",
      workspaceProfileOnboarded: true,
    });
    assert.equal(tour.syncFromServer(modeRes.onboarding, { afterProfilePick: true }), true);
    assert.equal(tour.isOpen(), true);
    assert.equal(tour.getState().currentStep, "import_project");

    // 点击「跳过全部引导」并持久化 skipped
    await tour.skipAll();
    assert.equal(tour.isOpen(), false);
    const afterSkip = await api("GET", "/api/onboarding/status");
    assert.equal(afterSkip.onboarding.tour.status, "skipped");
    assert.ok(afterSkip.onboarding.tour.skippedAt);
    assert.equal(afterSkip.onboarding.shouldAutoOpen, false);
  } finally {
    await app.stop();
  }

  // ── 阶段 2：重启服务后静默零打扰 + 设置页重开/分步重温/重置 + 4 步闭环 ──
  app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  info = await app.start();
  try {
    const base = `http://${info.host}:${info.port}`;
    const api = makeAuthedApi(base, info.token);
    const env = makeConsoleDomEnv();

    let projects = [];
    let currentProjectId = "";
    let members = [];
    let tasks = [];
    let treeHtml = null;
    let detailTaskId = "";
    let settingsClosed = 0;
    const filledPrompts = [];

    const tour = createOnboardingTour({
      api,
      doc: env.doc,
      win: env.win,
      getProjectId: () => currentProjectId,
      getProjects: () => projects,
      getMembers: () => members,
      getTasks: () => tasks,
      getTreeHtml: () => treeHtml,
      getDetailTaskId: () => detailTaskId,
      onFillChatPrompt: (text) => { filledPrompts.push(text); },
      onOpenTaskDetails: (id) => { detailTaskId = id; },
    });
    tour.bindSettings(() => { settingsClosed += 1; });

    // 重启后跳过态仍持久化且静默不自动弹出
    const stBoot = await api("GET", "/api/onboarding/status");
    assert.equal(stBoot.onboarding.tour.status, "skipped");
    assert.equal(tour.syncFromServer(stBoot.onboarding), false);
    assert.equal(tour.isOpen(), false);
    assert.match(env.byIdMap["settings-onboarding-status"].textContent, /已跳过 · 实况 0\/4/);

    // 设置页「分步重温」直接跳至第 2 步并关闭设置窗口
    env.revisitBtns[1].click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(settingsClosed, 1);
    assert.equal(tour.isOpen(), true);
    assert.equal(tour.getState().currentStep, "configure_channels");

    // 设置页「重置引导进度」归零状态为 pending
    env.byIdMap["btn-onboarding-reset"].click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tour.isOpen(), false);
    const stReset = await api("GET", "/api/onboarding/status");
    assert.equal(stReset.onboarding.tour.status, "pending");
    assert.equal(stReset.onboarding.tour.currentStep, "import_project");
    assert.match(env.byIdMap["settings-onboarding-status"].textContent, /未开始 · 实况 0\/4/);

    // 设置页「重新开启新手引导（完整 4 步）」从第 1 步开始完整闭环
    env.byIdMap["btn-onboarding-reopen-all"].click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(settingsClosed, 2);
    assert.equal(tour.isOpen(), true);
    assert.equal(tour.getState().currentStep, "import_project");

    // 第 1 步实况闭环：真实登记本机工程
    const projRes = await api("POST", "/api/projects", { name: "E2EProj", rootPath: repoDir });
    currentProjectId = projRes.project.id;
    projects = [projRes.project];
    await tour.notifyEvent("project.changed");
    assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
    assert.equal(env.revisitBtns[0].classList.contains("is-done"), true);

    // 第 2 步实况闭环：添加真实 CLI 通道成员
    await tour.next();
    assert.equal(tour.getState().currentStep, "configure_channels");
    const memRes = await api("POST", "/api/members", {
      id: "m_e2e_cli",
      name: "Codex",
      kind: "cli",
      cliCommand: "codex",
    });
    members = [memRes.member];
    await tour.notifyEvent("member.changed");
    assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
    assert.equal(env.revisitBtns[1].classList.contains("is-done"), true);

    // 第 3 步实况闭环：一键创建首个种子节点 → 填入协议提示词 → 产出并刷新 HTML 任务树
    await tour.next();
    assert.equal(tour.getState().currentStep, "seed_tree_import");
    const seedRes = await tour.createSeedTask();
    assert.ok(seedRes?.task?.id);
    tasks = (await api("GET", `/api/projects/${encodeURIComponent(currentProjectId)}/tasks`)).tasks;
    assert.equal(tasks.length, 1);

    const promptText = tour.fillSeedTreePrompt();
    assert.equal(filledPrompts.length, 1);
    assert.match(promptText, /<script type="application\/json" id="projectshow-tree">/);

    // 模拟外部模型写出标准 HTML 任务树并触发检测刷新
    const htmlTree = `<!doctype html><html><body><h1>E2EProj</h1><script type="application/json" id="projectshow-tree">${JSON.stringify({
      tasks: [
        { id: "phase_e2e", parentId: null, title: "E2E 阶段", status: "draft", dependsOn: [] },
        { id: "tsk_e2e_1", parentId: "phase_e2e", title: "首个可执行任务", status: "draft", dependsOn: [], contract: { goal: "验证受控派工", allowedPaths: ["README.md"] } },
      ],
    })}</script></body></html>`;
    fs.writeFileSync(path.join(repoDir, "project-tree.html"), htmlTree, "utf8");
    const refreshRes = await tour.refreshTreeHtml();
    assert.equal(refreshRes.ok, true);
    const listAfterTree = await api("GET", `/api/projects/${encodeURIComponent(currentProjectId)}/tasks`);
    tasks = listAfterTree.tasks;
    treeHtml = listAfterTree.treeHtml;
    await tour.notifyEvent("project.tree_refreshed");
    assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
    assert.equal(env.revisitBtns[2].classList.contains("is-done"), true);

    // 第 4 步实况闭环：绑定 Agent（不自派）→ 展开中栏详情卡 → 人工确认受控派工 → 完成引导
    await tour.next();
    assert.equal(tour.getState().currentStep, "dispatch_agent");
    await tour.bindGuideAgent("tsk_e2e_1", "m_e2e_cli");
    // 校验仅绑定未自动派工
    let stBeforeDispatch = await api("GET", `/api/onboarding/status?projectId=${encodeURIComponent(currentProjectId)}`);
    assert.equal(stBeforeDispatch.onboarding.live.assignedTaskCount, 1);
    assert.equal(stBeforeDispatch.onboarding.live.dispatchedTaskCount, 0);
    assert.equal(stBeforeDispatch.onboarding.steps[3].liveDone, false);

    assert.equal(tour.openGuideTaskDetails("tsk_e2e_1"), true);
    assert.equal(detailTaskId, "tsk_e2e_1");
    assert.equal(env.spot.style.left, "304px");

    // 模拟用户在中栏详情卡手动触发派工流转（draft → ready → running）
    await api("POST", "/api/tasks/tsk_e2e_1/transition", { nextStatus: "ready" });
    await api("POST", "/api/tasks/tsk_e2e_1/transition", { nextStatus: "running" });
    await tour.notifyEvent("task.dispatched");
    assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
    assert.equal(env.revisitBtns[3].classList.contains("is-done"), true);

    const finalLive = await api("GET", `/api/onboarding/status?projectId=${encodeURIComponent(currentProjectId)}`);
    assert.equal(finalLive.onboarding.allStepsDone, true);
    assert.equal(finalLive.onboarding.progress.percent, 100);

    // 点击「完成引导」收口并归档 completed
    await tour.next();
    assert.equal(tour.isOpen(), false);
    const completed = await api("GET", `/api/onboarding/status?projectId=${encodeURIComponent(currentProjectId)}`);
    assert.equal(completed.onboarding.tour.status, "completed");
    assert.ok(completed.onboarding.tour.completedAt);
    assert.match(env.byIdMap["settings-onboarding-status"].textContent, /已完成 · 实况 4\/4/);
  } finally {
    await app.stop();
  }
});

test("T99 体积红线守卫：DOM/模块零断链，原模块保留 20 KiB 余量，T102 含挂载最多占用其中 15 KiB", () => {
  const sources = new Map();
  const walkWeb = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkWeb(full);
      else if (/\.(?:html|css|mjs|js)$/.test(entry.name)) {
        sources.set(path.relative(ROOT, full).replaceAll(path.sep, "/"), fs.readFileSync(full, "utf8"));
      }
    }
  };
  walkWeb(path.join(ROOT, "web"));

  assert.deepEqual(consoleIssues(sources), [], "控制台 DOM ID 与模块引用必须零异常");
  const sizes = Object.fromEntries(consoleSizes(sources).map(([label, size, limit]) => [label, { size, limit }]));
  assert.ok(sizes["main.js"].size <= 115 * 1024, `main.js (${sizes["main.js"].size} B) 超过 115 KiB`);
  assert.ok(sizes["console JS"].size <= 680 * 1024, `console JS (${sizes["console JS"].size} B) 超过 680 KiB`);
  // 与 T94 共用同一份余量。入口基准取自 aec8cc3，只计入 T102 模块及入口增量。
  const pipelineBytes = Buffer.byteLength(sources.get("web/console/dispatch-pipeline.js") || "");
  const mountBytes = Math.max(0, sizes["main.js"].size - 85893);
  const added = pipelineBytes + mountBytes;
  const headroom = 680 * 1024 - sizes["console JS"].size;
  assert.ok(added <= 15 * 1024, `T102 模块及挂载 (${added} B) 超过 15 KiB`);
  assert.ok(headroom + added >= 20 * 1024, "原模块须保留至少 20 KiB 安全余量");
  assert.ok(headroom >= 5 * 1024, `console JS 安全余量 (${headroom} B) 低于 5 KiB`);
});
