/**
 * orchestrator/graph.mjs — 项目进度树 + 跨节点依赖 DAG（Kahn 环检测与真实叶进度汇总）
 */

export function validateTaskGraph(tasks) {
  const errors = [];
  const byId = new Map();
  for (const t of tasks) {
    if (!t || typeof t.id !== "string" || !t.id.trim()) {
      errors.push("存在缺少 id 的任务节点");
      continue;
    }
    if (["__root__", "__proto__", ".", ".."].includes(t.id) || /[\/\\\u0000-\u001f]/.test(t.id)) {
      errors.push(`任务 id 无效: ${t.id}`);
    }
    if (byId.has(t.id)) {
      errors.push(`重复的任务 id: ${t.id}`);
      continue;
    }
    byId.set(t.id, t);
  }

  // 1. 校验父节点与依赖节点存在性，并检测父子环
  for (const t of byId.values()) {
    if (t.parentId) {
      if (t.parentId === t.id) errors.push(`任务 ${t.id} 不能将自身设为父节点`);
      else if (!byId.has(t.parentId)) errors.push(`任务 ${t.id} 的父节点不存在: ${t.parentId}`);
    }
    for (const dep of t.dependsOn || []) {
      if (dep === t.id) errors.push(`任务 ${t.id} 不能依赖自身`);
      else if (!byId.has(dep)) errors.push(`任务 ${t.id} 的前置依赖不存在: ${dep}`);
    }
  }

  // 父链和 dependsOn 是两张独立的图。每条父链只遍历一次，在递归汇总进度前拒绝环。
  const checked = new Set();
  for (const id of byId.keys()) {
    if (checked.has(id)) continue;
    const chain = new Set();
    let cursor = id;
    while (cursor && byId.has(cursor) && !checked.has(cursor)) {
      if (chain.has(cursor)) {
        errors.push(`检测到父子关系循环: ${cursor}`);
        break;
      }
      chain.add(cursor);
      cursor = byId.get(cursor).parentId;
    }
    for (const visited of chain) checked.add(visited);
  }

  // 2. Kahn 拓扑排序检测跨节点依赖环
  const inDegree = new Map();
  const adj = new Map();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const t of byId.values()) {
    for (const dep of t.dependsOn || []) {
      if (!byId.has(dep) || dep === t.id) continue;
      adj.get(dep).push(t.id);
      inDegree.set(t.id, inDegree.get(t.id) + 1);
    }
  }

  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length) {
    const cur = queue.shift();
    visited += 1;
    for (const next of adj.get(cur) || []) {
      const nd = inDegree.get(next) - 1;
      inDegree.set(next, nd);
      if (nd === 0) queue.push(next);
    }
  }
  if (visited !== byId.size) {
    const cycleNodes = [...inDegree.entries()].filter(([, d]) => d > 0).map(([id]) => id);
    errors.push(`检测到循环依赖: ${cycleNodes.join(", ")}`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 计算项目树真实叶任务进度：
 * - 已取消任务（cancelled）不计入有效叶任务总数；
 * - 父节点仅汇总后代叶任务，不伪造主观百分比。
 */
export function computeTreeProgress(tasks) {
  const childrenByParent = new Map();
  for (const t of tasks) {
    const p = t.parentId || "__root__";
    if (!childrenByParent.has(p)) childrenByParent.set(p, []);
    childrenByParent.get(p).push(t);
  }

  const isGroup = (id) => (childrenByParent.get(id)?.length || 0) > 0;
  const leaves = tasks.filter((t) => !isGroup(t.id) && t.status !== "cancelled");

  const summary = {
    doneLeaves: leaves.filter((t) => t.status === "done").length,
    validLeaves: leaves.length,
    blocked: leaves.filter((t) => t.status === "blocked").length,
    waitingUser: leaves.filter((t) => t.status === "waiting_user").length,
    pendingReview: leaves.filter((t) => t.status === "pending_review").length,
    verifyFailed: leaves.filter((t) => t.status === "verify_failed").length,
    byParent: {},
  };

  function collectLeaves(nodeId) {
    const kids = childrenByParent.get(nodeId) || [];
    if (!kids.length) return [];
    const out = [];
    for (const k of kids) {
      if (isGroup(k.id)) out.push(...collectLeaves(k.id));
      else if (k.status !== "cancelled") out.push(k);
    }
    return out;
  }

  for (const t of tasks) {
    if (!isGroup(t.id)) continue;
    const desc = collectLeaves(t.id);
    summary.byParent[t.id] = {
      done: desc.filter((x) => x.status === "done").length,
      total: desc.length,
    };
  }

  return summary;
}

/**
 * 依赖满足时自动把 blocked 任务解锁为 ready，返回被解锁的任务 ID 列表
 */
export function unlockSatisfiedTasks(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const unlocked = [];
  for (const t of tasks) {
    if (t.status !== "blocked") continue;
    const deps = t.dependsOn || [];
    const allDone = deps.every((d) => byId.get(d)?.status === "done");
    if (allDone) {
      t.status = "ready";
      unlocked.push(t.id);
    }
  }
  return unlocked;
}

/** 直接下游按任务树原顺序返回，不展开传递依赖，也不将父子关系视为依赖。 */
export function listDirectDependents(tasks = [], taskId = "") {
  const source = tasks.find(task => task?.id === taskId);
  if (!source) return [];
  return tasks.filter(task => task && task.id !== taskId && task.projectId === source.projectId &&
    Array.isArray(task.dependsOn) && task.dependsOn.includes(taskId));
}

const DOMINO_ELIGIBLE_STATUSES = new Set(["draft", "ready", "blocked"]);

/**
 * P6.4 多米诺解锁纯函数：
 * 当 completedTaskId 变为 done 时，找出所有满足以下全部条件的下游任务：
 * 1. completedTaskId 是其直接依赖（dependsOn 包含 completedTaskId）；
 * 2. 它的全部 dependsOn 当前均已为 done；
 * 3. 它自身仍处于 draft / ready / blocked（排除 done / cancelled / running 等状态）。
 */
export function computeNewlyUnlockedTasks(tasks = [], completedTaskId = "") {
  const targetId = String(completedTaskId || "").trim();
  if (!targetId || !Array.isArray(tasks) || !tasks.length) return [];

  const byId = new Map();
  for (const t of tasks) {
    if (t && typeof t.id === "string" && t.id) byId.set(t.id, t);
  }
  const completed = byId.get(targetId);
  if (!completed || completed.status !== "done") return [];

  const newlyUnlocked = [];
  for (const t of tasks) {
    if (!t || t.id === targetId) continue;
    if (!DOMINO_ELIGIBLE_STATUSES.has(t.status)) continue;
    const deps = Array.isArray(t.dependsOn) ? t.dependsOn.filter(Boolean) : [];
    if (!deps.length || !deps.includes(targetId)) continue;
    if (deps.every((depId) => byId.get(depId)?.status === "done")) {
      newlyUnlocked.push(t);
    }
  }
  return newlyUnlocked;
}
