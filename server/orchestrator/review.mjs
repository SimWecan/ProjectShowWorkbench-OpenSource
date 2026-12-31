/**
 * server/orchestrator/review.mjs — P4.2 右栏实证审核区后端能力
 *
 * 职责：
 * - 汇总任务真实 Git 变更（按文件增删行统计、Scope Guard 越界与禁区标记）
 * - 读取单个改动文件的真实 Unified Diff（路径穿越防护 + 敏感凭据脱敏）
 * - 一键实跑任务契约声明的 verifyCommands（禁止执行未在契约中声明的任意命令）
 * - 聚合任务级 Token 成本（复用 P1.3 tokenLedger.getTaskCost）
 */

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { matchGlob, scrubSecrets } from "../core/protocol.mjs";
import { redactSensitiveText } from "../core/redaction.mjs";
import {
  checkoutGit,
  collectCommitHistory,
  collectCommitRangeFileDiff,
  collectCommitRangeReview,
  collectDiffAndScope,
  collectFileDiff,
  collectFileStats,
  readUntrackedStats,
  findTaskRefs,
  getCommitParent,
  isGitRepository,
  resolveGitRef,
} from "./worktree.mjs";
import {
  buildCreativeFileDiff,
  collectCreativeDiffAndScope,
  isCreativeSandbox,
} from "./creative-workspace.mjs";
import { buildLayeredVerificationPlan, classifyVerifyCommand } from "./verification-policy.mjs";

export { classifyVerifyCommand };
export const VERIFY_COMMAND_TYPES = Object.freeze({
  TARGETED_TEST: "targeted_test",
  FULL_TEST: "full_test",
  GENERAL: "general",
});
export const VERIFY_TIMEOUT_POLICY = Object.freeze({
  targeted_test: Object.freeze({ defaultTimeoutMs: 60_000, maxTimeoutMs: 180_000 }),
  full_test: Object.freeze({ defaultTimeoutMs: 300_000, maxTimeoutMs: 900_000 }),
  general: Object.freeze({ defaultTimeoutMs: 60_000, maxTimeoutMs: 180_000 }),
});
const DEFAULT_VERIFY_TIMEOUT_MS = VERIFY_TIMEOUT_POLICY.general.defaultTimeoutMs;
const HISTORY_HEADROOM_MS = 5_000;
const MAX_OUTPUT_BYTES = 16_384;
const COMMIT_SHA_RE = /^[0-9a-fA-F]{4,40}$/;

const scrubCommandList = list => (Array.isArray(list) ? list : []).map(item => redactSensitiveText(String(item ?? "")));
function publicVerificationPlan(plan = {}) {
  return {
    ...plan,
    commands: scrubCommandList(plan.commands),
    affectedTests: scrubCommandList(plan.affectedTests),
    generatedTests: scrubCommandList(plan.generatedTests),
    deferredCommands: scrubCommandList(plan.deferredCommands),
  };
}

