import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ONBOARDING_STEPS,
  normalizeStepIndex,
  resolveNextStep,
  shouldAutoLaunchTour,
  computeSpotlightRect,
  computeCardPosition,
  summarizeChannelLive,
  summarizeSeedAndDispatchLive,
  pickDispatchGuideTask,
  buildSeedTreePrompt,
  discoverLocalClients,
  createOnboardingTour,
} from "../web/console/onboarding-tour.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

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
  const el = {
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
    focusCount: 0,
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return attrs[k] ?? null; },
    addEventListener(ev, fn) { (listeners.get(ev) || listeners.set(ev, []).get(ev)).push(fn); },
    append(...nodes) {
      for (const n of nodes) if (n && typeof n === "object") this.children.push(n);
    },
    click() { for (const fn of listeners.get("click") || []) fn({ preventDefault() {}, stopPropagation() {} }); },
    trigger(ev, payload = {}) { for (const fn of listeners.get(ev) || []) fn({ preventDefault() {}, stopPropagation() {}, target: this, ...payload }); },
    getBoundingClientRect() { return rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    focus() { this.focusCount += 1; },
  };
  return el;
}

function findNodes(root, pred, out = []) {
  if (!root || typeof root !== "object") return out;
  if (pred(root)) out.push(root);
  for (const ch of root.children || []) findNodes(ch, pred, out);
  return out;
}

function makeRichTourEnv({ targetRects = {} } = {}) {
  const env = makeTourEnv({ targetRects });
  const body = makeEl("ps-onboard-body");
  body.className = "ps-onboard-body";
  env.card.append(body);
  env.card.querySelector = (sel) => (sel === ".ps-onboard-body" ? body : null);
  env.doc.createElement = (tag) => makeEl("", { tagName: tag });
  const origGetById = env.doc.getElementById;
  env.doc.getElementById = (id) => origGetById(id) || findNodes(env.card, (n) => n.id === id)[0] || null;
  env.body = body;
  env.findInPanel = (pred) => findNodes(body, pred);
  return env;
}

function makeTourEnv({ targetRects = {} } = {}) {
  const stepBtns = ONBOARDING_STEPS.map((s) => makeEl("", { dataset: { onboardStep: s.id } }));
  const card = makeEl("ps-onboard-card", { rect: { left: 0, top: 0, right: 376, bottom: 280, width: 376, height: 280 } });
  card.hidden = true;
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
  };

  const triggerEl = makeEl("trigger-btn");
  const doc = {
    activeElement: triggerEl,
    getElementById: (id) => byIdMap[id] || null,
    querySelector: (sel) => (targetRects[sel] ? makeEl(sel.slice(1), { rect: targetRects[sel] }) : null),
  };

  const winListeners = new Map();
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(ev, fn) { (winListeners.get(ev) || winListeners.set(ev, []).get(ev)).push(fn); },
    removeEventListener(ev, fn) {
      const list = winListeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  return { doc, win, winListeners, byIdMap, stepBtns, card, spot, triggerEl };
}

function makeOnboardingPayload({
  status = "pending",
  currentStep = "import_project",
  doneIds = [],
  shouldAutoOpen = true,
  isLegacyUser = false,
} = {}) {
  const doneSet = new Set(doneIds);
  const steps = ONBOARDING_STEPS.map((s, index) => ({
    id: s.id,
    index,
    title: s.title,
    liveDone: doneSet.has(s.id),
    markedDone: false,
    done: doneSet.has(s.id),
  }));
  const doneCount = steps.filter((s) => s.done).length;
  return {
    version: 1,
    tour: { version: 1, status, currentStep, completedSteps: [], skippedAt: null, completedAt: null, updatedAt: null },
    shouldAutoOpen,
    isLegacyUser,
    recommendedStep: steps.find((s) => !s.done)?.id || "dispatch_agent",
    allStepsDone: doneCount === 4,
    progress: { doneCount, totalSteps: 4, percent: Math.round((doneCount / 4) * 100) },
    steps,
  };
}

