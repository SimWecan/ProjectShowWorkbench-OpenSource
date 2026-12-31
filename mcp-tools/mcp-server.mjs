#!/usr/bin/env node
/**
 * mcp-tools/mcp-server.mjs — ProjectShow 自托管零依赖 stdio MCP Server（JSON-RPC 2.0）
 *
 * 暴露两类双向编排与配置工具，供 Antigravity / Claude Code / Cursor / Codex / Kimi 等 MCP 客户端真实握手调用：
 * 1. 任务编排工具：td_claim_task, td_task_context, td_request_permission, td_ask_user, td_submit_delivery
 * 2. 项目/成员/策略配置工具（T25）：
 *    get_status, discover_local_clients, list_projects, register_project,
 *    list_members, upsert_member, handshake_member, set_approval_policy
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { PROJECTSHOW_VERSION } from "../server/core/version.mjs";
import { scrubSecrets } from "../server/core/protocol.mjs";
import { discoverLocalClientsSummary } from "../server/platform/client-detector.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(__dirname);
const DEFAULT_BASE_URL = "http://127.0.0.1:7899";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SENSITIVE_FIELD_RE = /^(?:api[_-]?key|secret|password|passwd|pwd|access[_-]?token|private[_-]?key|token)$/i;

const SERVER_INFO = { name: "projectshow-mcp", version: PROJECTSHOW_VERSION };

export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function isLocalPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function resolveDataDir({ dataDir, env = process.env } = {}) {
  const raw = String(dataDir || env.PROJECTSHOW_DATA_DIR || "").trim();
  return raw ? path.resolve(raw) : path.join(REPO_ROOT, "data");
}

export function readRuntimeEndpointFile({ dataDir, env = process.env, checkPid = isLocalPidAlive } = {}) {
  const dir = resolveDataDir({ dataDir, env });
  const runtimePath = path.join(dir, "runtime.json");
  if (!fs.existsSync(runtimePath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  let host = typeof parsed.host === "string" && parsed.host.trim() ? parsed.host.trim().toLowerCase() : "127.0.0.1";
  let activePort = Number(parsed.activePort ?? parsed.port);

  if (typeof parsed.url === "string" && parsed.url.trim()) {
    try {
      const u = new URL(parsed.url.trim());
      if (u.protocol !== "http:" || !isLoopbackHost(u.hostname)) return null;
      host = u.hostname.toLowerCase();
      if (!Number.isInteger(activePort) || activePort <= 0) activePort = Number(u.port);
    } catch {
      return null;
    }
  }
  if (!isLoopbackHost(host) || !Number.isInteger(activePort) || activePort < 1 || activePort > 65535) return null;

  const pid = parsed.pid !== undefined && parsed.pid !== null ? Number(parsed.pid) : null;
  if (pid !== null && (!Number.isInteger(pid) || pid <= 0 || (typeof checkPid === "function" && !checkPid(pid)))) {
    return null;
  }
  const urlHost = host === "::1" ? "[::1]" : host;
  return { baseUrl: `http://${urlHost}:${activePort}`, host: urlHost, activePort, pid, source: "runtime.json" };
}

export function resolveRuntimeEndpoint({ explicitUrl, dataDir, env = process.env, checkPid = isLocalPidAlive } = {}) {
  const envUrl = String(explicitUrl || env.PROJECTSHOW_URL || "").trim().replace(/\/+$/, "");
  if (envUrl) {
    try {
      const u = new URL(envUrl);
      if (u.protocol === "http:" && isLoopbackHost(u.hostname)) {
        return { baseUrl: envUrl, host: u.hostname, activePort: Number(u.port) || 80, source: "env" };
      }
    } catch {}
  }
  const runtimeInfo = readRuntimeEndpointFile({ dataDir, env, checkPid });
  if (runtimeInfo) return runtimeInfo;
  return { baseUrl: DEFAULT_BASE_URL, host: "127.0.0.1", activePort: 7899, source: "default" };
}

export function loadLocalToken({ explicitToken, dataDir, env = process.env } = {}) {
  const direct = String(explicitToken || env.PROJECTSHOW_TOKEN || "").trim();
  if (direct) return direct;
  const tokenPath = path.join(resolveDataDir({ dataDir, env }), ".token");
  if (fs.existsSync(tokenPath)) {
    try {
      return fs.readFileSync(tokenPath, "utf8").trim();
    } catch {
      return "";
    }
  }
  return "";
}

function sanitizeOutput(value, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return value;
  if (typeof value === "string") return scrubSecrets(value).replace(/\bps_[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeOutput(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_FIELD_RE.test(k)) {
      out[k] = "[REDACTED]";
      continue;
    }
    out[k] = sanitizeOutput(v, depth + 1);
  }
  return out;
}

function toolJson(data, isError = false) {
  const clean = sanitizeOutput(data);
  return {
    content: [{ type: "text", text: JSON.stringify(clean) }],
    ...(isError ? { isError: true } : {}),
  };
}

export const TOOLS = [
  {
    name: "td_claim_task",
    description: "Claim an assigned ready task from ProjectShow and receive its contract and isolated worktree path.",
    inputSchema: {
      type: "object",
      properties: {
        clientId: { type: "string" },
        projectId: { type: "string" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "td_task_context",
    description: "Fetch the scoped context files and predecessor summaries for a claimed task (auto-redacted).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "td_request_permission",
    description: "Block and request user permission inside ProjectShow before executing a risky command or out-of-scope action.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        clientId: { type: "string" },
        title: { type: "string" },
        command: { type: "string" },
        risk: { type: "string", enum: ["low", "medium", "high"] },
      },
      required: ["clientId", "title", "command"],
    },
  },
  {
    name: "td_ask_user",
    description: "Block and ask the user for a choice confirmation or free-text clarification inside ProjectShow.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        clientId: { type: "string" },
        kind: { type: "string", enum: ["choice", "clarification"] },
        title: { type: "string" },
        detail: { type: "string" },
        options: { type: "array", items: { type: "string" } },
      },
      required: ["clientId", "title"],
    },
  },
  {
    name: "td_submit_delivery",
    description: "Submit delivery summary, test output, and remaining risks to transition the task into pending_review.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        summary: { type: "string" },
        risks: { type: "array", items: { type: "string" } },
      },
      required: ["taskId", "summary"],
    },
  },
  {
    name: "td_direct_trust_complete",
    description: "In direct_trust approval mode only: run verification tests, scope/secret checks, merge the committed worktree branch into the target branch, and mark the task as done.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        summary: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "get_status",
    description: "Get ProjectShow local service health, project/member counts, approval policy, and sanitized secretary config.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "discover_local_clients",
    description: "Detect installed local AI clients (CLI/GUI such as Antigravity, Gemini, Codex, ChatGPT, DeepSeek-Harness, Kimi, Claude-Code, Cursor) without shell execution.",
    inputSchema: {
      type: "object",
      properties: {
        includeMissing: { type: "boolean", description: "Include non-installed catalog candidates." },
        kinds: { type: "array", items: { type: "string", enum: ["cli", "gui"] } },
        checkConfigured: { type: "boolean", description: "Annotate whether each detected client is already configured in ProjectShow." },
      },
    },
  },
  {
    name: "list_projects",
    description: "List all local projects registered in ProjectShow.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "register_project",
    description: "Idempotently register a local project directory in ProjectShow.",
    inputSchema: {
      type: "object",
      properties: {
        rootPath: { type: "string", description: "Absolute local directory path of the project." },
        name: { type: "string", description: "Optional display name for the project." },
        defaultBranch: { type: "string", description: "Optional default Git branch (default: main)." },
      },
      required: ["rootPath"],
    },
  },
  {
    name: "list_members",
    description: "List all configured AI members (API/CLI/MCP/GUI) and their handshake status (secrets redacted).",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["api", "cli", "mcp", "gui"] },
      },
    },
  },
  {
    name: "upsert_member",
    description: "Idempotently create or update an AI member by id or name. Providing apiKey requires confirm=true.",
    inputSchema: {
      type: "object",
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
        apiKey: { type: "string", description: "Sensitive credential; requires confirm=true and is never echoed." },
        confirm: { type: "boolean", description: "Required true when supplying apiKey." },
      },
      required: ["name"],
    },
  },
  {
    name: "handshake_member",
    description: "Run a real protocol handshake for one member (by id or name) or all configured members (all=true).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        all: { type: "boolean" },
        timeoutMs: { type: "number" },
      },
    },
  },
  {
    name: "set_approval_policy",
    description: "Switch ProjectShow approval policy between require_approval and direct_trust (direct_trust requires confirm=true).",
    inputSchema: {
      type: "object",
      properties: {
        policy: { type: "string", enum: ["require_approval", "direct_trust"] },
        confirm: { type: "boolean", description: "Must be true when enabling direct_trust." },
      },
      required: ["policy"],
    },
  },
  {
    name: "td_list_handoffs",
    description: "Read-only: list multimodal handoff bundles for a ProjectShow project (optionally filtered by source file path).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        path: { type: "string" },
      },
      required: ["projectId"],
    },
  },
  {
    name: "td_read_handoff",
    description: "Read-only: read a multimodal handoff bundle (source excerpt, edit diff, text annotations, image/mask paths, pins) by bundleId.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        bundleId: { type: "string" },
      },
      required: ["projectId", "bundleId"],
    },
  },
  {
    name: "td_read_annotations",
    description: "Read-only: read file text annotations (comments, todos, highlights, tags) for a project or specific file.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        path: { type: "string" },
        status: { type: "string", enum: ["open", "resolved"] },
      },
      required: ["projectId"],
    },
  },
  {
    name: "td_war_room_post",
    description: "Post a structured War-Room collaboration message (PROPOSAL/CHALLENGE/DECISION/CLAIM/EVIDENCE/VERDICT) persisted in SQLite. For DECISION messages, first decision on a topic wins; conflicting or duplicate decisions return answer_conflict.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        type: { type: "string", enum: ["PROPOSAL", "CHALLENGE", "DECISION", "CLAIM", "EVIDENCE", "VERDICT"] },
        topicId: { type: "string" },
        sender: { type: "string" },
        text: { type: "string" },
        answer: { description: "Canonical decision answer for DECISION messages." },
        projectId: { type: "string" },
        taskId: { type: "string" },
        runId: { type: "string" },
        memberId: { type: "string" },
        replyTo: { type: "string" },
        refs: { type: "array", items: { type: "string" } },
        payload: { type: "object" },
      },
      required: ["type", "topicId", "sender"],
    },
  },
  {
    name: "td_war_room_read",
    description: "Read persisted War-Room structured collaboration messages filtered by projectId, taskId, runId, topicId, type, or sender.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        taskId: { type: "string" },
        runId: { type: "string" },
        topicId: { type: "string" },
        type: { type: "string", enum: ["PROPOSAL", "CHALLENGE", "DECISION", "CLAIM", "EVIDENCE", "VERDICT"] },
        sender: { type: "string" },
        memberId: { type: "string" },
        cursor: { type: "number" },
        limit: { type: "number" },
        order: { type: "string", enum: ["asc", "desc"] },
      },
    },
  },
  {
    name: "td_war_room_topic",
    description: "Inspect a War-Room topic summary (winning first DECISION, proposals, challenges, claims, evidences, latest verdict) or list all topics in scope when topicId is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        topicId: { type: "string" },
        projectId: { type: "string" },
        taskId: { type: "string" },
        decided: { type: "boolean" },
      },
    },
  },
];

async function fetchJsonOnce(baseUrl, token, method, apiPath, body, fetchImpl) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["x-ps-token"] = token;
  const resp = await fetchImpl(`${baseUrl}${apiPath}`, {
    method,
    headers,
    body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = scrubSecrets(await resp.text());
  try {
    return { status: resp.status, data: JSON.parse(text), baseUrl };
  } catch {
    return { status: resp.status, data: { raw: text }, baseUrl };
  }
}

export async function callLocalApi(
  method,
  apiPath,
  body = null,
  { dataDir, env = process.env, explicitUrl, explicitToken, fetchImpl = fetch, checkPid = isLocalPidAlive } = {}
) {
  const initial = resolveRuntimeEndpoint({ explicitUrl, dataDir, env, checkPid });
  const token = loadLocalToken({ explicitToken, dataDir, env });
  try {
    return await fetchJsonOnce(initial.baseUrl, token, method, apiPath, body, fetchImpl);
  } catch (err) {
    const refreshed = readRuntimeEndpointFile({ dataDir, env, checkPid });
    if (refreshed && refreshed.baseUrl !== initial.baseUrl) {
      const refreshedToken = loadLocalToken({ explicitToken, dataDir, env });
      return await fetchJsonOnce(refreshed.baseUrl, refreshedToken, method, apiPath, body, fetchImpl);
    }
    throw err;
  }
}

async function resolveMemberFromServer(args = {}, options = {}) {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const listRes = await callLocalApi("GET", "/api/members", null, options);
  if (listRes.status >= 400) return { errorRes: listRes, member: null, members: [] };
  const members = Array.isArray(listRes.data?.members) ? listRes.data.members : [];
  if (id) {
    return { member: members.find((m) => m.id === id) || null, members };
  }
  if (name) {
    const lower = name.toLowerCase();
    return { member: members.find((m) => String(m.name || "").toLowerCase() === lower) || null, members };
  }
  return { member: null, members };
}

export async function handleToolCall(name, args = {}, options = {}) {
  const apiCaller = options.apiCaller || callLocalApi;
  if (name === "td_claim_task") {
    const res = await apiCaller("POST", "/api/tasks/claim", {
      clientId: args.clientId || "",
      projectId: args.projectId || "",
    }, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_task_context") {
    const res = await apiCaller("GET", `/api/tasks/${encodeURIComponent(args.taskId || "")}/context`, null, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_request_permission") {
    const res = await apiCaller("POST", "/api/interactions/wait", {
      taskId: args.taskId || "",
      clientId: args.clientId,
      kind: "permission",
      channelMode: "mcp_blocking",
      risk: args.risk || "medium",
      title: args.title,
      detail: args.command,
    }, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_ask_user") {
    const res = await apiCaller("POST", "/api/interactions/wait", {
      taskId: args.taskId || "",
      clientId: args.clientId,
      kind: args.kind || "clarification",
      channelMode: "mcp_blocking",
      risk: "low",
      title: args.title,
      detail: args.detail || "",
      options: args.options || [],
    }, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_submit_delivery") {
    const res = await apiCaller("POST", `/api/tasks/${encodeURIComponent(args.taskId)}/transition`, {
      nextStatus: "pending_review",
      evidence: { summary: scrubSecrets(args.summary), risks: args.risks || [] },
    }, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_direct_trust_complete") {
    const res = await apiCaller("POST", `/api/tasks/${encodeURIComponent(args.taskId)}/direct-trust-complete`, {
      actor: "mcp",
      ...(args.summary ? { summary: scrubSecrets(String(args.summary)) } : {}),
    }, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_list_handoffs") {
    const pid = encodeURIComponent(args.projectId || "");
    const q = args.path ? `?path=${encodeURIComponent(args.path)}` : "";
    const res = await apiCaller("GET", `/api/projects/${pid}/handoffs${q}`);
    return {
      content: [{ type: "text", text: JSON.stringify(res.data) }],
      ...(res.status >= 400 ? { isError: true } : {}),
    };
  }
  if (name === "td_read_handoff") {
    const pid = encodeURIComponent(args.projectId || "");
    const bid = encodeURIComponent(args.bundleId || "");
    const res = await apiCaller("GET", `/api/projects/${pid}/handoffs/${bid}`);
    return {
      content: [{ type: "text", text: JSON.stringify(res.data) }],
      ...(res.status >= 400 ? { isError: true } : {}),
    };
  }
  if (name === "td_read_annotations") {
    const pid = encodeURIComponent(args.projectId || "");
    const qs = new URLSearchParams();
    if (args.path) qs.set("path", String(args.path));
    if (args.status === "open" || args.status === "resolved") qs.set("status", args.status);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await apiCaller("GET", `/api/projects/${pid}/annotations${suffix}`);
    return {
      content: [{ type: "text", text: JSON.stringify(res.data) }],
      ...(res.status >= 400 ? { isError: true } : {}),
    };
  }
  if (name === "td_war_room_post") {
    const res = await apiCaller("POST", "/api/war-room/messages", {
      ...(args.id ? { id: args.id } : {}),
      type: args.type,
      topicId: args.topicId,
      sender: args.sender,
      ...(args.text !== undefined ? { text: args.text } : {}),
      ...(args.answer !== undefined ? { answer: args.answer } : {}),
      ...(args.projectId ? { projectId: args.projectId } : {}),
      ...(args.taskId ? { taskId: args.taskId } : {}),
      ...(args.runId ? { runId: args.runId } : {}),
      ...(args.memberId ? { memberId: args.memberId } : {}),
      ...(args.replyTo ? { replyTo: args.replyTo } : {}),
      ...(Array.isArray(args.refs) ? { refs: args.refs } : {}),
      ...(args.payload && typeof args.payload === "object" ? { payload: args.payload } : {}),
    }, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_war_room_read") {
    const qs = new URLSearchParams();
    for (const key of ["projectId", "taskId", "runId", "topicId", "type", "sender", "memberId", "order"]) {
      if (args[key] !== undefined && args[key] !== null && String(args[key]).trim() !== "") {
        qs.set(key, String(args[key]).trim());
      }
    }
    if (args.cursor !== undefined && args.cursor !== null) qs.set("cursor", String(args.cursor));
    if (args.limit !== undefined && args.limit !== null) qs.set("limit", String(args.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const res = await apiCaller("GET", `/api/war-room/messages${suffix}`, null, options);
    return toolJson(res.data, res.status >= 400);
  }
  if (name === "td_war_room_topic") {
    const qs = new URLSearchParams();
    if (args.projectId) qs.set("projectId", String(args.projectId));
    if (args.taskId) qs.set("taskId", String(args.taskId));
    if (typeof args.decided === "boolean") qs.set("decided", String(args.decided));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const route = args.topicId
      ? `/api/war-room/topics/${encodeURIComponent(String(args.topicId))}${suffix}`
      : `/api/war-room/topics${suffix}`;
    const res = await apiCaller("GET", route, null, options);
    return toolJson(res.data, res.status >= 400);
  }

  // --- T25 配置工具 ---
  if (name === "get_status") {
    const [healthRes, projectsRes, membersRes, policyRes, secRes] = await Promise.all([
      callLocalApi("GET", "/health", null, options),
      callLocalApi("GET", "/api/projects", null, options),
      callLocalApi("GET", "/api/members", null, options),
      callLocalApi("GET", "/api/approval-policy", null, options),
      callLocalApi("GET", "/api/secretary/config", null, options),
    ]);
    const anyError = [healthRes, projectsRes, membersRes, policyRes].find((r) => r.status >= 400);
    if (anyError) {
      return toolJson({ ok: false, status: anyError.status, error: anyError.data?.error || "Failed to fetch status" }, true);
    }
    return toolJson({
      ok: true,
      baseUrl: healthRes.baseUrl,
      health: healthRes.data,
      projectCount: Array.isArray(projectsRes.data?.projects) ? projectsRes.data.projects.length : 0,
      memberCount: Array.isArray(membersRes.data?.members) ? membersRes.data.members.length : 0,
      approvalPolicy: policyRes.data?.approvalPolicy || null,
      secretary: secRes.status < 400 ? secRes.data?.config || null : null,
    });
  }

  if (name === "discover_local_clients") {
    const summary = discoverLocalClientsSummary({
      includeMissing: Boolean(args.includeMissing),
      kinds: Array.isArray(args.kinds) ? args.kinds : null,
      ...(options.detectorOptions || {}),
    });
    if (args.checkConfigured) {
      try {
        const membersRes = await callLocalApi("GET", "/api/members", null, options);
        const existingNames = new Set(
          (membersRes.data?.members || []).map((m) => String(m.name || "").toLowerCase())
        );
        summary.clients = summary.clients.map((c) => ({
          ...c,
          configured: existingNames.has(c.name.toLowerCase()),
        }));
      } catch {}
    }
    return toolJson(summary);
  }

  if (name === "list_projects") {
    const res = await callLocalApi("GET", "/api/projects", null, options);
    return toolJson(res.data, res.status >= 400);
  }

  if (name === "register_project") {
    const rootPath = typeof args.rootPath === "string" ? args.rootPath.trim() : "";
    if (!rootPath) {
      return toolJson({ ok: false, code: "INVALID_ARGS", error: "rootPath is required" }, true);
    }
    const res = await callLocalApi("POST", "/api/projects", {
      rootPath,
      ...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
      ...(typeof args.defaultBranch === "string" && args.defaultBranch.trim()
        ? { defaultBranch: args.defaultBranch.trim() }
        : {}),
    }, options);
    return toolJson(res.data, res.status >= 400);
  }

  if (name === "list_members") {
    const res = await callLocalApi("GET", "/api/members", null, options);
    if (res.status >= 400) return toolJson(res.data, true);
    let members = Array.isArray(res.data?.members) ? res.data.members : [];
    if (typeof args.kind === "string" && args.kind.trim()) {
      const k = args.kind.trim().toLowerCase();
      members = members.filter((m) => m.kind === k);
    }
    return toolJson({ ok: true, members, count: members.length });
  }

  if (name === "upsert_member") {
    const hasSecret = typeof args.apiKey === "string" && args.apiKey.trim().length > 0;
    if (hasSecret && args.confirm !== true) {
      return toolJson(
        {
          ok: false,
          code: "SENSITIVE_CONFIRMATION_REQUIRED",
          error: "Supplying apiKey in upsert_member requires explicit confirm=true",
        },
        true
      );
    }
    const lookup = await resolveMemberFromServer(args, options);
    if (lookup.errorRes) return toolJson(lookup.errorRes.data, true);

    const payload = { ...args };
    delete payload.confirm;
    if (!payload.name && lookup.member?.name) payload.name = lookup.member.name;
    if (!payload.name || !String(payload.name).trim()) {
      return toolJson({ ok: false, code: "INVALID_ARGS", error: "name is required" }, true);
    }

    const res = lookup.member
      ? await callLocalApi("PATCH", `/api/members/${encodeURIComponent(lookup.member.id)}`, payload, options)
      : await callLocalApi("POST", "/api/members", payload, options);
    return toolJson(
      {
        ...res.data,
        created: !lookup.member && res.status < 400,
        updated: Boolean(lookup.member) && res.status < 400,
      },
      res.status >= 400
    );
  }

  if (name === "handshake_member") {
    const body = Number.isFinite(Number(args.timeoutMs)) ? { timeoutMs: Number(args.timeoutMs) } : {};
    if (args.all === true) {
      const res = await callLocalApi("POST", "/api/diagnostics/handshake", body, options);
      return toolJson(res.data, res.status >= 400);
    }
    const lookup = await resolveMemberFromServer(args, options);
    if (lookup.errorRes) return toolJson(lookup.errorRes.data, true);
    if (!lookup.member) {
      return toolJson({ ok: false, code: "MEMBER_NOT_FOUND", error: "Target member not found; provide id, name, or all=true" }, true);
    }
    const res = await callLocalApi(
      "POST",
      `/api/members/${encodeURIComponent(lookup.member.id)}/handshake`,
      body,
      options
    );
    return toolJson({ ...res.data, memberId: lookup.member.id, name: lookup.member.name }, res.status >= 400);
  }

  if (name === "set_approval_policy") {
    const rawPolicy = args.policy !== undefined ? args.policy : args.approvalPolicy;
    const policy = typeof rawPolicy === "string" ? rawPolicy.trim() : "";
    if (!["require_approval", "direct_trust"].includes(policy)) {
      return toolJson(
        { ok: false, code: "INVALID_ARGS", error: "policy must be require_approval or direct_trust" },
        true
      );
    }
    if (policy === "direct_trust" && args.confirm !== true) {
      return toolJson(
        {
          ok: false,
          code: "SENSITIVE_CONFIRMATION_REQUIRED",
          error: "Switching approval policy to direct_trust requires explicit confirm=true",
        },
        true
      );
    }
    const res = await callLocalApi("POST", "/api/approval-policy", { approvalPolicy: policy }, options);
    return toolJson(res.data, res.status >= 400);
  }

  return toolJson({ ok: false, error: `Unknown MCP tool: ${name}` }, true);
}

function startStdioServer() {
  function send(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (req.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2025-03-26",
          serverInfo: SERVER_INFO,
          capabilities: { tools: {} },
        },
      });
      return;
    }
    if (req.method === "notifications/initialized") {
      return;
    }
    if (req.method === "tools/list") {
      send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
      return;
    }
    if (req.method === "tools/call") {
      try {
        const result = await handleToolCall(req.params?.name, req.params?.arguments || {});
        send({ jsonrpc: "2.0", id: req.id, result });
      } catch (err) {
        send({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32000, message: scrubSecrets(err?.message || String(err)) },
        });
      }
      return;
    }
    if (req.id !== undefined) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStdioServer();
}
