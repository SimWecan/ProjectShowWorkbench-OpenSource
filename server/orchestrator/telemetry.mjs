/**
 * server/orchestrator/telemetry.mjs — ProjectShow 2.0 工作区客观遥测引擎（零依赖）
 *
 * 职责：
 * 1. 基于原生 fs.watch + 防抖 git status/diff 实时采集工程根目录与各任务 worktree 的客观变更事实；
 * 2. 对照任务 allowedPaths / forbiddenPaths 实时输出路径越界红灯信号；
 * 3. 输出任务级健康态（working / review / alert / idle）、精确增删行数与监视摘要（预留本地秘书监视摘要插槽）；
 * 4. 将不同活跃工作区改动的相同文件按任务对聚合，独立于越界告警和审批门禁；
 * 5. 通过 onTelemetry 回调向 SSE 广播 workspace.telemetry 事件，并在 dispose() 时彻底释放所有 watcher 句柄。
 */

import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { matchGlob } from "../core/protocol.mjs";
import path from "node:path";
import { createThrashingFuse } from "../secretary/thrashing-fuse.mjs";
import { checkoutGit, classifyChangedFiles, collectDiffAndScope } from "./worktree.mjs";

const IGNORED_SEGMENTS = new Set([
  ".git",
  "node_modules",
  ".td-worktrees",
  ".worktrees",
  ".DS_Store",
  "dist",
]);

