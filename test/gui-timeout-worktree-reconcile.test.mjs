import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createOrchestrator } from "../server/orchestrator/index.mjs";

function git(cwd, ...args) {
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { cwd });
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-timeout-"));
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-qm", "init", "--allow-empty");
  const events = [], sends = [];
  const o = createOrchestrator({ dataDir: path.join(dir, "data"), dryRunLaunch: true,
    commitPolling: { intervalMs: 50, stableMs: 80 },
    onEvent: (key, value) => events.push([key, value]),
    sendGuiTask: () => new Promise(resolve => sends.push(resolve)) });
  t.after(() => { o.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  o.registerProject({ id: "p", rootPath: root, name: "demo", defaultBranch: "main" });
  const task = o.createTask("p", { id: "t", title: "GUI", status: "ready",
    contract: { allowedPaths: ["src/**"], forbiddenPaths: ["blocked"], verifyCommands: ["node -v"] } });
  const member = o.upsertMember({ name: "Gui", kind: "gui", launchTarget: "Codex", brand: "openai" });
  const send = () => o.dispatchTaskToMember(task.id, { memberId: member.id });
  const {run} = send();
  const expire = async () => {
    sends.shift()({ ok: false, timedOut: true, error: "GUI 超时" });
    await wait(15);
  };
  return { task, o, run, events, expire, send, dir: run.worktreePath };
}

test("T15 committed + untracked changes stay monitored until clean, then one precheck", async t => {
  const { task, dir, events, expire } = setup(t);
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src/a"), "done");
  git(dir, "add", "src/a");
  git(dir, "commit", "-qm", "work");
  fs.writeFileSync(path.join(dir, "blocked"), "kept");
  await expire();
  await wait(300);
  assert.equal(task.status, "running");
  assert.equal(task.supervision.git.state, "dirty");
  assert.equal(task.supervision.requestId, undefined);
  assert.equal(fs.readFileSync(path.join(dir, "blocked"), "utf8"), "kept");
  fs.unlinkSync(path.join(dir, "blocked"));
  for (let i=0; i<100 && (task.status !== "pending_review" || task.precheck?.status === "running"); i++) await wait(50);
  assert.equal(task.status, "pending_review");
  assert.equal(task.evidence.scopeBlocked, false);
  assert.deepEqual(task.evidence.changedFiles, ["src/a"]);
  assert.equal(task.precheck?.checks.scope.status, "passed");
  assert.equal(events.filter(([k]) => k === "task.prereview_probe").length, 1);
});

test("T15 GUI timeout with no diff keeps monitoring", async t => {
  const { task, run, expire } = setup(t);
  await expire();
  assert.equal(task.status, "running");
  assert.equal(run.delivery.awaitingCommit, true);
});

test("T15 mismatched worktree remains recoverable", async t => {
  const { run, task, expire } = setup(t);
  run.branch = "another";
  await expire();
  await wait(200);
  assert.equal(task.status, "running");
  assert.equal(task.supervision.git.state, "invalid");
});

for (const action of ["stop", "review", "replace"]) test("T15 late timeout after " + action, async t => {
  const { o, run, task, expire, send } = setup(t);
  if (action === "review") {
    assert.throws(() => o.transitionTask(task.id, "pending_review"), /有效提交/);
    o.stopTask(task.id);
  }
  else {
    o.stopTask(task.id);
    if (action === "replace") send();
  }
  const before = task.status;
  await expire();
  assert.equal(task.status, before);
  assert.ok(!run.delivery?.timedOut);
});
