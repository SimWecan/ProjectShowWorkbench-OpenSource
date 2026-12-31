import test from "node:test";
import assert from "node:assert/strict";

import {
  AI_DONE_LABEL,
  buildSubtreeQueuePlan,
  computeSubtreeLeafStats,
  hasChildren,
  collectSubtreeLeaves,
} from "../web/console/subtree-plan.js";
import {
  toggleCollapsedIds,
  bulkCollapsedIds,
  shouldRenderChildren,
  deriveTaskPill,
  readCollapsedIds,
  writeCollapsedIds,
  buildChevronElement,
} from "../web/console/tree-collapse.js";

const t = (id, parentId, status, extra = {}) => ({
  id, parentId, title: "任务 " + id, status, dependsOn: [], updatedAt: "2026-12-26T00:00:00.000Z", ...extra,
});

test("buildSubtreeQueuePlan: DFS 叶序 + 稳定拓扑排序 + 草稿/已完成/在途分流", () => {
  // 树：P -> [G1(A, C, draftD), B(blocked, dependsOn A), doneE]
  // 数组顺序故意与依赖顺序不完全一致：D 依赖 B，B 依赖 A，C 无依赖但排在 A 后
  const tasks = [
    t("P", null, "ready"),
    t("G1", "P", "ready"),
    t("A", "G1", "ready"),
    t("D", "G1", "draft", { dependsOn: ["B"] }),
    t("C", "G1", "ready"),
    t("B", "P", "blocked", { dependsOn: ["A"] }),
    t("E", "P", "done"),
    t("X", "P", "cancelled"),
  ];
  const plan = buildSubtreeQueuePlan(tasks, "P", { includeDraft: true });
  assert.equal(plan.ok, true);
  // DFS 原始叶序为 A, D, C, B（E/X 跳过）；内部依赖 D->B->A，所以 A 必须先出，随后 B，随后按剩余 DFS 序 D 在 B 后即可，C 的位置：
  // 算法每次取当前入度为 0 的 DFS 最小者：
  // 初始入度0: A（B 依赖 A，C 无依赖 -> 入度0 有 A 和 C！D 依赖 B）
  // 按「当前可执行集合中 DFS 最优先」语义：A 先 -> 解锁 B（B 在 DFS 中排在 C 后，C 原 DFS 序比 B 靠前！）
  const ids = plan.queue.map(q => q.taskId);
  const pos = id => ids.indexOf(id);
  assert.ok(pos("A") < pos("B"), "A 必须在 B 前");
  assert.ok(pos("B") < pos("D"), "B 必须在 D 前");
  assert.equal(plan.queue.length, 4);
  assert.deepEqual(plan.skipped.map(s => s.taskId), ["E", "X"]);
  assert.equal(plan.skipped[0].reason, "已完成，跳过");
  assert.equal(plan.skipped[1].reason, "已取消，跳过");

  // 不含草稿时 D 进 skipped
  const planNoDraft = buildSubtreeQueuePlan(tasks, "P", { includeDraft: false });
  assert.ok(!planNoDraft.queue.some(q => q.taskId === "D"));
  assert.ok(planNoDraft.skipped.some(s => s.taskId === "D"));

  // 队列项 externalDeps 只包含子树外未完成依赖
  const withExt = [
    t("P", null, "ready"),
    t("A", "P", "blocked", { dependsOn: ["EXT1", "EXT2"] }),
    t("B", "P", "running", { activeRunId: "run_01", supervision: { attemptId: "att-1" } }),
    t("C", "P", "pending_review"),
    t("EXT1", null, "ready"),
    t("EXT2", null, "done"),
  ];
  const p2 = buildSubtreeQueuePlan(withExt, "P");
  assert.deepEqual(p2.queue.find(q => q.taskId === "A").externalDeps, ["EXT1"]);
  assert.equal(p2.queue.find(q => q.taskId === "A").action, "execute");
  assert.equal(p2.queue.find(q => q.taskId === "B").action, "resume_running");
  assert.equal(p2.queue.find(q => q.taskId === "C").action, "await_review");

  // 循环依赖防御
  const cyclic = [t("P", null, "ready"), t("A", "P", "ready", { dependsOn: ["B"] }), t("B", "P", "ready", { dependsOn: ["A"] })];
  const pc = buildSubtreeQueuePlan(cyclic, "P");
  assert.equal(pc.ok, false);
  assert.match(pc.error, /循环依赖/);

  // 叶子节点无子节点返回空队列（由上层走普通单任务派工）
  assert.equal(collectSubtreeLeaves(tasks, "A").length, 0);
  assert.equal(hasChildren(tasks, "P"), true);
  assert.equal(hasChildren(tasks, "A"), false);
});