test("T96 纯函数：4 步定义、索引归一化、跳过推进、自动启动门禁与聚光灯/浮卡避让定位", () => {
  assert.deepEqual(
    ONBOARDING_STEPS.map((s) => s.id),
    ["import_project", "configure_channels", "seed_tree_import", "dispatch_agent"]
  );
  assert.equal(normalizeStepIndex("configure_channels"), 1);
  assert.equal(normalizeStepIndex(99), 3);
  assert.equal(normalizeStepIndex("invalid"), 0);

  // 顺序推进与末步完成/跳过逻辑
  assert.deepEqual(resolveNextStep("import_project", []), { nextStep: "configure_channels", finished: false, skippedLast: false });
  assert.deepEqual(resolveNextStep("dispatch_agent", [], { skip: false }), { nextStep: "dispatch_agent", finished: true, skippedLast: false });
  assert.deepEqual(
    resolveNextStep("dispatch_agent", [
      { id: "import_project", done: true },
      { id: "configure_channels", done: false },
      { id: "seed_tree_import", done: true },
      { id: "dispatch_agent", done: false },
    ], { skip: true }),
    { nextStep: "configure_channels", finished: false, skippedLast: false }
  );
  assert.deepEqual(
    resolveNextStep("dispatch_agent", [
      { id: "import_project", done: true },
      { id: "configure_channels", done: true },
      { id: "seed_tree_import", done: true },
      { id: "dispatch_agent", done: false },
    ], { skip: true }),
    { nextStep: "dispatch_agent", finished: false, skippedLast: true }
  );

  // 自动弹出门禁：新用户放行；双模式选择中/老用户/已跳过/已完成/本会话已暂收一律零打扰
  const fresh = makeOnboardingPayload({ status: "pending", shouldAutoOpen: true, isLegacyUser: false });
  assert.equal(shouldAutoLaunchTour(fresh), true);
  assert.equal(shouldAutoLaunchTour(fresh, { isProfileModalOpen: true }), false);
  assert.equal(shouldAutoLaunchTour(fresh, { sessionDismissed: true }), false);
  assert.equal(shouldAutoLaunchTour(makeOnboardingPayload({ isLegacyUser: true, shouldAutoOpen: true })), false);
  assert.equal(shouldAutoLaunchTour(makeOnboardingPayload({ status: "skipped", shouldAutoOpen: false })), false);
  assert.equal(shouldAutoLaunchTour(makeOnboardingPayload({ status: "completed", shouldAutoOpen: false })), false);
  assert.equal(shouldAutoLaunchTour(makeOnboardingPayload({ status: "in_progress", shouldAutoOpen: true })), true);

  // 非阻塞聚光灯包围盒与零尺寸隐藏降级
  assert.equal(computeSpotlightRect(null), null);
  assert.equal(computeSpotlightRect({ left: 10, top: 10, right: 10, bottom: 10, width: 0, height: 0 }), null);
  assert.deepEqual(
    computeSpotlightRect({ left: 100, top: 40, right: 180, bottom: 72, width: 80, height: 32 }, { width: 1280, height: 800 }, 6),
    { left: 94, top: 34, width: 92, height: 44 }
  );

  // 浮卡默认锚定右下角；当聚光灯落在右下角（如智能助手指令窗）时自动避让到不重叠象限
  const topLeftSpot = { left: 20, top: 10, width: 160, height: 32 };
  const pDefault = computeCardPosition(topLeftSpot, { width: 376, height: 270 }, { width: 1280, height: 800 });
  assert.equal(pDefault.left, 1280 - 376 - 16);
  const bottomRightSpot = { left: 960, top: 520, width: 300, height: 240 };
  const pAvoid = computeCardPosition(bottomRightSpot, { width: 376, height: 270 }, { width: 1280, height: 800 });
  assert.ok(pAvoid.left + 376 <= bottomRightSpot.left || pAvoid.top + 270 <= bottomRightSpot.top, "浮卡应避让右下角聚光灯目标");
});

test("T96 运行时交互：T28 双模式自然衔接、聚光灯高亮、上下步/跳过/完成与恢复机制", async () => {
  const apiCalls = [];
  const statuses = [];
  const ensured = [];
  let profileModalOpen = true;
  let serverPayload = makeOnboardingPayload({ status: "pending", shouldAutoOpen: true, isLegacyUser: false });

  const env = makeTourEnv({
    targetRects: {
      "#btn-add-project": { left: 210, top: 10, right: 238, bottom: 38, width: 28, height: 28 },
      "#panel-launcher": { left: 280, top: 54, right: 920, bottom: 106, width: 640, height: 52 },
      // 第 3 步不提供可见目标，验证折叠降级提示
      "#task-tree-box": { left: 12, top: 110, right: 260, bottom: 420, width: 248, height: 310 },
    },
  });

  const tour = createOnboardingTour({
    doc: env.doc,
    win: env.win,
    getProjectId: () => "prj_demo",
    isProfileModalOpen: () => profileModalOpen,
    setStatus: (msg) => statuses.push(msg),
    onEnsureTarget: (stepId) => ensured.push(stepId),
    api: async (method, url, body) => {
      apiCalls.push({ method, url, body });
      if (method === "POST" && url === "/api/ui/layout" && body?.onboardingTour) {
        const patch = body.onboardingTour;
        const nextStatus = patch.status || serverPayload.tour.status;
        const nextStep = patch.reset ? "import_project" : (patch.currentStep || serverPayload.tour.currentStep);
        serverPayload = makeOnboardingPayload({
          status: nextStatus,
          currentStep: nextStep,
          doneIds: nextStep === "configure_channels" ? ["import_project"] : [],
          shouldAutoOpen: nextStatus === "in_progress",
        });
        return { ok: true, onboarding: serverPayload };
      }
      return { ok: true, onboarding: serverPayload };
    },
  });

  // 1. T28 双模式弹窗打开时，syncFromServer 不得抢弹
  assert.equal(tour.syncFromServer(serverPayload), false);
  assert.equal(tour.isOpen(), false);
  assert.equal(env.card.hidden, true);
  assert.equal(apiCalls.length, 0);

  // 2. 用户完成 T28 双模式选择后，自然衔接弹出第 1 步并点亮目标聚光灯
  profileModalOpen = false;
  assert.equal(tour.syncFromServer(serverPayload, { afterProfilePick: true }), true);
  assert.equal(tour.isOpen(), true);
  assert.equal(env.card.hidden, false);
  assert.equal(env.spot.hidden, false);
  assert.equal(env.spot.style.left, "204px");
  assert.equal(env.byIdMap["ps-onboard-prev"].disabled, true);
  assert.match(env.byIdMap["ps-onboard-title"].textContent, /导入首个本机工程/);
  assert.equal(ensured[0], "import_project");
  await Promise.resolve();
  assert.equal(apiCalls.at(-1).url, "/api/ui/layout");
  assert.equal(apiCalls.at(-1).body.onboardingTour.status, "in_progress");

  // 3. 点击「下一步」进入第 2 步，步骤 1 实况已达成标记同步刷新
  await tour.next();
  assert.equal(tour.getState().currentStep, "configure_channels");
  assert.equal(env.byIdMap["ps-onboard-prev"].disabled, false);
  assert.equal(env.stepBtns[0].classList.contains("is-done"), true);
  assert.equal(env.stepBtns[1].getAttribute("aria-selected"), "true");
  assert.equal(env.spot.hidden, false);

  // 4. 点击「跳过本步」进入第 3 步（目标折叠无矩形时自动隐藏聚光灯并给出友好提示）
  await tour.skipStep();
  assert.equal(tour.getState().currentStep, "seed_tree_import");
  assert.equal(env.spot.hidden, true);
  assert.equal(env.byIdMap["ps-onboard-miss"].hidden, false);

  // 5. 「上一步」回到第 2 步，再直接跳转第 4 步并确认主按钮变为「完成引导」
  await tour.prev();
  assert.equal(tour.getState().currentStep, "configure_channels");
  await tour.goToStep("dispatch_agent");
  assert.equal(env.byIdMap["ps-onboard-next"].textContent, "完成引导");
  assert.equal(env.spot.hidden, false);

  // 6. 暂收（Esc / ✕）：隐藏浮层、恢复原焦点，且同会话后续 SSE 推送不再反复打扰；resume() 可随时恢复
  tour.dismiss();
  assert.equal(tour.isOpen(), false);
  assert.equal(env.card.hidden, true);
  assert.equal(env.spot.hidden, true);
  assert.equal(env.triggerEl.focusCount, 1);
  assert.equal(tour.syncFromServer(serverPayload), false);

  await tour.resume();
  assert.equal(tour.isOpen(), true);
  assert.equal(tour.getState().currentStep, "dispatch_agent");

  // 7. 「跳过全部引导」持久化 status=skipped；restart() 可彻底重置并从第 1 步重开
  await tour.skipAll();
  assert.equal(tour.isOpen(), false);
  assert.equal(apiCalls.at(-1).body.onboardingTour.status, "skipped");
  assert.equal(tour.syncFromServer(serverPayload), false);

  await tour.restart();
  assert.equal(tour.isOpen(), true);
  assert.equal(tour.getState().currentStep, "import_project");
  assert.equal(apiCalls.at(-1).body.onboardingTour.reset, true);
  assert.equal(apiCalls.at(-1).body.onboardingTour.status, "in_progress");

  // 8. 远端 SSE 同步 completed 时自动静默收起
  tour.syncTourState({ status: "completed", currentStep: "dispatch_agent" });
  assert.equal(tour.isOpen(), false);
  assert.equal(env.card.hidden, true);
});

