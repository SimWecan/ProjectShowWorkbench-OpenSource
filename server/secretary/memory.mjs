/**
 * server/secretary/memory.mjs — M6-P2 秘书 Agent 两层长期记忆与分级受控习惯自迭代引擎（零依赖）
 *
 * 三条铁律：
 * 1. 两层严格物理隔离：
 *    - global.json（全局个人习惯层 User-Level）
 *    - projects/<safeProjectId>.json（工程级长期记忆层 Project-Level，100% 按 projectId 隔离，零跨工程串扰）
 * 2. 全链路强制脱敏：所有写入/编辑/隐式提炼内容必须先过 scrubSecrets()，0600 原子写盘，严禁落盘任何密钥。
 * 3. 分级受控自迭代：
 *    - 显式教导：即时生效 + 生成 mutation 快照支持一键撤回；
 *    - 低风险偏好（成员推荐权重、指令详略、高频文件约定）：累计 >=3 次反馈信号自动微调并留痕可回滚；
 *    - 高敏感边界（升级默认放权档、扩大写入白名单、跳过审批）：0 静默自改，仅生成待确认提议交由用户显式批准/拒绝；
 *    - 时间衰减与否决淘汰：连续 2 次被否决立即归档失效，长期未命中自动衰减降权与归档。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";
import { estimateTokensApprox } from "../orchestrator/adapters/api-client.mjs";
import { createBehaviorModel } from "./behavior-model.mjs";

export const MEMORY_CATEGORIES = [
  "preference",
  "member_habit",
  "convention",
  "pitfall",
  "allowed_paths",
  "contract",
  "general",
];

export const HIGH_SENSITIVITY_KEYS = new Set([
  "defaultDelegationMode",
  "delegationMode",
  "expandAllowedPaths",
  "skipPreApproval",
  "approvalPolicy",
  "directTrust",
]);

const DEFAULT_GLOBAL_PREFERENCES = {
  summaryStyle: "concise", // "concise" | "balanced" | "detailed"
  toneStyle: "direct", // "direct" | "gentle"
  autoPolishDirectAt: false,
  preferredMembersByIntent: {},
  preferredSkills: [],
};

const DAY_MS = 24 * 60 * 60 * 1000;

function safeProjectFileKey(projectId) {
  const raw = String(projectId || "").trim();
  if (!raw || raw === "unassigned" || raw === "unscoped") return "";
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  if (!cleaned || cleaned === "." || cleaned === "..") return "";
  return cleaned;
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const serialized = scrubSecrets(JSON.stringify(value, null, 2));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${serialized}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallbackFactory) {
  if (!fs.existsSync(filePath)) return fallbackFactory();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : fallbackFactory();
  } catch {
    return fallbackFactory();
  }
}

function sanitizeText(raw, maxLen = 360) {
  const original = String(raw || "").trim();
  const scrubbed = scrubSecrets(original).replace(/\s+/g, " ").trim().slice(0, maxLen);
  return {
    text: scrubbed,
    wasRedacted: scrubbed.includes("[REDACTED") && !original.includes("[REDACTED"),
  };
}

function sanitizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const t of tags) {
    const clean = scrubSecrets(String(t || "").trim()).slice(0, 40);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

function normalizeCategory(cat, fallback = "general") {
  const clean = String(cat || "").trim().toLowerCase();
  return MEMORY_CATEGORIES.includes(clean) ? clean : fallback;
}

function sanitizePreferences(patch = {}, base = DEFAULT_GLOBAL_PREFERENCES) {
  const summaryStyle = ["concise", "balanced", "detailed"].includes(patch.summaryStyle)
    ? patch.summaryStyle
    : base.summaryStyle;
  const toneStyle = ["direct", "gentle"].includes(patch.toneStyle)
    ? patch.toneStyle
    : base.toneStyle;
  const autoPolishDirectAt = typeof patch.autoPolishDirectAt === "boolean"
    ? patch.autoPolishDirectAt
    : Boolean(base.autoPolishDirectAt);

  const preferredMembersByIntent = { ...(base.preferredMembersByIntent || {}) };
  if (patch.preferredMembersByIntent && typeof patch.preferredMembersByIntent === "object") {
    for (const [intent, mem] of Object.entries(patch.preferredMembersByIntent)) {
      const cleanIntent = String(intent || "").trim().slice(0, 32);
      if (!cleanIntent || cleanIntent === "__proto__" || cleanIntent === "constructor") continue;
      if (mem === null || mem === "") {
        delete preferredMembersByIntent[cleanIntent];
      } else {
        preferredMembersByIntent[cleanIntent] = scrubSecrets(String(mem).replace(/^@/, "").trim()).slice(0, 48);
      }
    }
  }

  const preferredSkills = Array.isArray(patch.preferredSkills)
    ? sanitizeTags(patch.preferredSkills)
    : [...(base.preferredSkills || [])];

  return {
    summaryStyle,
    toneStyle,
    autoPolishDirectAt,
    preferredMembersByIntent,
    preferredSkills,
  };
}

function extractKeywords(text = "") {
  const s = String(text || "").toLowerCase();
  const tokens = new Set();
  const latinMatches = s.match(/[a-z0-9_./-]{2,}/g) || [];
  for (const m of latinMatches) tokens.add(m);
  const cjkChunks = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const chunk of cjkChunks) {
    tokens.add(chunk.slice(0, 6));
    for (let i = 0; i < chunk.length - 1 && tokens.size < 64; i += 1) {
      tokens.add(chunk.slice(i, i + 2));
    }
  }
  return tokens;
}

export function computeDecayedWeight(entry, nowMs = Date.now()) {
  const baseWeight = Math.max(0.05, Math.min(3, Number(entry?.weight) || 1));
  const anchorIso = entry?.lastHitAt || entry?.updatedAt || entry?.createdAt;
  const anchorMs = anchorIso ? Date.parse(anchorIso) : nowMs;
  if (!Number.isFinite(anchorMs)) return baseWeight;
  const daysIdle = Math.max(0, (nowMs - anchorMs) / DAY_MS);
  if (daysIdle <= 14) return Number(baseWeight.toFixed(4));
  // 超过 14 天未命中后按 21 天半衰期平滑衰减
  const factor = Math.pow(0.5, (daysIdle - 14) / 21);
  return Number((baseWeight * factor).toFixed(4));
}

/**
 * 识别用户自然语言中的显式教导指令（如“记住鉴权在 security.mjs”、“以后摘要尽量简短”、“记住给 Codex 发指令尽量短”）
 */
