import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import { createTokenLedger } from "../server/ledger/index.mjs";
import { runApiSandboxToolLoop, sendApiChat } from "../server/orchestrator/adapters/api-client.mjs";
import {
  CRAZY_ROLES,
  createCrazyScheduler,
} from "../server/orchestrator/crazy-scheduler.mjs";
import {
  assertCrazyModeEligible,
  createMemberRegistry,
  evaluateCrazyModeEligibility,
  filterCrazyModeMembers,
} from "../server/orchestrator/members.mjs";
import { createMergeTransactions } from "../server/orchestrator/merge-transaction.mjs";
import { createSecretVault } from "../server/orchestrator/secret-vault.mjs";
import { createSqliteStorage } from "../server/orchestrator/sqlite-storage.mjs";
import { createWarRoomBus, WAR_ROOM_CONFLICT_CODE } from "../server/orchestrator/war-room-bus.mjs";
import { isCrazySandboxBranch } from "../server/orchestrator/worktree.mjs";
import {
  buildSandboxDiffEntry,
  deriveRoleCards,
  filterEligibleCrazyMembers,
  groupMessagesByTopic,
  validateGuardrailConfig,
} from "../web/console/crazy-warroom.js";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=T65E2E", "-c", "user.email=t65-e2e@example.invalid", ...args],
    { cwd, encoding: "utf8" }
  ).trim();
}

function startOfflineMockVendor(t, vendorName, responder) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try { body = JSON.parse(raw); } catch {}
    requests.push({ method: req.method, url: req.url, body });
    const result = await responder(body, requests.length, req);
    res.writeHead(result?.status || 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result?.body || result));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      t.after(() => new Promise((done) => server.close(() => done())));
      resolve({
        vendorName,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        requests,
      });
    });
  });
}

function makeGitFixture(t, prefix = "ps-t65-e2e-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "crazy-e2e-fixture",
      version: "1.0.0",
      scripts: { test: `${process.execPath} test/check-billing.mjs` },
    }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, "src", "billing.mjs"),
    "export function totalCents(items) {\n  return items.reduce((acc, v) => acc - v, 0);\n}\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repo, "test", "check-billing.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { totalCents } from "../src/billing.mjs";',
      "assert.equal(totalCents([120, 380, 50]), 550);",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(path.join(repo, "README.md"), "# Fixture\n", "utf8");
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "ProjectShow Test");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "chore: init billing fixture");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repo, dataDir, baseCommit: git(repo, "rev-parse", "HEAD") };
}

