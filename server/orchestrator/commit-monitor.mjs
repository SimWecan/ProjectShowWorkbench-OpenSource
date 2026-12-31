import { lstat } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isPidAlive } from "./adapters/cli-runner.mjs";
import { inspectTaskCommit } from "./worktree.mjs";

const exec = promisify(execFile);
const labels = {
  waiting: "监测中，等待本轮 Git 提交",
  dirty: "有未提交改动，继续监测",
  settling: "发现新提交，正在确认工作区稳定",
  busy: "执行器仍在运行，等待结束",
  blocked: "提交包含越界文件，等待修正",
  empty: "提交无有效改动，继续监测",
  invalid: "无法核实当前分支或工作区，正在重试",
  committed: "提交已核验，等待人工审核",
};

const advice = {
  waiting: "等待执行者提交", dirty: "等待提交剩余改动", settling: "等待提交稳定",
  busy: "等待执行器结束", blocked: "请核对改动范围", invalid: "请核对工作区与分支",
  empty: "等待有效提交", committed: "请审核已核验的提交",
};

// Observations may request an inspection, never approval. A busy/dirty poll
// discards the entire stability window even if HEAD stays the same.
export function reviewObservation({ status, head, base, reviewedHead, dirty, busy, candidate, stable }) {
  if (!head || !base) return "invalid";
  if (status === "pending_review" && !dirty && head === reviewedHead) return "committed";
  if (dirty) return "dirty";
  if (head === base) return "waiting";
  if (busy || !["running", "pending_review"].includes(status)) return "busy";
  return candidate === head && stable ? "inspect" : "settling";
}

// A quiet worktree is only a reminder, never proof of completion. Git status
// alone cannot detect further edits to an already modified file.
async function dirtyStamp(dir, records) {
  const changes = records.filter(r => !r.startsWith("# "));
  if (changes.length > 200) return "";
  return JSON.stringify(await Promise.all(changes.map(async record => {
    const file = record.startsWith("? ") ? record.slice(2) : record.replace(/^1 (?:\S+ ){7}/, "");
    if (!file || file === record) return null;
    const stat = await lstat(path.join(dir, file)).catch(() => null);
    return [record, stat?.mtimeMs, stat?.size];
  })));
}

// One asynchronous status read per interval, never concurrent scans for the
// same attempt. A new generation cancels the outstanding read.
export function createCommitMonitor({
  current, rootFor, executorBusy, onUpdate, onReady, onChanged,
  intervalMs = 5000, stableMs = 30_000, reminderMs = 90_000,
}) {
  const watchers = new Map();
  function stop(id) {
    const entry = watchers.get(id);
    if (!entry) return;
    watchers.delete(id);
    clearTimeout(entry.timer);
    entry.controller.abort();
  }

  function watch(task, run) {
    stop(task.id);
    const { attemptId } = task.supervision;
    const { id, branch, worktreePath, commitBase } = run;
    const entry = { controller: new AbortController() };
    const { signal } = entry.controller;
    watchers.set(task.id, entry);
    const valid = () => !signal.aborted && current(task, attemptId) && task.activeRunId === id &&
      task.runs.includes(run) && !run.stoppedAt && ["running", "waiting_user", "pending_review"].includes(task.status);
    let stamp, quietSince, needsCommit = false;
    let candidate, since;
    let evidence = { state: "waiting", dirtyCount: 0 };
    if (task.status === "pending_review") {
      evidence = { state: "committed", head: task.evidence.headCommit, dirtyCount: 0 };
    }

    function publish() {
      if (!valid()) return;
      const git = { ...evidence, model: "git_only", advice: advice[evidence.state], needsCommit,
        message: needsCommit ? "待提交 · 请确认执行者已结束，再点「查看并补交」" : labels[evidence.state] };
      const prior = task.supervision.git;
      if (prior && Object.keys(git).every(k => prior[k] === git[k])) return;
      task.supervision.git = git;
      onUpdate(task);
    }

    function update(state, head = "", dirtyCount = 0) {
      if (state !== "dirty") { stamp = null; needsCommit = false; }
      if (state !== evidence.state || head !== evidence.head || dirtyCount !== evidence.dirtyCount) {
        evidence = { state, head, dirtyCount };
      }
      publish();
    }

    function schedule() {
      if (!valid()) return;
      entry.timer = setTimeout(poll, intervalMs);
      entry.timer.unref?.();
    }
    async function poll() {
      if (!valid()) {
        if (watchers.get(task.id) === entry) stop(task.id);
        return;
      }
      try {
        if (run.worktreePath !== worktreePath || run.branch !== branch || run.commitBase !== commitBase) {
          throw new Error("run changed");
        }
        const { stdout } = await exec("git", ["--no-optional-locks", "status", "--porcelain=v2",
          "-z", "--branch", "-uall", "--no-renames"], {
          cwd: worktreePath, signal, timeout: 5000, maxBuffer: 4 * 1024 * 1024,
        });
        if (!valid()) return;
        const records = stdout.split("\0").filter(Boolean);
        const head = records.find(r => r.startsWith("# branch.oid "))?.slice(13);
        const dirty = records.filter(r => !r.startsWith("# ")).length;
        const branchMatches = records.includes("# branch.head " + branch);
        const state = reviewObservation({
          status: task.status, head: branchMatches ? head : null, base: commitBase,
          reviewedHead: task.evidence?.commitVerified && task.evidence.runId === id &&
            task.evidence.attemptId === attemptId ? task.evidence.headCommit : null,
          dirty, busy: isPidAlive(run.pid) || executorBusy(task),
          candidate, stable: performance.now() - since >= stableMs,
        });
        if (state === "committed") return;
        if (task.status === "pending_review") onChanged(task, run);
        if (!valid()) return;
        if (state === "dirty") {
          const key = await dirtyStamp(worktreePath, records);
          if (!valid()) return;
          if (stamp !== key || head !== evidence.head) { stamp = key; quietSince = performance.now(); }
          needsCommit = !!key && task.status === "running" && task.supervision.phase === "awaiting_commit" &&
            !isPidAlive(run.pid) && !executorBusy(task) && performance.now() - quietSince >= reminderMs;
        }
        if (state === "settling") {
          if (candidate !== head) { candidate = head; since = performance.now(); }
          return update(state, head);
        }
        candidate = null;
        if (state !== "inspect") return update(state, head, dirty);
        const check = inspectTaskCommit(rootFor(task), run, task.contract);
        if (!check.ready || check.scope.headCommit !== head) {
          return update(check.ready ? "settling" : check.reason, head);
        }
        if (!valid()) return;
        onReady(task, run, check.scope);
        update("committed", head);
      } catch {
        candidate = null;
        if (valid()) update("invalid");
      } finally {
        if (valid()) schedule();
        else if (watchers.get(task.id) === entry) stop(task.id);
      }
    }

    publish();
    schedule();
  }

  return { watch, stop, dispose() { for (const id of watchers.keys()) stop(id); } };
}