test("T96 老用户或已跳过用户零打扰：不打开浮层、不绑定视口监听、不发起写入请求", () => {
  const apiCalls = [];
  const env = makeTourEnv();
  const tour = createOnboardingTour({
    doc: env.doc,
    win: env.win,
    api: async (...args) => { apiCalls.push(args); return { ok: true }; },
  });

  const legacy = makeOnboardingPayload({ status: "pending", shouldAutoOpen: false, isLegacyUser: true });
  const skipped = makeOnboardingPayload({ status: "skipped", shouldAutoOpen: false, isLegacyUser: false });

  assert.equal(tour.syncFromServer(legacy), false);
  assert.equal(tour.syncFromServer(skipped), false);
  assert.equal(tour.isOpen(), false);
  assert.equal(env.card.hidden, true);
  assert.equal(apiCalls.length, 0);
  assert.equal((env.winListeners.get("resize") || []).length, 0);
});

test("T96 静态契约：HTML/CSS 非阻塞聚光灯与降动效兼容、main.js 极薄按需挂载与 Escape 优先级", () => {
  const html = read("web/console.html");
  const css = read("web/console/onboarding-tour.css");
  const main = read("web/console/main.js");

  // HTML 接入样式表与语义向导浮层壳
  assert.match(html, /<link\s+rel="stylesheet"\s+href="\/web\/console\/onboarding-tour\.css">/);
  for (const id of [
    "ps-onboard-spotlight",
    "ps-onboard-card",
    "ps-onboard-title",
    "ps-onboard-prev",
    "ps-onboard-skip-step",
    "ps-onboard-next",
    "ps-onboard-skip-all",
    "ps-onboard-close",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `console.html 缺少引导壳元素 #${id}`);
  }
  assert.match(html, /id="ps-onboard-card"[^>]*role="dialog"[^>]*aria-modal="false"/);
  for (const stepId of ["import_project", "configure_channels", "seed_tree_import", "dispatch_agent"]) {
    assert.ok(html.includes(`data-onboard-step="${stepId}"`), `console.html 缺少步骤按钮 ${stepId}`);
  }

  // CSS：严格非阻塞聚光灯、低于 .modal-bg (z-index:60)、兼容 prefers-reduced-motion 且无旧主题色
  assert.match(css, /\.ps-onboard-spotlight\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(css, /\.ps-onboard-spotlight\s*\{[^}]*z-index:\s*54;/s);
  assert.match(css, /\.ps-onboard-card\s*\{[^}]*z-index:\s*56;/s);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*animation:\s*none\s*!important;[\s\S]*transition:\s*none\s*!important;/);
  assert.doesNotMatch(css, /TERRAFIN_THEMES|data-theme-pick|ps-terrafin-theme/);

  // main.js：极薄按需挂载、T28 衔接与严格 Escape 优先级顺序
  assert.match(main, /import\("\/web\/console\/onboarding-tour\.js"\)/);
  assert.match(main, /afterProfilePick:\s*true/);
  assert.match(main, /d\.onboarding[\s\S]{0,80}onboardingTour\?\.syncFromServer\(d\.onboarding\)/);
  assert.match(main, /data\?\.onboardingTour[\s\S]{0,60}onboardingTour\?\.syncTourState\(data\.onboardingTour\)/);

  const memberIdx = main.indexOf('if (e.key === "Escape" && modal?.classList.contains("open"))');
  const previewIdx = main.indexOf('if (e.key === "Escape" && appearancePreview?.isOpen())');
  const memIdx = main.indexOf('if (e.key === "Escape" && secMemoryController?.isOpen())');
  const inspIdx = main.indexOf('if (e.key === "Escape" && inspirationController?.isOpen())');
  const ledgerIdx = main.indexOf('if (e.key === "Escape" && ledgerController?.isOpen())');
  const settingsIdx = main.indexOf('if (e.key === "Escape" && settingsModal?.classList.contains("open"))');
  const onboardIdx = main.indexOf('if (e.key === "Escape" && onboardingTour?.isOpen())');

  assert.ok(
    memberIdx >= 0 &&
    previewIdx > memberIdx &&
    memIdx > previewIdx &&
    inspIdx > memIdx &&
    ledgerIdx > inspIdx &&
    settingsIdx > ledgerIdx &&
    onboardIdx > settingsIdx,
    "Escape 优先级必须严守：客户端 → 外观预览 → 记忆抽屉 → 灵感窗 → 独立账本 → 设置窗口 → 新手引导浮卡"
  );
});

