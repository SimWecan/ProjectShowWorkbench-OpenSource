import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { inspectTaskCommit } from "../server/orchestrator/worktree.mjs";

const git = (cwd, ...args) => execFileSync("git",
  ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
async function until(predicate) {
  for (let i = 0; i < 240; i++) {
    if (predicate()) return;
    await delay(35);
  }
  assert.fail("commit monitor did not settle");
}
function setup(t, { local = false, stableMs = 180 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-commit-"));
  const root = path.join(dir, "project"), dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root,"src/a"), "base");
  git(root, "config", "user.name", "test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "add", "src/a");
  git(root, "commit", "-qm", "base");
  if (local) {
    fs.mkdirSync(path.join(dataDir, "local-slm"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, "local-slm/.api-key"), "fixture");
  }
  const events = [], prompts = [];
  const open = () => createOrchestrator({ dataDir, dryRunLaunch: true,
    commitPolling: { intervalMs: 55, stableMs, reminderMs: 150 },
    sendGuiTask: async (_, { prompt }) => {
      prompts.push(prompt);
      return { ok: false, timedOut: true, error: "no GUI reply" };
    },
    onEvent: key => events.push(key),
  });
  let o = open();
  t.after(() => { o.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  o.registerProject({ id: "p", name: "demo", rootPath: root, defaultBranch: "main" });
  const member = o.upsertMember({ name: "Gui", kind: "gui", launchTarget: "Codex", brand: "openai" });
  o.createTask("p", { id: "t", title: "private task title", status: "ready",
    contract: { allowedPaths: ["src/**"], verifyCommands: ["node -v"] } });
  const dispatch = () => o.dispatchTaskToMember("t", { memberId: member.id });
  const { task, run } = dispatch();
  const write = (file, contents) => fs.writeFileSync(path.join(run.worktreePath, file), contents);
  const commit = file => {
    git(run.worktreePath, "add", "--", file);
    git(run.worktreePath, "commit", "-qm", "work");
    return git(run.worktreePath, "rev-parse", "HEAD");
  };
  return { root, o, run, task, write, commit, events, dispatch, prompts,
    restart() {
      o.dispose();
      o = open();
      return { o, task: o.listProjectTasks("p").tasks.find(x => x.id === "t") };
    } };
}

test("T39 已安装本地模型时送审监测仍只读 Git，不探测或唤醒模型", async t => {
  const upstream = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected inference"); });
  const { task, prompts, write, commit } = setup(t, { local: true });
  await until(() => prompts.length && task.supervision.git?.head);
  assert.match(prompts[0], /git commit/);
  assert.equal(task.supervision.git.model, "git_only");
  assert.equal(task.status, "running");
  assert.ok(!task.supervision.requestId);
  write("src/a", "change");
  await until(() => task.supervision.git.state === "dirty");
  assert.match(task.supervision.git.advice, /提交/);
  const head = commit("src/a");
  await until(() => task.status === "pending_review");
  assert.equal(task.evidence.headCommit, head);
  assert.equal(upstream.mock.callCount(), 0);
});

test("超时、空提交、暂存和部分提交不能送审，后续改动撤销旧审批", async t => {
  const { o, task, run, write, commit } = setup(t);
  await until(() => run.delivery?.timedOut);
  assert.equal(task.status, "running");
  assert.equal(task.supervision.git.model, "git_only");
  git(run.worktreePath, "commit", "--allow-empty", "-qm", "empty");
  await until(() => task.supervision.git.state === "empty");
  write("src/a", "work");
  git(run.worktreePath, "add", "src/a");
  await until(() => task.supervision.git.state === "dirty");
  write("src/b", "queued");
  commit("src/a");
  await delay(500);
  assert.equal(task.status, "running");
  assert.ok(!task.precheck && !task.supervision.requestId);
  const first = commit("src/b");
  await until(() => task.status === "pending_review" && task.precheck?.status === "passed");
  assert.equal(task.evidence.headCommit, first);
  const request = task.supervision.requestId;
  assert.ok(request);
  write("src/a", "newer");
  assert.throws(() => o.approveTaskCompletion(task.id), /已变化/);
  await until(() => task.status === "running");
  assert.equal(task.precheck.status, "idle");
  assert.equal(o.resolveInteractionAndSync(request, { action: "approve" }).ok, false);
  const final = commit("src/a");
  await until(() => task.status === "pending_review" && task.precheck?.status === "passed");
  assert.equal(task.evidence.headCommit, final);
  assert.notEqual(task.supervision.requestId, request);
  o.rejectTaskRework(task.id, { reason: "继续修改", redeliver: false });
  assert.equal(run.commitBase, final);
  await until(() => task.supervision.git.head === final);
  await delay(500);
  assert.equal(task.status, "running");
  assert.equal(task.supervision.git.state, "waiting");
  assert.equal(o.interactionBroker.listPending().length, 0);
});

test("重启继续监测，不重发，重派基线不继承上轮提交，停止后不送审", async t => {
  const f = setup(t);
  f.write("src/a", "before restart");
  await until(() => f.task.supervision.git.state === "dirty");
  const { o, task } = f.restart();
  await until(() => task.supervision.git.state === "dirty");
  assert.equal(task.status, "running");
  assert.equal(f.prompts.length, 1);
  const head = f.commit("src/a");
  await until(() => task.status === "pending_review" && task.precheck?.status === "passed");
  const next = f.dispatch();
  assert.equal(next.run.commitBase, head);
  await until(() => next.run.delivery?.timedOut);
  await delay(500);
  assert.equal(task.status, "running");
  o.stopTask(task.id);
  f.write("src/b", "late");
  f.commit("src/b");
  await delay(500);
  assert.equal(task.status, "ready");
  assert.equal(o.interactionBroker.listPending().length, 0);
});

test("越界提交、错误分支和主工程目录不能成为提交证据", async t => {
  const { task, root, run, write, commit } = setup(t);
  write("outside", "out");
  commit("outside");
  await until(() => task.supervision.git.state === "blocked");
  assert.equal(task.status, "running");
  assert.throws(() => inspectTaskCommit(root, { ...run, branch: "foreign" }, task.contract));
  assert.throws(() => inspectTaskCommit(root, { ...run, worktreePath: root }, task.contract));
});

const submitOptions = task => ({ projectId: task.projectId, runId: task.activeRunId,
  attemptId: task.supervision.attemptId });
test("待提交只提示，确认后实跑契约并补交，稳定后走原送审链路", async t => {
  const { o, task, run, write, prompts, root, restart } = setup(t);
  write("src/a", "changed");
  write("src/new file", "new");
  const request = submitOptions(task);
  const submit = extra => o.submitWorktree(task.id, { ...request, ...extra });
  await assert.rejects(submit({}), /任务已变化/);
  await until(() => task.supervision.git.needsCommit);
  assert.equal(task.status, "running");
  const { signature, prompt } = await submit({});
  assert.match(prompt, /src\/new file/);
  await assert.rejects(submit({ signature }), /未确认/);
  await assert.rejects(submit({ signature, confirmedBy: "user", attemptId: "old" }), /任务已变化/);
  await assert.rejects(submit({ projectId: "other" }), /任务已变化/);
  write("src/a", "another");
  await assert.rejects(submit({ signature, confirmedBy: "user" }), /变化/);
  await until(() => !task.supervision.git.needsCommit);
  await until(() => task.supervision.git.needsCommit);
  const next = await submit({});
  const confirmed = { signature: next.signature, confirmedBy: "user" };
  const first = submit(confirmed);
  await assert.rejects(submit(confirmed), /正在核验/);
  assert.match((await first).message, /已补交/);
  assert.equal(git(run.worktreePath, "status", "--porcelain"), "");
  assert.equal(git(root, "rev-parse", "HEAD"), run.baseCommit);
  await until(() => task.status === "pending_review" && task.precheck?.status === "passed");
  assert.equal(task.evidence.commitVerified, true);
  assert.equal(task.evidence.headCommit, git(run.worktreePath, "rev-parse", "HEAD"));
  assert.equal(prompts.length, 1);
  await assert.rejects(submit(confirmed), /任务已变化/);
  const restored = restart();
  const pending = restored.o.interactionBroker.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].requestId, task.supervision.requestId);
  assert.equal(restored.task.precheck.status, "passed");
});

test("越界、疑似凭证、验证失败、验收中改写均禁止补交，保留暂存区", async t => {
  const { task, run, o, write } = setup(t);
  const submit = extra => o.submitWorktree(task.id, { ...submitOptions(task), ...extra });
  write("outside", "out");
  await until(() => task.supervision.git.needsCommit);
  await assert.rejects(submit(), /越界/);
  fs.unlinkSync(path.join(run.worktreePath,"outside"));
  write("src/a", "password=" + "x".repeat(20));
  await until(() => task.supervision.git.needsCommit);
  await assert.rejects(submit(), /密钥/);
  write("src/a", "work");
  git(run.worktreePath,"add","src/a");
  const index = git(run.worktreePath,"write-tree");
  for (const [cmd, reason] of [['node -e "process.exit(1)"', /未通过/],
    ['node -e "require(\'fs\').writeFileSync(\'src/b\',\'new\')"', /变化/]]) {
    task.contract.verifyCommands = [cmd];
    await until(() => task.supervision.git.needsCommit);
    const { signature } = await submit();
    await assert.rejects(submit({ signature, confirmedBy: "user" }), reason);
    assert.equal(git(run.worktreePath,"rev-parse","HEAD"),run.baseCommit);
    assert.equal(git(run.worktreePath,"write-tree"),index);
  }
});

test("T39 重新送审核对本轮提交、范围和分支，重建审批快照并撤销过期决定", async t => {
  const { o, run, task, write, commit } = setup(t);
  const checkpoints = [...run.checkpoints];
  const resubmit = () => o.resubmitTaskForReview(task.id);
  await until(() => run.delivery?.timedOut);
  assert.throws(resubmit, { statusCode: 409 });
  write("src/a", "new work");
  assert.throws(resubmit, { statusCode: 409 });
  assert.equal(task.status, "running");
  assert.deepEqual(run.checkpoints, checkpoints);
  const first = commit("src/a");
  assert.throws(resubmit, /稳定后自动送审/);
  await until(() => task.status === "pending_review" && task.precheck?.status === "passed");
  const oldId = task.supervision.requestId;
  assert.ok(oldId);
  o.transitionTask(task.id, "verify_failed");
  write("src/b", "fix");
  assert.throws(resubmit, { statusCode: 409 });
  assert.equal(task.status, "verify_failed");
  const head = commit("src/b");
  assert.notEqual(head, first);
  const result = resubmit();
  assert.equal(result.task.status, "pending_review");
  assert.equal(result.task.supervision.phase, "review");
  assert.ok(result.task.supervision.requestId);
  assert.notEqual(result.task.supervision.requestId, oldId);
  assert.equal(o.interactionBroker.listPending().length, 1);
  assert.equal(result.task.evidence.headCommit, head);
  assert.equal(result.task.evidence.runId, run.id);
  assert.equal(result.task.evidence.attemptId, task.supervision.attemptId);
  assert.equal(o.resolveInteractionAndSync(oldId, { action: "approve" }).ok, false);
  await until(() => task.precheck?.status === "passed" && task.precheck.head === head);
  git(run.worktreePath, "switch", "--detach", "-q");
  await until(() => task.status === "running" && task.supervision.git.state === "invalid");
  assert.equal(task.evidence, null);
  assert.throws(resubmit, { statusCode: 409 });
  git(run.worktreePath, "switch", "-q", run.branch);
  write("outside", "forbidden");
  commit("outside");
  assert.throws(resubmit, { statusCode: 409 });
  await until(() => task.supervision.git.state === "blocked");
  assert.equal(task.status, "running");
});
