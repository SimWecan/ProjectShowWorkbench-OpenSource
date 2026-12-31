/**
 * server/ledger/workspace-usage-scanner.mjs — 本机 AI 客户端工作区扫描与工程归因引擎
 *
 * 原理：
 *   直接扫描本机各 AI 客户端的真实会话目录（DeepSeek Harness / Kimi Desktop / Antigravity /
 *   Codex / Claude Code / Grok Build / Cline），通过每个会话的工作区路径（cwd、目录编码、
 *   MD5 工作区哈希、kimi.json 映射、工具调用与提示词中的工程路径）定位其所属已录入工程，
 *   将真实 Token 消耗精确归因到对应工程与工作区。
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import * as zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { computeRecordCostUsd } from "./pricing.mjs";
import { normalizeFsPath, resolveAttributionByPath } from "./usage-analyzer.mjs";

const MAX_JSONL_BYTES = 48 * 1024 * 1024;
const MAX_ZSTD_OUT_BYTES = 64 * 1024 * 1024;

function resolveZstdBinary() {
  for (const bin of ["/opt/homebrew/bin/zstd", "/usr/local/bin/zstd", "/usr/bin/zstd", "zstd"]) {
    if (bin === "zstd") return bin;
    try {
      if (fs.existsSync(bin)) return bin;
    } catch {}
  }
  return "zstd";
}

export function encodePathSlug(inputPath = "") {
  return String(inputPath || "")
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function md5Hex(text = "") {
  return crypto.createHash("md5").update(String(text || "")).digest("hex");
}

function parseTsToIso(val, fallbackMs = Date.now()) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    const ms = val < 1e12 ? Math.round(val * 1000) : val;
    return new Date(ms).toISOString();
  }
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 1e12 ? Math.round(num * 1000) : num;
      return new Date(ms).toISOString();
    }
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date(fallbackMs || Date.now()).toISOString();
}

function estimateTokensFromText(input) {
  if (!input) return 0;
  const s = typeof input === "string" ? input : JSON.stringify(input);
  if (!s) return 0;
  let cjk = 0;
  let punct = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xff00 && c <= 0xffef)) {
      cjk += 1;
    } else if (
      (c >= 33 && c <= 47) ||
      (c >= 58 && c <= 64) ||
      (c >= 91 && c <= 96) ||
      (c >= 123 && c <= 126)
    ) {
      punct += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.05 + punct * 0.62 + other * 0.34);
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (!c || typeof c !== "object") return "";
        return c.thinking || c.text || c.output || (c.input ? JSON.stringify(c.input) : "") || "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * 统一提取单条日志中的显式 usage，并归一化为 ProjectShow 账本口径：
 * - inputTokens = uncachedInput + cachedTokens（与 pricing.mjs 中 billableInput = inputTokens - cachedTokens 对齐）
 * - cachedTokens = cacheRead
 * - cacheWriteTokens = cacheWrite（单独计费，不重复计入 inputTokens）
 * - outputTokens = output
 */
