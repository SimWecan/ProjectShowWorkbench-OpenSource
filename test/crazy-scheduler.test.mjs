import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import { createMemberRegistry } from "../server/orchestrator/members.mjs";
import { createSecretVault } from "../server/orchestrator/secret-vault.mjs";
import { createSqliteStorage } from "../server/orchestrator/sqlite-storage.mjs";
import { createWarRoomBus } from "../server/orchestrator/war-room-bus.mjs";
import { createMergeTransactions } from "../server/orchestrator/merge-transaction.mjs";
import {
  CRAZY_ROLES,
  createCrazyScheduler,
  createFileThrashingDetector,
} from "../server/orchestrator/crazy-scheduler.mjs";
import { isCrazySandboxBranch, createCrazySandboxBranch } from "../server/orchestrator/worktree.mjs";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=T63Test", "-c", "user.email=t63@example.invalid", ...args],
    { cwd, encoding: "utf8" }
  ).trim();
}

function makeGitFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t63-"));
  const repo = path.join(dir, "repo");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({ name: "crazy-fixture", version: "1.0.0", scripts: { test: `${process.execPath} test/check-calc.mjs` } }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(repo, "src", "calc.mjs"), "export function sum(a, b) { return a - b; }\n", "utf8");
  fs.writeFileSync(
    path.join(repo, "test", "check-calc.mjs"),
    'import assert from "node:assert/strict";\nimport { sum } from "../src/calc.mjs";\nassert.equal(sum(2, 3), 5);\n',
    "utf8"
  );
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "ProjectShow Test");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "chore: initial fixture");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repo, dataDir, baseCommit: git(repo, "rev-parse", "HEAD") };
}

