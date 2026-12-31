/**
 * test/task-assign.test.mjs — 任务执行者分配 / 绑定气泡数据源 / 两段式派工的自动化验收
 *
 * 覆盖：assign 鉴权与幂等、未知成员 404、done/cancelled 409、unassign 约束、
 *       assign-and-dispatch 的 run.clientId 归一、消息 taskId/runId 关联与事件流。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.mjs";
import { parseProjectTreeOutput } from "../server/orchestrator/project-tree.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function apiFetch(baseUrl, token, method, pathname, body = null) {
  const headers = { "x-ps-token": token };
  if (body !== null) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json();
  return { status: resp.status, data };
}

function makeRepo(tmpRoot) {
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "core.mjs"), "export const mode = 'init';\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "TestBot"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });
  return repoDir;
}

test("任务分配：memberId 绑定、幂等、未知成员 404、done 409 与取消分配", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-assign-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "AssignRepo",
      rootPath: repoDir,
    });
    assert.equal(proj.status, 201);
    const projectId = proj.data.project.id;

    const memberRes = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "Codex",
      kind: "cli",
      tier: "L3 CLI",
      cliCommand: "/bin/echo",
    });
    assert.equal(memberRes.status, 201);
    const memberId = memberRes.data.member.id;

    const created = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      title: "分配验收任务",
      status: "ready",
    });
    assert.equal(created.status, 201);
    const taskId = created.data.task.id;

    // 1. 正常分配：assignee 归一为 memberId，并生成带 taskId 的系统消息
    const assigned = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${taskId}/assign`, { memberId });
    assert.equal(assigned.status, 200);
    assert.equal(assigned.data.task.assignee, memberId);
    assert.equal(assigned.data.assignee.name, "Codex");
    assert.equal(assigned.data.assignee.kind, "cli");

    // 2. 幂等：重复分配同一成员返回 unchanged，不重复产生消息
    const again = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${taskId}/assign`, { memberId });
    assert.equal(again.status, 200);
    assert.equal(again.data.unchanged, true);

    // 3. 绑定摘要：执行者 + 关联消息（长按气泡数据源）
    const binding = await apiFetch(baseUrl, info.token, "GET", `/api/tasks/${taskId}/binding`);
    assert.equal(binding.status, 200);
    assert.equal(binding.data.assignee.id, memberId);
    assert.equal(binding.data.assigneeAvailable, true);
    const assignMessages = binding.data.messages.filter((m) => m.channel === "task_assign");
    assert.equal(assignMessages.length, 1);
    assert.equal(assignMessages[0].taskId, taskId);

    // 4. 未知成员 404
    const unknown = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${taskId}/assign`, { memberId: "mem_missing" });
    assert.equal(unknown.status, 404);

    // 5. 已完成任务禁止改派 409
    const doneTask = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      title: "已完成任务",
      status: "done",
    });
    assert.equal(doneTask.status, 201);
    const doneAssign = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${doneTask.data.task.id}/assign`, { memberId });
    assert.equal(doneAssign.status, 409);
    assert.match(doneAssign.data.error, /不可再分配/);

    // 6. 取消分配：解除绑定并落 task_unassigned 消息
    const cleared = await apiFetch(baseUrl, info.token, "DELETE", `/api/tasks/${taskId}/assign`);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.task.assignee, null);
    assert.equal(cleared.data.task.assigneeRef, null);

    // 7. 事件流包含 task.assigned / task.unassigned
    const events = await apiFetch(baseUrl, info.token, "GET", "/api/events?limit=60");
    const types = events.data.events.map((e) => e.type);
    assert.ok(types.includes("task.assigned"));
    assert.ok(types.includes("task.unassigned"));
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("两段式派工：assign-and-dispatch 创建 worktree，run.clientId 归一为 memberId 且消息带 runId", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-assign-dispatch-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");

  // 使用可控 mock API 成员保持派工处于运行中，避免极短 CLI 失败竞态导致 409 断言抖动
  let releaseHold = () => {};
  const holdPromise = new Promise((resolve) => {
    releaseHold = resolve;
  });
  const holdApi = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      await holdPromise;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
  });
  await new Promise((resolve) => holdApi.listen(0, "127.0.0.1", resolve));
  const holdPort = holdApi.address().port;

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "DispatchRepo",
      rootPath: repoDir,
    });
    const projectId = proj.data.project.id;

    const memberRes = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "Gemini",
      kind: "api",
      baseUrl: `http://127.0.0.1:${holdPort}`,
      model: "mock-model",
      apiKey: "sk-test-1234567890",
    });
    const memberId = memberRes.data.member.id;

    const created = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      title: "两段式派工任务",
      status: "ready",
      contract: { goal: "验证分配后派工", allowedPaths: ["core.mjs"] },
    });
    const taskId = created.data.task.id;

    const res = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${taskId}/assign-and-dispatch`, { memberId });
    assert.equal(res.status, 202);
    assert.equal(res.data.accepted, true);
    assert.equal(res.data.task.assignee, memberId);
    assert.equal(res.data.task.status, "running");
    assert.equal(res.data.run.clientId, memberId);
    assert.match(res.data.run.branch, /^td\//);
    assert.equal(res.data.task.assigneeRef.name, "Gemini");

    // 消息带 taskId + runId（气泡可按任务与执行轮次复现）
    const msgs = await apiFetch(baseUrl, info.token, "GET", `/api/messages?taskId=${encodeURIComponent(taskId)}`);
    assert.equal(msgs.status, 200);
    const dispatchMsg = msgs.data.messages.find((m) => m.channel === "task_dispatch" || m.channel === "task_dispatch_deliver");
    assert.ok(dispatchMsg, "应存在派工派发消息");
    assert.equal(dispatchMsg.runId, res.data.run.id);
    assert.equal(dispatchMsg.taskId, taskId);
    assert.ok(msgs.data.messages.every((m) => m.taskId === taskId));

    // 进行中任务禁止取消分配
    const blockedUnassign = await apiFetch(baseUrl, info.token, "DELETE", `/api/tasks/${taskId}/assign`);
    assert.equal(blockedUnassign.status, 409);

    // 放行并等待后台交付落盘完成，避免清理临时目录后异步写盘产生 ENOENT
    releaseHold();
    await waitFor(async () => {
      const binding = await apiFetch(baseUrl, info.token, "GET", `/api/tasks/${taskId}/binding`);
      return (binding.data.messages || []).find((m) => m.channel === "api" && m.runId === res.data.run.id);
    });
  } finally {
    releaseHold();
    await app.stop();
    await new Promise((resolve) => holdApi.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("消息 taskId 关联：@新功能 创建草稿任务的编排回复可按任务检索", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-assign-msg-"));
  const dataDir = path.join(tmpRoot, "data");
  const repoDir = makeRepo(tmpRoot);
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "MsgRepo",
      rootPath: repoDir,
    });
    const projectId = proj.data.project.id;

    const sent = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId,
      message: "@新功能 任务分配交互",
      mode: "develop",
    });
    assert.equal(sent.status, 200);
    const taskId = sent.data.actionResult?.createdTask?.id;
    assert.ok(taskId, "应创建草稿任务");

    const msgs = await apiFetch(baseUrl, info.token, "GET", `/api/messages?taskId=${encodeURIComponent(taskId)}`);
    assert.equal(msgs.status, 200);
    assert.ok(msgs.data.messages.length >= 1);
    assert.ok(msgs.data.messages.every((m) => m.taskId === taskId));
    assert.ok(msgs.data.messages.some((m) => m.channel === "system_command"));
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("前端契约：长按气泡 / 拖拽分配 / 执行者选择器与气泡样式已接线", () => {
  const mainJs = fs.readFileSync(path.join(ROOT, "web", "console", "main.js"), "utf8");
  const js = fs.readFileSync(path.join(ROOT, "web", "console", "task-interactions.js"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "web", "console.html"), "utf8");

  assert.match(mainJs, /import\("\/web\/console\/task-interactions\.js"\)/);
  assert.match(mainJs, /createTaskInteractions\(/);
  assert.match(mainJs, /attachTaskRowGestures\(btn, t\)/);

  // 长按阈值、手势、节点旁 AI 徽章浮层与右键等价入口
  assert.match(js, /TASK_LONG_PRESS_MS\s*=\s*480/);
  assert.match(js, /TASK_DOUBLE_CLICK_MS\s*=\s*380/);
  assert.match(js, /let lastTaskTap = null/);
  assert.match(js, /function selectTaskRowInPlace/);
  assert.match(js, /function startStickyTaskDrag/);
  assert.match(js, /function attachTaskRowGestures/);
  assert.match(js, /function openTaskAiPopover/);
  assert.match(js, /function closeTaskAiPopover/);
  assert.match(js, /function openTaskBubbles/);
  assert.match(js, /contextmenu/);
  assert.match(js, /Alt\.key|e\.altKey/);

  // 拖拽分配：window 级指针追踪、幽灵卡、目标高亮与 assign 接口
  assert.match(js, /window\.addEventListener\("pointermove"/);
  assert.match(js, /drag-ghost/);
  assert.match(js, /data-member-id/);
  assert.match(js, /drop-target/);
  assert.match(js, /\/api\/tasks\/\$\{encodeURIComponent\(task\.id\)\}\/assign/);

  // 契约执行者选择器与两段式派工
  assert.match(js, /exec-select/);
  assert.match(js, /为当前任务查看或分配执行者/);
  assert.match(js, /assign-and-dispatch/);

  // 节点旁 AI 徽章浮层、气泡样式与可访问性：选择器保留 2px 强调色焦点轮廓
  assert.match(html, /\.task-ai-popover\s*\{/);
  assert.match(html, /\.task-ai-badge\s*\{/);
  assert.match(html, /\.bubble-stack\s*\{/);
  assert.match(html, /\.bubble-text\s*\{/);
  assert.match(html, /\.drag-ghost\s*\{/);
  assert.match(html, /\.exec-select:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\)/);
  assert.match(mainJs, /task-assignee/);
});

async function waitFor(fn, { timeoutMs = 6000, intervalMs = 50 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return null;
}

test("分配并派工：真正把任务推送给 L4 API 成员并回传成果、进入待验收", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-deliver-api-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");

  const efforts = [];
  const mockApi = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      efforts.push(JSON.parse(Buffer.concat(chunks)).reasoning_effort);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: "已完成任务并自测通过。" } }],
        usage: { total_tokens: 24 },
      }));
    });
  });
  await new Promise((resolve) => mockApi.listen(0, "127.0.0.1", resolve));
  const mockPort = mockApi.address().port;

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "DeliverRepo", rootPath: repoDir });
    const projectId = proj.data.project.id;

    const memberRes = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "ApiBot", thinkingLevel: "high", provider: "custom",
      kind: "api",
      baseUrl: `http://127.0.0.1:${mockPort}`,
      model: "mock-model",
      apiKey: "sk-test-1234567890",
    });
    assert.equal(memberRes.status, 201);
    const memberId = memberRes.data.member.id;

    const created = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      title: "真实派工任务", kind: "report", // API 文本交付，代码派工另需核验提交
      status: "ready",
      contract: { goal: "验证任务真正送达 AI", allowedPaths: ["core.mjs"], verifyCommands: ["npm test"] },
    });
    const taskId = created.data.task.id;

    const dispatched = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${taskId}/assign-and-dispatch`, { memberId });
    assert.equal(dispatched.status, 202);
    assert.equal(dispatched.data.accepted, true);
    assert.equal(dispatched.data.member.id, memberId);
    assert.match(dispatched.data.run.branch, /^td\//);

    const delivered = await waitFor(async () => {
      const binding = await apiFetch(baseUrl, info.token, "GET", `/api/tasks/${taskId}/binding`);
      const msg = (binding.data.messages || []).find((m) => m.channel === "api");
      return msg ? { binding, msg } : null;
    });
    assert.ok(delivered, "应在超时前收到 AI 交付消息");
    assert.equal(delivered.msg.ok, true);
    assert.equal(delivered.msg.taskId, taskId);
    assert.equal(delivered.msg.runId, dispatched.data.run.id);
    assert.match(delivered.msg.text, /已完成任务并自测通过/);

    const runInfo = delivered.binding.data.runs.find((r) => r.id === dispatched.data.run.id);
    assert.equal(runInfo.delivery.ok, true);
    assert.equal(runInfo.delivery.channel, "api");

    // require_approval 默认：交付成功后进入待验收并生成审批单
    const after = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    const taskNow = after.data.tasks.find((t) => t.id === taskId);
    assert.equal(taskNow.status, "pending_review");
    assert.equal(dispatched.data.task.supervision.phase, "monitoring");
    assert.equal(taskNow.supervision.phase, "review");
    assert.equal(taskNow.supervision.attemptId, runInfo.delivery.attemptId);
    const interactions = await apiFetch(baseUrl, info.token, "GET", "/api/interactions");
    const req = interactions.data.pending.find(i => i.taskId === taskId);
    assert.equal(req.projectId, projectId);
    assert.equal(req.runId, dispatched.data.run.id);
    assert.equal(req.requestId, taskNow.supervision.requestId);

    // 重派沿用 worktree，但旧轮次审批不能完成新成果。
    const o = app.orchestrator;
    const permission = o.interactionBroker.createRequest({ taskId, kind: "permission" }).record;
    assert.throws(() => o.dispatchTaskToMember(taskId, { memberId, thinkingLevel: "invalid" }), /档位/);
    const retry = o.dispatchTaskToMember(taskId, { memberId, thinkingLevel: "low" });
    assert.equal(retry.run.id, req.runId);
    assert.notEqual(retry.task.supervision.attemptId, taskNow.supervision.attemptId);
    assert.equal(retry.run.delivery, null);
    assert.equal(o.resolveInteractionAndSync(req.requestId, { action: "approve" }).ok, false);
    assert.ok(await waitFor(() => retry.task.supervision.phase === "review"));
    const nextId = retry.task.supervision.requestId;
    assert.notEqual(nextId, req.requestId);
    o.withdrawTask(taskId);
    assert.equal(retry.task.status, "ready");
    assert.equal(retry.task.supervision.phase, "stopped");
    assert.equal(o.resolveInteractionAndSync(nextId, { action: "approve" }).ok, false);
    assert.deepEqual(o.interactionBroker.listPending(), [permission]);

    o.setApprovalPolicy("direct_trust");
    const trusted = o.dispatchTaskToMember(taskId, { memberId });
    assert.equal(trusted.task.activeRunId, req.runId);
    assert.ok(await waitFor(() => trusted.task.status === "pending_review"));
    const approvalId = trusted.task.supervision.requestId;
    assert.ok(approvalId);
    assert.equal(o.resolveInteractionAndSync(approvalId, { action: "approve" }).ok, true);
    assert.equal(trusted.task.status, "done");
    assert.deepEqual(efforts, ["high", "low", "high"], "T5 单次选择的实际请求档位不改变成员默认值");
    assert.equal(trusted.task.supervision.phase, "done");
    assert.equal(trusted.task.supervision.approvedBy, "user");
    assert.deepEqual(o.interactionBroker.listPending(), []);
  } finally {
    await app.stop();
    await new Promise((resolve) => mockApi.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("派工失败可诊断：成员通道不可用时回写失败气泡并保持任务可重试", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-deliver-fail-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "FailRepo", rootPath: repoDir });
    const projectId = proj.data.project.id;

    const memberRes = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "NoUrlBot",
      kind: "api",
      apiKey: "sk-test-1234567890",
    });
    const memberId = memberRes.data.member.id;

    const created = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      title: "失败派工任务",
      status: "ready",
      contract: { goal: "验证失败可诊断", allowedPaths: ["core.mjs"] },
    });
    const taskId = created.data.task.id;

    const dispatched = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${taskId}/assign-and-dispatch`, { memberId });
    assert.equal(dispatched.status, 202);

    const failed = await waitFor(async () => {
      const binding = await apiFetch(baseUrl, info.token, "GET", `/api/tasks/${taskId}/binding`);
      const msg = (binding.data.messages || []).find((m) => m.channel === "api" && m.ok === false);
      return msg ? { binding, msg } : null;
    });
    assert.ok(failed, "应回写失败消息");
    assert.match(failed.msg.text, /派工执行失败/);
    const runInfo = failed.binding.data.runs.find((r) => r.id === dispatched.data.run.id);
    assert.equal(runInfo.delivery.ok, false);
    assert.equal(failed.binding.data.task.supervision.phase, "failed");
    assert.ok(runInfo.delivery.error);

    const after = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    assert.equal(after.data.tasks.find((t) => t.id === taskId).status, "failed");

    // 失败后任务不再卡死在 running：允许直接取消分配并可重新派工重试
    const unassignOk = await apiFetch(baseUrl, info.token, "DELETE", `/api/tasks/${taskId}/assign`);
    assert.equal(unassignOk.status, 200);
    assert.equal(unassignOk.data.task.assignee, null);

    const retryRes = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${taskId}/assign-and-dispatch`, { memberId });
    assert.equal(retryRes.status, 202);
    assert.equal(retryRes.data.task.status, "running");
    await waitFor(async () => {
      const binding = await apiFetch(baseUrl, info.token, "GET", `/api/tasks/${taskId}/binding`);
      return (binding.data.messages || []).find((m) => m.channel === "api" && m.runId === retryRes.data.run.id);
    });
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("派工守卫：L2 MCP 通道拒绝执行派工", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-deliver-mcp-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "McpRepo", rootPath: repoDir });
    const projectId = proj.data.project.id;
    const memberRes = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "McpTool",
      kind: "mcp",
      mcpTransport: "stdio",
      mcpEndpoint: "node mcp-server.mjs",
    });
    const memberId = memberRes.data.member.id;
    const created = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, { title: "MCP 任务", status: "ready" });
    const res = await apiFetch(baseUrl, info.token, "POST", `/api/tasks/${created.data.task.id}/assign-and-dispatch`, { memberId });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /L2 MCP/);
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("任务树导入状态保真：disconnected 不得被降级为 draft", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tree-status-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");
  const htmlPath = path.join(repoDir, "tree.html");
  const payload = {
    mode: "replace",
    summary: "状态保真用例",
    tasks: [
      { id: "t_disc", parentId: null, title: "断连任务", status: "disconnected", goal: "验证状态不被降级" },
      { id: "t_run", parentId: null, title: "运行任务", status: "running", goal: "验证运行态保真" },
    ],
  };
  fs.writeFileSync(
    htmlPath,
    `<!DOCTYPE html><html><body><ul>
      <li data-task-id="t_disc" data-status="disconnected">断连任务</li>
      <li data-task-id="t_run" data-status="running">运行任务</li>
    </ul>
    <script type="application/json" id="projectshow-tree">${JSON.stringify(payload)}</script></body></html>`,
    "utf8"
  );

  // 单测级：解析器必须保留 disconnected（历史缺陷会把未知状态降级为 draft）
  const parsed = parseProjectTreeOutput(fs.readFileSync(htmlPath, "utf8"), { projectRoot: repoDir, htmlPath: "tree.html" });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.tasks.find((t) => t.id === "t_disc").status, "disconnected");
  assert.equal(parsed.tasks.find((t) => t.id === "t_run").status, "running");

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "StatusRepo", rootPath: repoDir });
    const projectId = proj.data.project.id;
    const imported = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "tree.html",
      mode: "replace",
    });
    assert.equal(imported.status, 200);
    const tasks = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    assert.equal(tasks.data.tasks.find((t) => t.id === "t_disc").status, "disconnected");
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
