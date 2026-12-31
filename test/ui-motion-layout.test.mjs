import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildChevronElement,
  computeTreeMotionDuration,
} from "../web/console/tree-collapse.js";
import { secretIssues } from "../scripts/ci-check.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const CORE_CSS_FILES = [
  "web/console/review-panel.css",
  "web/console/crazy-warroom.css",
  "web/console/command-dock.css",
  "web/console/onboarding-tour.css",
  "web/console/domino-glow.css",
  "web/console/local-monitor.css",
];

test("T107 高频核心面板严格遵守 Emil Kowalski 动效纪律（无 transition: all、无 scale(0)、无非链接手型指针与全量降动效）", () => {
  for (const rel of CORE_CSS_FILES) {
    const css = read(rel);
    assert.deepEqual(secretIssues(rel, css), [], `${rel} 不得包含敏感信息`);
    assert.doesNotMatch(css, /\btransition\s*:\s*all\b/i, `${rel} 禁止使用 transition: all`);
    assert.doesNotMatch(css, /\bscale\(\s*0\s*\)/i, `${rel} 禁止使用 scale(0) 入场`);
    assert.doesNotMatch(css, /\bcursor\s*:\s*pointer\b/i, `${rel} 桌面核心面板禁止非链接 cursor: pointer`);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, `${rel} 必须提供 prefers-reduced-motion 降动效分支`);
    assert.match(css, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)/, `${rel} 必须用 (hover: hover) and (pointer: fine) 门控悬停反馈`);
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px\s+solid\s+var\(--accent\)/s, `${rel} 必须统一 2px 强调色焦点环`);
    assert.match(css, /:active[^{]*\{[^}]*transform:\s*scale\(0\.9\d*\)/s, `${rel} 必须提供克制按压微反馈`);
  }
});

