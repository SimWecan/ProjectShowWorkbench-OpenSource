import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { ChildProcess, execFileSync } from "node:child_process";
import { coldCheckoutWorkers, createCheckoutCache, largeCheckout } from "../server/orchestrator/checkout-cache.mjs";
import { createWorkspaceTelemetry } from "../server/orchestrator/telemetry.mjs";
import { createWorkspaceToolRegistry } from "../server/orchestrator/workspace-tools.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";

async function repository(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ps-warm-test-"));
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  assert.equal(largeCheckout(root), false);
  for (let i = 0; i < 2010; i++) fs.writeFileSync(path.join(root, "f" + i), "initial");
  git("add", ".");
  git("commit", "-qm", "seed");
  assert.equal(largeCheckout(root), true);
  const config = id => ({ root, ref: "main", branch: "td/" + id, worktreePath: path.join(root, ".td-worktrees", id) });
  const copies = () => git("worktree", "list", "--porcelain").split("\n")
    .filter(x => x.startsWith("worktree ")).map(x => x.slice(9)).filter(x => x !== root);
  const sessions = [];
  function controller(onEvent) {
    const o = createOrchestrator({
      dataDir: path.join(dir, "data"), dryRunLaunch: true, onEvent,
      sendGuiSessionTask() {
        sessions.push(o.storage.loadSnapshot());
        return new Promise(() => {});
      },
    });
    cleanup.push(() => o.dispose());
    o.registerProject({ id: "demo", rootPath: root });
    const launchTarget = path.join(dir, "test.app");
    fs.mkdirSync(launchTarget);
    const memberId = o.upsertMember({ kind: "gui", name: "Demo", brand: "other", launchTarget }).id;
    for (const id of ["a", "b"]) o.createTask("demo", { id, title: id, status: "ready" });
    return { o, memberId };
  }
  return { root, git, cleanup, config, copies, controller, sessions };
}

test("预热只产生一个匿名副本，原生移动复用，工作区交付后不会被回收", async t => {
  const { root, git, cleanup, config, copies } = await repository(t);
  const cache = createCheckoutCache();
  cleanup.push(() => cache.dispose());
  const ready = cache.warm(root, "main");
  assert.equal(ready, cache.warm(root, "main"));
  assert.equal(await ready, true);
  const [dir] = copies();
  assert.equal(copies().length, 1);
  assert.equal(git("branch", "--list", "td/*"), "");
  const inode = fs.statSync(dir).ino;
  const result = await cache.checkout(config("a"), () => {});
  assert.equal(result.warm, true);
  assert.equal(fs.statSync(result.worktreePath).ino, inode);
  assert.equal(git("-C", result.worktreePath, "branch", "--show-current"), "td/a");
  assert.equal(git("-C", result.worktreePath, "status", "--porcelain"), "");
  assert.equal(git("branch", "--show-current"), "main");
  await cache.dispose();
  assert.deepEqual(copies(), [result.worktreePath]);
});

test("基线前移、脏缓存均回退到最新提交，已有目录和主分支不被覆盖", async t => {
  const { root, git, cleanup, config, copies } = await repository(t);
  const cache = createCheckoutCache();
  cleanup.push(() => cache.dispose());
  assert.ok(await cache.warm(root, "main"));
  fs.writeFileSync(path.join(root, "f1"), "latest");
  git("commit", "-qam", "advance");
  const a = await cache.checkout(config("a"), () => {});
  assert.equal(a.warm, false);
  assert.equal(fs.readFileSync(path.join(a.worktreePath, "f1"), "utf8"), "latest");
  assert.ok(await cache.warm(root, "main"));
  const dir = copies().find(x => x !== a.worktreePath && fs.existsSync(x));
  fs.writeFileSync(path.join(dir, "unexpected"), "cache");
  const b = await cache.checkout(config("b"), () => {});
  assert.equal(b.warm, false);
  assert.ok(!fs.existsSync(path.join(b.worktreePath, "unexpected")));
  const target = config("existing");
  fs.mkdirSync(target.worktreePath);
  fs.writeFileSync(path.join(target.worktreePath, "own"), "preserve");
  assert.ok(await cache.warm(root, "main"));
  await assert.rejects(cache.checkout(target, () => {}), { statusCode: 409 });
  await cache.dispose();
  assert.equal(fs.readFileSync(path.join(target.worktreePath, "own"), "utf8"), "preserve");
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("branch", "--list", target.branch), "");
  assert.deepEqual(copies().sort(), [a.worktreePath, b.worktreePath]);
});

