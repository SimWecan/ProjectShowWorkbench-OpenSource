import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createApp } from "../server/app.mjs";
import { createWorkspace, savedProject, activeKey } from "../web/console/workspace.js";

const projects = ["A", "B"].map(id => ({ id, rootPath: "/" + id, workspaceId: "ws-repo" }));

test("P7.1 同组工程按窗口恢复，悬浮条仅跟随活动工程，失效选择不回退到首项", t => {
  function storage() {
    const values = new Map();
    return { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v) };
  }
  const first = storage(), second = storage();
  globalThis.window = { localStorage: storage(), sessionStorage: first };
  t.after(() => { delete globalThis.window; });
  const scope = createWorkspace();
  assert.equal(scope.select(projects, "").id, "A");
  scope.select(projects, "B");
  window.sessionStorage = second;
  scope.select(projects, "A");
  assert.equal(window.localStorage.getItem(activeKey), "A");
  window.sessionStorage = first;
  assert.equal(createWorkspace().select(projects, savedProject()).id, "B");
  assert.equal(window.localStorage.getItem(activeKey), "B");
  assert.throws(() => scope.select([projects[0]], "B"), /失效/);
  assert.throws(() => scope.select([{ ...projects[1], available: false }], "B"), /失效/);
});

test("P7.1 快速 A→B→A 同时取消请求、丢弃迟到响应及旧 SSE", async () => {
  const pending = [];
  const scope = createWorkspace((method, url, body, signal) =>
    new Promise(resolve => pending.push({ signal, resolve })));
  const [a, b] = projects;
  const sample = (project, time) => ({ projectId: project.id, rootPath: project.rootPath, updatedAt: time });
  scope.begin();
  const first = scope.get("/A");
  scope.begin();
  const second = scope.get("/B");
  scope.begin();
  const third = scope.get("/A");
  assert.deepEqual(pending.map(p => p.signal.aborted), [true, true, false]);
  assert.equal(scope.accept(sample(a, "01"), a, true), false);
  pending[2].resolve(sample(a, "03"));
  assert.equal(scope.accept(await third, a), true);
  pending[0].resolve(sample(a, "01"));
  pending[1].resolve(sample(b, "02"));
  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.equal(scope.accept(sample(b, "04"), a, true), false);
  assert.equal(scope.accept(sample(a, "02"), a, true), false);
  assert.equal(scope.accept({ ...sample(a, "05"), rootPath: b.rootPath }, a, true), false);
  assert.equal(scope.accept(sample(a, "06"), a, true), true);
});

test("P7.1 HTTP 同父目录登记去重，双向切换后统计、遥测、改动及 Diff 隔离，目录失效拒绝读取", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p71-"));
  const app = createApp({ port: 0, dataDir: path.join(tmp, "data"), dryRunLaunch: true });
  const { port, token } = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  async function request(route, body, status = 200) {
    const res = await fetch("http://127.0.0.1:" + port + "/api/projects" + route, {
      method: body ? "POST" : "GET", headers: { "x-ps-token": token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, status, route);
    return res.json();
  }
  const dirs = ["ProjectShow", "Thinking Desktop"].map(n => path.join(tmp, n));
  for (const [i, rootPath] of dirs.entries()) {
    execFileSync("git", ["init", "-q", rootPath]);
    for (let k = 0; k <= i; k++) fs.writeFileSync(path.join(rootPath, k + ".js"), ("// repo" + i + "\n").repeat(i + 1));
    await request("", { id: projects[i].id, rootPath }, 201);
  }
  const [a,b] = (await request("")).projects;
  assert.equal(a.workspaceId, b.workspaceId);
  assert.notEqual(a.id, b.id);
  assert.equal((await request("", { rootPath: dirs[1] })).project.id, b.id);
  for (const [id,n] of [["A",1],["B",2],["A",1]]) {
    const { stats } = await request("/" + id + "/code-stats");
    const { changes } = await request("/" + id + "/changes");
    const { telemetry } = await request("/" + id + "/telemetry");
    assert.deepEqual([stats.projectId, changes.projectId, telemetry.projectId], [id,id,id]);
    assert.equal(stats.totalLines, n*n);
    assert.equal(changes.changedFiles.length, n);
    assert.equal(telemetry.workspace.changedCount, n);
    assert.ok((await request("/" + id + "/diff?path=0.js")).diff.diff.includes("repo" + (n-1)));
  }
  fs.renameSync(dirs[1], dirs[1] + "-moved");
  assert.equal((await request("")).projects.find(p => p.id === "B").available, false);
  await request("", { id: "B", rootPath: dirs[1] + "-moved" }, 409);
  await request("/B/telemetry?refresh=0", undefined, 409);
  fs.symlinkSync(dirs[0], dirs[1], "junction");
  for (const endpoint of ["changes","diff?path=0.js","code-stats","files","file?path=0.js","telemetry"]) {
    await request("/B/" + endpoint, undefined, 409);
  }
  assert.equal((await request("/A/code-stats")).stats.totalLines, 1);
});
