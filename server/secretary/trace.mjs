/**
 * server/secretary/trace.mjs — 秘书 Agent 调用链路追踪、强制工程归因记账与脱敏审计落盘
 * 规则：
 * 1) 每次秘书调用（plan / repair / digest）必须强制归因到当前工程（cwd / projectId / workspaceId）
 * 2) 区分 secretary-api 与预留的本地秘书 secretary-local（costUsd: 0）
 * 3) 写入前统一调用 scrubSecrets()，防止 API Key / Token 泄漏到账本或轨迹日志
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { scrubSecrets } from "../core/protocol.mjs";

export const TRACE_REDACTION_CATEGORIES = Object.freeze([
  "api-key",
  "bearer-token",
  "local-user-path",
  "email",
  "ssh-pem-private-key",
  "sensitive-environment",
]);

const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/gi;
const BEARER_RE = /\bBearer\s+[^\s,;"']+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const POSIX_USER_PATH_RE = /(\/(?:Users|home)\/)(?!\[USER\])([^/\s"'`]+)/g;
const WINDOWS_USER_PATH_RE = /([A-Za-z]:\\Users\\)(?!\[USER\])([^\\\r\n"'`]+)/g;
const SENSITIVE_ASSIGNMENT_RE = /((?:\bexport\s+)?\b[A-Za-z0-9_]*(?:api[_-]?key|access[_-]?token|secret[_-]?key|private[_-]?key|password|passwd|authorization|credentials?|token|secret)[A-Za-z0-9_]*\s*[:=]\s*["']?)(?!\[REDACTED\])[^\s"',;}\]]+/gi;
const RESIDUAL_PATTERNS = [
  ["ssh-pem-private-key", PRIVATE_KEY_RE],
  ["bearer-token", BEARER_RE],
  ["api-key", JWT_RE],
  ["email", EMAIL_RE],
  ["local-user-path", POSIX_USER_PATH_RE],
  ["local-user-path", WINDOWS_USER_PATH_RE],
  ["sensitive-environment", SENSITIVE_ASSIGNMENT_RE],
];

function normalizeKey(key) {
  return String(key || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function isSensitiveKey(key) {
  const k = normalizeKey(key);
  if (!k) return false;
  return /^(?:token|secret|password|passwd|authorization|cookie|credentials?)$/.test(k) ||
    /(?:^|_)(?:api_key|access_token|auth_token|refresh_token|session_token|private_key|secret_access_key)(?:$|_)/.test(k) ||
    /(?:^|_)(?:password|passwd|authorization|cookie|credentials?)(?:$|_)/.test(k) ||
    /(?:^|_)token$/.test(k) ||
    /(?:^|_)secret$/.test(k);
}

/** 在公共密钥规则之上，覆盖训练 Trace 特有的人员路径、邮箱、私钥和环境变量。 */
export function scrubTraceText(raw) {
  let text = String(raw ?? "");
  text = text.replace(PRIVATE_KEY_RE, "[REDACTED]");
  text = text.replace(BEARER_RE, "[REDACTED]");
  text = text.replace(JWT_RE, "[REDACTED]");
  text = text.replace(SENSITIVE_ASSIGNMENT_RE, (_match, prefix) => `${prefix}[REDACTED]`);
  text = text.replace(EMAIL_RE, "[REDACTED]");
  text = text.replace(POSIX_USER_PATH_RE, "$1[USER]");
  text = text.replace(WINDOWS_USER_PATH_RE, "$1[USER]");
  return scrubSecrets(text);
}

/** 递归脱敏对象值；敏感字段无论内容长短都整体替换。 */
export function sanitizeTraceValue(value) {
  const seen = new WeakSet();
  function visit(current, key = "") {
    if (typeof current === "string") {
      return isSensitiveKey(key) ? "[REDACTED]" : scrubTraceText(current);
    }
    if (typeof current === "bigint") return String(current);
    if (current === null || typeof current !== "object") return current;
    if (seen.has(current)) return "[CIRCULAR]";
    seen.add(current);
    if (Array.isArray(current)) {
      const result = current.map((item) => visit(item, key));
      seen.delete(current);
      return result;
    }
    const result = {};
    for (const [childKey, childValue] of Object.entries(current)) {
      if (childValue === undefined) continue;
      const cleanKey = scrubTraceText(childKey);
      const item = isSensitiveKey(childKey) ? "[REDACTED]" : visit(childValue, childKey);
      Object.defineProperty(result, cleanKey, { value: item, enumerable: true, configurable: true, writable: true });
    }
    seen.delete(current);
    return result;
  }
  return visit(value);
}

