import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createApp } from "../server/app.mjs";
import { createWorkspace } from "../web/console/workspace.js";

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ps-live-"));
  const app = createApp({ port: 0, dataDir: path.join(base, "runtime"), dryRunLaunch: true });
  t.after(async () => {
    await app.stop();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const root = path.join(base, "a");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  git("init", "-b", "main");
  write("src/代码.js", "old\n");
  write("removed.js", "delete\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "init");
  const o = app.orchestrator;
  o.registerProject({ id: "a", name: "Twin", rootPath: root });
  const other = path.join(base, "b");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "plain.py"), "pass\n");
  o.registerProject({ id: "b", name: "Twin", rootPath: other });
  return { app, o, root, write, git };
}

test("P7.4 同名工程切换及 Git 暂存、未暂存、删除和新增共用一次核验", t => {
  const { o, root, write, git } = fixture(t);
  write("src/代码.js", "staged\n");
  git("add", ".");
  write("src/代码.js", "final\nextra\n");
  write("new.js", "one\ntwo\n");
  fs.unlinkSync(path.join(root, "removed.js"));
  const a = o.watchProjectTelemetry("a", { selected: true });
  assert.ifError(a.error);
  const { stats, changes, summary } = a.sample;
  assert.equal(summary.digest, o.workspaceMemory.read("a").digest);
  assert.equal(stats.totalLines, 4);
  assert.equal(stats.capturedAt, changes.capturedAt);
  assert.equal(changes.projectId, stats.projectId);
  assert.equal(a.workspace.changedCount, 3);
  assert.deepEqual(a.workspace.changedFiles, changes.changedFiles);
  assert.deepEqual([a.workspace.addedLines, a.workspace.deletedLines], [4, 2]);
  assert.deepEqual(changes.fileStats.map(f => [f.path, f.status, f.staged, f.unstaged]), [
    ["new.js", "untracked", false, false], ["removed.js", "deleted", false, true], ["src/代码.js", "modified", true, true],
  ]);
  assert.match(o.getProjectFileDiff("a", "src/代码.js").diff, /\+final/);
  const b = o.watchProjectTelemetry("b", { selected: true });
  assert.equal(b.sample.stats.totalLines, 1);
  assert.equal(b.sample.changes.isGitRepo, false);
  assert.equal(b.workspace.isGit, false);
  assert.equal(b.sample.summary.branch, null);
  assert.throws(() => o.getProjectFileDiff("b", "new.js"));
  o.registerProject({ id: "child", rootPath: path.join(root, "src") });
  assert.equal(o.getProjectChanges("child").isGitRepo, false);
  assert.throws(() => o.getProjectFileDiff("child", "代码.js"));
  const cached = o.getProjectTelemetry("a", { refresh: false });
  assert.deepEqual(cached, a);
  write(".git/index", "bad index");
  const failed = o.watchProjectTelemetry("a", { selected: true });
  assert.match(failed.error, /Git/);
  assert.equal(failed.workspace, null);
  assert.equal(failed.sample, undefined);
  assert.equal(o.workspaceMemory.read("a").digest, summary.digest);
});

test("P7.4 切换序号与采样时间独立校验，旧窗口事件不污染已打开弹窗", () => {
  const workspace = createWorkspace();
  const p = { id: "a", rootPath: "/a" };
  workspace.begin();
  const old = workspace.switchSeq;
  workspace.begin();
  workspace.begin();
  const sample = { projectId: "a", rootPath: "/a", updatedAt: "01" };
  assert.equal(workspace.accept(sample, p, false, old), false);
  assert.ok(workspace.accept(sample, p, false, workspace.switchSeq));
  const calls = [];
  const dialog = new EventTarget();
  workspace.observe(dialog, data => calls.push(data.updatedAt));
  assert.equal(workspace.accept(sample, p, true), false);
  const newer = { ...sample, updatedAt: "02" };
  const mixed = { stats: sample, changes: { projectId: "b" } };
  assert.equal(workspace.accept({ ...newer, sample: mixed }, p, true), false);
  assert.ok(workspace.accept(newer, p, true));
  dialog.dispatchEvent(new Event("close"));
  assert.ok(workspace.accept({ ...sample, updatedAt: "03" }, p, true));
  assert.deepEqual(calls, ["01", "02"]);
});

test("P7.4 HTTP 切换回显序号，深层目录修改经 SSE 推送与缓存完全一致的快照", async t => {
  const { app, write } = fixture(t);
  const { port, token } = await app.start();
  const url = "http://127.0.0.1:" + port;
  const headers = { "x-ps-token": token, "Content-Type": "application/json" };
  const endpoint = url + "/api/projects/a/telemetry";
  const watch = switchSeq => fetch(endpoint + "/watch", { method: "POST", headers, body: JSON.stringify({ switchSeq }) });
  assert.equal((await watch(-1)).status, 400);
  const { telemetry, switchSeq } = await (await watch(7)).json();
  assert.equal(switchSeq, 7);
  assert.equal(telemetry.sample.stats.totalLines, 2);
  const signal = AbortSignal.timeout(10000);
  const stream = await fetch(url + "/stream", { headers, signal });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    write("src/代码.js", "updated\nmore\n");
    let pending = "";
    for (;;) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      const frames = (pending + value).split("\n\n");
      pending = frames.pop();
      for (const frame of frames) {
        if (!frame.startsWith("event: workspace.telemetry\n")) continue;
        const snap = JSON.parse(frame.split("data: ")[1]);
        assert.equal(snap.projectId, "a");
        assert.ok(snap.updatedAt > telemetry.updatedAt);
        assert.equal(snap.sample.stats.totalLines, 3);
        assert.equal(snap.workspace.changedCount, 1);
        assert.equal(snap.sample.changes.fileStats[0].path, "src/代码.js");
        const cached = await (await fetch(endpoint + "?refresh=0", { headers })).json();
        assert.deepEqual(cached.telemetry, snap);
        return;
      }
    }
  } finally {
    await reader.cancel();
  }
});
