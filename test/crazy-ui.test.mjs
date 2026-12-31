import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CRAZY_ROLE_META,
  filterEligibleCrazyMembers,
  validateGuardrailConfig,
  groupMessagesByTopic,
  deriveRoleCards,
  buildSandboxDiffEntry,
  createCrazyWarRoomController,
} from "../web/console/crazy-warroom.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createFakeDom() {
  const byIdMap = new Map();

  class FakeElement {
    constructor(tagName) {
      this.tagName = String(tagName || "div").toUpperCase();
      this._id = "";
      this.className = "";
      this._textContent = "";
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this.type = "";
      this.name = "";
      this.value = "";
      this.placeholder = "";
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.selected = false;
      this.onclose = null;
    }

    get id() { return this._id; }
    set id(val) {
      if (this._id && byIdMap.get(this._id) === this) byIdMap.delete(this._id);
      this._id = String(val || "");
      if (this._id) byIdMap.set(this._id, this);
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join("");
    }
    set textContent(val) {
      this._textContent = String(val ?? "");
      this.children = [];
    }

    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentNode = this;
        this.children.push(n);
      }
    }

    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "id") this.id = v;
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }

    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    async dispatch(type, ev = {}) {
      const event = { target: this, preventDefault() {}, stopPropagation() {}, ...ev };
      for (const fn of this.listeners.get(type) || []) {
        await fn(event);
      }
    }

    showModal() { this.open = true; }
    close() {
      this.open = false;
      if (typeof this.onclose === "function") this.onclose();
    }

    _matches(sel) {
      if (sel.startsWith(".")) {
        const cls = sel.slice(1);
        return this.className.split(/\s+/).includes(cls);
      }
      if (sel.startsWith("#")) return this.id === sel.slice(1);
      const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (attrMatch) {
        const [, attr, val] = attrMatch;
        if (attr.startsWith("data-")) {
          const camel = attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          return val === undefined ? (camel in this.dataset) : String(this.dataset[camel]) === val;
        }
        return val === undefined ? this.attributes.has(attr) : this.attributes.get(attr) === val;
      }
      return this.tagName === sel.toUpperCase();
    }

    querySelectorAll(sel) {
      const out = [];
      const walk = (el) => {
        for (const c of el.children) {
          if (c._matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }

    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const body = new FakeElement("body");
  const tbDot = new FakeElement("span");
  tbDot.id = "crazy-tb-dot";
  tbDot.hidden = true;
  body.append(tbDot);

  const doc = {
    body,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => byIdMap.get(id) || null,
  };
  return { doc, tbDot };
}

test("filterEligibleCrazyMembers hard-excludes kind=gui and disabled members", () => {
  const members = [
    { id: "m_api", name: "DeepSeek-API", kind: "api", enabled: true },
    { id: "m_cli", name: "Codex-CLI", kind: "cli", enabled: true },
    { id: "m_mcp", name: "Mcp-Worker", kind: "mcp", enabled: true },
    { id: "m_gui", name: "Gemini-GUI", kind: "gui", enabled: true },
    { id: "m_off", name: "Disabled-API", kind: "api", enabled: false },
  ];
  const res = filterEligibleCrazyMembers(members);
  assert.deepEqual(res.eligible.map((m) => m.id), ["m_api", "m_cli", "m_mcp"]);
  assert.deepEqual(res.excludedGui.map((m) => m.id), ["m_gui"]);
  assert.deepEqual(res.excludedDisabled.map((m) => m.id), ["m_off"]);
});

test("validateGuardrailConfig validates bounds, rejects gui role binding, and shapes session payload", () => {
  const members = [
    { id: "m_api", name: "DeepSeek-API", kind: "api", enabled: true },
    { id: "m_gui", name: "Gemini-GUI", kind: "gui", enabled: true },
  ];

  const ok = validateGuardrailConfig({
    goal: "  完成疯狂模式自测  ",
    taskId: "task_t64",
    maxRounds: "8",
    maxTokens: "240000",
    maxCostUsd: "7.5",
    thrashingMaxReturns: "3",
    allowedPathsText: "web/console/**, test/**",
    verifyCommandsText: "node --test test/crazy-ui.test.mjs\nnode scripts/ci-check.mjs --static",
    roles: { chair: "m_api", worker: "m_api" },
  }, members);

  assert.equal(ok.ok, true);
  assert.deepEqual(ok.payload, {
    goal: "完成疯狂模式自测",
    taskId: "task_t64",
    roles: { chair: "m_api", worker: "m_api" },
    allowedPaths: ["web/console/**", "test/**"],
    verifyCommands: ["node --test test/crazy-ui.test.mjs", "node scripts/ci-check.mjs --static"],
    guardrails: {
      maxRounds: 8,
      maxTokens: 240000,
      maxCostUsd: 7.5,
      thrashingMaxReturns: 3,
    },
  });

  const badGui = validateGuardrailConfig({
    goal: "尝试绑定 GUI 成员",
    roles: { worker: "m_gui" },
  }, members);
  assert.equal(badGui.ok, false);
  assert.ok(badGui.errors.some((e) => e.includes("kind=gui")));

  const badBounds = validateGuardrailConfig({
    goal: "",
    maxRounds: 0,
    maxTokens: 50,
    maxCostUsd: 9999,
    thrashingMaxReturns: 99,
  }, members);
  assert.equal(badBounds.ok, false);
  assert.equal(badBounds.errors.length, 5);
});

test("groupMessagesByTopic collapses 6 message types, locks winning first DECISION, and surfaces latest VERDICT", () => {
  const messages = [
    { id: "w1", topicId: "crazy:run1:r1", type: "PROPOSAL", sender: "Chair", text: "拆分为子任务 A", createdAt: "2026-12-26T06:00:01Z" },
    { id: "w2", topicId: "crazy:run1:r1", type: "CHALLENGE", sender: "Critic", text: "需限定允许路径", createdAt: "2026-12-26T06:00:02Z" },
    { id: "w3", topicId: "crazy:run1:r1", type: "DECISION", sender: "Chair", decisionAnswer: "adopt-scope-guard", text: "首决采用 Scope Guard", createdAt: "2026-12-26T06:00:03Z" },
    { id: "w4", topicId: "crazy:run1:r1", type: "CLAIM", sender: "Worker", text: "认领子任务 A", createdAt: "2026-12-26T06:00:04Z" },
    { id: "w5", topicId: "crazy:run1:r1", type: "EVIDENCE", sender: "Worker", text: "测试全部通过", createdAt: "2026-12-26T06:00:05Z" },
    { id: "w6", topicId: "crazy:run1:r1", type: "VERDICT", sender: "Critic", payload: { outcome: "PASS" }, text: "PASS (crazy_quorum)", createdAt: "2026-12-26T06:00:06Z" },
    { id: "w7", topicId: "crazy:run1:r2", type: "PROPOSAL", sender: "Chair", text: "第 2 轮提案", createdAt: "2026-12-26T06:01:00Z" },
  ];

  const groups = groupMessagesByTopic(messages);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].topicId, "crazy:run1:r2");
  assert.equal(groups[1].topicId, "crazy:run1:r1");
  assert.equal(groups[1].decided, true);
  assert.equal(groups[1].winningDecision.answer, "adopt-scope-guard");
  assert.equal(groups[1].latestVerdict.outcome, "PASS");
  assert.deepEqual(groups[1].countsByType, {
    PROPOSAL: 1,
    CHALLENGE: 1,
    DECISION: 1,
    CLAIM: 1,
    EVIDENCE: 1,
    VERDICT: 1,
  });
});