function extractNormalizedUsage(obj) {
  if (!obj || typeof obj !== "object") return null;
  const u =
    obj.usage && typeof obj.usage === "object"
      ? obj.usage
      : obj.usageMetadata && typeof obj.usageMetadata === "object"
        ? obj.usageMetadata
        : obj.message?.usage && typeof obj.message.usage === "object"
          ? obj.message.usage
          : obj.message?.payload?.token_usage && typeof obj.message.payload.token_usage === "object"
            ? obj.message.payload.token_usage
            : obj.data?.usage && typeof obj.data.usage === "object"
              ? obj.data.usage
              : obj;
  const model = String(obj.model || obj.message?.model || obj.data?.model || u.model || "").trim();

  // 0. Gemini / Antigravity usageMetadata (promptTokenCount 已含 cachedContentTokenCount)
  if (u.promptTokenCount != null || u.candidatesTokenCount != null) {
    const cacheRead = Math.max(0, Number(u.cachedContentTokenCount) || 0);
    const rawPrompt = Math.max(0, Number(u.promptTokenCount) || 0);
    const output = Math.max(0, Number(u.candidatesTokenCount) || 0) + Math.max(0, Number(u.thoughtsTokenCount) || 0);
    const inputTokens = Math.max(rawPrompt, cacheRead);
    if (inputTokens + output <= 0) return null;
    return {
      inputTokens,
      cachedTokens: Math.min(inputTokens, cacheRead),
      cacheWriteTokens: 0,
      outputTokens: output,
      model,
    };
  }

  // 1. Kimi wire.jsonl (usage.record camelCase & StatusUpdate.token_usage snake_case)
  if (
    u.inputOther != null ||
    u.inputCacheRead != null ||
    u.inputCacheCreation != null ||
    u.input_other != null ||
    u.input_cache_read != null ||
    u.input_cache_creation != null
  ) {
    const uncached = Math.max(0, Number(u.inputOther ?? u.input_other) || 0);
    const cacheRead = Math.max(0, Number(u.inputCacheRead ?? u.input_cache_read) || 0);
    const cacheWrite = Math.max(0, Number(u.inputCacheCreation ?? u.input_cache_creation) || 0);
    const output = Math.max(0, Number(u.output) || 0);
    if (uncached + cacheRead + cacheWrite + output <= 0) return null;
    return {
      inputTokens: uncached + cacheRead,
      cachedTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      model,
    };
  }

  // 2. DeepSeek Harness camelCase
  if (u.inputTokens != null || u.outputTokens != null || u.cacheReadTokens != null) {
    const uncached = Math.max(0, Number(u.inputTokens) || 0);
    const cacheRead = Math.max(0, Number(u.cacheReadTokens) || 0);
    const cacheWrite = Math.max(0, Number(u.cacheWriteTokens) || 0);
    const output = Math.max(0, Number(u.outputTokens) || 0);
    if (uncached + cacheRead + cacheWrite + output <= 0) return null;
    return {
      inputTokens: uncached + cacheRead,
      cachedTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      model,
    };
  }

  // 3. Anthropic / Antigravity / Codex snake_case
  if (
    u.input_tokens != null ||
    u.output_tokens != null ||
    u.cache_read_tokens != null ||
    u.cache_read_input_tokens != null
  ) {
    const cacheRead = Math.max(
      0,
      Number(u.cache_read_input_tokens ?? u.cache_read_tokens ?? u.cached_input_tokens) || 0
    );
    const cacheWrite = Math.max(
      0,
      Number(u.cache_creation_input_tokens ?? u.cache_write_input_tokens) || 0
    );
    const rawIn = Math.max(0, Number(u.input_tokens) || 0);
    const output = Math.max(0, Number(u.output_tokens) || 0);
    // Codex/OpenAI 的 input_tokens 已含 cached_input_tokens；Anthropic/Antigravity 的 input_tokens 为未缓存输入
    const inputAlreadyIncludesCache = u.cached_input_tokens != null;
    const inputTokens = inputAlreadyIncludesCache ? Math.max(rawIn, cacheRead) : rawIn + cacheRead;
    if (inputTokens + cacheWrite + output <= 0) return null;
    return {
      inputTokens,
      cachedTokens: Math.min(inputTokens, cacheRead),
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      model,
    };
  }

  // 4. OpenAI prompt_tokens / completion_tokens
  if (u.prompt_tokens != null || u.completion_tokens != null) {
    const cacheRead = Math.max(0, Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens) || 0);
    const rawPrompt = Math.max(0, Number(u.prompt_tokens) || 0);
    const output = Math.max(0, Number(u.completion_tokens) || 0);
    const inputTokens = Math.max(rawPrompt, cacheRead);
    if (inputTokens + output <= 0) return null;
    return {
      inputTokens,
      cachedTokens: Math.min(inputTokens, cacheRead),
      cacheWriteTokens: 0,
      outputTokens: output,
      model,
    };
  }

  // 5. Cline tokensIn / tokensOut / cacheReads
  if (u.tokensIn != null || u.tokensOut != null || u.cacheReads != null) {
    const uncached = Math.max(0, Number(u.tokensIn) || 0);
    const cacheRead = Math.max(0, Number(u.cacheReads) || 0);
    const cacheWrite = Math.max(0, Number(u.cacheWrites) || 0);
    const output = Math.max(0, Number(u.tokensOut) || 0);
    if (uncached + cacheRead + cacheWrite + output <= 0) return null;
    return {
      inputTokens: uncached + cacheRead,
      cachedTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      model,
    };
  }

  return null;
}

/**
 * 构建已录入工程索引，支持从 cwd、路径编码目录名、MD5 哈希（Kimi）及文本路径引用定位归属工程
 */
