/**
 * orchestrator/gui-session-scheduler.mjs — 同一 GUI 成员会话窗口容量、投递临界区互斥锁与窗口句柄双绑定调度器
 *
 * 规则（对齐细化稿 3.4 / 3.5 / 3.6 与 T101 多窗口隔离加固）：
 * 1. 活跃槽位口径：绑定/运行属于该成员且状态为 running / waiting_user / disconnected 的任务数；
 *    进入 pending_review / done / cancelled / failed / ready（stop/withdraw）即释放槽位与窗口绑定。
 * 2. 按 memberId 维护「开窗 + 注入 Prompt」临界区串行互斥锁，注入完成立即释放，支持多窗口并发推理；
 *    不同 memberId 之间锁完全独立，互不阻塞。
 * 3. 为每次 attempt 绑定独立窗口句柄（windowHandle）与短任务锚点（如 [PS:#taskId-runId]），
 *    回读与续发时双校验防串台，窗口意外关闭时标记 window_detached 安全中止。
 * 4. 扩展槽位查询接口（listActiveSlots / getMemberSlots / checkCapacity.activeSlots）返回各活跃窗口绑定的
 *    taskId / pipelineId / windowHandle / shortAnchor / bindingStatus。
 */

export const GUI_ACTIVE_SLOT_STATUSES = new Set(["running", "waiting_user", "disconnected"]);
const QUEUEABLE_TASK_STATUSES = new Set(["ready", "draft"]);

function sanitizeAnchorPart(raw, fallback = "x") {
  const clean = String(raw || "").trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return clean || fallback;
}

/** 生成短任务锚点，如 [PS:#taskId-runId] */
export function buildShortTaskAnchor({ taskId, runId = "r1", attemptId = "", includeAttempt = false } = {}) {
  const tid = sanitizeAnchorPart(taskId, "task");
  const rid = sanitizeAnchorPart(runId, "r1");
  if (includeAttempt && attemptId) {
    const aid = sanitizeAnchorPart(attemptId, "").slice(0, 8);
    if (aid) return `[PS:#${tid}-${rid}:${aid}]`;
  }
  return `[PS:#${tid}-${rid}]`;
}