function makeSchedulerHarness(t, { repo, dataDir, roleExecutor } = {}) {
  const storage = createSqliteStorage(dataDir);
  const secretVault = createSecretVault(dataDir);
  const memberRegistry = createMemberRegistry({ secretVault });
  const warRoomBus = createWarRoomBus({ storage });
  const mergeManager = createMergeTransactions();
  const events = [];
  const audits = [];

  const chairMem = memberRegistry.upsert({ name: "ChairApi", kind: "api", provider: "deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" });
  const workerMem = memberRegistry.upsert({ name: "WorkerCli", kind: "cli", cliCommand: "codex" });
  const criticMem = memberRegistry.upsert({ name: "CriticApi", kind: "api", provider: "chatgpt", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" });
  const chroniclerMem = memberRegistry.upsert({ name: "ChroniclerMcp", kind: "mcp", mcpTransport: "stdio" });
  const guiMem = memberRegistry.upsert({ name: "DesktopGui", kind: "gui", launchTarget: "Antigravity" });

  const project = { id: "prj_crazy", name: "CrazyRepo", rootPath: repo, defaultBranch: "main" };
  const projects = new Map([[project.id, project]]);

  const scheduler = createCrazyScheduler({
    projects,
    memberRegistry,
    warRoomBus,
    mergeManager,
    persist: (ev) => audits.push(ev),
    onEvent: (type, data) => events.push({ type, data }),
    roleExecutor,
  });

  t.after(() => {
    scheduler.dispose();
    mergeManager.dispose();
    try { storage.close(); } catch {}
  });

  return {
    scheduler,
    project,
    warRoomBus,
    mergeManager,
    memberRegistry,
    roles: { chair: chairMem.id, worker: workerMem.id, critic: criticMem.id, chronicler: chroniclerMem.id },
    guiMem,
    events,
    audits,
  };
}

test("T63-1 四角色循环 + 沙箱分支 crazy/<runId> + prereview-probe 与 VERDICT=PASS (crazy_quorum) 沙箱自动合入且不触碰 main", async (t) => {
  assert.deepEqual(CRAZY_ROLES, ["chair", "worker", "critic", "chronicler"]);
  const { repo, dataDir, baseCommit } = makeGitFixture(t);
  const verifyCmd = `${process.execPath} test/check-calc.mjs`;
  const roleOrder = [];

  const { scheduler, project, warRoomBus, mergeManager, roles, events } = makeSchedulerHarness(t, {
    repo,
    dataDir,
    roleExecutor: async (role, ctx) => {
      roleOrder.push(`${role}@r${ctx.round || "final"}`);
      if (role === "chair") {
        if (!ctx.session.subtasks.length) {
          return {
            planSummary: "拆分两个子任务：修复 sum 并新增 fmt 工具",
            decisionAnswer: "sub_fix_sum,sub_add_fmt",
            subtasks: [
              { id: "sub_fix_sum", title: "修复 sum 函数", goal: "让 sum 返回 a + b", allowedPaths: ["src/**"], verifyCommands: [verifyCmd] },
              { id: "sub_add_fmt", title: "新增 fmt 工具", goal: "新增 src/fmt.mjs", allowedPaths: ["src/**"], verifyCommands: [verifyCmd] },
            ],
            usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140, costUsd: 0.001 },
          };
        }
        return { planSummary: "继续推进剩余子任务", usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40, costUsd: 0.0005 } };
      }
      if (role === "worker") {
        if (ctx.subtask.id === "sub_fix_sum") {
          // 第 1 次故意写错验证 prereview-probe 拦截；第 2 次返工修复
          const body = ctx.subtask.attempts === 1
            ? "export function sum(a, b) { return a * b; }\n"
            : "export function sum(a, b) { return a + b; }\n";
          fs.writeFileSync(path.join(ctx.worktreePath, "src", "calc.mjs"), body, "utf8");
          return { ok: true, summary: `写入 src/calc.mjs（第 ${ctx.subtask.attempts} 次）`, usage: { inputTokens: 150, outputTokens: 80, totalTokens: 230, costUsd: 0.002 } };
        }
        fs.writeFileSync(path.join(ctx.worktreePath, "src", "fmt.mjs"), "export const fmt = (v) => `[${v}]`;\n", "utf8");
        return { ok: true, summary: "新增 src/fmt.mjs", usage: { inputTokens: 120, outputTokens: 60, totalTokens: 180, costUsd: 0.0015 } };
      }
      if (role === "critic") {
        // 第 1 轮故意返回 PASS 以验证硬门禁：当 prereview-probe 失败时调度器必须降级拒绝合入！
        return {
          outcome: "PASS",
          summary: ctx.precheck.status === "passed" ? "实证测试与范围全部通过" : "误判通过（应被预检门禁降级）",
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, costUsd: 0.001 },
        };
      }
      // chronicler
      return {
        summary: `复盘完成：${ctx.session.mergedCommits.length} 项子任务已安全合入 ${ctx.session.sandboxBranch}，等待人工合并至 main。`,
        usage: { inputTokens: 50, outputTokens: 30, totalTokens: 80, costUsd: 0.0005 },
      };
    },
  });

  const session = await scheduler.startSession({
    projectId: project.id,
    goal: "修复计算模块并扩展格式化工具",
    roles,
    allowedPaths: ["src/**"],
    verifyCommands: [verifyCmd],
    guardrails: { maxRounds: 6, maxTokens: 50_000, maxCostUsd: 2.0 },
    awaitCompletion: true,
  });

  // 1. 验证沙箱分支命名与完成状态
  assert.equal(session.status, "completed");
  assert.equal(isCrazySandboxBranch(session.sandboxBranch), true);
  assert.equal(session.sandboxBranch, `crazy/${session.runId}`);
  assert.equal(session.currentRound, 3);
  assert.equal(session.mergedCommits.length, 2);
  assert.equal(session.rounds[0].precheck.status, "failed");
  assert.equal(session.rounds[0].critic.outcome, "REWORK", "prereview-probe 未通过时 Critic PASS 必须被门禁降级为 REWORK");
  assert.equal(session.rounds[0].sandboxMerge, null);
  assert.equal(session.rounds[1].critic.outcome, "PASS");
  assert.equal(session.rounds[1].sandboxMerge.ok, true);
  assert.equal(session.rounds[2].critic.outcome, "PASS");
  assert.equal(session.rounds[2].sandboxMerge.ok, true);

  // 2. 验证两个子任务成果均已真实合入 crazy/<runId>，而 main 分支毫发无损！
  assert.equal(git(repo, "rev-parse", "main"), baseCommit);
  assert.equal(git(repo, "rev-parse", "HEAD"), baseCommit);
  assert.equal(fs.existsSync(path.join(repo, "src", "fmt.mjs")), false, "main 工作区不得出现未人工确认合入的沙箱文件");
  assert.match(git(repo, "show", `${session.sandboxBranch}:src/calc.mjs`), /return a \+ b/);
  assert.match(git(repo, "show", `${session.sandboxBranch}:src/fmt.mjs`), /export const fmt/);
  assert.equal(git(repo, "rev-parse", session.sandboxBranch), session.sandboxHead);

  // 3. 验证 crazy_quorum 严禁直接向 main 发布（必须 403 USER_APPROVAL_REQUIRED）
  await assert.rejects(
    mergeManager.execute(
      {
        taskId: "t_illegal_main",
        runId: session.runId,
        root: repo,
        targetBranch: "main",
        taskBranch: session.sandboxBranch,
        contract: { allowedPaths: ["src/**"] },
      },
      "publish",
      { confirmedBy: "crazy_quorum" }
    ),
    (err) => err.statusCode === 403 && err.code === "USER_APPROVAL_REQUIRED"
  );
  assert.equal(git(repo, "rev-parse", "main"), baseCommit);

  // 4. 验证 War-Room 协作总线完整记录了 PROPOSAL/DECISION/CLAIM/EVIDENCE/VERDICT 与 Chronicler 摘要
  const busMsgs = warRoomBus.listMessages({ projectId: project.id, limit: 200 }).items;
  const typesSeen = new Set(busMsgs.map((m) => m.type));
  for (const requiredType of ["PROPOSAL", "DECISION", "CLAIM", "EVIDENCE", "VERDICT"]) {
    assert.ok(typesSeen.has(requiredType), `War-Room 总线应包含 ${requiredType}`);
  }
  assert.equal(session.chronicle.readyForHumanMainMerge, true);
  assert.ok(events.some((e) => e.type === "crazy.sandbox_merged"));
  assert.ok(roleOrder.includes("chronicler@rfinal"));
});

