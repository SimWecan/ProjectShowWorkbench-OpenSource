/**
 * server/secretary/merge-conflict-assistant.mjs
 *
 * 合并冲突自动分诊与工具编排（v2.merge_conflict_resolve）：
 * - 当任务进入 merge_conflict（CONTENT_CONFLICT）时自动触发；
 * - 严格基于 merge.prepare / merge.conflicts / merge.resolve / merge.verify 生成受限工具调用计划；
 * - 硬安全红线：autoPublishAllowed 恒为 false，needsUserConfirmation 恒为 true，绝不自动合入目标分支。
 */

import { scrubSecrets } from "../core/protocol.mjs";
import { resolveEffectiveQuotaFeedback } from "./model-knowledge.mjs";
import { audienceForTechnicalDepth } from "./relative-value.mjs";

export const MERGE_TOOL_ALLOWLIST = Object.freeze([
  "merge.prepare",
  "merge.conflicts",
  "merge.resolve",
  "merge.verify",
]);

export const MERGE_CONFLICT_RESOLVE_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: [
    "schemaVersion",
    "taskId",
    "transactionId",
    "conflictSeverity",
    "strategy",
    "audienceMode",
    "summary",
    "conflictFiles",
    "toolPlan",
    "recommendedMemberId",
    "autoPublishAllowed",
    "needsUserConfirmation",
  ],
  properties: {
    schemaVersion: { type: "string", enum: ["v2.merge_conflict_resolve"] },
    taskId: { type: "string", maxLength: 64 },
    transactionId: { type: ["string", "null"], maxLength: 64 },
    conflictSeverity: {
      type: "string",
      enum: ["low", "medium", "high", "blocked_by_redaction_or_size"],
    },
    strategy: {
      type: "string",
      enum: ["local_tool_resolve", "delegate_member_rebase", "manual_review_required"],
    },
    audienceMode: { type: "string", enum: ["vibe", "hybrid", "pro_dev"] },
    summary: { type: "string", maxLength: 220 },
    conflictFiles: {
      type: "array",
      minItems: 1,
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "action", "reason"],
        properties: {
          path: { type: "string", maxLength: 180 },
          action: { type: "string", enum: ["inspect_and_resolve", "delegate_rebase", "manual_only"] },
          reason: { type: "string", maxLength: 140 },
        },
      },
    },
    toolPlan: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["tool", "targetPath", "purpose"],
        properties: {
          tool: { type: "string", enum: [...MERGE_TOOL_ALLOWLIST] },
          targetPath: { type: ["string", "null"], maxLength: 180 },
          purpose: { type: "string", maxLength: 140 },
        },
      },
    },
    recommendedMemberId: { type: ["string", "null"], maxLength: 64 },
    autoPublishAllowed: { type: "boolean", enum: [false] },
    needsUserConfirmation: { type: "boolean", enum: [true] },
    safetyNotes: {
      type: "array",
      maxItems: 4,
      items: { type: "string", maxLength: 160 },
    },
  },
});

function cleanText(value, maxLen = 140) {
  return scrubSecrets(String(value ?? "").replace(/\s+/g, " ").trim()).slice(0, maxLen);
}

function normalizeConflictEntries(conflictDetails = {}) {
  // Transactions expose conflictFiles. Legacy callers use conflicts or files.
  // Combine risk flags before applying the display limit, even on duplicates.
  const paths = new Map();
  let blocked = Boolean(conflictDetails?.redacted || conflictDetails?.truncated || conflictDetails?.binary);
  for (const key of ["conflictFiles", "conflicts", "files"]) {
    const list = conflictDetails?.[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const raw = typeof item === "string" ? item : item?.path;
      const path = typeof raw === "string" ? cleanText(raw, 180) : "";
      if (!path || path !== raw || /[\\:\x00-\x1f]/.test(path) ||
          path.split("/").some(part => !part || [".", "..", ".git"].includes(part.toLowerCase()))) {
        blocked = true;
        continue;
      }
      const entry = paths.get(path) || { path };
      for (const flag of ["redacted", "truncated", "binary"]) {
        if (item[flag]) { entry[flag] = true; blocked = true; }
      }
      paths.set(path, entry);
    }
  }
  const entries = [...paths.values()].slice(0, 12);
  return { entries, count: paths.size, blocked: blocked || paths.size > 12 || !entries.length };
}

