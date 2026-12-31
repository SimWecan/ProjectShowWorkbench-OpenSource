/**
 * server/secretary/index.mjs — ProjectShow 秘书 Agent 核心协调器 (M6-P0 T1–T3)
 *
 * 完整覆盖：
 * - 默认关闭外接 API；Lite 通过 ExternalApiProvider 处理配置、探测与模型调用
 * - L0 0ms 确定性预路由（显式 @成员 绝不改派）+ 按工程隔离的会话粘性
 * - L1 秘书规划 + JSON 容错 + 最多 1 次 repair 重试 + 失败安全降级 L0
 * - 三档放权守卫：suggest 档只弹建议卡绝不私派；delegate 档支持读写双通道与 DAG 步骤水合
 * - 任务树真实性守门：写入步骤强制核对 git diff，识破“无真实变更证据，仅 AI 自述”
 * - 每次模型调用强制按工程写入 Token 账本 (client: "secretary-api")
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";
import { ExternalApiProvider } from "./external-api-provider.mjs";
import { LocalSlmProvider } from "./local-slm.mjs";
import { classifyInspirationWithLocalModel } from "./inspiration-classifier.mjs";
import { generateReviewBriefWithLocalModel } from "./review-brief.mjs";
import { planDockCommand, applyDockCommand } from "./dock-command.mjs";
import { planSchema } from "./plan-schema.mjs";
import { SKILL_PACKS } from "./skill-packs.mjs";
import { parseSkillRequest, prepareSkill, runSkill } from "./skill-runner.mjs";
import {
  extractJsonObject,
  sanitizeSecretaryConfig,
  validateAndNormalizePlan,
} from "./schema.mjs";
import { createPreRouter } from "./pre-router.mjs";
import { buildSecretaryPlanningPrompts } from "./context.mjs";
import {
  buildDeterministicDigest,
  evaluateReplyTruthfulness,
  hardCleanMemberReply,
} from "./digest.mjs";
import { createSecretaryTrace } from "./trace.mjs";
import { createSecretaryMemory, detectExplicitTeaching } from "./memory.mjs";

const DISABLED_MESSAGE = "智能助手外接 API 已关闭，本地模型尚未就绪。";

export function createSecretaryEngine({
  dataDir,
  secretVault,
  tokenLedger,
  onEvent,
  onAudit,
  deps, // { getProject, listProjects, listProjectTasks, getTask, createTask, listMembers, resolveMember, executeDirectMemberRead, executeIsolatedMemberWrite, inspectRunDiff }
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(dataDir, "secretary-config.json");
  // 仅信任进程启动设置。旧配置、密钥、HTTP 请求都不能激活外接协议。
  const provider = process.env.PROJECTSHOW_SECRETARY_PROVIDER === "external-api"
    ? new ExternalApiProvider({ dataDir, secretVault })
    : new LocalSlmProvider({ dataDir, onMetrics: metrics => onEvent?.("secretary.local.metrics", metrics) });
  const external = provider.kind === "external-api" ? provider : null;

  function requireLocal() {
    if (external) throw Object.assign(new Error("Lite 模式未启用本地模型"), { statusCode: 409 });
    return provider;
  }

  function requireExternal() {
    if (!external) throw Object.assign(new Error(DISABLED_MESSAGE), { statusCode: 409 });
    return external;
  }

  function normalizeConfig(input, base) {
    return {
      ...sanitizeSecretaryConfig(input, base),
      ...provider.settings(input, base),
    };
  }

  let config = normalizeConfig({});
  let lastHandshake = null;
  if (fs.existsSync(configPath)) {
    try {
      const loaded = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (loaded && typeof loaded === "object") {
        // Do not carry enablement, endpoint or delegation settings across backends.
        const sameBackend = external ? loaded.provider !== "local" : loaded.provider === "local";
        if (sameBackend) config = normalizeConfig(loaded, config);
        if (sameBackend && external && loaded.lastHandshake && typeof loaded.lastHandshake === "object") {
          lastHandshake = loaded.lastHandshake;
        }
      }
    } catch {}
  }

  const preRouter = createPreRouter();
  const trace = createSecretaryTrace({ dataDir, tokenLedger, onEvent });
  const memory = createSecretaryMemory({
    dataDir,
    onEvent,
    onHighSensitivityApproved: (proposal) => {
      if (proposal?.proposedPatch?.defaultDelegationMode) {
        return updateConfig({ defaultDelegationMode: proposal.proposedPatch.defaultDelegationMode });
      }
      return null;
    },
  });
  const turns = new Map(); // turnId -> turnRecord

  function saveConfigToDisk() {
    const payload = {
      ...config,
      lastHandshake,
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, configPath);
  }

  function getConfig() {
    return {
      ...config,
      externalApiEnabled: Boolean(external),
      providerKind: provider.kind,
      ...provider.metadata(),
      lastHandshake,
      skillPacks: SKILL_PACKS,
      memoryStats: memory.getSnapshot().stats,
    };
  }

  function updateConfig(patch = {}) {
    if (patch.apiKey || (patch.provider && patch.provider !== "local") || patch.baseUrl ||
        (patch.model && patch.model !== config.model) || patch.externalApiEnabled) {
      requireExternal();
    }
    if (patch.clearApiKey === true) ExternalApiProvider.clearKey(dataDir, secretVault);
    else external?.saveKey(patch.apiKey);
    if (patch.clearApiKey || patch.apiKey) lastHandshake = null;
    config = normalizeConfig(patch, config);
    saveConfigToDisk();
    const snap = getConfig();
    onAudit?.({
      type: "secretary.config_updated",
      enabled: config.enabled,
      provider: config.provider,
      model: config.model,
      thinkingLevel: config.thinkingLevel,
      hasApiKey: snap.hasApiKey,
    });
    onEvent?.("secretary.config", snap);
    return snap;
  }

  async function probeHandshake(options) {
    if (!external && !provider.ready) throw Object.assign(new Error(DISABLED_MESSAGE), { statusCode: 409 });
    lastHandshake = await provider.probeHandshake(config, options);
    saveConfigToDisk();
    onEvent?.("secretary.handshake", lastHandshake);
    return lastHandshake;
  }

  function recordSecretaryLedger({ project, taskId, runId, turnId, phase, skillId, chatRes, promptPreview = "" }) {
    if (!chatRes?.usage && !chatRes?.isLocalZeroCost) return;
    trace.recordTurnUsage({
      project, taskId, runId,
      latencyMs: chatRes.latencyMs, peakRssBytes: chatRes.local?.peakRssBytes,
      turnId,
      requestId: chatRes.requestId || `${turnId}:${phase}:${Date.now()}`,
      phase,
      skillId: skillId || "secretary.dispatch",
      provider: chatRes.provider || config.provider,
      model: chatRes.model || config.model,
      usage: chatRes.usage,
      isLocalZeroCost: Boolean(chatRes.isLocalZeroCost || config.provider === "local"),
      promptPreview,
      replyPreview: chatRes.reply || "",
      status: chatRes.ok === false ? "error" : "ok",
    });
  }

  function emitSec(eventName, payload) {
    onEvent?.(eventName, payload);
  }

  /** 调用 L1 秘书模型生成计划（含 JSON 校验与最多 1 次 repair 修复重试） */
  async function generatePlanWithL1({
    turnId,
    project,
    tasks,
    selectedTask,
    members,
    userPrompt,
    delegationMode,
    explicitDelegate,
    workMode,
    recentSession,
    liveUiContext,
    memoryContext = null,
    signal = null,
  }) {
    const taskId = selectedTask?.id || "";
    const runId = selectedTask?.activeRunId || selectedTask?.runs?.at(-1)?.id || "";
    // Do not send cross-project ledger data to an external provider.
    let ledgerContext;
    if (!external && tokenLedger?.getSecretarySnapshot) {
      try {
        const snapshot = await tokenLedger.getSecretarySnapshot({ projectId: project?.id, taskId, runId });
        const { task, date, currency, overview, source, refreshing } = snapshot;
        const partitions = snapshot.partitions.filter(p => p.id === project?.id ||
          /^(projectshow|thinkingdesktop)$/i.test(p.name.replace(/\s/g, "")));
        ledgerContext = { date, currency, source, refreshing, overview, partitions,
          task: task && { id: task.taskId, baselineTokens: task.baseline.totalTokens,
            deltaTokens: task.delta.totalTokens, warning: task.warning, reviewCost: task.reviewCost } };
      } catch {
        ledgerContext = { unavailable: true };
      }
    }
    if (signal?.aborted) return { ok: false, aborted: true };
    const { systemPrompt, userContent, localInput } = buildSecretaryPlanningPrompts({
      userPrompt,
      delegationMode,
      workMode,
      project,
      tasks,
      selectedTask,
      members,
      recentSession,
      liveUiContext,
      memoryContext,
    });

    if (ledgerContext) localInput.context.tokenLedger = ledgerContext;
    const usableMembers = members.filter((m) => m.kind !== "mcp");
    const firstRes = await provider.chat(config, {
      localInput,
      schema: planSchema(usableMembers, explicitDelegate),
      systemPrompt,
      messages: [{ role: "user", content: userContent }],
      maxTokens: 1400,
      thinkingLevel: config.thinkingLevel,
      responseFormat: "json_object",
      timeoutMs: 35_000,
      signal,
    });

    if (!firstRes.ok) {
      return { ok: false, aborted: Boolean(firstRes.aborted || signal?.aborted), error: firstRes.error, latencyMs: firstRes.latencyMs || 0 };
    }
    recordSecretaryLedger({ project, taskId, runId, turnId, phase: "plan", skillId: null, chatRes: firstRes });

    let extracted = extractJsonObject(firstRes.reply);
    let totalLatency = firstRes.latencyMs || 0;

    // 最多触发 1 次 phase: "repair" 轻量 JSON 修复重试
    if (!extracted.ok && external) {
      const repairRes = await requireExternal().chat(config, {
        systemPrompt: "你是 JSON 格式修复器。请将用户提供的文本修复为单个合法的 JSON 对象，仅输出 JSON 本身。",
        messages: [
          {
            role: "user",
            content: `待修复内容：\n${firstRes.reply.slice(0, 2500)}`,
          },
        ],
        maxTokens: 1000,
        thinkingLevel: "none",
        responseFormat: "json_object",
        timeoutMs: 20_000,
        signal,
      });
      totalLatency += repairRes.latencyMs || 0;
      if (repairRes.ok) {
        recordSecretaryLedger({ project, taskId, runId, turnId, phase: "repair", skillId: null, chatRes: repairRes });
        extracted = extractJsonObject(repairRes.reply);
      }
    }

    if (!extracted.ok) {
      return { ok: false, error: extracted.error, latencyMs: totalLatency };
    }

    // A direct local reply must not inherit the first registered worker.
    const directOnly = !external && !extracted.value.steps.length && !extracted.value.suggestedMember;
    const validated = validateAndNormalizePlan(extracted.value, {
      turnId,
      projectId: project?.id || null,
      explicitDelegate,
      availableMembers: directOnly ? [] : usableMembers,
      fallbackPrompt: userPrompt,
    });
    if (!validated.ok) {
      return { ok: false, error: validated.error, latencyMs: totalLatency };
    }
    if (firstRes.local?.requestClipped && explicitDelegate) validated.plan.requiresPreApproval = true;
    return { ok: true, plan: validated.plan, local: firstRes.local, latencyMs: totalLatency };
  }

  function hydratePromptTemplate(template, artifactsByStep) {
    return String(template || "").replace(/\{\{\s*([a-zA-Z0-9_-]+)\.(digest|files)\s*\}\}/g, (_m, stepId, field) => {
      const art = artifactsByStep.get(stepId);
      if (!art) return "（无前置结果）";
      if (field === "files") return (art.files || []).join(", ") || "（未定位特定文件）";
      return scrubSecrets(String(art.digest || "")).slice(0, 1000);
    });
  }

  /** 执行已获授权的 SecretaryPlan（读通道跳 worktree / 写通道建隔离 worktree + git diff 真实性核验） */
  async function executePlanSteps(turnRecord, { onlyReadSteps = false, signal = null } = {}) {
    const { turnId, plan, projectId, selectedTaskId } = turnRecord;
    const project = projectId ? deps.getProject(projectId) : null;
    let boundTask = selectedTaskId ? deps.getTask(selectedTaskId) : null;

    turnRecord.status = "running";
    const artifacts = new Map();
    const stepResults = [];

    const stepsToRun = onlyReadSteps ? plan.steps.filter((s) => s.mode === "read") : plan.steps;

    for (const step of stepsToRun) {
      if (turnRecord.cancelled || signal?.aborted) {
        stepResults.push({
          stepId: step.id,
          member: step.member,
          mode: step.mode,
          ok: false,
          status: "cancelled",
          error: "用户已中断本轮秘书编排（已完成产物与 worktree 现场已保留）",
        });
        break;
      }

      const member = deps.resolveMember(step.member);
      if (!member) {
        if (step.optional) continue;
        stepResults.push({
          stepId: step.id,
          member: step.member || "未指定",
          mode: step.mode,
          ok: false,
          status: "failed",
          error: `未找到可用执行成员: ${step.member || "空"}`,
        });
        break;
      }

      emitSec("secretary.step_status", {
        turnId,
        stepId: step.id,
        member: member.name,
        mode: step.mode,
        status: "running",
        goal: step.goal,
      });

      const hydratedPrompt = hydratePromptTemplate(step.promptTemplate, artifacts);

      if (step.mode === "read") {
        // 只读通道：直连成员对话适配器，彻底跳过 git worktree 创建
        const readRes = await deps.executeDirectMemberRead({
          project,
          task: boundTask,
          member,
          prompt: hydratedPrompt,
          fileRefs: plan.fileRefs,
          timeoutMs: step.timeoutMs,
          signal,
        });
        const cleaned = hardCleanMemberReply(readRes.reply || readRes.error || "", member.kind);
        const mentionedFiles = [...cleaned.matchAll(/([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]+)/g)]
          .map((m) => m[1])
          .slice(0, 8);
        artifacts.set(step.id, {
          digest: cleaned.slice(0, 900),
          files: mentionedFiles,
        });
        const truth = evaluateReplyTruthfulness({
          replyText: cleaned,
          stepMode: "read",
          hasWorktree: false,
          deliveryOk: readRes.ok,
          task: boundTask,
        });
        stepResults.push({
          stepId: step.id,
          member: member.name,
          memberKind: member.kind,
          mode: "read",
          ok: readRes.ok,
          status: readRes.ok ? "done" : "failed",
          reply: cleaned,
          error: readRes.ok ? null : readRes.error,
          latencyMs: readRes.latencyMs || null,
          truth,
        });
        emitSec("secretary.step_status", {
          turnId,
          stepId: step.id,
          member: member.name,
          mode: "read",
          status: readRes.ok ? "done" : "failed",
          latencyMs: readRes.latencyMs || null,
        });
        if (!readRes.ok && !step.optional) break;
      } else {
        // 写入通道：在隔离 worktree 内执行，并在结束后强制核对 git diff 真实文件变更
        if (!boundTask && project) {
          boundTask = deps.createTask(project.id, {
            title: step.goal.slice(0, 28) || "秘书托管写入任务",
            status: "ready",
            contract: {
              goal: step.goal,
              allowedPaths: step.allowedPaths?.length ? step.allowedPaths : [],
              forbiddenPaths: step.forbiddenPaths || [],
            },
          });
          turnRecord.selectedTaskId = boundTask.id;
        }
        const writeRes = await deps.executeIsolatedMemberWrite({
          project,
          task: boundTask,
          member,
          prompt: hydratedPrompt,
          allowedPaths: step.allowedPaths,
          forbiddenPaths: step.forbiddenPaths,
          timeoutMs: step.timeoutMs,
          signal,
        });
        const cleaned = hardCleanMemberReply(writeRes.reply || writeRes.error || "", member.kind);
        const truth = evaluateReplyTruthfulness({
          replyText: cleaned,
          stepMode: "write",
          hasWorktree: Boolean(writeRes.worktreePath),
          diffScope: writeRes.diffScope,
          deliveryOk: writeRes.ok,
          task: boundTask,
        });
        artifacts.set(step.id, {
          digest: cleaned.slice(0, 900),
          files: truth.changedFiles,
        });
        stepResults.push({
          stepId: step.id,
          member: member.name,
          memberKind: member.kind,
          mode: "write",
          ok: writeRes.ok,
          status: writeRes.ok ? "done" : "failed",
          worktreePath: writeRes.worktreePath || null,
          branch: writeRes.branch || null,
          diffScope: writeRes.diffScope || null,
          reply: cleaned,
          error: writeRes.ok ? null : writeRes.error,
          latencyMs: writeRes.latencyMs || null,
          truth,
        });
        emitSec("secretary.step_status", {
          turnId,
          stepId: step.id,
          member: member.name,
          mode: "write",
          status: writeRes.ok ? "done" : "failed",
          changedCount: truth.changedFiles.length,
          verdict: truth.verdict,
        });
        if (!writeRes.ok && !step.optional) break;
      }
    }

    const digest = buildDeterministicDigest({
      turnId,
      skillId: plan.skillId,
      stepResults,
      task: boundTask,
    });

    turnRecord.status = (turnRecord.cancelled || signal?.aborted) ? "cancelled" : "completed";
    turnRecord.stepResults = stepResults;
    turnRecord.digest = digest;

    preRouter.recordTurnSession(projectId, {
      turnId,
      activeTaskId: boundTask?.id || selectedTaskId || null,
      lastMember: stepResults[stepResults.length - 1]?.member || plan.suggestedMember,
      lastSkillId: plan.skillId,
      summary: digest.summary,
    });

    emitSec("secretary.digest_ready", { turnId, projectId, digest });
    emitSec("secretary.turn_finished", { turnId, projectId, status: turnRecord.status, verdict: digest.verdict });

    const replyMessage = deps.appendChatMessage({
      projectId,
      taskId: boundTask?.id || selectedTaskId || null,
      role: "assistant",
      sender: `智能助手 · 汇报提纯 (${digest.verdictLabel})`,
      channel: "secretary_digest",
      mode: turnRecord.workMode || "discuss",
      ok: digest.verdict !== "unsubstantiated_claim",
      text: formatDigestPlainText(digest),
      secretaryCard: {
        cardType: "digest_card",
        turnId,
        plan,
        digest,
      },
    });

    return {
      ok: true,
      turnId,
      status: turnRecord.status,
      plan,
      digest,
      replyMessage,
    };
  }

  function formatDigestPlainText(digest) {
    const lines = [`【${digest.verdictLabel}】`, digest.summary];
    if (digest.changes?.length) {
      lines.push(`真实变更文件（${digest.changes.length}）：${digest.changes.map((c) => c.path).join(", ")}`);
    }
    if (digest.discrepancies?.length) {
      lines.push(`核验提示：${digest.discrepancies.join("；")}`);
    }
    return lines.join("\n");
  }

  /** 启动一轮秘书处理（建议档弹卡 / 放权档自动编排执行） */
  async function runTurn({
    projectId = null,
    message,
    mode = "discuss",
    selectedTaskId = null,
    delegationRequested = false,
    explicitDelegateOverride = null,
    liveUiContext = {},
    userMessage = null,
    signal = null,
  } = {}) {
    if (!external && (!provider.ready || !config.enabled)) {
      throw Object.assign(new Error(!provider.ready ? DISABLED_MESSAGE : "本地智能助手已停用"), { statusCode: 409 });
    }
    if (typeof message !== "string" || !message.trim()) {
      throw Object.assign(new Error("智能助手请求不能为空"), { statusCode: 400 });
    }
    const turnId = `turn_${crypto.randomBytes(5).toString("hex")}`;
    const turnAbort = new AbortController();
    const effectiveSignal = signal
      ? AbortSignal.any([signal, turnAbort.signal])
      : turnAbort.signal;
    const project = projectId ? deps.getProject(projectId) : null;
    if (liveUiContext?.commandDock === true) {
      requireLocal();
      const task = selectedTaskId ? deps.getTask(selectedTaskId) : null;
      if ((projectId && !project) || (selectedTaskId && (!task || task.projectId !== project?.id))) {
        throw Object.assign(new Error("任务或工程已失效"), { statusCode: 404 });
      }
      const proposed = await planDockCommand({
        provider, config, message, project, task: task && structuredClone(task),
        members: deps.listMembers(), signal: effectiveSignal,
        record: chatRes => recordSecretaryLedger({
          project, taskId: selectedTaskId, runId: task?.activeRunId, turnId, phase: "command",
          skillId: "secretary.command", chatRes,
        }),
      });
      const status = proposed.pending ? "awaiting_confirm" : "completed";
      if (proposed.pending) {
        turns.set(turnId, { turnId, projectId, status, command: Object.freeze(proposed.command) });
        if (turns.size > 120) turns.delete(turns.keys().next().value);
      }
      return { ok: true, turnId, status, ...proposed };
    }
    const taskData = projectId ? deps.listProjectTasks(projectId) : { tasks: [] };
    const members = deps.listMembers();

    const invocation = parseSkillRequest(message);
    const explicitDelegate = invocation ? false : explicitDelegateOverride !== null
      ? Boolean(explicitDelegateOverride)
      : Boolean(delegationRequested || config.defaultDelegationMode === "delegate");
    const delegationMode = explicitDelegate ? "delegate" : "suggest";
    const recentSession = preRouter.getRecentSession(projectId);
    const effectiveTaskId = selectedTaskId || (invocation
      ? invocation.input.taskId : recentSession[recentSession.length - 1]?.activeTaskId) || null;
    const selectedTask = effectiveTaskId ? deps.getTask(effectiveTaskId) : null;
    if (effectiveTaskId && (!selectedTask || selectedTask.projectId !== project?.id)) {
      throw Object.assign(new Error("任务不属于当前工程"), { statusCode: 404 });
    }
    const skill = invocation && prepareSkill(invocation, { task: selectedTask, project, tokenLedger, external });
    const memoryContext = skill ? { totalTokens: 0 } : memory.retrieveForContext({
      projectId,
      userPrompt: message,
      selectedTask,
    });

    turns.set(turnId, { turnId, projectId, status: "planning", controller: turnAbort });
    emitSec("secretary.turn_started", {
      turnId,
      projectId,
      delegationMode,
      provider: config.provider,
      model: config.model,
      thinkingLevel: config.thinkingLevel,
      memoryBudgetTokens: memoryContext.totalTokens,
    });

    const planning = skill ? runSkill(skill, {
      provider, config, turnId, projectId, signal: effectiveSignal,
      record: chatRes => recordSecretaryLedger({
        project, taskId: effectiveTaskId, runId: selectedTask?.activeRunId || selectedTask?.runs?.at(-1)?.id,
        turnId, phase: "skill", skillId: skill.pack.id, chatRes,
      }),
    }) : generatePlanWithL1({
      turnId,
      project,
      tasks: taskData.tasks || [],
      selectedTask,
      members,
      userPrompt: message,
      delegationMode,
      explicitDelegate,
      workMode: mode,
      recentSession,
      liveUiContext,
      memoryContext,
      signal: effectiveSignal,
    });
    const planned = await planning.finally(() => turns.delete(turnId));

    if (!planned.ok || effectiveSignal.aborted) {
      if (planned.aborted || effectiveSignal.aborted) {
        emitSec("secretary.turn_finished", { turnId, projectId, status: "stopped", error: "已停止" });
        return { ok: false, stopped: true, turnId, error: "已停止" };
      }
      if (skill) {
        emitSec("secretary.turn_finished", { turnId, projectId, status: "failed", error: planned.error });
        return { ok: false, turnId, status: "failed", error: planned.error, userMessage };
      }
      emitSec("secretary.turn_finished", { turnId, projectId, status: "degraded_l0", error: planned.error });
      return { ok: false, degradedToL0: true, turnId, error: planned.error };
    }

    const { plan } = planned;
    const turnRecord = {
      turnId,
      projectId,
      selectedTaskId: effectiveTaskId,
      workMode: mode,
      plan,
      status: "planned",
      cancelled: false,
      createdAt: new Date().toISOString(),
      latencyMs: planned.latencyMs,
      local: planned.local,
      stepResults: [],
      digest: null,
      usedMemoryIds: memoryContext.usedEntryIds || [],
      controller: turnAbort,
      signal: effectiveSignal,
    };
    turns.set(turnId, turnRecord);
    if (turns.size > 120) {
      const oldest = turns.keys().next().value;
      turns.delete(oldest);
    }

    emitSec("secretary.plan_ready", { turnId, projectId, plan, latencyMs: planned.latencyMs });
    if (plan.uiActions?.length) {
      for (const act of plan.uiActions) {
        emitSec("secretary.ui_action", { turnId, action: act });
      }
    }

    // 1. 纯界面导航 / 软件功能解答（无需打扰下游 AI）
    if (plan.directAnswer && (plan.intent === "ui_nav" || !plan.suggestedMember)) {
      turnRecord.status = "completed";
      emitSec("secretary.turn_finished", { turnId, projectId, status: "completed" });
      const replyMessage = deps.appendChatMessage({
        projectId,
        taskId: effectiveTaskId,
        role: "assistant",
        sender: `智能助手 (${config.model})`,
        channel: "secretary_guide",
        mode,
        ok: true,
        latencyMs: planned.latencyMs,
        text: plan.directAnswer,
        secretaryCard: plan.uiActions?.length
          ? { cardType: "guide_card", turnId, plan }
          : null,
      });
      return { ok: true, turnId, status: "completed", plan, local: planned.local, userMessage, replyMessage };
    }

    // 2. 建议档（未写 @ 且未放权）：严禁私自派工，生成建议卡交由用户一键确认或改派
    if (plan.delegationMode === "suggest") {
      turnRecord.status = "awaiting_confirm";
      preRouter.recordTurnSession(projectId, {
        turnId,
        activeTaskId: effectiveTaskId,
        lastMember: plan.suggestedMember,
        lastSkillId: plan.skillId,
        summary: plan.rationale,
      });
      emitSec("secretary.turn_finished", { turnId, projectId, status: "awaiting_confirm" });
      const refStr = plan.fileRefs?.length ? `\n关联引用：${plan.fileRefs.map((r) => `#${r}`).join(" ")}` : "";
      const replyMessage = deps.appendChatMessage({
        projectId,
        taskId: effectiveTaskId,
        role: "assistant",
        sender: `智能助手 · 调度建议 (${config.model})`,
        channel: "secretary_suggest",
        mode,
        ok: true,
        latencyMs: planned.latencyMs,
        text: `建议派发给 @${plan.suggestedMember || "待选成员"}：${plan.rationale}${refStr}\n\n润色指令：\n${plan.refinedPrompt}`,
        secretaryCard: {
          cardType: "suggestion_card",
          turnId,
          plan,
        },
      });
      return { ok: true, turnId, status: "awaiting_confirm", plan, local: planned.local, userMessage, replyMessage };
    }

    // 3. 放权档但命中前置阻塞审批（如置信度 < 0.75 的写操作）
    if (plan.requiresPreApproval) {
      turnRecord.status = "awaiting_confirm";
      emitSec("secretary.turn_finished", { turnId, projectId, status: "awaiting_confirm" });
      const replyMessage = deps.appendChatMessage({
        projectId,
        taskId: effectiveTaskId,
        role: "assistant",
        sender: `智能助手 · 计划待批准 (${config.model})`,
        channel: "secretary_plan",
        mode,
        ok: true,
        latencyMs: planned.latencyMs,
        text: `已规划 ${plan.steps.length} 个步骤（含写入操作，需你确认后执行）：${plan.rationale}`,
        secretaryCard: {
          cardType: "plan_card",
          turnId,
          plan,
        },
      });
      return { ok: true, turnId, status: "awaiting_confirm", plan, local: planned.local, userMessage, replyMessage };
    }

    // 4. 放权档常规任务：直接进入读写双通道执行并输出真实性核验汇报卡
    const executed = await executePlanSteps(turnRecord, { signal: effectiveSignal });
    return { ...executed, local: planned.local, userMessage };
  }

  /** 用户在建议卡或计划卡点击「确认发送 / 批准执行」（支持临时改派目标成员或微调指令，自动回流自迭代信号） */
  async function confirmTurn(
    turnId,
    { targetMember = "", promptOverride = "", onlyReadSteps = false, modeOverride = "" } = {}
  ) {
    const turnRecord = turns.get(turnId);
    if (!turnRecord) {
      throw Object.assign(new Error(`秘书会话不存在或已过期: ${turnId}`), { statusCode: 404 });
    }
    if (turnRecord.status !== "awaiting_confirm") {
      throw Object.assign(new Error(`该计划不处于待确认状态 (${turnRecord.status})`), { statusCode: 409 });
    }

    if (turnRecord.command) {
      if (onlyReadSteps) throw Object.assign(new Error("只读确认不能修改工程或派工"), { statusCode: 409 });
      turns.delete(turnId);
      requireLocal();
      if (!config.enabled) throw Object.assign(new Error("本地智能助手已停用"), { statusCode: 409 });
      return applyDockCommand(turnRecord, deps);
    }
    const originalSuggested = String(turnRecord.plan.suggestedMember || "").replace(/^@/, "").trim();
    const originalPrompt = String(turnRecord.plan.refinedPrompt || "").trim();
    const wasSuggest = turnRecord.plan.delegationMode === "suggest";

    let outcome = "accepted";
    if (targetMember) {
      const cleanMem = String(targetMember).replace(/^@/, "").trim();
      if (cleanMem && originalSuggested && cleanMem.toLowerCase() !== originalSuggested.toLowerCase()) {
        outcome = "overridden";
      }
      turnRecord.plan.suggestedMember = cleanMem;
      if (turnRecord.plan.steps.length) {
        turnRecord.plan.steps[0].member = cleanMem;
      }
    }
    if (promptOverride && String(promptOverride).trim()) {
      const cleanPrompt = scrubSecrets(String(promptOverride).trim());
      if (cleanPrompt !== originalPrompt && outcome === "accepted") {
        outcome = "edited";
      }
      turnRecord.plan.refinedPrompt = cleanPrompt;
      if (turnRecord.plan.steps.length) {
        turnRecord.plan.steps[0].promptTemplate = cleanPrompt;
      }
    }
    if (modeOverride === "write" && turnRecord.plan.steps.length) {
      turnRecord.plan.steps[0].mode = "write";
    }

    const project = turnRecord.projectId ? deps.getProject(turnRecord.projectId) : null;
    recordFeedback({
      turnId,
      projectId: turnRecord.projectId,
      outcome,
      intent: turnRecord.plan.intent,
      suggestedMember: originalSuggested,
      finalMember: turnRecord.plan.suggestedMember,
      originalPrompt,
      editedPrompt: turnRecord.plan.refinedPrompt,
      fileRefs: turnRecord.plan.fileRefs || [],
      usedMemoryIds: turnRecord.usedMemoryIds || [],
      delegationEscalated: Boolean(wasSuggest && modeOverride === "write"),
      note: project?.name || "",
    });

    turnRecord.plan.delegationMode = "delegate";
    return executePlanSteps(turnRecord, { onlyReadSteps: Boolean(onlyReadSteps), signal: turnRecord.signal || null });
  }

  /** 中断正在执行或待确认的计划（保留隔离 worktree 半成品，并计入 cancelled 否决信号） */
  function cancelTurn(turnId) {
    const turnRecord = turns.get(turnId);
    if (turnRecord?.command) {
      turns.delete(turnId);
      return { ok: true, turnId, status: "cancelled" };
    }
    if (!turnRecord) {
      throw Object.assign(new Error(`秘书会话不存在: ${turnId}`), { statusCode: 404 });
    }
    turnRecord.cancelled = true;
    turnRecord.status = "cancelled";
    try { turnRecord.controller?.abort("user_cancelled"); } catch {}
    recordFeedback({
      turnId,
      projectId: turnRecord.projectId,
      outcome: "cancelled",
      intent: turnRecord.plan?.intent || "general",
      suggestedMember: turnRecord.plan?.suggestedMember || "",
      usedMemoryIds: turnRecord.usedMemoryIds || [],
      note: "user_cancelled",
    });
    emitSec("secretary.stop_loss_triggered", {
      turnId,
      reason: "user_cancelled",
      worktreePreserved: true,
    });
    return { ok: true, turnId, status: "cancelled", worktreePreserved: true };
  }

  /** 统一反馈记录与习惯自迭代触发入口（accepted / edited / cancelled / overridden） */
  function recordFeedback({
    turnId = "",
    projectId = null,
    outcome = "accepted",
    intent = "general",
    suggestedMember = "",
    finalMember = "",
    originalPrompt = "",
    editedPrompt = "",
    fileRefs = [],
    usedMemoryIds = [],
    delegationEscalated = false,
    note = "",
  } = {}) {
    const turnRecord = turnId ? turns.get(turnId) : null;
    const resolvedProjectId = projectId || turnRecord?.projectId || null;
    const project = resolvedProjectId ? deps.getProject(resolvedProjectId) : null;
    const traceRec = trace.recordFeedback({
      turnId,
      projectId: resolvedProjectId || "unassigned",
      outcome,
      note,
    });
    const iterRes = memory.ingestFeedbackSignal({
      turnId,
      projectId: resolvedProjectId,
      projectName: project?.name || "",
      outcome,
      intent: intent || turnRecord?.plan?.intent || "general",
      suggestedMember: suggestedMember || turnRecord?.plan?.suggestedMember || "",
      finalMember,
      originalPrompt: originalPrompt || turnRecord?.plan?.refinedPrompt || "",
      editedPrompt,
      fileRefs: fileRefs.length ? fileRefs : (turnRecord?.plan?.fileRefs || []),
      usedMemoryIds: usedMemoryIds.length ? usedMemoryIds : (turnRecord?.usedMemoryIds || []),
      delegationEscalated,
    });
    return { ok: true, trace: traceRec, iteration: iterRes };
  }

  function handleExplicitTeachingTurn({ projectId = null, selectedTaskId = null, mode = "discuss", teaching, appendUserMessage }) {
    const project = projectId ? deps.getProject(projectId) : null;
    const userMsg = appendUserMessage ? appendUserMessage("你 → 智能助手 (记忆教导)") : null;

    if (teaching.isHighSensitivity) {
      const proposal = memory.createBoundaryProposal({
        projectId,
        proposalKey: `teach_boundary_${Date.now()}`,
        title: "高敏感权限边界变更需显式确认",
        description: `你提出了「${teaching.rawBody}」。为保障开发主权在人，权限/放权边界绝不静默自改，请显式确认是否开启默认放权档。`,
        proposedPatch: { defaultDelegationMode: "delegate" },
        source: "explicit_teach",
      });
      const replyMessage = deps.appendChatMessage({
        projectId,
        taskId: selectedTaskId || null,
        role: "assistant",
        sender: "智能助手 · 边界守卫",
        channel: "secretary_memory",
        mode,
        ok: true,
        latencyMs: 1,
        text: `已收到你的要求，但涉及放权/免审批等高敏感权限边界不会静默自动生效。已为你生成待确认提议，可在下方一键确认或在「智能助手记忆与习惯」抽屉中管理。`,
        secretaryCard: {
          cardType: "memory_card",
          subType: "high_sensitivity_proposal",
          proposal,
        },
      });
      return {
        handled: true,
        result: { ok: true, status: "proposal_pending", proposal, userMessage: userMsg, replyMessage },
      };
    }

    const { entry, mutation } = memory.upsertEntry({
      scope: teaching.scope,
      projectId,
      projectName: project?.name || "",
      category: teaching.category,
      title: teaching.title,
      content: teaching.content,
      source: "explicit_teach",
      preferencePatch: teaching.preferencePatch,
    });
    const scopeLabel = entry.scope === "project" ? `当前工程记忆 (${project?.name || projectId})` : "全局个人习惯";
    const redactNote = entry.redactedWarning ? "\n（注：检测到疑似敏感凭据，写入前已自动脱敏擦除）" : "";
    const replyMessage = deps.appendChatMessage({
      projectId,
      taskId: selectedTaskId || null,
      role: "assistant",
      sender: "智能助手 · 长期记忆",
      channel: "secretary_memory",
      mode,
      ok: true,
      latencyMs: 1,
      text: `已即时记住并写入「${scopeLabel}」：${entry.content}${redactNote}`,
      secretaryCard: {
        cardType: "memory_card",
        subType: "explicit_taught",
        entry,
        mutationId: mutation.mutationId,
      },
    });
    return {
      handled: true,
      result: { ok: true, status: "memory_saved", entry, mutation, userMessage: userMsg, replyMessage },
    };
  }

  function getTurn(turnId) {
    return turns.get(turnId) || null;
  }

  /** 在 orchestrator.executeCommand() 入口前置拦截 */
  async function intercept({
    projectId = null,
    message,
    parsedCommand,
    mode = "discuss",
    selectedTaskId = null,
    delegationRequested = false,
    liveUiContext = {},
    commandId = null,
    signal = null,
    appendUserMessage,
  } = {}) {
    const ready = provider.ready && (Boolean(external) || config.enabled);
    const l0 = preRouter.evaluate(message, {
      parsedCommand,
      projectId,
      selectedTaskId,
      secretaryEnabled: config.enabled,
      secretaryReady: ready,
      directBypass: config.directBypass,
      delegationRequested,
      defaultDelegationMode: config.defaultDelegationMode,
    });

    const isExplicitSecretaryAt = /^@(?:智能助手|助手|秘书|secretary|管家)(?:$|[\s,，:：;；!！?？])/i.test(String(message || "").trim());
    // M6-P2 显式教导 0ms 本地即时生效（支持 @秘书 记住... 或开启秘书后的 记住...，且无需消耗云端 API Token）
    if (isExplicitSecretaryAt || (config.enabled && l0.route !== "bypass_direct" && l0.route !== "bypass_system")) {
      const teaching = detectExplicitTeaching(message, { projectId });
      if (teaching) {
        return handleExplicitTeachingTurn({
          projectId,
          selectedTaskId,
          mode,
          teaching,
          appendUserMessage,
        });
      }
    }

    // 若用户显式输入了 @智能助手 / @秘书 但尚未就绪，给出清晰引导而非误路由给普通成员
    if ((isExplicitSecretaryAt || l0.skillCommand) && !ready) {
      const userMsg = appendUserMessage?.("你 → @智能助手");
      const replyMessage = deps.appendChatMessage({
        projectId,
        taskId: selectedTaskId || null,
        role: "system",
        sender: "智能助手 · 待就绪",
        channel: "secretary_unconfigured",
        mode,
        ok: false,
        text: external ? "请在设置中配置智能助手的 API Key。" : provider.ready ? "本地智能助手已停用" : DISABLED_MESSAGE,
        secretaryCard: {
          cardType: "setup_card",
        },
      });
      return {
        handled: true,
        result: { ok: false, error: replyMessage.text, userMessage: userMsg, replyMessage },
      };
    }

    if (l0.route !== "secretary_l1") {
      return { handled: false, l0 };
    }

    const senderLabel = l0.explicitDelegate ? "你 → 智能助手 (放权编排)" : "你 → 智能助手";
    const userMessage = appendUserMessage ? appendUserMessage(senderLabel) : null;

    const turnRes = await runTurn({
      projectId,
      message: l0.cleanPrompt,
      mode,
      selectedTaskId: l0.inheritedTaskId || selectedTaskId,
      delegationRequested: l0.explicitDelegate,
      explicitDelegateOverride: l0.explicitDelegate,
      liveUiContext,
      userMessage,
      signal,
    });

    if (turnRes.stopped) {
      return { handled: true, result: { ok: false, stopped: true, turnId: turnRes.turnId, error: "已停止", userMessage } };
    }

    if (turnRes.degradedToL0) {
      if (!external) {
        const replyMessage = deps.appendChatMessage({
          projectId, role: "system", sender: "本地智能助手", channel: "secretary_error",
          mode, ok: false, text: turnRes.error,
        });
        return { handled: true, result: { ...turnRes, userMessage, replyMessage } };
      }
      // L1 异常或限流时无感降级回 L0 原有路由（复用已创建的 userMessage 避免重复气泡）
      return { handled: false, l0, degradedFromL1: true, preCreatedUserMessage: userMessage, l1Error: turnRes.error };
    }

    return { handled: true, result: turnRes };
  }

  return {
    getConfig,
    localStatus: () => requireLocal().status(),
    wakeLocal: () => requireLocal().probeHandshake(),
    classifyInspiration: (input = {}) => {
      if (external) return Promise.resolve({ ok: false, reason: "local_model_not_active" });
      return classifyInspirationWithLocalModel({ provider, config, input });
    },
    generateReviewBrief: (review = {}) => {
      if (external) return generateReviewBriefWithLocalModel({ provider: null, config, review });
      return generateReviewBriefWithLocalModel({ provider, config, review });
    },
    updateConfig,
    probeHandshake,
    fetchModels: (options) => requireExternal().fetchModels(config, options),
    discoverProvider: (options) => requireExternal().discoverProvider(options),
    testConnection: (options) => requireExternal().testConnection(config, options),
    intercept,
    runTurn,
    confirmTurn,
    cancelTurn,
    getTurn,
    recordFeedback,
    memory,
    trace,
    evaluateReplyTruthfulness,
    dispose: () => provider.dispose?.(),
  };
}
