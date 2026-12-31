import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { compareWorkspaceSnapshots, createWorkspaceMemoryStore, WORKSPACE_SNAPSHOT_HISTORY_LIMIT } from "../server/orchestrator/workspace-memory.mjs";

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitProject(root, files = { "src/a.js": "export const a = 1;\n" }) {
  fs.mkdirSync(root, { recursive: true });
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.name", "ProjectShow Test"]);
  git(root, ["config", "user.email", "test@projectshow.local"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "init"]);
  return root;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("P7.3 工程目录实时来自登记表，最近访问只作用于对应 projectId", async (t) => {
  const root = tempDir(t, "ps-p73-directory-");
  const dataDir = tempDir(t, "ps-p73-directory-data-");
  const sharedParent = path.join(root, "shared-parent");
  const alpha = initGitProject(path.join(sharedParent, "alpha"), { "src/a.js": "export const a = 1;\n" });
  const beta = initGitProject(path.join(sharedParent, "beta"), { "src/a.js": "export const a = 1;\nexport const b = 2;\n" });
  const left = initGitProject(path.join(root, "left", "ProjectShow"), { "src/a.js": "export const left = 1;\n" });
  const right = initGitProject(path.join(root, "right", "ProjectShow"), { "src/a.js": "export const right = 1;\nexport const other = 2;\n" });
  const late = initGitProject(path.join(root, "late"), { "src/a.js": "export const late = 1;\n" });

  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const projects = {
    alpha: orch.registerProject({ name: "Alpha", rootPath: alpha }),
    beta: orch.registerProject({ name: "Beta", rootPath: beta }),
    left: orch.registerProject({ name: "ProjectShow", rootPath: left }),
    right: orch.registerProject({ name: "ProjectShow", rootPath: right }),
  };

  const directory = orch.getWorkspaceDirectory();
  assert.equal(directory.ok, true);
  assert.equal(directory.total, 4);
  assert.equal(directory.projects.length, 4);
  const byId = new Map(directory.projects.map((project) => [project.projectId, project]));
  assert.equal(byId.get(projects.alpha.id).rootPath, fs.realpathSync(alpha));
  assert.equal(byId.get(projects.beta.id).rootPath, fs.realpathSync(beta));
  assert.equal(byId.get(projects.left.id).name, "ProjectShow");
  assert.equal(byId.get(projects.right.id).name, "ProjectShow");
  assert.notEqual(byId.get(projects.left.id).projectId, byId.get(projects.right.id).projectId);
  assert.notEqual(byId.get(projects.left.id).rootPath, byId.get(projects.right.id).rootPath);
  assert.equal(byId.get(projects.alpha.id).workspaceId, byId.get(projects.beta.id).workspaceId);
  assert.equal(byId.get(projects.alpha.id).lastAccessedAt, null);
  assert.equal(byId.get(projects.alpha.id).hasSnapshot, false);

  // The directory is derived from the registry at call time, not from memory.
  const lateProject = orch.registerProject({ name: "Late", rootPath: late });
  const updatedDirectory = orch.getWorkspaceDirectory();
  assert.equal(updatedDirectory.total, 5);
  assert.equal(updatedDirectory.projects.some((project) => project.projectId === lateProject.id), true);

  const firstAccess = orch.markWorkspaceAccessed(projects.alpha.id);
  assert.equal(firstAccess.ok, true);
  assert.ok(firstAccess.lastAccessedAt);
  const alphaAccessBeforeBeta = orch.getWorkspaceDirectory().projects.find((project) => project.projectId === projects.alpha.id).lastAccessedAt;
  assert.equal(alphaAccessBeforeBeta, firstAccess.lastAccessedAt);

  await sleep(15);
  const betaAccess = orch.markWorkspaceAccessed(projects.beta.id);
  const afterBeta = orch.getWorkspaceDirectory();
  assert.equal(afterBeta.projects.find((project) => project.projectId === projects.alpha.id).lastAccessedAt, alphaAccessBeforeBeta);
  assert.ok(afterBeta.projects.find((project) => project.projectId === projects.beta.id).lastAccessedAt > alphaAccessBeforeBeta);
  assert.equal(afterBeta.projects.find((project) => project.projectId === projects.left.id).lastAccessedAt, null);
  assert.equal(betaAccess.lastAccessedAt, afterBeta.projects.find((project) => project.projectId === projects.beta.id).lastAccessedAt);

  await sleep(15);
  const inspected = orch.callWorkspaceTool("workspace.inspect", { projectId: projects.alpha.id });
  assert.ok(inspected.lastAccessedAt > alphaAccessBeforeBeta);
  const afterInspect = orch.getWorkspaceDirectory();
  assert.ok(afterInspect.projects.find((project) => project.projectId === projects.alpha.id).lastAccessedAt >= inspected.lastAccessedAt);
  assert.equal(afterInspect.projects.find((project) => project.projectId === projects.beta.id).lastAccessedAt, betaAccess.lastAccessedAt);
});

test("P7.3 快照记录核验字段、历史快照可比较且按 projectId 独立持久化", (t) => {
  const root = tempDir(t, "ps-p73-memory-");
  const dataDir = tempDir(t, "ps-p73-memory-data-");
  const left = initGitProject(path.join(root, "left", "ProjectShow"), {
    "src/a.js": "export const marker = \"P73_SOURCE_MARKER_NEVER_STORE\";\nexport const a = 1;\n",
  });
  const right = initGitProject(path.join(root, "right", "ProjectShow"), {
    "src/a.js": "export const alpha = 1;\nexport const beta = 2;\nexport const gamma = 3;\n",
  });

  const orch = createOrchestrator({ dataDir });
  let disposed = false;
  t.after(() => { if (!disposed) orch.dispose(); });
  const leftProject = orch.registerProject({ name: "ProjectShow", rootPath: left });
  const rightProject = orch.registerProject({ name: "ProjectShow", rootPath: right });

  const firstInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: leftProject.id });
  const first = orch.callWorkspaceTool("workspace.memory_update", {
    projectId: leftProject.id,
    verification: firstInspect.verification,
  });
  assert.equal(first.ok, true);
  assert.equal(first.memory.projectId, leftProject.id);
  assert.equal(first.memory.branch, "main");
  assert.equal(first.memory.head, firstInspect.summary.head);
  assert.equal(first.memory.language, "JavaScript");
  assert.equal(first.memory.totalLines, firstInspect.summary.totalLines);
  assert.equal(first.memory.changedCount, 0);
  assert.equal(first.memory.lastAccessedAt, first.memory.verifiedAt);
  assert.match(first.memory.verifiedAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(first.memory.history, []);

  const persistedText = fs.readFileSync(path.join(dataDir, "workspace-memory.json"), "utf8");
  assert.equal(persistedText.includes("P73_SOURCE_MARKER_NEVER_STORE"), false);
  assert.equal(persistedText.includes("diff --git"), false);

  const directoryAfterLeft = orch.getWorkspaceDirectory();
  assert.equal(directoryAfterLeft.projects.find((project) => project.projectId === leftProject.id).hasSnapshot, true);
  assert.equal(directoryAfterLeft.projects.find((project) => project.projectId === leftProject.id).snapshotVerifiedAt, first.memory.verifiedAt);
  assert.equal(directoryAfterLeft.projects.find((project) => project.projectId === rightProject.id).hasSnapshot, false);
  assert.equal(orch.callWorkspaceTool("workspace.memory_read", { projectId: rightProject.id }).hasMemory, false);

  const leftFile = path.join(left, "src/a.js");
  fs.writeFileSync(leftFile, "export const marker = \"P73_SOURCE_MARKER_NEVER_STORE\";\nexport const a = 1;\nexport const b = 2;\n", "utf8");

  const beforeUpdate = orch.getWorkspaceOverview(leftProject.id);
  assert.equal(beforeUpdate.ok, true);
  assert.equal(beforeUpdate.snapshot.digest, first.memory.digest);
  assert.ok(beforeUpdate.live);
  assert.equal(beforeUpdate.live.head, first.memory.head);
  assert.equal(beforeUpdate.live.changedCount, 1);
  assert.ok(beforeUpdate.live.totalLines > first.memory.totalLines);
  assert.equal(beforeUpdate.comparison.changed, true);
  assert.ok(beforeUpdate.comparison.changedFields.includes("totalLines"));
  assert.ok(beforeUpdate.comparison.changedFields.includes("changedCount"));
  assert.ok(beforeUpdate.comparison.deltas.totalLines > 0);
  assert.equal(beforeUpdate.comparison.deltas.changedCount, 1);
  assert.equal(beforeUpdate.comparison.previousDigest, first.memory.digest);
  assert.equal(beforeUpdate.comparison.previousVerifiedAt, first.memory.verifiedAt);
  assert.equal(beforeUpdate.snapshot.digest, first.memory.digest);
  assert.equal(beforeUpdate.directory.total, 2);

  const secondInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: leftProject.id });
  const second = orch.callWorkspaceTool("workspace.memory_update", {
    projectId: leftProject.id,
    verification: secondInspect.verification,
  });
  assert.equal(second.memory.history.length, 1);
  assert.equal(second.memory.history[0].digest, first.memory.digest);
  assert.equal(second.memory.history[0].verifiedAt, first.memory.verifiedAt);

  const afterUpdate = orch.getWorkspaceOverview(leftProject.id);
  assert.equal(afterUpdate.comparison.changed, false);
  assert.equal(afterUpdate.snapshot.digest, second.memory.digest);
  assert.equal(afterUpdate.snapshot.history.length, 1);
  assert.equal(afterUpdate.previousSnapshot.digest, first.memory.digest);
  assert.equal(afterUpdate.previousComparison.changed, true);
  assert.ok(afterUpdate.previousComparison.changedFields.includes("totalLines"));

  git(left, ["add", "."]);
  git(left, ["commit", "-m", "advance workspace"]);
  const afterCommit = orch.getWorkspaceOverview(leftProject.id);
  assert.equal(afterCommit.comparison.headChanged, true);
  assert.ok(afterCommit.comparison.changedFields.includes("head"));
  assert.equal(afterCommit.comparison.changed, true);

  const rightInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: rightProject.id });
  const rightUpdate = orch.callWorkspaceTool("workspace.memory_update", {
    projectId: rightProject.id,
    verification: rightInspect.verification,
  });
  assert.equal(rightUpdate.memory.projectId, rightProject.id);
  assert.notEqual(rightUpdate.memory.digest, second.memory.digest);
  assert.equal(rightUpdate.memory.totalLines, rightInspect.summary.totalLines);
  assert.equal(compareWorkspaceSnapshots(first.memory, second.memory).changed, true);
  assert.equal(compareWorkspaceSnapshots(null, second.memory), null);

  const beforeRestart = orch.getWorkspaceDirectory();
  assert.equal(beforeRestart.projects.find((project) => project.projectId === leftProject.id).hasSnapshot, true);
  assert.equal(beforeRestart.projects.find((project) => project.projectId === rightProject.id).hasSnapshot, true);

  orch.dispose();
  disposed = true;
  const restarted = createOrchestrator({ dataDir });
  t.after(() => restarted.dispose());
  const afterRestartLeft = restarted.callWorkspaceTool("workspace.memory_read", { projectId: leftProject.id });
  const afterRestartRight = restarted.callWorkspaceTool("workspace.memory_read", { projectId: rightProject.id });
  assert.equal(afterRestartLeft.hasMemory, true);
  assert.equal(afterRestartLeft.memory.digest, second.memory.digest);
  assert.equal(afterRestartLeft.memory.history[0].digest, first.memory.digest);
  assert.equal(afterRestartLeft.memory.verifiedAt, second.memory.verifiedAt);
  assert.equal(afterRestartLeft.memory.lastAccessedAt, second.memory.lastAccessedAt);
  assert.equal(afterRestartRight.memory.digest, rightUpdate.memory.digest);
  assert.equal(afterRestartLeft.memory.digest === afterRestartRight.memory.digest, false);
  assert.equal(restarted.getWorkspaceDirectory().total, 2);
});