function deriveGitPathPrefixes(allowedPaths = []) {
  const prefixes = [];
  for (const raw of allowedPaths) {
    const clean = String(raw || "").replace(/\\/g, "/").trim().replace(/^\.\//, "");
    if (!clean || clean.startsWith("/") || clean.startsWith("..") || clean.startsWith("-")) continue;
    const wildcardIdx = clean.search(/[*?[\]]/);
    let prefix = wildcardIdx >= 0 ? clean.slice(0, wildcardIdx) : clean;
    prefix = prefix.replace(/\/+$/, "");
    if (!prefix || prefix === "." || prefix === "..") continue;
    prefixes.push(prefix);
  }
  return [...new Set(prefixes)].slice(0, 12);
}

const TASK_NUMBER = /(?:^|[^a-z0-9_])(P\d+(?:\.\d+)+)(?![a-z0-9_]|\.\d)/i;

function taskLabels(task) {
  const id = String(task.id || "").trim();
  const number = String(task.title || "").match(TASK_NUMBER)?.[1];
  return [...new Set([id, number].filter(Boolean))];
}

// Git 的 --grep 也搜索正文，且 P4.2 会命中 P4.20。只接受标题中的完整标识。
function mentionsLabel(subject, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const suffix = /^P\d+(?:\.\d+)+$/i.test(label) ? "(?![a-z0-9_]|\\.\\d)" : "(?![a-z0-9_]|[.-][a-z0-9_])";
  return new RegExp("(?:^|[^a-z0-9_])" + escaped + suffix, "i").test(subject)
    || new RegExp("\\btd/" + escaped + "-r\\d+(?=\\s|$)", "i").test(subject);
}

function isMerge(commit) {
  return commit.isMerge || /^merge:\s/i.test(commit.subject);
}

function preferMerge(commits) {
  return commits.find(isMerge) || commits[0];
}

function findTaskHistory(repoDir, task, evidencePaths = []) {
  const paths = [...new Set(evidencePaths.filter(p => typeof p === "string" && p))];
  const allowed = Array.isArray(task.contract?.allowedPaths) ? task.contract.allowedPaths : [];
  const overlaps = (c, pattern) => c.files.some(f => matchGlob(f.path, pattern));
  for (const label of taskLabels(task)) {
    const matches = collectCommitHistory(repoDir, { grep: label, paths, limit: 50 })
      .filter(c => c.files.length && mentionsLabel(c.subject, label));
    if (!matches.length) continue;
    if (paths.length) {
      // 先看快照文件覆盖数，避免仅修改一个公共文件的同名提交抢占实际实现。
      const best = Math.max(...matches.map(c => c.fileCount));
      return [preferMerge(matches.filter(c => c.fileCount === best))];
    }
    const scoped = matches.filter(c => allowed.some(pattern => overlaps(c, pattern)));
    const candidates = scoped.length ? scoped : matches;
    const head = preferMerge(candidates);
    if (isMerge(head)) return [head];
    // 非连续提交之间可能有其他任务写入同一文件，不拼接跨任务的 Diff 范围。
    const series = [head];
    for (const commit of candidates.slice(1, 10)) {
      if (commit.sha !== series.at(-1).firstParent) break;
      series.push(commit);
    }
    return series;
  }
  // 弱路径证据不能把另一任务的合并或编号重新引入结果。
  const prefixes = paths.length ? paths : deriveGitPathPrefixes(allowed);
  if (!prefixes.length) return [];
  const fallback = collectCommitHistory(repoDir, { paths: prefixes, limit: 50 })
    .filter(c => !TASK_NUMBER.test(c.subject) && !/\btd\/[^\s]+-r\d+\b/i.test(c.subject));
  if (paths.length) {
    // 无标识的批量提交必须唯一覆盖整份快照，否则保留快照，不猜测最新一次改动。
    const full = fallback.filter(c => c.firstParent && c.fileCount === paths.length);
    return full.length === 1 ? full : [];
  }
  const coverage = fallback.map(c => allowed.filter(pattern => overlaps(c, pattern)).length);
  const best = Math.max(0, ...coverage);
  if (!best) return [];
  const candidates = fallback.filter((_, index) => coverage[index] === best);
  return [preferMerge(candidates)];
}

/** 解析已完成任务的代码变动历史（按优先级：mergedCommit → 现存 worktree → 历史分支/检查点 → 持久化快照 → Git log 回溯） */
export function resolveDoneTaskHistory(task, project, ctx = null) {
  const workCtx = ctx || resolveTaskWorkContext(task, project);
  const allowedPaths = Array.isArray(task?.contract?.allowedPaths) ? task.contract.allowedPaths : [];
  const forbiddenPaths = Array.isArray(task?.contract?.forbiddenPaths) ? task.contract.forbiddenPaths : [];
  const projectRepo = project?.rootPath && isGitRepository(project.rootPath) ? project.rootPath : "";
  const repoDir = projectRepo || (workCtx.workDir && isGitRepository(workCtx.workDir) ? workCtx.workDir : "");
  const ev = task?.evidence || {};

  const snapshotHead = repoDir && ev.headCommit ? resolveGitRef(repoDir, ev.headCommit) : "";
  const recordedMerge = repoDir && ev.mergedCommit ? resolveGitRef(repoDir, ev.mergedCommit) : "";
  const inferred = repoDir && !workCtx.run && !recordedMerge && !snapshotHead
    ? findTaskRefs(repoDir, task.id, project?.defaultBranch || "main")
    : null;

  // 1. 合入结果以主线第一父提交为基线，避免包含并行分支的变动。
  const mergedSha = recordedMerge || inferred?.mergedCommit;
  if (mergedSha) {
    const baseRef = getCommitParent(repoDir, mergedSha);
    const range = collectCommitRangeReview(repoDir, { baseRef, headRef: mergedSha, allowedPaths, forbiddenPaths });
    return {
      historySource: "merged_commit",
      mergedCommit: mergedSha,
      branch: inferred?.branch,
      baseCommit: range.baseCommit,
      headCommit: mergedSha,
      repoDir,
      range,
      historyCommits: collectCommitHistory(repoDir, { baseRef, headRef: mergedSha, limit: 1 }),
    };
  }

  // 2. 仍保留的隔离 worktree
  if (workCtx.source === "worktree" && workCtx.workDir && isGitRepository(workCtx.workDir)) {
    const scope = collectDiffAndScope(workCtx.workDir, {
      baseCommit: workCtx.baseCommit,
      allowedPaths,
      forbiddenPaths,
    });
    const stats = collectFileStats(workCtx.workDir, {
      baseCommit: workCtx.baseCommit,
      changedFiles: scope.changedFiles,
      outOfScopeFiles: scope.outOfScopeFiles,
      forbiddenHits: scope.forbiddenHits,
    });
    const historyCommits = collectCommitHistory(workCtx.workDir, {
      baseRef: workCtx.baseCommit,
      headRef: "HEAD",
      limit: 15,
    });
    if (scope.changedFiles.length > 0 || historyCommits.length > 0) {
      return {
        historySource: "worktree",
        mergedCommit: "",
        baseCommit: workCtx.baseCommit,
        headCommit: "HEAD",
        repoDir: workCtx.workDir,
        useLiveWorktree: true,
        range: { ok: true, ...scope, ...stats },
        historyCommits,
      };
    }
  }

  // 3. 历史分支或检查点引用仍在仓库内
  const run = workCtx.run || inferred;
  if (repoDir && run) {
    const branchSha = inferred?.headCommit || (run.branch ? resolveGitRef(repoDir, run.branch) : "");
    const lastCp = Array.isArray(run.checkpoints) ? run.checkpoints[run.checkpoints.length - 1] : "";
    const cpSha = !branchSha && lastCp ? resolveGitRef(repoDir, lastCp) : "";
    const headSha = branchSha || cpSha;
    if (headSha) {
      const baseRef = run.baseCommit || getCommitParent(repoDir, headSha);
      const range = collectCommitRangeReview(repoDir, {
        baseRef,
        headRef: headSha,
        allowedPaths,
        forbiddenPaths,
      });
      const historyCommits = collectCommitHistory(repoDir, {
        baseRef,
        headRef: headSha,
        limit: 15,
      });
      if (range.changedFiles.length > 0 || historyCommits.length > 0) {
        return {
          historySource: branchSha ? "branch" : "checkpoint",
          branch: run.branch,
          mergedCommit: "",
          baseCommit: range.baseCommit,
          headCommit: headSha,
          repoDir,
          range,
          historyCommits,
        };
      }
    }
  }

  // 4. 持久化在 task.evidence 中的历史快照
  const evFileStats = Array.isArray(ev.fileStats) ? ev.fileStats : [];
  const evChanged = Array.isArray(ev.changedFiles) ? ev.changedFiles : [];
  if (evFileStats.length > 0 || evChanged.length > 0) {
    const outSet = new Set(Array.isArray(ev.outOfScopeFiles) ? ev.outOfScopeFiles : []);
    const forbidSet = new Set(Array.isArray(ev.forbiddenHits) ? ev.forbiddenHits : []);
    const changedFiles = evChanged.length ? evChanged : evFileStats.map(f => f.path);
    const matched = repoDir && !snapshotHead ? findTaskHistory(repoDir, task, changedFiles) : [];
    const headSha = snapshotHead || matched[0]?.sha || "";
    const baseSha = matched[0]?.firstParent ?? (headSha
      ? resolveGitRef(repoDir, ev.baseCommit) || getCommitParent(repoDir, headSha)
      : "");
    const historyCommits = matched.length ? matched : headSha
      ? collectCommitHistory(repoDir, { baseRef: baseSha, headRef: headSha, paths: changedFiles, limit: 15 })
      : [];
    const gitStats = new Map(historyCommits[0]?.files.map(f => [f.path, f]));
    const fileStats = evFileStats.length
      ? evFileStats
      : evChanged.map((fp) => ({
          path: fp,
          added: 0,
          deleted: 0,
          binary: false,
          status: "modified",
          ...gitStats.get(fp),
          outOfScope: outSet.has(fp),
          forbidden: forbidSet.has(fp),
        }));
    const totalAdded = Number.isFinite(Number(ev.totalAdded))
      ? Number(ev.totalAdded)
      : fileStats.reduce((s, f) => s + (Number(f.added) || 0), 0);
    const totalDeleted = Number.isFinite(Number(ev.totalDeleted))
      ? Number(ev.totalDeleted)
      : fileStats.reduce((s, f) => s + (Number(f.deleted) || 0), 0);
    return {
      historySource: "evidence_snapshot",
      mergedCommit: ev.mergedCommit || "",
      baseCommit: baseSha || "",
      headCommit: headSha,
      repoDir,
      range: {
        ok: true,
        changedFiles,
        outOfScopeFiles: [...outSet],
        forbiddenHits: [...forbidSet],
        scopeBlocked: outSet.size > 0,
        fileStats,
        totalAdded,
        totalDeleted,
      },
      historyCommits,
    };
  }

  // 5. 外部提交：任务 ID → 标题编号 → 最小范围的路径回退。
  if (repoDir) {
    const historyCommits = findTaskHistory(repoDir, task);
    if (historyCommits.length) {
      const aggMap = new Map();
      for (const c of historyCommits) {
        for (const f of c.files || []) {
          const prev = aggMap.get(f.path);
          if (prev) {
            prev.added += f.added;
            prev.deleted += f.deleted;
            prev.binary = prev.binary || f.binary;
          } else {
            aggMap.set(f.path, { ...f, outOfScope: false, forbidden: false });
          }
        }
      }
      const fileStats = [...aggMap.values()].sort((a, b) => a.path.localeCompare(b.path));
      const changedFiles = fileStats.map((f) => f.path);
      const totalAdded = fileStats.reduce((s, f) => s + f.added, 0);
      const totalDeleted = fileStats.reduce((s, f) => s + f.deleted, 0);
      const newestSha = historyCommits[0].sha;
      const oldestParent = historyCommits.at(-1).firstParent;
      return {
        historySource: "git_log",
        mergedCommit: "",
        baseCommit: oldestParent,
        headCommit: newestSha,
        repoDir,
        range: {
          ok: true,
          changedFiles,
          outOfScopeFiles: [],
          forbiddenHits: [],
          scopeBlocked: false,
          fileStats,
          totalAdded,
          totalDeleted,
        },
        historyCommits,
      };
    }
  }

  return {
    historySource: "none",
    mergedCommit: ev.mergedCommit || "",
    baseCommit: "",
    headCommit: "",
    repoDir,
    range: null,
    historyCommits: [],
  };
}

export function resolveTaskWorkContext(task, project) {
  const runs = Array.isArray(task?.runs) ? task.runs : [];
  const run = runs.find((r) => r.id === task?.activeRunId) || runs[runs.length - 1] || null;
  if (run?.worktreePath && fs.existsSync(run.worktreePath)) {
    return {
      run,
      workDir: run.worktreePath,
      baseCommit: run.baseCommit || "",
      source: "worktree",
    };
  }
  if (project?.rootPath && fs.existsSync(project.rootPath)) {
    return {
      run,
      workDir: project.rootPath,
      baseCommit: "",
      source: "project_root",
    };
  }
  return {
    run,
    workDir: "",
    baseCommit: "",
    source: "none",
  };
}

/** 构造任务实证审核快照（真实 Git 统计 + Scope Guard + verifyCommands + Token 成本 + 审核简报 + 已完成任务代码变更历史） */
export function buildTaskReviewSnapshot({ task, project, tokenLedger, verification = {} } = {}) {
  const ctx = resolveTaskWorkContext(task, project);
  const allowedPaths = Array.isArray(task?.contract?.allowedPaths) ? task.contract.allowedPaths : [];
  const forbiddenPaths = Array.isArray(task?.contract?.forbiddenPaths) ? task.contract.forbiddenPaths : [];
  const contractVerifyCommands = Array.isArray(task?.contract?.verifyCommands)
    ? task.contract.verifyCommands.map((c) => String(c || "").trim()).filter(Boolean)
    : [];

  const isHistory = task?.status === "done";
  let branch = ctx.run?.branch || "";
  let historySource = isHistory ? "none" : "live";
  let mergedCommit = task?.evidence?.mergedCommit || "";
  let historyCommits = [];
  let isGitRepo = false;
  let scope = {
    ok: true,
    changedFiles: [],
    outOfScopeFiles: [],
    forbiddenHits: [],
    scopeBlocked: false,
  };
  let stats = {
    fileStats: [],
    totalAdded: 0,
    totalDeleted: 0,
  };

  if (isHistory) {
    const history = resolveDoneTaskHistory(task, project, ctx);
    historySource = history.historySource;
    branch = history.branch || branch;
    mergedCommit = history.mergedCommit || mergedCommit;
    historyCommits = history.historyCommits || [];
    isGitRepo = Boolean(history.repoDir) || Boolean(ctx.workDir && isGitRepository(ctx.workDir));
    if (history.range) {
      scope = {
        ok: true,
        changedFiles: history.range.changedFiles || [],
        outOfScopeFiles: history.range.outOfScopeFiles || [],
        forbiddenHits: history.range.forbiddenHits || [],
        scopeBlocked: Boolean(history.range.scopeBlocked),
      };
      stats = {
        fileStats: history.range.fileStats || [],
        totalAdded: Number(history.range.totalAdded) || 0,
        totalDeleted: Number(history.range.totalDeleted) || 0,
      };
    }
  } else if (ctx.workDir && isGitRepository(ctx.workDir)) {
    isGitRepo = true;
    scope = collectDiffAndScope(ctx.workDir, {
      baseCommit: ctx.baseCommit,
      allowedPaths,
      forbiddenPaths,
    });
    stats = collectFileStats(ctx.workDir, {
      baseCommit: ctx.baseCommit,
      changedFiles: scope.changedFiles,
      outOfScopeFiles: scope.outOfScopeFiles,
      forbiddenHits: scope.forbiddenHits,
    });
  } else if (ctx.workDir && isCreativeSandbox(ctx.workDir)) {
    const creativeScope = collectCreativeDiffAndScope(ctx.workDir, {
      allowedPaths,
      forbiddenPaths,
    });
    scope = {
      ok: true,
      changedFiles: creativeScope.changedFiles || [],
      outOfScopeFiles: creativeScope.outOfScopeFiles || [],
      forbiddenHits: creativeScope.forbiddenHits || [],
      scopeBlocked: Boolean(creativeScope.scopeBlocked),
    };
    const outSet = new Set(scope.outOfScopeFiles);
    const forbidSet = new Set(scope.forbiddenHits);
    const fileStats = (creativeScope.fileChanges || []).map((f) => ({
      path: f.path,
      added: Number(f.addedLines) || 0,
      deleted: Number(f.deletedLines) || 0,
      binary: false,
      status: f.status || "modified",
      outOfScope: outSet.has(f.path),
      forbidden: forbidSet.has(f.path),
    }));
    stats = {
      fileStats,
      totalAdded: fileStats.reduce((s, f) => s + f.added, 0),
      totalDeleted: fileStats.reduce((s, f) => s + f.deleted, 0),
    };
  }

  let taskCost = null;
  if (tokenLedger && typeof tokenLedger.getTaskCost === "function") {
    try {
      const rawCost = tokenLedger.getTaskCost(task.id, {
        projectId: task.projectId,
        runId: ctx.run?.id || "",
      });
      taskCost = {
        taskId: rawCost.taskId,
        runId: rawCost.runId,
        currency: rawCost.currency,
        symbol: rawCost.symbol,
        baseline: rawCost.baseline,
        delta: rawCost.delta,
        reviewCost: rawCost.reviewCost,
        warning: rawCost.warning,
      };
    } catch {
      taskCost = null;
    }
  }

  // P6.3：后台预检结果持久化在 task.precheck；兼容读取 evidence.precheck。
  const storedPrecheck = task?.precheck || task?.evidence?.precheck || null;
  const precheck = storedPrecheck || {
    taskId: task.id,
    projectId: task.projectId,
    status: "idle",
    checks: { verify: null, scope: null, secrets: null },
    updatedAt: null,
  };

  const creativeReview = buildCreativeReviewSnapshot({
    task,
    project,
    ctx,
    changedFiles: scope.changedFiles,
    isGitRepo,
  });

  const verificationPlan = publicVerificationPlan(buildLayeredVerificationPlan({
    workDir: ctx.workDir,
    commands: contractVerifyCommands,
    changedFiles: scope.changedFiles,
    requireFull: verification.requireFull === true,
    fullReason: verification.reason || "required",
  }));

  return {
    taskId: task.id,
    projectId: task.projectId,
    title: task.title,
    status: task.status,
    isHistory,
    historySource,
    mergedCommit,
    historyCommits,
    goal: task.contract?.goal || "",
    assignee: task.assignee || null,
    runId: ctx.run?.id || null,
    branch,
    workDir: ctx.workDir,
    workDirSource: ctx.source,
    isGitRepo,
    allowedPaths,
    forbiddenPaths,
    changedFiles: scope.changedFiles,
    outOfScopeFiles: scope.outOfScopeFiles,
    forbiddenHits: scope.forbiddenHits,
    scopeBlocked: scope.scopeBlocked,
    fileStats: stats.fileStats,
    totalAdded: stats.totalAdded,
    totalDeleted: stats.totalDeleted,
    verifyCommands: verificationPlan.commands,
    contractVerifyCommands: scrubCommandList(contractVerifyCommands),
    verificationPlan,
    lastVerify: task.evidence?.verifyRun || null,
    reviewBrief: task.evidence?.reviewBrief || null,
    precheck,
    autoprobe: precheck,
    supervision: task.supervision || null,
    taskCost,
    creativeReview,
    capturedAt: new Date().toISOString(),
  };
}

const CREATIVE_DOC_EXTS = new Set([".md", ".markdown", ".txt", ".html", ".htm", ".rst"]);
const CREATIVE_IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};
const MAX_CREATIVE_DOC_BYTES = 128 * 1024;
const MAX_CREATIVE_IMG_INLINE_BYTES = 512 * 1024;

