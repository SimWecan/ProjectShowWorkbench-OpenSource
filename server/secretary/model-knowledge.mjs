// T1. Model cards are data only. No prompt text, executables or credentials
// from an imported file are carried into the member directory.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { scrubSecrets } from "../core/protocol.mjs";

export const dimensions = Object.freeze(["planning", "coding", "refactor", "debugging", "review", "research", "ui_design", "writing"]);
export const levels = Object.freeze(["none", "low", "medium", "high"]);
export const QUOTA_STATUSES = Object.freeze(["ample", "tight", "exhausted"]);
export const QUOTA_STATUS_LABELS = Object.freeze({
  ample: "充裕",
  tight: "紧张",
  exhausted: "耗尽",
  normal: "正常",
});
export const QUOTA_ABUNDANCE_BY_STATUS = Object.freeze({
  ample: 95,
  tight: 20,
  exhausted: 0,
});
const QUOTA_SOURCES = new Set(["card", "settings", "chat", "api", "manual"]);
const profileFields = ["quality", "speed", "priceIndex"];
const billingTypes = ["subscription_ample", "subscription_capped", "pay_per_token"];
// Relative priors from the local counterfactual examples. Never currency or measured usage.
const defaults = [
  { id: "ample", name: "订阅额度充裕（参考值）", billing: "subscription_ample", priceIndex: 0, quotaAbundance: 95 },
  { id: "capped", name: "订阅额度有限（参考值）", billing: "subscription_capped", priceIndex: 5, quotaAbundance: 20 },
];
export const knowledgeSchema = {
  dimensions, levels, profileFields, billingTypes, scoreRange: [0, 10], quotaRange: [0, 100],
  markdown: {
    models: ["id", "name", "brand", ...dimensions],
    thinkingProfiles: ["modelId", "level", ...profileFields],
    subscriptionPlans: ["id", "name", "brand", "modelId", "billing", "priceIndex", "quotaAbundance"],
  },
};

function reject(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}
function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) reject(field + " 必须是对象");
  return value;
}
function text(value, field) {
  if (typeof value !== "string" || !value.trim() || value.length > 96 ||
      /[\x00-\x1f\x7f]/.test(value) || scrubSecrets(value) !== value || /\bps_[a-f0-9]{48}\b/i.test(value)) {
    reject(field + " 无效或含敏感信息");
  }
  return value.trim();
}
function id(value, field = "id") {
  const key = text(value, field);
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.:/+-]*$/u.test(key)) reject(field + " 格式错误");
  return key;
}
function score(value, field, max = 10) {
  if (!Number.isFinite(value) || value < 0 || value > max) reject(field + " 必须在 0–" + max + " 之间");
  return value;
}
function scores(value, keys, field) {
  object(value, field);
  if (Object.keys(value).length !== keys.length) reject(field + " 需要 " + keys.join(", "));
  return Object.fromEntries(keys.map(k => [k, score(value[k], field + "." + k)]));
}
function rows(value, normalize) {
  if (!Array.isArray(value) || value.length > 256) reject("每类最多 256 条记录");
  const normalized = value.map(normalize);
  if (new Set(normalized.map(r => r.id)).size !== normalized.length) reject("同类记录的 id 不可重复");
  return normalized;
}
function modelCard(raw) {
  const m = object(raw, "model");
  const profiles = object(m.thinkingProfiles, "thinkingProfiles");
  if (Object.keys(profiles).length !== levels.length) reject("需要四档 thinkingProfiles");
  return {
    id: id(m.id), name: text(m.name ?? m.id, "模型名"),
    ...(m.brand ? { brand: id(m.brand, "brand") } : {}),
    capabilities: scores(m.capabilities, dimensions, "capabilities"),
    thinkingProfiles: Object.fromEntries(levels.map(level => [
      level, scores(profiles[level], profileFields, "thinkingProfiles." + level),
    ])),
  };
}
function plan(raw) {
  const p = object(raw, "subscriptionPlan");
  if (!billingTypes.includes(p.billing)) reject("订阅计费类型无效");
  return {
    id: id(p.id), name: text(p.name, "订阅方案名"), billing: p.billing,
    ...(p.brand ? { brand: id(p.brand, "brand") } : {}),
    ...(p.modelId ? { modelId: id(p.modelId, "modelId") } : {}),
    priceIndex: score(p.priceIndex, "priceIndex"),
    quotaAbundance: score(p.quotaAbundance, "quotaAbundance", 100),
  };
}
function json(source) {
  try { return JSON.parse(source); } catch { reject("模型认知包 JSON 格式错误"); }
}

