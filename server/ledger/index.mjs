/**
 * server/ledger/index.mjs — 多工作区 / 工程 / Worktree Token 账本与按日持久化存储
 * 支持：
 * 1) 按日落盘 data/ledger/ledger-YYYY-MM-DD.json（兼容旧版 data/token-ledger.ndjson 读取）
 * 2) 多币种（CNY/USD/EUR/JPY）汇率与主流模型单价映射（含本地 0 成本模型）
 * 3) 工作区 → 工程 → Worktree → AI 客户端 归因与双源融合去重（原生记录 + 本地 CLI 日志）
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import {
  SUPPORTED_CURRENCIES,
  CURRENCY_SYMBOLS,
  DEFAULT_EXCHANGE_RATES,
  DEFAULT_MODEL_PRICING_USD_PER_1M,
  normalizeCurrency,
  getCurrencySymbol,
  normalizeExchangeRates,
  lookupModelRateUsd,
  computeRecordCostUsd,
  convertUsdToCurrency,
  normalizeEffectiveDate,
  normalizePricingSchedule,
  resolveCustomPricingForDate,
} from "./pricing.mjs";
import {
  toLocalDayKey,
  deriveWorkspaceMeta,
  resolveAttributionByPath,
  inferClientFromEntry,
  isSecretaryRecord,
  isRuntimeRecord,
  createLocalLogScanner,
  mergeAndDeduplicateRecords,
  reconcileThinkingDesktopRecords,
  analyzeLedgerRecords,
  analyzeThinkingDesktopReference,
  parseThinkingDesktopHistoryPayload,
  extractThinkingDesktopCoveredDates,
  mergeThinkingDesktopReferenceRecords,
} from "./usage-analyzer.mjs";
import {
  createWorkspaceAiScanner,
  getDefaultAiWorkspaceRoots,
  createProjectMatcher,
  encodePathSlug,
} from "./workspace-usage-scanner.mjs";

import { taskCost, DEFAULT_TASK_WARNING } from "./task-cost.mjs";

export {
  SUPPORTED_CURRENCIES,
  CURRENCY_SYMBOLS,
  DEFAULT_EXCHANGE_RATES,
  DEFAULT_MODEL_PRICING_USD_PER_1M,
  normalizeCurrency,
  getCurrencySymbol,
  normalizeExchangeRates,
  lookupModelRateUsd,
  computeRecordCostUsd,
  convertUsdToCurrency,
  deriveWorkspaceMeta,
  resolveAttributionByPath,
  mergeAndDeduplicateRecords,
  analyzeLedgerRecords,
  analyzeThinkingDesktopReference,
  createWorkspaceAiScanner,
  getDefaultAiWorkspaceRoots,
  createProjectMatcher,
  encodePathSlug,
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJsonAtomic(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function dayKeyFromIso(iso) {
  return toLocalDayKey(iso || new Date());
}

const WORKSPACE_AI_CLIENTS = new Set([
  "deepseek-harness",
  "kimi-desktop",
  "antigravity",
  "gemini-desktop",
  "mimo-desktop",
  "codex",
  "claude",
  "grok-desktop",
  "cline",
]);

function fetchLocalJson(urlStr, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve(null);
      return;
    }
    const req = http.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        timeout: timeoutMs,
        headers: { Accept: "application/json" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => {
      resolve(null);
    });
  });
}

export function createTokenLedger({
  dataDir,
  onEvent = null,
  getProjects = null,
  getTasks = null,
  workspaceScanRoots = null,
  enableAutoWorkspaceScan = null,
  thinkingDesktopApiUrl = null,
} = {}) {
  const resolvedDir = path.resolve(dataDir);
  ensureDir(resolvedDir);
  const dailyDir = path.join(resolvedDir, "ledger");
  ensureDir(dailyDir);
  const legacyNdjsonFile = path.join(resolvedDir, "token-ledger.ndjson");
  const configFile = path.join(resolvedDir, "ledger-config.json");
  const localScanner = createLocalLogScanner();
  const workspaceAiScanner = createWorkspaceAiScanner();
  // 按日期存储标准化账目，重启或接口短暂离线时避免重新引入磁盘中的跨天累计值。
  const historyFile = path.join(resolvedDir, "thinking-desktop-history.json");
  const tdDays = new Map();
  const tdRefreshes = new Map();
  const pendingReads = new Map();
  let historyGeneration = 0;
  let tdSourceKey = "";
  let tdOnline = false;
  const LIVE_TD_TTL_MS = 10_000;

  let config = {
    currency: "CNY",
    usdToCnyRate: DEFAULT_EXCHANGE_RATES.CNY,
    rates: { ...DEFAULT_EXCHANGE_RATES },
    customPricing: {},
    pricingSchedule: [],
    localLogPaths: [],
    enableLocalLogFusion: false,
    enableWorkspaceAiScan: false,
    taskTokenWarning: DEFAULT_TASK_WARNING,
  };

  if (fs.existsSync(configFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(configFile, "utf8"));
      if (saved && typeof saved === "object") {
        const currency = normalizeCurrency(saved.currency || config.currency);
        const rates = normalizeExchangeRates(saved.rates, saved.usdToCnyRate);
        config = {
          currency,
          usdToCnyRate: rates.CNY,
          rates,
          customPricing: saved.customPricing && typeof saved.customPricing === "object" ? saved.customPricing : {},
          pricingSchedule: normalizePricingSchedule(saved.pricingSchedule),
          localLogPaths: Array.isArray(saved.localLogPaths) ? saved.localLogPaths : [],
          enableLocalLogFusion: Boolean(saved.enableLocalLogFusion),
          enableWorkspaceAiScan: Boolean(saved.enableWorkspaceAiScan),
          taskTokenWarning: Number.isSafeInteger(saved.taskTokenWarning) && saved.taskTokenWarning >= 0
            ? saved.taskTokenWarning : DEFAULT_TASK_WARNING,
        };
      }
    } catch {
      // ignore corrupted config
    }
  }

  function currentProjects() {
    try {
      return typeof getProjects === "function" ? getProjects() || [] : [];
    } catch {
      return [];
    }
  }

  function currentTasks() {
    try {
      return typeof getTasks === "function" ? getTasks() || [] : [];
    } catch {
      return [];
    }
  }

  function getConfig() {
    return {
      currency: config.currency,
      symbol: getCurrencySymbol(config.currency),
      supportedCurrencies: [...SUPPORTED_CURRENCIES],
      usdToCnyRate: config.rates.CNY,
      rates: { ...config.rates },
      customPricing: { ...config.customPricing },
      pricingSchedule: JSON.parse(JSON.stringify(normalizePricingSchedule(config.pricingSchedule))),
      defaultPricing: { ...DEFAULT_MODEL_PRICING_USD_PER_1M },
      localLogPaths: [...config.localLogPaths],
      enableLocalLogFusion: Boolean(config.enableLocalLogFusion),
      enableWorkspaceAiScan: Boolean(config.enableWorkspaceAiScan),
      taskTokenWarning: config.taskTokenWarning,
    };
  }

  function updateConfig(patch = {}) {
    if (patch.taskTokenWarning !== undefined) {
      if (!Number.isSafeInteger(patch.taskTokenWarning) || patch.taskTokenWarning < 0) {
        throw Object.assign(new Error("任务预警阈值须为非负整数，0 表示关闭"), { statusCode: 400 });
      }
      config.taskTokenWarning = patch.taskTokenWarning;
    }
    if (patch.currency !== undefined) {
      config.currency = normalizeCurrency(patch.currency);
    }
    if (patch.rates !== undefined || patch.usdToCnyRate !== undefined) {
      config.rates = normalizeExchangeRates(
        patch.rates && typeof patch.rates === "object" ? { ...config.rates, ...patch.rates } : config.rates,
        patch.usdToCnyRate !== undefined ? patch.usdToCnyRate : null
      );
      config.usdToCnyRate = config.rates.CNY;
    }
    let shouldRecalcPricing = false;
    let recalcFromDate = "";
    if (patch.customPricing && typeof patch.customPricing === "object") {
      const rawEffective = String(patch.pricingEffectiveFrom ?? "").trim();
      const effectiveFrom = normalizeEffectiveDate(rawEffective);
      if (rawEffective && !effectiveFrom) {
        throw Object.assign(new Error("pricingEffectiveFrom 必须是有效的 YYYY-MM-DD 日期"), { statusCode: 400 });
      }
      const next = {};
      for (const [k, v] of Object.entries(patch.customPricing)) {
        if (!k || !v || typeof v !== "object") continue;
        next[String(k).trim()] = {
          input: Math.max(0, Number(v.input) || 0),
          output: Math.max(0, Number(v.output) || 0),
          ...(v.cacheRead !== undefined ? { cacheRead: Math.max(0, Number(v.cacheRead) || 0) } : {}),
          ...(v.cacheWrite !== undefined ? { cacheWrite: Math.max(0, Number(v.cacheWrite) || 0) } : {}),
        };
      }
      if (effectiveFrom) {
        // 分段调价：effectiveFrom 之前保留原单价快照，仅重算该日期及之后的账单
        const priorSchedule = normalizePricingSchedule(config.pricingSchedule);
        const kept = priorSchedule.filter((s) => s.effectiveFrom < effectiveFrom);
        const later = priorSchedule.filter((s) => s.effectiveFrom > effectiveFrom);
        if (!kept.length || kept[0].effectiveFrom !== "1970-01-01") {
          const initialCustom = kept.length
            ? resolveCustomPricingForDate(config.customPricing, priorSchedule, kept[0].effectiveFrom)
            : config.customPricing;
          kept.unshift({ effectiveFrom: "1970-01-01", customPricing: JSON.parse(JSON.stringify(initialCustom)) });
        }
        config.pricingSchedule = [...kept, { effectiveFrom, customPricing: next }, ...later]
          .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
        config.customPricing = resolveCustomPricingForDate(next, config.pricingSchedule, dayKeyFromIso(new Date()));
        recalcFromDate = effectiveFrom;
      } else {
        config.customPricing = next;
        config.pricingSchedule = [];
      }
      shouldRecalcPricing = true;
    } else if (Array.isArray(patch.pricingSchedule)) {
      config.pricingSchedule = normalizePricingSchedule(patch.pricingSchedule);
      config.customPricing = resolveCustomPricingForDate(config.customPricing, config.pricingSchedule, dayKeyFromIso(new Date()));
      shouldRecalcPricing = true;
    }
    if (Array.isArray(patch.localLogPaths)) {
      config.localLogPaths = patch.localLogPaths
        .map((item) => {
          if (typeof item === "string") return item.trim();
          if (item && typeof item === "object" && item.dir) {
            return { dir: String(item.dir).trim(), client: String(item.client || "cli").trim() };
          }
          return null;
        })
        .filter(Boolean);
    }
    if (patch.enableLocalLogFusion !== undefined) {
      config.enableLocalLogFusion = Boolean(patch.enableLocalLogFusion);
    }
    if (patch.enableWorkspaceAiScan !== undefined) {
      config.enableWorkspaceAiScan = Boolean(patch.enableWorkspaceAiScan);
    }
    writeJsonAtomic(configFile, config);
    if (shouldRecalcPricing) {
      recalculateNativeRecords({ fromDate: recalcFromDate });
    }
    if (typeof onEvent === "function") {
      onEvent("ledger.config.updated", { config: getConfig() });
    }
    return getConfig();
  }

  /** 按分段生效单价重算并回写原生按日账单；fromDate 之前的记录保留原费用不动 */
  function recalculateNativeRecords({ fromDate = "" } = {}) {
    let filesUpdated = 0;
    let recordsUpdated = 0;
    let totalRecords = 0;
    for (const fileName of listDailyFiles()) {
      const filePath = path.join(dailyDir, fileName);
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      } catch {
        continue;
      }
      if (!Array.isArray(parsed?.records)) continue;
      let changed = false;
      const nextRecords = parsed.records.map((r) => {
        if (!r || typeof r !== "object") return r;
        const recDay = r.ts ? toLocalDayKey(r.ts) : "";
        if (fromDate && recDay && recDay < fromDate) return r;
        totalRecords += 1;
        const client = inferClientFromEntry(r);
        const isLocalZeroCost = Boolean(r.isLocalZeroCost || client === "secretary-local");
        const inputTokens = Math.max(0, Number(r.inputTokens) || 0);
        const outputTokens = Math.max(0, Number(r.outputTokens) || 0);
        const cachedTokens = Math.min(inputTokens, Math.max(0, Number(r.cachedTokens) || 0));
        const cacheWriteTokens = Math.max(0, Number(r.cacheWriteTokens) || 0);
        const totalTokens = Math.max(0, Number(r.totalTokens) || inputTokens + cacheWriteTokens + outputTokens);
        const nextCostUsd = computeRecordCostUsd(
          { inputTokens, outputTokens, cachedTokens, cacheWriteTokens },
          r.model,
          { isLocalZeroCost, customPricing: config.customPricing, pricingSchedule: config.pricingSchedule, date: recDay }
        );
        if (Math.abs((Number(r.costUsd) || 0) - nextCostUsd) > 1e-8 || r.totalTokens !== totalTokens) {
          changed = true;
          recordsUpdated += 1;
          return { ...r, cachedTokens, totalTokens, costUsd: nextCostUsd };
        }
        return r;
      });
      if (changed) {
        filesUpdated += 1;
        writeJsonAtomic(filePath, {
          ...parsed,
          updatedAt: new Date().toISOString(),
          records: nextRecords,
        });
      }
    }
    return { ok: true, filesUpdated, recordsUpdated, totalRecords };
  }

  function getDailyFilePath(dateKey) {
    return path.join(dailyDir, `ledger-${dateKey}.json`);
  }

  function readDailyFile(filePath) {
    if (!fs.existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return Array.isArray(parsed?.records) ? parsed.records : [];
    } catch {
      return [];
    }
  }

  function readLegacyNdjson() {
    if (!fs.existsSync(legacyNdjsonFile)) return [];
    const lines = fs.readFileSync(legacyNdjsonFile, "utf8").split(/\r?\n/).filter(Boolean);
    const records = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object") records.push(obj);
      } catch {
        // ignore broken line
      }
    }
    return records;
  }

  function listDailyFiles() {
    if (!fs.existsSync(dailyDir)) return [];
    return fs
      .readdirSync(dailyDir)
      .filter((name) => /^ledger-\d{4}-\d{2}-\d{2}\.json$/.test(name))
      .sort();
  }

  function readAllNativeRecords() {
    const byId = new Map();
    const out = [];

    for (const fileName of listDailyFiles()) {
      const recs = readDailyFile(path.join(dailyDir, fileName));
      for (const r of recs) {
        if (r?.id && byId.has(r.id)) continue;
        if (r?.id) byId.set(r.id, true);
        out.push(r);
      }
    }

    // 兼容旧版 token-ledger.ndjson 中的历史记录
    for (const r of readLegacyNdjson()) {
      if (r?.id && byId.has(r.id)) continue;
      if (r?.id) byId.set(r.id, true);
      out.push(r);
    }

    out.sort((a, b) => String(a.ts || "").localeCompare(String(b.ts || "")));
    return out;
  }

  function appendToDailyFile(record) {
    const dateKey = dayKeyFromIso(record.ts);
    const filePath = getDailyFilePath(dateKey);
    const existing = readDailyFile(filePath);
    existing.push(record);
    writeJsonAtomic(filePath, {
      date: dateKey,
      updatedAt: new Date().toISOString(),
      records: existing,
    });
  }

  function recordUsage(entry = {}) {
    const reqId = String(entry.requestId || "").trim();
    const existingRecords = reqId ? readAllNativeRecords() : null;
    if (reqId) {
      const existing = existingRecords.find((r) => r?.requestId && r.requestId === reqId);
      if (existing) {
        return { ...existing, deduped: true, record: existing };
      }
    }

    const ts = entry.ts || new Date().toISOString();
    const usageObj = entry.usage && typeof entry.usage === "object" ? entry.usage : entry;
    const inputTokens = Math.max(0, Number(usageObj.inputTokens ?? usageObj.promptTokens ?? entry.inputTokens) || 0);
    const outputTokens = Math.max(0, Number(usageObj.outputTokens ?? usageObj.completionTokens ?? entry.outputTokens) || 0);
    const cachedTokens = Math.max(0, Number(usageObj.cachedTokens ?? entry.cachedTokens) || 0);
    const cacheWriteTokens = Math.max(0, Number(usageObj.cacheWriteTokens ?? entry.cacheWriteTokens) || 0);
    const reasoningTokens = Math.max(0, Number(usageObj.reasoningTokens ?? entry.reasoningTokens) || 0);
    const totalTokens = Math.max(
      0,
      Number(usageObj.totalTokens ?? entry.totalTokens) || inputTokens + outputTokens
    );
    const projects = currentProjects();
    const tasks = currentTasks();

    // 自动路径归因（若调用方未显式给出 projectId/workspaceId，或提供了 cwd/worktreePath）
    const cwd = String(entry.cwd || entry.worktreePath || "").trim();
    const pathAttr = cwd ? resolveAttributionByPath(cwd, projects, tasks) : null;
    const explicitProject = projects.find((p) => p.id === entry.projectId) || null;
    const explicitWs = explicitProject ? deriveWorkspaceMeta(explicitProject) : null;

    const projectId = String(entry.projectId || pathAttr?.projectId || "unassigned");
    const projectName = String(entry.projectName || explicitProject?.name || pathAttr?.projectName || "未归属工程");
    const workspaceId = String(entry.workspaceId || explicitWs?.workspaceId || pathAttr?.workspaceId || "ws-unassigned");
    const workspaceName = String(entry.workspaceName || explicitWs?.workspaceName || pathAttr?.workspaceName || "未归属工作区");
    const worktreePath = String(entry.worktreePath || pathAttr?.worktreePath || "");
    const taskId = String(entry.taskId || pathAttr?.taskId || "");

    const client = inferClientFromEntry(entry);
    const secretary = isSecretaryRecord({ ...entry, client });
    const isLocalZeroCost = Boolean(entry.isLocalZeroCost || client === "secretary-local");

    const costUsd = computeRecordCostUsd(
      { inputTokens, outputTokens, cachedTokens, cacheWriteTokens },
      entry.model,
      { isLocalZeroCost, customPricing: config.customPricing }
    );

    const record = {
      id: entry.id || `led-${crypto.randomBytes(6).toString("hex")}`,
      ts,
      source: entry.source || (secretary ? "secretary" : "main"),
      channel: entry.channel || (secretary ? "api" : "api"),
      client,
      isSecretary: secretary,
      isLocalZeroCost,
      provider: String(entry.provider || ""),
      model: String(entry.model || ""),
      memberId: String(entry.memberId || ""),
      memberName: String(entry.memberName || ""),
      workspaceId,
      workspaceName,
      projectId,
      projectName,
      cwd,
      worktreePath,
      taskId,
      runId: String(entry.runId || ""),
      turnId: String(entry.turnId || ""),
      requestId: reqId,
      phase: String(entry.phase || ""),
      skillId: String(entry.skillId || ""),
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      costUsd,
    };

    if (isRuntimeRecord(record)) {
      Object.assign(record, {
        channel: "local", inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0,
        cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0,
        latencyMs: Number.isFinite(entry.latencyMs) ? Math.max(0, Math.round(entry.latencyMs)) : 0,
        peakRssBytes: Number.isSafeInteger(entry.peakRssBytes) && entry.peakRssBytes > 0 ? entry.peakRssBytes : null,
      });
    }
    appendToDailyFile(record);

    if (typeof onEvent === "function") {
      const todayKey = dayKeyFromIso(new Date());
      const todayRecs = readDailyFile(getDailyFilePath(todayKey)).filter(r => !isRuntimeRecord(r));
      let todayTokens = 0;
      let todayCostUsd = 0;
      for (const r of todayRecs) {
        todayTokens += Number(r.totalTokens) || 0;
        todayCostUsd += computeRecordCostUsd(r, r.model, {
          isLocalZeroCost: Boolean(r.isLocalZeroCost || inferClientFromEntry(r) === "secretary-local"),
          customPricing: config.customPricing,
          pricingSchedule: config.pricingSchedule,
          date: todayKey,
        });
      }
      let taskWarning = null;
      const task = taskId && tasks.find(t => t.id === taskId && t.projectId === projectId);
      if (task && config.taskTokenWarning && !isRuntimeRecord(record) && record.totalTokens) {
        const records = existingRecords ? [...existingRecords, record] : readAllNativeRecords();
        const report = taskCost({ task, tasks, projects, config, records, addedId: record.id });
        if (report.warning.crossed) {
          taskWarning = { taskId, projectId, runId: report.runId, threshold: report.warning.threshold,
            title: task.title, totalTokens: report.delta.totalTokens };
          onEvent("ledger.task.warning", taskWarning);
        }
      }
      onEvent("ledger.recorded", {
        record, taskWarning,
        today: {
          date: todayKey,
          calls: todayRecs.length,
          tokens: todayTokens,
          costUsd: Number(todayCostUsd.toFixed(6)),
          cost: convertUsdToCurrency(todayCostUsd, config.currency, config.rates),
          currency: config.currency,
          symbol: getCurrencySymbol(config.currency),
        },
      });
    }
    return { ...record, deduped: false, record };
  }

  function scanLocalLogs({ logPaths = null, workspaceRoots = null, force = false } = {}) {
    const projects = currentProjects();
    const tasks = currentTasks();
    const rawRoots = Array.isArray(logPaths) && logPaths.length ? logPaths : config.localLogPaths;
    const genericRoots = [];
    const explicitWsRoots = [];
    for (const item of rawRoots || []) {
      if (!item) continue;
      const client = typeof item === "object" ? String(item.client || "").trim().toLowerCase() : "";
      if (projects.length > 0 && client && WORKSPACE_AI_CLIENTS.has(client) && item.dir) {
        explicitWsRoots.push({ client, dir: item.dir });
      } else {
        genericRoots.push(item);
      }
    }

    const genericRes = genericRoots.length
      ? localScanner.scanDirectories(genericRoots, {
          projects,
          tasks,
          customPricing: config.customPricing,
          force,
        })
      : { filesScanned: 0, records: [], skippedPaths: [] };

    const shouldAutoScanWs =
      enableAutoWorkspaceScan !== null
        ? Boolean(enableAutoWorkspaceScan)
        : Boolean(config.enableWorkspaceAiScan);
    const resolvedWsRoots = Array.isArray(workspaceRoots)
      ? workspaceRoots
      : Array.isArray(workspaceScanRoots)
        ? workspaceScanRoots
        : explicitWsRoots.length
          ? explicitWsRoots
          : shouldAutoScanWs
            ? getDefaultAiWorkspaceRoots()
            : [];

    const wsRes = resolvedWsRoots.length
      ? workspaceAiScanner.scan({
          roots: resolvedWsRoots,
          projects,
          tasks,
          customPricing: config.customPricing,
          force,
        })
      : { filesScanned: 0, records: [], skippedPaths: [], matchedSessions: 0 };

    return {
      filesScanned: (genericRes.filesScanned || 0) + (wsRes.filesScanned || 0),
      workspaceFilesScanned: wsRes.filesScanned || 0,
      workspaceMatchedSessions: wsRes.matchedSessions || 0,
      records: [...(genericRes.records || []), ...(wsRes.records || [])],
      skippedPaths: [...(genericRes.skippedPaths || []), ...(wsRes.skippedPaths || [])],
    };
  }

  function hasThinkingDesktopConfigured() {
    return (config.localLogPaths || []).some(
      (item) => item && typeof item === "object" && String(item.client || "").toLowerCase() === "thinking-desktop"
    );
  }

  function resolveThinkingDesktopApiUrl() {
    if (thinkingDesktopApiUrl === false || thinkingDesktopApiUrl === "") return "";
    if (typeof thinkingDesktopApiUrl === "string" && thinkingDesktopApiUrl.trim()) {
      return thinkingDesktopApiUrl.trim().replace(/\/+$/, "");
    }
    if (process.env.PROJECTSHOW_THINKING_DESKTOP_URL !== undefined) {
      return String(process.env.PROJECTSHOW_THINKING_DESKTOP_URL).trim().replace(/\/+$/, "");
    }
    if (!hasThinkingDesktopConfigured()) return "";
    const port = Number(process.env.THINKING_DESKTOP_PORT) || 7799;
    return `http://127.0.0.1:${port}`;
  }

  function selectHistorySource() {
    const url = resolveThinkingDesktopApiUrl();
    const dirs = config.localLogPaths.filter((item) => item?.client === "thinking-desktop").map((item) => item.dir);
    const key = url ? crypto.createHash("sha256").update(JSON.stringify([url, dirs])).digest("hex") : "";
    if (tdSourceKey === key) return key;
    tdSourceKey = key;
    historyGeneration++;
    tdDays.clear();
    tdRefreshes.clear();
    tdOnline = false;
    if (!key || !fs.existsSync(historyFile)) return key;
    try {
      const saved = JSON.parse(fs.readFileSync(historyFile, "utf8"));
      if (saved.key === key && saved.version === 1) {
        for (const [day, entry] of Object.entries(saved.days || {})) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(day) && Array.isArray(entry?.records) &&
              entry.records.every((r) => r?.origin === "thinking-desktop-api" && toLocalDayKey(r.ts) === day)) {
            tdDays.set(day, entry);
          }
        }
      }
    } catch { /* 缓存损坏时仍可读取接口或原始文件 */ }
    return key;
  }

  async function syncThinkingDesktopLive({ month = "", force = false, timeoutMs = 8000 } = {}) {
    const key = selectHistorySource();
    if (!key) return { ok: false, skipped: true, recordsCount: 0 };
    const normMonth = /^\d{4}-\d{2}$/.test(String(month || "").trim()) ? String(month).trim() : "";
    const cacheKey = normMonth || toLocalDayKey().slice(0, 7);
    const cached = tdRefreshes.get(cacheKey);
    if (tdOnline && !force && cached && Date.now() - cached.fetchedAt < LIVE_TD_TTL_MS) {
      return { ok: true, cached: true, recordsCount: cached.recordsCount };
    }
    const qs = `days=31&includeMonth=1&scope=bound${normMonth ? `&month=${encodeURIComponent(normMonth)}` : ""}`;
    const generation = historyGeneration;
    const fetchedAt = Date.now();
    const payload = await fetchLocalJson(`${resolveThinkingDesktopApiUrl()}/stats/history?${qs}`, timeoutMs);
    if (key !== selectHistorySource() || generation !== historyGeneration) return { ok: false, skipped: true, recordsCount: 0 };
    const coveredDates = extractThinkingDesktopCoveredDates(payload);
    if (!coveredDates.size) {
      tdOnline = false;
      return { ok: false, skipped: false, recordsCount: cached?.recordsCount || 0 };
    }
    const records = parseThinkingDesktopHistoryPayload(payload);
    const daily = new Map([...coveredDates].map((day) => [day, []]));
    for (const record of records) daily.get(toLocalDayKey(record.ts))?.push(record);
    let changed = false;
    for (const [day, rows] of daily) {
      const previous = tdDays.get(day);
      if (previous?.fetchedAt > fetchedAt) continue;
      if (!previous || JSON.stringify(previous.records) !== JSON.stringify(rows)) changed = true;
      tdDays.set(day, { fetchedAt, records: rows });
    }
    tdOnline = true;
    tdRefreshes.set(cacheKey, { fetchedAt: Date.now(), recordsCount: records.length });
    if (changed) {
      try {
        writeJsonAtomic(historyFile, { version: 1, key, days: Object.fromEntries(tdDays) });
      } catch { /* 只读环境保留内存中的结果 */ }
    }
    return { ok: true, cached: false, recordsCount: records.length, coveredDays: coveredDates.size };
  }

  // A full history read can take tens of seconds. Serve the last reconciled
  // snapshot promptly and let concurrent consumers share the pending refresh.
  async function refreshForRead({ month = "", fresh = false } = {}) {
    if (!selectHistorySource()) return false;
    const key = historyGeneration + ":" + (month || toLocalDayKey().slice(0, 7));
    let pending = pendingReads.get(key);
    if (!pending) {
      pending = syncThinkingDesktopLive({ month, force: fresh, timeoutMs: 45000 })
        .then(() => false, () => false)
        .finally(() => pendingReads.delete(key));
      pendingReads.set(key, pending);
    }
    if (fresh) return pending;
    let timer;
    try {
      return await Promise.race([pending, new Promise(resolve => {
        timer = setTimeout(() => resolve(true), tdDays.size ? 250 : 1500);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  function getCachedThinkingDesktopLive() {
    selectHistorySource();
    return {
      records: [...tdDays.values()].flatMap((entry) => entry.records),
      coveredDates: new Set(tdDays.keys()),
    };
  }

  function loadMergedRecords({ includeLocalLogs = null, localLogPaths = null, forceScan = false } = {}) {
    const nativeRecords = readAllNativeRecords();
    const hasWsScan =
      Array.isArray(workspaceScanRoots)
        ? workspaceScanRoots.length > 0
        : enableAutoWorkspaceScan !== null
          ? Boolean(enableAutoWorkspaceScan)
          : Boolean(config.enableWorkspaceAiScan);
    const liveTd = getCachedThinkingDesktopLive();
    const hasLiveTd = liveTd.records.length > 0 || liveTd.coveredDates.size > 0;
    const shouldFuse =
      includeLocalLogs !== null
        ? Boolean(includeLocalLogs)
        : Boolean((config.enableLocalLogFusion && (config.localLogPaths.length > 0 || hasLiveTd)) || hasWsScan);
    if (!shouldFuse) {
      return {
        records: nativeRecords, nativeRecords, cliRecords: [],
        referenceRecords: [],
        fusionStats: {
          enabled: false,
          thinkingDesktopSource: "none",
          filesScanned: 0,
          workspaceFilesScanned: 0,
          workspaceMatchedSessions: 0,
          skippedPaths: [],
          nativeCount: nativeRecords.length,
          localLogCount: 0,
          referenceCount: 0,
          dedupedCount: 0,
          mergedCount: nativeRecords.length,
        },
      };
    }
    const scanRes = scanLocalLogs({ logPaths: localLogPaths, force: forceScan });
    // Thinking Desktop 每日真实账目作为总览总额基准（实时 /stats/history 优先，覆盖磁盘 stats-*.json 的虚高值）
    const diskReferenceRecords = [];
    const cliRecords = [];
    for (const rec of scanRes.records || []) {
      if (rec?.origin === "thinking-desktop-stats" || rec?.origin === "thinking-desktop-api" || rec?.isReference) {
        diskReferenceRecords.push(rec);
      } else {
        cliRecords.push(rec);
      }
    }
    const referenceRecords = mergeThinkingDesktopReferenceRecords(
      liveTd.records,
      diskReferenceRecords,
      liveTd.coveredDates
    );
    const thinkingDesktopSource = hasLiveTd
      ? (tdOnline ? "live-api" : "cached-api")
      : diskReferenceRecords.length > 0
        ? "disk-stats"
        : "none";
    const fused = referenceRecords.length || liveTd.coveredDates.size
      ? reconcileThinkingDesktopRecords(nativeRecords, cliRecords, referenceRecords, {
          coveredDates: liveTd.coveredDates,
          customPricing: config.customPricing,
          pricingSchedule: config.pricingSchedule,
        })
      : mergeAndDeduplicateRecords(nativeRecords, cliRecords);
    return {
      records: fused.records, nativeRecords, cliRecords,
      referenceRecords,
      fusionStats: {
        enabled: true,
        thinkingDesktopSource,
        filesScanned: scanRes.filesScanned,
        workspaceFilesScanned: scanRes.workspaceFilesScanned || 0,
        workspaceMatchedSessions: scanRes.workspaceMatchedSessions || 0,
        skippedPaths: scanRes.skippedPaths || [],
        referenceCount: referenceRecords.length,
        ...fused.stats,
      },
    };
  }

  function getSummary({
    projectId = "",
    workspaceId = "",
    client = "",
    month = "",
    startDate = "",
    endDate = "",
    includeLocalLogs = null,
    localLogPaths = null,
  } = {}) {
    const { records, referenceRecords, fusionStats } = loadMergedRecords({ includeLocalLogs, localLogPaths });
    const summary = analyzeLedgerRecords(records, {
      projects: currentProjects(),
      tasks: currentTasks(),
      currency: config.currency,
      rates: config.rates,
      usdToCnyRate: config.rates.CNY,
      customPricing: config.customPricing,
      pricingSchedule: config.pricingSchedule,
      projectId,
      workspaceId,
      client,
      month,
      startDate,
      endDate,
    });
    const thinkingDesktopReference = analyzeThinkingDesktopReference(referenceRecords, {
      currency: config.currency,
      rates: config.rates,
      usdToCnyRate: config.rates.CNY,
      customPricing: config.customPricing,
      pricingSchedule: config.pricingSchedule,
      startDate,
      endDate,
      compareTotals: summary.totals,
    });
    return {
      ...summary,
      thinkingDesktopReference,
      fusionStats,
      dailyFiles: listDailyFiles(),
    };
  }

  function getTaskCost(taskId, { projectId, runId, loaded } = {}) {
    const tasks = currentTasks();
    const task = tasks.find(t => t.id === taskId && (!projectId || projectId === t.projectId));
    if (!task) throw Object.assign(new Error("未找到对应工程的任务"), { statusCode: 404 });
    // Daily reconciliation loses task identity. Use exact, deduplicated sources here.
    const { nativeRecords, cliRecords } = loaded || loadMergedRecords();
    return taskCost({ task, tasks, projects: currentProjects(), config, records: nativeRecords, cliRecords, runId });
  }

  async function getSecretarySnapshot({ taskId, projectId, runId, fresh = false } = {}) {
    const refreshing = await refreshForRead({ fresh });
    const loaded = loadMergedRecords();
    const date = toLocalDayKey();
    const summary = analyzeLedgerRecords(loaded.records, {
      projects: currentProjects(), tasks: currentTasks(), currency: config.currency,
      rates: config.rates, usdToCnyRate: config.rates.CNY, customPricing: config.customPricing,
      pricingSchedule: config.pricingSchedule,
      startDate: date, endDate: date,
    });
    const compact = ({ totalTokens, cost, calls }) => ({ totalTokens, cost, calls });
    return {
      date, currency: summary.currency, source: loaded.fusionStats.thinkingDesktopSource, refreshing,
      overview: compact(summary.totals),
      partitions: summary.byProject.map(p => ({
        id: p.projectId, name: p.projectName, ...compact(p),
      })),
      localSecretary: summary.localSecretary,
      task: taskId ? getTaskCost(taskId, { projectId, runId, loaded }) : null,
    };
  }

  function getCalendar({
    month = "",
    projectId = "",
    workspaceId = "",
    client = "",
    includeLocalLogs = null,
  } = {}) {
    const summary = getSummary({ month, projectId, workspaceId, client, includeLocalLogs });
    return {
      currency: summary.currency,
      symbol: summary.symbol,
      month: summary.calendar.month,
      calendar: summary.calendar,
      totals: summary.totals,
    };
  }

  function clearRecords() {
    historyGeneration++;
    tdDays.clear();
    tdRefreshes.clear();
    tdOnline = false;
    try { fs.unlinkSync(historyFile); } catch { /* 文件可能不存在 */ }
    for (const fileName of listDailyFiles()) {
      try {
        fs.unlinkSync(path.join(dailyDir, fileName));
      } catch {
        // ignore
      }
    }
    if (fs.existsSync(legacyNdjsonFile)) {
      try {
        fs.unlinkSync(legacyNdjsonFile);
      } catch {
        // ignore
      }
    }
    if (typeof onEvent === "function") onEvent("ledger.cleared", {});
    return { ok: true };
  }

  return {
    getConfig,
    updateConfig,
    recordUsage,
    getTaskCost,
    getSecretarySnapshot,
    getSummary,
    getCalendar,
    scanLocalLogs,
    syncThinkingDesktopLive,
    refreshForRead,
    recalculate: recalculateNativeRecords,
    clearRecords,
    readAllRecords: readAllNativeRecords,
  };
}
