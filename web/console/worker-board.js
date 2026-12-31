import { currentCollisions } from "./flow-lines.js";

// The board shows live tasks plus one explicitly opened task. Selection alone never opens a card.
const ACTIVE_RUNTIME_STATUSES = new Set([
  "running",
  "pending_review",
  "waiting_user",
  "verify_failed",
  "merge_conflict",
  "failed",
  "disconnected",
]);

const STATUS_LABEL_MAP = {
  draft: "草稿",
  blocked: "阻塞",
  ready: "待派工",
  running: "执行中",
  waiting_user: "等待确认",
  pending_review: "待验收",
  verify_failed: "校验失败",
  merge_conflict: "合并冲突",
  failed: "执行失败",
  disconnected: "已断连",
  done: "已完成",
  cancelled: "已取消",
};

const HEALTH_PRIORITY = {
  alert: 0,
  working: 1,
  review: 2,
  idle: 3,
  done: 4,
};

export function formatCompactNumber(num) {
  const n = Number(num) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

const STOPPABLE_STATUSES = new Set(["running", "waiting_user", "disconnected"]);
export const AUTO_COLLAPSE_IDLE_MS = 20_000;

/**
 * P3.6 中栏状态卡片 20s 无操作自动收拢管理器（纯状态机 + 可注入时钟/定时器，零依赖可单测）
 * - 任一卡片进入新状态（status / health 变更）自动展开并重新开始 20s 驻留计时；
 * - 用户悬停、聚焦、点击、展开详情或处于防误触二次确认时暂停收拢，离开后重新计时；
 * - 20s 无操作后平滑收拢为简洁单行信息栏；点击或状态变化时立即展开。
 */
export function createCardAutoCollapseManager({
  idleMs = AUTO_COLLAPSE_IDLE_MS,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  onAutoCollapse = null,
} = {}) {
  const entries = new Map(); // taskId -> { stateKey, collapsed, lastInteractionAt, timerId }
  const pinned = new Set(); // 当前悬停/聚焦/交互中的 taskId

  function clearEntryTimer(entry) {
    if (entry?.timerId != null) {
      clearTimer(entry.timerId);
      entry.timerId = null;
    }
  }

  function armTimer(taskId, entry) {
    clearEntryTimer(entry);
    if (entry.collapsed || pinned.has(taskId) || !Number.isFinite(idleMs) || idleMs <= 0) return;
    const elapsed = Math.max(0, now() - entry.lastInteractionAt);
    const remaining = Math.max(0, idleMs - elapsed);
    entry.timerId = setTimer(() => {
      entry.timerId = null;
      if (pinned.has(taskId) || entry.collapsed) return;
      entry.collapsed = true;
      onAutoCollapse?.(taskId);
    }, remaining);
  }

  function sync(items = []) {
    const seen = new Set();
    let changed = false;
    for (const item of items) {
      if (!item?.id) continue;
      seen.add(item.id);
      const stateKey = String(item.stateKey || "");
      const lockExpanded = Boolean(item.lockExpanded);
      let entry = entries.get(item.id);
      if (!entry) {
        entry = {
          stateKey,
          collapsed: false,
          lastInteractionAt: now(),
          timerId: null,
        };
        entries.set(item.id, entry);
      } else if (entry.stateKey !== stateKey) {
        // 状态或健康态发生变化：立即自动展开并重置 20s 计时
        entry.stateKey = stateKey;
        if (entry.collapsed) {
          entry.collapsed = false;
          changed = true;
        }
        entry.lastInteractionAt = now();
      }
      if (lockExpanded) {
        if (entry.collapsed) {
          entry.collapsed = false;
          changed = true;
        }
        clearEntryTimer(entry);
      } else if (!entry.collapsed) {
        armTimer(item.id, entry);
      }
    }
    for (const [id, entry] of entries) {
      if (!seen.has(id)) {
        clearEntryTimer(entry);
        entries.delete(id);
        pinned.delete(id);
      }
    }
    return changed;
  }

  function isCollapsed(taskId) {
    return Boolean(entries.get(taskId)?.collapsed);
  }

  function touch(taskId, { expand = false } = {}) {
    const entry = entries.get(taskId);
    if (!entry) return false;
    let changed = false;
    entry.lastInteractionAt = now();
    if (expand && entry.collapsed) {
      entry.collapsed = false;
      changed = true;
    }
    if (!entry.collapsed) armTimer(taskId, entry);
    return changed;
  }

  function pin(taskId) {
    if (!taskId) return;
    pinned.add(taskId);
    const entry = entries.get(taskId);
    if (entry) {
      entry.lastInteractionAt = now();
      clearEntryTimer(entry);
    }
  }

  function unpin(taskId) {
    if (!taskId) return;
    pinned.delete(taskId);
    const entry = entries.get(taskId);
    if (entry && !entry.collapsed) {
      entry.lastInteractionAt = now();
      armTimer(taskId, entry);
    }
  }

  function expand(taskId) {
    return touch(taskId, { expand: true });
  }

  function collapse(taskId) {
    const entry = entries.get(taskId);
    if (!entry || entry.collapsed) return false;
    clearEntryTimer(entry);
    pinned.delete(taskId);
    entry.collapsed = true;
    return true;
  }

  function clearAll() {
    for (const entry of entries.values()) clearEntryTimer(entry);
    entries.clear();
    pinned.clear();
  }

  return {
    sync,
    isCollapsed,
    touch,
    pin,
    unpin,
    expand,
    collapse,
    clearAll,
    idleMs,
  };
}

export function createTwoStepGuard({ windowMs = 3500 } = {}) {
  const armedUntil = new Map();

  function isArmed(key, now = Date.now()) {
    const exp = armedUntil.get(key);
    if (!exp) return false;
    if (now > exp) {
      armedUntil.delete(key);
      return false;
    }
    return true;
  }

  function armOrConfirm(key, now = Date.now()) {
    if (isArmed(key, now)) {
      armedUntil.delete(key);
      return { confirmed: true, armed: false };
    }
    armedUntil.set(key, now + windowMs);
    return { confirmed: false, armed: true };
  }

  function clear(key) {
    armedUntil.delete(key);
  }

  function clearAll() {
    armedUntil.clear();
  }

  return { isArmed, armOrConfirm, clear, clearAll, windowMs };
}

function isRuntimeTask(task) {
  return !["done", "cancelled"].includes(task.status) &&
    (ACTIVE_RUNTIME_STATUSES.has(task.status) || Boolean(task.activeRunId));
}

export function selectWorkbenchTasks(tasks = [], telemetryByTask = {}, detailTaskId = "") {
  return tasks.filter(task => {
    if (!task) return false;
    if (task.id === detailTaskId) return true;
    if (task.status === "done" || task.status === "cancelled") return false;
    const telemetry = telemetryByTask[task.id];
    return isRuntimeTask(task) ||
      telemetry?.health === "alert" || Boolean(telemetry?.scopeBlocked);
  });
}

export function sortCardsByAnchorY(tasks = [], yMap = new Map(), telemetryByTask = {}) {
  return [...tasks].sort((a, b) => {
    const ya = yMap.has(a.id) ? yMap.get(a.id) : null;
    const yb = yMap.has(b.id) ? yMap.get(b.id) : null;
    if (ya !== null && yb !== null && Math.abs(ya - yb) > 2) return ya - yb;
    if (ya !== null && yb === null) return -1;
    if (ya === null && yb !== null) return 1;
    const ha = HEALTH_PRIORITY[telemetryByTask?.[a.id]?.health || "idle"] ?? 3;
    const hb = HEALTH_PRIORITY[telemetryByTask?.[b.id]?.health || "idle"] ?? 3;
    if (ha !== hb) return ha - hb;
    return String(a.id).localeCompare(String(b.id));
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function collisionBanner(peers) {
  if (!peers.length) return "";
  return `<div class="worker-alert-banner worker-collisions" style="overflow-wrap:anywhere">
    <strong>同文件预警</strong> · 合并前请核对以下任务的改动
    ${peers.map(({ task, files }) => {
      const title = files.join("\n");
      const preview = files.slice(0, 3).map(file => `<code>${escapeHtml(file)}</code>`).join("、");
      return `<div style="margin-top:4px">
        <button type="button" class="worker-btn" data-action="locate-peer" data-peer-id="${escapeHtml(task.id)}"
          style="max-width:100%;white-space:normal;overflow-wrap:anywhere" aria-label="定位 ${escapeHtml(task.title)}，共同修改 ${escapeHtml(files.join("、"))}" title="定位关联任务">${escapeHtml(task.title)} ↗</button>
        <span title="${escapeHtml(title)}">${preview}${files.length > 3 ? ` 等 ${files.length} 个文件` : ""}</span>
      </div>`;
    }).join("")}
  </div>`;
}

function stoppedByFuse(task) {
  const fuse = task.supervision?.fuse;
  return task.status === "ready" && fuse?.runId === task.activeRunId && fuse?.attemptId === task.supervision?.attemptId
    ? fuse : null;
}

function fuseBanner(task, telemetry) {
  const fuse = stoppedByFuse(task);
  if (fuse) {
    const format = n => Number(n).toLocaleString("zh-CN");
    return `<div class="worker-alert-banner" data-fuse="tripped" role="alert" style="overflow-wrap:anywhere">
      <strong>已自动熔断</strong> · ${fuse.windowMs / 60000} 分钟内 <code>${escapeHtml(fuse.file)}</code>
      连续回退 ${format(fuse.returns)} 次，消耗 ${format(fuse.tokens)} Token（阈值 ${format(fuse.threshold)}）。
      ${fuse.controlled ? "" : "外部客户端可能仍在运行，请核对。"}
    </div>`;
  }
  const signal = telemetry?.thrashing;
  if (!signal || task.status !== "running" || signal.attemptId !== task.supervision?.attemptId || signal.returns < 2) return "";
  return `<div class="worker-alert-banner" data-fuse="watching" role="status" style="overflow-wrap:anywhere">
    <strong>文件反复改写</strong> · <code>${escapeHtml(signal.file)}</code> 连续回退 ${Number(signal.returns)} 次，任务仍在执行。
  </div>`;
}

function deriveCardHealth(task, tel) {
  if (stoppedByFuse(task)) return "alert";
  if (tel?.health) return tel.health;
  if (["verify_failed", "merge_conflict", "failed", "disconnected"].includes(task.status)) return "alert";
  if (task.status === "pending_review") return "review";
  if (task.status === "running" || task.status === "waiting_user") return "working";
  return "idle";
}

function memberDisplayName(task, members = []) {
  if (task.assigneeRef?.name) return task.assigneeRef.name;
  if (task.assignee) {
    const found = members.find((m) => m.id === task.assignee || m.name === task.assignee);
    if (found) return found.name;
    return task.assignee;
  }
  return "未绑定执行者";
}

function resolveMember(task, members = []) {
  if (!task.assignee) return null;
  return members.find((m) => m.id === task.assignee || m.name === task.assignee) || null;
}

export function createWorkerBoard({
  boardEl,
  viewportEl,
  telemetryBarEl,
  shellEl,
  getState,
  onSelectTask,
  onHoverTask,
  onFocusWindow,
  onToggleDetails,
  buildTaskDetails,
  onStopTask,
  onWithdrawTask,
  onStopAllTasks,
  onVerifyScope,
  onOpenReview,
  onRefreshTelemetry,
  onPreviewFile,
  onLayoutChange,
  onCardTransition,
  onStatus,
  autoCollapseMs = AUTO_COLLAPSE_IDLE_MS,
} = {}) {
  let dropHighlighted = false;
  const guard = createTwoStepGuard({ windowMs: 3500 });
  const armTimers = new Map();
  const exitingCards = new Map(); // taskId -> timerId (平滑收口退场动画驻留期)
  const reworkHighlights = new Map(); // taskId -> { rework, timerId }
  const cardNodes = new Map();
  let projectId;

  function prefersReducedMotion() {
    return typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  let details;
  let guardMarkup;
  let activeHoverId = "";
  const autoCollapse = createCardAutoCollapseManager({
    idleMs: autoCollapseMs,
    onAutoCollapse: () => {
      onCardTransition?.();
      renderBoard();
    },
  });

  function resetBoard() {
    for (const timer of armTimers.values()) clearTimeout(timer);
    armTimers.clear();
    for (const timer of exitingCards.values()) clearTimeout(timer);
    exitingCards.clear();
    for (const entry of reworkHighlights.values()) {
      if (entry?.timerId) clearTimeout(entry.timerId);
    }
    reworkHighlights.clear();
    guard.clearAll();
    autoCollapse.clearAll();
    activeHoverId = "";
    cardNodes.clear();
    details = guardMarkup = null;
    boardEl.replaceChildren();
  }

  /** P4.3 合入通过后：中栏任务卡播放完成态收口退场动效后再平滑移除 */
  function triggerCardExit(taskId, { durationMs = 440 } = {}) {
    if (!taskId) return false;
    const card = cardNodes.get(taskId);
    if (!card?.el) return false;
    const prev = exitingCards.get(taskId);
    if (prev) clearTimeout(prev);
    if (prefersReducedMotion()) {
      exitingCards.delete(taskId);
      card.el.remove();
      cardNodes.delete(taskId);
      onLayoutChange?.();
      return true;
    }
    card.el.classList.add("is-exiting-complete");
    onCardTransition?.();
    const ttl = Math.max(120, Number(durationMs) || 440);
    const timerId = setTimeout(() => {
      exitingCards.delete(taskId);
      const cur = cardNodes.get(taskId);
      if (cur?.el?.classList.contains("is-exiting-complete")) {
        cur.el.remove();
        cardNodes.delete(taskId);
      }
      onLayoutChange?.();
    }, ttl);
    exitingCards.set(taskId, timerId);
    return true;
  }

  /** P4.3 打回返工后：立即重新展开中栏卡片并高亮返工执行态（不含任何审批操作，严格遵守 P3.3） */
  function highlightReworkCard(taskId, rework = null, { durationMs = 2600 } = {}) {
    if (!taskId) return false;
    const prev = reworkHighlights.get(taskId);
    if (prev?.timerId) clearTimeout(prev.timerId);
    autoCollapse.expand(taskId);
    const ttl = prefersReducedMotion() ? 1200 : Math.max(600, Number(durationMs) || 2600);
    const timerId = setTimeout(() => {
      reworkHighlights.delete(taskId);
      renderBoard();
    }, ttl);
    reworkHighlights.set(taskId, { rework, timerId });
    onCardTransition?.();
    renderBoard();
    return true;
  }


  function scheduleArmReset(key) {
    const prev = armTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      armTimers.delete(key);
      guard.clear(key);
      renderBoard();
    }, guard.windowMs + 50);
    armTimers.set(key, timer);
  }

  function clearArmTimer(key) {
    const prev = armTimers.get(key);
    if (prev) {
      clearTimeout(prev);
      armTimers.delete(key);
    }
    guard.clear(key);
  }

  function setDropHighlight(active) {
    const next = Boolean(active);
    if (dropHighlighted === next) return;
    dropHighlighted = next;
    viewportEl?.classList.toggle("is-drop-target", next);
  }

  function renderTelemetryBar(collisions) {
    if (!telemetryBarEl) return;
    const st = getState?.() || {};
    const tel = st.telemetry || null;
    if (!st.currentProjectId) {
      telemetryBarEl.innerHTML = `<span class="tel-pill muted">未选择工程</span>`;
      return;
    }
    if (!tel) {
      telemetryBarEl.innerHTML = `
        <span class="tel-pill muted">正在采集工作区客观遥测…</span>
        <button type="button" class="tel-refresh-btn" data-action="refresh-telemetry" title="立即刷新 Git 与范围遥测">↻</button>
      `;
      return;
    }
    const collisionCount = (collisions || currentCollisions(tel, st.tasks)).length;
    const root = tel.workspace || tel.root || {};
    const summary = tel.summary || {};
    const branch = root.branch || "HEAD";
    const changed = Number(root.changedCount) || 0;
    const added = Number(root.addedLines) || 0;
    const deleted = Number(root.deletedLines) || 0;
    const alerts = Number(summary.alertCount) || 0;
    const active = Number(summary.activeWorkers) || 0;
    const review = Number(summary.reviewCount) || 0;
    const tokens = Number(tel.projectTokens?.totalTokens) || 0;

    telemetryBarEl.innerHTML = `
      <span class="tel-pill branch" title="当前 Git 分支">⎇ ${escapeHtml(branch)}</span>
      <span class="tel-pill ${changed > 0 ? "dirty" : "clean"}" title="工作区未提交变动文件数">
        ${changed > 0 ? `${changed} 改动` : "工作区干净"}
      </span>
      ${(added > 0 || deleted > 0) ? `
        <span class="tel-pill diff" title="累计行级改动">
          <span class="diff-add">+${added}</span><span class="diff-del">-${deleted}</span>
        </span>` : ""}
      ${collisionCount ? `<span class="tel-pill alert" title="不同工作区修改了相同文件，合并前请核对">⚠ ${collisionCount} 组同文件预警</span>` : ""}
      ${alerts > 0 ? `<span class="tel-pill alert" title="检测到路径越界或校验故障任务">⚠ ${alerts} 越界/告警</span>` : ""}
      ${active > 0 ? `<span class="tel-pill working" title="活跃执行中任务数">● ${active} 运行</span>` : ""}
      ${review > 0 ? `<span class="tel-pill review" title="待实证验收任务数">◎ ${review} 待验收</span>` : ""}
      ${tokens > 0 ? `<span class="tel-pill tokens" title="当前工程累计 Token">${formatCompactNumber(tokens)} tok</span>` : ""}
      <button type="button" class="tel-refresh-btn" data-action="refresh-telemetry" title="立即刷新工作区遥测">↻</button>
    `;
  }

  function collectLeftAnchorYMap() {
    const map = new Map();
    if (!shellEl) return map;
    for (const row of shellEl.querySelectorAll(".task-row[data-task-id]")) {
      const id = row.dataset.taskId;
      if (!id) continue;
      const rect = row.getBoundingClientRect();
      if (rect.height > 0) map.set(id, rect.top + rect.height / 2);
    }
    return map;
  }

  function renderBoard() {
    const st = getState?.() || {};
    const tasks = st.tasks || [];
    const collisions = currentCollisions(st.telemetry, tasks);
    renderTelemetryBar(collisions);
    if (!boardEl) return;
    const byId = new Map(tasks.map(t => [t.id, t]));
    const peersById = new Map();
    function addPeer(id, other, files) {
      if (!peersById.has(id)) peersById.set(id, []);
      peersById.get(id).push({ task: byId.get(other), files });
    }
    for (const { taskId, peerTaskId, files } of collisions) {
      addPeer(taskId, peerTaskId, files);
      addPeer(peerTaskId, taskId, files);
    }
    boardEl.style.paddingInlineEnd = collisions.length ? "24px" : "";
    const members = st.members || [];
    const tel = st.telemetry || null;
    const telemetryByTask = tel?.tasks || {};
    const selectedTaskId = st.selectedTaskId || null;

    if (projectId !== st.currentProjectId) {
      projectId = st.currentProjectId;
      resetBoard();
    }
    const activeTasks = selectWorkbenchTasks(tasks, telemetryByTask, st.detailTaskId);
    const sorted = sortCardsByAnchorY(activeTasks, collectLeftAnchorYMap(), telemetryByTask);

    // 同步 20s 状态驻留自动收拢计时器（状态/健康态变化自动展开；详情展开或二次确认武装中锁定不收拢）
    const collapseChanged = autoCollapse.sync(
      sorted.map((task) => {
        const runtime = isRuntimeTask(task);
        const tTel = telemetryByTask[task.id] || null;
        const health = deriveCardHealth(task, tTel);
        const oosCount = tTel?.outOfScopeFiles?.length || 0;
        const armed = guard.isArmed(`stop:${task.id}`) || guard.isArmed(`withdraw:${task.id}`);
        return {
          id: task.id,
          stateKey: `${task.status}|${health}|${oosCount > 0 ? "oos" : "ok"}|${peersById.get(task.id)?.length || 0}`,
          lockExpanded: !runtime || task.id === st.detailTaskId || armed || Boolean(stoppedByFuse(task)),
        };
      })
    );
    if (collapseChanged) onCardTransition?.();

    const cards = sorted.map((task) => {
      const expanded = task.id === st.detailTaskId;
      const runtime = isRuntimeTask(task);
      const tTel = telemetryByTask[task.id] || null;
      const health = deriveCardHealth(task, tTel);
      const compact = runtime && !expanded && autoCollapse.isCollapsed(task.id);
      const member = resolveMember(task, members);
      const memberName = memberDisplayName(task, members);
      const memberTier = member?.tier || task.assigneeRef?.tier || "";
      const isSelected = task.id === selectedTaskId;
      const statusText = stoppedByFuse(task) ? "已熔断" : STATUS_LABEL_MAP[task.status] || task.status;

      const changedFiles = tTel?.changedFiles || [];
      const outOfScopeFiles = tTel?.outOfScopeFiles || [];
      const added = Number(tTel?.addedLines) || 0;
      const deleted = Number(tTel?.deletedLines) || 0;
      const branch = tTel?.branch || (task.runs?.[task.runs.length - 1]?.branch) || "";
      const monitorText = tTel?.monitorSummary || (
        health === "working"
          ? "正在监听工作区文件改动与 Git 状态…"
          : health === "review"
            ? "等待右栏实证验收与合入决策"
            : "已绑定执行者，等待派工启动"
      );

      const fileChips = changedFiles.slice(0, 6).map((fp) => {
        const isOos = outOfScopeFiles.includes(fp);
        return `<button type="button" class="worker-file-chip${isOos ? " is-oos" : ""}" data-action="preview-file" data-file-path="${escapeHtml(fp)}" title="点击预览 ${escapeHtml(fp)}">${escapeHtml(fp)}</button>`;
      }).join("");
      const moreCount = Math.max(0, changedFiles.length - 6);

      const alertBanner = (tTel?.scopeBlocked || outOfScopeFiles.length > 0)
        ? `<div class="worker-alert-banner">
            <strong>越界红警</strong>：检测到 ${outOfScopeFiles.length} 个越出 <code>allowedPaths</code> 的改动（${escapeHtml(outOfScopeFiles.slice(0, 3).join(", "))}）
          </div>`
        : "";

      const peers = peersById.get(task.id) || [];
      const compactTelemetryText = peers.length
        ? `同文件 ${peers.length} 组${outOfScopeFiles.length ? " · 越界 " + outOfScopeFiles.length : ""}`
        : outOfScopeFiles.length > 0
        ? `⚠ 越界 ${outOfScopeFiles.length}`
        : (changedFiles.length > 0
            ? `${changedFiles.length} 文件${(added > 0 || deleted > 0) ? ` +${added}/-${deleted}` : ""}`
            : (branch ? `⎇ ${branch}` : "监控中"));

      const reviewBtnLabel = task.status === "running" && !task.supervision?.managed ? "送审验收" : "查看审批";
      const canStop = STOPPABLE_STATUSES.has(task.status);
      const stopKey = `stop:${task.id}`;
      const withdrawKey = `withdraw:${task.id}`;
      const stopArmed = guard.isArmed(stopKey);
      const withdrawArmed = guard.isArmed(withdrawKey);

      const isReworkPulse = reworkHighlights.has(task.id);
      const activeRework = reworkHighlights.get(task.id)?.rework ||
        (task.status === "running" && task.supervision?.phase === "returned" ? task.lastRework : null);
      const reworkBanner = activeRework
        ? `<div class="worker-rework-banner" data-rework-round="${escapeHtml(activeRework.round || 1)}">
            <strong>↩ 返工第 ${escapeHtml(activeRework.round || 1)} 轮</strong>${activeRework.tags?.length ? ` · ${escapeHtml(activeRework.tags.join(" / "))}` : ""}${activeRework.reason ? `：${escapeHtml(activeRework.reason.slice(0, 120))}` : ""}
          </div>`
        : "";

      const markup = `
        <article class="worker-card health-${escapeHtml(health)}${isSelected ? " is-selected" : ""}${expanded ? " is-expanded" : ""}${compact ? " is-compact" : ""}${isReworkPulse ? " is-rework-pulse" : ""}" data-worker-task-id="${escapeHtml(task.id)}" data-card-collapsed="${compact ? "true" : "false"}">
          <span class="worker-anchor anchor-in" data-flow-card-in="${escapeHtml(task.id)}" aria-hidden="true"></span>
          ${runtime ? `<span class="worker-anchor anchor-out" data-flow-card-out="${escapeHtml(task.id)}" aria-hidden="true"></span>` : ""}

          ${peers.length ? `<span class="worker-anchor" data-flow-collision="${escapeHtml(task.id)}"
            style="top:${compact ? 10 : 23}px;right:-6px;border-color:var(--status-error)" aria-hidden="true"></span>` : ""}
          <header class="worker-card-head">
            <div class="worker-card-title-row">
              <span class="worker-pulse health-${escapeHtml(health)}" aria-hidden="true"></span>
              <span class="worker-card-title" title="${escapeHtml(task.title)}">${escapeHtml(task.title)}</span>
              ${compact ? `<span class="worker-member-pill compact-inline" title="绑定执行者">${task.assignee ? "@" : ""}${escapeHtml(memberName)}</span>` : ""}
              <span class="worker-status-pill health-${escapeHtml(health)}">${escapeHtml(statusText)}</span>
              ${compact ? `<span class="worker-compact-telemetry${peers.length || outOfScopeFiles.length ? " is-alert" : ""}" title="${peers.length ? "展开查看同文件改动" : escapeHtml(monitorText)}">${escapeHtml(compactTelemetryText)}</span>` : ""}
              ${compact ? `<button type="button" class="worker-btn compact-jump" data-action="focus-window" data-task-id="${escapeHtml(task.id)}" ${member ? "" : "disabled"} title="一键切到该 AI 的外部桌面窗口">跳至窗口</button>` : ""}
              ${compact
                ? `<button type="button" class="worker-btn primary compact-expand" data-action="expand-card" data-task-id="${escapeHtml(task.id)}" aria-expanded="false" title="展开完整状态卡">展开</button>`
                : `<button type="button" class="worker-btn detail-toggle" data-action="toggle-details" aria-expanded="${expanded}">${expanded ? "收起" : "详情"}</button>`}
            </div>
            <div class="worker-card-collapsible">
              <div class="worker-card-collapsible-inner">
                <div class="worker-card-meta">
                  <span class="worker-member-pill" title="绑定执行者">
                    ${task.assignee ? "@" : ""}${escapeHtml(memberName)}${memberTier ? ` · ${escapeHtml(memberTier)}` : ""}
                  </span>
                  ${branch ? `<span class="worker-branch-pill" title="任务隔离分支">⎇ ${escapeHtml(branch)}</span>` : ""}
                  ${runtime ? `<span class="worker-diff-pill" title="真实 Git 文件改动统计">
                    ${changedFiles.length} 文件${(added > 0 || deleted > 0) ? ` · <em class="diff-add">+${added}</em> <em class="diff-del">-${deleted}</em>` : ""}
                  </span>` : ""}
                </div>

                ${fuseBanner(task, tTel)}
                ${reworkBanner}
                ${alertBanner}
                ${collisionBanner(peers)}

                ${changedFiles.length > 0 ? `
                  <div class="worker-files-row">
                    ${fileChips}
                    ${moreCount > 0 ? `<span class="worker-file-more">+${moreCount}</span>` : ""}
                  </div>` : ""}

                ${runtime ? `<div class="worker-monitor-strip" data-monitor-slot="${escapeHtml(task.id)}">
                  <span class="monitor-tag">遥测</span>
                  <span class="monitor-text">${escapeHtml(monitorText)}</span>
                </div>

                <footer class="worker-card-actions">
                  <div class="worker-actions-safe">
                    ${canStop ? `
                      <button type="button" class="worker-btn warn${stopArmed ? " is-armed" : ""}" data-action="stop-task" data-task-id="${escapeHtml(task.id)}" title="防误触二次确认：立即停止当前执行并保留工作区文件">
                        ${stopArmed ? "确认停止？" : "停止"}
                      </button>` : ""}
                    <button type="button" class="worker-btn danger${withdrawArmed ? " is-armed" : ""}" data-action="withdraw-task" data-task-id="${escapeHtml(task.id)}" title="防误触二次确认：撤回误派发/误绑定，回归左栏待派工（保留工作区文件）">
                      ${withdrawArmed ? "确认撤回？" : "撤回"}
                    </button>
                  </div>
                  <div class="worker-actions-flow">
                    <button type="button" class="worker-btn" data-action="focus-window" data-task-id="${escapeHtml(task.id)}" ${member ? "" : "disabled"} title="一键切到该 AI 的外部桌面窗口">
                      跳至窗口
                    </button>
                    <button type="button" class="worker-btn" data-action="verify-scope" data-task-id="${escapeHtml(task.id)}" title="立即核验 Git Diff 与 allowedPaths 边界">
                      核验 Scope
                    </button>
                    ${["running", "pending_review", "waiting_user"].includes(task.status) ? `<button type="button" class="worker-btn primary" data-action="open-review" data-task-id="${escapeHtml(task.id)}" title="${reviewBtnLabel}">
                      ${reviewBtnLabel}
                    </button>` : ""}
                  </div>
                </footer>` : ""}
              </div>
            </div>
          </header>
        </article>
      `;
      return { task, markup };
    });

    const runningTasks = sorted.filter((t) => STOPPABLE_STATUSES.has(t.status));
    const stopAllArmed = guard.isArmed("stop:all");
    const guardBarHtml = runningTasks.length > 0
      ? `<div class="worker-guardbar" id="worker-guardbar">
          <span class="worker-guardbar-text">中栏运行中 ${runningTasks.length} 个任务 · 停止/撤回均已开启二次确认防误触</span>
          <button type="button" class="worker-btn warn${stopAllArmed ? " is-armed" : ""}" data-action="stop-all" title="防误触二次确认：停止全部运行中的中栏任务">
            ${stopAllArmed ? `确认停止全部 (${runningTasks.length})？` : `停止全部 (${runningTasks.length})`}
          </button>
        </div>`
      : "";

    // Retain unchanged cards and the open editor across telemetry ticks.
    if (guardMarkup !== guardBarHtml) {
      boardEl.querySelector("#worker-guardbar")?.remove();
      if (guardBarHtml) boardEl.insertAdjacentHTML("afterbegin", guardBarHtml);
      guardMarkup = guardBarHtml;
    }
    const visible = new Set(sorted.map(task => task.id));
    for (const [id, card] of cardNodes) {
      if (!visible.has(id) && !exitingCards.has(id)) {
        card.el.remove();
        cardNodes.delete(id);
      }
    }
    if (details && !visible.has(st.detailTaskId)) {
      details.el.remove();
      details = null;
    }
    let previous = boardEl.querySelector("#worker-guardbar");
    for (const { task, markup } of cards) {
      let card = cardNodes.get(task.id);
      if (card?.markup !== markup) {
        const template = document.createElement("template");
        template.innerHTML = markup;
        const el = template.content.firstElementChild;
        if (card) {
          // Keep the details slot mounted so live counters cannot dismiss the executor picker.
          card.el.className = el.className;
          card.el.dataset.cardCollapsed = el.dataset.cardCollapsed;
          for (const child of [...card.el.children]) if (child !== details?.el) child.remove();
          card.el.prepend(...el.children);
          card.markup = markup;
        } else {
          card = { el, markup };
          cardNodes.set(task.id, card);
        }
      }
      if (task.id === st.detailTaskId) {
        const bubbles = st.bubbleTaskId === task.id;
        const key = JSON.stringify([task.id, task.updatedAt, task.status, task.assignee, task.contract,
          task.dependsOn?.map(id => tasks.find(t => t.id === id)?.title), task.activeRunId,
          task.runs?.at(-1)?.checkpoints, members.map(m => [m.id, m.name, m.tier, m.enabled, m.handshake?.ok]),
          bubbles, bubbles && st.bubbleLoading]);
        if (details?.key !== key) {
          details?.el.remove();
          details = { key, el: buildTaskDetails(task) };
          card.el.append(details.el);
        }
      } else if (details && card.el.contains(details.el)) {
        details.el.remove();
        details = null;
      }
      const next = previous ? previous.nextElementSibling : boardEl.firstElementChild;
      if (next !== card.el) boardEl.insertBefore(card.el, next);
      previous = card.el;
    }
    onLayoutChange?.();
  }

  function bindEvents() {
    telemetryBarEl?.addEventListener("click", (ev) => {
      const btn = ev.target.closest('[data-action="refresh-telemetry"]');
      if (btn) onRefreshTelemetry?.();
    });

    boardEl?.addEventListener("click", (ev) => {
      if (ev.target.closest(".task-details")) return;
      const actionBtn = ev.target.closest("[data-action]");
      if (actionBtn) {
        ev.stopPropagation();
        const action = actionBtn.dataset.action;
        const taskId = actionBtn.dataset.taskId || actionBtn.closest("[data-worker-task-id]")?.dataset.workerTaskId;
        if (action === "locate-peer") {
          const id = actionBtn.dataset.peerId;
          const peer = cardNodes.get(id)?.el;
          if (!peer) return;
          if (autoCollapse.expand(id)) {
            onCardTransition?.();
            renderBoard();
          }
          peer.scrollIntoView({ block: "center" });
          peer.querySelector(".detail-toggle")?.focus({ preventScroll: true });
          return;
        }
        if (action === "stop-task" && taskId) {
          const key = `stop:${taskId}`;
          const step = guard.armOrConfirm(key);
          if (!step.confirmed) {
            scheduleArmReset(key);
            renderBoard();
            onStatus?.("防误触保护：请在 3.5 秒内再次点击「确认停止？」以中止该任务执行。");
            return;
          }
          clearArmTimer(key);
          renderBoard();
          onStopTask?.(taskId);
          return;
        }
        if (action === "withdraw-task" && taskId) {
          const key = `withdraw:${taskId}`;
          const step = guard.armOrConfirm(key);
          if (!step.confirmed) {
            scheduleArmReset(key);
            renderBoard();
            onStatus?.("防误触保护：请在 3.5 秒内再次点击「确认撤回？」将任务退回左栏（工作区文件均保留）。");
            return;
          }
          clearArmTimer(key);
          renderBoard();
          onWithdrawTask?.(taskId);
          return;
        }
        if (action === "stop-all") {
          const key = "stop:all";
          const step = guard.armOrConfirm(key);
          if (!step.confirmed) {
            scheduleArmReset(key);
            renderBoard();
            onStatus?.("防误触保护：请在 3.5 秒内再次点击「确认停止全部？」中止全部中栏运行中任务。");
            return;
          }
          clearArmTimer(key);
          renderBoard();
          onStopAllTasks?.();
          return;
        }
        if (action === "expand-card" && taskId) {
          if (autoCollapse.expand(taskId)) {
            onCardTransition?.();
            renderBoard();
          }
          return;
        }
        if (action === "focus-window" && taskId) {
          autoCollapse.touch(taskId);
          onFocusWindow?.(taskId);
          return;
        }
        if (action === "verify-scope" && taskId) {
          autoCollapse.touch(taskId);
          onVerifyScope?.(taskId);
          return;
        }
        if (action === "open-review" && taskId) {
          autoCollapse.touch(taskId, { expand: true });
          onOpenReview?.(taskId);
          return;
        }
        if (action === "toggle-details" && taskId) {
          autoCollapse.touch(taskId, { expand: true });
          onToggleDetails?.(taskId);
          return;
        }
        if (action === "preview-file") {
          const fp = actionBtn.dataset.filePath;
          if (fp) onPreviewFile?.(fp);
          return;
        }
      }

      const card = ev.target.closest("[data-worker-task-id]");
      if (card) {
        const id = card.dataset.workerTaskId;
        if (autoCollapse.expand(id)) {
          onCardTransition?.();
          renderBoard();
        } else {
          autoCollapse.touch(id);
        }
        onSelectTask?.(id);
      }
    });

    boardEl?.addEventListener("mouseover", (ev) => {
      const card = ev.target.closest("[data-worker-task-id]");
      const nextId = card?.dataset.workerTaskId || "";
      if (activeHoverId && activeHoverId !== nextId) {
        autoCollapse.unpin(activeHoverId);
      }
      activeHoverId = nextId;
      if (nextId) {
        autoCollapse.pin(nextId);
        onHoverTask?.(nextId);
      }
    });

    boardEl?.addEventListener("mouseleave", () => {
      if (activeHoverId) {
        autoCollapse.unpin(activeHoverId);
        activeHoverId = "";
      }
      onHoverTask?.(null);
    });

    boardEl?.addEventListener("focusin", (ev) => {
      const card = ev.target.closest("[data-worker-task-id]");
      const id = card?.dataset.workerTaskId;
      if (id) autoCollapse.pin(id);
    });

    boardEl?.addEventListener("focusout", (ev) => {
      const card = ev.target.closest("[data-worker-task-id]");
      const id = card?.dataset.workerTaskId;
      if (id && (!ev.relatedTarget || !card.contains(ev.relatedTarget))) {
        autoCollapse.unpin(id);
      }
    });

  }

  bindEvents();

  return {
    render: renderBoard,
    renderTelemetryBar,
    setDropHighlight,
    triggerCardExit,
    highlightReworkCard,
    expandCard: (taskId) => {
      if (autoCollapse.expand(taskId)) {
        onCardTransition?.();
        renderBoard();
      }
    },
    collapseCard: (taskId) => {
      if (autoCollapse.collapse(taskId)) {
        onCardTransition?.();
        renderBoard();
      }
    },
    isCardCollapsed: (taskId) => autoCollapse.isCollapsed(taskId),
  };
}