// Markdown accepts one fenced JSON document, or named pipe tables with column
// names from knowledgeSchema. Empty optional columns may be omitted.
function markdown(source) {
  const fences = [...source.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gim)];
  if (fences.length > 1) reject("Markdown 只允许一个 JSON 代码块");
  if (fences.length) return json(fences[0][1]);
  const tables = { models: [], thinkingProfiles: [], subscriptionPlans: [] };
  const numeric = new Set([...dimensions, ...profileFields, "quotaAbundance"]);
  let section, headers;
  for (const line of source.split(/\r?\n/).map(s => s.trim())) {
    if (line.startsWith("#")) {
      section = line.replace(/^#+\s*/, "");
      headers = null;
      continue;
    }
    if (!line.startsWith("|")) continue;
    if (!Object.hasOwn(tables, section)) reject("Markdown 表格缺少有效章节名");
    const cells = line.slice(1).replace(/\|$/, "").split("|").map(s => s.trim());
    if (!headers) {
      if (new Set(cells).size !== cells.length || cells.some(k => !knowledgeSchema.markdown[section].includes(k))) {
        reject("Markdown 表头无效");
      }
      headers = cells;
      continue;
    }
    if (cells.length !== headers.length) reject("Markdown 表格列数不一致");
    if (cells.every(s => /^:?-+:?$/.test(s))) continue;
    const record = {};
    headers.forEach((key, i) => {
      if (!cells[i]) return;
      if (numeric.has(key) && !/^\d+(?:\.\d+)?$/.test(cells[i])) reject(key + " 必须是数字");
      record[key] = numeric.has(key) ? Number(cells[i]) : cells[i];
    });
    tables[section].push(record);
  }
  const cards = new Map();
  for (const m of tables.models) {
    m.capabilities = Object.fromEntries(dimensions.map(k => [k, m[k]]));
    m.thinkingProfiles = {};
    cards.set(m.id, m);
  }
  for (const { modelId, level, ...profile } of tables.thinkingProfiles) {
    const card = cards.get(modelId);
    if (!card || !levels.includes(level) || card.thinkingProfiles[level]) reject("思考档位重复或无法匹配模型");
    card.thinkingProfiles[level] = profile;
  }
  return tables;
}

export function parseModelKnowledge(input) {
  if (typeof input === "string") {
    const source = input.trim();
    if (Buffer.byteLength(source) > 1024 * 1024) reject("认知包超过 1 MiB", 413);
    input = source.startsWith("{") ? json(source) : markdown(source);
  }
  object(input, "认知包");
  if (input.version !== undefined && input.version !== 1) reject("不支持的认知包版本");
  const models = rows(input.models ?? [], modelCard);
  const subscriptionPlans = rows(input.subscriptionPlans ?? [], plan);
  if (!models.length && !subscriptionPlans.length) reject("认知包为空");
  return { version: 1, models, subscriptionPlans };
}

function mergeItems(previous, incoming) {
  const all = new Map(previous.map(item => [item.id, item]));
  for (const item of incoming) all.set(item.id, item);
  if (all.size > 256) reject("认知库容量超限");
  return [...all.values()];
}