test("deriveRoleCards and buildSandboxDiffEntry reflect 4-role state and sandbox-only diff", () => {
  assert.equal(CRAZY_ROLE_META.length, 4);
  const session = {
    id: "crazy_1",
    status: "running",
    sandboxBranch: "crazy/run_99",
    baseCommit: "1122334455667788",
    sandboxHead: "aabbccddeeff0011",
    taskId: "task_x",
    roles: {
      chair: { id: "m1", name: "ChairBot", kind: "api" },
      worker: { id: "m2", name: "WorkerBot", kind: "cli" },
      critic: { id: "m3", name: "CriticBot", kind: "api" },
      chronicler: { id: "m4", name: "ChronBot", kind: "mcp" },
    },
    rounds: [{ chair: { ok: true }, worker: null }],
    usage: { byRole: { chair: 1200, worker: 3400, critic: 0, chronicler: 0 } },
    mergedCommits: [{ subtaskId: "sub_1", workerBranch: "td/sub_1", sandboxBranch: "crazy/run_99", commit: "aabbccddeeff" }],
  };

  const cards = deriveRoleCards(session, []);
  assert.equal(cards.length, 4);
  assert.equal(cards.find((c) => c.role === "worker").state, "active");
  assert.equal(cards.find((c) => c.role === "chair").state, "online");
  assert.equal(cards.find((c) => c.role === "worker").tokens, 3400);

  const haltedCards = deriveRoleCards({ ...session, status: "halted" }, []);
  assert.ok(haltedCards.every((c) => c.state === "halted"));

  const diffEntry = buildSandboxDiffEntry(session);
  assert.equal(diffEntry.sandboxBranch, "crazy/run_99");
  assert.equal(diffEntry.gitDiffCommand, "git diff 1122334455..crazy/run_99");
  assert.equal(diffEntry.mergedCount, 1);
  assert.equal(diffEntry.readyForHumanMainMerge, true);
});

