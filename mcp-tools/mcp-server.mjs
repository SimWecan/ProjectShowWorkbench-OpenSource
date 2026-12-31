#!/usr/bin/env node
/**
 * mcp-tools/mcp-server.mjs — ProjectShow 自托管零依赖 stdio MCP Server（JSON-RPC 2.0）
 *
 * 暴露 5 个双向编排工具，供 Antigravity / Claude Code / Cursor / Codex / Kimi 等 MCP 客户端真实握手调用：
 * - td_claim_task
 * - td_task_context
 * - td_request_permission
 * - td_ask_user
 * - td_submit_delivery
 */

import { PROJECTSHOW_VERSION } from "../server/core/version.mjs";
import readline from "node:readline";
import { scrubSecrets } from "../server/core/protocol.mjs";

const SERVER_INFO = { name: "projectshow-mcp", version: PROJECTSHOW_VERSION };
const BASE_URL = (process.env.PROJECTSHOW_URL || "http://127.0.0.1:7899").replace(/\/+$/, "");
const TOKEN = process.env.PROJECTSHOW_TOKEN || "";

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
];

async function callLocalApi(method, apiPath, body = null) {
  const headers = { "Content-Type": "application/json" };
  if (TOKEN) headers["x-ps-token"] = TOKEN;
  const resp = await fetch(`${BASE_URL}${apiPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = scrubSecrets(await resp.text());
  try {
    return { status: resp.status, data: JSON.parse(text) };
  } catch {
    return { status: resp.status, data: { raw: text } };
  }
}

async function handleToolCall(name, args = {}) {
  if (name === "td_claim_task") {
    const res = await callLocalApi("POST", "/api/tasks/claim", {
      clientId: args.clientId || "",
      projectId: args.projectId || "",
    });
    return {
      content: [{ type: "text", text: JSON.stringify(res.data) }],
      ...(res.status >= 400 ? { isError: true } : {}),
    };
  }
  if (name === "td_task_context") {
    const res = await callLocalApi("GET", `/api/tasks/${encodeURIComponent(args.taskId || "")}/context`);
    return {
      content: [{ type: "text", text: JSON.stringify(res.data) }],
      ...(res.status >= 400 ? { isError: true } : {}),
    };
  }
  if (name === "td_request_permission") {
    const res = await callLocalApi("POST", "/api/interactions/wait", {
      taskId: args.taskId || "",
      clientId: args.clientId,
      kind: "permission",
      channelMode: "mcp_blocking",
      risk: args.risk || "medium",
      title: args.title,
      detail: args.command,
    });
    return { content: [{ type: "text", text: JSON.stringify(res.data) }] };
  }
  if (name === "td_ask_user") {
    const res = await callLocalApi("POST", "/api/interactions/wait", {
      taskId: args.taskId || "",
      clientId: args.clientId,
      kind: args.kind || "clarification",
      channelMode: "mcp_blocking",
      risk: "low",
      title: args.title,
      detail: args.detail || "",
      options: args.options || [],
    });
    return { content: [{ type: "text", text: JSON.stringify(res.data) }] };
  }
  if (name === "td_submit_delivery") {
    const res = await callLocalApi("POST", `/api/tasks/${encodeURIComponent(args.taskId)}/transition`, {
      nextStatus: "pending_review",
      evidence: { summary: scrubSecrets(args.summary), risks: args.risks || [] },
    });
    return { content: [{ type: "text", text: JSON.stringify(res.data) }] };
  }
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ ok: false, error: `Unknown MCP tool: ${name}` }),
      },
    ],
  };
}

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
