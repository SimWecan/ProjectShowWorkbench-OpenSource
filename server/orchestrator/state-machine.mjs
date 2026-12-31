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

const DISPATCH_TRANSITIONS = {
  queued: ["active", "lost", "aborted"],
  active: ["settled", "lost", "aborted"],
  settled: [],
  lost: [],
  aborted: [],
};
export const VALID_DISPATCH_STATUSES = new Set(Object.keys(DISPATCH_TRANSITIONS));

export function transitionDispatch(dispatch, nextStatus, { attemptId, reason } = {}) {
  if (!VALID_DISPATCH_STATUSES.has(dispatch?.status) || !VALID_DISPATCH_STATUSES.has(nextStatus)) {
    return { ok: false, error: "非法派工状态" };
  }
  if (attemptId !== undefined && attemptId !== dispatch.attemptId) {
    return { ok: false, error: "派工轮次已过期" };
  }
  const from = dispatch.status;
  if (from === nextStatus) return { ok: true, deduped: true, status: from };
  if (!DISPATCH_TRANSITIONS[from].includes(nextStatus)) {
    return { ok: false, error: `非法派工状态转移：${from} -> ${nextStatus}` };
  }
  dispatch.status = nextStatus;
  dispatch.updatedAt = new Date().toISOString();
  if (reason) dispatch.reason = reason;
  return { ok: true, deduped: false, from, to: nextStatus };
}

export function activeRun(task) {
  return task.runs?.find(run => run.id === task.activeRunId);
}

// Older snapshots omitted mode. Once a run exists, only a new run may change it.
export function lockRunMode(run) {
  const mode = run.mode === undefined ? "normal" : run.mode;
  if (mode !== "normal" && mode !== "crazy") throw new Error("非法运行模式");
  Object.defineProperty(run, "mode", { value: mode, enumerable: true, writable: false, configurable: false });
  return mode;
}

export function isCrazyBranch(branch, runId) {
  return typeof runId === "string" && /^[a-zA-Z0-9_-]+$/.test(runId) && branch === "crazy/" + runId;
}

