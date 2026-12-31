/* T12：将真实 SSE 任务事件归一化为可去重、可点击的桌面提示。 */

const STATUS_NOTICES = {
  running: { title: "任务正在执行", message: "开始执行", tone: "running", durationMs: 4000 },
  pending_review: { title: "任务待验收", message: "已提交成果，请审核", tone: "review", durationMs: 4000 },
  waiting_user: { title: "任务需要确认", message: "等待你的确认或补充信息", tone: "waiting", durationMs: 5000, focus: "inbox" },
  failed: { title: "任务执行失败", message: "执行失败，请查看详情", tone: "error", durationMs: 5000 },
  verify_failed: { title: "任务验证失败", message: "验证未通过，请查看日志", tone: "error", durationMs: 5000 },
  merge_conflict: { title: "任务合并冲突", message: "合并已中止，请处理冲突", tone: "error", durationMs: 5000 },
  done: { title: "任务已完成", message: "已通过审批并完成", tone: "success", durationMs: 3500 },
};

const QUICK_VIEW = {
  waiting_user: { priority: 0, label: "需确认", focus: "inbox" },
  failed: { priority: 1, label: "失败", focus: "tasks" },
  verify_failed: { priority: 1, label: "验证失败", focus: "tasks" },
  merge_conflict: { priority: 1, label: "合并冲突", focus: "tasks" },
  pending_review: { priority: 2, label: "待验收", focus: "tasks" },
  running: { priority: 3, label: "执行中", focus: "tasks" },
  disconnected: { priority: 4, label: "连接中断", focus: "tasks" },
};

function text(value, fallback = "未命名任务") {
  return String(value || fallback).replace(/[\r\n]+/g, " ").trim().slice(0, 140) || fallback;
}

export function buildTaskProgressNotice({ eventName, payload, projectId, previousTask = null } = {}) {
  if (!projectId || !["task.created", "task.dispatched", "task.updated"].includes(eventName)) return null;
  const task = payload?.task || payload;
  if (!task?.id || task.projectId !== projectId) return null;
  const meta = STATUS_NOTICES[task.status];
  if (!meta) return null;
  const reworkCount = Array.isArray(task.reworkHistory) ? task.reworkHistory.length : 0;
  const previousReworkCount = Array.isArray(previousTask?.reworkHistory) ? previousTask.reworkHistory.length : 0;
  if (
    previousTask?.id === task.id &&
    previousTask.status === task.status &&
    previousTask.activeRunId === task.activeRunId &&
    previousReworkCount === reworkCount
  ) return null;
  const isReworkRestart = task.status === "running" && reworkCount > 0 && previousTask?.status !== "running";
  return {
    key: `task:${task.id}:${task.status}:${task.activeRunId || ""}:${reworkCount}`,
    taskId: task.id,
    title: meta.title,
    message: `${text(task.title)} · ${isReworkRestart ? "返工后重新执行" : meta.message}`,
    tone: meta.tone,
    focus: meta.focus || "tasks",
    durationMs: meta.durationMs,
  };
}

export function buildInteractionNotice({ eventName, payload, projectId } = {}) {
  const request = payload?.record || payload;
  const requestId = request?.requestId || request?.id;
  if (eventName !== "interaction.created" || !projectId || !requestId || request.projectId !== projectId) return null;
  return {
    key: `interaction:${requestId}`,
    taskId: request.taskId || "",
    title: "有新的待确认事项",
    message: text(request.title, "AI 请求交互确认"),
    tone: "waiting",
    focus: "inbox",
    durationMs: 5000,
  };
}

export function selectTaskQuickView(tasks, projectId, { limit = 6 } = {}) {
  if (!projectId || !Array.isArray(tasks)) return [];
  return tasks
    .filter((task) => task?.projectId === projectId && QUICK_VIEW[task.status])
    .map((task, index) => ({
      taskId: task.id,
      title: text(task.title),
      status: task.status,
      statusLabel: QUICK_VIEW[task.status].label,
      focus: QUICK_VIEW[task.status].focus,
      priority: QUICK_VIEW[task.status].priority,
      updatedAt: Date.parse(task.updatedAt || "") || 0,
      index,
    }))
    .sort((a, b) => a.priority - b.priority || b.updatedAt - a.updatedAt || a.index - b.index)
    .slice(0, Math.max(1, Math.min(12, Number(limit) || 6)))
    .map(({ priority, updatedAt, index, ...item }) => item);
}
