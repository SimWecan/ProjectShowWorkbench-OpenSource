/**
 * orchestrator/worktree.mjs — 真实 Git worktree 生命周期、检查点、Scope Guard 与冲突雷达
 *
 * 使用 execFileSync / execFile 参数数组调用 Git，绝不拼接 shell。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { matchGlob, scrubSecrets } from "../core/protocol.mjs";

const MAX_DIFF_BYTES = 64 * 1024;
const MAX_UNTRACKED_SCAN_BYTES = 512 * 1024;

// Apple ships a launcher at /usr/bin/git. Resolve its selected tool once,
// off the dispatch path. Never replace a PATH override or a custom toolchain.
let appleGit;
export function initCheckoutGit() {
  if (process.platform !== "darwin" || appleGit || process.env.DEVELOPER_DIR || process.env.TOOLCHAINS) return;
  const search = process.env.PATH;
  appleGit = { search };
  for (const dir of search?.split(":") || []) {
    if (!path.isAbsolute(dir)) return;
    const candidate = path.join(dir, "git");
    try { fs.accessSync(candidate, fs.constants.X_OK); } catch { continue; }
    if (candidate !== "/usr/bin/git") return;
    try {
      const dev = execFileSync("/usr/bin/xcode-select", ["-p"], {
        cwd: "/", timeout: 500, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (path.isAbsolute(dev)) appleGit.binary = path.join(dev, "usr/bin/git");
    } catch { /* Missing command line tools: leave resolution to PATH. */ }
    return;
  }
}

export function checkoutGit() {
  if (!appleGit?.binary || process.env.PATH !== appleGit.search ||
      process.env.DEVELOPER_DIR || process.env.TOOLCHAINS) return "git";
  try { fs.accessSync(appleGit.binary, fs.constants.X_OK); } catch { return "git"; }
  return appleGit.binary;
}

function runGit(cwd, args, { trim = true, binary = "git" } = {}) {
  try {
    const stdout = execFileSync(binary, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: trim ? stdout.trim() : stdout, stderr: "" };
  } catch (err) {
    return {
      ok: false,
      code: err.status ?? 1,
      stdout: trim ? String(err.stdout || "").trim() : String(err.stdout || ""),
      stderr: String(err.stderr || err.message || "").trim(),
    };
  }
}

export function getHeadCommit(repoRoot) {
  const res = runGit(repoRoot, ["rev-parse", "HEAD"], { binary: checkoutGit() });
  return res.ok ? res.stdout : "";
}

export function checkoutArgs(maxWorkers = 4) {
  // Let Git count eligible entries during checkout. No pre-scan, config writes
  // or extra workers for small trees. Bound fan-out across concurrent lanes.
  const cpus = availableParallelism();
  const workers = Math.min(maxWorkers, cpus, Math.max(4, cpus - 2));
  return ["-c", `checkout.workers=${workers}`, "-c", "checkout.thresholdForParallelism=500",
    "worktree", "add", "--quiet"];
}

export function createWorktree(repoRoot, { branch, worktreePath, baseRef = "HEAD", initialCheckpoint }) {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const res = runGit(repoRoot, [...checkoutArgs(), "-b", branch, worktreePath, baseRef]);
  if (!res.ok) {
    return { ok: false, error: `创建 worktree 失败: ${res.stderr}` };
  }
  return finishWorktree({ branch, worktreePath, initialCheckpoint });
}

export function finishWorktree({ branch, worktreePath, initialCheckpoint, baseRef }, prepared) {
  let baseCommit;
  if (prepared) {
    // Check the current ref, linked repository, destination and checkout in
    // one Git read. Never publish a stale branch after the asynchronous gap.
    const actual = runGit(worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir",
      "--show-toplevel", "HEAD", baseRef + "^{commit}", "--symbolic-full-name", "HEAD"], { binary: checkoutGit() });
    const expected = [path.join(prepared.root, ".git"), worktreePath, prepared.commit,
      prepared.commit, "refs/heads/" + branch].join("\n");
    if (!actual.ok || actual.stdout.replaceAll("\r\n", "\n") !== expected) {
      throw Object.assign(Error("检出期间基线或工作区已变更，请重新派工"), { statusCode: 409 });
    }
    baseCommit = prepared.commit;
  } else baseCommit = getHeadCommit(worktreePath);
  const result = { ok: true, branch, worktreePath, baseCommit };
  // The initial checkpoint must identify the very same commit as the run.
  // Only reuse this read within creation. Later checkpoints read HEAD afresh.
  if (initialCheckpoint) result.checkpoint = writeCheckpoint(worktreePath, initialCheckpoint, baseCommit);
  return result;
}

