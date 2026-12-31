#!/usr/bin/env node
/**
 * scripts/register-mcp-clients.mjs — 零配置、幂等、原子化的主流外部 AI 客户端 MCP 自动注册器
 *
 * 支持主流客户端：
 * - Claude Code      (~/.claude.json -> mcpServers.projectshow)
 * - Claude Desktop   (macOS/Win/Linux claude_desktop_config.json -> mcpServers.projectshow)
 * - Cursor           (~/.cursor/mcp.json -> mcpServers.projectshow)
 * - Codex            (~/.codex/config.toml -> [mcp_servers.projectshow])
 * - Gemini CLI       (~/.gemini/settings.json -> mcpServers.projectshow)
 *
 * 安全与幂等纪律：
 * 1. 绝不向外部客户端配置文件写入明文 Token 或 API Key，仅写入 PROJECTSHOW_DATA_DIR 由 MCP Server 运行时动态读取；
 * 2. 默认仅对本机已探测到配置目录/文件的客户端执行注册（可通过 --all 或 --clients 指定）；
 * 3. 完整保留用户已有的其它 MCP Server 与设置项，重复运行内容一致时零写入（status: "unchanged"）；
 * 4. 所有写入经临时文件原子 rename 完成，损坏的 JSON 配置拒绝覆写以保护用户原配置。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.dirname(__dirname);
export const MCP_SERVER_KEY = "projectshow";

/** 返回目标平台所有受支持外部 AI 客户端的 MCP 配置路径清单 */
export function getMcpClientTargets({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const pathLib = platform === "win32" ? path.win32 : path.posix;
  const appData =
    platform === "win32"
      ? String(env.APPDATA || pathLib.join(homeDir, "AppData", "Roaming"))
      : "";

  const claudeDesktopPath =
    platform === "darwin"
      ? pathLib.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json")
      : platform === "win32"
        ? pathLib.join(appData, "Claude", "claude_desktop_config.json")
        : pathLib.join(homeDir, ".config", "Claude", "claude_desktop_config.json");

  return [
    {
      id: "claude_code",
      label: "Claude Code",
      format: "json",
      configPath: pathLib.join(homeDir, ".claude.json"),
      detectPaths: [pathLib.join(homeDir, ".claude.json"), pathLib.join(homeDir, ".claude")],
    },
    {
      id: "claude_desktop",
      label: "Claude Desktop",
      format: "json",
      configPath: claudeDesktopPath,
      detectPaths: [claudeDesktopPath, pathLib.dirname(claudeDesktopPath)],
    },
    {
      id: "cursor",
      label: "Cursor",
      format: "json",
      configPath: pathLib.join(homeDir, ".cursor", "mcp.json"),
      detectPaths: [pathLib.join(homeDir, ".cursor", "mcp.json"), pathLib.join(homeDir, ".cursor")],
    },
    {
      id: "codex",
      label: "Codex",
      format: "toml",
      configPath: pathLib.join(homeDir, ".codex", "config.toml"),
      detectPaths: [pathLib.join(homeDir, ".codex", "config.toml"), pathLib.join(homeDir, ".codex")],
    },
    {
      id: "gemini_cli",
      label: "Gemini CLI",
      format: "json",
      configPath: pathLib.join(homeDir, ".gemini", "settings.json"),
      detectPaths: [pathLib.join(homeDir, ".gemini", "settings.json"), pathLib.join(homeDir, ".gemini")],
    },
  ];
}

/** 构造不含任何明文密钥的 ProjectShow stdio MCP 配置条目 */
export function buildProjectShowMcpEntry({
  repoRoot = DEFAULT_REPO_ROOT,
  nodeBin = process.execPath,
  dataDir,
} = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedDataDir = path.resolve(dataDir || path.join(resolvedRoot, "data"));
  const serverScript = path.join(resolvedRoot, "mcp-tools", "mcp-server.mjs");
  return {
    command: nodeBin,
    args: [serverScript],
    env: {
      PROJECTSHOW_DATA_DIR: resolvedDataDir,
    },
  };
}

function escapeTomlString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function renderTomlMcpSection(serverKey, entry) {
  const argsList = entry.args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  const envEntries = Object.entries(entry.env || {})
    .map(([k, v]) => `${k} = "${escapeTomlString(v)}"`)
    .join(", ");
  return [
    `[mcp_servers.${serverKey}]`,
    `command = "${escapeTomlString(entry.command)}"`,
    `args = [${argsList}]`,
    `env = { ${envEntries} }`,
  ].join("\n");
}

function findTomlSectionBounds(lines, headerName) {
  const headerRe = new RegExp(`^\\s*\\[${headerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s*(?:#.*)?$`);
  const anyHeaderRe = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (headerRe.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let j = start + 1; j < lines.length; j += 1) {
    if (anyHeaderRe.test(lines[j])) {
      end = j;
      break;
    }
  }
  return { start, end };
}

/** 幂等写入或原位更新 TOML 中的 [mcp_servers.<serverKey>] 区块，完整保留其它配置 */
export function upsertTomlMcpServer(rawToml, entry, serverKey = MCP_SERVER_KEY) {
  const sectionText = renderTomlMcpSection(serverKey, entry);
  const normalized = String(rawToml || "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    return `${sectionText}\n`;
  }
  const lines = normalized.split("\n");
  const bounds = findTomlSectionBounds(lines, `mcp_servers.${serverKey}`);
  if (!bounds) {
    const trimmedEnd = normalized.replace(/\n+$/, "");
    return `${trimmedEnd}\n\n${sectionText}\n`;
  }
  const before = lines.slice(0, bounds.start);
  const after = lines.slice(bounds.end);
  const sectionLines = sectionText.split("\n");
  // 若后方紧跟下一个表头，保留一个空行以提高可读性
  if (after.length > 0 && after[0].trim() !== "") {
    sectionLines.push("");
  }
  const merged = [...before, ...sectionLines, ...after].join("\n").replace(/\n*$/, "\n");
  return merged;
}

/** 从 TOML 中安全移除 [mcp_servers.<serverKey>] 区块 */
export function removeTomlMcpServer(rawToml, serverKey = MCP_SERVER_KEY) {
  const normalized = String(rawToml || "").replace(/\r\n/g, "\n");
  if (!normalized.trim()) return { changed: false, content: normalized };
  const lines = normalized.split("\n");
  const bounds = findTomlSectionBounds(lines, `mcp_servers.${serverKey}`);
  if (!bounds) return { changed: false, content: normalized };
  const before = lines.slice(0, bounds.start);
  while (before.length > 0 && before[before.length - 1].trim() === "") before.pop();
  const after = lines.slice(bounds.end);
  while (after.length > 0 && after[0].trim() === "") after.shift();
  const combined = [...before, ...(before.length && after.length ? [""] : []), ...after].join("\n");
  return { changed: true, content: combined ? `${combined.replace(/\n+$/, "")}\n` : "" };
}

function writeFileAtomically(filePath, content, { backup = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (backup && fs.existsSync(filePath)) {
    const bakPath = `${filePath}.projectshow.bak`;
    if (!fs.existsSync(bakPath)) {
      fs.copyFileSync(filePath, bakPath);
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function isTargetDetected(target) {
  return (target.detectPaths || []).some((p) => {
    try {
      return Boolean(p && fs.existsSync(p));
    } catch {
      return false;
    }
  });
}

function applyJsonUpsert(configPath, entry, serverKey, { dryRun, backup }) {
  let doc = {};
  let existed = false;
  let originalRaw = "";
  if (fs.existsSync(configPath)) {
    existed = true;
    originalRaw = fs.readFileSync(configPath, "utf8");
    if (originalRaw.trim()) {
      try {
        doc = JSON.parse(originalRaw);
      } catch (err) {
        return { status: "skipped_invalid_json", changed: false, error: err?.message || "Invalid JSON" };
      }
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        return { status: "skipped_invalid_json", changed: false, error: "Root JSON value must be an object" };
      }
    }
  }

  const prevServers = doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers)
    ? doc.mcpServers
    : {};
  const prevEntry = prevServers[serverKey];
  const alreadyEqual =
    existed &&
    prevEntry &&
    JSON.stringify(prevEntry) === JSON.stringify(entry);

  if (alreadyEqual) {
    return { status: "unchanged", changed: false };
  }

  const nextDoc = {
    ...doc,
    mcpServers: {
      ...prevServers,
      [serverKey]: entry,
    },
  };
  const nextRaw = `${JSON.stringify(nextDoc, null, 2)}\n`;
  if (!dryRun) {
    writeFileAtomically(configPath, nextRaw, { backup });
  }
  return {
    status: dryRun ? "would_register" : (prevEntry ? "updated" : "registered"),
    changed: true,
  };
}

function applyTomlUpsert(configPath, entry, serverKey, { dryRun, backup }) {
  const originalRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const nextRaw = upsertTomlMcpServer(originalRaw, entry, serverKey);
  if (originalRaw.replace(/\r\n/g, "\n") === nextRaw) {
    return { status: "unchanged", changed: false };
  }
  const existedEntry = findTomlSectionBounds(originalRaw.replace(/\r\n/g, "\n").split("\n"), `mcp_servers.${serverKey}`);
  if (!dryRun) {
    writeFileAtomically(configPath, nextRaw, { backup });
  }
  return {
    status: dryRun ? "would_register" : (existedEntry ? "updated" : "registered"),
    changed: true,
  };
}

/** 幂等注册 ProjectShow MCP 到本机已安装（或指定）的外部 AI 客户端 */
export function registerMcpClients({
  repoRoot = DEFAULT_REPO_ROOT,
  dataDir,
  nodeBin = process.execPath,
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  clients = null,
  includeAll = false,
  dryRun = false,
  backup = true,
  serverKey = MCP_SERVER_KEY,
} = {}) {
  const targets = getMcpClientTargets({ homeDir, platform, env });
  const explicitSet = Array.isArray(clients) && clients.length > 0
    ? new Set(clients.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean))
    : null;
  const entry = buildProjectShowMcpEntry({ repoRoot, nodeBin, dataDir });
  const results = [];

  for (const target of targets) {
    if (explicitSet && !explicitSet.has(target.id)) continue;
    const detected = isTargetDetected(target);
    if (!explicitSet && !includeAll && !detected) {
      results.push({
        id: target.id,
        label: target.label,
        format: target.format,
        configPath: target.configPath,
        detected: false,
        status: "skipped_not_installed",
        changed: false,
      });
      continue;
    }

    try {
      const outcome = target.format === "toml"
        ? applyTomlUpsert(target.configPath, entry, serverKey, { dryRun, backup })
        : applyJsonUpsert(target.configPath, entry, serverKey, { dryRun, backup });
      results.push({
        id: target.id,
        label: target.label,
        format: target.format,
        configPath: target.configPath,
        detected,
        ...outcome,
      });
    } catch (err) {
      results.push({
        id: target.id,
        label: target.label,
        format: target.format,
        configPath: target.configPath,
        detected,
        status: "error",
        changed: false,
        error: err?.message || String(err),
      });
    }
  }

  return {
    ok: results.every((r) => r.status !== "error"),
    dryRun: Boolean(dryRun),
    serverKey,
    entry,
    registeredCount: results.filter((r) => ["registered", "updated", "unchanged", "would_register"].includes(r.status)).length,
    changedCount: results.filter((r) => r.changed).length,
    results,
  };
}

/** 安全反注册 ProjectShow MCP（保留用户其它配置项） */
export function unregisterMcpClients({
  homeDir = os.homedir(),
  platform = process.platform,
  env = process.env,
  clients = null,
  dryRun = false,
  serverKey = MCP_SERVER_KEY,
} = {}) {
  const targets = getMcpClientTargets({ homeDir, platform, env });
  const explicitSet = Array.isArray(clients) && clients.length > 0
    ? new Set(clients.map((c) => String(c || "").trim().toLowerCase()).filter(Boolean))
    : null;
  const results = [];

  for (const target of targets) {
    if (explicitSet && !explicitSet.has(target.id)) continue;
    if (!fs.existsSync(target.configPath)) {
      results.push({ id: target.id, configPath: target.configPath, status: "absent", changed: false });
      continue;
    }
    try {
      if (target.format === "toml") {
        const raw = fs.readFileSync(target.configPath, "utf8");
        const removed = removeTomlMcpServer(raw, serverKey);
        if (!removed.changed) {
          results.push({ id: target.id, configPath: target.configPath, status: "unchanged", changed: false });
          continue;
        }
        if (!dryRun) writeFileAtomically(target.configPath, removed.content, { backup: false });
        results.push({ id: target.id, configPath: target.configPath, status: dryRun ? "would_remove" : "removed", changed: true });
      } else {
        const raw = fs.readFileSync(target.configPath, "utf8");
        const doc = raw.trim() ? JSON.parse(raw) : {};
        if (!doc?.mcpServers || !(serverKey in doc.mcpServers)) {
          results.push({ id: target.id, configPath: target.configPath, status: "unchanged", changed: false });
          continue;
        }
        delete doc.mcpServers[serverKey];
        if (!dryRun) writeFileAtomically(target.configPath, `${JSON.stringify(doc, null, 2)}\n`, { backup: false });
        results.push({ id: target.id, configPath: target.configPath, status: dryRun ? "would_remove" : "removed", changed: true });
      }
    } catch (err) {
      results.push({ id: target.id, configPath: target.configPath, status: "error", changed: false, error: err?.message || String(err) });
    }
  }

  return {
    ok: results.every((r) => r.status !== "error"),
    dryRun: Boolean(dryRun),
    removedCount: results.filter((r) => r.changed).length,
    results,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    repoRoot: DEFAULT_REPO_ROOT,
    dataDir: undefined,
    homeDir: os.homedir(),
    clients: null,
    includeAll: false,
    dryRun: false,
    unregister: false,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--all") opts.includeAll = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--unregister" || a === "--remove") opts.unregister = true;
    else if (a === "--quiet") opts.quiet = true;
    else if (a === "--clients" && i + 1 < argv.length) {
      opts.clients = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--home" && i + 1 < argv.length) {
      opts.homeDir = path.resolve(argv[++i]);
    } else if (a === "--repo-root" && i + 1 < argv.length) {
      opts.repoRoot = path.resolve(argv[++i]);
    } else if (a === "--data-dir" && i + 1 < argv.length) {
      opts.dataDir = path.resolve(argv[++i]);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  const summary = opts.unregister ? unregisterMcpClients(opts) : registerMcpClients(opts);
  if (!opts.quiet) {
    console.log(JSON.stringify(summary, null, 2));
  }
  if (!summary.ok) process.exitCode = 1;
}
