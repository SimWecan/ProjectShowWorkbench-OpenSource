import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.mjs";
import { createTaskRecoveryController } from "../web/console/worker-board.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeRepo(parent, name = "repo") {
  const repoDir = path.join(parent, name);
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "base.mjs"), "export const base = true;\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Recovery Test"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "recovery@projectshow.local"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

async function apiFetch(baseUrl, token, method, pathname, body = null) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== null) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

async function setupApp(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-failed-recovery-"));
  const repoDir = makeRepo(tempRoot);
  const otherRepo = makeRepo(tempRoot, "other-repo");
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir: path.join(tempRoot, "data"), dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  t.after(async () => {
    await app.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const projectResponse = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
    name: "Recovery Project", rootPath: repoDir, defaultBranch: "main",
  });
  const otherProjectResponse = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
    name: "Other Project", rootPath: otherRepo, defaultBranch: "main",
  });
  assert.equal(projectResponse.status, 201);
  assert.equal(otherProjectResponse.status, 201);
  return {
    app, tempRoot, repoDir, baseUrl, token: info.token,
    projectId: projectResponse.data.project.id,
    otherProjectId: otherProjectResponse.data.project.id,
  };
}

async function createFailedTask(fixture, title) {
  const { baseUrl, token, projectId } = fixture;
  const created = await apiFetch(baseUrl, token, "POST", `/api/projects/${projectId}/tasks`, {
    title,
    status: "ready",
    contract: { goal: "核验失败任务回收", allowedPaths: ["src/**"] },
  });
  assert.equal(created.status, 201);
  const taskId = created.data.task.id;
  const dispatched = await apiFetch(baseUrl, token, "POST", `/api/tasks/${taskId}/dispatch`, {
    clientId: "RecoveryBot",
  });
  assert.equal(dispatched.status, 200);
  const failed = await apiFetch(baseUrl, token, "POST", `/api/tasks/${taskId}/transition`, {
    nextStatus: "failed", runId: dispatched.data.run.id,
  });
  assert.equal(failed.status, 200);
  assert.equal(failed.data.task.status, "failed");
  return { taskId, run: dispatched.data.run };
}

async function getTask(fixture, taskId) {
  const response = await apiFetch(fixture.baseUrl, fixture.token, "GET", `/api/projects/${fixture.projectId}/tasks`);
  assert.equal(response.status, 200);
  return response.data.tasks.find(task => task.id === taskId);
}

async function waitForPrecheck(fixture, taskId) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const response = await apiFetch(fixture.baseUrl, fixture.token, "GET", `/api/tasks/${taskId}/precheck`);
    if (["passed", "failed"].includes(response.data.precheck?.status)) return response.data.precheck;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail("回收后的后台预检未及时完成");
}