test("T97 纯函数：通道实况汇总与本机客户端扫描（优先 /api/clients/discover，无缝降级 ai-tools）", async () => {
  // 1. 优先读取服务端 live.configuredChannels
  assert.deepEqual(
    summarizeChannelLive({
      live: { configuredChannels: { gui: 2, cli: 1, api: 3 }, handshakedCount: 4 },
    }),
    { gui: 2, cli: 1, api: 3, total: 6, handshaked: 4 }
  );

  // 2. 服务端字段缺失时回退成员列表，忽略禁用/隐藏卡片/MCP
  assert.deepEqual(
    summarizeChannelLive(null, [
      { id: "m1", kind: "gui", handshake: { ok: true } },
      { id: "m2", kind: "cli", handshake: { ok: false } },
      { id: "m3", kind: "api", handshake: { ok: true } },
      { id: "m4", kind: "gui", enabled: false, handshake: { ok: true } },
      { id: "m5", kind: "cli", hiddenCard: true, handshake: { ok: true } },
      { id: "m6", kind: "mcp", handshake: { ok: true } },
    ]),
    { gui: 1, cli: 1, api: 1, total: 3, handshaked: 2 }
  );

  // 3. 扫描本机客户端：优先走 GET /api/clients/discover，并自动过滤未安装项
  const primaryCalls = [];
  const resPrimary = await discoverLocalClients(async (method, url) => {
    primaryCalls.push([method, url]);
    return {
      ok: true,
      detectedCount: 2,
      clients: [
        { id: "gemini-gui", name: "Gemini", kind: "gui", installed: true },
        { id: "claude-cli", name: "Claude", kind: "cli", installed: true },
        { id: "missing-cli", name: "Missing", kind: "cli", installed: false },
      ],
    };
  });
  assert.deepEqual(primaryCalls, [["GET", "/api/clients/discover"]]);
  assert.equal(resPrimary.ok, true);
  assert.equal(resPrimary.source, "clients_discover");
  assert.equal(resPrimary.clients.length, 2);

  // 4. 若 /api/clients/discover 不可用，无缝降级 POST /api/ai-tools/call
  const fallbackCalls = [];
  const resFallback = await discoverLocalClients(async (method, url, body) => {
    fallbackCalls.push({ method, url, body });
    if (url === "/api/clients/discover") throw new Error("HTTP 404");
    return {
      ok: true,
      result: {
        detectedCount: 1,
        clients: [{ id: "codex-cli", name: "Codex", kind: "cli", cliCommand: "codex", installed: true }],
      },
    };
  });
  assert.equal(fallbackCalls.length, 2);
  assert.equal(fallbackCalls[1].url, "/api/ai-tools/call");
  assert.equal(fallbackCalls[1].body.tool, "discover_local_clients");
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.source, "ai_tools");
  assert.equal(resFallback.clients[0].name, "Codex");

  // 5. 全部失败或缺少 api 时安全降级不抛异常
  const resErr = await discoverLocalClients(async () => { throw new Error("network_down"); });
  assert.equal(resErr.ok, false);
  assert.deepEqual(resErr.clients, []);
  assert.match(resErr.error, /network_down/);
  assert.equal((await discoverLocalClients(null)).ok, false);
});