function tokenizeWords(text = "") {
  return String(text || "").match(/[\u4e00-\u9fff\u3400-\u4dbf]|[A-Za-z0-9_'-]+|\s+|[^\s]/g) || [];
}

/** 词级 LCS 增删高亮对比（中文按字、英文按词，长度过大时自动回退行级分段） */
export function computeWordDiff(beforeText = "", afterText = "") {
  const a = tokenizeWords(scrubSecrets(beforeText));
  const b = tokenizeWords(scrubSecrets(afterText));
  if (!a.length && !b.length) return [];
  if (a.length * b.length > 40000) {
    const segs = [];
    if (a.length) segs.push({ kind: "del", text: a.join("") });
    if (b.length) segs.push({ kind: "add", text: b.join("") });
    return segs;
  }
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const raw = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { raw.push({ kind: "eq", text: a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { raw.push({ kind: "del", text: a[i] }); i += 1; }
    else { raw.push({ kind: "add", text: b[j] }); j += 1; }
  }
  while (i < m) { raw.push({ kind: "del", text: a[i] }); i += 1; }
  while (j < n) { raw.push({ kind: "add", text: b[j] }); j += 1; }
  const merged = [];
  for (const seg of raw) {
    if (merged.length && merged[merged.length - 1].kind === seg.kind) merged[merged.length - 1].text += seg.text;
    else merged.push({ ...seg });
  }
  return merged;
}

/** 段落 + 词级增删高亮文稿对比 */
export function computeCreativeTextDiff(beforeText = "", afterText = "") {
  const splitParas = (t) => String(t || "").replace(/\r\n/g, "\n").split(/\n{2,}/).filter((p, idx, arr) => p.length > 0 || arr.length > 1);
  const pa = splitParas(scrubSecrets(beforeText));
  const pb = splitParas(scrubSecrets(afterText));
  const maxLen = Math.max(pa.length, pb.length);
  const paragraphs = [];
  let addedWords = 0;
  let deletedWords = 0;

  for (let idx = 0; idx < maxLen; idx += 1) {
    const a = pa[idx];
    const b = pb[idx];
    if (a === b) {
      if (a !== undefined) paragraphs.push({ index: idx + 1, status: "unchanged", segments: [{ kind: "eq", text: a }] });
    } else if (a === undefined) {
      addedWords += tokenizeWords(b).filter((t) => t.trim()).length;
      paragraphs.push({ index: idx + 1, status: "added", segments: [{ kind: "add", text: b }] });
    } else if (b === undefined) {
      deletedWords += tokenizeWords(a).filter((t) => t.trim()).length;
      paragraphs.push({ index: idx + 1, status: "deleted", segments: [{ kind: "del", text: a }] });
    } else {
      const segs = computeWordDiff(a, b);
      for (const s of segs) {
        const w = tokenizeWords(s.text).filter((t) => t.trim()).length;
        if (s.kind === "add") addedWords += w;
        else if (s.kind === "del") deletedWords += w;
      }
      paragraphs.push({ index: idx + 1, status: "modified", segments: segs });
    }
  }
  return {
    paragraphs,
    addedWords,
    deletedWords,
    changedParagraphs: paragraphs.filter((p) => p.status !== "unchanged").length,
  };
}

function readGitFileAtRef(repoDir, ref, relPath) {
  if (!repoDir || !ref || !relPath) return null;
  try {
    return execFileSync("git", ["show", `${ref}:${relPath}`], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: MAX_CREATIVE_DOC_BYTES * 2,
    });
  } catch {
    return null;
  }
}

function readGitImageDataUrl(repoDir, ref, relPath, mime) {
  if (!repoDir || !ref || !relPath || !mime) return "";
  try {
    const buf = execFileSync("git", ["show", `${ref}:${relPath}`], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: MAX_CREATIVE_IMG_INLINE_BYTES * 2,
    });
    if (!buf?.length || buf.length > MAX_CREATIVE_IMG_INLINE_BYTES) return "";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return "";
  }
}

function readFileImageDataUrl(absPath, mime) {
  if (!absPath || !mime || !fs.existsSync(absPath)) return "";
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > MAX_CREATIVE_IMG_INLINE_BYTES) return "";
    return `data:${mime};base64,${fs.readFileSync(absPath).toString("base64")}`;
  } catch {
    return "";
  }
}

