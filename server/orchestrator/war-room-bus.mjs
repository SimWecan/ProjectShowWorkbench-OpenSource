/**
 * server/orchestrator/war-room-bus.mjs — T61 War-Room 结构化协作总线与决策门防冲突机制
 *
 * 核心能力：
 * 1. 支持六类结构化协作消息：PROPOSAL / CHALLENGE / DECISION / CLAIM / EVIDENCE / VERDICT。
 * 2. 全部持久化至 SQLite `war_room_messages` 表（写后同步 flush，保证即时可读与重启恢复）。
 * 3. 同议题决策门（Decision Gate）首决生效：同一 (projectId, taskId, topicId) 作用域内仅首条
 *    DECISION 生效并锁定；后续重复或冲突 DECISION 一律拦截并返回 `code: "answer_conflict"` (HTTP 409)，
 *    绝不覆盖首决或写入竞争决策记录。
 */

import crypto from "node:crypto";
import { assertWarRoomMessage } from "../core/contracts.mjs";
import { scrubSecrets } from "../core/protocol.mjs";
import { redactSensitiveText } from "../core/redaction.mjs";

export const WAR_ROOM_MESSAGE_TYPES = Object.freeze([
  "PROPOSAL",
  "CHALLENGE",
  "DECISION",
  "CLAIM",
  "EVIDENCE",
  "VERDICT",
]);
export const WAR_ROOM_CONFLICT_CODE = "answer_conflict";

const TYPE_SET = new Set(WAR_ROOM_MESSAGE_TYPES);
const ALLOWED_ROLES = new Set(["user", "assistant", "system"]);
const ALLOWED_MODES = new Set(["discuss", "develop"]);
const ALLOWED_MEMBER_KINDS = new Set(["gui", "cli", "mcp", "api", "unknown"]);
const SECRET_KEY_RE = /^(?:api_?key|secret|access_?token|password)$/i;
const MAX_TEXT_CHARS = 16_384;
const MAX_PAYLOAD_BYTES = 65_536;
const MAX_REFS = 32;

function busError(message, statusCode = 400, code = "WAR_ROOM_INVALID_INPUT", extra = {}) {
  return Object.assign(new Error(message), { statusCode, code, details: { code, ...extra } });
}

function cleanString(value, maxLen = MAX_TEXT_CHARS) {
  return redactSensitiveText(scrubSecrets(String(value ?? ""))).slice(0, maxLen);
}

function cleanId(value, fieldName, { required = false, maxLen = 128 } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw busError(`缺少必填字段 ${fieldName}`, 400, "WAR_ROOM_MISSING_FIELD", { field: fieldName });
    return null;
  }
  if (typeof value !== "string") {
    throw busError(`${fieldName} 必须为字符串`, 400, "WAR_ROOM_INVALID_FIELD", { field: fieldName });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw busError(`${fieldName} 格式无效`, 400, "WAR_ROOM_INVALID_FIELD", { field: fieldName });
  }
  return trimmed;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function sanitizeJsonData(value, depth = 0) {
  if (depth > 10) return "[TRUNCATED]";
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return cleanString(value, MAX_TEXT_CHARS);
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.slice(0, 128).map((item) => sanitizeJsonData(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || SECRET_KEY_RE.test(k)) continue;
      out[k] = sanitizeJsonData(v, depth + 1);
    }
    return out;
  }
  throw busError("payload 必须为可序列化 JSON 数据", 400, "WAR_ROOM_INVALID_PAYLOAD");
}

function canonicalJson(value) {
  return JSON.stringify(value, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
    }
    return v;
  });
}

export function normalizeWarRoomType(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw busError(
      `消息类型无效，仅支持：${WAR_ROOM_MESSAGE_TYPES.join(", ")}`,
      400,
      "INVALID_MESSAGE_TYPE"
    );
  }
  const upper = raw.trim().toUpperCase();
  if (!TYPE_SET.has(upper)) {
    throw busError(
      `不支持的消息类型 "${raw}"，仅支持：${WAR_ROOM_MESSAGE_TYPES.join(", ")}`,
      400,
      "INVALID_MESSAGE_TYPE"
    );
  }
  return upper;
}

