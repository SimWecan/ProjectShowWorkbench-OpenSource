/**
 * server/core/external-ai-tool-registry.mjs — 外部 AI 配置工具契约、安全分级鉴权、幂等执行与密钥脱敏核心
 *
 * 设计要点：
 * 1. 安全三级模型：read（只读）/ write（写入）/ sensitive（敏感），携带密钥字段的写操作自动升级为 sensitive；
 * 2. 鉴权与作用域：支持 x-ps-ai-scope（read/write/sensitive/full）最小权限约束，sensitive 级强制要求显式确认；
 * 3. 幂等执行：支持显式 idempotencyKey（指纹一致回放缓存、冲突返回 409）+ 配置动作自然幂等（按路径/名称去重更新）；
 * 4. 密钥脱敏：所有输入摘要、返回值、错误信息与审计日志强制深度脱敏，绝不回显明文 API Key / Token / Secret。
 */

import crypto from "node:crypto";
import { maskApiKey, scrubSecrets } from "./protocol.mjs";
import { PROJECTSHOW_VERSION } from "./version.mjs";

export const AI_TOOL_SCHEMA_VERSION = "1.0.0";

export const AI_TOOL_TIERS = Object.freeze({
  read: Object.freeze({
    id: "read",
    rank: 1,
    label: "只读",
    requiresConfirm: false,
    description: "只读查询与健康探测，不修改本机配置或状态。",
  }),
  write: Object.freeze({
    id: "write",
    rank: 2,
    label: "写入",
    requiresConfirm: false,
    description: "幂等配置变更（登记工程、配置成员非敏感属性、更新布局等）。",
  }),
  sensitive: Object.freeze({
    id: "sensitive",
    rank: 3,
    label: "敏感",
    requiresConfirm: true,
    description: "涉及 API 密钥写入、删除成员或切换审批权限的高敏操作，必须显式确认（confirm: true 或 x-ps-confirm: confirm）。",
  }),
});

const SCOPE_MAX_RANK = Object.freeze({
  read: 1,
  readonly: 1,
  write: 2,
  sensitive: 3,
  admin: 3,
  full: 3,
});

const SENSITIVE_KEY_RE = /^(?:api[_-]?key|secret|secret[_-]?key|password|passwd|pwd|access[_-]?token|refresh[_-]?token|private[_-]?key|token|authorization|client[_-]?secret)$/i;
const EXTRA_PS_TOKEN_RE = /\bps_[A-Za-z0-9_-]{8,}\b/g;

function scrubText(value) {
  return scrubSecrets(String(value ?? "")).replace(EXTRA_PS_TOKEN_RE, "[REDACTED]");
}

/** 深度递归脱敏：剥离或掩码所有敏感字段与密钥模式，绝不回显明文凭据 */
export function sanitizeAiToolData(value, { maskKeys = false, depth = 0 } = {}) {
  if (depth > 16) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubText(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAiToolData(item, { maskKeys, depth: depth + 1 }));
  }
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      if (typeof val === "string" && val.trim()) {
        out[key] = maskKeys ? maskApiKey(val) : "[REDACTED]";
      } else {
        out[key] = "[REDACTED]";
      }
      continue;
    }
    out[key] = sanitizeAiToolData(val, { maskKeys, depth: depth + 1 });
  }
  return out;
}

