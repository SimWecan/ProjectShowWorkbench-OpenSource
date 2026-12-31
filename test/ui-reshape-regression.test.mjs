import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  consoleIssues,
  consoleSizes,
  secretIssues,
  uiStyleIssues,
} from "../scripts/ci-check.mjs";
import {
  buildSubtreeQueuePlan,
  computeSubtreeLeafStats,
} from "../web/console/subtree-plan.js";
import {
  buildChevronElement,
  bulkCollapsedIds,
  computeTreeMotionDuration,
  deriveTaskPill,
} from "../web/console/tree-collapse.js";
import {
  clampFloatingRect,
  computeFloatingRect,
  findNextTreeRowIndex,
  positionAnchoredPopover,
} from "../web/console/ui-polish.js";
import {
  guiSlots,
  mountDispatchPipeline,
  moveStep,
} from "../web/console/dispatch-pipeline.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function collectWebSources() {
  const sources = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:html|css|mjs|js)$/.test(entry.name)) {
        sources.set(path.relative(ROOT, full).replaceAll(path.sep, "/"), fs.readFileSync(full, "utf8"));
      }
    }
  };
  walk(path.join(ROOT, "web"));
  return sources;
}

test("T108 反 AI 味静态门禁：全量 web/console/*.css 零告警，且能准确拦截各类回归违例", () => {
  const web = collectWebSources();
  assert.deepEqual(consoleIssues(web), [], "控制台 DOM ID 与模块引用必须零异常");
  assert.deepEqual(uiStyleIssues(web), [], "重塑后的全端控制台（含 T102 泳道 UI）必须零反 AI 味静态告警");

  // 反向对抗测试：验证每一类反 AI 味与原生感回归都会被 ci-check.mjs 拦截
  const adversarial = new Map([
    ["web/console/bad-slop.css", `
      .card { transition: all 0.3s; font-family: "Inter", sans-serif; cursor: pointer; scroll-behavior: smooth; }
      .hero { background-clip: text; color: #6ee7c0; border-color: var(--running); }
      @keyframes pop { from { transform: scale(0); } to { transform: scale(1); } }
      *, *::before, *::after { transition: none !important; }
    `],
    ["web/console/onboarding-tour.css", `
      .ps-onboard-spotlight { transition: top .2s ease, left .2s ease; }
    `],
    ["web/console/design-tokens.css", `
      .btn { cursor: pointer; }
    `],
    ["web/console.html", `<html><head><link href="/web/console/ui-polish.css"><link href="/web/console/design-tokens.css"></head><body>TERRAFIN_THEMES</body></html>`],
  ]);
  const hits = uiStyleIssues(adversarial);
  for (const expectSub of [
    "transition: all",
    "scale(0)",
    "scroll-behavior: smooth",
    "wildcard reduced-motion kill",
    "gradient text",
    "web font",
    "legacy undefined CSS variable",
    "hardcoded neon/dark color",
    "non-link cursor: pointer",
    "cursor: pointer outside a[href]",
    "animates layout properties on .ps-onboard-spotlight",
    "missing @media (prefers-reduced-motion: reduce)",
    "legacy theme whitelist",
    "design-tokens.css before ui-polish.css",
    "missing semantic <nav> landmark",
  ]) {
    assert.ok(hits.some(h => h.includes(expectSub)), `uiStyleIssues 应拦截: ${expectSub}，实际命中: ${hits.join(" | ")}`);
  }
});

