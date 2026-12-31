import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { activeRun, lockRunMode, transitionDispatch } from "../orchestrator/state-machine.mjs";
import { scrubSecrets } from "../core/protocol.mjs";

export function awaitingGuiReply(delivery) {
  return ["ax_pending_completion", "ax_replied_partial", "ax_sent_pending_reply", "ax_pasted_only"].includes(delivery);
}

// GUI 可能先返回占位内容。连续两次读到相同的完整正文才交付。
export async function waitForGuiResult(read, signal, { interval = 2500, attempts = 40 } = {}) {
  let lastText = "";
  for (let i = 0; i < attempts; i++) {
    await delay(interval, undefined, { signal, ref: false });
    const result = await read().catch(() => null);
    signal.throwIfAborted();
    const text = result?.ok && !result.suppressed ? result.text?.trim() : "";
    if (text && text === lastText) return result;
    lastText = text;
  }
  return null;
}

// 同一个 worktree 可反复派工。supervision 跟踪当前轮次，run.dispatches 保留各轮状态。
export function createTaskSupervisor({
  prepareDispatch, deliver, getTask, transitionTask, advanceTaskToPendingReview,
  interactionBroker, onEvent, persist, onDispatch,
}) {
  function update(task, phase, fields = {}) {
    task.supervision = {
      ...task.supervision, ...fields, phase, updatedAt: new Date().toISOString(),
    };
    onEvent?.("secretary.task_status", {
      projectId: task.projectId, taskId: task.id, status: task.status, ...task.supervision,
    });
  }

  function move(run, attemptId, status, reason) {
    const dispatch = run?.dispatches?.at(-1);
    if (!dispatch || !["queued", "active"].includes(dispatch.status)) return;
    const result = transitionDispatch(dispatch, status, { attemptId, reason });
    if (result.ok && !result.deduped) onDispatch?.(run, dispatch);
  }

  function start(task, run, memberName, managed = false) {
    lockRunMode(run);
    interactionBroker?.invalidateDelivery(task.id);
    const previous = task.runs?.find(r => r.id === task.supervision?.runId);
    move(previous, task.supervision?.attemptId, "aborted", "superseded");
    delete run.stoppedAt;
    delete run.stopReason;
    run.dispatches ??= [];
    const attemptId = randomUUID();
    const startedAt = new Date().toISOString();
    task.supervision = { attemptId, runId: run.id, memberName, managed, startedAt };
    const dispatch = { projectId: task.projectId, taskId: task.id, runId: run.id,
      attemptId, clientId: run.clientId, mode: run.mode, status: "queued", createdAt: startedAt };
    run.dispatches.push(dispatch);
    onDispatch?.(run, dispatch);
    move(run, attemptId, "active");
    update(task, "monitoring");
  }

  function onTransition(task, from, context) {
    if (from === "pending_review") interactionBroker.invalidateDelivery(task.id);
    const current = task.supervision;
    if (!current || current.runId !== task.activeRunId) return;
    const dispatchStatus = {
      ready: "aborted", cancelled: "aborted", disconnected: "lost",
      pending_review: "settled", failed: "settled", verify_failed: "settled", done: "settled",
    }[task.status];
    if (dispatchStatus) move(activeRun(task), current.attemptId, dispatchStatus, task.status);
    const phase = {
      ready: "stopped", cancelled: "cancelled", failed: "failed", done: "done",
      pending_review: "review", verify_failed: "verify_failed", merge_conflict: "merge_conflict",
      waiting_user: "waiting_user", disconnected: "disconnected",
      running: context.rejected ? "returned" : "monitoring",
    }[task.status];
    if (phase) update(task, phase, {
      requestId: null, approvedBy: context.confirmedBy || null,
      managed: current.managed && !["stopped", "returned", "failed", "cancelled", "done"].includes(phase),
    });
  }

  function dispatch(taskId, options = {}, acknowledge) {
    const { accepted, member } = prepareDispatch(taskId, options);
    // Preparation has saved the run or queue entry. Send the receipt before
    // the executor's synchronous setup, even when it must recheck Git HEAD.
    try {
      acknowledge?.(accepted);
    } finally {
      // A disconnected HTTP client must not strand an accepted run.
      if (!accepted.queued) startDelivery(accepted, member, options);
    }
    return accepted;
  }

  function startDelivery(accepted, member, options) {
    const { task, run } = accepted;
    const { attemptId } = task.supervision;
    deliver(task, member, run, { mode: options.mode === "discuss" ? "discuss" : "develop", attemptId }).catch(err => {
      if (!isCurrent(task, attemptId)) return;
      const error = scrubSecrets(String(err?.message || err)).slice(0, 300);
      if (task.status === "running") transitionTask(task.id, "failed", { runId: run.id });
      else update(task, "error");
      const event = { projectId: task.projectId, taskId, runId: run.id, attemptId, error };
      persist({ type: "task.delivery_failed", ...event });
      onEvent?.("task.delivery_failed", event);
    });
  }

  function isCurrent(task, attemptId) {
    return getTask(task.id) === task && task.supervision?.attemptId === attemptId &&
      task.supervision.runId === task.activeRunId;
  }

  // 直接信任只适用于执行权限，不能代替成果验收。
  function feedback(task, reply, memberName) {
    const summary = scrubSecrets(String(reply)).trim().slice(0, 1200);
    advanceTaskToPendingReview(task);
    if (task.status !== "pending_review") throw new Error("任务当前无法进入待验收状态");
    interactionBroker.invalidateDelivery(task.id);
    const record = requestReview(task, memberName, summary);
    if (task.supervision) update(task, "review", {
      requestId: record.requestId, memberName, reviewExpiresAt: record.expiresAt,
    });
    return { policy: "require_approval", completed: false, taskId: task.id, status: task.status,
      requestId: record.requestId, approvalRequestId: record.requestId };
  }

  function requestReview(task, memberName, summary, requestId, timeoutMs = 30 * 60_000) {
    return interactionBroker.createRequest({
      requestId,
      kind: "delivery_approval", channelMode: "notify_only",
      projectId: task.projectId, taskId: task.id, runId: task.activeRunId,
      clientId: memberName || "AI", risk: "low",
      title: "验收 AI 工作成果：" + task.title,
      detail: summary, timeoutMs,
    }).record;
  }

  // The broker is in-memory. Preserve the original decision ID and deadline
  // across restarts, without calling feedback or applying direct-trust again.
  function restoreReview(task) {
    const { requestId, memberName } = task.supervision;
    const deadline = Date.parse(task.supervision.reviewExpiresAt) || Date.parse(task.evidence?.verifiedAt) + 30 * 60_000;
    const left = deadline - Date.now();
    if (requestId && left >= 1000) requestReview(task, memberName, task.evidence?.summary || task.title, requestId, left);
  }

  function finish(task, result, memberName, attemptId = result.attemptId) {
    if (attemptId !== undefined && !isCurrent(task, attemptId)) return null;
    const latest = activeRun(task)?.dispatches?.at(-1);
    if (latest && (latest.status !== "active" || latest.attemptId !== task.supervision?.attemptId)) return null;
    if (!["running", "waiting_user", "disconnected"].includes(task.status)) return null;
    if (!result.ok || (!awaitingGuiReply(result.delivery) && !String(result.reply || "").trim())) {
      transitionTask(task.id, "failed", { runId: task.activeRunId });
      return null;
    }
    if (awaitingGuiReply(result.delivery)) {
      update(task, result.delivery === "ax_pasted_only" ? "awaiting_send" : "awaiting_reply");
      return null;
    }
    move(activeRun(task), task.supervision?.attemptId, "settled", "reply");
    if (task.supervision?.git) {
      update(task, "awaiting_commit");
      return null;
    }
    return feedback(task, result.reply, memberName);
  }

  return { dispatch, start, isCurrent, onTransition, feedback, finish, restoreReview };
}
