/**
 * server/orchestrator/workspace-memory.mjs — P7.2/P7.3 独立工作区快照记忆
 *
 * 每个 projectId 独立保存最近一次已核验摘要、核验时间、最近访问时间和
 * 有限长度的历史快照。该文件不保存源码、原始 Diff 或凭证，也不缓存工程目录。
 * 会话选中项由客户端按窗口保存，不能当作项目记忆或实时状态使用。
 * 写入才创建文件，校验失败或进程中断不会覆盖已有有效摘要。
 */

import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";

export const WORKSPACE_MEMORY_FILE = "workspace-memory.json";
export const WORKSPACE_MEMORY_SCHEMA_VERSION = 2;
export const WORKSPACE_SNAPSHOT_HISTORY_LIMIT = 20;
const SCHEMA_VERSION = WORKSPACE_MEMORY_SCHEMA_VERSION;
const NUMERIC_COMPARE_FIELDS = [
  "languageCount", "totalFiles", "totalLines", "codeLines", "blankLines", "totalBytes",
  "skippedFiles", "changedCount", "totalAdded", "totalDeleted",
];
const COMPARE_FIELDS = ["branch", "head", "language", "isGitRepo", "isGitRoot", "truncated", ...NUMERIC_COMPARE_FIELDS];
const SNAPSHOT_FIELDS = [
  "schemaVersion", "projectId", "rootPath", "gitRoot", "digest", "verifiedAt", ...COMPARE_FIELDS,
];

