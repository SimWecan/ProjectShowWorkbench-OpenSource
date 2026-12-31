/**
 * server/core/external-ai-tools.mjs — 外部 AI 自描述配置工具契约、分级鉴权与幂等执行器
 *
 * 对齐 AI_SETUP.md 与 web/console/ai-config-panel.js：
 * - 三级安全分级：read / write / sensitive（敏感动作强制 confirm: true 或 x-ps-confirm: confirm）
 * - 支持 x-ps-ai-scope 最小权限限定（read / write / sensitive / full）
 * - 支持 x-idempotency-key 幂等重放与 dryRun 预演
 * - 全响应字段密钥脱敏（绝不返回明文 apiKey / .token）
 */

import { discoverLocalClientsSummary } from "../platform/client-detector.mjs";
import { PROJECTSHOW_VERSION } from "./version.mjs";
import { redactSensitiveText } from "./redaction.mjs";

const SCOPE_RANK = Object.freeze({ read: 1, write: 2, sensitive: 3, full: 3 });
const MAX_IDEMPOTENCY_ENTRIES = 200;

export const EXTERNAL_AI_TOOL_MANIFEST = Object.freeze([
  {
    name: "get_status",
    level: "read",
    description: "查询本地 ProjectShow 服务健康态、运行端口、审批策略、工程与成员计数。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "discover_local_clients",
    level: "read",
    description: "扫描本机已安装的 AI 客户端（CLI/GUI），返回可直接用于 upsert_member 的探测结果。",
    inputSchema: {
      type: "object",
      properties: { includeMissing: { type: "boolean", description: "是否同时返回未安装候选项" } },
      additionalProperties: false,
    },
  },
  {
    name: "list_projects",
    level: "read",
    description: "列出已登记的本机工程及目录健康状态。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "register_project",
    level: "write",
    description: "幂等登记一个本机工程目录（同 rootPath 自动去重复用）。",
    inputSchema: {
      type: "object",
      required: ["rootPath"],
      properties: {
        name: { type: "string" },
        rootPath: { type: "string" },
        defaultBranch: { type: "string" },
        workspaceProfile: { type: "string", enum: ["developer", "creator"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_members",
    level: "read",
    description: "列出已配置的 AI 成员（脱敏，不含任何明文 API Key）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "upsert_member",
    level: "write",
    sensitiveWhen: "提供 apiKey 时自动升级为 sensitive，需显式 confirm: true 或请求头 x-ps-confirm: confirm",
    description: "按名称或 id 幂等新增/更新 AI 成员配置（支持 api / cli / mcp / gui）。",
    inputSchema: {
      type: "object",
      required: ["name", "kind"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        kind: { type: "string", enum: ["api", "cli", "mcp", "gui"] },
        provider: { type: "string" },
        baseUrl: { type: "string" },
        model: { type: "string" },
        cliCommand: { type: "string" },
        launchTarget: { type: "string" },
        enabled: { type: "boolean" },
        apiKey: { type: "string", writeOnly: true },
      },
      additionalProperties: false,
    },
  },
  {
    name: "handshake_member",
    level: "read",
    description: "对指定成员执行真实协议握手校验并返回延迟与联通状态。",
    inputSchema: {
      type: "object",
      required: ["memberId"],
      properties: {
        memberId: { type: "string", description: "成员 ID 或名称" },
        timeoutMs: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "set_approval_policy",
    level: "write",
    sensitiveWhen: "切换为 direct_trust 时升级为 sensitive，需显式确认",
    description: "设置全局审批策略（require_approval / manual / direct_trust）。",
    inputSchema: {
      type: "object",
      required: ["approvalPolicy"],
      properties: {
        approvalPolicy: { type: "string", enum: ["require_approval", "manual", "direct_trust"] },
      },
      additionalProperties: false,
    },
  },
]);

function toolError(message, statusCode = 400, code = "AI_TOOL_ERROR", extra = {}) {
  return Object.assign(new Error(message), { statusCode, code, details: { code, ...extra } });
}

function sanitizeMemberOut(m) {
  if (!m || typeof m !== "object") return null;
  const out = { ...m };
  delete out.apiKey;
  delete out.secret;
  delete out.token;
  return out;
}

function normalizeScope(raw) {
  const clean = String(raw || "full").trim().toLowerCase();
  if (Object.hasOwn(SCOPE_RANK, clean)) return clean;
  throw toolError(`无效的权限作用域 x-ps-ai-scope: ${clean}（可选 read / write / sensitive / full）`, 400, "INVALID_AI_SCOPE");
}

function effectiveToolLevel(toolDef, args = {}) {
  if (toolDef.name === "upsert_member" && args && typeof args.apiKey === "string" && args.apiKey.trim()) {
    return "sensitive";
  }
  if (toolDef.name === "set_approval_policy" && String(args?.approvalPolicy || "").trim() === "direct_trust") {
    return "sensitive";
  }
  return toolDef.level;
}

export function createExternalAiTools({ orchestrator, getRuntimeInfo = () => ({}) } = {}) {
  const byName = new Map(EXTERNAL_AI_TOOL_MANIFEST.map((t) => [t.name, t]));
  const idemCache = new Map();

  function rememberIdem(key, response) {
    if (!key) return;
    if (idemCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = idemCache.keys().next().value;
      idemCache.delete(oldest);
    }
    idemCache.set(key, response);
  }

  function getManifest() {
    const rt = getRuntimeInfo();
    return {
      ok: true,
      service: "projectshow-command-center",
      version: PROJECTSHOW_VERSION,
      count: EXTERNAL_AI_TOOL_MANIFEST.length,
      endpoint: rt.url || "http://127.0.0.1:7899",
      securityLevels: ["read", "write", "sensitive"],
      headers: {
        auth: "Authorization: Bearer <LOCAL_TOKEN> 或 x-ps-token: <LOCAL_TOKEN>",
        scope: "x-ps-ai-scope: read | write | sensitive | full",
        confirm: "x-ps-confirm: confirm（或请求体 confirm: true，用于 sensitive 操作）",
        idempotency: "x-idempotency-key: <unique-key>",
      },
      tools: EXTERNAL_AI_TOOL_MANIFEST,
    };
  }

  function getGuide({ format = "json" } = {}) {
    const manifest = getManifest();
    const markdown = [
      `# ProjectShow 外部 AI 自配置指南 (${manifest.version})`,
      "",
      `- 运行端点：\`${manifest.endpoint}\``,
      `- 工具清单：\`GET /api/ai-tools/manifest\`（共 ${manifest.count} 项）`,
      `- 统一调用：\`POST /api/ai-tools/call\`，请求体 \`{ "tool": "<name>", "args": {}, "dryRun": false, "confirm": false }\``,
      `- 分级鉴权：\`read\`（只读查询）、\`write\`（幂等配置）、\`sensitive\`（写密钥/切直接信任，需 \`confirm: true\` 或 \`x-ps-confirm: confirm\`）。`,
      "",
      "## 工具列表",
      ...EXTERNAL_AI_TOOL_MANIFEST.map((t) => `- \`${t.name}\` (${t.level})：${t.description}`),
    ].join("\n");
    if (String(format).toLowerCase() === "markdown") return { format: "markdown", markdown };
    return { ok: true, ...manifest, markdown };
  }

  async function callTool({
    tool,
    args = {},
    scope = "full",
    confirmed = false,
    dryRun = false,
    idempotencyKey = "",
  } = {}) {
    const name = String(tool || "").trim();
    const def = byName.get(name);
    if (!def) {
      throw toolError(
        `未知外部 AI 工具: ${name || "(空)"}（可用：${EXTERNAL_AI_TOOL_MANIFEST.map((t) => t.name).join(", ")}）`,
        404,
        "UNKNOWN_AI_TOOL"
      );
    }

    const normScope = normalizeScope(scope);
    const level = effectiveToolLevel(def, args);
    if (SCOPE_RANK[normScope] < SCOPE_RANK[level]) {
      throw toolError(
        `权限作用域不足：工具 ${name} 需要 ${level} 权限，当前 x-ps-ai-scope=${normScope}`,
        403,
        "AI_SCOPE_INSUFFICIENT",
        { requiredLevel: level, currentScope: normScope }
      );
    }
    if (level === "sensitive" && !confirmed) {
      throw toolError(
        `敏感配置操作（${name}）需要显式确认：请传 confirm: true 或请求头 x-ps-confirm: confirm`,
        403,
        "CONFIRMATION_REQUIRED",
        { tool: name, requiredLevel: "sensitive" }
      );
    }

    const idemKey = idempotencyKey ? `${name}::${idempotencyKey}` : "";
    if (idemKey && idemCache.has(idemKey)) {
      return { ...idemCache.get(idemKey), idempotentReplay: true };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        tool: name,
        level,
        message: `干跑校验通过：允许以 ${level} 级别执行 ${name}`,
      };
    }

    let result;
    if (name === "get_status") {
      const rt = getRuntimeInfo();
      result = {
        service: "projectshow-command-center",
        version: PROJECTSHOW_VERSION,
        pid: process.pid,
        activePort: rt.activePort ?? null,
        preferredPort: rt.preferredPort ?? 7899,
        url: rt.url || "",
        approvalPolicy: orchestrator.getApprovalPolicy(),
        projectCount: orchestrator.listProjects().length,
        memberCount: orchestrator.memberRegistry.list().length,
      };
    } else if (name === "discover_local_clients") {
      result = discoverLocalClientsSummary({ includeMissing: Boolean(args?.includeMissing) });
    } else if (name === "list_projects") {
      result = { projects: orchestrator.listProjects({ checkRoots: true }) };
    } else if (name === "register_project") {
      const rootPath = String(args?.rootPath || "").trim();
      if (!rootPath) throw toolError("register_project 缺少必填参数 rootPath", 400, "MISSING_ROOT_PATH");
      const existed = Boolean(orchestrator.findProjectByRootPath(rootPath));
      const project = orchestrator.registerProject({
        name: args?.name,
        rootPath,
        defaultBranch: args?.defaultBranch,
        workspaceProfile: args?.workspaceProfile,
      });
      result = { project, deduplicated: existed };
    } else if (name === "list_members") {
      result = { members: orchestrator.memberRegistry.list().map(sanitizeMemberOut) };
    } else if (name === "upsert_member") {
      const mName = String(args?.name || "").trim();
      const kind = String(args?.kind || "").trim().toLowerCase();
      if (!mName || !kind) throw toolError("upsert_member 缺少必填参数 name 或 kind", 400, "MISSING_MEMBER_FIELDS");
      const existing = args?.id
        ? orchestrator.memberRegistry.get(args.id)
        : orchestrator.memberRegistry.findByName(mName);
      const saved = orchestrator.upsertMember(args, existing?.id || null);
      result = { member: sanitizeMemberOut(saved), created: !existing };
    } else if (name === "handshake_member") {
      const ref = String(args?.memberId || args?.name || "").trim();
      if (!ref) throw toolError("handshake_member 缺少必填参数 memberId", 400, "MISSING_MEMBER_ID");
      const found = orchestrator.memberRegistry.get(ref) || orchestrator.memberRegistry.findByName(ref);
      if (!found) throw toolError(`成员不存在: ${ref}`, 404, "MEMBER_NOT_FOUND");
      const handshake = await orchestrator.handshakeMember(found.id, { timeoutMs: args?.timeoutMs });
      result = { memberId: found.id, memberName: found.name, handshake };
    } else if (name === "set_approval_policy") {
      const next = String(args?.approvalPolicy || "").trim();
      if (!next) throw toolError("set_approval_policy 缺少必填参数 approvalPolicy", 400, "MISSING_POLICY");
      const updated = orchestrator.setApprovalPolicy(next);
      result = { approvalPolicy: updated?.approvalPolicy || orchestrator.getApprovalPolicy() };
    }

    // 二次脱敏保证不泄露任何明文密钥
    const safeResult = JSON.parse(redactSensitiveText(JSON.stringify(result ?? {})));
    const payload = { ok: true, tool: name, level, result: safeResult };
    rememberIdem(idemKey, payload);
    return payload;
  }

  return { getManifest, getGuide, callTool };
}

export { AI_TOOL_TIERS, sanitizeAiToolData, createExternalAiToolRegistry } from "./external-ai-tool-registry.mjs";