async function httpJson(base, token, method, route, body) {
  const resp = await fetch(`${base}${route}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: resp.status, data: await resp.json() };
}

test("T65-1 离线多厂商子 Agent 全链路闭环：立项→讨论→决策→API沙箱工具编码→评审→沙箱合入→人工审阅合入主干", async (t) => {
  const { repo, dataDir, baseCommit } = makeGitFixture(t, "ps-t65-full-");
  const verifyCmd = `${process.execPath} test/check-billing.mjs`;
  const offlineCred = "offline-mock-credential-001";

  // 1. 启动 4 个离线 Mock 多厂商 OpenAI 兼容端点（DeepSeek / Kimi / ChatGPT / Gemini）
  const deepseekChair = await startOfflineMockVendor(t, "deepseek", (_body, callNum) => ({
    id: `ds_chair_${callNum}`,
    model: "deepseek-chat",
    choices: [{
      message: {
        role: "assistant",
        content: JSON.stringify(
          callNum === 1
            ? {
                planSummary: "采用整数分（cents）累加修复 totalCents 并补充负数边界单测",
                decisionAnswer: "use_integer_cents_sum",
                subtasks: [{
                  id: "sub_fix_billing",
                  title: "修复 billing 整数累加",
                  goal: "修复 src/billing.mjs 中 totalCents 并确保 test/billing.test.mjs 通过",
                  allowedPaths: ["src/**", "test/**"],
                  forbiddenPaths: ["data/**", "README.md"],
                  verifyCommands: [verifyCmd],
                }],
              }
            : { planSummary: "第 2 轮继续推进 sub_fix_billing 返工修复" }
        ),
      },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
  }));

  let workerAttempt = 0;
  const kimiWorker = await startOfflineMockVendor(t, "kimi", (body) => {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const toolMsgs = msgs.filter((m) => m.role === "tool");

    // 尝试 1（第 1 轮）：读文件 → 故意越界写 README.md（触发 Scope Guard）→ 故意跑非白名单命令 → 写入含 bug 代码触发预检失败
    if (workerAttempt === 1) {
      if (toolMsgs.length === 0) {
        return {
          id: "kimi_a1_r1",
          model: "kimi-k2",
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "tc_1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "src/billing.mjs" }) } },
                { id: "tc_2", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "README.md", content: "unauthorized" }) } },
                { id: "tc_3", type: "function", function: { name: "run_test", arguments: JSON.stringify({ command: "echo forbidden" }) } },
              ],
            },
            finish_reason: "tool_calls",
          }],
          usage: { prompt_tokens: 150, completion_tokens: 55, total_tokens: 205 },
        };
      }
      if (toolMsgs.length === 3) {
        return {
          id: "kimi_a1_r2",
          model: "kimi-k2",
          choices: [{
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc_4",
                  type: "function",
                  function: {
                    name: "write_file",
                    arguments: JSON.stringify({
                      path: "src/billing.mjs",
                      content: "export function totalCents(items) {\n  return items.reduce((acc, v) => acc + v * 2, 0);\n}\n",
                    }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          }],
          usage: { prompt_tokens: 180, completion_tokens: 50, total_tokens: 230 },
        };
      }
      return {
        id: "kimi_a1_r3",
        model: "kimi-k2",
        choices: [{ message: { role: "assistant", content: "第 1 轮初步修改完成（尚未通过单测）。" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 160, completion_tokens: 30, total_tokens: 190 },
      };
    }

    // 尝试 2（返工轮）：写入正确实现 + 扩展测试 + 运行白名单测试 + 向 War-Room 发送 EVIDENCE
    if (toolMsgs.length === 0) {
      return {
        id: "kimi_a2_r1",
        model: "kimi-k2",
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "tc_5",
                type: "function",
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({
                    path: "src/billing.mjs",
                    content: "export function totalCents(items) {\n  return items.reduce((acc, v) => acc + Number(v || 0), 0);\n}\n",
                  }),
                },
              },
              {
                id: "tc_6",
                type: "function",
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({
                    path: "test/check-billing.mjs",
                    content: [
                      'import assert from "node:assert/strict";',
                      'import { totalCents } from "../src/billing.mjs";',
                      "assert.equal(totalCents([120, 380, 50]), 550);",
                      "assert.equal(totalCents([]), 0);",
                      "",
                    ].join("\n"),
                  }),
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 210, completion_tokens: 90, total_tokens: 300 },
      };
    }
    if (toolMsgs.length === 2) {
      return {
        id: "kimi_a2_r2",
        model: "kimi-k2",
        choices: [{
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "tc_7", type: "function", function: { name: "run_test", arguments: JSON.stringify({ command: verifyCmd }) } },
              {
                id: "tc_8",
                type: "function",
                function: {
                  name: "post_bus_message",
                  arguments: JSON.stringify({
                    type: "EVIDENCE",
                    topicId: "crazy_e2e_full:sub_fix_billing",
                    text: "白名单单测 billing.test.mjs 全部通过",
                  }),
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        }],
        usage: { prompt_tokens: 220, completion_tokens: 60, total_tokens: 280 },
      };
    }
    return {
      id: "kimi_a2_r3",
      model: "kimi-k2",
      choices: [{ message: { role: "assistant", content: "已完成返工修复并通过全部白名单测试。" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 },
    };
  });

  const chatgptCritic = await startOfflineMockVendor(t, "chatgpt", (_body, callNum) => ({
    id: `gpt_critic_${callNum}`,
    model: "gpt-4o",
    choices: [{
      message: {
        role: "assistant",
        content: JSON.stringify(
          callNum === 1
            ? { outcome: "PASS", summary: "模拟误放行：应被 prereview-probe 失败门禁强制降级为 REWORK" }
            : { outcome: "PASS", summary: "prereview-probe 三项实证全绿，判定 VERDICT=PASS" }
        ),
      },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 110, completion_tokens: 45, total_tokens: 155 },
  }));

  const geminiChronicler = await startOfflineMockVendor(t, "gemini", (_body, callNum) => ({
    id: `gem_chron_${callNum}`,
    model: "gemini-2.5-flash",
    choices: [{
      message: {
        role: "assistant",
        content: JSON.stringify({
          summary: "离线多厂商 4 角色全链路闭环完成，已合入隔离沙箱分支，待人工复核合入 main。",
        }),
      },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 90, completion_tokens: 35, total_tokens: 125 },
  }));

  // 2. 组装真实底座：SQLite + War-Room Bus + Token Ledger + SecretVault + MergeManager + CrazyScheduler
  const storage = createSqliteStorage(dataDir);
  const secretVault = createSecretVault(dataDir);
  const tokenLedger = createTokenLedger({ dataDir });
  const memberRegistry = createMemberRegistry({ secretVault });
  const warRoomBus = createWarRoomBus({ storage });
  const mergeManager = createMergeTransactions();
  const events = [];

  const chairMem = memberRegistry.upsert({ name: "DeepSeek-Chair", kind: "api", provider: "deepseek", baseUrl: deepseekChair.baseUrl, model: "deepseek-chat" });
  const workerMem = memberRegistry.upsert({ name: "Kimi-Worker", kind: "api", provider: "kimi", baseUrl: kimiWorker.baseUrl, model: "kimi-k2" });
  const criticMem = memberRegistry.upsert({ name: "ChatGPT-Critic", kind: "api", provider: "chatgpt", baseUrl: chatgptCritic.baseUrl, model: "gpt-4o" });
  const chroniclerMem = memberRegistry.upsert({ name: "Gemini-Chronicler", kind: "api", provider: "custom", baseUrl: geminiChronicler.baseUrl, model: "gemini-2.5-flash" });
  for (const m of [chairMem, workerMem, criticMem, chroniclerMem]) {
    secretVault.setKey(m.id, offlineCred);
  }

  const project = { id: "prj_e2e_full", name: "BillingE2E", rootPath: repo, defaultBranch: "main" };
  const projects = new Map([[project.id, project]]);
  let workerSandboxSummary = null;
  let challengePosted = false;
  let conflictGateResult = null;

  const scheduler = createCrazyScheduler({
    projects,
    memberRegistry,
    warRoomBus,
    mergeManager,
    tokenLedger,
    secretVault,
    onEvent: (type, data) => events.push({ type, data }),
    roleExecutor: async (role, ctx) => {
      if (role === "chair") {
        const res = await sendApiChat(ctx.member, offlineCred, {
          messages: [{ role: "user", content: `规划目标：${ctx.session.goal}` }],
          maxTokens: 512,
        });
        assert.equal(res.ok, true);
        const parsed = JSON.parse(res.reply);
        return { ...parsed, usage: res.usage };
      }
      if (role === "worker") {
        workerAttempt += 1;
        // 讨论阶段：Critic 先对计划议题提出 CHALLENGE，且验证同议题冲突 DECISION 被 answer_conflict 拦截
        if (!challengePosted) {
          challengePosted = true;
          const ch = warRoomBus.postMessage({
            projectId: project.id,
            topicId: `${ctx.session.topicId}:plan`,
            type: "CHALLENGE",
            sender: "ChatGPT-Critic(critic)",
            memberId: criticMem.id,
            memberKind: "api",
            text: "需确认整数累加不会引入浮点误差且不修改 README.md",
          });
          assert.equal(ch.ok, true);
          conflictGateResult = warRoomBus.postMessage({
            projectId: project.id,
            topicId: `${ctx.session.topicId}:plan`,
            type: "DECISION",
            sender: "Kimi-Worker(worker)",
            memberId: workerMem.id,
            memberKind: "api",
            text: "尝试覆写首决改用浮点计算",
            answer: "use_float_sum",
          });
        }
        const loopRes = await runApiSandboxToolLoop(ctx.member, offlineCred, {
          systemPrompt: "你是受限沙箱内的 Worker，只允许修改 src/** 与 test/** 并运行白名单测试。",
          messages: [{ role: "user", content: ctx.reworkReason ? `返工：${ctx.reworkReason}` : ctx.subtask.goal }],
          worktreePath: ctx.worktreePath,
          allowedPaths: ctx.subtask.allowedPaths,
          forbiddenPaths: ctx.subtask.forbiddenPaths,
          allowedTestCommands: ctx.subtask.verifyCommands,
          warRoomBus,
          projectId: ctx.session.projectId,
          taskId: null,
          runId: null,
          tokenLedger,
          ledgerContext: { projectId: ctx.session.projectId, taskId: ctx.subtask.id, runId: ctx.session.runId },
          maxRounds: 5,
          signal: ctx.signal,
        });
        if (workerAttempt === 1) workerSandboxSummary = loopRes;
        return { ok: loopRes.ok, summary: loopRes.reply, usage: loopRes.usage };
      }
      if (role === "critic") {
        const res = await sendApiChat(ctx.member, offlineCred, {
          messages: [{ role: "user", content: `评审预检结果：${ctx.precheck.status}` }],
          maxTokens: 256,
        });
        assert.equal(res.ok, true);
        return { ...JSON.parse(res.reply), usage: res.usage };
      }
      const res = await sendApiChat(ctx.member, offlineCred, {
        messages: [{ role: "user", content: `复盘沙箱分支：${ctx.session.sandboxBranch}` }],
        maxTokens: 256,
      });
      assert.equal(res.ok, true);
      return { ...JSON.parse(res.reply), usage: res.usage };
    },
  });

  t.after(() => {
    scheduler.dispose();
    mergeManager.dispose();
    try { storage.close(); } catch {}
  });

  // 3. 运行疯狂模式全链路
  const session = await scheduler.startSession({
    projectId: project.id,
    runId: "e2e_full",
    topicId: "crazy_e2e_full",
    goal: "修复 billing 模块整数分累加逻辑并补齐单测",
    roles: {
      chair: chairMem.id,
      worker: workerMem.id,
      critic: criticMem.id,
      chronicler: chroniclerMem.id,
    },
    allowedPaths: ["src/**", "test/**"],
    forbiddenPaths: ["data/**", "README.md"],
    verifyCommands: [verifyCmd],
    guardrails: { maxRounds: 5, maxTokens: 50_000, maxCostUsd: 2.0 },
    awaitCompletion: true,
  });

  // 4. 核验多厂商端点均真实被调用、Scope Guard 与决策门精准拦截
  assert.equal(session.status, "completed");
  assert.equal(session.currentRound, 2);
  assert.equal(isCrazySandboxBranch(session.sandboxBranch), true);
  assert.equal(session.sandboxBranch, "crazy/e2e_full");
  assert.ok(deepseekChair.requests.length >= 2, "DeepSeek Chair 应被调用");
  assert.ok(kimiWorker.requests.length >= 4, "Kimi Worker 多轮 tool-use 应被调用");
  assert.equal(chatgptCritic.requests.length, 2, "ChatGPT Critic 两轮均应被调用");
  assert.equal(geminiChronicler.requests.length, 1, "Gemini Chronicler 应生成最终复盘");

  // Scope Guard & 白名单命令在 Worker 第 1 轮拦截有效（README.md 命中禁区或越出 allowedPaths）
  assert.ok(
    workerSandboxSummary.blockedCalls.some((c) => c.code === "SCOPE_FORBIDDEN_PATH" || c.code === "SCOPE_OUT_OF_ALLOWED_PATHS")
  );
  assert.ok(workerSandboxSummary.blockedCalls.some((c) => c.code === "TEST_COMMAND_NOT_WHITELISTED"));
  assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "# Fixture\n");

  // 决策门 answer_conflict 拦截有效且首决未被篡改
  assert.equal(conflictGateResult.ok, false);
  assert.equal(conflictGateResult.statusCode, 409);
  assert.equal(conflictGateResult.code, WAR_ROOM_CONFLICT_CODE);
  const lockedPlanDecision = warRoomBus.getDecision({ projectId: project.id, taskId: null, topicId: "crazy_e2e_full:plan" });
  assert.equal(lockedPlanDecision.decisionAnswer, "use_integer_cents_sum");

  // 第 1 轮预检失败强降级为 REWORK，第 2 轮实证通过后 crazy_quorum 合入沙箱分支
  assert.equal(session.rounds[0].precheck.status, "failed");
  assert.equal(session.rounds[0].critic.outcome, "REWORK");
  assert.equal(session.rounds[0].sandboxMerge, null);
  assert.equal(session.rounds[1].precheck.status, "passed");
  assert.equal(session.rounds[1].critic.outcome, "PASS");
  assert.equal(session.rounds[1].sandboxMerge.ok, true);
  assert.equal(session.mergedCommits.length, 1);

  // 5. 校验 6 类 War-Room 消息完整落库 + 战情室只读 UI 模型 + Token 账本入账
  const busItems = warRoomBus.listMessages({ projectId: project.id, limit: 200 }).items;
  const typesSeen = new Set(busItems.map((m) => m.type));
  for (const tName of ["PROPOSAL", "CHALLENGE", "DECISION", "CLAIM", "EVIDENCE", "VERDICT"]) {
    assert.ok(typesSeen.has(tName), `War-Room 总线应包含 ${tName}`);
  }
  const grouped = groupMessagesByTopic(busItems);
  assert.ok(grouped.some((g) => g.topicId === "crazy_e2e_full:plan" && g.decided));
  assert.ok(grouped.some((g) => g.topicId === "crazy_e2e_full:sub_fix_billing" && g.latestVerdict?.outcome === "PASS"));
  const roleCards = deriveRoleCards(session, memberRegistry.list());
  assert.equal(roleCards.length, 4);
  assert.ok(roleCards.every((c) => c.state === "done"));
  const diffEntry = buildSandboxDiffEntry(session);
  assert.equal(diffEntry.readyForHumanMainMerge, true);
  assert.equal(diffEntry.sandboxBranch, "crazy/e2e_full");

  const ledgerRecords = tokenLedger.readAllRecords().filter((r) => r.projectId === project.id);
  assert.ok(ledgerRecords.length >= 4, "Worker 多轮 API 工具闭环应逐轮记入 Token 账本");
  assert.ok(ledgerRecords.reduce((acc, r) => acc + (r.totalTokens || 0), 0) > 0, "Worker API 工具闭环消耗应记入 Token 账本");

  // 6. 沙箱合入绝不触碰 main；crazy_quorum 企图合入 main 必须 403 拒绝
  assert.equal(git(repo, "rev-parse", "main"), baseCommit);
  assert.match(git(repo, "show", "main:src/billing.mjs"), /acc - v/);
  assert.match(git(repo, "show", `${session.sandboxBranch}:src/billing.mjs`), /acc \+ Number/);

  await assert.rejects(
    mergeManager.execute(
      {
        taskId: "t65_block_quorum_main",
        runId: session.runId,
        root: repo,
        targetBranch: "main",
        taskBranch: session.sandboxBranch,
        contract: { allowedPaths: ["src/**", "test/**"], verifyCommands: [verifyCmd] },
      },
      "publish",
      { confirmedBy: "crazy_quorum" }
    ),
    (err) => err.statusCode === 403 && err.code === "USER_APPROVAL_REQUIRED"
  );
  assert.equal(git(repo, "rev-parse", "main"), baseCommit);

  // 7. 人工审阅确认后显式合入 main，并在主干实跑测试验证闭环成立
  const humanPublished = await mergeManager.execute(
    {
      taskId: "t65_human_merge_main",
      runId: session.runId,
      root: repo,
      targetBranch: "main",
      taskBranch: session.sandboxBranch,
      contract: { allowedPaths: ["src/**", "test/**"], verifyCommands: [verifyCmd] },
      verification: { requireFull: true },
    },
    "publish",
    { confirmedBy: "user" }
  );
  assert.equal(humanPublished.ok, true);
  assert.notEqual(git(repo, "rev-parse", "main"), baseCommit);
  assert.equal(git(repo, "rev-parse", "main"), humanPublished.commit);
  assert.match(fs.readFileSync(path.join(repo, "src", "billing.mjs"), "utf8"), /acc \+ Number/);
  execFileSync(process.execPath, ["test/check-billing.mjs"], { cwd: repo, stdio: "pipe" });
  assert.ok(events.some((e) => e.type === "crazy.session_finished"));
});

test("T65-2 硬护栏全矩阵：Token/费用预算、最大轮次、文件震荡熔断与紧急刹车均保底不污染 main", async (t) => {
  const cases = [
    {
      name: "BUDGET_TOKENS_EXCEEDED",
      guardrails: { maxTokens: 500, maxCostUsd: 5, maxRounds: 5 },
      exec: async (role) => role === "chair"
        ? { planSummary: "p", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 600, costUsd: 0.001 } }
        : { ok: true, usage: { totalTokens: 10, costUsd: 0 } },
    },
    {
      name: "BUDGET_COST_EXCEEDED",
      guardrails: { maxTokens: 100_000, maxCostUsd: 0.02, maxRounds: 5 },
      exec: async (role) => role === "chair"
        ? { planSummary: "p", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 50, costUsd: 0.03 } }
        : { ok: true, usage: { totalTokens: 10, costUsd: 0 } },
    },
    {
      name: "MAX_ROUNDS_EXCEEDED",
      guardrails: { maxTokens: 100_000, maxCostUsd: 5, maxRounds: 2, thrashingMaxReturns: 5 },
      exec: async (role, ctx) => {
        if (role === "chair") return { planSummary: "p", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 10, costUsd: 0 } };
        if (role === "worker") {
          fs.writeFileSync(path.join(ctx.worktreePath, "src", "billing.mjs"), `export const totalCents = () => ${ctx.round};\n`, "utf8");
          return { ok: true, summary: `r${ctx.round}`, usage: { totalTokens: 10, costUsd: 0 } };
        }
        if (role === "critic") return { outcome: "REWORK", reasons: ["继续修正"], usage: { totalTokens: 10, costUsd: 0 } };
        return { summary: "halted" };
      },
    },
    {
      name: "FILE_THRASHING_FUSE",
      guardrails: { maxTokens: 100_000, maxCostUsd: 5, maxRounds: 8, thrashingMaxReturns: 2 },
      exec: async (role, ctx) => {
        if (role === "chair") return { planSummary: "p", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 10, costUsd: 0 } };
        if (role === "worker") {
          const text = ctx.round % 2 === 1 ? "export const totalCents = () => -1;\n" : "export const totalCents = () => -2;\n";
          fs.writeFileSync(path.join(ctx.worktreePath, "src", "billing.mjs"), text, "utf8");
          return { ok: true, summary: `osc ${ctx.round}`, usage: { totalTokens: 10, costUsd: 0 } };
        }
        if (role === "critic") return { outcome: "REWORK", reasons: ["震荡未解"], usage: { totalTokens: 10, costUsd: 0 } };
        return { summary: "thrashing halted" };
      },
    },
  ];

  for (const c of cases) {
    const { repo, dataDir, baseCommit } = makeGitFixture(t, `ps-t65-fuse-${c.name.toLowerCase()}-`);
    const storage = createSqliteStorage(dataDir);
    const secretVault = createSecretVault(dataDir);
    const memberRegistry = createMemberRegistry({ secretVault });
    const warRoomBus = createWarRoomBus({ storage });
    const mergeManager = createMergeTransactions();
    const events = [];
    const apiMem = memberRegistry.upsert({ name: "ApiOnly", kind: "api", provider: "deepseek", baseUrl: "http://127.0.0.1:9/v1", model: "deepseek-chat" });
    const project = { id: `prj_${c.name}`, name: c.name, rootPath: repo, defaultBranch: "main" };
    const scheduler = createCrazyScheduler({
      projects: new Map([[project.id, project]]),
      memberRegistry,
      warRoomBus,
      mergeManager,
      onEvent: (type, data) => events.push({ type, data }),
      roleExecutor: c.exec,
    });
    t.after(() => {
      scheduler.dispose();
      mergeManager.dispose();
      try { storage.close(); } catch {}
    });

    const halted = await scheduler.startSession({
      projectId: project.id,
      goal: `验证 ${c.name}`,
      roles: { chair: apiMem.id, worker: apiMem.id, critic: apiMem.id, chronicler: apiMem.id },
      guardrails: c.guardrails,
      awaitCompletion: true,
    });

    assert.equal(halted.status, "halted", `${c.name} 应熔断为 halted`);
    assert.equal(halted.haltCode, c.name);
    assert.equal(halted.mergedCommits.length, 0);
    assert.equal(git(repo, "rev-parse", "main"), baseCommit, `${c.name} 绝不得修改 main`);
    if (c.name === "FILE_THRASHING_FUSE") {
      assert.ok(events.some((e) => e.type === "crazy.fuse_tripped" && e.data.fuse?.file === "src/billing.mjs"));
    }
  }
});

test("T65-3 GUI 通道全栈禁入：成员资格、四角色 HTTP 接口与前端配置校验均硬拦截 kind=gui", async (t) => {
  const { repo, dataDir } = makeGitFixture(t, "ps-t65-gui-");
  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => { await app.stop().catch(() => {}); });
  const base = `http://127.0.0.1:${info.port}`;

  const proj = (await httpJson(base, info.token, "POST", "/api/projects", { name: "GuiGuardProj", rootPath: repo })).data.project;
  const guiMem = (await httpJson(base, info.token, "POST", "/api/members", { name: "Gemini-Desktop", kind: "gui", launchTarget: "Gemini" })).data.member;
  const cliMem = (await httpJson(base, info.token, "POST", "/api/members", { name: "Codex-CLI", kind: "cli", cliCommand: "codex" })).data.member;

  // 1. 成员资格纯函数校验
  assert.equal(evaluateCrazyModeEligibility(guiMem).eligible, false);
  assert.equal(evaluateCrazyModeEligibility(guiMem).code, "CRAZY_GUI_CHANNEL_FORBIDDEN");
  assert.throws(() => assertCrazyModeEligible(guiMem), (e) => e.statusCode === 403 && e.code === "CRAZY_GUI_CHANNEL_FORBIDDEN");
  const filtered = filterCrazyModeMembers([guiMem, cliMem]);
  assert.deepEqual(filtered.eligible.map((m) => m.id), [cliMem.id]);
  assert.deepEqual(filtered.excluded.map((e) => e.member.id), [guiMem.id]);

  // 2. 四角色任一槽位传入 kind=gui 必须 HTTP 403 拒绝，且不创建任何 crazy/* 分支或总线消息
  for (const role of CRAZY_ROLES) {
    const roles = { chair: cliMem.id, worker: cliMem.id, critic: cliMem.id, chronicler: cliMem.id, [role]: guiMem.id };
    const blocked = await httpJson(base, info.token, "POST", `/api/projects/${proj.id}/crazy/sessions`, {
      goal: `尝试将 GUI 塞入 ${role}`,
      roles,
    });
    assert.equal(blocked.status, 403, `角色 ${role} 绑定 GUI 必须返回 403`);
    assert.match(blocked.data.error, /kind=gui/);
  }
  assert.equal(git(repo, "branch", "--list", "crazy/*"), "");
  const busAfter = await httpJson(base, info.token, "GET", `/api/projects/${proj.id}/war-room/messages`);
  assert.equal(busAfter.data.items.length, 0);

  // 3. 前端护栏配置与成员过滤硬排除 kind=gui
  const uiFiltered = filterEligibleCrazyMembers([guiMem, cliMem]);
  assert.deepEqual(uiFiltered.eligible.map((m) => m.id), [cliMem.id]);
  assert.deepEqual(uiFiltered.excludedGui.map((m) => m.id), [guiMem.id]);
  const uiValidation = validateGuardrailConfig({ goal: "测试前端拦截", roles: { critic: guiMem.id } }, [guiMem, cliMem]);
  assert.equal(uiValidation.ok, false);
  assert.ok(uiValidation.errors.some((e) => e.includes("kind=gui")));
});