test("T97 第 1 步联动：高亮工程选择器与＋按钮、一键导入目录、切换已有工程并自动点亮达成态", async () => {
  const env = makeRichTourEnv({
    targetRects: {
      ".project-picker": { left: 48, top: 8, right: 240, bottom: 38, width: 192, height: 30 },
    },
  });

  let projects = [];
  let currentProjectId = "";
  let step1Done = false;
  const picked = [];
  const selected = [];
  const statuses = [];

  const makePayload = () => ({
    ...makeOnboardingPayload({
      status: "in_progress",
      currentStep: "import_project",
      doneIds: step1Done ? ["import_project"] : [],
      shouldAutoOpen: true,
    }),
    projectId: currentProjectId,
    live: { projectCount: projects.length, configuredChannels: { gui: 0, cli: 0, api: 0 }, handshakedCount: 0 },
  });

  const tour = createOnboardingTour({
    doc: env.doc,
    win: env.win,
    getProjectId: () => currentProjectId,
    getProjects: () => projects,
    setStatus: (m) => statuses.push(m),
    onPickProject: (p) => { picked.push(p); },
    onSelectProject: async (id) => {
      selected.push(id);
      currentProjectId = id;
      step1Done = true;
    },
    api: async (method, url) => {
      if (method === "GET" && url.startsWith("/api/onboarding/status")) return { ok: true, onboarding: makePayload() };
      return { ok: true, onboarding: makePayload() };
    },
  });

  tour.syncFromServer(makePayload());
  assert.equal(tour.isOpen(), true);
  // 聚光灯命中顶栏 .project-picker
  assert.equal(env.spot.hidden, false);
  assert.equal(env.spot.style.left, "42px");

  // 尚未登记工程时展示「＋ 选择本地目录导入」，点击触发 onPickProject
  const pickBtn = env.findInPanel((n) => n.dataset?.onboardPickProject === "1")[0];
  assert.ok(pickBtn, "第 1 步应渲染一键目录导入按钮");
  assert.match(pickBtn.textContent, /选择本地目录导入/);
  pickBtn.click();
  assert.equal(picked.length, 1);

  // 模拟用户登记了两个本机工程后触发 project.changed，自动点亮达成态并出现切换下拉框
  projects = [
    { id: "prj_a", name: "Alpha", rootPath: "/tmp/alpha" },
    { id: "prj_b", name: "Beta", rootPath: "/tmp/beta" },
  ];
  currentProjectId = "prj_a";
  step1Done = true;
  await tour.notifyEvent("project.changed");

  assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
  assert.equal(env.byIdMap["ps-onboard-state"].classList.contains("is-done"), true);
  assert.equal(env.stepBtns[0].classList.contains("is-done"), true);
  const fb = env.findInPanel((n) => n.dataset?.onboardFeedback === "1")[0];
  assert.ok(fb && fb.textContent.includes("已自动达成"), "第 1 步达成后应展示自动点亮反馈");
  assert.ok(statuses.some((s) => s.includes("导入首个本机工程") && s.includes("达成")));

  // 切换已有工程下拉框联动 onSelectProject
  const sel = env.findInPanel((n) => n.dataset?.onboardProjectSelect === "1")[0];
  assert.ok(sel, "存在已登记工程时应渲染快捷切换下拉框");
  assert.equal(sel.children.length, 2);
  sel.value = "prj_b";
  sel.trigger("change");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(selected, ["prj_b"]);
  assert.equal(currentProjectId, "prj_b");
});

test("T97 第 2 步联动：扫描客户端、GUI/CLI/API 预选弹窗、复制配置词、真实握手与事件实时回填", async () => {
  const env = makeRichTourEnv({
    targetRects: {
      "#panel-launcher": { left: 280, top: 54, right: 920, bottom: 106, width: 640, height: 52 },
    },
  });
  env.win.location = { origin: "http://127.0.0.1:7899" };

  let members = [];
  let step2Done = false;
  const presetCalls = [];
  const copied = [];
  let handshakeCalls = 0;

  const makePayload = () => {
    const ch = summarizeChannelLive(null, members);
    return {
      ...makeOnboardingPayload({
        status: "in_progress",
        currentStep: "configure_channels",
        doneIds: step2Done ? ["import_project", "configure_channels"] : ["import_project"],
        shouldAutoOpen: true,
      }),
      live: {
        projectCount: 1,
        configuredChannels: { gui: ch.gui, cli: ch.cli, api: ch.api },
        handshakedCount: ch.handshaked,
      },
    };
  };

  const tour = createOnboardingTour({
    doc: env.doc,
    win: env.win,
    clipboard: { writeText: async (text) => { copied.push(text); } },
    getProjectId: () => "prj_demo",
    getMembers: () => members,
    onOpenMemberPreset: (kind, preset) => { presetCalls.push({ kind, preset }); },
    onRunHandshake: async () => {
      handshakeCalls += 1;
      members = members.map((m) => ({ ...m, handshake: { ok: true, status: "connected", latencyMs: 18 } }));
      return { ok: true, results: members.map((m) => ({ id: m.id, ok: true })) };
    },
    api: async (method, url) => {
      if (method === "GET" && url === "/api/clients/discover") {
        return {
          ok: true,
          detectedCount: 2,
          clients: [
            { id: "gemini", name: "Gemini", kind: "gui", brand: "gemini", launchTarget: "Antigravity", installed: true },
            { id: "codex", name: "Codex", kind: "cli", brand: "chatgpt", cliCommand: "codex", installed: true },
          ],
        };
      }
      return { ok: true, onboarding: makePayload() };
    },
  });

  await tour.open({ step: "configure_channels" });

  // 1. 按 GUI / CLI / API 快捷按钮预选唤起成员编辑弹窗
  for (const kind of ["gui", "cli", "api"]) {
    const btn = env.findInPanel((n) => n.dataset?.onboardAddKind === kind)[0];
    assert.ok(btn, `缺少 ${kind} 快捷预选按钮`);
    btn.click();
  }
  assert.deepEqual(presetCalls.map((c) => c.kind), ["gui", "cli", "api"]);

  // 2. 一键扫描本机客户端并展示「一键填入」列表
  const scanBtn = env.findInPanel((n) => n.dataset?.onboardDiscover === "1")[0];
  assert.ok(scanBtn);
  scanBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  const fillBtns = env.findInPanel((n) => Boolean(n.dataset?.onboardFillClient));
  assert.equal(fillBtns.length, 2, "扫描到 2 个未配置客户端时应展示 2 个一键填入按钮");
  fillBtns[0].click();
  assert.equal(presetCalls.at(-1).kind, "gui");
  assert.equal(presetCalls.at(-1).preset.name, "Gemini");

  // 3. 一键复制外部 AI 自配置引导词
  const copyBtn = env.findInPanel((n) => n.dataset?.onboardCopyPrompt === "1")[0];
  assert.ok(copyBtn);
  copyBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(copied.length, 1);
  assert.match(copied[0], /\/api\/ai-tools\/manifest/);

  // 4. 模拟成员保存触发 member.changed：实时刷新芯片计数、已接入徽标并自动点亮第 2 步完成态
  members = [{ id: "m_gemini", name: "Gemini", kind: "gui", launchTarget: "Antigravity", handshake: { ok: false } }];
  step2Done = true;
  await tour.notifyEvent("member.changed");
  assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
  assert.equal(env.stepBtns[1].classList.contains("is-done"), true);
  assert.equal(env.findInPanel((n) => Boolean(n.dataset?.onboardFillClient)).length, 1, "已接入客户端应切换为「已接入」而非继续显示一键填入");
  assert.ok(env.findInPanel((n) => n.textContent === "已接入").length >= 1);

  // 5. 真实握手校验按钮联动，刷新连通状态并展示反馈
  const hsBtn = env.findInPanel((n) => n.dataset?.onboardHandshake === "1")[0];
  assert.ok(hsBtn);
  hsBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(handshakeCalls, 1);
  const hsFb = env.findInPanel((n) => n.dataset?.onboardFeedback === "1")[0];
  assert.ok(hsFb && /握手完成：1\/1/.test(hsFb.textContent));
  assert.ok(env.findInPanel((n) => n.textContent === "已握手 1").length >= 1);

  // 6. member.handshake SSE 事件触发刷新不报错
  await tour.notifyEvent("member.handshake");
  assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
});