test("T108 Break UI 压测 1：超长任务名（160+ 字符/路径/单字）与 120 节点深层任务树稳定性与溢出守卫", () => {
  // 构造 120 节点、4 层深度的真实最坏数据任务树
  const longTitle = "超长任务标题_Aleksandra-Wisniewska-Kowalczyk_重塑全端设计系统与跨平台双窗口防串台治理/server/orchestrator/adapters/gui-bridge.mjs#verifyGuiWindowBinding-2026-12-27-final-v3";
  const unbreakablePath = "server/orchestrator/adapters/very-long-unbreakable-identifier-segment-without-spaces-0123456789abcdef.mjs";
  const tasks = [];
  const statuses = ["ready", "running", "done", "blocked", "pending_review", "failed"];

  for (let p = 0; p < 6; p++) {
    const rootId = `phase_${p}`;
    tasks.push({
      id: rootId,
      parentId: null,
      title: p === 0 ? longTitle : p === 1 ? "J" : `阶段 ${p + 1} · ${unbreakablePath}`,
      status: "ready",
      dependsOn: [],
    });
    for (let g = 0; g < 3; g++) {
      const grpId = `grp_${p}_${g}`;
      tasks.push({
        id: grpId,
        parentId: rootId,
        title: g === 0 ? longTitle : `分组 ${p + 1}.${g + 1}`,
        status: "ready",
        dependsOn: [],
      });
      for (let l = 0; l < 6; l++) {
        const idx = p * 18 + g * 6 + l;
        const st = p === 5 ? "done" : statuses[idx % statuses.length];
        tasks.push({
          id: `leaf_${p}_${g}_${l}`,
          parentId: grpId,
          title: l === 0 ? longTitle : (l === 1 ? unbreakablePath : `子任务 #${idx + 1}`),
          status: st,
          completionSource: st === "done" && l % 2 === 0 ? "ai" : undefined,
          dependsOn: l === 3 ? [`leaf_${p}_${g}_0`] : [],
        });
      }
    }
  }
  assert.equal(tasks.length, 132, "构造超过 120 节点的深层任务树");

  const t0 = performance.now();
  const collapsedAll = bulkCollapsedIds("collapse_all", tasks);
  const collapsedDone = bulkCollapsedIds("collapse_done", tasks);
  const expandedAll = bulkCollapsedIds("expand_all", tasks, collapsedAll);
  const stats0 = computeSubtreeLeafStats(tasks, "phase_0");
  const statsDone = computeSubtreeLeafStats(tasks, "phase_5");
  const pillDone = deriveTaskPill(tasks, tasks.find(t => t.id === "phase_5"), "就绪");
  const plan = buildSubtreeQueuePlan(tasks, "phase_0", { includeDraft: true });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 150, `132 节点批量折叠/统计/拓扑排程耗时应 < 150ms，实际 ${elapsedMs.toFixed(1)}ms`);
  assert.equal(collapsedAll.size, 24, "6 阶段 + 18 分组均可收起");
  assert.equal(collapsedDone.has("phase_5"), true, "全完成阶段自动收起");
  assert.equal(expandedAll.size, 0);
  assert.equal(stats0.total, 18);
  assert.equal(statsDone.done, 18);
  assert.equal(pillDone.isComplete, true);
  assert.equal(plan.ok, true);

  // 键盘漫游与距离自适应时长钳制
  assert.equal(findNextTreeRowIndex(0, "End", tasks.length), tasks.length - 1);
  assert.equal(findNextTreeRowIndex(tasks.length - 1, "ArrowDown", tasks.length), tasks.length - 1);
  assert.equal(computeTreeMotionDuration(132, false), 220, "百节点折叠动效时长必须钳制在 220ms 内");
  assert.equal(computeTreeMotionDuration(132, true), 0);

  // 超长标题 chevron 构造不崩且保留完整 title 提示
  const stubEl = { attrs: {}, dataset: {}, listeners: {}, setAttribute(k, v) { this.attrs[k] = String(v); }, addEventListener() {} };
  const chevron = buildChevronElement({ createElement: () => stubEl }, { task: tasks[0], childCount: 18, collapsed: false });
  assert.equal(chevron.attrs["aria-expanded"], "true");
  assert.ok(chevron.attrs["aria-label"].includes(longTitle));

  // CSS 截断与防爆宽契约检查
  const reviewCss = read("web/console/review-panel.css");
  const crazyCss = read("web/console/crazy-warroom.css");
  const pipelineCss = read("web/console/dispatch-pipeline.css");
  assert.match(reviewCss, /\.review-file-path\s*\{[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(crazyCss, /\.crazy-role-member\s*\{[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(pipelineCss, /\.dp-track\s+:is\(strong,\.dp-owner\)[^}]*min-width:\s*0;\s*overflow:\s*hidden;\s*text-overflow:\s*ellipsis;\s*white-space:\s*nowrap;/s);
});

test("T108 Break UI 压测 2：T102 多泳道拥挤态（8 泳道 × 15 步骤 + 6 GUI 槽位 + 缺失/超长报错）渲染与防溢出", async () => {
  // 极简 DOM 桩，在 Node 侧真实运行 mountDispatchPipeline 渲染 8 条拥挤泳道与 6 组 GUI 槽位
  function makeNode(tag = "div") {
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      title: "",
      value: "",
      type: "",
      hidden: false,
      disabled: false,
      open: false,
      inert: false,
      draggable: false,
      max: 0,
      scrollLeft: 0,
      scrollWidth: 0,
      scrollTop: 0,
      dataset: {},
      attrs: {},
      children: [],
      listeners: new Map(),
      classList: {
        set: new Set(),
        add(c) { this.set.add(c); },
        remove(c) { this.set.delete(c); },
      },
      get childElementCount() { return this.children.filter(c => typeof c === "object").length; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(ev, fn) { (this.listeners.get(ev) || this.listeners.set(ev, []).get(ev)).push(fn); },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        const walk = (n) => {
          for (const c of n.children) {
            if (typeof c !== "object") continue;
            if (cls && String(c.className || "").split(/\s+/).includes(cls)) return c;
            const hit = walk(c);
            if (hit) return hit;
          }
          return null;
        };
        return walk(this);
      },
      contains(target) { return target === this || this.children.some(c => typeof c === "object" && c.contains?.(target)); },
      focus() {},
      close() { this.open = false; },
      showModal() { this.open = true; },
    };
    return el;
  }

  const panel = makeNode("section");
  panel.id = "dispatch-pipeline";
  for (const cls of ["dp-mode", "dp-open", "dp-slots", "dp-list", "dp-error", "dp-fold"]) {
    const c = makeNode(cls === "dp-open" || cls === "dp-fold" ? "button" : "div");
    c.className = cls;
    panel.append(c);
  }
  const dialog = makeNode("dialog");
  dialog.id = "dp-designer";
  for (const cls of ["dp-mode", "dp-canvas", "dp-error", "dp-add", "dp-save", "dp-start", "dp-close"]) {
    const c = makeNode(["dp-add", "dp-save", "dp-start", "dp-close"].includes(cls) ? "button" : "div");
    c.className = cls;
    dialog.append(c);
  }
  const dpCount = makeNode("span"); dpCount.id = "dp-count";
  const dpMonitor = makeNode("div"); dpMonitor.id = "dp-monitor";
  const byIdMap = new Map([
    ["dispatch-pipeline", panel],
    ["dp-designer", dialog],
    ["dp-count", dpCount],
    ["dp-monitor", dpMonitor],
  ]);

  const prevDoc = globalThis.document;
  const prevStorage = globalThis.sessionStorage;
  globalThis.document = {
    getElementById: id => byIdMap.get(id) || null,
    createElement: tag => makeNode(tag),
  };
  globalThis.sessionStorage = {
    store: new Map(),
    getItem(k) { return this.store.get(k) ?? null; },
    setItem(k, v) { this.store.set(k, v); },
  };

  try {
    const members = Array.from({ length: 6 }, (_, i) => ({
      id: `gui_${i}`,
      name: i === 0 ? "超长客户端名称-Antigravity-Enterprise-Desktop-Workstation" : `GUI-${i + 1}`,
      kind: "gui",
      enabled: true,
      supportsMultiWindowConcurrent: i % 2 === 0,
      maxConcurrentGuiSessions: i === 0 ? 3 : i === 2 ? 99 : 2,
    }));

    const tasks = [];
    for (let l = 0; l < 8; l++) {
      for (let s = 0; s < 15; s++) {
        const id = `pl_t_${l}_${s}`;
        tasks.push({
          id,
          title: s === 0
            ? `泳道${l + 1}超长队头任务_bartholomew.fitzgerald@northwind-industries-holdings.example.com_验证跨窗口并发零串台与自动合并`
            : `泳道${l + 1}-步骤${s + 1}`,
          status: s === 0 && l < 3 ? "running" : s === 1 ? "blocked" : "ready",
          assignee: `gui_${l % 6}`,
          evidence: l === 0 && s === 0 ? { directTrustBlocked: { error: "DIRECT_TRUST_VERIFY_FAILED: 超长错误信息_".repeat(4) } } : undefined,
        });
      }
    }

    // 验证 guiSlots 边界计算：非法 max=99 回退 3，supportsMultiWindowConcurrent=false 恒为 1
    assert.equal(guiSlots(members[0], tasks).limit, 3);
    assert.equal(guiSlots(members[1], tasks).limit, 1);
    assert.equal(guiSlots(members[2], tasks).limit, 3);
    assert.equal(guiSlots(members[0], tasks).active.length, 1);

    // 验证 moveStep 越界与锁定队头保护
    const stepIds = ["a", "b", "c", "d"];
    moveStep(stepIds, 0, 2, 1);
    assert.deepEqual(stepIds, ["a", "b", "c", "d"], "锁定队头不允许移动");
    moveStep(stepIds, 1, 99, 1);
    assert.deepEqual(stepIds, ["a", "b", "c", "d"], "越界目标索引安全忽略");
    moveStep(stepIds, 3, 1, 1);
    assert.deepEqual(stepIds, ["a", "d", "b", "c"]);

    const lanes = Array.from({ length: 8 }, (_, l) => ({
      id: `lane_${l}`,
      name: l === 0 ? "超长泳道名称_核心前端与宿主双端重塑合并流水线_Alpha_Beta_Gamma" : `泳道 ${l + 1}`,
      memberId: `gui_${l % 6}`,
      status: l === 0 ? "paused" : l < 3 ? "running" : l === 3 ? "waiting" : "idle",
      activeTaskId: l < 3 ? `pl_t_${l}_0` : null,
      reason: l === 0 ? "SCOPE_BLOCKED" : l === 3 ? "等待前置任务完成" : "",
      // 故意混入 1 个已删除任务 ID 测试缺失容错
      taskIds: [...Array.from({ length: 15 }, (_, s) => `pl_t_${l}_${s}`), ...(l === 7 ? ["ghost_removed_task"] : [])],
    }));

    const state = { currentProjectId: "prj_break", approvalPolicy: "direct_trust", members, tasks, selectedTaskId: "" };
    const ctl = mountDispatchPipeline({
      state,
      api: async () => ({ lanes, approvalPolicy: "direct_trust" }),
      taskLabel: t => t.status,
      showTaskDetails: () => {},
      refreshProjectData: async () => {},
    });

    await ctl.sync();
    assert.equal(String(dpCount.textContent), "8");
    const listBox = panel.querySelector(".dp-list");
    assert.equal(listBox.children.length, 8, "8 条拥挤泳道全部正常渲染");
    const slotBox = panel.querySelector(".dp-slots");
    assert.equal(slotBox.children.filter(c => c.className === "dp-slot").length, 6, "6 个 GUI 槽位指示条全部渲染");

    // 校验缺失任务 ID 优雅降级为禁用按钮「已移除」，不抛出异常
    const lane7Steps = listBox.children[7].querySelector(".dp-steps");
    const ghostBtn = lane7Steps.children.find(c => typeof c === "object" && c.disabled === true);
    assert.ok(ghostBtn, "缺失任务节点应优雅降级为禁用态");
    assert.equal(ghostBtn.children[1].textContent, "已移除");

    // 校验 CSS 对拥挤泳道与窄屏提供横向滚动与防溢出
    const css = read("web/console/dispatch-pipeline.css");
    assert.match(css, /\.dp-slots,\s*\.dp-steps\s*\{[^}]*overflow-x:\s*auto;/s);
    assert.match(css, /\.dp-canvas\s*\{[^}]*overflow:\s*auto;/s);
    assert.match(css, /overflow-wrap:\s*anywhere;/);
    assert.match(css, /@media\s*\(max-width:\s*600px\)/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.sessionStorage = prevStorage;
  }
});

test("T108 Break UI 压测 3：窄屏（320px/600px/760px）浮窗与锚点弹层几何钳制及响应式断点", () => {
  for (const vp of [
    { width: 320, height: 568 },
    { width: 600, height: 520 },
    { width: 760, height: 640 },
    { width: 960, height: 700 },
  ]) {
    const clamped = clampFloatingRect(
      { left: -240, top: -180, width: 2400, height: 1800 },
      vp,
      { minW: 280, minH: 240, margin: 12 }
    );
    assert.ok(clamped.left >= 12 && clamped.top >= 12, `视口 ${vp.width}x${vp.height} 左上边界必须钳制`);
    assert.ok(clamped.left + clamped.width <= vp.width - 12, `视口 ${vp.width}x${vp.height} 右边界不得溢出`);
    assert.ok(clamped.top + clamped.height <= vp.height - 12, `视口 ${vp.width}x${vp.height} 底边界不得溢出`);

    const resized = computeFloatingRect(clamped, "se", { dx: 900, dy: 900 }, vp, { minW: 280, minH: 240, margin: 12 });
    assert.ok(resized.width <= vp.width - 24 && resized.height <= vp.height - 24);

    const pop = positionAnchoredPopover(
      { left: vp.width - 20, right: vp.width - 4, top: vp.height - 30 },
      { width: 280, height: 180 },
      vp
    );
    assert.ok(pop.left >= 8 && pop.top >= 8);
    assert.ok(pop.left + 280 <= vp.width - 8 || vp.width < 296);
  }

  // 全量核心模块响应式断点核验
  assert.match(read("web/console/review-panel.css"), /@container\s*\(max-width:\s*760px\)/);
  assert.match(read("web/console/crazy-warroom.css"), /@media\s*\(max-width:\s*760px\)/);
  assert.match(read("web/console/onboarding-tour.css"), /@media\s*\(max-width:\s*560px\)/);
  assert.match(read("web/console/command-dock.css"), /@container\s*\(max-width:\s*216px\)/);
  assert.match(read("web/console/local-monitor.css"), /@container\s*\(max-width:\s*545px\)/);
  assert.match(read("web/console/dispatch-pipeline.css"), /@media\s*\(max-width:\s*600px\)/);
});

test("T108 体积红线不放宽守卫与 docs/ui-reshape-signoff.md 终验报告契约", () => {
  const web = collectWebSources();
  const sizes = Object.fromEntries(consoleSizes(web).map(([label, size, limit]) => [label, { size, limit }]));

  // 严守 CI 原始体积红线（绝不放宽）
  assert.equal(sizes["main.js"].limit, 200 * 1024);
  assert.equal(sizes["main.js gzip"].limit, 60 * 1024);
  assert.equal(sizes["largest module"].limit, 72 * 1024);
  assert.equal(sizes["terminal drawer"].limit, 8 * 1024);
  assert.equal(sizes["console JS"].limit, 680 * 1024);
  for (const [label, { size, limit }] of Object.entries(sizes)) {
    assert.ok(size <= limit, `${label} (${size} B) 超过 CI 硬预算 (${limit} B)`);
  }

  const signoff = read("docs/ui-reshape-signoff.md");
  assert.deepEqual(secretIssues("docs/ui-reshape-signoff.md", signoff), []);
  assert.match(signoff, /P0.*0|P0\s*清零/);
  assert.match(signoff, /P1.*0|P1\s*清零/);
  assert.match(signoff, /Break UI/);
  assert.match(signoff, /Native Feel\s*75/);
  assert.match(signoff, /uiStyleIssues/);
  assert.match(signoff, /dispatch-pipeline\.css/);
  // 核验 75 项清单编号（#1 与 #75 均覆盖且总计 75 项）
  assert.match(signoff, /\|\s*1\s*\|/);
  assert.match(signoff, /\|\s*75\s*\|/);
});

test("派工泳道移除：已完成泳道一键直删、未完成泳道二次确认（不依赖 WKWebView window.confirm），macOS 宿主补齐 confirm/alert 代理", async () => {
  const swift = read("hosts/mac/ProjectShowHost.swift");
  assert.match(swift, /runJavaScriptConfirmPanelWithMessage/);
  assert.match(swift, /runJavaScriptAlertPanelWithMessage/);

  function mk(tag = "div") {
    return {
      tagName: String(tag).toUpperCase(),
      id: "", className: "", textContent: "", title: "", value: "", type: "",
      hidden: false, disabled: false, open: false, inert: false,
      dataset: {}, attrs: {}, children: [], listeners: new Map(),
      get childElementCount() { return this.children.filter(c => typeof c === "object").length; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(ev, fn) { (this.listeners.get(ev) || this.listeners.set(ev, []).get(ev)).push(fn); },
      click() { for (const fn of this.listeners.get("click") || []) fn({ currentTarget: this }); },
      append(...ns) { this.children.push(...ns); },
      replaceChildren(...ns) { this.children = [...ns]; },
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : "";
        for (const c of this.children) {
          if (typeof c !== "object") continue;
          if (cls && String(c.className || "").split(/\s+/).includes(cls)) return c;
          const hit = c.querySelector?.(sel);
          if (hit) return hit;
        }
        return null;
      },
      contains(t) { return t === this || this.children.some(c => typeof c === "object" && c.contains?.(t)); },
      focus() {}, close() { this.open = false; }, showModal() { this.open = true; },
    };
  }
  const panel = mk("section"); panel.id = "dispatch-pipeline";
  for (const cls of ["dp-mode", "dp-open", "dp-slots", "dp-list", "dp-error", "dp-fold"]) {
    const c = mk(cls === "dp-open" || cls === "dp-fold" ? "button" : "div"); c.className = cls; panel.append(c);
  }
  const dialog = mk("dialog"); dialog.id = "dp-designer";
  for (const cls of ["dp-mode", "dp-canvas", "dp-error", "dp-add", "dp-save", "dp-start", "dp-close"]) {
    const c = mk(["dp-add", "dp-save", "dp-start", "dp-close"].includes(cls) ? "button" : "div"); c.className = cls; dialog.append(c);
  }
  const dpCount = mk("span"); dpCount.id = "dp-count";
  const dpMonitor = mk("div"); dpMonitor.id = "dp-monitor";
  const map = new Map([["dispatch-pipeline", panel], ["dp-designer", dialog], ["dp-count", dpCount], ["dp-monitor", dpMonitor]]);
  const prevDoc = globalThis.document, prevStorage = globalThis.sessionStorage;
  globalThis.document = { getElementById: id => map.get(id) || null, createElement: tag => mk(tag) };
  globalThis.sessionStorage = { s: new Map(), getItem(k) { return this.s.get(k) ?? null; }, setItem(k, v) { this.s.set(k, v); } };

  try {
    let lanes = [
      { id: "lane_done", name: "泳道 1", memberId: "m1", status: "completed", activeTaskId: null, reason: "", taskIds: [] },
      { id: "lane_idle", name: "泳道 2", memberId: "m1", status: "idle", activeTaskId: null, reason: "", taskIds: ["t1"] },
    ];
    const deletes = [];
    const ctl = mountDispatchPipeline({
      state: { currentProjectId: "p1", approvalPolicy: "direct_trust", members: [{ id: "m1", name: "G1", kind: "gui" }], tasks: [{ id: "t1", title: "T1", status: "ready" }], selectedTaskId: "" },
      api: async (method, url) => {
        if (method === "DELETE") {
          deletes.push(url);
          const id = url.split("/").pop();
          lanes = lanes.filter(l => l.id !== id);
          return { ok: true };
        }
        return { lanes, approvalPolicy: "direct_trust" };
      },
      taskLabel: t => t.status,
      showTaskDetails: () => {},
      refreshProjectData: async () => {},
    });
    await ctl.sync();

    const findRemoveBtn = (trackEl) => trackEl.children[0].children.find(c => c.textContent === "移除" || c.textContent === "确认移除");
    // 1. 已完成泳道：一键直接删除（无需 window.confirm）
    findRemoveBtn(panel.querySelector(".dp-list").children[0]).click();
    await new Promise(r => setTimeout(r, 15));
    assert.deepEqual(deletes, ["/api/projects/p1/dispatch-pipeline/lanes/lane_done"]);

    // 2. 未完成泳道：首次点击进入「确认移除」，再次点击执行 DELETE
    const idleBtn = findRemoveBtn(panel.querySelector(".dp-list").children[0]);
    idleBtn.click();
    assert.equal(idleBtn.textContent, "确认移除");
    assert.equal(deletes.length, 1);
    idleBtn.click();
    await new Promise(r => setTimeout(r, 15));
    assert.deepEqual(deletes, [
      "/api/projects/p1/dispatch-pipeline/lanes/lane_done",
      "/api/projects/p1/dispatch-pipeline/lanes/lane_idle",
    ]);
  } finally {
    globalThis.document = prevDoc;
    globalThis.sessionStorage = prevStorage;
  }
});