test("异步派工不阻塞事件循环，同任务并发拒绝，同成员第二棒仅排队", async t => {
  const { git, controller, sessions, copies } = await repository(t);
  const { o, memberId } = controller();
  let tick = false;
  setImmediate(() => { tick = true; });
  const dispatch = id => o.dispatchHttp(id, { memberId });
  const first = dispatch("a");
  assert.equal(sessions.length, 0);
  await assert.rejects(dispatch("a"), { statusCode: 409 });
  const second = dispatch("b");
  const result = await first;
  assert.ok(tick);
  assert.ok(result.accepted);
  assert.equal(git("rev-parse", result.run.checkpoints[0]), git("rev-parse", "HEAD"));
  assert.equal(sessions[0].tasks.find(t => t.id === "a").status, "running");
  assert.equal((await second).position, 1);
  assert.equal(sessions.length, 1);
  assert.deepEqual(copies(), [result.run.worktreePath]);
  o.stopTask("a");
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1].tasks.find(t => t.id === "b").status, "running");
});

test("有钩子的工程仅按需检出，过程中停止则清理未交付的分支和工作区", { skip: process.platform === "win32" }, async t => {
  const { root, git, controller, sessions, copies } = await repository(t);
  const { o, memberId } = controller();
  const marker = path.join(root, ".git", "started");
  const hook = path.join(root, ".git", "hooks", "post-checkout");
  fs.writeFileSync(hook, '#!/bin/sh\ntouch "$(git rev-parse --git-common-dir)/started"\nsleep 0.4\n', { mode: 0o755 });
  o.assignTask("a", { memberId });
  const accept = o.dispatchHttp("a", { memberId });
  const rejected = assert.rejects(accept, { statusCode: 409 });
  for (let i = 0; !fs.existsSync(marker) && i < 200; i++) await delay(10);
  assert.ok(fs.existsSync(marker));
  o.stopTask("a");
  await rejected;
  assert.equal(sessions.length, 0);
  assert.deepEqual(copies(), []);
  assert.equal(git("branch", "--list", "td/*"), "");
  assert.equal(o.storage.loadSnapshot().tasks.find(t => t.id === "a").runs.length, 0);
  assert.ok((await o.dispatchHttp("a", { memberId })).accepted);
});

test("过期及退出时清理预热目录，未派工的任务不产生分支或运行记录", async t => {
  const { root, git, copies, controller } = await repository(t);
  const cache = createCheckoutCache({ ttlMs: 10 });
  await cache.warm(root, "main");
  await delay(30);
  await cache.dispose();
  assert.deepEqual(copies(), []);
  const { o, memberId } = controller();
  o.assignTask("a", { memberId });
  await o.dispose();
  assert.deepEqual(copies(), []);
  assert.equal(git("branch", "--list", "td/*"), "");
  assert.equal(o.storage.loadSnapshot().tasks.find(t => t.id === "a").runs.length, 0);
});

test("绑定后立即派工不等待预热检查，也不创建多余副本", async t => {
  const { root, cleanup, git, copies, config } = await repository(t);
  const cache = createCheckoutCache();
  cleanup.push(() => cache.dispose());
  const warming = cache.warm(root, "main");
  const tree = await cache.checkout(config("now"), () => {});
  assert.equal(await warming, false);
  assert.equal(tree.warm, false);
  assert.equal(tree.commit, git("rev-parse", "main"));
  await cache.dispose();
  assert.deepEqual(copies(), [tree.worktreePath]);
});

test("前台冷检出期间跨工程预热不抢读对象包，完成后下一棒仍能复用", async t => {
  const a = await repository(t), b = await repository(t);
  b.git("repack", "-adq");
  const cache = createCheckoutCache();
  b.cleanup.push(() => cache.dispose());
  const calls = [];
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.cwd === b.root) calls.push(options.args);
    return spawn.call(this, options);
  });
  const first = cache.checkout(a.config("first"), () => {});
  const ready = cache.warm(b.root, "main");
  assert.equal(ready, cache.warm(b.root, "main"));
  assert.equal((await first).warm, false);
  assert.deepEqual(calls, []);
  assert.equal(await ready, true);
  assert.equal(calls.filter(args => args.includes("--detach")).length, 1);
  const next = await cache.checkout(b.config("next"), () => {});
  assert.equal(next.warm, true);
  assert.equal(next.commit, b.git("rev-parse", "main"));
});