export function isCrazySandboxBranch(branch) {
  return typeof branch === "string" && /^crazy\/[a-zA-Z0-9_-]+$/.test(branch);
}

export function isCrazyWorkerBranch(branch, runId = "") {
  if (typeof branch !== "string") return false;
  if (runId) {
    if (!/^[a-zA-Z0-9_-]+$/.test(runId)) return false;
    return branch.startsWith(`crazy-w/${runId}/`) && /^crazy-w\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+$/.test(branch);
  }
  return /^crazy-w\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9._-]+$/.test(branch);
}

/**
 * 为疯狂模式创建独立沙箱分支 crazy/<runId>（仅创建 Git ref，绝不切换主仓库 HEAD 或改动 main）。
 */
export function createCrazySandboxBranch(repoRoot, { runId, baseRef = "HEAD" } = {}) {
  const cleanRunId = String(runId || "").trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(cleanRunId)) {
    return { ok: false, error: `非法疯狂模式 runId: ${cleanRunId}` };
  }
  const branch = `crazy/${cleanRunId}`;
  const existing = runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}`]);
  if (existing.ok && existing.stdout) {
    return { ok: true, branch, baseCommit: existing.stdout, created: false };
  }
  const base = runGit(repoRoot, ["rev-parse", "--verify", "--end-of-options", baseRef]);
  if (!base.ok || !base.stdout) {
    return { ok: false, error: `无法解析基线引用 ${baseRef}: ${base.stderr}` };
  }
  const created = runGit(repoRoot, ["branch", "--", branch, base.stdout]);
  if (!created.ok) {
    return { ok: false, error: `创建沙箱分支 ${branch} 失败: ${created.stderr}` };
  }
  return { ok: true, branch, baseCommit: base.stdout, created: true };
}

/**
 * 从沙箱分支 crazy/<runId> 派生单轮/子任务隔离工作区（分支 crazy-w/<runId>/<slug>，避免与 refs/heads/crazy/<runId> 发生 Git D/F 冲突）。
 */
export function createCrazyWorkerWorktree(repoRoot, { runId, workerSlug, worktreePath, sandboxBranch = "" } = {}) {
  const cleanRunId = String(runId || "").trim();
  const cleanSlug = String(workerSlug || "step").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64) || "step";
  const targetSandbox = sandboxBranch || `crazy/${cleanRunId}`;
  if (!isCrazySandboxBranch(targetSandbox)) {
    return { ok: false, error: `非法疯狂模式沙箱分支: ${targetSandbox}` };
  }
  const branch = `crazy-w/${cleanRunId}/${cleanSlug}`;
  if (!isCrazyWorkerBranch(branch, cleanRunId)) {
    return { ok: false, error: `非法 Worker 派生分支: ${branch}` };
  }
  const wt = createWorktree(repoRoot, { branch, worktreePath, baseRef: `refs/heads/${targetSandbox}` });
  if (!wt.ok) return wt;
  return { ...wt, sandboxBranch: targetSandbox };
}

/**
 * 在隔离工作区内校验 Scope Guard 后提交改动（用于 API 沙箱工具写盘后生成可核验提交）。
 */
export function commitWorktreeChanges(worktreePath, { message, allowedPaths = [], forbiddenPaths = [], baseCommit = "" } = {}) {
  const scope = collectDiffAndScope(worktreePath, { baseCommit, strict: true, allowedPaths, forbiddenPaths });
  if (scope.scopeBlocked) {
    return {
      ok: false,
      code: "SCOPE_BLOCKED",
      error: `Scope Guard 拦截：存在越界或禁区文件 (${scope.outOfScopeFiles.join(", ")})`,
      scope,
    };
  }
  const status = runGit(worktreePath, ["status", "--porcelain", "-uall"]);
  if (!status.ok) return { ok: false, error: `读取工作区状态失败: ${status.stderr}`, scope };
  if (!status.stdout) {
    return { ok: true, committed: false, headCommit: getHeadCommit(worktreePath), scope };
  }
  const addRes = runGit(worktreePath, ["add", "-A"]);
  if (!addRes.ok) return { ok: false, error: `暂存改动失败: ${addRes.stderr}`, scope };
  const commitMsg = scrubSecrets(String(message || "chore(crazy): worker update")).slice(0, 200);
  const commitRes = runGit(worktreePath, [
    "-c", "user.name=ProjectShow Crazy Worker",
    "-c", "user.email=crazy-worker@projectshow.local",
    "commit", "-m", commitMsg,
  ]);
  if (!commitRes.ok) return { ok: false, error: `提交改动失败: ${commitRes.stderr}`, scope };
  return { ok: true, committed: true, headCommit: getHeadCommit(worktreePath), scope };
}

/** 安全清理 .td-worktrees 下的疯狂模式临时工作区（绝不误删主仓库） */
export function cleanupCrazyWorktree(repoRoot, worktreePath) {
  if (!repoRoot || !worktreePath) return { ok: false, reason: "missing_path" };
  try {
    const rootReal = fs.realpathSync(repoRoot);
    const tdBase = path.resolve(rootReal, ".td-worktrees");
    const wtResolved = path.resolve(worktreePath);
    if (wtResolved === rootReal || !wtResolved.startsWith(tdBase + path.sep)) {
      return { ok: false, reason: "outside_td_worktrees" };
    }
    const res = runGit(rootReal, ["worktree", "remove", "--force", wtResolved]);
    return { ok: res.ok, stderr: res.stderr };
  } catch (err) {
    return { ok: false, stderr: String(err?.message || err) };
  }
}

/** 创建轻量隐藏检查点引用 refs/td-checkpoints/<taskId>/<runId>/<seq> */
export function createCheckpoint(worktreePath, checkpoint) {
  return writeCheckpoint(worktreePath, checkpoint, getHeadCommit(worktreePath));
}

function writeCheckpoint(worktreePath, { taskId, runId, seq }, head) {
  if (!head) return { ok: false, error: "无法解析当前 worktree HEAD" };
  const safeTask = String(taskId).replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeRun = String(runId).replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeSeq = String(seq).padStart(3, "0");
  const refName = `refs/td-checkpoints/${safeTask}/${safeRun}/${safeSeq}`;
  const res = runGit(worktreePath, ["update-ref", refName, head], { binary: checkoutGit() });
  if (!res.ok) return { ok: false, error: `创建检查点失败: ${res.stderr}` };
  return { ok: true, ref: refName, commit: head };
}

/** 收集相对 baseCommit 的真实变更文件（含未提交更改）并执行 Scope Guard 越界检查 */
export function collectDiffAndScope(worktreePath, { strict = false, baseCommit, allowedPaths = [], forbiddenPaths = [] } = {}) {
  const changed = new Set();

  if (baseCommit) {
    const committed = runGit(worktreePath, ["diff", "--name-only", "-z", `${baseCommit}..HEAD`], { trim: false });
    if (strict && !committed.ok) throw new Error("无法核验任务基线");
    if (committed.ok && committed.stdout) {
      committed.stdout.split("\0").filter(Boolean).forEach((f) => changed.add(f));
    }
  }
  // 使用 --porcelain -uall -z：展开新建未追踪目录下的真实文件，并保留前导空格避免 slice(3) 截断路径首字母
  const status = runGit(worktreePath, ["status", "--porcelain", "-uall", "-z"], { trim: false });
  if (strict && !status.ok) throw new Error("无法读取任务改动");
  if (status.ok && status.stdout) {
    const entries = status.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const filePart = entry.slice(3);
      if (filePart) changed.add(filePart);
      if (xy.includes("R") || xy.includes("C")) {
        const origPart = entries[i + 1];
        if (origPart) changed.add(origPart);
        i += 1;
      }
    }
  }

  return classifyChangedFiles([...changed].sort(), allowedPaths, forbiddenPaths);
}

// Scope is task-specific even when several tasks share a single Git scan.
export function classifyChangedFiles(changedFiles, allowedPaths, forbiddenPaths) {
  const outOfScopeFiles = [];
  const forbiddenHits = [];

  for (const f of changedFiles) {
    if (forbiddenPaths.length && forbiddenPaths.some((p) => matchGlob(f, p))) {
      forbiddenHits.push(f);
      outOfScopeFiles.push(f);
      continue;
    }
    if (allowedPaths.length && !allowedPaths.some((p) => matchGlob(f, p))) {
      outOfScopeFiles.push(f);
    }
  }

  return {
    ok: true,
    changedFiles,
    outOfScopeFiles,
    forbiddenHits,
    scopeBlocked: outOfScopeFiles.length > 0,
  };
}

// A missing worktree must never fall back to the project root or an enclosing repo.
export function inspectGuiRun(root, run, contract) {
  const dir = run.worktreePath;
  const read = (cwd, ...args) => {
    const r = runGit(cwd, ["rev-parse", ...args]);
    if (!r.ok || !r.stdout) throw new Error("无法核验任务工作区");
    return r.stdout;
  };
  const real = fs.realpathSync;
  if (!root || !dir || !run.branch || !/^[0-9a-f]{40,64}$/.test(run.baseCommit) ||
      real(dir) === real(root) || real(read(dir, "--show-toplevel")) !== real(dir) ||
      real(read(root, "--path-format=absolute", "--git-common-dir")) !== real(read(dir, "--path-format=absolute", "--git-common-dir")) ||
      read(dir, "--symbolic-full-name", "HEAD") !== "refs/heads/" + run.branch) {
    throw new Error("执行分支或工作区不匹配");
  }
  const scope = collectDiffAndScope(dir, { baseCommit: run.baseCommit, strict: true,
    allowedPaths: contract?.allowedPaths, forbiddenPaths: contract?.forbiddenPaths });
  return { ...scope, baseCommit: run.baseCommit, headCommit: read(dir, "HEAD") };
}

export function gitOperationBusy(git) {
  const gitDir = git("rev-parse", "--absolute-git-dir").trim();
  return ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]
      .some(name => fs.existsSync(path.join(gitDir, name)));
}

// Delivery is tied to the HEAD recorded before this attempt, including when a
// rework reuses an old branch. Dirty files, empty commits and unrelated refs
// are never completion evidence. The full run scope remains the review scope.
export function inspectTaskCommit(root, run, contract = {}) {
  const dir = run.worktreePath;
  const start = run.commitBase || run.baseCommit;
  const scope = inspectGuiRun(root, run, contract);
  const head = scope.headCommit;
  const git = (...args) => {
    const res = runGit(dir, ["--no-optional-locks", ...args], { trim: false });
    if (!res.ok) throw new Error("无法核验派工提交");
    return res.stdout;
  };
  const pending = reason => ({ ready: false, reason, scope });
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(start)) return pending("invalid");
  if (git("status", "--porcelain=v1", "-z", "-uall")) return pending("dirty");
  if (head === start) return pending("waiting");
  if (gitOperationBusy(git)) return pending("busy");
  if (git("merge-base", run.baseCommit, start).trim() !== run.baseCommit ||
      git("merge-base", start, head).trim() !== start) return pending("invalid");
  const paths = from => git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", from, head, "--")
    .split("\0").filter(Boolean);
  const attemptChangedFiles = paths(start);
  const all = start === run.baseCommit ? attemptChangedFiles : paths(run.baseCommit);
  if (!attemptChangedFiles.length || !all.length) return pending("empty");
  const guards = checkScopePaths([...new Set([...all, ...attemptChangedFiles])], contract.allowedPaths, contract.forbiddenPaths);
  if (scope.scopeBlocked || guards.outOfScopeFiles.length) return pending("blocked");
  if (git("rev-parse", "HEAD").trim() !== head || git("symbolic-ref", "HEAD").trim() !== "refs/heads/" + run.branch ||
      git("status", "--porcelain=v1", "-z", "-uall")) return pending("dirty");
  return { ready: true, reason: "committed", scope: { ...scope, attemptChangedFiles, commitBase: start } };
}

/** 无副作用合并冲突雷达（git merge-tree --write-tree） */
export function dryRunMergeRadar(repoRoot, branchA, branchB) {
  const res = runGit(repoRoot, ["merge-tree", "--write-tree", "--name-only", "-z", "--", branchA, branchB], { trim: false });
  const [tree, ...fields] = res.stdout.split("\0");
  const conflictFiles = [];
  if (res.code === 1 && /^[a-f0-9]{40,64}$/.test(tree)) {
    for (const file of fields) {
      if (!file) break;
      conflictFiles.push(file);
    }
  }
  if (!res.ok && !conflictFiles.length) {
    return { ok: false, code: "GIT_OPERATION_FAILED", stderr: scrubSecrets(res.stderr).slice(0, 600), hasConflict: false, conflictFiles: [] };
  }
  return { ok: true, hasConflict: !!conflictFiles.length, conflictFiles, tree };
}

export { mergeTaskBranch } from "./merge-transaction.mjs";

export function isGitRepository(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return false;
  const res = runGit(dirPath, ["rev-parse", "--is-inside-work-tree"]);
  return res.ok && res.stdout === "true";
}

function validateRelativeRepoPath(worktreePath, relPath) {
  const raw = String(relPath ?? "").replace(/\\/g, "/").trim();
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.startsWith("~")) {
    throw Object.assign(new Error("非法文件路径：必须为工作区内相对路径"), { statusCode: 400 });
  }
  const normalized = path.posix.normalize(raw);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    throw Object.assign(new Error("非法文件路径：禁止目录穿越"), { statusCode: 400 });
  }
  const rootReal = fs.realpathSync(worktreePath);
  const fullPath = path.resolve(rootReal, normalized);
  if (fullPath !== rootReal && !fullPath.startsWith(rootReal + path.sep)) {
    throw Object.assign(new Error("非法文件路径：超出工作区边界"), { statusCode: 403 });
  }
  if (fs.existsSync(fullPath)) {
    const targetReal = fs.realpathSync(fullPath);
    if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
      throw Object.assign(new Error("非法文件路径：符号链接越出工作区边界"), { statusCode: 403 });
    }
  }
  return { normalized, fullPath };
}

function parseNumstat(output, separator = "\n") {
  const map = new Map();
  if (!output) return map;
  for (const line of output.split(separator)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const rawAdd = parts[0];
    const rawDel = parts[1];
    const filePath = parts.slice(2).join("\t").trim();
    if (!filePath) continue;
    const binary = rawAdd === "-" || rawDel === "-";
    map.set(filePath, {
      added: binary ? 0 : (Number.parseInt(rawAdd, 10) || 0),
      deleted: binary ? 0 : (Number.parseInt(rawDel, 10) || 0),
      binary,
    });
  }
  return map;
}

function getUntrackedSet(worktreePath) {
  const untracked = new Set();
  const status = runGit(worktreePath, ["status", "--porcelain", "-uall", "-z"], { trim: false });
  if (status.ok && status.stdout) {
    const entries = status.stdout.split("\0");
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const filePart = entry.slice(3);
      if (xy === "??" && filePart) untracked.add(filePart);
      if (xy.includes("R") || xy.includes("C")) i += 1;
    }
  }
  return untracked;
}

// For paths already classified by the current porcelain status. This only
// counts content, never decides whether a file is tracked or in scope.
export function readUntrackedStats(worktreePath, rel) {
  try {
    const { fullPath } = validateRelativeRepoPath(worktreePath, rel);
    const st = fs.statSync(fullPath);
    if (st.isFile()) {
      const buf = Buffer.alloc(Math.min(st.size, MAX_UNTRACKED_SCAN_BYTES));
      const fd = fs.openSync(fullPath, "r");
      let count;
      try { count = fs.readSync(fd, buf, 0, buf.length, 0); }
      finally { fs.closeSync(fd); }
      const content = buf.subarray(0, count);
      if (content.includes(0)) return { added: 0, binary: true };
      const text = content.toString("utf8");
      return { added: text ? text.split(/\r?\n/).length - Number(text.endsWith("\n")) : 0, binary: false };
    }
  } catch { /* Deleted between status and read, or outside the workspace. */ }
  return { added: 0, binary: false };
}

/** 统计每个改动文件的真实增删行与越界状态 */
export function collectFileStats(
  worktreePath,
  { baseCommit = "", changedFiles = [], outOfScopeFiles = [], forbiddenHits = [] } = {}
) {
  const outSet = new Set(outOfScopeFiles);
  const forbidSet = new Set(forbiddenHits);
  const untrackedSet = getUntrackedSet(worktreePath);

  // git diff --numstat <baseCommit> 同时涵盖提交改动与工作区未提交改动；无 baseCommit 时取 HEAD 与工作区
  const diffRef = baseCommit || (getHeadCommit(worktreePath) ? "HEAD" : "");
  const numstatArgs = diffRef ? ["diff", "--numstat", diffRef] : ["diff", "--numstat"];
  const numstatRes = runGit(worktreePath, numstatArgs, { trim: false });
  const statMap = parseNumstat(numstatRes.ok ? numstatRes.stdout : "");

  if (!diffRef) {
    const cachedRes = runGit(worktreePath, ["diff", "--cached", "--numstat"], { trim: false });
    const cachedMap = parseNumstat(cachedRes.ok ? cachedRes.stdout : "");
    for (const [k, v] of cachedMap.entries()) {
      const prev = statMap.get(k);
      statMap.set(k, {
        added: (prev?.added || 0) + v.added,
        deleted: (prev?.deleted || 0) + v.deleted,
        binary: Boolean(prev?.binary || v.binary),
      });
    }
  }

  let totalAdded = 0;
  let totalDeleted = 0;
  const fileStats = [];

  for (const rel of changedFiles) {
    let added = 0;
    let deleted = 0;
    let binary = false;
    let status = "modified";

    if (statMap.has(rel)) {
      const s = statMap.get(rel);
      added = s.added;
      deleted = s.deleted;
      binary = s.binary;
      const full = path.resolve(worktreePath, rel);
      if (!fs.existsSync(full)) status = "deleted";
    } else if (untrackedSet.has(rel)) {
      status = "untracked";
      ({ added, binary } = readUntrackedStats(worktreePath, rel));
    }

    totalAdded += added;
    totalDeleted += deleted;
    fileStats.push({
      path: rel,
      added,
      deleted,
      binary,
      status,
      outOfScope: outSet.has(rel),
      forbidden: forbidSet.has(rel),
    });
  }

  return { fileStats, totalAdded, totalDeleted };
}

/** 读取单个改动文件的真实 Unified Diff（含未追踪新建文件；脱敏并限制体积） */
export function collectFileDiff(worktreePath, relPath, { baseCommit = "", maxBytes = MAX_DIFF_BYTES } = {}) {
  const { normalized, fullPath } = validateRelativeRepoPath(worktreePath, relPath);
  const limit = Math.max(4096, Math.min(256 * 1024, Number(maxBytes) || MAX_DIFF_BYTES));
  const diffRef = baseCommit || (getHeadCommit(worktreePath) ? "HEAD" : "");

  let rawDiff = "";
  let status = "modified";
  let binary = false;

  const args = diffRef
    ? ["--literal-pathspecs", "diff", "--no-color", "-U3", diffRef, "--", normalized]
    : ["--literal-pathspecs", "diff", "--no-color", "-U3", "--", normalized];
  const res = runGit(worktreePath, args, { trim: false });
  if (res.ok && res.stdout) {
    rawDiff = res.stdout;
  } else if (!diffRef) {
    const cached = runGit(worktreePath, ["--literal-pathspecs", "diff", "--cached", "--no-color", "-U3", "--", normalized], { trim: false });
    if (cached.ok && cached.stdout) rawDiff = cached.stdout;
  }

  // 空 Diff 也可能是已跟踪文件、忽略项或无效基线。只有 Git 确认为未跟踪才合成新增。
  if (!rawDiff) status = "unchanged";
  const untracked = !rawDiff && res.ok && fs.existsSync(fullPath) && runGit(worktreePath,
    ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", normalized],
    { trim: false });
  if (untracked?.ok && untracked.stdout === normalized + "\0") {
    const st = fs.statSync(fullPath);
    if (st.isFile()) {
      status = "untracked";
      const readLen = Math.min(st.size, limit);
      const buf = Buffer.alloc(readLen);
      const fd = fs.openSync(fullPath, "r");
      try { fs.readSync(fd, buf, 0, readLen, 0); } finally { fs.closeSync(fd); }
      if (buf.includes(0)) {
        binary = true;
        rawDiff = `Binary file ${normalized} (${st.size} bytes)`;
      } else {
        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/);
        if (lines.length && lines[lines.length - 1] === "") lines.pop();
        rawDiff = [
          `--- /dev/null`,
          `+++ b/${normalized}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((l) => `+${l}`),
        ].join("\n");
        if (st.size > limit) rawDiff += `\n... (文件内容超过 ${limit} 字节，已截断)`;
      }
    }
  } else if (!fs.existsSync(fullPath) && rawDiff) {
    status = "deleted";
  }

  if (!binary && /Binary files .+ differ/i.test(rawDiff)) {
    binary = true;
  }

  let truncated = false;
  if (Buffer.byteLength(rawDiff, "utf8") > limit) {
    rawDiff = Buffer.from(rawDiff, "utf8").subarray(0, limit).toString("utf8") + "\n... (Diff 已截断)";
    truncated = true;
  }

  const scrubbed = scrubSecrets(rawDiff);
  let added = 0;
  let deleted = 0;
  for (const line of scrubbed.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
  }

  return {
    ok: true,
    path: normalized,
    status,
    binary,
    truncated,
    added,
    deleted,
    diff: scrubbed,
  };
}