export function decisionScopeKey({ projectId = null, taskId = null, topicId }) {
  const proj = projectId ? String(projectId).trim() : "__global__";
  const task = taskId ? String(taskId).trim() : "__project__";
  const topic = String(topicId || "").trim();
  return `${proj}::${task}::${topic}`;
}

export function normalizeDecisionAnswer(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    return cleanString(value, MAX_TEXT_CHARS).normalize("NFKC").replace(/\s+/g, " ").trim();
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return canonicalJson(sanitizeJsonData(value));
}

function deriveMessageText(type, input, payload) {
  const candidates = [
    input.text,
    input.summary,
    input.message,
    type === "DECISION" ? (input.answer ?? payload?.answer ?? payload?.decision) : null,
    type === "PROPOSAL" ? (payload?.summary ?? payload?.title ?? payload?.recommendation) : null,
    type === "CHALLENGE" ? (payload?.objection ?? payload?.summary ?? payload?.reason) : null,
    type === "CLAIM" ? (payload?.summary ?? payload?.scope ?? payload?.claim) : null,
    type === "EVIDENCE" ? (payload?.summary ?? payload?.command ?? payload?.digest) : null,
    type === "VERDICT" ? (payload?.summary ?? payload?.outcome ?? payload?.verdict) : null,
  ];
  for (const cand of candidates) {
    if (typeof cand === "string" && cand.trim()) {
      return cleanString(cand.trim(), MAX_TEXT_CHARS);
    }
    if (cand && typeof cand === "object") {
      const serialized = canonicalJson(sanitizeJsonData(cand));
      if (serialized && serialized !== "{}") return serialized.slice(0, MAX_TEXT_CHARS);
    }
  }
  throw busError(`消息缺少正文内容 text（类型 ${type}）`, 400, "WAR_ROOM_EMPTY_TEXT");
}

function normalizeRefs(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw busError("refs 必须为字符串数组", 400, "WAR_ROOM_INVALID_FIELD", { field: "refs" });
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const cleaned = cleanString(String(item ?? "").trim(), 256);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_REFS) break;
  }
  return out;
}

function isStructuredBusMessage(record) {
  return Boolean(record && typeof record === "object" && record.busVersion === 1 && TYPE_SET.has(record.type) && typeof record.topicId === "string");
}