function optionalText(value, field, maxLen = 96) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > maxLen ||
      /[\x00-\x1f\x7f]/.test(value) || scrubSecrets(value) !== value || /\bps_[a-f0-9]{48}\b/i.test(value)) {
    reject(field + " 无效或含敏感信息");
  }
  return value.trim();
}

export function normalizeQuotaStatus(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim().toLowerCase();
  if (!raw || ["normal", "reset", "clear", "default", "正常", "默认", "复原", "恢复", "恢复正常", "清除", "重置"].includes(raw)) {
    return null;
  }
  if (["ample", "plenty", "abundant", "充裕", "充足", "宽裕", "富余"].includes(raw)) return "ample";
  if (["tight", "low", "limited", "warning", "紧张", "偏紧", "有限", "告急", "快用完", "不多"].includes(raw)) return "tight";
  if (["exhausted", "depleted", "empty", "rate_limited", "耗尽", "用完", "用尽", "没额度", "无额度", "见底", "限流", "已满"].includes(raw)) return "exhausted";
  reject("额度状态仅支持 ample（充裕）/ tight（紧张）/ exhausted（耗尽）或 normal（复原）");
}

export function normalizeRecoverAt({ recoverAt = null, recoverInMinutes = null, now = Date.now() } = {}) {
  const hasAt = recoverAt !== undefined && recoverAt !== null && String(recoverAt).trim() !== "";
  const hasMins = recoverInMinutes !== undefined && recoverInMinutes !== null && String(recoverInMinutes).trim() !== "";
  if (!hasAt && !hasMins) return null;
  if (hasMins) {
    const mins = Number(recoverInMinutes);
    if (!Number.isFinite(mins) || mins <= 0 || mins > 43200) {
      reject("恢复时长必须在 0–43200 分钟之间");
    }
    return new Date(now + Math.round(mins * 60_000)).toISOString();
  }
  const ts = typeof recoverAt === "number" ? recoverAt : Date.parse(String(recoverAt).trim());
  if (!Number.isFinite(ts)) reject("恢复时间格式无效，请使用 ISO 时间或相对分钟数");
  return new Date(ts).toISOString();
}

export function resolveEffectiveQuotaFeedback(entry, now = Date.now()) {
  if (!entry || typeof entry !== "object") {
    return { active: false, recovered: false, status: "normal", label: QUOTA_STATUS_LABELS.normal, quotaAbundance: null, recoverAt: null, remainingMs: null };
  }
  if (!QUOTA_STATUSES.includes(entry.status)) {
    return { active: false, recovered: false, status: "normal", label: QUOTA_STATUS_LABELS.normal, quotaAbundance: null, recoverAt: null, remainingMs: null };
  }
  const recoverTs = entry.recoverAt ? Date.parse(entry.recoverAt) : NaN;
  if (Number.isFinite(recoverTs) && recoverTs <= now) {
    return {
      active: false,
      recovered: true,
      status: "normal",
      label: QUOTA_STATUS_LABELS.normal,
      quotaAbundance: null,
      recoverAt: entry.recoverAt,
      remainingMs: 0,
      entry,
    };
  }
  return {
    active: true,
    recovered: false,
    status: entry.status,
    label: QUOTA_STATUS_LABELS[entry.status],
    quotaAbundance: QUOTA_ABUNDANCE_BY_STATUS[entry.status],
    recoverAt: entry.recoverAt || null,
    remainingMs: Number.isFinite(recoverTs) ? Math.max(0, recoverTs - now) : null,
    note: entry.note || "",
    source: entry.source || "manual",
    updatedAt: entry.updatedAt || null,
    entry,
  };
}