test("T97 静态契约：main.js 接线目录导入/成员预选/握手/SSE 实时事件与 CSS 面板样式", () => {
  const main = read("web/console/main.js");
  const css = read("web/console/onboarding-tour.css");

  assert.match(main, /onPickProject:\s*\(p\)\s*=>\s*\(p\s*\?\s*registerPickedFolder\(p\)\s*:\s*byId\("btn-add-project"\)\?\.click\(\)\)/);
  assert.match(main, /onSelectProject:\s*\(id\)\s*=>\s*refreshProjects\(id\)/);
  assert.match(main, /onOpenMemberPreset\(kind,\s*preset\)\s*\{[\s\S]*openMemberModal\(null\)[\s\S]*byId\("f-kind"\)[\s\S]*dispatchEvent\(new Event\("change"\)\)/);
  assert.match(main, /onRunHandshake:[\s\S]*\/api\/diagnostics\/handshake[\s\S]*refreshMembers\(\)/);
  assert.match(main, /onboardingTour\?\.notifyEvent\("project\.changed"\)/);
  assert.match(main, /\["member\.changed",\s*"member\.deleted",\s*"member\.handshake"\]\.forEach\([\s\S]*onboardingTour\?\.notifyEvent\(n\)/);

  for (const cls of [
    ".ps-onboard-panel",
    ".ps-onboard-chip",
    ".ps-onboard-btn-row",
    ".ps-onboard-select",
    ".ps-onboard-discover-list",
    ".ps-onboard-feedback",
  ]) {
    assert.ok(css.includes(cls), `onboarding-tour.css 缺少样式 ${cls}`);
  }
  assert.doesNotMatch(css, /TERRAFIN_THEMES|data-theme-pick|ps-terrafin-theme/);
});

test("T98 纯函数：HTML 协议提示词构造、第 3–4 步实况汇总与派工引导候选节点选择", () => {
  const prompt = buildSeedTreePrompt({
    project: { id: "p1", name: "DemoApp", rootPath: "/tmp/demo" },
    seedTask: { id: "tsk_seed", title: "首个规划种子任务", contract: { goal: "拆解阶段与验收标准" } },
    memberName: "Gemini",
    treeHtml: { relPath: "demo-tree.html" },
  });
  assert.ok(prompt.startsWith("@Gemini "));
  assert.match(prompt, /DemoApp/);
  assert.match(prompt, /demo-tree\.html/);
  assert.match(prompt, /首个规划种子任务/);
  assert.match(prompt, /<script type="application\/json" id="projectshow-tree">/);

  // 服务端 live 优先
  assert.deepEqual(
    summarizeSeedAndDispatchLive({
      live: { taskCount: 5, hasSeedTask: true, hasTreeHtml: true, assignedTaskCount: 2, dispatchedTaskCount: 1 },
    }),
    { taskCount: 5, hasSeedTask: true, hasTreeHtml: true, assignedCount: 2, dispatchedCount: 1 }
  );

  // 本地回退汇总
  assert.deepEqual(
    summarizeSeedAndDispatchLive(null, {
      tasks: [
        { id: "p1", status: "draft" },
        { id: "t1", parentId: "p1", status: "ready", assignee: "m1" },
        { id: "t2", parentId: "p1", status: "running", assignee: "m1", activeRunId: "run_1" },
      ],
      treeHtml: { path: "/tmp/demo/project-tree.html", exists: true },
    }),
    { taskCount: 3, hasSeedTask: true, hasTreeHtml: true, assignedCount: 2, dispatchedCount: 1 }
  );

  // 派工候选优先选中未完成节点，其次首个未完成叶子节点，跳过父阶段与已完成/已取消节点
  const tasks = [
    { id: "phase_1", parentId: null, status: "draft" },
    { id: "leaf_done", parentId: "phase_1", status: "done" },
    { id: "leaf_open", parentId: "phase_1", status: "draft" },
    { id: "leaf_other", parentId: "phase_1", status: "ready" },
  ];
  assert.equal(pickDispatchGuideTask(tasks, "")?.id, "leaf_open");
  assert.equal(pickDispatchGuideTask(tasks, "leaf_other")?.id, "leaf_other");
  assert.equal(pickDispatchGuideTask(tasks, "leaf_done")?.id, "leaf_open");
  assert.equal(pickDispatchGuideTask([], ""), null);
});

test("T98 第 3 步联动：一键建种子节点、HTML 协议提示词填入/复制、导入高亮与刷新达成", async () => {
  const env = makeRichTourEnv({
    targetRects: {
      "#panel-left-foot": { left: 10, top: 680, right: 260, bottom: 760, width: 250, height: 80 },
      "#btn-import-tree-html": { left: 18, top: 710, right: 120, bottom: 740, width: 102, height: 30 },
    },
  });

  let tasks = [];
  let treeHtml = null;
  let step3Done = false;
  const createdPayloads = [];
  const filledPrompts = [];
  const copiedPrompts = [];
  let previewCalls = 0;
  let importCalls = 0;
  let refreshCalls = 0;

  const makePayload = () => ({
    ...makeOnboardingPayload({
      status: "in_progress",
      currentStep: "seed_tree_import",
      doneIds: step3Done ? ["import_project", "configure_channels", "seed_tree_import"] : ["import_project", "configure_channels"],
      shouldAutoOpen: true,
    }),
    projectId: "prj_demo",
    live: {
      projectCount: 1,
      taskCount: tasks.length,
      hasSeedTask: tasks.length > 0,
      hasTreeHtml: Boolean(treeHtml?.path),
      assignedTaskCount: 0,
      dispatchedTaskCount: 0,
    },
  });

  const tour = createOnboardingTour({
    doc: env.doc,
    win: env.win,
    clipboard: { writeText: async (t) => { copiedPrompts.push(t); } },
    getProjectId: () => "prj_demo",
    getProjects: () => [{ id: "prj_demo", name: "DemoApp", rootPath: "/tmp/demo" }],
    getMembers: () => [{ id: "m_gem", name: "Gemini", kind: "gui", enabled: true }],
    getTasks: () => tasks,
    getTreeHtml: () => treeHtml,
    onCreateSeedTask: async (payload) => {
      createdPayloads.push(payload);
      const task = { id: "tsk_seed_1", ...payload };
      tasks = [task];
      return { ok: true, task };
    },
    onFillChatPrompt: (text) => { filledPrompts.push(text); },
    onPreviewTreeHtml: () => { previewCalls += 1; },
    onImportTreeHtml: () => { importCalls += 1; },
    onRefreshTreeHtml: async () => {
      refreshCalls += 1;
      treeHtml = { path: "/tmp/demo/project-tree.html", relPath: "project-tree.html", exists: true };
      step3Done = true;
      return { ok: true, refreshed: true, taskCount: 3 };
    },
    api: async () => ({ ok: true, onboarding: makePayload() }),
  });

  await tour.open({ step: "seed_tree_import" });
  // 初始高亮左下工程树操作区
  assert.equal(env.spot.hidden, false);
  assert.equal(env.spot.style.left, "4px");

  // 1. 一键创建首个规划种子节点后，聚光灯自动切至「导入 HTML」按钮
  const seedBtn = env.findInPanel((n) => n.dataset?.onboardCreateSeed === "1")[0];
  assert.ok(seedBtn);
  seedBtn.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0].status, "draft");
  assert.equal(env.spot.style.left, "12px", "创建种子节点后聚光灯应优先高亮 #btn-import-tree-html");

  // 2. 一键填入多 AI 对话窗（仅填充不自动发送）与复制外部模型提示词
  env.findInPanel((n) => n.dataset?.onboardFillTreePrompt === "1")[0].click();
  assert.equal(filledPrompts.length, 1);
  assert.match(filledPrompts[0], /@Gemini/);
  assert.match(filledPrompts[0], /<script type="application\/json" id="projectshow-tree">/);

  env.findInPanel((n) => n.dataset?.onboardCopyTreePrompt === "1")[0].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(copiedPrompts.length, 1);
  assert.match(copiedPrompts[0], /projectshow-tree/);

  // 3. 预览 HTML / 导入 HTML 按钮联动
  env.findInPanel((n) => n.dataset?.onboardPreviewTree === "1")[0].click();
  env.findInPanel((n) => n.dataset?.onboardImportTree === "1")[0].click();
  assert.equal(previewCalls, 1);
  assert.equal(importCalls, 1);

  // 4. 检测刷新后自动点亮第 3 步达成态
  env.findInPanel((n) => n.dataset?.onboardRefreshTree === "1")[0].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(refreshCalls, 1);
  assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
  assert.equal(env.stepBtns[2].classList.contains("is-done"), true);
});

