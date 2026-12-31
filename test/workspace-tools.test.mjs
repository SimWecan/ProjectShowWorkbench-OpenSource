import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import {
  WORKSPACE_TOOL_NAMES,
  createWorkspaceToolRegistry,
  listWorkspaceTools,
} from "../server/orchestrator/workspace-tools.mjs";

const EXPECTED_TOOLS = [
  "workspace.list",
  "workspace.inspect",
  "workspace.code_stats",
  "workspace.git_changes",
  "workspace.memory_read",
  "workspace.memory_update",
];
const SORTED_TOOLS = [...EXPECTED_TOOLS].sort();

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitProject(t, files = { "src/app.js": "const a = 1;\n" }, prefix = "ps-p72-git-") {
  const dir = tempDir(t, prefix);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "ProjectShow Test"]);
  git(dir, ["config", "user.email", "test@projectshow.local"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
  return dir;
}

function names(tools) {
  return tools.map((tool) => tool.name).sort();
}

test("P7.2 六项受限工具注册在 Agent 调度层，目录不含任意目录/命令入口", (t) => {
  const dataDir = tempDir(t, "ps-p72-agent-data-");
  const repo = tempDir(t, "ps-p72-agent-repo-");
  fs.writeFileSync(path.join(repo, "README.md"), "# Agent tools\n", "utf8");
  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const project = orch.registerProject({ name: "Agent Tools Probe", rootPath: repo });

  assert.deepEqual(WORKSPACE_TOOL_NAMES, EXPECTED_TOOLS);
  assert.deepEqual(names(orch.listWorkspaceTools()), SORTED_TOOLS);
  assert.deepEqual(names(orch.workspaceToolRegistry.list()), SORTED_TOOLS);
  assert.deepEqual(names(orch.secretary.workspaceTools.list()), SORTED_TOOLS);
  assert.equal(typeof orch.callWorkspaceTool, "function");

  for (const tool of orch.listWorkspaceTools()) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(Object.hasOwn(tool.inputSchema.properties || {}, "rootPath"), false);
    assert.equal(Object.hasOwn(tool.inputSchema.properties || {}, "command"), false);
    assert.equal(Object.hasOwn(tool.inputSchema.properties || {}, "cwd"), false);
    assert.equal(typeof tool.description, "string");
    assert.ok(tool.description.length > 8);
  }

  // The public list is a copy; a caller cannot mutate the registered catalog.
  const copy = orch.listWorkspaceTools();
  copy[0].name = "workspace.mutated";
  copy[0].inputSchema.properties = { command: { type: "string" } };
  assert.equal(orch.listWorkspaceTools()[0].name, "workspace.list");
  assert.deepEqual(listWorkspaceTools().map((tool) => tool.name).sort(), SORTED_TOOLS);

  const task = orch.createTask(project.id, { title: "工作区工具上下文" });
  const ctx = orch.getTaskContext(task.id);
  assert.deepEqual(names(ctx.workspaceTools), SORTED_TOOLS);
  assert.equal(ctx.workspaceToolEndpoint, "/api/workspace/tools");
  const prompt = orch.buildTaskDispatchPrompt(task, project, null);
  assert.match(prompt, /workspace\.inspect/);
  assert.match(prompt, /workspace\.memory_update/);

  assert.throws(() => orch.callWorkspaceTool("workspace.unknown", {}), (error) => error.statusCode === 404 && error.code === "WORKSPACE_TOOL_NOT_FOUND");
  assert.throws(() => orch.callWorkspaceTool("workspace.list", { rootPath: repo }), (error) => error.statusCode === 400);
  assert.throws(() => orch.callWorkspaceTool("workspace.inspect", { projectId: project.id, command: "rm -rf /" }), (error) => error.statusCode === 400);
});