function parseRelativeOrClockRecoverAt(textValue, now = Date.now()) {
  const isoMatch = textValue.match(/\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
  if (isoMatch) {
    const ts = Date.parse(isoMatch[1]);
    if (Number.isFinite(ts)) return new Date(ts).toISOString();
  }
  if (/半\s*(?:个)?\s*小时(?:后|之后|左右|恢复)?/.test(textValue)) {
    return new Date(now + 30 * 60_000).toISOString();
  }
  const relMatch = textValue.match(/(\d+(?:\.\d+)?)\s*(?:个)?\s*(分钟|分|mins?|m|小时|钟头|hrs?|h|天|日|days?|d)\s*(?:后|之后|左右|恢复|复原|重置)?/i);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    if (Number.isFinite(amount) && amount > 0) {
      let multMs = 60_000;
      if (/^(?:小时|钟头|hrs?|h)$/.test(unit)) multMs = 3_600_000;
      else if (/^(?:天|日|days?|d)$/.test(unit)) multMs = 86_400_000;
      const ms = Math.min(43200 * 60_000, Math.round(amount * multMs));
      return new Date(now + ms).toISOString();
    }
  }
  const clockMatch = textValue.match(/(明天|次日|后天|今晚|今天)?\s*(\d{1,2})\s*[:：点时]\s*(\d{1,2})?\s*(?:分)?(?=\s*(?:恢复|复原|重置|可用|刷新|$|[，。,.!！；;]))/);
  if (clockMatch) {
    const dayHint = clockMatch[1] || "";
    const hour = Number(clockMatch[2]);
    const minute = clockMatch[3] ? Number(clockMatch[3]) : 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const target = new Date(now);
      target.setSeconds(0, 0);
      target.setHours(hour, minute, 0, 0);
      if (dayHint === "明天" || dayHint === "次日") target.setDate(target.getDate() + 1);
      else if (dayHint === "后天") target.setDate(target.getDate() + 2);
      else if (target.getTime() <= now && dayHint !== "今天") target.setDate(target.getDate() + 1);
      return target.toISOString();
    }
  }
  return null;
}

/**
 * 离线自然语言解析智能助手对话中的人工额度反馈（零第三方网络请求）。
 * 示例："@Codex 额度耗尽，2小时后恢复"、"Claude 额度紧张 30分钟后恢复"、"Gemini 额度充裕"、"重置 Codex 额度"
 */
export function parseQuotaFeedbackCommand(message, members = [], { now = Date.now() } = {}) {
  const raw = String(message || "").trim();
  if (!raw || raw.length > 240) return null;
  if (/[？?]$/.test(raw) && /(怎么|如何|多少|为什么|啥|什么)/.test(raw)) return null;

  const hasQuotaKeyword = /(?:额度|配额|用量|次数|限流|rate\s*limit|quota)/i.test(raw);
  if (!hasQuotaKeyword) return null;

  let status = undefined;
  let reset = false;
  if (/(?:清除|重置|取消|解除|恢复正常|已恢复|复原|改回正常|设回正常|reset|clear)/i.test(raw) && !/(?:耗尽|紧张|充裕|充足|宽裕|偏紧|有限|用完|用尽|没额度|无额度|见底|限流)/.test(raw)) {
    status = null;
    reset = true;
  } else if (/(?:耗尽|用完|用尽|没额度|无额度|见底|已满|打满|触顶|被限流|限流了|限流|exhausted|depleted)/i.test(raw)) {
    status = "exhausted";
  } else if (/(?:紧张|偏紧|有限|告急|快用完|不多|较少|吃紧|tight|low)/i.test(raw)) {
    status = "tight";
  } else if (/(?:充裕|充足|宽裕|富余|满血|ample|plenty|abundant)/i.test(raw)) {
    status = "ample";
  } else if (/(?:恢复正常|恢复了|已恢复|复原|normal)/i.test(raw)) {
    status = null;
    reset = true;
  }
  if (status === undefined) return null;

  const executable = (Array.isArray(members) ? members : []).filter((m) => m && m.id && m.kind !== "mcp");
  const lower = raw.toLowerCase();
  const mentionMatches = [...raw.matchAll(/@([\p{L}\p{N}_.:/-]+)/gu)].map((m) => m[1].toLowerCase());
  const ranked = [];
  for (const m of executable) {
    const idLower = String(m.id || "").toLowerCase();
    const nameLower = String(m.name || "").toLowerCase();
    const brandLower = String(m.brand || "").toLowerCase();
    let priority = 0;
    if (mentionMatches.some((tok) => tok === nameLower || tok === idLower)) priority = 100;
    else if (nameLower && lower.includes(nameLower)) priority = 80 + Math.min(15, nameLower.length);
    else if (idLower && lower.includes(idLower)) priority = 70;
    else if (brandLower && brandLower !== "custom" && lower.includes(brandLower)) priority = 50;
    if (priority > 0) {
      ranked.push({ member: m, priority: priority + (m.hiddenCard ? -5 : 5) });
    }
  }
  ranked.sort((a, b) => b.priority - a.priority);
  const recoverAt = reset ? null : parseRelativeOrClockRecoverAt(raw, now);
  if (!ranked.length) {
    return { matched: true, missingMember: true, status, reset, recoverAt };
  }
  const target = ranked[0].member;
  return {
    matched: true,
    missingMember: false,
    member: target,
    memberId: target.id,
    memberName: target.name,
    status,
    reset,
    recoverAt,
    note: optionalText(raw.slice(0, 96), "备注"),
  };
}