function stableJsonForHash(value) {
  if (value === null || value === undefined) return JSON.stringify(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonForHash(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonForHash(value[k])}`).join(",")}}`;
}

function computeRequestFingerprint(toolName, args) {
  return crypto
    .createHash("sha256")
    .update(`${toolName}\n${stableJsonForHash(args || {})}`)
    .digest("hex");
}

function hasNonEmptySensitiveField(args, fieldNames = []) {
  if (!args || typeof args !== "object") return false;
  for (const field of fieldNames) {
    const val = args[field];
    if (typeof val === "string" && val.trim().length > 0) return true;
    if (val !== undefined && val !== null && typeof val !== "string") return true;
  }
  return false;
}

function normalizeScope(rawScope) {
  if (rawScope === undefined || rawScope === null || String(rawScope).trim() === "") {
    return { scope: "default", maxRank: 3, explicit: false };
  }
  const clean = String(rawScope).trim().toLowerCase();
  if (!Object.hasOwn(SCOPE_MAX_RANK, clean)) {
    throw Object.assign(
      new Error(`无效权限作用域: ${clean}（可选 read / write / sensitive / full）`),
      { statusCode: 400, code: "INVALID_SCOPE" }
    );
  }
  return { scope: clean, maxRank: SCOPE_MAX_RANK[clean], explicit: true };
}

function isConfirmed({ confirm, confirmHeader } = {}) {
  if (confirm === true) return true;
  const hdr = String(confirmHeader || "").trim().toLowerCase();
  return hdr === "confirm" || hdr === "true" || hdr === "1" || hdr === "yes";
}

function requireNonEmptyString(value, fieldName) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) {
    throw Object.assign(new Error(`参数 ${fieldName} 不能为空`), {
      statusCode: 400,
      code: "INVALID_ARGS",
    });
  }
  return s;
}

function resolveMember(orchestrator, args = {}) {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  const memberId = typeof args.memberId === "string" ? args.memberId.trim() : "";
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (id || memberId) {
    return orchestrator.memberRegistry.get(id || memberId);
  }
  if (name) {
    return orchestrator.memberRegistry.findByName(name);
  }
  return null;
}

