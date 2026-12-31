import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.mjs";
import { createCommandRunRegistry } from "../server/orchestrator/command-runs.mjs";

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
  let data = null;
  try { data = await resp.json(); } catch {}
  return { status: resp.status, data };
}

function openAiReply(text = "已收到") {
  return JSON.stringify({
    id: `chatcmpl_${Date.now()}`,
    model: "mock-model",
    choices: [{ index: 0, message: { role: "assistant", content: text } }],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  });
}

async function startMockApi({ hold = false } = {}) {
  const state = { aborted: false, hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits += 1;
    req.on("aborted", () => { state.aborted = true; });
    res.on("close", () => { if (!res.writableEnded) state.aborted = true; });
    if (hold) return; // 永不返回，等待被停止
    let raw = "";
    req.on("data", (d) => { raw += d.toString("utf8"); });
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(openAiReply("您好，我是本地模拟成员。"));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
    forceClose: () => {
      for (const socket of server._connections ? [] : []) socket.destroy?.();
    },
  };
}

async function createFixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dialog-"));
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  return { app, info, dataDir, baseUrl: `http://127.0.0.1:${info.port}` };
}

async function addApiMember(baseUrl, token, mockUrl) {
  const res = await apiFetch(baseUrl, token, "POST", "/api/members", {
    name: "MockAPI",
    kind: "api",
    provider: "custom",
    baseUrl: mockUrl,
    model: "mock-model",
    apiKey: "sk-test-dialog",
  });
  assert.equal(res.status, 201);
  return res.data.member;
}

test("command-runs: 登记 / 停止 / 结束的事件与信号语义", async () => {
  const events = [];
  const registry = createCommandRunRegistry({ onEvent: (name, payload) => events.push({ name, payload }) });

  const run = registry.begin({ id: "cmd_unit_1", projectId: "p1", label: "测试", mode: "discuss" });
  assert.equal(run.signal.aborted, false);
  assert.equal(registry.list().length, 1);
  assert.equal(events[0].name, "command.started");

  const stopped = registry.stop("cmd_unit_1", "user_stopped");
  assert.equal(stopped.ok, true);
  assert.equal(run.signal.aborted, true);
  assert.equal(registry.isStopping("cmd_unit_1"), true);
  assert.equal(events.some((e) => e.name === "command.stopping"), true);

  const finished = registry.finish("cmd_unit_1");
  assert.equal(finished.status, "stopped");
  assert.equal(registry.list().length, 0);
  assert.equal(events.at(-1).name, "command.finished");
  assert.equal(events.at(-1).payload.stopped, true);

  // 幂等：重复 finish 不再广播第二个 finished
  const countBefore = events.filter((e) => e.name === "command.finished").length;
  registry.finish("cmd_unit_1");
  assert.equal(events.filter((e) => e.name === "command.finished").length, countBefore);

  assert.equal(registry.stop("cmd_missing").notFound, true);
});

