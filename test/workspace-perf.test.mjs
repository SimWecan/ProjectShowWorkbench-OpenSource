import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createCodeStatsCache, collectProjectCodeStats } from "../server/orchestrator/code-stats.mjs";
import { createWorkspaceTelemetry } from "../server/orchestrator/telemetry.mjs";
import { createWorkspaceToolRegistry } from "../server/orchestrator/workspace-tools.mjs";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import { LocalSlmProvider } from "../server/secretary/local-slm.mjs";
import { consoleSizes } from "../scripts/ci-check.mjs";

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-perf-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projects = ["a", "b"].map(id => {
    const rootPath = path.join(dir, id);
    fs.mkdirSync(rootPath);
    fs.writeFileSync(path.join(rootPath, "same.js"), id === "a" ? "a\nb\n" : "bbb\n");
    return { id, name: "Twin", rootPath };
  });
  return { dir, projects };
}

function stable({ capturedAt, durationMs, cache, ...result }) { return result; }

test("切换只扫描一次干净根目录，脏目录共享任务采样并按各自契约判定", t => {
  const { dir, projects: [project] } = fixture(t);
  const cwd = project.rootPath;
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "seed");
  const tools = createWorkspaceToolRegistry({ listProjects: () => [project], dataDir: dir });
  const tasks = Array.from({ length: 20 }, (_, i) => ({
    id: "task" + i, projectId: project.id, status: "ready", assignee: "local",
    contract: i % 2 ? { forbiddenPaths: ["same.js"] } : { allowedPaths: ["same.js"] },
  }));
  let lists = 0;
  const live = createWorkspaceTelemetry({
    getProject: () => project, sampleWorkspace: tools.sample,
    listProjectTasks: () => { lists++; return { tasks }; },
  });
  t.after(() => live.dispose());
  const trace = path.join(dir, "git-events");
  const take = () => {
    const old = process.env.GIT_TRACE2_EVENT;
    fs.writeFileSync(trace, "");
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      const snap = live.watchProject(project.id, { selected: true });
      assert.ifError(snap.error);
      const events = fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
      return { snap, commands: events.filter(e => e.event === "cmd_name").map(e => e.name) };
    } finally {
      if (old === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = old;
    }
  };
  const clean = take();
  assert.equal(lists, 1);
  assert.equal(clean.commands.filter(name => name === "status").length, 1);
  assert.ok(!clean.commands.includes("diff"));
  fs.appendFileSync(path.join(cwd, "same.js"), "staged\n");
  git("add", ".");
  fs.writeFileSync(path.join(cwd, "same.js"), "a\nb\n");
  const dirty = take();
  assert.equal(dirty.commands.filter(name => name === "status").length, 2);
  assert.equal(dirty.snap.workspace.addedLines, 0);
  const { task0, task1 } = dirty.snap.tasks;
  assert.deepEqual([task0.addedLines, task0.deletedLines], [1, 1]);
  assert.equal(task0.scopeBlocked, false);
  assert.deepEqual(task1.forbiddenHits, ["same.js"]);
  git("reset", "-q", "HEAD");
  assert.equal(take().snap.tasks.task1.scopeBlocked, false);
});

test("首次提交前、分离 HEAD 和含路径模式字符的文件保留真实 Git 统计", t => {
  const { dir, projects: [project] } = fixture(t);
  const cwd = project.rootPath;
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  const filename = "code[1].js";
  const file = path.join(cwd, filename);
  fs.writeFileSync(file, "one\n");
  git("add", ".");
  const tools = createWorkspaceToolRegistry({ listProjects: () => [project], dataDir: dir });
  const take = () => tools.sample(project.id);
  const initial = take();
  assert.equal(initial.summary.head, null);
  assert.equal(initial.summary.branch, "main");
  assert.equal(initial.changes.totalAdded, 3);
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "seed");
  git("switch", "--detach", "-q");
  fs.appendFileSync(file, "two\n");
  const next = take();
  assert.equal(next.summary.branch, "HEAD");
  assert.equal(next.summary.head, git("rev-parse", "HEAD"));
  assert.deepEqual(next.changes.changedFiles, [filename]);
  assert.equal(next.changes.totalAdded, 1);
});

test("macOS 统计读取时拒绝刚被替换成符号链接的上级目录", { skip: process.platform !== "darwin" }, t => {
  const { projects: [a, b] } = fixture(t);
  const folder = path.join(a.rootPath, "src");
  fs.mkdirSync(folder);
  const file = path.join(folder, "same.js");
  fs.writeFileSync(file, "inside\n");
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (target, ...args) => {
    if (target === file) {
      fs.renameSync(folder, folder + "-saved");
      fs.symlinkSync(b.rootPath, folder);
    }
    return read(target, ...args);
  });
  assert.throws(() => collectProjectCodeStats(a.rootPath, { strict: true }), { code: "ELOOP" });
});

