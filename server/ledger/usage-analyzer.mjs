/**
 * server/ledger/usage-analyzer.mjs — 多工作区/工程/Worktree 归因引擎、本地 CLI 日志两阶段解析器与双源融合去重分析器
 */

import fs from "node:fs";
import path from "node:path";
import { computeRecordCostUsd, convertUsdToCurrency, getCurrencySymbol, normalizeCurrency, normalizeExchangeRates } from "./pricing.mjs";

const CLIENT_LABELS = {
  "secretary-api": "秘书 Agent (API)",
  "secretary-local": "秘书 Agent (本地)",
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  deepseek: "DeepSeek API",
  kimi: "Kimi API",
  openai: "ChatGPT / OpenAI",
  "deepseek-harness": "DeepSeek Harness",
  "kimi-desktop": "Kimi Desktop",
  "gemini-desktop": "Gemini Desktop",
  antigravity: "Antigravity",
  "chatgpt-desktop": "ChatGPT Desktop",
  "grok-desktop": "Grok Build",
  "mimo-desktop": "MiMo Desktop",
  cline: "Cline / Roo",
  custom: "自定义 API",
  cli: "本地 CLI",
  gui: "桌面 GUI",
  api: "主力 API",
};

export function toLocalDayKey(input = new Date()) {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return toLocalDayKey(new Date());
    const y = input.getFullYear();
    const m = String(input.getMonth() + 1).padStart(2, "0");
    const d = String(input.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  const s = String(input || "").trim();
  if (!s) return toLocalDayKey(new Date());
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // 带显式本地偏移（如 +08:00）的日期直接取日期段；纯 UTC Z 时间转为本机日历日
  if (/^\d{4}-\d{2}-\d{2}T.*[+-]\d{2}:\d{2}$/.test(s)) return s.slice(0, 10);
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return toLocalDayKey(parsed);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return toLocalDayKey(new Date());
}

export function normalizeFsPath(inputPath) {
  if (!inputPath || typeof inputPath !== "string") return "";
  const trimmed = inputPath.trim();
  if (!trimmed) return "";
  try {
    return path.resolve(trimmed).replace(/[\\/]+$/, "");
  } catch {
    return trimmed.replace(/[\\/]+$/, "");
  }
}

export function slugifyWorkspaceId(name) {
  const cleaned = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned ? `ws-${cleaned}` : "ws-default";
}

export function deriveWorkspaceMeta(project = {}) {
  const rootPath = normalizeFsPath(project.rootPath || "");
  const fallbackName = rootPath ? path.basename(path.dirname(rootPath)) || "默认工作区" : "默认工作区";
  const workspaceName = String(project.workspaceName || "").trim() || fallbackName;
  const workspaceId = String(project.workspaceId || "").trim() || slugifyWorkspaceId(workspaceName);
  return { workspaceId, workspaceName };
}

function isPathPrefix(basePath, targetPath) {
  if (!basePath || !targetPath) return false;
  if (targetPath === basePath) return true;
  const sep = basePath.endsWith(path.sep) ? "" : path.sep;
  return targetPath.startsWith(`${basePath}${sep}`);
}

/**
 * 基于 cwd 最长路径前缀匹配，自动归因到 工作区 → 工程 → Worktree（含 taskId）
 */
export function resolveAttributionByPath(cwd, projects = [], tasks = []) {
  const normCwd = normalizeFsPath(cwd);
  if (!normCwd) {
    return {
      workspaceId: "ws-unassigned",
      workspaceName: "未归属工作区",
      projectId: "unassigned",
      projectName: "未归属工程",
      worktreePath: "",
      isWorktree: false,
      taskId: "",
      matchType: "unassigned",
    };
  }

  const projectMap = new Map();
  for (const p of projects || []) {
    if (p?.id) projectMap.set(p.id, p);
  }

  // 1. 优先匹配任务级 Worktree（最长路径优先，兼容 task.worktreePath / task.run / task.runs[]）
  let bestTask = null;
  let bestTaskWt = "";
  let bestTaskLen = -1;
  for (const t of tasks || []) {
    const candidates = [
      t?.worktreePath,
      t?.run?.worktreePath,
      ...(Array.isArray(t?.runs) ? t.runs.map((r) => r?.worktreePath) : []),
    ];
    for (const rawWt of candidates) {
      const wt = normalizeFsPath(rawWt || "");
      if (!wt) continue;
      if (isPathPrefix(wt, normCwd) && wt.length > bestTaskLen) {
        bestTask = t;
        bestTaskWt = wt;
        bestTaskLen = wt.length;
      }
    }
  }
  if (bestTask) {
    const proj = projectMap.get(bestTask.projectId) || null;
    const ws = proj ? deriveWorkspaceMeta(proj) : { workspaceId: "ws-unassigned", workspaceName: "未归属工作区" };
    return {
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      projectId: proj?.id || bestTask.projectId || "unassigned",
      projectName: proj?.name || bestTask.projectId || "未归属工程",
      worktreePath: bestTaskWt,
      isWorktree: true,
      taskId: bestTask.id || "",
      matchType: "worktree",
    };
  }

  // 2. 匹配工程根目录（最长路径前缀优先，兼容主仓库嵌套或子目录）
  let bestProject = null;
  let bestProjLen = -1;
  for (const p of projects || []) {
    const root = normalizeFsPath(p?.rootPath || "");
    if (!root) continue;
    if (isPathPrefix(root, normCwd) && root.length > bestProjLen) {
      bestProject = p;
      bestProjLen = root.length;
    }
  }

  if (bestProject) {
    const ws = deriveWorkspaceMeta(bestProject);
    const root = normalizeFsPath(bestProject.rootPath);
    const rel = path.relative(root, normCwd);
    let worktreePath = "";
    let isWorktree = false;
    // 识别 .td-worktrees/<slug> 或 .worktrees/<slug>
    const parts = rel ? rel.split(path.sep) : [];
    if (parts.length >= 2 && (parts[0] === ".td-worktrees" || parts[0] === ".worktrees")) {
      worktreePath = path.join(root, parts[0], parts[1]);
      isWorktree = true;
    }
    return {
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      projectId: bestProject.id,
      projectName: bestProject.name || bestProject.id,
      worktreePath,
      isWorktree,
      taskId: "",
      matchType: isWorktree ? "worktree-dir" : "project-root",
    };
  }

  return {
    workspaceId: "ws-unassigned",
    workspaceName: "未归属工作区",
    projectId: "unassigned",
    projectName: "未归属工程",
    worktreePath: "",
    isWorktree: false,
    taskId: "",
    matchType: "unassigned",
  };
}

export function inferClientFromEntry(entry = {}) {
  const raw = String(entry.client || "").trim().toLowerCase();
  if (raw) return raw;
  const source = String(entry.source || "").toLowerCase();
  if (source === "secretary" || entry.isSecretary) {
    return entry.isLocalZeroCost ? "secretary-local" : "secretary-api";
  }
  const provider = String(entry.provider || "").toLowerCase();
  const model = String(entry.model || "").toLowerCase();
  if (provider.includes("claude") || model.startsWith("claude")) return "claude";
  if (provider.includes("codex") || model.startsWith("codex")) return "codex";
  if (provider.includes("gemini") || model.startsWith("gemini")) return "gemini";
  if (provider.includes("deepseek") || model.startsWith("deepseek")) return "deepseek";
  if (provider.includes("kimi") || provider.includes("moonshot") || model.startsWith("kimi") || model.startsWith("moonshot")) return "kimi";
  if (provider.includes("openai") || provider.includes("chatgpt") || model.startsWith("gpt") || /^o\d/.test(model)) return "openai";
  const channel = String(entry.channel || "").toLowerCase();
  if (channel === "cli" || channel === "gui") return channel;
  return provider || "api";
}

export function getClientLabel(client) {
  const key = String(client || "").toLowerCase();
  return CLIENT_LABELS[key] || client || "未知客户端";
}

// Local inference diagnostics do not participate in API token, cost or call totals.
export function isRuntimeRecord(row) {
  return inferClientFromEntry(row) === "secretary-local";
}

export function summarizeRuntime(rows) {
  const stats = { calls: 0, latencyMs: 0, peakRssBytes: null, costUsd: 0 };
  for (const row of rows) {
    stats.calls++;
    stats.latencyMs += Number(row.latencyMs) || 0;
    if (row.peakRssBytes > 0) stats.peakRssBytes = Math.max(stats.peakRssBytes || 0, row.peakRssBytes);
  }
  return stats;
}

export function isSecretaryRecord(entry = {}) {
  const client = inferClientFromEntry(entry);
  return Boolean(entry.isSecretary) || client === "secretary-api" || client === "secretary-local" || entry.source === "secretary";
}

function extractUsageFromJsonLine(obj, defaultClient = "cli") {
  if (!obj || typeof obj !== "object") return null;

  // 格式 1：Claude Code / OpenAI JSONL ({ message: { model, usage: { input_tokens, output_tokens, ... } }, cwd, requestId, timestamp })
  const msgUsage = obj.message?.usage || obj.usage;
  if (msgUsage && (msgUsage.input_tokens !== undefined || msgUsage.output_tokens !== undefined || msgUsage.prompt_tokens !== undefined)) {
    const rawInput = Math.max(0, Number(msgUsage.input_tokens ?? msgUsage.prompt_tokens) || 0);
    const outputTokens = Math.max(0, Number(msgUsage.output_tokens ?? msgUsage.completion_tokens) || 0);
    const cachedTokens = Math.max(0, Number(msgUsage.cache_read_input_tokens ?? msgUsage.cached_input_tokens ?? msgUsage.prompt_tokens_details?.cached_tokens) || 0);
    const cacheWriteTokens = Math.max(0, Number(msgUsage.cache_creation_input_tokens) || 0);
    if (rawInput === 0 && outputTokens === 0 && cachedTokens === 0 && cacheWriteTokens === 0) return null;
    // Anthropic 协议中 input_tokens 仅含未缓存输入，需归一化为 inputTokens = rawInput + cachedTokens（使 billableInput = rawInput）
    const isAnthropicSchema = msgUsage.cache_read_input_tokens !== undefined || msgUsage.cache_creation_input_tokens !== undefined;
    const inputTokens = isAnthropicSchema ? rawInput + cachedTokens : rawInput;
    const model = String(obj.message?.model || obj.model || "unknown").trim();
    return {
      ts: obj.timestamp || obj.ts || new Date().toISOString(),
      cwd: obj.cwd || obj.workingDirectory || "",
      model,
      client: obj.client || defaultClient,
      requestId: String(obj.requestId || obj.request_id || obj.uuid || obj.id || "").trim(),
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens,
    };
  }

  // 格式 2：Gemini CLI JSONL ({ usageMetadata: { promptTokenCount, candidatesTokenCount, cachedContentTokenCount } })
  const gm = obj.usageMetadata;
  if (gm && (gm.promptTokenCount !== undefined || gm.candidatesTokenCount !== undefined)) {
    const inputTokens = Math.max(0, Number(gm.promptTokenCount) || 0);
    const outputTokens = Math.max(0, Number(gm.candidatesTokenCount) || 0);
    const cachedTokens = Math.max(0, Number(gm.cachedContentTokenCount) || 0);
    if (inputTokens === 0 && outputTokens === 0) return null;
    return {
      ts: obj.timestamp || obj.ts || new Date().toISOString(),
      cwd: obj.cwd || "",
      model: String(obj.model || "gemini-2.5-flash").trim(),
      client: obj.client || "gemini",
      requestId: String(obj.requestId || obj.id || "").trim(),
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens: 0,
    };
  }

  // 格式 3：通用规范 JSONL ({ inputTokens, outputTokens, cwd, model, client })
  if (obj.inputTokens !== undefined || obj.outputTokens !== undefined) {
    const inputTokens = Math.max(0, Number(obj.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(obj.outputTokens) || 0);
    const cachedTokens = Math.max(0, Number(obj.cachedTokens) || 0);
    if (inputTokens === 0 && outputTokens === 0) return null;
    return {
      ts: obj.ts || obj.timestamp || new Date().toISOString(),
      cwd: obj.cwd || "",
      model: String(obj.model || "unknown").trim(),
      client: obj.client || defaultClient,
      requestId: String(obj.requestId || obj.id || "").trim(),
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens: Math.max(0, Number(obj.cacheWriteTokens) || 0),
    };
  }

  return null;
}

const THINKING_DESKTOP_SOURCE_CLIENTS = {
  "deepseek-harness": { client: "deepseek-harness", provider: "deepseek", defaultModel: "deepseek-flash" },
  "kimi-desktop": { client: "kimi-desktop", provider: "kimi", defaultModel: "k3d1-agent" },
  "gemini-desktop": { client: "gemini-desktop", provider: "gemini", defaultModel: "gemini-chat" },
  antigravity: { client: "antigravity", provider: "gemini", defaultModel: "gemini-antigravity" },
  "chatgpt-desktop": { client: "chatgpt-desktop", provider: "openai", defaultModel: "gpt-5.4" },
  codex: { client: "codex", provider: "openai", defaultModel: "codex-mini-latest" },
  claude: { client: "claude", provider: "anthropic", defaultModel: "claude-sonnet-4" },
  anthropic: { client: "claude", provider: "anthropic", defaultModel: "claude-sonnet-4" },
  "grok-desktop": { client: "grok-desktop", provider: "xai", defaultModel: "grok-build" },
  "mimo-desktop": { client: "mimo-desktop", provider: "xiaomi", defaultModel: "mimo-v2.6" },
};

function normalizeChannelClient(client) {
  const c = String(client || "").trim().toLowerCase();
  if (c === "anthropic") return "claude";
  return c;
}

/**
 * 解析 Thinking Desktop 每日 stats-YYYY-MM-DD.json 中的 usage 记录。
 * Thinking Desktop 已完成本机各 AI 客户端（DeepSeek Harness / Kimi / Gemini / Antigravity /
 * Codex 等）日志的分析。仅导入实际提供的用量，进程活动不换算为 Token。
 */
function parseThinkingDesktopStatsFile(filePath) {
  let obj = null;
  try {
    obj = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  const date = String(obj?.date || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
  const usage = obj?.usage && typeof obj.usage === "object" ? obj.usage : {};
  const hasAntigravity = Boolean(
    usage.antigravity &&
      typeof usage.antigravity === "object" &&
      (Number(usage.antigravity.input) || 0) +
        (Number(usage.antigravity.cacheRead) || 0) +
        (Number(usage.antigravity.output) || 0) >
        0
  );
  const records = [];
  for (const [source, u] of Object.entries(usage)) {
    if (!u || typeof u !== "object") continue;
    // 与 Thinking Desktop 对齐：antigravity 存在时跳过历史遗留的 gemini-desktop(model=gemini-antigravity) 条目，避免重复计数
    if (
      hasAntigravity &&
      source === "gemini-desktop" &&
      String(u.model || "").trim().toLowerCase() === "gemini-antigravity"
    ) {
      continue;
    }
    const input = Math.max(0, Number(u.input) || 0);
    const cacheRead = Math.max(0, Number(u.cacheRead) || 0);
    const output = Math.max(0, Number(u.output) || 0);
    if (input + cacheRead + output <= 0) continue;
    const meta = THINKING_DESKTOP_SOURCE_CLIENTS[source] || {
      client: normalizeChannelClient(source) || "thinking-desktop",
      provider: "custom",
      defaultModel: source || "unknown",
    };
    const model = String(u.model || meta.defaultModel || source || "unknown").trim() || "unknown";
    records.push({
      ts: `${date}T12:00:00+08:00`,
      cwd: "",
      model,
      client: meta.client,
      provider: meta.provider,
      isSecretary: false,
      isReference: true,
      requestId: `thinking-desktop-${date}-${source}-${model}`,
      // 账本以 inputTokens 含缓存、cachedTokens 为其子集计价；Thinking Desktop 的 input 与 cacheRead 分开统计
      inputTokens: input + cacheRead,
      outputTokens: output,
      cachedTokens: cacheRead,
      cacheWriteTokens: 0,
      calls: Math.max(1, Math.round(Number(u.turns) || 1)),
      totalTokens: input + cacheRead + output,
      channel: "thinking-desktop",
      phase: "thinking-desktop-daily",
      origin: "thinking-desktop-stats",
      sourceClient: source,
    });
  }
  return records;
}

// 拒绝缺字段或汇总与分项不一致的响应，避免把同步失败误作零用量覆盖上次结果。
function isUsageDay(day) {
  if (day?.future || !day?.bySource || typeof day.bySource !== "object" || Array.isArray(day.bySource)) return false;
  let sum = 0;
  for (const u of Object.values(day.bySource)) {
    if (!u || typeof u !== "object") return false;
    const parts = [u.input, u.cacheRead, u.output].map((value) => Number(value ?? 0));
    if (parts.some((n) => !Number.isSafeInteger(n) || n < 0)) return false;
    sum += parts[0] + parts[1] + parts[2];
  }
  return day.totalTokens == null || sum === Number(day.totalTokens);
}

/**
 * 提取 Thinking Desktop /stats/history 响应覆盖到的所有非未来自然日日期集合。
 */
export function extractThinkingDesktopCoveredDates(payload) {
  const covered = new Set();
  if (!payload || typeof payload !== "object") return covered;
  const collect = (day) => {
    if (!isUsageDay(day)) return;
    const date = String(day.date || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) covered.add(date);
  };
  if (Array.isArray(payload.monthDays)) for (const d of payload.monthDays) collect(d);
  if (Array.isArray(payload.days)) for (const d of payload.days) collect(d);
  if (payload.today && typeof payload.today === "object") collect(payload.today);
  return covered;
}

/**
 * 解析 Thinking Desktop 实时接口 GET /stats/history 返回的每日按通道权威账目。
 * Thinking Desktop 前端展示的真实账目来自 /stats/history（按自然日严格切分本地会话日志并按 scope=bound 过滤），
 * 而磁盘上的 stats-YYYY-MM-DD.json 可能保留跨天续聊或未绑定通道导致的实时 store 虚高值。
 */
export function parseThinkingDesktopHistoryPayload(payload) {
  if (!payload || typeof payload !== "object") return [];
  const dayMap = new Map();
  const ingestDay = (day) => {
    if (!isUsageDay(day)) return;
    const date = String(day.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    if (!day.bySource || typeof day.bySource !== "object") return;
    dayMap.set(date, day);
  };
  if (Array.isArray(payload.monthDays)) {
    for (const d of payload.monthDays) ingestDay(d);
  }
  if (Array.isArray(payload.days)) {
    for (const d of payload.days) ingestDay(d);
  }
  if (payload.today && typeof payload.today === "object") {
    ingestDay(payload.today);
  }

  const records = [];
  for (const [date, day] of [...dayMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const bySource = day.bySource || {};
    const hasAntigravity = Boolean(
      bySource.antigravity &&
        typeof bySource.antigravity === "object" &&
        (Number(bySource.antigravity.input) || 0) +
          (Number(bySource.antigravity.cacheRead) || 0) +
          (Number(bySource.antigravity.output) || 0) >
          0
    );
    for (const [source, u] of Object.entries(bySource)) {
      if (!u || typeof u !== "object") continue;
      if (
        hasAntigravity &&
        source === "gemini-desktop" &&
        String(u.model || "").trim().toLowerCase() === "gemini-antigravity"
      ) {
        continue;
      }
      const input = Math.max(0, Number(u.input) || 0);
      const cacheRead = Math.max(0, Number(u.cacheRead) || 0);
      const output = Math.max(0, Number(u.output) || 0);
      const total = input + cacheRead + output;
      if (total <= 0) continue;
      const meta = THINKING_DESKTOP_SOURCE_CLIENTS[source] || {
        client: normalizeChannelClient(source) || "thinking-desktop",
        provider: "custom",
        defaultModel: source || "unknown",
      };
      const model = String(u.model || meta.defaultModel || source || "unknown").trim() || "unknown";
      const rawCostUsd = u.estCostUsd;
      const costUsd =
        rawCostUsd !== undefined && rawCostUsd !== null && Number.isFinite(Number(rawCostUsd))
          ? Math.max(0, Number(rawCostUsd))
          : undefined;
      records.push({
        ts: `${date}T12:00:00+08:00`,
        cwd: "",
        model,
        client: meta.client,
        provider: meta.provider,
        isSecretary: false,
        isReference: true,
        requestId: `thinking-desktop-api-${date}-${source}-${model}`,
        inputTokens: input + cacheRead,
        outputTokens: output,
        cachedTokens: cacheRead,
        cacheWriteTokens: 0,
        calls: Math.max(1, Math.round(Number(u.turns) || 1)),
        totalTokens: total,
        ...(costUsd !== undefined ? { costUsd } : {}),
        channel: "thinking-desktop",
        phase: "thinking-desktop-daily",
        origin: "thinking-desktop-api",
        sourceClient: source,
      });
    }
  }
  return records;
}

/**
 * 合并 Thinking Desktop 实时接口记录与磁盘 stats-*.json 记录：
 * 只要实时接口覆盖了某一天，就以实时接口为该日唯一权威基准（完全覆盖同日磁盘文件，避免虚高与重复）；
 * 仅在磁盘中存在、实时接口窗口未覆盖的更早历史日期才回退使用磁盘记录。
 */
export function mergeThinkingDesktopReferenceRecords(apiRecords = [], diskRecords = [], apiCoveredDates = null) {
  const apiList = Array.isArray(apiRecords) ? apiRecords : [];
  const diskList = Array.isArray(diskRecords) ? diskRecords : [];
  if (apiList.length === 0 && !(apiCoveredDates && apiCoveredDates.size > 0)) {
    return diskList;
  }
  const coveredDays = new Set(apiCoveredDates ? [...apiCoveredDates] : []);
  for (const r of apiList) {
    if (r?.ts) coveredDays.add(toLocalDayKey(r.ts));
  }
  const out = [...apiList];
  for (const r of diskList) {
    if (!r?.ts) continue;
    const day = toLocalDayKey(r.ts);
    if (coveredDays.has(day)) continue;
    out.push(r);
  }
  out.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  return out;
}

/**
 * 两阶段本地 CLI 日志解析器（Stage 1: mtime+size 缓存过滤；Stage 2: 逐行 JSONL 容错解析）
 */
export function createLocalLogScanner() {
  const fileCache = new Map(); // filePath -> { mtimeMs, size, records }

  function parseFile(filePath, { clientHint = "cli", force = false } = {}) {
    if (!filePath || !fs.existsSync(filePath)) return [];
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return [];
    }
    if (!stat.isFile()) return [];

    // Stage 1: mtime + size 快速命中缓存
    const cached = fileCache.get(filePath);
    if (!force && cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.records;
    }

    // Thinking Desktop 每日用量汇总（按来源的 input/cacheRead/output 汇总）
    if (
      clientHint === "thinking-desktop" &&
      /^stats-\d{4}-\d{2}-\d{2}\.json$/i.test(path.basename(filePath))
    ) {
      const records = parseThinkingDesktopStatsFile(filePath).map((rec) => ({
        ...rec,
        source: "local-log",
        logFile: filePath,
      }));
      fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, records });
      return records;
    }

    // Stage 2: 逐行解析 JSONL
    let raw = "";
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      return [];
    }
    const lines = raw.split(/\r?\n/);
    const records = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line || !line.startsWith("{")) continue;
      try {
        const obj = JSON.parse(line);
        const parsed = extractUsageFromJsonLine(obj, clientHint);
        if (!parsed) continue;
        records.push({
          ...parsed,
          source: "local-log",
          logFile: filePath,
          totalTokens: parsed.inputTokens + (parsed.cacheWriteTokens || 0) + parsed.outputTokens,
        });
      } catch {
        // 忽略截断或不完整的日志行
      }
    }
    fileCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, records });
    return records;
  }

  function scanDirectories(logRoots = [], { projects = [], tasks = [], customPricing = {}, force = false } = {}) {
    const discoveredFiles = [];
    const skippedPaths = [];
    const safeStat = (targetPath) => {
      try {
        return fs.statSync(targetPath);
      } catch {
        return null;
      }
    };
    const collectFiles = (dir, clientHint, depth = 0) => {
      if (depth > 4 || !dir) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (err) {
        if (depth === 0) skippedPaths.push({ path: dir, reason: err?.code || "UNREADABLE" });
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          collectFiles(full, clientHint, depth + 1);
        } else if (
          entry.isFile() &&
          (
            clientHint === "thinking-desktop"
              ? /^stats-\d{4}-\d{2}-\d{2}\.json$/i.test(entry.name)
              : /\.(jsonl|ndjson|log)$/i.test(entry.name)
          )
        ) {
          discoveredFiles.push({ filePath: full, clientHint });
        }
      }
    };

    for (const rootSpec of logRoots || []) {
      if (!rootSpec) continue;
      const targetPath = typeof rootSpec === "string" ? rootSpec : rootSpec.dir;
      const clientHint = typeof rootSpec === "string" ? "cli" : rootSpec.client || "cli";
      if (!targetPath) continue;
      const st = safeStat(targetPath);
      if (!st) {
        skippedPaths.push({ path: targetPath, reason: "UNREADABLE" });
        continue;
      }
      if (st.isFile()) {
        discoveredFiles.push({ filePath: targetPath, clientHint });
      } else if (st.isDirectory()) {
        collectFiles(targetPath, clientHint);
      }
    }

    const allRecords = [];
    for (const item of discoveredFiles) {
      const parsed = parseFile(item.filePath, { clientHint: item.clientHint, force });
      for (const rec of parsed) {
        const attr = resolveAttributionByPath(rec.cwd, projects, tasks);
        const costUsd = computeRecordCostUsd(rec, rec.model, { customPricing });
        const merged = { ...rec, ...attr };
        // Thinking Desktop 等聚合来源无 cwd 可按路径归因，允许记录自带归属
        if (rec.workspaceId) merged.workspaceId = rec.workspaceId;
        if (rec.workspaceName) merged.workspaceName = rec.workspaceName;
        if (rec.projectId) merged.projectId = rec.projectId;
        if (rec.projectName) merged.projectName = rec.projectName;
        allRecords.push({
          ...merged,
          costUsd,
        });
      }
    }

    return {
      filesScanned: discoveredFiles.length,
      records: allRecords,
      skippedPaths,
    };
  }

  return { parseFile, scanDirectories };
}