test("前台失败也会释放等待的预热，新的派工可直接抢占尚未开始的预热", async t => {
  const { root, config, copies, cleanup } = await repository(t);
  const cache = createCheckoutCache();
  cleanup.push(() => cache.dispose());
  const fail = () => cache.checkout(config("bad"), () => { throw Error("cancelled"); });
  const rejected = assert.rejects(fail(), /cancelled/);
  const warm = cache.warm(root, "main");
  await rejected;
  assert.equal(await warm, true);
  const first = await cache.checkout(config("first"), () => {});
  assert.equal(first.warm, true);
  const second = cache.checkout(config("second"), () => {});
  const pending = cache.warm(root, "main");
  const third = cache.checkout(config("third"), () => {});
  const both = await Promise.all([second, third]);
  assert.equal(await pending, false);
  assert.ok(both.every(tree => !tree.warm));
  await cache.dispose();
  assert.equal(copies().length, 3);
});

test("主动选择有已绑定任务的工程才预热，派工后为下一成员补充副本", async t => {
  const { root, git, controller, copies } = await repository(t);
  const { o, memberId } = controller();
  const launchTarget = path.join(path.dirname(root), "next.app");
  fs.mkdirSync(launchTarget);
  const next = o.upsertMember({ kind: "gui", name: "Next", brand: "other", launchTarget }).id;
  o.watchProjectTelemetry("demo", { selected: true });
  await delay(230);
  assert.deepEqual(copies(), []);
  o.createTask("demo", { id: "one", title: "First", assignee: memberId, status: "ready" });
  o.createTask("demo", { id: "two", title: "Next", assignee: next });
  o.watchProjectTelemetry("demo");
  await delay(230);
  assert.deepEqual(copies(), []);
  const waitCopy = async () => {
    for (let i = 0; i < 200; i++) {
      const dir = copies().find(x => !x.startsWith(root + path.sep) && fs.existsSync(path.join(x, "f2009")));
      if (dir) return fs.statSync(dir).ino;
      await delay(25);
    }
    assert.fail("预热副本未就绪");
  };
  o.watchProjectTelemetry("demo", { selected: true });
  o.watchProjectTelemetry("demo", { selected: true });
  const first = await waitCopy();
  assert.equal(git("branch", "--list", "td/*"), "");
  for (const id of ["one", "two"]) {
    const inode = id === "one" ? first : await waitCopy();
    const { run } = await o.dispatchHttp(id, {});
    assert.equal(fs.statSync(run.worktreePath).ino, inode);
    assert.equal(git("rev-parse", run.checkpoints[0]), git("rev-parse", "main"));
  }
  await delay(250);
  assert.equal(copies().length, 2);
  assert.ok(copies().every(x => x.startsWith(root + path.sep)));
});

test("预热槽满时回收最久未使用的已就绪副本，保留最近选择的工程", async t => {
  const [a, b, c] = [await repository(t), await repository(t), await repository(t)];
  const cache = createCheckoutCache({ limit: 2 });
  try {
    for (const repo of [a, b, a, c]) assert.ok(await cache.warm(repo.root, "main"));
    for (const repo of [a, c]) {
      const tree = await cache.checkout(repo.config("next"), () => {});
      assert.equal(tree.warm, true);
    }
  } finally { await cache.dispose(); }
  assert.deepEqual(b.copies(), []);
});

test("再次选择同一工程时主动替换合并前的预热基线", async t => {
  const { root, cleanup, git, copies, config } = await repository(t);
  const cache = createCheckoutCache({ limit: 1 });
  cleanup.push(() => cache.dispose());
  assert.ok(await cache.warm(root, "main"));
  fs.writeFileSync(path.join(root, "f1"), "new baseline");
  git("commit", "-qam", "merged");
  const refresh = cache.warm(root, "main");
  assert.equal(refresh, cache.warm(root, "main"));
  assert.ok(await refresh);
  const tree = await cache.checkout(config("latest"), () => {});
  assert.equal(tree.warm, true);
  assert.equal(tree.commit, git("rev-parse", "main"));
  assert.equal(fs.readFileSync(path.join(tree.worktreePath, "f1"), "utf8"), "new baseline");
  await cache.dispose();
  assert.deepEqual(copies(), [tree.worktreePath]);
});

