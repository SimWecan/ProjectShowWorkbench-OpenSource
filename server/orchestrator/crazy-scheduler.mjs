/**
 * server/orchestrator/crazy-scheduler.mjs — T63 疯狂模式四角色自治编排器、沙箱分支与硬护栏熔断
 *
 * 核心机制：
 * 1. 自动创建隔离沙箱分支 `crazy/<runId>`（绝不修改或切换主分支 `main`）；
 * 2. 成员资格强制经 `assertCrazyModeEligible` 校验，硬性排除 `kind=gui` 桌面通道；
 * 3. 按 Chair（拆分/决策）→ Worker（隔离 Worktree 实施）→ Critic（prereview-probe + VERDICT）→
 *    Chronicler（结构化复盘）四角色循环推进，全程接入 War-Room 协作总线；
 * 4. 硬护栏自动熔断：预算上限（maxTokens / maxCostUsd）、最大轮次（maxRounds）、文件震荡熔断（SHA-256 回退检测）；
 * 5. 仅当 `prereview-probe` 全绿且 Critic `VERDICT=PASS` 时，通过 `crazy_quorum` 自动合入 `crazy/<runId>` 沙箱分支；
 *    `crazy/<runId>` 合入 `main` 仍必须由用户显式审批确认。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";
import { computeRecordCostUsd } from "../ledger/pricing.mjs";
import { runApiSandboxToolLoop } from "./adapters/api-client.mjs";
import { sendCliChat } from "./adapters/cli-chat.mjs";
import { assertCrazyModeEligible } from "./members.mjs";
import { scanWorktreeForSecrets } from "./prereview-probe.mjs";
import { executeTaskVerifyCommands } from "./review.mjs";
import {
  cleanupCrazyWorktree,
  collectCommitRangeFileDiff,
  collectCommitRangeReview,
  collectDiffAndScope,
  commitWorktreeChanges,
  createCrazySandboxBranch,
  createCrazyWorkerWorktree,
  getHeadCommit,
  isCrazySandboxBranch,
  isGitRepository,
} from "./worktree.mjs";

export const CRAZY_ROLES = Object.freeze(["chair", "worker", "critic", "chronicler"]);
export const CRAZY_SESSION_STATUSES = Object.freeze(["running", "completed", "halted", "stopped", "failed"]);
export const DEFAULT_CRAZY_GUARDRAILS = Object.freeze({
  maxRounds: 6,
  maxTokens: 150_000,
  maxCostUsd: 5.0,
  thrashingMaxReturns: 2,
  maxFileBytes: 1024 * 1024,
});

function crazyError(message, statusCode = 400, code = "CRAZY_SCHEDULER_ERROR", details = {}) {
  return Object.assign(new Error(message), { statusCode, code, details: { code, ...details } });
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampFloat(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function hashFileSafe(worktreeRoot, relPath, maxFileBytes = DEFAULT_CRAZY_GUARDRAILS.maxFileBytes) {
  try {
    const rootReal = fs.realpathSync(worktreeRoot);
    const full = path.resolve(rootReal, relPath);
    if (!full.startsWith(rootReal + path.sep)) return null;
    if (!fs.existsSync(full)) return "DELETED";
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxFileBytes) return null;
    const data = fs.readFileSync(full);
    return crypto.createHash("sha256").update(data).digest("hex");
  } catch {
    return null;
  }
}

/**
 * 文件震荡熔断器：按文件记录每轮 SHA-256 内容指纹。
 * 当某文件反复回退到历史指纹（例如 A -> B -> A -> B，或返工轮次原地踏步）达到阈值时立即触发熔断。
 */
export function createFileThrashingDetector({
  maxReturns = DEFAULT_CRAZY_GUARDRAILS.thrashingMaxReturns,
  maxFileBytes = DEFAULT_CRAZY_GUARDRAILS.maxFileBytes,
} = {}) {
  const threshold = clampInt(maxReturns, DEFAULT_CRAZY_GUARDRAILS.thrashingMaxReturns, 1, 20);
  const histories = new Map(); // key(subtaskId::relPath) -> { seen: Set<string>, chain: string[], consecutiveReturns: number }

  function observe(worktreePath, changedFiles = [], { scopeKey = "default" } = {}) {
    for (const rel of changedFiles) {
      if (!rel) continue;
      const digest = hashFileSafe(worktreePath, rel, maxFileBytes);
      if (!digest) continue;
      const key = `${scopeKey}::${rel}`;
      let entry = histories.get(key);
      if (!entry) {
        entry = { seen: new Set([digest]), chain: [digest], consecutiveReturns: 0 };
        histories.set(key, entry);
        continue;
      }
      entry.chain.push(digest);
      if (entry.seen.has(digest)) {
        entry.consecutiveReturns += 1;
      } else {
        entry.consecutiveReturns = 0;
        entry.seen.add(digest);
      }
      if (entry.consecutiveReturns >= threshold) {
        return {
          tripped: true,
          file: rel,
          returns: entry.consecutiveReturns,
          threshold,
          observations: entry.chain.length,
          distinctStates: entry.seen.size,
        };
      }
    }
    return { tripped: false };
  }

  function snapshot() {
    const files = {};
    for (const [k, v] of histories.entries()) {
      files[k] = {
        observations: v.chain.length,
        distinctStates: v.seen.size,
        consecutiveReturns: v.consecutiveReturns,
      };
    }
    return { threshold, files };
  }

  return { observe, snapshot };
}

/**
 * 复用 prereview-probe 同源三项硬核验（verifyCommands + Scope Guard + scanWorktreeForSecrets），
 * 作为 crazy_quorum 沙箱自动合入的必要前置证据。
 */
