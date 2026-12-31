import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { consoleIssues, consoleSizes } from "../scripts/ci-check.mjs";
import {
  onClick,
  escapeHtml,
  fmtClock,
  fmtTokens,
  fmtMoney,
  fmtBytes,
} from "../web/console/dom.js";
import { createChatDrawer } from "../web/console/chat-drawer.js";
import { createInboxPanel } from "../web/console/inbox-panel.js";
import { createTaskInteractions } from "../web/console/task-interactions.js";
import {
  createMemberAndShortcuts,
  QUOTA_LBL,
  quotaTip,
  formatShortcutLabel,
  eventToShortcutCombo,
} from "../web/console/member-and-shortcuts.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("T94 公共工具收敛：dom.js 提供统一的时钟、Token、金额、字节与点击绑定辅助函数", () => {
  assert.equal(fmtClock(""), "");
  assert.equal(fmtClock("not-a-date"), "");
  assert.match(fmtClock("2026-12-26T10:05:09.000Z"), /\d{1,2}:\d{2}/);
  assert.match(fmtClock("2026-12-26T10:05:09.000Z", true), /\d{1,2}:\d{2}:\d{2}/);

  assert.equal(fmtTokens(0), "0");
  assert.equal(fmtTokens(999), "999");
  assert.equal(fmtTokens(1500), "1.5K");
  assert.equal(fmtTokens(1500, { million: true, lower: true }), "1.5k");
  assert.equal(fmtTokens(2_500_000, { million: true, lower: true }), "2.50M");

  assert.equal(fmtMoney(0, "¥", "CNY"), "¥0.00");
  assert.equal(fmtMoney(0.0042, "$", "USD"), "$0.0042");
  assert.equal(fmtMoney(12.345, "¥", "CNY"), "¥12.35");
  assert.equal(fmtMoney(1234.6, "¥", "JPY"), "¥1,235");

  assert.equal(fmtBytes(512), "512 B");
  assert.equal(fmtBytes(2048), "2.0 KB");
  assert.equal(fmtBytes(2 * 1024 * 1024), "2.00 MB");

  assert.equal(escapeHtml('<a href="x">&</a>'), "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");

  let clicked = 0;
  onClick(null, () => { clicked += 1; });
  const fakeBtn = { addEventListener(ev, fn) { if (ev === "click") fn(); } };
  onClick(fakeBtn, () => { clicked += 1; });
  assert.equal(clicked, 1);

  // 确认各业务模块已复用 dom.js 公共工具，不再保留重复副本
  const ledgerSrc = read("web/console/ledger.js");
  const crazySrc = read("web/console/crazy-warroom.js");
  const taskSrc = read("web/console/task-interactions.js");
  const chatSrc = read("web/console/chat-drawer.js");
  const reviewSrc = read("web/console/review-panel.js");
  const mainSrc = read("web/console/main.js");

  assert.match(ledgerSrc, /import \{[^}]*fmtTokens[^}]*fmtMoney[^}]*\} from "\.\/dom\.js"/);
  assert.doesNotMatch(ledgerSrc, /function formatTokens\(|function formatMoney\(/);
  assert.match(crazySrc, /import \{[^}]*fmtClock[^}]*fmtTokens[^}]*\} from "\.\/dom\.js"/);
  assert.doesNotMatch(crazySrc, /function fmtClock\(|function fmtTokens\(/);
  assert.match(taskSrc, /import \{[^}]*onClick[^}]*fmtClock[^}]*\} from "\.\/dom\.js"/);
  assert.doesNotMatch(taskSrc, /function formatClock\(/);
  assert.match(chatSrc, /import \{[^}]*onClick[^}]*fmtClock[^}]*\} from "\.\/dom\.js"/);
  assert.match(reviewSrc, /import \{[^}]*fmtMoney[^}]*\} from "\.\/dom\.js"/);
  assert.match(mainSrc, /fmtBytes/);
  assert.doesNotMatch(mainSrc, /function formatBytes\(/);
});

test("T94 新拆模块导出契约与 main.js 极薄接线回归", () => {
  assert.equal(typeof createChatDrawer, "function");
  assert.equal(typeof createInboxPanel, "function");
  assert.equal(typeof createTaskInteractions, "function");
  assert.equal(typeof createMemberAndShortcuts, "function");
  assert.equal(typeof quotaTip, "function");
  assert.equal(typeof formatShortcutLabel, "function");
  assert.equal(typeof eventToShortcutCombo, "function");
  assert.equal(QUOTA_LBL.exhausted, "耗尽");

  const mainSrc = read("web/console/main.js");
  for (const mod of [
    "/web/console/chat-drawer.js",
    "/web/console/inbox-panel.js",
    "/web/console/task-interactions.js",
    "/web/console/member-and-shortcuts.js",
  ]) {
    assert.ok(mainSrc.includes(mod), `main.js must import ${mod}`);
  }
  for (const fn of [
    "createChatDrawer(",
    "createInboxPanel(",
    "createTaskInteractions(",
    "createMemberAndShortcuts(",
    "function executeSecretaryUiAction(",
    "function renderInbox(",
    "function renderApprovalPolicy(",
    "function buildTaskDetails(",
    "function openMemberModal(",
    "function closeMemberModal(",
    "function openQuotaModal(",
  ]) {
    assert.ok(mainSrc.includes(fn), `main.js missing expected wiring: ${fn}`);
  }
});

