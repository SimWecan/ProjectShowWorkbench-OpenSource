import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  SANDBOX_TOOL_NAMES,
  SANDBOX_TOOL_DEFINITIONS,
  buildChatCompletionPayload,
  createApiToolSandbox,
  runApiSandboxToolLoop,
  sendApiChat,
} from "../server/orchestrator/adapters/api-client.mjs";
import {
  CRAZY_MODE_ALLOWED_KINDS,
  CRAZY_MODE_FORBIDDEN_KINDS,
  evaluateCrazyModeEligibility,
  assertCrazyModeEligible,
  filterCrazyModeMembers,
  createMemberRegistry,
} from "../server/orchestrator/members.mjs";
import { createSecretVault } from "../server/orchestrator/secret-vault.mjs";
import { createSqliteStorage } from "../server/orchestrator/sqlite-storage.mjs";
import { createWarRoomBus } from "../server/orchestrator/war-room-bus.mjs";
import { createTokenLedger } from "../server/ledger/index.mjs";

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try { json = JSON.parse(bodyStr); } catch {}
      handler(req, res, json);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function makeWorktreeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t62-wt-"));
  const worktree = path.join(root, "wt");
  const outsideFile = path.join(root, "outside-secret.txt");
  fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
  fs.mkdirSync(path.join(worktree, "test"), { recursive: true });
  fs.mkdirSync(path.join(worktree, "data"), { recursive: true });
  fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE\n", "utf8");
  fs.writeFileSync(path.join(worktree, "src", "math.mjs"), "export function add(a, b) { return a - b; }\n", "utf8");
  fs.writeFileSync(
    path.join(worktree, "test", "math.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\ntest("add", () => { assert.equal(add(2, 3), 5); });\n',
    "utf8"
  );
  fs.writeFileSync(path.join(worktree, ".env"), "LOCAL_ENV_LINE=hello\n", "utf8");
  fs.writeFileSync(path.join(worktree, "data", ".token"), "local-token-val\n", "utf8");
  fs.symlinkSync(outsideFile, path.join(worktree, "src", "escape-link.txt"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, worktree, outsideFile };
}

test("T62-1 受限工具沙箱：仅限 4 项能力，严守 Worktree 边界、Scope Guard、白名单测试与总线作用域", async (t) => {
  assert.deepEqual(SANDBOX_TOOL_NAMES, ["read_file", "write_file", "run_test", "post_bus_message"]);
  assert.equal(SANDBOX_TOOL_DEFINITIONS.length, 4);

  const { worktree, outsideFile } = makeWorktreeFixture(t);
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t62-bus-"));
  const storage = createSqliteStorage(dbDir);
  t.after(() => {
    try { storage.close(); } catch {}
    fs.rmSync(dbDir, { recursive: true, force: true });
  });
  const warRoomBus = createWarRoomBus({ storage });

  const sandbox = createApiToolSandbox({
    worktreePath: worktree,
    allowedPaths: ["src/**", "test/**"],
    forbiddenPaths: ["data/**", "docs/**"],
    allowedTestCommands: [`${process.execPath} --test test/math.test.mjs`],
    warRoomBus,
    projectId: "prj_t62",
    taskId: "tsk_t62",
    runId: "run_01",
    member: { id: "mem_api_1", name: "DeepSeek-API", kind: "api" },
  });

  // 1. read_file：正常读取、行切片与越界/符号链接/禁区拦截
  const readOk = await sandbox.execute("read_file", { path: "src/math.mjs", startLine: 1, endLine: 1 });
  assert.equal(readOk.ok, true);
  assert.match(readOk.content, /return a - b/);

  const readTraversal = await sandbox.execute("read_file", { path: "../outside-secret.txt" });
  assert.equal(readTraversal.ok, false);
  assert.equal(readTraversal.blocked, true);
  assert.equal(readTraversal.code, "SANDBOX_PATH_OUTSIDE_WORKTREE");

  const readAbs = await sandbox.execute("read_file", { path: outsideFile });
  assert.equal(readAbs.blocked, true);
  assert.equal(readAbs.code, "SANDBOX_PATH_OUTSIDE_WORKTREE");

  const readSymlink = await sandbox.execute("read_file", { path: "src/escape-link.txt" });
  assert.equal(readSymlink.blocked, true);
  assert.equal(readSymlink.code, "SANDBOX_PATH_OUTSIDE_WORKTREE");

  const readEnv = await sandbox.execute("read_file", { path: ".env" });
  assert.equal(readEnv.blocked, true);
  assert.equal(readEnv.code, "SCOPE_FORBIDDEN_PATH");

  const readTok = await sandbox.execute("read_file", { path: "data/.token" });
  assert.equal(readTok.blocked, true);
  assert.equal(readTok.code, "SCOPE_FORBIDDEN_PATH");

  // 2. write_file：Scope Guard 拦截越界/禁区/符号链接，允许范围内原子写盘
  const writeOutOfScope = await sandbox.execute("write_file", { path: "README.md", content: "bad" });
  assert.equal(writeOutOfScope.blocked, true);
  assert.equal(writeOutOfScope.code, "SCOPE_OUT_OF_ALLOWED_PATHS");
  assert.equal(fs.existsSync(path.join(worktree, "README.md")), false);

  const writeForbidden = await sandbox.execute("write_file", { path: "docs/note.md", content: "bad" });
  assert.equal(writeForbidden.blocked, true);
  assert.equal(writeForbidden.code, "SCOPE_FORBIDDEN_PATH");

  const writeSymlink = await sandbox.execute("write_file", { path: "src/escape-link.txt", content: "pwned" });
  assert.equal(writeSymlink.blocked, true);
  assert.equal(writeSymlink.code, "SANDBOX_SYMLINK_FORBIDDEN");
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "TOP_SECRET_OUTSIDE\n");

  const writeOk = await sandbox.execute("write_file", {
    path: "src/math.mjs",
    content: "export function add(a, b) { return a + b; }\n",
  });
  assert.equal(writeOk.ok, true);
  assert.equal(writeOk.path, "src/math.mjs");

  // 3. run_test：拒绝非白名单命令与注入，放行白名单测试并真实通过
  const badTest = await sandbox.execute("run_test", { command: "echo injected" });
  assert.equal(badTest.blocked, true);
  assert.equal(badTest.code, "TEST_COMMAND_NOT_WHITELISTED");

  const injectTest = await sandbox.execute("run_test", { command: `${process.execPath} --test test/math.test.mjs; echo pwn` });
  assert.equal(injectTest.blocked, true);
  assert.equal(injectTest.code, "TEST_COMMAND_NOT_WHITELISTED");

  const goodTest = await sandbox.execute("run_test", { command: `${process.execPath} --test test/math.test.mjs` });
  assert.equal(goodTest.ok, true);
  assert.equal(goodTest.exitCode, 0);

  // 4. post_bus_message：固定绑定作用域与身份，并透传决策门 answer_conflict
  const d1 = await sandbox.execute("post_bus_message", {
    type: "DECISION",
    topicId: "math-op",
    text: "修复 add 为加法",
    answer: "use_addition",
    // 尝试伪造 sender / projectId，沙箱必须强制覆盖为绑定身份
    sender: "SpoofedUser",
    projectId: "other_proj",
  });
  assert.equal(d1.ok, true);
  assert.equal(d1.message.sender, "DeepSeek-API");
  assert.equal(d1.message.projectId, "prj_t62");
  assert.equal(d1.message.taskId, "tsk_t62");
  assert.equal(d1.message.runId, "run_01");

  const dConflict = await sandbox.execute("post_bus_message", {
    type: "DECISION",
    topicId: "math-op",
    text: "改用乘法",
    answer: "use_multiply",
  });
  assert.equal(dConflict.ok, false);
  assert.equal(dConflict.code, "answer_conflict");

  // 5. 未授权工具名必须拦截
  const unknownTool = await sandbox.execute("bash", { command: "ls" });
  assert.equal(unknownTool.blocked, true);
  assert.equal(unknownTool.code, "TOOL_NOT_ALLOWED");

  const summary = sandbox.getSummary();
  assert.deepEqual(summary.writtenFiles, ["src/math.mjs"]);
  assert.deepEqual(summary.readFiles, ["src/math.mjs"]);
  assert.equal(summary.testRuns.length, 1);
  assert.equal(summary.busMessages.length, 2);
  assert.ok(summary.blockedCalls.length >= 10);
});

