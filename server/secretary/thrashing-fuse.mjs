import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { FUSE_WINDOW_MS } from "../ledger/task-cost.mjs";
import { scrubSecrets } from "../core/protocol.mjs";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 32;
const RETURNS_TO_TRIP = 3;

export const FAULT_CATEGORIES = Object.freeze([
  "cli_auth_missing",
  "gui_permission_or_lock",
  "api_rate_limit",
  "thrashing_fuse",
  "worktree_conflict",
  "timeout",
]);

/** 统一把 CLI/GUI/API/熔断等运行异常归类为 v2.channel_recovery 故障枚举 */
export function classifyChannelFault({
  faultCategory = "",
  code = "", timedOut = false, httpStatus,
  error = "",
  delivery = "",
  needsAccessibility = false,
  fuse = null,
  statusCode = null,
} = {}) {
  if (fuse || faultCategory === "thrashing_fuse") return "thrashing_fuse";
  if (FAULT_CATEGORIES.includes(faultCategory)) return faultCategory;
  if (code === "CONTENT_CONFLICT") return "worktree_conflict";
  if (Number(statusCode ?? httpStatus) === 429) return "api_rate_limit";
  if (timedOut || [408, 504].includes(Number(statusCode ?? httpStatus))) return "timeout";
  const err = String(code || "") + " " + String(error || "");
  if (
    needsAccessibility ||
    delivery === "needs_accessibility" ||
    /accessibility|辅助功能|screen.?lock|锁屏|窗口锁|无权限|gui.*(?:locked|denied|unavailable)|窗口未响应|无法注入/i.test(err)
  ) {
    return "gui_permission_or_lock";
  }
  if (/MISSING_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED|Authentication required|API_KEY.*not found|未配置.*API\s*Key|缺少.*凭证|凭证缺失|环境变量.*(?:没有|缺少).*令牌|请先登录|unauthorized/i.test(err)) {
    return "cli_auth_missing";
  }
  if (
    /\b429\b|rate[ _-]?limit|too many requests|quota exceeded|限流|速率限制|请求过于频繁|配额耗尽/i.test(err)
  ) {
    return "api_rate_limit";
  }
  if (/震荡熔断|连续(?:三|3)次验收失败/i.test(err)) return "thrashing_fuse";
  if (/CONTENT_CONFLICT|merge_conflict|worktree.*conflict|合并冲突|工作区.*冲突|同一文件被并行任务修改|CONFLICT\s*\(/i.test(err)) {
    return "worktree_conflict";
  }
  if (/timeout|timed out|ETIMEDOUT|超时|超过静默窗口/i.test(err)) {
    return "timeout";
  }
  return null;
}

/** 构造震荡熔断触发时的脱敏恢复上下文（绝不携带源码正文或密钥） */
export function buildFuseRecoverySignal(task, fuse = {}) {
  const file = scrubSecrets(String(fuse.file || "")).slice(0, 120);
  const returns = Math.max(0, Math.floor(Number(fuse.returns || 0)));
  const tokens = Math.max(0, Math.floor(Number(fuse.tokens || 0)));
  const threshold = Math.max(0, Math.floor(Number(fuse.threshold || 0)));
  const memberId = String(task?.assigneeRef?.id || task?.assignee || "").trim();
  const memberName = scrubSecrets(String(task?.assigneeRef?.name || task?.assignee || memberId || "")).slice(0, 64);
  const channel = ["gui", "cli", "api"].includes(task?.assigneeRef?.kind) ? task.assigneeRef.kind : "cli";
  return {
    faultCategory: "thrashing_fuse",
    file,
    returns,
    tokens,
    threshold,
    runId: String(fuse.runId || task?.activeRunId || ""),
    attemptId: String(fuse.attemptId || task?.supervision?.attemptId || ""),
    memberId,
    memberName,
    channel,
    error: scrubSecrets(
      `文件 ${file || "工作区"} 连续回退 ${returns} 次且本轮消耗 ${tokens} tokens（阈值 ${threshold}），已触发震荡熔断。`
    ).slice(0, 180),
  };
}

// Read only regular files in the active worktree. Never persist contents or hashes.
function fingerprint(root, name) {
  const file = path.resolve(root, name);
  if (!file.startsWith(root + path.sep)) return null;
  let fd;
  try {
    if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const data = Buffer.allocUnsafe(stat.size);
    if (fs.readSync(fd, data, 0, data.length, 0) !== stat.size) return null;
    return createHash("sha256").update(data).digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Only consecutive returns to earlier contents count. A repeated observation
// of the same save, or a sequence of distinct drafts, never advances the fuse.
function countReturns(history, now) {
  while (history.length && history[0].at < now - FUSE_WINDOW_MS) history.shift();
  const seen = new Set();
  let returns = 0;
  for (const { hash } of history) {
    returns = seen.has(hash) ? returns + 1 : 0;
    seen.add(hash);
  }
  return returns;
}

export function createThrashingFuse({ getTask, getTaskCost, onTrip, now = Date.now }) {
  const sessions = new Map();

  function clear(id) {
    clearTimeout(sessions.get(id)?.timer);
    sessions.delete(id);
  }

  function monitoring(task) {
    const attempt = task?.supervision;
    return task?.status === "running" && attempt?.attemptId && task.activeRunId === attempt.runId &&
      attempt.phase === "monitoring" && !attempt.fuse;
  }

  function current(task, session) {
    return monitoring(task) && task.projectId === session.projectId &&
      task.activeRunId === session.runId && task.supervision.attemptId === session.attemptId;
  }

  function strongest(session) {
    let best = null;
    const at = now();
    for (const [file, history] of session.files) {
      const returns = countReturns(history, at);
      if (!history.length) session.files.delete(file);
      if (returns > (best?.returns || 0)) best = { file, returns };
    }
    return best;
  }

  function check(id) {
    const session = sessions.get(id);
    if (!session) return;
    const task = getTask(id);
    if (!current(task, session)) return clear(id);
    const signal = strongest(session);
    if (!signal || signal.returns < RETURNS_TO_TRIP) return;
    // CLI accounting can arrive after the last save. Recheck only confirmed
    // oscillations, and stop as soon as their rolling window expires.
    if (!session.timer) {
      session.timer = setTimeout(() => {
        session.timer = null;
        check(id);
      }, 15_000);
      session.timer.unref?.();
    }
    let usage;
    try {
      usage = getTaskCost(id, { projectId: session.projectId, runId: session.runId })?.fuseUsage;
    } catch { return; }
    if (usage?.attemptId !== session.attemptId || !(usage.threshold > 0 && usage.tokens >= usage.threshold)) return;
    // A late usage record can race the next debounced filesystem update.
    // A new draft or a removed file invalidates this decision.
    const last = session.files.get(signal.file).at(-1);
    if (!current(getTask(id), session) || fingerprint(session.root, signal.file) !== last.hash) return;
    clear(id);
    const fusePayload = { ...signal, ...usage, runId: session.runId, at: new Date(now()).toISOString() };
    onTrip(task, {
      ...fusePayload,
      faultCategory: "thrashing_fuse",
      recoveryContext: buildFuseRecoverySignal(task, fusePayload),
    });
  }

  function observe(task, run, changedFiles) {
    const attempt = task.supervision;
    if (!monitoring(task) || !run?.worktreePath || run.id !== attempt.runId) {
      clear(task.id);
      return null;
    }
    let root;
    try { root = fs.realpathSync(run.worktreePath); } catch {
      clear(task.id);
      return null;
    }
    let session = sessions.get(task.id);
    if (!session || !current(task, session) || root !== session.root) {
      clear(task.id);
      session = { root, projectId: task.projectId, runId: run.id, attemptId: attempt.attemptId, files: new Map() };
      sessions.set(task.id, session);
    }
    // Retain previously touched paths: a revert to HEAD disappears from Git status.
    const names = new Set([...session.files.keys(), ...changedFiles]);
    const at = now();
    let changed = false;
    for (const file of names) {
      if (session.files.size >= MAX_FILES && !session.files.has(file)) continue;
      const hash = fingerprint(root, file);
      if (!hash) {
        session.files.delete(file);
        continue;
      }
      const history = session.files.get(file) || [];
      if (history.at(-1)?.hash === hash) continue;
      history.push({ at, hash });
      if (history.length > 32) history.shift();
      session.files.set(file, history);
      changed = true;
    }
    const signal = strongest(session);
    if (!signal || signal.returns < RETURNS_TO_TRIP) {
      clearTimeout(session.timer);
      session.timer = null;
    } else if (changed && !session.timer) {
      // Finish assembling the current telemetry snapshot before stopTask refreshes it.
      queueMicrotask(() => { if (sessions.get(task.id) === session) check(task.id); });
    }
    return signal ? { ...signal, attemptId: attempt.attemptId } : null;
  }

  return {
    observe, check, clear,
    dispose() { for (const id of sessions.keys()) clear(id); },
  };
}
