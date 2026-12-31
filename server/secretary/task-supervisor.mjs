import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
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

// 同一个 worktree 可反复派工。每次只保留最新一轮的状态，正文留在消息和审批单中。
export function createTaskSupervisor({
  prepareDispatch, deliver, getTask, transitionTask, advanceTaskToPendingReview,
  approveTaskCompletion, getApprovalPolicy, interactionBroker, onEvent, persist,
}) {
  function update(task, phase, fields = {}) {
    task.supervision = {
      ...task.supervision, ...fields, phase, updatedAt: new Date().toISOString(),
    };
    onEvent?.("secretary.task_status", {
      projectId: task.projectId, taskId: task.id, status: task.status, ...task.supervision,
    });
  }

  function start(task, run, memberName, managed = false) {
    task.supervision = { attemptId: randomUUID(), runId: run.id, memberName, managed,
      startedAt: new Date().toISOString() };
    delete run.stoppedAt;
    delete run.stopReason;
    update(task, "monitoring");
  }

  function onTransition(task, from, context) {
    if (from === "pending_review") interactionBroker.invalidateDelivery(task.id);
    const current = task.supervision;
    if (!current || current.runId !== task.activeRunId) return;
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

  function dispatch(taskId, options = {}) {
    const { accepted, member } = prepareDispatch(taskId, options);
    const { task, run } = accepted;
    const { attemptId } = task.supervision;
    deliver(task, member, run, { mode: options.mode, attemptId }).catch(err => {
      if (!isCurrent(task, attemptId)) return;
      const error = scrubSecrets(String(err?.message || err)).slice(0, 300);
      if (task.status === "running") transitionTask(task.id, "failed", { runId: run.id });
      else update(task, "error");
      const event = { projectId: task.projectId, taskId, runId: run.id, attemptId, error };
      persist({ type: "task.delivery_failed", ...event });
      onEvent?.("task.delivery_failed", event);
    });
    return accepted;
  }

  function isCurrent(task, attemptId) {
    return getTask(task.id) === task && task.supervision?.attemptId === attemptId &&
      task.supervision.runId === task.activeRunId;
  }

  // 派工与对话回传走同一审批策略，直接信任也必须通过状态机和验收门禁。
  function feedback(task, reply, memberName) {
    const summary = scrubSecrets(String(reply)).trim().slice(0, 1200);
    const policy = getApprovalPolicy();
    if (policy === "direct_trust") {
      const result = approveTaskCompletion(task.id, { approvedBy: policy, summary });
      return { policy, completed: true, taskId: task.id, status: result.task.status,
        autoCompletedParents: result.autoCompletedParents || [] };
    }
    advanceTaskToPendingReview(task);
    if (task.status !== "pending_review") throw new Error("任务当前无法进入待验收状态");
    interactionBroker.invalidateDelivery(task.id);
    const { record } = interactionBroker.createRequest({
      kind: "delivery_approval", channelMode: "notify_only",
      projectId: task.projectId, taskId: task.id, runId: task.activeRunId,
      clientId: memberName || "AI", risk: "low",
      title: "验收 AI 工作成果：" + task.title,
      detail: summary, timeoutMs: 30 * 60_000,
    });
    if (task.supervision) update(task, "review", { requestId: record.requestId, memberName });
    return { policy, completed: false, taskId: task.id, status: task.status,
      requestId: record.requestId, approvalRequestId: record.requestId };
  }

  function finish(task, result, memberName) {
    if (!["running", "waiting_user", "disconnected"].includes(task.status)) return null;
    if (!result.ok || (!awaitingGuiReply(result.delivery) && !String(result.reply || "").trim())) {
      transitionTask(task.id, "failed", { runId: task.activeRunId });
      return null;
    }
    if (awaitingGuiReply(result.delivery)) {
      update(task, result.delivery === "ax_pasted_only" ? "awaiting_send" : "awaiting_reply");
      return null;
    }
    return feedback(task, result.reply, memberName);
  }

  return { dispatch, start, isCurrent, onTransition, feedback, finish };
}
