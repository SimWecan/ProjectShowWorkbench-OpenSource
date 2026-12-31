#!/usr/bin/env node
/**
 * mcp-tools/hook.mjs — 真实 PreToolUse / PermissionRequest 阻塞拦截回调脚本
 *
 * 用法：
 *   echo '{"tool_name":"Bash","command":"npm test","cwd":"/path/to/wt"}' | node mcp-tools/hook.mjs --client Codex --task tsk_1
 *
 * 行为：
 * - 从 stdin 读取事件 JSON（或使用 CLI 参数），读取本机 PROJECTSHOW_TOKEN（或 data/.token）
 * - 发起真实阻塞请求 POST http://127.0.0.1:<port>/api/interactions/wait (channelMode='hook_blocking')
 * - 挂起等待用户在 ProjectShow 控制台点击「允许 / 拒绝」
 * - 批准 -> stdout 输出 decision JSON 并以 exit 0 退出
 * - 拒绝 / 超时 / 错误 -> stdout 输出阻断 JSON 并以 exit 2 退出（遵循标准 PreToolUse 拦截退出码）
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubSecrets } from "../server/core/protocol.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(__dirname);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith("--") && i + 1 < argv.length) {
      out[k.slice(2)] = argv[++i];
    }
  }
  return out;
}

function loadToken(args) {
  if (args.token) return args.token;
  if (process.env.PROJECTSHOW_TOKEN) return process.env.PROJECTSHOW_TOKEN.trim();
  const tokenFile = path.join(REPO_ROOT, "data", ".token");
  if (fs.existsSync(tokenFile)) {
    return fs.readFileSync(tokenFile, "utf8").trim();
  }
  return "";
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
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

  const baseUrl = (args.url || process.env.PROJECTSHOW_URL || "http://127.0.0.1:7899").replace(/\/+$/, "");
  const token = loadToken(args);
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
    const resp = await fetch(`${baseUrl}/api/interactions/wait`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "x-ps-token": token } : {}),
      },
      body: JSON.stringify(payload),
    });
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

main();
