import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { createTreeCollapseController } from "../web/console/tree-collapse.js";
import { findRootBatch, requestBatchSkip, batchStatusLabel, batchItemLabel, guiSessionMemberForm } from "../web/console/tree-batch-ui.js";
import { createTaskInteractions } from "../web/console/task-interactions.js";

test("guiSessionMemberForm：新增 GUI 成员弹窗默认选中串行依次执行，读取下拉值正确", () => {
  const els = {
    "row-gui-sessions": { style: {} },
    "f-gui-max": { value: "" },
    "f-gui-queue": { checked: false },
    "f-gui-multi": { value: "true" },
  };
  const byId = id => els[id];
  guiSessionMemberForm("fill", byId, { existing: null });
  assert.equal(els["f-gui-multi"].value, "false", "新建成员表单默认串行");
  assert.equal(els["f-gui-max"].value, 3);
  assert.equal(els["f-gui-queue"].checked, true);

  guiSessionMemberForm("fill", byId, { existing: { supportsMultiWindowConcurrent: true, maxConcurrentGuiSessions: 2 } });
  assert.equal(els["f-gui-multi"].value, "true", "显式开启多窗口的已有成员回显 true");

  const p1 = {};
  els["f-gui-multi"].value = "false";
  guiSessionMemberForm("read", byId, { kind: "gui", payload: p1 });
  assert.equal(p1.supportsMultiWindowConcurrent, false);

  const p2 = {};
  els["f-gui-multi"].value = "true";
  guiSessionMemberForm("read", byId, { kind: "gui", payload: p2 });
  assert.equal(p2.supportsMultiWindowConcurrent, true);

  const p3 = {};
  guiSessionMemberForm("read", byId, { kind: "api", payload: p3 });
  assert.deepEqual(p3, {}, "非 GUI 类型不写入多窗口字段");
});

test("createTreeCollapseController：按工程隔离、持久化、远端合并补充与服务端同步防抖", () => {
  const mem = new Map();
  const storage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v) };
  const tasksByProj = {
    p1: [{ id: "g1", parentId: null }, { id: "c1", parentId: "g1" }],
    p2: [{ id: "g2", parentId: null }, { id: "c2", parentId: "g2" }],
    p3: [{ id: "x3", parentId: null }],
  };
  let currentPid = "p1";
  const changes = [];
  const remoteSync = [];
  const ctrl = createTreeCollapseController({
    storage,
    getProjectId: () => currentPid,
    getTasks: () => tasksByProj[currentPid],
    onChange: () => changes.push(1),
    onSyncRemote: (pid, list) => remoteSync.push({ pid, list }),
    syncDelayMs: 10,
  });

  ctrl.toggle("g1");
  assert.equal(ctrl.isCollapsed("g1"), true);
  assert.equal(ctrl.current().has("g2"), false);
  currentPid = "p2";
  assert.equal(ctrl.isCollapsed("g1"), false, "切换工程后折叠状态隔离");
  ctrl.bulk("collapse_all");
  assert.equal(ctrl.isCollapsed("g2"), true);
  currentPid = "p1";
  assert.equal(ctrl.isCollapsed("g1"), true, "切回原工程折叠状态恢复");

  // 服务端下发：本地已有手动设置的不覆盖，本地没有记录的新工程补齐
  ctrl.hydrateFromServer({ p1: [], p3: ["x3"] });
  assert.equal(ctrl.isCollapsed("g1"), true, "本地手动折叠不被服务端空数组覆盖");
  currentPid = "p3";
  ctrl.hydrateFromServer({ p3: ["x3"] });
  assert.deepEqual([...ctrl.current()], ["x3"], "p3 本地补齐服务端折叠集合并保留有效 ID");

  return new Promise(resolve => setTimeout(() => {
    assert.ok(remoteSync.length >= 2);
    assert.deepEqual(remoteSync.find(x => x.pid === "p1")?.list, ["g1"]);
    assert.ok(remoteSync.find(x => x.pid === "p2"), "快速切换工程时两个工程的同步都不会被互相取消");
    ctrl.dispose();
    resolve();
  }, 30));
});