export async function runSandboxPrecheck({
  workDir,
  baseCommit,
  taskId = "crazy_subtask",
  runId = "crazy_run",
  contract = {},
  executeVerifyCommands = executeTaskVerifyCommands,
  verifyTimeoutMs = 120_000,
} = {}) {
  const startedAt = new Date().toISOString();
  const allowedPaths = Array.isArray(contract.allowedPaths) ? contract.allowedPaths : [];
  const forbiddenPaths = Array.isArray(contract.forbiddenPaths) ? contract.forbiddenPaths : [];
  const verifyCommands = Array.isArray(contract.verifyCommands)
    ? contract.verifyCommands.map((c) => String(c || "").trim()).filter(Boolean)
    : [];

  const scopeRaw = collectDiffAndScope(workDir, {
    baseCommit,
    strict: false,
    allowedPaths,
    forbiddenPaths,
  });
  const scope = {
    status: scopeRaw.scopeBlocked ? "failed" : "passed",
    ...scopeRaw,
    changedCount: scopeRaw.changedFiles.length,
  };

  const scanRaw = scanWorktreeForSecrets({ workDir, baseCommit });
  const secrets = {
    status: scanRaw.ok && scanRaw.findings.length === 0 ? "passed" : "failed",
    findings: scanRaw.findings || [],
    count: scanRaw.findings?.length || 0,
    scannedFiles: scanRaw.scannedFiles || [],
    diffRef: scanRaw.diffRef || baseCommit || "HEAD",
  };

  let verify;
  if (!verifyCommands.length) {
    verify = {
      status: "skipped",
      reason: "no_verify_commands",
      allPassed: null,
      passedCount: 0,
      failedCount: 0,
      totalCount: 0,
      durationMs: 0,
      results: [],
    };
  } else {
    const report = await executeVerifyCommands({
      task: {
        id: taskId,
        runs: [{ id: runId, worktreePath: workDir }],
        contract: { verifyCommands },
      },
      timeoutMs: verifyTimeoutMs,
      verification: { requireFull: true, changedFiles: scopeRaw.changedFiles },
    });
    verify = {
      status: report.allPassed ? "passed" : "failed",
      allPassed: Boolean(report.allPassed),
      passedCount: report.passedCount ?? 0,
      failedCount: report.failedCount ?? 0,
      totalCount: report.totalCount ?? verifyCommands.length,
      durationMs: report.durationMs ?? 0,
      results: report.results || [],
    };
  }

  const failedChecks = [];
  if (verify.status === "failed") failedChecks.push("verify");
  if (scope.status === "failed") failedChecks.push("scope");
  if (secrets.status === "failed") failedChecks.push("secrets");

  const completedAt = new Date().toISOString();
  return {
    status: failedChecks.length ? "failed" : "passed",
    head: getHeadCommit(workDir),
    checks: { verify, scope, secrets },
    failedChecks,
    startedAt,
    completedAt,
  };
}

function normalizeUsageDelta(usage = null, model = "", pricingConfig = null) {
  if (!usage || typeof usage !== "object") {
    return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0, costUsd: 0 };
  }
  const inputTokens = Math.max(0, Number(usage.inputTokens ?? usage.prompt_tokens ?? 0) || 0);
  const outputTokens = Math.max(0, Number(usage.outputTokens ?? usage.completion_tokens ?? 0) || 0);
  const reasoningTokens = Math.max(0, Number(usage.reasoningTokens ?? 0) || 0);
  const cachedTokens = Math.max(0, Number(usage.cachedTokens ?? 0) || 0);
  const totalTokens = Math.max(0, Number(usage.totalTokens ?? usage.total_tokens ?? (inputTokens + outputTokens)) || 0);
  const explicitCost = Number(usage.costUsd);
  const costUsd = Number.isFinite(explicitCost) && explicitCost >= 0
    ? explicitCost
    : computeRecordCostUsd(
        { inputTokens, outputTokens, cachedTokens },
        model || "",
        { customPricing: pricingConfig || undefined }
      );
  return { inputTokens, outputTokens, reasoningTokens, cachedTokens, totalTokens, costUsd };
}

function defaultParseJsonBlock(text = "") {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try { return JSON.parse(candidate); } catch { return null; }
}

