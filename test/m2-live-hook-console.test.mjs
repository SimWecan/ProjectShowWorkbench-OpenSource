import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.mjs";
import { isPidAlive } from "../server/orchestrator/adapters/cli-runner.mjs";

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

test("M2: 真实 mcp-tools/hook.mjs 子进程阻塞拦截（批准 exit 0 / 拒绝 exit 2）", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m2-hook-"));
  const app = createApp({ port: 0, dataDir: tmpData, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  function spawnHook(stdinPayload) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "mcp-tools/hook.mjs"), "--url", baseUrl], {
        env: { ...process.env, PROJECTSHOW_TOKEN: info.token, PROJECTSHOW_HOOK_TIMEOUT_MS: "8000" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => { out += d.toString("utf8"); });
      child.on("close", (code) => resolve({ code, out: out.trim() }));
      child.stdin.end(JSON.stringify(stdinPayload));
    });
  }

  // 平台并发跑全量测试时子进程启动可能超过 120ms，先等请求入队再做决策。
  async function waitForHook(requestId) {
    const deadline = Date.now() + 5000;
    do {
      const { data } = await apiFetch(baseUrl, info.token, "GET", "/api/interactions");
      if (data.pending.some(p => p.requestId === requestId)) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    } while (Date.now() < deadline);
    assert.fail("未收到 hook 请求 " + requestId);
  }

  try {
    // 1. 批准场景 -> hook.mjs 退出码 0
    const allowPromise = spawnHook({
      requestId: "req_real_hook_allow",
      clientId: "ClaudeCode",
      tool_name: "Bash",
      command: "npm test",
    });
    await waitForHook("req_real_hook_allow");
    await apiFetch(baseUrl, info.token, "POST", "/api/interactions/req_real_hook_allow/resolve", {
      action: "allow_once",
    });
    const resAllow = await allowPromise;
    assert.equal(resAllow.code, 0);
    assert.equal(JSON.parse(resAllow.out).allow, true);

    // 2. 拒绝场景 -> hook.mjs 退出码 2（标准阻断码）
    const denyPromise = spawnHook({
      requestId: "req_real_hook_deny",
      clientId: "Codex",
      tool_name: "Bash",
      command: "rm -rf /tmp/something",
      risk: "high",
    });
    await waitForHook("req_real_hook_deny");
    await apiFetch(baseUrl, info.token, "POST", "/api/interactions/req_real_hook_deny/resolve", {
      action: "deny",
    });
    const resDeny = await denyPromise;
    assert.equal(resDeny.code, 2);
    assert.equal(JSON.parse(resDeny.out).allow, false);
  } finally {
    await app.stop();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("M2: L3 独立守护进程退出不误杀 + 重启三路对账（存活保持 running / 死亡有未提交改动继续监测）", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m2-reconcile-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# demo\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "TestBot"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  let spawnedPid = null;
  let wtPath = "";

  // 启动实例 #1：派工并启动真实 detached 子进程，随后关闭实例 #1
  const app1 = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info1 = await app1.start();
  const base1 = `http://127.0.0.1:${info1.port}`;
  try {
    const pRes = await apiFetch(base1, info1.token, "POST", "/api/projects", {
      name: "ReconcileDemo",
      rootPath: repoDir,
    });
    await apiFetch(base1, info1.token, "POST", `/api/projects/${pRes.data.project.id}/tasks`, {
      id: "tsk_daemon",
      title: "后台守护任务",
      status: "ready",
      contract: { allowedPaths: ["**"] },
    });
    const disp = await apiFetch(base1, info1.token, "POST", "/api/tasks/tsk_daemon/dispatch", {
      clientId: "Codex",
      spawnCommand: process.execPath,
      spawnArgs: ["-e", "setTimeout(() => {}, 20000)"],
    });
    spawnedPid = disp.data.run.pid;
    wtPath = disp.data.run.worktreePath;
    assert.equal(isPidAlive(spawnedPid), true);
  } finally {
    await app1.stop();
  }

  // 验证应用退出后，托管子进程依然存活（应用 != 被托管进程）
  assert.equal(isPidAlive(spawnedPid), true);

  // 启动实例 #2：三路对账应识别 PID 存活，保持 running
  const app2 = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info2 = await app2.start();
  try {
    const rec2 = await apiFetch(`http://127.0.0.1:${info2.port}`, info2.token, "GET", "/api/reconciliation");
    assert.equal(rec2.data.report.length, 1);
    assert.equal(rec2.data.report[0].action, "kept_running");
  } finally {
    await app2.stop();
  }

  // 结束该后台子进程并在 worktree 写入真实交付文件，启动实例 #3 应恢复监测，不能把文件写入视为提交
  try { process.kill(spawnedPid, "SIGTERM"); } catch {}
  await new Promise((r) => setTimeout(r, 80));
  fs.writeFileSync(path.join(wtPath, "delivered.txt"), "done by worker\n");

  const app3 = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info3 = await app3.start();
  try {
    const rec3 = await apiFetch(`http://127.0.0.1:${info3.port}`, info3.token, "GET", "/api/reconciliation");
    assert.equal(rec3.data.report[0].action, "monitoring_commit");
  } finally {
    await app3.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("M2: 正式控制台 Cookie 鉴权、自定义图标上传清理、@API 真实对话与 @新功能落库", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m2-web-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });

  const mockApi = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        model: body.model,
        choices: [{ message: { role: "assistant", content: `已收到：${body.messages.at(-1)?.content}` } }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      })
    );
  });
  await new Promise((r) => mockApi.listen(0, "127.0.0.1", r));
  const mockPort = mockApi.address().port;

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    // 1. 打开 /console 与 /floatbar 验证安全响应头与 SameSite=Strict HttpOnly Cookie，并用 Cookie 访问受保护接口
    const pageResp = await fetch(`${baseUrl}/console`);
    assert.equal(pageResp.status, 200);
    assert.equal(pageResp.headers.get("x-content-type-options"), "nosniff");
    assert.equal(pageResp.headers.get("x-frame-options"), "DENY");
    assert.equal(pageResp.headers.get("referrer-policy"), "no-referrer");
    assert.match(pageResp.headers.get("content-security-policy") || "", /default-src 'self'/);
    assert.match(pageResp.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);

    const floatResp = await fetch(`${baseUrl}/floatbar`);
    assert.equal(floatResp.status, 200);
    assert.equal(floatResp.headers.get("x-content-type-options"), "nosniff");
    assert.equal(floatResp.headers.get("x-frame-options"), "DENY");
    assert.match(floatResp.headers.get("content-security-policy") || "", /default-src 'self'/);

    const setCookie = pageResp.headers.get("set-cookie") || "";
    assert.match(setCookie, /ps_token=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    const cookiePair = setCookie.split(";")[0];

    const authedViaCookie = await fetch(`${baseUrl}/api/members`, { headers: { Cookie: cookiePair } });
    assert.equal(authedViaCookie.status, 200);

    // 2. 新增 L4 API 成员 + 上传自定义 PNG 图标 + 通过 /api/command/send 真实对话
    const mem = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "DeepSeek-Live",
      kind: "api",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: "deepseek-reasoner",
      apiKey: "sk-live-m2-token-12345678",
    });
    const memId = mem.data.member.id;

    // 1x1 透明 PNG
    const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const iconRes = await apiFetch(baseUrl, info.token, "POST", `/api/members/${memId}/icon`, { dataUrl: tinyPng });
    assert.equal(iconRes.status, 200);
    assert.match(iconRes.data.member.customIcon, /^\/icon\/custom\//);

    const iconFetch = await fetch(`${baseUrl}${iconRes.data.member.customIcon}`, { headers: { Cookie: cookiePair } });
    assert.equal(iconFetch.status, 200);

    const chatRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      message: "@DeepSeek-Live 检查权限边界",
    });
    assert.equal(chatRes.status, 200);
    assert.equal(chatRes.data.chat.ok, true);
    assert.match(chatRes.data.chat.reply, /检查权限边界/);

    // 3. @新功能 命令真实落库为草稿任务
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "WebDemo", rootPath: repoDir });
    const featRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId: proj.data.project.id,
      message: "@新功能 增加暗黑主题切换测试",
    });
    assert.equal(featRes.status, 200);
    assert.equal(featRes.data.actionResult.createdTask.status, "draft");

    // 4. 删除成员自动清理磁盘图标文件
    await apiFetch(baseUrl, info.token, "DELETE", `/api/members/${memId}`);
    assert.equal(fs.existsSync(path.join(dataDir, "custom-icons", `${memId}.png`)), false);
  } finally {
    await app.stop();
    await new Promise((r) => mockApi.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
