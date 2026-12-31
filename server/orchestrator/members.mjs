/**
 * orchestrator/members.mjs — 统一成员注册表（L4 API / L3 CLI / L2 MCP / L1 GUI）
 *
 * 纪律：
 * 1. 配置 API Key 并命名后自动入编 @ 成员列表；改名全局同步且校重名；
 * 2. 写盘配置强制经 secretVault.stripSecretsForDisk 剥离明文 Key；
 * 3. 探测/握手状态不持久化——每次重启回到 unverified，必须执行真实握手重探。
 */

import crypto from "node:crypto";
import { sanitizeMemberName } from "../core/protocol.mjs";

const VALID_KINDS = new Set(["api", "cli", "mcp", "gui"]);

export const CRAZY_MODE_ALLOWED_KINDS = Object.freeze(["api", "cli", "mcp"]);
export const CRAZY_MODE_FORBIDDEN_KINDS = Object.freeze(["gui"]);
const CRAZY_ALLOWED_KIND_SET = new Set(CRAZY_MODE_ALLOWED_KINDS);

/**
 * 疯狂模式成员资格校验：硬性排除 kind=gui 桌面通道，仅允许已启用的 api / cli / mcp 通道参与。
 */
export function evaluateCrazyModeEligibility(
  member,
  { requireEnabled = true, requireSecret = false } = {}
) {
  if (!member || typeof member !== "object") {
    return {
      eligible: false,
      code: "CRAZY_MEMBER_NOT_FOUND",
      reason: "成员不存在，无法加入疯狂模式协作池",
    };
  }
  const kind = String(member.kind || "").trim().toLowerCase();
  const base = {
    memberId: member.id || null,
    memberName: member.name || null,
    kind: kind || null,
  };
  if (kind === "gui") {
    return {
      ...base,
      eligible: false,
      code: "CRAZY_GUI_CHANNEL_FORBIDDEN",
      reason: `疯狂模式硬隔离：成员 @${member.name || member.id || "GUI"} 属于 kind=gui 桌面通道，禁止参与无人值守疯狂模式协作（仅允许 api/cli/mcp 通道）`,
    };
  }
  if (!CRAZY_ALLOWED_KIND_SET.has(kind)) {
    return {
      ...base,
      eligible: false,
      code: "CRAZY_UNSUPPORTED_KIND",
      reason: `成员通道类型 "${kind || "unknown"}" 不支持疯狂模式（仅允许 ${CRAZY_MODE_ALLOWED_KINDS.join("/")}）`,
    };
  }
  if (requireEnabled && member.enabled === false) {
    return {
      ...base,
      eligible: false,
      code: "CRAZY_MEMBER_DISABLED",
      reason: `成员 @${member.name || member.id} 已停用，请先恢复启用后再加入疯狂模式`,
    };
  }
  if (requireSecret && kind === "api" && !member.hasSecret) {
    return {
      ...base,
      eligible: false,
      code: "CRAZY_API_SECRET_MISSING",
      reason: `API 成员 @${member.name || member.id} 尚未配置有效 API Key，无法加入疯狂模式`,
    };
  }
  return {
    ...base,
    eligible: true,
    code: "OK",
    reason: "",
  };
}

export function assertCrazyModeEligible(member, options = {}) {
  const verdict = evaluateCrazyModeEligibility(member, options);
  if (!verdict.eligible) {
    const statusCode = verdict.code === "CRAZY_MEMBER_NOT_FOUND"
      ? 404
      : (verdict.code === "CRAZY_GUI_CHANNEL_FORBIDDEN" ? 403 : 409);
    throw Object.assign(new Error(verdict.reason), {
      statusCode,
      code: verdict.code,
      details: verdict,
    });
  }
  return verdict;
}

export function filterCrazyModeMembers(memberList = [], options = {}) {
  const eligible = [];
  const excluded = [];
  for (const member of Array.isArray(memberList) ? memberList : []) {
    const verdict = evaluateCrazyModeEligibility(member, options);
    if (verdict.eligible) eligible.push(member);
    else excluded.push({ member, ...verdict });
  }
  return { eligible, excluded };
}

