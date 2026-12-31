/**
 * server/platform/client-detector.mjs — 本机已安装 AI 客户端探测核心（零依赖、无 shell 拼接）
 *
 * 严格区分独立桌面 GUI 与内置 CLI 智能体：
 * - Gemini（独立桌面端）vs Antigravity（内置 agy CLI）
 * - ChatGPT（独立桌面端）vs Codex（内置 codex CLI）
 * - DeepSeek-Harness（dsh CLI / 桌面端）、Kimi、Claude Code、Cursor、VS Code 等。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 在 PATH 中安全查找可执行文件（不调用 shell，防命令注入） */
export function findExecutableOnPath(
  commandName,
  { env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}
) {
  const clean = String(commandName || "").trim();
  if (!clean || /[\\/\s;&|`$<>]/.test(clean)) return "";
  const rawPath = String(env.PATH || env.Path || "");
  if (!rawPath) return "";

  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32"
    ? String(env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    : [""];

  const dirs = rawPath.split(sep).map((d) => d.trim()).filter(Boolean);
  const pathLib = platform === "win32" ? path.win32 : path.posix;

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = pathLib.join(dir, ext && !clean.toLowerCase().endsWith(ext) ? `${clean}${ext}` : clean);
      try {
        if (existsSync(candidate)) return candidate;
      } catch {}
    }
  }
  return "";
}

/** 返回目标平台的本机 AI 客户端候选探测清单 */
export function getLocalClientCatalog({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (platform === "darwin") {
    return [
      {
        name: "Antigravity",
        kind: "cli",
        tier: "L3 CLI",
        brand: "antigravity",
        role: "planner",
        cliCommand: "/Applications/Gemini.app/Contents/Helpers/agy",
        launchTarget: "/Applications/Gemini.app",
        detectPaths: [
          "/Applications/Gemini.app/Contents/Helpers/agy",
          path.posix.join(homeDir, "Applications/Gemini.app/Contents/Helpers/agy"),
        ],
        pathBinary: "agy",
        note: "通过 Gemini 打开的 Antigravity 编程智能体（内置 agy CLI）",
      },
      {
        name: "Gemini",
        kind: "gui",
        tier: "L1 GUI",
        brand: "gemini",
        role: "executor",
        cliCommand: "",
        launchTarget: "/Applications/Gemini.app",
        detectPaths: [
          "/Applications/Gemini.app",
          path.posix.join(homeDir, "Applications/Gemini.app"),
        ],
        pathBinary: "",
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
        detectPaths: [
          "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
          path.posix.join(homeDir, "Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex"),
        ],
        pathBinary: "codex",
        note: "OpenAI Codex CLI（ChatGPT 内置或全局安装）",
      },
      {
        name: "ChatGPT",
        kind: "gui",
        tier: "L1 GUI",
        brand: "chatgpt",
        role: "executor",
        cliCommand: "",
        launchTarget: "/Applications/ChatGPT.app",
        detectPaths: [
          "/Applications/ChatGPT.app",
          path.posix.join(homeDir, "Applications/ChatGPT.app"),
        ],
        pathBinary: "",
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
        detectPaths: [
          "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
          path.posix.join(homeDir, "Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"),
        ],
        pathBinary: "dsh",
        note: "DeepSeek Harness 桌面端与 dsh CLI",
      },
      {
        name: "Kimi",
        kind: "gui",
        tier: "L1 GUI",
        brand: "kimi",
        role: "executor",
        cliCommand: "",
        launchTarget: "/Applications/Kimi.app",
        detectPaths: [
          "/Applications/Kimi.app",
          path.posix.join(homeDir, "Applications/Kimi.app"),
        ],
        pathBinary: "",
        note: "Kimi 桌面端",
      },
      {
        name: "Claude-Code",
        kind: "cli",
        tier: "L3 CLI",
        brand: "claude",
        role: "executor",
        cliCommand: "",
        launchTarget: "/Applications/Claude.app",
        detectPaths: [
          path.posix.join(homeDir, ".local/bin/claude"),
          "/opt/homebrew/bin/claude",
          "/usr/local/bin/claude",
        ],
        pathBinary: "claude",
        note: "Anthropic Claude Code CLI",
      },
      {
        name: "Cursor",
        kind: "gui",
        tier: "L1 GUI",
        brand: "cursor",
        role: "executor",
        cliCommand: "",
        launchTarget: "/Applications/Cursor.app",
        detectPaths: [
          "/Applications/Cursor.app",
          path.posix.join(homeDir, "Applications/Cursor.app"),
        ],
        pathBinary: "",
        note: "Cursor AI 桌面 IDE",
      },
    ];
  }

  if (platform === "win32") {
    const localAppData = String(env.LOCALAPPDATA || path.win32.join(homeDir, "AppData", "Local"));
    const programFiles = String(env.ProgramFiles || "C:\\Program Files");
    return [
      {
        name: "Codex",
        kind: "cli",
        tier: "L3 CLI",
        brand: "openai",
        role: "executor",
        cliCommand: "",
        launchTarget: "",
        detectPaths: [],
        pathBinary: "codex",
        note: "OpenAI Codex CLI",
      },
      {
        name: "Claude-Code",
        kind: "cli",
        tier: "L3 CLI",
        brand: "claude",
        role: "executor",
        cliCommand: "",
        launchTarget: "",
        detectPaths: [],
        pathBinary: "claude",
        note: "Anthropic Claude Code CLI",
      },
      {
        name: "DeepSeek-Harness",
        kind: "cli",
        tier: "L3 CLI",
        brand: "deepseek",
        role: "executor",
        cliCommand: "",
        launchTarget: "",
        detectPaths: [],
        pathBinary: "dsh",
        note: "DeepSeek Harness CLI",
      },
      {
        name: "Cursor",
        kind: "gui",
        tier: "L1 GUI",
        brand: "cursor",
        role: "executor",
        cliCommand: "",
        launchTarget: path.win32.join(localAppData, "Programs", "cursor", "Cursor.exe"),
        detectPaths: [
          path.win32.join(localAppData, "Programs", "cursor", "Cursor.exe"),
          path.win32.join(programFiles, "Cursor", "Cursor.exe"),
        ],
        pathBinary: "",
        note: "Cursor AI 桌面 IDE",
      },
    ];
  }

  // Linux / POSIX fallback
  return [
    {
      name: "Codex",
      kind: "cli",
      tier: "L3 CLI",
      brand: "openai",
      role: "executor",
      cliCommand: "",
      launchTarget: "",
      detectPaths: [],
      pathBinary: "codex",
      note: "OpenAI Codex CLI",
    },
    {
      name: "Claude-Code",
      kind: "cli",
      tier: "L3 CLI",
      brand: "claude",
      role: "executor",
      cliCommand: "",
      launchTarget: "",
      detectPaths: [path.posix.join(homeDir, ".local/bin/claude")],
      pathBinary: "claude",
      note: "Anthropic Claude Code CLI",
    },
    {
      name: "DeepSeek-Harness",
      kind: "cli",
      tier: "L3 CLI",
      brand: "deepseek",
      role: "executor",
      cliCommand: "",
      launchTarget: "",
      detectPaths: [],
      pathBinary: "dsh",
      note: "DeepSeek Harness CLI",
    },
  ];
}

/** 探测本机已安装的 AI 客户端列表 */
export function detectLocalClients({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
  includeMissing = false,
  kinds = null,
} = {}) {
  const kindFilter = Array.isArray(kinds) && kinds.length > 0
    ? new Set(kinds.map((k) => String(k || "").trim().toLowerCase()).filter(Boolean))
    : null;

  const catalog = getLocalClientCatalog({ platform, env, homeDir });
  const results = [];

  for (const item of catalog) {
    if (kindFilter && !kindFilter.has(item.kind)) continue;

    let detectedPath = "";
    for (const candidatePath of item.detectPaths || []) {
      try {
        if (candidatePath && existsSync(candidatePath)) {
          detectedPath = candidatePath;
          break;
        }
      } catch {}
    }

    if (!detectedPath && item.pathBinary) {
      detectedPath = findExecutableOnPath(item.pathBinary, { env, platform, existsSync });
    }

    const installed = Boolean(detectedPath);
    if (!installed && !includeMissing) continue;

    const resolvedCli = item.kind === "cli" ? (detectedPath || item.cliCommand || "") : "";
    const resolvedLaunch =
      item.kind === "gui"
        ? (detectedPath || item.launchTarget || "")
        : (item.launchTarget && (() => { try { return existsSync(item.launchTarget); } catch { return false; } })()
            ? item.launchTarget
            : "");

    results.push({
      name: item.name,
      kind: item.kind,
      tier: item.tier,
      brand: item.brand,
      role: item.role,
      cliCommand: resolvedCli,
      launchTarget: resolvedLaunch,
      detectPath: detectedPath || item.detectPaths?.[0] || "",
      installed,
      note: item.note,
    });
  }

  return results;
}

/** 结构化探测汇总（供 MCP discover_local_clients 工具与外部 AI 调用） */
export function discoverLocalClientsSummary(options = {}) {
  const platform = options.platform || process.platform;
  const all = detectLocalClients({ ...options, platform, includeMissing: true });
  const installed = all.filter((c) => c.installed);
  return {
    ok: true,
    platform,
    detectedAt: new Date().toISOString(),
    totalCandidates: all.length,
    detectedCount: installed.length,
    clients: options.includeMissing ? all : installed,
  };
}
