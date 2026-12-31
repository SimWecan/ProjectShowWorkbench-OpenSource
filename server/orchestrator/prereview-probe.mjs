/**
 * server/orchestrator/prereview-probe.mjs — P6.3 送审瞬间后台静默预检
 *
 * 在任务进入 pending_review 时，异步执行三项实证扫描：
 * 1. verify：复用 review.mjs 的 executeTaskVerifyCommands（超时/截断/脱敏）；
 * 2. scope：基于 Worktree 真实变更文件校验 allowedPaths / forbiddenPaths；
 * 3. secrets：扫描真实 Diff 新增行与未追踪文件，命中后只输出脱敏定位。
 *
 * 关键约束：
 * - 预检永不进入任何 HTTP 响应关键路径；进入 pending_review 后立刻返回；
 * - 同一任务 / 同一 HEAD 在途预检自动去重；离开 pending_review 或重派时 AbortController 中止；
 * - 明文密钥绝不写入任务快照、审计事件、SSE 或错误消息。
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { scrubSecrets } from "../core/protocol.mjs";
import { getHeadCommit, collectDiffAndScope } from "./worktree.mjs";
import { executeTaskVerifyCommands, resolveTaskWorkContext } from "./review.mjs";

export const PREREVIEW_EVENT = "task.prereview_probe";
export const PRECHECK_STATUS = Object.freeze({
  IDLE: "idle",
  RUNNING: "running",
  PASSED: "passed",
  FAILED: "failed",
});

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_UNTRACKED_SCAN_BYTES = 512 * 1024;
const REDACTED = "***REDACTED***";

/**
 * 顺序即优先级：特定 Token / 私钥 / JWT / 数据库 URL 优先于泛化赋值；
 * 同一行若多模式重叠，只保留优先级最高的一条发现，避免重复噪声。
 */