export function createProjectMatcher(projects = [], tasks = []) {
  const entries = [];
  const md5Map = new Map();
  const slugList = [];
  const markerList = [];

  for (const proj of projects || []) {
    if (!proj?.id || !proj?.rootPath) continue;
    const normRoot = normalizeFsPath(proj.rootPath);
    if (!normRoot) continue;
    let realRoot = normRoot;
    try {
      if (fs.existsSync(normRoot)) realRoot = normalizeFsPath(fs.realpathSync(normRoot));
    } catch {}
    const roots = normRoot === realRoot ? [normRoot] : [normRoot, realRoot];
    const attr = resolveAttributionByPath(normRoot, projects, tasks);
    entries.push({ proj, normRoot, realRoot, attr });

    for (const r of roots) {
      for (const variant of [r, `${r}/`, `${r}\\`]) {
        md5Map.set(md5Hex(variant), attr);
      }
      const slug = encodePathSlug(r);
      if (slug) slugList.push({ slug, rootLen: r.length, attr });
      const posix = r.replace(/\\/g, "/");
      const encodedUri = encodeURI(posix);
      for (const m of new Set([r, posix, encodedUri])) {
        if (m && m.length >= 4) {
          markerList.push({ marker: m, markerLower: m.toLowerCase(), rootLen: r.length, attr });
        }
      }
    }
  }

  // 同时索引所有已知任务 Worktree 的 MD5（Kimi 若直接在 worktree 中启动会话也能精确命中）
  for (const t of tasks || []) {
    const wts = [
      t?.worktreePath,
      t?.run?.worktreePath,
      ...(Array.isArray(t?.runs) ? t.runs.map((r) => r?.worktreePath) : []),
    ];
    for (const rawWt of wts) {
      const wt = normalizeFsPath(rawWt || "");
      if (!wt) continue;
      const attr = resolveAttributionByPath(wt, projects, tasks);
      if (attr.matchType === "unassigned") continue;
      for (const variant of [wt, `${wt}/`]) {
        md5Map.set(md5Hex(variant), attr);
      }
      const slug = encodePathSlug(wt);
      if (slug) slugList.push({ slug, rootLen: wt.length, attr });
    }
  }

  slugList.sort((a, b) => b.slug.length - a.slug.length || b.rootLen - a.rootLen);
  markerList.sort((a, b) => b.marker.length - a.marker.length || b.rootLen - a.rootLen);

  function matchByCwd(cwd) {
    if (!cwd || typeof cwd !== "string") return null;
    const attr = resolveAttributionByPath(cwd, projects, tasks);
    return attr.matchType !== "unassigned" ? attr : null;
  }

  function matchByMd5(hash) {
    if (!hash || typeof hash !== "string") return null;
    return md5Map.get(hash.trim().toLowerCase()) || null;
  }

  function matchByFolderSlug(folderName) {
    const norm = encodePathSlug(folderName);
    if (!norm) return null;
    for (const item of slugList) {
      if (norm === item.slug || norm.startsWith(`${item.slug}-`) || norm.endsWith(`-${item.slug}`)) {
        return item.attr;
      }
    }
    return null;
  }

  function matchByTextHints(texts = []) {
    if (!markerList.length || !texts.length) return null;
    const scoreByProj = new Map();
    const attrByProj = new Map();
    for (const rawText of texts) {
      if (!rawText || typeof rawText !== "string") continue;
      const lower = rawText.toLowerCase();
      for (const item of markerList) {
        if (!lower.includes(item.markerLower)) continue;
        // 统计出现次数（避免嵌套路径重复计分：同文本内每个工程最多累计合理权重）
        let idx = 0;
        let hits = 0;
        while ((idx = lower.indexOf(item.markerLower, idx)) !== -1 && hits < 20) {
          hits += 1;
          idx += item.markerLower.length;
        }
        const pid = item.attr.projectId;
        scoreByProj.set(pid, (scoreByProj.get(pid) || 0) + hits * item.rootLen);
        if (!attrByProj.has(pid)) attrByProj.set(pid, item.attr);
      }
    }
    let bestPid = "";
    let bestScore = 0;
    for (const [pid, score] of scoreByProj.entries()) {
      if (score > bestScore) {
        bestScore = score;
        bestPid = pid;
      }
    }
    return bestPid ? attrByProj.get(bestPid) : null;
  }

  function matchSession({ cwd = "", folderHint = "", filePaths = [], textHints = [], kimiWorkDirMap = null } = {}) {
    // 1. 直接 cwd 精确路径归因
    const direct = matchByCwd(cwd);
    if (direct) return direct;

    // 2. Kimi MD5 工作区哈希或 kimi.json 映射
    if (folderHint) {
      if (kimiWorkDirMap && kimiWorkDirMap.has(folderHint.toLowerCase())) {
        const mapped = matchByCwd(kimiWorkDirMap.get(folderHint.toLowerCase()));
        if (mapped) return mapped;
      }
      const byMd5 = matchByMd5(folderHint);
      if (byMd5) return byMd5;
    }

    // 3. 会话目录名路径编码匹配（DSH / Claude Code / Grok）
    if (folderHint) {
      const bySlug = matchByFolderSlug(folderHint);
      if (bySlug) return bySlug;
    }

    // 4. 会话中出现的工具调用/文件绝对路径多数投票
    if (filePaths && filePaths.length) {
      const counts = new Map();
      const attrs = new Map();
      for (const fp of filePaths) {
        const hit = matchByCwd(fp);
        if (!hit) continue;
        counts.set(hit.projectId, (counts.get(hit.projectId) || 0) + 1);
        if (!attrs.has(hit.projectId)) attrs.set(hit.projectId, hit);
      }
      let bestPid = "";
      let bestCnt = 0;
      for (const [pid, cnt] of counts.entries()) {
        if (cnt > bestCnt) {
          bestCnt = cnt;
          bestPid = pid;
        }
      }
      if (bestPid) return attrs.get(bestPid);
    }

    // 5. 文本/URI 中出现的已录入工程根目录路径匹配（Antigravity / Kimi / Cline）
    return matchByTextHints(textHints);
  }

  return {
    hasProjects: entries.length > 0,
    signature: entries.map((e) => `${e.proj.id}:${e.normRoot}`).sort().join("|"),
    matchByCwd,
    matchByMd5,
    matchByFolderSlug,
    matchByTextHints,
    matchSession,
  };
}

/**
 * 返回本机主流 AI 客户端的默认工作区/会话目录列表
 */
