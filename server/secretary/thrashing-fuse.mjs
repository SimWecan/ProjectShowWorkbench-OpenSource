import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { FUSE_WINDOW_MS } from "../ledger/task-cost.mjs";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 32;
const RETURNS_TO_TRIP = 3;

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
    onTrip(task, { ...signal, ...usage, runId: session.runId, at: new Date(now()).toISOString() });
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