const SECRET_RULES = [
  {
    kind: "pem_private_key",
    priority: 10,
    re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    redacted: "-----BEGIN *** PRIVATE KEY-----",
  },
  {
    kind: "jwt",
    priority: 20,
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    redacted: "eyJ***REDACTED***",
  },
  {
    kind: "database_url_with_password",
    priority: 30,
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|mssql|sqlserver):\/\/[^:\s\/]+:[^@\s]+@[^\s"'`]+/gi,
    redacted: "[REDACTED_CONNECTION_STRING]",
  },
  {
    kind: "aws_access_key",
    priority: 40,
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    redacted: "AKIA***REDACTED***",
  },
  {
    kind: "github_token",
    priority: 50,
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
    redacted: "gh***REDACTED***",
  },
  {
    kind: "openai_like_token",
    priority: 60,
    re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
    redacted: "sk-***REDACTED***",
  },
  {
    kind: "terrafin_token",
    priority: 62,
    re: /\btf_[A-Za-z0-9_-]{12,}\b/g,
    redacted: "tf_***REDACTED***",
  },
  {
    kind: "google_api_key",
    priority: 65,
    re: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    redacted: "AIza***REDACTED***",
  },
  {
    kind: "bearer_token",
    priority: 70,
    re: /\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi,
    redacted: "Bearer ***REDACTED***",
  },
  {
    kind: "generic_secret_assignment",
    priority: 80,
    re: /\b(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|aws_secret_access_key|password|passwd|pwd)\b\s*[:=]\s*["']?([^\s"'`,;]{6,})/gi,
    redacted: REDACTED,
  },
];

function cloneRuleRegex(rule) {
  return new RegExp(rule.re.source, rule.re.flags);
}

/** 对任意即将进入日志/快照/SSE 的文本再做一次密钥脱敏（不改写已存在的 [REDACTED]）。 */
export function redactSensitiveText(value) {
  let text = scrubSecrets(String(value ?? ""));
  for (const rule of SECRET_RULES) {
    text = text.replace(cloneRuleRegex(rule), rule.redacted);
  }
  return text;
}

function cleanError(err) {
  const raw = typeof err === "string" ? err : (err?.message || String(err || ""));
  return redactSensitiveText(raw).replace(/\s+/g, " ").trim().slice(0, 400);
}

function nowIso() {
  return new Date().toISOString();
}

export function buildIdlePrecheck(taskId = "", { projectId = "", reason = "not_started", updatedAt = null } = {}) {
  return {
    taskId,
    projectId,
    status: PRECHECK_STATUS.IDLE,
    checks: { verify: null, scope: null, secrets: null },
    updatedAt: updatedAt || null,
    reason,
  };
}

function makeRunningReport(task, { source, head, startedAt }) {
  return {
    taskId: task.id,
    projectId: task.projectId,
    status: PRECHECK_STATUS.RUNNING,
    source: source || "auto",
    head: head || "",
    checks: {
      verify: { status: "pending" },
      scope: { status: "pending" },
      secrets: { status: "pending" },
    },
    startedAt,
    updatedAt: startedAt,
    completedAt: null,
  };
}

function makeFailedReport(task, { source, head, startedAt, error }) {
  const completedAt = nowIso();
  return {
    taskId: task.id,
    projectId: task.projectId,
    status: PRECHECK_STATUS.FAILED,
    source: source || "auto",
    head: head || "",
    checks: {
      verify: { status: "failed", reason: "precheck_error", error: cleanError(error) },
      scope: { status: "failed", reason: "precheck_error", error: cleanError(error) },
      secrets: { status: "failed", reason: "precheck_error", findings: [], count: 0, error: cleanError(error) },
    },
    startedAt,
    updatedAt: completedAt,
    completedAt,
    error: cleanError(error),
  };
}

function matchesForLine(line) {
  const candidates = [];
  for (const rule of SECRET_RULES) {
    const re = cloneRuleRegex(rule);
    for (const match of line.matchAll(re)) {
      if (match.index === undefined) continue;
      candidates.push({
        start: match.index,
        end: match.index + match[0].length,
        kind: rule.kind,
        redacted: rule.redacted,
        priority: rule.priority,
      });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const accepted = [];
  for (const candidate of candidates) {
    const overlaps = accepted.some((item) => candidate.start < item.end && candidate.end > item.start);
    if (!overlaps) accepted.push(candidate);
  }
  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

/**
 * 扫描一段文本中的密钥模式。finding 永远不包含原文或原始命中片段。
 * 返回 path/file 双字段，兼容调用方常用命名；line/column 从 1 开始。
 */
export function scanSecretsInText(text, { path: filePath = "", startLine = 1 } = {}) {
  const findings = [];
  const lines = String(text ?? "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    for (const match of matchesForLine(lines[index])) {
      findings.push({
        path: filePath,
        file: filePath,
        line: startLine + index,
        column: match.start + 1,
        kind: match.kind,
        redacted: match.redacted,
      });
    }
  }
  return findings;
}

function runGit(cwd, args, { trim = true } = {}) {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return { ok: true, stdout: trim ? stdout.trim() : stdout, stderr: "" };
  } catch (err) {
    return {
      ok: false,
      code: err?.status ?? 1,
      stdout: String(err?.stdout || ""),
      stderr: redactSensitiveText(String(err?.stderr || err?.message || "")).slice(0, 400),
    };
  }
}

function parseDiffAddedSecrets(diffText) {
  const findings = [];
  const scannedFiles = new Set();
  let currentFile = "";
  let inHunk = false;
  let newLine = 0;
  for (const rawLine of String(diffText || "").split("\n")) {
    if (rawLine.startsWith("diff --git ")) {
      currentFile = "";
      inHunk = false;
      continue;
    }
    if (rawLine.startsWith("--- ")) continue;
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      currentFile = target === "/dev/null" ? "" : target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(rawLine);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (rawLine.startsWith("\\")) continue;
    if (rawLine.startsWith("+")) {
      if (currentFile) {
        scannedFiles.add(currentFile);
        for (const finding of scanSecretsInText(rawLine.slice(1), { path: currentFile, startLine: newLine })) {
          findings.push(finding);
        }
      }
      newLine += 1;
    } else if (rawLine.startsWith("-")) {
      // 删除行不计入新增行号。
    } else if (rawLine.startsWith(" ")) {
      newLine += 1;
    }
  }
  return { findings, scannedFiles };
}

function readUntrackedFileForSecrets(workDir, relPath) {
  const abs = path.resolve(workDir, relPath);
  if (!abs.startsWith(path.resolve(workDir) + path.sep)) {
    return { findings: [], skipped: true, reason: "path_outside_workdir" };
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return { findings: [], skipped: true, reason: "unreadable" };
  }
  if (!stat.isFile()) return { findings: [], skipped: true, reason: "not_file" };
  if (stat.size > MAX_UNTRACKED_SCAN_BYTES) return { findings: [], skipped: true, reason: "file_too_large" };
  let buffer;
  try {
    buffer = fs.readFileSync(abs);
  } catch {
    return { findings: [], skipped: true, reason: "unreadable" };
  }
  if (buffer.includes(0)) return { findings: [], skipped: true, reason: "binary" };
  return {
    findings: scanSecretsInText(buffer.toString("utf8"), { path: relPath, startLine: 1 }),
    skipped: false,
  };
}

/**
 * 扫描 Worktree 相对 baseCommit 的新增/修改 Diff 行和未追踪文件。
 * 仅扫描“新增行”，旧有但未改动的明文不会触发；findings 全部脱敏。
 */
export function scanWorktreeForSecrets({ workDir, baseCommit = "", signal } = {}) {
  if (!workDir) {
    return { ok: false, error: "no_work_dir", findings: [], scannedFiles: [], skippedFiles: [] };
  }
  if (signal?.aborted) {
    throw Object.assign(new Error("预检已中止"), { name: "AbortError" });
  }
  const inside = runGit(workDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { ok: false, error: "not_git_repo", findings: [], scannedFiles: [], skippedFiles: [] };
  }

  const findings = [];
  const scannedFiles = new Set();
  const skippedFiles = [];
  const diffArgs = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-U0"];
  if (baseCommit) {
    diffArgs.push(baseCommit);
  } else {
    const head = runGit(workDir, ["rev-parse", "--verify", "HEAD"]);
    if (head.ok) diffArgs.push("HEAD");
  }
  diffArgs.push("--");
  const diff = runGit(workDir, diffArgs, { trim: false });
  if (!diff.ok) {
    return {
      ok: false,
      error: "git_diff_failed",
      findings,
      scannedFiles: [...scannedFiles],
      skippedFiles,
      stderr: diff.stderr,
    };
  }
  if (signal?.aborted) {
    throw Object.assign(new Error("预检已中止"), { name: "AbortError" });
  }
  const diffResult = parseDiffAddedSecrets(diff.stdout);
  for (const finding of diffResult.findings) findings.push(finding);
  for (const file of diffResult.scannedFiles) scannedFiles.add(file);

  const untracked = runGit(workDir, ["ls-files", "--others", "--exclude-standard", "-z"], { trim: false });
  if (untracked.ok && untracked.stdout) {
    for (const relPath of untracked.stdout.split("\0").filter(Boolean)) {
      const scanned = readUntrackedFileForSecrets(workDir, relPath);
      for (const finding of scanned.findings) findings.push(finding);
      if (scanned.skipped) skippedFiles.push({ path: relPath, reason: scanned.reason });
      else scannedFiles.add(relPath);
    }
  }

  findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);
  return {
    ok: true,
    diffRef: baseCommit || "HEAD",
    findings,
    scannedFiles: [...scannedFiles].sort(),
    skippedFiles,
  };
}

function abortError() {
  return Object.assign(new Error("预检已中止"), { name: "AbortError" });
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

async function runVerifyCheck({ task, project, executeVerifyCommands, signal, timeoutMs }) {
  const commands = Array.isArray(task?.contract?.verifyCommands)
    ? task.contract.verifyCommands.map((c) => String(c || "").trim()).filter(Boolean)
    : [];
  if (!commands.length) {
    return {
      status: "skipped",
      reason: "no_verify_commands",
      allPassed: null,
      passedCount: 0,
      failedCount: 0,
      totalCount: 0,
      durationMs: 0,
      results: [],
    };
  }
  try {
    const verifyRun = await executeVerifyCommands({
      task,
      project,
      signal,
      timeoutMs,
    });
    throwIfAborted(signal);
    const results = (verifyRun.results || []).map((result) => ({
      ...result,
      command: redactSensitiveText(result.command),
      stdout: redactSensitiveText(result.stdout),
      stderr: redactSensitiveText(result.stderr),
    }));
    return {
      status: verifyRun.allPassed ? "passed" : "failed",
      allPassed: Boolean(verifyRun.allPassed),
      passedCount: verifyRun.passedCount,
      failedCount: verifyRun.failedCount,
      totalCount: verifyRun.totalCount,
      durationMs: verifyRun.durationMs,
      results,
    };
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") throw abortError();
    return {
      status: "failed",
      allPassed: false,
      reason: "verify_error",
      error: cleanError(err),
      passedCount: 0,
      failedCount: 0,
      totalCount: commands.length,
      durationMs: 0,
      results: [],
    };
  }
}

function runScopeCheck({ task, ctx, signal }) {
  throwIfAborted(signal);
  const allowedPaths = Array.isArray(task?.contract?.allowedPaths) ? task.contract.allowedPaths : [];
  const forbiddenPaths = Array.isArray(task?.contract?.forbiddenPaths) ? task.contract.forbiddenPaths : [];
  try {
    const scope = collectDiffAndScope(ctx.workDir, {
      baseCommit: ctx.baseCommit,
      allowedPaths,
      forbiddenPaths,
    });
    throwIfAborted(signal);
    return {
      status: scope.scopeBlocked ? "failed" : "passed",
      scopeBlocked: Boolean(scope.scopeBlocked),
      changedFiles: scope.changedFiles,
      outOfScopeFiles: scope.outOfScopeFiles,
      forbiddenHits: scope.forbiddenHits,
      allowedPaths,
      forbiddenPaths,
      changedCount: scope.changedFiles.length,
    };
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") throw abortError();
    return {
      status: "failed",
      scopeBlocked: false,
      reason: "scope_scan_error",
      error: cleanError(err),
      changedFiles: [],
      outOfScopeFiles: [],
      forbiddenHits: [],
      allowedPaths,
      forbiddenPaths,
      changedCount: 0,
    };
  }
}

function runSecretsCheck({ ctx, signal }) {
  throwIfAborted(signal);
  try {
    const scan = scanWorktreeForSecrets({
      workDir: ctx.workDir,
      baseCommit: ctx.baseCommit,
      signal,
    });
    throwIfAborted(signal);
    if (!scan.ok) {
      return {
        status: "failed",
        reason: scan.error || "secret_scan_error",
        findings: [],
        count: 0,
        scannedFiles: scan.scannedFiles || [],
        skippedFiles: scan.skippedFiles || [],
      };
    }
    return {
      status: scan.findings.length > 0 ? "failed" : "passed",
      findings: scan.findings,
      count: scan.findings.length,
      scannedFiles: scan.scannedFiles,
      skippedFiles: scan.skippedFiles,
      diffRef: scan.diffRef,
    };
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") throw abortError();
    return {
      status: "failed",
      reason: "secret_scan_error",
      error: cleanError(err),
      findings: [],
      count: 0,
      scannedFiles: [],
      skippedFiles: [],
    };
  }
}

async function runProbe({ task, project, ctx, source, head, startedAt, signal, executeVerifyCommands, verifyTimeoutMs, startDelayMs }) {
  if (startDelayMs > 0) {
    await delay(startDelayMs, undefined, { signal, ref: false });
  } else {
    // 手动触发也先让出当前 tick，确保 HTTP 响应不会与验证子进程启动耦合。
    await Promise.resolve();
  }
  throwIfAborted(signal);
  const [verify, scope, secrets] = await Promise.all([
    runVerifyCheck({ task, project, executeVerifyCommands, signal, timeoutMs: verifyTimeoutMs }),
    Promise.resolve().then(() => runScopeCheck({ task, ctx, signal })),
    Promise.resolve().then(() => runSecretsCheck({ ctx, signal })),
  ]);
  throwIfAborted(signal);
  const failedChecks = [];
  if (verify.status === "failed") failedChecks.push("verify");
  if (scope.status === "failed") failedChecks.push("scope");
  if (secrets.status === "failed") failedChecks.push("secrets");
  const completedAt = nowIso();
  return {
    taskId: task.id,
    projectId: task.projectId,
    status: failedChecks.length ? PRECHECK_STATUS.FAILED : PRECHECK_STATUS.PASSED,
    source: source || "auto",
    head: head || "",
    checks: { verify, scope, secrets },
    failedChecks,
    startedAt,
    updatedAt: completedAt,
    completedAt,
  };
}

function resolveHead(task, project) {
  try {
    const ctx = resolveTaskWorkContext(task, project);
    return {
      ctx,
      head: ctx.workDir ? getHeadCommit(ctx.workDir) : "",
    };
  } catch {
    return { ctx: { run: null, workDir: "", baseCommit: "", source: "none" }, head: "" };
  }
}

/**
 * 后台预检服务。
 * - 任务进入 pending_review 时由 orchestrator 调用 onTransition；
 * - 手动可调用 trigger(id, { force: true, source: "manual" }) 重新触发；
 * - 服务自身只维护在途任务表，已完成报告持久化在 task.precheck 并注入审核快照。
 */
export function createPrereviewProbe({
  getTask,
  getProject,
  executeVerifyCommands = executeTaskVerifyCommands,
  onPersist,
  onEvent,
  autoStartDelayMs = 100,
  verifyTimeoutMs,
} = {}) {
  if (typeof getTask !== "function" || typeof getProject !== "function") {
    throw new TypeError("createPrereviewProbe requires getTask and getProject");
  }

  const active = new Map();

  function getTaskOrThrow(taskId) {
    const task = getTask(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    return task;
  }

  function safePersist(task, report) {
    try {
      onPersist?.(task, report);
    } catch {}
  }

  function emitCompletion(task, report) {
    try {
      onEvent?.(PREREVIEW_EVENT, {
        projectId: task.projectId,
        taskId: task.id,
        status: report.status,
        precheck: report,
        autoprobe: report,
      });
    } catch {}
  }

  function applyReport(task, report) {
    task.precheck = report;
    safePersist(task, report);
  }

  function readReport(task) {
    const current = active.get(task.id);
    if (current) return current.report;
    const stored = task.precheck;
    if (stored && typeof stored === "object") {
      if (stored.status === PRECHECK_STATUS.RUNNING) {
        return buildIdlePrecheck(task.id, {
          projectId: task.projectId,
          reason: "stale_running",
          updatedAt: stored.updatedAt || null,
        });
      }
      return stored;
    }
    return buildIdlePrecheck(task.id, { projectId: task.projectId, reason: "not_started" });
  }

  function stopActive(entry) {
    if (!entry) return;
    entry.cancelled = true;
    try { entry.controller.abort("precheck_superseded"); } catch {}
    if (active.get(entry.taskId) === entry) active.delete(entry.taskId);
  }

  function cancel(taskId, reason = "left_pending_review") {
    const task = getTask(taskId);
    if (!task) return null;
    const entry = active.get(taskId);
    if (entry) stopActive(entry);
    if (task.precheck && task.precheck.status !== PRECHECK_STATUS.IDLE) {
      applyReport(task, buildIdlePrecheck(taskId, {
        projectId: task.projectId,
        reason,
        updatedAt: nowIso(),
      }));
    }
    return task.precheck || null;
  }

  function trigger(taskId, { force = false, source = "manual" } = {}) {
    const task = getTaskOrThrow(taskId);
    if (task.status !== "pending_review") {
      throw Object.assign(new Error("仅待验收（pending_review）任务可触发后台预检"), { statusCode: 409 });
    }
    const project = getProject(task.projectId) || null;
    const { ctx, head } = resolveHead(task, project);
    const current = active.get(taskId);
    if (current) {
      if (current.head === head || !head) {
        return { precheck: current.report, deduped: true, started: false };
      }
      stopActive(current);
    }
    const cached = task.precheck;
    if (
      !force &&
      cached &&
      (cached.status === PRECHECK_STATUS.PASSED || cached.status === PRECHECK_STATUS.FAILED) &&
      cached.head === head
    ) {
      return { precheck: cached, deduped: true, started: false };
    }

    const startedAt = nowIso();
    const report = makeRunningReport(task, { source, head, startedAt });
    const controller = new AbortController();
    const entry = {
      taskId,
      head,
      controller,
      report,
      source,
      cancelled: false,
    };
    active.set(taskId, entry);
    applyReport(task, report);

    const startDelayMs = source === "manual" ? 0 : Math.max(0, Number(autoStartDelayMs) || 0);
    const promise = (async () => {
      try {
        const finalReport = await runProbe({
          task,
          project,
          ctx,
          source,
          head,
          startedAt,
          signal: controller.signal,
          executeVerifyCommands,
          verifyTimeoutMs,
          startDelayMs,
        });
        if (entry.cancelled || controller.signal.aborted) {
          if (active.get(taskId) === entry) active.delete(taskId);
          return;
        }
        if (active.get(taskId) !== entry) return;
        if (getTask(taskId) !== task || task.status !== "pending_review") {
          active.delete(taskId);
          return;
        }
        active.delete(taskId);
        applyReport(task, finalReport);
        emitCompletion(task, finalReport);
      } catch (err) {
        if (entry.cancelled || controller.signal.aborted || err?.name === "AbortError") {
          if (active.get(taskId) === entry) active.delete(taskId);
          return;
        }
        if (active.get(taskId) !== entry) return;
        if (getTask(taskId) !== task || task.status !== "pending_review") {
          active.delete(taskId);
          return;
        }
        active.delete(taskId);
        const failed = makeFailedReport(task, { source, head, startedAt, error: err });
        applyReport(task, failed);
        emitCompletion(task, failed);
      }
    })();
    entry.promise = promise;
    // 调用方不需要 await；这里仅暴露给 whenDone 用于测试/优雅退出。
    promise.catch(() => {});
    return { precheck: report, deduped: false, started: true };
  }

  function onTransition(taskOrId, from, to) {
    const task = typeof taskOrId === "string" ? getTask(taskOrId) : taskOrId;
    if (!task) return;
    if (to === "pending_review") {
      const project = getProject(task.projectId) || null;
      const ctx = resolveTaskWorkContext(task, project);
      if (ctx.source !== "worktree") return;
      try {
        trigger(task.id, { force: false, source: "auto" });
      } catch {}
      return;
    }
    if (from === "pending_review" || active.has(task.id)) {
      cancel(task.id, `left_pending_review:${to}`);
    }
  }

  function getReport(taskId) {
    const task = getTaskOrThrow(taskId);
    return readReport(task);
  }

  function whenDone(taskId) {
    const entry = active.get(taskId);
    return entry?.promise ? entry.promise.catch(() => {}) : Promise.resolve(getReport(taskId));
  }

  function dispose() {
    for (const entry of [...active.values()]) {
      entry.cancelled = true;
      try { entry.controller.abort("server_disposed"); } catch {}
      const task = getTask(entry.taskId);
      if (task && task.precheck?.status === PRECHECK_STATUS.RUNNING) {
        const idle = buildIdlePrecheck(entry.taskId, {
          projectId: task.projectId,
          reason: "server_disposed",
          updatedAt: nowIso(),
        });
        task.precheck = idle;
        safePersist(task, idle);
      }
    }
    active.clear();
  }

  return {
    trigger,
    onTransition,
    cancel,
    getReport,
    whenDone,
    dispose,
    isRunning: (taskId) => active.has(taskId),
    getActiveCount: () => active.size,
  };
}
