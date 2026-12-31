import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { createThrashingFuse } from "../server/secretary/thrashing-fuse.mjs";
import { DEFAULT_TASK_WARNING, FUSE_WINDOW_MS, taskCost } from "../server/ledger/task-cost.mjs";

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-fuse-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("P6.2 只使用本轮时间窗口内的任务实耗，去重、排除历史、跨项目、推算与本机推理", () => {
  const now = Date.now(), ts = new Date(now).toISOString();
  const run = { id: "r", startedAt: new Date(now - 900000).toISOString(), worktreePath: "/p/w" };
  const task = { id: "a", projectId: "p", activeRunId: run.id, runs: [run],
    supervision: { attemptId: "new", runId: "r", startedAt: new Date(now - 10000).toISOString() } };
  const row = { projectId: "p", taskId: "a", runId: "r", ts, totalTokens: 80000 };
  const good = { ...row, totalTokens: 120, requestId: "real", inputTokens: 120 };
  const invalid = [
    { ts: new Date(now - 11000).toISOString() }, { ts: new Date(now + 1).toISOString() },
    { projectId: "other" }, { taskId: "b" }, { runId: "previous" }, { attemptId: "old" },
    { worktreePath: "/unrelated" }, { isReference: true }, { phase: "backfill-estimated" },
    { client: "secretary-local" }, { isLocalZeroCost: true }, { runId: "" }, { isSecretary: true },
  ];
  const report = taskCost({ task, tasks: [task], projects: [], config: { currency: "USD", taskTokenWarning: DEFAULT_TASK_WARNING },
    records: [...invalid.map(patch => ({ ...row, ...patch })), good], cliRecords: [good], now });
  assert.equal(report.fuseUsage.tokens, 120);
  assert.equal(report.fuseUsage.threshold, 50000);
  assert.ok(report.delta.totalTokens > report.fuseUsage.tokens);
});

test("P6.2 普通编辑、重复采样、过期回退和停用阈值都不会熔断，复用工作区时重置", async t => {
  const dir = tmp(t);
  const run = { id: "r", worktreePath: dir };
  const task = { id: "a", projectId: "p", activeRunId: "r", status: "running",
    supervision: { attemptId: "one", runId: "r", phase: "monitoring" } };
  let now = Date.now(), threshold = 20;
  const trips = [];
  const fuse = createThrashingFuse({
    now: () => now, getTask: () => task,
    getTaskCost: () => ({ fuseUsage: { attemptId: task.supervision.attemptId, threshold, tokens: 200 } }),
    onTrip: (_, signal) => trips.push(signal),
  });
  t.after(() => fuse.dispose());
  const write = value => {
    fs.writeFileSync(path.join(dir, "f"), value);
    now++;
    return fuse.observe(task, run, ["f"]);
  };
  for (const v of ["a", "a", "b", "b", "c", "d", "e"]) assert.equal(write(v), null);
  assert.equal(write("d").returns, 1);
  assert.equal(write("e").returns, 2);
  now += FUSE_WINDOW_MS + 1;
  assert.equal(write("d"), null);
  threshold = 0;
  for (const v of ["e", "d", "e", "d"]) write(v);
  await delay(0);
  assert.deepEqual(trips, []);
  task.supervision.attemptId = "two";
  threshold = 20;
  assert.equal(write("e"), null);
  for (const v of ["d", "e", "d", "e"]) write(v);
  task.status = "pending_review";
  await delay(0);
  assert.deepEqual(trips, []);
});

test("P6.2 在记账和文件通知之间出现新进展时不误停，不读取工作区外的链接目标", async t => {
  const dir = tmp(t), root = path.join(dir, "tree");
  fs.mkdirSync(root);
  const task = { id: "a", projectId: "p", status: "running", activeRunId: "r",
    supervision: { attemptId: "current", runId: "r", phase: "monitoring" } };
  const run = { id: "r", worktreePath: root };
  let tokens = 0;
  const trips = [];
  const fuse = createThrashingFuse({
    getTask: () => task,
    getTaskCost: () => ({ fuseUsage: { attemptId: "current", threshold: 50, tokens } }),
    onTrip: (_, signal) => trips.push(signal),
  });
  t.after(() => fuse.dispose());
  const outside = path.join(dir, "other");
  fs.symlinkSync(outside, path.join(root, "link"));
  const file = path.join(root, "main");
  for (const text of ["a", "b", "a", "b", "a"]) {
    fs.writeFileSync(outside, text);
    fs.writeFileSync(file, text);
    fuse.observe(task, run, ["link", "../other", "main"]);
  }
  await delay(0);
  fs.writeFileSync(file, "new progress");
  tokens = 50;
  fuse.check(task.id);
  assert.equal(trips.length, 0);
  assert.equal(fuse.observe(task, run, ["link", "../other", "main"]), null);
  await delay(0);
  assert.equal(trips.length, 0);
});

