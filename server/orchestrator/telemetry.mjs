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

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createThrashingFuse } from "../secretary/thrashing-fuse.mjs";
import { collectDiffAndScope } from "./worktree.mjs";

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
  getLedgerSummary = null,
  getTaskCost = null,
  onFuse = null,
  onTelemetry = null,
  debounceMs = 350,
} = {}) {
  const fuse = getTaskCost && onFuse ? createThrashingFuse({ getTask, getTaskCost, onTrip: onFuse }) : null;
  const watchers = new Map(); // dirPath -> { watcher, projectIds: Set<string> }
  const debounceTimers = new Map(); // projectId -> Timeout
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
    const scope = collectDiffAndScope(dirPath, { baseCommit, allowedPaths, forbiddenPaths });
    const numstat = collectNumstat(dirPath, baseCommit);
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

  function inspectTask(task, project = null) {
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

    const dirInfo = hasWorktree
      ? inspectDirectory(targetDir, {
          baseCommit: activeRun.baseCommit || "",
          allowedPaths,
          forbiddenPaths,
        })
      : shouldInspectRoot
        ? inspectDirectory(targetDir, {
            baseCommit: "",
            allowedPaths,
            forbiddenPaths,
          })
        : {
            exists: Boolean(targetDir && fs.existsSync(targetDir)),
            isGit: Boolean(targetDir && fs.existsSync(path.join(targetDir, ".git"))),
            branch: activeRun?.branch || "",
            changedFiles: task.evidence?.changedFiles || [],
            outOfScopeFiles: task.evidence?.outOfScopeFiles || [],
            forbiddenHits: task.evidence?.forbiddenHits || [],
            scopeBlocked: Boolean(task.evidence?.scopeBlocked),
            addedLines: 0,
            deletedLines: 0,
            fileStats: [],
          };

    const stopped = task.status === "ready" && task.activeRunId && task.supervision?.fuse?.runId === task.activeRunId;
    const health = stopped ? "alert" : deriveTaskHealth(task, dirInfo);
    const monitorSummary = buildMonitorSummary(task, dirInfo, dirInfo, health);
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
      measuredAt: new Date().toISOString(),
    };
  }

  function collectProjectSnapshot(projectId, { trigger = "poll", changedHint = "" } = {}) {
    const project = getProject?.(projectId);
    if (!project) return null;

    const rootInfo = inspectDirectory(project.rootPath);
    const taskList = listProjectTasks?.(projectId)?.tasks || [];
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
      const item = inspectTask(t, project);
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
      workspace: {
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
      updatedAt: new Date().toISOString(),
    };
    snapshots.set(projectId, snap);
    return snap;
  }

  function scheduleEmit(projectId, changedHint = "") {
    // A stream of writes must not postpone observation indefinitely.
    if (debounceTimers.has(projectId)) return;
    const timer = setTimeout(() => {
      debounceTimers.delete(projectId);
      const snap = collectProjectSnapshot(projectId, { trigger: "fs_watch", changedHint });
      if (snap) onTelemetry?.(snap);
    }, debounceMs);
    if (typeof timer.unref === "function") timer.unref();
    debounceTimers.set(projectId, timer);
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
      const watcher = fs.watch(norm, { persistent: false, recursive }, (_eventType, filename) => {
        if (isIgnoredWatchPath(filename)) return;
        const cleanFile = filename ? String(filename) : "";
        for (const pid of projectIds) {
          recentActivityByProject.set(pid, {
            file: cleanFile,
            dir: norm,
            at: new Date().toISOString(),
          });
          scheduleEmit(pid, cleanFile);
        }
      });
      watcher.on("error", () => {
        try { watcher.close(); } catch {}
        watchers.delete(norm);
      });
      watchers.set(norm, { watcher, projectIds });
    } catch {
      // 某些受限目录不支持 fs.watch 时静默降级为按需采样
    }
  }

  function watchProject(projectId) {
    const project = getProject?.(projectId);
    if (!project) return null;
    const watched = new Set([path.resolve(project.rootPath)]);
    attachDirWatcher(project.rootPath, project.id);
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
    return collectProjectSnapshot(project.id, { trigger: "watch_init" });
  }

  function getProjectTelemetry(projectId, { refresh = true } = {}) {
    if (!refresh && snapshots.has(projectId)) return snapshots.get(projectId);
    return watchProject(projectId);
  }

  function refreshTaskTelemetry(taskId) {
    const task = getTask?.(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const project = getProject?.(task.projectId);
    const projectSnap = project ? collectProjectSnapshot(project.id, { trigger: "task_refresh" }) : null;
    if (projectSnap) onTelemetry?.(projectSnap);
    return { taskTelemetry: projectSnap?.tasks[task.id] || inspectTask(task, project), projectTelemetry: projectSnap };
  }

  function dispose() {
    fuse?.dispose();
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
    for (const entry of watchers.values()) {
      try { entry.watcher.close(); } catch {}
    }
    watchers.clear();
  }

  return {
    watchProject,
    checkTaskUsage: id => fuse?.check(id),
    getProjectTelemetry,
    refreshTaskTelemetry,
    inspectTask,
    dispose,
  };
}