/** 解析短任务锚点 [PS:#taskId-runId] */
export function parseShortTaskAnchor(text) {
  const m = String(text || "").match(/\[PS:#([a-zA-Z0-9._-]+)-([a-zA-Z0-9._-]+)(?::([a-zA-Z0-9._-]+))?\]/);
  if (!m) return null;
  return {
    anchor: m[0],
    taskId: m[1],
    runId: m[2],
    attemptTag: m[3] || null,
  };
}

/** 按 memberId 隔离的「开窗+注入 Prompt」临界区串行互斥锁（注入完成后立刻释放以支持多窗口并发推理） */
export function createMemberDeliveryLock() {
  const chains = new Map();
  const state = new Map();

  function keyOf(memberId) {
    return String(memberId || "").trim() || "__default__";
  }

  function ensureState(key) {
    let s = state.get(key);
    if (!s) {
      s = { locked: false, pending: 0, activeOwner: null, acquisitions: 0 };
      state.set(key, s);
    }
    return s;
  }

  function withLock(memberId, fn, meta = null) {
    const key = keyOf(memberId);
    const s = ensureState(key);
    s.pending += 1;
    const prev = chains.get(key) || Promise.resolve();
    const run = prev.then(
      () => execute(),
      () => execute()
    );
    async function execute() {
      s.locked = true;
      s.acquisitions += 1;
      s.activeOwner = meta ? { ...meta, acquiredAt: new Date().toISOString() } : { acquiredAt: new Date().toISOString() };
      try {
        return await fn();
      } finally {
        s.locked = false;
        s.activeOwner = null;
        s.pending = Math.max(0, s.pending - 1);
      }
    }
    const tail = run.then(
      () => { if (chains.get(key) === tail) chains.delete(key); },
      () => { if (chains.get(key) === tail) chains.delete(key); }
    );
    chains.set(key, tail);
    return run;
  }

  function isLocked(memberId) {
    return Boolean(state.get(keyOf(memberId))?.locked);
  }

  function stats(memberId) {
    const s = state.get(keyOf(memberId));
    return s
      ? { locked: s.locked, pending: s.pending, activeOwner: s.activeOwner, acquisitions: s.acquisitions }
      : { locked: false, pending: 0, activeOwner: null, acquisitions: 0 };
  }

  return { withLock, isLocked, stats };
}

export function resolveGuiSessionConfig(member) {
  const rawMax = member?.maxConcurrentGuiSessions;
  const maxConcurrentGuiSessions = Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 10 ? rawMax : 3;
  const queueWhenFull = member?.queueWhenFull !== false;
  const supportsMultiWindowConcurrent = member?.supportsMultiWindowConcurrent === true;
  return {
    maxConcurrentGuiSessions,
    queueWhenFull,
    supportsMultiWindowConcurrent,
    effectiveLimit: supportsMultiWindowConcurrent ? maxConcurrentGuiSessions : 1,
  };
}

function resolvePipelineId(task, binding = null) {
  return (
    binding?.pipelineId ||
    task?.pipelineId ||
    task?.batchId ||
    task?.subtreeBatchId ||
    task?.meta?.pipelineId ||
    null
  );
}

function bindingKeyOf({ taskId = "", runId = "", attemptId = "" } = {}) {
  const aid = String(attemptId || "").trim();
  if (aid) return `att:${aid}`;
  return `task:${String(taskId || "").trim()}:${String(runId || "default").trim()}`;
}

export function createGuiSessionScheduler({
  queue = [],
  getTask,
  listTasks,
  getMember,
  dispatchQueued,
  onEvent = () => {},
  onPersist = () => {},
  onLog = () => {},
} = {}) {
  const draining = new Set();
  const deliveryLock = createMemberDeliveryLock();
  const windowBindings = new Map(); // bindingKey -> binding record
  let disposed = false;
  let startupTimer = null;

  function activeTasksForMember(memberId, excludeTaskId = null) {
    if (!memberId) return [];
    const out = [];
    for (const t of listTasks() || []) {
      if (!t || (excludeTaskId && t.id === excludeTaskId) || !GUI_ACTIVE_SLOT_STATUSES.has(t.status)) continue;
      const activeRunClient = (t.runs || []).find(r => r.id === t.activeRunId)?.clientId;
      if (t.assignee === memberId || activeRunClient === memberId) out.push(t);
    }
    return out;
  }

  function activeCount(memberId, excludeTaskId = null) {
    return activeTasksForMember(memberId, excludeTaskId).length;
  }

  function findBinding({ taskId = "", attemptId = "", runId = "", windowHandle = "" } = {}) {
    if (attemptId) {
      const byAtt = windowBindings.get(bindingKeyOf({ attemptId }));
      if (byAtt) return byAtt;
    }
    if (taskId && runId) {
      const byRun = windowBindings.get(bindingKeyOf({ taskId, runId }));
      if (byRun) return byRun;
    }
    if (taskId) {
      let latest = null;
      for (const b of windowBindings.values()) {
        if (b.taskId !== taskId) continue;
        if (!latest || (b.updatedAt || "") >= (latest.updatedAt || "")) latest = b;
      }
      if (latest) return latest;
    }
    if (windowHandle) {
      for (const b of windowBindings.values()) {
        if (b.windowHandle === windowHandle && b.status === "active") return b;
      }
    }
    return null;
  }

  /** 为单次 attempt 绑定独立窗口句柄与短任务锚点（防同窗口双绑定冲突） */
  function bindWindowSession({
    memberId,
    taskId,
    runId = "",
    attemptId = "",
    pipelineId = null,
    windowHandle = "",
    windowTitle = "",
    sessionAnchor = "",
    shortAnchor = "",
  } = {}) {
    const mid = String(memberId || "").trim();
    const tid = String(taskId || "").trim();
    const rid = String(runId || "").trim();
    const aid = String(attemptId || "").trim();
    const handle = String(windowHandle || "").trim();
    const anchor = String(sessionAnchor || "").trim();
    const shortTag = String(shortAnchor || "").trim() || (tid ? buildShortTaskAnchor({ taskId: tid, runId: rid || "r1" }) : "");

    if (!mid || !tid) {
      return { ok: false, errorCode: "invalid_binding", error: "memberId 与 taskId 不能为空" };
    }
    if (!handle && !anchor) {
      return { ok: false, errorCode: "missing_window_identity", error: "至少需要 windowHandle 或 sessionAnchor" };
    }

    const key = bindingKeyOf({ taskId: tid, runId: rid, attemptId: aid });
    if (handle) {
      for (const [existingKey, existing] of windowBindings.entries()) {
        if (existingKey === key) continue;
        if (existing.status === "active" && existing.memberId === mid && existing.windowHandle === handle && existing.taskId !== tid) {
          return {
            ok: false,
            errorCode: "window_handle_conflict",
            conflictTaskId: existing.taskId,
            conflictAttemptId: existing.attemptId,
            windowHandle: handle,
            error: `窗口句柄 ${handle} 已被任务 ${existing.taskId} 占用，拒绝跨任务共享窗口`,
          };
        }
      }
    }

    const now = new Date().toISOString();
    const task = getTask?.(tid) || null;
    const record = {
      key,
      memberId: mid,
      taskId: tid,
      runId: rid || task?.activeRunId || "",
      attemptId: aid || task?.supervision?.attemptId || "",
      pipelineId: pipelineId ?? resolvePipelineId(task),
      windowHandle: handle || null,
      windowTitle: String(windowTitle || ""),
      sessionAnchor: anchor || shortTag,
      shortAnchor: shortTag,
      status: "active",
      boundAt: now,
      updatedAt: now,
      detachedAt: null,
      detachReason: null,
    };
    windowBindings.set(key, record);
    onEvent("gui.session_window_bound", {
      memberId: record.memberId,
      taskId: record.taskId,
      runId: record.runId,
      attemptId: record.attemptId,
      pipelineId: record.pipelineId,
      windowHandle: record.windowHandle,
      shortAnchor: record.shortAnchor,
      sessionAnchor: record.sessionAnchor,
    });
    return { ok: true, binding: { ...record } };
  }

  /** 回读与续发双校验：同时核对 windowHandle 与 sessionAnchor/shortAnchor，拦截串台或窗口脱落 */
  function verifyWindowBinding({
    memberId = "",
    taskId = "",
    runId = "",
    attemptId = "",
    windowHandle = "",
    sessionAnchor = "",
    shortAnchor = "",
  } = {}) {
    const binding = findBinding({ taskId, attemptId, runId, windowHandle: !taskId && !attemptId ? windowHandle : "" });
    if (!binding) {
      return { ok: false, errorCode: "binding_not_found", error: "未找到对应的窗口会话绑定记录" };
    }
    if (binding.status === "window_detached") {
      return {
        ok: false,
        detached: true,
        windowDetached: true,
        errorCode: "window_detached",
        binding: { ...binding },
        error: `任务 ${binding.taskId} 绑定的窗口已关闭脱落（${binding.detachReason || "window_closed"}）`,
      };
    }
    if (memberId && binding.memberId !== memberId) {
      return {
        ok: false,
        crossTalkBlocked: true,
        errorCode: "member_mismatch",
        binding: { ...binding },
        error: `成员不匹配（期望 ${binding.memberId}，实际 ${memberId}）`,
      };
    }
    const actualHandle = String(windowHandle || "").trim();
    if (binding.windowHandle && actualHandle && binding.windowHandle !== actualHandle) {
      return {
        ok: false,
        crossTalkBlocked: true,
        mismatch: "window_handle",
        errorCode: "window_handle_mismatch",
        expectedHandle: binding.windowHandle,
        actualHandle,
        binding: { ...binding },
        error: `窗口句柄不匹配（期望 ${binding.windowHandle}，实际 ${actualHandle}），已阻止串台`,
      };
    }
    const actualAnchor = String(sessionAnchor || "").trim();
    const actualShort = String(shortAnchor || "").trim();
    if (actualAnchor || actualShort) {
      const anchorMatches =
        (actualAnchor && (actualAnchor === binding.sessionAnchor || actualAnchor === binding.shortAnchor)) ||
        (actualShort && (actualShort === binding.shortAnchor || actualShort === binding.sessionAnchor));
      if (!anchorMatches) {
        return {
          ok: false,
          crossTalkBlocked: true,
          mismatch: "session_anchor",
          errorCode: "session_anchor_mismatch",
          expectedAnchor: binding.sessionAnchor,
          expectedShortAnchor: binding.shortAnchor,
          actualAnchor: actualAnchor || actualShort,
          binding: { ...binding },
          error: `任务锚点不匹配（期望 ${binding.shortAnchor || binding.sessionAnchor}，实际 ${actualAnchor || actualShort}），已阻止串台`,
        };
      }
    }
    return { ok: true, dualVerified: Boolean(binding.windowHandle && (binding.shortAnchor || binding.sessionAnchor)), binding: { ...binding } };
  }

  /** 窗口意外关闭时标记 window_detached 安全中止（绝不干扰同成员其他活跃窗口） */
  function markWindowDetached({ taskId = "", runId = "", attemptId = "", windowHandle = "", reason = "window_closed" } = {}) {
    const binding = findBinding({ taskId, runId, attemptId, windowHandle });
    if (!binding) {
      return { ok: false, detached: false, errorCode: "binding_not_found" };
    }
    const now = new Date().toISOString();
    binding.status = "window_detached";
    binding.detachedAt = now;
    binding.updatedAt = now;
    binding.detachReason = String(reason || "window_closed");
    onEvent("gui.session_window_detached", {
      memberId: binding.memberId,
      taskId: binding.taskId,
      runId: binding.runId,
      attemptId: binding.attemptId,
      pipelineId: binding.pipelineId,
      windowHandle: binding.windowHandle,
      shortAnchor: binding.shortAnchor,
      status: "window_detached",
      reason: binding.detachReason,
      detachedAt: now,
    });
    return { ok: true, detached: true, status: "window_detached", binding: { ...binding } };
  }

  function releaseWindowSession({ taskId = "", runId = "", attemptId = "", windowHandle = "" } = {}) {
    let released = 0;
    for (const [key, b] of windowBindings.entries()) {
      const match =
        (attemptId && b.attemptId === attemptId) ||
        (taskId && (!runId || b.runId === runId) && b.taskId === taskId) ||
        (windowHandle && b.windowHandle === windowHandle);
      if (match) {
        windowBindings.delete(key);
        released += 1;
      }
    }
    return { released };
  }

  function getWindowBinding(query = {}) {
    const b = findBinding(query);
    return b ? { ...b } : null;
  }

  /** 扩展槽位查询接口：返回各活跃窗口绑定的 taskId / pipelineId / windowHandle / shortAnchor */
  function listActiveSlots(memberId = "", { projectId = "" } = {}) {
    const mid = String(memberId || "").trim();
    const pid = String(projectId || "").trim();
    const slots = [];
    const seenTaskIds = new Set();

    for (const t of listTasks() || []) {
      if (!t || !GUI_ACTIVE_SLOT_STATUSES.has(t.status)) continue;
      if (pid && t.projectId !== pid) continue;
      const activeRun = (t.runs || []).find(r => r.id === t.activeRunId) || null;
      const slotMemberId = activeRun?.clientId || t.assignee || "";
      if (!slotMemberId) continue;
      if (mid && slotMemberId !== mid) continue;
      const member = getMember?.(slotMemberId) || null;
      if (member && member.kind !== "gui") continue;

      const binding = findBinding({
        taskId: t.id,
        runId: activeRun?.id || t.activeRunId || "",
        attemptId: t.supervision?.attemptId || "",
      });
      const guiSession = activeRun?.delivery?.guiSession || t.supervision?.guiSession || null;
      const runId = binding?.runId || activeRun?.id || t.activeRunId || "";
      const shortAnchor = binding?.shortAnchor || guiSession?.shortAnchor || (runId ? buildShortTaskAnchor({ taskId: t.id, runId }) : null);
      seenTaskIds.add(t.id);
      slots.push({
        slotIndex: slots.length,
        memberId: slotMemberId,
        memberName: member?.name || slotMemberId,
        taskId: t.id,
        runId: runId || null,
        attemptId: binding?.attemptId || t.supervision?.attemptId || null,
        pipelineId: resolvePipelineId(t, binding),
        projectId: t.projectId || null,
        title: t.title || "",
        taskStatus: t.status,
        windowHandle: binding?.windowHandle || guiSession?.windowHandle || null,
        windowTitle: binding?.windowTitle || guiSession?.windowTitle || "",
        sessionAnchor: binding?.sessionAnchor || guiSession?.anchorText || null,
        shortAnchor,
        bindingStatus: binding?.status || (guiSession?.windowDetached ? "window_detached" : (guiSession?.anchorText || guiSession?.windowHandle ? "active" : "unbound")),
        boundAt: binding?.boundAt || guiSession?.boundAt || null,
      });
    }

    // 也纳入仅通过 bindWindowSession 注册但尚未同步到 listTasks 视图的活跃/脱落绑定（便于独立调度器使用与测试）
    for (const b of windowBindings.values()) {
      if (seenTaskIds.has(b.taskId)) continue;
      if (mid && b.memberId !== mid) continue;
      const t = getTask?.(b.taskId) || null;
      if (pid && t?.projectId && t.projectId !== pid) continue;
      if (t && !GUI_ACTIVE_SLOT_STATUSES.has(t.status) && b.status !== "window_detached") continue;
      const member = getMember?.(b.memberId) || null;
      slots.push({
        slotIndex: slots.length,
        memberId: b.memberId,
        memberName: member?.name || b.memberId,
        taskId: b.taskId,
        runId: b.runId || null,
        attemptId: b.attemptId || null,
        pipelineId: resolvePipelineId(t, b),
        projectId: t?.projectId || null,
        title: t?.title || "",
        taskStatus: t?.status || (b.status === "window_detached" ? "disconnected" : "running"),
        windowHandle: b.windowHandle,
        windowTitle: b.windowTitle,
        sessionAnchor: b.sessionAnchor,
        shortAnchor: b.shortAnchor,
        bindingStatus: b.status,
        boundAt: b.boundAt,
      });
    }

    return slots;
  }

  function getMemberSlots(memberId, { projectId = "" } = {}) {
    const mid = String(memberId || "").trim();
    const member = getMember?.(mid) || null;
    const cfg = resolveGuiSessionConfig(member || {});
    const slots = listActiveSlots(mid, { projectId });
    const active = activeCount(mid);
    const limit = member && member.kind !== "gui" ? 0 : cfg.effectiveLimit;
    return {
      memberId: mid,
      memberName: member?.name || mid,
      active,
      limit,
      available: Math.max(0, limit - active),
      queued: memberQueueCount(mid),
      supportsMultiWindowConcurrent: cfg.supportsMultiWindowConcurrent,
      deliveryLocked: deliveryLock.isLocked(mid),
      lockStats: deliveryLock.stats(mid),
      slots,
    };
  }

  function memberQueueCount(memberId) {
    let n = 0;
    for (const q of queue) if (q.memberId === memberId) n += 1;
    return n;
  }

  function positionOf(taskId, memberId) {
    let pos = 0;
    for (const q of queue) {
      if (q.memberId !== memberId) continue;
      pos += 1;
      if (q.taskId === taskId) return pos;
    }
    return 0;
  }

  function removeFromQueueByTask(taskId) {
    let removed = 0;
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].taskId === taskId) {
        queue.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  function pruneInvalid() {
    let removed = 0;
    for (let i = queue.length - 1; i >= 0; i--) {
      const item = queue[i];
      const task = getTask(item.taskId);
      const member = getMember(item.memberId);
      const invalid = !task || !QUEUEABLE_TASK_STATUSES.has(task.status) ||
        task.assignee !== item.memberId || !member || member.enabled === false || member.kind !== "gui";
      if (invalid) {
        queue.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }

  function formatQueuedMessage(member, position, supportsMultiWindowConcurrent) {
    const message = `排队中，第 ${position} 位（等待 @${member.name} 空闲会话窗口）`;
    const note = supportsMultiWindowConcurrent
      ? ""
      : `@${member.name} 客户端不支持多窗口同时执行，已改为窗口空闲后依次执行`;
    return { message: note ? `${message}；${note}` : message, baseMessage: message, note };
  }

  /** 非变更式容量检查（供子树批次派工在满员时走既有重试循环，附带活跃窗口槽位绑定摘要） */
  function checkCapacity(taskId, memberId) {
    const member = getMember(memberId);
    if (!member || member.kind !== "gui") return { ok: true, active: 0, limit: 0, activeSlots: [] };
    const cfg = resolveGuiSessionConfig(member);
    const active = activeCount(memberId, taskId);
    const activeSlots = listActiveSlots(memberId)
      .filter(s => !taskId || s.taskId !== taskId)
      .map(s => ({
        taskId: s.taskId,
        pipelineId: s.pipelineId,
        runId: s.runId,
        attemptId: s.attemptId,
        windowHandle: s.windowHandle,
        sessionAnchor: s.sessionAnchor,
        shortAnchor: s.shortAnchor,
        bindingStatus: s.bindingStatus,
      }));
    return {
      ok: active < cfg.effectiveLimit,
      active,
      limit: cfg.effectiveLimit,
      maxConcurrentGuiSessions: cfg.maxConcurrentGuiSessions,
      supportsMultiWindowConcurrent: cfg.supportsMultiWindowConcurrent,
      deliveryLocked: deliveryLock.isLocked(memberId),
      activeSlots,
      message: `@${member.name} 并发会话已达上限（${active}/${cfg.effectiveLimit}，GUI_SESSION_LIMIT），请等待其它会话完成`,
    };
  }

  function checkCapacityOrEnqueue(taskId, memberId) {
    const member = getMember(memberId);
    if (!member || member.kind !== "gui") return { queued: false };
    const task = getTask(taskId);
    if (!task) return { queued: false, rejectCode: "TASK_NOT_FOUND", message: "任务不存在" };

    const cfg = resolveGuiSessionConfig(member);
    const limit = cfg.effectiveLimit;
    const active = activeCount(memberId, taskId);

    if (active < limit) {
      const removed = removeFromQueueByTask(taskId);
      if (removed) onPersist();
      return { queued: false, active, limit, ...cfg };
    }

    if (!cfg.queueWhenFull) {
      return {
        queued: false,
        rejectCode: "GUI_SESSION_LIMIT",
        code: "GUI_SESSION_LIMIT",
        active,
        limit,
        message: `@${member.name} 并发会话已达上限（${active}/${limit}，GUI_SESSION_LIMIT），请等待其它会话完成或调大并发上限`,
      };
    }

    const existing = queue.some(q => q.taskId === taskId && q.memberId === memberId);
    if (!existing) {
      removeFromQueueByTask(taskId);
      queue.push({ taskId, memberId, projectId: task.projectId, enqueuedAt: new Date().toISOString() });
    }
    const position = positionOf(taskId, memberId);
    const queueLength = memberQueueCount(memberId);
    const { message, baseMessage, note } = formatQueuedMessage(member, position, cfg.supportsMultiWindowConcurrent);

    if (!existing) {
      onPersist({ type: "gui.session_queued", projectId: task.projectId, taskId, memberId, position, queueLength });
      onEvent("gui.session_queued", {
        projectId: task.projectId, taskId, memberId, memberName: member.name, position, queueLength,
        message: baseMessage, fullMessage: message, note,
      });
    }

    return {
      queued: true,
      unchanged: existing,
      position,
      queueLength,
      active,
      limit,
      message: baseMessage,
      fullMessage: message,
      note,
      supportsMultiWindowConcurrent: cfg.supportsMultiWindowConcurrent,
    };
  }

  function cancelQueued(taskId) {
    const removed = removeFromQueueByTask(taskId);
    if (removed) {
      onPersist({ type: "gui.session_queue_cancelled", taskId, removed });
      onEvent("gui.session_queue_cancelled", { taskId, removed });
    }
    return { removed, task: getTask(taskId) || null };
  }

  function prioritizeQueued(taskId) {
    const idx = queue.findIndex(q => q.taskId === taskId);
    if (idx < 0) return { ok: false, changed: false, taskId };
    const [item] = queue.splice(idx, 1);
    let firstIdx = queue.findIndex(q => q.memberId === item.memberId);
    if (firstIdx < 0) firstIdx = queue.length;
    queue.splice(firstIdx, 0, item);
    onPersist({ type: "gui.session_queue_prioritized", taskId, memberId: item.memberId });
    onEvent("gui.session_queue_prioritized", { taskId, memberId: item.memberId });
    return { ok: true, changed: true, taskId, position: positionOf(taskId, item.memberId) };
  }

  function listQueue(projectId = "") {
    const pid = String(projectId || "");
    // Positions are shared across projects for one member. Project views
    // include only their own tasks and anonymous aggregate counts.
    const totals = new Map(), positions = new Map(), result = [];
    for (const { memberId } of queue) totals.set(memberId, (totals.get(memberId) || 0) + 1);
    for (const q of queue) {
      const position = (positions.get(q.memberId) || 0) + 1;
      positions.set(q.memberId, position);
      if (pid && q.projectId !== pid) continue;
      const t = getTask(q.taskId);
      result.push({
        ...q, title: t?.title || "", taskStatus: t?.status || "missing",
        pipelineId: resolvePipelineId(t), position, queueLength: totals.get(q.memberId),
      });
    }
    return result;
  }

  function drainQueue(memberId) {
    if (disposed || !memberId || draining.has(memberId)) return 0;
    draining.add(memberId);
    let dispatched = 0;
    try {
      let guard = 0;
      while (!disposed && queue.length && guard++ < 64) {
        const member = getMember(memberId);
        if (!member || member.enabled === false || member.kind !== "gui") break;
        if (pruneInvalid() > 0) onPersist();
        const cfg = resolveGuiSessionConfig(member);
        if (activeCount(memberId) >= cfg.effectiveLimit) break;
        const idx = queue.findIndex(q => q.memberId === memberId);
        if (idx < 0) break;
        const [item] = queue.splice(idx, 1);
        onPersist({ type: "gui.session_queue_dequeue", taskId: item.taskId, memberId });
        try {
          dispatchQueued(item.taskId, memberId);
          dispatched += 1;
        } catch (err) {
          const error = String(err?.message || err || "排队派发失败");
          onLog({ memberId, taskId: item.taskId, error });
          onEvent("gui.session_queue_dispatch_failed", { taskId: item.taskId, memberId, error });
        }
      }
    } finally {
      draining.delete(memberId);
    }
    return dispatched;
  }

  function notifyTaskTransition(taskId, nextStatus) {
    if (disposed) return;
    if (GUI_ACTIVE_SLOT_STATUSES.has(nextStatus)) return;
    releaseWindowSession({ taskId });
    if (!queue.length) return;
    const memberIds = new Set();
    const t = getTask(taskId);
    if (t?.assignee) memberIds.add(t.assignee);
    for (const q of queue) memberIds.add(q.memberId);
    for (const mid of memberIds) drainQueue(mid);
  }

  function restoreOnStartup({ deferMs = 400 } = {}) {
    if (disposed) return;
    if (pruneInvalid() > 0) onPersist();
    const memberIds = [...new Set(queue.map(q => q.memberId))];
    if (!memberIds.length) return;
    const run = () => { for (const mid of memberIds) drainQueue(mid); };
    if (deferMs <= 0) {
      run();
      return;
    }
    startupTimer = setTimeout(() => {
      startupTimer = null;
      run();
    }, deferMs);
    startupTimer.unref?.();
  }

  function dispose() {
    disposed = true;
    windowBindings.clear();
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  }

  return {
    activeCount,
    checkCapacity,
    checkCapacityOrEnqueue,
    cancelQueued,
    prioritizeQueued,
    listQueue,
    drainQueue,
    notifyTaskTransition,
    restoreOnStartup,
    dispose,
    // T101 新增：按 memberId 投递临界区互斥锁、窗口句柄与短锚点双绑定、活跃槽位查询
    withDeliveryLock: (memberId, fn, meta) => deliveryLock.withLock(memberId, fn, meta),
    isDeliveryLocked: (memberId) => deliveryLock.isLocked(memberId),
    deliveryLockStats: (memberId) => deliveryLock.stats(memberId),
    bindWindowSession,
    verifyWindowBinding,
    markWindowDetached,
    releaseWindowSession,
    getWindowBinding,
    listActiveSlots,
    getMemberSlots,
  };
}