const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** 解析 Git 引用为完整 40 位提交 SHA；无效时返回空字符串 */
export function resolveGitRef(repoDir, ref) {
  const clean = String(ref || "").trim();
  if (!repoDir || !clean || clean.startsWith("-") || !fs.existsSync(repoDir)) return "";
  const res = runGit(repoDir, ["rev-parse", "--verify", "--quiet", `${clean}^{commit}`]);
  return res.ok ? res.stdout : "";
}

/** 恢复丢失的派工记录。以主线为准，排除仅停留在分叉点的空分支。 */
export function findTaskRefs(repoDir, taskId, defaultBranch = "main") {
  const slug = String(taskId || "").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!slug) return null;
  const prefix = "td/" + slug;
  const mergePrefix = "merge: " + prefix;
  const trunk = resolveGitRef(repoDir, defaultBranch) || "HEAD";
  const log = runGit(repoDir, ["log", "--first-parent", "--format=%H %s",
    "--fixed-strings", "--grep=" + mergePrefix, trunk]);
  if (log.ok) {
    for (const line of log.stdout.split("\n")) {
      const [sha, label, branch] = line.split(/\s+/, 3);
      if (label !== "merge:" || !branch?.startsWith(prefix)) continue;
      if (/^(?:-r\d+)?$/.test(branch.slice(prefix.length))) {
        return { mergedCommit: sha, branch };
      }
    }
  }
  const branches = runGit(repoDir, ["for-each-ref", "--sort=-version:refname",
    "--format=%(refname:strip=2) %(objectname)", "refs/heads/" + prefix + "-r*"]);
  if (!branches.ok) return null;
  for (const line of branches.stdout.split("\n")) {
    const [branch, headCommit] = line.split(" ");
    if (!headCommit || !/^-r\d+$/.test(branch.slice(prefix.length))) continue;
    const base = runGit(repoDir, ["merge-base", trunk, headCommit]);
    if (base.ok && base.stdout !== headCommit) return { branch, baseCommit: base.stdout, headCommit };
  }
  return null;
}