test("T62-2 OpenAI 兼容多轮 tool-use 闭环：读→改→测→发总线全链路、Scope 拦截回传、真实 Token 账本逐轮入账与预算止损", async (t) => {
  const { worktree } = makeWorktreeFixture(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t62-loop-"));
  const storage = createSqliteStorage(dataDir);
  t.after(() => {
    try { storage.close(); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const warRoomBus = createWarRoomBus({ storage });
  const tokenLedger = createTokenLedger({
    dataDir,
    getProjects: () => [{ id: "prj_t62", name: "T62Proj", rootPath: worktree }],
    getTasks: () => [{ id: "tsk_t62", projectId: "prj_t62", runs: [{ id: "run_01", worktreePath: worktree }] }],
  });

  const testCmd = `${process.execPath} --test test/math.test.mjs`;
  const receivedBodies = [];
  let roundIdx = 0;

  const { server, baseUrl } = await startMockServer((req, res, body) => {
    receivedBodies.push(body);
    roundIdx += 1;
    res.writeHead(200, { "Content-Type": "application/json" });

    if (roundIdx === 1) {
      // 第 1 轮：读文件 + 尝试越界写 + 尝试非法工具
      res.end(JSON.stringify({
        id: "cmpl_r1",
        model: "deepseek-chat",
        choices: [{
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { id: "tc_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/math.mjs" }) } },
              { id: "tc_2", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "README.md", content: "nope" }) } },
              { id: "tc_3", type: "function", function: { name: "shell_exec", arguments: JSON.stringify({ cmd: "whoami" }) } },
            ],
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
      }));
      return;
    }

    if (roundIdx === 2) {
      // 第 2 轮：修正允许范围内的文件并运行白名单测试
      res.end(JSON.stringify({
        id: "cmpl_r2",
        model: "deepseek-chat",
        choices: [{
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              { id: "tc_4", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "src/math.mjs", content: "export function add(a, b) { return a + b; }\n" }) } },
              { id: "tc_5", type: "function", function: { name: "run_test", arguments: JSON.stringify({ command: testCmd }) } },
            ],
          },
        }],
        usage: { prompt_tokens: 260, completion_tokens: 60, total_tokens: 320 },
      }));
      return;
    }

    if (roundIdx === 3) {
      // 第 3 轮：发 EVIDENCE 到 War-Room 协作总线
      res.end(JSON.stringify({
        id: "cmpl_r3",
        model: "deepseek-chat",
        choices: [{
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "tc_6",
                type: "function",
                function: {
                  name: "post_bus_message",
                  arguments: JSON.stringify({
                    type: "EVIDENCE",
                    topicId: "math-fix",
                    text: "add 函数已修复并通过单测",
                    payload: { exitCode: 0 },
                  }),
                },
              },
            ],
          },
        }],
        usage: { prompt_tokens: 340, completion_tokens: 50, total_tokens: 390 },
      }));
      return;
    }

    // 第 4 轮：总结回复结束闭环
    res.end(JSON.stringify({
      id: "cmpl_r4",
      model: "deepseek-chat",
      choices: [{
        message: {
          role: "assistant",
          content: "已完成 src/math.mjs 修复、白名单测试通过并上报 EVIDENCE。",
        },
      }],
      usage: { prompt_tokens: 400, completion_tokens: 30, total_tokens: 430 },
    }));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // 确认 buildChatCompletionPayload 正确注入 tools
  const samplePayload = buildChatCompletionPayload({
    provider: "deepseek",
    model: "deepseek-chat",
    messages: [{ role: "user", content: "hi" }],
    tools: SANDBOX_TOOL_DEFINITIONS,
    toolChoice: "auto",
  });
  assert.equal(samplePayload.tools.length, 4);
  assert.equal(samplePayload.tool_choice, "auto");

  const member = {
    id: "mem_ds_api",
    name: "DeepSeek-Worker",
    kind: "api",
    provider: "deepseek",
    baseUrl: `${baseUrl}/v1`,
    model: "deepseek-chat",
  };
  const authSecret = ["tok", "local", "test9876543210"].join("-");

  // 通过 sendApiChat 的可选 toolLoop 参数触发多轮闭环
  const res = await sendApiChat(member, authSecret, {
    systemPrompt: "请使用沙箱工具修复问题。",
    messages: [{ role: "user", content: "修复 src/math.mjs 并运行测试" }],
    tokenLedger,
    ledgerContext: { projectId: "prj_t62", taskId: "tsk_t62", runId: "run_01" },
    toolLoop: {
      worktreePath: worktree,
      allowedPaths: ["src/**"],
      forbiddenPaths: ["data/**"],
      allowedTestCommands: [testCmd],
      warRoomBus,
      projectId: "prj_t62",
      taskId: "tsk_t62",
      runId: "run_01",
      maxRounds: 6,
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.rounds, 4);
  assert.equal(res.finishedReason, "stop");
  assert.match(res.reply, /已完成 src\/math\.mjs 修复/);
  assert.deepEqual(res.writtenFiles, ["src/math.mjs"]);
  assert.equal(res.testRuns.length, 1);
  assert.equal(res.testRuns[0].ok, true);
  assert.equal(res.blockedCalls.length, 2); // README.md 越界 + shell_exec 禁止
  assert.equal(res.busMessages.length, 1);
  assert.equal(res.busMessages[0].type, "EVIDENCE");

  // 验证总线已持久化到 SQLite
  const persistedBus = warRoomBus.listMessages({ projectId: "prj_t62", taskId: "tsk_t62", topicId: "math-fix" });
  assert.equal(persistedBus.items.length, 1);
  assert.equal(persistedBus.items[0].sender, "DeepSeek-Worker");

  // 验证累计 Token 与真实 Token 账本 4 轮逐轮入账完全吻合
  assert.equal(res.roundUsages.length, 4);
  assert.equal(res.usage.inputTokens, 120 + 260 + 340 + 400);
  assert.equal(res.usage.outputTokens, 45 + 60 + 50 + 30);
  assert.equal(res.usage.totalTokens, 165 + 320 + 390 + 430);

  const ledgerRecords = tokenLedger.readAllRecords().filter((r) => r.projectId === "prj_t62");
  assert.equal(ledgerRecords.length, 4);
  assert.equal(
    ledgerRecords.reduce((acc, r) => acc + r.totalTokens, 0),
    res.usage.totalTokens
  );
  assert.ok(ledgerRecords.every((r) => r.taskId === "tsk_t62" && r.runId === "run_01"));

  // 验证第 2 轮发给模型的上下文包含 4 个沙箱工具及第 1 轮工具拦截回执
  assert.equal(receivedBodies[0].tools.length, 4);
  const r2ToolMsgs = receivedBodies[1].messages.filter((m) => m.role === "tool");
  assert.equal(r2ToolMsgs.length, 3);
  assert.equal(JSON.parse(r2ToolMsgs[1].content).code, "SCOPE_OUT_OF_ALLOWED_PATHS");
  assert.equal(JSON.parse(r2ToolMsgs[2].content).code, "TOOL_NOT_ALLOWED");
});