test("P7.2 按 projectId 查表并核验真实目录/Git 根，拒绝未知 ID 与越界路径", (t) => {
  const dataDir = tempDir(t, "ps-p72-root-data-");
  const repo = initGitProject(t, {
    "src/app.js": "export const a = 1;\n",
    "src/old.js": "export const old = true;\n",
    "nested/child.js": "export const child = 1;\n",
  });
  const nested = path.join(repo, "nested");
  const nonGit = tempDir(t, "ps-p72-nongit-");
  fs.writeFileSync(path.join(nonGit, "plain.py"), "print('ok')\n", "utf8");
  const outside = tempDir(t, "ps-p72-outside-");
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside workspace\n", "utf8");
  fs.symlinkSync(outside, path.join(repo, "escape"), "dir");

  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const a = orch.registerProject({ name: "Workspace A", rootPath: repo });
  const b = orch.registerProject({ name: "No Git B", rootPath: nonGit });
  const nestedProject = orch.registerProject({ name: "Nested A", rootPath: nested });

  const list = orch.callWorkspaceTool("workspace.list", {});
  assert.equal(list.ok, true);
  assert.equal(list.total, 3);
  const listed = new Map(list.projects.map((project) => [project.projectId, project]));
  assert.equal(listed.get(a.id).isGitRepo, true);
  assert.equal(listed.get(a.id).isGitRoot, true);
  assert.equal(listed.get(a.id).gitRoot, fs.realpathSync(repo));
  assert.equal(listed.get(b.id).available, true);
  assert.equal(listed.get(b.id).isGitRepo, false);
  assert.equal(listed.get(nestedProject.id).isGitRepo, true);
  assert.equal(listed.get(nestedProject.id).isGitRoot, false);

  const inspect = orch.callWorkspaceTool("workspace.inspect", { projectId: a.id });
  assert.equal(inspect.ok, true);
  assert.equal(inspect.rootPath, fs.realpathSync(repo));
  assert.equal(inspect.isGitRepo, true);
  assert.equal(inspect.isGitRoot, true);
  assert.equal(inspect.gitRoot, fs.realpathSync(repo));
  assert.equal(inspect.branch, "main");
  assert.match(inspect.head, /^[0-9a-f]{40}$/);
  assert.equal(inspect.path.kind, "directory");
  assert.equal(inspect.path.exists, true);
  assert.equal(inspect.path.relativePath, ".");
  assert.match(inspect.verification.digest, /^[a-f0-9]{64}$/);
  assert.equal(inspect.summary.digest, inspect.verification.digest);
  assert.ok(inspect.summary.totalFiles >= 2);

  const srcInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: a.id, path: "src" });
  assert.equal(srcInspect.path.kind, "directory");
  assert.equal(srcInspect.path.relativePath, "src");
  assert.ok(srcInspect.path.entries.some((entry) => entry.name === "app.js" && entry.kind === "file"));

  const nestedInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: nestedProject.id });
  assert.equal(nestedInspect.isGitRepo, true);
  assert.equal(nestedInspect.isGitRoot, false);
  assert.equal(nestedInspect.gitRoot, fs.realpathSync(repo));

  const stats = orch.callWorkspaceTool("workspace.code_stats", { projectId: a.id });
  assert.ok(stats.totalFiles >= 2);
  assert.equal(stats.projectId, a.id);
  const scopedStats = orch.callWorkspaceTool("workspace.code_stats", { projectId: a.id, path: "src" });
  assert.equal(scopedStats.scopePath, "src");
  assert.ok(scopedStats.rootPath.endsWith(`${path.sep}src`));

  assert.throws(() => orch.callWorkspaceTool("workspace.git_changes", { projectId: b.id }), (error) => error.statusCode === 409 && error.code === "WORKSPACE_NOT_GIT_REPO");
  assert.throws(() => orch.callWorkspaceTool("workspace.git_changes", { projectId: nestedProject.id }), (error) => error.statusCode === 409 && error.code === "WORKSPACE_NOT_GIT_ROOT");

  for (const tool of ["workspace.inspect", "workspace.code_stats", "workspace.git_changes", "workspace.memory_read"]) {
    assert.throws(() => orch.callWorkspaceTool(tool, { projectId: "prj_missing" }), (error) => error.statusCode === 404, tool);
  }
  assert.throws(() => orch.callWorkspaceTool("workspace.memory_update", { projectId: "prj_missing", verification: { digest: "0".repeat(64) } }), (error) => error.statusCode === 404);

  for (const evilPath of ["../outside", "/etc/passwd", "escape"]) {
    assert.throws(
      () => orch.callWorkspaceTool("workspace.inspect", { projectId: a.id, path: evilPath }),
      (error) => error.statusCode === 403 && error.code === "WORKSPACE_PATH_ESCAPE",
      evilPath,
    );
  }
  assert.throws(() => orch.callWorkspaceTool("workspace.code_stats", { projectId: a.id, path: "../outside" }), (error) => error.statusCode === 403);
  assert.throws(() => orch.callWorkspaceTool("workspace.git_changes", { projectId: a.id, path: "../outside" }), (error) => error.statusCode === 403);
  assert.throws(() => orch.callWorkspaceTool("workspace.git_changes", { projectId: a.id, path: "escape" }), (error) => error.statusCode === 403);
});

