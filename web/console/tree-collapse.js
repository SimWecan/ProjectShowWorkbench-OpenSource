// 任务树折叠视图纯状态与轻量 chevron 构建（纯视图状态，绝不触碰任务业务字段或任务树 HTML 文件）。
import { AI_DONE_LABEL, computeSubtreeLeafStats, buildChildrenMap } from "./subtree-plan.js";

export const TREE_COLLAPSE_STORAGE_PREFIX = "ps-tree-collapsed:";

export function computeTreeMotionDuration(deltaRows = 0, reducedMotion = false) {
  if (reducedMotion || !Number.isFinite(deltaRows) || deltaRows <= 0) return 0;
  return Math.round(Math.min(220, Math.max(120, 108 + deltaRows * 14)));
}

export function toggleCollapsedIds(currentSet, taskId) {
  const next = new Set(currentSet || []);
  next.has(taskId) ? next.delete(taskId) : next.add(taskId);
  return next;
}

export function shouldRenderChildren(taskId, collapsedSet, activeFilter = "all") {
  return !collapsedSet?.has(taskId) || (activeFilter && activeFilter !== "all");
}

export function bulkCollapsedIds(mode, tasks, currentSet = new Set()) {
  const list = Array.isArray(tasks) ? tasks : [];
  if (mode === "expand_all") return new Set();
  const cmap = buildChildrenMap(list), ids = new Set(list.map(t => t.id));
  if (mode === "collapse_all") return new Set([...ids].filter(id => cmap.has(id)));
  const next = new Set(currentSet);
  if (mode === "collapse_done") {
    for (const t of list) {
      if (t.parentId && ids.has(t.parentId)) continue;
      const s = computeSubtreeLeafStats(list, t.id, cmap);
      if (s.total > 0 && s.done === s.total) next.add(t.id);
    }
  }
  return next;
}

export function readCollapsedIds(storage, projectId, validTaskIds = null) {
  try {
    const raw = JSON.parse(storage?.getItem(TREE_COLLAPSE_STORAGE_PREFIX + projectId) || "[]");
    return Array.isArray(raw) ? new Set(raw.filter(id => typeof id === "string" && (!validTaskIds || validTaskIds.has(id)))) : new Set();
  } catch { return new Set(); }
}

export function writeCollapsedIds(storage, projectId, ids) {
  try { storage?.setItem(TREE_COLLAPSE_STORAGE_PREFIX + projectId, JSON.stringify([...ids].slice(0, 2000))); } catch {}
}

export function deriveTaskPill(tasks, task, baseLabel, childrenMap = null) {
  const list = Array.isArray(tasks) ? tasks : [], cmap = childrenMap || buildChildrenMap(list);
  const isGroup = (cmap.get(task?.id) || []).length > 0, stats = isGroup ? computeSubtreeLeafStats(list, task.id, cmap) : null;
  const selfDone = task?.status === "done";
  if (selfDone && task.completionSource === "ai") return { text: AI_DONE_LABEL, isAiDone: true, aggregate: false, stats, isComplete: true };
  if (isGroup && !selfDone && stats.total > 0 && stats.done === stats.total) {
    const ai = stats.aiDone > 0;
    return { text: ai ? AI_DONE_LABEL : "已完成", isAiDone: ai, aggregate: true, stats, isComplete: true };
  }
  return { text: baseLabel, isAiDone: false, aggregate: false, stats, isComplete: selfDone };
}

export function buildChevronElement(doc, { task, childCount, collapsed, bypassedByFilter = false, onToggle }) {
  const el = doc.createElement("span"), expanded = !collapsed || bypassedByFilter;
  el.className = `task-tree-chevron ${expanded ? "is-expanded" : "is-collapsed"}${bypassedByFilter ? " is-filter-bypass" : ""}`;
  if (el.dataset) el.dataset.collapsed = collapsed ? "1" : "0";
  el.setAttribute("role", "button");
  el.setAttribute("tabindex", "0");
  el.setAttribute("aria-expanded", String(expanded));
  el.setAttribute("aria-label", `${collapsed ? "展开" : "收起"}子任务：${task.title || task.id}`);
  el.textContent = expanded ? "▾" : "▸";
  el.title = bypassedByFilter
    ? `筛选中临时展开（原状态：已收起 ${childCount} 个子任务；点此切换保存的折叠设置）`
    : (collapsed ? `展开 ${childCount} 个子任务` : `收起 ${childCount} 个子任务`);
  const trigger = (e) => { e.stopPropagation(); e.preventDefault(); onToggle?.(); };
  el.addEventListener("click", trigger);
  el.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const isToggleKey = e.key === "Enter" || e.key === " ";
    const isDirKey = !bypassedByFilter && ((e.key === "ArrowRight" && collapsed) || (e.key === "ArrowLeft" && !collapsed));
    if (isToggleKey || isDirKey) {
      e.stopPropagation(); e.preventDefault();
      if (!e.repeat) onToggle?.();
    }
  });
  for (const ev of ["dblclick", "mousedown", "pointerdown", "contextmenu"]) el.addEventListener(ev, e => e.stopPropagation());
  return el;
}