export function createWarRoomBus({ storage, onEvent = null, onAudit = null } = {}) {
  if (!storage || typeof storage.appendWarRoomMessage !== "function" || typeof storage.queryWarRoomMessages !== "function") {
    throw new TypeError("createWarRoomBus requires a storage instance with appendWarRoomMessage and queryWarRoomMessages");
  }

  // 内存索引（启动时由 SQLite war_room_messages 全量回放重建，保证重启后首决门禁持续有效）
  const decisionsByScope = new Map(); // scopeKey -> winning DECISION record
  const messagesById = new Map(); // id -> structured message record

  function loadAllCommittedRows(filters = {}) {
    if (typeof storage.flush === "function") storage.flush();
    const rows = [];
    let cursor = null;
    while (true) {
      const page = storage.queryWarRoomMessages({ ...filters, cursor, limit: 500, order: "asc" });
      for (const item of page.items) rows.push(item);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return rows;
  }

  function hydrateFromStorage() {
    decisionsByScope.clear();
    messagesById.clear();
    const committed = loadAllCommittedRows();
    for (const row of committed) {
      if (!isStructuredBusMessage(row)) continue;
      messagesById.set(row.id, row);
      if (row.type === "DECISION") {
        const key = row.decisionKey || decisionScopeKey({
          projectId: row.projectId ?? null,
          taskId: row.taskId ?? null,
          topicId: row.topicId,
        });
        // 首决生效：按 SQLite 插入序（seq ASC）仅保留最早的一条决策
        if (!decisionsByScope.has(key)) {
          decisionsByScope.set(key, row);
        }
      }
    }
  }

  hydrateFromStorage();

  /**
   * 发布一条 War-Room 结构化协作消息并持久化至 SQLite `war_room_messages` 表。
   * 对同议题（projectId + taskId + topicId）的重复或冲突 DECISION，执行首决生效门禁并返回 answer_conflict。
   */
  function postMessage(input = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw busError("请求体必须为 JSON 对象", 400, "WAR_ROOM_INVALID_INPUT");
    }

    const type = normalizeWarRoomType(input.type ?? input.messageType);
    const topicId = cleanId(input.topicId ?? input.topic, "topicId", { required: true, maxLen: 128 });
    const projectId = cleanId(input.projectId, "projectId", { required: false, maxLen: 128 });
    const taskId = cleanId(input.taskId, "taskId", { required: false, maxLen: 128 });
    const runId = cleanId(input.runId, "runId", { required: false, maxLen: 128 });
    if (runId && !taskId) {
      throw busError("指定 runId 时必须同时提供 taskId", 400, "WAR_ROOM_MISSING_TASK_ID");
    }

    const sender = cleanString(cleanId(input.sender ?? input.author ?? input.from, "sender", { required: true, maxLen: 96 }), 96);
    const memberId = cleanId(input.memberId, "memberId", { required: false, maxLen: 96 });
    const memberKindRaw = input.memberKind ?? null;
    const memberKind = memberKindRaw === null || memberKindRaw === ""
      ? null
      : (ALLOWED_MEMBER_KINDS.has(String(memberKindRaw)) ? String(memberKindRaw) : "unknown");
    const roleRaw = input.role ?? (sender.toLowerCase() === "user" ? "user" : "assistant");
    const role = ALLOWED_ROLES.has(roleRaw) ? roleRaw : "assistant";
    const mode = ALLOWED_MODES.has(input.mode) ? input.mode : "discuss";
    const replyTo = cleanId(input.replyTo, "replyTo", { required: false, maxLen: 128 });
    const commandId = cleanId(input.commandId, "commandId", { required: false, maxLen: 128 });
    const refs = normalizeRefs(input.refs);

    let payload = {};
    if (input.payload !== undefined && input.payload !== null) {
      if (!isPlainObject(input.payload)) {
        throw busError("payload 必须为普通 JSON 对象", 400, "WAR_ROOM_INVALID_PAYLOAD");
      }
      payload = sanitizeJsonData(input.payload);
      if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_PAYLOAD_BYTES) {
        throw busError(`payload 超过 ${MAX_PAYLOAD_BYTES} 字节限制`, 413, "WAR_ROOM_PAYLOAD_TOO_LARGE");
      }
    }

    const text = deriveMessageText(type, input, payload);
    const explicitId = cleanId(input.id, "id", { required: false, maxLen: 128 });

    // 显式 ID 幂等检查
    if (explicitId && messagesById.has(explicitId)) {
      const existing = messagesById.get(explicitId);
      if (existing.type === type && existing.topicId === topicId &&
          existing.projectId === projectId && existing.taskId === taskId) {
        return {
          ok: true,
          idempotent: true,
          message: structuredClone(existing),
          ...(type === "DECISION" ? { decision: structuredClone(existing) } : {}),
        };
      }
      throw busError(`消息 id "${explicitId}" 已被其他类型或议题占用`, 409, "MESSAGE_ID_CONFLICT", { existingId: explicitId });
    }

    const scopeKey = decisionScopeKey({ projectId, taskId, topicId });
    let decisionAnswer = null;
    let decisionAnswerNorm = null;

    if (type === "DECISION") {
      const rawAnswer = input.answer !== undefined
        ? input.answer
        : (payload.answer !== undefined
          ? payload.answer
          : (input.decision !== undefined
            ? input.decision
            : (payload.decision !== undefined ? payload.decision : text)));
      decisionAnswerNorm = normalizeDecisionAnswer(rawAnswer);
      if (!decisionAnswerNorm) {
        throw busError("DECISION 消息必须提供非空 answer 或正文结论", 400, "WAR_ROOM_EMPTY_DECISION");
      }
      decisionAnswer = typeof rawAnswer === "string" ? cleanString(rawAnswer.trim(), MAX_TEXT_CHARS) : sanitizeJsonData(rawAnswer);
      if (payload.answer === undefined) payload = { ...payload, answer: decisionAnswer };

      // 决策门防冲突守卫：同议题已有首决时，拒绝重复或冲突决策并返回 answer_conflict
      const existingWinner = decisionsByScope.get(scopeKey);
      if (existingWinner) {
        const winnerNorm = existingWinner.decisionAnswerNorm ||
          normalizeDecisionAnswer(existingWinner.decisionAnswer ?? existingWinner.payload?.answer ?? existingWinner.text);
        const sameAnswer = decisionAnswerNorm === winnerNorm;
        const conflictDetail = {
          topicId,
          projectId,
          taskId,
          scopeKey,
          existingDecisionId: existingWinner.id,
          existingDecisionSender: existingWinner.sender,
          attemptedSender: sender,
          sameAnswer,
        };
        onEvent?.("war_room.decision_conflict", {
          ...conflictDetail,
          code: WAR_ROOM_CONFLICT_CODE,
          existingDecision: structuredClone(existingWinner),
        });
        onAudit?.("war_room.decision_conflict", {
          ...conflictDetail,
          code: WAR_ROOM_CONFLICT_CODE,
        });
        return {
          ok: false,
          conflict: true,
          code: WAR_ROOM_CONFLICT_CODE,
          statusCode: 409,
          error: `议题「${topicId}」首决已生效（${existingWinner.id}，由 ${existingWinner.sender} 决定），拒绝重复或冲突决策`,
          topicId,
          projectId,
          taskId,
          scopeKey,
          existingDecision: structuredClone(existingWinner),
          attemptedAnswer: decisionAnswer,
          sameAnswer,
        };
      }
    }

    const id = explicitId || `wrm_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = new Date().toISOString();
    const record = {
      id,
      busVersion: 1,
      type,
      topicId,
      projectId,
      taskId,
      runId,
      commandId,
      role,
      sender,
      memberId,
      memberKind,
      channel: "war_room",
      mode,
      text,
      ok: true,
      latencyMs: Number.isFinite(Number(input.latencyMs)) && Number(input.latencyMs) >= 0 ? Number(input.latencyMs) : null,
      replyTo,
      refs,
      payload,
      ...(type === "DECISION" ? {
        decisionKey: scopeKey,
        decisionAnswer,
        decisionAnswerNorm,
      } : {}),
      createdAt,
    };

    assertWarRoomMessage(record);
    const saved = storage.appendWarRoomMessage(record);
    if (typeof storage.flush === "function") storage.flush();

    messagesById.set(saved.id, saved);
    if (type === "DECISION") {
      decisionsByScope.set(scopeKey, saved);
      onEvent?.("war_room.decision_locked", {
        projectId: saved.projectId,
        taskId: saved.taskId,
        topicId: saved.topicId,
        decisionId: saved.id,
        sender: saved.sender,
        answer: saved.decisionAnswer,
      });
      onAudit?.("war_room.decision_locked", {
        projectId: saved.projectId,
        taskId: saved.taskId,
        topicId: saved.topicId,
        decisionId: saved.id,
        sender: saved.sender,
      });
    }
    onEvent?.("war_room.message", saved);

    return {
      ok: true,
      idempotent: false,
      message: structuredClone(saved),
      ...(type === "DECISION" ? { decision: structuredClone(saved) } : {}),
    };
  }

  function getMessage(id) {
    const key = cleanId(id, "id", { required: true });
    const found = messagesById.get(key);
    return found ? structuredClone(found) : null;
  }

  function getDecision({ projectId = null, taskId = null, topicId } = {}) {
    const normalizedTopic = cleanId(topicId, "topicId", { required: true });
    const key = decisionScopeKey({
      projectId: projectId || null,
      taskId: taskId || null,
      topicId: normalizedTopic,
    });
    const winner = decisionsByScope.get(key);
    return winner ? structuredClone(winner) : null;
  }

  function listDecisions({ projectId, taskId } = {}) {
    const out = [];
    for (const dec of decisionsByScope.values()) {
      if (projectId !== undefined && projectId !== "" && dec.projectId !== projectId) continue;
      if (projectId === null && dec.projectId !== null) continue;
      if (taskId !== undefined && taskId !== "" && dec.taskId !== taskId) continue;
      if (taskId === null && dec.taskId !== null) continue;
      out.push(structuredClone(dec));
    }
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  function listMessages({
    projectId,
    taskId,
    runId,
    topicId,
    type,
    types,
    sender,
    memberId,
    cursor = null,
    limit = 100,
    order = "asc",
  } = {}) {
    const pageLimit = Math.min(500, Math.max(1, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 100));
    const pageOrder = order === "desc" ? "desc" : "asc";
    const parsedCursor = cursor === null || cursor === undefined || cursor === ""
      ? null
      : Number(cursor);
    if (parsedCursor !== null && (!Number.isSafeInteger(parsedCursor) || parsedCursor < 0)) {
      throw busError("cursor 必须为非负整数", 400, "WAR_ROOM_INVALID_CURSOR");
    }

    let typeFilter = null;
    if (Array.isArray(types) && types.length) {
      typeFilter = new Set(types.map(normalizeWarRoomType));
    } else if (typeof type === "string" && type.trim()) {
      typeFilter = new Set(type.split(",").map((s) => s.trim()).filter(Boolean).map(normalizeWarRoomType));
    }
    const topicFilter = typeof topicId === "string" && topicId.trim() ? topicId.trim() : null;
    const senderFilter = typeof sender === "string" && sender.trim() ? sender.trim().toLowerCase() : null;
    const memberFilter = typeof memberId === "string" && memberId.trim() ? memberId.trim() : null;

    const sqlFilters = {};
    if (projectId === null) sqlFilters.projectId = null;
    else if (typeof projectId === "string" && projectId.trim()) sqlFilters.projectId = projectId.trim();
    if (taskId === null) sqlFilters.taskId = null;
    else if (typeof taskId === "string" && taskId.trim()) sqlFilters.taskId = taskId.trim();
    if (runId === null) sqlFilters.runId = null;
    else if (typeof runId === "string" && runId.trim()) sqlFilters.runId = runId.trim();

    const committed = loadAllCommittedRows(sqlFilters);
    const filtered = [];
    for (const item of committed) {
      if (!isStructuredBusMessage(item)) continue;
      if (topicFilter && item.topicId !== topicFilter) continue;
      if (typeFilter && !typeFilter.has(item.type)) continue;
      if (senderFilter && String(item.sender || "").toLowerCase() !== senderFilter) continue;
      if (memberFilter && item.memberId !== memberFilter) continue;
      filtered.push(item);
    }

    if (pageOrder === "desc") filtered.reverse();

    const offset = parsedCursor ?? 0;
    const matched = filtered.slice(offset, offset + pageLimit);
    const nextCursor = offset + pageLimit < filtered.length ? offset + pageLimit : null;

    return {
      items: matched,
      messages: matched,
      total: filtered.length,
      nextCursor,
      types: WAR_ROOM_MESSAGE_TYPES,
    };
  }

  function getTopicSummary({ projectId = null, taskId = null, topicId } = {}) {
    const normalizedTopic = cleanId(topicId, "topicId", { required: true });
    const normProjectId = projectId || null;
    const normTaskId = taskId || null;
    const all = loadAllCommittedRows({ projectId: normProjectId, taskId: normTaskId })
      .filter((item) => isStructuredBusMessage(item) && item.topicId === normalizedTopic);

    const countsByType = Object.fromEntries(WAR_ROOM_MESSAGE_TYPES.map((t) => [t, 0]));
    const proposals = [];
    const challenges = [];
    const claims = [];
    const evidences = [];
    const verdicts = [];
    for (const msg of all) {
      countsByType[msg.type] = (countsByType[msg.type] || 0) + 1;
      if (msg.type === "PROPOSAL") proposals.push(msg);
      else if (msg.type === "CHALLENGE") challenges.push(msg);
      else if (msg.type === "CLAIM") claims.push(msg);
      else if (msg.type === "EVIDENCE") evidences.push(msg);
      else if (msg.type === "VERDICT") verdicts.push(msg);
    }
    const decision = getDecision({ projectId: normProjectId, taskId: normTaskId, topicId: normalizedTopic });
    return {
      topicId: normalizedTopic,
      projectId: normProjectId,
      taskId: normTaskId,
      decided: Boolean(decision),
      decision,
      messageCount: all.length,
      countsByType,
      proposals,
      challenges,
      claims,
      evidences,
      verdicts,
      latestVerdict: verdicts.at(-1) || null,
      messages: all,
    };
  }

  function listTopics({ projectId, taskId, decided } = {}) {
    const filters = {};
    if (projectId === null) filters.projectId = null;
    else if (typeof projectId === "string" && projectId.trim()) filters.projectId = projectId.trim();
    if (taskId === null) filters.taskId = null;
    else if (typeof taskId === "string" && taskId.trim()) filters.taskId = taskId.trim();

    const rows = loadAllCommittedRows(filters).filter(isStructuredBusMessage);
    const byScope = new Map();

    for (const msg of rows) {
      const key = decisionScopeKey({ projectId: msg.projectId, taskId: msg.taskId, topicId: msg.topicId });
      if (!byScope.has(key)) {
        byScope.set(key, {
          scopeKey: key,
          topicId: msg.topicId,
          projectId: msg.projectId,
          taskId: msg.taskId,
          messageCount: 0,
          countsByType: Object.fromEntries(WAR_ROOM_MESSAGE_TYPES.map((t) => [t, 0])),
          decided: false,
          decisionId: null,
          decisionAnswer: null,
          decidedBy: null,
          decidedAt: null,
          latestVerdict: null,
          lastActivityAt: msg.createdAt,
        });
      }
      const agg = byScope.get(key);
      agg.messageCount += 1;
      agg.countsByType[msg.type] = (agg.countsByType[msg.type] || 0) + 1;
      agg.lastActivityAt = msg.createdAt;
      if (msg.type === "DECISION" && !agg.decided) {
        agg.decided = true;
        agg.decisionId = msg.id;
        agg.decisionAnswer = msg.decisionAnswer ?? msg.payload?.answer ?? msg.text;
        agg.decidedBy = msg.sender;
        agg.decidedAt = msg.createdAt;
      }
      if (msg.type === "VERDICT") {
        agg.latestVerdict = {
          id: msg.id,
          sender: msg.sender,
          outcome: msg.payload?.outcome ?? null,
          text: msg.text,
          createdAt: msg.createdAt,
        };
      }
    }

    let topics = [...byScope.values()];
    if (typeof decided === "boolean") {
      topics = topics.filter((t) => t.decided === decided);
    }
    return topics.sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)));
  }

  return {
    types: WAR_ROOM_MESSAGE_TYPES,
    conflictCode: WAR_ROOM_CONFLICT_CODE,
    postMessage,
    getMessage,
    listMessages,
    getDecision,
    listDecisions,
    getTopicSummary,
    listTopics,
    reload: hydrateFromStorage,
  };
}