function buildToolDefinitions(orchestrator) {
  return [
    {
      name: "system.health",
      tier: "read",
      idempotent: true,
      summary: "查询 ProjectShow 运行态概况（版本、工程数、成员数、审批策略与智能助手状态）",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        return {
          service: "projectshow-command-center",
          version: PROJECTSHOW_VERSION,
          pid: process.pid,
          projectCount: orchestrator.listProjects().length,
          memberCount: orchestrator.memberRegistry.list().length,
          approvalPolicy: orchestrator.getApprovalPolicy(),
          secretary: sanitizeAiToolData(orchestrator.secretary?.getConfig?.() || null),
        };
      },
    },
    {
      name: "projects.list",
      tier: "read",
      idempotent: true,
      summary: "列出已登记的本机工程目录列表",
      inputSchema: {
        type: "object",
        properties: {
          checkRoots: { type: "boolean", description: "是否实时校验本机目录存在性" },
        },
      },
      async execute(args = {}) {
        const projects = orchestrator.listProjects({ checkRoots: args.checkRoots !== false });
        return { projects, count: projects.length };
      },
    },
    {
      name: "projects.register",
      tier: "write",
      idempotent: true,
      summary: "幂等登记本机工程目录（同一目录重复登记自动去重返回既有工程）",
      inputSchema: {
        type: "object",
        required: ["rootPath"],
        properties: {
          rootPath: { type: "string", description: "本机工程绝对路径" },
          name: { type: "string", description: "工程显示名（可选）" },
          defaultBranch: { type: "string", description: "默认分支名（默认 main）" },
        },
      },
      async execute(args = {}) {
        const rootPath = requireNonEmptyString(args.rootPath, "rootPath");
        const existed = Boolean(orchestrator.findProjectByRootPath(rootPath));
        const project = orchestrator.registerProject({
          rootPath,
          name: typeof args.name === "string" ? args.name.trim() : undefined,
          defaultBranch: typeof args.defaultBranch === "string" ? args.defaultBranch.trim() || "main" : "main",
        });
        return { project, deduplicated: existed, changed: !existed };
      },
    },
    {
      name: "members.list",
      tier: "read",
      idempotent: true,
      summary: "列出所有已配置的 AI 成员（API/CLI/MCP/GUI），凭据仅返回掩码预览",
      inputSchema: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["api", "cli", "mcp", "gui"] },
        },
      },
      async execute(args = {}) {
        let members = orchestrator.memberRegistry.list();
        if (typeof args.kind === "string" && args.kind.trim()) {
          const k = args.kind.trim().toLowerCase();
          members = members.filter((m) => m.kind === k);
        }
        return { members, count: members.length };
      },
    },
    {
      name: "members.upsert",
      tier: "write",
      escalatesToSensitiveOn: ["apiKey", "api_key", "secret"],
      idempotent: true,
      summary: "幂等新增或更新 AI 成员配置（按 id 或 name 匹配更新；若传入 apiKey 将自动升级为敏感级）",
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          kind: { type: "string", enum: ["api", "cli", "mcp", "gui"] },
          provider: { type: "string" },
          model: { type: "string" },
          baseUrl: { type: "string" },
          thinkingLevel: { type: "string" },
          cliCommand: { type: "string" },
          mcpTransport: { type: "string" },
          mcpEndpoint: { type: "string" },
          mcpArgs: { type: "array", items: { type: "string" } },
          launchTarget: { type: "string" },
          role: { type: "string" },
          brand: { type: "string" },
          apiKey: { type: "string", description: "可选；提供此字段时自动升级为 sensitive 级并需显式确认" },
        },
      },
      async execute(args = {}) {
        const existing = resolveMember(orchestrator, args);
        const name = requireNonEmptyString(args.name || existing?.name, "name");
        const input = {
          ...args,
          name,
          kind: args.kind || existing?.kind || "api",
        };
        const member = orchestrator.upsertMember(input, existing?.id || null);
        return {
          member,
          created: !existing,
          updated: Boolean(existing),
        };
      },
    },
    {
      name: "members.set_api_key",
      tier: "sensitive",
      idempotent: true,
      summary: "为指定 API 成员安全写入或轮换 API Key（仅存内存/凭据保险箱，返回脱敏预览）",
      inputSchema: {
        type: "object",
        required: ["apiKey"],
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          apiKey: { type: "string", description: "明文 API Key（不会落盘明文，也不会回显）" },
        },
      },
      async execute(args = {}) {
        const apiKey = requireNonEmptyString(args.apiKey, "apiKey");
        const existing = resolveMember(orchestrator, args);
        if (!existing) {
          throw Object.assign(new Error("目标成员不存在，请先创建成员或提供有效的 id/name"), {
            statusCode: 404,
            code: "MEMBER_NOT_FOUND",
          });
        }
        if (existing.kind !== "api") {
          throw Object.assign(new Error(`成员 @${existing.name} 类型为 ${existing.kind}，不支持设置 API Key`), {
            statusCode: 400,
            code: "INVALID_MEMBER_KIND",
          });
        }
        const saved = orchestrator.upsertMember({ ...existing, apiKey }, existing.id);
        return {
          member: saved,
          hasSecret: Boolean(saved.hasSecret),
          keyPreview: saved.keyPreview || maskApiKey(apiKey),
        };
      },
    },
    {
      name: "members.handshake",
      tier: "read",
      idempotent: true,
      summary: "对单个成员或全部成员执行真实协议握手探测",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          all: { type: "boolean" },
          timeoutMs: { type: "number" },
        },
      },
      async execute(args = {}) {
        const timeoutMs = Number.isFinite(Number(args.timeoutMs)) ? Number(args.timeoutMs) : undefined;
        if (args.all === true) {
          const results = await orchestrator.handshakeAll({ timeoutMs });
          return { all: true, results };
        }
        const member = resolveMember(orchestrator, args);
        if (!member) {
          throw Object.assign(new Error("未找到指定成员，请提供 id、name 或设置 all: true"), {
            statusCode: 404,
            code: "MEMBER_NOT_FOUND",
          });
        }
        const handshake = await orchestrator.handshakeMember(member.id, { timeoutMs });
        return { memberId: member.id, name: member.name, handshake };
      },
    },
    {
      name: "members.delete",
      tier: "sensitive",
      idempotent: true,
      summary: "删除指定 AI 成员（默认幂等：已不存在时返回 alreadyAbsent: true）",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          name: { type: "string" },
          ignoreMissing: { type: "boolean", description: "默认 true，成员已不存在时视为幂等成功" },
        },
      },
      async execute(args = {}) {
        const existing = resolveMember(orchestrator, args);
        if (!existing) {
          if (args.ignoreMissing === false) {
            throw Object.assign(new Error("成员不存在"), { statusCode: 404, code: "MEMBER_NOT_FOUND" });
          }
          return { deleted: false, alreadyAbsent: true };
        }
        orchestrator.deleteMember(existing.id);
        return { deleted: true, alreadyAbsent: false, memberId: existing.id, name: existing.name };
      },
    },
    {
      name: "secretary.config.get",
      tier: "read",
      idempotent: true,
      summary: "读取智能助手（秘书 Agent）当前脱敏配置",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return { config: orchestrator.secretary.getConfig() };
      },
    },
    {
      name: "secretary.config.update",
      tier: "write",
      escalatesToSensitiveOn: ["apiKey", "api_key", "secret"],
      idempotent: true,
      summary: "幂等更新智能助手配置（若携带 apiKey 自动升级为敏感级）",
      inputSchema: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          provider: { type: "string" },
          model: { type: "string" },
          baseUrl: { type: "string" },
          thinkingLevel: { type: "string" },
          apiKey: { type: "string" },
        },
      },
      async execute(args = {}) {
        const config = orchestrator.secretary.updateConfig(args);
        return { config };
      },
    },
    {
      name: "secretary.set_api_key",
      tier: "sensitive",
      idempotent: true,
      summary: "安全设置智能助手外部 API Key（需显式确认，绝不回显明文）",
      inputSchema: {
        type: "object",
        required: ["apiKey"],
        properties: {
          provider: { type: "string" },
          model: { type: "string" },
          baseUrl: { type: "string" },
          apiKey: { type: "string" },
        },
      },
      async execute(args = {}) {
        const apiKey = requireNonEmptyString(args.apiKey, "apiKey");
        const patch = { apiKey };
        if (typeof args.provider === "string" && args.provider.trim()) patch.provider = args.provider.trim();
        if (typeof args.model === "string" && args.model.trim()) patch.model = args.model.trim();
        if (typeof args.baseUrl === "string" && args.baseUrl.trim()) patch.baseUrl = args.baseUrl.trim();
        const config = orchestrator.secretary.updateConfig(patch);
        return { config, keyPreview: maskApiKey(apiKey) };
      },
    },
    {
      name: "approval_policy.get",
      tier: "read",
      idempotent: true,
      summary: "查询当前审批权限策略（require_approval | direct_trust）",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return { approvalPolicy: orchestrator.getApprovalPolicy() };
      },
    },
    {
      name: "approval_policy.set",
      tier: "sensitive",
      idempotent: true,
      summary: "切换审批权限策略（高敏：direct_trust 会自动放行待审批交付，需显式确认）",
      inputSchema: {
        type: "object",
        required: ["policy"],
        properties: {
          policy: { type: "string", enum: ["require_approval", "direct_trust"] },
        },
      },
      async execute(args = {}) {
        const policy = requireNonEmptyString(args.policy, "policy");
        const current = orchestrator.getApprovalPolicy();
        if (current === policy) {
          return {
            approvalPolicy: policy,
            changed: false,
            autoApprovedCount: 0,
            completedTaskIds: [],
          };
        }
        const res = orchestrator.setApprovalPolicy(policy);
        return {
          approvalPolicy: res.approvalPolicy,
          changed: true,
          autoApprovedCount: res.autoApprovedCount,
          completedTaskIds: res.completedTaskIds,
        };
      },
    },
    {
      name: "ui_layout.get",
      tier: "read",
      idempotent: true,
      summary: "读取当前工作台布局与外观白名单配置",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return { layout: orchestrator.getUiLayout() };
      },
    },
    {
      name: "ui_layout.update",
      tier: "write",
      idempotent: true,
      summary: "幂等更新白名单内的工作台布局配置",
      inputSchema: {
        type: "object",
        properties: {
          floatbarMode: { type: "string", enum: ["bar", "dot"] },
          panels: { type: "object" },
          minimized: { type: "object" },
          sizes: { type: "object" },
        },
      },
      async execute(args = {}) {
        const layout = orchestrator.updateUiLayout(args);
        return { layout };
      },
    },
  ];
}