test("requestBatchSkip：级联依赖二次确认，拒绝则不发送第二次请求", async () => {
  const calls = [];
  const api = async (_m, url, body) => {
    calls.push({ url, body });
    if (!body.confirm) throw Object.assign(new Error("跳过 A 将同时跳过 B、C，确认继续？"), { details: { code: "CASCADE_SKIP_CONFIRM_REQUIRED", affectedTaskIds: ["b", "c"] } });
    return { ok: true, confirmed: true };
  };

  const r1 = await requestBatchSkip(api, "sb1", () => false);
  assert.equal(r1.cancelled, true);
  assert.equal(calls.length, 1, "用户取消级联跳过时绝不发送确认请求");

  const r2 = await requestBatchSkip(api, "sb1", (msg) => { assert.match(msg, /同时跳过/); return true; });
  assert.equal(r2.confirmed, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.confirm, true);

  // 非级联错误不吞掉直接抛出
  await assert.rejects(requestBatchSkip(async () => { throw new Error("网络断开"); }, "sb1", () => true), /网络断开/);
});

test("批次标签与根批次查找优先级：活跃批次优先于历史已完成批次", () => {
  assert.equal(batchStatusLabel("active"), "执行中");
  assert.equal(batchItemLabel("done"), "完成AI");
  assert.equal(batchItemLabel("awaiting_review"), "待验收");
  const batches = [
    { id: "b_old", rootTaskId: "P", status: "completed", createdAt: "2026-12-20T00:00:00Z" },
    { id: "b_new", rootTaskId: "P", status: "paused", createdAt: "2026-12-25T00:00:00Z" },
  ];
  assert.equal(findRootBatch(batches, "P").id, "b_new");
  assert.equal(findRootBatch(batches, "P", { activeOnly: true }).id, "b_new");
  assert.equal(findRootBatch(batches, "P_other", { activeOnly: true }), null);
});