test("P7.3 同父目录且同名工程共享 workspaceId 时仍按 projectId 隔离快照", (t) => {
  const root = tempDir(t, "ps-p73-isolation-");
  const dataDir = tempDir(t, "ps-p73-isolation-data-");
  const parent = path.join(root, "same-parent");
  const a = initGitProject(path.join(parent, "a"), { "src/a.js": "export const a = 1;\n" });
  const b = initGitProject(path.join(parent, "b"), { "src/a.js": "export const b = 1;\nexport const c = 2;\nexport const d = 3;\n" });
  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const aProject = orch.registerProject({ name: "ProjectShow", rootPath: a });
  const bProject = orch.registerProject({ name: "ProjectShow", rootPath: b });
  assert.notEqual(aProject.id, bProject.id);
  assert.equal(aProject.name, bProject.name);
  assert.equal(aProject.workspaceId, bProject.workspaceId);

  const aInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: aProject.id });
  const bInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: bProject.id });
  const aStored = orch.callWorkspaceTool("workspace.memory_update", { projectId: aProject.id, verification: aInspect.verification });
  const bStored = orch.callWorkspaceTool("workspace.memory_update", { projectId: bProject.id, verification: bInspect.verification });
  assert.notEqual(aStored.memory.digest, bStored.memory.digest);
  assert.equal(aStored.memory.totalLines, aInspect.summary.totalLines);
  assert.equal(bStored.memory.totalLines, bInspect.summary.totalLines);
  assert.notEqual(aStored.memory.totalLines, bStored.memory.totalLines);

  const aMemory = orch.callWorkspaceTool("workspace.memory_read", { projectId: aProject.id });
  const bMemory = orch.callWorkspaceTool("workspace.memory_read", { projectId: bProject.id });
  assert.equal(aMemory.memory.digest, aStored.memory.digest);
  assert.equal(bMemory.memory.digest, bStored.memory.digest);
  assert.equal(aMemory.memory.rootPath, fs.realpathSync(a));
  assert.equal(bMemory.memory.rootPath, fs.realpathSync(b));

  const directory = orch.getWorkspaceDirectory();
  const aListed = directory.projects.find((entry) => entry.projectId === aProject.id);
  const bListed = directory.projects.find((entry) => entry.projectId === bProject.id);
  assert.equal(aListed.workspaceId, bListed.workspaceId);
  assert.equal(aListed.name, bListed.name);
  assert.equal(aListed.rootPath === bListed.rootPath, false);

  const aOverview = orch.getWorkspaceOverview(aProject.id);
  const bOverview = orch.getWorkspaceOverview(bProject.id);
  assert.equal(aOverview.selection.projectId, aProject.id);
  assert.equal(aOverview.selection.scope, "session");
  assert.equal(aOverview.selection.persisted, false);
  assert.equal(aOverview.snapshot.digest, aStored.memory.digest);
  assert.equal(bOverview.snapshot.digest, bStored.memory.digest);
  assert.equal(aOverview.comparison.changed, false);
  assert.equal(bOverview.comparison.changed, false);

  fs.writeFileSync(path.join(a, "src/a.js"), "export const a = 2;\nexport const extra = 4;\n", "utf8");
  const aChanged = orch.getWorkspaceOverview(aProject.id);
  const bUnchanged = orch.getWorkspaceOverview(bProject.id);
  assert.equal(aChanged.comparison.changed, true);
  assert.equal(bUnchanged.comparison.changed, false);
  assert.equal(aChanged.snapshot.digest, aStored.memory.digest);
  assert.equal(bUnchanged.snapshot.digest, bStored.memory.digest);
  assert.equal(bUnchanged.snapshot.totalLines, bInspect.summary.totalLines);
});

