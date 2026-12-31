import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

function createMockDom() {
  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.disabled = false;
      this.hidden = false;
      this.dataset = {};
      this.style = {};
      this.children = [];
      this.listeners = new Map();
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        this.children.push(n);
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    async click() {
      if (this.disabled) return;
      const list = this.listeners.get("click") || [];
      for (const fn of list) {
        await fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {} });
      }
    }
    queryAll(pred, acc = []) {
      if (pred(this)) acc.push(this);
      for (const child of this.children) {
        if (child instanceof MockElement) child.queryAll(pred, acc);
      }
      return acc;
    }
  }

  return {
    createElement(tag) {
      return new MockElement(tag);
    },
    getElementById() {
      return null;
    },
  };
}

globalThis.document = createMockDom();

const { createSecretaryCardRenderer } = await import("../web/console/secretary-cards.js");

function makeHarness(apiImpl) {
  const calls = [];
  const statuses = [];
  const uiActions = [];
  const openedFiles = [];
  const openedReviews = [];
  const openedEditors = [];
  let refreshed = 0;

  const renderer = createSecretaryCardRenderer({
    state: {
      currentProjectId: "proj-1",
      selectedTaskId: "task-mc-1",
      members: [
        { id: "m-codex", name: "Codex", kind: "cli", tier: "L1" },
        { id: "m-claude", name: "Claude", kind: "cli", tier: "L1" },
      ],
    },
    api: async (method, url, body) => {
      calls.push({ method, url, body });
      if (apiImpl) return apiImpl(method, url, body);
      return { ok: true };
    },
    setStatus: (s) => statuses.push(s),
    openSettingsModal: () => {},
    refreshSecretaryConfig: async () => {},
    refreshMemoryBadge: () => {},
    openMemoryDrawer: () => {},
    executeSecretaryUiAction: (act) => uiActions.push(act),
    openFilePreview: (fp) => openedFiles.push(fp),
    upsertChatMessage: () => {},
    refreshProjectData: async () => { refreshed += 1; },
    refreshInteractions: async () => {},
    openTaskReview: (id) => openedReviews.push(id),
    openMergeConflictEditor: async (id) => openedEditors.push(id),
  });

  return { renderer, calls, statuses, uiActions, openedFiles, openedReviews, openedEditors, getRefreshed: () => refreshed };
}

test("merge_conflict_card: local_tool_resolve renders one-click isolated tools and never calls /merge", async () => {
  let conflictsAttempts = 0;
  const h = makeHarness(async (method, url, body) => {
    if (url === "/api/secretary/merge-tools/merge.prepare") {
      return { transactionId: "tx-fresh-1", conflictFiles: ["src/a.js", "src/b.js"] };
    }
    if (url === "/api/secretary/merge-tools/merge.conflicts") {
      conflictsAttempts += 1;
      if (conflictsAttempts === 1 && body.transactionId === "tx-fresh-1") {
        const err = new Error("事务已过期");
        err.details = { code: "TRANSACTION_EXPIRED" };
        throw err;
      }
      return { transactionId: "tx-fresh-1", conflictFiles: ["src/a.js"], redacted: false, truncated: false };
    }
    if (url === "/api/secretary/merge-tools/merge.verify") {
      return { transactionId: "tx-fresh-1", candidateCommit: "abcdef1234567890" };
    }
    if (url === "/api/secretary/merge-conflict-triage") {
      return { proposal: { strategy: "local_tool_resolve", summary: "已重新分诊" } };
    }
    throw new Error(`unexpected call: ${method} ${url}`);
  });

  const cardEl = h.renderer({
    cardType: "merge_conflict_card",
    turnId: "turn-mc-1",
    proposal: {
      schemaVersion: "v2.merge_conflict_resolve",
      taskId: "task-mc-1",
      transactionId: null,
      conflictSeverity: "medium",
      strategy: "local_tool_resolve",
      audienceMode: "pro_dev",
      summary: "检测到 2 个代码文件冲突，可在隔离区逐个处理并校验候选提交。",
      conflictFiles: [
        { path: "src/a.js", action: "local_resolve", reason: "同函数修改重叠" },
        { path: "src/b.js", action: "local_resolve", reason: "导入语句冲突" },
      ],
      toolPlan: [
        { tool: "merge.prepare", targetPath: null, purpose: "建立隔离合并事务" },
        { tool: "merge.conflicts", targetPath: "src/a.js", purpose: "读取冲突段" },
        { tool: "merge.verify", targetPath: null, purpose: "校验候选提交" },
      ],
      recommendedMemberId: null,
      autoPublishAllowed: false,
      needsUserConfirmation: true,
      safetyNotes: ["严禁自动合入主分支，须人工确认。"],
    },
  }, { taskId: "task-mc-1" });

  assert.equal(cardEl.dataset.cardType, "merge_conflict_card");
  assert.equal(cardEl.dataset.strategy, "local_tool_resolve");

  const buttons = cardEl.queryAll((n) => n.tagName === "BUTTON");
  const findBtn = (key, val) => buttons.find((b) => b.dataset[key] === val);

  const btnPrepare = findBtn("mergeTool", "merge.prepare");
  const btnConflicts = findBtn("mergeTool", "merge.conflicts");
  const btnEditor = findBtn("mergeAction", "open_editor");
  const btnVerify = findBtn("mergeTool", "merge.verify");
  const btnRetriage = findBtn("mergeAction", "retriage");
  const btnReview = findBtn("mergeAction", "open_review");

  assert.ok(btnPrepare, "should render merge.prepare button when transactionId is null");
  assert.ok(btnConflicts, "should render merge.conflicts button");
  assert.ok(btnEditor, "should render open_editor button");
  assert.ok(btnVerify, "should render merge.verify button");
  assert.ok(btnRetriage, "should render retriage button");
  assert.ok(btnReview, "should render open_review button");

  await btnPrepare.click();
  await btnConflicts.click();
  await btnEditor.click();
  await btnVerify.click();
  await btnRetriage.click();
  await btnReview.click();

  assert.equal(h.calls.some((c) => c.url.endsWith("/merge")), false, "must NEVER auto-call /merge");
  assert.equal(h.calls.filter((c) => c.url.endsWith("merge.prepare")).length, 2, "initial prepare + auto-reprepare after TRANSACTION_EXPIRED");
  assert.equal(h.calls.filter((c) => c.url.endsWith("merge.conflicts")).length, 2);
  assert.equal(h.calls.filter((c) => c.url.endsWith("merge.verify")).length, 1);
  assert.equal(h.calls.filter((c) => c.url === "/api/secretary/merge-conflict-triage").length, 1);
  assert.deepEqual(h.openedEditors, ["task-mc-1"]);
  assert.deepEqual(h.openedReviews, ["task-mc-1"]);
  assert.equal(h.getRefreshed(), 1);
});

