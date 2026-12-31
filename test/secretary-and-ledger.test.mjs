import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import {
  MAINSTREAM_PROVIDERS,
  THINKING_LEVELS,
  buildChatCompletionPayload,
  detectProviderFromConfig,
  isNativeGeminiBaseUrl,
  normalizeApiUsage,
} from "../server/orchestrator/adapters/api-client.mjs";
import { createTokenLedger } from "../server/ledger/index.mjs";
import { evaluateReplyTruthfulness } from "../server/secretary/digest.mjs";

function initTempGitProject(prefix = "ps-m6-proj-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.js"), "export const version = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

let apiToken = "";
async function apiFetch(baseUrl, method, pathname, body = null) {
  const headers = {};
  if (apiToken) headers["x-ps-token"] = apiToken;
  if (body !== null) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json();
  return { status: resp.status, data };
}

test("多厂商模型与思考强度映射：覆盖 DeepSeek / Kimi / Gemini / ChatGPT 四大主流厂商", () => {
  assert.deepEqual(THINKING_LEVELS, ["none", "low", "medium", "high"]);
  for (const vendor of ["deepseek", "kimi", "gemini", "chatgpt", "custom"]) {
    assert.ok(MAINSTREAM_PROVIDERS[vendor], `缺少厂商预设: ${vendor}`);
  }

  assert.equal(detectProviderFromConfig({ baseUrl: "https://api.deepseek.com/v1" }), "deepseek");
  assert.equal(detectProviderFromConfig({ baseUrl: "https://api.moonshot.cn/v1" }), "kimi");
  assert.equal(detectProviderFromConfig({ baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" }), "gemini");
  assert.equal(detectProviderFromConfig({ baseUrl: "https://api.openai.com/v1" }), "chatgpt");
  assert.equal(isNativeGeminiBaseUrl("https://generativelanguage.googleapis.com/v1beta"), true);
  assert.equal(isNativeGeminiBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai"), false);

  // ChatGPT (OpenAI) 推理模型自动采用 max_completion_tokens + reasoning_effort
  const gpt5Payload = buildChatCompletionPayload({
    provider: "chatgpt",
    model: "gpt-5.4",
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 800,
    thinkingLevel: "high",
  });
  assert.equal(gpt5Payload.max_completion_tokens, 800);
  assert.equal(gpt5Payload.max_tokens, undefined);
  assert.equal(gpt5Payload.reasoning_effort, "high");

  // Kimi K2.5 支持思考开关 thinking: { type: "enabled" | "disabled" }
  const kimiOff = buildChatCompletionPayload({
    provider: "kimi",
    model: "kimi-k2.5",
    messages: [{ role: "user", content: "hi" }],
    thinkingLevel: "none",
  });
  assert.deepEqual(kimiOff.thinking, { type: "disabled" });
  const kimiOn = buildChatCompletionPayload({
    provider: "kimi",
    model: "kimi-k2.5",
    messages: [{ role: "user", content: "hi" }],
    thinkingLevel: "medium",
  });
  assert.deepEqual(kimiOn.thinking, { type: "enabled" });

  // Gemini OpenAI 兼容层支持 reasoning_effort
  const geminiPayload = buildChatCompletionPayload({
    provider: "gemini",
    model: "gemini-2.5-flash",
    messages: [{ role: "user", content: "hi" }],
    thinkingLevel: "low",
    responseFormat: "json_object",
  });
  assert.equal(geminiPayload.reasoning_effort, "low");
  assert.deepEqual(geminiPayload.response_format, { type: "json_object" });

  // Usage 提取与无 usage 时的 approximate 保守估算兜底
  const exact = normalizeApiUsage({
    prompt_tokens: 120,
    completion_tokens: 80,
    completion_tokens_details: { reasoning_tokens: 30 },
    prompt_tokens_details: { cached_tokens: 40 },
    total_tokens: 200,
  });
  assert.equal(exact.approximate, false);
  assert.equal(exact.reasoningTokens, 30);
  assert.equal(exact.cachedTokens, 40);

  const approx = normalizeApiUsage(null, { promptText: "你好世界", replyText: "收到回复" });
  assert.equal(approx.approximate, true);
  assert.ok(approx.totalTokens > 0);
});

test("Token 账本与真实性守门单元测试：按工程归因、requestId 去重与识破虚假完成声明", () => {
  const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ledger-unit-"));
  const ledger = createTokenLedger({ dataDir: ledgerDir });

  const r1 = ledger.recordUsage({
    requestId: "req_sec_001",
    projectId: "prj_alpha",
    projectName: "AlphaRepo",
    cwd: "/tmp/alpha",
    client: "secretary-api",
    provider: "deepseek",
    model: "deepseek-chat",
    thinkingLevel: "none",
    phase: "plan",
    usage: { inputTokens: 1000, outputTokens: 200, cachedTokens: 500, totalTokens: 1200 },
  });
  assert.equal(r1.deduped, false);

  // 相同 requestId 重放必须被精准去重
  const rDup = ledger.recordUsage({
    requestId: "req_sec_001",
    projectId: "prj_alpha",
    projectName: "AlphaRepo",
    client: "secretary-api",
    provider: "deepseek",
    model: "deepseek-chat",
    usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
  });
  assert.equal(rDup.deduped, true);

  ledger.recordUsage({
    requestId: "req_exec_002",
    projectId: "prj_alpha",
    projectName: "AlphaRepo",
    cwd: "/tmp/alpha",
    client: "GPT-Worker",
    provider: "chatgpt",
    model: "gpt-5.4",
    thinkingLevel: "medium",
    phase: "chat",
    usage: { inputTokens: 3000, outputTokens: 1800, reasoningTokens: 600, totalTokens: 4800 },
  });

  const cnySum = ledger.getSummary({ projectId: "prj_alpha" });
  assert.equal(cnySum.currency, "CNY");
  assert.equal(cnySum.totals.calls, 2);
  assert.equal(cnySum.totals.totalTokens, 6000);
  assert.equal(cnySum.totals.secretaryTokens, 1200);
  assert.equal(cnySum.totals.executionTokens, 4800);
  assert.equal(cnySum.totals.secretarySharePct, 20);

  ledger.updateConfig({ currency: "USD" });
  const usdSum = ledger.getSummary({ projectId: "prj_alpha" });
  assert.equal(usdSum.currency, "USD");
  assert.equal(usdSum.symbol, "$");
  assert.ok(usdSum.totals.displayCost > 0);

  // 真实性守门：写任务 AI 声称“已完成修复”但 Git 0 改动 -> unsubstantiated_claim 且禁止勾选完成
  const fakeClaim = evaluateReplyTruthfulness({
    mode: "write",
    replyText: "我已经完成了代码修改并全部修复完毕！",
    changedFiles: [],
    outOfScopeFiles: [],
  });
  assert.equal(fakeClaim.verdict, "unsubstantiated_claim");
  assert.equal(fakeClaim.canMarkTaskDone, false);

  const realEdit = evaluateReplyTruthfulness({
    mode: "write",
    replyText: "已更新 src/app.js 的版本号导出。",
    changedFiles: ["src/app.js"],
    outOfScopeFiles: [],
  });
  assert.equal(realEdit.verdict, "verified_complete");
  assert.equal(realEdit.canMarkTaskDone, true);
});

test("M6-P0 端到端闭环：秘书配置/Gemini原生与OpenAI握手、三档主权路由、JSON修复重试、虚假完成拦截与Token账本", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m6-e2e-data-"));
  const repoDir = initTempGitProject();

  let secretaryCalls = 0;
  let workerCalls = 0;
  let injectBadJsonOnce = false;
  const capturedPayloads = [];

  const mockUpstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody ? JSON.parse(rawBody) : {};

    // 1. 远端模型发现端点 (OpenAI /models 与 Gemini /v1beta/models)
    if (req.method === "GET" && req.url.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }, { id: "gpt-5.4" }] }));
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/v1beta/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash" }] }));
      return;
    }

    // 2. 原生 Gemini :generateContent 协议验证（含 thinkingConfig.thinkingBudget）
    if (req.method === "POST" && req.url.includes(":generateContent")) {
      capturedPayloads.push({ endpoint: req.url, headers: req.headers, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          responseId: "gem_native_001",
          candidates: [{ content: { parts: [{ text: "pong-gemini-native" }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, thoughtsTokenCount: 12, totalTokenCount: 26 },
        })
      );
      return;
    }

    // 3. OpenAI 兼容 /chat/completions（同时承载秘书 L1 与执行成员 WorkerAI）
    if (req.method === "POST" && req.url.endsWith("/chat/completions")) {
      capturedPayloads.push({ endpoint: req.url, body });

      // 握手探测 (max_tokens === 1 或 max_completion_tokens === 16)
      const userMsg = String(body.messages?.[body.messages.length - 1]?.content || "");
      if (userMsg === "ping") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: `hs_${Date.now()}`,
            model: body.model,
            choices: [{ index: 0, message: { role: "assistant", content: "pong" } }],
            usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
          })
        );
        return;
      }

      // 执行 AI 成员 (model === "worker-coder")
      if (body.model === "worker-coder") {
        workerCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: `wk_req_${workerCalls}`,
            model: "worker-coder",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  // 故意声称“已全部修改完成”但不改动磁盘任何文件，用于检验真实性护栏
                  content: "我已经完成了 src/app.js 的修改并全部修复完毕！",
                },
              },
            ],
            usage: { prompt_tokens: 90, completion_tokens: 35, total_tokens: 125 },
          })
        );
        return;
      }

      // 秘书 Agent 大脑调用
      secretaryCalls += 1;
      let content;
      if (injectBadJsonOnce) {
        injectBadJsonOnce = false;
        content = "抱歉，我忘了输出合法 JSON：{ broken_json ";
      } else if (String(body.messages?.[0]?.content || "").includes("JSON 格式修复器")) {
        content = JSON.stringify({
          intent: "coding",
          confidence: 0.92,
          delegationMode: "delegate",
          suggestedMember: "WorkerAI",
          rationale: "交由 WorkerAI 在隔离工作区完成代码修改",
          refinedPrompt: "请修改 src/app.js 导出 version = 2",
          fileRefs: ["src/app.js"],
          requiresPreApproval: false,
          steps: [
            {
              stepId: "s1",
              member: "WorkerAI",
              mode: "write",
              dependsOn: [],
              promptTemplate: "请修改 src/app.js 导出 version = 2",
            },
          ],
          uiActions: [],
        });
      } else {
        content = JSON.stringify({
          intent: "review",
          confidence: 0.91,
          delegationMode: "suggest",
          suggestedMember: "WorkerAI",
          rationale: "代码分析任务适合派发给 WorkerAI",
          refinedPrompt: "请只读分析 #src/app.js 的模块导出结构",
          fileRefs: ["src/app.js"],
          requiresPreApproval: false,
          steps: [
            {
              stepId: "s1",
              member: "WorkerAI",
              mode: "read",
              dependsOn: [],
              promptTemplate: "请只读分析 #src/app.js 的模块导出结构",
            },
          ],
          uiActions: [],
        });
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: `sec_req_${secretaryCalls}`,
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content } }],
          usage: {
            prompt_tokens: 210,
            completion_tokens: 95,
            completion_tokens_details: { reasoning_tokens: 20 },
            total_tokens: 305,
          },
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const mockPort = mockUpstream.address().port;

  const app = createSecretaryApp({ port: 0, dataDir: tmpData, dryRunLaunch: true }, "external-api");
  const info = await app.start();
  apiToken = info.token;
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    // 登记本地测试工程与执行成员 WorkerAI
    const projRes = await apiFetch(baseUrl, "POST", "/api/projects", {
      name: "M6TestRepo",
      rootPath: repoDir,
    });
    assert.equal(projRes.status, 201);
    const projectId = projRes.data.project.id;

    const taskRes = await apiFetch(baseUrl, "POST", `/api/projects/${projectId}/tasks`, {
      title: "升级版本号导出",
      status: "ready",
      contract: { goal: "修改 src/app.js", allowedPaths: ["src/"] },
    });
    assert.equal(taskRes.status, 201);
    const taskId = taskRes.data.task.id;

    const memRes = await apiFetch(baseUrl, "POST", "/api/members", {
      name: "WorkerAI",
      kind: "api",
      provider: "chatgpt",
      thinkingLevel: "medium",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: "worker-coder",
      apiKey: "sk-worker-secret-key-999999",
    });
    assert.equal(memRes.status, 201);
    assert.equal(memRes.data.member.provider, "chatgpt");
    assert.equal(memRes.data.member.thinkingLevel, "medium");

    // A. 测试原生 Gemini v1beta 秘书握手（验证 x-goog-api-key 且绝不回传明文密钥）
    const gemHs = await apiFetch(baseUrl, "POST", "/api/secretary/handshake", {
      enabled: true,
      provider: "gemini",
      baseUrl: `http://127.0.0.1:${mockPort}/v1beta/models/gemini-2.5-flash:generateContent`,
      model: "gemini-2.5-flash",
      thinkingLevel: "low",
      apiKey: "AIzaSySecretGeminiKeyForTest123456",
    });
    assert.equal(gemHs.status, 200);
    assert.equal(gemHs.data.handshake.ok, true);
    assert.equal(gemHs.data.config.hasApiKey, true);
    assert.equal(gemHs.data.config.apiKey, undefined);

    // B. 切换秘书为 OpenAI 兼容端点（建议档 + medium 思考强度）并拉取远端模型列表
    const secSave = await apiFetch(baseUrl, "POST", "/api/secretary/handshake", {
      enabled: true,
      defaultDelegationMode: "suggest",
      directBypass: true,
      provider: "chatgpt",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: "gpt-5.4",
      thinkingLevel: "medium",
      apiKey: "sk-secretary-secret-key-888888",
    });
    assert.equal(secSave.status, 200);
    assert.equal(secSave.data.handshake.ok, true);

    const modelsRes = await apiFetch(baseUrl, "POST", "/api/secretary/models", {});
    assert.equal(modelsRes.status, 200);
    assert.ok(modelsRes.data.models.some((m) => m.id === "gpt-5.4"));

    // C. 主权红线 1：显式 @WorkerAI 必须 0ms 直通，秘书调用次数保持 0！
    const beforeSecCalls = secretaryCalls;
    const directSend = await apiFetch(baseUrl, "POST", "/api/command/send", {
      projectId,
      selectedTaskId: taskId,
      message: "@WorkerAI 你好",
      mode: "discuss",
    });
    assert.equal(directSend.status, 200);
    assert.equal(secretaryCalls, beforeSecCalls, "显式 @成员 绝不可经过秘书 L1 调用");
    assert.equal(workerCalls, 1);

    // D. 主权红线 2：无 @ 消息在建议档下仅返回 suggestion_card，绝不私自触发下游 WorkerAI
    const suggestSend = await apiFetch(baseUrl, "POST", "/api/command/send", {
      projectId,
      selectedTaskId: taskId,
      message: "帮我看看 src/app.js 的导出结构",
      mode: "discuss",
    });
    assert.equal(suggestSend.status, 200);
    assert.equal(suggestSend.data.status, "awaiting_confirm");
    assert.equal(suggestSend.data.replyMessage.secretaryCard.cardType, "suggestion_card");
    assert.equal(workerCalls, 1, "建议档未点确认前严禁私自调用下游 AI");

    // 用户点击建议卡「确认派发」（只读通道不建 git worktree）
    const turnId1 = suggestSend.data.turnId;
    const confirmRead = await apiFetch(baseUrl, "POST", `/api/secretary/turn/${turnId1}/confirm`, {
      targetMember: "WorkerAI",
    });
    assert.equal(confirmRead.status, 200);
    assert.equal(workerCalls, 2);
    assert.equal(confirmRead.data.digest.steps[0].mode, "read");
    const taskAfterRead = await apiFetch(baseUrl, "GET", `/api/projects/${projectId}/tasks`);
    const tNode = taskAfterRead.data.tasks.find((t) => t.id === taskId);
    assert.equal(tNode.runs.length, 0, "只读问答通道不应创建重型 Git Worktree");

    // E. 放权档 (@秘书) + 首次非法 JSON 自动 repair 重试 + 写任务 0 Git Diff 虚假完成拦截
    injectBadJsonOnce = true;
    const delegateSend = await apiFetch(baseUrl, "POST", "/api/command/send", {
      projectId,
      selectedTaskId: taskId,
      message: "@秘书 帮我把 src/app.js 的 version 改成 2",
      mode: "develop",
    });
    assert.equal(delegateSend.status, 200);
    assert.ok(delegateSend.data.digest, "应经过 1 次 repair 修复后成功执行并产出 digest");
    assert.equal(delegateSend.data.digest.verdict, "unsubstantiated_claim");
    assert.equal(delegateSend.data.digest.canMarkTaskDone, false);
    assert.match(delegateSend.data.digest.verdictLabel, /无真实变更证据/);

    // F. 验证 Token 账本：精确区分当前工程下的秘书开销与执行 AI 消耗
    const ledgerRes = await apiFetch(baseUrl, "GET", `/api/ledger/summary?projectId=${projectId}`);
    assert.equal(ledgerRes.status, 200);
    assert.ok(ledgerRes.data.totals.secretaryTokens > 0);
    assert.ok(ledgerRes.data.totals.executionTokens > 0);
    assert.equal(ledgerRes.data.byProject.length, 1);
    assert.equal(ledgerRes.data.byProject[0].projectId, projectId);
    assert.equal(ledgerRes.data.byProject[0].projectName, "M6TestRepo");
  } finally {
    await app.stop();
    mockUpstream.closeAllConnections?.();
    await new Promise((r) => mockUpstream.close(r));
  }
});
