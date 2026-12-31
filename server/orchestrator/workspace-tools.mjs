/**
 * server/orchestrator/workspace-tools.mjs — P7.2 六项受限工作区工具
 *
 * Agent 只能提交 projectId、工作区相对路径和 workspace.inspect 返回的核验摘要。
 * 服务端从工程登记表查项目，不接受模型自定义目录、命令、Git ref 或写操作。
 * 工具本身不依赖本地模型；模型离线时仍可用于确定性的工作区核验。
 */

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";
import { assertPathInsideWorkspace } from "./project-tree.mjs";
import { collectProjectCodeStats, createCodeStatsCache } from "./code-stats.mjs";
import { buildProjectChangesSnapshot } from "./review.mjs";
import { checkoutGit } from "./worktree.mjs";
import { compareWorkspaceSnapshots, createWorkspaceMemoryStore } from "./workspace-memory.mjs";

const MAX_INSPECT_ENTRIES = 80;
const MAX_PROJECT_ID_LENGTH = 160;
const MAX_PATH_LENGTH = 4096;
const SUMMARY_SCHEMA_VERSION = 1;
const SHA256_RE = /^[a-f0-9]{64}$/i;

export const WORKSPACE_TOOL_NAMES = Object.freeze([
  "workspace.list",
  "workspace.inspect",
  "workspace.code_stats",
  "workspace.git_changes",
  "workspace.memory_read",
  "workspace.memory_update",
]);

const PROJECT_ID_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: MAX_PROJECT_ID_LENGTH,
  description: "ProjectShow 已登记工程的 projectId；不接受文件系统目录。",
};
const RELATIVE_PATH_SCHEMA = {
  type: "string",
  maxLength: MAX_PATH_LENGTH,
  description: "可选的工作区相对路径；绝对路径、父目录穿越与越界符号链接均会被拒绝。",
};
const VERIFICATION_SCHEMA = {
  type: "object",
  description: "workspace.inspect 返回的核验对象；digest 必须仍对应当前真实工作区。",
  properties: {
    algorithm: { type: "string", enum: ["sha256"] },
    digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
    capturedAt: { type: "string" },
  },
  required: ["digest"],
  additionalProperties: false,
};

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

export const WORKSPACE_TOOL_DEFINITIONS = deepFreeze([
  {
    name: "workspace.list",
    description: "列出 ProjectShow 已登记工程（总数、名称、目录、可用性、最近访问、快照核验时间与 Git 根目录状态）。不接受目录或命令参数。",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "workspace.inspect",
    description: "按 projectId 核验工程真实目录、Git 根目录、当前分支/HEAD、代码与改动摘要，并可只读查看工作区内某个相对路径；返回可供 memory_update 使用的核验摘要，同时更新该工程的最近访问时间。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { projectId: PROJECT_ID_SCHEMA, path: RELATIVE_PATH_SCHEMA },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace.code_stats",
    description: "只读统计已登记工程的代码行数、文件数与语言分布，可按工作区相对路径限定子目录。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { projectId: PROJECT_ID_SCHEMA, path: RELATIVE_PATH_SCHEMA },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace.git_changes",
    description: "只读读取已登记 Git 根的暂存、未暂存、未跟踪与删除改动列表及行数统计，可按工作区相对路径筛选；非 Git 仓库会明确报错。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { projectId: PROJECT_ID_SCHEMA, path: RELATIVE_PATH_SCHEMA },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace.memory_read",
    description: "按 projectId 分别返回已核验历史快照、当前实时摘要及两者比较；没有记录时 memory 为 null。",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { projectId: PROJECT_ID_SCHEMA },
      required: ["projectId"],
      additionalProperties: false,
    },
  },
  {
    name: "workspace.memory_update",
    description: "仅当提交 workspace.inspect 返回的 verification 或已核验 summary（必须带与当前真实目录一致的 digest）时，保存该工程的最新摘要记忆；拒绝自由文本、过期摘要与跨工程摘要。",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        projectId: PROJECT_ID_SCHEMA,
        verification: VERIFICATION_SCHEMA,
        summary: {
          type: "object",
          description: "workspace.inspect 返回的 summary，必须包含服务端计算并核验过的 digest。",
        },
      },
      required: ["projectId"],
      anyOf: [{ required: ["verification"] }, { required: ["summary"] }],
      additionalProperties: false,
    },
  },
]);

