import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { createApp } from "../server/app.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { TOOLS, handleToolCall } from "../mcp-tools/mcp-server.mjs";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=DirectTrustTest", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8" }
  ).trim();
}

function createTestRepo(t, { testScript = 'node -e "process.exit(0)"' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-direct-trust-"));
  const root = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "dt-demo", version: "1.0.0", scripts: { test: testScript } }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(root, "a.txt"), "base-a\n", "utf8");
  fs.writeFileSync(path.join(root, "b.txt"), "base-b\n", "utf8");
  fs.writeFileSync(path.join(root, "c.txt"), "base-c\n", "utf8");
  git(root, "init", "-qb", "main");
  git(root, "config", "user.name", "ProjectShow Test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "add", ".");
  git(root, "commit", "-qm", "init");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, root, dataDir };
}

async function waitUntil(pred, timeoutMs = 15000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await delay(stepMs);
  }
  return false;
}

async function apiReq(base, token, method, route, body) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test("直接信任模式持续生效（非仅一次）：连续两项任务各自测试通过后均自动合并主分支并标为完成，重启仍保持策略", async (t) => {
  const { root, dataDir } = createTestRepo(t);
  let app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  let info = await app.start();
  t.after(async () => { await app.stop().catch(() => {}); });

  const o = app.orchestrator;
  const proj = o.registerProject({ id: "p_dt", name: "DirectTrustRepo", rootPath: root });

  // 默认 require_approval 模式下，派工提示词禁止合并
  const t1 = o.createTask(proj.id, {
    id: "tsk_dt_1",
    title: "任务一：更新 a.txt",
    status: "ready",
    kind: "code",
    contract: {
      allowedPaths: ["a.txt"],
      verifyCommands: ['node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'a.txt\',\'utf8\').includes(\'v1\')) process.exit(1)"'],
    },
  });
  const t2 = o.createTask(proj.id, {
    id: "tsk_dt_2",
    title: "任务二：依赖任务一并更新 b.txt",
    status: "blocked",
    dependsOn: ["tsk_dt_1"],
    kind: "code",
    contract: {
      allowedPaths: ["b.txt"],
      verifyCommands: ['node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'b.txt\',\'utf8\').includes(\'v2\')) process.exit(1)"'],
    },
  });

  // 切换为直接信任模式
  const sw = await apiReq(`http://127.0.0.1:${info.port}`, info.token, "POST", "/api/approval-policy", {
    approvalPolicy: "direct_trust",
  });
  assert.equal(sw.status, 200);
  assert.equal(sw.data.approvalPolicy, "direct_trust");

  // 权限请求在直接信任下持续放行（多次不阻塞）
  for (let i = 0; i < 2; i += 1) {
    const perm = await apiReq(`http://127.0.0.1:${info.port}`, info.token, "POST", "/api/interactions/wait", {
      kind: "permission",
      clientId: "Codex",
      title: `运行测试 #${i + 1}`,
      command: "npm test",
      timeoutMs: 2000,
    });
    assert.equal(perm.status, 200);
    assert.equal(perm.data.autoApproved, true);
    assert.equal(perm.data.decision.decidedBy, "direct_trust");
  }

  // 任务一：派工 → 确认上下文与提示词允许直接信任自测合并 → AI 修改提交 → 预检通过后自动合并并标为完成
  const d1 = o.dispatchWorktreeRun(t1.id, { clientId: "local" });
  const ctx1 = o.getTaskContext(t1.id);
  const prompt1 = o.buildTaskDispatchPrompt(t1, proj, d1.run);
  assert.equal(ctx1.approvalPolicy, "direct_trust");
  assert.equal(ctx1.directTrustSelfMerge, true);
  assert.match(prompt1, /直接信任/);
  assert.match(prompt1, /td_direct_trust_complete/);

  fs.writeFileSync(path.join(d1.run.worktreePath, "a.txt"), "a-v1\n", "utf8");
  git(d1.run.worktreePath, "commit", "-qam", "feat: update a.txt");
  o.resubmitTaskForReview(t1.id);

  assert.equal(await waitUntil(() => o.listProjectTasks(proj.id).tasks.find((x) => x.id === t1.id)?.status === "done"), true);
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "a-v1\n");
  assert.equal(o.getApprovalPolicy(), "direct_trust", "完成任务一后直接信任策略必须持续保持，绝不退回");

  // 下游任务二已自动解锁为 ready
  assert.equal(o.listProjectTasks(proj.id).tasks.find((x) => x.id === t2.id)?.status, "ready");

  // 重启服务后直接信任策略仍持续生效，任务二继续自动测试+合并+标完成
  await app.stop();
  app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  info = await app.start();
  const o2 = app.orchestrator;
  assert.equal(o2.getApprovalPolicy(), "direct_trust");

  const d2 = o2.dispatchWorktreeRun(t2.id, { clientId: "local" });
  fs.writeFileSync(path.join(d2.run.worktreePath, "b.txt"), "b-v2\n", "utf8");
  git(d2.run.worktreePath, "commit", "-qam", "feat: update b.txt");
  o2.resubmitTaskForReview(t2.id);

  assert.equal(await waitUntil(() => o2.listProjectTasks(proj.id).tasks.find((x) => x.id === t2.id)?.status === "done"), true);
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "b-v2\n");
  assert.equal(o2.getApprovalPolicy(), "direct_trust");
});