test("T98 第 4 步联动与 P3.3 门禁：高亮左栏节点、仅绑定不自派、展开中栏手动派工并监听达成", async () => {
  const env = makeRichTourEnv({
    targetRects: {
      '.task-row[data-task-id="tsk_leaf_1"]': { left: 16, top: 180, right: 256, bottom: 212, width: 240, height: 32 },
      "#worker-board .detail-card": { left: 310, top: 140, right: 860, bottom: 520, width: 550, height: 380 },
    },
  });

  let tasks = [
    { id: "phase_1", parentId: null, title: "阶段 1", status: "draft" },
    { id: "tsk_leaf_1", parentId: "phase_1", title: "实现引导闭环", status: "draft", assignee: "" },
  ];
  let detailTaskId = "";
  let dispatched = false;
  const boundCalls = [];
  const openedDetails = [];
  const apiUrls = [];

  const makePayload = () => ({
    ...makeOnboardingPayload({
      status: "in_progress",
      currentStep: "dispatch_agent",
      doneIds: dispatched ? ["import_project", "configure_channels", "seed_tree_import", "dispatch_agent"] : ["import_project", "configure_channels", "seed_tree_import"],
      shouldAutoOpen: true,
    }),
    projectId: "prj_demo",
    live: {
      projectCount: 1,
      taskCount: tasks.length,
      hasSeedTask: true,
      hasTreeHtml: true,
      assignedTaskCount: tasks.filter((t) => t.assignee).length,
      dispatchedTaskCount: dispatched ? 1 : 0,
    },
  });

  const tour = createOnboardingTour({
    doc: env.doc,
    win: env.win,
    getProjectId: () => "prj_demo",
    getTasks: () => tasks,
    getDetailTaskId: () => detailTaskId,
    getMembers: () => [
      { id: "m_gem", name: "Gemini", kind: "gui", enabled: true },
      { id: "m_cli", name: "Codex", kind: "cli", enabled: true },
      { id: "m_mcp", name: "LocalMCP", kind: "mcp", enabled: true },
    ],
    onBindTaskAgent: async (taskId, memberId) => {
      boundCalls.push({ taskId, memberId });
      tasks = tasks.map((t) => (t.id === taskId ? { ...t, assignee: memberId } : t));
      return { ok: true };
    },
    onOpenTaskDetails: (taskId) => {
      openedDetails.push(taskId);
      detailTaskId = taskId;
    },
    api: async (method, url) => {
      apiUrls.push(`${method} ${url}`);
      return { ok: true, onboarding: makePayload() };
    },
  });

  await tour.open({ step: "dispatch_agent" });
  // 1. 聚光灯优先高亮左栏待派工叶子任务行
  assert.equal(env.spot.hidden, false);
  assert.equal(env.spot.style.left, "10px");

  // 2. Agent 下拉框仅列可用执行通道（排除 MCP），绑定仅赋 assignee 绝不自动派工
  const agentSel = env.findInPanel((n) => n.dataset?.onboardAgentSelect === "1")[0];
  assert.ok(agentSel);
  assert.equal(agentSel.children.length, 2);
  agentSel.value = "m_cli";
  env.findInPanel((n) => n.dataset?.onboardBindAgent === "1")[0].click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(boundCalls, [{ taskId: "tsk_leaf_1", memberId: "m_cli" }]);
  assert.equal(dispatched, false, "绑定 Agent 绝不能绕过人工确认自动派工");
  assert.ok(!apiUrls.some((u) => /assign-and-dispatch|\/merge|\/approve/.test(u)));

  // 3. 点击「展开至中栏详情卡」后展开中栏详情卡并将聚光灯平滑切至中栏 .detail-card
  env.findInPanel((n) => n.dataset?.onboardOpenDetails === "1")[0].click();
  assert.deepEqual(openedDetails, ["tsk_leaf_1"]);
  assert.equal(env.spot.style.left, "304px", "展开中栏详情卡后聚光灯应切换至中栏 .detail-card");

  // 4. 用户在中栏手动点击「分配并派工」后，SSE task.dispatched 自动点亮第 4 步完成态
  dispatched = true;
  tasks = tasks.map((t) => (t.id === "tsk_leaf_1" ? { ...t, status: "running", activeRunId: "run_1" } : t));
  await tour.notifyEvent("task.dispatched");
  assert.equal(env.byIdMap["ps-onboard-state"].textContent, "✓ 已达成");
  assert.equal(env.stepBtns[3].classList.contains("is-done"), true);
  const fb = env.findInPanel((n) => n.dataset?.onboardFeedback === "1")[0];
  assert.ok(fb && fb.textContent.includes("完成引导"));
});