test("createCrazyWarRoomController full interactive flow: guardrail launch, read-only warroom, emergency brake, diff review & SSE", async (t) => {
  const prevDoc = globalThis.document;
  const { doc, tbDot } = createFakeDom();
  globalThis.document = doc;
  t.after(() => { globalThis.document = prevDoc; });

  const apiCalls = [];
  let sessionList = [];
  let messages = [];
  const statuses = [];
  const openedTaskDiffs = [];

  const api = async (method, url, body) => {
    apiCalls.push({ method, url, body });
    if (method === "GET" && url.endsWith("/diff")) {
      return {
        ok: true,
        sandboxBranch: "crazy/live1",
        gitDiffCommand: "git diff aaaabbbbcc..crazy/live1",
        fileStats: [{ status: "modified", path: "web/console/crazy-warroom.js", added: 18, deleted: 2 }],
        totalAdded: 18,
        totalDeleted: 2,
        mergedCommits: sessionList[0]?.mergedCommits || [],
      };
    }
    if (method === "GET" && url.includes("/crazy/sessions")) return { ok: true, sessions: sessionList };
    if (method === "GET" && url.includes("/war-room/messages")) return { ok: true, items: messages };
    if (method === "GET" && url.includes("/war-room/topics")) return { ok: true, topics: [] };
    if (method === "POST" && url.includes("/crazy/sessions") && !url.endsWith("/stop")) {
      const created = {
        id: "crazy_live_1",
        projectId: "proj_1",
        taskId: body.taskId || null,
        topicId: "crazy:live1",
        status: "running",
        sandboxBranch: "crazy/live1",
        baseCommit: "aaaabbbbcccc",
        sandboxHead: "ddddeeeeffff",
        currentRound: 1,
        guardrails: body.guardrails,
        roles: {
          chair: { id: "m_api", name: "DeepSeek-API", kind: "api" },
          worker: { id: "m_cli", name: "Codex-CLI", kind: "cli" },
          critic: { id: "m_api", name: "DeepSeek-API", kind: "api" },
          chronicler: { id: "m_api", name: "DeepSeek-API", kind: "api" },
        },
        rounds: [{ chair: { ok: true }, worker: null }],
        usage: { totalTokens: 4200, costUsd: 0.12, byRole: { chair: 1200, worker: 3000 } },
        mergedCommits: [{ subtaskId: "s1", workerBranch: "td/s1", sandboxBranch: "crazy/live1", commit: "ddddeeeeffff" }],
      };
      sessionList = [created];
      messages = [
        { id: "m1", topicId: "crazy:live1:r1", type: "DECISION", sender: "Chair", decisionAnswer: "use-sandbox", text: "仅写入沙箱", createdAt: "2026-12-26T06:10:00Z" },
      ];
      return { ok: true, session: created };
    }
    if (method === "POST" && url.endsWith("/stop")) {
      sessionList[0] = { ...sessionList[0], status: "stopped", haltCode: "USER_STOPPED", haltReason: body.reason };
      return { ok: true, session: sessionList[0] };
    }
    if (method === "GET" && url.includes("/changes")) {
      return { ok: true, changes: { files: [{ status: "M", path: "web/console/crazy-warroom.js" }] } };
    }
    return { ok: true };
  };

  const state = {
    currentProjectId: "proj_1",
    selectedTaskId: "",
    tasks: [],
    members: [
      { id: "m_api", name: "DeepSeek-API", kind: "api", enabled: true },
      { id: "m_cli", name: "Codex-CLI", kind: "cli", enabled: true },
      { id: "m_gui", name: "Gemini-GUI", kind: "gui", enabled: true },
    ],
  };

  const ctrl = createCrazyWarRoomController({
    api,
    state,
    currentProject: () => ({ id: "proj_1", name: "ProjectShow" }),
    setStatus: (msg) => statuses.push(msg),
    showDialog: (d) => { d.open = true; },
    onOpenTaskDiff: (id) => openedTaskDiffs.push(id),
  });
  t.after(() => ctrl.dispose());

  // 1. Open with no existing sessions -> defaults to guardrail launch tab
  await ctrl.open();
  const dialog = doc.getElementById("crazy-warroom-modal");
  assert.ok(dialog);
  assert.equal(dialog.open, true);

  const form = dialog.querySelector("form");
  assert.ok(form, "launch tab should render guardrail form");

  // GUI member must never appear in role selects
  const optionTexts = form.querySelectorAll("option").map((o) => o.textContent);
  assert.ok(optionTexts.some((txt) => txt.includes("@DeepSeek-API")));
  assert.ok(optionTexts.every((txt) => !txt.includes("Gemini-GUI")));

  // Empty goal shows error without calling POST
  await form.dispatch("submit");
  assert.ok(dialog.querySelector(".crazy-error"));
  assert.equal(apiCalls.filter((c) => c.method === "POST").length, 0);

  // Fill goal & submit launch
  const form2 = dialog.querySelector("form");
  form2.querySelector("textarea").value = "自治重构并补测试";
  await form2.dispatch("submit");

  const startCall = apiCalls.find((c) => c.method === "POST" && c.url.includes("/crazy/sessions"));
  assert.ok(startCall);
  assert.equal(startCall.body.goal, "自治重构并补测试");
  assert.equal(startCall.body.guardrails.maxRounds, 6);
  assert.equal(tbDot.hidden, false, "toolbar live indicator dot should be visible while running");

  // 2. Verify read-only war-room panel: 4 role cards, collapsed topic <details>, zero write forms/inputs
  assert.equal(dialog.querySelectorAll("[data-crazy-role]").length, 4);
  const topics = dialog.querySelectorAll("details");
  assert.equal(topics.length, 1);
  assert.equal(topics[0].dataset.topicId, "crazy:live1:r1");
  assert.equal(dialog.querySelectorAll("form").length, 0, "war-room view must stay strictly read-only");
  assert.equal(dialog.querySelectorAll("textarea").length, 0, "war-room view must contain no message composer");

  // 3. Live SSE war_room.message appends in real time
  ctrl.handleSseEvent("war_room.message", {
    id: "m2",
    projectId: "proj_1",
    topicId: "crazy:live1:r1",
    type: "VERDICT",
    sender: "Critic",
    payload: { outcome: "PASS" },
    text: "全检通过",
    createdAt: "2026-12-26T06:11:00Z",
  });
  assert.ok(dialog.textContent.includes("VERDICT=PASS"));

  // 4. Sandbox Diff review button (without taskId -> fetches /crazy/sessions/:id/diff and renders sandbox file stats + merged commits)
  const diffBtn = dialog.querySelector('[data-crazy-action="review-diff"]');
  assert.ok(diffBtn);
  await diffBtn.dispatch("click");
  assert.ok(apiCalls.some((c) => c.url.includes("/api/crazy/sessions/crazy_live_1/diff")));
  assert.ok(dialog.querySelector(".crazy-diff-files").textContent.includes("crazy/live1"));
  assert.ok(dialog.querySelector(".crazy-diff-files").textContent.includes("web/console/crazy-warroom.js"));

  // 5. Emergency brake calls POST /api/crazy/sessions/:id/stop
  const brakeBtn = dialog.querySelector('[data-crazy-action="brake"]');
  assert.ok(brakeBtn);
  assert.equal(brakeBtn.disabled, false);
  await brakeBtn.dispatch("click");
  assert.ok(apiCalls.some((c) => c.method === "POST" && c.url === "/api/crazy/sessions/crazy_live_1/stop"));
  assert.equal(tbDot.hidden, true, "toolbar dot hides after stop");
  assert.equal(dialog.querySelector('[data-crazy-action="brake"]').disabled, true);

  // 6. When session has taskId, Diff button delegates to onOpenTaskDiff
  sessionList[0] = { ...sessionList[0], taskId: "v4_1_crazy_live_ui" };
  await ctrl.refreshData();
  await dialog.querySelector('[data-crazy-action="review-diff"]').dispatch("click");
  assert.deepEqual(openedTaskDiffs, ["v4_1_crazy_live_ui"]);
  assert.equal(dialog.open, false);

  // 7. Fuse tripped SSE surfaces status message
  ctrl.handleSseEvent("crazy.fuse_tripped", { projectId: "proj_1", fuse: { file: "src/foo.js" } });
  assert.ok(statuses.some((s) => s.includes("src/foo.js")));
});

test("static contract: console.html, crazy-warroom.css, and thin main.js integration satisfy T64 budgets", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "web/console.html"), "utf8");
  const css = fs.readFileSync(path.join(REPO_ROOT, "web/console/crazy-warroom.css"), "utf8");
  const mainJs = fs.readFileSync(path.join(REPO_ROOT, "web/console/main.js"), "utf8");

  assert.match(html, /href="\/web\/console\/crazy-warroom\.css"/);
  assert.match(html, /id="btn-crazy-warroom"[^>]*data-dev-only="true"/);
  assert.match(html, /id="crazy-tb-dot"/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(mainJs, /import\(["']\/web\/console\/crazy-warroom\.js["']\)/);
  assert.ok(Buffer.byteLength(mainJs, "utf8") <= 204800, "main.js must stay within 200 KiB CI budget");
});
