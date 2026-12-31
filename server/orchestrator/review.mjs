/**
 * server/orchestrator/review.mjs — P4.2 右栏实证审核区后端能力
 *
 * 职责：
 * - 汇总任务真实 Git 变更（按文件增删行统计、Scope Guard 越界与禁区标记）
 * - 读取单个改动文件的真实 Unified Diff（路径穿越防护 + 敏感凭据脱敏）
 * - 一键实跑任务契约声明的 verifyCommands（禁止执行未在契约中声明的任意命令）
 * - 聚合任务级 Token 成本（复用 P1.3 tokenLedger.getTaskCost）
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";
import {
  collectDiffAndScope,
  collectFileDiff,
  collectFileStats,
  isGitRepository,
} from "./worktree.mjs";

const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
const MAX_VERIFY_TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 16_384;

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

/** 构造任务实证审核快照（真实 Git 统计 + Scope Guard + verifyCommands + Token 成本 + 审核简报） */
export function buildTaskReviewSnapshot({ task, project, tokenLedger } = {}) {
  const ctx = resolveTaskWorkContext(task, project);
  const allowedPaths = Array.isArray(task?.contract?.allowedPaths) ? task.contract.allowedPaths : [];
  const forbiddenPaths = Array.isArray(task?.contract?.forbiddenPaths) ? task.contract.forbiddenPaths : [];
  const verifyCommands = Array.isArray(task?.contract?.verifyCommands)
    ? task.contract.verifyCommands.map((c) => String(c || "").trim()).filter(Boolean)
    : [];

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

  if (ctx.workDir && isGitRepository(ctx.workDir)) {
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

  return {
    taskId: task.id,
    projectId: task.projectId,
    title: task.title,
    status: task.status,
    goal: task.contract?.goal || "",
    assignee: task.assignee || null,
    runId: ctx.run?.id || null,
    branch: ctx.run?.branch || "",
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
    verifyCommands,
    lastVerify: task.evidence?.verifyRun || null,
    reviewBrief: task.evidence?.reviewBrief || null,
    precheck,
    autoprobe: precheck,
    supervision: task.supervision || null,
    taskCost,
    capturedAt: new Date().toISOString(),
  };
}

/** 读取任务单文件真实 Unified Diff */
export function getTaskFileDiff({ task, project, relPath, maxBytes } = {}) {
  const ctx = resolveTaskWorkContext(task, project);
  if (!ctx.workDir) {
    throw Object.assign(new Error("任务缺少可用的工作目录"), { statusCode: 400 });
  }
  if (!isGitRepository(ctx.workDir)) {
    throw Object.assign(new Error("当前工作目录不是 Git 仓库，无法读取文件 Diff"), { statusCode: 400 });
  }
  return collectFileDiff(ctx.workDir, relPath, {
    baseCommit: ctx.baseCommit,
    maxBytes,
  });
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
      env: { ...process.env },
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
        if (Buffer.byteLength(stderr, "utf8") < maxOutputBytes) {
          stderr += text;
          if (Buffer.byteLength(stderr, "utf8") > maxOutputBytes) {
            stderr = stderr.slice(-maxOutputBytes);
            stderrTruncated = true;
          }
        } else {
          stderrTruncated = true;
        }
      } else {
        if (Buffer.byteLength(stdout, "utf8") < maxOutputBytes) {
          stdout += text;
          if (Buffer.byteLength(stdout, "utf8") > maxOutputBytes) {
            stdout = stdout.slice(-maxOutputBytes);
            stdoutTruncated = true;
          }
        } else {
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
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  signal,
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

  let selected = allCommands.map((cmd, index) => ({ index, command: cmd }));
  if (commandIndex !== null && commandIndex !== undefined && commandIndex !== "") {
    const idx = Number(commandIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= allCommands.length) {
      throw Object.assign(new Error(`无效的验证命令索引: ${commandIndex}`), { statusCode: 400 });
    }
    selected = [{ index: idx, command: allCommands[idx] }];
  }

  const clampedTimeout = Math.min(
    MAX_VERIFY_TIMEOUT_MS,
    Math.max(1000, Number(timeoutMs) || DEFAULT_VERIFY_TIMEOUT_MS)
  );
  const startedAt = Date.now();
  const results = [];
  for (const item of selected) {
    if (signal?.aborted) break;
    const res = await runSingleCommand(item.command, ctx.workDir, {
      timeoutMs: clampedTimeout,
      signal,
    });
    results.push({ index: item.index, ...res });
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
    partial: selected.length < allCommands.length,
    aborted: Boolean(signal?.aborted),
    results,
  };
}