export function getDefaultAiWorkspaceRoots() {
  const home = os.homedir();
  const isWin = process.platform === "win32";
  const appSupport = isWin
    ? process.env.APPDATA || path.join(home, "AppData", "Roaming")
    : path.join(home, "Library", "Application Support");
  return [
    { client: "deepseek-harness", provider: "deepseek", dir: path.join(home, ".dsh", "sessions") },
    {
      client: "kimi-desktop",
      provider: "kimi",
      dir: path.join(appSupport, "kimi-desktop", "daimon-share", "daimon", "runtime", "kimi-code", "home", "sessions"),
    },
    { client: "kimi-desktop", provider: "kimi", dir: path.join(home, ".kimi", "sessions") },
    { client: "antigravity", provider: "gemini", dir: path.join(home, ".gemini", "antigravity", "brain") },
    { client: "codex", provider: "openai", dir: path.join(home, ".codex", "sessions") },
    { client: "claude", provider: "anthropic", dir: path.join(home, ".claude", "projects") },
    { client: "claude", provider: "anthropic", dir: path.join(home, ".config", "claude", "projects") },
    { client: "grok-desktop", provider: "xai", dir: path.join(home, ".grok", "sessions") },
    { client: "mimo-desktop", provider: "xiaomi", dir: path.join(appSupport, "mimocode") },
    { client: "mimo-desktop", provider: "xiaomi", dir: path.join(home, ".mimocode") },
    { client: "gemini-desktop", provider: "gemini", dir: path.join(home, ".gemini", "tasks") },
    {
      client: "cline",
      provider: "anthropic",
      dir: path.join(appSupport, "Code", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
    },
    {
      client: "cline",
      provider: "anthropic",
      dir: path.join(appSupport, "Cursor", "User", "globalStorage", "saoudrizwan.claude-dev", "tasks"),
    },
  ];
}

function walkFilesSafe(dir, { maxDepth = 4, filter = null } = {}, skippedPaths = null) {
  const out = [];
  if (!dir) return out;
  let rootStat;
  try {
    rootStat = fs.statSync(dir);
  } catch (err) {
    if (skippedPaths && err?.code && err.code !== "ENOENT") {
      skippedPaths.push({ path: dir, reason: err.code });
    }
    return out;
  }
  if (!rootStat.isDirectory()) return out;

  const walk = (d, depth) => {
    if (depth > maxDepth) return;
    let names;
    try {
      names = fs.readdirSync(d, { withFileTypes: true });
    } catch (err) {
      if (depth === 0 && skippedPaths) skippedPaths.push({ path: d, reason: err?.code || "UNREADABLE" });
      return;
    }
    for (const ent of names) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        let st;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        if (!filter || filter(full, ent.name, st)) {
          out.push({ filePath: full, name: ent.name, mtimeMs: st.mtimeMs, size: st.size });
        }
      }
    }
  };
  walk(dir, 0);
  return out;
}

function loadKimiWorkDirMap(sessionsDir) {
  const map = new Map();
  try {
    const kimiJson = path.join(path.dirname(sessionsDir), "kimi.json");
    if (!fs.existsSync(kimiJson)) return map;
    const data = JSON.parse(fs.readFileSync(kimiJson, "utf8"));
    const dirs = Array.isArray(data?.work_dirs) ? data.work_dirs : [];
    for (const item of dirs) {
      const p = typeof item === "string" ? item : item?.path;
      if (!p) continue;
      const norm = normalizeFsPath(p);
      if (!norm) continue;
      map.set(md5Hex(norm), norm);
      map.set(md5Hex(`${norm}/`), norm);
    }
  } catch {}
  return map;
}

function collectPossiblePathsFromObject(obj, outPaths, outTexts, limit = 60) {
  if (!obj || outPaths.length >= limit) return;
  if (typeof obj === "string") {
    if (obj.length >= 6 && (obj.includes("/") || obj.includes("\\"))) {
      if (outTexts.length < 40) outTexts.push(obj.slice(0, 2000));
      if ((obj.startsWith("/") || /^[A-Za-z]:[\\/]/.test(obj)) && !obj.includes("\n") && obj.length < 400) {
        outPaths.push(obj);
      }
    }
    return;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length && outPaths.length < limit; i += 1) {
      collectPossiblePathsFromObject(obj[i], outPaths, outTexts, limit);
    }
    return;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (outPaths.length >= limit) break;
      if (
        typeof v === "string" &&
        /^(cwd|workdir|work_dir|workingdirectory|working_directory|workspace|rootpath|projectroot|path|file_path|filepath|absolutepath|targetfile|directorypath|searchpath|dir)$/i.test(
          k
        )
      ) {
        if (v.trim()) outPaths.push(v.trim());
      } else if (v && typeof v === "object") {
        collectPossiblePathsFromObject(v, outPaths, outTexts, limit);
      } else if (typeof v === "string" && v.length >= 12 && v.length <= 4000 && (v.includes("/") || v.includes("\\"))) {
        if (outTexts.length < 40) outTexts.push(v);
      }
    }
  }
}

