#!/usr/bin/env node
/**
 * mcp-tools/hook.mjs — 真实 PreToolUse / PermissionRequest 阻塞拦截回调脚本
 *
 * 用法：
 *   echo '{"tool_name":"Bash","command":"npm test","cwd":"/path/to/wt"}' | node mcp-tools/hook.mjs --client Codex --task tsk_1
 *
 * 行为：
 * - 从 stdin 读取事件 JSON（或使用 CLI 参数），读取本机 PROJECTSHOW_TOKEN（或 data/.token）
 * - 支持从 data/runtime.json 动态发现活跃端口并在热迁移连接失败时自动切源重试一次
 * - 发起真实阻塞请求 POST http://127.0.0.1:<port>/api/interactions/wait (channelMode='hook_blocking')
 * - 挂起等待用户在 ProjectShow 控制台点击「允许 / 拒绝」
 * - 批准 -> stdout 输出 decision JSON 并以 exit 0 退出
 * - 拒绝 / 超时 / 错误 -> stdout 输出阻断 JSON 并以 exit 2 退出（遵循标准 PreToolUse 拦截退出码）
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubSecrets } from "../server/core/protocol.mjs";
import {
  resolveRuntimeEndpoint,
  readRuntimeEndpointFile,
  loadLocalToken,
  isLocalPidAlive,
} from "./mcp-server.mjs";

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith("--") && i + 1 < argv.length) {
      out[k.slice(2)] = argv[++i];
    }
  }
  return out;
}

export function resolveHookEndpoint(args = {}, { env = process.env, checkPid = isLocalPidAlive } = {}) {
  const dataDir = args["data-dir"] || args.dataDir || env.PROJECTSHOW_DATA_DIR || "";
  const explicitUrl = String(args.url || "").trim();
  return resolveRuntimeEndpoint({
    explicitUrl: explicitUrl || undefined,
    dataDir: dataDir || undefined,
    env,
    checkPid,
  });
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function postHookInteraction(
  payload,
  { args = {}, env = process.env, fetchImpl = fetch, checkPid = isLocalPidAlive } = {}
) {
  const dataDir = args["data-dir"] || args.dataDir || env.PROJECTSHOW_DATA_DIR || "";
  const initial = resolveHookEndpoint(args, { env, checkPid });
  const token = loadLocalToken({ explicitToken: args.token, dataDir: dataDir || undefined, env });

  async function sendTo(url, authToken) {
    return await fetchImpl(`${url}/api/interactions/wait`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authToken ? { "x-ps-token": authToken } : {}),
      },
      body: JSON.stringify(payload),
    });
  }

  try {
    return await sendTo(initial.baseUrl, token);
  } catch (err) {
    const refreshed = readRuntimeEndpointFile({ dataDir: dataDir || undefined, env, checkPid });
    if (refreshed && refreshed.baseUrl !== initial.baseUrl) {
      const refreshedToken = loadLocalToken({ explicitToken: args.token, dataDir: dataDir || undefined, env });
      return await sendTo(refreshed.baseUrl, refreshedToken);
    }
    throw err;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawStdin = await readStdin();
  let stdinJson = {};
  if (rawStdin) {
    try {
      stdinJson = JSON.parse(rawStdin);
    } catch {
      stdinJson = { command: rawStdin };
    }
  }

  const clientId = args.client || process.env.PROJECTSHOW_CLIENT_ID || stdinJson.clientId || "CLI-Hook";
  const taskId = args.task || process.env.PROJECTSHOW_TASK_ID || stdinJson.taskId || "";
  const runId = args.run || process.env.PROJECTSHOW_RUN_ID || stdinJson.runId || "";
  const toolName = stdinJson.tool_name || stdinJson.tool || args.tool || "Bash";
  const command =
    args.command ||
    stdinJson.command ||
    stdinJson.tool_input?.command ||
    (stdinJson.tool_input ? JSON.stringify(stdinJson.tool_input) : toolName);
  const title = args.title || stdinJson.title || `请求执行 ${toolName}`;
  const risk = args.risk || stdinJson.risk || "medium";
  const timeoutMs = Number(args.timeout || process.env.PROJECTSHOW_HOOK_TIMEOUT_MS || 120_000);

  const payload = {
    requestId: args.requestId || stdinJson.requestId || undefined,
    taskId,
    runId,
    clientId,
    kind: "permission",
    channelMode: "hook_blocking",
    risk,
    title: scrubSecrets(title),
    detail: scrubSecrets(command),
    worktree: stdinJson.cwd || process.env.PROJECTSHOW_WORKTREE || process.cwd(),
    options: ["allow_once", "allow_worktree_pattern", "deny"],
    timeoutMs,
  };

  try {
    const resp = await postHookInteraction(payload, { args });
    const text = scrubSecrets(await resp.text());
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { ok: false, raw: text };
    }

    const action = data?.decision?.action || "";
    const allowed = Boolean(data?.ok && (action === "allow_once" || action === "allow_worktree_pattern"));
    process.stdout.write(`${JSON.stringify({ ok: allowed, allow: allowed, status: resp.status, ...data })}\n`);
    process.exit(allowed ? 0 : 2);
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, allow: false, error: scrubSecrets(err?.message || String(err)) })}\n`
    );
    process.exit(2);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
