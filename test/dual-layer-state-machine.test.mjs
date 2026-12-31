import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import {
  createStateMachine, VALID_DISPATCH_STATUSES, VALID_STATUSES, transitionDispatch,
} from "../server/orchestrator/state-machine.mjs";
import { reconcileOnStartup } from "../server/orchestrator/reconciler.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";

test("Task retains twelve states and Dispatch has five independent states with immutable terminals", () => {
  assert.equal(VALID_STATUSES.size, 12);
  assert.deepEqual([...VALID_DISPATCH_STATUSES], ["queued", "active", "settled", "lost", "aborted"]);
  const edges = { queued: ["active", "lost", "aborted"], active: ["settled", "lost", "aborted"] };
  for (const status of VALID_DISPATCH_STATUSES) {
    for (const next of [...VALID_DISPATCH_STATUSES, "running"]) {
      const dispatch = { attemptId: "one", status };
      const allowed = edges[status]?.includes(next) ?? false;
      const result = transitionDispatch(dispatch, next);
      assert.equal(result.ok, status === next || allowed);
      if (!allowed) assert.deepEqual(dispatch, { attemptId: "one", status });
      else assert.equal(dispatch.status, next);
    }
  }
  const dispatch = { attemptId: "second", status: "active" };
  assert.equal(transitionDispatch(dispatch, "settled", { attemptId: "first" }).ok, false);
  assert.equal(dispatch.status, "active");
});

test("only the active run determines completion authority, pending review and scope still apply", () => {
  const machine = createStateMachine();
  const dispatch = { taskId: "t", projectId: "p", runId: "r", attemptId: "a", status: "settled", mode: "crazy" };
  const run = { id: "r", mode: "crazy", branch: "crazy/r", sandboxMode: "git_worktree", dispatches: [dispatch] };
  const task = { id: "t", projectId: "p", status: "pending_review", activeRunId: "r", runs: [run],
    supervision: { runId: "r", attemptId: "a" }, precheck: { status: "passed", head: "head" },
    evidence: { commitVerified: true, headCommit: "head", runId: "r", attemptId: "a" } };
  const quorum = { confirmedBy: "crazy_quorum", evidence: { changedFiles: ["src/a"] } };
  for (const override of [{ mode: undefined }, { mode: "normal" }, { mode: "invalid" },
    { branch: "crazy/another" }, { dispatches: [] }, { branch: "main" }, { branch: "td/crazy/foo" }, { branch: "crazy/../main" },
    { sandboxMode: "creative_sandbox" }, { stoppedAt: "stopped" }, { id: "old" }]) {
    const subject = { ...task, runs: [{ ...run, ...override }] };
    assert.equal(machine.transition(subject, "done", quorum).ok, false);
    assert.equal(subject.status, "pending_review");
  }
  for (const status of ["running", "merge_conflict"]) {
    assert.equal(machine.transition({ ...task, status }, "done", quorum).ok, false);
  }
  for (const context of [{ mode: "normal" }, { runId: "other" }, { confirmedBy: "direct_trust" },
    { evidence: { forbiddenHits: ["x"] } }, { evidence: { outOfScopeFiles: ["outside"] }, allowOutOfScopeOverride: true }]) {
    assert.equal(machine.transition(task, "done", { ...quorum, ...context }).ok, false);
  }
  assert.equal(machine.transition(task, "done", quorum).ok, true);
});

test("legacy supervision recovers an interrupted delivery without guessing crazy mode from the branch", () => {
  const run = { id: "r", branch: "crazy/old" };
  const task = { id: "old", status: "waiting_user", activeRunId: run.id, runs: [run],
    supervision: { runId: run.id, attemptId: "a" } };
  const report = reconcileOnStartup({ tasks: new Map([[task.id, task]]) });
  assert.equal(report[0].action, "dispatch_lost");
  assert.equal(run.dispatches[0].status, "lost");
  assert.equal(run.mode, "normal");
  assert.equal(task.status, "waiting_user");
});

test("restart marks orphaned attempts lost exactly once, preserving live PID and settled dispatches", () => {
  const dispatches = ["queued", "active", "settled", "aborted", "active"].map((status, i) =>
    ({ status, attemptId: String(i) }));
  const run = { id: "r", dispatches, pid: process.pid, worktreePath: process.cwd() };
  const task = { id: "t", status: "running", activeRunId: run.id, runs: [run], supervision: { attemptId: "4" } };
  const archived = { id: "old", status: "done", runs: [{ id: "legacy" }] };
  const tasks = new Map([[task.id, task], [archived.id, archived]]);
  const audit = [];
  const restart = () => reconcileOnStartup({ tasks, onAudit: e => audit.push(e), onTransition: assert.fail });
  assert.equal(restart()[0].action, "kept_running");
  restart();
  assert.deepEqual(archived.runs, [{ id: "legacy" }]);
  assert.equal(run.mode, "normal");
  assert.deepEqual(dispatches.map(d => d.status), ["lost", "lost", "settled", "aborted", "active"]);
  assert.equal(audit.filter(e => e.type === "reconcile.dispatch_lost").length, 2);
  assert.equal(task.status, "running");
});

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=T58", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8" }).trim();
}