function isMemberAvailable(m) {
  if (!m?.id || cleanText(m.id, 64) !== m.id || !["api", "gui", "cli"].includes(m.kind)) return false;
  if (m.enabled === false || m.busy || m.online === false || m.handshake?.ok === false ||
      ["offline", "failed", "error"].includes(m.handshake?.status)) return false;
  return resolveEffectiveQuotaFeedback(m.quotaFeedback || { status: m.quotaStatus }).status !== "exhausted";
}

function pickBestConflictMember(members = []) {
  const candidates = (Array.isArray(members) ? members : [])
    .filter(isMemberAvailable)
    .map((m) => {
      const caps = m.modelKnowledge?.capabilities || m.capabilities || {};
      const refactor = Number(caps.refactor ?? 0);
      const debugging = Number(caps.debugging ?? 0);
      const coding = Number(caps.coding ?? 0);
      const score = refactor * 0.45 + debugging * 0.35 + coding * 0.2;
      return { id: cleanText(m.id || m.name, 64), name: cleanText(m.name || m.id, 48), score };
    })
    .filter((m) => m.id)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id, "en"));
  return candidates[0] || null;
}

/**
 * 确定性构造 v2.merge_conflict_resolve 提案（文件数与安全标记决定处理策略）
 */
export function buildDeterministicMergeConflictPlan({
  task = null,
  conflictDetails = {},
  members = [],
  technicalDepth = 0.5,
  audienceMode = "",
} = {}) {
  const taskId = cleanText(task?.id || conflictDetails?.taskId || "unknown_task", 64);
  const transactionId = conflictDetails?.transactionId ? cleanText(conflictDetails.transactionId, 64) : null;
  const mode = ["vibe", "hybrid", "pro_dev"].includes(audienceMode)
    ? audienceMode
    : audienceForTechnicalDepth(technicalDepth);

  const { entries: realFiles, count: fileCount, blocked: hasBlockedFile } = normalizeConflictEntries(conflictDetails);
  const entries = fileCount ? realFiles : [{ path: "(待 merge.conflicts 枚举冲突文件)" }];

  let conflictSeverity = "low";
  let strategy = "local_tool_resolve";
  let recommendedMemberId = null;
  const safetyNotes = [
    "所有冲突处理仅在隔离合并事务区进行，严禁自动合入主分支，须经用户显式确认后发布。",
  ];

  if (hasBlockedFile) {
    conflictSeverity = "blocked_by_redaction_or_size";
    strategy = "manual_review_required";
    safetyNotes.push("冲突清单不完整或存在无法安全处理的文件，禁止自动写入 merge.resolve，请人工核对。");
  } else if (fileCount >= 3) {
    conflictSeverity = "high";
    const best = pickBestConflictMember(members);
    if (best) {
      strategy = "delegate_member_rebase";
      recommendedMemberId = best.id;
      safetyNotes.push(`涉及 ${fileCount} 个文件跨模块冲突，建议由强重构/排错成员 ${best.name} 接力处理并重跑验证。`);
    } else {
      strategy = "manual_review_required";
      safetyNotes.push(`涉及 ${fileCount} 个冲突文件且暂无可用外部执行成员，请人工核对冲突后再合并。`);
    }
  } else if (fileCount === 2) {
    conflictSeverity = "medium";
    strategy = "local_tool_resolve";
  }

  const fileAction =
    strategy === "local_tool_resolve"
      ? "inspect_and_resolve"
      : strategy === "delegate_member_rebase"
        ? "delegate_rebase"
        : "manual_only";

  const conflictFiles = entries.map((e) => ({
    path: e.path,
    action: e.redacted || e.truncated || e.binary ? "manual_only" : fileAction,
    reason: cleanText(
      e.redacted
        ? "包含脱敏占位，禁止自动合并写入"
        : e.truncated
          ? "文件超长被截断，需人工完整核对"
          : e.binary
            ? "二进制文件冲突，需人工选择版本"
            : strategy === "local_tool_resolve"
              ? "隔离区读取冲突标记并生成合并建议，经用户确认后写入"
              : strategy === "delegate_member_rebase"
                ? "多文件联锁冲突，建议由指定强模型在隔离区统一变基处理"
                : "需人工核对双方改动后确认保留方案",
      140
    ),
  }));

  const toolPlan = [];
  if (!transactionId) {
    toolPlan.push({
      tool: "merge.prepare",
      targetPath: null,
      purpose: "在隔离区创建合并事务并锁定冲突快照",
    });
  }
  const inspectTargets = realFiles.slice(0, 3);
  if (!inspectTargets.length) {
    toolPlan.push({
      tool: "merge.conflicts",
      targetPath: null,
      purpose: "拉取当前事务的完整冲突文件清单",
    });
  } else {
    for (const f of inspectTargets) {
      toolPlan.push({
        tool: "merge.conflicts",
        targetPath: f.path,
        purpose: cleanText(`读取 ${f.path} 的冲突块与 expectedHash`, 140),
      });
    }
  }
  if (strategy === "local_tool_resolve") {
    for (const f of inspectTargets.slice(0, 2)) {
      toolPlan.push({
        tool: "merge.resolve",
        targetPath: f.path,
        purpose: cleanText(`经用户确认后在隔离区写入 ${f.path} 合并结果`, 140),
      });
    }
    toolPlan.push({
      tool: "merge.verify",
      targetPath: null,
      purpose: "在隔离区校验零冲突残留并执行验收测试",
    });
  }

  const taskTitle = cleanText(task?.title || taskId, 48);
  let summary = "";
  if (mode === "vibe") {
    summary =
      strategy === "local_tool_resolve"
        ? `任务「${taskTitle}」在合并时发现 ${fileCount} 处文件改动重叠，助手可先在安全隔离区整理合并方案并跑检查，你确认后再正式合并。`
        : strategy === "delegate_member_rebase"
          ? `任务「${taskTitle}」有 ${fileCount} 个文件同时改到同一区域，建议交给更擅长整合代码的 AI 先在隔离区理顺，确认没问题再合并。`
          : `任务「${taskTitle}」需要人工核对冲突文件，请先检查双方改动并确认保留方案。`;
  } else {
    summary =
      strategy === "local_tool_resolve"
        ? `任务 ${taskId} 触发 CONTENT_CONFLICT（${fileCount} 个文件），已生成隔离区 merge.conflicts → merge.resolve → merge.verify 提案，待确认后执行。`
        : strategy === "delegate_member_rebase"
          ? `任务 ${taskId} 存在 ${fileCount} 个跨文件合并冲突，建议由 ${recommendedMemberId} 接手变基解决并通过 merge.verify 校验。`
          : `任务 ${taskId} 命中脱敏/超长/高风险冲突拦截，禁止自动 merge.resolve，仅提供只读排查步骤待人工确认。`;
  }

  return {
    schemaVersion: "v2.merge_conflict_resolve",
    taskId,
    transactionId,
    conflictSeverity,
    strategy,
    audienceMode: mode,
    summary: cleanText(summary, 220),
    conflictFiles,
    toolPlan: toolPlan.slice(0, 8),
    recommendedMemberId,
    autoPublishAllowed: false,
    needsUserConfirmation: true,
    safetyNotes: safetyNotes.slice(0, 4),
  };
}