/** 可复用的落盘/导出断言：发现任何一类残留即拒绝继续。 */
export function assertTraceSanitized(value) {
  function inspect(current, key = "") {
    if (typeof current === "string") {
      if (isSensitiveKey(key) && current && current !== "[REDACTED]") {
        throw new Error(`Sensitive trace residual in field: ${normalizeKey(key)}`);
      }
      if (scrubSecrets(current) !== current) throw new Error("Sensitive trace residual: api-key");
      for (const [category, pattern] of RESIDUAL_PATTERNS) {
        pattern.lastIndex = 0;
        if (pattern.test(current)) throw new Error(`Sensitive trace residual: ${category}`);
      }
      return;
    }
    if (!current || typeof current !== "object") return;
    for (const [childKey, childValue] of Object.entries(current)) {
      if (isSensitiveKey(childKey) && childValue !== "[REDACTED]") {
        throw new Error(`Sensitive trace residual in field: ${normalizeKey(childKey)}`);
      }
      inspect(childValue, childKey);
    }
  }
  inspect(value);
  return true;
}

function parseStructuredOutput(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw || "").trim();
  if (!text) return null;
  const candidates = [text];
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) candidates.push(fenced[1]);
  const firstBrace = text.indexOf("{");
  const lastBrace = text.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Try the next bounded JSON candidate.
    }
  }
  return null;
}