test("直接信任模式严守测试门禁：测试失败时绝不合并也不标完成；修复并通过后自动合并完成", async (t) => {
  const { root, dataDir } = createTestRepo(t);
  const o = createOrchestrator({
    dataDir,
    dryRunLaunch: true,
    commitPolling: { intervalMs: 25, stableMs: 60 },
  });
  t.after(() => o.dispose());

  const proj = o.registerProject({ id: "p_gate", name: "GateRepo", rootPath: root });
  o.setApprovalPolicy("direct_trust");

  const task = o.createTask(proj.id, {
    id: "tsk_fail_then_pass",
    title: "测试门禁校验",
    status: "ready",
    kind: "code",
    contract: {
      allowedPaths: ["a.txt"],
      verifyCommands: ['node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'a.txt\',\'utf8\').includes(\'PASS\')) process.exit(1)"'],
    },
  });

  const { run } = o.dispatchWorktreeRun(task.id, { clientId: "local" });
  fs.writeFileSync(path.join(run.worktreePath, "a.txt"), "BROKEN\n", "utf8");
  git(run.worktreePath, "commit", "-qam", "bad commit");
  o.resubmitTaskForReview(task.id);

  // 等待预检完成且失败
  assert.equal(await waitUntil(() => task.precheck?.status === "failed"), true);
  await delay(150);
  // 必须拦截，不得合入主分支，不得标为 done
  assert.equal(task.status, "pending_review");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base-a\n");

  // 即使直接调用 directTrustCompleteTask 也必须被拒绝
  await assert.rejects(() => o.directTrustCompleteTask(task.id, { trigger: "api" }), /未通过/);
  assert.equal(task.status, "pending_review");

  // AI 修复并提交新 commit 后，commitMonitor 自动检测 → 预检通过 → 自动合并并标为 done
  o.transitionTask(task.id, "running", { rejected: true });
  fs.writeFileSync(path.join(run.worktreePath, "a.txt"), "PASS\n", "utf8");
  git(run.worktreePath, "commit", "-qam", "fix commit");

  assert.equal(await waitUntil(() => task.status === "done", 20000), true);
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "PASS\n");
});

test("MCP 工具 td_direct_trust_complete 与切换模式自动触发：需要审批模式 403，直接信任模式验证合并完成", async (t) => {
  assert.ok(TOOLS.some((tool) => tool.name === "td_direct_trust_complete"));

  const { root, dataDir } = createTestRepo(t);
  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => { await app.stop().catch(() => {}); });

  const o = app.orchestrator;
  const proj = o.registerProject({ id: "p_mcp", name: "McpRepo", rootPath: root });
  const task1 = o.createTask(proj.id, {
    id: "tsk_mcp_1",
    title: "MCP 直接信任自测合并",
    status: "ready",
    kind: "code",
    contract: {
      allowedPaths: ["a.txt"],
      verifyCommands: ['node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'a.txt\',\'utf8\').includes(\'mcp-ok\')) process.exit(1)"'],
    },
  });
  const task2 = o.createTask(proj.id, {
    id: "tsk_switch_auto",
    title: "切入直接信任时已有待验收任务自动验证合并",
    status: "ready",
    kind: "code",
    contract: {
      allowedPaths: ["c.txt"],
      verifyCommands: ['node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'c.txt\',\'utf8\').includes(\'switch-ok\')) process.exit(1)"'],
    },
  });

  // 1. 在 require_approval 模式下调用 td_direct_trust_complete 必须被 403 拒绝
  const d1 = o.dispatchWorktreeRun(task1.id, { clientId: "local" });
  fs.writeFileSync(path.join(d1.run.worktreePath, "a.txt"), "mcp-ok\n", "utf8");
  git(d1.run.worktreePath, "commit", "-qam", "feat: mcp-ok");

  const mcpOpts = { explicitUrl: `http://127.0.0.1:${info.port}`, explicitToken: info.token };
  const denied = await handleToolCall("td_direct_trust_complete", { taskId: task1.id }, mcpOpts);
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /需要审批/);
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "base-a\n");

  // 2. 在 require_approval 下先让 task2 进入 pending_review
  const d2 = o.dispatchWorktreeRun(task2.id, { clientId: "local" });
  fs.writeFileSync(path.join(d2.run.worktreePath, "c.txt"), "switch-ok\n", "utf8");
  git(d2.run.worktreePath, "commit", "-qam", "feat: switch-ok");
  o.resubmitTaskForReview(task2.id);
  assert.equal(await waitUntil(() => task2.precheck?.status === "passed"), true);
  assert.equal(task2.status, "pending_review");

  // 3. 切换为 direct_trust：task2 立即自动排队验证合并并标为 done；同时 MCP 调用 td_direct_trust_complete 完成 task1
  const sw = o.setApprovalPolicy("direct_trust");
  assert.ok(sw.autoMergeQueuedTaskIds.includes(task2.id));
  assert.equal(await waitUntil(() => task2.status === "done"), true);
  assert.equal(fs.readFileSync(path.join(root, "c.txt"), "utf8"), "switch-ok\n");

  const allowed = await handleToolCall("td_direct_trust_complete", { taskId: task1.id, summary: "已自测通过" }, mcpOpts);
  assert.notEqual(allowed.isError, true);
  const body = JSON.parse(allowed.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.task.status, "done");
  assert.equal(body.approvedBy, "direct_trust");
  assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "mcp-ok\n");
});