/** 获取提交的第一父提交 SHA；根提交返回空字符串 */
export function getCommitParent(repoDir, sha) {
  const clean = String(sha || "").trim();
  if (!repoDir || !clean || clean.startsWith("-") || !fs.existsSync(repoDir)) return "";
  const res = runGit(repoDir, ["rev-parse", "--verify", "--quiet", `${clean}^1`]);
  return res.ok ? res.stdout : "";
}

export function checkScopePaths(changedFiles, allowedPaths = [], forbiddenPaths = []) {
  const outOfScopeFiles = [];
  const forbiddenHits = [];
  for (const f of changedFiles) {
    if (forbiddenPaths.length && forbiddenPaths.some((p) => matchGlob(f, p))) {
      forbiddenHits.push(f);
      outOfScopeFiles.push(f);
      continue;
    }
    if (allowedPaths.length && !allowedPaths.some((p) => matchGlob(f, p))) {
      outOfScopeFiles.push(f);
    }
  }
  return { outOfScopeFiles, forbiddenHits, scopeBlocked: outOfScopeFiles.length > 0 };
}

/** 收集历史提交范围 (baseRef..headRef) 的变更文件、增删行统计与 Scope Guard 状态 */
export function collectCommitRangeReview(
  repoDir,
  { baseRef = "", headRef = "HEAD", allowedPaths = [], forbiddenPaths = [] } = {}
) {
  const headSha = resolveGitRef(repoDir, headRef);
  if (!headSha) {
    return {
      ok: false,
      baseCommit: "",
      headCommit: "",
      changedFiles: [],
      outOfScopeFiles: [],
      forbiddenHits: [],
      scopeBlocked: false,
      fileStats: [],
      totalAdded: 0,
      totalDeleted: 0,
    };
  }
  const baseSha = (baseRef && resolveGitRef(repoDir, baseRef)) || getCommitParent(repoDir, headSha);
  const effectiveBase = baseSha || EMPTY_TREE_HASH;

  const statusMap = new Map();
  const nsRes = runGit(repoDir, ["diff", "--name-status", "--no-renames", "-z", effectiveBase, headSha], { trim: false });
  if (nsRes.ok && nsRes.stdout) {
    const tokens = nsRes.stdout.split("\0");
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const code = tokens[i];
      const rel = tokens[i + 1];
      if (!code || !rel) continue;
      const st = code.startsWith("A") ? "untracked" : code.startsWith("D") ? "deleted" : "modified";
      statusMap.set(rel, st);
    }
  }

  const numRes = runGit(repoDir, ["diff", "--numstat", "--no-renames", "-z", effectiveBase, headSha], { trim: false });
  const statMap = parseNumstat(numRes.ok ? numRes.stdout : "", "\0");
  const changedFiles = [...new Set([...statusMap.keys(), ...statMap.keys()])].sort();
  const scope = checkScopePaths(changedFiles, allowedPaths, forbiddenPaths);
  const outSet = new Set(scope.outOfScopeFiles);
  const forbidSet = new Set(scope.forbiddenHits);

  let totalAdded = 0;
  let totalDeleted = 0;
  const fileStats = [];
  for (const rel of changedFiles) {
    const s = statMap.get(rel) || { added: 0, deleted: 0, binary: false };
    totalAdded += s.added;
    totalDeleted += s.deleted;
    fileStats.push({
      path: rel,
      added: s.added,
      deleted: s.deleted,
      binary: s.binary,
      status: statusMap.get(rel) || "modified",
      outOfScope: outSet.has(rel),
      forbidden: forbidSet.has(rel),
    });
  }

  return {
    ok: true,
    baseCommit: baseSha || "",
    headCommit: headSha,
    changedFiles,
    ...scope,
    fileStats,
    totalAdded,
    totalDeleted,
  };
}