function fixture(t) {
  const dir = tmp(t), root = path.join(dir, "repo"), dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-b", "main");
  fs.writeFileSync(path.join(root, "src/app.js"), "base");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-m", "base");
  const events = [];
  const o = createOrchestrator({ dataDir, dryRunLaunch: true, commitPolling: { intervalMs: 50, stableMs: 100 }, onEvent: (name, value) => events.push({ name, value }) });
  t.after(() => o.dispose());
  o.tokenLedger.updateConfig({ enableLocalLogFusion: false, enableWorkspaceAiScan: false, taskTokenWarning: 500 });
  o.registerProject({ id: "p", name: "test", rootPath: root, defaultBranch: "main" });
  o.createTask("p", { id: "a", title: "test", status: "ready" });
  const usage = (inputTokens, extra = {}) => o.tokenLedger.recordUsage({
    projectId: "p", taskId: "a", runId: "run_01", inputTokens, ...extra,
  });
  return { o, dataDir, events, usage };
}

async function until(fn) {
  for (let i = 0; i < 120; i++) {
    if (fn()) return;
    await delay(40);
  }
  assert.fail("等待后台监测超时");
}

test("P6.2 无浏览器时自动熔断托管 CLI，保留现场和审计，禁止自动认领并防重复触发", async t => {
  const { o, usage, events, dataDir } = fixture(t);
  const { task, run } = o.dispatchWorktreeRun("a", {
    clientId: "worker", spawnCommand: process.execPath, spawnArgs: ["-e", "setTimeout(()=>{},30000)"],
  });
  try {
    const file = path.join(run.worktreePath, "src/app.js");
    usage(500);
    assert.equal(task.status, "running");
    for (const [i, text] of ["draft", "base", "draft", "base", "draft"].entries()) {
      const prev = events.length;
      fs.writeFileSync(file, text);
      await until(() => events.slice(prev).some(e => e.name === "workspace.telemetry" && e.value.trigger === "fs_watch"));
      if (i < 4) assert.equal(task.status, "running");
    }
    await until(() => task.status === "ready");
    const stopped = events.filter(e => e.name === "task.stopped");
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].value.killedProcess, true);
    await until(() => events.some(e => e.name === "cli.exited" && e.value.pid === run.pid));
    assert.equal(run.stopReason, "thrashing_fuse");
    assert.equal(fs.readFileSync(file, "utf8"), "draft");
    assert.equal(task.supervision.fuse.file, "src/app.js");
    assert.equal(task.supervision.fuse.returns, 3);
    assert.equal(task.supervision.fuse.tokens, 500);
    assert.equal(o.claimTask({ clientId: "worker" }).claimed, false);
    usage(500);
    const audit = fs.readFileSync(path.join(dataDir, "events.ndjson"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(audit.filter(e => e.type === "task.stopped" && e.reason === "thrashing_fuse").length, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshot.json")));
    assert.equal(saved.tasks[0].supervision.fuse.attemptId, task.supervision.attemptId);
  } finally {
    if (task.status === "running") o.stopTask(task.id);
  }
});

test("P6.2 延迟记账触发在途 API 熔断，重派复用工作区不继承旧用量或历史回退", async t => {
  const { o, usage, events } = fixture(t);
  let calls = 0, aborted = false;
  const server = http.createServer((req, res) => {
    req.resume();
    if (++calls === 1) res.on("close", () => { aborted = true; });
    else res.end(JSON.stringify({ choices: [{ message: { content: "重派完成" } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  o.memberRegistry.upsert({ name: "Worker", kind: "api", model: "fixture", apiKey: "fixture-only",
    provider: "custom", baseUrl: "http://127.0.0.1:" + server.address().port });
  const redispatch = () => o.dispatchTaskToMember("a", { memberId: "Worker" });
  const { task, run } = redispatch();
  const attempt = task.supervision.attemptId;
  await until(() => calls === 1);
  for (const text of ["one", "two", "one", "two", "one"]) {
    fs.writeFileSync(path.join(run.worktreePath, "src/app.js"), text);
    o.refreshTaskTelemetry("a");
  }
  await delay(0);
  usage(499);
  assert.equal(task.status, "running");
  usage(1);
  await until(() => aborted);
  assert.equal(task.status, "ready");
  assert.equal(events.find(e => e.name === "task.stopped").value.abortedInflight, true);
  assert.deepEqual(o.interactionBroker.listPending(), []);
  const retry = redispatch();
  assert.equal(retry.run.id, run.id);
  assert.notEqual(task.supervision.attemptId, attempt);
  assert.equal(task.supervision.fuse, undefined);
  assert.equal(o.tokenLedger.getTaskCost("a").fuseUsage.tokens, 0);
  await until(() => run.delivery?.ok);
  assert.equal(task.status, "running");
  assert.equal(o.interactionBroker.listPending().length, 0);
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qam", "finish retry"], { cwd: run.worktreePath });
  await until(() => task.status === "pending_review");
  assert.equal(o.interactionBroker.listPending().length, 1);
});
