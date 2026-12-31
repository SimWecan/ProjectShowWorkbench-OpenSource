/**
 * server/secretary/schema.mjs — 秘书 Agent 配置、规划协议 (SecretaryPlan)、汇报提纯 (ReplyDigest) 与受控 UIAction 强校验
 */

import { scrubSecrets } from "../core/protocol.mjs";
import { normalizeSkillId } from "./skill-packs.mjs";

export const VALID_DELEGATION_MODES = new Set(["direct", "suggest", "delegate"]);
export const VALID_INTENTS = new Set(["diagnose", "edit", "review", "organize", "explain", "ui_nav"]);
export const VALID_UI_ACTION_TYPES = new Set([
  "ui.focus_panel",
  "ui.prefill_composer",
  "ui.toggle_mode",
  "ui.highlight_control",
]);
export const VALID_FOCUS_PANELS = new Set([
  "project_tree",
  "diff_drawer",
  "approval_center",
  "file_browser",
  "raw_log",
  "token_ledger",
  "secretary_settings",
  "secretary_memory",
]);

export const DEFAULT_SECRETARY_CONFIG = Object.freeze({
  enabled: false,
  provider: "none",
  baseUrl: "",
  model: "",
  thinkingLevel: "none",
  defaultDelegationMode: "suggest", // "suggest" | "delegate"
  directBypass: true,               // 显式 @成员 时保持 0ms 直控不改派
  autoDistillReplies: true,         // 对长回复或 GUI 回复生成真实性核验与降噪提纯卡
});

export function sanitizeSecretaryConfig(input = {}, base = DEFAULT_SECRETARY_CONFIG) {
  const defaultDelegationMode = input.defaultDelegationMode === "delegate"
    ? "delegate"
    : (input.defaultDelegationMode === "suggest" ? "suggest" : (base.defaultDelegationMode || "suggest"));

  return {
    ...DEFAULT_SECRETARY_CONFIG,
    defaultDelegationMode,
    directBypass: typeof input.directBypass === "boolean" ? input.directBypass : Boolean(base.directBypass),
    autoDistillReplies: typeof input.autoDistillReplies === "boolean" ? input.autoDistillReplies : Boolean(base.autoDistillReplies),
  };
}

/** 厂商无关的 JSON 容错提取器（支持纯 JSON、```json 代码块及前后解释文本剥离） */
export function extractJsonObject(rawText = "") {
  const text = String(rawText || "").trim();
  if (!text) return { ok: false, error: "模型返回空内容" };

  try {
    const direct = JSON.parse(text);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return { ok: true, value: direct };
    }
  } catch {}

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      const obj = JSON.parse(fenced[1].trim());
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return { ok: true, value: obj };
      }
    } catch {}
  }

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1));
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return { ok: true, value: obj };
      }
    } catch {}
  }

  return { ok: false, error: "无法从秘书响应中解析合法 JSON 对象" };
}

export function sanitizeUiActions(actions) {
  if (!Array.isArray(actions)) return [];
  const safe = [];
  for (const item of actions.slice(0, 4)) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "").trim();
    if (!VALID_UI_ACTION_TYPES.has(type)) continue;
    if (type === "ui.focus_panel") {
      const panel = String(item.panel || "").trim();
      if (!VALID_FOCUS_PANELS.has(panel)) continue;
      safe.push({ type, panel, targetId: item.targetId ? String(item.targetId).slice(0, 80) : null });
    } else if (type === "ui.prefill_composer") {
      safe.push({
        type,
        text: scrubSecrets(String(item.text || "")).slice(0, 2000),
        targetMember: item.targetMember ? String(item.targetMember).slice(0, 64) : null,
        refs: Array.isArray(item.refs) ? item.refs.map((r) => String(r).slice(0, 160)).slice(0, 8) : [],
      });
    } else if (type === "ui.toggle_mode") {
      safe.push({
        type,
        workMode: item.workMode === "develop" ? "develop" : (item.workMode === "discuss" ? "discuss" : undefined),
        delegationEnabled: typeof item.delegationEnabled === "boolean" ? item.delegationEnabled : undefined,
      });
    } else if (type === "ui.highlight_control") {
      safe.push({
        type,
        controlId: String(item.controlId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64),
        hint: scrubSecrets(String(item.hint || "")).slice(0, 160),
      });
    }
  }
  return safe;
}

