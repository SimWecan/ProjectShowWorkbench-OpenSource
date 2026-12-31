export const DOMINO_ELIGIBLE_STATUSES = new Set(["draft", "ready", "blocked"]);
export const DOMINO_STAGGER_MS = 140;
export const DOMINO_DURATION_MS = 3400;

export function computeLocalDominoUnlocks(prevTasks = [], nextTasks = []) {
  if (!Array.isArray(prevTasks) || !prevTasks.length || !Array.isArray(nextTasks) || !nextTasks.length) return [];
  const prevById = new Map(prevTasks.filter((t) => t?.id).map((t) => [t.id, t]));
  const nextById = new Map(nextTasks.filter((t) => t?.id).map((t) => [t.id, t]));
  const newlyCompleted = nextTasks.filter((t) => t?.id && t.status === "done" && prevById.get(t.id) && prevById.get(t.id).status !== "done");
  if (!newlyCompleted.length) return [];
  const events = [];
  for (const completed of newlyCompleted) {
    const unlockedTasks = [];
    for (const cand of nextTasks) {
      if (!cand?.id || cand.id === completed.id || !DOMINO_ELIGIBLE_STATUSES.has(cand.status)) continue;
      const deps = Array.isArray(cand.dependsOn) ? cand.dependsOn.filter(Boolean) : [];
      if (!deps.length || !deps.includes(completed.id)) continue;
      if (deps.every((d) => nextById.get(d)?.status === "done")) {
        unlockedTasks.push({ id: cand.id, title: cand.title, status: cand.status, parentId: cand.parentId || null, assignee: cand.assignee || null, dependsOn: [...deps] });
      }
    }
    if (unlockedTasks.length) events.push({ completedTaskId: completed.id, completedTitle: completed.title, unlockedTasks });
  }
  return events;
}

export function buildDominoAnimationPlan(unlockedTasks = [], { staggerMs = DOMINO_STAGGER_MS, durationMs = DOMINO_DURATION_MS, reducedMotion = false } = {}) {
  const list = Array.isArray(unlockedTasks) ? unlockedTasks.filter((t) => t && t.id) : [];
  const step = reducedMotion ? 0 : Math.max(0, Number(staggerMs) || 0);
  const dur = Math.max(400, Number(durationMs) || DOMINO_DURATION_MS);
  return list.map((task, index) => ({ taskId: task.id, title: task.title || task.id, delayMs: index * step, durationMs: dur, animated: !reducedMotion }));
}

export function createDominoGlowController({
  getTreeContainer = () => document.getElementById("task-tree-box"),
  onUnlocked = () => {},
  staggerMs = DOMINO_STAGGER_MS,
  durationMs = DOMINO_DURATION_MS,
} = {}) {
  const activeGlows = new Map(); // taskId -> { delayMs, timerId }
  const recentKeys = new Map(); // dedupeKey -> expiresAt
  let lastProjectId = "";
  let lastSnapshot = [];

  function prefersReducedMotion() {
    return typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function pruneRecent(now = Date.now()) {
    for (const [k, exp] of recentKeys.entries()) {
      if (exp <= now) recentKeys.delete(k);
    }
  }

  function applyRowClass(taskId, delayMs) {
    const container = getTreeContainer?.();
    if (!container) return;
    const row = container.querySelector(`.task-row[data-task-id="${CSS.escape(taskId)}"]`);
    if (!row) return;
    row.style.setProperty("--domino-delay", `${delayMs}ms`);
    row.classList.remove("is-domino-unlocked");
    // 强制重排以允许同一节点再次触发光晕
    void row.offsetWidth;
    row.classList.add("is-domino-unlocked");
  }

  function clearRowClass(taskId) {
    const container = getTreeContainer?.();
    if (!container) return;
    const row = container.querySelector(`.task-row[data-task-id="${CSS.escape(taskId)}"]`);
    if (!row) return;
    row.classList.remove("is-domino-unlocked");
    row.style.removeProperty("--domino-delay");
  }

  function trigger({ projectId = "", completedTaskId = "", completedTitle = "", unlockedTasks = [] } = {}) {
    if (!Array.isArray(unlockedTasks) || !unlockedTasks.length) return [];
    const now = Date.now();
    pruneRecent(now);
    const ids = unlockedTasks.map((t) => t.id).filter(Boolean).sort();
    const dedupeKey = `${projectId}:${completedTaskId}:${ids.join(",")}`;
    if (recentKeys.has(dedupeKey)) return [];
    recentKeys.set(dedupeKey, now + 5000);

    const reducedMotion = prefersReducedMotion();
    const plan = buildDominoAnimationPlan(unlockedTasks, { staggerMs, durationMs, reducedMotion });

    for (const item of plan) {
      const prev = activeGlows.get(item.taskId);
      if (prev?.timerId) clearTimeout(prev.timerId);
      applyRowClass(item.taskId, item.delayMs);
      const timerId = setTimeout(() => {
        activeGlows.delete(item.taskId);
        clearRowClass(item.taskId);
      }, item.delayMs + item.durationMs);
      activeGlows.set(item.taskId, { delayMs: item.delayMs, timerId });
    }

    onUnlocked({
      projectId,
      completedTaskId,
      completedTitle,
      unlockedTasks,
      plan,
    });
    return plan;
  }

  function reapplyToDom() {
    if (!activeGlows.size) return;
    const container = getTreeContainer?.();
    if (!container) return;
    for (const [taskId, entry] of activeGlows.entries()) {
      const row = container.querySelector(`.task-row[data-task-id="${CSS.escape(taskId)}"]`);
      if (row) {
        row.style.setProperty("--domino-delay", `${entry.delayMs}ms`);
        row.classList.add("is-domino-unlocked");
      }
    }
  }

  function syncTaskSnapshot(projectId, nextTasks = []) {
    const pid = String(projectId || "");
    const cloned = Array.isArray(nextTasks)
      ? nextTasks.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          parentId: t.parentId || null,
          assignee: t.assignee || null,
          dependsOn: Array.isArray(t.dependsOn) ? [...t.dependsOn] : [],
        }))
      : [];
    if (pid !== lastProjectId) {
      clear();
      lastProjectId = pid;
      lastSnapshot = cloned;
      return [];
    }
    const events = computeLocalDominoUnlocks(lastSnapshot, cloned);
    lastSnapshot = cloned;
    for (const ev of events) {
      trigger({ projectId: pid, ...ev });
    }
    return events;
  }

  function clear() {
    for (const [taskId, entry] of activeGlows.entries()) {
      if (entry?.timerId) clearTimeout(entry.timerId);
      clearRowClass(taskId);
    }
    activeGlows.clear();
    recentKeys.clear();
    lastSnapshot = [];
  }

  return {
    trigger,
    reapplyToDom,
    syncTaskSnapshot,
    clear,
    hasActiveGlow: (taskId) => activeGlows.has(taskId),
  };
}
