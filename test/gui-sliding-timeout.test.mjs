import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait, setImmediate as flush } from "node:timers/promises";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { createGuiActivityProbe } from "../server/orchestrator/telemetry.mjs";
import { evaluateGuiReplyCompletion, waitWithGuiActivity, GUI_IDLE_MS, GUI_TOTAL_MS } from "../server/orchestrator/adapters/gui-bridge.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...args],
    { cwd, encoding: "utf8" }).trim();
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-sliding-"));
  const root = path.join(dir, "project");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/a"), "base");
  fs.writeFileSync(path.join(root, ".gitignore"), "*.ignore\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  return { dir, root, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("T16 scopes content changes to the active run, allowed files and exact Git worktree", async t => {
  const { dir, root, clean } = fixture();
  t.after(clean);
  const worktreePath = path.join(dir, "tree");
  const run = { id: "r1", branch: "td/t-r1", worktreePath, baseCommit: git(root, "rev-parse", "HEAD") };
  git(root, "worktree", "add", "-q", "-b", run.branch, worktreePath);
  const task = { activeRunId: run.id, runs: [run],
    contract: { allowedPaths: ["src/**"], forbiddenPaths: ["src/private"] } };
  let current = true;
  const probe = createGuiActivityProbe({ root, task, run, isCurrent: () => current });
  const write = (name, text) => fs.writeFileSync(path.join(worktreePath, name), text);
  write("src/a", "previous attempt");
  assert.equal(await probe(), false);
  write("src/a", "previous attempt");
  write("other", "outside scope");
  for (const file of ["private", "debug.log", "backup.tmp", "file.ignore"]) write("src/" + file, "noise");
  fs.writeFileSync(path.join(root, "src/a"), "main branch");
  fs.symlinkSync(path.join(root, "src/a"), path.join(worktreePath, "src/link"));
  assert.equal(await probe(), false);
  write("src/new file", "new");
  assert.equal(await probe(), true);
  assert.equal(await probe(), false);
  write("src/a", "modified");
  git(worktreePath, "add", "src/a", "src/new file");
  git(worktreePath, "commit", "-qm", "edit");
  assert.equal(await probe(), true);
  assert.equal(await probe(), false);
  fs.unlinkSync(path.join(worktreePath, "src/new file"));
  assert.equal(await probe(), false);
  write("src/a", "foreign work");
  task.activeRunId = "r2";
  assert.equal(await probe(), false);
  task.activeRunId = run.id;
  current = false;
  assert.equal(await probe(), false);
  current = true;
  git(worktreePath, "switch", "-qc", "another-task");
  assert.equal(await probe(), false);
  const abort = new AbortController();
  abort.abort();
  assert.equal(await probe(abort.signal), false);
});

function clock(t) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return async ms => {
    now += ms;
    t.mock.timers.tick(ms);
    await flush();
  };
}

test("T16 renewal outlives the old 190s window, expires on silence and releases a stuck read", async t => {
  const tick = clock(t);
  await tick(90_000);
  let signal, active = false, samples = 0;
  const result = waitWithGuiActivity(s => { signal = s; return new Promise(() => {}); }, {
    signal: new AbortController().signal, startedAt: 0, isCurrent: () => true,
    sample: async () => { samples++; return active; },
  });
  await tick(0);
  active = true;
  await tick(80_000);
  active = false;
  await tick(20_000);
  assert.equal(signal.aborted, false);
  await tick(GUI_IDLE_MS - 20_001);
  assert.equal(signal.aborted, false);
  await tick(1);
  assert.equal(await result, null);
  assert.equal(signal.aborted, true);
  const count = samples;
  await tick(5000);
  assert.equal(samples, count);
});

test("T16 hard deadline includes the AX send and cannot be extended by active writes", async t => {
  const tick = clock(t);
  await tick(90_000);
  let signal;
  const result = waitWithGuiActivity(s => { signal = s; return new Promise(() => {}); }, {
    signal: new AbortController().signal, startedAt: 0, isCurrent: () => true,
    totalMs: Infinity, sample: async () => true,
  });
  await tick(0);
  for (let elapsed = 90_000; elapsed < GUI_TOTAL_MS - 90_000; elapsed += 90_000) {
    await tick(90_000);
    assert.equal(signal.aborted, false);
  }
  await tick(90_000);
  assert.equal(await result, null);
  assert.ok(signal.aborted);
});