test("P7.3 扫描失败不覆盖有效快照，历史快照仍可读取", (t) => {
  const root = tempDir(t, "ps-p73-failure-");
  const dataDir = tempDir(t, "ps-p73-failure-data-");
  const repo = initGitProject(path.join(root, "open-project"), { "src/a.js": "export const a = 1;\n" });
  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const project = orch.registerProject({ name: "Failure Probe", rootPath: repo });
  const inspect = orch.callWorkspaceTool("workspace.inspect", { projectId: project.id });
  const stored = orch.callWorkspaceTool("workspace.memory_update", {
    projectId: project.id,
    verification: inspect.verification,
  });
  const digest = stored.memory.digest;

  fs.rmSync(repo, { recursive: true, force: true });

  assert.throws(
    () => orch.callWorkspaceTool("workspace.memory_update", { projectId: project.id, verification: inspect.verification }),
    (error) => error.statusCode === 409 && error.code === "WORKSPACE_UNAVAILABLE",
  );

  const memory = orch.callWorkspaceTool("workspace.memory_read", { projectId: project.id });
  assert.equal(memory.hasMemory, true);
  assert.equal(memory.memory.digest, digest);
  assert.equal(memory.live, null);
  assert.equal(memory.liveError.code, "WORKSPACE_UNAVAILABLE");
  assert.equal(memory.comparison, null);

  const overview = orch.getWorkspaceOverview(project.id);
  assert.equal(overview.snapshot.digest, digest);
  assert.equal(overview.live, null);
  assert.equal(overview.liveError.code, "WORKSPACE_UNAVAILABLE");
  assert.equal(overview.comparison, null);
  const listed = orch.getWorkspaceDirectory().projects.find((entry) => entry.projectId === project.id);
  assert.equal(listed.available, false);
  assert.equal(listed.hasSnapshot, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "workspace-memory.json"), "utf8")).projects[project.id].digest, digest);
});