function normalizeQuotaEntry(raw) {
  const row = object(raw, "quotaFeedback");
  const status = normalizeQuotaStatus(row.status);
  if (!status) reject("quotaFeedback.status 无效");
  const recoverAt = row.recoverAt ? normalizeRecoverAt({ recoverAt: row.recoverAt }) : null;
  const source = QUOTA_SOURCES.has(row.source) ? row.source : "manual";
  return {
    memberId: text(row.memberId, "成员 id"),
    status,
    ...(recoverAt ? { recoverAt } : {}),
    ...(row.note ? { note: optionalText(row.note, "额度备注") } : {}),
    source,
    updatedAt: text(row.updatedAt, "更新时间"),
  };
}

export function createModelKnowledgeStore({ dataDir, now = () => Date.now() }) {
  const file = path.join(dataDir, "model-knowledge.json");
  let state = { version: 1, models: [], subscriptionPlans: defaults, bindings: [], quotaFeedback: [] };
  let fileSig = null;

  function statSig() {
    try {
      const st = fs.statSync(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  function loadFromDisk(strict = true) {
    if (!fs.existsSync(file)) {
      fileSig = null;
      return;
    }
    try {
      const raw = json(fs.readFileSync(file, "utf8"));
      const catalog = parseModelKnowledge(raw);
      validatePlans(catalog.models, catalog.subscriptionPlans);
      const bindings = (Array.isArray(raw.bindings) ? raw.bindings : []).map(row => {
        const selected = catalog.subscriptionPlans.find(p => p.id === row.planId);
        if (!selected || !matches(selected, row.brand, catalog.models)) reject("无效的订阅记录");
        return { memberId: text(row.memberId, "成员 id"), brand: text(row.brand, "品牌"),
          createdAt: text(row.createdAt, "创建时间"), ...pricing(selected) };
      });
      const quotaFeedback = (Array.isArray(raw.quotaFeedback) ? raw.quotaFeedback : []).map(normalizeQuotaEntry);
      state = { ...catalog, bindings, quotaFeedback };
      fileSig = statSig();
    } catch {
      if (strict) reject("无法读取 model-knowledge.json，请检查本机认知库", 500);
    }
  }

  function syncFromDisk() {
    const currentSig = statSig();
    if (currentSig !== fileSig) loadFromDisk(false);
  }

  // Pricing always comes from the plan, including after restart. Never trust
  // arbitrary extra fields from the sidecar or overwrite an unreadable file.
  loadFromDisk(true);
  function commit(next) {
    const temp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(next) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, file);
      state = next;
      fileSig = statSig();
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  function catalog() {
    syncFromDisk();
    const { version, models, subscriptionPlans } = state;
    return structuredClone({ version, models, subscriptionPlans });
  }
  function validatePlans(models, subscriptionPlans) {
    for (const p of subscriptionPlans) {
      const m = models.find(m => m.id === p.modelId);
      if (p.modelId && !m) reject("订阅方案引用了未知模型");
      if (m?.brand && p.brand && m.brand !== p.brand) reject("订阅方案与模型品牌不一致");
    }
  }
  function importPack(input) {
    syncFromDisk();
    const pack = parseModelKnowledge(input);
    const models = mergeItems(state.models, pack.models);
    const subscriptionPlans = mergeItems(state.subscriptionPlans, pack.subscriptionPlans);
    validatePlans(models, subscriptionPlans);
    // Re-importing a plan updates its scores, without changing a member's provider or model.
    const bindings = state.bindings.map(b => {
      const current = subscriptionPlans.find(p => p.id === b.planId);
      if (!current || current.modelId !== b.modelId || !matches(current, b.brand, models)) {
        reject("该方案已有成员使用，变更品牌或模型请使用新 id", 409);
      }
      return { ...b, ...pricing(current) };
    });
    commit({ ...state, models, subscriptionPlans, bindings });
    return catalog();
  }
  function matches(p, brand, models = state.models) {
    const provider = p.brand || models.find(m => m.id === p.modelId)?.brand;
    return !provider || provider === brand;
  }
  function pricing(p) {
    return { planId: p.id, ...(p.modelId ? { modelId: p.modelId } : {}),
      billing: p.billing, priceIndex: p.priceIndex, quotaAbundance: p.quotaAbundance };
  }
  function plans(member) {
    syncFromDisk();
    return state.subscriptionPlans.filter(p => matches(p, member.brand));
  }
  function pick(member, planId) {
    if (member.kind !== "gui") reject("仅 GUI 成员支持订阅方案");
    const selected = plans(member).find(p => p.id === planId);
    if (!selected) reject("订阅方案不存在或与成员品牌不匹配");
    return selected;
  }
  function bind(member, planId) {
    syncFromDisk();
    const bindings = state.bindings.filter(b => b.memberId !== member.id);
    if (planId !== null) bindings.push({ memberId: text(member.id, "成员 id"), brand: text(member.brand, "品牌"),
      createdAt: text(member.createdAt, "创建时间"), ...pricing(pick(member, planId)) });
    if (planId !== null || bindings.length !== state.bindings.length) commit({ ...state, bindings });
  }
  function setQuotaFeedback(memberOrId, input = {}) {
    syncFromDisk();
    const memberObj = typeof memberOrId === "object" && memberOrId ? memberOrId : null;
    if (memberObj?.kind === "mcp") reject("MCP 只读成员不支持额度状态录入");
    const memberId = text(memberObj ? memberObj.id : memberOrId, "成员 id");
    const currentNow = now();
    const status = normalizeQuotaStatus(input?.status);
    const remaining = (state.quotaFeedback || []).filter((entry) => {
      if (entry.memberId === memberId) return false;
      return resolveEffectiveQuotaFeedback(entry, currentNow).active;
    });
    let saved = null;
    if (status) {
      const recoverAt = normalizeRecoverAt({
        recoverAt: input?.recoverAt,
        recoverInMinutes: input?.recoverInMinutes,
        now: currentNow,
      });
      const note = optionalText(input?.note, "额度备注");
      const source = QUOTA_SOURCES.has(input?.source) ? input.source : "manual";
      saved = {
        memberId,
        status,
        ...(recoverAt ? { recoverAt } : {}),
        ...(note ? { note } : {}),
        source,
        updatedAt: new Date(currentNow).toISOString(),
      };
      remaining.push(saved);
    }
    if (saved || remaining.length !== (state.quotaFeedback || []).length) {
      commit({ ...state, quotaFeedback: remaining });
    }
    const resolved = resolveEffectiveQuotaFeedback(saved, currentNow);
    return {
      memberId,
      status: resolved.status,
      label: resolved.label,
      active: resolved.active,
      recovered: resolved.recovered,
      quotaAbundance: resolved.quotaAbundance,
      recoverAt: resolved.recoverAt,
      note: saved?.note || "",
      source: saved?.source || "manual",
      updatedAt: saved?.updatedAt || null,
    };
  }
  function clearQuotaFeedback(memberOrId) {
    return setQuotaFeedback(memberOrId, { status: null });
  }
  function getQuotaFeedback(memberId, at = now()) {
    syncFromDisk();
    const entry = (state.quotaFeedback || []).find((row) => row.memberId === memberId) || null;
    const resolved = resolveEffectiveQuotaFeedback(entry, at);
    return resolved.active ? {
      memberId,
      status: resolved.status,
      label: resolved.label,
      quotaAbundance: resolved.quotaAbundance,
      recoverAt: resolved.recoverAt,
      remainingMs: resolved.remainingMs,
      note: resolved.note,
      source: resolved.source,
      updatedAt: resolved.updatedAt,
    } : null;
  }
  function listQuotaFeedback(at = now()) {
    syncFromDisk();
    return (state.quotaFeedback || [])
      .map((entry) => {
        const resolved = resolveEffectiveQuotaFeedback(entry, at);
        if (!resolved.active) return null;
        return {
          memberId: entry.memberId,
          status: resolved.status,
          label: resolved.label,
          quotaAbundance: resolved.quotaAbundance,
          recoverAt: resolved.recoverAt,
          remainingMs: resolved.remainingMs,
          note: resolved.note,
          source: resolved.source,
          updatedAt: resolved.updatedAt,
        };
      })
      .filter(Boolean);
  }
  function decorate(member, { now: overrideNow } = {}) {
    syncFromDisk();
    const {
      quotaStatus: _prevQuotaStatus,
      quotaFeedback: prevQuotaFeedback,
      ...baseMember
    } = member;
    const b = baseMember.kind === "gui" && state.bindings.find(row =>
      row.memberId === baseMember.id && row.createdAt === baseMember.createdAt && row.brand === baseMember.brand);
    const card = state.models.find(m => m.id === (b?.modelId || baseMember.model) && (!m.brand || m.brand === baseMember.brand));
    const at = typeof overrideNow === "number" ? overrideNow : now();
    const rawFb = (state.quotaFeedback || []).find(row => row.memberId === baseMember.id) || null;
    const effective = resolveEffectiveQuotaFeedback(rawFb, at);
    const clonedCard = card ? structuredClone(card) : null;
    const prevBaseQuota = prevQuotaFeedback && Object.hasOwn(prevQuotaFeedback, "baseQuotaAbundance")
      ? prevQuotaFeedback.baseQuotaAbundance
      : undefined;
    if (!effective.active && prevBaseQuota !== undefined) {
      if (prevBaseQuota === null) delete baseMember.quotaAbundance;
      else baseMember.quotaAbundance = prevBaseQuota;
    }
    const baseQuotaAbundance = b
      ? b.quotaAbundance
      : (prevBaseQuota !== undefined
        ? prevBaseQuota
        : (Number.isFinite(Number(baseMember.quotaAbundance)) ? Number(baseMember.quotaAbundance) : null));
    let quotaPatch = {};
    if (effective.active) {
      const effectiveQuotaAbundance = effective.status === "ample"
        ? (baseQuotaAbundance === 0 ? 0 : baseQuotaAbundance != null
          ? Math.max(baseQuotaAbundance, QUOTA_ABUNDANCE_BY_STATUS.ample) : QUOTA_ABUNDANCE_BY_STATUS.ample)
        : effective.status === "tight"
          ? (baseQuotaAbundance != null ? Math.min(baseQuotaAbundance, QUOTA_ABUNDANCE_BY_STATUS.tight) : QUOTA_ABUNDANCE_BY_STATUS.tight)
          : QUOTA_ABUNDANCE_BY_STATUS.exhausted;
      if (clonedCard) clonedCard.quotaAbundance = effectiveQuotaAbundance;
      quotaPatch = {
        quotaAbundance: effectiveQuotaAbundance,
        quotaStatus: effective.status,
        quotaFeedback: {
          status: effective.status,
          label: effective.label,
          recoverAt: effective.recoverAt,
          remainingMs: effective.remainingMs,
          note: effective.note,
          source: effective.source,
          updatedAt: effective.updatedAt,
          baseQuotaAbundance,
          effectiveQuotaAbundance,
        },
      };
    }
    return {
      ...baseMember,
      ...(clonedCard ? { modelKnowledge: clonedCard } : {}),
      ...(b ? {
        subscriptionPlanId: b.planId,
        billing: b.billing,
        priceIndex: b.priceIndex,
        quotaAbundance: b.quotaAbundance,
      } : {}),
      ...quotaPatch,
    };
  }
  return {
    catalog,
    importPack,
    plans,
    pick,
    bind,
    setQuotaFeedback,
    clearQuotaFeedback,
    getQuotaFeedback,
    listQuotaFeedback,
    decorate,
  };
}

// Only cards created here can change a subscription. Ordinary MCP choices and
// notifications never carry authority to write a member's billing attributes.
export function createSubscriptionPrompts({ store, broker, registry, changed }) {
  const pending = new Map();
  function cancel(memberId) {
    for (const [key, entry] of pending) {
      if (entry.member.id !== memberId) continue;
      pending.delete(key);
      broker.resolve(key, { action: "cancel" });
    }
  }
  function ask(member, offset = 0) {
    if (member.kind !== "gui") reject("仅 GUI 成员支持订阅方案");
    cancel(member.id);
    const plans = store.plans(member);
    const options = new Map(plans.slice(offset, offset + 6).map(p => [
      p.name + " [" + p.id + "] · " + p.priceIndex + " / " + p.quotaAbundance, p.id,
    ]));
    if (plans.length > 6) options.set("下一页", offset + 6 < plans.length ? offset + 6 : 0);
    options.set("暂不设置", null);
    const { record, waitPromise } = broker.createRequest({
      kind: "choice", clientId: member.name, channelMode: "notify_only", risk: "low",
      title: "选择 GUI 订阅方案", timeoutMs: 30 * 60_000,
      detail: "方案后的数字为边际费用分（0–10）/ 额度充裕度（0–100）。参考值仅用于估算。",
      options: [...options.keys()],
    });
    pending.set(record.requestId, { member, options, record });
    waitPromise.then(() => pending.delete(record.requestId));
    return record;
  }
  function refresh() {
    const ids = [...pending.values()].map(entry => entry.member.id);
    for (const id of ids) {
      const member = registry.get(id);
      if (member?.kind === "gui") ask(member);
      else cancel(id);
    }
  }
  function resolve(key, decision) {
    const entry = pending.get(key);
    if (!entry || entry.record.status !== "pending") return null;
    const member = registry.get(entry.member.id);
    if (member?.kind !== "gui" || member.createdAt !== entry.member.createdAt ||
        member.brand !== entry.member.brand || Date.parse(entry.record.expiresAt) <= Date.now()) {
      reject("订阅选择已过期", 409);
    }
    if (decision?.action !== "choose" || !entry.options.has(decision.selectedOption)) reject("请选择列出的订阅方案");
    const value = entry.options.get(decision.selectedOption);
    // The broker and store are synchronous. A failed disk write leaves the card actionable.
    if (typeof value === "string") store.bind(member, value);
    const result = broker.resolve(key, { action: "choose", selectedOption: decision.selectedOption });
    pending.delete(key);
    if (typeof value === "number") result.subscriptionPrompt = ask(member, value);
    if (typeof value === "string") changed(member);
    return { ...result, member: store.decorate(member) };
  }
  return { ask, cancel, refresh, resolve };
}