test("P7.6 同名工程独立缓存，覆盖写、重命名、删除和二进制变化与全量一致", t => {
  const { projects: [a, b] } = fixture(t);
  const cache = createCodeStatsCache();
  const src = path.join(a.rootPath, "same.js");
  const renamed = path.join(a.rootPath, "renamed.py");
  fs.writeFileSync(path.join(a.rootPath, "stay.js"), "stable\n");
  function verify(project, reads, hits) {
    const result = cache.collect(project);
    assert.deepEqual(stable(result), stable(collectProjectCodeStats(project.rootPath)));
    assert.deepEqual([result.cache.readFiles, result.cache.reusedFiles], [reads, hits]);
    return result;
  }
  verify(a, 2, 0);
  verify(b, 1, 0);
  verify(a, 0, 2);
  const originalTime = fs.statSync(src).mtime;
  fs.writeFileSync(src, "abc\n");
  fs.utimesSync(src, originalTime, originalTime);
  assert.equal(verify(a, 1, 1).codeLines, 2);
  fs.renameSync(src, renamed);
  assert.equal(verify(a, 1, 1).languageCount, 2);
  fs.writeFileSync(renamed, Buffer.from([0, 1, 2]));
  assert.equal(verify(a, 1, 1).skippedFiles, 1);
  fs.unlinkSync(renamed);
  verify(a, 0, 1);
  cache.invalidate("b", path.join(b.rootPath, "same.js"));
  verify(b, 1, 0);
  verify(a, 0, 1);
  verify({ ...b, id: "a" }, 1, 0);
});

test("P7.6 校准、淘汰、失败与截断都不能复用错误计数", t => {
  const { projects: [a, b] } = fixture(t);
  let time = 0;
  const cache = createCodeStatsCache({ maxProjects: 1, recalibrateMs: 50, now: () => time });
  const mode = project => cache.collect(project).cache.mode;
  assert.equal(mode(a), "full");
  assert.equal(mode(a), "incremental");
  time += 51;
  assert.equal(mode(a), "full");
  mode(b);
  assert.equal(mode(a), "full");
  assert.equal(cache.collect(a, { maxFiles: 0 }).truncated, true);
  assert.equal(mode(a), "full");
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === path.join(a.rootPath, "same.js")) throw new Error("unreadable");
    return read(file, ...args);
  });
  assert.throws(() => cache.collect(a, { forceFull: true, strict: true }), /unreadable/);
  mock.mock.restore();
  assert.equal(mode(a), "full");
  const tiny = createCodeStatsCache({ maxEntries: 1 });
  tiny.collect(a);
  tiny.collect(b);
  assert.equal(tiny.collect(a).cache.mode, "full");
});

test("P7.6 分支切换与服务重启重新校准，纯统计保持模型休眠", async t => {
  const { dir, projects: [a] } = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: a.rootPath, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "init");
  const dataDir = path.join(dir, "data");
  const create = () => createSecretaryApp({ port: 0, dataDir, dryRunLaunch: true });
  let app = create();
  try {
    const o = app.orchestrator;
    o.registerProject(a);
    const model = new LocalSlmProvider({ dataDir });
    const { context, idleSeconds } = model.metadata().local;
    assert.equal(context, 4096);
    assert.ok(idleSeconds > 0);
    model.dispose();
    const calls = t.mock.method(globalThis, "fetch", () => { throw Error("unexpected model request"); });
    const take = () => o.watchProjectTelemetry("a", { selected: true }).sample;
    assert.equal(take().stats.cache.mode, "full");
    assert.equal(take().stats.cache.reusedFiles, 1);
    git("switch", "-c", "topic");
    const next = take();
    assert.equal(next.summary.branch, "topic");
    assert.equal(next.stats.cache.mode, "full");
    assert.equal(o.getProjectCodeStats("a").cache.reusedFiles, 1);
    assert.equal(o.callWorkspaceTool("workspace.code_stats", { projectId: "a" }).cache.reusedFiles, 1);
    assert.equal(calls.mock.callCount(), 0);
    await app.stop();
    fs.writeFileSync(path.join(a.rootPath, "same.js"), "changed\n");
    app = create();
    const after = app.orchestrator.getProjectCodeStats("a");
    assert.equal(after.cache.mode, "full");
    assert.equal(after.codeLines, 1);
    assert.equal(app.orchestrator.workspaceMemory.read("a").codeLines, 2);
  } finally {
    await app.stop();
  }
});