test("P7.2 代码统计和 Git 改动只读，路径筛选准确，非 Git 统计仍可用", (t) => {
  const dataDir = tempDir(t, "ps-p72-readonly-data-");
  const repo = initGitProject(t, {
    "src/app.js": "export const a = 1;\nexport const b = 2;\n",
    "src/old.js": "export const old = true;\n",
  });
  const nonGit = tempDir(t, "ps-p72-readonly-nongit-");
  fs.writeFileSync(path.join(nonGit, "hello.py"), "print('hello')\n", "utf8");
  const orch = createOrchestrator({ dataDir });
  t.after(() => orch.dispose());
  const project = orch.registerProject({ name: "Read Only Project", rootPath: repo });
  const plain = orch.registerProject({ name: "Plain Stats Project", rootPath: nonGit });

  fs.writeFileSync(path.join(repo, "src/app.js"), "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
  fs.writeFileSync(path.join(repo, "src/new.js"), "export const created = true;\n", "utf8");
  fs.rmSync(path.join(repo, "src/old.js"));

  const before = git(repo, ["status", "--porcelain=v1", "-z"]);
  const headBefore = git(repo, ["rev-parse", "HEAD"]);

  const changes = orch.callWorkspaceTool("workspace.git_changes", { projectId: project.id });
  assert.equal(changes.ok, true);
  assert.equal(changes.isGitRepo, true);
  assert.equal(changes.isGitRoot, true);
  assert.deepEqual(changes.changedFiles, ["src/app.js", "src/new.js", "src/old.js"]);
  assert.equal(changes.fileStats.length, 3);
  assert.ok(changes.totalAdded >= 3);
  assert.ok(changes.totalDeleted >= 2);

  const srcChanges = orch.callWorkspaceTool("workspace.git_changes", { projectId: project.id, path: "src" });
  assert.deepEqual(srcChanges.changedFiles, ["src/app.js", "src/new.js", "src/old.js"]);
  assert.equal(srcChanges.fileStats.every((file) => file.path.startsWith("src/")), true);
  const exactChanges = orch.callWorkspaceTool("workspace.git_changes", { projectId: project.id, path: "src/new.js" });
  assert.deepEqual(exactChanges.changedFiles, ["src/new.js"]);
  assert.equal(exactChanges.totalAdded, changes.fileStats.find((file) => file.path === "src/new.js").added);

  const stats = orch.callWorkspaceTool("workspace.code_stats", { projectId: project.id });
  assert.ok(stats.totalLines > 0);
  assert.equal(stats.projectId, project.id);
  const scopedStats = orch.callWorkspaceTool("workspace.code_stats", { projectId: project.id, path: "src" });
  assert.equal(scopedStats.scopePath, "src");
  assert.ok(scopedStats.totalLines > 0);

  // Read-only tools must not touch the index, branch, HEAD or workspace files.
  assert.equal(git(repo, ["status", "--porcelain=v1", "-z"]), before);
  assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
  assert.equal(fs.readFileSync(path.join(repo, "src/app.js"), "utf8"), "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n");

  const plainStats = orch.callWorkspaceTool("workspace.code_stats", { projectId: plain.id });
  assert.ok(plainStats.totalFiles >= 1);
  assert.equal(plainStats.totalLines > 0, true);
  assert.throws(() => orch.callWorkspaceTool("workspace.git_changes", { projectId: plain.id }), (error) => error.statusCode === 409);

  assert.throws(() => orch.callWorkspaceTool("workspace.code_stats", { projectId: project.id, path: "src/missing" }), (error) => error.statusCode === 404);
  assert.throws(() => orch.callWorkspaceTool("workspace.code_stats", { projectId: project.id, command: "git status" }), (error) => error.statusCode === 400);
});

test("P7.2 memory_update 仅接受当前已核验摘要，按 projectId 隔离并可重启恢复", (t) => {
  const dataDir = tempDir(t, "ps-p72-memory-data-");
  const repoA = initGitProject(t, { "src/a.js": "export const a = 1;\n" }, "ps-p72-memory-a-");
  const repoB = initGitProject(t, { "src/a.js": "export const a = 1;\n" }, "ps-p72-memory-b-");
  const orch = createOrchestrator({ dataDir });
  let disposed = false;
  t.after(() => { if (!disposed) orch.dispose(); });
  const a = orch.registerProject({ name: "Memory A", rootPath: repoA });
  const b = orch.registerProject({ name: "Memory B", rootPath: repoB });

  // This server has no local model installed: tools still work deterministically.
  assert.equal(orch.callWorkspaceTool("workspace.memory_read", { projectId: a.id }).hasMemory, false);
  const first = orch.callWorkspaceTool("workspace.inspect", { projectId: a.id });

  assert.throws(() => orch.callWorkspaceTool("workspace.memory_update", { projectId: a.id }), (error) => error.statusCode === 400 && error.code === "WORKSPACE_SUMMARY_UNVERIFIED");
  assert.throws(() => orch.callWorkspaceTool("workspace.memory_update", { projectId: a.id, summary: "remember this arbitrary text" }), (error) => error.statusCode === 400);
  assert.throws(() => orch.callWorkspaceTool("workspace.memory_update", { projectId: a.id, summary: { branch: "main", summary: "forged" } }), (error) => error.statusCode === 400);

  fs.writeFileSync(path.join(repoA, "src/a.js"), "export const a = 2;\nexport const b = 3;\n", "utf8");
  assert.throws(
    () => orch.callWorkspaceTool("workspace.memory_update", { projectId: a.id, verification: first.verification }),
    (error) => error.statusCode === 409 && error.code === "WORKSPACE_SUMMARY_STALE",
  );
  assert.equal(orch.callWorkspaceTool("workspace.memory_read", { projectId: a.id }).hasMemory, false);

  const fresh = orch.callWorkspaceTool("workspace.inspect", { projectId: a.id });
  const updated = orch.callWorkspaceTool("workspace.memory_update", { projectId: a.id, verification: fresh.verification });
  assert.equal(updated.ok, true);
  assert.equal(updated.memory.projectId, a.id);
  assert.equal(updated.memory.digest, fresh.summary.digest);
  assert.equal(updated.memory.branch, "main");
  assert.equal(updated.memory.head, fresh.summary.head);
  assert.equal(updated.memory.language, "JavaScript");
  assert.equal(updated.memory.totalLines, fresh.summary.totalLines);
  assert.equal(updated.memory.changedCount, fresh.summary.changedCount);
  assert.match(updated.memory.verifiedAt, /^\d{4}-\d\d-\d\dT/);

  const readA = orch.callWorkspaceTool("workspace.memory_read", { projectId: a.id });
  assert.equal(readA.hasMemory, true);
  assert.equal(readA.memory.digest, fresh.summary.digest);
  assert.equal(orch.callWorkspaceTool("workspace.memory_read", { projectId: b.id }).hasMemory, false);

  // A digest from one project is not valid for another project, even with identical files.
  assert.throws(
    () => orch.callWorkspaceTool("workspace.memory_update", { projectId: b.id, summary: fresh.summary }),
    (error) => error.statusCode === 409 && error.code === "WORKSPACE_SUMMARY_STALE",
  );

  // A failed write must not overwrite the previously valid verified summary.
  fs.writeFileSync(path.join(repoA, "src/a.js"), "export const a = 3;\n", "utf8");
  const oldDigest = updated.memory.digest;
  assert.throws(
    () => orch.callWorkspaceTool("workspace.memory_update", { projectId: a.id, verification: first.verification }),
    (error) => error.statusCode === 409,
  );
  assert.equal(orch.callWorkspaceTool("workspace.memory_read", { projectId: a.id }).memory.digest, oldDigest);

  // The summary returned by inspect is also accepted directly as an already-verified summary.
  const bInspect = orch.callWorkspaceTool("workspace.inspect", { projectId: b.id });
  const bUpdated = orch.callWorkspaceTool("workspace.memory_update", { projectId: b.id, summary: bInspect.summary });
  assert.equal(bUpdated.memory.digest, bInspect.summary.digest);
  assert.equal(orch.callWorkspaceTool("workspace.memory_read", { projectId: b.id }).hasMemory, true);

  // Restart recovery: a new orchestrator instance reads the same per-project memory file.
  orch.dispose();
  disposed = true;
  const restarted = createOrchestrator({ dataDir });
  t.after(() => restarted.dispose());
  const readAfterRestart = restarted.callWorkspaceTool("workspace.memory_read", { projectId: a.id });
  assert.equal(readAfterRestart.hasMemory, true);
  assert.equal(readAfterRestart.memory.digest, oldDigest);
  assert.equal(restarted.callWorkspaceTool("workspace.memory_read", { projectId: b.id }).memory.digest, bInspect.summary.digest);
});

test("P7.2 HTTP 工具入口鉴权、列表、调用与错误状态透传，模型离线也返回结构化结果", async (t) => {
  const dataDir = tempDir(t, "ps-p72-http-data-");
  const repo = initGitProject(t, { "src/app.js": "export const a = 1;\n" }, "ps-p72-http-repo-");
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

  const unauthorized = await fetch(`${base}/api/workspace/tools`);
  assert.equal(unauthorized.status, 401);

  const offlineConfig = await request("GET", "/api/secretary/config");
  assert.equal(offlineConfig.status, 200);
  assert.equal(offlineConfig.body.config.providerKind, "local");
  assert.equal(offlineConfig.body.config.local.installed, false);

  const registered = await request("POST", "/api/projects", { name: "HTTP Tools Project", rootPath: repo });
  assert.equal(registered.status, 201);
  const project = registered.body.project;

  const catalog = await request("GET", "/api/workspace/tools");
  assert.equal(catalog.status, 200);
  assert.deepEqual(names(catalog.body.tools), SORTED_TOOLS);
  const aliasCatalog = await request("GET", "/api/workspace-tools");
  assert.equal(aliasCatalog.status, 200);
  assert.deepEqual(names(aliasCatalog.body.tools), SORTED_TOOLS);

  const listed = await request("POST", "/api/workspace/tools", { name: "workspace.list", args: {} });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.ok, true);
  assert.equal(listed.body.total, 1);

  const inspected = await request("POST", "/api/workspace/tools/workspace.inspect", { projectId: project.id });
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.ok, true);
  assert.equal(inspected.body.isGitRoot, true);
  assert.match(inspected.body.verification.digest, /^[a-f0-9]{64}$/);

  const invoked = await request("POST", "/api/workspace-tools/invoke", { name: "workspace.code_stats", args: { projectId: project.id } });
  assert.equal(invoked.status, 200);
  assert.equal(invoked.body.tool, "workspace.code_stats");

  const memoryUpdated = await request("POST", "/api/workspace-tools/workspace.memory_update", {
    projectId: project.id,
    verification: inspected.body.verification,
  });
  assert.equal(memoryUpdated.status, 200);
  assert.equal(memoryUpdated.body.memory.projectId, project.id);

  const memoryRead = await request("POST", "/api/workspace/tools/workspace.memory_read", { projectId: project.id });
  assert.equal(memoryRead.status, 200);
  assert.equal(memoryRead.body.hasMemory, true);

  const missing = await request("POST", "/api/workspace/tools/workspace.inspect", { projectId: "prj_missing" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "WORKSPACE_UNKNOWN_PROJECT");

  const escaped = await request("POST", "/api/workspace/tools/workspace.inspect", { projectId: project.id, path: "../escape" });
  assert.equal(escaped.status, 403);
  assert.equal(escaped.body.code, "WORKSPACE_PATH_ESCAPE");

  const missingTool = await request("POST", "/api/workspace/tools/workspace.unknown", { projectId: project.id });
  assert.equal(missingTool.status, 404);
  assert.equal(missingTool.body.code, "WORKSPACE_TOOL_NOT_FOUND");
});

test("P7.2 registry 可独立构造并把项目表作为唯一目录来源", (t) => {
  const dataDir = tempDir(t, "ps-p72-registry-data-");
  const repo = tempDir(t, "ps-p72-registry-repo-");
  const projects = [{ id: "prj_registry", name: "Registry only", rootPath: fs.realpathSync(repo) }];
  const registry = createWorkspaceToolRegistry({ listProjects: () => projects, dataDir });
  const list = registry.call("workspace.list", {});
  assert.equal(list.total, 1);
  assert.equal(list.projects[0].projectId, "prj_registry");
  assert.equal(registry.get("workspace.inspect").name, "workspace.inspect");
  assert.equal(registry.invoke("workspace.code_stats", { projectId: "prj_registry" }).tool, "workspace.code_stats");
  assert.throws(() => registry.call("workspace.inspect", { projectId: "prj_absent" }), (error) => error.statusCode === 404);
});
