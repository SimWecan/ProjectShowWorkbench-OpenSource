import { scrubSecrets } from "../core/protocol.mjs";

// Match the whole question. A keyword inside a task, quoted title or compound
// request is not permission to read workspace data.
export function readQuestion(message) {
  const text = String(message || "").trim();
  if (text.length > 240) return "";
  return text.replace(/\s+/g, "").replace(/[。？?！!]+$/, "")
    .replace(/^(?:请问|请)?(?:帮我|给我)?(?:看看|看下|查看|查询|显示|列出|汇报|告诉我|核验(?!结果)|看一?下)?/, "");
}

export function workspaceQueryKind(message) {
  const text = readQuestion(message);
  if (/^(?:工程清单|工程列表|有哪些工程|所有工程|(?:本机)?(?:一共|共)?(?:登记了?|有)?(?:多少|几个|哪些)个?工程)$/.test(text)) return "list";
  if (/^(?:(?:当前)?工程)?(?:相较上次|较上次|比上次|与上次|上次核验后)(?:核验)?(?:有|的)?(?:什么|哪些|多少)?(?:变化|改动|差异)(?:了(?:什么|多少|哪些))?$/.test(text) || /^(?:当前工程)?有什么变化$/.test(text)) return "delta";
  if (/^(?:当前)?(?:工作区|工程|git)?(?:有|的)?(?:什么|哪些|多少个?)?(?:改动|变更)(?:文件)?(?:情况|列表|有多少|多少|有哪些|是什么|了哪些文件)?$|^(?:当前)?(?:工作区状态|修改了(?:哪些|什么)文件)$/i.test(text)) return "changes";
  if (/^(?:当前工程|(?:当前)?(?:工程|工作区)(?:的)?(?:汇报|概况|状态|摘要|核验结果)|核验结果|(?:当前)?(?:工程)?(?:的|有)?(?:代码统计|代码行数|代码有?多少行|多少行代码|分支(?:是什么)?))$/.test(text)) return "summary";
  return null;
}

function number(value) {
  return Number(value || 0).toLocaleString("zh-CN");
}

function signed(value) {
  const n = Number(value || 0);
  return `${n > 0 ? "+" : ""}${number(n)}`;
}

function sampledAt(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { hour12: false }) : "未知";
}

function summaryText(summary, total, capturedAt) {
  return `已核验当前工程「${summary.name}」，共登记 ${number(total)} 个工程。\n` +
    `分支：${summary.branch || (summary.isGitRepo ? "HEAD" : "非 Git / 未知")}；改动文件 ${number(summary.changedCount)} 个（+${number(summary.totalAdded)} / -${number(summary.totalDeleted)}）。\n` +
    `有效代码 ${number(summary.codeLines)} 行，总行数 ${number(summary.totalLines)}；采样时间 ${sampledAt(capturedAt)}。`;
}

function listText(result) {
  const lines = result.projects.map((project, index) =>
    `${index + 1}. ${project.name} · ${project.available ? "目录可用" : "目录失效"} · ${project.branch || "无已核验分支"}`);
  return `已登记 ${number(result.total)} 个工程${lines.length ? `：\n${lines.join("\n")}` : "。"}`;
}

function changesText(summary, capturedAt) {
  const files = summary.changedFiles || [];
  const lines = files.slice(0, 10).map(file => `· ${file}`);
  if (files.length > 10) lines.push(`· 其余 ${files.length - 10} 个文件`);
  return `当前工程「${summary.name}」有 ${number(files.length)} 个改动文件，累计 +${number(summary.totalAdded)} / -${number(summary.totalDeleted)} 行。` +
    `${lines.length ? `\n${lines.join("\n")}` : "\n工作区当前干净。"}\n采样时间 ${sampledAt(capturedAt)}。`;
}

function deltaText(result) {
  const comparison = result.comparison;
  if (!comparison) return "尚无上次已核验快照；请先切换或刷新当前工程建立基线，再询问较上次的变化。";
  if (!comparison.changed) return `与上次核验相比没有变化。当前采样时间 ${sampledAt(comparison.currentVerifiedAt)}。`;
  const d = comparison.deltas, lines = [];
  if (comparison.branchChanged) lines.push(`分支：${comparison.previous.branch || "未知"} → ${comparison.current.branch || "未知"}`);
  if (d.changedCount) lines.push(`改动文件数：${number(comparison.previous.changedCount)} → ${number(comparison.current.changedCount)}（${signed(d.changedCount)}）`);
  if (d.totalAdded || d.totalDeleted) lines.push(`改动行数：新增 ${signed(d.totalAdded)}，删除 ${signed(d.totalDeleted)}`);
  if (d.codeLines || d.totalLines) lines.push(`有效代码 ${signed(d.codeLines)} 行，总行数 ${signed(d.totalLines)}`);
  if (comparison.changedFiles.added.length) lines.push(`新出现改动：${comparison.changedFiles.added.join("、")}`);
  if (comparison.changedFiles.removed.length) lines.push(`不再改动：${comparison.changedFiles.removed.join("、")}`);
  return `较上次已核验快照：\n${lines.length ? lines.join("\n") : "Git HEAD 或其他核验字段已变化。"}\n当前采样时间 ${sampledAt(comparison.currentVerifiedAt)}。`;
}

/**
 * Resolve answers exclusively from the server-owned tool registry. No prompt,
 * directory, source text or numeric estimate is sent to a local/external model.
 */
export function answerWorkspaceQuery({ message, projectId, tools }) {
  const kind = workspaceQueryKind(message);
  if (!kind) return null;
  if (kind === "list") {
    const result = tools.call("workspace.list", {});
    const projects = result.projects.map(({ projectId, name, available, branch }) => ({ projectId, name, available, branch }));
    return { kind, message: scrubSecrets(listText({ ...result, projects })), report: { kind, total: result.total, projects, capturedAt: result.capturedAt } };
  }
  if (!projectId) {
    return { kind, message: "请先选择工程，再读取当前工作区核验结果。", report: { kind, projectId: null, unavailable: true } };
  }
  if (kind === "delta") {
    const result = tools.call("workspace.memory_read", { projectId });
    return { kind, message: scrubSecrets(deltaText(result)), report: { kind, projectId, comparison: result.comparison, live: result.live, liveError: result.liveError } };
  }
  const result = tools.call("workspace.inspect", { projectId });
  const { summary, verification } = result;
  const text = kind === "changes" ? changesText(summary, verification.capturedAt) : summaryText(summary, tools.call("workspace.list", {}).total, verification.capturedAt);
  return {
    kind,
    message: scrubSecrets(text),
    report: { kind, projectId, summary, capturedAt: verification.capturedAt, verification },
  };
}