test("T63-2 硬护栏熔断：预算上限（tokens / costUsd）、最大轮次与文件震荡熔断全部即时止损", async (t) => {
  // 2a. 纯文件震荡检测器单元测试（A -> B -> A -> B 触发 2 次回退熔断）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t63-thrash-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const detector = createFileThrashingDetector({ maxReturns: 2 });
  const target = path.join(tmpDir, "a.js");
  fs.writeFileSync(target, "state-A\n");
  assert.equal(detector.observe(tmpDir, ["a.js"]).tripped, false);
  fs.writeFileSync(target, "state-B\n");
  assert.equal(detector.observe(tmpDir, ["a.js"]).tripped, false);
  fs.writeFileSync(target, "state-A\n");
  assert.equal(detector.observe(tmpDir, ["a.js"]).tripped, false); // 第 1 次回退
  fs.writeFileSync(target, "state-B\n");
  const hit = detector.observe(tmpDir, ["a.js"]); // 第 2 次连续回退 → 熔断
  assert.equal(hit.tripped, true);
  assert.equal(hit.file, "a.js");
  assert.equal(hit.returns, 2);

  // 2b. 预算上限熔断（maxTokens）
  {
    const { repo, dataDir, baseCommit } = makeGitFixture(t);
    const { scheduler, project, roles } = makeSchedulerHarness(t, {
      repo,
      dataDir,
      roleExecutor: async (role) => {
        if (role === "chair") return { planSummary: "plan", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 200, costUsd: 0.001 } };
        if (role === "worker") return { ok: true, summary: "heavy work", usage: { inputTokens: 700, outputTokens: 400, totalTokens: 1100, costUsd: 0.01 } };
        return { outcome: "PASS", summary: "ok", usage: { totalTokens: 10, costUsd: 0 } };
      },
    });
    const halted = await scheduler.startSession({
      projectId: project.id,
      goal: "测试 token 预算熔断",
      roles,
      guardrails: { maxTokens: 1000, maxRounds: 5 },
      awaitCompletion: true,
    });
    assert.equal(halted.status, "halted");
    assert.equal(halted.haltCode, "BUDGET_TOKENS_EXCEEDED");
    assert.equal(halted.mergedCommits.length, 0);
    assert.equal(git(repo, "rev-parse", "main"), baseCommit);
    assert.ok(halted.chronicle);
  }

  // 2c. 费用上限熔断（maxCostUsd）
  {
    const { repo, dataDir } = makeGitFixture(t);
    const { scheduler, project, roles } = makeSchedulerHarness(t, {
      repo,
      dataDir,
      roleExecutor: async (role) => {
        if (role === "chair") return { planSummary: "plan", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 100, costUsd: 0.06 } };
        return { summary: "should not reach" };
      },
    });
    const halted = await scheduler.startSession({
      projectId: project.id,
      goal: "测试费用上限熔断",
      roles,
      guardrails: { maxCostUsd: 0.05, maxTokens: 100_000, maxRounds: 5 },
      awaitCompletion: true,
    });
    assert.equal(halted.status, "halted");
    assert.equal(halted.haltCode, "BUDGET_COST_EXCEEDED");
    assert.equal(halted.currentRound, 1);
  }

  // 2d. 最大轮次熔断（maxRounds）
  {
    const { repo, dataDir } = makeGitFixture(t);
    const { scheduler, project, roles } = makeSchedulerHarness(t, {
      repo,
      dataDir,
      roleExecutor: async (role, ctx) => {
        if (role === "chair") return { planSummary: "plan", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 10, costUsd: 0 } };
        if (role === "worker") {
          fs.writeFileSync(path.join(ctx.worktreePath, "src", "calc.mjs"), `export const v = ${ctx.round};\n`, "utf8");
          return { ok: true, summary: `round ${ctx.round}`, usage: { totalTokens: 10, costUsd: 0 } };
        }
        if (role === "critic") return { outcome: "REWORK", reasons: ["继续改进"], usage: { totalTokens: 10, costUsd: 0 } };
        return { summary: "done" };
      },
    });
    const halted = await scheduler.startSession({
      projectId: project.id,
      goal: "测试最大轮次熔断",
      roles,
      guardrails: { maxRounds: 2, maxTokens: 100_000, thrashingMaxReturns: 5 },
      awaitCompletion: true,
    });
    assert.equal(halted.status, "halted");
    assert.equal(halted.haltCode, "MAX_ROUNDS_EXCEEDED");
    assert.equal(halted.currentRound, 2);
    assert.equal(halted.mergedCommits.length, 0);
  }

  // 2e. 端到端文件震荡熔断（Worker 在 A/B 之间反复横跳，不合并且触发 crazy.fuse_tripped）
  {
    const { repo, dataDir } = makeGitFixture(t);
    const { scheduler, project, roles, events } = makeSchedulerHarness(t, {
      repo,
      dataDir,
      roleExecutor: async (role, ctx) => {
        if (role === "chair") return { planSummary: "plan", subtasks: [{ id: "s1", title: "s1", goal: "g", allowedPaths: ["src/**"] }], usage: { totalTokens: 10, costUsd: 0 } };
        if (role === "worker") {
          const content = ctx.round % 2 === 1
            ? "export function sum(a, b) { return a - b; }\n"
            : "export function sum(a, b) { return a * b; }\n";
          fs.writeFileSync(path.join(ctx.worktreePath, "src", "calc.mjs"), content, "utf8");
          return { ok: true, summary: `oscillate ${ctx.round}`, usage: { totalTokens: 10, costUsd: 0 } };
        }
        if (role === "critic") return { outcome: "REWORK", reasons: ["仍未修复"], usage: { totalTokens: 10, costUsd: 0 } };
        return { summary: "halted chronicle" };
      },
    });
    const halted = await scheduler.startSession({
      projectId: project.id,
      goal: "测试文件震荡熔断",
      roles,
      guardrails: { maxRounds: 8, thrashingMaxReturns: 2 },
      awaitCompletion: true,
    });
    assert.equal(halted.status, "halted");
    assert.equal(halted.haltCode, "FILE_THRASHING_FUSE");
    assert.equal(halted.mergedCommits.length, 0);
    assert.ok(events.some((e) => e.type === "crazy.fuse_tripped" && e.data.fuse?.file === "src/calc.mjs"));
  }
});