test("T94/T102 体积红线：原模块保留 20 KiB 余量，派工泳道含挂载最多新增 15 KiB", () => {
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

  assert.deepEqual(consoleIssues(sources), [], "console DOM IDs and module reachability must have zero issues");

  const sizes = Object.fromEntries(consoleSizes(sources).map(([label, size, limit]) => [label, { size, limit }]));
  const mainBytes = sizes["main.js"].size;
  const totalBytes = sizes["console JS"].size;
  const ciTotalLimit = sizes["console JS"].limit; // 680 KiB (696,320 B)

  assert.ok(mainBytes <= 115 * 1024, `main.js (${mainBytes} B) must be <= 115 KiB (${115 * 1024} B)`);
  assert.ok(totalBytes <= 675 * 1024, `console JS (${totalBytes} B) must be <= 675 KiB (${675 * 1024} B)`);
  // T102 仅扣除派工模块及其在入口新增的字节，入口基准为 aec8cc3。
  const pipelineBytes = Buffer.byteLength(sources.get("web/console/dispatch-pipeline.js") || "");
  const mountBytes = Math.max(0, mainBytes - 85893);
  const added = pipelineBytes + mountBytes;
  assert.ok(added <= 15 * 1024, `T102 pipeline + mount (${added} B) exceeds 15 KiB`);
  assert.ok(ciTotalLimit - totalBytes + added >= 20 * 1024, "T94 modules must retain 20 KiB of headroom");
  assert.ok(ciTotalLimit - totalBytes >= 5 * 1024, "console JS must retain 5 KiB of headroom");
  for (const [label, { size, limit }] of Object.entries(sizes)) {
    assert.ok(size <= limit, `${label} (${size} B) exceeds CI budget (${limit} B)`);
  }
});

test("T94 运行时回归：chat-drawer 排队、委托状态与停止指令链路零回归", async () => {
  const mkEl = (tag = "div") => ({
    tagName: tag.toUpperCase(), className: "", textContent: "", value: "", placeholder: "", hidden: false, disabled: false,
    dataset: {}, attrs: {}, children: [], listeners: new Map(), style: {},
    classList: {
      set: new Set(),
      add(k) { this.set.add(k); },
      remove(k) { this.set.delete(k); },
      contains(k) { return this.set.has(k); },
      toggle(k, force) { const on = force === undefined ? !this.set.has(k) : Boolean(force); on ? this.set.add(k) : this.set.delete(k); },
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener(ev, fn) { (this.listeners.get(ev) || this.listeners.set(ev, []).get(ev)).push(fn); },
    append(...nodes) { this.children.push(...nodes); },
    focus() {},
  });
  const ids = [
    "classic-chat", "chat-launch", "chat-unread", "chat-viewport", "chat-log",
    "cmd-mode", "gui-send-mode", "cmd-input", "cmd-suggest", "btn-sec-delegate",
    "queue-dock", "queue-list", "queue-title", "btn-queue-clear", "btn-stop-run",
    "run-pill", "btn-send-key-mode", "cmd-send", "btn-chat-fold", "btn-chat-clear",
  ];
  const els = Object.fromEntries(ids.map((id) => [id, mkEl("div")]));
  els["cmd-mode"].value = "discuss";
  els["gui-send-mode"].value = "send";
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = { getElementById: (id) => els[id] || null, createElement: (t) => mkEl(t), addEventListener() {} };
  globalThis.window = { addEventListener() {} };
  try {
    const state = {
      currentProjectId: "p1", selectedTaskId: "t1", projects: [{ id: "p1", name: "Proj" }],
      members: [], messages: [], pendingChats: [], queue: [], inflight: null,
      chatOpen: false, delegateOnce: false, delegateSticky: false,
    };
    const apiCalls = [], statuses = [];
    const drawer = createChatDrawer({
      state,
      api: async (m, u, b) => { apiCalls.push({ m, u, b }); return { ok: true }; },
      workspace: { get: async () => ({ messages: [] }) },
      setStatus: (s) => statuses.push(s),
      applyPanels() {},
      renderIcon() {},
      renderSecretaryCard: () => mkEl("div"),
      openAccessibilityPrompt() {},
      refreshGuiBridgeStatus() {},
      refreshProjectData: async () => {},
      refreshInteractions: async () => {},
      getPreviewPath: () => null,
      getInspiration: () => ({}),
    });

    drawer.enqueueMessage("第一条排队指令", { delegationRequested: true });
    assert.equal(state.queue.length, 1);
    assert.equal(els["queue-list"].children.length, 1);
    assert.match(els["queue-title"].textContent, /排队中 1 条/);

    state.delegateOnce = true;
    drawer.syncDelegateBtnUi();
    assert.equal(els["btn-sec-delegate"].textContent, "已放权本次");
    assert.equal(els["btn-sec-delegate"].attrs["aria-pressed"], "true");

    state.inflight = { commandId: "cmd_abc", label: "@Gemini", startedAt: Date.now(), stopping: false };
    await drawer.stopActiveRun();
    assert.equal(state.inflight.stopping, true);
    assert.equal(apiCalls[0].u, "/api/command/cmd_abc/stop");
    assert.match(statuses.at(-1), /停止请求/);

    // 清理 busyTicker 防止泄漏未关闭定时器
    state.inflight = null;
    drawer.renderBusyUi();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});