export function createCrazyScheduler({
  projects,
  tasks = null,
  memberRegistry,
  warRoomBus,
  mergeManager,
  tokenLedger = null,
  secretVault = null,
  persist = null,
  onEvent = null,
  roleExecutor = null,
  executeVerifyCommands = executeTaskVerifyCommands,
  defaultGuardrails = DEFAULT_CRAZY_GUARDRAILS,
} = {}) {
  if (!projects || !memberRegistry || !warRoomBus || !mergeManager) {
    throw new TypeError("createCrazyScheduler requires projects, memberRegistry, warRoomBus, and mergeManager");
  }

  const sessions = new Map(); // sessionId -> session record
  const controllers = new Map(); // sessionId -> AbortController
  const activePromises = new Map(); // sessionId -> Promise
  let disposed = false;

  function emit(type, payload) {
    try { onEvent?.(type, payload); } catch {}
  }

  function audit(type, detail) {
    try { persist?.({ type, ...detail }); } catch {}
  }

  function cloneSession(s) {
    return structuredClone(s);
  }

  function resolveProject(projectId) {
    const proj = typeof projects.get === "function" ? projects.get(projectId) : projects[projectId];
    if (!proj) throw crazyError(`工程不存在: ${projectId}`, 404, "CRAZY_PROJECT_NOT_FOUND");
    if (!proj.rootPath || !isGitRepository(proj.rootPath)) {
      throw crazyError("疯狂模式必须运行在 Git 仓库工程中，以创建隔离沙箱分支 crazy/<runId>", 409, "CRAZY_GIT_REQUIRED");
    }
    return proj;
  }

  function resolveMemberRef(ref) {
    if (!ref) return null;
    if (typeof ref === "object" && ref.id) return memberRegistry.get(ref.id) || ref;
    const raw = String(ref).trim().replace(/^@/, "");
    return memberRegistry.get(raw) || memberRegistry.findByName(raw) || null;
  }

  function resolveRoleBindings(rolesInput = {}, { requireSecret = false } = {}) {
    const pool = memberRegistry.listCrazyModeEligible({ requireEnabled: true, requireSecret });
    const bindings = {};
    for (const role of CRAZY_ROLES) {
      const requested = rolesInput?.[role];
      let member;
      if (requested !== undefined && requested !== null && requested !== "") {
        member = resolveMemberRef(requested);
        assertCrazyModeEligible(member, { requireEnabled: true, requireSecret });
      } else {
        if (!pool.length) {
          throw crazyError(
            "没有可用于疯狂模式的非 GUI 成员（请至少配置一个已启用的 api / cli / mcp 成员）",
            409,
            "CRAZY_NO_ELIGIBLE_MEMBERS"
          );
        }
        const idx = CRAZY_ROLES.indexOf(role) % pool.length;
        member = pool[idx];
        assertCrazyModeEligible(member, { requireEnabled: true, requireSecret });
      }
      bindings[role] = {
        id: member.id,
        name: member.name,
        kind: member.kind,
        model: member.model || "",
        provider: member.provider || "",
      };
    }
    return bindings;
  }

  function addUsage(session, role, usageDelta, model = "") {
    const delta = normalizeUsageDelta(usageDelta, model || session.roles[role]?.model || "");
    session.usage.inputTokens += delta.inputTokens;
    session.usage.outputTokens += delta.outputTokens;
    session.usage.reasoningTokens += delta.reasoningTokens;
    session.usage.cachedTokens += delta.cachedTokens;
    session.usage.totalTokens += delta.totalTokens;
    session.usage.costUsd = Number((session.usage.costUsd + delta.costUsd).toFixed(6));
    session.usage.byRole[role] = (session.usage.byRole[role] || 0) + delta.totalTokens;
    return delta;
  }

  function checkBudgetGuardrail(session) {
    if (session.usage.totalTokens >= session.guardrails.maxTokens) {
      return {
        tripped: true,
        code: "BUDGET_TOKENS_EXCEEDED",
        reason: `预算上限熔断：累计消耗 ${session.usage.totalTokens} tokens 已达上限 ${session.guardrails.maxTokens}`,
      };
    }
    if (session.usage.costUsd >= session.guardrails.maxCostUsd) {
      return {
        tripped: true,
        code: "BUDGET_COST_EXCEEDED",
        reason: `费用上限熔断：累计费用 $${session.usage.costUsd.toFixed(4)} 已达上限 $${session.guardrails.maxCostUsd.toFixed(4)}`,
      };
    }
    return { tripped: false };
  }

  async function defaultExecuteRole(role, ctx) {
    const { session, member, subtask, worktreePath, precheck, reworkReason, signal } = ctx;
    if (role === "chair") {
      if (!session.subtasks.length) {
        return {
          planSummary: `拆分并推进任务目标：${session.goal}`,
          subtasks: [{
            id: "sub_01",
            title: session.goal.slice(0, 80),
            goal: session.goal,
            allowedPaths: [...session.contract.allowedPaths],
            forbiddenPaths: [...session.contract.forbiddenPaths],
            verifyCommands: [...session.contract.verifyCommands],
          }],
          decisionAnswer: "execute_single_sandbox_plan",
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
        };
      }
      const next = session.subtasks.find((s) => s.status !== "done");
      return {
        planSummary: `继续推进子任务「${next?.title || session.goal}」`,
        activeSubtaskId: next?.id || null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      };
    }

    if (role === "worker") {
      if (member.kind === "api") {
        const providerKey = secretVault?.getKey?.(member.id) || "";
        const res = await runApiSandboxToolLoop(member, providerKey, {
          systemPrompt: `你是疯狂模式 Worker，必须在绑定 Worktree 内完成目标「${subtask.goal}」，修改后运行白名单测试。`,
          messages: [{
            role: "user",
            content: reworkReason
              ? `返工要求：${reworkReason}\n目标：${subtask.goal}`
              : `请完成子任务：${subtask.goal}`,
          }],
          worktreePath,
          allowedPaths: subtask.allowedPaths,
          forbiddenPaths: subtask.forbiddenPaths,
          allowedTestCommands: subtask.verifyCommands,
          warRoomBus,
          projectId: session.projectId,
          taskId: session.taskId,
          runId: session.runId,
          tokenLedger,
          ledgerContext: { projectId: session.projectId, taskId: session.taskId || "", runId: session.runId },
          maxRounds: 6,
          signal,
        });
        return {
          ok: Boolean(res.ok),
          summary: res.reply || res.error || "Worker 执行结束",
          usage: res.usage,
          error: res.ok ? null : res.error,
        };
      }
      if (member.kind === "cli") {
        const scopeHint = subtask.allowedPaths?.length ? `允许修改范围：${subtask.allowedPaths.join(", ")}` : "请仅修改与目标直接相关的文件";
        const verifyHint = subtask.verifyCommands?.length ? `验收命令：${subtask.verifyCommands.join(" && ")}` : "";
        const prompt = [
          reworkReason ? `【返工要求】${reworkReason}` : "",
          `【疯狂模式隔离沙箱子任务】${subtask.goal}`,
          `工作目录：${worktreePath}（严禁修改工作区外文件，严禁推送远端或操作 main）`,
          scopeHint,
          verifyHint,
        ].filter(Boolean).join("\n");
        const cliRes = await sendCliChat(member, {
          prompt,
          mode: "develop",
          cwd: worktreePath,
          signal,
        });
        return {
          ok: Boolean(cliRes?.ok),
          summary: cliRes?.reply || cliRes?.error || "CLI Worker 执行结束",
          usage: cliRes?.usage || { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
          error: cliRes?.ok ? null : (cliRes?.error || "CLI_EXECUTION_FAILED"),
        };
      }
      return {
        ok: false,
        summary: `默认执行器暂不支持 ${member.kind} 通道作为 Worker（请绑定 API 或 CLI 成员，或注入自定义 roleExecutor）`,
        error: "ROLE_EXECUTOR_REQUIRED",
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      };
    }

    if (role === "critic") {
      const precheckOk = precheck?.status === "passed";
      return {
        outcome: precheckOk ? "PASS" : "REWORK",
        summary: precheckOk
          ? `prereview-probe 全部通过（head ${String(precheck.head || "").slice(0, 10)}），判定 PASS`
          : `prereview-probe 未通过（${(precheck?.failedChecks || []).join(", ") || "verify"}），打回返工`,
        reasons: precheckOk ? [] : (precheck?.failedChecks || ["precheck_failed"]),
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      };
    }

    // chronicler
    const doneCount = session.subtasks.filter((s) => s.status === "done").length;
    return {
      summary: `沙箱分支 ${session.sandboxBranch}：已完成 ${doneCount}/${session.subtasks.length} 项子任务，共合入 ${session.mergedCommits.length} 次提交，累计消耗 ${session.usage.totalTokens} tokens（$${session.usage.costUsd.toFixed(4)}）。`,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    };
  }

  async function invokeRole(role, ctx, customExecutor) {
    const execFn = typeof customExecutor === "function"
      ? customExecutor
      : (typeof roleExecutor === "function" ? roleExecutor : defaultExecuteRole);
    const fullMember = memberRegistry.get(ctx.session.roles[role].id) || ctx.session.roles[role];
    assertCrazyModeEligible(fullMember, { requireEnabled: true, requireSecret: false });
    const raw = await execFn(role, { ...ctx, member: fullMember });
    if (typeof raw === "string") {
      return defaultParseJsonBlock(raw) || { summary: raw };
    }
    return raw && typeof raw === "object" ? raw : {};
  }

  function safePostBus(session, role, fields) {
    const m = session.roles[role];
    return warRoomBus.postMessage({
      ...fields,
      projectId: session.projectId,
      taskId: session.taskId || null,
      runId: session.taskId ? session.runId : null,
      sender: `${m.name}(${role})`,
      memberId: m.id,
      memberKind: m.kind,
    });
  }

  async function finalizeChronicler(session, { project, customExecutor, signal }) {
    let chRes = {};
    try {
      chRes = await invokeRole("chronicler", { session, project, signal }, customExecutor);
      if (chRes?.usage) addUsage(session, "chronicler", chRes.usage);
    } catch (err) {
      chRes = { summary: `记录者摘要降级生成：${scrubSecrets(err?.message || String(err))}` };
    }

    const completedSubtasks = session.subtasks.filter((s) => s.status === "done").map((s) => ({ id: s.id, title: s.title, mergedCommit: s.mergedCommit || null }));
    const pendingSubtasks = session.subtasks.filter((s) => s.status !== "done").map((s) => ({ id: s.id, title: s.title, status: s.status }));
    const chronicle = {
      summary: scrubSecrets(String(chRes?.summary || `疯狂模式会话 ${session.id} 结束（状态：${session.status}）`)).slice(0, 2000),
      sandboxBranch: session.sandboxBranch,
      baseCommit: session.baseCommit,
      sandboxHead: session.sandboxHead,
      completedSubtasks,
      pendingSubtasks,
      mergedCommits: [...session.mergedCommits],
      totalRounds: session.currentRound,
      usage: { ...session.usage },
      haltCode: session.haltCode,
      haltReason: session.haltReason,
      readyForHumanMainMerge: session.mergedCommits.length > 0 && session.sandboxHead !== session.baseCommit,
      generatedAt: new Date().toISOString(),
    };
    session.chronicle = chronicle;
    try {
      safePostBus(session, "chronicler", {
        type: "EVIDENCE",
        topicId: `${session.topicId}:chronicle`,
        text: chronicle.summary,
        payload: {
          status: session.status,
          sandboxBranch: session.sandboxBranch,
          sandboxHead: session.sandboxHead,
          mergedCount: session.mergedCommits.length,
          haltCode: session.haltCode,
        },
      });
    } catch {}
    return chronicle;
  }

  async function runSessionLoop(session, { project, customExecutor, signal, keepWorkerWorktrees = false }) {
    const thrashing = createFileThrashingDetector({
      maxReturns: session.guardrails.thrashingMaxReturns,
      maxFileBytes: session.guardrails.maxFileBytes,
    });
    const workerWorktrees = new Map(); // subtaskId -> { worktreePath, branch, baseCommit, sandboxBranch }

    function halt(code, reason, extra = {}) {
      session.status = "halted";
      session.haltCode = code;
      session.haltReason = scrubSecrets(reason).slice(0, 400);
      session.haltDetails = extra;
      session.updatedAt = new Date().toISOString();
      session.finishedAt = session.updatedAt;
      audit("crazy.session_halted", {
        sessionId: session.id,
        projectId: session.projectId,
        runId: session.runId,
        sandboxBranch: session.sandboxBranch,
        haltCode: code,
        haltReason: session.haltReason,
        ...extra,
      });
      emit("crazy.session_halted", { session: cloneSession(session), haltCode: code, haltReason: session.haltReason, ...extra });
    }

    try {
      for (let round = 1; round <= session.guardrails.maxRounds + 1; round += 1) {
        if (disposed || signal.aborted) {
          session.status = "stopped";
          session.haltCode = "USER_STOPPED";
          session.haltReason = "会话已中止";
          session.finishedAt = new Date().toISOString();
          break;
        }
        if (round > session.guardrails.maxRounds) {
          halt(
            "MAX_ROUNDS_EXCEEDED",
            `最大轮次熔断：已达到最大轮次上限 ${session.guardrails.maxRounds}，仍有未完成子任务`
          );
          break;
        }

        const preBudget = checkBudgetGuardrail(session);
        if (preBudget.tripped) {
          halt(preBudget.code, preBudget.reason);
          break;
        }

        session.currentRound = round;
        session.updatedAt = new Date().toISOString();
        const roundRecord = {
          round,
          startedAt: session.updatedAt,
          subtaskId: null,
          chair: null,
          worker: null,
          precheck: null,
          critic: null,
          sandboxMerge: null,
          finishedAt: null,
        };
        session.rounds.push(roundRecord);
        emit("crazy.round_started", { sessionId: session.id, projectId: session.projectId, round });

        // ------------------------------------------------------------------
        // 1. Chair：任务拆分、策略决策与当前轮次子任务指派
        // ------------------------------------------------------------------
        const chairOut = await invokeRole("chair", { session, project, round, signal }, customExecutor);
        addUsage(session, "chair", chairOut?.usage);
        if (!session.subtasks.length) {
          const rawSubs = Array.isArray(chairOut?.subtasks) && chairOut.subtasks.length
            ? chairOut.subtasks
            : [{ id: "sub_01", title: session.goal.slice(0, 80), goal: session.goal }];
          session.subtasks = rawSubs.map((s, idx) => ({
            id: String(s?.id || `sub_${String(idx + 1).padStart(2, "0")}`).replace(/[^a-zA-Z0-9._-]/g, "_"),
            title: scrubSecrets(String(s?.title || s?.goal || `子任务 ${idx + 1}`)).slice(0, 120),
            goal: scrubSecrets(String(s?.goal || s?.title || session.goal)).slice(0, 1000),
            allowedPaths: Array.isArray(s?.allowedPaths) && s.allowedPaths.length ? [...s.allowedPaths] : [...session.contract.allowedPaths],
            forbiddenPaths: Array.isArray(s?.forbiddenPaths) && s.forbiddenPaths.length ? [...s.forbiddenPaths] : [...session.contract.forbiddenPaths],
            verifyCommands: Array.isArray(s?.verifyCommands) && s.verifyCommands.length ? [...s.verifyCommands] : [...session.contract.verifyCommands],
            status: "pending",
            attempts: 0,
            lastFeedback: "",
            mergedCommit: null,
          }));
          safePostBus(session, "chair", {
            type: "PROPOSAL",
            topicId: `${session.topicId}:plan`,
            text: chairOut?.planSummary || `共拆分 ${session.subtasks.length} 项子任务`,
            payload: { subtasks: session.subtasks.map((s) => ({ id: s.id, title: s.title })) },
          });
          safePostBus(session, "chair", {
            type: "DECISION",
            topicId: `${session.topicId}:plan`,
            text: chairOut?.planSummary || `锁定执行计划（${session.subtasks.length} 项子任务）`,
            answer: chairOut?.decisionAnswer || session.subtasks.map((s) => s.id).join(","),
          });
        }
        roundRecord.chair = { summary: scrubSecrets(String(chairOut?.planSummary || "")).slice(0, 400) };

        const postChairBudget = checkBudgetGuardrail(session);
        if (postChairBudget.tripped) {
          roundRecord.finishedAt = new Date().toISOString();
          halt(postChairBudget.code, postChairBudget.reason);
          break;
        }

        const activeSubtask = (chairOut?.activeSubtaskId && session.subtasks.find((s) => s.id === chairOut.activeSubtaskId && s.status !== "done"))
          || session.subtasks.find((s) => s.status !== "done");
        if (!activeSubtask) {
          roundRecord.finishedAt = new Date().toISOString();
          session.status = "completed";
          session.finishedAt = new Date().toISOString();
          break;
        }
        roundRecord.subtaskId = activeSubtask.id;
        activeSubtask.status = "running";
        activeSubtask.attempts += 1;

        // ------------------------------------------------------------------
        // 2. Worker：在派生自 crazy/<runId> 的隔离 Worktree 中执行并提交
        // ------------------------------------------------------------------
        let wt = workerWorktrees.get(activeSubtask.id);
        if (!wt || !fs.existsSync(wt.worktreePath)) {
          const slug = `${activeSubtask.id}-r${round}`;
          const wtPath = path.join(project.rootPath, ".td-worktrees", `crazy-${session.runId}-${slug}`);
          const created = createCrazyWorkerWorktree(project.rootPath, {
            runId: session.runId,
            workerSlug: slug,
            worktreePath: wtPath,
            sandboxBranch: session.sandboxBranch,
          });
          if (!created.ok) {
            throw crazyError(created.error || "创建疯狂模式 Worker 工作区失败", 500, "CRAZY_WORKTREE_FAILED");
          }
          wt = created;
          workerWorktrees.set(activeSubtask.id, wt);
        }

        const subTopic = `${session.topicId}:${activeSubtask.id}`;
        safePostBus(session, "worker", {
          type: "CLAIM",
          topicId: subTopic,
          text: `认领子任务「${activeSubtask.title}」（第 ${activeSubtask.attempts} 次尝试，分支 ${wt.branch}）`,
          payload: { subtaskId: activeSubtask.id, branch: wt.branch, attempt: activeSubtask.attempts },
        });

        const workerOut = await invokeRole("worker", {
          session,
          project,
          round,
          subtask: activeSubtask,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          baseCommit: wt.baseCommit,
          reworkReason: activeSubtask.lastFeedback || "",
          signal,
        }, customExecutor);
        addUsage(session, "worker", workerOut?.usage);

        if (workerOut?.error === "ROLE_EXECUTOR_REQUIRED") {
          roundRecord.worker = { ok: false, summary: scrubSecrets(String(workerOut.summary || "")).slice(0, 400) };
          roundRecord.finishedAt = new Date().toISOString();
          halt("CRAZY_CHANNEL_UNSUPPORTED", workerOut.summary || "当前 Worker 通道不支持默认自动执行");
          break;
        }

        const postWorkerBudget = checkBudgetGuardrail(session);
        if (postWorkerBudget.tripped) {
          roundRecord.worker = { summary: scrubSecrets(String(workerOut?.summary || "")).slice(0, 400) };
          roundRecord.finishedAt = new Date().toISOString();
          halt(postWorkerBudget.code, postWorkerBudget.reason);
          break;
        }

        // 先检测文件震荡（基于真实工作区内容 SHA-256），触发则立刻熔断，绝不继续提交或合入
        const preCommitScope = collectDiffAndScope(wt.worktreePath, {
          baseCommit: wt.baseCommit,
          strict: false,
          allowedPaths: activeSubtask.allowedPaths,
          forbiddenPaths: activeSubtask.forbiddenPaths,
        });
        const thrashCheck = thrashing.observe(wt.worktreePath, preCommitScope.changedFiles, { scopeKey: activeSubtask.id });
        if (thrashCheck.tripped) {
          roundRecord.worker = {
            summary: scrubSecrets(String(workerOut?.summary || "")).slice(0, 400),
            thrashing: thrashCheck,
          };
          roundRecord.finishedAt = new Date().toISOString();
          emit("crazy.fuse_tripped", { sessionId: session.id, projectId: session.projectId, fuse: thrashCheck });
          halt(
            "FILE_THRASHING_FUSE",
            `文件震荡熔断：文件 ${thrashCheck.file} 连续回退 ${thrashCheck.returns} 次（阈值 ${thrashCheck.threshold}），已强制中止疯狂模式`,
            { fuse: thrashCheck }
          );
          break;
        }

        const commitRes = commitWorktreeChanges(wt.worktreePath, {
          baseCommit: wt.baseCommit,
          allowedPaths: activeSubtask.allowedPaths,
          forbiddenPaths: activeSubtask.forbiddenPaths,
          message: `feat(crazy): ${activeSubtask.id} round ${round}`,
        });
        const currentHead = getHeadCommit(wt.worktreePath);
        roundRecord.worker = {
          ok: commitRes.ok && workerOut?.ok !== false,
          headCommit: currentHead,
          changedFiles: commitRes.scope?.changedFiles || preCommitScope.changedFiles,
          scopeBlocked: Boolean(commitRes.scope?.scopeBlocked),
          summary: scrubSecrets(String(workerOut?.summary || "")).slice(0, 400),
          ...(commitRes.ok ? {} : { commitError: commitRes.error }),
        };

        safePostBus(session, "worker", {
          type: "EVIDENCE",
          topicId: subTopic,
          text: workerOut?.summary || `第 ${round} 轮提交 ${currentHead.slice(0, 10)}（${roundRecord.worker.changedFiles.length} 个文件）`,
          payload: {
            round,
            headCommit: currentHead,
            changedFiles: roundRecord.worker.changedFiles,
            scopeBlocked: roundRecord.worker.scopeBlocked,
          },
        });

        // ------------------------------------------------------------------
        // 3. Critic：强制运行 prereview-probe + 独立 VERDICT 判定
        // ------------------------------------------------------------------
        const precheck = await runSandboxPrecheck({
          workDir: wt.worktreePath,
          baseCommit: wt.baseCommit,
          taskId: session.taskId || activeSubtask.id,
          runId: session.runId,
          contract: activeSubtask,
          executeVerifyCommands,
        });
        roundRecord.precheck = {
          status: precheck.status,
          head: precheck.head,
          failedChecks: precheck.failedChecks,
          verifyStatus: precheck.checks.verify.status,
          scopeStatus: precheck.checks.scope.status,
          secretsStatus: precheck.checks.secrets.status,
        };

        const criticOut = await invokeRole("critic", {
          session,
          project,
          round,
          subtask: activeSubtask,
          worktreePath: wt.worktreePath,
          branch: wt.branch,
          headCommit: currentHead,
          precheck,
          workerOutput: workerOut,
          signal,
        }, customExecutor);
        addUsage(session, "critic", criticOut?.usage);

        const rawOutcome = String(criticOut?.outcome || criticOut?.verdict || "REWORK").trim().toUpperCase();
        const precheckPassed = precheck.status === "passed" &&
          precheck.checks.scope.status === "passed" &&
          precheck.checks.secrets.status === "passed" &&
          precheck.checks.verify.status !== "failed";
        const hasNewCommit = Boolean(commitRes.ok && currentHead && currentHead !== wt.baseCommit);

        let effectiveOutcome = rawOutcome === "PASS" ? "PASS" : (rawOutcome === "FAIL" ? "FAIL" : "REWORK");
        const verdictReasons = Array.isArray(criticOut?.reasons) ? [...criticOut.reasons] : [];
        if (effectiveOutcome === "PASS" && !precheckPassed) {
          effectiveOutcome = "REWORK";
          verdictReasons.push(`prereview-probe 未通过 (${precheck.failedChecks.join(", ")})`);
        }
        if (effectiveOutcome === "PASS" && !hasNewCommit) {
          effectiveOutcome = "REWORK";
          verdictReasons.push("隔离分支尚未产生有效新提交");
        }

        const verdictPosted = safePostBus(session, "critic", {
          type: "VERDICT",
          topicId: subTopic,
          text: criticOut?.summary || (effectiveOutcome === "PASS" ? "VERDICT=PASS" : `VERDICT=${effectiveOutcome}: ${verdictReasons.join("; ")}`),
          payload: {
            outcome: effectiveOutcome,
            requestedOutcome: rawOutcome,
            precheckStatus: precheck.status,
            failedChecks: precheck.failedChecks,
            headCommit: currentHead,
            reasons: verdictReasons,
          },
        });
        roundRecord.critic = {
          outcome: effectiveOutcome,
          verdictId: verdictPosted.message?.id || null,
          reasons: verdictReasons,
          summary: scrubSecrets(String(criticOut?.summary || "")).slice(0, 400),
        };

        const postCriticBudget = checkBudgetGuardrail(session);
        if (postCriticBudget.tripped) {
          roundRecord.finishedAt = new Date().toISOString();
          halt(postCriticBudget.code, postCriticBudget.reason);
          break;
        }

        // ------------------------------------------------------------------
        // 4. prereview-probe PASSED + VERDICT=PASS → crazy_quorum 自动合入沙箱分支
        //    （严格仅合入 crazy/<runId>，绝不触碰 main）
        // ------------------------------------------------------------------
        if (effectiveOutcome === "PASS" && precheckPassed && hasNewCommit) {
          if (!isCrazySandboxBranch(session.sandboxBranch)) {
            throw crazyError("安全门禁拦截：crazy_quorum 仅允许合入 crazy/<runId> 沙箱分支", 403, "CRAZY_INVALID_SANDBOX_BRANCH");
          }
          try {
            const merged = await mergeManager.execute(
              {
                taskId: session.taskId || `${session.id}:${activeSubtask.id}`,
                runId: session.runId,
                root: project.rootPath,
                targetBranch: session.sandboxBranch,
                taskBranch: wt.branch,
                sourceDir: wt.worktreePath,
                contract: {
                  allowedPaths: activeSubtask.allowedPaths,
                  forbiddenPaths: activeSubtask.forbiddenPaths,
                  verifyCommands: activeSubtask.verifyCommands,
                },
                verification: { requireFull: true },
                current: () => !disposed && !signal.aborted && session.status === "running",
              },
              "publish",
              { confirmedBy: "crazy_quorum" }
            );
            session.sandboxHead = merged.commit;
            activeSubtask.status = "done";
            activeSubtask.mergedCommit = merged.commit;
            activeSubtask.lastFeedback = "";
            const mergeRec = {
              round,
              subtaskId: activeSubtask.id,
              workerBranch: wt.branch,
              sandboxBranch: session.sandboxBranch,
              commit: merged.commit,
              confirmedBy: "crazy_quorum",
              verdictId: verdictPosted.message?.id || null,
            };
            session.mergedCommits.push(mergeRec);
            roundRecord.sandboxMerge = { ok: true, ...mergeRec };
            if (!keepWorkerWorktrees) {
              cleanupCrazyWorktree(project.rootPath, wt.worktreePath);
              workerWorktrees.delete(activeSubtask.id);
            }
            audit("crazy.sandbox_merged", {
              sessionId: session.id,
              projectId: session.projectId,
              runId: session.runId,
              ...mergeRec,
            });
            emit("crazy.sandbox_merged", { sessionId: session.id, projectId: session.projectId, ...mergeRec });
          } catch (mergeErr) {
            const msg = scrubSecrets(mergeErr?.message || String(mergeErr));
            activeSubtask.status = "rework";
            activeSubtask.lastFeedback = `沙箱合入被拦截：${msg}`;
            roundRecord.sandboxMerge = {
              ok: false,
              code: mergeErr?.code || "SANDBOX_MERGE_FAILED",
              error: msg,
            };
          }
        } else {
          activeSubtask.status = "rework";
          activeSubtask.lastFeedback = verdictReasons.join("；") || criticOut?.summary || "评审未通过，请返工修正";
        }

        roundRecord.finishedAt = new Date().toISOString();
        emit("crazy.round_completed", {
          sessionId: session.id,
          projectId: session.projectId,
          round,
          roundRecord,
          usage: { ...session.usage },
        });

        if (session.subtasks.length > 0 && session.subtasks.every((s) => s.status === "done")) {
          session.status = "completed";
          session.finishedAt = new Date().toISOString();
          break;
        }
      }

      if (session.status === "running") {
        session.status = session.subtasks.every((s) => s.status === "done") ? "completed" : "halted";
        session.finishedAt = new Date().toISOString();
      }
    } catch (err) {
      session.status = signal.aborted ? "stopped" : "failed";
      session.haltCode = err?.code || (signal.aborted ? "USER_STOPPED" : "CRAZY_EXECUTION_ERROR");
      session.haltReason = scrubSecrets(err?.message || String(err)).slice(0, 400);
      session.finishedAt = new Date().toISOString();
      audit("crazy.session_failed", {
        sessionId: session.id,
        projectId: session.projectId,
        runId: session.runId,
        code: session.haltCode,
        error: session.haltReason,
      });
    } finally {
      if (!keepWorkerWorktrees) {
        for (const wt of workerWorktrees.values()) {
          cleanupCrazyWorktree(project.rootPath, wt.worktreePath);
        }
      }
      session.updatedAt = new Date().toISOString();
      await finalizeChronicler(session, { project, customExecutor, signal });
      audit("crazy.session_finished", {
        sessionId: session.id,
        projectId: session.projectId,
        runId: session.runId,
        sandboxBranch: session.sandboxBranch,
        status: session.status,
        rounds: session.currentRound,
        mergedCount: session.mergedCommits.length,
        haltCode: session.haltCode,
        totalTokens: session.usage.totalTokens,
        costUsd: session.usage.costUsd,
      });
      emit("crazy.session_finished", { session: cloneSession(session) });
      controllers.delete(session.id);
      activePromises.delete(session.id);
    }

    return cloneSession(session);
  }

  async function startSession(input = {}) {
    if (disposed) throw crazyError("疯狂模式调度器已关闭", 503, "CRAZY_DISPOSED");
    const projectId = String(input.projectId || "").trim();
    if (!projectId) throw crazyError("缺少 projectId", 400, "CRAZY_MISSING_PROJECT");
    const project = resolveProject(projectId);

    const taskId = input.taskId ? String(input.taskId).trim() : null;
    const task = taskId && tasks ? (typeof tasks.get === "function" ? tasks.get(taskId) : tasks[taskId]) : null;
    if (taskId && tasks && !task) throw crazyError(`任务不存在: ${taskId}`, 404, "CRAZY_TASK_NOT_FOUND");
    if (task && task.projectId !== projectId) throw crazyError(`任务 ${taskId} 不属于工程 ${projectId}`, 400, "CRAZY_TASK_PROJECT_MISMATCH");

    const goal = scrubSecrets(String(input.goal || task?.contract?.goal || task?.title || "")).trim();
    if (!goal) throw crazyError("缺少疯狂模式执行目标 goal", 400, "CRAZY_MISSING_GOAL");

    // 强制四角色成员资格校验（硬性排除 kind=gui 通道）
    const roles = resolveRoleBindings(input.roles || {}, { requireSecret: Boolean(input.requireSecret) });

    const runId = input.runId && /^[a-zA-Z0-9_-]+$/.test(String(input.runId))
      ? String(input.runId)
      : `run_${crypto.randomBytes(6).toString("hex")}`;
    const baseRef = String(input.baseRef || project.defaultBranch || "HEAD");
    const sandbox = createCrazySandboxBranch(project.rootPath, { runId, baseRef });
    if (!sandbox.ok) {
      throw crazyError(sandbox.error || "创建沙箱分支失败", 500, "CRAZY_SANDBOX_BRANCH_FAILED");
    }

    const contract = {
      allowedPaths: Array.isArray(input.allowedPaths)
        ? [...input.allowedPaths]
        : (Array.isArray(task?.contract?.allowedPaths) ? [...task.contract.allowedPaths] : []),
      forbiddenPaths: Array.isArray(input.forbiddenPaths)
        ? [...input.forbiddenPaths]
        : (Array.isArray(task?.contract?.forbiddenPaths) ? [...task.contract.forbiddenPaths] : []),
      verifyCommands: Array.isArray(input.verifyCommands)
        ? [...input.verifyCommands]
        : (Array.isArray(task?.contract?.verifyCommands) ? [...task.contract.verifyCommands] : []),
    };

    const gIn = input.guardrails && typeof input.guardrails === "object" ? input.guardrails : {};
    const guardrails = {
      maxRounds: clampInt(gIn.maxRounds ?? input.maxRounds, defaultGuardrails.maxRounds, 1, 50),
      maxTokens: clampInt(gIn.maxTokens ?? input.maxTokens, defaultGuardrails.maxTokens, 100, 10_000_000),
      maxCostUsd: clampFloat(gIn.maxCostUsd ?? input.maxCostUsd, defaultGuardrails.maxCostUsd, 0.0001, 500),
      thrashingMaxReturns: clampInt(gIn.thrashingMaxReturns ?? input.thrashingMaxReturns, defaultGuardrails.thrashingMaxReturns, 1, 20),
      maxFileBytes: clampInt(gIn.maxFileBytes, defaultGuardrails.maxFileBytes, 1024, 16 * 1024 * 1024),
    };

    const nowIso = new Date().toISOString();
    const session = {
      id: `crazy_${crypto.randomBytes(6).toString("hex")}`,
      runId,
      projectId,
      taskId,
      goal,
      topicId: String(input.topicId || `crazy_${runId}`),
      sandboxBranch: sandbox.branch,
      baseCommit: sandbox.baseCommit,
      sandboxHead: sandbox.baseCommit,
      roles,
      contract,
      guardrails,
      status: "running",
      currentRound: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        byRole: { chair: 0, worker: 0, critic: 0, chronicler: 0 },
      },
      subtasks: [],
      rounds: [],
      mergedCommits: [],
      haltCode: null,
      haltReason: "",
      haltDetails: null,
      chronicle: null,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
    };

    sessions.set(session.id, session);
    const controller = new AbortController();
    controllers.set(session.id, controller);

    audit("crazy.session_started", {
      sessionId: session.id,
      projectId: session.projectId,
      taskId: session.taskId,
      runId: session.runId,
      sandboxBranch: session.sandboxBranch,
      roles: Object.fromEntries(CRAZY_ROLES.map((r) => [r, roles[r].id])),
      guardrails,
    });
    emit("crazy.session_started", { session: cloneSession(session) });

    const loopPromise = runSessionLoop(session, {
      project,
      customExecutor: input.roleExecutor || null,
      signal: controller.signal,
      keepWorkerWorktrees: Boolean(input.keepWorkerWorktrees),
    });
    activePromises.set(session.id, loopPromise);

    if (input.awaitCompletion === true) {
      return loopPromise;
    }
    return { ...cloneSession(session), donePromise: loopPromise };
  }

  function getSession(sessionId) {
    const s = sessions.get(sessionId);
    return s ? cloneSession(s) : null;
  }

  function getSessionDiff(sessionId, { path: relPath = "" } = {}) {
    const s = sessions.get(sessionId);
    if (!s) throw crazyError(`疯狂模式会话不存在: ${sessionId}`, 404, "CRAZY_SESSION_NOT_FOUND");
    const project = resolveProject(s.projectId);
    const baseRef = s.baseCommit || project.defaultBranch || "main";
    const headRef = s.sandboxHead || s.sandboxBranch;
    const range = collectCommitRangeReview(project.rootPath, {
      baseRef,
      headRef,
      allowedPaths: s.contract?.allowedPaths || [],
      forbiddenPaths: s.contract?.forbiddenPaths || [],
    });
    const fileDiff = relPath
      ? collectCommitRangeFileDiff(project.rootPath, relPath, { baseRef, headRef })
      : null;
    return {
      sessionId: s.id,
      sandboxBranch: s.sandboxBranch,
      baseCommit: baseRef,
      sandboxHead: headRef,
      gitDiffCommand: `git diff ${String(baseRef).slice(0, 10)}..${s.sandboxBranch}`,
      changedFiles: range.changedFiles || [],
      fileStats: range.fileStats || [],
      totalAdded: range.totalAdded || 0,
      totalDeleted: range.totalDeleted || 0,
      mergedCommits: [...(s.mergedCommits || [])],
      ...(fileDiff ? { fileDiff } : {}),
    };
  }

  function listSessions({ projectId, taskId, status } = {}) {
    let items = [...sessions.values()];
    if (projectId) items = items.filter((s) => s.projectId === projectId);
    if (taskId) items = items.filter((s) => s.taskId === taskId);
    if (status) items = items.filter((s) => s.status === status);
    return items
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      .map(cloneSession);
  }

  function stopSession(sessionId, { reason = "用户手动中止疯狂模式会话" } = {}) {
    const s = sessions.get(sessionId);
    if (!s) throw crazyError(`疯狂模式会话不存在: ${sessionId}`, 404, "CRAZY_SESSION_NOT_FOUND");
    const ctrl = controllers.get(sessionId);
    if (ctrl && !ctrl.signal.aborted) {
      ctrl.abort(reason);
    }
    if (s.status === "running") {
      s.status = "stopped";
      s.haltCode = "USER_STOPPED";
      s.haltReason = scrubSecrets(reason).slice(0, 300);
      s.updatedAt = new Date().toISOString();
      s.finishedAt = s.updatedAt;
      audit("crazy.session_stopped", { sessionId: s.id, projectId: s.projectId, reason: s.haltReason });
      emit("crazy.session_stopped", { session: cloneSession(s) });
    }
    return cloneSession(s);
  }

  function dispose() {
    disposed = true;
    for (const ctrl of controllers.values()) {
      try { ctrl.abort("scheduler_disposed"); } catch {}
    }
    controllers.clear();
  }

  return {
    roles: CRAZY_ROLES,
    startSession,
    getSession,
    getSessionDiff,
    listSessions,
    stopSession,
    dispose,
  };
}