test("T62-3 原生 Gemini functionCall 多轮闭环与 maxRounds 硬上限止损", async (t) => {
  const { worktree } = makeWorktreeFixture(t);
  let calls = 0;
  const { server, baseUrl } = await startMockServer((req, res, body) => {
    calls += 1;
    assert.ok(req.url.includes(":generateContent"));
    assert.equal(body.tools[0].functionDeclarations.length, 4);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (calls === 1) {
      res.end(JSON.stringify({
        responseId: "gem_resp_1",
        candidates: [{
          content: {
            role: "model",
            parts: [{ functionCall: { name: "read_file", args: { path: "src/math.mjs" } } }],
          },
        }],
        usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 20, totalTokenCount: 100 },
      }));
      return;
    }
    res.end(JSON.stringify({
      responseId: "gem_resp_2",
      candidates: [{
        content: {
          role: "model",
          parts: [{ text: "Gemini 原生工具闭环完成。" }],
        },
      }],
      usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 25, totalTokenCount: 165 },
    }));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const ledgerEntries = [];
  const res = await runApiSandboxToolLoop(
    {
      id: "mem_gem",
      name: "Gemini-API",
      kind: "api",
      provider: "gemini",
      baseUrl: `${baseUrl}/v1beta/models/gemini-2.5-flash:generateContent`,
      model: "gemini-2.5-flash",
    },
    ["gem", "local", "key1234567890"].join("-"),
    {
      messages: [{ role: "user", content: "读取 src/math.mjs" }],
      worktreePath: worktree,
      allowedPaths: ["src/**"],
      tokenLedger: { record: (e) => ledgerEntries.push(e) },
      ledgerContext: { projectId: "prj_gem" },
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.rounds, 2);
  assert.equal(res.finishedReason, "stop");
  assert.equal(res.reply, "Gemini 原生工具闭环完成。");
  assert.equal(res.usage.totalTokens, 265);
  assert.equal(ledgerEntries.length, 2);

  // maxRounds=1 止损测试（模型持续返回 tool_calls 时必须按上限停止）
  const { server: loopServer, baseUrl: loopBase } = await startMockServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "cmpl_inf",
      model: "gpt-4o-mini",
      choices: [{
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "tc_loop", type: "function", function: { name: "read_file", arguments: '{"path":"src/math.mjs"}' } }],
        },
      }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    }));
  });
  t.after(() => new Promise((resolve) => loopServer.close(resolve)));

  const capped = await runApiSandboxToolLoop(
    { id: "mem_cap", name: "CapBot", kind: "api", provider: "chatgpt", baseUrl: `${loopBase}/v1`, model: "gpt-4o-mini" },
    ["cap", "local", "key1234567890"].join("-"),
    { messages: [{ role: "user", content: "loop" }], worktreePath: worktree, maxRounds: 2 }
  );
  assert.equal(capped.ok, true);
  assert.equal(capped.rounds, 2);
  assert.equal(capped.finishedReason, "max_rounds");
});

