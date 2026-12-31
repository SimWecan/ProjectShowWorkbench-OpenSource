// 子树批次执行序列规划与叶子统计纯函数（浏览器与 Node 服务端共享，绝不修改传入 task 对象）。
export const AI_DONE_LABEL = "完成AI";
export const BATCH_APPROVAL_MODES = Object.freeze({
  AUTO: "batch_auto_verify",
  MANUAL: "manual_review",
});

export function buildChildrenMap(tasks) {
  const map = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const key = t?.parentId || "__root__";
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(t);
  }
  return map;
}

export function hasChildren(tasks, taskId) {
  return (Array.isArray(tasks) ? tasks : []).some(t => t?.parentId === taskId);
}

export function collectSubtreeLeaves(tasks, rootId, childrenMap = null) {
  const cmap = childrenMap || buildChildrenMap(tasks);
  const out = [];
  const visit = (pid) => {
    for (const child of cmap.get(pid) || []) {
      if ((cmap.get(child.id) || []).length) visit(child.id);
      else out.push(child);
    }
  };
  visit(rootId);
  return out;
}

export function computeSubtreeLeafStats(tasks, rootId, childrenMap = null) {
  const leaves = collectSubtreeLeaves(tasks, rootId, childrenMap).filter(l => l.status !== "cancelled");
  let done = 0, running = 0, pendingReview = 0, issue = 0, aiDone = 0;
  for (const l of leaves) {
    if (l.status === "done") {
      done += 1;
      if (l.completionSource === "ai") aiDone += 1;
    } else if (l.status === "running" || l.status === "waiting_user") running += 1;
    else if (l.status === "pending_review") pendingReview += 1;
    if (["blocked", "verify_failed", "merge_conflict", "failed", "disconnected"].includes(l.status)) issue += 1;
  }
  return { done, total: leaves.length, running, pendingReview, issue, aiDone };
}

export function buildSubtreeQueuePlan(tasks, rootId, { includeDraft = true } = {}) {
  const all = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(all.map(t => [t.id, t]));
  const leaves = collectSubtreeLeaves(all, rootId);
  const skipped = [];
  const candidates = [];

  for (const leaf of leaves) {
    const base = { taskId: leaf.id, title: leaf.title || leaf.id, status: leaf.status };
    if (leaf.status === "done") skipped.push({ ...base, reason: "已完成，跳过" });
    else if (leaf.status === "cancelled") skipped.push({ ...base, reason: "已取消，跳过" });
    else if (leaf.status === "draft" && !includeDraft) skipped.push({ ...base, reason: "草稿节点未勾选包含" });
    else if (leaf.guiQueue) return { ok: false, error: `「${base.title}」正在等待窗口，请先从该任务详情移出队列再启动批次` };
    else candidates.push(leaf);
  }

  // Kahn 拓扑排序。用叶序下标作最小堆键，新解锁的靠前任务优先。
  const qSet = new Set(candidates.map(t => t.id));
  const next = new Map(), ready = [], ordered = [];
  function enqueue(i) {
    let k = ready.length;
    while (k > 0) {
      const parent = (k - 1) >> 1;
      if (ready[parent] <= i) break;
      ready[k] = ready[parent];
      k = parent;
    }
    ready[k] = i;
  }
  const pending = candidates.map((t, i) => {
    let count = 0;
    for (const id of Array.isArray(t.dependsOn) ? t.dependsOn : []) {
      if (!qSet.has(id)) continue;
      if (!next.has(id)) next.set(id, []);
      next.get(id).push(i);
      count++;
    }
    if (!count) enqueue(i);
    return count;
  });
  while (ready.length) {
    const task = candidates[ready[0]], last = ready.pop();
    if (ready.length) {
      let k = 0;
      while (2 * k + 1 < ready.length) {
        let child = 2 * k + 1;
        if (ready[child + 1] < ready[child]) child++;
        if (last <= ready[child]) break;
        ready[k] = ready[child];
        k = child;
      }
      ready[k] = last;
    }
    ordered.push(task);
    for (const i of next.get(task.id) || []) if (--pending[i] === 0) enqueue(i);
  }
  if (ordered.length < candidates.length) {
    const cycleIds = candidates.filter((_, i) => pending[i]).map(t => t.id);
    return { ok: false, error: `批次内存在循环依赖，无法确定顺序（涉及：${cycleIds.join(", ")}）`, cycleTaskIds: cycleIds };
  }
  const queue = ordered.map((leaf, index) => {
    const deps = Array.isArray(leaf.dependsOn) ? leaf.dependsOn : [];
    const externalDeps = deps.filter(d => !qSet.has(d) && byId.get(d)?.status !== "done");
    let action = "execute";
    if (leaf.status === "running" || leaf.status === "waiting_user") action = "resume_running";
    else if (leaf.status === "pending_review") action = "await_review";
    return {
      taskId: leaf.id,
      title: leaf.title || leaf.id,
      seq: index + 1,
      status: leaf.status,
      dependsOn: [...deps],
      externalDeps,
      action,
    };
  });

  return {
    ok: true,
    queue,
    skipped,
    executableCount: queue.length,
    skipCount: skipped.length,
    leafStats: computeSubtreeLeafStats(all, rootId),
  };
}
