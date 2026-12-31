import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createDispatchPipeline } from "../server/orchestrator/dispatch-pipeline.mjs";
import { listDirectDependents } from "../server/orchestrator/graph.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { createApp } from "../server/app.mjs";

test("T100 直接下游按树顺序，排除跨工程、父子与间接依赖", () => {
  const tasks = [
    { id: "a" }, { id: "b", dependsOn: ["a"] }, { id: "c", dependsOn: ["b"] },
    { id: "d", parentId: "a" }, { id: "e", dependsOn: ["b", "a"] },
    { id: "f", dependsOn: ["a"], projectId: "other" },
  ];
  assert.deepEqual(listDirectDependents(tasks, "a"), [tasks[1], tasks[4]]);
  assert.deepEqual(listDirectDependents(tasks, "missing"), []);
});

test("T100 两条泳道并行，编辑/重排原子校验，暂停不释放占位，跨道依赖合并后再启动", () => {
  const tasks = new Map(["a","b","c","d","e"].map(id => [id, { id, projectId: "p", status: "ready" }]));
  tasks.get("c").dependsOn = ["a"];
  const calls = [];
  const p = createDispatchPipeline({
    getTask: id => tasks.get(id), getProject: id => id === "p" || id === "other",
    dispatch(task, member) { calls.push([task.id, member]); task.status = "running"; },
  });
  const first = p.create("p", { taskIds: ["a","b","e"] }).id;
  const second = p.create("p", { taskIds: ["c"] }).id;
  const third = p.create("p", { taskIds: ["d"] }).id;
  assert.throws(() => p.create("p", { taskIds: ["a"] }), /其他泳道/);
  assert.throws(() => p.create("other", { taskIds: ["b"] }));
  assert.throws(() => p.edit("p", first, { name: "invalid", taskIds: ["d"] }));
  assert.throws(() => p.reorder("p", first, ["a","e","e"]));
  assert.throws(() => p.reorder("p", first, ["b"]));
  assert.throws(() => p.start("other", first), { statusCode: 404 });
  const copy = p.list("p")[0];
  assert.notEqual(copy.name, "invalid");
  copy.taskIds.pop();
  p.edit("p", first, { memberId: "m", name: "一" });
  p.reorder("p", first, ["a","e","b"]);
  p.start("p", first);
  p.start("p", first);
  assert.throws(() => p.reorder("p", first, ["b","e","a"]));
  assert.equal(p.start("p", second).status, "waiting");
  p.start("p", third);
  assert.deepEqual(calls.map(c => c[0]), ["a","d"]);
  p.pause("p", first);
  assert.throws(() => p.edit("p", third, { taskIds: ["d","e"] }));
  tasks.get("a").status = "done";
  p.merged(tasks.get("a"));
  assert.deepEqual(calls.map(c => c[0]), ["a","d","c"]);
  p.resume("p", first);
  assert.deepEqual(calls.at(-1), ["e","m"]);
  p.merged(tasks.get("a"));
  assert.equal(calls.length, 4);
});

test("T100 合并锁按工程串行，异常释放且不同工程互不阻塞", async () => {
  const { withProjectMergeLock: lock } = createDispatchPipeline({});
  const events = [];
  const { promise, resolve } = Promise.withResolvers();
  const a = lock("p", async () => { events.push("a"); await promise; throw Error("conflict"); });
  const b = lock("p", () => events.push("b"));
  await lock("other", () => events.push("c"));
  assert.deepEqual(events, ["a","c"]);
  resolve();
  await assert.rejects(a, /conflict/);
  await b;
  assert.deepEqual(events, ["a","c","b"]);
});

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
async function until(check) {
  const end = Date.now() + 18000;
  while (!check()) {
    if (Date.now() > end) assert.fail("等待超时 " + check);
    await delay(40);
  }
}