test("控制台 main.js 接线静态契约：左栏 chevron 与详情 aria 分离、筛选穿透、完成AI 徽标、批次事件与入口", () => {
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const interactionsJs = fs.readFileSync(new URL("../web/console/task-interactions.js", import.meta.url), "utf8");
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");

  assert.match(mainJs, /import\("\/web\/console\/tree-collapse\.js"\)/);
  assert.match(mainJs, /import\("\/web\/console\/subtree-plan\.js"\)/);
  assert.match(mainJs, /import\("\/web\/console\/tree-batch-ui\.js"\)/);
  assert.match(mainJs, /import\("\/web\/console\/task-interactions\.js"\)/);
  assert.match(html, /data-tree-bulk-menu="1"/);

  const treeBlock = mainJs.match(/const collapsedSet = collapseController\.current\(byTask\);[\s\S]*?function refreshFiles/)?.[0] || "";
  assert.ok(treeBlock, "折叠渲染复用当前任务索引");
  assert.match(treeBlock, /buildChevronElement\(document/);
  assert.match(treeBlock, /btn\.setAttribute\("aria-expanded", String\(state\.detailTaskId === t\.id\)\)/, "行本体 aria-expanded 继续绑详情卡，不与折叠混用");
  assert.match(treeBlock, /shouldRenderChildren\(t\.id, collapsedSet, activeFilter\)/);
  assert.match(treeBlock, /deriveTaskPill\(state\.tasks, t, taskLabel\(t\), childrenByParent\)/);
  assert.match(treeBlock, /treeBatchUi\.badgeForRoot\(t\.id\)/);

  assert.match(interactionsJs, /treeBatchUi\.openDispatchDialog\(cur, \{ onSingleDispatch: runSingleDispatch \}\)/);
  assert.match(interactionsJs, /treeBatchUi\.panelForTask\(cur\)/);
  assert.match(mainJs, /subtree\.batch_started/);
  assert.match(mainJs, /api\("POST", "\/api\/ui\/layout", \{ treeCollapsedByProject/);

  // 详情卡内不得出现直接绕过批次的 /merge 或 /approve 调用（延续 P3.3 隔离契约）
  const detailsBlock = interactionsJs.match(/function buildTaskDetails\(cur\)[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(detailsBlock);
  assert.doesNotMatch(detailsBlock, /\/merge\b|\/approve\b/);
});

test("createTaskInteractions 运行时：规范成员名解析、详情卡渲染与右键菜单按状态分流", () => {
  const mkEl = (tag = "div") => ({
    tagName: tag.toUpperCase(), className: "", textContent: "", title: "", value: "",
    style: {}, dataset: {}, attrs: {}, children: [], listeners: new Map(), isConnected: true,
    offsetWidth: 220, offsetHeight: 140,
    classList: {
      set: new Set(),
      add(k) { this.set.add(k); },
      remove(k) { this.set.delete(k); },
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener(ev, fn) { (this.listeners.get(ev) || this.listeners.set(ev, []).get(ev)).push(fn); },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(n) { this.children.push(n); return n; },
    remove() { this.removed = true; },
    contains() { return false; },
    getBoundingClientRect: () => ({ left: 40, right: 200, top: 80, bottom: 110, width: 160, height: 30 }),
  });
  const body = mkEl("body");
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {
    body,
    createElement: (tag) => mkEl(tag),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {} };
  try {
    const state = {
      currentProjectId: "p1",
      selectedTaskId: "",
      detailTaskId: "",
      bubbleTaskId: "",
      bubbleData: null,
      bubbleLoading: false,
      tasks: [
        { id: "t_ready", title: "待派工任务", status: "ready", assignee: "m_cli", contract: { goal: "测试目标", allowedPaths: ["web/**"] }, runs: [] },
        { id: "t_done", title: "已完成任务", status: "done", assignee: "m_gui", contract: { goal: "完成" }, runs: [] },
        { id: "t_rev", title: "待审核任务", status: "pending_review", assignee: "m_gui", contract: { goal: "审阅" }, runs: [] },
      ],
      members: [
        { id: "m_gui", name: "Gemini", kind: "gui", enabled: true },
        { id: "m_cli", name: "Antigravity", kind: "cli", enabled: true, hiddenCard: true, canonicalMemberId: "m_gui" },
      ],
    };
    const affinityLoaded = [];
    let affinityCleared = 0;
    const ti = createTaskInteractions({
      state,
      api: async () => ({ review: { fileStats: [], totalAdded: 0, totalDeleted: 0 } }),
      setStatus() {},
      renderIcon() {},
      treeBatchUi: { panelForTask: () => null, guiQueuePanel: () => null, openDispatchDialog() {} },
      refreshProjectData: async () => {},
      renderTasksAndBoard() {},
      openTaskReviewFromBoard: async () => {},
      showTaskDetails() {},
      toggleTaskDetails() {},
      loadModelAffinity: (id) => affinityLoaded.push(id),
      clearModelAffinity: () => { affinityCleared++; },
      getReviewPanel: () => null,
      getFlowLines: () => null,
      getWorkerBoard: () => null,
    });

    assert.equal(ti.assigneeDisplayName(state.tasks[0]), "@Gemini", "伴生隐藏成员应折叠为规范成员显示名");
    assert.equal(ti.assigneeDisplayName({ assignee: null }), "未分配");

    const card = ti.buildTaskDetails(state.tasks[0]);
    assert.equal(card.className, "task-details");
    assert.ok(card.children.length >= 3);

    const anchor = mkEl("button");
    ti.openTaskAiPopover(state.tasks[0], anchor);
    assert.equal(body.children.at(-1).dataset.menuKind, "dispatch");
    assert.deepEqual(affinityLoaded, ["t_ready"]);

    ti.openTaskAiPopover(state.tasks[1], anchor);
    assert.equal(body.children.at(-1).dataset.menuKind, "history");
    assert.deepEqual(affinityLoaded, ["t_ready"], "历史菜单不得触发模型推荐请求");

    ti.openTaskAiPopover(state.tasks[2], anchor);
    assert.equal(body.children.at(-1).dataset.menuKind, "review");
    assert.deepEqual(affinityLoaded, ["t_ready"], "审核菜单不得触发模型推荐请求");

    ti.closeTaskAiPopover();
    assert.ok(affinityCleared >= 4);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});
