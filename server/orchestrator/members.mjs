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

export function createMemberRegistry({ secretVault, initialMembers = [] } = {}) {
  const members = new Map();
  // 内存态实时握手结果（绝不持久化到磁盘，防启动读取假在线缓存）
  const liveHealth = new Map();

  for (const m of initialMembers) {
    if (!m || !m.id || !m.name) continue;
    members.set(m.id, { ...secretVault.stripSecretsForDisk(m) });
    liveHealth.set(m.id, {
      status: "unverified",
      verifiedAt: null,
      latencyMs: null,
      capabilities: null,
      detail: "尚未执行真实协议握手",
    });
  }

  function list() {
    return [...members.values()].map((m) => ({
      ...secretVault.stripSecretsForDisk(m),
      atHandle: `@${m.name}`,
      hasSecret: m.kind === "api" ? secretVault.hasKey(m.id) : false,
      handshake: liveHealth.get(m.id) || {
        status: "unverified",
        verifiedAt: null,
        latencyMs: null,
        capabilities: null,
        detail: "尚未执行真实协议握手",
      },
    }));
  }

  function get(id) {
    const m = members.get(id);
    if (!m) return null;
    return {
      ...secretVault.stripSecretsForDisk(m),
      atHandle: `@${m.name}`,
      hasSecret: m.kind === "api" ? secretVault.hasKey(m.id) : false,
      handshake: liveHealth.get(m.id) || { status: "unverified", verifiedAt: null },
    };
  }

  function findByName(name) {
    const norm = sanitizeMemberName(name).toLowerCase();
    for (const m of members.values()) {
      if (m.name.toLowerCase() === norm) return get(m.id);
    }
    return null;
  }

  function upsert(input, existingId = null) {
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

    const record = secretVault.stripSecretsForDisk({
      id,
      name,
      kind,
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
      mcpTransport: kind === "mcp" ? String(input.mcpTransport || prev?.mcpTransport || "stdio") : "",
      mcpEndpoint: kind === "mcp" ? String(input.mcpEndpoint || prev?.mcpEndpoint || "").trim() : "",
      mcpArgs: kind === "mcp" && Array.isArray(input.mcpArgs) ? input.mcpArgs : prev?.mcpArgs || [],
      launchTarget: String(input.launchTarget || prev?.launchTarget || "").trim(),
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

  return {
    list,
    get,
    findByName,
    upsert,
    remove,
    setHandshakeResult,
    exportForDisk,
  };
}