export const WORKSPACE_TOOLS = WORKSPACE_TOOL_DEFINITIONS;

/** Return defensive copies so a caller cannot mutate the registered catalog. */
export function listWorkspaceTools() {
  return JSON.parse(JSON.stringify(WORKSPACE_TOOL_DEFINITIONS));
}

function toolError(message, statusCode = 400, code = "WORKSPACE_TOOL_INVALID") {
  return Object.assign(new Error(message), { statusCode, code });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return value && typeof value === "object" ? JSON.parse(JSON.stringify(value)) : value;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function workspaceAvailable(project) {
  try {
    return fs.realpathSync(project.rootPath) === project.rootPath && fs.statSync(project.rootPath).isDirectory();
  } catch {
    return false;
  }
}

function runGit(projectRoot, args) {
  try {
    const stdout = execFileSync(checkoutGit(), args, {
      cwd: projectRoot,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/** Resolve the real Git top-level; a project nested inside a work tree is not a valid Git root. */
function readGitState(project) {
  // One process for the common case. Keep the individual probes for unborn
  // branches, unusual paths, nested registrations and ambiguous refs.
  if (fs.existsSync(path.join(project.rootPath, ".git"))) {
    const result = runGit(project.rootPath, ["rev-parse", "--is-inside-work-tree", "--show-toplevel",
      "HEAD", "--abbrev-ref", "HEAD"]);
    const [inside, top, head, branch, extra] = result.stdout.split(/\r?\n/);
    if (result.ok && inside === "true" && top === project.rootPath && branch && extra === undefined &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) {
      return { isGitRepo: true, isGitRoot: true, gitRoot: top, branch, head };
    }
  }
  const inside = runGit(project.rootPath, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    return { isGitRepo: false, isGitRoot: false, gitRoot: null, branch: null, head: null };
  }
  const top = runGit(project.rootPath, ["rev-parse", "--show-toplevel"]);
  let gitRoot = null;
  try {
    if (top.ok && top.stdout) gitRoot = fs.realpathSync(path.resolve(project.rootPath, top.stdout));
  } catch {
    gitRoot = null;
  }
  const isGitRoot = Boolean(gitRoot && gitRoot === project.rootPath);
  if (!isGitRoot) {
    return { isGitRepo: true, isGitRoot: false, gitRoot, branch: null, head: null };
  }
  const branch = runGit(project.rootPath, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const head = runGit(project.rootPath, ["rev-parse", "HEAD"]);
  return {
    isGitRepo: true,
    isGitRoot: true,
    gitRoot,
    branch: branch.ok && branch.stdout ? branch.stdout : head.ok ? "HEAD" : null,
    head: head.ok && head.stdout ? head.stdout : null,
  };
}

function normalizeRelativePath(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw toolError("path 必须是工作区相对路径", 400, "WORKSPACE_INVALID_PATH");
  const raw = value.trim();
  if (!raw || raw === ".") return ".";
  if (raw.includes("\0") || raw.length > MAX_PATH_LENGTH) {
    throw toolError("非法工作区路径", 400, "WORKSPACE_INVALID_PATH");
  }
  const unified = raw.replace(/\\/g, "/");
  if (unified.startsWith("/") || unified.startsWith("~") || /^[A-Za-z]:/.test(unified)) {
    throw toolError("非法工作区路径：只接受工作区内的相对路径", 403, "WORKSPACE_PATH_ESCAPE");
  }
  const normalized = path.posix.normalize(unified);
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw toolError("非法工作区路径：禁止目录穿越", 403, "WORKSPACE_PATH_ESCAPE");
  }
  return normalized || ".";
}

function resolveScope(project, relativePath) {
  const normalized = relativePath === null ? "." : relativePath;
  try {
    const resolved = assertPathInsideWorkspace(project.rootPath, normalized);
    return { relativePath: normalized, targetPath: resolved.targetPath, realRelativePath: resolved.relPath };
  } catch (error) {
    if (error?.statusCode === 403) throw toolError(error.message, 403, "WORKSPACE_PATH_ESCAPE");
    throw error;
  }
}

function directoryEntryInfo(targetPath) {
  const stat = fs.statSync(targetPath);
  const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
  const info = {
    kind,
    exists: true,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
  };
  if (kind === "file") info.extension = path.extname(targetPath);
  if (kind === "directory") {
    let dirents = [];
    try {
      dirents = fs.readdirSync(targetPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {}
    info.entryCount = dirents.length;
    info.entriesTruncated = dirents.length > MAX_INSPECT_ENTRIES;
    info.entries = dirents.slice(0, MAX_INSPECT_ENTRIES).map((entry) => ({
      name: entry.name,
      kind: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other",
    }));
  }
  return info;
}

function inspectPathInfo(project, relativePath) {
  const scope = resolveScope(project, relativePath);
  let info;
  try {
    info = directoryEntryInfo(scope.targetPath);
  } catch {
    info = { kind: "missing", exists: false };
  }
  return {
    requestedPath: relativePath === null ? null : relativePath,
    relativePath: scope.relativePath,
    ...info,
  };
}

/** Build the canonical, server-verified summary used by inspect and memory_update. */
function buildVerifiedSummary(project, dataDir, cache, forceFull = false, prepared) {
  const git = readGitState(project);
  if ((!git.isGitRoot && fs.existsSync(path.join(project.rootPath, ".git"))) || (git.isGitRepo && !git.gitRoot)) {
    throw toolError("Git 状态核验失败，已保留上次快照", 409, "WORKSPACE_GIT_CHANGES_FAILED");
  }
  let stats;
  try {
    const revision = JSON.stringify([git.branch, git.head]);
    stats = prepared?.root === project.rootPath && prepared.revision === revision ? prepared.stats :
      cache.collect(project, { excludeDir: dataDir, strict: true, forceFull, revision });
  } catch {
    throw toolError("工程代码读取失败，已保留上次快照", 409, "WORKSPACE_CODE_STATS_FAILED");
  }
  const changes = git.isGitRoot ? buildProjectChangesSnapshot({ project, git }) : null;
  const changedFiles = changes?.changedFiles || [];
  const base = {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    projectId: project.id,
    name: project.name || project.id,
    workspaceId: project.workspaceId || "",
    workspaceName: project.workspaceName || "",
    rootPath: project.rootPath,
    defaultBranch: project.defaultBranch || "main",
    isGitRepo: git.isGitRepo,
    isGitRoot: git.isGitRoot,
    gitRoot: git.gitRoot,
    branch: git.branch,
    head: git.head,
    language: stats.languages?.[0]?.language || null,
    languageCount: stats.languageCount,
    totalFiles: stats.totalFiles,
    totalLines: stats.totalLines,
    codeLines: stats.codeLines,
    blankLines: stats.blankLines,
    totalBytes: stats.totalBytes,
    skippedFiles: stats.skippedFiles,
    truncated: Boolean(stats.truncated),
    changedCount: changedFiles.length,
    changedFiles,
    totalAdded: changes?.totalAdded || 0,
    totalDeleted: changes?.totalDeleted || 0,
  };
  const digest = crypto.createHash("sha256").update(stableStringify(base)).digest("hex");
  return {
    summary: { ...base, digest },
    verification: { algorithm: "sha256", digest, capturedAt: new Date().toISOString() },
    git,
    stats,
    changes,
  };
}

function findRegisteredProjectOrThrow(listProjects, projectId) {
  const id = String(projectId || "").trim();
  if (!id) throw toolError("缺少 projectId", 400, "WORKSPACE_INVALID_PROJECT");
  const project = (listProjects() || []).find((item) => item?.id === id);
  if (!project) throw toolError(`工程不存在: ${id}`, 404, "WORKSPACE_UNKNOWN_PROJECT");
  return project;
}

function resolveProjectOrThrow(listProjects, projectId) {
  const project = findRegisteredProjectOrThrow(listProjects, projectId);
  if (!workspaceAvailable(project)) {
    throw toolError("工程目录已失效，请重新选择工程", 409, "WORKSPACE_UNAVAILABLE");
  }
  return project;
}

function assertArgsObject(name, args) {
  if (args === undefined || args === null) return {};
  if (!isPlainObject(args)) throw toolError(`${name} 的参数必须是对象`, 400, "WORKSPACE_INVALID_ARGUMENT");
  return args;
}

function assertAllowedKeys(name, args, allowed) {
  const extra = Object.keys(args).filter((key) => !allowed.includes(key));
  if (extra.length) {
    throw toolError(`${name} 不接受参数: ${extra.join(", ")}`, 400, "WORKSPACE_INVALID_ARGUMENT");
  }
}

function requireProjectId(args) {
  if (typeof args.projectId !== "string" || !args.projectId.trim() || args.projectId.length > MAX_PROJECT_ID_LENGTH) {
    throw toolError("projectId 必须是非空字符串", 400, "WORKSPACE_INVALID_PROJECT");
  }
  return args.projectId.trim();
}

function optionalPath(args) {
  if (args.path === undefined) return null;
  return normalizeRelativePath(args.path);
}

function filterChangesByScope(changes, relativePath) {
  if (!relativePath || relativePath === ".") return changes;
  const matches = (file) => file === relativePath || file.startsWith(`${relativePath}/`);
  const fileStats = changes.fileStats.filter((item) => matches(item.path));
  return {
    ...changes,
    changedFiles: changes.changedFiles.filter(matches),
    fileStats,
    totalAdded: fileStats.reduce((sum, item) => sum + (item.added || 0), 0),
    totalDeleted: fileStats.reduce((sum, item) => sum + (item.deleted || 0), 0),
  };
}

function proofDigests(args) {
  const digests = [];
  if (Object.hasOwn(args, "verification")) {
    if (!isPlainObject(args.verification)) {
      throw toolError("verification 必须是 workspace.inspect 返回的核验对象", 400, "WORKSPACE_SUMMARY_UNVERIFIED");
    }
    if (args.verification.algorithm !== undefined && args.verification.algorithm !== "sha256") {
      throw toolError("不支持的摘要算法", 400, "WORKSPACE_SUMMARY_UNVERIFIED");
    }
    if (typeof args.verification.digest !== "string" || !args.verification.digest) {
      throw toolError("verification 缺少 digest", 400, "WORKSPACE_SUMMARY_UNVERIFIED");
    }
    digests.push(args.verification.digest);
  }
  if (Object.hasOwn(args, "summary")) {
    if (!isPlainObject(args.summary) || typeof args.summary.digest !== "string" || !args.summary.digest) {
      throw toolError("summary 必须是 workspace.inspect 返回的已核验摘要", 400, "WORKSPACE_SUMMARY_UNVERIFIED");
    }
    digests.push(args.summary.digest);
  }
  if (!digests.length) {
    throw toolError("memory_update 仅接受已核验摘要：请先调用 workspace.inspect 并提交 verification 或 summary", 400, "WORKSPACE_SUMMARY_UNVERIFIED");
  }
  return digests;
}

/**
 * Create a registry bound to the server's live project table.
 *
 * `listProjects` supplies the registered projects (never a model-provided path).
 * `dataDir` backs the per-project verified-summary memory store.
 */
export function createWorkspaceToolRegistry({
  listProjects = () => [],
  dataDir = "",
  memory = null,
  now = () => new Date(),
  onMemoryUpdated = null,
} = {}) {
  const statsCache = createCodeStatsCache();
  const verifiedSummary = (project, full = false) => buildVerifiedSummary(project, dataDir, statsCache, full);
  const projectStats = project => statsCache.collect(project, { excludeDir: dataDir });
  let memoryStore = memory;

  function getMemoryStore() {
    if (memoryStore) return memoryStore;
    if (!dataDir) throw toolError("工作区记忆未配置 dataDir", 500, "WORKSPACE_MEMORY_UNAVAILABLE");
    memoryStore = createWorkspaceMemoryStore({ dataDir, now });
    return memoryStore;
  }

  function projectAndScope(args, { withPath = false } = {}) {
    const projectId = requireProjectId(args);
    const project = resolveProjectOrThrow(listProjects, projectId);
    const relativePath = withPath ? optionalPath(args) : null;
    return { project, relativePath };
  }

  function directory(includeGit = false) {
    const metadata = (memoryStore || dataDir) ? getMemoryStore().metadata() : new Map();
    const projects = (listProjects() || []).map((project) => {
      const available = workspaceAvailable(project);
      const info = metadata.get(project.id);
      const git = includeGit && (available ? readGitState(project)
        : { isGitRepo: false, isGitRoot: false, gitRoot: null, branch: null, head: null });
      return {
        projectId: project.id,
        name: project.name || project.id,
        workspaceId: project.workspaceId || "",
        workspaceName: project.workspaceName || "",
        rootPath: project.rootPath,
        defaultBranch: project.defaultBranch || "main",
        available,
        ...git,
        lastAccessedAt: info?.lastAccessedAt || null,
        hasSnapshot: info?.hasSnapshot || false,
        snapshotVerifiedAt: info?.snapshotVerifiedAt || null,
      };
    });
    return { ok: true, total: projects.length, projects, capturedAt: new Date().toISOString() };
  }

  // Reuse the same server-side verification as inspect, code_stats and git_changes.
  // One sample feeds all consumers without accepting a client-supplied summary.
  async function prepareSelection(projectId, pause) {
    const { project } = projectAndScope({ projectId });
    const git = readGitState(project);
    const revision = JSON.stringify([git.branch, git.head]);
    const stats = await statsCache.prepare(project, { excludeDir: dataDir, strict: true, revision }, pause);
    if (!stats) return sample;
    const prepared = { root: project.rootPath, revision, stats };
    // Keep prepared counts private. Recheck the root and Git revision at publication.
    return (id, options) => takeSample(id, options, id === projectId ? prepared : null);
  }

  function sample(id, options) { return takeSample(id, options); }
  function takeSample(projectId, { selected = false, deferSelection } = {}, prepared) {
    const { project } = projectAndScope({ projectId });
    const { summary, stats, changes, verification } = buildVerifiedSummary(project, dataDir, statsCache, false, prepared);
    if (selected) {
      // A concurrent worktree probe can still be cancelled or superseded.
      const publish = () => {
        const record = getMemoryStore().writeVerified(project.id, summary);
        onMemoryUpdated?.(project.id, record);
      };
      if (deferSelection) deferSelection(publish);
      else publish();
    }
    const identity = { projectId, title: project.name, capturedAt: verification.capturedAt };
    return {
      summary, verification,
      stats: { ...stats, ...identity },
      changes: {
        workDir: project.rootPath, isGitRepo: false, branch: "", ...changes, ...identity,
        changedFiles: summary.changedFiles, fileStats: changes?.fileStats || [],
        totalAdded: summary.totalAdded, totalDeleted: summary.totalDeleted,
      },
    };
  }

  function inspect(args) {
    const { project, relativePath } = projectAndScope(args, { withPath: true });
    const pathInfo = inspectPathInfo(project, relativePath);
    const verified = verifiedSummary(project);
    const lastAccessedAt = (memoryStore || dataDir) ? getMemoryStore().touch(project.id) : null;
    return {
      ok: true,
      tool: "workspace.inspect",
      projectId: project.id,
      name: project.name || project.id,
      workspaceId: project.workspaceId || "",
      workspaceName: project.workspaceName || "",
      rootPath: project.rootPath,
      defaultBranch: project.defaultBranch || "main",
      isGitRepo: verified.git.isGitRepo,
      isGitRoot: verified.git.isGitRoot,
      gitRoot: verified.git.gitRoot,
      branch: verified.git.branch,
      head: verified.git.head,
      path: pathInfo,
      summary: verified.summary,
      verification: verified.verification,
      lastAccessedAt,
    };
  }

  function codeStats(args) {
    const { project, relativePath } = projectAndScope(args, { withPath: true });
    const scope = relativePath === null ? null : resolveScope(project, relativePath);
    const target = scope ? scope.targetPath : project.rootPath;
    if (scope && !fs.existsSync(target)) throw toolError(`工作区路径不存在: ${scope.relativePath}`, 404, "WORKSPACE_PATH_NOT_FOUND");
    if (scope && !fs.statSync(target).isDirectory()) throw toolError("code_stats 路径必须是目录", 400, "WORKSPACE_NOT_A_DIRECTORY");
    let stats;
    try {
      stats = target === project.rootPath ? projectStats(project)
        : collectProjectCodeStats(target, { excludeDir: dataDir });
    } catch (error) {
      throw toolError(error?.message || "代码统计失败", error?.statusCode || 400, "WORKSPACE_CODE_STATS_FAILED");
    }
    return {
      ok: true,
      tool: "workspace.code_stats",
      projectId: project.id,
      title: project.name || project.id,
      scopePath: scope ? scope.relativePath : ".",
      ...stats,
    };
  }

  function gitChanges(args) {
    const { project, relativePath } = projectAndScope(args, { withPath: true });
    if (relativePath !== null) resolveScope(project, relativePath);
    const git = readGitState(project);
    if (!git.isGitRepo) throw toolError("当前工程不是 Git 仓库，无法读取 Git 改动", 409, "WORKSPACE_NOT_GIT_REPO");
    if (!git.isGitRoot) throw toolError("工程目录不是 Git 根目录，拒绝读取越界 Git 改动", 409, "WORKSPACE_NOT_GIT_ROOT");
    let changes;
    try {
      changes = buildProjectChangesSnapshot({ project, git });
    } catch (error) {
      throw toolError(error?.message || "Git 改动读取失败", error?.statusCode || 500, "WORKSPACE_GIT_CHANGES_FAILED");
    }
    if (relativePath !== null) changes = filterChangesByScope(changes, relativePath);
    return {
      ok: true,
      tool: "workspace.git_changes",
      projectId: project.id,
      title: project.name || project.id,
      gitRoot: git.gitRoot,
      head: git.head,
      isGitRoot: true,
      scopePath: relativePath === null ? "." : relativePath,
      ...changes,
    };
  }

  // Comparison and proof writes independently re-read every file, so a stale
  // or unreadable source cannot replace a verified baseline.
  function memoryRead(args) {
    const projectId = requireProjectId(args);
    const project = findRegisteredProjectOrThrow(listProjects, projectId);
    const { snapshot: record, lastAccessedAt } = getMemoryStore().readState(project.id);
    let live = null;
    let liveError = null;
    if (workspaceAvailable(project)) {
      try {
        const { summary, verification } = verifiedSummary(project, true);
        live = { ...summary, capturedAt: verification.capturedAt };
      } catch (error) {
        liveError = {
          code: error?.code || "WORKSPACE_LIVE_FAILED",
          message: scrubSecrets(error?.message || String(error)),
          statusCode: Number(error?.statusCode) || 500,
        };
      }
    } else {
      liveError = { code: "WORKSPACE_UNAVAILABLE", message: "工程目录已失效，请重新选择工程", statusCode: 409 };
    }
    const comparison = record && live ? compareWorkspaceSnapshots(record, live) : null;
    const previousSnapshot = Array.isArray(record?.history) && record.history.length ? record.history[0] : null;
    return {
      ok: true,
      tool: "workspace.memory_read",
      projectId: project.id,
      hasMemory: Boolean(record),
      memory: record,
      snapshot: record,
      history: record?.history || [],
      previousSnapshot,
      previousComparison: previousSnapshot && record ? compareWorkspaceSnapshots(previousSnapshot, record) : null,
      lastAccessedAt,
      live,
      liveError,
      comparison,
    };
  }

  function memoryUpdate(args) {
    const { project } = projectAndScope(args);
    const digests = proofDigests(args);
    const verified = verifiedSummary(project, true);
    for (const digest of digests) {
      if (!SHA256_RE.test(digest) || digest !== verified.summary.digest) {
        throw toolError("工作区摘要已过期或与当前真实目录不一致，请重新调用 workspace.inspect", 409, "WORKSPACE_SUMMARY_STALE");
      }
    }
    const record = getMemoryStore().writeVerified(project.id, verified.summary);
    if (typeof onMemoryUpdated === "function") {
      try { onMemoryUpdated(project.id, record); } catch {}
    }
    return { ok: true, tool: "workspace.memory_update", projectId: project.id, updated: true, memory: record };
  }

  const handlers = {
    "workspace.list": () => ({ tool: "workspace.list", ...directory(true) }),
    "workspace.inspect": inspect,
    "workspace.code_stats": codeStats,
    "workspace.git_changes": gitChanges,
    "workspace.memory_read": memoryRead,
    "workspace.memory_update": memoryUpdate,
  };

  const allowedArguments = {
    "workspace.list": [],
    "workspace.inspect": ["projectId", "path"],
    "workspace.code_stats": ["projectId", "path"],
    "workspace.git_changes": ["projectId", "path"],
    "workspace.memory_read": ["projectId"],
    "workspace.memory_update": ["projectId", "verification", "summary"],
  };

  function call(name, args = {}) {
    if (typeof name !== "string" || !Object.hasOwn(handlers, name)) {
      throw toolError(`未注册的工作区工具: ${String(name)}`, 404, "WORKSPACE_TOOL_NOT_FOUND");
    }
    const normalizedArgs = assertArgsObject(name, args);
    assertAllowedKeys(name, normalizedArgs, allowedArguments[name]);
    return handlers[name](normalizedArgs);
  }

  return {
    list: listWorkspaceTools,
    directory,
    sample,
    prepareSelection,
    projectStats,
    invalidateStats: statsCache.invalidate,
    dispose: statsCache.clear,
    get: (name) => listWorkspaceTools().find((tool) => tool.name === name) || null,
    call,
    invoke: call,
    memory: () => getMemoryStore(),
  };
}

export function getWorkspaceToolDefinitions() {
  return listWorkspaceTools();
}