export function detectExplicitTeaching(rawMessage = "", { projectId = null } = {}) {
  const trimmed = String(rawMessage || "")
    .replace(/^@(?:智能助手|助手|秘书|secretary|管家)[\s,，:：;；!！?？]*/i, "")
    .trim();
  if (!trimmed || trimmed.length < 4 || trimmed.length > 320) return null;

  const globalMatch = trimmed.match(
    /^(?:请帮我|请|麻烦)?(?:全局记住|以后都记住|记住我的习惯|默认习惯记住)[\s:：,，]*(.+)$/i
  );
  const projectMatch = trimmed.match(
    /^(?:请帮我|请|麻烦)?(?:本工程记住|当前工程记住|在这个工程记住|记住本工程|记住当前工程|记住这个项目)[\s:：,，]*(.+)$/i
  );
  const genericRemember = trimmed.match(
    /^(?:请帮我|请|麻烦)?(?:记住|记一下|以后注意|以后请记住)(?![了呢吗？?])[\s:：,，]*(.+)$/i
  );

  if (!globalMatch && !projectMatch && !genericRemember) return null;
  const body = (globalMatch?.[1] || projectMatch?.[1] || genericRemember?.[1] || "").trim();
  if (!body || body.length < 3) return null;

  // 拒绝将任何高敏感放权/跳过审批口令静默写为自动放权规则
  const asksHighSensitivity = /(?:跳过审批|免审批|直接信任|无需确认直接改|默认放权|自动合并|扩大白名单)/i.test(body);
  if (asksHighSensitivity) {
    return {
      isHighSensitivity: true,
      scope: projectId ? "project" : "global",
      rawBody: scrubSecrets(body),
    };
  }

  let scope = "global";
  if (projectMatch) {
    scope = projectId ? "project" : "global";
  } else if (globalMatch) {
    scope = "global";
  } else {
    const looksGlobalStyle = /(?:摘要|汇报|口吻|语气|尽量短|精简|详细|给\s*@?[A-Za-z0-9_-]+\s*发指令|优先推荐)/i.test(body) &&
      !/(?:本工程|这个项目|目录|路径|\.mjs|\.js|\.ts|\.html|server\/|web\/|src\/)/i.test(body);
    scope = !looksGlobalStyle && projectId ? "project" : "global";
  }

  let category = "general";
  if (/(?:目录|结构|位于|放在|路径|文件在|\.mjs|\.js|\.ts|\.html|\/)/i.test(body)) category = "convention";
  else if (/(?:踩坑|不要|严禁|禁止|注意避免|容易错)/i.test(body)) category = "pitfall";
  else if (/(?:allowedPaths|允许范围|白名单)/i.test(body)) category = "allowed_paths";
  else if (/(?:字段|接口|契约|协议|返回格式)/i.test(body)) category = "contract";
  else if (/(?:推荐|派给|交给|发指令|@)/i.test(body)) category = "member_habit";
  else if (/(?:摘要|简短|精简|详细|风格|语气)/i.test(body)) category = "preference";

  let preferencePatch = null;
  if (scope === "global") {
    if (/(?:摘要|回复|汇报).*(?:简短|精简|简洁|短一点)/i.test(body)) {
      preferencePatch = { summaryStyle: "concise" };
    } else if (/(?:摘要|回复|汇报).*(?:详细|详尽|展开)/i.test(body)) {
      preferencePatch = { summaryStyle: "detailed" };
    }
  }

  const titleClean = scrubSecrets(body).slice(0, 36);
  return {
    isHighSensitivity: false,
    scope,
    category,
    title: titleClean,
    content: scrubSecrets(body),
    preferencePatch,
  };
}