/**
 * 双源融合去重：native 记录优先于 local-log 记录
 * 去重规则：
 * 1) 非空 requestId 精确去重
 * 2) (model + inputTokens + outputTokens + ±10s 时间窗口) 语义指纹去重
 */
export function mergeAndDeduplicateRecords(nativeRecords = [], localLogRecords = []) {
  const merged = [];
  const seenRequestIds = new Set();
  const nativeFingerprints = [];
  let dedupedCount = 0;

  // 当 Thinking Desktop 提供了某日+厂商的真实聚合统计时，跳过同日同厂商的 backfill-estimated 估算记录，避免重复计费
  const thinkingDesktopDayProviders = new Set();
  for (const rec of localLogRecords || []) {
    if (rec?.origin === "thinking-desktop-stats" && rec.ts) {
      const day = toLocalDayKey(rec.ts);
      const prov = String(rec.provider || "").trim().toLowerCase();
      if (day && prov) thinkingDesktopDayProviders.add(`${day}|${prov}`);
    }
  }

  for (const rec of nativeRecords || []) {
    if (!rec) continue;
    if (rec.phase === "backfill-estimated" && thinkingDesktopDayProviders.size > 0 && rec.ts) {
      const day = toLocalDayKey(rec.ts);
      const prov = String(rec.provider || "").trim().toLowerCase();
      if (thinkingDesktopDayProviders.has(`${day}|${prov}`)) {
        dedupedCount += 1;
        continue;
      }
    }
    const reqId = String(rec.requestId || "").trim();
    if (reqId) {
      if (seenRequestIds.has(reqId)) continue;
      seenRequestIds.add(reqId);
    }
    const tsMs = Date.parse(rec.ts || "") || 0;
    nativeFingerprints.push({
      model: String(rec.model || "").toLowerCase(),
      inputTokens: Number(rec.inputTokens) || 0,
      outputTokens: Number(rec.outputTokens) || 0,
      tsMs,
    });
    merged.push(rec);
  }

  for (const rec of localLogRecords || []) {
    if (!rec) continue;
    const reqId = String(rec.requestId || "").trim();
    if (reqId && seenRequestIds.has(reqId)) {
      dedupedCount += 1;
      continue;
    }
    const tsMs = Date.parse(rec.ts || "") || 0;
    const modelLower = String(rec.model || "").toLowerCase();
    const inTok = Number(rec.inputTokens) || 0;
    const outTok = Number(rec.outputTokens) || 0;
    const isDup = nativeFingerprints.some(
      (fp) =>
        fp.model === modelLower &&
        fp.inputTokens === inTok &&
        fp.outputTokens === outTok &&
        Math.abs(fp.tsMs - tsMs) <= 10_000
    );
    if (isDup) {
      dedupedCount += 1;
      continue;
    }
    if (reqId) seenRequestIds.add(reqId);
    merged.push(rec);
  }

  merged.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  return {
    records: merged,
    stats: {
      nativeCount: (nativeRecords || []).length,
      localLogCount: (localLogRecords || []).length,
      dedupedCount,
      mergedCount: merged.length,
    },
  };
}