test("冷检出只压缩新索引，保留主目录未提交内容和显式 Git 格式", async t => {
  const { root, git, config, cleanup } = await repository(t);
  const cache = createCheckoutCache();
  cleanup.push(() => cache.dispose());
  const parentIndex = path.join(root, ".git", "index");
  const original = fs.readFileSync(parentIndex);
  fs.writeFileSync(path.join(root, "f17"), "local only");
  const version = dir => fs.readFileSync(path.join(
    git("-C", dir, "rev-parse", "--absolute-git-dir"), "index",
  )).readUInt32BE(4);
  let starts = 0;
  const cold = id => cache.checkout({ ...config(id), onColdStart: () => starts++ }, () => {});
  const first = await cold("first");
  assert.equal(first.warm, false);
  assert.equal(starts, 1);
  assert.equal(fs.readFileSync(path.join(first.worktreePath, "f17"), "utf8"), "initial");
  assert.equal(git("-C", first.worktreePath, "status", "--porcelain"), "");
  if (!process.env.GIT_INDEX_VERSION && !git("config", "--list", "--name-only").split("\n").includes("index.version")) {
    assert.equal(version(first.worktreePath), 4);
  }
  git("config", "index.version", "2");
  const explicit = await cold("explicit");
  if (!process.env.GIT_INDEX_VERSION) assert.equal(version(explicit.worktreePath), 2);
  assert.equal(git("config", "--local", "index.version"), "2");
  assert.equal(fs.readFileSync(path.join(root, "f17"), "utf8"), "local only");
  assert.deepEqual(fs.readFileSync(parentIndex), original);
  assert.ok(await cache.warm(root, "main"));
  assert.equal((await cold("warm")).warm, true);
  assert.equal(starts, 2);
});

test("冷检出尊重 PATH 指定的 Git，不改写用户工具链", { skip: process.platform === "win32" }, async t => {
  const { root, config, cleanup } = await repository(t);
  const cache = createCheckoutCache();
  cleanup.push(() => cache.dispose());
  const bin = path.join(path.dirname(root), "tools");
  fs.mkdirSync(bin);
  const marker = path.join(bin, "used");
  const previous = process.env.PATH;
  fs.writeFileSync(path.join(bin, "git"), '#!/bin/sh\necho called >> "$(dirname "$0")/used"\nPATH=${PATH#*:} exec git "$@"\n', { mode: 0o755 });
  try {
    process.env.PATH = bin + path.delimiter + previous;
    await cache.checkout(config("custom"), () => {});
    assert.ok(fs.existsSync(marker));
  } finally { process.env.PATH = previous; }
});

test("大型冷检出按对象包和平台限制并发，松散对象保留原上限", async t => {
  const { root, git } = await repository(t);
  assert.equal(await coldCheckoutWorkers(root, 1999), 4);
  assert.equal(await coldCheckoutWorkers(root, 3001), 6);
  assert.equal(await coldCheckoutWorkers(root, 9001), 10);
  git("repack", "-adq");
  assert.equal(await coldCheckoutWorkers(root, 9001), process.platform === "darwin" ? 6 : 10);
});

test("不完整的对象包、临时文件和同名目录不降低大型仓库检出并发", async t => {
  const { root } = await repository(t);
  const packs = path.join(root, ".git", "objects", "pack");
  fs.mkdirSync(packs, { recursive: true });
  const key = path.join(packs, "pack-" + "a".repeat(40));
  fs.writeFileSync(key + ".pack", "");
  fs.writeFileSync(path.join(packs, "temporary.pack"), "");
  fs.writeFileSync(path.join(packs, "temporary.idx"), "");
  assert.equal(await coldCheckoutWorkers(root, 9001), 10);
  fs.mkdirSync(key + ".idx");
  assert.equal(await coldCheckoutWorkers(root, 9001), 10);
});