export function createMemberRegistry({ secretVault, initialMembers = [] } = {}) {
  const members = new Map();
  // 内存态实时握手结果（绝不持久化到磁盘，防启动读取假在线缓存）
  const liveHealth = new Map();

  for (const m of initialMembers) {
    if (!m || !m.id || !m.name) continue;
    members.set(m.id, {
      ...secretVault.stripSecretsForDisk(m),
      enabled: typeof m.enabled === "boolean" ? m.enabled : true,
    });
    liveHealth.set(m.id, {
      status: "unverified",
      verifiedAt: null,
      latencyMs: null,
      capabilities: null,
      detail: "尚未执行真实协议握手",
    });
  }

  function hydrateMember(m) {
    const hasSecret = m.kind === "api" ? secretVault.hasKey(m.id) : false;
    const base = {
      ...secretVault.stripSecretsForDisk(m),
      atHandle: `@${m.name}`,
      hasSecret,
      handshake: liveHealth.get(m.id) || {
        status: "unverified",
        verifiedAt: null,
        latencyMs: null,
        capabilities: null,
        detail: "尚未执行真实协议握手",
      },
    };
    return {
      ...base,
      crazyModeEligible: evaluateCrazyModeEligibility(base, { requireEnabled: true, requireSecret: false }).eligible,
    };
  }

  function list() {
    return [...members.values()].map(hydrateMember);
  }

  function get(id) {
    const m = members.get(id);
    if (!m) return null;
    return hydrateMember(m);
  }

  function findByName(name) {
    const norm = sanitizeMemberName(name).toLowerCase();
    for (const m of members.values()) {
      if (m.name.toLowerCase() === norm) return get(m.id);
    }
    return null;
  }

  function upsert(input, existingId = null) {
    if (input && Object.hasOwn(input, "enabled") && typeof input.enabled !== "boolean") {
      throw Object.assign(new Error("enabled 必须为布尔值（true 或 false）"), { statusCode: 400 });
    }
    const name = sanitizeMemberName(input.name);
    if (!name) throw Object.assign(new Error("成员名称不能为空且需包含合法字符"), { statusCode: 400 });

    const kind = String(input.kind || "api").toLowerCase();
    if (!VALID_KINDS.has(kind)) {
      throw Object.assign(new Error(`无效成员类型: ${kind}（仅支持 api/cli/mcp/gui）`), { statusCode: 400 });
    }

    for (const m of members.values()) {
      if (m.name.toLowerCase() === name.toLowerCase() && m.id !== existingId) {
        throw Object.assign(new Error(`成员名 @${name} 已存在，请使用唯一名称`), { statusCode: 409 });
      }
    }

    const id = existingId || input.id || `mem_${crypto.randomBytes(4).toString("hex")}`;
    const prev = existingId ? members.get(existingId) : null;
    if (existingId && !prev) {
      throw Object.assign(new Error(`成员不存在: ${existingId}`), { statusCode: 404 });
    }

    let keyPreview = prev?.keyPreview || "";
    if (kind === "api" && input.apiKey) {
      const stored = secretVault.setKey(id, input.apiKey);
      keyPreview = stored.keyPreview;
    }

    if (kind === "gui") {
      if (input.maxConcurrentGuiSessions !== undefined &&
          (!Number.isInteger(input.maxConcurrentGuiSessions) || input.maxConcurrentGuiSessions < 1 || input.maxConcurrentGuiSessions > 10)) {
        throw Object.assign(new Error("maxConcurrentGuiSessions 必须为 1–10 的整数"), { statusCode: 400 });
      }
      if (input.queueWhenFull !== undefined && typeof input.queueWhenFull !== "boolean") {
        throw Object.assign(new Error("queueWhenFull 必须为布尔值（true 或 false）"), { statusCode: 400 });
      }
      if (input.supportsMultiWindowConcurrent !== undefined && typeof input.supportsMultiWindowConcurrent !== "boolean") {
        throw Object.assign(new Error("supportsMultiWindowConcurrent 必须为布尔值（true 或 false）"), { statusCode: 400 });
      }
    }

    const record = secretVault.stripSecretsForDisk({
      id,
      name,
      kind,
      enabled: Object.hasOwn(input, "enabled") ? input.enabled : (prev?.enabled ?? true),
      tier:
        input.tier ||
        (kind === "api" ? "L4 API" : kind === "cli" ? "L3 CLI" : kind === "mcp" ? "L2 MCP" : "L1 GUI"),
      brand: String(input.brand || prev?.brand || "custom"),
      customIcon: typeof input.customIcon === "string" ? input.customIcon : prev?.customIcon || "",
      role: String(input.role || prev?.role || "executor"),
      baseUrl: kind === "api" ? String(input.baseUrl || prev?.baseUrl || "").trim() : "",
      model: kind === "api" ? String(input.model || prev?.model || "").trim() : "",
      provider: kind === "api" ? String(input.provider || prev?.provider || "").trim() : "",
      thinkingLevel: kind === "api" ? String(input.thinkingLevel || prev?.thinkingLevel || "none").trim() : "none",
      keyPreview: kind === "api" ? keyPreview : "",
      cliCommand: kind === "cli" ? String(input.cliCommand || prev?.cliCommand || "").trim() : "",
      ...(kind === "cli" && Array.isArray(input.cliChatArgs ?? prev?.cliChatArgs)
        ? { cliChatArgs: (input.cliChatArgs ?? prev?.cliChatArgs).map((a) => String(a)) }
        : {}),
      mcpTransport: kind === "mcp" ? String(input.mcpTransport || prev?.mcpTransport || "stdio") : "",
      mcpEndpoint: kind === "mcp" ? String(input.mcpEndpoint || prev?.mcpEndpoint || "").trim() : "",
      mcpArgs: kind === "mcp" && Array.isArray(input.mcpArgs) ? input.mcpArgs : prev?.mcpArgs || [],
      launchTarget: String(input.launchTarget || prev?.launchTarget || "").trim(),
      ...(kind === "gui" ? {
        maxConcurrentGuiSessions: input.maxConcurrentGuiSessions ?? prev?.maxConcurrentGuiSessions ?? 3,
        queueWhenFull: input.queueWhenFull ?? prev?.queueWhenFull ?? true,
        supportsMultiWindowConcurrent: input.supportsMultiWindowConcurrent ?? prev?.supportsMultiWindowConcurrent ?? false,
      } : {}),
      ...(typeof (input.hiddenCard ?? prev?.hiddenCard) === "boolean" && (input.hiddenCard ?? prev?.hiddenCard)
        ? { hiddenCard: true }
        : {}),
      ...(String(input.canonicalMemberId ?? prev?.canonicalMemberId ?? "").trim()
        ? { canonicalMemberId: String(input.canonicalMemberId ?? prev?.canonicalMemberId ?? "").trim() }
        : {}),
      createdAt: prev?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    members.set(id, record);
    // 配置变更后强制失效旧握手结果，要求重新实测
    liveHealth.set(id, {
      status: "unverified",
      verifiedAt: null,
      latencyMs: null,
      capabilities: null,
      detail: "配置已更新，需重新执行真实握手",
    });

    return get(id);
  }

  function remove(id) {
    if (!members.has(id)) return false;
    members.delete(id);
    liveHealth.delete(id);
    secretVault.deleteKey(id);
    return true;
  }

  function setHandshakeResult(id, result) {
    if (!members.has(id)) return;
    liveHealth.set(id, result);
  }

  /** 导出供磁盘快照保存的纯净成员配置（绝不含 apiKey 与实时握手在线缓存） */
  function exportForDisk() {
    return [...members.values()].map((m) => secretVault.stripSecretsForDisk(m));
  }

  function resolveMemberInput(idOrMember) {
    if (!idOrMember) return null;
    if (typeof idOrMember === "string") {
      return get(idOrMember) || findByName(idOrMember);
    }
    if (typeof idOrMember === "object") {
      if (idOrMember.id && members.has(idOrMember.id)) return get(idOrMember.id);
      return idOrMember;
    }
    return null;
  }

  function checkCrazyModeEligibility(idOrMember, options = {}) {
    const resolved = resolveMemberInput(idOrMember);
    return evaluateCrazyModeEligibility(resolved, options);
  }

  function assertCrazyModeMember(idOrMember, options = {}) {
    const resolved = resolveMemberInput(idOrMember);
    return assertCrazyModeEligible(resolved, options);
  }

  function listCrazyModeEligible(options = {}) {
    return filterCrazyModeMembers(list(), options).eligible;
  }

  function filterCrazyModePool(idsOrMembers, options = {}) {
    const listInput = Array.isArray(idsOrMembers)
      ? idsOrMembers.map((item) => resolveMemberInput(item) || (typeof item === "string" ? null : item))
      : list();
    return filterCrazyModeMembers(listInput, options);
  }

  return {
    list,
    get,
    findByName,
    upsert,
    remove,
    setHandshakeResult,
    exportForDisk,
    evaluateCrazyModeEligibility: checkCrazyModeEligibility,
    assertCrazyModeEligible: assertCrazyModeMember,
    listCrazyModeEligible,
    filterCrazyModeMembers: filterCrazyModePool,
  };
}
