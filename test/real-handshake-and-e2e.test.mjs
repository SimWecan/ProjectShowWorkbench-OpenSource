import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(__dirname);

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

test("真实接口握手：L4 API(200/401/404/429) + L3 CLI(--version) + L2 MCP(stdio JSON-RPC)", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-hs-data-"));

  // 启动一个真实的本地 OpenAI 兼容测试 HTTP 服务端，精确模拟各种协议返回
  let mockMode = "ok";
  const mockApiServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");

    if (mockMode === "401") {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid key sk-secret-should-be-redacted-123456" } }));
      return;
    }
    if (mockMode === "404") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found" } }));
      return;
    }
    if (mockMode === "429") {
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limit" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-test",
        model: body.model || "deepseek-reasoner",
        choices: [{ index: 0, message: { role: "assistant", content: "pong" } }],
        usage: { prompt_tokens: 4, completion_tokens: 1 },
      })
    );
  });

  await new Promise((r) => mockApiServer.listen(0, "127.0.0.1", r));
  const mockPort = mockApiServer.address().port;

  const app = createApp({ port: 0, dataDir: tmpData, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    // 1. L4 API 真实握手（含 200 / 401 脱敏 / 404 / 429）
    const createdApi = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "DeepSeek-Test",
      kind: "api",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: "deepseek-reasoner",
      apiKey: "sk-real-handshake-token-998877",
    });
    assert.equal(createdApi.status, 201);
    const apiId = createdApi.data.member.id;

    const hsOk = await apiFetch(baseUrl, info.token, "POST", `/api/members/${apiId}/handshake`, {});
    assert.equal(hsOk.data.handshake.ok, true);
    assert.equal(hsOk.data.handshake.status, "connected");
    assert.equal(hsOk.data.handshake.modelReturned, "deepseek-reasoner");

    mockMode = "401";
    const hs401 = await apiFetch(baseUrl, info.token, "POST", `/api/members/${apiId}/handshake`, {});
    assert.equal(hs401.data.handshake.status, "auth_invalid");
    assert.equal(hs401.data.handshake.error.includes("sk-secret-should-be-redacted-123456"), false);

    mockMode = "404";
    const hs404 = await apiFetch(baseUrl, info.token, "POST", `/api/members/${apiId}/handshake`, {});
    assert.equal(hs404.data.handshake.status, "model_not_found");

    mockMode = "429";
    const hs429 = await apiFetch(baseUrl, info.token, "POST", `/api/members/${apiId}/handshake`, {});
    assert.equal(hs429.data.handshake.status, "rate_limited");

    // 2. L3 CLI 真实可执行握手（真实探测本机 node 与不存在的命令）
    const createdCli = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "LocalNodeCLI",
      kind: "cli",
      cliCommand: process.execPath,
    });
    const cliHs = await apiFetch(baseUrl, info.token, "POST", `/api/members/${createdCli.data.member.id}/handshake`, {});
    assert.equal(cliHs.data.handshake.ok, true);
    assert.equal(cliHs.data.handshake.status, "connected");
    assert.match(cliHs.data.handshake.version, /^v\d+/);

    const missingCli = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "MissingCLI",
      kind: "cli",
      cliCommand: "definitely-nonexistent-ai-cli-xyz",
    });
    const missHs = await apiFetch(baseUrl, info.token, "POST", `/api/members/${missingCli.data.member.id}/handshake`, {});
    assert.equal(missHs.data.handshake.ok, false);
    assert.equal(missHs.data.handshake.status, "not_found");

    // 3. L2 MCP 真实 stdio JSON-RPC 握手（直接握手本仓库 mcp-tools/mcp-server.mjs）
    const createdMcp = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "ProjectShowMCP",
      kind: "mcp",
      mcpTransport: "stdio",
      mcpEndpoint: process.execPath,
      mcpArgs: [path.join(REPO_ROOT, "mcp-tools/mcp-server.mjs")],
    });
    const mcpHs = await apiFetch(baseUrl, info.token, "POST", `/api/members/${createdMcp.data.member.id}/handshake`, {});
    assert.equal(mcpHs.data.handshake.ok, true);
    assert.equal(mcpHs.data.handshake.status, "connected");
    assert.equal(mcpHs.data.handshake.capabilities.canClaimTask, true);
    assert.equal(mcpHs.data.handshake.capabilities.canRequestPermission, true);
    assert.equal(mcpHs.data.handshake.capabilities.canAskUser, true);
    assert.equal(mcpHs.data.handshake.capabilities.canSubmitDelivery, true);
  } finally {
    await app.stop();
    await new Promise((r) => mockApiServer.close(r));
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("统一权限阻塞审批闭环（长轮询唤醒 + Stale Guard）与真实 Git Worktree 验收合并全链路", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-e2e-"));
  const repoDir = path.join(tmpRoot, "sample-repo");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(path.join(repoDir, "src/auth"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/auth/index.mjs"), "export const v = 1;\n");
  fs.writeFileSync(path.join(repoDir, "package.json"), "{\"name\":\"sample\"}\n");

  // 初始化真实 Git 仓库
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "TestBot"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    // 1. 统一权限阻塞审批闭环：Hook 阻塞等待 -> 用户审批 -> 立即唤醒 -> 重复审批被 Stale Guard 拦截
    const waitPromise = apiFetch(baseUrl, info.token, "POST", "/api/interactions/wait", {
      requestId: "req_hook_42",
      taskId: "tsk_rbac",
      clientId: "Codex",
      kind: "permission",
      channelMode: "hook_blocking",
      risk: "medium",
      title: "允许运行权限单测",
      detail: "npm test -- test/auth.test.mjs",
      timeoutMs: 10_000,
    });

    // 等待挂起入队
    await new Promise((r) => setTimeout(r, 60));
    const pendingRes = await apiFetch(baseUrl, info.token, "GET", "/api/interactions");
    assert.equal(pendingRes.data.pending.length, 1);
    assert.equal(pendingRes.data.pending[0].requestId, "req_hook_42");

    // 用户在本平台点击“仅本次允许”
    const resolveRes = await apiFetch(baseUrl, info.token, "POST", "/api/interactions/req_hook_42/resolve", {
      action: "allow_once",
      replyText: "仅本次运行测试",
    });
    assert.equal(resolveRes.status, 200);

    // Hook 阻塞请求即时拿到决策并退出等待
    const hookWakeup = await waitPromise;
    assert.equal(hookWakeup.status, 200);
    assert.equal(hookWakeup.data.ok, true);
    assert.equal(hookWakeup.data.decision.action, "allow_once");

    // Stale Decision Guard：再次审批同一 requestId 返回 409
    const staleRes = await apiFetch(baseUrl, info.token, "POST", "/api/interactions/req_hook_42/resolve", {
      action: "deny",
    });
    assert.equal(staleRes.status, 409);
    assert.match(staleRes.data.error, /Stale Decision Guard/);

    // 2. 真实 Git Worktree + Scope Guard 越界拦截 + 检查点 + 用户确认合并 + 依赖解锁
    const projRes = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "SampleRepo",
      rootPath: repoDir,
      defaultBranch: "main",
    });
    const projectId = projRes.data.project.id;

    const t1Res = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      id: "tsk_rbac",
      title: "权限重构",
      status: "ready",
      contract: {
        goal: "新增 RBAC 模块",
        allowedPaths: ["src/auth/**"],
        forbiddenPaths: [".env*"],
      },
    });
    assert.equal(t1Res.status, 201);

    const t2Res = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      id: "tsk_followup",
      title: "集成验证",
      dependsOn: ["tsk_rbac"],
    });
    assert.equal(t2Res.data.task.status, "blocked");

    // 派工创建真实独立 worktree 与初始检查点
    const disp = await apiFetch(baseUrl, info.token, "POST", "/api/tasks/tsk_rbac/dispatch", {
      clientId: "Codex",
    });
    assert.equal(disp.status, 200);
    const wtPath = disp.data.run.worktreePath;
    assert.equal(fs.existsSync(wtPath), true);
    assert.equal(disp.data.run.checkpoints.length, 1);

    // 模拟 AI 改动了允许范围文件 + 顺手越界改了 package.json
    fs.writeFileSync(path.join(wtPath, "src/auth/rbac.mjs"), "export const allow = () => true;\n");
    fs.writeFileSync(path.join(wtPath, "package.json"), "{\"name\":\"sample\",\"dirty\":true}\n");
    execFileSync("git", ["add", "."], { cwd: wtPath });
    execFileSync("git", ["commit", "-m", "feat: add rbac with accidental pkg edit"], { cwd: wtPath });

    // 转入 pending_review，尝试合并应被 Scope Guard 拦截（409）
    await apiFetch(baseUrl, info.token, "POST", "/api/tasks/tsk_rbac/transition", {
      nextStatus: "pending_review",
    });
    const blockedMerge = await apiFetch(baseUrl, info.token, "POST", "/api/tasks/tsk_rbac/merge", {
      confirmedBy: "user",
    });
    assert.equal(blockedMerge.status, 409);
    assert.match(blockedMerge.data.error, /Scope Guard 拦截/);

    // 撤销越界文件 package.json 并创建第二个检查点
    execFileSync("git", ["checkout", disp.data.run.baseCommit, "--", "package.json"], { cwd: wtPath });
    execFileSync("git", ["commit", "-m", "chore: revert out-of-scope package.json"], { cwd: wtPath });
    const cp2 = await apiFetch(baseUrl, info.token, "POST", "/api/tasks/tsk_rbac/checkpoint", {});
    assert.equal(cp2.status, 201);
    assert.match(cp2.data.checkpoint.ref, /^refs\/td-checkpoints\/tsk_rbac\/run_01\/002$/);

    // 再次合并成功，且 tsk_followup 自动从 blocked 解锁为 ready
    const okMerge = await apiFetch(baseUrl, info.token, "POST", "/api/tasks/tsk_rbac/merge", {
      confirmedBy: "user",
    });
    assert.equal(okMerge.status, 200);
    assert.equal(okMerge.data.task.status, "done");
    assert.deepEqual(okMerge.data.unlocked, ["tsk_followup"]);
    assert.equal(fs.existsSync(path.join(repoDir, "src/auth/rbac.mjs")), true);

    // 核实事件审计日志已写入磁盘
    const eventsRaw = fs.readFileSync(path.join(dataDir, "events.ndjson"), "utf8");
    assert.ok(eventsRaw.includes("interaction.resolved"));
    assert.ok(eventsRaw.includes("tsk_rbac"));
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP 双向编排真实闭环：td_claim_task 认领任务建 worktree + td_task_context 拉取脱敏上下文", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-mcp-e2e-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "config.mjs"),
    "export const key = 'sk-mcp-secret-998877665544';\nexport const mode = 'prod';\n",
    "utf8"
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "TestBot"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  const mcpProc = spawn(process.execPath, [path.join(REPO_ROOT, "mcp-tools/mcp-server.mjs")], {
    env: {
      ...process.env,
      PROJECTSHOW_URL: baseUrl,
      PROJECTSHOW_TOKEN: info.token,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  const rl = readline.createInterface({ input: mcpProc.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    } catch {}
  });
  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timeout: ${method}`));
      }, 5000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      mcpProc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const projRes = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "McpLoopRepo",
      rootPath: repoDir,
    });
    const projectId = projRes.data.project.id;

    // 前置已完成任务（带摘要）
    const preRes = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      id: "tsk_pre",
      title: "基础配置",
      status: "done",
      contract: { goal: "初始化配置模块" },
    });
    assert.equal(preRes.status, 201);

    // 待认领 ready 任务（含 contextFiles 与前置依赖）
    const targetRes = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      id: "tsk_claim_me",
      title: "MCP 认领任务",
      status: "ready",
      dependsOn: ["tsk_pre"],
      contract: {
        goal: "验证 MCP 真实认领与上下文读取",
        allowedPaths: ["src/**"],
        contextFiles: ["src/config.mjs"],
      },
    });
    assert.equal(targetRes.status, 201);

    const initRes = await rpc("initialize", { protocolVersion: "2025-03-26", clientInfo: { name: "test" } });
    assert.equal(initRes.result.serverInfo.name, "projectshow-mcp");
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(initRes.result.serverInfo.version, pkg.version);

    // 1. td_claim_task 真实认领任务并创建隔离 worktree
    const claimRpc = await rpc("tools/call", {
      name: "td_claim_task",
      arguments: { clientId: "ClaudeCode", projectId },
    });
    const claimPayload = JSON.parse(claimRpc.result.content[0].text);
    assert.equal(claimPayload.ok, true);
    assert.equal(claimPayload.claimed, true);
    assert.equal(claimPayload.task.id, "tsk_claim_me");
    assert.equal(claimPayload.task.status, "running");
    assert.equal(fs.existsSync(claimPayload.worktreePath), true);
    assert.match(claimPayload.branch, /^td\//);

    // 2. td_task_context 拉取脱敏后的上下文文件与前置任务摘要
    const ctxRpc = await rpc("tools/call", {
      name: "td_task_context",
      arguments: { taskId: "tsk_claim_me" },
    });
    const ctxPayload = JSON.parse(ctxRpc.result.content[0].text);
    assert.equal(ctxPayload.ok, true);
    assert.equal(ctxPayload.taskId, "tsk_claim_me");
    assert.equal(ctxPayload.contextFiles.length, 1);
    assert.equal(ctxPayload.contextFiles[0].ok, true);
    assert.equal(ctxPayload.contextFiles[0].relPath, "src/config.mjs");
    assert.ok(ctxPayload.contextFiles[0].content.includes("mode = 'prod'"));
    assert.equal(ctxPayload.contextFiles[0].content.includes("sk-mcp-secret-998877665544"), false);
    assert.equal(ctxPayload.predecessors.length, 1);
    assert.equal(ctxPayload.predecessors[0].id, "tsk_pre");
    assert.match(ctxPayload.predecessors[0].summary, /初始化配置模块/);

    // 3. 无剩余 ready 任务时 td_claim_task 返回 claimed=false（而非占位 note）
    const emptyClaim = await rpc("tools/call", {
      name: "td_claim_task",
      arguments: { clientId: "ClaudeCode", projectId },
    });
    const emptyPayload = JSON.parse(emptyClaim.result.content[0].text);
    assert.equal(emptyPayload.claimed, false);
    assert.equal(emptyPayload.note, undefined);
  } finally {
    rl.close();
    mcpProc.kill("SIGTERM");
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CLI 启动数据隔离：PROJECTSHOW_DATA_DIR 与 PROJECTSHOW_DRY_RUN 生效且打印数据目录", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-cli-iso-"));
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "server/index.mjs")], {
    env: {
      ...process.env,
      PROJECTSHOW_HOST: "127.0.0.1",
      PROJECTSHOW_PORT: "0",
      PROJECTSHOW_DATA_DIR: tmpData,
      PROJECTSHOW_DRY_RUN: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const line = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`CLI startup timeout: ${buf}`)), 5000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("[ProjectShow] listening on")) {
          clearTimeout(timer);
          resolve(buf);
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early (${code}): ${buf}`));
      });
    });

    assert.ok(line.includes(`dataDir=${path.resolve(tmpData)}`), `启动日志应打印隔离数据目录: ${line}`);
    assert.ok(line.includes("dryRun=true"), `启动日志应标明 dryRun=true: ${line}`);
    assert.equal(fs.existsSync(path.join(tmpData, ".token")), true);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});


test("npm run dev uses the ProjectShow server entry", () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(packageJson.scripts.dev, "node server/index.mjs");
});

test("server CLI accepts --host and --port for local preview", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-cli-preview-"));
  const child = spawn(process.execPath, [
    path.join(REPO_ROOT, "server/index.mjs"),
    "--host", "127.0.0.1",
    "--port", "0",
  ], {
    env: {
      ...process.env,
      PROJECTSHOW_DATA_DIR: tmpData,
      PROJECTSHOW_DRY_RUN: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));

  try {
    const line = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`CLI preview startup timeout: ${buf}`)), 5000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("[ProjectShow] listening on")) {
          clearTimeout(timer);
          resolve(buf);
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI preview exited early (${code}): ${buf}`));
      });
    });

    assert.match(line, /http:\/\/127\.0\.0\.1:\d+/);
    assert.doesNotMatch(line, /127\.0\.0\.1:7899/);
  } finally {
    child.kill("SIGTERM");
    await exited;
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});
