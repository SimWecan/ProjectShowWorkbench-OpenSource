import { escapeHtml } from "./dom.js";
import { findRootBatch } from "./tree-batch-ui.js";
import { currentCollisions } from "./flow-lines.js";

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

export function createCardAutoCollapseManager({ idleMs = AUTO_COLLAPSE_IDLE_MS, now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), onAutoCollapse = null } = {}) {
  const entries = new Map(), pinned = new Set();
  function clearEntryTimer(entry) {
    if (entry?.timerId != null) { clearTimer(entry.timerId); entry.timerId = null; }
  }
  function armTimer(taskId, entry) {
    clearEntryTimer(entry);
    if (entry.collapsed || pinned.has(taskId) || !Number.isFinite(idleMs) || idleMs <= 0) return;
    const remaining = Math.max(0, idleMs - Math.max(0, now() - entry.lastInteractionAt));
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
      const stateKey = String(item.stateKey || ""), lockExpanded = Boolean(item.lockExpanded);
      let entry = entries.get(item.id);
      if (!entry) {
        entry = { stateKey, collapsed: false, lastInteractionAt: now(), timerId: null };
        entries.set(item.id, entry);
      } else if (entry.stateKey !== stateKey) {
        entry.stateKey = stateKey;
        if (entry.collapsed) { entry.collapsed = false; changed = true; }
        entry.lastInteractionAt = now();
      }
      if (lockExpanded) {
        if (entry.collapsed) { entry.collapsed = false; changed = true; }
        clearEntryTimer(entry);
      } else if (!entry.collapsed) armTimer(item.id, entry);
    }
    for (const [id, entry] of entries) if (!seen.has(id)) {
      clearEntryTimer(entry); entries.delete(id); pinned.delete(id);
    }
    return changed;
  }
  function touch(taskId, { expand = false } = {}) {
    const entry = entries.get(taskId);
    if (!entry) return false;
    let changed = false;
    entry.lastInteractionAt = now();
    if (expand && entry.collapsed) { entry.collapsed = false; changed = true; }
    if (!entry.collapsed) armTimer(taskId, entry);
    return changed;
  }
  function pin(taskId) {
    if (!taskId) return;
    pinned.add(taskId);
    const entry = entries.get(taskId);
    if (entry) { entry.lastInteractionAt = now(); clearEntryTimer(entry); }
  }
  function unpin(taskId) {
    if (!taskId) return;
    pinned.delete(taskId);
    const entry = entries.get(taskId);
    if (entry && !entry.collapsed) { entry.lastInteractionAt = now(); armTimer(taskId, entry); }
  }
  function collapse(taskId) {
    const entry = entries.get(taskId);
    if (!entry || entry.collapsed) return false;
    clearEntryTimer(entry); pinned.delete(taskId); entry.collapsed = true;
    return true;
  }
  function clearAll() {
    for (const entry of entries.values()) clearEntryTimer(entry);
    entries.clear(); pinned.clear();
  }
  return { sync, isCollapsed: taskId => Boolean(entries.get(taskId)?.collapsed), touch, pin, unpin,
    expand: taskId => touch(taskId, { expand: true }), collapse, clearAll, idleMs };
}

export function createTwoStepGuard({ windowMs = 3500 } = {}) {
  const armedUntil = new Map();
  function isArmed(key, now = Date.now()) {
    const exp = armedUntil.get(key);
    if (!exp) return false;
    if (now > exp) { armedUntil.delete(key); return false; }
    return true;
  }
  function armOrConfirm(key, now = Date.now()) {
    if (isArmed(key, now)) { armedUntil.delete(key); return { confirmed: true, armed: false }; }
    armedUntil.set(key, now + windowMs);
    return { confirmed: false, armed: true };
  }
  return { isArmed, armOrConfirm, clear: key => armedUntil.delete(key), clearAll: () => armedUntil.clear(), windowMs };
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
    if (ya !== null && yb !== null && ya !== yb) return ya - yb;
    if (ya !== null && yb === null) return -1;
    if (ya === null && yb !== null) return 1;
    const ha = HEALTH_PRIORITY[telemetryByTask?.[a.id]?.health || "idle"] ?? 3;
    const hb = HEALTH_PRIORITY[telemetryByTask?.[b.id]?.health || "idle"] ?? 3;
    if (ha !== hb) return ha - hb;
    return String(a.id).localeCompare(String(b.id));
  });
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