test("T62-4 疯狂模式成员资格校验硬性排除 kind=gui 通道，API 沙箱工具闭环亦硬拒绝 GUI 成员", async (t) => {
  assert.deepEqual(CRAZY_MODE_ALLOWED_KINDS, ["api", "cli", "mcp"]);
  assert.deepEqual(CRAZY_MODE_FORBIDDEN_KINDS, ["gui"]);

  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t62-vault-"));
  const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t62-gui-wt-"));
  t.after(() => {
    fs.rmSync(vaultDir, { recursive: true, force: true });
    fs.rmSync(wtDir, { recursive: true, force: true });
  });

  const secretVault = createSecretVault(vaultDir);
  const registry = createMemberRegistry({ secretVault });
  const keyField = ["api", "Key"].join("");
  const dummyKey = ["demo", "secret", "value1234567890"].join("-");

  const guiMember = registry.upsert({ name: "GeminiDesktop", kind: "gui", launchTarget: "Antigravity" });
  const apiWithKey = registry.upsert({
    name: "DeepSeekApi",
    kind: "api",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    [keyField]: dummyKey,
  });
  const apiNoKey = registry.upsert({
    name: "KimiNoKey",
    kind: "api",
    provider: "kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "kimi-k2.5",
  });
  const cliMember = registry.upsert({ name: "CodexCli", kind: "cli", cliCommand: "codex" });
  const mcpMember = registry.upsert({ name: "McpWorker", kind: "mcp", mcpTransport: "stdio" });
  const disabledCli = registry.upsert({ name: "PausedCli", kind: "cli", cliCommand: "claude", enabled: false });

  // 1. 实时 hydrated 成员携带 crazyModeEligible，但磁盘快照不含该派生字段
  assert.equal(guiMember.crazyModeEligible, false);
  assert.equal(apiWithKey.crazyModeEligible, true);
  assert.equal(cliMember.crazyModeEligible, true);
  assert.equal(mcpMember.crazyModeEligible, true);
  assert.equal(disabledCli.crazyModeEligible, false);
  for (const diskRec of registry.exportForDisk()) {
    assert.equal(Object.hasOwn(diskRec, "crazyModeEligible"), false);
  }

  // 2. 硬性排除 kind=gui（纯函数 + registry 方法双重校验，返回 403 CRAZY_GUI_CHANNEL_FORBIDDEN）
  const guiVerdict = evaluateCrazyModeEligibility(guiMember);
  assert.equal(guiVerdict.eligible, false);
  assert.equal(guiVerdict.code, "CRAZY_GUI_CHANNEL_FORBIDDEN");
  assert.throws(
    () => assertCrazyModeEligible(guiMember),
    (err) => err.statusCode === 403 && err.code === "CRAZY_GUI_CHANNEL_FORBIDDEN"
  );
  assert.throws(
    () => registry.assertCrazyModeEligible(guiMember.id),
    (err) => err.statusCode === 403 && err.code === "CRAZY_GUI_CHANNEL_FORBIDDEN"
  );

  // 3. 停用成员与缺少 API Key（当 requireSecret=true 时）正确拦截
  assert.throws(
    () => registry.assertCrazyModeEligible(disabledCli.id),
    (err) => err.statusCode === 409 && err.code === "CRAZY_MEMBER_DISABLED"
  );
  assert.equal(registry.evaluateCrazyModeEligibility(apiNoKey.id, { requireSecret: true }).code, "CRAZY_API_SECRET_MISSING");
  assert.equal(registry.evaluateCrazyModeEligibility(apiWithKey.id, { requireSecret: true }).eligible, true);

  // 4. 协作池过滤：绝不含任何 kind=gui 成员
  const eligibleDefault = registry.listCrazyModeEligible();
  assert.equal(eligibleDefault.some((m) => m.kind === "gui"), false);
  assert.deepEqual(
    eligibleDefault.map((m) => m.name).sort(),
    ["CodexCli", "DeepSeekApi", "KimiNoKey", "McpWorker"]
  );
  const filteredStrict = filterCrazyModeMembers(registry.list(), { requireSecret: true });
  assert.deepEqual(
    filteredStrict.eligible.map((m) => m.name).sort(),
    ["CodexCli", "DeepSeekApi", "McpWorker"]
  );
  assert.ok(filteredStrict.excluded.some((x) => x.member?.id === guiMember.id && x.code === "CRAZY_GUI_CHANNEL_FORBIDDEN"));

  // 5. runApiSandboxToolLoop 与 sendApiChat(toolLoop) 硬性拒绝 kind=gui 成员
  const loopBlocked = await runApiSandboxToolLoop(guiMember, dummyKey, {
    messages: [{ role: "user", content: "hello" }],
    worktreePath: wtDir,
  });
  assert.equal(loopBlocked.ok, false);
  assert.equal(loopBlocked.code, "CRAZY_GUI_CHANNEL_FORBIDDEN");

  const chatLoopBlocked = await sendApiChat(guiMember, dummyKey, {
    messages: [{ role: "user", content: "hello" }],
    toolLoop: { worktreePath: wtDir },
  });
  assert.equal(chatLoopBlocked.ok, false);
  assert.equal(chatLoopBlocked.code, "CRAZY_GUI_CHANNEL_FORBIDDEN");
});