/** 读取历史提交范围中单个文件的真实 Unified Diff（路径穿越防护 + 脱敏 + 截断） */
export function collectCommitRangeFileDiff(
  repoDir,
  relPath,
  { baseRef = "", headRef = "HEAD", maxBytes = MAX_DIFF_BYTES } = {}
) {
  const { normalized } = validateRelativeRepoPath(repoDir, relPath);
  const headSha = resolveGitRef(repoDir, headRef);
  if (!headSha) {
    throw Object.assign(new Error("无法解析指定的历史提交"), { statusCode: 404 });
  }
  const baseSha = (baseRef && resolveGitRef(repoDir, baseRef)) || getCommitParent(repoDir, headSha);
  const effectiveBase = baseSha || EMPTY_TREE_HASH;
  const limit = Math.max(4096, Math.min(256 * 1024, Number(maxBytes) || MAX_DIFF_BYTES));

  const res = runGit(
    repoDir,
    ["--literal-pathspecs", "diff", "--no-color", "--no-renames", "-U3", effectiveBase, headSha, "--", normalized],
    { trim: false }
  );
  let rawDiff = res.ok ? res.stdout : "";
  let status = "modified";
  if (/^--- \/dev\/null$/m.test(rawDiff)) status = "untracked";
  else if (/^\+\+\+ \/dev\/null$/m.test(rawDiff)) status = "deleted";

  const binary = /Binary files .+ differ/i.test(rawDiff);
  let truncated = false;
  if (Buffer.byteLength(rawDiff, "utf8") > limit) {
    rawDiff = Buffer.from(rawDiff, "utf8").subarray(0, limit).toString("utf8") + "\n... (Diff 已截断)";
    truncated = true;
  }
  const scrubbed = scrubSecrets(rawDiff);
  let added = 0;
  let deleted = 0;
  for (const line of scrubbed.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
  }

  return {
    ok: true,
    path: normalized,
    status,
    binary,
    truncated,
    added,
    deleted,
    commit: headSha,
    baseCommit: baseSha || "",
    diff: scrubbed,
  };
}