export function createExternalAiToolRegistry({
  orchestrator,
  idempotencyTtlMs = 10 * 60 * 1000,
  maxIdempotencyEntries = 256,
} = {}) {
  const definitions = buildToolDefinitions(orchestrator);
  const toolMap = new Map(definitions.map((t) => [t.name, t]));
  const idempotencyCache = new Map(); // key -> { fingerprint, expiresAt, response }

  function pruneIdempotencyCache(now = Date.now()) {
    for (const [k, entry] of idempotencyCache.entries()) {
      if (entry.expiresAt <= now) idempotencyCache.delete(k);
    }
    while (idempotencyCache.size > maxIdempotencyEntries) {
      const oldestKey = idempotencyCache.keys().next().value;
      idempotencyCache.delete(oldestKey);
    }
  }

  function serializeToolMeta(def) {
    return {
      name: def.name,
      tier: def.tier,
      tierLabel: AI_TOOL_TIERS[def.tier].label,
      requiresConfirm: AI_TOOL_TIERS[def.tier].requiresConfirm,
      escalatesToSensitiveOn: def.escalatesToSensitiveOn ? [...def.escalatesToSensitiveOn] : [],
      idempotent: Boolean(def.idempotent),
      summary: def.summary,
      inputSchema: def.inputSchema,
    };
  }

  function getManifest({ tier, tool } = {}) {
    let items = definitions.map(serializeToolMeta);
    if (tier && typeof tier === "string" && tier.trim()) {
      const cleanTier = tier.trim().toLowerCase();
      if (!Object.hasOwn(AI_TOOL_TIERS, cleanTier)) {
        throw Object.assign(new Error(`无效安全分级: ${cleanTier}（可选 read / write / sensitive）`), {
          statusCode: 400,
          code: "INVALID_TIER",
        });
      }
      items = items.filter((item) => item.tier === cleanTier);
    }
    if (tool && typeof tool === "string" && tool.trim()) {
      const target = tool.trim();
      items = items.filter((item) => item.name === target);
    }
    return {
      ok: true,
      schemaVersion: AI_TOOL_SCHEMA_VERSION,
      service: "projectshow-command-center",
      version: PROJECTSHOW_VERSION,
      auth: {
        loopbackOnly: true,
        methods: ["x-ps-token", "Authorization: Bearer <token>", "Cookie: ps_token=<token>"],
        scopeHeader: "x-ps-ai-scope",
        confirmHeader: "x-ps-confirm",
        idempotencyHeader: "x-idempotency-key",
        tiers: AI_TOOL_TIERS,
      },
      endpoints: {
        manifest: "GET /api/ai-tools/manifest",
        guide: "GET /api/ai-tools/guide",
        call: "POST /api/ai-tools/call",
      },
      tools: items,
      count: items.length,
    };
  }

  function getGuide() {
    const manifest = getManifest();
    const lines = [
      `# ProjectShow External AI Configuration Tools Guide (${PROJECTSHOW_VERSION})`,
      "",
      "## 1. 鉴权与安全边界",
      "- 仅监听本机回环地址（127.0.0.1 / localhost / ::1），所有 `/api/ai-tools/*` 端点均需携带本机令牌（`x-ps-token`、`Authorization: Bearer <token>` 或回环 Cookie）。",
      "- 可通过请求头 `x-ps-ai-scope` 声明最小权限作用域：`read`（仅只读）、`write`（只读+写入）、`sensitive`/`full`（全部）。",
      "- `sensitive` 级工具（或携带 `apiKey` 等凭据字段而自动升级的写工具）必须显式确认：在请求体传 `\"confirm\": true` 或请求头传 `x-ps-confirm: confirm`。",
      "",
      "## 2. 幂等执行与密钥脱敏",
      "- 在请求体传 `idempotencyKey` 或请求头传 `x-idempotency-key` 可确保重放安全：相同键+相同参数回放首次脱敏结果（`idempotentReplay: true`），相同键+不同参数返回 `409 IDEMPOTENCY_KEY_CONFLICT`。",
      "- 所有配置写入动作支持自然幂等（工程按路径去重、成员按 id/name 覆盖更新、删除不存在成员默认不报错）。",
      "- 响应体、错误信息与审计日志自动执行深度密钥脱敏，绝不回显明文 `apiKey` / `token` / `secret`。",
      "",
      "## 3. 可用工具清单",
      ...manifest.tools.map(
        (t) =>
          `- \`${t.name}\` [${t.tier}/${t.tierLabel}${t.requiresConfirm ? ", 需 confirm" : ""}]: ${t.summary}`
      ),
    ];

    return {
      ok: true,
      schemaVersion: AI_TOOL_SCHEMA_VERSION,
      title: "ProjectShow 外部 AI 配置工具调用指南",
      version: PROJECTSHOW_VERSION,
      endpoints: manifest.endpoints,
      authRules: manifest.auth,
      securityTiers: AI_TOOL_TIERS,
      idempotencyRules: {
        header: "x-idempotency-key",
        bodyField: "idempotencyKey",
        replayBehavior: "相同 idempotencyKey + 相同 tool/args 返回脱敏缓存结果并标记 idempotentReplay=true",
        conflictStatus: 409,
        conflictCode: "IDEMPOTENCY_KEY_CONFLICT",
      },
      redactionPolicy: {
        neverEchoPlaintextSecrets: true,
        redactedPlaceholder: "[REDACTED]",
        maskedKeyPreviewField: "keyPreview",
      },
      quickstartExamples: [
        {
          title: "只读查询当前配置概况",
          request: { method: "POST", path: "/api/ai-tools/call", body: { tool: "system.health", args: {} } },
        },
        {
          title: "幂等配置 AI 成员（写入级）",
          request: {
            method: "POST",
            path: "/api/ai-tools/call",
            body: {
              tool: "members.upsert",
              idempotencyKey: "setup-deepseek-v1",
              args: { name: "DeepSeek-API", kind: "api", provider: "deepseek", model: "deepseek-chat" },
            },
          },
        },
        {
          title: "安全写入成员 API Key（敏感级，必须显式确认）",
          request: {
            method: "POST",
            path: "/api/ai-tools/call",
            headers: { "x-ps-confirm": "confirm" },
            body: {
              tool: "members.set_api_key",
              confirm: true,
              idempotencyKey: "rotate-deepseek-key-v1",
              args: { name: "DeepSeek-API", apiKey: ["<YOUR", "API", "KEY>"].join("_") },
            },
          },
        },
      ],
      markdown: lines.join("\n"),
      tools: manifest.tools,
    };
  }

  async function callTool({
    tool,
    args = {},
    idempotencyKey = "",
    confirm = false,
    confirmHeader = "",
    scopeHeader = "",
    scope,
    dryRun = false,
    caller = "external-ai",
  } = {}) {
    const toolName = typeof tool === "string" ? tool.trim() : "";
    if (!toolName) {
      throw Object.assign(new Error("缺少工具名 tool"), { statusCode: 400, code: "MISSING_TOOL" });
    }
    const def = toolMap.get(toolName);
    if (!def) {
      throw Object.assign(new Error(`未知外部 AI 配置工具: ${toolName}`), {
        statusCode: 404,
        code: "UNKNOWN_TOOL",
      });
    }
    if (args !== null && args !== undefined && (typeof args !== "object" || Array.isArray(args))) {
      throw Object.assign(new Error("参数 args 必须是 JSON 对象"), {
        statusCode: 400,
        code: "INVALID_ARGS",
      });
    }
    const safeArgs = args && typeof args === "object" ? args : {};

    // 1. 计算实际生效安全分级（携带密钥字段的写操作自动升级为 sensitive）
    const escalated =
      def.tier !== "sensitive" &&
      Array.isArray(def.escalatesToSensitiveOn) &&
      hasNonEmptySensitiveField(safeArgs, def.escalatesToSensitiveOn);
    const effectiveTier = escalated ? "sensitive" : def.tier;
    const tierMeta = AI_TOOL_TIERS[effectiveTier];

    // 2. 校验作用域权限
    const scopeInfo = normalizeScope(scopeHeader || scope);
    if (scopeInfo.maxRank < tierMeta.rank) {
      throw Object.assign(
        new Error(`当前权限作用域 (${scopeInfo.scope}) 不允许调用 ${effectiveTier} 级工具 ${toolName}`),
        {
          statusCode: 403,
          code: "SCOPE_INSUFFICIENT",
          details: { tool: toolName, effectiveTier, scope: scopeInfo.scope },
        }
      );
    }

    // 3. 敏感级强制显式确认门禁
    const confirmed = isConfirmed({ confirm, confirmHeader });
    if (tierMeta.requiresConfirm && !confirmed) {
      throw Object.assign(
        new Error(
          `工具 ${toolName} 属于敏感级（${escalated ? "包含密钥字段已自动升级" : "高敏配置变更"}），请传 confirm: true 或请求头 x-ps-confirm: confirm 后重试`
        ),
        {
          statusCode: 403,
          code: "SENSITIVE_CONFIRMATION_REQUIRED",
          details: { tool: toolName, effectiveTier, escalated, requiresConfirm: true },
        }
      );
    }

    // 4. dryRun 预演模式（仅校验鉴权、分级与脱敏参数，不修改真实状态）
    if (dryRun === true) {
      return {
        ok: true,
        dryRun: true,
        tool: toolName,
        tier: def.tier,
        effectiveTier,
        escalated,
        idempotent: Boolean(def.idempotent),
        wouldMutate: effectiveTier !== "read",
        sanitizedArgs: sanitizeAiToolData(safeArgs, { maskKeys: true }),
      };
    }

    // 5. 显式 idempotencyKey 幂等查重与冲突校验
    const cleanKey = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
    const fingerprint = cleanKey ? computeRequestFingerprint(toolName, safeArgs) : "";
    if (cleanKey) {
      pruneIdempotencyCache();
      const cached = idempotencyCache.get(cleanKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          throw Object.assign(
            new Error(`幂等键 ${cleanKey} 已被其他工具或不同参数占用，请使用新的 idempotencyKey`),
            {
              statusCode: 409,
              code: "IDEMPOTENCY_KEY_CONFLICT",
              details: { idempotencyKey: cleanKey, tool: toolName },
            }
          );
        }
        return {
          ...cached.response,
          idempotentReplay: true,
        };
      }
    }

    // 6. 执行真实配置动作并强制脱敏结果与审计记录
    const startedAt = Date.now();
    try {
      const rawResult = await def.execute(safeArgs);
      const result = sanitizeAiToolData(rawResult);
      const response = {
        ok: true,
        tool: toolName,
        tier: def.tier,
        effectiveTier,
        escalated,
        idempotentReplay: false,
        ...(cleanKey ? { idempotencyKey: cleanKey } : {}),
        latencyMs: Date.now() - startedAt,
        result,
      };

      if (cleanKey) {
        idempotencyCache.set(cleanKey, {
          fingerprint,
          expiresAt: Date.now() + idempotencyTtlMs,
          response,
        });
      }

      try {
        orchestrator.storage?.appendEvent?.({
          type: "ai_tool.called",
          tool: toolName,
          tier: def.tier,
          effectiveTier,
          escalated,
          caller: scrubText(caller),
          idempotencyKey: cleanKey || null,
          ok: true,
          argsSummary: sanitizeAiToolData(safeArgs, { maskKeys: true }),
        });
      } catch {
        // 审计落盘异常不阻断主结果
      }

      return response;
    } catch (err) {
      const statusCode = Number(err?.statusCode) || 500;
      const safeMessage = scrubText(err?.message || "External AI tool execution failed");
      try {
        orchestrator.storage?.appendEvent?.({
          type: "ai_tool.failed",
          tool: toolName,
          tier: def.tier,
          effectiveTier,
          caller: scrubText(caller),
          ok: false,
          statusCode,
          error: safeMessage,
        });
      } catch {}
      throw Object.assign(new Error(safeMessage), {
        statusCode,
        code: err?.code || "TOOL_EXECUTION_ERROR",
        details: sanitizeAiToolData(err?.details),
      });
    }
  }

  return {
    getManifest,
    getGuide,
    callTool,
    listTools: () => definitions.map(serializeToolMeta),
  };
}
