/**
 * orchestrator/interaction-broker.mjs — 统一权限审批与信息确认/补充代理中心
 *
 * 覆盖三类请求：permission / choice / clarification
 * 覆盖四级通道：hook_blocking / mcp_blocking / pty_stdin / notify_only
 * 具备：阻塞等待唤醒、超时过期、Stale Decision Guard、requestId 去重与全量审计记录
 */

import crypto from "node:crypto";
import { scrubSecrets } from "../core/protocol.mjs";

const VALID_KINDS = new Set(["permission", "choice", "clarification", "delivery_approval"]);
const VALID_CHANNELS = new Set(["hook_blocking", "mcp_blocking", "pty_stdin", "notify_only"]);

export function createInteractionBroker({ onEvent, onAudit, getApprovalPolicy } = {}) {
  const active = new Map();   // requestId -> { record, resolvePromise, timer }
  const history = new Map();  // requestId -> final record (用于 Stale Guard 与去重)

  function expire(requestId) {
    const entry = active.get(requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    active.delete(requestId);
    entry.record.status = "expired";
    entry.record.resolvedAt = new Date().toISOString();
    history.set(requestId, entry.record);
    onAudit?.({ type: "interaction.expired", requestId, taskId: entry.record.taskId, clientId: entry.record.clientId });
    onEvent?.("interaction.expired", entry.record);
    entry.resolvePromise({ ok: false, status: "expired", requestId });
  }

  function invalidateDelivery(taskId) {
    for (const [id, { record }] of active) {
      if (record.taskId === taskId && record.kind === "delivery_approval") expire(id);
    }
  }

  function createRequest(input) {
    const requestId = input.requestId || `req_${crypto.randomBytes(5).toString("hex")}`;
    // 幂等去重：相同 requestId 不重复建卡、不重复发通知
    if (active.has(requestId)) {
      return { deduped: true, record: active.get(requestId).record };
    }
    if (history.has(requestId)) {
      return { deduped: true, record: history.get(requestId) };
    }

    const kind = VALID_KINDS.has(input.kind) ? input.kind : "clarification";
    const channelMode = VALID_CHANNELS.has(input.channelMode) ? input.channelMode : "mcp_blocking";
    const ttlMs = Math.min(30 * 60_000, Math.max(1_000, Number(input.timeoutMs) || 120_000));
    const now = Date.now();

    const record = {
      requestId,
      projectId: input.projectId || "",
      taskId: input.taskId || "",
      runId: input.runId || "",
      clientId: String(input.clientId || "unknown"),
      kind,
      channelMode,
      risk: ["low", "medium", "high"].includes(input.risk) ? input.risk : "medium",
      title: scrubSecrets(String(input.title || "AI 请求交互确认")).slice(0, 140),
      detail: scrubSecrets(String(input.detail || input.command || "")).slice(0, 2000),
      options: Array.isArray(input.options) ? input.options.map((o) => scrubSecrets(String(o))) : [],
      worktree: String(input.worktree || ""),
      status: "pending",
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      decision: null,
    };

    let resolvePromise;
    const waitPromise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const timer = setTimeout(() => expire(requestId), ttlMs);
    timer.unref?.();

    active.set(requestId, { record, resolvePromise, waitPromise, timer });
    onAudit?.({
      type: "interaction.created",
      requestId,
      taskId: record.taskId,
      clientId: record.clientId,
      kind: record.kind,
      channelMode: record.channelMode,
      risk: record.risk,
    });
    onEvent?.("interaction.created", record);

    return { deduped: false, record, waitPromise };
  }

  /** Hook / MCP 客户端阻塞等待用户在本平台审批或补充信息 */
  async function waitForDecision(input) {
    const kind = VALID_KINDS.has(input?.kind) ? input.kind : "clarification";
    const policy = typeof getApprovalPolicy === "function" ? getApprovalPolicy() : "require_approval";
    // 直接信任模式（持续生效）：所有执行权限请求自动持续放行并记录审计，不阻塞用户
    if (policy === "direct_trust" && kind === "permission") {
      const requestId = input.requestId || `req_${crypto.randomBytes(5).toString("hex")}`;
      const existing = history.get(requestId);
      if (existing) {
        return {
          ok: existing.status === "resolved",
          status: existing.status,
          autoApproved: Boolean(existing.decision?.autoApproved),
          requestId,
          decision: existing.decision,
        };
      }
      const nowIso = new Date().toISOString();
      const decision = {
        action: "allow_worktree_pattern",
        selectedOption: null,
        replyText: "",
        decidedBy: "direct_trust",
        autoApproved: true,
        decidedAt: nowIso,
      };
      const record = {
        requestId,
        taskId: input.taskId || "",
        runId: input.runId || "",
        clientId: String(input.clientId || "unknown"),
        kind,
        channelMode: VALID_CHANNELS.has(input.channelMode) ? input.channelMode : "mcp_blocking",
        risk: ["low", "medium", "high"].includes(input.risk) ? input.risk : "medium",
        title: scrubSecrets(String(input.title || "AI 请求交互确认")).slice(0, 140),
        detail: scrubSecrets(String(input.detail || input.command || "")).slice(0, 2000),
        options: Array.isArray(input.options) ? input.options.map((o) => scrubSecrets(String(o))) : [],
        worktree: String(input.worktree || ""),
        status: "resolved",
        createdAt: nowIso,
        expiresAt: nowIso,
        resolvedAt: nowIso,
        decision,
      };
      history.set(requestId, record);
      onAudit?.({
        type: "interaction.auto_approved",
        requestId,
        taskId: record.taskId,
        clientId: record.clientId,
        kind: record.kind,
        channelMode: record.channelMode,
        action: decision.action,
        decidedBy: "direct_trust",
      });
      onEvent?.("interaction.resolved", record);
      return {
        ok: true,
        status: "resolved",
        autoApproved: true,
        requestId,
        decision,
      };
    }

    const created = createRequest(input);
    if (created.deduped) {
      const existing = active.get(created.record.requestId);
      if (existing) return existing.waitPromise;
      return { ok: created.record.status === "resolved", status: created.record.status, record: created.record };
    }
    return created.waitPromise;
  }

  /** 用户在本平台提交审批决策或补充文本（含 Stale Decision Guard） */
  function resolve(requestId, decisionPayload = {}) {
    const entry = active.get(requestId);
    if (!entry) {
      const past = history.get(requestId);
      if (past) {
        return {
          ok: false,
          statusCode: 409,
          error: `Stale Decision Guard 拦截：请求 ${requestId} 当前已为 ${past.status}，禁止重复或滞后注入`,
          record: past,
        };
      }
      return { ok: false, statusCode: 404, error: `交互请求不存在: ${requestId}` };
    }

    if (entry.record.kind === "delivery_approval" &&
        (decisionPayload.autoApproved || (decisionPayload.decidedBy && decisionPayload.decidedBy !== "user"))) {
      return { ok: false, statusCode: 403, error: "成果须由用户审批" };
    }
    clearTimeout(entry.timer);
    active.delete(requestId);

    const decision = {
      action: String(decisionPayload.action || "allow_once"),
      selectedOption: decisionPayload.selectedOption ? scrubSecrets(String(decisionPayload.selectedOption)) : null,
      replyText: decisionPayload.replyText ? scrubSecrets(String(decisionPayload.replyText)).slice(0, 4000) : "",
      decidedBy: decisionPayload.decidedBy === "direct_trust" ? "direct_trust" : "user",
      autoApproved: Boolean(decisionPayload.autoApproved),
      decidedAt: new Date().toISOString(),
    };

    entry.record.status = "resolved";
    entry.record.decision = decision;
    entry.record.resolvedAt = decision.decidedAt;
    history.set(requestId, entry.record);

    onAudit?.({
      type: "interaction.resolved",
      requestId,
      taskId: entry.record.taskId,
      clientId: entry.record.clientId,
      kind: entry.record.kind,
      channelMode: entry.record.channelMode,
      action: decision.action,
      decidedBy: decision.decidedBy,
      autoApproved: decision.autoApproved,
      selectedOption: decision.selectedOption,
      replyPreview: decision.replyText.slice(0, 120),
    });
    onEvent?.("interaction.resolved", entry.record);

    entry.resolvePromise({
      ok: true,
      status: "resolved",
      autoApproved: decision.autoApproved,
      requestId,
      decision,
    });

    return { ok: true, statusCode: 200, record: entry.record };
  }

  /** 直接信任模式下持续放行挂起的执行权限请求（成果合并由验证+合并门禁接管）。 */
  function autoApprovePendingByPolicy({ kinds = ["permission"] } = {}) {
    const kindSet = new Set(kinds);
    const resolvedRecords = [];
    for (const [reqId, entry] of [...active.entries()]) {
      if (entry.record.kind !== "permission" || !kindSet.has(entry.record.kind)) continue;
      const action = "allow_worktree_pattern";
      const r = resolve(reqId, { action, decidedBy: "direct_trust", autoApproved: true });
      if (r.ok && r.record) resolvedRecords.push(r.record);
    }
    return resolvedRecords;
  }

  function listPending() {
    return [...active.values()].map((e) => e.record);
  }

  function listRecent(limit = 50) {
    return [...history.values()].slice(-limit);
  }

  function dispose() {
    for (const entry of active.values()) {
      clearTimeout(entry.timer);
      entry.resolvePromise({ ok: false, status: "shutdown", requestId: entry.record.requestId });
    }
    active.clear();
  }

  return {
    createRequest,
    invalidateDelivery,
    waitForDecision,
    resolve,
    autoApprovePendingByPolicy,
    listPending,
    listRecent,
    dispose,
  };
}