test("对话框停止：API 在途请求被真实中断，并写入已停止系统提示", async () => {
  const mock = await startMockApi({ hold: true });
  const { app, baseUrl, info, dataDir } = await createFixture();
  try {
    await addApiMember(baseUrl, info.token, mock.url);
    const commandId = "cmd_stop_api";
    const sendPromise = apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      message: "@MockAPI 请开始一个长任务",
      commandId,
      mode: "discuss",
    });

    await new Promise((r) => setTimeout(r, 220));
    const running = await apiFetch(baseUrl, info.token, "GET", "/api/commands/running");
    assert.equal(running.data.commands.some((c) => c.id === commandId), true);

    const stopped = await apiFetch(baseUrl, info.token, "POST", `/api/command/${commandId}/stop`, {});
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.stopped, true);

    const sendRes = await sendPromise;
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.data.stopped, true);
    assert.equal(sendRes.data.commandId, commandId);
    assert.equal(sendRes.data.replyMessage.channel, "command_stopped");

    await new Promise((r) => setTimeout(r, 60));
    assert.equal(mock.state.aborted, true, "上游 fetch 必须真实中止，而不是等它自然返回");

    const messages = await apiFetch(baseUrl, info.token, "GET", "/api/messages");
    assert.equal(messages.data.messages.some((m) => m.channel === "command_stopped"), true);
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("对话框停止：CLI 子进程被杀死并返回 stopped", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dialog-cli-"));
  const fakeCli = path.join(tmpRoot, "dsh");
  fs.writeFileSync(fakeCli, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });

  const { app, baseUrl, info, dataDir } = await createFixture();
  try {
    const memberRes = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "MockCLI",
      kind: "cli",
      cliCommand: fakeCli,
    });
    assert.equal(memberRes.status, 201);

    const commandId = "cmd_stop_cli";
    const startedAt = Date.now();
    const sendPromise = apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      message: "@MockCLI 跑一个长任务",
      commandId,
      mode: "discuss",
    });
    await new Promise((r) => setTimeout(r, 250));
    await apiFetch(baseUrl, info.token, "POST", `/api/command/${commandId}/stop`, {});

    const sendRes = await sendPromise;
    assert.equal(sendRes.data.stopped, true);
    assert.ok(Date.now() - startedAt < 5000, "停止后必须在数秒内返回，而不是等 CLI 超时");
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("对话框撤回：用户消息连同同回合 AI 回复一起移除，且拒绝撤回 AI 回复", async () => {
  const mock = await startMockApi();
  const { app, baseUrl, info, dataDir } = await createFixture();
  try {
    await addApiMember(baseUrl, info.token, mock.url);
    const sendRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      message: "@MockAPI 你好",
      commandId: "cmd_recall_1",
    });
    assert.equal(sendRes.status, 200);
    const userId = sendRes.data.userMessage?.id;
    const replyId = sendRes.data.replyMessage?.id;
    assert.ok(userId && replyId);

    const assistantRecall = await apiFetch(baseUrl, info.token, "DELETE", `/api/messages/${replyId}`);
    assert.equal(assistantRecall.status, 400);

    const recalled = await apiFetch(baseUrl, info.token, "DELETE", `/api/messages/${userId}`);
    assert.equal(recalled.status, 200);
    assert.equal(recalled.data.removedIds.includes(userId), true);
    assert.equal(recalled.data.removedIds.includes(replyId), true);

    const messages = await apiFetch(baseUrl, info.token, "GET", "/api/messages");
    assert.equal(messages.data.messages.some((m) => m.id === userId), false);
    assert.equal(messages.data.messages.some((m) => m.id === replyId), false);
  } finally {
    await app.stop();
    await mock.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("对话框 UI 契约：停止按钮、排队坞、撤回入口与接口调用均已接线", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "web/console.html"), "utf8");
  const mainJs = fs.readFileSync(path.join(REPO_ROOT, "web/console/main.js"), "utf8");
  const chatJs = fs.readFileSync(path.join(REPO_ROOT, "web/console/chat-drawer.js"), "utf8");

  assert.match(html, /id="btn-stop-run"/);
  assert.match(html, /id="queue-dock"/);
  assert.match(html, /id="queue-list"/);
  assert.match(html, /id="run-pill"/);

  assert.match(mainJs, /import\("\/web\/console\/chat-drawer\.js"\)/);
  assert.match(mainJs, /createChatDrawer\(/);

  assert.match(chatJs, /function stopActiveRun\(/);
  assert.match(chatJs, /function recallSentMessage\(/);
  assert.match(chatJs, /function enqueueMessage\(/);
  assert.match(chatJs, /\/api\/command\/\$\{encodeURIComponent\(inf\.commandId\)\}\/stop/);
  assert.match(chatJs, /commandId: cid/);
  assert.match(chatJs, /排队发送/);
  assert.match(chatJs, /state\.queue\.shift\(\)/);
});