test("P7.6 防抖保留所有文件失效提示，跨工程分开通知并释放定时器", async t => {
  const { projects } = fixture(t);
  const callbacks = new Map(), invalidated = [], sent = [];
  t.mock.method(fs, "watch", (dir, opts, cb) => {
    callbacks.set(dir, cb);
    return Object.assign(new EventEmitter(), { close: () => callbacks.delete(dir) });
  });
  const live = createWorkspaceTelemetry({
    getProject: id => projects.find(p => p.id === id), debounceMs: 20,
    invalidateStats: (id, file) => invalidated.push([id, file && path.basename(file)]),
    onTelemetry: snap => sent.push(snap.projectId),
  });
  t.after(() => live.dispose());
  for (const p of projects) live.watchProject(p.id);
  const [one, two] = callbacks.values();
  one("change", "one.js");
  one("rename", "two.js");
  two("rename", null);
  assert.deepEqual(invalidated, [["a", "one.js"], ["a", "two.js"], ["b", null]]);
  await sleep(70);
  assert.deepEqual(sent.sort(), ["a", "b"]);
  one("change", "cancelled.js");
  live.dispose();
  await sleep(40);
  assert.equal(sent.length, 2);
  assert.equal(callbacks.size, 0);
});

test("同工程自动采样避开检出，保留硬期限、手动刷新和其他工程的监测", t => {
  const { projects } = fixture(t);
  const sent = [];
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const live = createWorkspaceTelemetry({
    getProject: id => projects.find(p => p.id === id),
    isCheckingOut: id => id === "a",
    onTelemetry: snap => sent.push(snap.projectId),
  });
  t.after(() => live.dispose());
  for (const p of projects) live.watchProject(p.id, { deferSample: true });
  t.mock.timers.tick(350);
  assert.deepEqual(sent, ["b"]);
  assert.equal(live.getProjectTelemetry("a", { refresh: true }).projectId, "a");
  t.mock.timers.tick(200);
  live.watchProject("a", { deferSample: true });
  t.mock.timers.tick(149);
  assert.deepEqual(sent, ["b"]);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, ["b", "a"]);
});

test("P7.6 控制台 JS 总量符合 CI 体积预算", () => {
  const root = fileURLToPath(new URL("../web/console/", import.meta.url));
  const scripts = new Map(fs.readdirSync(root, { recursive: true }).filter(f => /\.[cm]?js$/.test(f))
    .map(f => ["web/console/" + f, fs.readFileSync(path.join(root, f))]));
  const [, bytes, limit] = consoleSizes(scripts).find(([label]) => label === "console JS");
  assert.ok(bytes > 0 && bytes <= limit, "console JS bytes: " + bytes + "/" + limit);
});

test("交互切换分片扫描与完整统计一致，失效、取消和同步读取不会发布半份结果", async t => {
  const { projects: [project] } = fixture(t);
  for (let n = 0; n < 520; n++) fs.writeFileSync(path.join(project.rootPath, n + ".js"), "x\n");
  const cache = createCodeStatsCache();
  const cold = () => collectProjectCodeStats(project.rootPath);
  let turns = 0;
  const first = await cache.prepare(project, {}, async () => { turns++; });
  assert.ok(turns >= 2);
  assert.deepEqual(stable(first), stable(cold()));
  assert.equal((await cache.prepare(project, {}, async () => {})).cache.reusedFiles, 521);
  const file = path.join(project.rootPath, "0.js");
  const stale = await cache.prepare(project, {}, async () => {
    fs.writeFileSync(file, "x\ny\n");
    cache.invalidate(project.id, file);
  });
  assert.equal(stale, null);
  assert.deepEqual(stable(cache.collect(project)), stable(cold()));
  const raced = await cache.prepare(project, {}, async () => cache.collect(project));
  assert.equal(raced, null);
  await assert.rejects(cache.prepare(project, {}, async () => { throw Error("cancelled"); }), /cancelled/);
  assert.deepEqual(stable(cache.collect(project)), stable(cold()));
  assert.equal(await cache.prepare(project, {}, async () => cache.clear()), null);
  assert.equal(cache.collect(project).cache.mode, "full");
});

test("分片统计发布前复核 Git 分支，扫描中切分支后不用上一分支计数", async t => {
  const { dir, projects: [p] } = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: p.rootPath, stdio: "ignore" });
  git("init", "-b", "main");
  for (let n = 0; n < 260; n++) fs.writeFileSync(path.join(p.rootPath, n + ".js"), "x\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "seed");
  const tools = createWorkspaceToolRegistry({ listProjects: () => [p], dataDir: dir });
  t.after(() => tools.dispose());
  let switched = false;
  const read = await tools.prepareSelection(p.id, async () => {
    if (switched) return;
    git("switch", "-c", "changed");
    switched = true;
    fs.writeFileSync(path.join(p.rootPath, "additional.js"), "new\n");
  });
  assert.ok(switched);
  const sample = read(p.id, { selected: true });
  assert.equal(sample.summary.branch, "changed");
  assert.equal(sample.stats.cache.mode, "full");
  assert.equal(sample.stats.totalFiles, 262);
  assert.equal(sample.stats.totalLines, 263);
  assert.equal(tools.memory().read(p.id).totalLines, 263);
});