function dispatch(t, readGuiTask, idleMs = 500, sendGuiTask) {
  const { dir, root, clean } = fixture();
  const o = createOrchestrator({
    dataDir: path.join(dir, "data"), dryRunLaunch: true,
    commitPolling: { intervalMs: 70, stableMs: 400 },
    guiPolling: { interval: 10, sampleMs: 50, idleMs, totalMs: 5000 },
    sendGuiTask: sendGuiTask ?? (async () => ({ ok: true, delivery: "ax_pending_completion" })),
    readGuiTask,
  });
  t.after(() => { o.dispose(); clean(); });
  o.registerProject({ id: "p", rootPath: root, name: "demo", defaultBranch: "main" });
  const task = o.createTask("p", { id: "t", title: "GUI", status: "ready",
    contract: { allowedPaths: ["src/**"], verifyCommands: ["node -v"] } });
  const member = o.upsertMember({ name: "Gui", kind: "gui", launchTarget: "Codex", brand: "openai" });
  const { run } = o.dispatchTaskToMember(task.id, { memberId: member.id });
  return { o, task, run, member };
}

async function until(predicate) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail("GUI operation did not settle");
}

test("T16 suppressed placeholder replies do not renew an empty worktree", async t => {
  let reads = 0;
  const { task, run } = dispatch(t, async () => {
    reads++;
    return { ok: true, suppressed: true, text: "Working…" };
  });
  await until(() => run.delivery?.timedOut);
  assert.equal(task.status, "running");
  assert.ok(reads > 1);
  assert.equal(run.delivery.awaitingCommit, true);
  assert.ok(run.delivery.latencyMs < 5000);
});

test("T16 activity extends polling, then Git monitoring waits for a real commit", async t => {
  const { task, run } = dispatch(t, async () => ({ ok: true, suppressed: true }), 1000);
  const start = performance.now();
  let writes = 0;
  while (performance.now() - start < 1350) {
    await wait(100);
    fs.writeFileSync(path.join(run.worktreePath, "src/a"), "edit " + ++writes);
  }
  assert.equal(task.status, "running");
  await until(() => run.delivery?.timedOut);
  assert.equal(task.status, "running");
  assert.equal(task.supervision.phase, "awaiting_commit");
  git(run.worktreePath, "commit", "-qam", "final result");
  await until(() => task.status === "pending_review" && task.precheck?.status !== "running");
  assert.equal(run.delivery.timedOut, true);
  assert.equal(run.delivery.reconciled, true);
  assert.equal(task.evidence.commitVerified, true);
  assert.deepEqual(task.evidence.changedFiles, ["src/a"]);
});

test("T16 stop aborts in-flight GUI read and prevents late delivery", async t => {
  let signal, reply;
  const { task, run, o } = dispatch(t, (_, opts) => new Promise(resolve => {
    signal = opts.signal;
    reply = resolve;
  }));
  await until(() => signal);
  o.stopTask(task.id);
  assert.ok(signal.aborted);
  reply({ ok: true, text: "late" });
  await flush();
  assert.equal(task.status, "ready");
  assert.ok(!run.delivery?.timedOut);
});

test("T16 two stable replies complete normally and release the poller", async t => {
  let reads = 0, signal;
  const { task, run } = dispatch(t, async (_, opts) => {
    signal = opts.signal;
    if (++reads === 1) {
      fs.writeFileSync(path.join(run.worktreePath, "src/a"), "completed");
      git(run.worktreePath, "commit", "-qam", "finish");
    }
    return { ok: true, text: reads === 1 ? "in progress" : report(opts.prompt) };
  }, 2000);
  await until(() => task.status === "pending_review" && task.precheck?.status !== "running");
  assert.equal(reads, 3);
  assert.ok(signal.aborted);
  assert.equal(run.delivery.ok, true);
});

const queued = "Conversation: ProjectShow Git Report and Features\nMessage queued. Sends after background work finishes. Actions available: Send Now, Edit, Delete";
function report(prompt) {
  const marker = prompt.match(/PS-DONE-[a-f0-9-]{36}/)?.[0];
  assert.ok(marker);
  return "已更新 src/a，验证通过。\n" + marker;
}