test("大型工程切换中立即派工，首份遥测覆盖检出和已提交变更，后续预热仍有效", async t => {
  const { root, controller, git, copies } = await repository(t);
  const { o, memberId } = controller();
  o.createTask("demo", { id: "bound", status: "ready", title: "Next", assignee: memberId });
  const selection = o.watchProjectTelemetry("demo", { selected: true, interactive: true });
  const { run } = await o.dispatchHttp("a", { memberId });
  const first = await selection;
  assert.ifError(first.error);
  assert.equal(first.tasks.a.hasWorktree, true);
  assert.equal(first.tasks.a.worktreePath, run.worktreePath);
  assert.equal(first.tasks.a.changedCount, 0);
  assert.equal(git("rev-parse", run.checkpoints[0]), run.baseCommit);
  fs.appendFileSync(path.join(run.worktreePath, "f11"), "\nchanged\n");
  git("-C", run.worktreePath, "commit", "-am", "edit");
  const next = await o.watchProjectTelemetry("demo", { selected: true, interactive: true });
  assert.deepEqual(next.tasks.a.changedFiles, ["f11"]);
  assert.deepEqual(o.getProjectTelemetry("demo").tasks.a.changedFiles, ["f11"]);
  assert.ok(next.tasks.a.addedLines > 0);
  for (let i = 0; i < 200 && copies().length < 2; i++) await delay(25);
  assert.equal(copies().length, 2);
  assert.equal(git("branch", "--list", "td/*").split("\n").length, 1);
});

test("冷检出进度早于持久回执，排队或重复派工不发送虚假的检出通知", async t => {
  const { controller, sessions, git } = await repository(t);
  const notices = [], order = [];
  const { o, memberId } = controller((name, data) => {
    if (name !== "task.checkout") return;
    notices.push({ data, disk: o.storage.loadSnapshot().tasks.find(t => t.id === "a").status });
    order.push("checkout");
  });
  const progressId = "117428d1-204a-4d8f-9a54-dc64a680496c";
  const first = o.dispatchHttp("a", { memberId, progressId }, receipt => {
    order.push("receipt");
    const saved = o.storage.loadSnapshot().tasks.find(t => t.id === "a");
    assert.equal(saved.status, "running");
    assert.equal(git("rev-parse", receipt.run.checkpoints[0]), saved.runs[0].baseCommit);
    assert.equal(sessions.length, 0);
  });
  await assert.rejects(o.dispatchHttp("a", { memberId, progressId }), { statusCode: 409 });
  assert.ok((await first).accepted);
  assert.ok((await o.dispatchHttp("b", { memberId, progressId })).queued);
  assert.deepEqual(order, ["checkout", "receipt"]);
  assert.deepEqual(notices, [{ data: { projectId: "demo", taskId: "a", progressId }, disk: "ready" }]);
  assert.equal(sessions.length, 1);
});

test("预热副本刷新索引避开另一工程的前台写入，释放后只刷新一次", async t => {
  const a = await repository(t), b = await repository(t);
  const cache = createCheckoutCache();
  a.cleanup.push(() => cache.dispose());
  const spawn = ChildProcess.prototype.spawn;
  let refreshes = 0;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.args.includes("--force-write-index")) refreshes++;
    return spawn.call(this, options);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.ok(await cache.warm(b.root, "main"));
  let duringCheckout;
  const tree = await cache.checkout({ ...a.config("first"), onColdStart() {
    t.mock.timers.tick(1100);
    duringCheckout = refreshes;
  } }, () => {});
  assert.equal(duringCheckout, 0);
  assert.equal(tree.warm, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refreshes, 1);
  assert.ok((await cache.checkout(b.config("next"), () => {})).warm);
  assert.equal(refreshes, 1);
});

test("跨工程索引刷新等待全部首份遥测，期间仍能冷检出，取消后恢复刷新", async t => {
  const a = await repository(t), b = await repository(t);
  const cache = createCheckoutCache();
  a.cleanup.push(() => cache.dispose());
  const spawn = ChildProcess.prototype.spawn;
  let refreshes = 0;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.args.includes("--force-write-index")) refreshes++;
    return spawn.call(this, options);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.ok(await cache.warm(b.root, "main"));
  let finish, cancel;
  cache.protectSelection(new Promise(resolve => { finish = resolve; }));
  cache.protectSelection(new Promise((_, reject) => { cancel = reject; }));
  try {
    t.mock.timers.tick(1100);
    const tree = await cache.checkout(a.config("first"), () => {});
    assert.equal(tree.warm, false);
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(refreshes, 0);
  } finally {
    finish();
    cancel(new Error("selection cancelled"));
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refreshes, 1);
  assert.ok((await cache.checkout(b.config("next"), () => {})).warm);
});