function parseDshSessionRecords(filePath, rootDir, matcher, zstdBin) {
  let raw = "";
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    fileMtime = st.mtimeMs;
    if (filePath.endsWith(".zstd")) {
      raw = execFileSync(zstdBin, ["-q", "-d", "-c", filePath], {
        maxBuffer: MAX_ZSTD_OUT_BYTES,
        encoding: "utf8",
        timeout: 15_000,
      });
    } else {
      if (st.size > MAX_JSONL_BYTES) return [];
      raw = fs.readFileSync(filePath, "utf8");
    }
  } catch {
    return [];
  }

  const rel = path.relative(rootDir, filePath);
  const folderHint = rel.split(path.sep)[0] || "";
  let sessionCwd = "";
  let model = "deepseek-chat";
  const filePaths = [];
  const textHints = [];
  const rawTurns = [];

  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const type = String(o.type || "");
    if (type === "request/context") {
      if (o.data?.model) model = String(o.data.model);
      const c = o.data?.cwd || o.data?.workingDirectory || o.data?.workspace || o.data?.projectRoot || "";
      if (c && !sessionCwd) sessionCwd = String(c);
      collectPossiblePathsFromObject(o.data, filePaths, textHints);
      continue;
    }
    if (type === "user/message") {
      const txt = contentToText(o.data?.message?.content);
      if (txt && textHints.length < 30) textHints.push(txt.slice(0, 2000));
      continue;
    }
    if (type !== "assistant/message" && type !== "assistant") continue;
    if (filePaths.length < 30) collectPossiblePathsFromObject(o.data?.message?.content || o.content, filePaths, textHints);
    const usage = extractNormalizedUsage(o);
    if (!usage) continue;
    const ts = parseTsToIso(o.time ?? o.timestamp, fileMtime);
    rawTurns.push({
      ts,
      model: usage.model || model,
      requestId: `dsh:${md5Hex(filePath).slice(0, 12)}:${o.id || o.data?.id || i}`,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    });
  }

  if (!rawTurns.length) return [];
  const attr = matcher.matchSession({ cwd: sessionCwd, folderHint, filePaths, textHints });
  if (!attr) return [];

  return rawTurns.map((t) => ({
    ...t,
    ...attr,
    cwd: sessionCwd || attr.worktreePath || "",
    client: "deepseek-harness",
    provider: "deepseek",
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

function parseKimiWireRecords(filePath, rootDir, matcher, kimiWorkDirMap) {
  let raw = "";
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return [];
    fileMtime = st.mtimeMs;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  const rel = path.relative(rootDir, filePath);
  const folderHint = rel.split(path.sep)[0] || "";
  let sessionCwd = "";
  let model = "kimi-k2.5";
  const filePaths = [];
  const textHints = [];
  const usageRecordTurns = [];
  const statusUpdateTurns = [];

  // 检查同目录 metadata.json（若存在）
  try {
    const metaPath = path.join(path.dirname(filePath), "metadata.json");
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      const c = meta?.cwd || meta?.work_dir || meta?.workDir || meta?.workspace || "";
      if (c) sessionCwd = String(c);
      collectPossiblePathsFromObject(meta, filePaths, textHints);
    }
  } catch {}

  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.model) model = String(o.model);
    if (!sessionCwd && (o.cwd || o.work_dir || o.workDir || o.workspace)) {
      sessionCwd = String(o.cwd || o.work_dir || o.workDir || o.workspace);
    }
    if (o.type === "usage.record") {
      const usage = extractNormalizedUsage(o);
      if (!usage) continue;
      const ts = parseTsToIso(o.time ?? o.timestamp, fileMtime);
      usageRecordTurns.push({
        ts,
        model: usage.model || model,
        requestId: `kimi:${md5Hex(filePath).slice(0, 12)}:${o.id || i}`,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      });
      continue;
    }
    if (o.message?.type === "StatusUpdate" && o.message?.payload?.token_usage) {
      const usage = extractNormalizedUsage(o);
      if (!usage) continue;
      const ts = parseTsToIso(o.time ?? o.timestamp, fileMtime);
      statusUpdateTurns.push({
        ts,
        model: usage.model || model,
        requestId: `kimi-su:${md5Hex(filePath).slice(0, 12)}:${o.id || i}`,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      });
      continue;
    }
    if (filePaths.length < 40) {
      if (o.type === "context.append_loop_event" && o.event?.type === "tool.call") {
        collectPossiblePathsFromObject(o.event.arguments || o.event.input, filePaths, textHints);
      } else if (o.type === "agent.message.appended" || o.type === "context.append_message") {
        const msg = o.message?.message || o.message;
        const txt = contentToText(msg?.content);
        if (txt && textHints.length < 30) textHints.push(txt.slice(0, 2000));
      }
    }
  }

  // 与 Thinking Desktop 对齐：优先使用 usage.record，仅当不存在 usage.record 时回退 StatusUpdate，避免同文件双倍计数
  const rawTurns = usageRecordTurns.length > 0 ? usageRecordTurns : statusUpdateTurns;

  // 回退：若 wire.jsonl 未记录 usage.record / StatusUpdate，则尝试同目录 conversation-context-usage.json
  if (!rawTurns.length) {
    try {
      const cuPath = path.join(path.dirname(filePath), "conversation-context-usage.json");
      if (fs.existsSync(cuPath)) {
        const cu = JSON.parse(fs.readFileSync(cuPath, "utf8"));
        const usage = extractNormalizedUsage(cu);
        if (usage) {
          const cuStat = fs.statSync(cuPath);
          rawTurns.push({
            ts: parseTsToIso(cu.updated_at ?? cu.timestamp ?? cuStat.mtimeMs, fileMtime),
            model: usage.model || model,
            requestId: `kimi-cu:${md5Hex(cuPath).slice(0, 12)}`,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedTokens: usage.cachedTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
          });
        }
      }
    } catch {}
  }

  if (!rawTurns.length) return [];
  const attr = matcher.matchSession({
    cwd: sessionCwd,
    folderHint,
    filePaths,
    textHints,
    kimiWorkDirMap,
  });
  if (!attr) return [];

  return rawTurns.map((t) => ({
    ...t,
    ...attr,
    cwd: sessionCwd || attr.worktreePath || "",
    client: "kimi-desktop",
    provider: "kimi",
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

function parseAntigravityRecords(filePath, matcher) {
  let raw = "";
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return [];
    fileMtime = st.mtimeMs;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  let sessionCwd = "";
  const filePaths = [];
  const textHints = [];
  const plannerTurns = [];
  const fallbackTurns = [];

  // 检查会话根目录 metadata.json / task.md 以辅助定位工作区
  try {
    const convDir = filePath.includes(".system_generated")
      ? path.dirname(path.dirname(path.dirname(filePath)))
      : path.dirname(filePath);
    for (const metaFile of ["metadata.json", "workspace.json"]) {
      const p = path.join(convDir, metaFile);
      if (fs.existsSync(p)) {
        const meta = JSON.parse(fs.readFileSync(p, "utf8"));
        collectPossiblePathsFromObject(meta, filePaths, textHints);
      }
    }
  } catch {}

  const lines = raw.split("\n");
  let priorCtx = 3500;
  let pendingDelta = 0;
  let seenTurns = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const type = String(o.type || "").toUpperCase();
    if (!sessionCwd && (o.cwd || o.workspace || o.working_dir)) {
      sessionCwd = String(o.cwd || o.workspace || o.working_dir);
    }
    if (typeof o.file === "string" && textHints.length < 40) {
      textHints.push(o.file.slice(0, 2000));
    }
    if (type === "USER_INPUT" || type === "SYSTEM_MESSAGE" || type === "GENERIC") {
      const content = typeof o.content === "string" ? o.content : contentToText(o.content);
      if (content) {
        pendingDelta += estimateTokensFromText(content);
        if (textHints.length < 40) textHints.push(content.slice(0, 3000));
      }
      continue;
    }
    const isPlanner = type === "PLANNER_RESPONSE";
    const hasExplicitUsage = Boolean(o.usage || o.usageMetadata);
    if (!isPlanner && !hasExplicitUsage) continue;
    if (filePaths.length < 40) {
      collectPossiblePathsFromObject(o.tool_calls || o, filePaths, textHints);
    }
    const ts = parseTsToIso(o.created_at ?? o.timestamp, fileMtime);
    const usage = extractNormalizedUsage(o);
    const targetList = isPlanner ? plannerTurns : fallbackTurns;
    if (usage) {
      if (isPlanner) {
        const ctx = usage.inputTokens + usage.outputTokens;
        if (ctx > 0) priorCtx = Math.min(260_000, ctx);
        pendingDelta = 0;
        seenTurns += 1;
      }
      targetList.push({
        ts,
        model: usage.model || String(o.model || "gemini-antigravity"),
        requestId: `ag:${md5Hex(filePath).slice(0, 12)}:${o.id || i}`,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      });
    } else if (isPlanner) {
      const outTxt = [o.thinking || "", o.content || "", o.tool_calls ? JSON.stringify(o.tool_calls) : ""].join("\n");
      const outTok = Math.max(1, estimateTokensFromText(outTxt));
      const cacheRatio = seenTurns === 0 ? 0 : 0.8;
      const cacheRead = Math.round(priorCtx * cacheRatio);
      const fresh = Math.max(0, priorCtx - cacheRead) + Math.max(64, pendingDelta);
      priorCtx = Math.min(260_000, priorCtx + pendingDelta + outTok);
      pendingDelta = 0;
      seenTurns += 1;
      plannerTurns.push({
        ts,
        model: String(o.model || "gemini-antigravity"),
        requestId: `ag:${md5Hex(filePath).slice(0, 12)}:${o.id || i}`,
        inputTokens: fresh + cacheRead,
        outputTokens: outTok,
        cachedTokens: cacheRead,
        cacheWriteTokens: 0,
      });
    }
  }

  // 与 Thinking Desktop 对齐：优先仅统计 PLANNER_RESPONSE，避免非 planner 事件回显 usage 导致重复计数
  const rawTurns = plannerTurns.length > 0 ? plannerTurns : fallbackTurns;
  if (!rawTurns.length) return [];
  const attr = matcher.matchSession({ cwd: sessionCwd, filePaths, textHints });
  if (!attr) return [];

  return rawTurns.map((t) => ({
    ...t,
    ...attr,
    cwd: sessionCwd || attr.worktreePath || "",
    client: "antigravity",
    provider: "gemini",
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

function parseCodexRecords(filePath, matcher, zstdBin) {
  let raw = "";
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return [];
    fileMtime = st.mtimeMs;
    if (/\.zstd?$/.test(filePath)) {
      raw = typeof zlib.zstdDecompressSync === "function"
        ? zlib.zstdDecompressSync(fs.readFileSync(filePath), { maxOutputLength: MAX_ZSTD_OUT_BYTES }).toString("utf8")
        : execFileSync(zstdBin, ["-q", "-d", "-c", "--", filePath], {
            maxBuffer: MAX_ZSTD_OUT_BYTES, encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "ignore"],
          });
    } else {
      raw = fs.readFileSync(filePath, "utf8");
    }
  } catch {
    return [];
  }

  let sessionCwd = "";
  let model = "codex-mini-latest";
  const seenTotals = new Set();
  const filePaths = [];
  const textHints = [];
  const rawTurns = [];

  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === "session_meta" || o.type === "turn_context") {
      if (o.payload?.model) model = String(o.payload.model);
      if (o.payload?.cwd && !sessionCwd) sessionCwd = String(o.payload.cwd);
      continue;
    }
    if (o.type === "event_msg" && o.payload?.type === "token_count" && o.payload?.info?.last_token_usage) {
      const info = o.payload.info;
      const tot = info.total_token_usage;
      const key = tot?.total_tokens != null || tot?.input_tokens != null ? `${tot.total_tokens}:${tot.input_tokens}:${tot.output_tokens}` : "";
      if (key && seenTotals.has(key)) continue;
      if (key) seenTotals.add(key);
      const usage = extractNormalizedUsage(info.last_token_usage);
      if (!usage) continue;
      const ts = parseTsToIso(o.timestamp ?? o.time, fileMtime);
      rawTurns.push({
        ts,
        model: usage.model || model,
        requestId: `codex:${md5Hex(filePath.replace(/\.zstd?$/, "")).slice(0, 12)}:${key || i}`,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      });
    }
  }

  if (!rawTurns.length) return [];
  const attr = matcher.matchSession({ cwd: sessionCwd, filePaths, textHints });
  if (!attr) return [];

  return rawTurns.map((t) => ({
    ...t,
    ...attr,
    cwd: sessionCwd || attr.worktreePath || "",
    client: "codex",
    provider: "openai",
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

function parseClaudeCodeRecords(filePath, rootDir, matcher) {
  let raw = "";
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return [];
    fileMtime = st.mtimeMs;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  const rel = path.relative(rootDir, filePath);
  const folderHint = rel.split(path.sep)[0] || "";
  let sessionCwd = "";
  const exactByReq = new Map();
  const unkeyed = [];

  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.cwd && !sessionCwd) sessionCwd = String(o.cwd);
    if (o.type !== "assistant") continue;
    const usage = extractNormalizedUsage(o);
    if (!usage) continue;
    const ts = parseTsToIso(o.timestamp ?? o.time, fileMtime);
    const rec = {
      ts,
      cwd: o.cwd || sessionCwd || "",
      model: usage.model || String(o.message?.model || "claude-sonnet-4"),
      requestId: o.requestId ? String(o.requestId) : `claude:${md5Hex(filePath).slice(0, 12)}:${i}`,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    };
    if (o.requestId) {
      const prev = exactByReq.get(rec.requestId);
      const tot = rec.inputTokens + rec.cacheWriteTokens + rec.outputTokens;
      const prevTot = prev ? prev.inputTokens + prev.cacheWriteTokens + prev.outputTokens : -1;
      if (tot >= prevTot) exactByReq.set(rec.requestId, rec);
    } else {
      unkeyed.push(rec);
    }
  }

  const all = [...exactByReq.values(), ...unkeyed];
  if (!all.length) return [];
  const attr = matcher.matchSession({ cwd: sessionCwd, folderHint });
  if (!attr) return [];

  return all.map((t) => ({
    ...t,
    ...attr,
    cwd: t.cwd || sessionCwd || attr.worktreePath || "",
    client: "claude",
    provider: "anthropic",
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

function parseGrokRecords(filePath, rootDir, matcher) {
  let raw = "";
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return [];
    fileMtime = st.mtimeMs;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  const rel = path.relative(rootDir, filePath);
  const folderHint = rel.split(path.sep)[0] || "";
  let model = "grok-build";
  let sessionCwd = "";
  try {
    const sumPath = path.join(path.dirname(filePath), "summary.json");
    if (fs.existsSync(sumPath)) {
      const meta = JSON.parse(fs.readFileSync(sumPath, "utf8"));
      if (meta?.current_model_id) model = String(meta.current_model_id);
      if (meta?.cwd || meta?.workspace) sessionCwd = String(meta.cwd || meta.workspace);
    }
  } catch {}

  const rawTurns = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.model || o.model_fingerprint) model = String(o.model || o.model_fingerprint);
    if (String(o.type || "").toLowerCase() !== "assistant") continue;
    const usage = extractNormalizedUsage(o);
    if (!usage) continue;
    const ts = parseTsToIso(o.timestamp ?? o.created_at ?? o.time, fileMtime);
    rawTurns.push({
      ts,
      model: usage.model || model,
      requestId: `grok:${md5Hex(filePath).slice(0, 12)}:${o.id || i}`,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    });
  }

  if (!rawTurns.length) return [];
  const attr = matcher.matchSession({ cwd: sessionCwd, folderHint });
  if (!attr) return [];

  return rawTurns.map((t) => ({
    ...t,
    ...attr,
    cwd: sessionCwd || attr.worktreePath || "",
    client: "grok-desktop",
    provider: "xai",
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

function parseClineRecords(filePath, matcher) {
  let arr;
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return [];
    fileMtime = st.mtimeMs;
    arr = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];

  const textHints = [];
  const rawTurns = [];
  for (let i = 0; i < arr.length; i += 1) {
    const msg = arr[i];
    if (!msg || typeof msg !== "object") continue;
    const text = typeof msg.text === "string" ? msg.text : "";
    if (text && textHints.length < 40) textHints.push(text.slice(0, 2000));
    if (msg.type === "say" && msg.say === "api_req_started" && text.startsWith("{")) {
      try {
        const info = JSON.parse(text);
        const usage = extractNormalizedUsage(info);
        if (!usage) continue;
        rawTurns.push({
          ts: parseTsToIso(msg.ts, fileMtime),
          model: usage.model || "cline",
          requestId: `cline:${md5Hex(filePath).slice(0, 12)}:${i}`,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cachedTokens: usage.cachedTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
        });
      } catch {}
    }
  }

  if (!rawTurns.length) return [];
  const attr = matcher.matchSession({ textHints });
  if (!attr) return [];

  return rawTurns.map((t) => ({
    ...t,
    ...attr,
    cwd: attr.worktreePath || "",
    client: "cline",
    provider: "anthropic",
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

function parseMimoOrGeminiTaskRecords(filePath, matcher, client, provider, defaultModel) {
  let raw = "";
  let fileMtime = Date.now();
  try {
    const st = fs.statSync(filePath);
    if (st.size > MAX_JSONL_BYTES) return [];
    fileMtime = st.mtimeMs;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  let sessionCwd = "";
  const filePaths = [];
  const textHints = [];
  const rawTurns = [];
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!sessionCwd && (o.cwd || o.workspace || o.workingDirectory)) {
      sessionCwd = String(o.cwd || o.workspace || o.workingDirectory);
    }
    if (filePaths.length < 30) collectPossiblePathsFromObject(o, filePaths, textHints);
    const usage = extractNormalizedUsage(o);
    if (!usage) continue;
    rawTurns.push({
      ts: parseTsToIso(o.timestamp ?? o.ts ?? o.time, fileMtime),
      model: usage.model || defaultModel,
      requestId: `${client}:${md5Hex(filePath).slice(0, 12)}:${o.id || i}`,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    });
  }

  if (!rawTurns.length) return [];
  const attr = matcher.matchSession({ cwd: sessionCwd, filePaths, textHints });
  if (!attr) return [];

  return rawTurns.map((t) => ({
    ...t,
    ...attr,
    cwd: sessionCwd || attr.worktreePath || "",
    client,
    provider,
    isSecretary: false,
    source: "workspace-ai-log",
    channel: "workspace-ai",
    logFile: filePath,
    totalTokens: t.inputTokens + t.cacheWriteTokens + t.outputTokens,
  }));
}

/**
 * 创建带文件级缓存的 AI 工作区扫描器
 */
export function createWorkspaceAiScanner({ zstdBin = resolveZstdBinary() } = {}) {
  const fileCache = new Map(); // filePath -> { mtimeMs, size, projSig, records }

  function scan({ roots = null, projects = [], tasks = [], customPricing = {}, force = false } = {}) {
    const matcher = createProjectMatcher(projects, tasks);
    if (!matcher.hasProjects) {
      return { filesScanned: 0, records: [], skippedPaths: [], matchedSessions: 0 };
    }
    const targetRoots = Array.isArray(roots) ? roots : getDefaultAiWorkspaceRoots();
    const skippedPaths = [];
    const records = [];
    const seenRealFiles = new Set();
    let filesScanned = 0;
    let matchedSessions = 0;

    const dedupeFiles = (files) => {
      const unique = [];
      for (const f of files) {
        let real = f.filePath;
        try {
          real = fs.realpathSync(f.filePath);
        } catch {}
        if (seenRealFiles.has(real)) continue;
        seenRealFiles.add(real);
        unique.push(f);
      }
      return unique;
    };

    const getCachedOrParse = (filePath, mtimeMs, size, parseFn) => {
      const hit = fileCache.get(filePath);
      if (!force && hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.projSig === matcher.signature) {
        return hit.records;
      }
      const parsed = parseFn();
      if (fileCache.size > 2000) fileCache.clear();
      fileCache.set(filePath, { mtimeMs, size, projSig: matcher.signature, records: parsed });
      return parsed;
    };

    for (const rootSpec of targetRoots) {
      if (!rootSpec?.dir) continue;
      const client = String(rootSpec.client || "").toLowerCase();
      const dir = rootSpec.dir;

      if (client === "deepseek-harness") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 4, filter: (_fp, name) => name.endsWith(".jsonl.zstd") || name.endsWith(".jsonl") },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () =>
            parseDshSessionRecords(f.filePath, dir, matcher, zstdBin)
          );
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "kimi-desktop") {
        const kimiWorkDirMap = loadKimiWorkDirMap(dir);
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 4, filter: (_fp, name) => name === "wire.jsonl" },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () =>
            parseKimiWireRecords(f.filePath, dir, matcher, kimiWorkDirMap)
          );
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "antigravity") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 4, filter: (_fp, name) => name === "transcript.jsonl" },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () =>
            parseAntigravityRecords(f.filePath, matcher)
          );
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "codex") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 5, filter: (_fp, name) => /\.jsonl(?:\.zstd?)?$/.test(name) },
            skippedPaths
          )
        );
        const sessions = new Map();
        for (const f of files) {
          const key = f.filePath.replace(/\.zstd?$/, "");
          if (key === f.filePath || !sessions.has(key)) sessions.set(key, f);
        }
        for (const f of sessions.values()) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () => parseCodexRecords(f.filePath, matcher, zstdBin));
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "claude") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 5, filter: (_fp, name) => name.endsWith(".jsonl") },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () =>
            parseClaudeCodeRecords(f.filePath, dir, matcher)
          );
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "grok-desktop") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 4, filter: (_fp, name) => name === "chat_history.jsonl" },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () =>
            parseGrokRecords(f.filePath, dir, matcher)
          );
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "mimo-desktop") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 4, filter: (_fp, name) => name.endsWith(".jsonl") },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () =>
            parseMimoOrGeminiTaskRecords(f.filePath, matcher, "mimo-desktop", "xiaomi", "mimo-v2.6")
          );
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "gemini-desktop") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 3, filter: (_fp, name) => name.endsWith(".jsonl") || name.endsWith(".json") },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () =>
            parseMimoOrGeminiTaskRecords(f.filePath, matcher, "gemini-desktop", "gemini", "gemini-chat")
          );
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      } else if (client === "cline") {
        const files = dedupeFiles(
          walkFilesSafe(
            dir,
            { maxDepth: 3, filter: (_fp, name) => name === "ui_messages.json" },
            skippedPaths
          )
        );
        for (const f of files) {
          filesScanned += 1;
          const recs = getCachedOrParse(f.filePath, f.mtimeMs, f.size, () => parseClineRecords(f.filePath, matcher));
          if (recs.length) matchedSessions += 1;
          for (const r of recs) {
            records.push({ ...r, costUsd: computeRecordCostUsd(r, r.model, { customPricing }) });
          }
        }
      }
    }

    return { filesScanned, records, skippedPaths, matchedSessions };
  }

  return { scan };
}
