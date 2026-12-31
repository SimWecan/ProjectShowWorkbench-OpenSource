/**
 * server/secretary/digest.mjs — 下游回复硬清洗、客观证据包核验 (EvidenceBundle) 与三档真实性汇报提纯
 *
 * 三档真实性徽章（防口头假完成注水）：
 * - verified_complete ("实证完备")
 * - partial_or_unverified ("部分完成 / 待验证")
 * - unsubstantiated_claim ("无真实变更证据，仅 AI 自述")
 */

import { scrubSecrets } from "../core/protocol.mjs";
import { cleanGuiReplyText } from "../orchestrator/adapters/gui-bridge.mjs";

const COMPLETION_CLAIM_RE = /(?:已经?修复|已经?完成|已经?修改|已经?实现|修复完毕|修改完毕|全部通过|测试通过|fixed|implemented|all tests pass|completed the changes)/i;

export function hardCleanMemberReply(rawText = "", memberKind = "") {
  let cleaned = scrubSecrets(String(rawText || ""));
  if (memberKind === "gui") {
    cleaned = cleanGuiReplyText(cleaned);
  }
  // 折叠超长连续堆栈行（保留首尾关键帧，防止刷屏）
  const lines = cleaned.split(/\r?\n/);
  const out = [];
  let stackRun = 0;
  for (const line of lines) {
    if (/^\s+at\s+\S+/.test(line)) {
      stackRun += 1;
      if (stackRun <= 4) out.push(line);
      else if (stackRun === 5) out.push("    ... [长堆栈已由秘书折叠，展开原文可看完整帧]");
    } else {
      stackRun = 0;
      out.push(line);
    }
  }
  return out.join("\n").trim();
}

/** 采集硬事实证据包并判定三档真实性徽章 */
export function evaluateReplyTruthfulness({
  replyText = "",
  stepMode = "",
  mode = "",
  hasWorktree = false,
  diffScope = null,
  changedFiles: directChangedFiles = null,
  outOfScopeFiles: directOutOfScopeFiles = null,
  deliveryOk = true,
  task = null,
} = {}) {
  const effectiveMode = stepMode || mode || "read";
  const cleaned = String(replyText || "");
  const claimsDone = COMPLETION_CLAIM_RE.test(cleaned);
  const changedFiles = Array.isArray(directChangedFiles)
    ? directChangedFiles
    : Array.isArray(diffScope?.changedFiles)
      ? diffScope.changedFiles
      : [];
  const outOfScopeFiles = Array.isArray(directOutOfScopeFiles)
    ? directOutOfScopeFiles
    : Array.isArray(diffScope?.outOfScopeFiles)
      ? diffScope.outOfScopeFiles
      : [];

  if (!deliveryOk) {
    return {
      verdict: "partial_or_unverified",
      verdictLabel: "执行异常 / 待重试",
      canMarkTaskDone: false,
      changedFiles,
      outOfScopeFiles,
      warning: "下游执行通道返回失败状态，未产生有效完成实证。",
    };
  }

  // 写入步骤或挂载了 worktree 时，AI 口头宣称已改完但 git diff 为 0 -> 判定“自述与事实不符”！
  if ((effectiveMode === "write" || hasWorktree) && claimsDone && changedFiles.length === 0) {
    return {
      verdict: "unsubstantiated_claim",
      verdictLabel: "无真实变更证据，仅 AI 自述",
      canMarkTaskDone: false,
      changedFiles: [],
      outOfScopeFiles: [],
      warning: "AI 回复中宣称已完成修改，但隔离工作区 git diff 未检测到任何真实文件变更，已锁定「标为完成」防止虚假进度。",
    };
  }

  if (outOfScopeFiles.length > 0) {
    return {
      verdict: "partial_or_unverified",
      verdictLabel: "存在越界修改 · 待审查",
      canMarkTaskDone: false,
      changedFiles,
      outOfScopeFiles,
      warning: `检测到 ${outOfScopeFiles.length} 个超出任务契约白名单的文件修改：${outOfScopeFiles.slice(0, 4).join(", ")}`,
    };
  }

  if (effectiveMode === "write") {
    if (changedFiles.length > 0) {
      return {
        verdict: "verified_complete",
        verdictLabel: "实证完备（已核验真实文件变更）",
        canMarkTaskDone: task ? task.status !== "done" : true,
        changedFiles,
        outOfScopeFiles: [],
        warning: "",
      };
    }
    return {
      verdict: "partial_or_unverified",
      verdictLabel: "部分完成 / 尚无文件改动",
      canMarkTaskDone: false,
      changedFiles: [],
      outOfScopeFiles: [],
      warning: "",
    };
  }

  // 只读分析/诊断步骤
  return {
    verdict: cleaned.length >= 16 ? "verified_complete" : "partial_or_unverified",
    verdictLabel: cleaned.length >= 16 ? "只读调研完成" : "回复过短 / 待核实",
    canMarkTaskDone: false,
    changedFiles,
    outOfScopeFiles,
    warning: "",
  };
}