test("P7.3 HTTP 目录、访问、快照与实时比较接口", async (t) => {
  const root = tempDir(t, "ps-p73-http-");
  const dataDir = tempDir(t, "ps-p73-http-data-");
  const repo = initGitProject(path.join(root, "project"), { "src/a.js": "export const a = 1;\n" });
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  t.after(() => app.stop());
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;
  const headers = { "x-ps-token": info.token, "Content-Type": "application/json" };
  async function request(method, route, body) {
    const res = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }

  const registered = await request("POST", "/api/projects", { name: "Overview HTTP", rootPath: repo });
  assert.equal(registered.status, 201);
  const project = registered.body.project;

  const directory = await request("GET", "/api/workspace/directory");
  assert.equal(directory.status, 200);
  assert.equal(directory.body.total, 1);
  const aliasDirectory = await request("GET", "/api/workspaces");
  assert.equal(aliasDirectory.status, 200);
  assert.equal(aliasDirectory.body.total, 1);

  const accessed = await request("POST", `/api/projects/${project.id}/workspace-memory/access`);
  assert.equal(accessed.status, 200);
  assert.ok(accessed.body.lastAccessedAt);
  const accessedAlias = await request("POST", "/api/workspace/access", { projectId: project.id });
  assert.equal(accessedAlias.status, 200);
  assert.ok(accessedAlias.body.lastAccessedAt >= accessed.body.lastAccessedAt);

  const inspected = await request("POST", "/api/workspace/tools/workspace.inspect", { projectId: project.id });
  assert.equal(inspected.status, 200);
  const stored = await request("POST", "/api/workspace/tools/workspace.memory_update", {
    projectId: project.id,
    verification: inspected.body.verification,
  });
  assert.equal(stored.status, 200);

  const overview = await request("GET", `/api/projects/${project.id}/workspace-memory`);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.snapshot.digest, stored.body.memory.digest);
  assert.equal(overview.body.live.digest, stored.body.memory.digest);
  assert.equal(overview.body.comparison.changed, false);
  assert.equal(overview.body.directory.total, 1);

  fs.writeFileSync(path.join(repo, "src/a.js"), "export const a = 2;\n", "utf8");
  const changed = await request("GET", `/api/workspace/overview?projectId=${encodeURIComponent(project.id)}`);
  assert.equal(changed.status, 200);
  assert.equal(changed.body.comparison.changed, true);
  assert.ok(changed.body.comparison.changedFields.includes("changedCount"));
  const alias = await request("GET", `/api/workspace/memory?projectId=${encodeURIComponent(project.id)}`);
  assert.equal(alias.status, 200);
  assert.equal(alias.body.comparison.changed, true);

  const conflict = await request("GET", `/api/workspace/overview?projectId=${project.id}&selectedProjectId=other`);
  assert.equal(conflict.status, 400);
  assert.equal((await request("POST", "/api/workspace/access", {})).status, 400);
  assert.equal((await request("POST", "/api/workspace/access", { projectId: "missing" })).status, 404);
  const missing = await request("GET", "/api/workspace/overview?projectId=prj_missing");
  assert.equal(missing.status, 404);
  const missingError = await request("GET", "/api/workspace/overview");
  assert.equal(missingError.status, 400);
});