test("T65-4 War-Room answer_conflict 决策门 HTTP 409 与 SQLite 重启持久化回归", async (t) => {
  const { repo, dataDir } = makeGitFixture(t, "ps-t65-conflict-");
  let app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  let info = await app.start();
  let base = `http://127.0.0.1:${info.port}`;

  try {
    const proj = (await httpJson(base, info.token, "POST", "/api/projects", { name: "BusGateProj", rootPath: repo })).data.project;

    const p = await httpJson(base, info.token, "POST", `/api/projects/${proj.id}/war-room/messages`, {
      type: "PROPOSAL",
      topicId: "arch:storage",
      sender: "DeepSeek-Chair",
      text: "采用 SQLite WAL 存储协作总线",
    });
    assert.equal(p.status, 201);

    const d1 = await httpJson(base, info.token, "POST", `/api/projects/${proj.id}/war-room/messages`, {
      type: "DECISION",
      topicId: "arch:storage",
      sender: "DeepSeek-Chair",
      text: "首决：采用 SQLite WAL",
      answer: "sqlite_wal",
    });
    assert.equal(d1.status, 201);
    const winningId = d1.data.message.id;

    // 同议题冲突决策返回 HTTP 409 answer_conflict
    const dConflict = await httpJson(base, info.token, "POST", `/api/projects/${proj.id}/war-room/messages`, {
      type: "DECISION",
      topicId: "arch:storage",
      sender: "ChatGPT-Critic",
      text: "改用纯 JSON 文件",
      answer: "plain_json",
    });
    assert.equal(dConflict.status, 409);
    assert.equal(dConflict.data.ok, false);
    assert.equal(dConflict.data.code, WAR_ROOM_CONFLICT_CODE);
    assert.equal(dConflict.data.existingDecision.id, winningId);

    // 不同议题独立锁定，互不干扰
    const dOtherTopic = await httpJson(base, info.token, "POST", `/api/projects/${proj.id}/war-room/messages`, {
      type: "DECISION",
      topicId: "arch:ui",
      sender: "ChatGPT-Critic",
      text: "战情室保持原生轻量 JS",
      answer: "vanilla_js",
    });
    assert.equal(dOtherTopic.status, 201);

    // 重启服务实例验证 SQLite 持久化后的首决门禁依然生效
    await app.stop();
    app = createApp({ dataDir, port: 0, dryRunLaunch: true });
    info = await app.start();
    base = `http://127.0.0.1:${info.port}`;

    const dAfterRestart = await httpJson(base, info.token, "POST", `/api/projects/${proj.id}/war-room/messages`, {
      type: "DECISION",
      topicId: "arch:storage",
      sender: "Kimi-Worker",
      text: "重启后再次尝试覆写首决",
      answer: "overwrite_after_restart",
    });
    assert.equal(dAfterRestart.status, 409);
    assert.equal(dAfterRestart.data.code, WAR_ROOM_CONFLICT_CODE);
    assert.equal(dAfterRestart.data.existingDecision.id, winningId);
  } finally {
    await app.stop().catch(() => {});
  }
});