test("并行首扫在取消时不写记忆，文件事件及非空状态必须完整核验", async t => {
  const { root, cleanup, config, git } = await repository(t);
  const cache = createCheckoutCache();
  cleanup.push(() => cache.dispose());
  const tree = await cache.checkout(config("probe"), () => {});
  const dir = tree.worktreePath;
  const project = { id: "demo", rootPath: root };
  const task = {
    id: "probe", projectId: project.id, status: "running", activeRunId: "r",
    runs: [{ ...tree, id: "r", baseCommit: tree.commit }],
    contract: { allowedPaths: ["f1"], forbiddenPaths: ["private.js"] },
  };
  const events = new Map();
  t.mock.method(fs, "watch", (dir, opts, handler) => {
    events.set(dir, handler);
    return { on() {}, close() {} };
  });
  let writes = 0, probes = 0, failProbe = false;
  const notifications = [];
  const tools = createWorkspaceToolRegistry({
    listProjects: () => [project], memory: { writeVerified() { writes++; } },
  });
  const live = createWorkspaceTelemetry({
    getProject: () => project, listProjectTasks: () => ({ tasks: [task] }),
    sampleWorkspace: tools.sample, debounceMs: 60000, onTelemetry: snap => notifications.push(snap.trigger),
  });
  cleanup.push(() => tools.dispose(), () => live.dispose());
  live.watchProject("demo", { attachOnly: true });
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    if (options.args.includes("status")) {
      assert.ok(options.args.includes("--no-optional-locks"));
      assert.ok(options.args.includes("-uall"));
      probes++;
      if (failProbe) options.args.push("--invalid-test-option");
    }
    return spawn.call(this, options);
  });
  await assert.rejects(live.watchSelection("demo", tools.sample, () => { throw Error("cancelled"); }), /cancelled/);
  assert.equal(writes, 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  live.watchProject("demo", { deferSample: true });
  const selection = live.watchSelection("demo", (id, opts) => {
    assert.equal(probes, 2);
    return tools.sample(id, opts);
  }, () => {});
  // Expire the watcher while the asynchronous status callback is queued.
  t.mock.timers.tick(60000);
  assert.deepEqual(notifications, []);
  const first = await selection;
  t.mock.timers.tick(25);
  assert.deepEqual(notifications, ["watch_init"]);
  assert.equal(first.tasks.probe.changedCount, 0);
  assert.equal(writes, 1);

  // Inject a real edit after Git has returned clean, before publication.
  const changed = await live.watchSelection("demo", tools.sample, () => {
    fs.writeFileSync(path.join(dir, "private.js"), "secret\n");
    events.get(dir)("rename", "private.js");
  });
  assert.equal(writes, 2);
  assert.deepEqual(changed.tasks.probe.forbiddenHits, ["private.js"]);
  assert.equal(changed.tasks.probe.scopeBlocked, true);
  fs.writeFileSync(path.join(dir, "f1"), "staged\nmore\n");
  git("-C", dir, "add", "f1");
  const dirty = await live.watchSelection("demo", tools.sample, () => {});
  assert.deepEqual(dirty.tasks.probe.changedFiles.sort(), ["f1", "private.js"]);
  assert.equal(dirty.tasks.probe.addedLines, 2);
  assert.equal(writes, 3);

  git("-C", dir, "restore", "--staged", "--worktree", "f1");
  fs.unlinkSync(path.join(dir, "private.js"));
  const staged = await live.watchSelection("demo", tools.sample, () => {
    git("-C", dir, "update-index", "--force-remove", "f1");
    events.get(root)("change", ".git/worktrees/probe/index");
  });
  assert.deepEqual(staged.tasks.probe.changedFiles, ["f1"]);
  git("-C", dir, "restore", "--staged", "f1");
  failProbe = true;
  const failed = await live.watchSelection("demo", tools.sample, () => {
    fs.writeFileSync(path.join(dir, "private.js"), "late edit");
  });
  assert.deepEqual(failed.tasks.probe.forbiddenHits, ["private.js"]);
  assert.equal(writes, 5);
});