test("T98 静态契约与 P3.3 隔离：main.js 完整接线第 3–4 步且 onboarding-tour.js 严禁审批/自派旁路", () => {
  const main = read("web/console/main.js");
  const tourSrc = read("web/console/onboarding-tour.js");
  const css = read("web/console/onboarding-tour.css");

  assert.match(main, /onCreateSeedTask:/);
  assert.match(main, /onFillChatPrompt:/);
  assert.match(main, /onPreviewTreeHtml:\s*\(\)\s*=>\s*previewBoundOrPickedHtml\(\)/);
  assert.match(main, /onImportTreeHtml:\s*\(\)\s*=>\s*openSystemHtmlPicker\("import"\)/);
  assert.match(main, /onRefreshTreeHtml:\s*\(\)\s*=>\s*refreshBoundTaskTree\(/);
  assert.match(main, /onBindTaskAgent:[\s\S]{0,80}"\/assign"/);
  assert.match(main, /onOpenTaskDetails:[\s\S]{0,120}showTaskDetails\(/);
  assert.match(main, /onboardingTour\?\.notifyEvent\("project\.tree_refreshed"\)/);
  assert.match(main, /\["task\.assigned","task\.dispatched"\]\.forEach\([\s\S]{0,80}onboardingTour\?\.notifyEvent\(n\)/);

  // P3.3 与人工确认门禁硬校验：引导浮卡严禁包含自动派工或直接合入/审批调用
  assert.doesNotMatch(tourSrc, /assign-and-dispatch|\/merge\b|\/approve\b/);
  assert.ok(css.includes(".ps-onboard-subhint"));
  assert.ok(css.includes(".ps-onboard-inline-row"));
});