function setup(t, verify = "node -v") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-pipeline-"));
  const root = path.join(dir, "repo"), dataDir = path.join(dir, "data");
  fs.mkdirSync(root);
  git(root, "init", "-qb", "main");
  git(root, "config", "user.name", "PipelineTest");
  git(root, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(root, "a"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  const events = [];
  const open = () => createOrchestrator({
    dataDir, dryRunLaunch: true, commitPolling: { intervalMs: 60, stableMs: 150 },
    sendGuiTask: async () => ({ ok: false, timedOut: true, error: "no GUI reply" }),
    onEvent: type => events.push(type),
  });
  let o = open();
  t.after(() => { o.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  o.registerProject({ id: "p", name: "demo", rootPath: root, defaultBranch: "main" });
  const memberId = o.upsertMember({ name: "Gui", kind: "gui", launchTarget: "Codex", brand: "openai" }).id;
  const make = id => o.createTask("p", { id, title: id, status: id === "b" ? "blocked" : "ready",
    dependsOn: id === "b" ? ["a"] : [], contract: { allowedPaths: [id], verifyCommands: [verify] } });
  const a = make("a"), b = make("b");
  const p = o.dispatchPipeline;
  const lane = p.create("p", { memberId, taskIds: ["a","b"] });
  function commit(task = a, file = task.id, content = "work\n") {
    const dir = task.runs.at(-1).worktreePath;
    fs.writeFileSync(path.join(dir, file), content);
    git(dir, "add", "--", file);
    git(dir, "commit", "-qm", "work");
    return git(dir, "rev-parse", "HEAD");
  }
  return { root, o, a, b, p, memberId, make, events, commit,
    start: () => p.start("p", lane.id), state: () => p.list("p")[0],
    restart() { o.dispose(); return o = open(); } };
}

test("T100 需要审批时预检通过仍等待手动合并，合并后仅续派一次", async t => {
  const { o, a, b, start, commit, state } = setup(t);
  assert.equal(start().activeTaskId, "a");
  commit();
  await until(() => a.precheck?.status === "passed");
  assert.equal(a.status, "pending_review");
  assert.equal(b.runs.length, 0);
  assert.throws(() => o.approveTaskCompletion("a"), /合并/);
  await assert.rejects(o.mergeTask("a", { confirmedBy: "direct_trust" }), { statusCode: 403 });
  const merged = await o.mergeTask("a", { confirmedBy: "user" });
  assert.equal(merged.ok, true);
  assert.equal(state().activeTaskId, "b");
  assert.equal(b.runs.length, 1);
  assert.equal(b.runs[0].baseCommit, merged.mergedCommit);
});

test("T100 直接信任由提交监测自动实跑、预检、合并、续派，显式调用与自动入口去重", async t => {
  const { o, a, b, root, events, commit, start, state } = setup(t);
  o.setApprovalPolicy("direct_trust");
  start();
  const head = commit();
  await until(() => a.status === "done" || state().status === "paused");
  assert.equal(a.status, "done", JSON.stringify(state()));
  assert.equal(a.evidence.headCommit, head);
  assert.ok(events.indexOf("task.prereview_probe") > events.indexOf("task.verify_commands"));
  assert.equal(a.evidence.approvedBy, "direct_trust");
  assert.ok(events.indexOf("task.verify_commands") >= 0);
  assert.ok(events.indexOf("task.prereview_probe") < events.indexOf("task.merged"));
  assert.equal(b.runs[0].baseCommit, a.evidence.mergedCommit);
  commit(b);
  await Promise.all([o.directTrustCompleteTask("b"), o.directTrustCompleteTask("b")]);
  assert.equal(state().status, "completed");
  assert.equal(events.filter(e => e === "task.merged").length, 2);
  assert.equal(git(root, "show", "main:b"), "work");
});

test("T100 实跑失败保留审核现场，重启保持暂停且不重复派工", async t => {
  const { o, a, b, start, commit, state, restart, root } = setup(t, 'node -e "process.exit(1)"');
  const base = git(root, "rev-parse", "HEAD");
  o.setApprovalPolicy("direct_trust");
  start();
  commit();
  await until(() => state().status === "paused");
  assert.equal(state().reason, "DIRECT_TRUST_VERIFY_FAILED");
  assert.equal(a.status, "pending_review");
  assert.equal(a.evidence.verifyRun.allPassed, false);
  assert.equal(b.runs.length, 0);
  await assert.rejects(o.directTrustCompleteTask("a"), /暂停/);
  assert.equal(git(root, "rev-parse", "HEAD"), base);
  const prior = state();
  const restored = restart();
  assert.deepEqual(restored.dispatchPipeline.list("p"), [prior]);
  assert.equal(restored.listProjectTasks("p").tasks.find(t => t.id === "a").runs.length, 1);
});

test("T100 越界提交暂停对应泳道，不合并或派发下一项", async t => {
  const { o, a, b, commit, start, state } = setup(t);
  o.setApprovalPolicy("direct_trust");
  start();
  commit(a, "outside");
  await until(() => state().status === "paused");
  assert.equal(state().reason, "SCOPE_BLOCKED");
  assert.equal(a.status, "verify_failed");
  assert.equal(a.evidence.scopeBlocked, true);
  assert.deepEqual(a.evidence.outOfScopeFiles, ["outside"]);
  assert.equal(b.runs.length, 0);
});

test("T100 预检命中模拟密钥时禁止发布，保留脱敏定位", async t => {
  const { o, a, b, commit, start, state, root } = setup(t);
  o.setApprovalPolicy("direct_trust");
  start();
  const fake = "AKIA" + "X".repeat(16);
  commit(a, "a", fake + "\n");
  await assert.rejects(o.directTrustCompleteTask("a"), { code: "DIRECT_TRUST_PRECHECK_FAILED" });
  assert.equal(state().status, "paused");
  assert.equal(a.precheck.checks.secrets.status, "failed");
  assert.ok(!JSON.stringify(a.precheck).includes(fake));
  assert.equal(git(root, "show", "main:a"), "base");
  assert.equal(b.runs.length, 0);
});

test("T100 合并出现真实内容冲突时保留隔离分支与审批现场", async t => {
  const { o, a, b, commit, start, state, root } = setup(t);
  o.setApprovalPolicy("direct_trust");
  start();
  fs.writeFileSync(path.join(root, "a"), "main\n");
  git(root, "commit", "-qam", "concurrent edit");
  const head = commit();
  await assert.rejects(o.directTrustCompleteTask("a"), { code: "CONTENT_CONFLICT" });
  assert.equal(state().status, "paused");
  assert.equal(a.status, "merge_conflict");
  assert.equal(git(root, "rev-parse", a.runs[0].branch), head);
  assert.equal(git(root, "show", "main:a"), "main");
  assert.equal(b.runs.length, 0);
});

test("T100 HTTP 工程隔离、反向查询、泳道管理及冲突状态码", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lane-http-"));
  const app = createApp({ dataDir: path.join(dir, "data"), port: 0, dryRunLaunch: true });
  t.after(async () => { await app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { port, token } = await app.start();
  const o = app.orchestrator;
  const rootPath = path.join(dir, "repo");
  fs.mkdirSync(rootPath);
  o.registerProject({ id: "p", name: "demo", rootPath });
  o.createTask("p", { id: "x", title: "x" });
  o.createTask("p", { id: "y", title: "y", dependsOn: ["x"] });
  const base = "/api/projects/p/dispatch-pipeline/lanes";
  async function request(method, route, body, status = 200) {
    const res = await fetch("http://127.0.0.1:" + port + route, {
      method, headers: { "x-ps-token": token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  }
  assert.deepEqual((await request("GET", "/api/tasks/x/dependents")).dependents.map(t => t.id), ["y"]);
  const { lane } = await request("POST", base, { taskIds: ["y","x"] }, 201);
  await request("POST", base, { taskIds: ["x"] }, 409);
  const url = base + "/" + lane.id;
  await request("PATCH", url, { name: "test" });
  await request("POST", url + "/reorder", { taskIds: ["x","y"] });
  await request("POST", url + "/pause");
  const { lanes, approvalPolicy } = await request("GET", base);
  assert.equal(approvalPolicy, "require_approval");
  assert.equal(lanes[0].name, "test");
  assert.deepEqual(lanes[0].taskIds, ["x","y"]);
  assert.equal(lanes[0].status, "paused");
  await request("DELETE", url);
  assert.equal((await request("GET", base)).lanes.length, 0);
});

test("T100 同工程两条泳道并发完成，依次合并且互不覆盖", async t => {
  const { o, a, make, p, commit, start, root } = setup(t);
  const c = make("c");
  const memberId = o.upsertMember({ name: "GuiB", kind: "gui", launchTarget: "Other", brand: "other" }).id;
  const lane = p.create("p", { memberId, taskIds: ["c"] });
  o.setApprovalPolicy("direct_trust");
  start();
  const second = p.start("p", lane.id);
  assert.equal(second.status, "running", second.reason);
  commit(a);
  commit(c);
  await Promise.all([o.directTrustCompleteTask("a"), o.directTrustCompleteTask("c")]);
  assert.equal(git(root, "show", "main:a"), "work");
  assert.equal(git(root, "show", "main:c"), "work");
  assert.equal(p.list("p")[1].status, "completed");
});

test("T100 在途核验期间收回直接信任，不允许按旧授权发布", async t => {
  const { o, a, b, commit, start, root, state } = setup(t);
  o.setApprovalPolicy("direct_trust");
  start();
  commit();
  const pending = o.directTrustCompleteTask("a");
  o.setApprovalPolicy("require_approval");
  await assert.rejects(pending, { statusCode: 409 });
  assert.equal(state().status, "paused");
  assert.equal(a.status, "pending_review");
  assert.equal(git(root, "show", "main:a"), "base");
  assert.equal(b.runs.length, 0);
});

test("T100 暂停期间仍接收提交，恢复后重新核验当前棒，不重复派工", async t => {
  const { o, p, a, b, commit, start, state, root } = setup(t);
  o.setApprovalPolicy("direct_trust");
  const lane = start();
  p.pause("p", lane.id);
  commit();
  await until(() => a.status === "pending_review");
  await assert.rejects(o.directTrustCompleteTask("a"), /暂停/);
  assert.equal(git(root, "show", "main:a"), "base");
  assert.equal(b.runs.length, 0);
  p.resume("p", lane.id);
  await until(() => a.status === "done" || state().status === "paused");
  assert.equal(state().activeTaskId, "b");
  assert.equal(a.runs.length, 1);
  assert.equal(b.runs.length, 1);
  o.stopTask("b");
  assert.equal(state().status, "paused");
  assert.equal(state().activeTaskId, null);
  p.edit("p", lane.id, { taskIds: [] });
  p.remove("p", lane.id);
  assert.equal(p.list("p").length, 0);
});
