/**
 * orchestrator/worktree.mjs — 真实 Git worktree 生命周期、检查点、Scope Guard 与冲突雷达
 *
 * 严格使用 execFileSync('git', argv) 参数数组调用，绝不拼接 shell。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { matchGlob, scrubSecrets } from "../core/protocol.mjs";

const MAX_DIFF_BYTES = 64 * 1024;
const MAX_UNTRACKED_SCAN_BYTES = 512 * 1024;

function runGit(cwd, args, { trim = true } = {}) {
  try {
    const stdout = execFileSync("git", args, {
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
  const res = runGit(repoRoot, ["rev-parse", "HEAD"]);
  return res.ok ? res.stdout : "";
}

export function createWorktree(repoRoot, { branch, worktreePath, baseRef = "HEAD" }) {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const res = runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseRef]);
  if (!res.ok) {
    return { ok: false, error: `创建 worktree 失败: ${res.stderr}` };
  }
  const baseCommit = getHeadCommit(worktreePath);
  return { ok: true, branch, worktreePath, baseCommit };
}

/** 创建轻量隐藏检查点引用 refs/td-checkpoints/<taskId>/<runId>/<seq> */
export function createCheckpoint(worktreePath, { taskId, runId, seq }) {
  const head = getHeadCommit(worktreePath);
  if (!head) return { ok: false, error: "无法解析当前 worktree HEAD" };
  const safeTask = String(taskId).replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeRun = String(runId).replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeSeq = String(seq).padStart(3, "0");
  const refName = `refs/td-checkpoints/${safeTask}/${safeRun}/${safeSeq}`;
  const res = runGit(worktreePath, ["update-ref", refName, head]);
  if (!res.ok) return { ok: false, error: `创建检查点失败: ${res.stderr}` };
  return { ok: true, ref: refName, commit: head };
}

/** 收集相对 baseCommit 的真实变更文件（含未提交更改）并执行 Scope Guard 越界检查 */
export function collectDiffAndScope(worktreePath, { baseCommit, allowedPaths = [], forbiddenPaths = [] } = {}) {
  const changed = new Set();

  if (baseCommit) {
    const committed = runGit(worktreePath, ["diff", "--name-only", "-z", `${baseCommit}..HEAD`], { trim: false });
    if (committed.ok && committed.stdout) {
      committed.stdout.split("\0").filter(Boolean).forEach((f) => changed.add(f));
    }
  }
  // 使用 --porcelain -uall -z：展开新建未追踪目录下的真实文件，并保留前导空格避免 slice(3) 截断路径首字母
  const status = runGit(worktreePath, ["status", "--porcelain", "-uall", "-z"], { trim: false });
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

  const changedFiles = [...changed].sort();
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

/** 无副作用合并冲突雷达（git merge-tree --write-tree） */
export function dryRunMergeRadar(repoRoot, branchA, branchB) {
  const res = runGit(repoRoot, ["merge-tree", "--write-tree", "--name-only", branchA, branchB]);
  if (res.ok) {
    return { ok: true, hasConflict: false, conflictFiles: [] };
  }
  const lines = `${res.stdout}\n${res.stderr}`.split("\n").map((l) => l.trim()).filter(Boolean);
  const conflictFiles = [];
  for (const line of lines) {
    const m = line.match(/^CONFLICT\s+\([^)]+\):\s+.*?\s+in\s+(.+)$/);
    if (m && m[1]) conflictFiles.push(m[1].trim());
  }
  return { ok: true, hasConflict: true, conflictFiles, raw: lines.slice(0, 20) };
}

/** 用户确认后将任务分支合并入目标分支；冲突时立即中止合并保护主分支 */
export function mergeTaskBranch(repoRoot, { taskBranch, targetBranch = "main" }) {
  const checkout = runGit(repoRoot, ["checkout", targetBranch]);
  if (!checkout.ok) {
    return { ok: false, conflict: false, error: `切换目标分支失败: ${checkout.stderr}` };
  }
  const merge = runGit(repoRoot, ["merge", "--no-ff", "-m", `merge: ${taskBranch} into ${targetBranch}`, taskBranch]);
  if (!merge.ok) {
    runGit(repoRoot, ["merge", "--abort"]);
    return {
      ok: false,
      conflict: true,
      error: `合并冲突已中止并保护 ${targetBranch}：${merge.stderr || merge.stdout}`,
    };
  }
  return { ok: true, conflict: false, commit: getHeadCommit(repoRoot) };
}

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

function parseNumstat(output) {
  const map = new Map();
  if (!output) return map;
  for (const line of output.split("\n")) {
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
      try {
        const { fullPath } = validateRelativeRepoPath(worktreePath, rel);
        const st = fs.statSync(fullPath);
        if (st.isFile()) {
          const readLen = Math.min(st.size, MAX_UNTRACKED_SCAN_BYTES);
          const buf = Buffer.alloc(readLen);
          const fd = fs.openSync(fullPath, "r");
          try { fs.readSync(fd, buf, 0, readLen, 0); } finally { fs.closeSync(fd); }
          if (buf.includes(0)) {
            binary = true;
          } else {
            const text = buf.toString("utf8");
            added = text ? text.split(/\r?\n/).length - (text.endsWith("\n") ? 1 : 0) : 0;
          }
        }
      } catch {}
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
    ? ["diff", "--no-color", "-U3", diffRef, "--", normalized]
    : ["diff", "--no-color", "-U3", "--", normalized];
  const res = runGit(worktreePath, args, { trim: false });
  if (res.ok && res.stdout) {
    rawDiff = res.stdout;
  } else if (!diffRef) {
    const cached = runGit(worktreePath, ["diff", "--cached", "--no-color", "-U3", "--", normalized], { trim: false });
    if (cached.ok && cached.stdout) rawDiff = cached.stdout;
  }

  if (!rawDiff && fs.existsSync(fullPath)) {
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