export function canUseQuorum(task) {
  const run = activeRun(task);
  const latest = run?.dispatches?.at(-1);
  return task.status === "pending_review" && run?.mode === "crazy" && !run.stoppedAt &&
    run.sandboxMode === "git_worktree" && isCrazyBranch(run.branch, run.id) &&
    latest?.status === "settled" && latest.runId === run.id && latest.taskId === task.id &&
    latest.projectId === task.projectId && latest.mode === "crazy" && Boolean(latest.attemptId) &&
    latest.attemptId === task.supervision?.attemptId && task.supervision.runId === run.id &&
    run.delivery?.ok !== false && task.evidence?.commitVerified === true &&
    task.evidence.runId === run.id && task.evidence.attemptId === latest.attemptId &&
    Boolean(task.evidence.headCommit) && task.precheck?.status === "passed" &&
    task.precheck.head === task.evidence.headCommit;
}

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

    const run = activeRun(task);
    if (context.attemptId !== undefined && context.attemptId !== task.supervision?.attemptId) {
      return { ok: false, error: "派工轮次已过期" };
    }
    if (context.runId && task.activeRunId && context.runId !== task.activeRunId) {
      return { ok: false, error: "运行轮次已过期" };
    }
    const mode = run?.mode === undefined ? "normal" : run.mode;
    if (!["normal", "crazy"].includes(mode) ||
        [context.runMode, context.mode].some(value => value !== undefined && value !== mode)) {
      return { ok: false, error: "运行期间禁止切换模式" };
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

    if (nextStatus === "done") {
      const quorum = context.confirmedBy === "crazy_quorum";
      const batchPolicy = context.confirmedBy === "batch_policy";
      const directTrust = context.confirmedBy === "direct_trust";
      if (batchPolicy) {
        // 受信批次托管核验分支：除外部 stateMachine 字段检查外，必须满足本轮提交/attempt/run/预检全绿且无越界禁区。
        // 真正防外部伪造由 orchestrator transitionTask 的私有 completionDecision Symbol 保证（HTTP JSON 无法携带 Symbol）。
        const ev = context.evidence || task.evidence || {};
        const pc = task.precheck || {};
        const checks = pc.checks || {};
        const hardOk = Boolean(context.batchId) && task.status === "pending_review" &&
          (task.kind || "code") === "code" &&
          ev.commitVerified === true && Boolean(ev.headCommit) &&
          ev.attemptId === task.supervision?.attemptId && ev.runId === task.activeRunId &&
          !ev.scopeBlocked && !(ev.forbiddenHits?.length) && !(ev.outOfScopeFiles?.length) &&
          pc.status === "passed" && pc.head === ev.headCommit &&
          checks.verify?.status === "passed" && checks.scope?.status === "passed" && checks.secrets?.status === "passed";
        if (!hardOk) {
          return { ok: false, error: "批次托管完成门禁拦截：缺少本轮已核验提交、范围/密钥/测试预检全通过证据或有效批次授权" };
        }
      } else if (directTrust) {
        // 直接信任模式（持续生效）：允许被派工 AI 自行测试通过后合并并标为完成。
        // 必须处于 direct_trust 策略，且代码任务须具备本轮核验提交、无越界/禁区改动以及测试+合并验证通过证据。
        const ev = context.evidence || task.evidence || {};
        const pc = task.precheck || {};
        const checks = pc.checks || {};
        const isCode = (task.kind || "code") === "code";
        const policyOk = context.approvalPolicy === "direct_trust" && task.status === "pending_review";
        const scopeClean = !ev.scopeBlocked && !(ev.forbiddenHits?.length) && !(ev.outOfScopeFiles?.length);
        const mergeVerified = ev.mergeTransaction?.verified === true ||
          (ev.mergeTransaction?.alreadyMerged === true && ev.directTrustVerified === true);
        const precheckVerified = pc.status === "passed" && pc.head === ev.headCommit &&
          checks.scope?.status === "passed" && checks.secrets?.status === "passed" &&
          checks.verify?.status !== "failed" && ev.directTrustVerified === true;
        const codeOk = !isCode || (
          ev.commitVerified === true && Boolean(ev.headCommit) &&
          ev.attemptId === task.supervision?.attemptId && ev.runId === task.activeRunId &&
          scopeClean && (mergeVerified || precheckVerified)
        );
        const nonCodeOk = isCode || (scopeClean && ev.directTrustVerified === true);
        if (!policyOk || !codeOk || !nonCodeOk) {
          return { ok: false, error: "直接信任完成门禁拦截：需处于直接信任模式并具备通过测试与合并验证的本轮证据，否则必须由用户显式确认" };
        }
      } else if (quorum ? !canUseQuorum(task) : context.confirmedBy !== "user") {
        return { ok: false, error: "完成门禁拦截：必须由用户显式确认，crazy_quorum 仅限 crazy 沙箱分支" };
      }
      if (quorum || (task.kind || "code") === "code") {
        const ev = context.evidence || task.evidence;
        if (!ev) {
          return { ok: false, error: "完成门禁拦截：代码任务缺少验收证据（diff/测试）" };
        }
        if (quorum && (ev.scopeBlocked || ev.forbiddenHits?.length)) {
          return { ok: false, error: "Scope Guard 拦截：沙箱成果存在禁区改动" };
        }
        const outOfScope = ev.outOfScopeFiles || [];
        if (outOfScope.length > 0 && (quorum || !context.allowOutOfScopeOverride)) {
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
    transition, transitionDispatch,
    hasSeen: (taskId, runId, eventId) => seenEvents.has(dedupeKey(taskId, runId, eventId)),
    exportDedupedKeys: () => [...seenEvents].slice(-1000),
  };
}