test("computeSubtreeLeafStats 与「完成AI」派生徽标口径与真实叶进度一致", () => {
  const tasks = [
    t("P", null, "ready"),
    t("A", "P", "done", { completionSource: "ai" }),
    t("B", "P", "done"), // 人工/历史完成
    t("X", "P", "cancelled"),
  ];
  const stats = computeSubtreeLeafStats(tasks, "P");
  assert.deepEqual({ done: stats.done, total: stats.total, aiDone: stats.aiDone }, { done: 2, total: 2, aiDone: 1 });
  assert.equal(tasks[0].status, "ready", "派生统计绝不修改父节点真实 status");

  const pPill = deriveTaskPill(tasks, tasks[0], "就绪");
  assert.equal(pPill.text, AI_DONE_LABEL);
  assert.equal(pPill.isAiDone, true);
  assert.equal(pPill.aggregate, true);

  const leafAi = deriveTaskPill(tasks, tasks[1], "已完成");
  assert.equal(leafAi.text, "完成AI");
  assert.equal(leafAi.isAiDone, true);

  const leafHuman = deriveTaskPill(tasks, tasks[2], "已完成");
  assert.equal(leafHuman.text, "已完成");
  assert.equal(leafHuman.isAiDone, false);
  assert.equal(leafHuman.isComplete, true);

  assert.equal(pPill.isComplete, true);

  // 全人工完成的父阶段不误标「完成AI」，但展示为「已完成」且底层 status 保持 ready（治理终审契约不破）
  const humanGroup = [t("HP", null, "ready"), t("H1", "HP", "done")];
  const humanPill = deriveTaskPill(humanGroup, humanGroup[0], "就绪");
  assert.equal(humanPill.isAiDone, false);
  assert.equal(humanPill.text, "已完成");
  assert.equal(humanPill.isComplete, true);
  assert.equal(humanPill.aggregate, true);
  assert.equal(humanGroup[0].status, "ready", "聚合展示绝不改写底层 status");

  // 有未完成叶子时不聚合显示完成AI，只显示自身真实状态
  const partial = [t("PP", null, "ready"), t("P1", "PP", "done", { completionSource: "ai" }), t("P2", "PP", "running")];
  const ppPill = deriveTaskPill(partial, partial[0], "进行中");
  assert.equal(ppPill.isAiDone, false);
  assert.equal(ppPill.text, "进行中");
  assert.equal(ppPill.isComplete, false);
  assert.equal(deriveTaskPill([], t("solo", null, "running"), "进行中").isComplete, false);
  assert.equal(deriveTaskPill([], t("soloDone", null, "done"), "已完成").isComplete, true);
});

test("折叠状态纯函数：切换不污染业务字段、持久化 GC、筛选穿透、批量收起已完成阶段", () => {
  const rawTasks = [
    t("P1", null, "ready", { runs: [{ id: "run_1" }] }),
    t("A", "P1", "failed"),
    t("B", "P1", "done"),
    t("P2", null, "ready"),
    t("C", "P2", "done"),
  ];
  const beforeSnapshot = JSON.stringify(rawTasks);

  let set = new Set();
  set = toggleCollapsedIds(set, "P1");
  assert.equal(set.has("P1"), true);
  assert.equal(shouldRenderChildren("P1", set, "all"), false);
  assert.equal(shouldRenderChildren("P1", set, "issue"), true, "筛选时临时穿透折叠");

  // localStorage 持久化与死 ID 垃圾回收
  const mem = new Map();
  const storage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v) };
  writeCollapsedIds(storage, "prj_1", new Set(["P1", "P2", "ghost_deleted"]));
  const restored = readCollapsedIds(storage, "prj_1", new Set(["P1", "P2"]));
  assert.deepEqual([...restored], ["P1", "P2"]);
  assert.equal(readCollapsedIds(storage, "prj_other", new Set(["P1"])).size, 0, "不同工程折叠状态互相隔离");

  // 全部收起 / 全部展开 / 收起已完成阶段
  const allCollapsed = bulkCollapsedIds("collapse_all", rawTasks, set);
  assert.deepEqual([...allCollapsed].sort(), ["P1", "P2"]);
  assert.equal(bulkCollapsedIds("expand_all", rawTasks, allCollapsed).size, 0);

  const doneCollapsed = bulkCollapsedIds("collapse_done", rawTasks, new Set(["P1"]));
  assert.deepEqual([...doneCollapsed].sort(), ["P1", "P2"], "收起已完成阶段保留已有 P1 收起并新增全完成的 P2");

  // 业务数据未被触碰
  assert.equal(JSON.stringify(rawTasks), beforeSnapshot);
});

