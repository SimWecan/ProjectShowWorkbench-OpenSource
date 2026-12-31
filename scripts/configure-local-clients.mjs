#!/usr/bin/env node
/**
 * scripts/configure-local-clients.mjs — 探测本机已安装的真实 AI 客户端并写入 ProjectShow 配置
 *
 * 严格区分：
 * - Gemini（独立桌面应用 /Applications/Gemini.app）
 * - Antigravity（通过 Gemini 打开的编程智能体，真实内置 CLI /Applications/Gemini.app/Contents/Helpers/agy）
 * 以及本机已安装的 Codex、ChatGPT、DeepSeek-Harness、Kimi 等真实客户端，并对全部成员执行真实协议握手。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { registerMcpClients } from "./register-mcp-clients.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(__dirname);
const DATA_DIR = path.join(REPO_ROOT, "data");

function resolveLiveBaseUrl(dataDir = DATA_DIR) {
  const envUrl = String(process.env.PROJECTSHOW_URL || "").trim().replace(/\/+$/, "");
  if (envUrl) return envUrl;
  const runtimePath = path.join(dataDir, "runtime.json");
  if (fs.existsSync(runtimePath)) {
    try {
      const rt = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
      const host = String(rt.host || "127.0.0.1").trim();
      const port = Number(rt.activePort ?? rt.port);
      if (["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.toLowerCase()) && Number.isInteger(port) && port > 0) {
        return `http://${host === "::1" ? "[::1]" : host}:${port}`;
      }
    } catch {}
  }
  return "http://127.0.0.1:7899";
}

export function detectLocalClients() {
  const candidates = [
    {
      name: "Antigravity",
      kind: "cli",
      tier: "L3 CLI",
      brand: "antigravity",
      role: "planner",
      cliCommand: "/Applications/Gemini.app/Contents/Helpers/agy",
      launchTarget: "/Applications/Gemini.app",
      detectPath: "/Applications/Gemini.app/Contents/Helpers/agy",
      note: "通过 Gemini 打开的 Antigravity 编程智能体（内置 agy CLI）",
    },
    {
      name: "Gemini",
      kind: "gui",
      tier: "L1 GUI",
      brand: "gemini",
      role: "executor",
      launchTarget: "/Applications/Gemini.app",
      detectPath: "/Applications/Gemini.app",
      note: "Google Gemini 独立桌面端",
    },
    {
      name: "Codex",
      kind: "cli",
      tier: "L3 CLI",
      brand: "openai",
      role: "executor",
      cliCommand: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      launchTarget: "/Applications/ChatGPT.app",
      detectPath: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      note: "OpenAI Codex CLI（ChatGPT 内置）",
    },
    {
      name: "ChatGPT",
      kind: "gui",
      tier: "L1 GUI",
      brand: "chatgpt",
      role: "executor",
      launchTarget: "/Applications/ChatGPT.app",
      detectPath: "/Applications/ChatGPT.app",
      note: "OpenAI ChatGPT 桌面端",
    },
    {
      name: "DeepSeek-Harness",
      kind: "cli",
      tier: "L3 CLI",
      brand: "deepseek",
      role: "executor",
      cliCommand: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      launchTarget: "/Applications/DeepSeek Harness.app",
      detectPath: "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
      note: "DeepSeek Harness 桌面端与 dsh CLI",
    },
    {
      name: "Kimi",
      kind: "gui",
      tier: "L1 GUI",
      brand: "kimi",
      role: "executor",
      launchTarget: "/Applications/Kimi.app",
      detectPath: "/Applications/Kimi.app",
      note: "Kimi 桌面端",
    },
  ];

  return candidates.filter((c) => fs.existsSync(c.detectPath));
}

async function tryConfigureViaLiveServer(detected, { dataDir = DATA_DIR, repoRoot = REPO_ROOT } = {}) {
  const baseUrl = resolveLiveBaseUrl(dataDir);
  const tokenPath = path.join(dataDir, ".token");
  if (!fs.existsSync(tokenPath)) return null;
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  if (!token) return null;

  try {
    const h = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!h.ok) return null;
  } catch {
    return null;
  }

  const req = async (method, p, body) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      headers: { "x-ps-token": token, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json() };
  };

  // 确保登记当前仓库 ProjectShow
  const existingProjs = (await req("GET", "/api/projects")).data.projects || [];
  if (!existingProjs.some((p) => p.rootPath === fs.realpathSync(repoRoot))) {
    await req("POST", "/api/projects", { name: "ProjectShow", rootPath: repoRoot });
  }

  // 逐项写入或更新已探测到的客户端
  const existingMembers = (await req("GET", "/api/members")).data.members || [];
  const results = [];
  for (const c of detected) {
    const found = existingMembers.find((m) => m.name.toLowerCase() === c.name.toLowerCase());
    const saved = found
      ? await req("PATCH", `/api/members/${encodeURIComponent(found.id)}`, c)
      : await req("POST", "/api/members", c);
    const id = saved.data.member.id;
    const hs = await req("POST", `/api/members/${encodeURIComponent(id)}/handshake`, {});
    results.push({ name: c.name, tier: c.tier, handshake: hs.data.handshake });
  }
  return { mode: "live_server", baseUrl, results };
}

async function configureOffline(detected, { dataDir = DATA_DIR, repoRoot = REPO_ROOT } = {}) {
  const orch = createOrchestrator({ dataDir });
  try {
    const existingProjs = orch.listProjects();
    if (!existingProjs.some((p) => p.rootPath === fs.realpathSync(repoRoot))) {
      orch.registerProject({ name: "ProjectShow", rootPath: repoRoot });
    }
    const results = [];
    for (const c of detected) {
      const found = orch.memberRegistry.findByName(c.name);
      const saved = orch.upsertMember(c, found?.id || null);
      const hs = await orch.handshakeMember(saved.id);
      results.push({ name: c.name, tier: c.tier, handshake: hs });
    }
    return { mode: "offline_snapshot", results };
  } finally {
    orch.dispose();
  }
}

export async function configureLocalClients({
  repoRoot = REPO_ROOT,
  dataDir = DATA_DIR,
  skipMcpRegister = false,
  mcpOptions = {},
} = {}) {
  const detected = detectLocalClients();
  const res =
    (await tryConfigureViaLiveServer(detected, { dataDir, repoRoot })) ||
    (await configureOffline(detected, { dataDir, repoRoot }));
  let mcpRegistration = null;
  if (!skipMcpRegister && process.env.PROJECTSHOW_SKIP_MCP_REGISTER !== "1") {
    try {
      mcpRegistration = registerMcpClients({ repoRoot, dataDir, ...mcpOptions });
    } catch (err) {
      mcpRegistration = { ok: false, error: err?.message || String(err) };
    }
  }
  return { detectedCount: detected.length, ...res, mcpRegistration };
}

async function main() {
  const skipMcpRegister = process.argv.includes("--skip-mcp-register");
  const out = await configureLocalClients({ skipMcpRegister });
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