test("merge_conflict_card: blocked_by_redaction_or_size hides open_editor and merge.verify", async () => {
  const h = makeHarness();
  const cardEl = h.renderer({
    cardType: "merge_conflict_card",
    turnId: "turn-mc-blocked",
    proposal: {
      schemaVersion: "v2.merge_conflict_resolve",
      taskId: "task-mc-2",
      transactionId: "tx-blocked",
      conflictSeverity: "blocked_by_redaction_or_size",
      strategy: "manual_review_required",
      audienceMode: "vibe_coder",
      summary: "冲突文件包含脱敏占位，必须人工核对，严禁自动解决。",
      conflictFiles: [
        { path: ".env.example", action: "manual_only", reason: "包含密钥脱敏占位" },
      ],
      toolPlan: [
        { tool: "merge.conflicts", targetPath: ".env.example", purpose: "仅只读确认冲突状态" },
      ],
      recommendedMemberId: null,
      autoPublishAllowed: false,
      needsUserConfirmation: true,
      safetyNotes: ["严禁对脱敏文件执行 merge.resolve。"],
    },
  }, { taskId: "task-mc-2" });

  const buttons = cardEl.queryAll((n) => n.tagName === "BUTTON");
  assert.equal(buttons.some((b) => b.dataset.mergeAction === "open_editor"), false);
  assert.equal(buttons.some((b) => b.dataset.mergeTool === "merge.verify"), false);
  assert.equal(buttons.some((b) => b.dataset.mergeTool === "merge.prepare"), false, "txId already exists");
  assert.equal(buttons.some((b) => b.dataset.mergeTool === "merge.conflicts"), true);

  const blockedChip = buttons.find((b) => b.textContent === ".env.example");
  assert.ok(blockedChip && blockedChip.className.includes("is-blocked"));
});

test("merge_conflict_card: delegate_member_rebase prefills composer with @member", async () => {
  const h = makeHarness();
  const cardEl = h.renderer({
    cardType: "merge_conflict_card",
    turnId: "turn-mc-del",
    proposal: {
      schemaVersion: "v2.merge_conflict_resolve",
      taskId: "task-mc-3",
      transactionId: "tx-3",
      conflictSeverity: "high",
      strategy: "delegate_member_rebase",
      audienceMode: "pro_dev",
      summary: "多文件高冲突，建议交由 Codex 在隔离区变基。",
      conflictFiles: [
        { path: "server/a.mjs", action: "delegate_rebase", reason: "核心逻辑分叉" },
      ],
      toolPlan: [
        { tool: "merge.conflicts", targetPath: "server/a.mjs", purpose: "核对冲突范围" },
      ],
      recommendedMemberId: "m-codex",
      autoPublishAllowed: false,
      needsUserConfirmation: true,
      safetyNotes: ["变基完成后仍需人工审核并确认合并。"],
    },
  }, { taskId: "task-mc-3" });

  const buttons = cardEl.queryAll((n) => n.tagName === "BUTTON");
  const btnDelegate = buttons.find((b) => b.dataset.mergeAction === "delegate_rebase");
  assert.ok(btnDelegate, "should render delegate_rebase button");
  assert.match(btnDelegate.textContent, /@Codex/);

  await btnDelegate.click();
  assert.equal(h.uiActions.length, 1);
  assert.equal(h.uiActions[0].type, "ui.prefill_composer");
  assert.match(h.uiActions[0].text, /^@Codex /);
  assert.match(h.uiActions[0].text, /server\/a\.mjs/);
  assert.equal(h.calls.length, 0, "delegating should only prefill composer, not auto-send or auto-merge");
});

test("console wiring: main.js, review-panel.js, and console.html wire merge_conflict_card & SSE", () => {
  const root = path.resolve(process.cwd());
  const mainJs = fs.readFileSync(path.join(root, "web/console/main.js"), "utf8");
  const reviewJs = fs.readFileSync(path.join(root, "web/console/review-panel.js"), "utf8");
  const consoleHtml = fs.readFileSync(path.join(root, "web/console.html"), "utf8");

  assert.match(mainJs, /openMergeConflictEditor/);
  assert.match(mainJs, /addEventListener\("secretary\.merge_conflict_proposal"/);
  assert.match(reviewJs, /async function openConflictEditor/);
  assert.match(reviewJs, /async function triageConflicts/);
  assert.match(reviewJs, /secretary\.merge_conflict_proposal/);
  assert.match(reviewJs, /openConflictEditor,/);
  assert.match(consoleHtml, /\.sec-mc-steps/);
  assert.match(consoleHtml, /\.sec-file-chip\.is-blocked/);
});