function fixture(t, sendGuiTask) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dual-state-"));
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  git(root, "init", "-qb", "main");
  fs.writeFileSync(path.join(root, "a"), "base");
  git(root, "add", "a");
  git(root, "commit", "-qm", "base");
  const open = () => createOrchestrator({ dataDir: path.join(dir, "data"), dryRunLaunch: true,
    commitPolling: { intervalMs: 35, stableMs: 70 },
    sendGuiTask: sendGuiTask ?? (async () => ({ ok: false, timedOut: true, error: "timeout" })) });
  let o = open();
  t.after(() => { o.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  o.registerProject({ id: "p", name: "project", rootPath: root });
  const member = o.upsertMember({ name: "Gui", kind: "gui", launchTarget: "Codex", brand: "openai" });
  o.createTask("p", { id: "parent", title: "parent" });
  const task = o.createTask("p", { id: "t", parentId: "parent", title: "work", status: "ready",
    contract: { allowedPaths: ["a"], verifyCommands: ["node -v"] } });
  return { o, root, memberId: member.id, task, restart() { o.dispose(); o = open(); return o; } };
}

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(30);
  }
  assert.fail("expected state was not reached");
}

async function submit(task, run) {
  fs.writeFileSync(path.join(run.worktreePath, "a"), "finished");
  git(run.worktreePath, "commit", "-qam", "done");
  await until(() => task.status === "pending_review" && task.precheck?.status !== "running");
  assert.equal(task.evidence.commitVerified, true);
}

test("run mode is immutable across edits, receipt context and redispatch; stopping permits a new run", t => {
  const { o, task, memberId } = fixture(t);
  const { run } = o.dispatchTaskToMember("t", { memberId, mode: "develop" });
  assert.equal(run.mode, "normal");
  assert.throws(() => { run.mode = "crazy"; }, TypeError);
  const first = task.supervision.attemptId;
  assert.throws(() => o.dispatchTaskToMember("t", { memberId, mode: "crazy" }), /切换模式/);
  assert.throws(() => o.dispatchWorktreeRun("t", { mode: "crazy" }), /切换模式/);
  assert.throws(() => o.updateTask("t", { mode: "crazy" }), /切换模式/);
  assert.throws(() => o.transitionTask("t", "waiting_user", { runMode: "crazy" }), /切换模式/);
  assert.equal(task.supervision.attemptId, first);
  o.dispatchTaskToMember("t", { memberId });
  assert.throws(() => o.transitionTask("t", "failed", { runId: run.id, attemptId: first }), /轮次已过期/);
  assert.deepEqual(run.dispatches.map(d => d.status), ["aborted", "active"]);
  o.stopTask("t");
  assert.equal(run.dispatches.at(-1).status, "aborted");
  o.dispatchTaskToMember("t", { memberId });
  o.storage.flush();
  const resumed = o.storage.queryRuns({ taskId: "t" }).items[0];
  assert.equal(resumed.dispatches.at(-1).status, "active");
  assert.equal(resumed.stoppedAt, undefined);
  assert.equal(resumed.stopReason, undefined);
  o.stopTask("t");
  assert.throws(() => o.dispatchWorktreeRun("t", { mode: "crazy", branch: "main" }), /沙箱分支/);
  assert.equal(task.runs.length, 1);
  const next = o.dispatchTaskToMember("t", { memberId, runMode: "crazy" });
  assert.notEqual(next.run.id, run.id);
  assert.equal(next.run.mode, "crazy");
  assert.equal(run.mode, "normal");
  o.storage.flush();
  assert.deepEqual(o.storage.queryRuns({ taskId: "t" }).items.map(r => r.mode), ["normal", "crazy"]);
  assert.deepEqual(o.storage.queryDispatches({ attemptId: first }).items.map(d => d.status), ["queued", "active", "aborted"]);
});

test("a normal code run keeps its human approval card under require_approval and rejects direct_trust/quorum bypass", async t => {
  const { o, task } = fixture(t);
  const { run } = o.dispatchWorktreeRun("t", { clientId: "local" });
  await submit(task, run);
  const id = task.supervision.requestId;
  assert.ok(id);
  assert.equal(run.dispatches[0].status, "settled");
  assert.throws(() => o.approveTaskCompletion("t", { approvedBy: "direct_trust" }), /用户/);
  assert.throws(() => o.approveTaskCompletion("t", { approvedBy: "crazy_quorum" }), /crazy_quorum/);
  assert.throws(() => o.transitionTask("t", "done", { confirmedBy: "direct_trust" }), /用户/);
  assert.throws(() => o.resolveInteractionAndSync(id, { decidedBy: "crazy_quorum", action: "approve" }), /身份/);
  assert.ok(o.interactionBroker.listPending().some(r => r.requestId === id));
  assert.equal(o.resolveInteractionAndSync(id, { action: "approve" }).ok, true);
  assert.equal(task.status, "done");
});