/** 构造标准化 ReplyDigest 结构（零脑补硬约束：只引用实际发生的改动与原文摘录） */
export function buildDeterministicDigest({
  turnId,
  skillId = "skill.general_dispatch",
  stepResults = [],
  task = null,
} = {}) {
  const summaries = [];
  const steps = [];
  const changes = [];
  const discrepancies = [];
  const evidenceRefs = [];
  const rawCollapsed = [];

  let overallVerdict = "verified_complete";
  let overallVerdictLabel = "实证完备";
  let canMarkTaskDone = false;

  for (const sr of stepResults) {
    const cleaned = hardCleanMemberReply(sr.reply || sr.error || "", sr.memberKind);
    const firstLines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join(" ");
    if (firstLines) {
      summaries.push(`@${sr.member} (${sr.mode === "write" ? "写" : "读"}): ${firstLines.slice(0, 220)}`);
    }

    const truth = sr.truth || evaluateReplyTruthfulness({
      replyText: cleaned,
      stepMode: sr.mode,
      hasWorktree: Boolean(sr.worktreePath),
      diffScope: sr.diffScope,
      deliveryOk: sr.ok,
      task,
    });

    steps.push({
      stepId: sr.stepId,
      member: sr.member,
      mode: sr.mode || "read",
      ok: Boolean(sr.ok),
      status: sr.status || (sr.ok ? "done" : "failed"),
      latencyMs: sr.latencyMs || 0,
      worktreePath: sr.worktreePath || "",
      cleanedReply: cleaned,
      error: sr.error || "",
    });

    if (truth.verdict === "unsubstantiated_claim") {
      overallVerdict = "unsubstantiated_claim";
      overallVerdictLabel = truth.verdictLabel;
    } else if (truth.verdict === "partial_or_unverified" && overallVerdict !== "unsubstantiated_claim") {
      overallVerdict = "partial_or_unverified";
      overallVerdictLabel = truth.verdictLabel;
    }
    if (truth.canMarkTaskDone && overallVerdict === "verified_complete") {
      canMarkTaskDone = true;
    }
    if (truth.warning) discrepancies.push(truth.warning);

    for (const f of truth.changedFiles || []) {
      changes.push({ path: f, kind: "modified", stepId: sr.stepId });
    }
    if (cleaned) {
      evidenceRefs.push({ stepId: sr.stepId, member: sr.member, excerpt: cleaned.slice(0, 180) });
      rawCollapsed.push({ stepId: sr.stepId, member: sr.member, rawText: cleaned.slice(0, 8000) });
    }
  }

  return {
    turnId,
    skillId,
    verdict: overallVerdict,
    verdictLabel: overallVerdictLabel,
    canMarkTaskDone,
    taskId: task?.id || null,
    summary: summaries.join("\n") || "本轮步骤已执行完毕。",
    steps,
    changes,
    discrepancies,
    evidenceRefs,
    rawCollapsed,
  };
}