function resolveMember(task, members = []) {
  if (!task.assignee) return null;
  const found = members.find((m) => m.id === task.assignee || m.name === task.assignee) || null;
  return (found?.canonicalMemberId && members.find((m) => m.id === found.canonicalMemberId)) || found;
}

function memberDisplayName(task, members = []) {
  const resolved = resolveMember(task, members);
  if (resolved?.name) return resolved.name;
  if (task.assigneeRef?.name) return task.assigneeRef.name;
  if (task.assignee) return task.assignee;
  return "未绑定执行者";
}

const recoveryRunId = task => String(task?.activeRunId || task?.runs?.at(-1)?.id || "");

export function createTaskRecoveryController({ getState, onChange } = {}) {
  const entries = new Map();
  let sequence = 0;
  return {
    begin(taskId) {
      const state = getState?.() || {}, task = (state.tasks || []).find(t => t.id === taskId);
      if (!state.currentProjectId || task?.projectId !== state.currentProjectId || task.status !== "failed" || entries.get(taskId)?.pending) return null;
      const entry = { requestId: ++sequence, projectId: state.currentProjectId, runId: recoveryRunId(task), pending: true, feedback: null };
      entries.set(taskId, entry);
      onChange?.();
      return { ...entry };
    },
    finish(taskId, requestId, outcome = {}) {
      const entry = entries.get(taskId), state = getState?.() || {}, task = (state.tasks || []).find(t => t.id === taskId);
      if (!entry?.pending || entry.requestId !== requestId || state.currentProjectId !== entry.projectId || !task || recoveryRunId(task) !== entry.runId ||
          (task.status !== "failed" && !(outcome.recovered && task.status === "pending_review") && !(outcome.monitoring && task.status === "running"))) return null;
      const recovered = !!outcome.recovered;
      const message = outcome.error ? `检查失败：${outcome.error}` : outcome.message || "未发现 Worktree 改动，任务仍保持失败。";
      entry.pending = false;
      entry.feedback = { recovered, error: !!outcome.error, message };
      onChange?.();
      return { recovered, message, outcome };
    },
    get: taskId => entries.get(taskId) || null,
    clear: () => entries.clear(),
  };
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
  onRecoverTask,
  onStopAllTasks,
  onVerifyScope,
  onOpenReview,
  onOpenHistory,
  onRefreshTelemetry,
  onOpenWorkspaceChanges,
  onOpenCodeStats,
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
  const taskRecovery = createTaskRecoveryController({ getState, onChange: () => renderBoard() });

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
    taskRecovery.clear();
    guard.clearAll();
    autoCollapse.clearAll();
    activeHoverId = "";
    cardNodes.clear();
    details = guardMarkup = null;
    boardEl.replaceChildren();
  }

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
    const refresh = '<button type="button" class="tel-refresh-btn" data-action="refresh-telemetry" title="重新核验">↻</button>';
    if (!tel || tel.error) {
      telemetryBarEl.innerHTML = `<span class="tel-pill ${tel ? "alert" : "muted"}">${escapeHtml(tel?.error || "正在核验工程…")}</span>${refresh}`;
      return;
    }
    const collisionCount = (collisions || currentCollisions(tel, st.tasks)).length;
    const root = tel.workspace || tel.root || {};
    const summary = tel.summary || {};
    const branch = root.isGit ? root.branch || "HEAD" : "非 Git";
    const changed = Number(root.changedCount) || 0;
    const added = Number(root.addedLines) || 0;
    const deleted = Number(root.deletedLines) || 0;
    const alerts = Number(summary.alertCount) || 0;
    const active = Number(summary.activeWorkers) || 0;
    const review = Number(summary.reviewCount) || 0;
    const tokens = Number(tel.projectTokens?.totalTokens) || 0;

    telemetryBarEl.innerHTML = `
      <span class="tel-pill branch" title="当前 Git 分支">⎇ ${escapeHtml(branch)}</span>
      <button type="button" class="tel-pill tel-pill-btn ${changed > 0 ? "dirty" : "clean"}" data-action="open-workspace-changes" aria-haspopup="dialog" title="${changed > 0 ? `点击查看工作区 ${changed} 个文件的改动对照` : "工作区干净 · 点击查看改动对照"}">
        ${!root.isGit ? "无 Git 改动信息" : changed ? `${changed} 改动` : "工作区干净"}
      </button>
      ${(added > 0 || deleted > 0) ? `
        <span class="tel-pill diff" title="累计行级改动">
          <span class="diff-add">+${added}</span><span class="diff-del">-${deleted}</span>
        </span>` : ""}
      ${collisionCount ? `<span class="tel-pill alert" title="不同工作区修改了相同文件，合并前请核对">⚠ ${collisionCount} 组同文件预警</span>` : ""}
      ${alerts > 0 ? `<span class="tel-pill alert" title="检测到路径越界或校验故障任务">⚠ ${alerts} 越界/告警</span>` : ""}
      ${active > 0 ? `<span class="tel-pill working" title="活跃执行中任务数">● ${active} 运行</span>` : ""}
      ${review > 0 ? `<span class="tel-pill review" title="待实证验收任务数">◎ ${review} 待验收</span>` : ""}
      ${tokens > 0 ? `<span class="tel-pill tokens" title="当前工程累计 Token">${formatCompactNumber(tokens)} tok</span>` : ""}
      <button type="button" class="tel-pill tel-pill-btn" data-action="open-code-stats" aria-haspopup="dialog" title="一键查看工程代码总行数与编程语言分布">代码统计 ${tel.sample?.stats.totalLines ?? ""}</button>
      ${refresh}
    `;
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
    const sorted = sortCardsByAnchorY(activeTasks, shellEl?.querySelector("#task-tree-box")?.taskOrder, telemetryByTask);

    const collapseChanged = autoCollapse.sync(
      sorted.map((task) => {
        const runtime = isRuntimeTask(task);
        const tTel = telemetryByTask[task.id] || null;
        const health = deriveCardHealth(task, tTel);
        const oosCount = tTel?.outOfScopeFiles?.length || 0;
        const armed = guard.isArmed(`stop:${task.id}`) || guard.isArmed(`withdraw:${task.id}`);
        const recovery = taskRecovery.get(task.id);
        return {
          id: task.id,
          stateKey: `${task.status}|${health}|${oosCount > 0 ? "oos" : "ok"}|${peersById.get(task.id)?.length || 0}`,
          lockExpanded: !runtime || task.id === st.detailTaskId || armed || Boolean(stoppedByFuse(task)) || Boolean(recovery?.pending || recovery?.feedback),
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


      const changedFiles = tTel?.changedFiles || [];
      const outOfScopeFiles = tTel?.outOfScopeFiles || [];
      const added = Number(tTel?.addedLines) || 0;
      const deleted = Number(tTel?.deletedLines) || 0;
      const branch = tTel?.branch || (task.runs?.[task.runs.length - 1]?.branch) || "";
      const git = task.status === "running" && task.supervision?.git;
      const statusText = task.guiQueue ? "排队 #" + task.guiQueue.position : stoppedByFuse(task) ? "已熔断" : git?.needsCommit ? "待提交" : STATUS_LABEL_MAP[task.status] || task.status;
      const monitorText = task.guiQueue ? "窗口空闲后自动派发" : git ? [
        git.message, git.model === "online" ? "本地模型在线" : git.model === "waking" ? "唤醒模型中" : "Git 独立监测",
        git.advice,
      ].filter(Boolean).join(" · ") : tTel?.monitorSummary || (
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
      const compactTelemetryText = git && !peers.length && !outOfScopeFiles.length ? git.message : peers.length
        ? `同文件 ${peers.length} 组${outOfScopeFiles.length ? " · 越界 " + outOfScopeFiles.length : ""}`
        : outOfScopeFiles.length > 0
        ? `⚠ 越界 ${outOfScopeFiles.length}`
        : (changedFiles.length > 0
            ? `${changedFiles.length} 文件${(added > 0 || deleted > 0) ? ` +${added}/-${deleted}` : ""}`
            : (branch ? `⎇ ${branch}` : "监控中"));

      const reviewBtnLabel = git?.needsCommit ? "查看并补交" : git ? "查看改动" : task.status === "running" && !task.supervision?.managed ? "送审验收" : "查看审批";
      const canStop = STOPPABLE_STATUSES.has(task.status);
      const stopKey = `stop:${task.id}`;
      const withdrawKey = `withdraw:${task.id}`;
      const stopArmed = guard.isArmed(stopKey);
      const withdrawArmed = guard.isArmed(withdrawKey);
      const recovery = task.status === "failed" ? taskRecovery.get(task.id) : null;
      const recoveryPending = Boolean(recovery?.pending);
      const recoveryFeedback = recovery?.feedback
        ? `<div class="worker-alert-banner" data-recovery-feedback role="status">${escapeHtml(recovery.feedback.message)}</div>` : "";

      const isReworkPulse = reworkHighlights.has(task.id);
      const activeRework = reworkHighlights.get(task.id)?.rework ||
        (task.status === "running" && task.supervision?.phase === "returned" ? task.lastRework : null);
      const reworkBanner = activeRework
        ? `<div class="worker-rework-banner" data-rework-round="${escapeHtml(activeRework.round || 1)}">
            <strong>↩ 返工第 ${escapeHtml(activeRework.round || 1)} 轮</strong>${activeRework.tags?.length ? ` · ${escapeHtml(activeRework.tags.join(" / "))}` : ""}${activeRework.reason ? `：${escapeHtml(activeRework.reason.slice(0, 120))}` : ""}
          </div>`
        : "";

      const id = escapeHtml(task.id), title = escapeHtml(task.title), dataId = `data-task-id="${id}"`;
      const markup = `
<article class="worker-card health-${escapeHtml(health)}${isSelected ? " is-selected" : ""}${expanded ? " is-expanded" : ""}${compact ? " is-compact" : ""}${isReworkPulse ? " is-rework-pulse" : ""}" data-worker-task-id="${id}" data-card-collapsed="${compact ? "true" : "false"}">
  <span class="worker-anchor anchor-in" data-flow-card-in="${id}" aria-hidden="true"></span>
  ${runtime ? `<span class="worker-anchor anchor-out" data-flow-card-out="${id}" aria-hidden="true"></span>` : ""}

  ${peers.length ? `<span class="worker-anchor" data-flow-collision="${id}"
    style="top:${compact ? 10 : 23}px;right:-6px;border-color:var(--status-error)" aria-hidden="true"></span>` : ""}
  <header class="worker-card-head">
    <div class="worker-card-title-row">
      <span class="worker-pulse health-${escapeHtml(health)}" aria-hidden="true"></span>
      <span class="worker-card-title" title="${title}">${title}</span>
      ${compact ? `<span class="worker-member-pill compact-inline" title="绑定执行者">${task.assignee ? "@" : ""}${escapeHtml(memberName)}</span>` : ""}
      <span class="worker-status-pill health-${escapeHtml(health)}">${escapeHtml(statusText)}</span>
      ${compact ? `<span class="worker-compact-telemetry${peers.length || outOfScopeFiles.length ? " is-alert" : ""}" title="${peers.length ? "展开查看同文件改动" : escapeHtml(monitorText)}">${escapeHtml(compactTelemetryText)}</span>` : ""}
      ${compact ? `<button type="button" class="worker-btn compact-jump" data-action="focus-window" ${dataId} ${member ? "" : "disabled"} title="切换到执行者窗口">跳至窗口</button>` : ""}
      ${!compact && task.status === "done" ? `<button type="button" class="worker-btn primary" data-action="open-history" ${dataId} data-changes-task="${id}" aria-haspopup="dialog" title="查看历史改动">变更历史</button>` : ""}
      ${compact
        ? `<button type="button" class="worker-btn primary compact-expand" data-action="expand-card" ${dataId} aria-expanded="false" title="展开完整状态卡">展开</button>`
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
        ${recoveryFeedback}
        ${collisionBanner(peers)}

        ${changedFiles.length > 0 ? `
          <div class="worker-files-row">
            ${fileChips}
            ${moreCount > 0 ? `<span class="worker-file-more">+${moreCount}</span>` : ""}
          </div>` : ""}

        ${runtime ? `<div class="worker-monitor-strip" data-monitor-slot="${id}">
          <span class="monitor-tag">遥测</span>
          <span class="monitor-text">${escapeHtml(monitorText)}</span>
        </div>

        <footer class="worker-card-actions">
          <div class="worker-actions-safe">
            ${canStop ? `
              <button type="button" class="worker-btn warn${stopArmed ? " is-armed" : ""}" data-action="stop-task" ${dataId} title="再次确认停止，保留文件">
                ${stopArmed ? "确认停止？" : "停止"}
              </button>` : ""}
            <button type="button" class="worker-btn danger${withdrawArmed ? " is-armed" : ""}" data-action="withdraw-task" ${dataId} title="再次确认撤回至待派工，保留文件">
              ${withdrawArmed ? "确认撤回？" : "撤回"}
            </button>
            ${task.status === "failed" ? `<button type="button" class="worker-btn primary" data-action="recover-task" ${dataId} aria-busy="${recoveryPending}" ${recoveryPending ? "disabled" : ""} title="检查本轮提交；未提交时继续监测，仍需人工验收">${recoveryPending ? "检查中…" : "检查并回收"}</button>` : ""}
          </div>
          <div class="worker-actions-flow">
            <button type="button" class="worker-btn" data-action="focus-window" ${dataId} ${member ? "" : "disabled"} title="切换到执行者窗口">
              跳至窗口
            </button>
            <button type="button" class="worker-btn" data-action="verify-scope" ${dataId} title="立即核验 Git Diff 与 allowedPaths 边界">
              核验 Scope
            </button>
            ${["running", "pending_review", "waiting_user"].includes(task.status) ? `<button type="button" class="worker-btn primary" data-action="open-review" ${dataId} title="${reviewBtnLabel}">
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
        const batch = findRootBatch(st.subtreeBatches, task.id);
        const key = JSON.stringify([task.id, task.updatedAt, task.status, task.assignee, task.contract,
          task.guiQueue, batch?.id, batch?.updatedAt, batch?.status, batch?.cursor,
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
      if (ev.target.closest('[data-action="open-workspace-changes"]')) {
        onOpenWorkspaceChanges?.();
        return;
      }
      if (ev.target.closest('[data-action="open-code-stats"]')) {
        onOpenCodeStats?.();
        return;
      }
      const btn = ev.target.closest('[data-action="refresh-telemetry"]');
      if (btn) onRefreshTelemetry?.();
    });

    boardEl?.addEventListener("click", (ev) => {
      if (ev.target.closest(".task-details") && ev.target.closest("button,a,input,textarea,select,label,summary,[role='button']")) return;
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
        const all = action === "stop-all", withdraw = action === "withdraw-task";
        if (all || (taskId && (withdraw || action === "stop-task"))) {
          const key = all ? "stop:all" : (withdraw ? "withdraw:" : "stop:") + taskId;
          if (!guard.armOrConfirm(key).confirmed) {
            scheduleArmReset(key);
            renderBoard();
            const label = all ? "停止全部" : withdraw ? "撤回" : "停止";
            onStatus?.("请在 3.5 秒内再次点击「确认" + label + "？」。工作区文件会保留。");
            return;
          }
          clearArmTimer(key);
          renderBoard();
          if (all) onStopAllTasks?.();
          else (withdraw ? onWithdrawTask : onStopTask)?.(taskId);
          return;
        }
        if (action === "expand-card" && taskId) {
          if (autoCollapse.expand(taskId)) {
            onCardTransition?.();
            renderBoard();
          }
          return;
        }
        const handlers = {
          "recover-task": onRecoverTask, "focus-window": onFocusWindow,
          "verify-scope": onVerifyScope, "open-review": onOpenReview,
          "open-history": onOpenHistory || onOpenReview, "toggle-details": onToggleDetails,
        };
        if (taskId && Object.hasOwn(handlers, action)) {
          autoCollapse.touch(taskId, { expand: action !== "focus-window" && action !== "verify-scope" });
          handlers[action]?.(taskId);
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
    beginTaskRecovery: (taskId) => taskRecovery.begin(taskId),
    finishTaskRecovery: (taskId, requestId, outcome) => taskRecovery.finish(taskId, requestId, outcome),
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