export function createSecretaryMemory({
  dataDir,
  onEvent = null,
  onHighSensitivityApproved = null,
} = {}) {
  const rootDir = path.join(path.resolve(dataDir), "secretary-memory");
  const projectsDir = path.join(rootDir, "projects");
  const globalFile = path.join(rootDir, "global.json");
  const auditFile = path.join(rootDir, "audit.json");
  fs.mkdirSync(projectsDir, { recursive: true });
  const behaviorModel = createBehaviorModel({ dataDir: rootDir });

  function defaultGlobalDoc() {
    return {
      version: 1,
      preferences: { ...DEFAULT_GLOBAL_PREFERENCES },
      entries: [],
      updatedAt: new Date().toISOString(),
    };
  }

  function defaultProjectDoc(projectId, projectName = "") {
    return {
      version: 1,
      projectId: String(projectId),
      projectName: scrubSecrets(String(projectName || projectId)),
      memberStats: {},
      signalCounters: {},
      entries: [],
      updatedAt: new Date().toISOString(),
    };
  }

  function defaultAuditDoc() {
    return {
      version: 1,
      mutations: [],
      pendingProposals: [],
      updatedAt: new Date().toISOString(),
    };
  }

  let globalDoc = readJsonSafe(globalFile, defaultGlobalDoc);
  globalDoc.preferences = sanitizePreferences(globalDoc.preferences, DEFAULT_GLOBAL_PREFERENCES);
  if (!Array.isArray(globalDoc.entries)) globalDoc.entries = [];

  let auditDoc = readJsonSafe(auditFile, defaultAuditDoc);
  if (!Array.isArray(auditDoc.mutations)) auditDoc.mutations = [];
  if (!Array.isArray(auditDoc.pendingProposals)) auditDoc.pendingProposals = [];

  const projectCache = new Map();

  function getProjectFilePath(projectId) {
    const key = safeProjectFileKey(projectId);
    if (!key) return null;
    return path.join(projectsDir, `${key}.json`);
  }

  function loadProjectDoc(projectId, projectName = "") {
    const key = safeProjectFileKey(projectId);
    if (!key) return null;
    if (projectCache.has(key)) {
      const cached = projectCache.get(key);
      if (projectName && !cached.projectName) cached.projectName = scrubSecrets(projectName);
      return cached;
    }
    const filePath = getProjectFilePath(projectId);
    const doc = readJsonSafe(filePath, () => defaultProjectDoc(projectId, projectName));
    doc.projectId = String(projectId);
    if (projectName) doc.projectName = scrubSecrets(String(projectName));
    if (!doc.memberStats || typeof doc.memberStats !== "object") doc.memberStats = {};
    if (!doc.signalCounters || typeof doc.signalCounters !== "object") doc.signalCounters = {};
    if (!Array.isArray(doc.entries)) doc.entries = [];
    projectCache.set(key, doc);
    return doc;
  }

  function saveGlobalDoc() {
    globalDoc.updatedAt = new Date().toISOString();
    atomicWriteJson(globalFile, globalDoc);
  }

  function saveProjectDoc(projectId) {
    const key = safeProjectFileKey(projectId);
    if (!key || !projectCache.has(key)) return;
    const doc = projectCache.get(key);
    doc.updatedAt = new Date().toISOString();
    const filePath = getProjectFilePath(projectId);
    if (filePath) atomicWriteJson(filePath, doc);
  }

  function saveAuditDoc() {
    auditDoc.updatedAt = new Date().toISOString();
    if (auditDoc.mutations.length > 120) {
      auditDoc.mutations = auditDoc.mutations.slice(-120);
    }
    if (auditDoc.pendingProposals.length > 40) {
      auditDoc.pendingProposals = auditDoc.pendingProposals.slice(-40);
    }
    atomicWriteJson(auditFile, auditDoc);
  }

  function emitUpdated(extra = {}) {
    onEvent?.("secretary.memory_updated", {
      updatedAt: new Date().toISOString(),
      ...extra,
    });
  }

  function recordMutation(mut) {
    const record = {
      mutationId: `mut_${crypto.randomBytes(5).toString("hex")}`,
      createdAt: new Date().toISOString(),
      undone: false,
      ...mut,
    };
    auditDoc.mutations.push(record);
    saveAuditDoc();
    return record;
  }

  /**
   * 创建或合并单条记忆（自动去重相似条目、强制 scrubSecrets 脱敏、生成可撤销 mutation）
   */
  function upsertEntry({
    scope = "global",
    projectId = null,
    projectName = "",
    category = "general",
    title = "",
    content = "",
    tags = [],
    source = "manual", // "manual" | "explicit_teach" | "implicit_trace"
    weight = 1.0,
    confidence = 0.9,
    preferencePatch = null,
  } = {}) {
    const targetScope = scope === "project" && safeProjectFileKey(projectId) ? "project" : "global";
    const cleanContent = sanitizeText(content || title, 360);
    if (!cleanContent.text) {
      throw Object.assign(new Error("记忆内容不能为空"), { statusCode: 400 });
    }
    const cleanTitle = sanitizeText(title || cleanContent.text.slice(0, 36), 80);
    const cleanCat = normalizeCategory(category, targetScope === "global" ? "preference" : "convention");
    const cleanTags = sanitizeTags(tags);
    const nowIso = new Date().toISOString();

    const doc = targetScope === "project" ? loadProjectDoc(projectId, projectName) : globalDoc;
    const prevPreferences = targetScope === "global" ? { ...globalDoc.preferences } : null;

    if (targetScope === "global" && preferencePatch && typeof preferencePatch === "object") {
      globalDoc.preferences = sanitizePreferences(preferencePatch, globalDoc.preferences);
    }

    // 同层级内按归一化正文判重：已存在则刷新权重并恢复激活态
    const normKey = cleanContent.text.toLowerCase();
    const existing = doc.entries.find((e) => String(e.content || "").toLowerCase() === normKey);
    let entry;
    let previousEntrySnapshot = null;
    let actionType = "create_entry";

    if (existing) {
      previousEntrySnapshot = { ...existing };
      actionType = "update_entry";
      existing.title = cleanTitle.text;
      existing.category = cleanCat;
      existing.tags = cleanTags.length ? cleanTags : existing.tags;
      existing.archived = false;
      existing.archivedReason = null;
      existing.rejectCount = 0;
      existing.weight = Math.min(2.5, Math.max(Number(existing.weight) || 1, Number(weight) || 1));
      existing.updatedAt = nowIso;
      entry = existing;
    } else {
      entry = {
        id: `mem_${crypto.randomBytes(5).toString("hex")}`,
        scope: targetScope,
        projectId: targetScope === "project" ? String(projectId) : null,
        category: cleanCat,
        title: cleanTitle.text,
        content: cleanContent.text,
        tags: cleanTags,
        source: ["manual", "explicit_teach", "implicit_trace"].includes(source) ? source : "manual",
        weight: Math.max(0.2, Math.min(2.5, Number(weight) || 1)),
        confidence: Math.max(0.1, Math.min(1, Number(confidence) || 0.9)),
        hits: 0,
        rejectCount: 0,
        archived: false,
        archivedReason: null,
        redactedWarning: Boolean(cleanContent.wasRedacted || cleanTitle.wasRedacted),
        createdAt: nowIso,
        updatedAt: nowIso,
        lastHitAt: null,
      };
      doc.entries.unshift(entry);
      if (doc.entries.length > 100) doc.entries = doc.entries.slice(0, 100);
    }

    if (targetScope === "project") saveProjectDoc(projectId);
    else saveGlobalDoc();

    const mutation = recordMutation({
      kind: source === "implicit_trace" ? "low_risk_autotune" : source,
      actionType,
      scope: targetScope,
      projectId: targetScope === "project" ? String(projectId) : null,
      entryId: entry.id,
      summary: `${targetScope === "project" ? "工程记忆" : "全局习惯"}：${entry.title}`,
      previousEntrySnapshot,
      prevPreferences,
    });

    emitUpdated({ scope: targetScope, projectId: entry.projectId, mutationId: mutation.mutationId });
    return { entry, mutation };
  }

  function updateGlobalPreferences(patch = {}, { source = "manual" } = {}) {
    // 严禁通过偏好接口静默篡改任何高敏感放权字段
    for (const k of Object.keys(patch || {})) {
      if (HIGH_SENSITIVITY_KEYS.has(k)) {
        throw Object.assign(new Error(`高敏感权限边界 (${k}) 禁止写入个人习惯偏好`), { statusCode: 403 });
      }
    }
    const prevPreferences = JSON.parse(JSON.stringify(globalDoc.preferences));
    globalDoc.preferences = sanitizePreferences(patch, globalDoc.preferences);
    saveGlobalDoc();
    const mutation = recordMutation({
      kind: source,
      actionType: "update_preferences",
      scope: "global",
      projectId: null,
      entryId: null,
      summary: `更新全局偏好（摘要:${globalDoc.preferences.summaryStyle} / 口吻:${globalDoc.preferences.toneStyle}）`,
      prevPreferences,
    });
    emitUpdated({ scope: "global", mutationId: mutation.mutationId });
    return { preferences: globalDoc.preferences, mutation };
  }

  function updateEntry(entryId, patch = {}, { scope = "", projectId = null } = {}) {
    const cleanId = String(entryId || "").trim();
    const targetDoc =
      scope === "project" || (projectId && !globalDoc.entries.some((e) => e.id === cleanId))
        ? loadProjectDoc(projectId)
        : globalDoc;
    if (!targetDoc) throw Object.assign(new Error("未找到对应的工程记忆空间"), { statusCode: 404 });

    const item = targetDoc.entries.find((e) => e.id === cleanId);
    if (!item) throw Object.assign(new Error(`记忆条目不存在: ${cleanId}`), { statusCode: 404 });

    if (patch.content !== undefined) {
      const c = sanitizeText(patch.content, 360);
      if (!c.text) throw Object.assign(new Error("记忆内容不能为空"), { statusCode: 400 });
      item.content = c.text;
      if (c.wasRedacted) item.redactedWarning = true;
    }
    if (patch.title !== undefined) {
      const t = sanitizeText(patch.title, 80);
      if (t.text) item.title = t.text;
    }
    if (patch.category !== undefined) {
      item.category = normalizeCategory(patch.category, item.category);
    }
    if (patch.tags !== undefined) {
      item.tags = sanitizeTags(patch.tags);
    }
    if (typeof patch.archived === "boolean") {
      item.archived = patch.archived;
      if (!patch.archived) {
        item.archivedReason = null;
        item.rejectCount = 0;
      }
    }
    if (patch.weight !== undefined && Number.isFinite(Number(patch.weight))) {
      item.weight = Math.max(0.1, Math.min(2.5, Number(patch.weight)));
    }
    item.updatedAt = new Date().toISOString();

    if (item.scope === "project") saveProjectDoc(item.projectId);
    else saveGlobalDoc();
    emitUpdated({ scope: item.scope, projectId: item.projectId });
    return item;
  }

  function deleteEntry(entryId, { scope = "", projectId = null } = {}) {
    const cleanId = String(entryId || "").trim();
    let removed = false;

    if (scope !== "project") {
      const idx = globalDoc.entries.findIndex((e) => e.id === cleanId);
      if (idx !== -1) {
        globalDoc.entries.splice(idx, 1);
        saveGlobalDoc();
        removed = true;
        emitUpdated({ scope: "global" });
      }
    }
    if (!removed && projectId) {
      const pDoc = loadProjectDoc(projectId);
      if (pDoc) {
        const idx = pDoc.entries.findIndex((e) => e.id === cleanId);
        if (idx !== -1) {
          pDoc.entries.splice(idx, 1);
          saveProjectDoc(projectId);
          removed = true;
          emitUpdated({ scope: "project", projectId });
        }
      }
    }
    if (!removed) {
      throw Object.assign(new Error(`记忆条目不存在: ${cleanId}`), { statusCode: 404 });
    }
    return { ok: true, deletedId: cleanId };
  }

  /**
   * 一键撤回显式教导或低风险自动微调（恢复原条目或移除新增条目）
   */
  function undoMutation(mutationId) {
    const mut = auditDoc.mutations.find((m) => m.mutationId === mutationId);
    if (!mut) throw Object.assign(new Error(`未找到可撤销的记忆变更: ${mutationId}`), { statusCode: 404 });
    if (mut.undone) return { ok: true, alreadyUndone: true, mutation: mut };

    if (mut.prevPreferences) {
      globalDoc.preferences = sanitizePreferences(mut.prevPreferences, DEFAULT_GLOBAL_PREFERENCES);
      saveGlobalDoc();
    }

    const doc = mut.scope === "project" ? loadProjectDoc(mut.projectId) : globalDoc;
    if (doc && mut.entryId) {
      const idx = doc.entries.findIndex((e) => e.id === mut.entryId);
      if (mut.actionType === "create_entry") {
        if (idx !== -1) doc.entries.splice(idx, 1);
      } else if (mut.actionType === "update_entry" && mut.previousEntrySnapshot) {
        if (idx !== -1) doc.entries[idx] = { ...mut.previousEntrySnapshot };
        else doc.entries.unshift({ ...mut.previousEntrySnapshot });
      }
      if (mut.scope === "project") saveProjectDoc(mut.projectId);
      else saveGlobalDoc();
    }

    mut.undone = true;
    mut.undoneAt = new Date().toISOString();
    saveAuditDoc();
    emitUpdated({ scope: mut.scope, projectId: mut.projectId, undoneMutationId: mutationId });
    return { ok: true, mutation: mut };
  }

  function resetMemory({ scope = "project", projectId = null } = {}) {
    if (scope === "global" || scope === "all") {
      globalDoc = defaultGlobalDoc();
      saveGlobalDoc();
      behaviorModel.reset();
    }
    if ((scope === "project" || scope === "all") && safeProjectFileKey(projectId)) {
      const key = safeProjectFileKey(projectId);
      const fresh = defaultProjectDoc(projectId);
      projectCache.set(key, fresh);
      saveProjectDoc(projectId);
      auditDoc.pendingProposals = auditDoc.pendingProposals.filter((p) => p.projectId !== projectId);
      saveAuditDoc();
    } else if (scope === "all") {
      projectCache.clear();
      if (fs.existsSync(projectsDir)) {
        for (const f of fs.readdirSync(projectsDir)) {
          if (f.endsWith(".json")) {
            try { fs.unlinkSync(path.join(projectsDir, f)); } catch {}
          }
        }
      }
      auditDoc = defaultAuditDoc();
      saveAuditDoc();
    }
    emitUpdated({ scope, projectId, reset: true });
    return { ok: true, scope, projectId };
  }

  /**
   * 登记高敏感边界变更提议（0 静默自改！必须由用户在界面显式批准后才触发回调）
   */
  function createBoundaryProposal({
    projectId = null,
    proposalKey,
    title,
    description,
    proposedPatch = {},
    source = "implicit_trace",
  }) {
    const cleanKey = `${projectId || "global"}:${String(proposalKey || "boundary")}`;
    const existing = auditDoc.pendingProposals.find(
      (p) => p.proposalKey === cleanKey && (p.status === "pending" || p.status === "rejected")
    );
    if (existing) return existing;

    const proposal = {
      id: `prop_${crypto.randomBytes(5).toString("hex")}`,
      proposalKey: cleanKey,
      projectId: projectId ? String(projectId) : null,
      title: sanitizeText(title, 90).text,
      description: sanitizeText(description, 280).text,
      proposedPatch,
      source,
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    auditDoc.pendingProposals.unshift(proposal);
    saveAuditDoc();
    emitUpdated({ projectId, proposalCreated: proposal.id });
    return proposal;
  }

  function resolveProposal(proposalId, { decision = "reject" } = {}) {
    const prop = auditDoc.pendingProposals.find((p) => p.id === proposalId);
    if (!prop) throw Object.assign(new Error(`待确认提议不存在: ${proposalId}`), { statusCode: 404 });
    if (prop.status !== "pending") return { ok: true, proposal: prop };

    prop.status = decision === "approve" ? "approved" : "rejected";
    prop.resolvedAt = new Date().toISOString();
    saveAuditDoc();

    let appliedResult = null;
    if (prop.status === "approved" && typeof onHighSensitivityApproved === "function") {
      appliedResult = onHighSensitivityApproved(prop);
    }
    emitUpdated({ projectId: prop.projectId, proposalResolved: prop.id, status: prop.status });
    return { ok: true, proposal: prop, appliedResult };
  }

  /**
   * 摄入用户行为反馈信号（accepted / edited / cancelled / overridden），驱动分级受控自迭代
   */
  function ingestFeedbackSignal({
    turnId = "",
    projectId = null,
    projectName = "",
    outcome = "accepted", // "accepted" | "edited" | "cancelled" | "overridden"
    intent = "general",
    suggestedMember = "",
    finalMember = "",
    originalPrompt = "",
    editedPrompt = "",
    fileRefs = [],
    usedMemoryIds = [],
    delegationEscalated = false,
    thinkingLevel = "",
    technicalDepth,
    W_user,
    utilityWeights,
  } = {}) {
    const pDoc = safeProjectFileKey(projectId) ? loadProjectDoc(projectId, projectName) : null;
    const autoMutations = [];
    const createdProposals = [];
    const invalidatedIds = [];

    const touchMemberStat = (name, field) => {
      if (!pDoc || !name) return;
      const clean = scrubSecrets(String(name).replace(/^@/, "").trim());
      if (!clean) return;
      if (!pDoc.memberStats[clean]) {
        pDoc.memberStats[clean] = { accepted: 0, edited: 0, cancelled: 0, overridden: 0, score: 1.0 };
      }
      const st = pDoc.memberStats[clean];
      st[field] = (st[field] || 0) + 1;
      const pos = st.accepted + st.edited * 0.5;
      const neg = st.cancelled * 0.8 + st.overridden * 0.6;
      st.score = Number(Math.max(0.2, Math.min(2.5, 1 + (pos - neg) * 0.15)).toFixed(3));
      st.updatedAt = new Date().toISOString();
    };

    // 1. 连续 2 次被用户否决的记忆立即失效归档
    if (Array.isArray(usedMemoryIds) && usedMemoryIds.length > 0) {
      const checkList = [
        ...globalDoc.entries,
        ...(pDoc ? pDoc.entries : []),
      ].filter((e) => usedMemoryIds.includes(e.id) && !e.archived);

      for (const entry of checkList) {
        if (outcome === "accepted") {
          entry.rejectCount = 0;
        } else if (outcome === "cancelled" || outcome === "overridden") {
          entry.rejectCount = (entry.rejectCount || 0) + 1;
          if (entry.rejectCount >= 2) {
            entry.archived = true;
            entry.archivedReason = "consecutive_rejections";
            entry.updatedAt = new Date().toISOString();
            invalidatedIds.push(entry.id);
          }
        }
      }
    }

    // 2. 统计成员表现与低风险偏好微调（>= 3 次同模式自动微调并留痕）
    const cleanSuggested = String(suggestedMember || "").replace(/^@/, "").trim();
    const cleanFinal = String(finalMember || cleanSuggested || "").replace(/^@/, "").trim();

    if (outcome === "accepted") {
      touchMemberStat(cleanFinal, "accepted");
    } else if (outcome === "cancelled") {
      touchMemberStat(cleanSuggested, "cancelled");
    } else if (outcome === "overridden" && cleanFinal) {
      if (cleanSuggested && cleanSuggested.toLowerCase() !== cleanFinal.toLowerCase()) {
        touchMemberStat(cleanSuggested, "overridden");
      }
      touchMemberStat(cleanFinal, "accepted");

      if (pDoc) {
        const counterKey = `override:${intent || "general"}:${cleanFinal}`;
        pDoc.signalCounters[counterKey] = (pDoc.signalCounters[counterKey] || 0) + 1;
        if (pDoc.signalCounters[counterKey] >= 3) {
          pDoc.signalCounters[counterKey] = 0;
          const tuned = upsertEntry({
            scope: "project",
            projectId,
            projectName,
            category: "member_habit",
            title: `${intent || "常规"}任务优先推荐 @${cleanFinal}`,
            content: `用户在本工程近 3 次将 ${intent || "常规"} 类任务改派给 @${cleanFinal}，建议优先推荐该成员。`,
            tags: [intent || "general", cleanFinal],
            source: "implicit_trace",
            weight: 1.35,
          });
          autoMutations.push(tuned.mutation);
        }
      }
    } else if (outcome === "edited") {
      touchMemberStat(cleanFinal, "edited");
      // 检测用户是否连续 3 次大幅精简润色指令（偏好极简短指令）
      if (originalPrompt && editedPrompt && editedPrompt.length < originalPrompt.length * 0.65) {
        const targetCounters = pDoc ? pDoc.signalCounters : (globalDoc.signalCounters = globalDoc.signalCounters || {});
        targetCounters.edit_shorten = (targetCounters.edit_shorten || 0) + 1;
        if (targetCounters.edit_shorten >= 3) {
          targetCounters.edit_shorten = 0;
          const tuned = upsertEntry({
            scope: pDoc ? "project" : "global",
            projectId: pDoc ? projectId : null,
            projectName,
            category: "preference",
            title: "保持润色指令简明扼要",
            content: "用户连续 3 次手动删减过长的润色指令，生成 refinedPrompt 时应保持短促直奔主题。",
            tags: ["concise", "prompt_style"],
            source: "implicit_trace",
            weight: 1.25,
            preferencePatch: pDoc ? null : { summaryStyle: "concise" },
          });
          autoMutations.push(tuned.mutation);
        }
      }
    }

    // 高频关联文件自学习（低风险：仅作为上下文提示权重，不扩大写入安全范围）
    if (pDoc && (outcome === "accepted" || outcome === "edited") && Array.isArray(fileRefs)) {
      for (const ref of fileRefs.slice(0, 4)) {
        const cleanRef = scrubSecrets(String(ref || "").trim());
        if (!cleanRef) continue;
        const fKey = `fileref:${cleanRef}`;
        pDoc.signalCounters[fKey] = (pDoc.signalCounters[fKey] || 0) + 1;
        if (pDoc.signalCounters[fKey] === 3) {
          const tuned = upsertEntry({
            scope: "project",
            projectId,
            projectName,
            category: "convention",
            title: `高频核心文件 #${cleanRef}`,
            content: `本工程任务高频关联文件 #${cleanRef}，分析相关需求时可优先参考其路径职责。`,
            tags: [cleanRef],
            source: "implicit_trace",
            weight: 1.15,
          });
          autoMutations.push(tuned.mutation);
        }
      }
    }

    // 3. 高敏感边界（连续 3 次在建议卡升级为放权写入）：绝不静默自改！仅生成询问提议
    if (pDoc && delegationEscalated) {
      pDoc.signalCounters.manual_delegate_escalate = (pDoc.signalCounters.manual_delegate_escalate || 0) + 1;
      if (pDoc.signalCounters.manual_delegate_escalate >= 3) {
        pDoc.signalCounters.manual_delegate_escalate = 0;
        const prop = createBoundaryProposal({
          projectId,
          proposalKey: "escalate_default_delegation_mode",
          title: "是否将默认协作档位切换为「放权档」？",
          description: "检测到你已连续 3 次将建议卡手动升级为放权执行。为坚守主权在人原则，秘书未自动更改权限边界，需你显式确认后才切换。",
          proposedPatch: { defaultDelegationMode: "delegate" },
          source: "implicit_trace",
        });
        if (prop.status === "pending") createdProposals.push(prop);
      }
    }

    saveGlobalDoc();
    if (pDoc) saveProjectDoc(projectId);
    const behaviorProfile = behaviorModel.observe({
      outcome,
      suggestedMember,
      finalMember,
      thinkingLevel,
      technicalDepth,
      W_user,
      utilityWeights,
    });
    if (invalidatedIds.length) emitUpdated({ projectId, invalidatedIds });

    return {
      ok: true,
      turnId,
      outcome,
      autoMutations,
      createdProposals,
      invalidatedIds,
      behaviorProfile,
    };
  }

  /**
   * 执行时间衰减与过期清理：超过 30 天未命中且命中次数 < 2 的隐式习惯自动归档
   */
  function applyDecayAndPrune({ projectId = null, nowMs = Date.now() } = {}) {
    let archivedCount = 0;
    const sweep = (entries) => {
      for (const e of entries) {
        if (e.archived) continue;
        if ((e.rejectCount || 0) >= 2) {
          e.archived = true;
          e.archivedReason = "consecutive_rejections";
          archivedCount += 1;
          continue;
        }
        const anchorIso = e.lastHitAt || e.updatedAt || e.createdAt;
        const anchorMs = anchorIso ? Date.parse(anchorIso) : nowMs;
        const daysIdle = Number.isFinite(anchorMs) ? (nowMs - anchorMs) / DAY_MS : 0;
        const effWeight = computeDecayedWeight(e, nowMs);
        if (e.source === "implicit_trace" && daysIdle > 30 && (e.hits || 0) < 2 && effWeight < 0.45) {
          e.archived = true;
          e.archivedReason = "stale_decay";
          archivedCount += 1;
        }
      }
    };

    sweep(globalDoc.entries);
    saveGlobalDoc();
    if (safeProjectFileKey(projectId)) {
      const pDoc = loadProjectDoc(projectId);
      if (pDoc) {
        sweep(pDoc.entries);
        saveProjectDoc(projectId);
      }
    }
    return { archivedCount };
  }

  /**
   * 按当前工程与用户意图执行受控预算检索压缩（全局 <= 150 tokens，当前工程 <= 250 tokens，总预算 <= 400 tokens）
   * 严格只读取 global 与当前 projectId，绝不读取任何其他工程的记忆文件！
   */
  function retrieveForContext({
    projectId = null,
    userPrompt = "",
    selectedTask = null,
    maxGlobalTokens = 150,
    maxProjectTokens = 250,
    nowMs = Date.now(),
    recordHits = true,
  } = {}) {
    applyDecayAndPrune({ projectId, nowMs });

    const queryText = [
      userPrompt,
      selectedTask?.title || "",
      selectedTask?.contract?.goal || "",
      ...(selectedTask?.contract?.allowedPaths || []),
    ].join(" ");
    const queryKeywords = extractKeywords(queryText);

    const scoreEntry = (entry) => {
      const decayed = computeDecayedWeight(entry, nowMs);
      const entryKeywords = extractKeywords(`${entry.title} ${entry.content} ${(entry.tags || []).join(" ")}`);
      let overlap = 0;
      for (const kw of queryKeywords) {
        if (entryKeywords.has(kw)) overlap += 1;
      }
      const sourceBoost = entry.source === "explicit_teach" ? 0.35 : (entry.source === "manual" ? 0.25 : 0);
      return decayed * (1 + Math.min(overlap, 6) * 0.28) + sourceBoost;
    };

    const usedEntryIds = [];
    const nowIso = new Date(nowMs).toISOString();

    // 1. 组装全局个人习惯层（预算 <= maxGlobalTokens，默认 150 tokens）
    const pref = globalDoc.preferences;
    const styleMap = { concise: "精炼结论优先", balanced: "均衡适中", detailed: "详尽展开" };
    const toneMap = { direct: "干练直接", gentle: "温和引导" };
    const globalLines = [
      `全局偏好：汇报风格=${styleMap[pref.summaryStyle] || "精炼"}，沟通口吻=${toneMap[pref.toneStyle] || "干练"}`,
    ];
    let globalTokens = estimateTokensApprox(globalLines[0]);

    const rankedGlobal = globalDoc.entries
      .filter((e) => !e.archived && (e.rejectCount || 0) < 2)
      .map((e) => ({ entry: e, score: scoreEntry(e) }))
      .sort((a, b) => b.score - a.score);

    for (const { entry } of rankedGlobal) {
      const line = `- [全局·${entry.category}] ${entry.content}`;
      const lineTok = estimateTokensApprox(line);
      if (globalTokens + lineTok > maxGlobalTokens) continue;
      globalLines.push(line);
      globalTokens += lineTok;
      usedEntryIds.push(entry.id);
      if (recordHits) {
        entry.hits = (entry.hits || 0) + 1;
        entry.lastHitAt = nowIso;
      }
    }

    // 2. 组装当前工程长期记忆层（仅当 projectId 有效时读取该单工程文件，预算 <= maxProjectTokens，默认 250 tokens）
    const projectLines = [];
    let projectTokens = 0;
    const pDoc = safeProjectFileKey(projectId) ? loadProjectDoc(projectId) : null;

    if (pDoc) {
      const topMembers = Object.entries(pDoc.memberStats || {})
        .filter(([, st]) => (st.accepted || 0) > 0)
        .sort((a, b) => (b[1].score || 1) - (a[1].score || 1))
        .slice(0, 3)
        .map(([mName, st]) => `@${mName}(权重${st.score},采纳${st.accepted})`);
      if (topMembers.length) {
        const mLine = `本工程成员历史契合度：${topMembers.join("、")}`;
        const mTok = estimateTokensApprox(mLine);
        if (mTok <= maxProjectTokens) {
          projectLines.push(mLine);
          projectTokens += mTok;
        }
      }

      const rankedProject = pDoc.entries
        .filter((e) => !e.archived && (e.rejectCount || 0) < 2 && e.projectId === String(projectId))
        .map((e) => ({ entry: e, score: scoreEntry(e) }))
        .sort((a, b) => b.score - a.score);

      for (const { entry } of rankedProject) {
        const line = `- [本工程·${entry.category}] ${entry.content}`;
        const lineTok = estimateTokensApprox(line);
        if (projectTokens + lineTok > maxProjectTokens) continue;
        projectLines.push(line);
        projectTokens += lineTok;
        usedEntryIds.push(entry.id);
        if (recordHits) {
          entry.hits = (entry.hits || 0) + 1;
          entry.lastHitAt = nowIso;
        }
      }
    }

    if (recordHits && usedEntryIds.length > 0) {
      saveGlobalDoc();
      if (pDoc) saveProjectDoc(projectId);
    }

    const blocks = [...globalLines, ...projectLines];
    return {
      text: scrubSecrets(blocks.join("\n")),
      globalTokens,
      projectTokens,
      totalTokens: globalTokens + projectTokens,
      usedEntryIds,
      preferences: { ...globalDoc.preferences },
      behaviorProfile: behaviorModel.getProfile(),
    };
  }

  function getSnapshot({ projectId = null, projectName = "", nowMs = Date.now() } = {}) {
    const pDoc = safeProjectFileKey(projectId) ? loadProjectDoc(projectId, projectName) : null;
    const decorate = (e) => ({
      ...e,
      effectiveWeight: computeDecayedWeight(e, nowMs),
    });

    const pendingProposals = auditDoc.pendingProposals.filter(
      (p) => p.status === "pending" && (!projectId || !p.projectId || p.projectId === String(projectId))
    );
    const recentIterations = auditDoc.mutations
      .filter((m) => !projectId || !m.projectId || m.projectId === String(projectId))
      .slice(-20)
      .reverse();

    const activeGlobalCount = globalDoc.entries.filter((e) => !e.archived).length;
    const activeProjectCount = pDoc ? pDoc.entries.filter((e) => !e.archived).length : 0;

    return {
      behaviorProfile: behaviorModel.getProfile(),
      global: {
        preferences: { ...globalDoc.preferences },
        entries: globalDoc.entries.map(decorate),
        updatedAt: globalDoc.updatedAt,
      },
      project: pDoc
        ? {
            projectId: pDoc.projectId,
            projectName: pDoc.projectName,
            memberStats: { ...pDoc.memberStats },
            entries: pDoc.entries.map(decorate),
            updatedAt: pDoc.updatedAt,
          }
        : {
            projectId: projectId || null,
            projectName: projectName || "未选工程",
            memberStats: {},
            entries: [],
            updatedAt: null,
          },
      pendingProposals,
      recentIterations,
      stats: {
        activeGlobalCount,
        activeProjectCount,
        totalActiveCount: activeGlobalCount + activeProjectCount,
        pendingProposalCount: pendingProposals.length,
      },
    };
  }

  return {
    getSnapshot,
    upsertEntry,
    updateGlobalPreferences,
    updateEntry,
    deleteEntry,
    undoMutation,
    resetMemory,
    createBoundaryProposal,
    resolveProposal,
    ingestFeedbackSignal,
    applyDecayAndPrune,
    retrieveForContext,
    getBehaviorProfile: behaviorModel.getProfile,
    setTechnicalDepth: behaviorModel.setTechnicalDepth,
    observeBehavior: behaviorModel.observe,
    updateBehaviorProfile: behaviorModel.update,
    resetBehaviorProfile: behaviorModel.reset,
  };
}