test("T107 消除硬编码暗色/霓虹色与 crazy-warroom 未定义变量，全面接入语义 Token", () => {
  const crazy = read("web/console/crazy-warroom.css");
  for (const legacyVar of ["--running", "--sidebar", "--error", "--success", "--waiting"]) {
    assert.ok(!crazy.includes(`var(${legacyVar}`), `crazy-warroom.css 不应继续引用未定义变量 ${legacyVar}`);
  }
  for (const token of ["--status-running", "--bg-sidebar", "--status-error", "--status-success", "--status-waiting", "--ps-scrim", "--ps-shadow-lg"]) {
    assert.ok(crazy.includes(token), `crazy-warroom.css 应使用规范语义 Token ${token}`);
  }

  const forbiddenColors = [
    /rgba\(\s*110\s*,\s*231\s*,\s*192/i,
    /#(?:ffa3ad|ffd27d|ff8e99|22ca76|fa5164|16ba612e|f2465c2e|4a9eff|e06c75|6bbf8a|d2a659|d9534f|6ea8fe)\b/i,
  ];
  for (const rel of CORE_CSS_FILES) {
    const css = read(rel);
    for (const pattern of forbiddenColors) {
      assert.doesNotMatch(css, pattern, `${rel} 不应残留硬编码霓虹或暗色回退字面量`);
    }
  }
});

test("T107 治理布局抖动与重排：聚光灯移除布局过渡、滚动槽稳定、数字等宽对齐与 contain 隔离", () => {
  const tour = read("web/console/onboarding-tour.css");
  const review = read("web/console/review-panel.css");
  const dock = read("web/console/command-dock.css");
  const crazy = read("web/console/crazy-warroom.css");
  const domino = read("web/console/domino-glow.css");
  const slm = read("web/console/local-monitor.css");

  // onboarding-tour.css：移除 top/left/width/height 布局过渡，改用合成层 ::after 呼吸环
  const spotBlock = tour.match(/\.ps-onboard-spotlight\s*\{([\s\S]*?)\}/)?.[1] || "";
  assert.doesNotMatch(spotBlock, /\btransition\s*:[^;]*\b(?:top|left|width|height)\b/i, "聚光灯不得对 top/left/width/height 做布局过渡");
  assert.match(spotBlock, /pointer-events:\s*none;/);
  assert.match(spotBlock, /z-index:\s*54;/);
  assert.match(tour, /\.ps-onboard-spotlight::after\s*\{[\s\S]*animation:\s*psOnboardRing/);
  assert.match(tour, /scrollbar-gutter:\s*stable;/);
  assert.match(tour, /contain:\s*layout\s+style;/);

  // 高频面板防抖动：scrollbar-gutter + tabular-nums + contain
  for (const [name, css] of [
    ["review-panel.css", review],
    ["command-dock.css", dock],
    ["crazy-warroom.css", crazy],
    ["local-monitor.css", slm],
  ]) {
    assert.match(css, /scrollbar-gutter:\s*stable;/, `${name} 滚动容器必须启用 scrollbar-gutter: stable`);
    assert.match(css, /font-variant-numeric:\s*tabular-nums;/, `${name} 动态数值必须启用 tabular-nums 防抖`);
    assert.match(css, /contain:\s*layout\s+style;/, `${name} 容器必须启用 contain: layout style`);
  }

  // domino-glow.css：多米诺光晕收敛至 <=1s 且使用语义 Token
  assert.match(domino, /animation:\s*psDominoGlow\s+780ms/);
  assert.match(domino, /\.task-leaf-summary[\s\S]*font-variant-numeric:\s*tabular-nums;/);
  assert.match(slm, /#slm-toggle\s+span\s*\{[^}]*transition:\s*transform/s);
  assert.match(slm, /\[data-slm="rate"\][^}]*min-width:\s*7ch;/s);
});

test("T107 tree-collapse.js 距离自适应时长纯函数与原生方向键展开/收起交互", () => {
  assert.equal(computeTreeMotionDuration(0, false), 0);
  assert.equal(computeTreeMotionDuration(6, true), 0);
  assert.ok(computeTreeMotionDuration(1, false) >= 120 && computeTreeMotionDuration(1, false) <= 150);
  assert.equal(computeTreeMotionDuration(50, false), 220);

  function makeEl(tag) {
    return {
      tagName: tag.toUpperCase(),
      attrs: {}, dataset: {}, style: {}, children: [], textContent: "", className: "",
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      keydown(key) {
        const ev = {
          key, repeat: false, isComposing: false, keyCode: 0,
          stopped: false, defaultPrevented: false,
          stopPropagation() { this.stopped = true; },
          preventDefault() { this.defaultPrevented = true; },
        };
        for (const fn of this.listeners.keydown || []) fn(ev);
        return ev;
      },
    };
  }
  const doc = { createElement: makeEl };

  // 收起态：ArrowRight 展开，ArrowLeft / ArrowDown 不截获（保持 roving focus 冒泡）
  let toggled = 0;
  const collapsedBtn = buildChevronElement(doc, {
    task: { id: "T1", title: "阶段 1" },
    childCount: 4,
    collapsed: true,
    onToggle: () => { toggled += 1; },
  });
  assert.match(collapsedBtn.className, /\bis-collapsed\b/);
  assert.equal(collapsedBtn.dataset.collapsed, "1");
  assert.equal(collapsedBtn.keydown("ArrowLeft").stopped, false);
  assert.equal(collapsedBtn.keydown("ArrowDown").stopped, false);
  assert.equal(toggled, 0);
  assert.equal(collapsedBtn.keydown("ArrowRight").stopped, true);
  assert.equal(toggled, 1);

  // 展开态：ArrowLeft 收起，ArrowRight 不截获
  let collapsedCount = 0;
  const expandedBtn = buildChevronElement(doc, {
    task: { id: "T1", title: "阶段 1" },
    childCount: 4,
    collapsed: false,
    onToggle: () => { collapsedCount += 1; },
  });
  assert.match(expandedBtn.className, /\bis-expanded\b/);
  assert.equal(expandedBtn.dataset.collapsed, "0");
  assert.equal(expandedBtn.keydown("ArrowRight").stopped, false);
  assert.equal(collapsedCount, 0);
  assert.equal(expandedBtn.keydown("ArrowLeft").stopped, true);
  assert.equal(collapsedCount, 1);
});