test("P7.3 Git 索引损坏不能将改动误记为零，已核验历史仍可用", (t) => {
  const repo = initGitProject(tempDir(t, "ps-p73-index-"));
  const dataDir = tempDir(t, "ps-p73-index-data-");
  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const { id: projectId } = orch.registerProject({ rootPath: repo });
  const call = (name, args = {}) => orch.callWorkspaceTool("workspace." + name, { projectId, ...args });
  const { verification } = call("inspect");
  call("memory_update", { verification });
  const before = fs.readFileSync(orch.workspaceMemory.filePath, "utf8");
  fs.writeFileSync(path.join(repo, ".git", "index"), "invalid index");
  for (const result of [call("memory_read"), orch.getWorkspaceOverview(projectId)]) {
    assert.equal(result.live, null);
    assert.equal(result.liveError.code, "WORKSPACE_GIT_CHANGES_FAILED");
    assert.equal(result.snapshot.digest, verification.digest);
    assert.equal(result.comparison, null);
  }
  for (const tool of ["inspect", "memory_update"]) {
    assert.throws(() => call(tool, tool === "inspect" ? {} : { verification }), { code: "WORKSPACE_GIT_CHANGES_FAILED" });
  }
  assert.equal(fs.readFileSync(orch.workspaceMemory.filePath, "utf8"), before);
});