export function createTreeCollapseController({ storage, getProjectId, getTasks, onChange = () => {}, onSyncRemote = null, syncDelayMs = 350 }) {
  let projectId = "", ids = new Set();
  const timers = new Map();
  function current(valid = new Set((getTasks() || []).map(t => t.id))) {
    const pid = String(getProjectId() || "");
    if (projectId !== pid) { projectId = pid; ids = readCollapsedIds(storage, pid, valid); }
    else ids = new Set([...ids].filter(id => valid.has(id)));
    return ids;
  }
  function commit(next) {
    ids = next;
    writeCollapsedIds(storage, projectId, ids);
    scheduleSync();
    onChange();
  }
  function scheduleSync() {
    if (!onSyncRemote || !projectId) return;
    const pid = projectId, snapshot = [...ids];
    if (timers.has(pid)) clearTimeout(timers.get(pid));
    const timer = setTimeout(() => { timers.delete(pid); onSyncRemote(pid, snapshot); }, syncDelayMs);
    timer.unref?.(); timers.set(pid, timer);
  }
  return {
    current,
    isCollapsed: (taskId) => current().has(taskId),
    toggle(taskId) { commit(toggleCollapsedIds(current(), taskId)); },
    bulk(mode) { commit(bulkCollapsedIds(mode, getTasks(), current())); },
    hydrateFromServer(map) {
      if (!map || typeof map !== "object") return;
      let changed = false;
      for (const [pid, list] of Object.entries(map)) {
        try {
          if (Array.isArray(list) && storage.getItem(TREE_COLLAPSE_STORAGE_PREFIX + pid) === null) {
            writeCollapsedIds(storage, pid, new Set(list));
            if (pid === String(getProjectId() || "")) changed = true;
          }
        } catch {}
      }
      if (changed) { projectId = ""; current(); onChange(); }
    },
    dispose() { for (const t of timers.values()) clearTimeout(t); timers.clear(); },
  };
}

// 每次快照按任务 ID 对齐。滚动只挂载进入缓冲区的行，不触发工作台刷新。
export function createTaskWindow(box, sync) {
  const layer = document.createElement("div");
  layer.className = "task-window";
  let rows = [], build, scope, host, pitch, frame, first, limit;
  function paint(refresh) {
    cancelAnimationFrame(frame);
    frame = 0;
    const n = rows.length;
    if (!n) return;
    let start = 0, end = n;
    if (host === layer) {
      pitch = layer.offsetHeight / n || 34;
      start = Math.max(0, Math.floor(box.scrollTop / pitch) - 8);
      end = Math.min(n, Math.ceil((box.scrollTop + box.clientHeight) / pitch) + 8);
    }
    if (!refresh && first === start && limit === end) return;
    first = start;
    limit = end;
    const old = new Map();
    for (const el of [...host.children]) {
      const id = el.dataset.taskId, i = box.taskOrder.get(id);
      if (i >= start && i < end) old.set(id,el);
      else el.remove();
    }
    let cursor = host.firstElementChild;
    for (let i=start; i<end; i++) {
      const item = rows[i], prev = old.get(item.t.id);
      const el = refresh || !prev ? build(item,prev) : prev;
      if (prev && prev !== el) {
        if (cursor === prev) cursor = el;
        prev.replaceWith(el);
      }
      if (el !== cursor) host.insertBefore(el,cursor);
      if (host === layer && el.style.getPropertyValue("--index") !== String(i)) {
        el.style.setProperty("--index", i);
      }
      cursor = el.nextElementSibling;
    }
    if (!refresh) sync();
  }
  function schedule() {
    if (host === layer && !frame) frame = requestAnimationFrame(() => paint(false));
  }
  box.addEventListener("scroll",schedule);
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(schedule);
    observer.observe(box);
    observer.observe(layer);
  } else window.addEventListener("resize", schedule);
  box.focusRow = i => {
    if (host === layer) {
      const top = pitch*i;
      if (top < box.scrollTop || top+pitch > box.scrollTop+box.clientHeight) {
        box.scrollTop = top < box.scrollTop ? top : top+pitch-box.clientHeight;
        paint(false);
      }
    }
    const el = host.querySelector('[data-task-id="'+CSS.escape(rows[i].t.id)+'"]');
    el?.focus({preventScroll:true});
    el?.scrollIntoView({block:"nearest"});
  };
  return (list, render, key) => {
    rows = list;
    build = render;
    box.taskOrder = new Map();
    rows.forEach(({t},i)=>box.taskOrder.set(t.id,i));
    const next = rows.length > 100 ? layer : box;
    if (scope !== key || host !== next) {
      layer.replaceChildren();
      box.replaceChildren();
      if (next === layer) box.append(layer);
      box.scrollTop = 0;
    }
    scope = key;
    host = next;
    if (host === layer) layer.style.setProperty("--count", rows.length);
    paint(true);
  };
}