test("T65-5 常规模式零串扰隔离：开发者常规 Worktree 任务与创作者非 Git 工程完全不受疯狂模式影响", async (t) => {
  const { dir, repo, dataDir, baseCommit } = makeGitFixture(t, "ps-t65-isolation-");
  const creatorDir = path.join(dir, "creator-studio");
  fs.mkdirSync(creatorDir, { recursive: true });
  fs.writeFileSync(path.join(creatorDir, "chapter-01.md"), "# 第一章\n原始文稿内容。\n", "utf8");

  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => { await app.stop().catch(() => {}); });
  const base = `http://127.0.0.1:${info.port}`;

  // 1. 同实例同时登记开发者 Git 工程 + 创作者非 Git 工程
  const devProj = (await httpJson(base, info.token, "POST", "/api/projects", {
    name: "DevGitProj",
    rootPath: repo,
    workspaceProfile: "developer",
  })).data.project;
  const creatorProj = (await httpJson(base, info.token, "POST", "/api/projects", {
    name: "CreatorNovelProj",
    rootPath: creatorDir,
    workspaceProfile: "creator",
  })).data.project;
  const cliMem = (await httpJson(base, info.token, "POST", "/api/members", {
    name: "DevCli",
    kind: "cli",
    cliCommand: process.execPath,
    cliChatArgs: ["-e", "console.log('offline isolation fixture')"],
  })).data.member;

  // 2. 创建并派发一项常规开发者任务（走标准 td/<task>-r1 隔离工作区）
  const normalTask = (await httpJson(base, info.token, "POST", `/api/projects/${devProj.id}/tasks`, {
    title: "常规任务：补充文档说明",
    contract: { goal: "更新 README.md", allowedPaths: ["README.md"], verifyCommands: [] },
  })).data.task;
  const readyRes = await httpJson(base, info.token, "POST", `/api/tasks/${normalTask.id}/transition`, {
    nextStatus: "ready",
  });
  assert.equal(readyRes.status, 200);
  const dispatched = await httpJson(base, info.token, "POST", `/api/tasks/${normalTask.id}/dispatch`, {
    clientId: cliMem.id,
  });
  assert.equal(dispatched.status, 200);
  const normalRun = dispatched.data.task.runs[0];
  assert.ok(normalRun.branch.startsWith("td/"));
  assert.ok(fs.existsSync(normalRun.worktreePath));
  fs.writeFileSync(path.join(normalRun.worktreePath, "README.md"), "# Fixture\nNormal mode edit.\n", "utf8");

  // 3. 在同一工程并发启动疯狂模式会话（独立 crazy/<runId> 分支）并紧急刹车停止
  const crazyStarted = await httpJson(base, info.token, "POST", `/api/projects/${devProj.id}/crazy/sessions`, {
    goal: "并发疯狂模式会话测试隔离",
    roles: { chair: cliMem.id, worker: cliMem.id, critic: cliMem.id, chronicler: cliMem.id },
    guardrails: { maxRounds: 1, maxTokens: 10_000 },
    awaitCompletion: true,
  });
  assert.equal(crazyStarted.status, 200);
  assert.equal(isCrazySandboxBranch(crazyStarted.data.session.sandboxBranch), true);

  // 4. 校验常规开发者任务的 Worktree、改动、状态与手动审批门禁完全零串扰
  assert.equal(
    fs.readFileSync(path.join(normalRun.worktreePath, "README.md"), "utf8"),
    "# Fixture\nNormal mode edit.\n",
    "疯狂模式不得污染或清理常规任务的独立 Worktree"
  );
  const tasksRes = await httpJson(base, info.token, "GET", `/api/projects/${devProj.id}/tasks`);
  const refreshedNormal = tasksRes.data.tasks.find((x) => x.id === normalTask.id);
  assert.equal(refreshedNormal.status, "running");
  assert.equal(refreshedNormal.runs.length, 1);
  assert.equal(git(repo, "rev-parse", "main"), baseCommit, "main 分支必须保持初始基线");

  // 5. 创作者非 Git 工程发起疯狂模式必须 409 CRAZY_GIT_REQUIRED 拒绝，且文稿读写不受任何影响
  const creatorCrazy = await httpJson(base, info.token, "POST", `/api/projects/${creatorProj.id}/crazy/sessions`, {
    goal: "尝试在非 Git 创作者工程运行疯狂模式",
    roles: { chair: cliMem.id, worker: cliMem.id, critic: cliMem.id, chronicler: cliMem.id },
  });
  assert.equal(creatorCrazy.status, 409);
  assert.match(creatorCrazy.data.error, /Git 仓库/);
  assert.equal(
    fs.readFileSync(path.join(creatorDir, "chapter-01.md"), "utf8"),
    "# 第一章\n原始文稿内容。\n",
    "创作者工程文件不得受到任何影响"
  );
  const creatorTree = await httpJson(base, info.token, "GET", `/api/projects/${creatorProj.id}/files`);
  assert.equal(creatorTree.status, 200);
  assert.equal(creatorTree.data.ok, true);
});