function runGitSafe(cwd, args) {
  if (!cwd || !fs.existsSync(cwd)) return { ok: false, stdout: "" };
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function getCurrentBranch(cwd) {
  const res = runGitSafe(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return res.ok ? res.stdout.trim() : "";
}

function collectNumstat(cwd, baseCommit = "") {
  const fileMap = new Map();
  const applyLines = (raw) => {
    const entries = raw.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const parts = entries[i].split("\t");
      if (parts.length < 3) continue;
      const added = parts[0] === "-" ? 0 : (Number(parts[0]) || 0);
      const deleted = parts[1] === "-" ? 0 : (Number(parts[1]) || 0);
      // --numstat -z keeps literal paths and gives a rename as two extra NUL records.
      let filePath = parts.slice(2).join("\t");
      let previousPath;
      if (!filePath) {
        previousPath = entries[++i];
        filePath = entries[++i];
      }
      if (!filePath) continue;
      const prev = fileMap.get(filePath) || { path: filePath, added: 0, deleted: 0 };
      if (previousPath) prev.previousPath = previousPath;
      prev.added += added;
      prev.deleted += deleted;
      fileMap.set(filePath, prev);
    }
  };

  if (baseCommit) {
    const committed = runGitSafe(cwd, ["diff", "--numstat", "-z", `${baseCommit}..HEAD`]);
    if (committed.ok) applyLines(committed.stdout);
  }
  const unstaged = runGitSafe(cwd, ["diff", "--numstat", "-z"]);
  if (unstaged.ok) applyLines(unstaged.stdout);
  const staged = runGitSafe(cwd, ["diff", "--cached", "--numstat", "-z"]);
  if (staged.ok) applyLines(staged.stdout);

  let addedLines = 0;
  let deletedLines = 0;
  for (const item of fileMap.values()) {
    addedLines += item.added;
    deletedLines += item.deleted;
  }
  return {
    addedLines,
    deletedLines,
    fileStats: [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
  };
}

const COLLISION_STATUSES = new Set(["running", "waiting_user", "pending_review", "verify_failed", "merge_conflict"]);

function worktreePaths(item) {
  const paths = new Set(item.changedFiles.filter(file => !file.endsWith("/")));
  // Git status may collapse a whole untracked directory. Never match the directory itself.
  if (paths.size !== item.changedFiles.length) {
    const files = runGitSafe(item.worktreePath, ["ls-files", "-z", "--others", "--exclude-standard"]);
    for (const name of files.stdout.split("\0")) if (name) paths.add(name);
  }
  for (const stat of item.fileStats) {
    if (stat.previousPath) paths.add(stat.previousPath);
  }
  return paths;
}

// File -> current worktrees. Pair only actual co-editors, without running merge-tree per pair.
function findWorktreeCollisions(project, tasks, telemetry, pathsByTask) {
  const owners = new Map();
  const pairs = new Map();
  let root;
  try { root = fs.realpathSync(project.rootPath); } catch { return []; }
  for (const task of tasks) {
    const item = telemetry[task.id];
    if (task.projectId !== project.id || !COLLISION_STATUSES.has(task.status) ||
        !task.activeRunId || !item?.hasWorktree || !item.changedCount ||
        !task.runs?.some(run => run.id === task.activeRunId && run.worktreePath === item.worktreePath)) continue;
    let dir;
    try { dir = fs.realpathSync(item.worktreePath); } catch { continue; }
    if (dir === root) continue;
    for (const file of pathsByTask.get(task.id) || worktreePaths(item)) {
      if (!owners.has(file)) owners.set(file, []);
      const peers = owners.get(file);
      for (const peer of peers) {
        if (peer.dir === dir) continue;
        const [a, b] = peer.task.id < task.id ? [peer.task, task] : [task, peer.task];
        const key = JSON.stringify([a.id, b.id]);
        if (!pairs.has(key)) pairs.set(key, {
          taskId: a.id, peerTaskId: b.id, runId: a.activeRunId, peerRunId: b.activeRunId, files: [],
        });
        pairs.get(key).files.push(file);
      }
      peers.push({ task, dir });
    }
  }
  for (const pair of pairs.values()) pair.files.sort();
  return [...pairs.values()];
}

function isIgnoredWatchPath(filename) {
  if (!filename) return false;
  const parts = String(filename).split(/[\\/]+/);
  return parts.some((seg) => IGNORED_SEGMENTS.has(seg));
}

// One baseline per GUI attempt. Project-level activity also includes other worktrees,
// Git metadata and UI heartbeats, so it cannot be used as proof of progress here.
const gitAsync = promisify(execFile);
export function createGuiActivityProbe({ root, task, run, isCurrent }) {
  const { id, worktreePath, branch, baseCommit } = run;
  let previous, commonDir;
  const current = () => isCurrent() && task.activeRunId === id && task.runs.includes(run) &&
    run.worktreePath === worktreePath && run.branch === branch && run.baseCommit === baseCommit;

  return async function sample(signal) {
    if (!current() || !root || !worktreePath || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit)) return false;
    const git = async (cwd, ...args) => (await gitAsync("git", ["--no-optional-locks", ...args], {
      cwd, signal, timeout: 5000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
    })).stdout;
    try {
      const dir = await fs.promises.realpath(worktreePath);
      const project = await fs.promises.realpath(root);
      if (dir === project) return false;
      commonDir ??= (await git(project, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd();
      const sameTree = async () => {
        const [top, common, ref] = (await git(dir, "rev-parse", "--show-toplevel", "--path-format=absolute",
          "--git-common-dir", "--symbolic-full-name", "HEAD")).trimEnd().split(/\r?\n/);
        return top === dir && common === commonDir && ref === "refs/heads/" + branch;
      };
      if (!await sameTree()) return false;
      const changed = await git(dir, "diff", "--no-ext-diff", "--no-renames", "--diff-filter=AM", "--name-only", "-z", baseCommit, "--");
      const added = await git(dir, "ls-files", "--others", "--exclude-standard", "-z");
      const { allowedPaths = [], forbiddenPaths = [] } = task.contract || {};
      const next = new Map();
      let active = false;
      for (const name of new Set((changed + added).split("\0"))) {
        if (!name || isIgnoredWatchPath(name) || /^data\/|(?:^|\/)(?:coverage|\.cache)\/|(?:\.log|\.tmp|\.swp|~)$/i.test(name) ||
            (allowedPaths.length && !allowedPaths.some(glob => matchGlob(name, glob))) ||
            forbiddenPaths.some(glob => matchGlob(name, glob))) continue;
        const file = path.resolve(dir, name);
        if (!file.startsWith(dir + path.sep)) continue;
        const stat = await fs.promises.lstat(file, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || await fs.promises.realpath(file) !== file) continue;
        const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
        const old = previous?.get(name);
        if (old?.stamp === stamp) { next.set(name, old); continue; }
        const hash = createHash("sha256");
        for await (const chunk of fs.createReadStream(file, { signal, flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) {
          hash.update(chunk);
        }
        const digest = hash.digest("hex");
        if (previous && old?.digest !== digest) active = true;
        next.set(name, { stamp, digest });
      }
      if ((active && !await sameTree()) || !current() || signal?.aborted) return false;
      previous = next;
      return active;
    } catch {
      // A missing tree, interrupted read or unavailable Git is never a renewal.
      return false;
    }
  };
}

export function deriveTaskHealth(task, scope = null) {
  const st = String(task?.status || "draft");
  if (scope?.scopeBlocked || ["verify_failed", "merge_conflict", "failed", "disconnected"].includes(st)) {
    return "alert";
  }
  if (st === "pending_review") return "review";
  if (st === "running" || st === "waiting_user") return "working";
  if (st === "done") return "done";
  return "idle";
}

function buildMonitorSummary(task, scope, numstat, health) {
  const changedCount = scope?.changedFiles?.length || 0;
  const oosCount = scope?.outOfScopeFiles?.length || 0;
  if (health === "alert") {
    if (oosCount > 0) {
      return `越界告警：检测到 ${oosCount} 个越出 allowedPaths 范围的文件改动（${scope.outOfScopeFiles.slice(0, 2).join(", ")}）`;
    }
    return `状态异常（${task.status}）：需检查工作区冲突或校验日志`;
  }
  if (health === "review") {
    const dtBlocked = task.evidence?.directTrustBlocked;
    if (dtBlocked?.error) {
      const paths = Array.isArray(dtBlocked.paths) && dtBlocked.paths.length
        ? `（${dtBlocked.paths.slice(0, 2).join(", ")}）`
        : "";
      return `直接信任自动合并受阻：${dtBlocked.error}${paths}`;
    }
    return changedCount > 0
      ? `待实证验收：共 ${changedCount} 个文件变动（+${numstat.addedLines} / -${numstat.deletedLines}），路径合规`
      : "待实证验收：当前工作区暂未检测到 Git 文件改动";
  }
  if (health === "working") {
    return changedCount > 0
      ? `执行监控中：已捕获 ${changedCount} 个文件改动（+${numstat.addedLines} / -${numstat.deletedLines}），范围内合规`
      : "执行监控中：等待工作区产生首个真实文件写入…";
  }
  return changedCount > 0 ? `工作区存在 ${changedCount} 处未提交改动` : "工作区洁净，待命";
}

export function createWorkspaceTelemetry({
  getProject,
  listProjectTasks,
  getTask,
  sampleWorkspace = null,
  isCheckingOut = null,
  invalidateStats = null,
  dataDir = "",
  getLedgerSummary = null,
  getTaskCost = null,
  onFuse = null,
  onTelemetry = null,
  debounceMs = 350,
} = {}) {
  const fuse = getTaskCost && onFuse ? createThrashingFuse({ getTask, getTaskCost, onTrip: onFuse }) : null;
  const runtime = dataDir && fs.realpathSync(dataDir);
  const watchers = new Map(); // dirPath -> { watcher, projectIds: Set<string> }
  const debounceTimers = new Map(); // projectId -> { timer, started }
  const snapshots = new Map(); // projectId -> snapshot
  const recentActivityByProject = new Map(); // projectId -> { file, at }

  function inspectDirectory(dirPath, { baseCommit = "", allowedPaths = [], forbiddenPaths = [] } = {}) {
    if (!dirPath || !fs.existsSync(dirPath)) {
      return {
        exists: false,
        isGit: false,
        branch: "",
        changedFiles: [],
        outOfScopeFiles: [],
        forbiddenHits: [],
        scopeBlocked: false,
        addedLines: 0,
        deletedLines: 0,
        fileStats: [],
      };
    }
    const isGit = fs.existsSync(path.join(dirPath, ".git"));
    if (!isGit) {
      return {
        exists: true,
        isGit: false,
        branch: "",
        changedFiles: [],
        outOfScopeFiles: [],
        forbiddenHits: [],
        scopeBlocked: false,
        addedLines: 0,
        deletedLines: 0,
        fileStats: [],
      };
    }
    const branch = getCurrentBranch(dirPath);
    const options = { baseCommit, allowedPaths, forbiddenPaths };
    let scope, clean = false;
    try {
      scope = collectDiffAndScope(dirPath, { ...options, strict: true });
      clean = !scope.changedFiles.length;
    } catch {
      // A failed probe cannot certify a clean checkout. Preserve partial telemetry.
      scope = collectDiffAndScope(dirPath, options);
    }
    const numstat = clean ? { addedLines: 0, deletedLines: 0, fileStats: [] } : collectNumstat(dirPath, baseCommit);
    return {
      exists: true,
      isGit: true,
      branch,
      changedFiles: scope.changedFiles,
      outOfScopeFiles: scope.outOfScopeFiles,
      forbiddenHits: scope.forbiddenHits,
      scopeBlocked: scope.scopeBlocked,
      addedLines: numstat.addedLines,
      deletedLines: numstat.deletedLines,
      fileStats: numstat.fileStats,
    };
  }

  // One extra Git reader at most. Start it alongside the root sample, never
  // ahead of a dispatch, and reuse only a verified clean active worktree.
  async function watchSelection(projectId, readSample, check) {
    const selected = { selected: true };
    const task = listProjectTasks?.(projectId)?.tasks?.find(t => t.status === "running" && t.activeRunId);
    const run = task?.runs?.find(r => r.id === task.activeRunId);
    const dir = run?.worktreePath;
    const entry = dir && watchers.get(dir);
    const project = getProject?.(projectId);
    const root = project && watchers.get(path.resolve(project.rootPath));
    if (!readSample || !root || !entry || !run.baseCommit || !entry.projectIds.has(projectId)) {
      return watchProject(projectId, selected, readSample);
    }
    const activity = recentActivityByProject.get(projectId);
    const previous = snapshots.get(projectId);
    const revision = entry.revision, linkedRevision = root.linkedRevision;
    const status = gitAsync(checkoutGit(), ["--no-optional-locks", "status", "--porcelain", "-uall", "-z"], {
      cwd: dir, encoding: "utf8", timeout: 5000,
    }).then(({ stdout }) => stdout === "", () => false);
    let sample, error, publish;
    try { sample = readSample(projectId, { ...selected, deferSelection: fn => { publish = fn; } }); }
    catch (err) { error = err; }
    const pending = debounceTimers.get(projectId);
    if (pending) pending.probing = true;
    const clean = await status;
    if (pending) pending.probing = false;
    check();
    // A new event or a concurrent refresh supersedes both halves. Don't
    // consume the newer hint with an earlier root sample.
    if (activity !== recentActivityByProject.get(projectId) || previous !== snapshots.get(projectId) ||
        watchers.get(path.resolve(project.rootPath)) !== root) {
      return watchProject(projectId, selected);
    }
    const candidate = clean && root.linkedRevision === linkedRevision &&
      watchers.get(dir) === entry && entry.revision === revision
      ? { task, run, dir } : null;
    return watchProject(projectId, selected, () => {
      if (error) throw error;
      publish?.();
      return sample;
    }, candidate);
  }

  function inspectTask(task, project = null, archived = false, inspectRoot = null, candidate = null) {
    if (!task) return null;
    const runs = Array.isArray(task.runs) ? task.runs : [];
    const activeRun = runs.find((r) => r.id === task.activeRunId) || runs[runs.length - 1] || null;
    const hasWorktree = Boolean(activeRun?.worktreePath && fs.existsSync(activeRun.worktreePath));
    const targetDir = hasWorktree ? activeRun.worktreePath : (project?.rootPath || "");
    const allowedPaths = task.contract?.allowedPaths || [];
    const forbiddenPaths = task.contract?.forbiddenPaths || [];

    const shouldInspectRoot =
      !hasWorktree &&
      Boolean(targetDir && fs.existsSync(targetDir)) &&
      (["running", "pending_review", "waiting_user", "verify_failed"].includes(task.status) ||
        allowedPaths.length > 0 ||
        forbiddenPaths.length > 0);

    const sameRun = hasWorktree && !archived && candidate?.task === task && candidate.run === activeRun &&
      fs.existsSync(path.join(targetDir, ".git")) &&
      candidate.dir === targetDir && task.activeRunId === activeRun.id && task.status === "running";
    const head = sameRun && runGitSafe(targetDir, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]);
    const verified = head?.ok && head.stdout.trimEnd() === activeRun.baseCommit + "\n" + activeRun.branch;
    const dirInfo = verified
      ? { exists: true, isGit: true, branch: activeRun.branch, ...classifyChangedFiles([], allowedPaths, forbiddenPaths),
          addedLines: 0, deletedLines: 0, fileStats: [] }
      : hasWorktree && !archived
      ? inspectDirectory(targetDir, {
          baseCommit: activeRun.baseCommit || "",
          allowedPaths,
          forbiddenPaths,
        })
      : shouldInspectRoot && !archived
        ? (inspectRoot ? inspectRoot(allowedPaths, forbiddenPaths)
          : inspectDirectory(targetDir, { allowedPaths, forbiddenPaths }))
        : {
            exists: Boolean(targetDir && fs.existsSync(targetDir)),
            isGit: Boolean(targetDir && fs.existsSync(path.join(targetDir, ".git"))),
            branch: activeRun?.branch || "",
            changedFiles: task.evidence?.changedFiles || [],
            outOfScopeFiles: task.evidence?.outOfScopeFiles || [],
            forbiddenHits: task.evidence?.forbiddenHits || [],
            scopeBlocked: Boolean(task.evidence?.scopeBlocked),
            addedLines: task.evidence?.totalAdded || 0,
            deletedLines: task.evidence?.totalDeleted || 0,
            fileStats: task.evidence?.fileStats || [],
          };

    const stopped = task.status === "ready" && task.activeRunId && task.supervision?.fuse?.runId === task.activeRunId;
    const health = stopped ? "alert" : deriveTaskHealth(task, dirInfo);
    const monitorSummary = archived
      ? (task.evidence ? `历史记录：${dirInfo.changedFiles.length} 个文件改动` : "任务已结束，无历史改动记录")
      : buildMonitorSummary(task, dirInfo, dirInfo, health);
    return {
      taskId: task.id,
      title: task.title,
      status: task.status,
      assignee: task.assignee || null,
      assigneeRef: task.assigneeRef || null,
      health,
      hasWorktree,
      worktreePath: activeRun?.worktreePath || "",
      branch: activeRun?.branch || dirInfo.branch || "",
      changedFiles: dirInfo.changedFiles,
      changedCount: dirInfo.changedFiles.length,
      outOfScopeFiles: dirInfo.outOfScopeFiles,
      outOfScopeCount: dirInfo.outOfScopeFiles.length,
      forbiddenHits: dirInfo.forbiddenHits,
      scopeBlocked: dirInfo.scopeBlocked,
      addedLines: dirInfo.addedLines,
      deletedLines: dirInfo.deletedLines,
      fileStats: dirInfo.fileStats,
      monitorSummary: stopped ? "已自动熔断，工作区已保留。核对改动后可手动重派。" : monitorSummary,
      measuredAt: archived ? task.evidence?.verifiedAt || task.updatedAt || null : new Date().toISOString(),
    };
  }

  function collectProjectSnapshot(projectId, { trigger = "poll", changedHint = "", selected = false, refreshTaskId = null, tasks, readSample = sampleWorkspace, candidate } = {}) {
    const project = getProject?.(projectId);
    const previous = snapshots.get(projectId);
    if (!project && !previous) return null;
    const updatedAt = new Date(Math.max(Date.now(), previous ? Date.parse(previous.updatedAt) + 1 : 0)).toISOString();
    if (!project) {
      const unavailable = {
        projectId, rootPath: previous.rootPath, updatedAt, trigger,
        error: "工程目录已失效，请重新选择工程",
      };
      snapshots.set(projectId, unavailable);
      return unavailable;
    }
    let sample, error;
    try {
      sample = readSample?.(project.id, { selected });
    } catch (err) {
      error = err.statusCode ? err.message : "工作区核验失败，请检查目录后重试";
    }
    const rootInfo = sample ? {
      isGit: sample.summary.isGitRoot, branch: sample.summary.branch,
      changedFiles: sample.changes.changedFiles, fileStats: sample.changes.fileStats,
      addedLines: sample.changes.totalAdded, deletedLines: sample.changes.totalDeleted,
    } : error ? null : inspectDirectory(project.rootPath);
    // Keep this cache local to one sample. Task numstat separates staged and
    // unstaged edits, whereas the project summary measures the net change.
    let taskRoot = !sample || !rootInfo.changedFiles.length ? rootInfo : null;
    if (sample && !taskRoot && rootInfo.fileStats.length === rootInfo.changedFiles.length &&
        rootInfo.fileStats.every(f => f.status === "untracked")) {
      // Git numstat excludes untracked files. Preserve the paths for scope checks.
      taskRoot = { ...rootInfo, addedLines: 0, deletedLines: 0, fileStats: [] };
    }
    function inspectRoot(allowed, forbidden) {
      taskRoot ??= inspectDirectory(project.rootPath);
      return { ...taskRoot, ...classifyChangedFiles(taskRoot.changedFiles, allowed, forbidden) };
    }
    const taskList = tasks ?? listProjectTasks?.(projectId)?.tasks ?? [];
    const taskTelemetry = {};
    const pathsByTask = new Map();
    let alertCount = 0;
    let activeWorkers = 0;
    let reviewCount = 0;

    for (const t of taskList) {
      const isInteresting =
        ["running", "pending_review", "waiting_user", "verify_failed", "merge_conflict", "failed", "disconnected"].includes(t.status) ||
        Boolean(t.assignee) ||
        Boolean(t.activeRunId);
      if (!isInteresting) continue;
      // A retained worktree is not a live worker. Explicit single-task refresh
      // still reads Git, but routine samples reuse the recorded review evidence.
      const archived = (t.status === "done" || t.status === "cancelled") && t.id !== refreshTaskId;
      const item = inspectTask(t, project, archived, inspectRoot, candidate);
      if (!item) continue;
      if (fuse) {
        const run = t.runs?.find(r => r.id === t.activeRunId);
        if (t.status === "running" && t.projectId === project.id && item.hasWorktree &&
            run?.worktreePath && path.resolve(run.worktreePath) !== path.resolve(project.rootPath)) {
          const files = worktreePaths(item);
          pathsByTask.set(t.id, files);
          item.thrashing = fuse.observe(t, run, files);
        } else fuse.clear(t.id);
      }
      taskTelemetry[t.id] = item;
      if (item.health === "alert") alertCount += 1;
      if (item.health === "working") activeWorkers += 1;
      if (t.status === "pending_review") reviewCount += 1;
    }

    let projectTokens = null;
    if (typeof getLedgerSummary === "function") {
      try {
        const sum = getLedgerSummary(projectId);
        if (sum?.totals) {
          projectTokens = {
            totalTokens: sum.totals.totalTokens || 0,
            todayTokens: sum.totals.todayTokens || 0,
            cost: sum.totals.cost ?? sum.totals.displayCost ?? 0,
            symbol: sum.symbol || "¥",
            currency: sum.currency || "CNY",
          };
        }
      } catch {}
    }

    const collisions = findWorktreeCollisions(project, taskList, taskTelemetry, pathsByTask);
    const recentAct = recentActivityByProject.get(projectId) || null;
    const snap = {
      projectId: project.id,
      projectName: project.name,
      rootPath: project.rootPath,
      trigger,
      changedHint,
      recentActivity: recentAct,
      error,
      sample,
      workspace: rootInfo && {
        isGit: rootInfo.isGit,
        branch: rootInfo.branch,
        dirty: rootInfo.changedFiles.length > 0,
        changedFiles: rootInfo.changedFiles,
        changedCount: rootInfo.changedFiles.length,
        addedLines: rootInfo.addedLines,
        deletedLines: rootInfo.deletedLines,
        fileStats: rootInfo.fileStats.slice(0, 40),
      },
      collisions,
      summary: {
        collisionCount: collisions.length,
        activeWorkers,
        reviewCount,
        alertCount,
      },
      projectTokens,
      tasks: taskTelemetry,
      updatedAt,
    };
    snapshots.set(projectId, snap);
    return snap;
  }

  function scheduleEmit(projectId, changedHint = "") {
    // Coalesce a burst at the trailing edge, with a hard deadline for continuous writes.
    const pending = debounceTimers.get(projectId);
    const started = pending?.started ?? Date.now();
    if (pending) clearTimeout(pending.timer);
    const wait = Math.min(debounceMs, Math.max(0, started + 2 * debounceMs - Date.now()));
    const timer = setTimeout(function emit() {
      // A synchronous status/diff scan can block Git's completion callback.
      // Keep the original deadline so monitoring and fuses cannot starve.
      if (Date.now() < started + 2 * debounceMs && isCheckingOut?.(projectId)) {
        return scheduleEmit(projectId, changedHint);
      }
      // Root status can block the event loop past the deadline while the
      // child is already exiting. Allow one bounded drain, never extend it
      // for a new hint, a stalled process or a stream of writes.
      const entry = debounceTimers.get(projectId);
      if (entry?.probing && !entry.draining) {
        entry.draining = true;
        entry.timer = setTimeout(emit, 25);
        entry.timer.unref?.();
        return;
      }
      debounceTimers.delete(projectId);
      const snap = collectProjectSnapshot(projectId, { trigger: "fs_watch", changedHint });
      if (snap) onTelemetry?.(snap);
    }, wait);
    timer.unref?.();
    debounceTimers.set(projectId, { timer, started, changedHint });
  }

  function attachDirWatcher(dirPath, projectId, recursive = false) {
    if (!dirPath || !fs.existsSync(dirPath)) return;
    const norm = path.resolve(dirPath);
    const existing = watchers.get(norm);
    if (existing) {
      existing.projectIds.add(projectId);
      return;
    }
    try {
      const projectIds = new Set([projectId]);
      const entry = { projectIds, revision: 0, linkedRevision: 0 };
      const watcher = fs.watch(norm, { persistent: false, recursive }, (_eventType, filename) => {
        entry.revision++;
        const cleanFile = filename ? String(filename) : "";
        // Native checkout emits thousands of paths under the already ignored
        // worktree directory. The task watcher receives paths relative to its own root.
        if (cleanFile.startsWith(".td-worktrees/") || cleanFile.startsWith(".td-worktrees\\")) return;
        const full = path.resolve(norm, cleanFile);
        if (runtime && (full === runtime || full.startsWith(runtime + path.sep))) return;
        // Staging in a linked tree can change only its private Git index.
        if (/^\.git[\\/]worktrees[\\/][^\\/]+[\\/](?:index|HEAD)$/.test(cleanFile)) entry.linkedRevision++;
        // Index and ref changes can occur without edits in the working tree.
        const gitEvent = recursive && /^\.git\/(index|HEAD|packed-refs|refs\/heads\/.+)$/.test(cleanFile.replaceAll("\\", "/"));
        if (!gitEvent && isIgnoredWatchPath(filename)) return;
        for (const pid of projectIds) {
          // Invalidate every hint, even when only one snapshot will be emitted.
          if (!gitEvent) invalidateStats?.(pid, cleanFile ? full : null);
          recentActivityByProject.set(pid, {
            file: cleanFile,
            dir: norm,
            at: new Date().toISOString(),
          });
          scheduleEmit(pid, cleanFile);
        }
      });
      watcher.on("error", () => {
        for (const pid of projectIds) invalidateStats?.(pid);
        try { watcher.close(); } catch {}
        watchers.delete(norm);
      });
      entry.watcher = watcher;
      watchers.set(norm, entry);
    } catch {
      // 某些受限目录不支持 fs.watch 时静默降级为按需采样
    }
  }

  function watchProject(projectId, { selected = false, deferSample = false, attachOnly = false } = {}, readSample, candidate) {
    const project = getProject?.(projectId);
    if (!project) return null;
    const watched = new Set([path.resolve(project.rootPath)]);
    attachDirWatcher(project.rootPath, project.id, true);
    const taskList = listProjectTasks?.(project.id)?.tasks || [];
    for (const t of taskList) {
      if (!t.activeRunId || !COLLISION_STATUSES.has(t.status)) continue;
      const dir = t.runs?.find(run => run.id === t.activeRunId)?.worktreePath;
      if (!dir || !fs.existsSync(dir)) continue;
      watched.add(path.resolve(dir));
      attachDirWatcher(dir, project.id, true);
    }
    // Retained worktrees may outlive the task. Release recursive watches after stop or withdrawal.
    for (const [dir, entry] of watchers) {
      if (watched.has(dir) || !entry.projectIds.delete(project.id) || entry.projectIds.size) continue;
      entry.watcher.close();
      watchers.delete(dir);
    }
    // Attach watchers immediately. Share the initial Git scan with the first
    // burst of file changes instead of blocking the dispatch acknowledgement.
    if (attachOnly) return null;
    if (deferSample) {
      scheduleEmit(project.id);
      return null;
    }
    const pending = debounceTimers.get(project.id);
    const snap = collectProjectSnapshot(project.id, {
      trigger: "watch_init", selected, tasks: taskList, readSample, candidate,
      changedHint: selected ? pending?.changedHint : "",
    });
    // A verified selection covers hints already invalidated by the watcher,
    // including the new worktree. Keep newer events and failed reads pending.
    if (selected && pending && pending === debounceTimers.get(project.id) && snap?.sample && !snap.error) {
      clearTimeout(pending.timer);
      debounceTimers.delete(project.id);
      onTelemetry?.(snap);
    }
    return snap;
  }

  function getProjectTelemetry(projectId, { refresh = true } = {}) {
    if (!refresh && snapshots.has(projectId)) return snapshots.get(projectId);
    return watchProject(projectId);
  }

  function refreshTaskTelemetry(taskId) {
    const task = getTask?.(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const project = getProject?.(task.projectId);
    const projectSnap = project ? collectProjectSnapshot(project.id, { trigger: "task_refresh", refreshTaskId: task.id }) : null;
    if (projectSnap) onTelemetry?.(projectSnap);
    return { taskTelemetry: projectSnap?.tasks[task.id] || inspectTask(task, project), projectTelemetry: projectSnap };
  }

  function dispose() {
    fuse?.dispose();
    for (const { timer } of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
    for (const entry of watchers.values()) {
      try { entry.watcher.close(); } catch {}
    }
    watchers.clear();
  }

  return {
    watchProject, watchSelection,
    checkTaskUsage: id => fuse?.check(id),
    getProjectTelemetry,
    refreshTaskTelemetry,
    inspectTask,
    dispose,
  };
}