test("未跟踪文件只跑一次状态扫描，项目计行，任务保留路径和越界检查", t => {
  const { dir, projects: [project] } = fixture(t);
  const root = project.rootPath;
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "seed");
  fs.writeFileSync(path.join(root, "new.js"), "a\r\nb");
  fs.writeFileSync(path.join(root, "raw.bin"), Buffer.from([0, 1]));
  const tools = createWorkspaceToolRegistry({ listProjects: () => [project], dataDir: dir });
  const live = createWorkspaceTelemetry({
    getProject: () => project, sampleWorkspace: tools.sample,
    listProjectTasks: () => ({ tasks: [{ id: "one", status: "running",
      contract: { allowedPaths: ["same.js"], forbiddenPaths: ["new.js"] } }] }),
  });
  t.after(() => { live.dispose(); tools.dispose(); });
  const trace = path.join(dir, "untracked-trace");
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    const snap = live.watchProject(project.id, { selected: true });
    assert.ifError(snap.error);
    const commands = fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(e => e.event === "cmd_name").map(e => e.name);
    assert.equal(commands.filter(c => c === "status").length, 1);
    assert.ok(!commands.includes("diff"));
    assert.equal(snap.workspace.addedLines, 2);
    assert.deepEqual(snap.workspace.fileStats.map(f => [f.path, f.status, f.binary]), [
      ["new.js", "untracked", false], ["raw.bin", "untracked", true],
    ]);
    assert.deepEqual(snap.tasks.one.changedFiles, ["new.js", "raw.bin"]);
    assert.deepEqual(snap.tasks.one.forbiddenHits, ["new.js"]);
    assert.equal(snap.tasks.one.scopeBlocked, true);
    assert.equal(snap.tasks.one.addedLines, 0);
    assert.deepEqual(snap.tasks.one.fileStats, []);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
});

test("首次核验复用在途事件并发布一次，失败、后续修改及其他工程独立重试", t => {
  const { projects } = fixture(t);
  const events = [], watchers = new Map();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  t.mock.method(fs, "watch", (dir, opts, callback) => {
    watchers.set(dir, callback);
    return Object.assign(new EventEmitter(), { close() {} });
  });
  let samples = 0;
  const live = createWorkspaceTelemetry({
    getProject: id => projects.find(p => p.id === id),
    listProjectTasks: () => ({ tasks: [] }),
    sampleWorkspace() {
      samples++;
      return { summary: { isGitRoot: false }, changes: { changedFiles: [], fileStats: [] } };
    },
    onTelemetry: snap => events.push(snap),
  });
  t.after(() => live.dispose());
  for (const p of projects) live.watchProject(p.id, { deferSample: true });
  watchers.get(projects[0].rootPath)("change", "one.js");
  const snap = live.watchProject("a", { selected: true });
  assert.deepEqual(events, [snap]);
  assert.equal(snap.changedHint, "one.js");
  t.mock.timers.tick(351);
  assert.deepEqual(events.map(e => e.projectId), ["a", "b"]);
  assert.equal(samples, 2);
  watchers.get(projects[0].rootPath)("change", "two.js");
  const broken = live.watchProject("a", { selected: true }, () => { throw Error("failed"); });
  assert.ok(broken.error);
  t.mock.timers.tick(351);
  assert.equal(events.length, 3);
  assert.equal(events[2].changedHint, "two.js");
});

test("分片统计保持 UTF-8 空白、空行、末行与 CRLF 的计数口径", async t => {
  const { projects: [project] } = fixture(t);
  const text = "\r\n \t\n\u3000\n\u00a0A\n\n正文\r\n最后一行";
  fs.writeFileSync(path.join(project.rootPath, "same.js"), text);
  const stats = await createCodeStatsCache().prepare(project, {}, async () => {});
  assert.deepEqual([stats.totalLines, stats.blankLines, stats.codeLines], [7, 4, 3]);
});

test("读取慢文件时在 256 项上限前让出事件循环，不改变统计结果", async t => {
  const { projects: [project] } = fixture(t);
  for (let i = 0; i < 48; i++) fs.writeFileSync(path.join(project.rootPath, i + ".js"), "x\n");
  let elapsed = 0, reads = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (path.dirname(file) === project.rootPath) { elapsed++; reads++; }
    return read.call(this, file, ...args);
  });
  t.mock.method(performance, "now", () => elapsed);
  const pauses = [];
  const result = await createCodeStatsCache().prepare(project, {}, async () => pauses.push(reads));
  assert.ok(pauses.length >= 2);
  assert.ok(pauses[0] > 0 && pauses[0] < 48);
  assert.equal(result.totalLines, 50);
});