test("P7.3 旧版记忆升级、重复核验、历史容量与跨工程比较保护", (t) => {
  const dataDir = tempDir(t, "ps-p73-migrate-");
  const store = createWorkspaceMemoryStore({ dataDir });
  const projectId = "a";
  const sample = i => ({ projectId, digest: i.toString(16).padStart(64, "0"), totalBytes: i });
  const v1 = { ...sample(0), verifiedAt: "2026-01-01T00:00:00.000Z" };
  fs.writeFileSync(store.filePath, JSON.stringify({ version: 1, projects: { a: v1 } }));
  assert.equal(store.readAccess(projectId), v1.verifiedAt);
  assert.equal(store.read(projectId).lastAccessedAt, v1.verifiedAt);
  store.touch("b");
  assert.equal(store.read("b"), null);
  assert.ok(createWorkspaceMemoryStore({ dataDir }).readAccess("b"));
  assert.equal(store.read(projectId).verifiedAt, v1.verifiedAt);
  assert.equal(store.writeVerified(projectId, sample(0)).history.length, 0);
  const updated = store.writeVerified(projectId, sample(1));
  assert.equal(updated.history[0].digest, v1.digest);
  assert.equal(compareWorkspaceSnapshots(v1, updated).changed, true);
  assert.equal(compareWorkspaceSnapshots(v1, { ...updated, projectId: "b" }), null);
  for (let i = 2; i <= WORKSPACE_SNAPSHOT_HISTORY_LIMIT + 2; i++) store.writeVerified(projectId, sample(i));
  const { history } = store.read(projectId);
  assert.equal(history.length, WORKSPACE_SNAPSHOT_HISTORY_LIMIT);
  assert.equal(history.at(-1).digest, sample(2).digest);
  assert.ok(history.every(item => !item.history && !item.lastAccessedAt));
});

test("P7.3 损坏、未知版本或工程 ID 错配的存储不能被访问记录覆盖", (t) => {
  const store = createWorkspaceMemoryStore({ dataDir: tempDir(t, "ps-p73-invalid-") });
  const summary = { projectId: "a", digest: "a".repeat(64) };
  for (const raw of ["{", '{"version":99,"projects":{}}', JSON.stringify({ version: 2, projects: { b: summary } })]) {
    fs.writeFileSync(store.filePath, raw);
    assert.throws(() => store.touch("a"), { code: "WORKSPACE_MEMORY_INVALID" });
    assert.throws(() => store.writeVerified("a", summary), { code: "WORKSPACE_MEMORY_INVALID" });
    assert.equal(fs.readFileSync(store.filePath, "utf8"), raw);
  }
});