test("quorum is bound to the verified crazy worktree and cannot publish or cascade across tasks", async t => {
  const { o, root, task, restart } = fixture(t);
  const main = git(root, "rev-parse", "HEAD");
  const { run } = o.dispatchWorktreeRun("t", { mode: "crazy", clientId: "worker" });
  assert.equal(run.branch, "crazy/" + run.id);
  const decision = { approvedBy: "crazy_quorum", runId: run.id, attemptId: task.supervision.attemptId };
  assert.throws(() => o.approveTaskCompletion("t", decision), /crazy_quorum/);
  await submit(task, run);
  assert.throws(() => o.transitionTask("t", "done", { confirmedBy: "crazy_quorum" }), /crazy_quorum/);
  assert.throws(() => o.approveTaskCompletion("t", { ...decision, attemptId: "old" }), /crazy_quorum/);
  git(run.worktreePath, "switch", "-qc", "elsewhere");
  assert.throws(() => o.approveTaskCompletion("t", decision), /变化/);
  git(run.worktreePath, "switch", "-q", run.branch);
  const check = task.precheck;
  for (const bad of [{ ...check, head: "old" }, { ...check, status: "failed" }]) {
    task.precheck = bad;
    assert.throws(() => o.approveTaskCompletion("t", decision), /crazy_quorum/);
  }
  task.precheck = check;
  const completed = o.approveTaskCompletion("t", decision);
  assert.equal(completed.task.status, "done");
  assert.equal(task.evidence.approvedBy, "crazy_quorum");
  assert.deepEqual(completed.autoCompletedParents, []);
  assert.equal(git(root, "rev-parse", "HEAD"), main);
  const reopened = restart();
  assert.notEqual(reopened.listProjectTasks("p").tasks.find(t => t.id === "parent").status, "done");
});

test("lost dispatch survives two restarts while Git recovery still allows human review", async t => {
  const { o, task, restart } = fixture(t);
  const { run } = o.dispatchWorktreeRun("t", { mode: "crazy", clientId: "worker" });
  const attemptId = task.supervision.attemptId;
  const restored = restart();
  assert.equal(restored.reconciliationReport[0].action, "monitoring_commit");
  assert.ok(restored.reconciliationReport.some(e => e.action === "dispatch_lost" && e.attemptId === attemptId));
  const again = restart();
  assert.ok(!again.reconciliationReport.some(e => e.action === "dispatch_lost"));
  const recovered = again.listProjectTasks("p").tasks.find(t => t.id === "t");
  const current = recovered.runs[0];
  assert.equal(current.mode, "crazy");
  assert.equal(current.dispatches[0].status, "lost");
  assert.equal(recovered.status, "running");
  await submit(recovered, current);
  assert.equal(current.dispatches[0].status, "lost");
  assert.throws(() => again.approveTaskCompletion("t", { approvedBy: "crazy_quorum", attemptId, runId: run.id }), /crazy_quorum/);
  assert.equal(again.approveTaskCompletion("t").task.status, "done");
});

test("generic transitions, automatic broker decisions and parent approval cannot approve another task", async t => {
  const { o, task, restart } = fixture(t);
  o.setApprovalPolicy("direct_trust");
  const broker = o.interactionBroker;
  const decision = broker.waitForDecision({ kind: "delivery_approval", taskId: task.id, requestId: "human" });
  assert.deepEqual(broker.autoApprovePendingByPolicy({ kinds: ["delivery_approval"] }), []);
  assert.equal(broker.resolve("human", { action: "approve", autoApproved: true }).ok, false);
  assert.ok(broker.listPending().some(r => r.requestId === "human"));
  broker.resolve("human", { action: "reject" });
  assert.equal((await decision).decision.action, "reject");
  o.approveTaskCompletion("parent");
  assert.equal(task.status, "ready");
  const again = restart();
  assert.equal(again.listProjectTasks("p").tasks.find(t => t.id === "t").status, "ready");
  again.transitionTask("t", "running");
  again.transitionTask("t", "pending_review");
  for (const confirmedBy of ["user", "direct_trust", "crazy_quorum"]) {
    assert.throws(() => again.transitionTask("t", "done", { confirmedBy, autoParent: true, evidence: {} }), /用户/);
  }
});

test("a retry invalidates prior decisions and restart restores only the latest report review", async t => {
  const { o, memberId, restart } = fixture(t, async () => ({ ok: true, reply: "ready", delivery: "ax_replied" }));
  o.createTask("p", { id: "report", title: "text", kind: "report", status: "ready" });
  const { task } = o.dispatchWorktreeRun("report", { clientId: memberId });
  const broker = o.interactionBroker;
  broker.createRequest({ kind: "delivery_approval", taskId: task.id, runId: task.activeRunId, requestId: "old" });
  o.dispatchTaskToMember("report", { memberId });
  assert.equal(o.resolveInteractionAndSync("old", { action: "approve" }).ok, false);
  await until(() => task.status === "pending_review");
  assert.deepEqual(task.runs[0].dispatches.map(d => d.status), ["aborted", "settled"]);
  const next = restart();
  assert.deepEqual(next.interactionBroker.listPending().map(r => r.requestId), [task.supervision.requestId]);
  assert.equal(next.resolveInteractionAndSync(task.supervision.requestId, { action: "approve" }).ok, true);
});