function boundedCleanText(value, maxLength) {
  if (value && typeof value === "object") return JSON.stringify(sanitizeTraceValue(value)).slice(0, maxLength);
  const raw = String(value || "");
  if (/^\s*[{[]/.test(raw)) {
    try { return JSON.stringify(sanitizeTraceValue(JSON.parse(raw))).slice(0, maxLength); } catch {}
  }
  return scrubTraceText(raw).slice(0, maxLength);
}

function optionalScore(value) {
  if (value === null || value === undefined || value === "") return null;
  const score = Number(value);
  return Number.isFinite(score) ? Math.min(1, Math.max(0, score)) : null;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function createSecretaryTrace({ dataDir, tokenLedger, onEvent = null } = {}) {
  const resolvedDir = path.resolve(dataDir);
  ensureDir(resolvedDir);
  const traceFile = path.join(resolvedDir, "secretary-traces.ndjson");

  function appendTraceLine(obj) {
    try {
      const sanitized = sanitizeTraceValue(obj);
      assertTraceSanitized(sanitized);
      fs.appendFileSync(traceFile, `${JSON.stringify(sanitized)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.chmodSync(traceFile, 0o600);
      return sanitized;
    } catch {
      // Never return or emit the original object after a sanitization/write failure.
      return {
        id: `trc-error-${crypto.randomBytes(4).toString("hex")}`,
        ts: new Date().toISOString(),
        type: "secretary.trace.error",
        status: "error",
        error: "trace_rejected",
      };
    }
  }

  function emitRecorded(trace) {
    if (typeof onEvent === "function" && trace.type !== "secretary.trace.error") {
      // Prompt and result bodies stay in the private file, never on the SSE bus.
      const { id, type, turnId, projectId, phase, status } = trace;
      try {
        onEvent("secretary.trace.recorded", { trace: { id, type, turnId, projectId, phase, status } });
      } catch { /* A disconnected observer cannot invalidate a confirmed action. */ }
    }
    return trace;
  }

  /** 采集完整实战交互；与用量账本解耦，可供 Skill、规划、审核和灵感链路复用。 */
  function recordInteraction({
    project = null,
    turnId = "",
    requestId = "",
    phase = "skill",
    skillId = "secretary.dispatch",
    intent = "",
    instruction = "",
    promptPreview = "",
    structuredOutput = null,
    replyPreview = "",
    outcome = "",
    qualityScore = null,
    collectionLevel = "standard",
    metadata = null,
    status = "ok",
    taskId = "",
    runId = "",
  } = {}) {
    const capture = collectionLevel !== "minimal";
    const parsedOutput = capture ? (structuredOutput || parseStructuredOutput(replyPreview)) : null;
    return emitRecorded(appendTraceLine({
      id: `trc-${crypto.randomBytes(5).toString("hex")}`,
      ts: new Date().toISOString(),
      type: "secretary.interaction",
      turnId: String(turnId || ""),
      requestId: String(requestId || `sec-req-${crypto.randomBytes(6).toString("hex")}`),
      phase: String(phase || "skill"),
      skillId: String(skillId || "secretary.dispatch"),
      intent: String(intent || parsedOutput?.intent || "general"),
      collectionLevel: ["minimal", "standard", "rich"].includes(collectionLevel) ? collectionLevel : "standard",
      projectId: project?.id || "unassigned",
      cwd: project?.rootPath || "",
      taskId: String(taskId || ""),
      runId: String(runId || ""),
      status: String(status || "ok"),
      instruction: capture ? boundedCleanText(instruction || promptPreview, 6000) : "",
      promptPreview: capture ? boundedCleanText(promptPreview || instruction, 6000) : "",
      replyPreview: capture ? boundedCleanText(replyPreview || parsedOutput, 6000) : "",
      structuredOutput: parsedOutput,
      outcome: String(outcome || ""),
      qualityScore: optionalScore(qualityScore),
      metadata: capture && metadata && typeof metadata === "object" ? metadata : null,
    }));
  }

  /**
   * 记录单次秘书调用的 Token 消耗与脱敏轨迹
   */
  function recordTurnUsage({
    project = null,
    turnId = "",
    requestId = "",
    phase = "plan",
    skillId = "secretary.dispatch",
    provider = "",
    model = "",
    usage = null,
    isLocalZeroCost = false,
    taskId = "", runId = "", latencyMs = 0, peakRssBytes = null,
    promptPreview = "",
    replyPreview = "",
    status = "ok",
    instruction = "",
    structuredOutput = null,
    intent = "",
    outcome = "",
    qualityScore = null,
    collectionLevel = "standard",
    metadata = null,
  } = {}) {
    const resolvedRequestId = String(requestId || `sec-req-${crypto.randomBytes(6).toString("hex")}`);
    const client = isLocalZeroCost ? "secretary-local" : "secretary-api";
    const projectId = project?.id || "unassigned";
    const projectName = project?.name || "未归属工程";
    const workspaceId = project?.workspaceId || "";
    const workspaceName = project?.workspaceName || "";
    const cwd = project?.rootPath || "";

    let ledgerRecord = null;
    if (tokenLedger && (usage || isLocalZeroCost)) {
      ledgerRecord = tokenLedger.recordUsage({
        source: "secretary",
        taskId, runId, latencyMs, peakRssBytes,
        channel: isLocalZeroCost ? "local" : "api",
        client,
        isSecretary: true,
        isLocalZeroCost: Boolean(isLocalZeroCost),
        provider: String(provider || ""),
        model: String(model || (isLocalZeroCost ? "secretary-local" : "")),
        memberId: "secretary",
        memberName: isLocalZeroCost ? "秘书 Agent (本地)" : "秘书 Agent",
        workspaceId,
        workspaceName,
        projectId,
        projectName,
        cwd,
        turnId: String(turnId || ""),
        requestId: resolvedRequestId,
        phase: String(phase || "plan"),
        skillId: String(skillId || "secretary.dispatch"),
        inputTokens: Math.max(0, Number(usage?.inputTokens) || 0),
        outputTokens: Math.max(0, Number(usage?.outputTokens) || 0),
        cachedTokens: Math.max(0, Number(usage?.cachedTokens) || 0),
        totalTokens: Math.max(
          0,
          Number(usage?.totalTokens) || (Number(usage?.inputTokens) || 0) + (Number(usage?.outputTokens) || 0)
        ),
      });
    }

    // Cost and collection are independent. Bare local telemetry without an input
    // stays private, including callers that only pass a raw completion.
    const capture = collectionLevel !== "minimal" &&
      (!isLocalZeroCost || !!(instruction || promptPreview || structuredOutput));
    const parsedOutput = capture ? (structuredOutput || parseStructuredOutput(replyPreview)) : null;
    const trace = appendTraceLine({
      id: `trc-${crypto.randomBytes(5).toString("hex")}`,
      ts: new Date().toISOString(),
      type: "secretary.usage",
      turnId: String(turnId || ""),
      requestId: resolvedRequestId,
      client,
      phase: String(phase || "plan"),
      skillId: String(skillId || "secretary.dispatch"),
      provider: String(provider || ""),
      model: String(model || ""),
      workspaceId: ledgerRecord?.workspaceId || workspaceId || "ws-unassigned",
      workspaceName: ledgerRecord?.workspaceName || workspaceName || "未归属工作区",
      projectId,
      projectName,
      cwd,
      status: String(status || "ok"),
      taskId, runId,
      intent: String(intent || parsedOutput?.intent || "general"),
      collectionLevel: !capture ? "minimal" : (["minimal", "standard", "rich"].includes(collectionLevel) ? collectionLevel : "standard"),
      instruction: !capture ? "" : boundedCleanText(instruction || promptPreview, 6000),
      promptPreview: !capture ? "" : boundedCleanText(promptPreview || instruction, 240),
      replyPreview: !capture ? "" : boundedCleanText(replyPreview || parsedOutput, 240),
      structuredOutput: parsedOutput,
      outcome: String(outcome || ""),
      qualityScore: optionalScore(qualityScore),
      metadata: capture && metadata && typeof metadata === "object" ? metadata : null,
      ...(isLocalZeroCost ? { latencyMs, peakRssBytes } : {
        tokens: ledgerRecord?.totalTokens || 0,
        costUsd: ledgerRecord?.costUsd || 0,
      }),
    });

    emitRecorded(trace);
    return { ledgerRecord, trace };
  }

  /**
   * 预留 M6-P2 闭环反馈接口（accepted / edited / cancelled / overridden）
   */
  function recordFeedback({
    turnId = "",
    interactionId = "",
    taskId = "",
    runId = "",
    projectId = "",
    outcome = "accepted",
    note = "",
    intent = "",
    qualityScore = null,
    originalPrompt = "",
    editedPrompt = "",
    structuredOutput = null,
  } = {}) {
    return emitRecorded(appendTraceLine({
      id: `fb-${crypto.randomBytes(5).toString("hex")}`,
      ts: new Date().toISOString(),
      type: "secretary.feedback",
      interactionId: String(interactionId || ""),
      taskId: String(taskId || ""),
      runId: String(runId || ""),
      turnId: String(turnId || ""),
      projectId: String(projectId || "unassigned"),
      intent: String(intent || ""),
      outcome: String(outcome || "accepted"),
      qualityScore: optionalScore(qualityScore),
      originalPrompt: boundedCleanText(originalPrompt, 6000),
      editedPrompt: boundedCleanText(editedPrompt, 6000),
      structuredOutput: structuredOutput || null,
      note: boundedCleanText(note, 400),
    }));
  }

  function feedbackFor(ref, outcome, note = "") {
    if (!ref?.interactionId) return;
    return recordFeedback({ ...ref, outcome, note });
  }

  function listTraces({ projectId = "", limit = 50 } = {}) {
    if (!fs.existsSync(traceFile)) return [];
    const lines = fs.readFileSync(traceFile, "utf8").split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (projectId && obj.projectId !== projectId) continue;
        out.push(obj);
      } catch {
        // ignore broken line
      }
    }
    return out.slice(-Math.max(1, Number(limit) || 50)).reverse();
  }

  return {
    recordInteraction,
    recordTurnUsage,
    recordFeedback,
    feedbackFor,
    listTraces,
  };
}