function loadAnnotationsForFiles(projectRoot, relPaths = []) {
  if (!projectRoot) return [];
  const annDir = path.join(projectRoot, ".projectshow", "annotations");
  if (!fs.existsSync(annDir)) return [];
  const targetSet = new Set(relPaths.map((p) => String(p || "").replace(/\\/g, "/")).filter(Boolean));
  const items = [];
  for (const ent of fs.readdirSync(annDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(annDir, ent.name), "utf8"));
      if (!parsed || !Array.isArray(parsed.items)) continue;
      if (targetSet.size && !targetSet.has(parsed.relPath)) continue;
      for (const it of parsed.items) {
        if (it && it.status !== "resolved") {
          items.push({
            id: String(it.id || ""),
            relPath: String(it.relPath || parsed.relPath || ""),
            kind: String(it.kind || "comment"),
            status: String(it.status || "open"),
            quote: scrubSecrets(String(it.quote || "")).slice(0, 200),
            body: scrubSecrets(String(it.body || "")).slice(0, 600),
            tags: Array.isArray(it.tags) ? it.tags.slice(0, 8) : [],
            lineStart: Number.isInteger(it.anchor?.lineStart) ? it.anchor.lineStart : null,
          });
        }
      }
    } catch {}
  }
  return items;
}