function nowIso(now) {
  const value = typeof now === "function" ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function emptyStore() {
  return { version: SCHEMA_VERSION, updatedAt: null, access: Object.create(null), projects: Object.create(null) };
}

function isSafeKey(key) {
  return Boolean(key) && scrubSecrets(key) === key && !["__proto__", "prototype", "constructor"].includes(key);
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Keep only measured fields. Names and grouping always come from the live registry.
function snapshotOnly(record) {
  const result = {};
  for (const key of SNAPSHOT_FIELDS) {
    const value = record[key];
    if (typeof value === "string") result[key] = scrubSecrets(value);
    else if (value === null || typeof value === "boolean" || Number.isFinite(value)) result[key] = value;
  }
  if (Array.isArray(record.changedFiles)) {
    result.changedFiles = record.changedFiles.filter(file => typeof file === "string").map(scrubSecrets);
  }
  return result;
}

function validSnapshot(id, record) {
  return isObject(record) && record.projectId === id && typeof record.digest === "string"
    && /^[a-f0-9]{64}$/i.test(record.digest);
}

/** Compare the last stored snapshot with a freshly sampled live summary. */
export function compareWorkspaceSnapshots(previous, current) {
  if (!isObject(previous) || !isObject(current) || previous.projectId !== current.projectId) return null;
  const pick = (value) => Object.fromEntries(COMPARE_FIELDS.map((field) => [field, value[field] ?? null]));
  const before = pick(previous);
  const after = pick(current);
  const changedFields = COMPARE_FIELDS.filter((field) => (before[field] ?? null) !== (after[field] ?? null));
  const deltas = Object.fromEntries(NUMERIC_COMPARE_FIELDS.map((field) => [
    field,
    Number(after[field] || 0) - Number(before[field] || 0),
  ]));
  const beforeFiles = new Set(Array.isArray(previous.changedFiles) ? previous.changedFiles : []);
  const afterFiles = new Set(Array.isArray(current.changedFiles) ? current.changedFiles : []);
  const added = [...afterFiles].filter((file) => !beforeFiles.has(file)).sort();
  const removed = [...beforeFiles].filter((file) => !afterFiles.has(file)).sort();
  return {
    comparable: true,
    changed: changedFields.length > 0 || added.length > 0 || removed.length > 0,
    changedFields,
    branchChanged: before.branch !== after.branch,
    headChanged: before.head !== after.head,
    languageChanged: before.language !== after.language,
    previous: before,
    current: after,
    deltas,
    changedFiles: { added, removed },
    previousDigest: previous.digest || null,
    currentDigest: current.digest || null,
    previousVerifiedAt: previous.verifiedAt || null,
    currentVerifiedAt: current.verifiedAt || current.capturedAt || null,
  };
}

export function createWorkspaceMemoryStore({ dataDir, now = () => new Date() } = {}) {
  if (!dataDir) throw Object.assign(new Error("工作区记忆缺少 dataDir"), { statusCode: 500 });
  const filePath = path.join(dataDir, WORKSPACE_MEMORY_FILE);

  // Only a missing file implies a new store. A failed read must never turn a
  // touch or a verified update into replacement of every project's history.
  function load() {
    const data = emptyStore();
    let raw;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return data;
      throw error;
    }
    const invalid = () => Object.assign(new Error("工作区记忆格式异常，已保留原文件"), {
      statusCode: 500, code: "WORKSPACE_MEMORY_INVALID",
    });
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw invalid(); }
    if (![1, SCHEMA_VERSION].includes(parsed?.version) || !isObject(parsed.projects)
        || (parsed.access !== undefined && !isObject(parsed.access))) throw invalid();
    for (const [id, at] of Object.entries(parsed.access || {})) {
      if (!isSafeKey(id) || typeof at !== "string" || !Number.isFinite(Date.parse(at))) throw invalid();
      data.access[id] = at;
    }
    for (const [id, record] of Object.entries(parsed.projects)) {
      const history = record?.history ?? [];
      if (!isSafeKey(id) || !validSnapshot(id, record) || !Array.isArray(history)
          || history.some(item => !validSnapshot(id, item))) throw invalid();
      data.access[id] ||= record.lastAccessedAt || record.verifiedAt;
      if (typeof data.access[id] !== "string" || !Number.isFinite(Date.parse(data.access[id]))) throw invalid();
      data.projects[id] = {
        ...snapshotOnly(record),
        history: history.slice(0, WORKSPACE_SNAPSHOT_HISTORY_LIMIT).map(snapshotOnly),
      };
    }
    return data;
  }

  function save(data) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(data) + "\n", { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch (error) {
      try { fs.unlinkSync(tmpPath); } catch {}
      throw error;
    }
  }

  function readState(projectId) {
    const id = String(projectId || "").trim();
    const { access, projects } = load();
    const lastAccessedAt = access[id] || null;
    const snapshot = projects[id] ? { ...projects[id], lastAccessedAt } : null;
    return { snapshot, lastAccessedAt };
  }

  function read(projectId) {
    return readState(projectId).snapshot;
  }

  function readAccess(projectId) {
    return readState(projectId).lastAccessedAt;
  }

  // A directory request reads the memory file once, even for projects without a snapshot.
  function metadata() {
    const { access, projects } = load();
    return new Map(Object.entries(access).map(([id, lastAccessedAt]) => [id, {
      lastAccessedAt, hasSnapshot: Boolean(projects[id]), snapshotVerifiedAt: projects[id]?.verifiedAt || null,
    }]));
  }

  /**
   * Persist a server-verified summary. Callers must already have checked the
   * summary digest against live workspace state; this store is not a free-form
   * memory sink and deliberately refuses entries without a digest. The prior
   * effective snapshot is retained in a bounded history array.
   */
  function writeVerified(projectId, summary) {
    const id = String(projectId || "").trim();
    if (!isSafeKey(id)) throw Object.assign(new Error("非法 projectId"), { statusCode: 400 });
    if (!validSnapshot(id, summary)) {
      throw Object.assign(new Error("只接受当前工程已核验的摘要"), { statusCode: 400, code: "WORKSPACE_SUMMARY_UNVERIFIED" });
    }

    const data = load();
    const existing = data.projects[id];
    let history = existing?.history || [];
    if (existing && existing.digest !== summary.digest) {
      history = [snapshotOnly(existing), ...history].slice(0, WORKSPACE_SNAPSHOT_HISTORY_LIMIT);
    }
    const verifiedAt = nowIso(now);
    const record = {
      ...snapshotOnly(summary),
      projectId: id,
      verifiedAt,
      history,
    };
    data.projects[id] = record;
    data.access[id] = verifiedAt;
    data.updatedAt = verifiedAt;
    save(data);
    return { ...record, lastAccessedAt: verifiedAt };
  }

  /** Record a selection visit without changing the stored snapshot or its digest. */
  function touch(projectId) {
    const id = String(projectId || "").trim();
    if (!isSafeKey(id)) throw Object.assign(new Error("非法 projectId"), { statusCode: 400 });
    const data = load();
    const at = nowIso(now);
    data.access[id] = at;
    data.updatedAt = at;
    save(data);
    return at;
  }

  function list() {
    const { projects, access } = load();
    return Object.entries(projects).map(([id, record]) => ({ ...record, lastAccessedAt: access[id] }));
  }

  return { filePath, read, readAccess, readState, metadata, writeVerified, touch, list };
}