test("GUI queue banners, reconnect hints and lone model names are not answers", () => {
  for (const text of [queued, "消息已排队", "正在重新连接", "K3.1 Pro", "GPT-6.3 Astra"]) {
    assert.equal(evaluateGuiReplyCompletion(text).isTaskCompleted, false, text);
  }
  assert.ok(evaluateGuiReplyCompletion("好的").isTaskCompleted);
});

test("GUI queued send and stale stable text never start approval or precheck", async t => {
  let reads = 0, prompt, text = queued;
  const { o, task, run } = dispatch(t, async () => {
    reads++;
    return { ok: true, text };
  }, 5000, async (_, opts) => {
    prompt = opts.prompt;
    return { ok: true, delivery: "ax_replied", reply: queued };
  });
  await until(() => reads >= 3 || task.status !== "running");
  assert.equal(task.status, "running");
  assert.equal(task.supervision.phase, "awaiting_reply");
  assert.ok(!task.precheck?.startedAt && !task.supervision.requestId && !run.delivery);
  text = report(prompt);
  await until(() => reads >= 6);
  assert.equal(task.status, "running", "receipt alone is insufficient");
  text = "已完成上次任务。\nPS-DONE-previous";
  fs.writeFileSync(path.join(run.worktreePath, "src/a"), "new");
  const next = reads + 3;
  await until(() => reads >= next);
  assert.equal(task.status, "running", "old receipts cannot use new changes");
  assert.ok(!task.supervision.requestId);
  text = report(prompt);
  const beforeCommit = reads;
  await until(() => reads >= beforeCommit + 2);
  assert.equal(task.status, "running", "a dirty tree and matching report must not enter review");
  git(run.worktreePath, "commit", "-qam", "finish");
  await until(() => task.status === "pending_review" && task.precheck?.status !== "running");
  assert.ok(task.supervision.requestId);
  assert.ok(run.delivery.ok);
  assert.ok(!run.delivery.timedOut);
});

test("GUI direct trust still rejects a plan or prompt echo without current evidence", async t => {
  let reads = 0;
  const { o, task } = dispatch(t, async (_, opts) => {
    reads++;
    return { ok: true, text: opts.prompt };
  }, 2500, async () => ({ ok: true, delivery: "ax_replied", reply: "我会先核对工作区并执行测试。" }));
  o.setApprovalPolicy("direct_trust");
  await until(() => reads >= 3 || task.status !== "running");
  assert.equal(task.status, "running");
  assert.ok(!task.supervision.requestId);
  o.stopTask(task.id);
});

test("GUI immediate final report with real edits is delivered once", async t => {
  let finish;
  const { task, run } = dispatch(t, async () => assert.fail("unexpected poll"), 2000,
    (_, opts) => new Promise(resolve => {
      finish = () => resolve({ ok: true, delivery: "ax_replied", reply: report(opts.prompt) });
    }));
  fs.writeFileSync(path.join(run.worktreePath, "src/new"), "result");
  git(run.worktreePath, "add", "src/new");
  git(run.worktreePath, "commit", "-qm", "finish");
  finish();
  await until(() => task.status === "pending_review" && task.precheck?.status !== "running");
  assert.equal(run.delivery.ok, true);
  assert.ok(task.supervision.requestId);
});

test("GUI re-dispatch cannot reuse old edits or a previous receipt even on timeout", async t => {
  const prompts = [];
  const { o, task, run, member } = dispatch(t, async () => ({ ok: true, text: report(prompts.at(-1)) }),
    650, async (_, opts) => {
      prompts.push(opts.prompt);
      return { ok: true, delivery: "ax_replied", reply: report(opts.prompt) };
    });
  o.stopTask(task.id);
  fs.writeFileSync(path.join(run.worktreePath, "src/a"), "old edit");
  const retry = o.dispatchTaskToMember(task.id, { memberId: member.id });
  assert.equal(retry.run, run);
  assert.notEqual(report(prompts[0]), report(prompts[1]));
  await until(() => run.delivery?.timedOut);
  assert.equal(task.status, "running");
  assert.equal(run.delivery.awaitingCommit, true);
  assert.ok(!task.supervision.requestId);
});