test("失败任务回收：鉴权、工程/run 隔离、无改动保持失败、有产出送审并预检且保留文件", async (t) => {
  const fixture = await setupApp(t);
  const { baseUrl, token, projectId, otherProjectId } = fixture;
  const { taskId, run } = await createFailedTask(fixture, "有真实产出的失败任务");
  const recoverPath = `/api/tasks/${taskId}/recover`;

  assert.equal((await apiFetch(baseUrl, null, "POST", recoverPath)).status, 401);
  assert.equal((await apiFetch(baseUrl, token, "POST", recoverPath, { runId: run.id })).status, 400);
  assert.equal((await apiFetch(baseUrl, token, "POST", recoverPath, { projectId })).status, 400);

  const crossProject = await apiFetch(baseUrl, token, "POST", recoverPath, { projectId: otherProjectId, runId: run.id });
  assert.equal(crossProject.status, 409);
  assert.match(crossProject.data.error, /跨工程/);
  const staleRun = await apiFetch(baseUrl, token, "POST", recoverPath, { projectId, runId: "run_stale" });
  assert.equal(staleRun.status, 409);
  assert.match(staleRun.data.error, /执行轮次已变化/);
  assert.equal((await getTask(fixture, taskId)).status, "failed");

  const readyTask = await apiFetch(baseUrl, token, "POST", `/api/projects/${projectId}/tasks`, {
    title: "非失败状态不可回收", status: "ready",
  });
  const wrongStatus = await apiFetch(baseUrl, token, "POST", `/api/tasks/${readyTask.data.task.id}/recover`, {
    projectId, runId: "run_none",
  });
  assert.equal(wrongStatus.status, 409);
  assert.equal((await getTask(fixture, readyTask.data.task.id)).status, "ready");

  const empty = await apiFetch(baseUrl, token, "POST", recoverPath, { projectId, runId: run.id });
  assert.equal(empty.status, 200);
  assert.equal(empty.data.ok, true);
  assert.equal(empty.data.recovered, false);
  assert.equal(empty.data.reason, "no_worktree_changes");
  assert.match(empty.data.message, /未发现.*改动.*仍保持失败/);
  assert.equal(empty.data.task.status, "failed");
  assert.equal(empty.data.precheck, null);
  assert.deepEqual(empty.data.scope.changedFiles, []);

  const outputPath = path.join(run.worktreePath, "src", "recovered.mjs");
  const outputText = "export const recovered = 'keep-me';\n";
  fs.writeFileSync(outputPath, outputText);
  execFileSync("git", ["add", "src/recovered.mjs"], { cwd: run.worktreePath });
  execFileSync("git", ["commit", "-qm", "deliver change"], { cwd: run.worktreePath });
  const recovered = await apiFetch(baseUrl, token, "POST", recoverPath, {
    projectId, runId: run.id,
    worktreePath: "/must/not/be/accepted", nextStatus: "done",
  });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.recovered, true);
  assert.equal(recovered.data.task.status, "pending_review");
  assert.equal(recovered.data.requiresManualReview, true);
  assert.deepEqual(recovered.data.scope.changedFiles, ["src/recovered.mjs"]);
  assert.equal(recovered.data.task.recovered.runId, run.id);
  assert.equal(recovered.data.task.recovered.requiresManualReview, true);
  assert.equal(Object.hasOwn(recovered.data.task.recovered, "worktreePath"), false);
  assert.ok(recovered.data.precheck);
  assert.equal(recovered.data.precheck.taskId, taskId);

  const precheck = await waitForPrecheck(fixture, taskId);
  assert.equal(precheck.status, "passed");
  assert.equal(precheck.checks.scope.status, "passed");
  assert.equal(fs.readFileSync(outputPath, "utf8"), outputText, "回收不得删除或改写工作区产出");

  const persisted = JSON.parse(fs.readFileSync(path.join(fixture.tempRoot, "data", "snapshot.json"), "utf8"));
  const persistedTask = persisted.tasks.find(task => task.id === taskId);
  assert.equal(persistedTask.status, "pending_review");
  assert.equal(persistedTask.recovered.changedCount, 1);
  const events = fs.readFileSync(path.join(fixture.tempRoot, "data", "events.ndjson"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  assert.ok(events.some(event => event.type === "task.recovery_checked" && event.taskId === taskId && event.recovered === false));
  const recoveredEvent = events.find(event => event.type === "task.recovered" && event.taskId === taskId);
  assert.ok(recoveredEvent);
  assert.equal(recoveredEvent.to, "pending_review");
  assert.equal(Object.hasOwn(recoveredEvent, "worktreePath"), false);

  assert.equal((await apiFetch(baseUrl, token, "POST", recoverPath, { projectId, runId: run.id })).status, 409);
  assert.equal((await getTask(fixture, taskId)).status, "pending_review", "回收不等于审批完成");
});

test("检查失败任务遇到未提交改动时恢复监控，不送审或重发任务", async t => {
  const f = await setupApp(t);
  const { taskId, run } = await createFailedTask(f, "仍在写入中");
  fs.writeFileSync(path.join(run.worktreePath, "src/wip.mjs"), "working");
  const { data } = await apiFetch(f.baseUrl, f.token, "POST", "/api/tasks/" + taskId + "/recover",
    { projectId: f.projectId, runId: run.id });
  assert.equal(data.recovered, false);
  assert.equal(data.monitoring, true);
  assert.equal(data.task.status, "running");
  assert.equal(data.task.activeRunId, run.id);
  assert.equal(data.task.runs.length, 1);
  assert.ok(!data.task.supervision.requestId && !data.precheck);
});

test("失败任务回收：Worktree 缺失或不再是 Git 工作区时明确报错且不迁移状态", async (t) => {
  const fixture = await setupApp(t);
  const missing = await createFailedTask(fixture, "Worktree 已删除");
  fs.rmSync(missing.run.worktreePath, { recursive: true, force: true });
  const missingResult = await apiFetch(fixture.baseUrl, fixture.token, "POST", `/api/tasks/${missing.taskId}/recover`, {
    projectId: fixture.projectId, runId: missing.run.id,
  });
  assert.equal(missingResult.status, 409);
  assert.match(missingResult.data.error, /Worktree 目录不存在/);
  assert.equal((await getTask(fixture, missing.taskId)).status, "failed");

  const nonGit = await createFailedTask(fixture, "Worktree Git 元数据失效");
  fs.renameSync(path.join(nonGit.run.worktreePath, ".git"), path.join(nonGit.run.worktreePath, ".git-disabled"));
  const nonGitResult = await apiFetch(fixture.baseUrl, fixture.token, "POST", `/api/tasks/${nonGit.taskId}/recover`, {
    projectId: fixture.projectId, runId: nonGit.run.id,
  });
  assert.equal(nonGitResult.status, 409);
  assert.match(nonGitResult.data.error, /有效 Git 工作区/);
  assert.equal((await getTask(fixture, nonGit.taskId)).status, "failed");
});

test("失败卡片回收控制器：防重复点击，拦截跨工程、旧 run、旧请求与状态变化后的迟到响应", () => {
  const task = {
    id: "task_failed", projectId: "project_a", title: "失败卡片", status: "failed",
    activeRunId: "run_01", runs: [{ id: "run_01" }],
  };
  const state = { currentProjectId: "project_a", tasks: [task] };
  let renders = 0;
  const controller = createTaskRecoveryController({ getState: () => state, onChange: () => { renders += 1; } });

  const first = controller.begin(task.id);
  assert.ok(first);
  assert.equal(first.runId, "run_01");
  assert.equal(controller.get(task.id).pending, true);
  assert.equal(controller.begin(task.id), null, "在途期间重复点击不得创建第二个请求");

  state.currentProjectId = "project_b";
  assert.equal(controller.finish(task.id, first.requestId, { recovered: false }), null);
  assert.equal(controller.get(task.id).pending, true, "跨工程迟到响应不得结束当前卡片状态");
  controller.clear();

  state.currentProjectId = "project_a";
  const staleRunRequest = controller.begin(task.id);
  task.activeRunId = "run_02";
  task.runs.push({ id: "run_02" });
  assert.equal(controller.finish(task.id, staleRunRequest.requestId, { recovered: true }), null);
  controller.clear();

  const empty = controller.begin(task.id);
  const emptyResult = controller.finish(task.id, empty.requestId, {
    recovered: false, message: "未发现 Worktree 改动，任务仍保持失败。",
  });
  assert.equal(emptyResult.recovered, false);
  assert.equal(controller.get(task.id).pending, false);
  assert.equal(controller.get(task.id).feedback.recovered, false);
  assert.match(controller.get(task.id).feedback.message, /仍保持失败/);

  const current = controller.begin(task.id);
  assert.ok(current.requestId > empty.requestId);
  assert.equal(controller.finish(task.id, empty.requestId, { recovered: true }), null, "旧请求序号必须失效");
  task.status = "ready";
  assert.equal(controller.finish(task.id, current.requestId, { recovered: true }), null, "撤回等状态变化后不得展示旧结果");
  controller.clear();

  task.status = "failed";
  const failedRequest = controller.begin(task.id);
  const failedResult = controller.finish(task.id, failedRequest.requestId, { error: "目录失效" });
  assert.match(failedResult.message, /检查失败：目录失效/);
  assert.equal(controller.get(task.id).feedback.error, true);

  task.status = "pending_review";
  assert.equal(controller.begin(task.id), null, "非失败卡片不得发起回收");
  assert.ok(renders >= 6);
});

test("失败卡片、主控制台和真实 REST 路由已接线，并明确保留人工验收门禁", () => {
  const board = fs.readFileSync(path.join(ROOT, "web", "console", "worker-board.js"), "utf8");
  const main = fs.readFileSync(path.join(ROOT, "web", "console", "main.js"), "utf8");
  const api = fs.readFileSync(path.join(ROOT, "server", "routes", "api.mjs"), "utf8");
  assert.match(board, /data-action="recover-task"/);
  assert.match(board, /检查中…/);
  assert.match(board, /data-recovery-feedback/);
  assert.match(board, /仍需人工验收/);
  assert.match(main, /onRecoverTask: recoverFailedTaskFromWorkbench/);
  assert.match(main, /projectId: request\.projectId/);
  assert.match(main, /runId: request\.runId/);
  assert.match(api, /router\.post\("\/api\/tasks\/:id\/recover"/);
});