test("T63-3 硬性排除 kind=gui 成员与 HTTP API 全链路（启动、查询、紧急停止）", async (t) => {
  const { repo, dataDir, baseCommit } = makeGitFixture(t);
  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => { await app.stop().catch(() => {}); });

  const base = `http://127.0.0.1:${info.port}`;
  const reqApi = async (method, route, body) => {
    const resp = await fetch(`${base}${route}`, {
      method,
      headers: {
        "x-ps-token": info.token,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: resp.status, data: await resp.json() };
  };

  const proj = (await reqApi("POST", "/api/projects", { name: "CrazyApiProj", rootPath: repo })).data.project;
  const guiMem = (await reqApi("POST", "/api/members", { name: "GuiDesktop", kind: "gui", launchTarget: "Antigravity" })).data.member;
  const cliMem = (await reqApi("POST", "/api/members", {
    name: "CliWorker", kind: "cli", cliCommand: process.execPath,
    cliChatArgs: ["-e", "console.log('offline session fixture')"],
  })).data.member;

  // 1. 将 kind=gui 成员指派给任意角色必须 403 拒绝，且不创建任何 crazy/* 分支
  const guiBlocked = await reqApi("POST", `/api/projects/${proj.id}/crazy/sessions`, {
    goal: "测试 GUI 禁止进入疯狂模式",
    roles: { chair: cliMem.id, worker: guiMem.id, critic: cliMem.id, chronicler: cliMem.id },
  });
  assert.equal(guiBlocked.status, 403);
  assert.match(guiBlocked.data.error, /kind=gui/);
  assert.equal(git(repo, "branch", "--list", "crazy/*"), "");

  // 2. 使用非 GUI 成员发起会话，支持查询与紧急停止，且 main 保持基线不变
  const started = await reqApi("POST", `/api/projects/${proj.id}/crazy/sessions`, {
    goal: "HTTP 发起疯狂模式会话",
    roles: { chair: cliMem.id, worker: cliMem.id, critic: cliMem.id, chronicler: cliMem.id },
    guardrails: { maxRounds: 1, maxTokens: 10_000 },
    awaitCompletion: true,
  });
  assert.equal(started.status, 200);
  assert.equal(started.data.ok, true);
  assert.equal(isCrazySandboxBranch(started.data.session.sandboxBranch), true);

  const sid = started.data.session.id;
  const fetched = await reqApi("GET", `/api/crazy/sessions/${sid}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.data.session.id, sid);

  const listed = await reqApi("GET", `/api/projects/${proj.id}/crazy/sessions`);
  assert.equal(listed.status, 200);
  assert.ok(listed.data.sessions.some((s) => s.id === sid));

  const stopped = await reqApi("POST", `/api/crazy/sessions/${sid}/stop`, { reason: "人工接管" });
  assert.equal(stopped.status, 200);
  assert.equal(git(repo, "rev-parse", "main"), baseCommit);

  // 3. 验证 createCrazySandboxBranch 幂等性
  const b1 = createCrazySandboxBranch(repo, { runId: "run_idemp_01", baseRef: "main" });
  const b2 = createCrazySandboxBranch(repo, { runId: "run_idemp_01", baseRef: "main" });
  assert.equal(b1.ok, true);
  assert.equal(b1.created, true);
  assert.equal(b2.ok, true);
  assert.equal(b2.created, false);
  assert.equal(b1.baseCommit, b2.baseCommit);
});