/** 校验并归一化 SecretaryPlan，同时强制执行主权放权守卫 verifyDelegationScope */
export function validateAndNormalizePlan(
  rawPlan,
  { turnId, projectId, explicitDelegate = false, availableMembers = [], fallbackPrompt = "" } = {}
) {
  if (!rawPlan || typeof rawPlan !== "object" || Array.isArray(rawPlan)) {
    return { ok: false, error: "SecretaryPlan 必须为 JSON 对象" };
  }

  const intent = VALID_INTENTS.has(rawPlan.intent) ? rawPlan.intent : "explain";
  const confidenceNum = Number(rawPlan.confidence);
  const confidence = Number.isFinite(confidenceNum) ? Math.min(1, Math.max(0, confidenceNum)) : 0.85;
  const memberNames = new Set(availableMembers.map((m) => m.name));
  const defaultMember = availableMembers[0]?.name || "";

  const pickValidMember = (candidate) => {
    const clean = String(candidate || "").replace(/^@/, "").trim();
    if (clean && memberNames.has(clean)) return clean;
    for (const m of availableMembers) {
      if (m.name.toLowerCase() === clean.toLowerCase()) return m.name;
    }
    return defaultMember;
  };

  // 硬拦截主权越界：未显式放权时，强制锁定在 suggest 档位，绝不私自派工或执行 write 步骤
  const delegationMode = explicitDelegate ? "delegate" : "suggest";

  const rawSteps = Array.isArray(rawPlan.steps) ? rawPlan.steps.slice(0, 4) : [];
  const steps = rawSteps.map((s, idx) => {
    const stepId = String(s?.id || `s${idx + 1}`).replace(/[^a-zA-Z0-9_-]/g, "") || `s${idx + 1}`;
    const rawMode = s?.mode === "write" ? "write" : "read";
    const mode = explicitDelegate ? rawMode : "read";
    const member = pickValidMember(s?.member || rawPlan.suggestedMember);
    const allowedPaths = Array.isArray(s?.allowedPaths)
      ? s.allowedPaths.map((p) => String(p).trim()).filter((p) => p && !p.startsWith("..") && !p.includes("/../"))
      : [];
    const forbiddenPaths = Array.isArray(s?.forbiddenPaths)
      ? s.forbiddenPaths.map((p) => String(p).trim()).filter(Boolean)
      : [];
    return {
      id: stepId,
      member,
      mode,
      optional: Boolean(s?.optional),
      timeoutMs: Math.min(180_000, Math.max(5_000, Number(s?.timeoutMs) || (mode === "write" ? 90_000 : 45_000))),
      dependsOn: Array.isArray(s?.dependsOn) ? s.dependsOn.map((d) => String(d)).filter((d) => d !== stepId) : [],
      goal: scrubSecrets(String(s?.goal || rawPlan.summary || fallbackPrompt)).slice(0, 400),
      promptTemplate: scrubSecrets(String(s?.promptTemplate || s?.prompt || rawPlan.refinedPrompt || fallbackPrompt)).slice(0, 3000),
      allowedPaths,
      forbiddenPaths,
    };
  });

  const suggestedMember = pickValidMember(rawPlan.suggestedMember || steps[0]?.member);
  const refinedPrompt = scrubSecrets(
    String(rawPlan.refinedPrompt || steps[0]?.promptTemplate || fallbackPrompt).trim()
  ).slice(0, 3000);
  const fileRefs = Array.isArray(rawPlan.fileRefs)
    ? rawPlan.fileRefs
        .map((r) => String(r).replace(/^#/, "").trim())
        .filter((r) => r && !r.startsWith("/") && !r.startsWith("..") && !r.includes("/../"))
        .slice(0, 8)
    : [];

  if (!steps.length && suggestedMember) {
    steps.push({
      id: "s1",
      member: suggestedMember,
      mode: explicitDelegate && intent === "edit" ? "write" : "read",
      optional: false,
      timeoutMs: 45_000,
      dependsOn: [],
      goal: scrubSecrets(String(rawPlan.rationale || fallbackPrompt)).slice(0, 300),
      promptTemplate: refinedPrompt || fallbackPrompt,
      allowedPaths: [],
      forbiddenPaths: [],
    });
  }

  const hasWriteStep = steps.some((s) => s.mode === "write");
  const requiresPreApproval = Boolean(
    explicitDelegate &&
    (rawPlan.requiresPreApproval || (hasWriteStep && confidence < 0.75))
  );

  return {
    ok: true,
    plan: {
      turnId,
      projectId: projectId || null,
      delegationMode,
      intent,
      skillId: normalizeSkillId(rawPlan.skillId, intent),
      confidence,
      requiresPreApproval,
      suggestedMember,
      refinedPrompt,
      rationale: scrubSecrets(String(rawPlan.rationale || rawPlan.reason || "根据任务上下文与成员在线状态生成调度方案")).slice(0, 360),
      directAnswer: rawPlan.directAnswer ? scrubSecrets(String(rawPlan.directAnswer)).slice(0, 1200) : "",
      fileRefs,
      steps,
      stopLoss: {
        minReadConfidence: 0.75,
        maxChangedFiles: Math.min(20, Math.max(1, Number(rawPlan.stopLoss?.maxChangedFiles) || 5)),
        blockOnDelete: rawPlan.stopLoss?.blockOnDelete !== false,
      },
      uiActions: sanitizeUiActions(rawPlan.uiActions),
    },
  };
}