test("P7.3 默认布局下核验自身工程时，运行记忆不能让摘要立即过期", (t) => {
  const repo = initGitProject(tempDir(t, "ps-p73-self-"), {
    ".gitignore": "/data/\n",
    "src/main.js": "export const app = true;\n",
    "src/data/fixture.json": "{}\n",
  });
  const orch = createOrchestrator({ dataDir: path.join(repo, "data") });
  t.after(() => orch.dispose());
  const { id: projectId } = orch.registerProject({ rootPath: repo });
  const { verification, summary } = orch.callWorkspaceTool("workspace.inspect", { projectId });
  const { memory } = orch.callWorkspaceTool("workspace.memory_update", { projectId, verification });
  assert.equal(memory.digest, summary.digest);
  assert.equal(memory.totalFiles, 2);
  assert.equal(orch.getProjectCodeStats(projectId).totalFiles, 2);
  assert.equal(orch.callWorkspaceTool("workspace.code_stats", { projectId }).totalFiles, 2);
  const overview = orch.getWorkspaceOverview(projectId);
  assert.equal(overview.live.digest, memory.digest);
  assert.equal(overview.comparison.changed, false);
});

test("P7.3 非 Git 工程只保存摘要，访问不刷新核验时间，敏感文件名脱敏", (t) => {
  const rootPath = tempDir(t, "ps-p73-plain-");
  const dataDir = tempDir(t, "ps-p73-plain-data-");
  fs.writeFileSync(path.join(rootPath, "app.py"), "print('SOURCE_NEVER_IN_MEMORY')\n");
  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const { id: projectId } = orch.registerProject({ rootPath, name: "Registry Name Only" });
  const { verification } = orch.callWorkspaceTool("workspace.inspect", { projectId });
  const { memory } = orch.callWorkspaceTool("workspace.memory_update", { projectId, verification });
  assert.equal(memory.language, "Python");
  assert.equal(memory.head, null);
  assert.equal(memory.branch, null);
  assert.equal(memory.changedCount, 0);
  const { lastAccessedAt } = orch.markWorkspaceAccessed(projectId);
  const { projects } = orch.callWorkspaceTool("workspace.list", {});
  assert.equal(projects[0].name, "Registry Name Only");
  assert.equal(projects[0].lastAccessedAt, lastAccessedAt);
  assert.equal(projects[0].snapshotVerifiedAt, memory.verifiedAt);
  assert.equal(orch.getWorkspaceOverview(projectId).comparison.changed, false);

  const marker = "sk-" + "z".repeat(22);
  const store = orch.workspaceMemory;
  store.writeVerified(projectId, {
    ...memory, digest: "f".repeat(64), changedFiles: [marker],
    rawDiff: "DIFF_NEVER_IN_MEMORY", source: "SOURCE_NEVER_IN_MEMORY",
  });
  const raw = fs.readFileSync(store.filePath, "utf8");
  assert.equal(raw.includes(marker), false);
  assert.doesNotMatch(raw, /Registry Name Only|NEVER_IN_MEMORY/);
  assert.deepEqual(store.read(projectId).changedFiles, ["[REDACTED]"]);
  assert.equal(fs.statSync(store.filePath).mode & 0o777, 0o600);
});

test("P7.3 读取单个源文件失败时拒绝部分统计，恢复后仍可比较", (t) => {
  const rootPath = tempDir(t, "ps-p73-read-error-");
  const file = path.join(fs.realpathSync(rootPath), "unreadable.js");
  fs.writeFileSync(file, "const a = 1;\n");
  fs.writeFileSync(path.join(rootPath, "ok.js"), "const b = 2;\n");
  const orch = createOrchestrator({ dataDir: tempDir(t, "ps-p73-read-error-data-") });
  t.after(() => orch.dispose());
  const { id: projectId } = orch.registerProject({ rootPath });
  const { verification } = orch.callWorkspaceTool("workspace.inspect", { projectId });
  const update = () => orch.callWorkspaceTool("workspace.memory_update", { projectId, verification });
  const { memory } = update();
  const read = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", function (target, ...args) {
    if (target === file) throw Object.assign(new Error("read failed"), { code: "EACCES" });
    return read(target, ...args);
  });
  const result = orch.getWorkspaceOverview(projectId);
  assert.equal(result.live, null);
  assert.equal(result.liveError.code, "WORKSPACE_CODE_STATS_FAILED");
  assert.equal(result.snapshot.totalFiles, 2);
  assert.throws(update, { code: "WORKSPACE_CODE_STATS_FAILED" });
  mock.mock.restore();
  const recovered = orch.getWorkspaceOverview(projectId);
  assert.deepEqual(recovered.snapshot, memory);
  assert.equal(recovered.comparison.changed, false);
  assert.ok(recovered.comparison.currentVerifiedAt);
});
