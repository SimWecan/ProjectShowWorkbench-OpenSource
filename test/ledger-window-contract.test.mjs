import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createLedgerController } from "../web/console/ledger.js";

test("P1.3 独立窗口显示本地耗时、内存与同步状态，窗口关闭时仍能提示任务预警", async t => {
  const grid = {}, hint = {}, messages = [];
  const elements = { "ledger-kpi-grid": grid, "ledger-view-hint": hint };
  const previous = globalThis.document;
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  });
  globalThis.document = {
    getElementById: id => elements[id] || null, querySelectorAll: () => [], addEventListener() {},
  };
  const data = { refreshing: true, totals: { totalTokens: 750, calls: 2 },
    localSecretary: { calls: 3, latencyMs: 4120, peakRssBytes: 1660000000 },
    fusionStats: { thinkingDesktopSource: "cached-api" } };
  const controller = createLedgerController({ api: async () => data, getProjects: () => [],
    getCurrentProjectId: () => "", setStatus: msg => messages.push(msg) });
  await controller.refresh();
  assert.deepEqual(messages, []);
  assert.match(grid.innerHTML, /端侧运行 · API 费用为零/);
  assert.match(grid.innerHTML, /3 次推理 · 累计 4\.12 秒 · RSS 采样峰值 1660\.0 MB/);
  assert.match(hint.textContent, /同步中/);
  data.refreshing = false;
  data.fusionStats.thinkingDesktopSource = "live-api";
  data.localSecretary.peakRssBytes = null;
  await controller.refresh();
  assert.match(grid.innerHTML, /暂无采样/);
  assert.doesNotMatch(hint.textContent, /同步中/);
  controller.handleRecordedEvent({ taskWarning: { title: "评审任务", taskId: "task", threshold: 50000, totalTokens: 54321 } });
  assert.match(messages.at(-1), /评审任务.*预警/);
});

const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
const main = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
const ledger = fs.readFileSync(new URL("../web/console/ledger.js", import.meta.url), "utf8");

test("Token 账本是独立窗口：顶栏角标与入口不再跳转设置窗口", () => {
  assert.match(html, /id="ledger-today-badge"/);
  assert.match(html, /<div class="modal-bg ledger-modal-bg" id="ledger-modal"/);
  assert.match(html, /data-ledger-close/);
  assert.match(main, /ledgerController\?\.openWindow\(\)/);
  assert.match(main, /function ledgerApi\(/);
  assert.doesNotMatch(
    main,
    /btn-open-ledger-settings[\s\S]{0,140}openSettingsModal\(/,
    "顶栏 Token 账本按钮不得再打开设置窗口",
  );
});

test("设置窗口仅保留币种、汇率与单价调整，不承载账本列表", () => {
  const pane = html.slice(html.indexOf('id="settings-pane-ledger"'), html.indexOf('id="settings-pane-clients"'));
  assert.match(pane, /id="ledger-pricing-currency"/);
  assert.match(pane, /id="ledger-pricing-rate-cny"/);
  assert.match(pane, /id="ledger-pricing-body"/);
  assert.match(pane, /id="btn-ledger-pricing-save"/);
  assert.doesNotMatch(pane, /id="ledger-kpi-grid"/);
  assert.doesNotMatch(pane, /id="ledger-by-project"/);
  assert.doesNotMatch(pane, /id="btn-ledger-clear"/);
  assert.match(main, /createLedgerPricingController/);
});

test("独立账本窗口包含今日/本周/近 7 日/本月、热力日历与三视角切换", () => {
  const modal = html.slice(html.indexOf('id="ledger-modal"'), html.indexOf('id="appearance-preview"'));
  for (const period of ["today", "week", "7d", "month"]) {
    assert.match(modal, new RegExp(`data-ledger-period="${period}"`));
  }
  assert.match(modal, /id="ledger-calendar-wrap"/);
  assert.match(modal, /id="ledger-kpi-grid"/);
  for (const view of ["workspace", "project", "client"]) {
    assert.match(modal, new RegExp(`data-ledger-view="${view}"`));
  }
  assert.match(modal, /id="ledger-open-pricing"/);
  assert.match(ledger, /function renderCalendar\(/);
  assert.match(ledger, /function renderKpis\(/);
  assert.match(ledger, /function renderActiveView\(/);
  assert.match(ledger, /function renderSplitBar\(/);
  assert.match(ledger, /function createLedgerPricingController|export function createLedgerPricingController/);
});

test("账本窗口与设置窗口的 Escape 顺序：先关独立账本窗口再关设置", () => {
  const ledgerEscape = main.indexOf('if (e.key === "Escape" && ledgerController?.isOpen())');
  const settingsEscape = main.indexOf('if (e.key === "Escape" && settingsModal?.classList.contains("open"))');
  assert.ok(ledgerEscape >= 0 && settingsEscape > ledgerEscape);
});

test("独立账本窗口与单价设置具备完整交互增强（快捷切币、最大化、内联反馈、筛选与排序）", () => {
  const modal = html.slice(html.indexOf('id="ledger-modal"'), html.indexOf('id="appearance-preview"'));
  assert.match(modal, /id="ledger-currency-select"/);
  assert.match(modal, /id="btn-ledger-maximize"/);
  assert.match(modal, /id="ledger-inline-status"/);
  assert.match(modal, /id="ledger-active-filters"/);
  assert.match(modal, /id="btn-ledger-copy"/);
  assert.match(modal, /id="btn-ledger-export"/);
  assert.match(modal, /id="ledger-model-search"/);

  const pane = html.slice(html.indexOf('id="settings-pane-ledger"'), html.indexOf('id="settings-pane-clients"'));
  assert.match(pane, /id="ledger-pricing-search"/);
  assert.match(pane, /id="ledger-pricing-custom-only"/);
  assert.match(pane, /id="ledger-pricing-count"/);

  assert.match(ledger, /function showInlineStatus\(/);
  assert.match(ledger, /function bindTablistKeyboard\(/);
  assert.match(ledger, /function exportCsv\(/);
  assert.match(ledger, /data-cal-clear-day/);
  assert.match(ledger, /data-toggle-ws/);
  assert.match(ledger, /data-drill-project/);
  assert.match(ledger, /data-model-sort/);
  assert.match(ledger, /function setDirty\(/);
  assert.match(modal, /id="ledger-scope-tabs"/);
  assert.doesNotMatch(modal, /id="ledger-reference-card"/);
  assert.match(ledger, /function renderScopeTabs\(/);
  assert.doesNotMatch(ledger, /function renderReferenceCard\(/);
});