export function buildCreativeReviewSnapshot({ task, project, ctx, changedFiles = [], isGitRepo = false } = {}) {
  const workDir = ctx?.workDir || project?.rootPath || "";
  const rootPath = project?.rootPath || "";
  const candidates = [...new Set([...(changedFiles || []), ...(task?.contract?.contextFiles || [])])]
    .map((p) => String(p || "").replace(/\\/g, "/"))
    .filter((p) => p && !p.startsWith(".projectshow/"));

  const documents = [];
  const images = [];

  for (const rel of candidates.slice(0, 24)) {
    const ext = path.extname(rel).toLowerCase();
    const afterAbs = workDir ? path.resolve(workDir, rel) : "";
    const rootAbs = rootPath ? path.resolve(rootPath, rel) : "";

    if (CREATIVE_DOC_EXTS.has(ext)) {
      let beforeText = null;
      if (isGitRepo && ctx?.baseCommit && workDir) beforeText = readGitFileAtRef(workDir, ctx.baseCommit, rel);
      else if (rootAbs && afterAbs && rootAbs !== afterAbs && fs.existsSync(rootAbs)) {
        try { beforeText = fs.readFileSync(rootAbs, "utf8").slice(0, MAX_CREATIVE_DOC_BYTES); } catch {}
      }
      let afterText = null;
      if (afterAbs && fs.existsSync(afterAbs)) {
        try {
          const st = fs.statSync(afterAbs);
          if (st.isFile() && st.size <= MAX_CREATIVE_DOC_BYTES) afterText = fs.readFileSync(afterAbs, "utf8");
        } catch {}
      }
      if (beforeText !== null || afterText !== null) {
        const diff = computeCreativeTextDiff(beforeText || "", afterText || "");
        documents.push({
          relPath: rel,
          hasBefore: beforeText !== null,
          hasAfter: afterText !== null,
          ...diff,
        });
      }
    } else if (CREATIVE_IMAGE_MIMES[ext]) {
      const mime = CREATIVE_IMAGE_MIMES[ext];
      const beforeDataUrl = isGitRepo && ctx?.baseCommit && workDir
        ? readGitImageDataUrl(workDir, ctx.baseCommit, rel, mime)
        : (rootAbs && afterAbs && rootAbs !== afterAbs ? readFileImageDataUrl(rootAbs, mime) : "");
      const afterDataUrl = afterAbs ? readFileImageDataUrl(afterAbs, mime) : "";
      const rawUrl = project?.id
        ? `/api/projects/${encodeURIComponent(project.id)}/file/raw?path=${encodeURIComponent(rel)}`
        : "";
      images.push({
        relPath: rel,
        mime,
        hasBefore: Boolean(beforeDataUrl || (rootAbs && fs.existsSync(rootAbs))),
        hasAfter: Boolean(afterDataUrl || (afterAbs && fs.existsSync(afterAbs))),
        beforeSrc: beforeDataUrl || rawUrl,
        afterSrc: afterDataUrl || rawUrl,
      });
    }
  }

  const annotations = loadAnnotationsForFiles(rootPath, candidates);
  if (!documents.length && !images.length && !annotations.length && task?.kind !== "creative") {
    return null;
  }
  return {
    documents,
    images,
    annotations,
    defaultApplyMode: "overwrite_with_backup",
  };
}