/**
 * 以 Thinking Desktop 的每日真实账目（stats-YYYY-MM-DD.json）为总览基准，
 * 结合通道引擎（workspace-usage-scanner）扫描到的各工程消耗占比，将每个 (日期, 通道) 的
 * 真实 Token 与费用精确拆分归因到各已录入工程（如 ProjectShow、Thinking Desktop），
 * 未命中任何已录入工程的剩余通道消耗归入「其他工作区 / 未归属工程」，确保总览总额与 Thinking Desktop 真实账目一致。
 */
export function reconcileThinkingDesktopRecords(
  nativeRecords = [],
  cliRecords = [],
  referenceRecords = [],
  { customPricing = {}, pricingSchedule = [], coveredDates = new Set() } = {}
) {
  if (!Array.isArray(referenceRecords) || (!referenceRecords.length && !coveredDates.size)) {
    return mergeAndDeduplicateRecords(nativeRecords, cliRecords);
  }

  const refByDayClient = new Map();
  const refDays = new Set(coveredDates);
  const refClientsByDayProvider = new Map();
  for (const ref of referenceRecords) {
    if (!ref || !ref.ts) continue;
    const day = toLocalDayKey(ref.ts);
    const client = normalizeChannelClient(inferClientFromEntry(ref));
    const key = `${day}|${client}`;
    refDays.add(day);
    if (!refByDayClient.has(key)) refByDayClient.set(key, []);
    refByDayClient.get(key).push(ref);
    const prov = String(ref.provider || "").trim().toLowerCase();
    if (prov) {
      const pKey = `${day}|${prov}`;
      if (!refClientsByDayProvider.has(pKey)) refClientsByDayProvider.set(pKey, []);
      const list = refClientsByDayProvider.get(pKey);
      if (!list.includes(client)) list.push(client);
    }
  }

  const passthroughNative = [];
  const passthroughCli = [];
  const poolByDayClient = new Map();

  const addToPool = (key, rec) => {
    if (!poolByDayClient.has(key)) poolByDayClient.set(key, []);
    poolByDayClient.get(key).push(rec);
  };

  for (const rec of nativeRecords || []) {
    if (!rec) continue;
    if (isSecretaryRecord(rec)) {
      passthroughNative.push(rec);
      continue;
    }
    const day = rec.ts ? toLocalDayKey(rec.ts) : "";
    const client = normalizeChannelClient(inferClientFromEntry(rec));
    const key = `${day}|${client}`;
    if (day && refDays.has(day)) {
      // Thinking Desktop 已有当日真实总账：跳过估算回填记录，避免重复计数
      if (rec.phase === "backfill-estimated") continue;
      if (refByDayClient.has(key)) {
        if (rec.projectId && rec.projectId !== "unassigned") {
          addToPool(key, rec);
        }
        continue;
      }
      const prov = String(rec.provider || "").trim().toLowerCase();
      const provClients = prov ? refClientsByDayProvider.get(`${day}|${prov}`) : null;
      // 同厂商的 Codex 和 ChatGPT Desktop 不能互相冒领项目用量。
      if (prov !== "openai" && provClients?.length === 1) {
        if (rec.projectId && rec.projectId !== "unassigned") {
          addToPool(`${day}|${provClients[0]}`, rec);
        }
        continue;
      }
      // 已覆盖日期的其它主力通道不额外加到账本，原始记录仍可在关闭融合时查询。
    } else {
      passthroughNative.push(rec);
    }
  }

  for (const rec of cliRecords || []) {
    if (!rec) continue;
    const day = rec.ts ? toLocalDayKey(rec.ts) : "";
    const client = normalizeChannelClient(inferClientFromEntry(rec));
    const key = `${day}|${client}`;
    if (day && refDays.has(day)) {
      // Thinking Desktop 覆盖日期以真实总账为唯一总额上限：CLI/工作区扫描仅用于通道归因权重，绝不叠加到总额之上
      if (refByDayClient.has(key) && rec.projectId && rec.projectId !== "unassigned") {
        addToPool(key, rec);
      }
    } else {
      passthroughCli.push(rec);
    }
  }

  const reconciledRecords = [];
  for (const [key, refs] of refByDayClient.entries()) {
    const matchedPool = poolByDayClient.get(key) || [];
    const byProj = new Map();
    let poolTotalTokens = 0;
    for (const m of matchedPool) {
      const tok = Math.max(0, Number(m.totalTokens) || 0);
      if (tok <= 0) continue;
      poolTotalTokens += tok;
      const pid = m.projectId;
      const prev = byProj.get(pid) || {
        projectId: pid,
        projectName: m.projectName || pid,
        workspaceId: m.workspaceId || "ws-unassigned",
        workspaceName: m.workspaceName || "未归属工作区",
        worktreePath: m.worktreePath || "",
        totalTokens: 0,
      };
      prev.totalTokens += tok;
      if (!prev.worktreePath && m.worktreePath) prev.worktreePath = m.worktreePath;
      byProj.set(pid, prev);
    }
    const projGroups = [...byProj.values()].sort((a, b) => b.totalTokens - a.totalTokens);

    for (let rIdx = 0; rIdx < refs.length; rIdx += 1) {
      const ref = refs[rIdx];
      const refInput = Math.max(0, Number(ref.inputTokens) || 0);
      const refCached = Math.min(refInput, Math.max(0, Number(ref.cachedTokens) || 0));
      const refCacheWrite = Math.max(0, Number(ref.cacheWriteTokens) || 0);
      const refOutput = Math.max(0, Number(ref.outputTokens) || 0);
      const refTotal = Math.max(0, Number(ref.totalTokens) || refInput + refCacheWrite + refOutput);
      const refCalls = Math.max(1, Math.round(Number(ref.calls ?? ref.turns) || 1));
      const hasAuthoritativeCost =
        ref.origin === "thinking-desktop-api" &&
        ref.costUsd !== undefined &&
        ref.costUsd !== null &&
        Number.isFinite(Number(ref.costUsd));
      const refCostUsd = hasAuthoritativeCost
        ? Math.max(0, Number(ref.costUsd))
        : computeRecordCostUsd(
            { inputTokens: refInput, outputTokens: refOutput, cachedTokens: refCached, cacheWriteTokens: refCacheWrite },
            ref.model,
            { customPricing: customPricing || {}, pricingSchedule, date: ref.ts ? toLocalDayKey(ref.ts) : "" }
          );

      if (projGroups.length === 0 || poolTotalTokens <= 0) {
        reconciledRecords.push({
          ...ref,
          isReference: false,
          origin: "thinking-desktop-reconciled",
          workspaceId: "ws-unassigned",
          workspaceName: "其他工作区",
          projectId: "unassigned",
          projectName: "其他工作区 / 未归属",
          inputTokens: refInput,
          cachedTokens: refCached,
          cacheWriteTokens: refCacheWrite,
          outputTokens: refOutput,
          totalTokens: refTotal,
          calls: refCalls,
          costUsd: refCostUsd,
        });
        continue;
      }

      const slices = [];
      const denom = Math.max(refTotal, poolTotalTokens);
      for (const g of projGroups) {
        slices.push({
          ...g,
          share: g.totalTokens / denom,
        });
      }
      if (poolTotalTokens < refTotal) {
        slices.push({
          projectId: "unassigned",
          projectName: "其他工作区 / 未归属",
          workspaceId: "ws-unassigned",
          workspaceName: "其他工作区",
          worktreePath: "",
          share: (refTotal - poolTotalTokens) / denom,
        });
      }

      // 严格守恒分配整型调用次数，避免多工程拆分时调用次数虚增
      const rawCalls = slices.map((s) => refCalls * s.share);
      const allocCalls = rawCalls.map((v) => Math.floor(v));
      let remCalls = refCalls - allocCalls.reduce((sum, n) => sum + n, 0);
      if (remCalls > 0) {
        const order = rawCalls
          .map((v, idx) => ({ idx, frac: v - Math.floor(v) }))
          .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
        for (let k = 0; k < remCalls && k < order.length; k += 1) {
          allocCalls[order[k].idx] += 1;
        }
      }

      // 按累计边界取整，再在已分得的整数中拆出输入、缓存和输出。
      // 独立四舍五入会让小额分片的输入+输出与总量不符，甚至挤掉最后一个项目。
      let share = 0;
      let usedTotal = 0;
      let usedIn = 0;
      let usedCached = 0;
      let usedCacheWrite = 0;
      let usedCost = 0;
      for (let i = 0; i < slices.length; i += 1) {
        const s = slices[i];
        share = i === slices.length - 1 ? 1 : Math.min(1, share + s.share);
        const nextTotal = Math.round(refTotal * share);
        const nextIn = Math.round(nextTotal * refInput / refTotal);
        const nextCached = refInput ? Math.round(nextIn * refCached / refInput) : 0;
        const nextCacheWrite = refTotal > refInput
          ? Math.round((nextTotal - nextIn) * refCacheWrite / (refTotal - refInput)) : 0;
        const nextCost = Number((refCostUsd * share).toFixed(8));
        const totTok = nextTotal - usedTotal;
        const inTok = nextIn - usedIn;
        const cachedTok = nextCached - usedCached;
        const cwTok = nextCacheWrite - usedCacheWrite;
        const outTok = totTok - inTok - cwTok;
        const calls = allocCalls[i];
        const costUsd = Number((nextCost - usedCost).toFixed(8));
        usedTotal = nextTotal;
        usedIn = nextIn;
        usedCached = nextCached;
        usedCacheWrite = nextCacheWrite;
        usedCost = nextCost;

        reconciledRecords.push({
          ...ref,
          isReference: false,
          origin: "thinking-desktop-reconciled",
          requestId: `${ref.requestId || key}:${s.projectId}:${rIdx}`,
          workspaceId: s.workspaceId,
          workspaceName: s.workspaceName,
          projectId: s.projectId,
          projectName: s.projectName,
          worktreePath: s.worktreePath || "",
          inputTokens: inTok,
          cachedTokens: cachedTok,
          cacheWriteTokens: cwTok,
          outputTokens: outTok,
          totalTokens: totTok,
          calls,
          costUsd,
        });
      }
    }
  }

  const base = mergeAndDeduplicateRecords(passthroughNative, passthroughCli);
  const combined = [...base.records, ...reconciledRecords];
  combined.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
  return {
    records: combined,
    stats: {
      ...base.stats,
      reconciledCount: reconciledRecords.length,
      mergedCount: combined.length,
    },
  };
}