test("chevron 组件：独立 aria-expanded、点击与键盘阻止冒泡、不误触详情卡或行选中", () => {
  // 极简 DOM 桩，验证事件 stopPropagation 与属性绑定
  function makeEl(tag) {
    return {
      tagName: tag.toUpperCase(),
      attrs: {}, dataset: {}, style: {}, children: [], textContent: "", className: "",
      listeners: {},
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      append(...kids) { this.children.push(...kids); },
      click() {
        const ev = { stopped: false, defaultPrevented: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.defaultPrevented = true; } };
        for (const fn of this.listeners.click || []) fn(ev);
        return ev;
      },
      keydown(key) {
        const ev = { key, repeat: false, isComposing: false, keyCode: 0, stopped: false, defaultPrevented: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.defaultPrevented = true; } };
        for (const fn of this.listeners.keydown || []) fn(ev);
        return ev;
      },
    };
  }
  const doc = { createElement: makeEl };
  let toggles = 0;
  let rowClicks = 0;
  const chevron = buildChevronElement(doc, {
    task: { id: "P1", title: "大节点" },
    childCount: 5,
    collapsed: false,
    bypassedByFilter: false,
    onToggle: () => { toggles += 1; },
  });
  assert.equal(chevron.attrs.role, "button");
  assert.equal(chevron.attrs["aria-expanded"], "true");
  assert.equal(chevron.textContent, "▾");
  assert.match(chevron.title, /收起 5 个子任务/);

  const cEv = chevron.click();
  assert.equal(cEv.stopped, true, "点击必须 stopPropagation，避免冒泡到行按钮触发详情卡切换");
  assert.equal(toggles, 1);
  assert.equal(rowClicks, 0);

  const kEv = chevron.keydown("Enter");
  assert.equal(kEv.stopped, true);
  assert.equal(kEv.defaultPrevented, true);
  assert.equal(toggles, 2);

  const spaceEv = chevron.keydown(" ");
  assert.equal(spaceEv.stopped, true);
  assert.equal(toggles, 3);

  // 收起态外观与筛选临时穿透提示
  const closed = buildChevronElement(doc, { task: { id: "P1", title: "大节点" }, childCount: 5, collapsed: true, bypassedByFilter: false, onToggle: () => {} });
  assert.equal(closed.attrs["aria-expanded"], "false");
  assert.equal(closed.textContent, "▸");
  assert.match(closed.title, /展开 5 个子任务/);

  const bypass = buildChevronElement(doc, { task: { id: "P1", title: "大节点" }, childCount: 5, collapsed: true, bypassedByFilter: true, onToggle: () => {} });
  assert.equal(bypass.attrs["aria-expanded"], "true", "筛选穿透时视觉为展开，但底层 collapsed 状态未被改写");
  assert.match(bypass.title, /筛选中临时展开/);
});

test("前后端子树计划实现同源一致性：服务端自包含 subtree-plan.mjs 与前端 subtree-plan.js 输出完全一致", async () => {
  const serverPlan = await import("../server/orchestrator/subtree-plan.mjs");
  const trees = [
    [t("P", null, "ready"), t("A", "P", "ready"), t("B", "P", "blocked", { dependsOn: ["A"] }), t("C", "P", "draft", { dependsOn: ["B"] })],
    [t("P", null, "ready"), t("G", "P", "ready"), t("L1", "G", "done"), t("L2", "G", "running"), t("L3", "P", "pending_review"), t("L4", "P", "cancelled")],
    [t("P", null, "ready"), t("A", "P", "blocked", { dependsOn: ["EXT"] }), t("B", "P", "verify_failed"), t("EXT", null, "ready")],
  ];
  for (const tree of trees) {
    for (const includeDraft of [true, false]) {
      assert.deepEqual(serverPlan.buildSubtreeQueuePlan(tree, "P", { includeDraft }), buildSubtreeQueuePlan(tree, "P", { includeDraft }));
    }
  }
});

test("长逆序链解锁后按原叶序插队，前后端一致，循环仍阻止派工", async () => {
  const server = await import("../server/orchestrator/subtree-plan.mjs");
  const tasks = Array.from({ length: 3000 }, (_, i) => ({
    id: String(i), parentId: "root", status: "ready", dependsOn: i < 2999 ? [String(i + 1)] : [],
  }));
  tasks.push({ id: "tail", parentId: "root", status: "ready" });
  const expected = [...tasks.slice(0, -1).reverse().map(t => t.id), "tail"];
  for (const plan of [buildSubtreeQueuePlan, server.buildSubtreeQueuePlan]) {
    assert.deepEqual(plan(tasks, "root").queue.map(q => q.taskId), expected);
    const cyclic = tasks.map(t => t.id === "1" ? { ...t, dependsOn: ["0"] } : t);
    assert.deepEqual(plan(cyclic, "root").cycleTaskIds, ["0", "1"]);
  }
});