function writeAtomicBuffer(absPath, buf) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.ps-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function backupFileToRevisions(realRoot, relPath, { author = "user", reason = "before_creative_approve" } = {}) {
  const abs = path.resolve(realRoot, relPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  const buf = fs.readFileSync(abs);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const norm = relPath.replace(/\\/g, "/");
  const hash = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 16);
  const slug = norm.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48) || "file";
  const bucket = path.join(realRoot, ".projectshow", "revisions", `${slug}-${hash}`);
  fs.mkdirSync(bucket, { recursive: true });
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const id = `rev_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
  writeAtomicBuffer(path.join(bucket, `${id}.snap`), buf);
  const idxPath = path.join(bucket, "index.json");
  let prev = [];
  if (fs.existsSync(idxPath)) {
    try { prev = JSON.parse(fs.readFileSync(idxPath, "utf8")).revisions || []; } catch {}
  }
  const entry = { id, relPath: norm, sha256, size: buf.length, createdAt: now.toISOString(), reason, author };
  writeAtomicBuffer(idxPath, Buffer.from(`${JSON.stringify({ version: 1, relPath: norm, updatedAt: now.toISOString(), revisions: [entry, ...prev].slice(0, 50) }, null, 2)}\n`, "utf8"));
  return entry;
}

function deriveNewVersionPath(realRoot, relPath) {
  const norm = relPath.replace(/\\/g, "/");
  const dir = path.posix.dirname(norm);
  const ext = path.posix.extname(norm);
  const base = path.posix.basename(norm, ext).replace(/\.v\d+$/i, "");
  for (let v = 2; v <= 999; v += 1) {
    const cand = dir === "." ? `${base}.v${v}${ext}` : `${dir}/${base}.v${v}${ext}`;
    if (!fs.existsSync(path.resolve(realRoot, cand))) return cand;
  }
  const fb = `${base}.v${Date.now()}${ext}`;
  return dir === "." ? fb : `${dir}/${fb}`;
}

/** 核销（标记已处理）指定批注 ID 列表 */
export function resolveCheckedAnnotations(projectRoot, annotationIds = []) {
  const ids = new Set((Array.isArray(annotationIds) ? annotationIds : []).map((x) => String(x || "").trim()).filter(Boolean));
  if (!ids.size || !projectRoot) return [];
  const annDir = path.join(path.resolve(projectRoot), ".projectshow", "annotations");
  if (!fs.existsSync(annDir)) return [];
  const resolved = [];
  const now = new Date().toISOString();
  for (const ent of fs.readdirSync(annDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    const abs = path.join(annDir, ent.name);
    let doc;
    try { doc = JSON.parse(fs.readFileSync(abs, "utf8")); } catch { continue; }
    if (!Array.isArray(doc?.items)) continue;
    let dirty = false;
    for (const item of doc.items) {
      if (ids.has(item.id) && item.status !== "resolved") {
        item.status = "resolved";
        item.resolvedAt = now;
        item.updatedAt = now;
        resolved.push(item.id);
        dirty = true;
      }
    }
    if (dirty) {
      doc.updatedAt = now;
      writeAtomicBuffer(abs, Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf8"));
    }
  }
  return resolved;
}

/** 创作者审批发布：支持自动备份旧版并覆盖正稿（overwrite_with_backup）或保留原稿并另存新版（save_as_new_version） */
export function applyCreativeApprovalFiles({
  projectRoot,
  sourceDir,
  files = [],
  mode = "overwrite_with_backup",
  author = "user",
  resolvedAnnotationIds = [],
} = {}) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const realSource = sourceDir ? fs.realpathSync(path.resolve(sourceDir)) : realRoot;
  const cleanMode = mode === "save_as_new_version" ? "save_as_new_version" : "overwrite_with_backup";
  const backups = [];
  const appliedFiles = [];
  const newVersionFiles = [];

  for (const rawRel of files || []) {
    const rel = String(rawRel || "").replace(/\\/g, "/").trim();
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const srcAbs = path.resolve(realSource, rel);
    if (!srcAbs.startsWith(`${realSource}${path.sep}`)) continue;
    if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isFile()) continue;

    if (cleanMode === "save_as_new_version") {
      const targetRel = deriveNewVersionPath(realRoot, rel);
      const dstAbs = path.resolve(realRoot, targetRel);
      if (!dstAbs.startsWith(`${realRoot}${path.sep}`)) continue;
      writeAtomicBuffer(dstAbs, fs.readFileSync(srcAbs));
      newVersionFiles.push({ sourceRelPath: rel, versionRelPath: targetRel });
      appliedFiles.push(targetRel);
    } else {
      const dstAbs = path.resolve(realRoot, rel);
      if (!dstAbs.startsWith(`${realRoot}${path.sep}`)) continue;
      if (fs.existsSync(dstAbs)) {
        const snap = backupFileToRevisions(realRoot, rel, { author, reason: "before_creative_approve" });
        if (snap) backups.push(snap);
      }
      if (srcAbs !== dstAbs) {
        writeAtomicBuffer(dstAbs, fs.readFileSync(srcAbs));
      }
      appliedFiles.push(rel);
    }
  }

  const resolvedAnnotations = resolveCheckedAnnotations(realRoot, resolvedAnnotationIds);
  return {
    ok: true,
    mode: cleanMode,
    appliedFiles,
    backups,
    newVersionFiles,
    resolvedAnnotations,
  };
}

/** 读取任务单文件真实 Unified Diff（支持指定历史 commit SHA 与已完成任务历史范围） */
export function getTaskFileDiff({ task, project, relPath, commit = "", maxBytes } = {}) {
  const ctx = resolveTaskWorkContext(task, project);
  const cleanCommit = String(commit || "").trim();
  if (cleanCommit) {
    if (!COMMIT_SHA_RE.test(cleanCommit)) {
      throw Object.assign(new Error("无效的提交哈希参数"), { statusCode: 400 });
    }
    const repoDir =
      project?.rootPath && isGitRepository(project.rootPath)
        ? project.rootPath
        : ctx.workDir && isGitRepository(ctx.workDir)
          ? ctx.workDir
          : "";
    if (!repoDir) {
      throw Object.assign(new Error("当前工程不是 Git 仓库，无法读取历史提交 Diff"), { statusCode: 400 });
    }
    return collectCommitRangeFileDiff(repoDir, relPath, {
      headRef: cleanCommit,
      maxBytes,
    });
  }

  if (task?.status === "done") {
    const history = resolveDoneTaskHistory(task, project, ctx);
    if (history.useLiveWorktree && history.repoDir) {
      return collectFileDiff(history.repoDir, relPath, {
        baseCommit: history.baseCommit,
        maxBytes,
      });
    }
    if (!history.headCommit || !history.repoDir) {
      throw Object.assign(new Error("无法定位对应的历史提交，未使用当前工作区内容"), { statusCode: 404 });
    }
    return collectCommitRangeFileDiff(history.repoDir, relPath, {
      baseRef: history.baseCommit,
      headRef: history.headCommit,
      maxBytes,
    });
  }

  if (!ctx.workDir) {
    throw Object.assign(new Error("任务缺少可用的工作目录"), { statusCode: 400 });
  }
  if (isCreativeSandbox(ctx.workDir)) {
    return buildCreativeFileDiff(ctx.workDir, relPath);
  }
  if (!isGitRepository(ctx.workDir)) {
    throw Object.assign(new Error("当前工作目录不是 Git 仓库，无法读取文件 Diff"), { statusCode: 400 });
  }
  return collectFileDiff(ctx.workDir, relPath, {
    baseCommit: ctx.baseCommit,
    maxBytes,
  });
}

function readCurrentBranch(workDir, fallback = "") {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: workDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || fallback;
  } catch {
    return fallback;
  }
}

// Only an exact repository root can supply project-level Git facts. A nested
// registration must never inherit the parent repository's paths or branch.
function projectGitRoot(workDir) {
  if (!workDir || !fs.existsSync(path.join(workDir, ".git"))) return false;
  const top = projectGit(workDir, ["rev-parse", "--show-toplevel"]).trim();
  return fs.realpathSync(top) === fs.realpathSync(workDir);
}

function projectGit(cwd, args) {
  try {
    return execFileSync(checkoutGit(), args, {
      cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"], timeout: 10000, maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    throw Object.assign(new Error("Git 状态读取失败，请检查仓库后重试"), {
      statusCode: 409, code: "WORKSPACE_GIT_CHANGES_FAILED",
    });
  }
}

export function buildProjectChangesSnapshot({ project, git } = {}) {
  const workDir = project.rootPath;
  const isGitRepo = git?.isGitRoot ?? projectGitRoot(workDir);
  const branch = isGitRepo ? git?.branch || readCurrentBranch(workDir, project.defaultBranch || "") : "";
  const files = new Map();
  if (isGitRepo) {
    const entries = projectGit(workDir, ["status", "--porcelain=v1", "--no-renames", "-uall", "-z"]);
    const untracked = [];
    const tracked = [];
    for (const entry of entries.split("\0")) {
      if (!entry) continue;
      const xy = entry.slice(0, 2);
      const name = entry.slice(3);
      const fresh = xy === "??";
      if (fresh) untracked.push(name);
      else tracked.push(name);
      files.set(name, {
        path: name, added: 0, deleted: 0, binary: false,
        status: fresh ? "untracked" : xy.includes("D") ? "deleted" : "modified",
        staged: !fresh && xy[0] !== " ", unstaged: !fresh && xy[1] !== " ",
        outOfScope: false, forbidden: false,
      });
    }
    // Measure the net diff against HEAD once, including files edited after staging.
    // NUL-delimited names preserve tabs, spaces and non-ASCII paths.
    // A clean or untracked-only tree has no tracked line counts to collect.
    // Untracked files are measured separately below.
    const refs = !tracked.length ? []
      : (git ? git.head : resolveGitRef(workDir, "HEAD")) ? [["HEAD"]] : [["--cached"], []];
    // Only the names from status can contribute to this snapshot. Limit
    // sparse edits without interpreting filenames as globs or pathspec magic.
    const narrow = tracked.length <= 64 && tracked.join("\0").length <= 8192 &&
      tracked.every(name => name && !name.includes("\uFFFD")) &&
      !process.env.GIT_ICASE_PATHSPECS && !process.env.GIT_GLOB_PATHSPECS && !process.env.GIT_NOGLOB_PATHSPECS;
    for (const ref of refs) {
      const args = ["diff", "--no-renames", "--numstat", "-z", ...ref];
      const stats = projectGit(workDir, narrow ? ["--literal-pathspecs", ...args, "--", ...tracked] : args);
      for (const line of stats.split("\0")) {
        if (!line) continue;
        const [add, del, ...name] = line.split("\t");
        const item = files.get(name.join("\t"));
        if (!item) continue;
        item.binary ||= add === "-" || del === "-";
        item.added += Number(add) || 0;
        item.deleted += Number(del) || 0;
      }
    }
    // The same status already distinguished ?? from staged and tracked changes.
    for (const name of untracked) Object.assign(files.get(name), readUntrackedStats(workDir, name));
  }
  const changedFiles = [...files.keys()].sort();
  const fileStats = changedFiles.map(name => files.get(name));
  return {
    projectId: project.id, title: project.name || project.id, branch, workDir, isGitRepo,
    changedFiles, fileStats,
    totalAdded: fileStats.reduce((n, f) => n + f.added, 0),
    totalDeleted: fileStats.reduce((n, f) => n + f.deleted, 0),
    capturedAt: new Date().toISOString(),
  };
}

export function getProjectFileDiff({ project, relPath, maxBytes } = {}) {
  if (!projectGitRoot(project?.rootPath)) {
    throw Object.assign(new Error("当前工程不是 Git 根目录，无法读取文件 Diff"), { statusCode: 400 });
  }
  return { ...collectFileDiff(project.rootPath, relPath, { maxBytes }), projectId: project.id };
}

/** 仅依据契约命令文本分类；实现与分层验证策略共享，避免范围判定漂移。 */

function historicalVerifyRuns(task) {
  return [
    task?.evidence?.verifyRun,
    task?.precheck?.checks?.verify,
    task?.evidence?.precheck?.checks?.verify,
  ].filter(Boolean);
}

function reliableHistoricalDuration(task, command) {
  const durations = [];
  for (const run of historicalVerifyRuns(task)) {
    if (run.allPassed !== true || run.aborted || run.partial || !Array.isArray(run.results)) continue;
    if (Number(run.failedCount) > 0) continue;
    if (Number.isFinite(Number(run.totalCount)) && Number(run.totalCount) !== run.results.length) continue;
    for (const result of run.results) {
      const durationMs = Number(result?.durationMs);
      if (
        String(result?.command || "").trim() === command &&
        result?.ok === true && !result?.timedOut && !result?.aborted &&
        Number.isFinite(durationMs) && durationMs > 0
      ) durations.push(durationMs);
    }
  }
  return durations.length ? Math.max(...durations) : 0;
}

function verifyCommandTimeoutPolicy(command, { task, timeoutMs } = {}) {
  const text = String(command || "").trim();
  const commandType = classifyVerifyCommand(text);
  const policy = VERIFY_TIMEOUT_POLICY[commandType];
  const requested = Number(timeoutMs);
  const hasOverride = timeoutMs !== undefined && timeoutMs !== null && timeoutMs !== "" && Number.isFinite(requested) && requested !== 0;
  let actualTimeoutMs = policy.defaultTimeoutMs;
  let timeoutSource = "default";
  let historyDurationMs = 0;
  if (hasOverride) {
    actualTimeoutMs = Math.min(policy.maxTimeoutMs, Math.max(1000, requested));
    timeoutSource = "override";
  } else if (commandType === VERIFY_COMMAND_TYPES.FULL_TEST) {
    historyDurationMs = reliableHistoricalDuration(task, text);
    if (historyDurationMs > 0) {
      const adapted = Math.ceil(historyDurationMs * 1.5 + HISTORY_HEADROOM_MS);
      actualTimeoutMs = Math.min(policy.maxTimeoutMs, Math.max(policy.defaultTimeoutMs, adapted));
      if (actualTimeoutMs > policy.defaultTimeoutMs) timeoutSource = "history";
    }
  }
  return {
    commandType,
    timeoutMs: actualTimeoutMs,
    defaultTimeoutMs: policy.defaultTimeoutMs,
    maxTimeoutMs: policy.maxTimeoutMs,
    timeoutSource,
    historyDurationMs: historyDurationMs || null,
  };
}

export function resolveVerifyCommandTimeout(command, options = {}) {
  return verifyCommandTimeoutPolicy(command, options).timeoutMs;
}

const POSIX_FALLBACK_PATHS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

/**
 * 补全子进程执行环境的 PATH，避免 macOS/Linux GUI 宿主启动时仅携带 /usr/bin:/bin
 * 导致 /bin/sh 找不到 node、npm 等工具链（exitCode 127）。
 */
export function buildCommandEnv(
  baseEnv = process.env,
  { platform = process.platform, execPath = process.execPath } = {}
) {
  const env = { ...baseEnv };
  if (platform !== "win32") {
    const current = String(env.PATH || "")
      .split(":")
      .filter(Boolean);
    const seen = new Set(current);
    const extras = [execPath ? path.dirname(execPath) : "", ...POSIX_FALLBACK_PATHS];
    for (const dir of extras) {
      if (dir && !seen.has(dir)) {
        seen.add(dir);
        current.push(dir);
      }
    }
    env.PATH = current.join(":");
  }
  return env;
}

function runSingleCommand(command, cwd, { timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS, maxOutputBytes = MAX_OUTPUT_BYTES, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        command,
        ok: false,
        exitCode: 1,
        timedOut: false,
        aborted: true,
        durationMs: 0,
        stdout: "",
        stderr: "验证命令已中止",
        stdoutTruncated: false,
        stderrTruncated: false,
      });
      return;
    }
    const startedAt = Date.now();
    const shell = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
    const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command];
    const child = spawn(shell, shellArgs, {
      cwd,
      env: buildCommandEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let abortListener = null;

    const append = (chunk, isErr) => {
      const text = chunk.toString("utf8");
      if (isErr) {
        stderr += text;
        if (Buffer.byteLength(stderr, "utf8") > maxOutputBytes) {
          stderr = stderr.slice(-maxOutputBytes);
          stderrTruncated = true;
        }
      } else {
        stdout += text;
        if (Buffer.byteLength(stdout, "utf8") > maxOutputBytes) {
          stdout = stdout.slice(-maxOutputBytes);
          stdoutTruncated = true;
        }
      }
    };

    child.stdout?.on("data", (d) => append(d, false));
    child.stderr?.on("data", (d) => append(d, true));

    const killTree = () => {
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {}
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    const finalize = (code, errMsg = "") => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (abortListener && signal) signal.removeEventListener("abort", abortListener);
      const durationMs = Date.now() - startedAt;
      const exitCode = timedOut ? 124 : (typeof code === "number" ? code : 1);
      const rawErr = errMsg ? (stderr ? `${stderr}\n${errMsg}` : errMsg) : stderr;
      resolve({
        command,
        ok: !timedOut && !aborted && exitCode === 0,
        exitCode,
        timedOut,
        aborted,
        durationMs,
        stdout: scrubSecrets(stdout.trim()),
        stderr: scrubSecrets(rawErr.trim()),
        stdoutTruncated,
        stderrTruncated,
      });
    };

    const onAbort = () => {
      if (finished) return;
      aborted = true;
      killTree();
      finalize(1, "验证命令已中止");
    };
    if (signal) {
      abortListener = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    }

    child.on("error", (err) => finalize(1, err?.message || "命令启动失败"));
    child.on("close", (code) => finalize(code));
  });
}

/**
 * 真实执行任务契约中声明的 verifyCommands（逐条顺序执行，绝不接受外部注入的任意命令）。
 */
export async function executeTaskVerifyCommands({
  task,
  project,
  commandIndex = null,
  timeoutMs,
  signal,
  verification = {},
} = {}) {
  const ctx = resolveTaskWorkContext(task, project);
  if (!ctx.workDir) {
    throw Object.assign(new Error("任务缺少可用的工作目录，无法执行验证命令"), { statusCode: 400 });
  }
  const allCommands = Array.isArray(task?.contract?.verifyCommands)
    ? task.contract.verifyCommands.map((c) => String(c || "").trim()).filter(Boolean)
    : [];
  if (!allCommands.length) {
    throw Object.assign(new Error("当前任务契约未配置 verifyCommands"), { statusCode: 400 });
  }

  let changedFiles = Array.isArray(verification.changedFiles) ? verification.changedFiles : null;
  if (!changedFiles && ctx.workDir && isGitRepository(ctx.workDir)) {
    try {
      changedFiles = collectDiffAndScope(ctx.workDir, {
        baseCommit: ctx.baseCommit,
        allowedPaths: task?.contract?.allowedPaths || [],
        forbiddenPaths: task?.contract?.forbiddenPaths || [],
      }).changedFiles;
    } catch {}
  }
  const verificationPlan = buildLayeredVerificationPlan({
    workDir: ctx.workDir,
    commands: allCommands,
    changedFiles: changedFiles || [],
    requireFull: verification.requireFull === true,
    fullReason: verification.reason || "required",
  });
  const plannedCommands = verificationPlan.commands;

  let selected = plannedCommands.map((command, index) => ({ index, command }));
  if (commandIndex !== null && commandIndex !== undefined && commandIndex !== "") {
    const idx = Number(commandIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= plannedCommands.length) {
      throw Object.assign(new Error(`无效的验证命令索引: ${commandIndex}`), { statusCode: 400 });
    }
    selected = [{ index: idx, command: plannedCommands[idx] }];
  }

  const startedAt = Date.now();
  const results = [];
  for (const item of selected) {
    if (signal?.aborted) break;
    const timeoutPolicy = verifyCommandTimeoutPolicy(item.command, { task, timeoutMs });
    const res = await runSingleCommand(item.command, ctx.workDir, {
      timeoutMs: timeoutPolicy.timeoutMs,
      signal,
    });
    results.push({ index: item.index, ...res, command: redactSensitiveText(res.command), ...timeoutPolicy });
    if (signal?.aborted) break;
  }

  const passedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - passedCount;
  return {
    ok: true,
    taskId: task.id,
    runId: ctx.run?.id || null,
    workDir: ctx.workDir,
    workDirSource: ctx.source,
    ranAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    allPassed: failedCount === 0 && results.length > 0 && !signal?.aborted,
    passedCount,
    failedCount,
    totalCount: results.length,
    partial: selected.length < plannedCommands.length,
    aborted: Boolean(signal?.aborted),
    verificationPlan: publicVerificationPlan(verificationPlan),
    results,
  };
}