function getMonthNeighbors(monthStr) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthStr || ""));
  const now = new Date();
  const year = match ? Number(match[1]) : now.getFullYear();
  const monthIdx = match ? Number(match[2]) - 1 : now.getMonth();
  const current = new Date(Date.UTC(year, monthIdx, 1));
  const prev = new Date(Date.UTC(year, monthIdx - 1, 1));
  const next = new Date(Date.UTC(year, monthIdx + 1, 1));
  const fmt = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  return {
    year: current.getUTCFullYear(),
    monthIndex: current.getUTCMonth(),
    month: fmt(current),
    prevMonth: fmt(prev),
    nextMonth: fmt(next),
    daysInMonth: new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() + 1, 0)).getUTCDate(),
  };
}

function buildHeatCalendar(dayMap, monthStr, currency, rates, todayKey) {
  const info = getMonthNeighbors(monthStr);
  const rawDays = [];
  let maxTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let totalCalls = 0;

  for (let d = 1; d <= info.daysInMonth; d += 1) {
    const dateKey = `${info.month}-${String(d).padStart(2, "0")}`;
    const stat = dayMap.get(dateKey) || {
      tokens: 0,
      costUsd: 0,
      calls: 0,
      mainTokens: 0,
      secretaryTokens: 0,
    };
    if (stat.tokens > maxTokens) maxTokens = stat.tokens;
    totalTokens += stat.tokens;
    totalCostUsd += stat.costUsd;
    totalCalls += stat.calls;
    const weekday = new Date(`${dateKey}T00:00:00Z`).getUTCDay();
    rawDays.push({
      date: dateKey,
      dayOfMonth: d,
      weekday,
      tokens: stat.tokens,
      costUsd: Number(stat.costUsd.toFixed(6)),
      cost: convertUsdToCurrency(stat.costUsd, currency, rates),
      calls: stat.calls,
      mainTokens: stat.mainTokens,
      secretaryTokens: stat.secretaryTokens,
      isToday: dateKey === todayKey,
    });
  }

  const days = rawDays.map((item) => {
    let level = 0;
    if (item.tokens > 0 && maxTokens > 0) {
      const ratio = item.tokens / maxTokens;
      if (ratio >= 0.75) level = 4;
      else if (ratio >= 0.45) level = 3;
      else if (ratio >= 0.2) level = 2;
      else level = 1;
    }
    return { ...item, level };
  });

  return {
    month: info.month,
    prevMonth: info.prevMonth,
    nextMonth: info.nextMonth,
    firstWeekday: days[0]?.weekday ?? 0,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    totalCost: convertUsdToCurrency(totalCostUsd, currency, rates),
    totalCalls,
    maxDayTokens: maxTokens,
    days,
  };
}