test("直接信任模式下 AI 已自行测试并本地合入主分支：复检通过后自动同步标注完成", async (t) => {
  const { root, dataDir } = createTestRepo(t);
  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  await app.start();
  t.after(async () => { await app.stop().catch(() => {}); });

  const o = app.orchestrator;
  const proj = o.registerProject({ id: "p_self", name: "SelfMergeRepo", rootPath: root });
  o.setApprovalPolicy("direct_trust");

  const task = o.createTask(proj.id, {
    id: "tsk_self_merged",
    title: "AI 自行合入分支后同步完成",
    status: "ready",
    kind: "code",
    contract: {
      allowedPaths: ["b.txt"],
      verifyCommands: ['node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'b.txt\',\'utf8\').includes(\'self-merged\')) process.exit(1)"'],
    },
  });

  const { run } = o.dispatchWorktreeRun(task.id, { clientId: "local" });
  fs.writeFileSync(path.join(run.worktreePath, "b.txt"), "self-merged\n", "utf8");
  git(run.worktreePath, "commit", "-qam", "feat: self-merged");
  // 模拟 AI 自行测试通过后已在主仓库合并该任务分支
  git(root, "merge", "--no-ff", "-m", "ai self merge", run.branch);

  const res = await o.directTrustCompleteTask(task.id, { trigger: "api", actor: "ai" });
  assert.equal(res.ok, true);
  assert.equal(res.alreadyMerged, true);
  assert.equal(res.task.status, "done");
  assert.equal(res.approvedBy, "direct_trust");
  assert.equal(fs.readFileSync(path.join(root, "b.txt"), "utf8"), "self-merged\n");
});

test("直接信任模式下主工作区存在重叠未提交改动时，自动 protect 暂存合入并无损还原本地改动", async (t) => {
  const { root, dataDir } = createTestRepo(t);
  fs.writeFileSync(
    path.join(root, "a.txt"),
    "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n",
    "utf8"
  );
  git(root, "commit", "-qam", "seed multiline a.txt");

  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  await app.start();
  t.after(async () => { await app.stop().catch(() => {}); });

  const o = app.orchestrator;
  const proj = o.registerProject({ id: "p_dirty", name: "DirtyTargetRepo", rootPath: root });
  o.setApprovalPolicy("direct_trust");

  const task = o.createTask(proj.id, {
    id: "tsk_dirty_overlap",
    title: "重叠未提交改动保护合入",
    status: "ready",
    kind: "code",
    contract: {
      allowedPaths: ["a.txt"],
      verifyCommands: ['node -e "const fs=require(\'fs\'); if(!fs.readFileSync(\'a.txt\',\'utf8\').includes(\'LINE1_BY_AI\')) process.exit(1)"'],
    },
  });

  const { run } = o.dispatchWorktreeRun(task.id, { clientId: "local" });
  // AI 在隔离分支修改第 1 行并提交
  fs.writeFileSync(
    path.join(run.worktreePath, "a.txt"),
    "LINE1_BY_AI\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n",
    "utf8"
  );
  git(run.worktreePath, "commit", "-qam", "feat: update line1");

  // 同时主工作区 main 存在对同一文件 a.txt 第 8 行的未提交本地改动
  fs.writeFileSync(
    path.join(root, "a.txt"),
    "line1\nline2\nline3\nline4\nline5\nline6\nline7\nLINE8_LOCAL_WIP\n",
    "utf8"
  );

  o.resubmitTaskForReview(task.id);
  assert.equal(await waitUntil(() => task.status === "done", 15000), true);

  const finalContent = fs.readFileSync(path.join(root, "a.txt"), "utf8");
  assert.ok(finalContent.includes("LINE1_BY_AI"), "AI 提交必须已合并至主分支");
  assert.ok(finalContent.includes("LINE8_LOCAL_WIP"), "主工作区原有未提交本地改动必须无损还原");
  assert.equal(git(root, "stash", "list"), "", "无冲突还原后不应残留临时 stash");
});
