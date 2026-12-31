/**
 * orchestrator/state-machine.mjs — 唯一任务状态迁移提交器、门禁校验与事件幂等去重
 */

export const VALID_STATUSES = new Set([
  "draft",
  "ready",
  "blocked",
  "running",
  "waiting_user",
  "disconnected",
  "pending_review",
  "verify_failed",
  "merge_conflict",
  "failed",
  "done",
  "cancelled",
]);

const ALLOWED_TRANSITIONS = {
  draft: new Set(["ready", "blocked", "cancelled"]),
  ready: new Set(["blocked", "running", "cancelled"]),
  blocked: new Set(["ready", "cancelled"]),
  running: new Set([
    "ready",
    "waiting_user",
    "disconnected",
    "pending_review",
    "verify_failed",
    "failed",
    "cancelled",
  ]),
  waiting_user: new Set(["ready", "running", "disconnected", "failed", "cancelled"]),
  disconnected: new Set(["ready", "running", "pending_review", "failed", "cancelled"]),
  pending_review: new Set(["ready", "verify_failed", "merge_conflict", "running", "done", "cancelled"]),
  verify_failed: new Set(["running", "ready", "cancelled"]),
  merge_conflict: new Set(["ready", "running", "done", "cancelled"]),
  failed: new Set(["running", "ready", "cancelled"]),
  done: new Set([]),
  cancelled: new Set(["draft"]),
};

export function createStateMachine({ initialDedupedKeys = [] } = {}) {
  const seenEvents = new Set(initialDedupedKeys);

  function dedupeKey(taskId, runId, eventId) {
    if (!eventId) return "";
    return `${taskId || ""}:${runId || ""}:${eventId}`;
  }

  function transition(task, nextStatus, context = {}) {
    if (!task || !VALID_STATUSES.has(task.status)) {
      return { ok: false, error: `非法当前状态: ${task?.status}` };
    }
    if (!VALID_STATUSES.has(nextStatus)) {
      return { ok: false, error: `非法目标状态: ${nextStatus}` };
    }

    const key = dedupeKey(task.id, context.runId || task.activeRunId, context.eventId);
    if (key && seenEvents.has(key)) {
      return { ok: true, deduped: true, status: task.status };
    }

    // 显式拦截 running -> done 跳步（必须经过待验收门禁）
    if (task.status === "running" && nextStatus === "done") {
      return {
        ok: false,
        error: "非法状态转移：禁止 running 直接跳至 done，必须先进入 pending_review 并通过用户验收门禁",
      };
    }

    const allowed = ALLOWED_TRANSITIONS[task.status];
    if (!allowed || !allowed.has(nextStatus)) {
      return {
        ok: false,
        error: `非法状态转移：${task.status} -> ${nextStatus}`,
      };
    }

    // 完成门禁强校验（仅允许用户显式审批或用户开启的直接信任策略放行）
    if (nextStatus === "done") {
      if (context.confirmedBy !== "user" && context.confirmedBy !== "direct_trust") {
        return { ok: false, error: "完成门禁拦截：必须由用户显式确认（confirmedBy='user'）或处于用户开启的直接信任模式" };
      }
      if ((task.kind || "code") === "code") {
        const ev = context.evidence || task.evidence;
        if (!ev) {
          return { ok: false, error: "完成门禁拦截：代码任务缺少验收证据（diff/测试）" };
        }
        const outOfScope = ev.outOfScopeFiles || [];
        if (outOfScope.length > 0 && !context.allowOutOfScopeOverride) {
          return {
            ok: false,
            error: `Scope Guard 拦截：存在未处理的越界修改文件 (${outOfScope.join(", ")})`,
          };
        }
      }
    }

    const prevStatus = task.status;
    task.status = nextStatus;
    task.updatedAt = new Date().toISOString();
    if (context.evidence) task.evidence = context.evidence;
    if (key) {
      seenEvents.add(key);
      if (seenEvents.size > 5000) {
        const first = seenEvents.values().next().value;
        seenEvents.delete(first);
      }
    }

    return {
      ok: true,
      deduped: false,
      from: prevStatus,
      to: nextStatus,
      dedupeKey: key || null,
    };
  }

  return {
    transition,
    hasSeen: (taskId, runId, eventId) => seenEvents.has(dedupeKey(taskId, runId, eventId)),
    exportDedupedKeys: () => [...seenEvents].slice(-1000),
  };
}
