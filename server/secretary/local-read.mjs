import { scrubSecrets } from "../core/protocol.mjs";
import { answerWorkspaceQuery } from "./workspace-assistant.mjs";
import { QUOTA_STATUS_LABELS } from "./model-knowledge.mjs";

const statusLabels = {
  draft: "草稿", ready: "待执行", running: "执行中", blocked: "阻塞", waiting_user: "等待用户",
  disconnected: "已断开", pending_review: "待验收", verify_failed: "校验失败", failed: "执行失败",
  merge_conflict: "合并冲突", done: "已完成", cancelled: "已取消",
};

// Only return the fields needed for display. Never serialize task contracts,
// run histories, member settings or quota notes into a local answer.
export function answerLocalRead(read, { message, projectId, task, deps, listMembers, audienceMode }) {
  let action = "answer", text, workspaceReport;
  switch (read.kind) {
    case "workspace": {
      const answer = answerWorkspaceQuery({ message, projectId, tools: deps.workspaceTools });
      text = answer.message;
      workspaceReport = answer.report;
      action = "workspace_report";
      break;
    }
    case "panel":
      action = read.panel;
      text = "已打开" + read.name;
      break;
    case "progress": {
      if (!projectId) {
        text = "请先选择工程。";
        break;
      }
      const p = deps.listProjectTasks(projectId).progress;
      text = `当前工程进度（有效叶子任务）已完成 ${p.doneLeaves}/${p.validLeaves}，待验收 ${p.pendingReview}，阻塞 ${p.blocked}，校验失败 ${p.verifyFailed}。`;
      break;
    }
    case "task":
      text = task ? `当前任务「${task.title}」· ${statusLabels[task.status] || task.status}（${task.status}）。` +
        (task.contract?.goal ? "\n目标：" + task.contract.goal.slice(0, 240) : "") : "请先在左栏选择任务。";
      break;
    case "members": {
      const members = listMembers().filter(m => m.kind !== "mcp" && (!read.member ||
        [m.name, m.id].some(v => v?.toLowerCase() === read.member.toLowerCase())));
      const lines = members.slice(0, 20).map(m => {
        const state = m.enabled === false ? "停用" : m.busy ? "忙碌" : m.handshake?.status || "未核验";
        return `@${m.name} · ${state} · 额度${QUOTA_STATUS_LABELS[m.quotaStatus] || "未反馈"}`;
      });
      text = lines.length ? `本机记录共 ${members.length} 位成员（额度来自人工反馈）\n` + lines.join("\n") : "未找到匹配的成员。";
      break;
    }
    default: throw new Error("未知的本地查询");
  }
  const reply = scrubSecrets(text);
  const panel = read.kind === "panel";
  return {
    command: { action, message: reply }, pending: false,
    ...(workspaceReport && { workspaceReport }),
    router: {
      schemaVersion: "v2.dock_router", route: panel ? "local_ui_or_task" : "status_or_advice",
      audienceMode, reply: reply.slice(0, 320), requiresConfirmation: false,
      ...(panel && { proposedAction: { actionType: action } }),
    },
  };
}