/** 采集历史提交记录列表（含每个提交的改动文件与增删行统计，兼容 --no-ff 合并提交） */
export function collectCommitHistory(
  repoDir,
  { baseRef = "", headRef = "", grep = "", paths = [], limit = 15 } = {}
) {
  if (!repoDir || !isGitRepository(repoDir)) return [];
  const maxN = Math.max(1, Math.min(50, Number(limit) || 15));
  const args = [
    "--literal-pathspecs",
    "log",
    "--no-color",
    "--no-renames",
    "-m",
    "--first-parent",
    "-n",
    String(maxN),
    "--numstat",
    "-z",
    "--format=%x1e%H%x1f%h%x1f%aI%x1f%an%x1f%P%x1f%s",
  ];
  const cleanBase = baseRef ? resolveGitRef(repoDir, baseRef) : "";
  const cleanHead = headRef ? resolveGitRef(repoDir, headRef) : "";
  if (cleanBase && cleanHead) args.push(`${cleanBase}..${cleanHead}`);
  else if (cleanHead) args.push(cleanHead);
  if (grep && !String(grep).startsWith("-")) {
    args.push("--fixed-strings", "--regexp-ignore-case", `--grep=${String(grep)}`);
  }
  const cleanPaths = (Array.isArray(paths) ? paths : []).filter(p => typeof p === "string" && p);
  if (cleanPaths.length) args.push("--", ...cleanPaths);

  const res = runGit(repoDir, args, { trim: false });
  if (!res.ok || !res.stdout) return [];

  const commits = [];
  for (const chunk of res.stdout.split("\x1e")) {
    if (!chunk.trim()) continue;
    const lines = chunk.split("\0");
    const header = lines[0] || "";
    const parts = header.split("\x1f");
    if (parts.length < 6) continue;
    const [sha, shortSha, date, author, parents, ...subjectParts] = parts;
    const subject = scrubSecrets(subjectParts.join("\x1f").trim());
    const statMap = parseNumstat(lines.slice(1).join("\0").replace(/^\n/, ""), "\0");
    let added = 0;
    let deleted = 0;
    const files = [];
    for (const [fp, s] of statMap.entries()) {
      added += s.added;
      deleted += s.deleted;
      files.push({ path: fp, added: s.added, deleted: s.deleted, binary: s.binary, status: "modified" });
    }
    commits.push({
      sha,
      shortSha,
      firstParent: parents.split(" ")[0],
      isMerge: parents.includes(" "),
      date,
      author,
      subject,
      fileCount: files.length,
      added,
      deleted,
      files,
    });
  }
  return commits;
}