/**
 * 汇总多工作区 / 工程 / Worktree / 客户端 / 模型 / 日历热力图指标
 */
export function analyzeLedgerRecords(
  records = [],
  {
    projects = [],
    tasks = [],
    currency = "CNY",
    rates = null,
    usdToCnyRate = 7.25,
    customPricing = null,
    pricingSchedule = [],
    projectId = "",
    workspaceId = "",
    client = "",
    month = "",
    startDate = "",
    endDate = "",
    todayKey = toLocalDayKey(new Date()),
  } = {}
) {
  const normCurrency = normalizeCurrency(currency);
  const normRates = normalizeExchangeRates(rates, usdToCnyRate);
  const symbol = getCurrencySymbol(normCurrency);
  const normStartDate = /^\d{4}-\d{2}-\d{2}$/.test(String(startDate || "").trim()) ? String(startDate).trim() : "";
  const normEndDate = /^\d{4}-\d{2}-\d{2}$/.test(String(endDate || "").trim()) ? String(endDate).trim() : "";
  const hasDateRange = Boolean(normStartDate || normEndDate);
  const projectMap = new Map((projects || []).filter((p) => p?.id).map((p) => [p.id, p]));

  const enriched = [];
  for (const raw of records || []) {
    if (!raw) continue;
    let resolvedWorkspaceId = raw.workspaceId || "";
    let resolvedWorkspaceName = raw.workspaceName || "";
    let resolvedProjectId = raw.projectId || "";
    let resolvedProjectName = raw.projectName || "";
    let resolvedWorktreePath = raw.worktreePath || "";

    if ((!resolvedProjectId || resolvedProjectId === "unassigned") && raw.cwd) {
      const attr = resolveAttributionByPath(raw.cwd, projects, tasks);
      if (!resolvedWorkspaceId || resolvedWorkspaceId === "ws-unassigned") resolvedWorkspaceId = attr.workspaceId;
      if (!resolvedWorkspaceName || resolvedWorkspaceName === "未归属工作区") resolvedWorkspaceName = attr.workspaceName;
      resolvedProjectId = attr.projectId;
      if (!resolvedProjectName || resolvedProjectName === "未归属工程") resolvedProjectName = attr.projectName;
      resolvedWorktreePath = resolvedWorktreePath || attr.worktreePath;
    }

    const projObj = projectMap.get(resolvedProjectId);
    if (projObj) {
      const ws = deriveWorkspaceMeta(projObj);
      if (!resolvedWorkspaceId || resolvedWorkspaceId === "ws-unassigned") resolvedWorkspaceId = ws.workspaceId;
      if (!resolvedWorkspaceName || resolvedWorkspaceName === "未归属工作区") resolvedWorkspaceName = ws.workspaceName;
      if (!resolvedProjectName || resolvedProjectName === "未归属工程") resolvedProjectName = projObj.name || projObj.id;
    }

    if (!resolvedWorkspaceId) {
      resolvedWorkspaceId = "ws-unassigned";
      resolvedWorkspaceName = resolvedWorkspaceName || "未归属工作区";
    }
    if (!resolvedProjectId) {
      resolvedProjectId = "unassigned";
      resolvedProjectName = resolvedProjectName || "未归属工程";
    }

    const inferredClient = inferClientFromEntry(raw);
    const secretary = isSecretaryRecord({ ...raw, client: inferredClient });
    const isLocalZeroCost = Boolean(raw.isLocalZeroCost || inferredClient === "secretary-local");
    const inputTokens = Math.max(0, Number(raw.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(raw.outputTokens) || 0);
    const cachedTokens = Math.min(inputTokens, Math.max(0, Number(raw.cachedTokens) || 0));
    const cacheWriteTokens = Math.max(0, Number(raw.cacheWriteTokens) || 0);
    const reasoningTokens = Math.max(0, Number(raw.reasoningTokens) || 0);
    const totalTokens = Math.max(0, Number(raw.totalTokens) || inputTokens + cacheWriteTokens + outputTokens);
    // 始终按最新单价表实时重算费用；已按最新单价守恒拆分的 Thinking Desktop 对账分片直接保留分摊金额，避免二次取整漂移
    const costUsd =
      (raw.origin === "thinking-desktop-reconciled" || raw.origin === "thinking-desktop-api") &&
      raw.costUsd !== undefined
        ? Math.max(0, Number(raw.costUsd) || 0)
        : customPricing !== null || raw.costUsd === undefined
          ? computeRecordCostUsd(
              { inputTokens, outputTokens, cachedTokens, cacheWriteTokens },
              raw.model,
              { isLocalZeroCost, customPricing: customPricing || {}, pricingSchedule: pricingSchedule || [], date: raw.ts ? toLocalDayKey(raw.ts) : "" }
            )
          : Math.max(0, Number(raw.costUsd) || 0);

    enriched.push({
      ...raw,
      workspaceId: resolvedWorkspaceId,
      workspaceName: resolvedWorkspaceName,
      projectId: resolvedProjectId,
      projectName: resolvedProjectName,
      worktreePath: resolvedWorktreePath,
      client: inferredClient,
      isSecretary: secretary,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      totalTokens,
      costUsd,
    });
  }

  // 维度过滤（工作区 / 工程 / 客户端）
  const filtered = enriched.filter((rec) => {
    if (workspaceId && rec.workspaceId !== workspaceId) return false;
    if (projectId && rec.projectId !== projectId) return false;
    if (client && rec.client !== client) return false;
    return true;
  });

  const totals = {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    mainCostUsd: 0,
    mainTokens: 0,
    secretaryCostUsd: 0,
    secretaryCalls: 0,
    secretaryTokens: 0,
    todayCalls: 0,
    todayTokens: 0,
    todayCostUsd: 0,
  };

  const allTime = {
    calls: 0,
    totalTokens: 0,
    costUsd: 0,
    mainTokens: 0,
    mainCostUsd: 0,
    secretaryCalls: 0,
    secretaryTokens: 0,
    secretaryCostUsd: 0,
  };

  const wsMap = new Map();
  const projMap = new Map();
  const clientMap = new Map();
  const modelMap = new Map();
  const dayMap = new Map();
  const scopedRecords = [];

  // 预置本机已录入工程与工作区（即使某周期为 0 消耗，也能在「总览 / Thinking Desktop / ProjectShow」中清晰区分展示）
  const registeredProjects = [];
  for (const proj of projects || []) {
    if (!proj?.id) continue;
    const wsMeta = deriveWorkspaceMeta(proj);
    const projName = proj.name || proj.id;
    registeredProjects.push({
      projectId: proj.id,
      projectName: projName,
      workspaceId: wsMeta.workspaceId,
      workspaceName: wsMeta.workspaceName,
    });
    if (client) continue;
    if (workspaceId && wsMeta.workspaceId !== workspaceId) continue;
    if (projectId && proj.id !== projectId) continue;
    if (!wsMap.has(wsMeta.workspaceId)) {
      wsMap.set(wsMeta.workspaceId, {
        workspaceId: wsMeta.workspaceId,
        workspaceName: wsMeta.workspaceName,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        mainTokens: 0,
        mainCostUsd: 0,
        secretaryCalls: 0,
        secretaryTokens: 0,
        secretaryCostUsd: 0,
        projectIds: new Set(),
      });
    }
    wsMap.get(wsMeta.workspaceId).projectIds.add(proj.id);
    if (!projMap.has(proj.id)) {
      projMap.set(proj.id, {
        projectId: proj.id,
        projectName: projName,
        workspaceId: wsMeta.workspaceId,
        workspaceName: wsMeta.workspaceName,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        mainTokens: 0,
        mainCostUsd: 0,
        secretaryCalls: 0,
        secretaryTokens: 0,
        secretaryCostUsd: 0,
        worktreeMap: new Map(),
        clientMap: new Map(),
      });
    }
  }

  const localRows = [];
  for (const r of filtered) {
    const dayKey = r.ts ? toLocalDayKey(r.ts) : "unknown";
    if (isRuntimeRecord(r)) {
      if ((!normStartDate || dayKey >= normStartDate) && (!normEndDate || dayKey <= normEndDate)) localRows.push(r);
      continue;
    }
    const rawCallsVal = r.calls ?? r.turns;
    const recordCalls =
      rawCallsVal !== undefined && rawCallsVal !== null && Number.isFinite(Number(rawCallsVal))
        ? Math.max(0, Math.floor(Number(rawCallsVal)))
        : 1;

    // 全量按日统计（热力日历、顶栏今日角标、汇总行不受周期筛选裁剪）
    allTime.calls += recordCalls;
    allTime.totalTokens += r.totalTokens;
    allTime.costUsd += r.costUsd;
    if (r.isSecretary) {
      allTime.secretaryCalls += recordCalls;
      allTime.secretaryTokens += r.totalTokens;
      allTime.secretaryCostUsd += r.costUsd;
    } else {
      allTime.mainTokens += r.totalTokens;
      allTime.mainCostUsd += r.costUsd;
    }
    if (dayKey === todayKey) {
      totals.todayCalls += recordCalls;
      totals.todayTokens += r.totalTokens;
      totals.todayCostUsd += r.costUsd;
    }
    const d = dayMap.get(dayKey) || {
      date: dayKey,
      calls: 0,
      tokens: 0,
      totalTokens: 0,
      costUsd: 0,
      mainTokens: 0,
      secretaryTokens: 0,
    };
    d.calls += recordCalls;
    d.tokens += r.totalTokens;
    d.totalTokens += r.totalTokens;
    d.costUsd += r.costUsd;
    if (r.isSecretary) d.secretaryTokens += r.totalTokens;
    else d.mainTokens += r.totalTokens;
    dayMap.set(dayKey, d);

    // 周期/单日过滤：作用于 totals、byWorkspace、byProject、byClient、byModel、recent
    if (hasDateRange) {
      if (dayKey === "unknown") continue;
      if (normStartDate && dayKey < normStartDate) continue;
      if (normEndDate && dayKey > normEndDate) continue;
    }
    scopedRecords.push(r);

    totals.calls += recordCalls;
    totals.inputTokens += r.inputTokens;
    totals.outputTokens += r.outputTokens;
    totals.cachedTokens += r.cachedTokens;
    totals.reasoningTokens += r.reasoningTokens;
    totals.totalTokens += r.totalTokens;
    totals.costUsd += r.costUsd;

    if (r.isSecretary) {
      totals.secretaryCalls += recordCalls;
      totals.secretaryTokens += r.totalTokens;
      totals.secretaryCostUsd += r.costUsd;
    } else {
      totals.mainTokens += r.totalTokens;
      totals.mainCostUsd += r.costUsd;
    }

    // Workspace 聚合
    const ws = wsMap.get(r.workspaceId) || {
      workspaceId: r.workspaceId,
      workspaceName: r.workspaceName,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      mainTokens: 0,
      mainCostUsd: 0,
      secretaryCalls: 0,
      secretaryTokens: 0,
      secretaryCostUsd: 0,
      projectIds: new Set(),
    };
    ws.calls += recordCalls;
    ws.inputTokens += r.inputTokens;
    ws.outputTokens += r.outputTokens;
    ws.cachedTokens += r.cachedTokens;
    ws.totalTokens += r.totalTokens;
    ws.costUsd += r.costUsd;
    ws.projectIds.add(r.projectId);
    if (r.isSecretary) {
      ws.secretaryCalls += recordCalls;
      ws.secretaryTokens += r.totalTokens;
      ws.secretaryCostUsd += r.costUsd;
    } else {
      ws.mainTokens += r.totalTokens;
      ws.mainCostUsd += r.costUsd;
    }
    wsMap.set(r.workspaceId, ws);

    // Project 聚合（含 Worktree 明细 & 主力/秘书占比）
    const p = projMap.get(r.projectId) || {
      projectId: r.projectId,
      projectName: r.projectName,
      workspaceId: r.workspaceId,
      workspaceName: r.workspaceName,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      mainTokens: 0,
      mainCostUsd: 0,
      secretaryCalls: 0,
      secretaryTokens: 0,
      secretaryCostUsd: 0,
      worktreeMap: new Map(),
      clientMap: new Map(),
    };
    p.calls += recordCalls;
    p.inputTokens += r.inputTokens;
    p.outputTokens += r.outputTokens;
    p.cachedTokens += r.cachedTokens;
    p.totalTokens += r.totalTokens;
    p.costUsd += r.costUsd;
    if (r.isSecretary) {
      p.secretaryCalls += recordCalls;
      p.secretaryTokens += r.totalTokens;
      p.secretaryCostUsd += r.costUsd;
    } else {
      p.mainTokens += r.totalTokens;
      p.mainCostUsd += r.costUsd;
    }

    const wtKey = r.worktreePath || "__main__";
    const wt = p.worktreeMap.get(wtKey) || {
      worktreePath: r.worktreePath || "",
      label: r.worktreePath ? path.basename(r.worktreePath) : "主工作区",
      isMainRepo: !r.worktreePath,
      calls: 0,
      totalTokens: 0,
      costUsd: 0,
    };
    wt.calls += recordCalls;
    wt.totalTokens += r.totalTokens;
    wt.costUsd += r.costUsd;
    p.worktreeMap.set(wtKey, wt);

    const pc = p.clientMap.get(r.client) || { client: r.client, label: getClientLabel(r.client), calls: 0, totalTokens: 0, costUsd: 0 };
    pc.calls += recordCalls;
    pc.totalTokens += r.totalTokens;
    pc.costUsd += r.costUsd;
    p.clientMap.set(r.client, pc);
    projMap.set(r.projectId, p);

    // Client 聚合
    const c = clientMap.get(r.client) || {
      client: r.client,
      label: getClientLabel(r.client),
      category: r.isSecretary ? "secretary" : "main",
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    };
    c.calls += recordCalls;
    c.inputTokens += r.inputTokens;
    c.outputTokens += r.outputTokens;
    c.cachedTokens += r.cachedTokens;
    c.totalTokens += r.totalTokens;
    c.costUsd += r.costUsd;
    clientMap.set(r.client, c);

    // Model 聚合
    const mKey = `${r.isSecretary ? "sec" : "main"}|${r.provider || "unknown"}/${r.model || "unknown"}`;
    const m = modelMap.get(mKey) || {
      key: mKey,
      isSecretary: r.isSecretary,
      role: r.isSecretary ? "秘书 Agent" : "执行 AI",
      provider: r.provider || "unknown",
      model: r.model || "unknown",
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    };
    m.calls += recordCalls;
    m.inputTokens += r.inputTokens;
    m.outputTokens += r.outputTokens;
    m.cachedTokens += r.cachedTokens;
    m.reasoningTokens += r.reasoningTokens;
    m.totalTokens += r.totalTokens;
    m.costUsd += r.costUsd;
    modelMap.set(mKey, m);

  }

  const byProject = [...projMap.values()]
    .map((p) => {
      const cost = convertUsdToCurrency(p.costUsd, normCurrency, normRates);
      const secretarySharePct = p.totalTokens > 0 ? Number(((p.secretaryTokens / p.totalTokens) * 100).toFixed(1)) : 0;
      const secretaryCostSharePct = p.costUsd > 0 ? Number(((p.secretaryCostUsd / p.costUsd) * 100).toFixed(1)) : 0;
      return {
        projectId: p.projectId,
        projectName: p.projectName,
        workspaceId: p.workspaceId,
        workspaceName: p.workspaceName,
        cwd: projectMap.get(p.projectId)?.rootPath || "",
        calls: p.calls,
        inputTokens: p.inputTokens,
        outputTokens: p.outputTokens,
        cachedTokens: p.cachedTokens,
        totalTokens: p.totalTokens,
        costUsd: Number(p.costUsd.toFixed(6)),
        cost,
        displayCost: cost,
        mainTokens: p.mainTokens,
        executionTokens: p.mainTokens,
        mainCostUsd: Number(p.mainCostUsd.toFixed(6)),
        mainCost: convertUsdToCurrency(p.mainCostUsd, normCurrency, normRates),
        secretaryCalls: p.secretaryCalls,
        secretaryTokens: p.secretaryTokens,
        secretaryCostUsd: Number(p.secretaryCostUsd.toFixed(6)),
        secretaryCost: convertUsdToCurrency(p.secretaryCostUsd, normCurrency, normRates),
        secretarySharePct,
        secretaryCostSharePct,
        worktrees: [...p.worktreeMap.values()]
          .map((wt) => ({
            ...wt,
            costUsd: Number(wt.costUsd.toFixed(6)),
            cost: convertUsdToCurrency(wt.costUsd, normCurrency, normRates),
          }))
          .sort((a, b) => b.totalTokens - a.totalTokens),
        clients: [...p.clientMap.values()]
          .map((cl) => ({
            ...cl,
            costUsd: Number(cl.costUsd.toFixed(6)),
            cost: convertUsdToCurrency(cl.costUsd, normCurrency, normRates),
          }))
          .sort((a, b) => b.totalTokens - a.totalTokens),
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const byWorkspace = [...wsMap.values()]
    .map((ws) => {
      const cost = convertUsdToCurrency(ws.costUsd, normCurrency, normRates);
      const secretarySharePct = ws.totalTokens > 0 ? Number(((ws.secretaryTokens / ws.totalTokens) * 100).toFixed(1)) : 0;
      const secretaryCostSharePct = ws.costUsd > 0 ? Number(((ws.secretaryCostUsd / ws.costUsd) * 100).toFixed(1)) : 0;
      return {
        workspaceId: ws.workspaceId,
        workspaceName: ws.workspaceName,
        calls: ws.calls,
        inputTokens: ws.inputTokens,
        outputTokens: ws.outputTokens,
        cachedTokens: ws.cachedTokens,
        totalTokens: ws.totalTokens,
        costUsd: Number(ws.costUsd.toFixed(6)),
        cost,
        displayCost: cost,
        mainTokens: ws.mainTokens,
        mainCostUsd: Number(ws.mainCostUsd.toFixed(6)),
        mainCost: convertUsdToCurrency(ws.mainCostUsd, normCurrency, normRates),
        secretaryCalls: ws.secretaryCalls,
        secretaryTokens: ws.secretaryTokens,
        secretaryCostUsd: Number(ws.secretaryCostUsd.toFixed(6)),
        secretaryCost: convertUsdToCurrency(ws.secretaryCostUsd, normCurrency, normRates),
        secretarySharePct,
        secretaryCostSharePct,
        projectCount: ws.projectIds.size,
        projects: byProject.filter((p) => p.workspaceId === ws.workspaceId),
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const byClient = [...clientMap.values()]
    .map((c) => ({
      ...c,
      costUsd: Number(c.costUsd.toFixed(6)),
      cost: convertUsdToCurrency(c.costUsd, normCurrency, normRates),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const byModel = [...modelMap.values()]
    .map((m) => {
      const cost = convertUsdToCurrency(m.costUsd, normCurrency, normRates);
      return {
        ...m,
        costUsd: Number(m.costUsd.toFixed(6)),
        cost,
        displayCost: cost,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const byDay = [...dayMap.values()]
    .map((d) => ({
      date: d.date,
      calls: d.calls,
      totalTokens: d.totalTokens,
      mainTokens: d.mainTokens,
      secretaryTokens: d.secretaryTokens,
      costUsd: Number(d.costUsd.toFixed(6)),
      cost: convertUsdToCurrency(d.costUsd, normCurrency, normRates),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const totalSecretarySharePct = totals.totalTokens > 0 ? Number(((totals.secretaryTokens / totals.totalTokens) * 100).toFixed(1)) : 0;
  const totalSecretaryCostSharePct = totals.costUsd > 0 ? Number(((totals.secretaryCostUsd / totals.costUsd) * 100).toFixed(1)) : 0;
  const displayCost = convertUsdToCurrency(totals.costUsd, normCurrency, normRates);
  const mainDisplayCost = convertUsdToCurrency(totals.mainCostUsd, normCurrency, normRates);
  const secretaryDisplayCost = convertUsdToCurrency(totals.secretaryCostUsd, normCurrency, normRates);
  const todayDisplayCost = convertUsdToCurrency(totals.todayCostUsd, normCurrency, normRates);

  const allTimeDisplayCost = convertUsdToCurrency(allTime.costUsd, normCurrency, normRates);
  const allTimeSecretarySharePct =
    allTime.totalTokens > 0 ? Number(((allTime.secretaryTokens / allTime.totalTokens) * 100).toFixed(1)) : 0;

  const calendar = buildHeatCalendar(dayMap, month || todayKey.slice(0, 7), normCurrency, normRates, todayKey);

  return {
    currency: normCurrency,
    symbol,
    usdToCnyRate: normRates.CNY,
    rates: normRates,
    dateRange: hasDateRange ? { startDate: normStartDate, endDate: normEndDate } : null,
    localSecretary: summarizeRuntime(localRows),
    allTimeTotals: {
      calls: allTime.calls,
      totalTokens: allTime.totalTokens,
      costUsd: Number(allTime.costUsd.toFixed(6)),
      cost: allTimeDisplayCost,
      displayCost: allTimeDisplayCost,
      mainTokens: allTime.mainTokens,
      executionTokens: allTime.mainTokens,
      secretaryCalls: allTime.secretaryCalls,
      secretaryTokens: allTime.secretaryTokens,
      secretarySharePct: allTimeSecretarySharePct,
    },
    totals: {
      calls: totals.calls,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cachedTokens: totals.cachedTokens,
      reasoningTokens: totals.reasoningTokens,
      totalTokens: totals.totalTokens,
      costUsd: Number(totals.costUsd.toFixed(6)),
      cost: displayCost,
      displayCost,
      mainTokens: totals.mainTokens,
      executionTokens: totals.mainTokens,
      mainCostUsd: Number(totals.mainCostUsd.toFixed(6)),
      mainCost: mainDisplayCost,
      executionDisplayCost: mainDisplayCost,
      secretaryCalls: totals.secretaryCalls,
      secretaryTokens: totals.secretaryTokens,
      secretaryCostUsd: Number(totals.secretaryCostUsd.toFixed(6)),
      secretaryCost: secretaryDisplayCost,
      secretaryDisplayCost,
      secretarySharePct: totalSecretarySharePct,
      secretaryCostSharePct: totalSecretaryCostSharePct,
      todayCalls: totals.todayCalls,
      todayTokens: totals.todayTokens,
      todayCostUsd: Number(totals.todayCostUsd.toFixed(6)),
      todayCost: todayDisplayCost,
      todayDisplayCost,
    },
    registeredProjects,
    byWorkspace,
    byProject,
    byClient,
    byModel,
    byDay,
    calendar,
    recent: scopedRecords.slice(-50).reverse(),
  };
}

/**
 * 将 Thinking Desktop 每日 stats-YYYY-MM-DD.json 汇总作为独立对照项分析（绝不混入工程消费列表）
 */
export function analyzeThinkingDesktopReference(
  referenceRecords = [],
  {
    currency = "CNY",
    rates = null,
    usdToCnyRate = 7.25,
    customPricing = null,
    pricingSchedule = [],
    startDate = "",
    endDate = "",
    todayKey = toLocalDayKey(new Date()),
    compareTotals = null,
  } = {}
) {
  const list = Array.isArray(referenceRecords) ? referenceRecords : [];
  const analyzed = analyzeLedgerRecords(list, {
    currency,
    rates,
    usdToCnyRate,
    customPricing,
    pricingSchedule,
    startDate,
    endDate,
    todayKey,
  });
  let comparison = null;
  if (compareTotals) {
    const mainTokens = Number(compareTotals.totalTokens) || 0;
    const mainCost = Number(compareTotals.cost ?? compareTotals.displayCost ?? 0) || 0;
    const refTokens = Number(analyzed.totals.totalTokens) || 0;
    const refCost = Number(analyzed.totals.cost ?? analyzed.totals.displayCost ?? 0) || 0;
    comparison = {
      mainTokens,
      mainCost,
      tokensDiff: mainTokens - refTokens,
      costDiff: Number((mainCost - refCost).toFixed(4)),
      coveragePct: refTokens > 0 ? Number(((mainTokens / refTokens) * 100).toFixed(1)) : 0,
    };
  }
  return {
    available: list.length > 0,
    label: "Thinking Desktop 本机全量对照",
    currency: analyzed.currency,
    symbol: analyzed.symbol,
    dateRange: analyzed.dateRange,
    totals: analyzed.totals,
    allTimeTotals: analyzed.allTimeTotals,
    byClient: analyzed.byClient,
    byModel: analyzed.byModel,
    byDay: analyzed.byDay,
    comparison,
  };
}
