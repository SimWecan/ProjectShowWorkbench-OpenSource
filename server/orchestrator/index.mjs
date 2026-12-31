/**
 * orchestrator/index.mjs — 本地任务编排核心组合器（含 M2 托管 CLI、L4 API 对话、重启三路对账与图标管理）
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStorage } from "./storage.mjs";
import { createDispatchPipeline } from "./dispatch-pipeline.mjs";
import {
  listDirectDependents,
  validateTaskGraph,
  computeTreeProgress,
  unlockSatisfiedTasks,
  computeNewlyUnlockedTasks,
} from "./graph.mjs";
import {
  activeRun as currentRun, canUseQuorum, createStateMachine, isCrazyBranch, lockRunMode,
  VALID_STATUSES,
} from "./state-machine.mjs";
import { createSecretVault } from "./secret-vault.mjs";
import { createMemberRegistry } from "./members.mjs";
import { createInteractionBroker } from "./interaction-broker.mjs";
import { createCommandRouter } from "./router.mjs";
import { createCommandRunRegistry } from "./command-runs.mjs";
import { runMemberHandshake } from "./handshake.mjs";
import {
  scanProjectFileTree,
  readProjectFile,
  readProjectFileRaw,
  readProjectFileForEdit,
  writeProjectFileAtomic,
  saveProjectFileAsNewVersion,
  createFileRevisionSnapshot,
  listFileRevisions,
  readFileRevision,
  restoreFileRevision,
} from "./file-tree.mjs";
import {
  listAnnotations,
  createAnnotation,
  updateAnnotation,
  deleteAnnotation,
} from "./annotations.mjs";
import {
  createCreativeSandbox,
  createCreativeCheckpoint,
  collectCreativeDiffAndScope,
  buildCreativeFileDiff,
  applyCreativeSandboxToWorkspace,
  cleanupCreativeSandbox,
  isCreativeSandbox,
} from "./creative-workspace.mjs";
import { buildHandoffBundle, listHandoffBundles, readHandoffBundle } from "./handoff-bundle.mjs";
import {
  assertPathInsideWorkspace,
  buildWorkspacePrompt,
  taskScoring,
  parseProjectTreeOutput,
  writeProjectTreeHtmlFile,
} from "./project-tree.mjs";
import { createModelKnowledgeStore } from "../secretary/model-knowledge.mjs";
import { sendApiChat } from "./adapters/api-client.mjs";
import { sendCliChat } from "./adapters/cli-chat.mjs";
import {
  pushToGuiClient,
  evaluateGuiReplyCompletion,
  waitWithGuiActivity,
  readLatestFromGuiClient,
  pushToGuiSessionWindow,
  readLatestFromGuiClientSession,
  probeGuiBridgePermission,
  openAccessibilitySettings,
  readSystemClipboard,
} from "./adapters/gui-bridge.mjs";
import { createGuiSessionScheduler } from "./gui-session-scheduler.mjs";

const guiQueueToken = Symbol("gui_session_queue_dispatch");
import { createCliRunner, isPidAlive } from "./adapters/cli-runner.mjs";
import { scrubSecrets } from "../core/protocol.mjs";
import { sanitizeAppearance } from "../../web/appearance.js";
import { createTokenLedger, deriveWorkspaceMeta } from "../ledger/index.mjs";
import { createTaskSupervisor, awaitingGuiReply, waitForGuiResult } from "../secretary/task-supervisor.mjs";
import { safetyViolation } from "../secretary/safety-guard.mjs";
import { createSecretaryEngine, formatHandoffPromptBlock } from "../secretary/index.mjs";
import { classifyChannelFault } from "../secretary/thrashing-fuse.mjs";
import { createWorktreeSubmit } from "./worktree-submit.mjs";
import { createCommitMonitor } from "./commit-monitor.mjs";
import { reconcileOnStartup } from "./reconciler.mjs";
import { createWorkspaceTelemetry, createGuiActivityProbe } from "./telemetry.mjs";
import { createInspirationStore } from "./inspirations.mjs";
import {
  createWorktree, finishWorktree,
  inspectTaskCommit,
  createCheckpoint,
  collectDiffAndScope,
  collectFileStats,
  dryRunMergeRadar,
  getHeadCommit,
  isGitRepository,
} from "./worktree.mjs";
import { createCheckoutCache, discardCheckout, largeCheckoutSize, largeCheckout } from "./checkout-cache.mjs";
import {
  buildTaskReviewSnapshot,
  getTaskFileDiff as readTaskFileDiff,
  buildProjectChangesSnapshot,
  getProjectFileDiff as readProjectFileDiff,
  executeTaskVerifyCommands,
  resolveTaskWorkContext,
  applyCreativeApprovalFiles,
  resolveCheckedAnnotations,
} from "./review.mjs";
import { createMergeTransactions } from "./merge-transaction.mjs";
import { createMergeTools } from "./merge-tools.mjs";
import { createPrereviewProbe, PREREVIEW_EVENT, scanWorktreeForSecrets } from "./prereview-probe.mjs";
import { createSubtreeBatchRunner } from "./subtree-batch.mjs";
import { buildPoolRebalance } from "../secretary/dispatch-engine.mjs";
import { buildModelAffinity } from "./model-affinity.mjs";
import {
  buildCommitDrafts,
  buildDailyDigest,
  normalizeDigestDate,
} from "./delivery-drafts.mjs";
import { createWorkspaceToolRegistry, WORKSPACE_TOOL_NAMES } from "./workspace-tools.mjs";
import { createWorkspaceMemoryStore } from "./workspace-memory.mjs";
import { createWarRoomBus } from "./war-room-bus.mjs";
import { createCrazyScheduler } from "./crazy-scheduler.mjs";

const ALLOWED_ICON_MIMES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
};
const MAX_ICON_BYTES = 8 * 1024 * 1024;

function normalizeStringList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item ?? "").trim()).filter(Boolean))];
}

const CONTRACT_LIST_FIELDS = ["nonGoals", "allowedPaths", "forbiddenPaths", "contextFiles", "verifyCommands"];
const VERIFICATION_POLICIES = new Set(["layered", "always_full"]);

export const ONBOARDING_TOUR_VERSION = 1;
export const ONBOARDING_TOUR_STATUSES = Object.freeze(["pending", "in_progress", "completed", "skipped"]);
export const ONBOARDING_TOUR_STEPS = Object.freeze([
  "import_project",
  "configure_channels",
  "seed_tree_import",
  "dispatch_agent",
]);
const ONBOARDING_TOUR_STATUS_SET = new Set(ONBOARDING_TOUR_STATUSES);
const ONBOARDING_TOUR_STEP_SET = new Set(ONBOARDING_TOUR_STEPS);
const ONBOARDING_STEP_META = Object.freeze([
  { id: "import_project", title: "导入首个本机工程" },
  { id: "configure_channels", title: "配置 GUI / CLI / API 通道" },
  { id: "seed_tree_import", title: "创建种子节点并导入任务树" },
  { id: "dispatch_agent", title: "派发任务节点给 Agent 角色" },
]);
const ONBOARDING_CHANNEL_KINDS = new Set(["gui", "cli", "api"]);

function normalizeIsoTimestamp(value) {
  if (value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return undefined;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function normalizeOnboardingStep(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value < ONBOARDING_TOUR_STEPS.length) {
    return ONBOARDING_TOUR_STEPS[value];
  }
  if (typeof value === "string") {
    const clean = value.trim();
    if (ONBOARDING_TOUR_STEP_SET.has(clean)) return clean;
  }
  return null;
}

function defaultOnboardingTour() {
  return {
    version: ONBOARDING_TOUR_VERSION,
    status: "pending",
    currentStep: ONBOARDING_TOUR_STEPS[0],
    completedSteps: [],
    skippedAt: null,
    completedAt: null,
    updatedAt: null,
  };
}

export function sanitizeOnboardingTour(input, base = null, { stampUpdatedAt = false, nowIso = new Date().toISOString() } = {}) {
  const prevRaw = base && typeof base === "object" && !Array.isArray(base) ? base : defaultOnboardingTour();
  const prevVersion = Number.isInteger(prevRaw.version) && prevRaw.version >= 1 && prevRaw.version <= 99
    ? prevRaw.version
    : ONBOARDING_TOUR_VERSION;
  const prevStatus = ONBOARDING_TOUR_STATUS_SET.has(prevRaw.status) ? prevRaw.status : "pending";
  const prevStep = normalizeOnboardingStep(prevRaw.currentStep) || ONBOARDING_TOUR_STEPS[0];
  const prevCompletedSet = new Set(
    Array.isArray(prevRaw.completedSteps)
      ? prevRaw.completedSteps.map(normalizeOnboardingStep).filter(Boolean)
      : []
  );
  const prevSkippedAt = normalizeIsoTimestamp(prevRaw.skippedAt) ?? null;
  const prevCompletedAt = normalizeIsoTimestamp(prevRaw.completedAt) ?? null;
  const prevUpdatedAt = normalizeIsoTimestamp(prevRaw.updatedAt) ?? null;

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      version: prevVersion,
      status: prevStatus,
      currentStep: prevStep,
      completedSteps: ONBOARDING_TOUR_STEPS.filter((id) => prevCompletedSet.has(id)),
      skippedAt: prevSkippedAt,
      completedAt: prevCompletedAt,
      updatedAt: prevUpdatedAt,
    };
  }

  const nextVersion = Number.isInteger(input.version) && input.version >= 1 && input.version <= 99
    ? input.version
    : prevVersion;

  if (input.reset === true) {
    const resetStatus = ONBOARDING_TOUR_STATUS_SET.has(input.status) ? input.status : "pending";
    const resetStep = normalizeOnboardingStep(input.currentStep) || ONBOARDING_TOUR_STEPS[0];
    return {
      version: nextVersion,
      status: resetStatus,
      currentStep: resetStep,
      completedSteps: [],
      skippedAt: resetStatus === "skipped" ? nowIso : null,
      completedAt: resetStatus === "completed" ? nowIso : null,
      updatedAt: nowIso,
    };
  }

  const completedSet = Array.isArray(input.completedSteps)
    ? new Set(input.completedSteps.map(normalizeOnboardingStep).filter(Boolean))
    : new Set(prevCompletedSet);
  const marked = normalizeOnboardingStep(input.markStepCompleted);
  if (marked) completedSet.add(marked);
  const unmarked = normalizeOnboardingStep(input.unmarkStepCompleted);
  if (unmarked) completedSet.delete(unmarked);
  const completedSteps = ONBOARDING_TOUR_STEPS.filter((id) => completedSet.has(id));

  const explicitStatus = ONBOARDING_TOUR_STATUS_SET.has(input.status) ? input.status : null;
  let nextStatus = explicitStatus || prevStatus;
  if (!explicitStatus && completedSteps.length === ONBOARDING_TOUR_STEPS.length && nextStatus !== "skipped") {
    nextStatus = "completed";
  }

  const nextStep = normalizeOnboardingStep(input.currentStep) || prevStep;

  const inputSkippedAt = normalizeIsoTimestamp(input.skippedAt);
  const inputCompletedAt = normalizeIsoTimestamp(input.completedAt);
  const inputUpdatedAt = normalizeIsoTimestamp(input.updatedAt);

  let nextSkippedAt = inputSkippedAt !== undefined ? inputSkippedAt : prevSkippedAt;
  let nextCompletedAt = inputCompletedAt !== undefined ? inputCompletedAt : prevCompletedAt;
  if (nextStatus === "skipped") {
    nextSkippedAt = nextSkippedAt || nowIso;
  } else if (nextStatus === "completed") {
    nextCompletedAt = nextCompletedAt || nowIso;
    nextSkippedAt = null;
  } else {
    nextSkippedAt = null;
    if (input.completedAt === null) nextCompletedAt = null;
  }

  return {
    version: nextVersion,
    status: nextStatus,
    currentStep: nextStep,
    completedSteps,
    skippedAt: nextSkippedAt,
    completedAt: nextCompletedAt,
    updatedAt: stampUpdatedAt ? nowIso : (inputUpdatedAt !== undefined ? inputUpdatedAt : prevUpdatedAt),
  };
}

function validateContract(contract) {
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    throw taskError("contract 必须为 JSON 对象");
  }
  for (const key of CONTRACT_LIST_FIELDS) {
    if (contract[key] !== undefined && !Array.isArray(contract[key])) throw taskError(`contract.${key} 必须为数组`);
  }
  if (contract.verificationPolicy !== undefined && !VERIFICATION_POLICIES.has(contract.verificationPolicy)) {
    throw taskError("contract.verificationPolicy 仅支持 layered 或 always_full");
  }
}

function taskError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function hasActiveWork(task) {
  return Boolean(task.activeRunId) || ["running", "waiting_user", "disconnected"].includes(task.status);
}

function gateImportedTaskStatus(status, prev) {
  const explicit = String(status || "").trim() || prev?.status || "draft";
  if (explicit === "done" && prev?.status !== "done") {
    return {
      status: "pending_review",
      gated: true,
      reason: prev ? "import_completion_requires_approval" : "new_task_completion_requires_approval",
      hadEvidence: Boolean(prev?.evidence),
    };
  }
  return { status: explicit, gated: false, reason: null, hadEvidence: false };
}

export function createOrchestrator({
  dataDir, onEvent, dryRunLaunch = false, sendGuiTask = pushToGuiClient,
  readGuiTask = readLatestFromGuiClient, guiPolling = {}, commitPolling = {},
  sendGuiSessionTask = null, readGuiSessionTask = null, guiMultiWindow = true,
} = {}) {
  const storage = createStorage(dataDir);
  const iconsDir = path.join(dataDir, "custom-icons");
  fs.mkdirSync(iconsDir, { recursive: true });

  const loaded = storage.loadSnapshot();
  const secretVault = createSecretVault();

  const projects = new Map(
    (loaded?.projects || []).map((p) => {
      const ws = deriveWorkspaceMeta(p);
      return [p.id, { ...p, workspaceId: ws.workspaceId, workspaceName: ws.workspaceName }];
    })
  );
  const tasks = new Map((loaded?.tasks || []).map((t) => [t.id, t]));
  const dispatchLanes = new Map((Array.isArray(loaded?.dispatchLanes) ? loaded.dispatchLanes : []).map(lane => [lane.id, lane]));
  const subtreeBatches = new Map((Array.isArray(loaded?.subtreeBatches) ? loaded.subtreeBatches : []).map(b => [b.id, b]));
  const guiSessionQueue = Array.isArray(loaded?.guiSessionQueue) ? loaded.guiSessionQueue : [];
  let guiSessionScheduler = null;
  let workspaceTelemetry;
  const tokenLedger = createTokenLedger({
    dataDir,
    onEvent(type, payload) {
      onEvent?.(type, payload);
      if (type === "ledger.recorded" && payload.record.taskId) workspaceTelemetry?.checkTaskUsage(payload.record.taskId);
    },
    getProjects: () => [...projects.values()],
    getTasks: () => [...tasks.values()],
  });
  // P7.2：Agent 调度层只读工作区工具与按 projectId 隔离的核验记忆。
  const workspaceMemory = createWorkspaceMemoryStore({ dataDir });
  const workspaceToolRegistry = createWorkspaceToolRegistry({
    listProjects: () => [...projects.values()],
    memory: workspaceMemory,
    dataDir,
    onMemoryUpdated: (projectId, memory) => {
      try {
        storage.appendEvent({
          type: "workspace.memory_updated",
          projectId,
          digest: memory?.digest || "",
          verifiedAt: memory?.verifiedAt || null,
        });
      } catch {}
      onEvent?.("workspace.memory_updated", { projectId, memory });
    },
  });
  // T61：War-Room 结构化协作总线（PROPOSAL/CHALLENGE/DECISION/CLAIM/EVIDENCE/VERDICT + 同议题首决防冲突门禁）
  const warRoomBus = createWarRoomBus({
    storage,
    onEvent,
    onAudit: (type, detail) => {
      try {
        storage.appendEvent({ type, ...detail });
      } catch {}
    },
  });

  function resolveWarRoomScope(input = {}) {
    let projectId = input.projectId ? String(input.projectId).trim() : null;
    const taskId = input.taskId ? String(input.taskId).trim() : null;
    if (projectId && !projects.has(projectId)) {
      throw taskError(`工程不存在: ${projectId}`, 404);
    }
    if (taskId) {
      const task = tasks.get(taskId);
      if (!task) throw taskError(`任务不存在: ${taskId}`, 404);
      if (projectId && task.projectId !== projectId) {
        throw taskError(`任务 ${taskId} 不属于工程 ${projectId}`, 400);
      }
      projectId = projectId || task.projectId;
    }
    return { projectId, taskId };
  }

  function postWarRoomMessage(input = {}) {
    const scope = resolveWarRoomScope(input);
    return warRoomBus.postMessage({
      ...input,
      projectId: scope.projectId,
      taskId: scope.taskId,
    });
  }

  function getWarRoomMessage(id) {
    return warRoomBus.getMessage(id);
  }

  function listWarRoomMessages(query = {}) {
    if (query.projectId && !projects.has(query.projectId)) {
      throw taskError(`工程不存在: ${query.projectId}`, 404);
    }
    if (query.taskId && !tasks.has(query.taskId)) {
      throw taskError(`任务不存在: ${query.taskId}`, 404);
    }
    return warRoomBus.listMessages(query);
  }

  function getWarRoomDecision(query = {}) {
    const scope = resolveWarRoomScope(query);
    return warRoomBus.getDecision({ ...query, projectId: scope.projectId, taskId: scope.taskId });
  }

  function listWarRoomDecisions(query = {}) {
    if (query.projectId && !projects.has(query.projectId)) {
      throw taskError(`工程不存在: ${query.projectId}`, 404);
    }
    if (query.taskId && !tasks.has(query.taskId)) {
      throw taskError(`任务不存在: ${query.taskId}`, 404);
    }
    return warRoomBus.listDecisions(query);
  }

  function getWarRoomTopic(query = {}) {
    const scope = resolveWarRoomScope(query);
    return warRoomBus.getTopicSummary({ ...query, projectId: scope.projectId, taskId: scope.taskId });
  }

  function listWarRoomTopics(query = {}) {
    if (query.projectId && !projects.has(query.projectId)) {
      throw taskError(`工程不存在: ${query.projectId}`, 404);
    }
    if (query.taskId && !tasks.has(query.taskId)) {
      throw taskError(`任务不存在: ${query.taskId}`, 404);
    }
    return warRoomBus.listTopics(query);
  }
  const uiLayoutPath = path.join(dataDir, "ui-state.json");
  const ALLOWED_APPROVAL_POLICIES = new Set(["require_approval", "direct_trust"]);
  const ALLOWED_WORKSPACE_PROFILES = new Set(["developer", "creator"]);
  const CREATOR_HIDDEN_NAMES = new Set([
    ".git", ".gitignore", ".gitattributes", ".gitmodules", ".editorconfig", ".npmrc", ".nvmrc",
    "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "cargo.lock", "tsconfig.json", "jsconfig.json",
    "dockerfile", "makefile", ".td-worktrees", "node_modules",
  ]);
  function isCreatorNoiseFile(name) {
    const low = String(name || "").trim().toLowerCase();
    if (!low) return false;
    if (CREATOR_HIDDEN_NAMES.has(low)) return true;
    if (low.startsWith(".env") || low.startsWith(".eslint") || low.startsWith(".prettier")) return true;
    if (low.startsWith("tsconfig.") && low.endsWith(".json")) return true;
    if (low.endsWith(".map") || low.endsWith(".d.ts")) return true;
    return false;
  }
  function filterCreatorFileNodes(nodes = []) {
    const out = [];
    for (const node of nodes || []) {
      if (!node || isCreatorNoiseFile(node.name)) continue;
      if (node.type === "dir" && Array.isArray(node.children)) {
        out.push({ ...node, children: filterCreatorFileNodes(node.children) });
      } else {
        out.push(node);
      }
    }
    return out;
  }
  let uiLayout = {
    floatbarMode: "bar",
    appearance: sanitizeAppearance(),
    approvalPolicy: "require_approval",
    workspaceProfile: "developer",
    workspaceProfileOnboarded: false,
    onboardingTour: defaultOnboardingTour(),
    panels: { files: true, progress: true, contract: true, live: true, launcher: true, dock: true },
  };
  let loadedLegacyOnboarding = false;
  if (fs.existsSync(uiLayoutPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(uiLayoutPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (!parsed.onboardingTour && parsed.workspaceProfileOnboarded === true) {
          loadedLegacyOnboarding = true;
        }
        uiLayout = sanitizeUiLayout(parsed, uiLayout);
      }
    } catch {}
  }

  function sanitizeUiLayout(input, base, { stampOnboarding = false } = {}) {
    const hasProfileUpdate = ALLOWED_WORKSPACE_PROFILES.has(input.workspaceProfile);
    const hasOnboardingPatch = Boolean(input.onboardingTour && typeof input.onboardingTour === "object" && !Array.isArray(input.onboardingTour));
    const next = {
      floatbarMode: input.floatbarMode === "dot" ? "dot" : (input.floatbarMode === "bar" ? "bar" : base.floatbarMode),
      appearance: sanitizeAppearance(input.appearance, base.appearance),
      approvalPolicy: ALLOWED_APPROVAL_POLICIES.has(input.approvalPolicy)
        ? input.approvalPolicy
        : (base.approvalPolicy || "require_approval"),
      workspaceProfile: hasProfileUpdate ? input.workspaceProfile : (base.workspaceProfile || "developer"),
      workspaceProfileOnboarded:
        typeof input.workspaceProfileOnboarded === "boolean"
          ? input.workspaceProfileOnboarded
          : (hasProfileUpdate ? true : Boolean(base.workspaceProfileOnboarded)),
      onboardingTour: sanitizeOnboardingTour(input.onboardingTour, base.onboardingTour, {
        stampUpdatedAt: Boolean(stampOnboarding && hasOnboardingPatch),
      }),
      panels: { ...base.panels },
      treeCollapsedByProject: {
        ...sanitizeTreeCollapsedMap(base.treeCollapsedByProject),
        ...sanitizeTreeCollapsedMap(input.treeCollapsedByProject),
      },
    };
    if (input.panels && typeof input.panels === "object") {
      for (const k of ["files", "progress", "contract", "live", "launcher", "dock"]) {
        if (typeof input.panels[k] === "boolean") next.panels[k] = input.panels[k];
      }
    }
    return next;
  }

  function sanitizeTreeCollapsedMap(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [projId, ids] of Object.entries(raw).slice(0, 100)) {
      if (!projId || projId.length > 80 || !Array.isArray(ids)) continue;
      const clean = [...new Set(ids.filter(x => typeof x === "string" && x.length > 0 && x.length <= 128))].slice(0, 2000);
      out[projId] = clean;
    }
    return out;
  }

  function getUiLayout() {
    return {
      ...uiLayout,
      appearance: sanitizeAppearance(uiLayout.appearance),
      onboardingTour: sanitizeOnboardingTour(uiLayout.onboardingTour),
      panels: { ...uiLayout.panels },
      treeCollapsedByProject: Object.fromEntries(Object.entries(uiLayout.treeCollapsedByProject || {}).map(([k, v]) => [k, [...v]])),
    };
  }

  function getOnboardingStatus({ projectId = "" } = {}) {
    const tour = sanitizeOnboardingTour(uiLayout.onboardingTour);
    const requestedProjectId = String(projectId || "").trim();
    const activeProject = requestedProjectId
      ? (projects.get(requestedProjectId) || null)
      : (projects.size > 0 ? projects.values().next().value : null);

    const visibleChannelMembers = memberRegistry.list().filter((m) => {
      if (!m || m.enabled === false || m.hiddenCard) return false;
      return ONBOARDING_CHANNEL_KINDS.has(String(m.kind || "").toLowerCase());
    });
    const configuredChannels = { gui: 0, cli: 0, api: 0 };
    let handshakedCount = 0;
    for (const m of visibleChannelMembers) {
      const k = String(m.kind || "").toLowerCase();
      if (Object.hasOwn(configuredChannels, k)) configuredChannels[k] += 1;
      if (m.handshake?.ok) handshakedCount += 1;
    }

    const projectTasks = activeProject
      ? [...tasks.values()].filter((t) => t.projectId === activeProject.id)
      : [];
    const hasSeedTask = projectTasks.length > 0;
    const discoveredTree = activeProject ? discoverProjectTreeHtml(activeProject) : null;
    const hasTreeHtml = Boolean(discoveredTree?.absPath);
    const assignedTaskCount = projectTasks.filter((t) => Boolean(t.assignee)).length;
    const dispatchedTaskCount = projectTasks.filter((t) => {
      if (Array.isArray(t.runs) && t.runs.length > 0) return true;
      if (t.activeRunId) return true;
      return Boolean(
        t.assignee &&
        ["running", "waiting_user", "pending_review", "verify_failed", "merge_conflict", "done"].includes(t.status)
      );
    }).length;

    const liveChecks = {
      import_project: requestedProjectId ? Boolean(activeProject) : projects.size > 0,
      configure_channels: visibleChannelMembers.length > 0,
      seed_tree_import: Boolean(hasSeedTask && hasTreeHtml),
      dispatch_agent: dispatchedTaskCount > 0,
    };

    const markedSet = new Set(tour.completedSteps);
    const steps = ONBOARDING_STEP_META.map((meta, index) => {
      const liveDone = Boolean(liveChecks[meta.id]);
      const markedDone = markedSet.has(meta.id);
      return {
        id: meta.id,
        index,
        title: meta.title,
        liveDone,
        markedDone,
        done: liveDone || markedDone,
      };
    });
    const doneCount = steps.filter((s) => s.done).length;
    const allStepsDone = doneCount === steps.length;
    const recommendedStep = steps.find((s) => !s.done)?.id || ONBOARDING_TOUR_STEPS[ONBOARDING_TOUR_STEPS.length - 1];

    const hasExistingWorkspaceData = projects.size > 0 || visibleChannelMembers.length > 0 || tasks.size > 0;
    const isLegacyUser = Boolean(tour.updatedAt === null && (loadedLegacyOnboarding || hasExistingWorkspaceData));
    let shouldAutoOpen = false;
    if (tour.status === "in_progress") shouldAutoOpen = true;
    else if (tour.status === "pending") shouldAutoOpen = tour.updatedAt !== null ? true : !isLegacyUser;

    return {
      version: tour.version,
      tour,
      shouldAutoOpen,
      isLegacyUser,
      projectId: activeProject?.id || null,
      projectName: activeProject?.name || null,
      requestedProjectId: requestedProjectId || null,
      projectFound: Boolean(activeProject),
      recommendedStep,
      allStepsDone,
      progress: {
        doneCount,
        totalSteps: steps.length,
        percent: Math.round((doneCount / steps.length) * 100),
      },
      live: {
        hasProject: projects.size > 0,
        projectCount: projects.size,
        hasChannelMember: visibleChannelMembers.length > 0,
        memberCount: visibleChannelMembers.length,
        handshakedCount,
        configuredChannels,
        hasSeedTask,
        taskCount: projectTasks.length,
        hasTreeHtml,
        treeHtmlRelPath: discoveredTree?.relPath || null,
        assignedTaskCount,
        dispatchedTaskCount,
        hasDispatchedTask: dispatchedTaskCount > 0,
      },
      steps,
    };
  }

  function syncSecretaryToneForProfile(profile) {
    try {
      if (typeof secretary?.memory?.setTechnicalDepth === "function") {
        secretary.memory.setTechnicalDepth(profile === "creator" ? 0.2 : 0.85);
      }
    } catch {}
  }

  function updateUiLayout(patch = {}) {
    const prevProfile = uiLayout.workspaceProfile;
    uiLayout = sanitizeUiLayout(patch, uiLayout, { stampOnboarding: true });
    const tmp = `${uiLayoutPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(uiLayout, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, uiLayoutPath);
    if (patch && ALLOWED_WORKSPACE_PROFILES.has(patch.workspaceProfile) && patch.syncAssistantTone !== false && (uiLayout.workspaceProfile !== prevProfile || patch.workspaceProfileOnboarded === true)) {
      syncSecretaryToneForProfile(uiLayout.workspaceProfile);
    }
    const snapshotLayout = getUiLayout();
    onEvent?.("ui.layout", snapshotLayout);
    return snapshotLayout;
  }

  function getEffectiveWorkspaceProfile(projectId = "") {
    const globalProfile = uiLayout.workspaceProfile || "developer";
    const proj = projectId ? projects.get(projectId) : null;
    const projectOverride = proj && ALLOWED_WORKSPACE_PROFILES.has(proj.workspaceProfile) ? proj.workspaceProfile : null;
    const profile = projectOverride || globalProfile;
    return {
      profile,
      source: projectOverride ? "project" : "global",
      projectOverride,
      globalProfile,
      assistantDefaultTone: profile === "creator" ? "vibe" : "pro_dev",
    };
  }

  function updateProjectWorkspaceProfile(projectId, rawProfile, { syncAssistantTone = true } = {}) {
    const proj = projects.get(projectId);
    if (!proj) throw taskError(`工程不存在: ${projectId}`, 404);
    let nextOverride = null;
    if (rawProfile !== null && rawProfile !== undefined && rawProfile !== "" && rawProfile !== "inherit") {
      const clean = String(rawProfile).trim().toLowerCase();
      if (!ALLOWED_WORKSPACE_PROFILES.has(clean)) {
        throw taskError(`无效工作区模式: ${rawProfile}（仅支持 developer / creator / inherit）`, 400);
      }
      nextOverride = clean;
    }
    proj.workspaceProfile = nextOverride;
    const effective = getEffectiveWorkspaceProfile(projectId);
    if (syncAssistantTone) syncSecretaryToneForProfile(effective.profile);
    persist({
      type: "project.profile_updated",
      projectId: proj.id,
      workspaceProfile: nextOverride,
      effectiveWorkspaceProfile: effective.profile,
    });
    onEvent?.("project.updated", {
      project: { ...proj, effectiveWorkspaceProfile: effective.profile },
      effectiveWorkspaceProfile: effective.profile,
    });
    return {
      ok: true,
      project: { ...proj, workspaceProfile: nextOverride, effectiveWorkspaceProfile: effective.profile },
      ...effective,
    };
  }

  function getApprovalPolicy() {
    return uiLayout.approvalPolicy || "require_approval";
  }

  function scanProjectConflictRadar(projectId) {
    const proj = projects.get(projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    const projTasks = [...tasks.values()].filter((t) => t.projectId === projectId && !["done", "cancelled"].includes(t.status));
    const activeRuns = [];
    const liveFileMap = new Map(); // relPath -> [{ taskId, title, branch }]
    const liveFilesByTask = new Map();
    for (const t of projTasks) {
      const r = (t.runs || []).find((x) => x.id === t.activeRunId) || (t.runs || [])[t.runs.length - 1];
      if (!r || !r.branch) continue;
      activeRuns.push({ taskId: t.id, title: t.title, branch: r.branch, worktreePath: r.worktreePath || "", baseCommit: r.baseCommit || "" });
      if (r.worktreePath && fs.existsSync(r.worktreePath) && isGitRepository(r.worktreePath)) {
        try {
          const scope = collectDiffAndScope(r.worktreePath, { baseCommit: r.baseCommit, strict: false });
          const files = scope.changedFiles || [];
          liveFilesByTask.set(t.id, new Set(files));
          for (const rel of files) {
            const list = liveFileMap.get(rel) || [];
            list.push({ taskId: t.id, title: t.title, branch: r.branch });
            liveFileMap.set(rel, list);
          }
        } catch {}
      }
    }
    const liveOverlaps = [...liveFileMap.entries()]
      .filter(([, list]) => list.length >= 2)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([file, list]) => ({ file, tasks: list }));

    const baseBranch = proj.defaultBranch || "main";
    const pairs = [];
    for (const item of activeRuns) {
      const vsBase = dryRunMergeRadar(proj.rootPath, baseBranch, item.branch);
      pairs.push({ target: baseBranch, branch: item.branch, taskId: item.taskId, ...vsBase });
    }
    for (let i = 0; i < activeRuns.length; i++) {
      for (let j = i + 1; j < activeRuns.length; j++) {
        const res = dryRunMergeRadar(proj.rootPath, activeRuns[i].branch, activeRuns[j].branch);
        const setA = liveFilesByTask.get(activeRuns[i].taskId) || new Set();
        const setB = liveFilesByTask.get(activeRuns[j].taskId) || new Set();
        const liveOverlapFiles = [...setA].filter((f) => setB.has(f)).sort();
        const mergedConflictFiles = [...new Set([...(res.conflictFiles || []), ...liveOverlapFiles])].sort();
        pairs.push({
          target: activeRuns[i].branch,
          branch: activeRuns[j].branch,
          taskA: activeRuns[i].taskId,
          taskB: activeRuns[j].taskId,
          ...res,
          liveOverlapFiles,
          hasLiveOverlap: liveOverlapFiles.length > 0,
          hasConflict: Boolean(res.hasConflict || liveOverlapFiles.length > 0),
          conflictFiles: mergedConflictFiles,
        });
      }
    }
    return { projectId, baseBranch, activeBranchCount: activeRuns.length, liveOverlaps, pairs };
  }
  const stateMachine = createStateMachine({
    initialDedupedKeys: loaded?.dedupedEventKeys || [],
  });
  const memberRegistry = createMemberRegistry({
    secretVault,
    initialMembers: loaded?.members || [],
  });
  const interactionBroker = createInteractionBroker({
    onEvent,
    onAudit: (ev) => storage.appendEvent(ev),
    getApprovalPolicy,
  });
  function recordDispatch(run, dispatch) {
    // SQLite keeps the ordered dispatch history; the snapshot restores each
    // attempt's latest state without replaying it as a new delivery.
    storage.upsertRun({ ...run, projectId: dispatch.projectId, taskId: dispatch.taskId });
    storage.appendDispatch(dispatch);
  }

  const taskSupervisor = createTaskSupervisor({
    onDispatch: recordDispatch,
    prepareDispatch, deliver: deliverTaskToMember, getTask: id => tasks.get(id),
    transitionTask, advanceTaskToPendingReview,
    interactionBroker, onEvent, persist,
  });
  const dispatchTaskToMember = taskSupervisor.dispatch;
  const checkouts = createCheckoutCache();
  const inCheckout = new Map(), memberTurns = new Map();
  const preparedTree = Symbol("prepared Git checkout");

  // Opening a saved project can bypass assignTask entirely. Debounce
  // selections and replenish only when another bound task can use a copy.
  const warmTimers = new Map();
  const selections = new Map();
  function checkingOut(projectId) {
    for (const ticket of inCheckout.values()) {
      if (ticket.projectId === projectId) return true;
    }
    return false;
  }
  function scheduleWarm(project) {
    clearTimeout(warmTimers.get(project.id));
    const timer = setTimeout(async () => {
      // Debounce overlaps the initial scan. Let that scan finish before
      // writing a speculative worktree, including replenishment after dispatch.
      const scan = selections.get(project.id);
      if (scan) {
        try { await scan; }
        catch {
          if (warmTimers.get(project.id) === timer) warmTimers.delete(project.id);
          return;
        }
      }
      if (warmTimers.get(project.id) !== timer) return;
      warmTimers.delete(project.id);
      if (orchestratorDisposed || projects.get(project.id) !== project ||
          !workspaceAvailable(project) || !largeCheckout(project.rootPath)) return;
      if (checkingOut(project.id)) {
        scheduleWarm(project);
        return;
      }
      const queued = new Set(guiSessionQueue.map(q => q.taskId));
      for (const task of tasks.values()) {
        if (task.projectId !== project.id || !task.assignee || task.runs?.length ||
            !["draft", "ready"].includes(task.status) || inCheckout.has(task.id) || queued.has(task.id)) continue;
        const member = resolveMemberRef(task.assignee);
        if (!member || member.enabled === false || member.kind === "mcp") continue;
        checkouts.warm(project.rootPath, project.defaultBranch || "HEAD");
        break;
      }
    }, 120);
    timer.unref();
    warmTimers.set(project.id, timer);
  }

  // Selection scans share the event loop with interactive dispatch. Watch
  // before yielding and resolve task state again after any in-flight checkout.
  async function watchSelection(project, cancelled) {
    const { id, rootPath } = project;
    workspaceTelemetry.watchProject(id, { attachOnly: true });
    const check = () => {
      if (orchestratorDisposed || cancelled?.() || projects.get(id) !== project || project.rootPath !== rootPath)
        throw taskError("已取消工作区核验", 409);
    };
    const deadline = Date.now() + 900;
    async function pause() {
      await new Promise(resolve => setImmediate(resolve));
      check();
      while (checkingOut(id) && Date.now() < deadline) {
        const active = [...inCheckout.values()].filter(ticket => ticket.projectId === id);
        let timeout;
        await Promise.race([
          Promise.all(active.map(ticket => ticket.turn)),
          new Promise(resolve => { timeout = setTimeout(resolve, deadline - Date.now()); }),
        ]);
        clearTimeout(timeout);
        check();
      }
    }
    // On invalidation or read failure use the normal verified sampler and
    // its error policy. The caller cannot supply counts or override the root.
    const read = await workspaceToolRegistry.prepareSelection(id, pause).catch(() => undefined);
    check();
    requireWorkspace(id);
    if (checkingOut(id)) return workspaceTelemetry.watchProject(id, { selected: true }, read);
    return workspaceTelemetry.watchSelection(id, read, check);
  }

  // HTTP requests can await Git. Keep the synchronous batch, recovery and
  // queue APIs intact and never hold a snapshot batch across an await.
  async function dispatchHttp(taskId, options, acknowledge) {
    const task = tasks.get(taskId), project = projects.get(task?.projectId);
    const member = resolveMemberRef(options.memberId || task?.assignee);
    const dispatch = tree => dispatchTaskToMember(taskId, { ...options, [preparedTree]: tree }, acknowledge);
    if (inCheckout.has(taskId)) throw taskError("任务正在准备工作区", 409);
    if (!project || !member || member.enabled === false || member.kind === "mcp" ||
        !["draft", "ready"].includes(task.status) || task.runs?.length) return dispatch();
    const entries = largeCheckoutSize(project.rootPath);
    if (!entries) return dispatch();

    const root = project.rootPath, ref = project.defaultBranch || "HEAD";
    const previous = memberTurns.get(member.id);
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    memberTurns.set(member.id, turn);
    const ticket = { projectId: project.id, turn, cancelled: false };
    inCheckout.set(taskId, ticket);
    const original = JSON.stringify(task);
    function validate() {
      if (orchestratorDisposed || ticket.cancelled || tasks.get(taskId) !== task ||
          projects.get(task.projectId) !== project || project.rootPath !== root ||
          (project.defaultBranch || "HEAD") !== ref || !workspaceAvailable(project) ||
          JSON.stringify(task) !== original ||
          resolveMemberRef(options.memberId || task.assignee)?.id !== member.id ||
          memberRegistry.get(member.id)?.enabled === false) {
        throw taskError("派工上下文已变更，请重新确认", 409);
      }
    }
    const full = () => member.kind === "gui" && !guiSessionScheduler.checkCapacity(taskId, member.id).ok;
    let tree;
    try {
      if (previous) await previous;
      validate();
      if (full() || guiSessionQueue.some(q => q.taskId === taskId)) return dispatch();
      const slug = task.id.replace(/[^a-zA-Z0-9._-]/g, "-") + "-r1";
      tree = await checkouts.checkout({
        onColdStart: () => {
          storage.prepareTaskSnapshot(tasks);
          // Only correlate an in-flight UI request. This is not an accepted
          // dispatch: the checkpoint and durable snapshot are still pending.
          if (options.progressId) onEvent?.("task.checkout", {
            projectId: project.id, taskId, progressId: options.progressId,
          });
        },
        root, ref, entries, branch: "td/" + slug, worktreePath: path.join(root, ".td-worktrees", slug),
      }, validate);
      tree.root = root;
      validate();
      if (full()) {
        await discardCheckout(root, tree);
        tree = null;
        validate();
      }
      const result = dispatch(tree);
      if (tree && result.accepted && !result.queued) scheduleWarm(project);
      return result;
    } catch (err) {
      if (tree && !task.runs?.some(r => r.worktreePath === tree.worktreePath)) await discardCheckout(root, tree);
      if (err.statusCode) throw err;
      throw taskError("创建 worktree 失败: " + (err.stderr || err.message), 500);
    } finally {
      inCheckout.delete(taskId);
      if (!inCheckout.size) storage.stopTaskSnapshotPreparation();
      if (memberTurns.get(member.id) === turn) memberTurns.delete(member.id);
      release();
    }
  }

  guiSessionScheduler = createGuiSessionScheduler({
    queue: guiSessionQueue,
    getTask: id => tasks.get(id) || null,
    listTasks: () => [...tasks.values()],
    getMember: id => memberRegistry.get(id),
    dispatchQueued: (taskId, memberId) => taskSupervisor.dispatch(taskId, { memberId, mode: "develop", [guiQueueToken]: true }),
    onPersist: ev => persist(ev || null),
    onEvent: (type, payload) => onEvent?.(type, payload),
    onLog: info => { try { storage.appendEvent({ type: "gui.session_queue_dispatch_failed", ...info }); } catch {} },
  });
  const prereviewProbe = createPrereviewProbe({
    getTask: (id) => tasks.get(id),
    getProject: (id) => projects.get(id) || null,
    getVerificationOptions: task => verificationOptionsForTask(task),
    onPersist: (task, report) => {
      persist({
        type: "task.precheck_updated",
        projectId: task.projectId,
        taskId: task.id,
        status: report.status,
        failedChecks: report.failedChecks || [],
      });
      try { subtreeRunner?.notifyPrecheck(task.id, report); } catch {}
      try { onPrecheckCompletedForDirectTrust(task, report); } catch {}
    },
    onEvent: (type, payload, ...rest) => {
      onEvent?.(type, payload, ...rest);
      if (type === PREREVIEW_EVENT) {
        try { subtreeRunner?.notifyPrecheck(payload?.taskId, payload?.precheck); } catch {}
      }
    },
  });
  const commandRouter = createCommandRouter({ memberRegistry });
  const commandRuns = createCommandRunRegistry({ onEvent });

  /** 统一解析执行者引用：支持 memberId、@名称 或成员名（兼容历史仅存名称的任务） */
  function resolveMemberRef(ref) {
    const raw = String(ref || "").trim().replace(/^@/, "");
    if (!raw) return null;
    return memberRegistry.get(raw) || memberRegistry.findByName(raw) || null;
  }

  function assertMemberEnabled(member) {
    if (member?.enabled === false) {
      throw taskError(`成员 @${member.name || member.id} 已停用，请先恢复启用后再分配或派工`, 409);
    }
    return member;
  }

  /** 任务执行者快照（memberId 为唯一真源，名称/层级/品牌仅作展示与离线兜底） */
  function memberSnapshot(member) {
    if (!member) return null;
    return {
      id: member.id,
      name: member.name,
      kind: member.kind,
      tier: member.tier,
      brand: member.brand || "custom",
      role: member.role || "executor",
    };
  }

  /** 启动迁移：旧数据 task.assignee 仅存成员名时升级为 memberId + 快照 */
  function migrateTaskAssignees() {
    let changed = 0;
    for (const task of tasks.values()) {
      if (task.assigneeRef === undefined) task.assigneeRef = null;
      if (!task.assignee) continue;
      if (task.assigneeRef?.id) continue;
      const member = resolveMemberRef(task.assignee);
      if (!member) continue;
      task.assignee = member.id;
      task.assigneeRef = memberSnapshot(member);
      changed += 1;
    }
    return changed;
  }

  migrateTaskAssignees();

  const cliRunner = createCliRunner({
    dataDir,
    onExit: ({ taskId, runId, pid, code }) => {
      storage.appendEvent({ type: "cli.exited", taskId, runId, pid, code });
      onEvent?.("cli.exited", { taskId, runId, pid, code });
    },
  });

  // A synchronous dispatch issues several transitions. Journal every event,
  // but publish the complete snapshot before handing control to the executor.
  let snapshotDepth = 0;
  let snapshotPending = false;
  function persist(auditEvent = null) {
    if (auditEvent) storage.appendEvent(auditEvent);
    if (snapshotDepth) {
      snapshotPending = true;
      return;
    }
    saveSnapshot();
  }

  function saveSnapshot() {
    snapshotPending = false;
    storage.saveSnapshot({
      version: 1,
      savedAt: new Date().toISOString(),
      projects: [...projects.values()],
      tasks: [...tasks.values()],
      dispatchLanes: [...dispatchLanes.values()],
      subtreeBatches: [...subtreeBatches.values()],
      guiSessionQueue: [...guiSessionQueue],
      members: memberRegistry.exportForDisk(),
      dedupedEventKeys: stateMachine.exportDedupedKeys(),
    });
  }

  function findProjectByRootPath(rootPath) {
    const raw = String(rootPath || "").trim();
    if (!raw) return null;
    const absRoot = path.resolve(raw);
    const canonicalRoot = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;
    for (const proj of projects.values()) {
      if (!proj?.rootPath) continue;
      // Stored roots are already canonical. A replaced symlink must not redirect an existing ID.
      if (proj.rootPath === canonicalRoot) return proj;
    }
    return null;
  }

  function registerProject({ id, name, rootPath, defaultBranch = "main", workspaceName = "", workspaceId = "", workspaceProfile = null }) {
    if (typeof rootPath !== "string" || !rootPath.trim()) throw taskError("请指定工程目录");
    const absRoot = path.resolve(String(rootPath || ""));
    if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
      throw Object.assign(new Error(`工程目录不存在: ${absRoot}`), { statusCode: 400 });
    }
    const cleanProfile = ALLOWED_WORKSPACE_PROFILES.has(String(workspaceProfile || "").trim().toLowerCase())
      ? String(workspaceProfile).trim().toLowerCase()
      : null;
    const canonicalRoot = fs.realpathSync(absRoot);
    const existing = findProjectByRootPath(canonicalRoot);
    if (existing) {
      let dirty = false;
      if (workspaceName || workspaceId) {
        const ws = deriveWorkspaceMeta({ ...existing, workspaceName: workspaceName || existing.workspaceName, workspaceId: workspaceId || existing.workspaceId });
        existing.workspaceId = ws.workspaceId;
        existing.workspaceName = ws.workspaceName;
        dirty = true;
      }
      if (cleanProfile && existing.workspaceProfile !== cleanProfile) {
        existing.workspaceProfile = cleanProfile;
        dirty = true;
      }
      if (dirty) {
        persist({ type: "project.workspace_updated", projectId: existing.id, workspaceId: existing.workspaceId, workspaceName: existing.workspaceName, workspaceProfile: existing.workspaceProfile || null });
      }
      return { ...existing, workspaceProfile: existing.workspaceProfile || null, effectiveWorkspaceProfile: existing.workspaceProfile || uiLayout.workspaceProfile || "developer" };
    }
    if (id && projects.has(id)) throw taskError("工程 ID 已绑定其他目录", 409);
    const projId = id || `prj_${crypto.randomBytes(4).toString("hex")}`;
    const ws = deriveWorkspaceMeta({ rootPath: canonicalRoot, workspaceName, workspaceId });
    const project = {
      id: projId,
      name: String(name || path.basename(canonicalRoot)),
      rootPath: canonicalRoot,
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      workspaceProfile: cleanProfile,
      defaultBranch,
      createdAt: new Date().toISOString(),
    };
    projects.set(projId, project);
    persist({ type: "project.registered", projectId: projId, name: project.name, workspaceProfile: cleanProfile });
    onEvent?.("project.registered", { ...project, effectiveWorkspaceProfile: cleanProfile || uiLayout.workspaceProfile || "developer" });
    return { ...project, effectiveWorkspaceProfile: cleanProfile || uiLayout.workspaceProfile || "developer" };
  }

  function workspaceAvailable(project) {
    try {
      return fs.realpathSync(project.rootPath) === project.rootPath && fs.statSync(project.rootPath).isDirectory();
    } catch {
      return false;
    }
  }

  function requireWorkspace(id) {
    const project = projects.get(id);
    if (!project) throw taskError("工程不存在", 404);
    if (!workspaceAvailable(project)) throw taskError("工程目录已失效，请重新选择工程", 409);
    return project;
  }

  function listProjects({ checkRoots = false } = {}) {
    const globalProfile = uiLayout.workspaceProfile || "developer";
    return [...projects.values()].map((p) => ({
      ...p,
      workspaceProfile: ALLOWED_WORKSPACE_PROFILES.has(p.workspaceProfile) ? p.workspaceProfile : null,
      effectiveWorkspaceProfile: ALLOWED_WORKSPACE_PROFILES.has(p.workspaceProfile) ? p.workspaceProfile : globalProfile,
      ...(checkRoots ? { available: workspaceAvailable(p) } : {}),
    }));
  }

  function getProject(projectId) {
    return projects.get(projectId) || null;
  }

  function getProjectFiles(projectId, options = {}) {
    const proj = requireWorkspace(projectId);
    const requestedProfile = ALLOWED_WORKSPACE_PROFILES.has(String(options.workspaceProfile || "").trim().toLowerCase())
      ? String(options.workspaceProfile).trim().toLowerCase()
      : getEffectiveWorkspaceProfile(projectId).profile;
    const tree = scanProjectFileTree(proj.rootPath, options);
    if (requestedProfile === "creator" && options.includeAll !== true) {
      return {
        ...tree,
        nodes: filterCreatorFileNodes(tree.nodes),
        workspaceProfile: "creator",
        filteredForCreator: true,
      };
    }
    return {
      ...tree,
      workspaceProfile: requestedProfile,
      filteredForCreator: false,
    };
  }

  function getProjectFile(projectId, relPath) {
    const proj = requireWorkspace(projectId);
    return readProjectFile(proj.rootPath, relPath);
  }

  function getProjectFileRaw(projectId, relPath) {
    const proj = requireWorkspace(projectId);
    return readProjectFileRaw(proj.rootPath, relPath);
  }

  function getProjectFileForEdit(projectId, relPath) {
    const proj = requireWorkspace(projectId);
    return readProjectFileForEdit(proj.rootPath, relPath);
  }

  function saveProjectFile(projectId, relPath, payload = {}) {
    const proj = requireWorkspace(projectId);
    const result = writeProjectFileAtomic(proj.rootPath, relPath, payload);
    persist({
      type: "project.file_saved",
      projectId: proj.id,
      relPath: result.file.relPath,
      sha256: result.file.sha256,
      changed: result.changed,
      snapshotId: result.snapshot?.id || null,
    });
    onEvent?.("project.file_updated", {
      projectId: proj.id,
      relPath: result.file.relPath,
      file: result.file,
      snapshot: result.snapshot,
    });
    return result;
  }

  function saveProjectFileAsVersion(projectId, sourceRelPath, payload = {}) {
    const proj = requireWorkspace(projectId);
    const result = saveProjectFileAsNewVersion(proj.rootPath, sourceRelPath, payload);
    persist({
      type: "project.file_saved_as",
      projectId: proj.id,
      sourceRelPath: result.sourceRelPath,
      relPath: result.file.relPath,
      sha256: result.file.sha256,
      snapshotId: result.snapshot?.id || null,
    });
    onEvent?.("project.file_updated", {
      projectId: proj.id,
      relPath: result.file.relPath,
      sourceRelPath: result.sourceRelPath,
      file: result.file,
      snapshot: result.snapshot,
    });
    return result;
  }

  function listProjectFileRevisions(projectId, relPath) {
    const proj = requireWorkspace(projectId);
    return listFileRevisions(proj.rootPath, relPath);
  }

  function getProjectFileRevision(projectId, relPath, revisionId) {
    const proj = requireWorkspace(projectId);
    return readFileRevision(proj.rootPath, relPath, revisionId);
  }

  function createProjectFileRevision(projectId, relPath, options = {}) {
    const proj = requireWorkspace(projectId);
    return createFileRevisionSnapshot(proj.rootPath, relPath, options);
  }

  function restoreProjectFileRevision(projectId, relPath, revisionId, payload = {}) {
    const proj = requireWorkspace(projectId);
    const result = restoreFileRevision(proj.rootPath, relPath, revisionId, payload);
    persist({
      type: "project.file_restored",
      projectId: proj.id,
      relPath: result.file.relPath,
      restoredFrom: result.restoredFrom,
      sha256: result.file.sha256,
    });
    onEvent?.("project.file_updated", {
      projectId: proj.id,
      relPath: result.file.relPath,
      file: result.file,
      restoredFrom: result.restoredFrom,
    });
    return result;
  }

  function listProjectAnnotations(projectId, { relPath = "", status = "" } = {}) {
    const proj = requireWorkspace(projectId);
    return listAnnotations(proj.rootPath, relPath, { status });
  }

  function createProjectAnnotation(projectId, payload = {}) {
    const proj = requireWorkspace(projectId);
    const result = createAnnotation(proj.rootPath, payload);
    persist({
      type: "project.annotation_created",
      projectId: proj.id,
      relPath: result.annotation.relPath,
      annotationId: result.annotation.id,
    });
    onEvent?.("project.annotations_updated", {
      projectId: proj.id,
      relPath: result.annotation.relPath,
      action: "created",
      annotation: result.annotation,
    });
    return result;
  }

  function updateProjectAnnotation(projectId, annotationId, payload = {}) {
    const proj = requireWorkspace(projectId);
    const result = updateAnnotation(proj.rootPath, annotationId, payload, { relPath: payload.relPath || "" });
    persist({
      type: "project.annotation_updated",
      projectId: proj.id,
      relPath: result.annotation.relPath,
      annotationId: result.annotation.id,
      status: result.annotation.status,
    });
    onEvent?.("project.annotations_updated", {
      projectId: proj.id,
      relPath: result.annotation.relPath,
      action: "updated",
      annotation: result.annotation,
    });
    return result;
  }

  function deleteProjectAnnotation(projectId, annotationId, { relPath = "" } = {}) {
    const proj = requireWorkspace(projectId);
    const result = deleteAnnotation(proj.rootPath, annotationId, { relPath });
    persist({
      type: "project.annotation_deleted",
      projectId: proj.id,
      relPath: result.relPath,
      annotationId: result.deletedId,
    });
    onEvent?.("project.annotations_updated", {
      projectId: proj.id,
      relPath: result.relPath,
      action: "deleted",
      deletedId: result.deletedId,
    });
    return result;
  }

  /** T32 多模态交接包构建与一键分发给指定 @AI / 孵化为图文任务 */
  async function createProjectHandoff(projectId, payload = {}) {
    const proj = requireWorkspace(projectId);
    const action = ["build", "send_ai", "create_task"].includes(payload.action) ? payload.action : "build";
    const bundle = buildHandoffBundle(proj.rootPath, payload);

    persist({
      type: "project.handoff_created",
      projectId: proj.id,
      bundleId: bundle.id,
      modality: bundle.modality,
      sourceRelPath: bundle.source?.relPath || null,
      action,
    });
    onEvent?.("project.handoff_created", {
      projectId: proj.id,
      bundleId: bundle.id,
      modality: bundle.modality,
      action,
      bundleRelPath: bundle.bundleRelPath,
    });

    if (action === "send_ai") {
      const rawMember = String(payload.member || payload.targetMember || "").trim();
      if (!rawMember) throw taskError("一键发给外部 AI 需要指定目标成员 member", 400);
      const member = resolveMemberRef(rawMember);
      if (!member) throw taskError(`未找到目标 AI 成员: ${rawMember}`, 404);
      assertMemberEnabled(member);
      const message = `@${member.name} ${bundle.prompt}`;
      const dispatch = await executeCommand({
        projectId: proj.id,
        message,
        mode: payload.mode || "discuss",
        bypassSecretary: true,
        guiAutoSend: payload.guiAutoSend !== false,
      });
      return {
        ok: true,
        action,
        member: memberSnapshot(member),
        bundle,
        dispatch,
      };
    }

    if (action === "create_task") {
      const srcRel = bundle.source?.relPath || "";
      const baseName = srcRel ? path.posix.basename(srcRel) : bundle.id;
      const taskTitle =
        String(payload.title || "").trim() ||
        `${bundle.modality === "image" || bundle.modality === "multimodal" ? "图文协作" : "文稿修订"} · ${baseName}`;
      const contextFiles = [
        srcRel,
        bundle.visualArtifacts?.annotatedImage?.relPath,
        bundle.visualArtifacts?.maskImage?.relPath,
        bundle.bundleRelPath,
        ...(bundle.attachments || []).map((a) => a.relPath),
      ].filter(Boolean);
      const uniqueContext = [...new Set(contextFiles)];
      const allowedPaths = Array.isArray(payload.allowedPaths) && payload.allowedPaths.length
        ? payload.allowedPaths
        : (srcRel ? [srcRel] : []);
      const task = createTask(proj.id, {
        title: taskTitle,
        kind: bundle.modality === "image" || bundle.modality === "multimodal" ? "creative" : (payload.kind || "code"),
        status: payload.status || "ready",
        assignee: payload.member || payload.assignee || null,
        contract: {
          goal: bundle.instruction || `基于多模态交接包 ${bundle.id} 完成 ${baseName} 修订`,
          allowedPaths,
          contextFiles: uniqueContext,
        },
      });
      return {
        ok: true,
        action,
        bundle,
        task,
      };
    }

    return { ok: true, action, bundle };
  }

  function listProjectHandoffs(projectId, { sourcePath = "" } = {}) {
    const proj = requireWorkspace(projectId);
    return listHandoffBundles(proj.rootPath, { sourcePath });
  }

  function getProjectHandoff(projectId, bundleId) {
    const proj = requireWorkspace(projectId);
    return readHandoffBundle(proj.rootPath, bundleId);
  }

  function isLikelyTaskTreeHtmlFile(filePath) {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) return false;
      const raw = fs.readFileSync(filePath, "utf8");
      return (
        /<script[^>]*id=["']projectshow-(?:task-)?tree["']/i.test(raw) ||
        /\bdata-task-id\s*=/i.test(raw)
      );
    } catch {
      return false;
    }
  }

  function discoverProjectTreeHtml(project) {
    if (!project?.rootPath) return null;
    if (project.treeHtmlPath) {
      const exists = fs.existsSync(project.treeHtmlPath);
      const relPath = project.treeHtmlRelPath || path.relative(project.rootPath, project.treeHtmlPath) || "project-tree.html";
      if (exists) {
        return {
          absPath: project.treeHtmlPath,
          relPath,
          sourcePath: project.treeHtmlSourcePath || project.treeHtmlPath,
          explicit: true,
        };
      }
      if (project.treeHtmlSourcePath && fs.existsSync(project.treeHtmlSourcePath)) {
        return {
          absPath: project.treeHtmlSourcePath,
          relPath,
          sourcePath: project.treeHtmlSourcePath,
          explicit: true,
        };
      }
    }

    // 未显式绑定时，自动发现工程根目录下的合法任务树 HTML（支持 project-tree.html 与 *-tree.html 等命名，优先最新修改）
    const candidates = [];
    try {
      const entries = fs.readdirSync(project.rootPath, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isFile()) continue;
        const lower = ent.name.toLowerCase();
        if (!lower.endsWith(".html") && !lower.endsWith(".htm")) continue;
        if (lower !== "project-tree.html" && !lower.includes("tree")) continue;
        const abs = path.join(project.rootPath, ent.name);
        if (!isLikelyTaskTreeHtmlFile(abs)) continue;
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(abs).mtimeMs; } catch {}
        const realAbs = fs.realpathSync(abs);
        candidates.push({
          absPath: realAbs,
          relPath: ent.name,
          sourcePath: realAbs,
          mtimeMs,
          explicit: false,
        });
      }
    } catch {}

    if (!candidates.length) return null;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0];
  }

  function getProjectTreeHtmlInfo(project) {
    if (!project) return null;
    const discovered = discoverProjectTreeHtml(project);
    const relPath = project.treeHtmlRelPath || discovered?.relPath || "project-tree.html";
    const absPath = project.treeHtmlPath || discovered?.absPath || path.join(project.rootPath, relPath);
    const exists = Boolean(discovered || (absPath && fs.existsSync(absPath)));
    const resolvedPath = discovered?.absPath || (project.treeHtmlPath && fs.existsSync(project.treeHtmlPath) ? project.treeHtmlPath : null);
    const resolvedRelPath = discovered?.relPath || (resolvedPath ? relPath : null);
    return {
      path: resolvedPath,
      relPath: resolvedRelPath,
      sourcePath: project.treeHtmlSourcePath || discovered?.sourcePath || resolvedPath,
      effectivePath: resolvedPath || absPath,
      effectiveRelPath: resolvedRelPath || relPath,
      updatedAt: project.treeHtmlUpdatedAt || null,
      exists: Boolean(resolvedPath && exists),
      bound: Boolean(resolvedPath && exists),
    };
  }

  function tasksForDispatch(projectId) {
    const list = [...tasks.values()].filter(t => t.projectId === projectId);
    if (!guiSessionQueue.length) return list;
    // Overlay the member's shared queue only on view and planning copies.
    const waiting = new Map(guiSessionScheduler.listQueue(projectId).map(
      ({ taskId, position, queueLength }) => [taskId, { position, queueLength }]
    ));
    return list.map(task => waiting.has(task.id) ? { ...task, guiQueue: waiting.get(task.id) } : task);
  }

  function listProjectTasks(projectId, { withQueue = false } = {}) {
    const list = withQueue ? tasksForDispatch(projectId) : [...tasks.values()].filter(t => t.projectId === projectId);
    const project = projects.get(projectId) || null;
    return {
      tasks: list,
      progress: computeTreeProgress(list),
      treeHtml: getProjectTreeHtmlInfo(project),
    };
  }

  // Summarize in-memory state only. Heartbeats must not scan files or poll Git.
  function streamProgress() {
    const activeDispatches = [];
    const progress = { total: tasks.size, running: 0, pendingReview: 0, done: 0 };
    for (const task of tasks.values()) {
      if (task.status === "done") progress.done++;
      if (task.status === "pending_review") progress.pendingReview++;
      if (task.status === "running") progress.running++;
      const run = currentRun(task);
      const latest = run?.dispatches?.at(-1);
      if (latest?.status !== "active" || run.stoppedAt ||
          latest.attemptId !== task.supervision?.attemptId) continue;
      activeDispatches.push({ projectId: task.projectId, taskId: task.id, runId: run.id,
        dispatchId: latest.attemptId, phase: task.supervision.phase });
    }
    return { activeDispatches, progress };
  }

  function dispatchMembers(now) {
    const store = createModelKnowledgeStore({ dataDir });
    return memberRegistry.list().map(m => store.decorate(m, { now }));
  }

  // Read-only preview. Resolve all tasks and members locally, never take scores,
  // commands, permissions or replacement task objects from the request.
  function previewPoolRebalance(projectId, { taskIds, triggerEvent, addedMembers = [], quotaSnapshots = [] } = {}) {
    if (!projects.has(projectId)) throw taskError("工程不存在", 404);
    if (!Array.isArray(taskIds) || !taskIds.length || taskIds.length > 12 || !Array.isArray(addedMembers)) {
      throw taskError("请选择 1 至 12 个任务，并提供有效的成员列表");
    }
    const pendingTasks = taskIds.map(id => {
      const task = tasks.get(id);
      if (!task || task.projectId !== projectId) throw taskError("任务不存在或不属于当前工程", 404);
      return task;
    });
    const now = Date.now();
    const members = dispatchMembers(now).filter(m => m.kind !== "mcp" && !m.hiddenCard);
    const current = new Set(members.map(m => m.id));
    if (addedMembers.some(id => !current.has(id))) throw taskError("新增成员不在当前成员池内");
    // Optional short-lived subscription counters are scoped to this preview.
    // Always apply them to the member copy; memberPolicy still enforces manual blocks.
    if (!Array.isArray(quotaSnapshots) || quotaSnapshots.length > members.length) throw taskError("额度快照无效");
    const supplied = new Set();
    const snapshotFields = new Set(["memberId", "quotaRemainPct", "daysToExpiry"]);
    for (const row of quotaSnapshots) {
      const fields = row && typeof row === "object" && !Array.isArray(row) ? Object.keys(row) : [];
      if (fields.length !== snapshotFields.size || fields.some(key => !snapshotFields.has(key))) {
        throw taskError("额度快照仅允许 memberId、quotaRemainPct、daysToExpiry，且三项均必填");
      }
      const m = members.find(m => m.id === row.memberId);
      if (!m) throw taskError("额度快照成员不存在或不在当前成员池内");
      if (supplied.has(m.id)) throw taskError("额度快照成员不可重复");
      if (!Number.isFinite(row.quotaRemainPct) || row.quotaRemainPct < 0 || row.quotaRemainPct > 100) {
        throw taskError("quotaRemainPct 必须是 0–100 的数值百分比");
      }
      if (!Number.isFinite(row.daysToExpiry) || row.daysToExpiry < 0) {
        throw taskError("daysToExpiry 必须是不小于 0 的数值天数");
      }
      supplied.add(m.id);
      Object.assign(m, { quotaRemainPct: row.quotaRemainPct, daysToExpiry: row.daysToExpiry });
    }
    const loads = new Map();
    for (const t of tasks.values()) {
      if (t.status !== "running") continue;
      const id = t.assigneeRef?.id || t.assignee;
      loads.set(id, (loads.get(id) || 0) + 1);
    }
    for (const m of members) m.queueLoad = loads.get(m.id) || 0;
    const removedMembers = pendingTasks.map(t => t.assigneeRef?.id || t.assignee)
      .filter(id => id && !current.has(id));
    return buildPoolRebalance({ triggerEvent, members, addedMembers, removedMembers, pendingTasks,
      now, profile: secretary.memory.getBehaviorProfile() });
  }

  function getModelAffinity(projectId, { taskId = "" } = {}) {
    if (!projects.has(projectId)) throw taskError(`工程不存在: ${projectId}`, 404);
    if (taskId) {
      const target = tasks.get(taskId);
      if (!target || target.projectId !== projectId) throw taskError(`任务不存在或不属于当前工程: ${taskId}`, 404);
    }
    const now = Date.now();
    const decoratedMembers = dispatchMembers(now);
    return buildModelAffinity({
      projectId,
      taskId,
      tasks: [...tasks.values()],
      members: decoratedMembers, now, profile: secretary.memory.getBehaviorProfile(),
      getTaskCost: tokenLedger.getTaskCost,
    });
  }

  function createTask(projectId, input) {
    if (!projects.has(projectId)) {
      throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) throw taskError("任务必须为 JSON 对象");
    if (input.projectId !== undefined && input.projectId !== projectId) throw taskError("任务所属工程与请求不一致");
    if (input.id !== undefined && (typeof input.id !== "string" || !input.id.trim())) throw taskError("任务 id 无效");
    const id = input.id?.trim() ?? `tsk_${crypto.randomBytes(4).toString("hex")}`;
    // /api/tasks/:id 和运行时 Map 在所有工程间共享同一 ID 空间。
    if (tasks.has(id)) throw taskError(`任务 id 已存在: ${id}`, 409);
    if (input.status !== undefined && !VALID_STATUSES.has(input.status)) throw taskError("任务状态无效");
    if (input.dependsOn !== undefined && !Array.isArray(input.dependsOn)) throw taskError("dependsOn 必须为数组");
    if (input.contract !== undefined) validateContract(input.contract);
    if (input.title !== undefined && !String(input.title ?? "").trim()) throw taskError("任务标题不能为空");
    const dependsOn = normalizeStringList(input.dependsOn);
    const existing = [...tasks.values()].filter((t) => t.projectId === projectId);

    const hasUnmetDeps = dependsOn.some((d) => tasks.get(d)?.status !== "done");
    const initialStatus = input.status || (hasUnmetDeps ? "blocked" : "draft");
    const { taskDifficulty, taskDirection } = taskScoring(input);
    const assignedMember = input.assignee ? resolveMemberRef(input.assignee) : null;

    const task = {
      id,
      projectId,
      parentId: input.parentId || null,
      kind: input.kind || "code",
      title: String(input.title || "").trim() || "未命名任务",
      status: initialStatus,
      dependsOn,
      difficulty: taskDifficulty,
      direction: taskDirection,
      contract: {
        goal: String(input.contract?.goal || input.goal || ""),
        nonGoals: input.contract?.nonGoals || [],
        allowedPaths: input.contract?.allowedPaths || [],
        forbiddenPaths: input.contract?.forbiddenPaths || [],
        contextFiles: input.contract?.contextFiles || [],
        verifyCommands: input.contract?.verifyCommands || [],
        verificationPolicy: input.contract?.verificationPolicy || "layered",
      },
      assignee: assignedMember ? assignedMember.id : (input.assignee || null),
      assigneeRef: memberSnapshot(assignedMember),
      activeRunId: null,
      runs: [],
      evidence: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const check = validateTaskGraph([...existing, task]);
    if (!check.ok) {
      throw Object.assign(new Error(check.errors.join("; ")), { statusCode: 400 });
    }

    tasks.set(id, task);
    persist({ type: "task.created", projectId, taskId: id, status: task.status });
    onEvent?.("task.created", task);
    return task;
  }

  /** REST 任务编辑：仅更新元数据/契约/依赖，状态变更仍必须走状态机与审批门禁 */
  function updateTask(taskId, input = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw Object.assign(new Error("任务更新载荷必须为 JSON 对象"), { statusCode: 400 });
    }
    if (input.mode !== undefined || input.runMode !== undefined) {
      throw taskError("请在新建运行时指定模式，禁止通过任务编辑切换模式", 409);
    }
    if (input.id !== undefined && String(input.id) !== task.id) {
      throw Object.assign(new Error("不允许修改任务 id"), { statusCode: 400 });
    }
    if (input.projectId !== undefined && String(input.projectId) !== task.projectId) {
      throw Object.assign(new Error("不允许修改任务所属工程"), { statusCode: 400 });
    }
    if (input.status !== undefined && String(input.status) !== task.status) {
      throw Object.assign(
        new Error("任务状态请使用 /api/tasks/:id/transition（完成需审批）等状态路由变更；任务编辑接口只更新元数据"),
        { statusCode: 400 }
      );
    }
    if (input.kind !== undefined && String(input.kind) !== String(task.kind || "code")) {
      throw Object.assign(new Error("不允许通过任务编辑接口修改任务类型 kind"), { statusCode: 400 });
    }

    let nextTitle = task.title;
    if (input.title !== undefined) {
      const title = String(input.title ?? "").trim();
      if (!title) throw Object.assign(new Error("任务标题不能为空"), { statusCode: 400 });
      nextTitle = title;
    }

    let nextParentId = task.parentId || null;
    if (input.parentId !== undefined) {
      const parentId = input.parentId === null || input.parentId === "" ? null : String(input.parentId).trim();
      if (parentId) {
        if (parentId === task.id) {
          throw Object.assign(new Error("任务不能将自身设为父节点"), { statusCode: 400 });
        }
        const parent = tasks.get(parentId);
        if (!parent) throw Object.assign(new Error(`父任务不存在: ${parentId}`), { statusCode: 400 });
        if (parent.projectId !== task.projectId) {
          throw Object.assign(new Error("父任务必须与当前任务属于同一工程"), { statusCode: 400 });
        }
      }
      nextParentId = parentId;
    }

    let nextDependsOn = Array.isArray(task.dependsOn) ? task.dependsOn : [];
    if (input.dependsOn !== undefined) {
      if (!Array.isArray(input.dependsOn)) {
        throw Object.assign(new Error("dependsOn 必须为数组"), { statusCode: 400 });
      }
      nextDependsOn = normalizeStringList(input.dependsOn);
      for (const depId of nextDependsOn) {
        if (depId === task.id) {
          throw Object.assign(new Error("任务不能依赖自身"), { statusCode: 400 });
        }
        const dep = tasks.get(depId);
        if (!dep) throw Object.assign(new Error(`前置依赖不存在: ${depId}`), { statusCode: 400 });
        if (dep.projectId !== task.projectId) {
          throw Object.assign(new Error("前置依赖必须与当前任务属于同一工程"), { statusCode: 400 });
        }
      }
    }

    const currentContract = task.contract || {};
    const nextContract = {
      goal: String(currentContract.goal || ""),
      nonGoals: Array.isArray(currentContract.nonGoals) ? [...currentContract.nonGoals] : [],
      allowedPaths: Array.isArray(currentContract.allowedPaths) ? [...currentContract.allowedPaths] : [],
      forbiddenPaths: Array.isArray(currentContract.forbiddenPaths) ? [...currentContract.forbiddenPaths] : [],
      contextFiles: Array.isArray(currentContract.contextFiles) ? [...currentContract.contextFiles] : [],
      verifyCommands: Array.isArray(currentContract.verifyCommands) ? [...currentContract.verifyCommands] : [],
      verificationPolicy: VERIFICATION_POLICIES.has(currentContract.verificationPolicy) ? currentContract.verificationPolicy : "layered",
    };
    if (input.goal !== undefined) nextContract.goal = String(input.goal ?? "").trim();
    if (input.contract !== undefined) {
      validateContract(input.contract);
      if (input.contract.goal !== undefined) nextContract.goal = String(input.contract.goal ?? "").trim();
      if (input.contract.verificationPolicy !== undefined) nextContract.verificationPolicy = input.contract.verificationPolicy;
      for (const key of CONTRACT_LIST_FIELDS) {
        if (input.contract[key] === undefined) continue;
        nextContract[key] = normalizeStringList(input.contract[key]);
      }
    }

    const candidate = { ...task, title: nextTitle, parentId: nextParentId, dependsOn: nextDependsOn, contract: nextContract };
    const projectTasks = [...tasks.values()]
      .filter((t) => t.projectId === task.projectId)
      .map((t) => (t.id === task.id ? candidate : t));
    const graphCheck = validateTaskGraph(projectTasks);
    if (!graphCheck.ok) {
      throw Object.assign(new Error(graphCheck.errors.join("; ")), { statusCode: 400 });
    }

    const changed =
      nextTitle !== task.title ||
      (nextParentId || null) !== (task.parentId || null) ||
      JSON.stringify(nextDependsOn) !== JSON.stringify(task.dependsOn || []) ||
      JSON.stringify(nextContract) !== JSON.stringify(currentContract);
    if (!changed) return { task, changed: false };

    task.title = nextTitle;
    task.parentId = nextParentId;
    task.dependsOn = nextDependsOn;
    task.contract = nextContract;
    task.updatedAt = new Date().toISOString();
    persist({ type: "task.updated", projectId: task.projectId, taskId: task.id, source: "rest" });
    onEvent?.("task.updated", { projectId: task.projectId, task, source: "rest" });
    return { task, changed: true };
  }

  /** REST 任务删除：默认拒绝删除有子节点/被依赖/正在执行的任务，需显式 cascade/force */
  function deleteTask(taskId, { cascade = false, force = false } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const projectId = task.projectId;
    const projectTasks = [...tasks.values()].filter((t) => t.projectId === projectId);
    const childrenByParent = new Map();
    for (const t of projectTasks) {
      if (!t.parentId) continue;
      if (!childrenByParent.has(t.parentId)) childrenByParent.set(t.parentId, []);
      childrenByParent.get(t.parentId).push(t);
    }

    const subtreeIds = new Set();
    const collect = (id) => {
      if (subtreeIds.has(id)) return;
      subtreeIds.add(id);
      for (const child of childrenByParent.get(id) || []) collect(child.id);
    };
    collect(taskId);

    const active = projectTasks.find(
      (t) => subtreeIds.has(t.id) && hasActiveWork(t)
    );
    if (active) {
      throw Object.assign(
        new Error(`任务「${active.title}」正在执行（${active.status}），请先停止或撤回后再删除`),
        { statusCode: 409 }
      );
    }

    const directChildren = childrenByParent.get(taskId) || [];
    if (directChildren.length && !cascade) {
      throw Object.assign(
        new Error(`任务「${task.title}」包含 ${directChildren.length} 个子任务，请显式传 cascade=true 级联删除`),
        { statusCode: 409 }
      );
    }

    const remaining = projectTasks.filter((t) => !subtreeIds.has(t.id));
    const dependents = remaining.filter((t) => (t.dependsOn || []).some((d) => subtreeIds.has(d)));
    if (dependents.length && !force) {
      throw Object.assign(
        new Error(
          `存在依赖被删除任务的其他任务（${dependents.map((t) => t.title).join("、")}），请显式传 force=true 移除依赖后再删除`
        ),
        { statusCode: 409 }
      );
    }

    const deleted = [];
    for (const id of subtreeIds) {
      const item = tasks.get(id);
      if (!item) continue;
      deleted.push({ id: item.id, title: item.title });
      interactionBroker.invalidateDelivery(id);
      tasks.delete(id);
    }

    const nowIso = new Date().toISOString();
    const strippedDependencies = [];
    for (const t of remaining) {
      const before = t.dependsOn || [];
      const after = before.filter((d) => !subtreeIds.has(d));
      if (after.length === before.length) continue;
      t.dependsOn = after;
      t.updatedAt = nowIso;
      strippedDependencies.push({
        taskId: t.id,
        title: t.title,
        removed: before.filter((d) => subtreeIds.has(d)),
      });
    }

    const remainingTasks = [...tasks.values()].filter((t) => t.projectId === projectId);
    const unlocked = strippedDependencies.length ? unlockSatisfiedTasks(remainingTasks) : [];
    const progress = computeTreeProgress(remainingTasks);
    const deletedIds = [...subtreeIds];
    persist({
      type: "task.deleted",
      projectId,
      taskId,
      deletedIds,
      cascade: Boolean(cascade),
      force: Boolean(force),
      strippedDependencies,
      unlocked,
    });
    onEvent?.("task.deleted", {
      projectId,
      taskId,
      deletedIds,
      deleted,
      strippedDependencies,
      unlocked,
    });
    onEvent?.("task.updated", {
      projectId,
      tasks: remainingTasks,
      progress,
      deletedIds,
      strippedDependencies,
      unlocked,
    });
    return {
      ok: true,
      deletedIds,
      deleted,
      strippedDependencies,
      unlocked,
      tasks: remainingTasks,
      progress,
    };
  }

  // A rework may reuse the same worktree and run. Bind feedback to the
  // reviewed revision before the transition replaces the evidence snapshot.
  function reviewTraceRef(task) {
    const ref = task.evidence?.reviewBrief?.traceRef;
    if (ref?.taskId === task.id && ref.projectId === task.projectId &&
        ref.runId === (task.activeRunId || task.runs?.at(-1)?.id || "") &&
        task.evidence.reviewBriefReworkId === (task.lastRework?.id || "")) return ref;
  }

  // Only the dedicated approval and merge paths can grant completion.
  const completionDecision = Symbol("completion");
  const subtreeBatchToken = Symbol("subtree_batch_dispatch");
  const directTrustMergeToken = Symbol("direct_trust_merge");
  const directTrustInFlight = new Map(); // taskId -> Promise
  const directTrustBlockedHead = new Map(); // taskId -> headCommit
  const directTrustTimers = new Set();
  let orchestratorDisposed = false;
  let subtreeRunner = null;
  const dispatchPipeline = createDispatchPipeline({
    lanes: dispatchLanes,
    getProject: id => projects.get(id),
    getTask: id => tasks.get(id),
    dispatch(task, memberId) {
      if (!isGitRepository(projects.get(task.projectId)?.rootPath)) throw taskError("泳道派工需要 Git 工程");
      if (subtreeRunner?.findBatchForTask(task.id)) throw taskError("任务已由顺序批次托管", 409);
      return dispatchTaskToMember(task.id, {
        memberId, mode: "develop", runMode: "normal", [subtreeBatchToken]: true,
      });
    },
    onReview(task) {
      directTrustBlockedHead.delete(task.id);
      scheduleDirectTrustAutoMerge(task.id, "pipeline_resume");
    },
    onChange(lane, action) {
      const event = { type: "dispatch_pipeline.updated", projectId: lane.projectId, laneId: lane.id, action };
      persist(event);
      onEvent?.(event.type, { ...event, lane });
    },
  });

  // 「完成AI」标注规则：仅由大节点顺序批次完成（M2 托管或 M1 批次内验收/合并）的任务写入；普通单独派工保持原「已完成」。
  function applyCompletionAnnotation(task, { batchId = "", approvalMode = "", headCommit = "" } = {}) {
    if (!task || task.status === "done") return;
    const linkedBatch = batchId || subtreeRunner?.findBatchForTask(task.id)?.id || "";
    if (!linkedBatch) return;
    const run = task.runs.find(r => r.id === task.activeRunId) || task.runs.at(-1) || null;
    const member = (task.assignee && resolveMemberRef(task.assignee)) || (run?.clientId ? resolveMemberRef(run.clientId) : null);
    const memberName = task.assigneeRef?.name || task.supervision?.memberName || member?.name || task.assignee || run?.clientId || "";
    task.completionSource = "ai";
    task.completionMeta = {
      memberId: member?.id || task.assignee || "",
      memberName: String(memberName || "").replace(/^@/, ""),
      memberBrand: member?.brand || task.assigneeRef?.brand || "",
      batchId: linkedBatch,
      approvalMode: approvalMode || "manual_review",
      completedAt: new Date().toISOString(),
      headCommit: headCommit || task.evidence?.headCommit || "",
    };
  }

  function transitionTask(taskId, nextStatus, context = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });

    if (nextStatus === "done") {
      if (context[completionDecision] !== true) {
        throw taskError("请通过用户验收或合并入口完成任务，通用接口不接受 crazy_quorum", 403);
      }
      guardReviewedCommit(task);
    }
    if (nextStatus === "pending_review" && task.supervision?.managed && task.supervision.git) {
      if (!task.evidence?.commitVerified) throw taskError("执行中，等待本轮有效提交", 409);
      guardReviewedCommit(task);
    }
    const approval = nextStatus === "done" && context.confirmedBy === "user" && reviewTraceRef(task);
    const res = stateMachine.transition(task, nextStatus, context);
    if (!res.ok) {
      throw Object.assign(new Error(res.error), { statusCode: 409 });
    }
    if (res.deduped) return { task, deduped: true, unlocked: [] };
    taskSupervisor.onTransition(task, res.from, context);
    // Rejecting without redelivery still starts a new review round.
    if (nextStatus === "running" && context.rejected && task.evidence?.commitVerified) {
      directTrustBlockedHead.delete(task.id);
      const run = task.runs.find(r => r.id === task.activeRunId);
      if (run && task.supervision) {
        task.supervision.managed = true;
        if (run.delivery) delete run.delivery.reportHead;
        monitorAttempt(task, run);
      }
    }
    if (!["running", "waiting_user", "pending_review"].includes(nextStatus) ||
        (nextStatus === "pending_review" && !task.evidence?.commitVerified)) commitMonitor.stop(task.id);
    if (approval) secretary.trace.feedbackFor(approval, "approved", "task_approved");

    let unlocked = [];
    let dominoUnlocked = [];
    if (nextStatus === "done") {
      const projTasks = [...tasks.values()].filter((t) => t.projectId === task.projectId);
      unlocked = unlockSatisfiedTasks(projTasks);
      dominoUnlocked = computeNewlyUnlockedTasks(projTasks, task.id).map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        parentId: t.parentId || null,
        assignee: t.assignee || null,
        dependsOn: Array.isArray(t.dependsOn) ? [...t.dependsOn] : [],
      }));
    }

    persist({
      type: "task.transition",
      taskId,
      runId: task.activeRunId || null,
      mode: currentRun(task)?.mode || "normal",
      from: res.from,
      to: res.to,
      unlocked,
      dominoUnlocked: dominoUnlocked.map((t) => t.id),
      confirmedBy: context.confirmedBy || null,
    });
    onEvent?.("task.updated", { task, unlocked, dominoUnlocked });
    if (dominoUnlocked.length > 0) {
      onEvent?.("task.domino_unlocked", {
        projectId: task.projectId,
        completedTaskId: task.id,
        completedTitle: task.title,
        unlockedTasks: dominoUnlocked,
        triggeredAt: new Date().toISOString(),
      });
    }
    // 复用 P6.3 预检，只有直接信任泳道需要先执行全量验收。
    if (res.to === "pending_review" && dispatchPipeline.active(taskId) && getApprovalPolicy() === "direct_trust") {
      // 泳道先验收本轮开发成果，再触发预检，避免预检回调抢先发布。
      scheduleDirectTrustAutoMerge(taskId, "pipeline_review");
    } else {
      try { prereviewProbe.onTransition(task, res.from, res.to); } catch {}
    }
    if (["failed", "verify_failed", "merge_conflict", "cancelled", "disconnected"].includes(res.to) ||
        (res.to === "ready" && res.from !== "draft")) dispatchPipeline.block(taskId, res.to);
    try { subtreeRunner?.notifyTaskTransition(task.id, res.to, context); } catch {}
    // The previous transition is durable. Include the dequeue in the next
    // dispatch snapshot, without leaving a crash window with no queued run.
    try {
      withSnapshotBatch(() => guiSessionScheduler?.notifyTaskTransition(task.id, res.to));
    } catch {}
    return { task, deduped: false, unlocked, dominoUnlocked };
  }

  function dispatchMode(task, { mode, runMode }, existing = currentRun(task)) {
    // develop/discuss describe chat, independently of the run's execution mode.
    const explicit = ["develop", "discuss"].includes(mode) ? undefined : mode;
    const requested = runMode === undefined ? explicit : runMode;
    if ((requested !== undefined && !["normal", "crazy"].includes(requested)) ||
        (explicit !== undefined && requested !== explicit)) throw taskError("非法运行模式");
    const selected = requested ?? existing?.mode ?? "normal";
    const active = currentRun(task);
    if (active && !["ready", "failed", "draft"].includes(task.status) &&
        selected !== (active.mode ?? "normal")) throw taskError("运行期间禁止切换模式", 409);
    return selected;
  }

  function dispatchWorktreeRun(
    taskId,
    { clientId, branch, worktreePath, spawnCommand, spawnArgs = [], spawnEnv = {}, mode, runMode, baseRefOverride = "" } = {},
    managed = false, prepared = null
  ) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const proj = projects.get(task.projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${task.projectId}`), { statusCode: 404 });
    // Resolve and reject before creating a worktree, run, or changing task state.
    const assigneeMember = assertMemberEnabled(
      resolveMemberRef(clientId) || (task.assignee ? resolveMemberRef(task.assignee) : null)
    );

    const selectedMode = dispatchMode(task, { mode, runMode });
    if (!["ready", "failed", "verify_failed", "pending_review", "merge_conflict", "disconnected", "waiting_user"].includes(task.status)) {
      throw taskError("当前任务状态不可新建运行", 409);
    }
    if (baseRefOverride && !/^[0-9a-f]{40}$/i.test(String(baseRefOverride))) {
      throw taskError("链式基线参数无效（仅接受完整 40 位 commit 哈希）", 400);
    }
    const attempt = (task.runs?.length || 0) + 1;
    const crazy = selectedMode === "crazy";
    // Unlike task-local normal IDs, a sandbox ID must be unique in the repository.
    const runId = crazy ? "run_" + crypto.randomUUID() : `run_${String(attempt).padStart(2, "0")}`;
    const safeSlug = task.id.replace(/[^a-zA-Z0-9._-]/g, "-");
    const useGitWorktree = !!prepared || isGitRepository(proj.rootPath);
    if (crazy && !useGitWorktree) throw taskError("crazy 模式需要隔离 Git 工作区", 409);
    const prefix = useGitWorktree ? "td" : "creative";
    const runBranch = branch || (crazy ? "crazy/" + runId : `${prefix}/${safeSlug}-r${attempt}`);
    if (typeof runBranch !== "string" || (crazy
      ? !isCrazyBranch(runBranch, runId) || runBranch === proj.defaultBranch
      : runBranch.startsWith("crazy/"))) {
      throw taskError("运行模式与 crazy 沙箱分支不匹配", 409);
    }
    const runWtPath =
      worktreePath ||
      (useGitWorktree
        ? path.join(proj.rootPath, ".td-worktrees", `${safeSlug}-r${attempt}`)
        : path.join(proj.rootPath, ".projectshow", "sandboxes", `${safeSlug}-r${attempt}`));

    if (prepared && (prepared.branch !== runBranch || prepared.worktreePath !== runWtPath)) {
      throw taskError("预备工作区与本轮任务不匹配", 409);
    }
    const config = { branch: runBranch, worktreePath: runWtPath,
      baseRef: baseRefOverride || proj.defaultBranch || "HEAD",
      initialCheckpoint: { taskId: task.id, runId, seq: 1 } };
    const wt = useGitWorktree
      ? (prepared ? finishWorktree(config, prepared) : createWorktree(proj.rootPath, config))
      : createCreativeSandbox(proj.rootPath, {
          taskId: task.id,
          runId,
          branch: runBranch,
          sandboxPath: runWtPath,
        });
    if (!wt.ok) throw Object.assign(new Error(wt.error), { statusCode: 500 });

    if (prepared && !wt.checkpoint?.ok) throw taskError("初始检查点创建失败", 500);
    const sandboxMode = useGitWorktree ? "git_worktree" : "creative_sandbox";
    const cp = useGitWorktree
      ? wt.checkpoint
      : createCreativeCheckpoint(wt.worktreePath, { taskId: task.id, runId, seq: 1 });
    let procInfo = null;
    if (spawnCommand) {
      procInfo = cliRunner.spawnManaged({
        taskId: task.id,
        runId,
        command: spawnCommand,
        args: spawnArgs,
        cwd: wt.worktreePath,
        env: spawnEnv,
      });
    }

    const runClientId = assigneeMember ? assigneeMember.id : (clientId || task.assignee || "unassigned");

    const run = {
      id: runId,
      mode: selectedMode,
      attempt,
      clientId: runClientId,
      sandboxMode,
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      baseCommit: wt.baseCommit,
      pid: procInfo?.pid || null,
      logPath: procInfo?.logPath || null,
      checkpoints: cp.ok ? [cp.ref] : [],
      startedAt: new Date().toISOString(),
    };

    lockRunMode(run);
    task.assignee = runClientId;
    task.assigneeRef = memberSnapshot(assigneeMember) || task.assigneeRef || null;
    task.activeRunId = runId;
    task.runs.push(run);

    const tr = transitionTask(task.id, "running", { runId });
    taskSupervisor.start(task, run, assigneeMember?.name || runClientId, managed);
    monitorAttempt(task, run, run.baseCommit);
    const displayName = assigneeMember ? `@${assigneeMember.name}` : runClientId;
    const dispatchedMessage = appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      runId,
      role: "system",
      sender: "ProjectShow 派工编排",
      channel: "task_dispatch",
      text: `已为任务「${task.title}」创建隔离 worktree ${wt.branch} 并派遣给 ${displayName}（${runId}）。`,
    });
    persist({
      type: "task.dispatched",
      projectId: task.projectId,
      taskId: task.id,
      runId,
      clientId: runClientId,
    });
    onEvent?.("task.dispatched", { projectId: task.projectId, task: tr.task, run, message: dispatchedMessage });
    try {
      const snap = workspaceTelemetry.watchProject(task.projectId, { deferSample: managed });
      if (snap) onEvent?.("workspace.telemetry", snap);
    } catch {}
    return { task: tr.task, run, message: dispatchedMessage };
  }

  /** 把任务分配给指定 AI 执行者（仅绑定，不创建 worktree；幂等） */
  function assignTask(taskId, { memberId = "", assignedBy = "user" } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (task.status === "done" || task.status === "cancelled") {
      throw Object.assign(new Error(`任务「${task.title}」已${task.status === "done" ? "完成" : "取消"}，不可再分配执行者`), {
        statusCode: 409,
      });
    }
    const member = resolveMemberRef(memberId);
    if (!member) {
      throw Object.assign(new Error(`成员不存在: ${String(memberId || "").trim() || "（空）"}，请先在设置中配置并启用该 AI`), {
        statusCode: 404,
      });
    }
    assertMemberEnabled(member);
    if (!snapshotDepth && !task.runs?.length && ["draft", "ready"].includes(task.status) && member.kind !== "mcp") {
      const project = projects.get(task.projectId);
      if (project && workspaceAvailable(project)) checkouts.warm(project.rootPath, project.defaultBranch || "HEAD");
    }
    if (task.assignee === member.id) {
      return { ok: true, unchanged: true, task, assignee: memberSnapshot(member), member };
    }
    // A binding change is not a dispatch. Release the previous member’s
    // queue entry, keeping any new entry already reserved by prepareDispatch.
    if (guiSessionQueue.some(q => q.taskId === taskId && q.memberId !== member.id)) {
      guiSessionScheduler.cancelQueued(taskId);
    }
    task.assignee = member.id;
    task.assigneeRef = memberSnapshot(member);
    task.updatedAt = new Date().toISOString();
    const message = appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      role: "system",
      sender: "ProjectShow 派工编排",
      channel: "task_assign",
      text: `已将任务「${task.title}」分配给 @${member.name}（${member.tier}），仅完成绑定、尚未创建 worktree；可继续「分配并派工」或把任务拖到目标图标。`,
    });
    persist({
      type: "task.assigned",
      projectId: task.projectId,
      taskId: task.id,
      memberId: member.id,
      memberName: member.name,
      assignedBy,
    });
    onEvent?.("task.assigned", {
      projectId: task.projectId,
      taskId: task.id,
      task,
      member: memberSnapshot(member),
      message,
    });
    return { ok: true, unchanged: false, task, assignee: memberSnapshot(member), message };
  }

  /** 取消任务分配（存在进行中的 run 时拒绝，避免执行者悬空） */
  function unassignTask(taskId, { assignedBy = "user" } = {}) {
    if (inCheckout.has(taskId)) inCheckout.get(taskId).cancelled = true;
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (["running", "waiting_user", "disconnected"].includes(task.status)) {
      throw Object.assign(new Error("任务存在进行中的执行 run，请先收回/结束后再取消分配"), { statusCode: 409 });
    }
    try { guiSessionScheduler?.cancelQueued(taskId); } catch {}
    if (!task.assignee) return { ok: true, unchanged: true, task };
    const prevName = task.assigneeRef?.name || task.assignee;
    task.assignee = null;
    task.assigneeRef = null;
    task.updatedAt = new Date().toISOString();
    const message = appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      role: "system",
      sender: "ProjectShow 派工编排",
      channel: "task_unassign",
      text: `已取消任务「${task.title}」对 ${prevName} 的执行者分配。`,
    });
    persist({ type: "task.unassigned", projectId: task.projectId, taskId: task.id, prevName, assignedBy });
    onEvent?.("task.unassigned", { projectId: task.projectId, taskId: task.id, task, message });
    return { ok: true, unchanged: false, task };
  }

  /** 任务绑定摘要：执行者 + 历史 run + 按 taskId 关联的对话消息（供长按气泡复现绑定 AI） */
  function listTaskBinding(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const member = task.assignee ? resolveMemberRef(task.assignee) : null;
    const runs = (task.runs || []).map((r) => ({
      id: r.id,
      attempt: r.attempt,
      clientId: r.clientId,
      branch: r.branch,
      worktreePath: r.worktreePath,
      checkpoints: r.checkpoints || [],
      startedAt: r.startedAt,
      delivery: r.delivery || null,
      active: r.id === task.activeRunId,
    }));
    const messages = listMessages(task.projectId, task.id).slice(-40);
    return {
      task,
      assignee: member ? memberSnapshot(member) : (task.assigneeRef || null),
      assigneeAvailable: Boolean(member),
      runs,
      messages,
    };
  }

  /** MCP 认领 ready 任务：优先认领已指派给该 clientId 的任务，其次认领未分配的 ready 任务 */
  function claimTask({ clientId = "", projectId = "" } = {}) {
    const cleanClient = String(clientId || "").trim();
    if (!cleanClient) {
      throw Object.assign(new Error("认领任务失败：缺少 clientId"), { statusCode: 400 });
    }
    const cleanProjId = String(projectId || "").trim();
    if (cleanProjId && !projects.has(cleanProjId)) {
      throw Object.assign(new Error(`工程不存在: ${cleanProjId}`), { statusCode: 404 });
    }
    const member = resolveMemberRef(cleanClient);
    assertMemberEnabled(member);
    const readyTasks = [...tasks.values()].filter(
      (t) => t.status === "ready" && !t.supervision?.fuse && (!cleanProjId || t.projectId === cleanProjId)
    );
    const matchesClient = (t) =>
      Boolean(
        t.assignee &&
          (t.assignee === cleanClient ||
            (member && (t.assignee === member.id || t.assigneeRef?.id === member.id || t.assigneeRef?.name === member.name)))
      );
    const candidate = readyTasks.find(matchesClient) || readyTasks.find((t) => !t.assignee) || null;
    if (!candidate) {
      return { ok: false, claimed: false, reason: "暂无可认领的 ready 任务" };
    }
    const dispatched = dispatchWorktreeRun(candidate.id, { clientId: member ? member.id : cleanClient });
    const proj = projects.get(candidate.projectId) || null;
    persist({
      type: "task.claimed",
      projectId: candidate.projectId,
      taskId: candidate.id,
      runId: dispatched.run.id,
      clientId: dispatched.run.clientId,
    });
    return {
      ok: true,
      claimed: true,
      task: dispatched.task,
      run: dispatched.run,
      worktreePath: dispatched.run.worktreePath,
      branch: dispatched.run.branch,
      contract: dispatched.task.contract,
      project: proj
        ? { id: proj.id, name: proj.name, rootPath: proj.rootPath, defaultBranch: proj.defaultBranch }
        : null,
    };
  }

  /** MCP 获取任务上下文：返回脱敏后的契约、受控上下文文件内容与前置任务摘要 */
  function getTaskContext(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const proj = projects.get(task.projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${task.projectId}`), { statusCode: 404 });
    const activeRun =
      (task.runs || []).find((r) => r.id === task.activeRunId) ||
      (task.runs || [])[(task.runs || []).length - 1] ||
      null;
    const baseDir =
      activeRun?.worktreePath && fs.existsSync(activeRun.worktreePath) ? activeRun.worktreePath : proj.rootPath;
    const contextFiles = (task.contract?.contextFiles || []).map((relPath) => {
      try {
        const file = readProjectFile(baseDir, relPath);
        return {
          relPath: file.relPath,
          ok: true,
          truncated: Boolean(file.truncated),
          size: file.size,
          content: scrubSecrets(String(file.content || "")),
        };
      } catch (err) {
        return {
          relPath: String(relPath || ""),
          ok: false,
          error: scrubSecrets(err?.message || String(err)),
        };
      }
    });
    const predecessors = (task.dependsOn || [])
      .map((depId) => tasks.get(depId))
      .filter(Boolean)
      .map((dep) => ({
        id: dep.id,
        title: dep.title,
        status: dep.status,
        summary: scrubSecrets(String(dep.evidence?.summary || dep.contract?.goal || "")),
        changedFiles: Array.isArray(dep.evidence?.changedFiles) ? dep.evidence.changedFiles : [],
      }));
    return {
      ok: true,
      taskId: task.id,
      title: task.title,
      status: task.status,
      project: { id: proj.id, name: proj.name, rootPath: proj.rootPath, defaultBranch: proj.defaultBranch },
      worktreePath: activeRun?.worktreePath || null,
      branch: activeRun?.branch || null,
      contract: {
        ...task.contract,
        goal: scrubSecrets(String(task.contract?.goal || "")),
      },
      contextFiles,
      predecessors,
      approvalPolicy: getApprovalPolicy(),
      directTrustSelfMerge: getApprovalPolicy() === "direct_trust",
      workspaceToolEndpoint: "/api/workspace/tools",
      workspaceTools: workspaceToolRegistry.list(),
    };
  }


  /** 构造派工提示词：把任务契约、隔离工作区、返工意见与验收命令一并交给目标 AI */
  function buildTaskDispatchPrompt(task, project, run) {
    const allowed = (task.contract?.allowedPaths || []).join(", ") || "（未限制，但仍严禁越出工作区）";
    const verify = (task.contract?.verifyCommands || []).join(" && ") || "npm test";
    const isDirectTrust = getApprovalPolicy() === "direct_trust";
    const rework = task.lastRework && (!run || !task.lastRework.runId || task.lastRework.runId === run.id)
      ? task.lastRework
      : null;
    const reworkLines = rework
      ? [
          `【打回返工意见（第 ${rework.round || 1} 轮）】`,
          rework.tags?.length ? `返工问题标签：${rework.tags.join("、")}` : "",
          rework.reason ? `修改要点：${rework.reason}` : "",
          "请在保留当前隔离工作区历史改动的基础上定向修正，并重新执行验收命令。",
        ].filter(Boolean)
      : [];
    const completionDirective = (task.kind || "code") === "code" && run
      ? (isDirectTrust
          ? `【审批模式：直接信任（持续生效）】完成修改后，请先在本轮隔离工作区自行执行验收测试（${verify}），确认全部通过后在隔离分支用 git commit 提交任务范围内的代码（禁止提交无关/越界文件、禁止空提交、禁止推送远端）。提交后可直接调用 MCP 工具 td_direct_trust_complete（或等待 ProjectShow 自动复验），通过验证后将自动合并至主分支并标注任务为完成；若测试失败、命中密钥或存在冲突，将自动拦截并转入审批中心处理。`
          : "完成修改并验证后，在本轮隔离分支用 git commit 提交任务范围内的代码，汇报提交哈希与测试结果。不要推送、合并、提交无关文件或创建空提交。")
      : "";
    return [
      `【ProjectShow 派工】任务「${task.title}」（${task.id}）`,
      `目标：${task.contract?.goal || task.title}`,
      project ? `工程根目录：${project.rootPath}` : "",
      run ? `隔离工作区：${run.worktreePath}（分支 ${run.branch}）` : "",
      `允许改动范围：${allowed}`,
      `验收命令：${verify}`,
      `受限工作区工具：${WORKSPACE_TOOL_NAMES.join("、")}（schema 见任务上下文 workspaceTools）`,
      ...reworkLines,
      completionDirective,
      "要求：严格在工作区内实现任务，完成后简要汇报改动文件、执行过的验证命令与结果；禁止修改工作区外任何文件。",
    ].filter(Boolean).join("\n");
  }

  // A GUI window is shared across conversations. Only a final report tied to
  // this send and corroborated by this attempt's worktree may finish code work.
  function guiCodeReceipt(task, run, prompt) {
    const marker = "PS-DONE-" + crypto.randomUUID();
    const instruction = "仅在完成本轮代码修改、验证和 Git 提交后，在成果报告末尾另起一行原样输出 " + marker +
      " 。排队、计划、进度、提问或未执行时不要输出此标记。";
    const fullPrompt = prompt + "\n" + instruction;
    const start = getHeadCommit(run.worktreePath);
    return {
      prompt: fullPrompt,
      accept(text) {
        if (task.activeRunId !== run.id || !task.runs.includes(run)) return "";
        const lines = String(text || "").trim().split(/\r?\n/);
        if (lines.pop()?.trim() !== marker) return "";
        const report = evaluateGuiReplyCompletion(lines.join("\n"), { prompt: fullPrompt });
        if (!report.isTaskCompleted || report.cleanedText.includes(marker)) return "";
        try {
          if (!inspectTaskCommit(projects.get(task.projectId)?.rootPath, { ...run, commitBase: start }, task.contract).ready) return "";
        } catch { return ""; }
        return report.cleanedText;
      },
    };
  }

  const activeTaskDeliveries = new Map(); // taskId -> { controller, runId, stopped, reason }

  const submitWorktree = createWorktreeSubmit({
    getTask: id => tasks.get(id), getProject: id => projects.get(id),
    getVerificationOptions: task => verificationOptionsForTask(task),
    busy: id => activeTaskDeliveries.has(id), audit: persist,
  });

  const commitMonitor = createCommitMonitor({
    ...commitPolling,
    current: taskSupervisor.isCurrent,
    rootFor: task => projects.get(task.projectId)?.rootPath,
    executorBusy(task) {
      const delivery = activeTaskDeliveries.get(task.id);
      return !!delivery && !(delivery.gui && delivery.sent);
    },
    onUpdate(task) {
      if (task.supervision?.git?.state === "blocked" && dispatchPipeline.active(task.id)) {
        blockPipelineScope(task);
      }
      persist();
      onEvent?.("task.updated", { task });
    },
    onChanged(task, run) {
      directTrustBlockedHead.delete(task.id);
      transitionTask(task.id, "running", { runId: run.id });
      task.evidence = null;
      task.supervision.phase = "awaiting_commit";
      persist({ type: "task.commit_changed", taskId: task.id, runId: run.id });
    },
    onReady(task, run, scope) {
      // End only the local GUI read, never the worker or its Git process.
      const delivery = activeTaskDeliveries.get(task.id);
      if (delivery?.gui) {
        delivery.stopped = true;
        delivery.controller.abort();
        activeTaskDeliveries.delete(task.id);
      }
      const { attemptId, memberName } = task.supervision;
      const summary = "已核验隔离分支提交 " + scope.headCommit.slice(0, 10) + "，共 " +
        scope.changedFiles.length + " 个文件，工作区干净。";
      task.evidence = { ...scope, attemptId, runId: run.id, commitVerified: true, summary,
        verifiedAt: new Date().toISOString() };
      run.delivery = { ...run.delivery, attemptId, channel: run.delivery?.channel || (delivery?.gui ? "gui_bridge" : "git"),
        awaitingCommit: false, headCommit: scope.headCommit, reconciled: true, finishedAt: new Date().toISOString() };
      // A commit alone is a handoff for human review, never a synthetic reply.
      taskSupervisor.feedback(task, summary, memberName);
      const event = { taskId: task.id, projectId: task.projectId, runId: run.id, attemptId,
        headCommit: scope.headCommit, status: task.status };
      const message = appendChatMessage({ ...event, role: "system", sender: "ProjectShow", channel: "git", text: summary });
      persist({ type: "task.commit_verified", ...event });
      onEvent?.("task.delivery", { ...event, message, ok: true });
    },
  });

  function monitorAttempt(task, run, start = getHeadCommit(run.worktreePath)) {
    if ((task.kind || "code") !== "code") return;
    run.commitBase = start;
    task.evidence = null;
    delete task.recovered;
    commitMonitor.watch(task, run);
  }

  function guardReviewedCommit(task) {
    if (!task?.evidence?.commitVerified) return;
    const run = task.runs.find(r => r.id === task.activeRunId);
    let result;
    try { result = run && inspectTaskCommit(projects.get(task.projectId)?.rootPath, run, task.contract); }
    catch { throw taskError("送审后的分支或工作区已变化，请等待重新核验", 409); }
    if (!result?.ready || run.id !== task.evidence.runId || result.scope.headCommit !== task.evidence.headCommit ||
        task.evidence.attemptId !== task.supervision?.attemptId) {
      throw taskError("送审后的提交或工作区已变化，请等待重新核验", 409);
    }
  }

  function verificationOptionsForTask(task, { forceFull = false } = {}) {
    if (!task) return { requireFull: true, reason: "missing_task" };
    if (forceFull) return { requireFull: true, reason: "manual_full" };
    if (task.contract?.verificationPolicy === "always_full") {
      return { requireFull: true, reason: "contract_always_full" };
    }
    const projectTasks = [...tasks.values()].filter(item =>
      item.projectId === task.projectId && item.status !== "cancelled");
    if (projectTasks.some(item => item.parentId === task.id)) {
      return { requireFull: true, reason: "phase_node", phaseId: task.id };
    }
    const parent = task.parentId ? tasks.get(task.parentId) : null;
    if (parent && parent.projectId === task.projectId && parent.status !== "cancelled") {
      const siblings = projectTasks.filter(item => item.parentId === parent.id);
      if (siblings.length && siblings.every(item => item.id === task.id || item.status === "done")) {
        return { requireFull: true, reason: "phase_gate", phaseId: parent.id, phaseTitle: parent.title || parent.id };
      }
    }
    return { requireFull: false, reason: "leaf_targeted" };
  }

  /** 真正把任务推送给目标 AI：L3 CLI 在隔离 worktree 内执行、L1 GUI 无切窗推送、L4 API 直连 */
  async function maybeBuildChannelRecovery({ projectId, task = null, member = null, result = null, prompt = "" } = {}) {
    if (!result || (result.ok && !result.needsAccessibility && result.delivery !== "needs_accessibility")) return null;
    const faultCategory = classifyChannelFault(result);
    if (!faultCategory) return null;
    try {
      return await secretary.proposeChannelRecovery({
        faultCategory,
        error: result.error || (result.needsAccessibility ? "需要系统辅助功能授权" : ""),
        failedMember: member,
        projectId: projectId || task?.projectId || null,
        taskId: task?.id || null,
        task,
        originalPrompt: prompt,
      });
    } catch {
      return null;
    }
  }

  /** T6: 跨端异构交接压缩节点（GUI/CLI/API 跨通道切换时通过 1.7B 压缩生成 v2.handoff_digest） */
  async function handoffTaskToMember(
    taskId,
    { targetMemberRef = "", rawUpstream = "", extraConstraints = [], thinkingLevel = "", dispatch = false } = {}
  ) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const targetMember = resolveMemberRef(targetMemberRef);
    if (!targetMember) throw Object.assign(new Error(`目标成员不存在: ${targetMemberRef || "空"}`), { statusCode: 404 });
    assertMemberEnabled(targetMember);
    if (targetMember.kind === "mcp") {
      throw Object.assign(new Error("L2 MCP 工具通道不支持作为跨端接力执行目标"), { statusCode: 400 });
    }
    const project = projects.get(task.projectId) || null;
    const lastRun = (task.runs || [])[task.runs.length - 1] || null;
    const prevMember = task.assigneeRef?.id ? memberRegistry.get(task.assigneeRef.id) : null;
    const sourceChannel = prevMember?.kind || task.assigneeRef?.kind || (lastRun?.delivery?.channel?.startsWith("gui") ? "gui" : lastRun?.delivery?.channel?.startsWith("api") ? "api" : "cli");
    const targetChannel = targetMember.kind;
    const upstreamText = rawUpstream || task.lastSummary || task.contract?.goal || task.title;
    const constraints = [
      ...(task.contract?.allowedPaths?.length ? [`仅允许改动路径：${task.contract.allowedPaths.join(", ")}`] : []),
      ...(task.contract?.forbiddenPaths?.length ? [`严禁改动路径：${task.contract.forbiddenPaths.join(", ")}`] : []),
      ...(Array.isArray(extraConstraints) ? extraConstraints : []),
    ];

    const compressed = await secretary.compressCrossChannelHandoff({
      sourceChannel,
      targetChannel,
      rawUpstream: upstreamText,
      goal: task.contract?.goal || task.title,
      constraints,
      files: task.evidence?.changedFiles || [],
      verifyCommands: task.contract?.verifyCommands || [],
      project,
      task,
    });

    task.lastHandoff = {
      ...compressed.digest,
      traceRef: compressed.traceRef,
      engine: compressed.engine,
      targetMemberId: targetMember.id,
      createdAt: new Date().toISOString(),
    };
    task.updatedAt = task.lastHandoff.createdAt;
    persist({
      type: "task.handoff_compressed",
      projectId: task.projectId,
      taskId: task.id,
      sourceChannel: compressed.digest.sourceChannel,
      targetChannel: compressed.digest.targetChannel,
      targetMemberId: targetMember.id,
      engine: compressed.engine,
    });
    onEvent?.("task.handoff_compressed", {
      projectId: task.projectId,
      taskId: task.id,
      targetMemberId: targetMember.id,
      engine: compressed.engine,
      handoffDigest: compressed.digest,
    });

    const dispatched = dispatch
      ? dispatchTaskToMember(task.id, { memberId: targetMember.id, thinkingLevel: thinkingLevel || undefined })
      : null;

    return {
      ok: true,
      task,
      sourceChannel: compressed.digest.sourceChannel,
      targetChannel: compressed.digest.targetChannel,
      engine: compressed.engine,
      handoffDigest: compressed.digest,
      promptBlock: compressed.promptBlock,
      dispatched,
    };
  }

  async function deliverTaskToMember(task, member, run, { mode = "develop", attemptId } = {}) {
    assertMemberEnabled(memberRegistry.get(member?.id) || member);
    const started = Date.now();
    const basePrompt = buildTaskDispatchPrompt(task, projects.get(task.projectId), run);
    const handoffBlock = task.lastHandoff?.targetMemberId === member.id && task.lastHandoff.targetChannel === member.kind && !basePrompt.includes("【跨端接力压缩摘要")
      ? formatHandoffPromptBlock(task.lastHandoff)
      : "";
    const handoffRef = handoffBlock && task.lastHandoff.traceRef;
    const prompt = handoffBlock ? `${handoffBlock}\n\n${basePrompt}` : basePrompt;
    const prevDelivery = activeTaskDeliveries.get(task.id);
    if (prevDelivery) {
      prevDelivery.stopped = true;
      try { prevDelivery.controller.abort("superseded"); } catch {}
    }
    const controller = new AbortController();
    const deliveryCtx = { controller, runId: run.id, stopped: false, reason: "", memberId: member.id };
    activeTaskDeliveries.set(task.id, deliveryCtx);

    let receipt;
    async function pushGui() {
      deliveryCtx.gui = true;
      const startedAt = performance.now();
      const isCurrent = () => !deliveryCtx.stopped && !run.stoppedAt && task.activeRunId === run.id &&
        taskSupervisor.isCurrent(task, attemptId) && task.supervision.phase !== "returned" &&
        ["running", "waiting_user", "disconnected"].includes(task.status);
      for (const [k, w] of activeGuiWatchers) {
        if (k.startsWith(`task:${task.id}:`)) { try { w.abort(); } catch {} activeGuiWatchers.delete(k); }
      }
      if ((task.kind || "code") === "code") receipt = guiCodeReceipt(task, run, prompt);
      const guiPrompt = receipt?.prompt || prompt;
      const liveMember = memberRegistry.get(member.id) || member;
      const supportsMultiWindow = liveMember.supportsMultiWindowConcurrent === true;
      const useSessionWindow = guiMultiWindow && member.kind === "gui" &&
        (sendGuiTask === pushToGuiClient || Boolean(sendGuiSessionTask));
      let sessionAnchor = "";
      let usedWindowMode = "";
      let bound = false;
      let sent;
      if (useSessionWindow) {
        const prevGuiSession = run.delivery?.guiSession || task.supervision?.guiSession || null;
        let windowMode = !supportsMultiWindow ? "primary" : (prevGuiSession?.anchorText ? "anchor" : "new");
        sessionAnchor = windowMode === "anchor" && prevGuiSession?.anchorText
          ? prevGuiSession.anchorText
          : `PS-RUN:${task.id}:${run.id}:${String(attemptId || crypto.randomUUID()).replace(/-/g, "").slice(0, 12)}`;
        usedWindowMode = windowMode;
        const doSend = (mode, anchor) => (sendGuiSessionTask || pushToGuiSessionWindow)(member, {
          prompt: `[${anchor}]\n\n${guiPrompt}`,
          autoSend: true, windowMode: mode, sessionAnchor: anchor,
          dryRun: dryRunLaunch, timeoutMs: 90_000, signal: controller.signal,
        });
        sent = await doSend(windowMode, sessionAnchor);
        if (!sent.ok && windowMode === "anchor" && sent.errorCode === "window_not_found" && supportsMultiWindow && !deliveryCtx.stopped) {
          windowMode = "new";
          sessionAnchor = `PS-RUN:${task.id}:${run.id}:${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
          usedWindowMode = windowMode;
          sent = await doSend(windowMode, sessionAnchor);
        }
        if (sent.ok && isCurrent()) {
          const guiSession = {
            bundleId: sent.bundleId || "", pid: sent.pid || null, appName: sent.appName || member.name,
            bindingKind: "anchor_text", anchorText: sessionAnchor,
            windowTitleAtBind: sent.windowTitle || "", windowMode: sent.windowMode || usedWindowMode,
            boundAt: new Date().toISOString(), lastVerifiedAt: new Date().toISOString(),
          };
          run.delivery = { ...(run.delivery || {}), guiSession };
          if (task.supervision) task.supervision.guiSession = guiSession;
          bound = true;
        }
      } else {
        sent = await sendGuiTask(member, {
          prompt: guiPrompt, autoSend: true, waitForReply: true, dryRun: dryRunLaunch,
          timeoutMs: 90_000, signal: controller.signal,
        });
      }
      // Bind the window and publish its phase together before waiting for a reply.
      // Immediate replies and paste-only exits must also retain the binding.
      try {
        if (!sent.ok || sent.delivery === "ax_pasted_only" || deliveryCtx.stopped ||
            (attemptId && !taskSupervisor.isCurrent(task, attemptId))) return sent;
        if (!awaitingGuiReply(sent.delivery) && !sent.suppressed && sent.completionCheck?.isTaskCompleted !== false) {
          if (!receipt) return sent;
          const report = receipt.accept(sent.reply);
          if (report) return { ...sent, reply: report };
        }
        deliveryCtx.sent = true;
        taskSupervisor.finish(task, { ok: true, delivery: "ax_pending_completion" }, member.name, attemptId);
      } finally {
        if (bound || deliveryCtx.sent) persist();
      }
      const sample = createGuiActivityProbe({ root: projects.get(task.projectId)?.rootPath, task, run, isCurrent });
      let reply;
      try {
        reply = await watchGuiResult(member, guiPrompt, controller.signal, {
          startedAt, sample, isCurrent, receipt, watcherKey: `task:${task.id}:${attemptId || run.id}`,
          ...(useSessionWindow && sessionAnchor ? { sessionAnchor, allowPrimaryFallback: usedWindowMode === "primary" } : {}),
        });
      } catch (err) {
        if (err.name !== "AbortError" && isCurrent()) throw err;
        deliveryCtx.stopped = true;
        return { ok: false, stopped: true };
      }
      if (!isCurrent()) {
        deliveryCtx.stopped = true;
        return { ok: false, stopped: true };
      }
      if (!reply) return { ok: false, timedOut: true, error: "等待 GUI 完整回复超时" };
      return { ok: true, reply: reply.text, delivery: "ax_replied" };
    }

    let result = { ok: false, error: "未支持的执行通道" };
    let channel = member.kind;
    let memberKind = member.kind;
    try {
      if (member.kind === "api") {
        channel = "api";
        result = await sendApiChat(member, secretVault.getKey(member.id), {
          messages: [{ role: "user", content: prompt }],
          maxTokens: 1500,
          timeoutMs: 120_000,
          signal: controller.signal,
        });
        if (result.ok && result.usage) {
          const projObj = projects.get(task.projectId);
          tokenLedger.recordUsage({
            requestId: result.requestId,
            workspaceId: projObj?.workspaceId || "",
            workspaceName: projObj?.workspaceName || "",
            projectId: task.projectId,
            projectName: projObj?.name || task.projectId,
            cwd: run.worktreePath || projObj?.rootPath || process.cwd(),
            worktreePath: run.worktreePath || "",
            taskId: task.id,
            runId: run.id,
            channel: "api",
            client: member.name,
            memberId: member.id,
            memberName: member.name,
            isSecretary: false,
            provider: result.provider,
            model: result.model || member.model,
            thinkingLevel: result.thinkingLevel || member.thinkingLevel,
            phase: "dispatch",
            usage: result.usage,
            latencyMs: result.latencyMs,
          });
        }
      } else if (member.kind === "cli") {
        result = await sendCliChat(member, {
          prompt,
          mode: "develop",
          cwd: run.worktreePath,
          timeoutMs: 180_000,
          signal: controller.signal,
        });
        channel = `cli:${result.adapter || "cli"}`;
        const authErr = !deliveryCtx.stopped && !result.ok && /MISSING_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED|Authentication required/i.test(result.error || "");
        if (authErr && member.launchTarget) {
          result = await pushGui();
          channel = "gui_bridge";
          memberKind = "gui";
        }
      } else if (member.kind === "gui") {
        result = await pushGui();
        channel = "gui_bridge";
      } else {
        result = { ok: false, error: "L2 MCP 工具通道不支持直接执行任务派工" };
      }
    } catch (err) {
      result = { ok: false, error: err?.message || String(err) };
    } finally {
      if (activeTaskDeliveries.get(task.id) === deliveryCtx) {
        activeTaskDeliveries.delete(task.id);
      }
    }

    if (deliveryCtx.stopped || controller.signal.aborted || (attemptId && !taskSupervisor.isCurrent(task, attemptId))) {
      return { ok: false, stopped: true, channel, latencyMs: Date.now() - started };
    }

    const latencyMs = result.latencyMs || (Date.now() - started);
    // A transport deadline is not an execution deadline. Stop reading the
    // GUI, leave the worker running, and let the independent Git watch finish.
    if (channel === "gui_bridge" && result.timedOut && task.supervision?.git) {
      if (run.stoppedAt || !task.runs.includes(run) || task.status !== "running") return { ok: false, stale: true };
      run.delivery = { ...(run.delivery || {}), attemptId, channel, timedOut: true, latencyMs, awaitingCommit: true };
      task.supervision.phase = "awaiting_commit";
      const event = { taskId: task.id, projectId: task.projectId, runId: run.id, attemptId, channel,
        timedOut: true, awaitingCommit: true, status: task.status };
      const message = appendChatMessage({ ...event, role: "system", sender: "ProjectShow",
        text: "GUI 回传等待已结束，任务仍在执行。继续检查隔离分支，收到本轮有效提交后再送审。" });
      persist({ type: "task.gui_timeout", ...event });
      onEvent?.("task.delivery", { ...event, message });
      onEvent?.("task.updated", { task });
      return event;
    }
    const replyText = result.ok ? String(result.reply || "").trim() : "";
    if (result.ok && !replyText && !awaitingGuiReply(result.delivery)) {
      result = { ...result, ok: false, error: "成员未返回成果正文" };
    }
    const recoveryInfo = channel === "gui_bridge" && result.timedOut
      ? secretary.createChannelRecoverySync({ projectId: task.projectId, taskId: task.id, task,
          failedMember: member, faultCategory: "timeout", error: result.error, originalPrompt: prompt })
      : await maybeBuildChannelRecovery({
      projectId: task.projectId,
      task,
      member,
      result,
      prompt,
    });
    // Channel recovery is asynchronous. A retry or stop may have won the race.
    if (deliveryCtx.stopped || run.stoppedAt || !taskSupervisor.isCurrent(task, attemptId)) {
      return { ok: false, stale: true };
    }
    run.delivery = {
      ...(run.delivery || {}),
      attemptId,
      channel,
      ok: Boolean(result.ok),
      latencyMs,
      finishedAt: new Date().toISOString(),
      error: result.ok ? null : scrubSecrets(String(result.error || "")).slice(0, 300),
      errorCode: result.errorCode || null,
      ...(!result.ok && result.readyPrompt ? { readyPrompt: result.readyPrompt } : {}),
      ...(recoveryInfo ? { channelRecovery: recoveryInfo.recovery, recoveryTurnId: recoveryInfo.turnId } : {}),
    };
    const message = appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      role: "assistant",
      sender: `@${member.name} · ${channel}`,
      memberId: member.id,
      memberKind,
      channel,
      mode,
      ok: Boolean(result.ok),
      latencyMs,
      delivery: result.delivery || null,
      text: result.ok ? replyText : `派工执行失败：${result.error || "未知错误"}`,
      ...(recoveryInfo
        ? {
            secretaryCard: {
              cardType: "channel_recovery_card",
              turnId: recoveryInfo.turnId,
              recovery: recoveryInfo.recovery,
            },
          }
        : {}),
    });
    secretary.trace.feedbackFor(handoffRef, result.ok ? "delivered" : "failed", "handoff_delivery");
    if (result.ok && task.supervision?.git) {
      run.delivery.awaitingCommit = true;
      if (replyText) run.delivery.reportHead = getHeadCommit(run.worktreePath);
    }
    const completion = taskSupervisor.finish(task, result, member.name, attemptId);
    persist({
      type: "task.delivered",
      attemptId,
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      channel,
      ok: Boolean(result.ok),
      status: task.status,
      latencyMs,
      ...(recoveryInfo ? { faultCategory: recoveryInfo.recovery.faultCategory } : {}),
    });
    onEvent?.("task.delivery", {
      attemptId,
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      channel,
      ok: Boolean(result.ok),
      status: task.status,
      message,
      ...(recoveryInfo ? { channelRecovery: recoveryInfo.recovery, recoveryTurnId: recoveryInfo.turnId } : {}),
      completion,
    });
    return { ok: Boolean(result.ok), channel, latencyMs, reply: replyText, error: result.ok ? null : String(result.error || ""), completion };
  }

  /** 分配并真正派工：绑定执行者 → 确保隔离 worktree → 异步推送任务给 AI（HTTP 立即返回，结果走 SSE） */
  function prepareDispatch(taskId, options) {
    if (inCheckout.has(taskId) && !Object.hasOwn(options, preparedTree)) throw taskError("任务正在准备工作区", 409);
    return withSnapshotBatch(() => prepareDispatchSync(taskId, options), true);
  }

  function withSnapshotBatch(work, beforeDelivery = false) {
    snapshotDepth++;
    try {
      return work();
    } finally {
      snapshotDepth--;
      // Nested dispatches must flush before control reaches any executor.
      if (snapshotPending && (beforeDelivery || !snapshotDepth)) saveSnapshot();
    }
  }

  function prepareDispatchSync(taskId, options = {}) {
    const { memberId = "", thinkingLevel, mode, runMode } = options;
    const isBatchDispatch = options[subtreeBatchToken] === true;
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (task.status === "done" || task.status === "cancelled") {
      throw Object.assign(new Error(`任务「${task.title}」已${task.status === "done" ? "完成" : "取消"}，不可再派工`), { statusCode: 409 });
    }
    let member = resolveMemberRef(memberId || task.assignee);
    if (!member) {
      throw Object.assign(new Error(`成员不存在: ${String(memberId || task.assignee || "").trim() || "（空）"}`), { statusCode: 404 });
    }
    assertMemberEnabled(member);
    if (member.kind === "api" && thinkingLevel !== undefined) {
      const levels = ["none", "low", "medium", "high"];
      if (!levels.includes(thinkingLevel) || levels.indexOf(thinkingLevel) > levels.indexOf(member.thinkingLevel || "none")) {
        throw taskError("所选思考档位不可用", 409);
      }
      member = { ...member, thinkingLevel };
    }
    if (member.kind === "mcp") {
      throw Object.assign(new Error(`@${member.name} 为 L2 MCP 工具通道，不支持执行任务，请选择 L3 CLI / L1 GUI / L4 API 成员`), { statusCode: 400 });
    }
    const project = projects.get(task.projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${task.projectId}`), { statusCode: 404 });

    if (task.status === "blocked") throw Object.assign(new Error("任务仍被依赖阻塞，暂不可派工"), { statusCode: 409 });
    if (isBatchDispatch && guiSessionQueue.some(q => q.taskId === taskId)) {
      throw taskError(`「${task.title}」正在等待窗口，请先移出队列`, 409);
    }
    if (member.kind === "gui") {
      const fromQueue = options[guiQueueToken] === true;
      if (!fromQueue && task.status !== "running") {
        // Only ready tasks and confirmed drafts can survive queue recovery.
        // A batch already owns its waiting tasks and retries on its own.
        if (isBatchDispatch || !["draft", "ready"].includes(task.status) || subtreeRunner?.findBatchForTask(taskId)) {
          const cap = guiSessionScheduler.checkCapacity(taskId, member.id);
          if (!cap.ok) throw taskError(cap.message, 409);
        } else {
          // Transition before enqueue: the ready transition also drains and
          // prunes the queue, and an unbound draft would be dropped there.
          if (task.status === "draft") transitionTask(taskId, "ready");
          const cap = guiSessionScheduler.checkCapacityOrEnqueue(taskId, member.id);
          if (cap.rejectCode) {
            throw Object.assign(taskError(cap.message, 409), {
              code: cap.rejectCode,
              details: { code: cap.rejectCode, active: cap.active, limit: cap.limit },
            });
          }
          if (cap.queued && cap.unchanged) {
            return { member, accepted: {
              ok: true, queued: true, unchanged: true, task, member: memberSnapshot(member),
              position: cap.position, queueLength: cap.queueLength,
            } };
          }
          if (cap.queued) {
            assignTask(taskId, { memberId: member.id, assignedBy: "user" });
            const queueMessage = appendChatMessage({
              projectId: task.projectId, taskId: task.id, role: "system", sender: "ProjectShow 会话队列",
              channel: "gui_session_queue",
              text: `${cap.fullMessage || cap.message}。${cap.note ? `${cap.note}。` : ""}已绑定 @${member.name} 并保持 ready，空闲槽位释放后自动派发（尚未创建 worktree）。`,
            });
            persist({ type: "task.gui_session_queued", projectId: task.projectId, taskId, memberId: member.id, position: cap.position });
            onEvent?.("task.updated", { task });
            return { member, accepted: { ok: true, queued: true, task, member: memberSnapshot(member), position: cap.position, queueLength: cap.queueLength, message: queueMessage } };
          }
        }
      }
      guiSessionScheduler.cancelQueued(taskId);
    }
    let run = currentRun(task) || task.runs?.at(-1);
    const selectedMode = dispatchMode(task, { mode, runMode }, run);
    const runUsable = !isBatchDispatch && (run?.mode ?? "normal") === selectedMode && run?.worktreePath && fs.existsSync(run.worktreePath);
    if (!runUsable && task.status === "running" && !isBatchDispatch) throw taskError("当前运行工作区不可用，请先停止任务", 409);
    if (selectedMode === "crazy" && !isGitRepository(project.rootPath)) {
      throw taskError("crazy 模式需要隔离 Git 工作区", 409);
    }
    assignTask(taskId, { memberId: member.id, assignedBy: "user" });

    if (!runUsable) {
      if (task.status === "draft") transitionTask(taskId, "ready");
      run = dispatchWorktreeRun(taskId, {
        clientId: member.id, runMode: selectedMode,
        baseRefOverride: isBatchDispatch ? options.baseRefOverride : undefined,
      }, true, options[preparedTree]).run;
    } else {
      task.activeRunId = run.id;
      if (task.status !== "running") transitionTask(taskId, "running", { runId: run.id });
      run.clientId = member.id;
      run.delivery = null;
      taskSupervisor.start(task, run, member.name, true);
      monitorAttempt(task, run);
      workspaceTelemetry.watchProject(task.projectId, { deferSample: true });
    }

    const startMessage = appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      role: "system",
      sender: "ProjectShow 智能助手",
      channel: "task_dispatch_deliver",
      text: `已把任务「${task.title}」推送给 @${member.name}（${member.tier}），AI 正在隔离工作区 ${run.branch} 内执行，完成后自动回传成果。`,
    });
    const attemptId = task.supervision.attemptId;
    persist({ type: "task.delivery_started", projectId: task.projectId, taskId: task.id, runId: run.id, attemptId, memberId: member.id, channel: member.kind });
    onEvent?.("task.delivery_started", { attemptId, projectId: task.projectId, taskId: task.id, run, member: memberSnapshot(member), message: startMessage });

    return { member, accepted: { ok: true, accepted: true, task, member: memberSnapshot(member), run, message: startMessage } };
  }

  /** 内部辅助：中断某任务正在进行中的派工请求与托管子进程（绝不删除任何工作区代码文件） */
  function abortActiveTaskExecution(task, reason = "user_stopped") {
    let abortedInflight = false;
    let killedProcess = false;
    const inflight = activeTaskDeliveries.get(task.id);
    if (inflight) {
      inflight.stopped = true;
      inflight.reason = reason;
      try { inflight.controller.abort(reason); } catch {}
      activeTaskDeliveries.delete(task.id);
      abortedInflight = true;
    }
    for (const [k, w] of activeGuiWatchers) {
      if (k.startsWith(`task:${task.id}:`)) {
        try { w.abort(); } catch {}
        activeGuiWatchers.delete(k);
        abortedInflight = true;
      }
    }
    const activeRun =
      (task.runs || []).find((r) => r.id === task.activeRunId) ||
      (task.runs || [])[(task.runs || []).length - 1] ||
      null;
    if (activeRun) {
      // Automatic stops may target an attached child, never a recycled PID from disk.
      const stoppedProc = cliRunner.stopManaged(task.id, activeRun.id, reason === "thrashing_fuse" ? null : activeRun.pid);
      if (stoppedProc?.killed) killedProcess = true;
      activeRun.stoppedAt = new Date().toISOString();
      activeRun.stopReason = reason;
    }
    return { abortedInflight, killedProcess, activeRun };
  }

  /** 停止中栏运行中的任务：中止在途 API/CLI 执行并回到 ready 态（保留绑定执行者与工作区文件，便于重派或查看） */
  function stopTask(taskId, { reason = "user_stopped", fuse = null } = {}) {
    if (inCheckout.has(taskId)) inCheckout.get(taskId).cancelled = true;
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (task.status === "done" || task.status === "cancelled") {
      throw Object.assign(new Error(`任务「${task.title}」已${task.status === "done" ? "完成" : "取消"}，无需停止`), { statusCode: 409 });
    }
    try { guiSessionScheduler?.cancelQueued(taskId); } catch {}
    const prevStatus = task.status;
    const { abortedInflight, killedProcess, activeRun } = abortActiveTaskExecution(task, reason);
    let fuseRecovery = null;
    if (fuse) {
      fuse.controlled = killedProcess || (abortedInflight && task.assigneeRef?.kind !== "gui");
      const failedMember =
        (task.assigneeRef?.id ? memberRegistry.get(task.assigneeRef.id) : null) ||
        task.assigneeRef ||
        (task.assignee ? resolveMemberRef(task.assignee) : null);
      fuseRecovery = secretary.createChannelRecoverySync({
        faultCategory: "thrashing_fuse",
        error: fuse.recoveryContext?.error || `文件 ${fuse.file || "工作区"} 连续回退 ${fuse.returns || 3} 次`,
        failedMember,
        projectId: task.projectId,
        taskId: task.id,
        task,
        fuse,
      });
      fuse.channelRecovery = fuseRecovery.recovery;
      fuse.recoveryTurnId = fuseRecovery.turnId;
      task.supervision.fuse = fuse;
    }
    const transitioned = ["running", "waiting_user", "disconnected"].includes(task.status);
    if (transitioned) transitionTask(task.id, "ready", { runId: activeRun?.id });
    else task.updatedAt = new Date().toISOString();
    const message = appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      runId: activeRun?.id || null,
      role: "system",
      sender: "ProjectShow 工作台控制",
      channel: "task_stopped",
      text: fuse
        ? `已自动熔断「${task.title}」 · ${fuse.file} 连续回退 ${fuse.returns} 次，本轮窗口内消耗 ${fuse.tokens} Token。已保留工作区，请核对后手动重派。`
        : `已停止任务「${task.title}」的当前执行（原状态：${prevStatus} → ready）；工作区已生成文件均安全保留。`,
      ...(fuseRecovery
        ? {
            secretaryCard: {
              cardType: "channel_recovery_card",
              turnId: fuseRecovery.turnId,
              recovery: fuseRecovery.recovery,
            },
          }
        : {}),
    });
    // transitionTask already saved stoppedAt, the phase and updatedAt.
    const audit = {
      type: "task.stopped",
      ...(fuse && { fuse }),
      projectId: task.projectId,
      taskId: task.id,
      runId: activeRun?.id || null,
      prevStatus,
      abortedInflight,
      killedProcess,
      reason,
    };
    if (transitioned) storage.appendEvent(audit);
    else persist(audit);
    onEvent?.("task.stopped", {
      projectId: task.projectId,
      taskId: task.id,
      task,
      abortedInflight,
      killedProcess,
      message,
      ...(fuseRecovery ? { channelRecovery: fuseRecovery.recovery, recoveryTurnId: fuseRecovery.turnId } : {}),
    });
    // Detach the old watcher now, coalesce Git sampling with the next run.
    try { workspaceTelemetry.watchProject(task.projectId, { deferSample: true }); } catch {}
    return {
      ok: true,
      stopped: true,
      prevStatus,
      abortedInflight,
      killedProcess,
      task,
      message,
      ...(fuseRecovery ? { channelRecovery: fuseRecovery.recovery, recoveryTurnId: fuseRecovery.turnId } : {}),
    };
  }

  /** 撤回中栏误派发/误绑定的任务卡：先停止运行，再清除 activeRunId 与执行者绑定，回归左栏 ready 态（保留全部历史与文件） */
  function withdrawTask(taskId, { reason = "user_withdrawn" } = {}) {
    if (inCheckout.has(taskId)) inCheckout.get(taskId).cancelled = true;
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (task.status === "done") {
      throw Object.assign(new Error(`任务「${task.title}」已完成验收，不可直接撤回`), { statusCode: 409 });
    }
    const prevStatus = task.status;
    const prevAssignee = task.assigneeRef?.name || task.assignee || null;
    const { abortedInflight, killedProcess, activeRun } = abortActiveTaskExecution(task, reason);

    if (["running", "waiting_user", "disconnected", "pending_review", "verify_failed", "merge_conflict", "failed"].includes(task.status)) {
      transitionTask(task.id, "ready", { runId: activeRun?.id });
    }
    task.activeRunId = null;
    task.assignee = null;
    task.assigneeRef = null;
    try { guiSessionScheduler?.cancelQueued(taskId); } catch {}
    task.withdrawnAt = new Date().toISOString();
    task.updatedAt = task.withdrawnAt;

    const message = appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      runId: activeRun?.id || null,
      role: "system",
      sender: "ProjectShow 工作台控制",
      channel: "task_withdrawn",
      text: `已从中栏撤回任务「${task.title}」${prevAssignee ? `（原绑定：@${prevAssignee}）` : ""}，任务已回归左栏待派工状态，工作区文件已安全保留。`,
    });
    persist({
      type: "task.withdrawn",
      projectId: task.projectId,
      taskId: task.id,
      runId: activeRun?.id || null,
      prevStatus,
      prevAssignee,
      abortedInflight,
      killedProcess,
      reason,
    });
    onEvent?.("task.withdrawn", { projectId: task.projectId, taskId: task.id, task, prevStatus, prevAssignee, message });
    onEvent?.("task.updated", { projectId: task.projectId, task });
    // Detach the old watcher now, coalesce Git sampling with the next run.
    try { workspaceTelemetry.watchProject(task.projectId, { deferSample: true }); } catch {}
    return {
      ok: true,
      withdrawn: true,
      prevStatus,
      prevAssignee,
      abortedInflight,
      killedProcess,
      task,
      message,
    };
  }

  /**
   * 失败任务回收只核验服务端已绑定的当前工程 / run / worktree。
   * 请求不能指定目录、Git ref 或目标状态；没有真实改动时绝不迁移状态。
   */
  function recoverFailedTask(taskId, { projectId = "", runId = "" } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });

    const requestedProjectId = String(projectId || "").trim();
    if (!requestedProjectId) throw Object.assign(new Error("回收失败任务必须提供当前工程 projectId"), { statusCode: 400 });
    const project = projects.get(requestedProjectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${requestedProjectId}`), { statusCode: 404 });
    if (task.projectId !== requestedProjectId) {
      throw Object.assign(new Error("跨工程回收已拦截：任务不属于当前工程"), { statusCode: 409 });
    }
    if (task.status !== "failed") {
      throw Object.assign(new Error(`仅执行失败任务可检查并回收，当前状态为 ${task.status}`), { statusCode: 409 });
    }
    if (!project.rootPath || !fs.existsSync(project.rootPath) || !fs.statSync(project.rootPath).isDirectory()) {
      throw Object.assign(new Error("当前工程目录已失效，任务仍保持失败"), { statusCode: 409 });
    }

    const requestedRunId = String(runId || "").trim();
    if (!requestedRunId) throw Object.assign(new Error("回收失败任务必须提供当前执行轮次 runId"), { statusCode: 400 });
    const workContext = resolveTaskWorkContext(task, project);
    const run = workContext.run;
    if (!run) throw Object.assign(new Error("任务尚无关联执行 Worktree，无法回收"), { statusCode: 409 });
    if (run.id !== requestedRunId || (task.activeRunId && task.activeRunId !== requestedRunId)) {
      throw Object.assign(new Error("执行轮次已变化，已丢弃旧回收请求；请刷新后重试"), { statusCode: 409 });
    }
    if (workContext.source !== "worktree" || !workContext.workDir ||
        !fs.existsSync(workContext.workDir) || !fs.statSync(workContext.workDir).isDirectory()) {
      throw Object.assign(new Error("当前轮次的 Worktree 目录不存在，未发现可回收产出；任务仍保持失败"), { statusCode: 409 });
    }
    // Worktree 通常位于工程根目录之下；仅跑 rev-parse 会在 .git 丢失后误识别成主工程。
    // 因此必须同时存在该 Worktree 根目录自己的 .git 文件/目录，不能只接受父目录的 Git 身份。
    if (!fs.existsSync(path.join(workContext.workDir, ".git")) || !isGitRepository(workContext.workDir)) {
      throw Object.assign(new Error("当前轮次的 Worktree 已不是有效 Git 工作区，任务仍保持失败"), { statusCode: 409 });
    }

    const scope = verifyTaskScope(taskId);
    let check;
    try { check = inspectTaskCommit(project.rootPath, run, task.contract); }
    catch { throw taskError("无法核实当前仓库、分支或本轮提交，未送审", 409); }
    if (!check.ready && (scope.changedFiles.length || run.delivery?.timedOut ||
        run.delivery?.channelRecovery?.faultCategory === "timeout")) {
      transitionTask(task.id, "running", { runId: run.id });
      taskSupervisor.start(task, run, task.assigneeRef?.name || task.assignee, true);
      monitorAttempt(task, run, run.commitBase || run.baseCommit);
      const message = "尚未核验到本轮有效提交，已恢复 Git 监测，保留现有改动，不重复派工。";
      persist({ type: "task.monitor_resumed", projectId: task.projectId, taskId, runId: run.id, reason: check.reason });
      return { ok: true, recovered: false, monitoring: true, reason: check.reason, message, task, scope, precheck: null };
    }
    if (!check.ready) {
      const reason = "no_worktree_changes";
      const message = "未发现当前 Worktree 改动，任务仍保持失败；请检查执行日志或重新派工。";
      persist({
        type: "task.recovery_checked",
        projectId: task.projectId,
        taskId: task.id,
        runId: run.id,
        recovered: false,
        reason,
        changedCount: 0,
      });
      onEvent?.("task.updated", { projectId: task.projectId, task, recovery: { recovered: false, reason } });
      return { ok: true, recovered: false, reason, message, task, scope, precheck: null, requiresManualReview: true };
    }

    const recoveredAt = new Date().toISOString();
    task.evidence = { ...check.scope, runId: run.id, attemptId: task.supervision?.attemptId, commitVerified: true };
    task.recovered = {
      from: "failed",
      to: "pending_review",
      projectId: task.projectId,
      runId: run.id,
      changedFiles: [...scope.changedFiles],
      changedCount: scope.changedFiles.length,
      recoveredAt,
      requiresManualReview: true,
    };
    advanceTaskToPendingReview(task);
    if (task.status !== "pending_review") {
      throw Object.assign(new Error("任务未能进入待验收状态，请刷新后重试"), { statusCode: 409 });
    }

    // 状态钩子通常已启动 auto 预检；这里按 HEAD 去重，确保回收路径也显式接入预检。
    const precheckResult = prereviewProbe.trigger(task.id, { force: false, source: "failed_recovery" });
    if (task.supervision) commitMonitor.watch(task, run);
    persist({
      type: "task.recovered",
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      from: "failed",
      to: "pending_review",
      changedFiles: [...scope.changedFiles],
      changedCount: scope.changedFiles.length,
      recoveredAt,
      requiresManualReview: true,
    });
    onEvent?.("task.recovered", {
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      task,
      scope,
      precheck: precheckResult.precheck,
      requiresManualReview: true,
    });
    onEvent?.("task.updated", { projectId: task.projectId, task });
    return {
      ok: true,
      recovered: true,
      reason: "worktree_changes_found",
      message: `已核验 ${scope.changedFiles.length} 个改动文件并回收至待审核；文件均未删除，仍需人工验收。`,
      task,
      scope,
      precheck: precheckResult.precheck,
      precheckStarted: precheckResult.started,
      precheckDeduped: precheckResult.deduped,
      requiresManualReview: true,
    };
  }

  function verifyTaskScope(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const run = task.runs.find((r) => r.id === task.activeRunId) || task.runs[task.runs.length - 1];
    if (!run) throw Object.assign(new Error("任务尚无关联执行 worktree"), { statusCode: 400 });

    const isCreative = run.sandboxMode === "creative_sandbox" || isCreativeSandbox(run.worktreePath);
    const result = isCreative
      ? collectCreativeDiffAndScope(run.worktreePath, {
          allowedPaths: task.contract.allowedPaths,
          forbiddenPaths: task.contract.forbiddenPaths,
        })
      : collectDiffAndScope(run.worktreePath, {
          baseCommit: run.baseCommit,
          allowedPaths: task.contract.allowedPaths,
          forbiddenPaths: task.contract.forbiddenPaths,
        });
    task.evidence = { ...(task.evidence || {}), ...result, verifiedAt: new Date().toISOString() };
    persist({
      type: "task.verified",
      taskId,
      changedCount: result.changedFiles.length,
      outOfScopeCount: result.outOfScopeFiles.length,
    });
    return result;
  }

  function getTaskReview(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const project = projects.get(task.projectId) || null;
    const snap = buildTaskReviewSnapshot({
      task,
      project,
      tokenLedger,
      verification: verificationOptionsForTask(task),
    });
    return {
      ...snap,
      mergeTransaction: task.evidence?.mergeTransaction,
      lastRework: task.lastRework || null,
      reworkCount: Array.isArray(task.reworkHistory) ? task.reworkHistory.length : 0,
    };
  }

  /** P6.7：只读生成分组 Commit 草案与当日日报，不执行 Git 写操作。 */
  function getDeliveryDrafts(taskId, { date } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const digestDate = normalizeDigestDate(date);
    const project = projects.get(task.projectId) || null;
    const review = getTaskReview(taskId);
    const auditEvents = [];
    let eventSeq = null;
    do {
      const page = storage.readEvents({ seq: eventSeq, limit: 500 });
      auditEvents.push(...page.items);
      eventSeq = page.nextCursor;
    } while (eventSeq !== null);
    const ledgerSummary = tokenLedger.getSummary({
      projectId: task.projectId,
      startDate: digestDate,
      endDate: digestDate,
      includeLocalLogs: false,
    });
    return {
      ok: true,
      commitDrafts: buildCommitDrafts({ review, auditEvents }),
      dailyDigest: buildDailyDigest({
        project,
        tasks: [...tasks.values()],
        auditEvents,
        ledgerSummary,
        date: digestDate,
      }),
      generatedAt: new Date().toISOString(),
    };
  }

  function getTaskFileDiff(taskId, relPath, opts = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const project = projects.get(task.projectId) || null;
    const run = task.runs?.find((r) => r.id === task.activeRunId) || task.runs?.[task.runs.length - 1];
    if (run && (run.sandboxMode === "creative_sandbox" || isCreativeSandbox(run.worktreePath))) {
      return buildCreativeFileDiff(run.worktreePath, relPath);
    }
    return readTaskFileDiff({ task, project, relPath, commit: opts.commit || "", maxBytes: opts.maxBytes });
  }

  function getProjectChanges(projectId) {
    const project = requireWorkspace(projectId);
    return buildProjectChangesSnapshot({ project });
  }

  function getProjectFileDiff(projectId, relPath, opts = {}) {
    const project = requireWorkspace(projectId);
    return readProjectFileDiff({ project, relPath, maxBytes: opts.maxBytes });
  }

  function getProjectCodeStats(projectId) {
    const project = requireWorkspace(projectId);
    return {
      projectId: project.id,
      title: project.name || project.id,
      ...workspaceToolRegistry.projectStats(project),
    };
  }

  // Directory lookups need only the live registry and access metadata. Git and
  // code scans are restricted to the explicitly selected project.
  function getWorkspaceDirectory() {
    return workspaceToolRegistry.directory();
  }

  function getWorkspaceOverview(projectId) {
    const { memory, tool, ...overview } = workspaceToolRegistry.call("workspace.memory_read", { projectId });
    return {
      ...overview,
      selection: { projectId: overview.projectId, scope: "session", persisted: false },
      directory: getWorkspaceDirectory(),
      capturedAt: new Date().toISOString(),
    };
  }

  function markWorkspaceAccessed(projectId) {
    if (typeof projectId !== "string" || !projectId.trim()) throw taskError("缺少 projectId", 400);
    const project = projects.get(projectId.trim());
    if (!project) throw taskError(`工程不存在: ${projectId}`, 404);
    const lastAccessedAt = workspaceMemory.touch(project.id);
    return { ok: true, projectId: project.id, lastAccessedAt };
  }

  async function runTaskVerifyCommands(taskId, { commandIndex = null, timeoutMs, forceFull = false } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const project = projects.get(task.projectId) || null;
    const verifyRun = await executeTaskVerifyCommands({
      task,
      project,
      commandIndex,
      timeoutMs,
      verification: verificationOptionsForTask(task, { forceFull }),
    });
    task.evidence = { ...(task.evidence || {}), verifyRun };
    persist({
      type: "task.verify_commands",
      projectId: task.projectId,
      taskId: task.id,
      allPassed: verifyRun.allPassed,
      passedCount: verifyRun.passedCount,
      failedCount: verifyRun.failedCount,
      durationMs: verifyRun.durationMs,
    });
    onEvent?.("task.verify_commands", { projectId: task.projectId, taskId: task.id, verifyRun });
    return verifyRun;
  }

  async function generateTaskReviewBrief(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const review = getTaskReview(taskId);
    const revision = task.lastRework?.id || "";
    const brief = await secretary.generateReviewBrief(review);
    if ((task.lastRework?.id || "") !== revision || (task.activeRunId || task.runs?.at(-1)?.id || "") !== (review.runId || "")) {
      throw Object.assign(new Error("审核期间执行轮次已变化，请重新生成简报"), { statusCode: 409 });
    }
    task.evidence = { ...(task.evidence || {}), reviewBrief: brief, reviewBriefReworkId: revision };
    persist({
      type: "task.review_brief",
      projectId: task.projectId,
      taskId: task.id,
      engine: brief.engine,
      verdict: brief.verdict,
    });
    onEvent?.("task.review_brief", { projectId: task.projectId, taskId: task.id, brief });
    return { brief, review: { ...review, reviewBrief: brief } };
  }

  function checkpointTaskRun(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const run = task.runs.find((r) => r.id === task.activeRunId) || task.runs[task.runs.length - 1];
    if (!run) throw Object.assign(new Error("任务尚无关联执行 worktree"), { statusCode: 400 });
    const seq = (run.checkpoints?.length || 0) + 1;
    const isCreative = run.sandboxMode === "creative_sandbox" || isCreativeSandbox(run.worktreePath);
    const cp = isCreative
      ? createCreativeCheckpoint(run.worktreePath, { taskId: task.id, runId: run.id, seq })
      : createCheckpoint(run.worktreePath, { taskId: task.id, runId: run.id, seq });
    if (!cp.ok) throw Object.assign(new Error(cp.error), { statusCode: 500 });
    run.checkpoints.push(cp.ref);
    persist({ type: "run.checkpoint", taskId, runId: run.id, ref: cp.ref });
    return cp;
  }

  function resubmitTaskForReview(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw taskError(`任务不存在: ${taskId}`, 404);
    const run = task.runs.find(r => r.id === task.activeRunId);
    if (!run || run.stoppedAt || !["running", "verify_failed", "merge_conflict", "pending_review"].includes(task.status)) {
      throw taskError("当前任务没有可重新送审的执行轮次", 409);
    }
    if (activeTaskDeliveries.has(taskId) || isPidAlive(run.pid)) {
      throw taskError("执行器仍在运行，请等待本轮执行结束", 409);
    }
    const creative = run.sandboxMode === "creative_sandbox" || isCreativeSandbox(run.worktreePath);
    let scope;
    if (creative) {
      scope = verifyTaskScope(taskId);
      if (scope.scopeBlocked || !scope.changedFiles.length) throw taskError("请核对创作区改动与范围", 409);
    } else {
      // A checkpoint only pins HEAD. It must never stand in for a commit.
      let check;
      try { check = inspectTaskCommit(projects.get(task.projectId)?.rootPath, run, task.contract); }
      catch { throw taskError("无法核实当前仓库、分支或本轮提交，未送审", 409); }
      if (!check.ready) throw taskError("请先提交本轮有效改动并核对范围，未送审（" + check.reason + "）", 409);
      if (task.status === "running" && task.supervision?.managed && task.supervision.git) {
        throw taskError("正在监测本轮提交，请等待隔离分支稳定后自动送审", 409);
      }
      scope = check.scope;
    }
    const checkpoint = checkpointTaskRun(taskId);
    if (!creative && checkpoint.commit !== scope.headCommit) throw taskError("核验后提交已变化，请重试", 409);
    // Leaving pending_review expires any previous decision and precheck.
    if (task.status !== "running") transitionTask(taskId, "running", { runId: run.id });
    const summary = creative ? "已重新核验创作区改动。" : "已重新核验隔离分支提交 " + scope.headCommit.slice(0, 10) + "。";
    task.evidence = { ...scope, runId: run.id, attemptId: task.supervision?.attemptId,
      commitVerified: !creative, verifiedAt: new Date().toISOString(), summary };
    // A manual resubmission is not a worker reply. Never auto-approve it.
    if (task.supervision) {
      taskSupervisor.feedback(task, summary, task.supervision.memberName);
    } else {
      transitionTask(taskId, "pending_review", { runId: run.id });
    }
    if (!creative && task.supervision) commitMonitor.watch(task, run);
    persist({ type: "task.resubmitted", taskId, status: task.status, headCommit: scope?.headCommit || null });
    onEvent?.("task.updated", { task });
    return { ok: true, task, checkpoint, scope, review: getTaskReview(taskId) };
  }

  function mergeSpec(taskId) {
    const task = tasks.get(taskId);
    guardReviewedCommit(task);
    if (!task) throw taskError("任务不存在", 404);
    const project = projects.get(task.projectId);
    const run = task.runs.find(r => r.id === task.activeRunId);
    if (!run || !project || !["pending_review", "merge_conflict"].includes(task.status)) {
      throw taskError("合并需要本轮任务处于待审核或冲突处理状态", 409);
    }
    const revision = task.lastRework?.id, attempt = task.supervision?.attemptId, contract = JSON.stringify(task.contract);
    return { taskId, runId: run.id, taskBranch: run.branch, sourceDir: run.worktreePath,
      root: project.rootPath, targetBranch: project.defaultBranch || "main", contract: task.contract,
      verification: verificationOptionsForTask(task),
      current: () => tasks.get(taskId) === task && task.activeRunId === run.id &&
        task.lastRework?.id === revision && task.supervision?.attemptId === attempt && JSON.stringify(task.contract) === contract &&
        ["pending_review", "merge_conflict"].includes(task.status) && projects.get(task.projectId) === project };
  }
  const mergeManager = createMergeTransactions({ audit(stage, detail) {
    if (orchestratorDisposed) return;
    const task = tasks.get(detail.taskId);
    if (!task) return;
    const event = { type: "task.merge_" + stage, projectId: task.projectId, ...detail };
    if (detail.code !== "MERGE_BUSY") task.evidence = { ...task.evidence, mergeTransaction: detail };
    persist(event);
    onEvent?.(event.type, event);
  } });
  const mergeTools = createMergeTools(mergeSpec, mergeManager);
  // T63：疯狂模式四角色自治编排器（Chair/Worker/Critic/Chronicler + crazy/<runId> 沙箱分支 + 硬护栏熔断）
  const crazyScheduler = createCrazyScheduler({
    projects,
    tasks,
    memberRegistry,
    warRoomBus,
    mergeManager,
    tokenLedger,
    secretVault,
    persist,
    onEvent,
  });

  async function verifyAlreadyMergedForDirectTrust(task, run, proj, scope) {
    const headCommit = run?.worktreePath && isGitRepository(run.worktreePath) ? getHeadCommit(run.worktreePath) : "";
    const verifyCommands = [...(task.contract?.verifyCommands || [])];
    const manifest = path.join(run?.worktreePath || proj.rootPath, "package.json");
    if (fs.existsSync(manifest) && fs.lstatSync(manifest).isFile()) {
      let pkg = null;
      try { pkg = JSON.parse(fs.readFileSync(manifest, "utf8")); } catch {}
      if (pkg?.scripts?.test && !verifyCommands.some(c => /^(?:PATH="\$PATH:\/opt\/homebrew\/bin" )?npm test$/.test(c.trim()))) {
        verifyCommands.push("npm test");
      }
    }
    const pc = task.precheck;
    const precheckMatchesHead = pc && headCommit && pc.head === headCommit && pc.status === "passed" &&
      pc.checks?.scope?.status === "passed" && pc.checks?.secrets?.status === "passed" &&
      (verifyCommands.length === 0 || pc.checks?.verify?.status === "passed");
    if (precheckMatchesHead) return { ok: true, fromPrecheck: true };

    if (run?.worktreePath && isGitRepository(run.worktreePath)) {
      const scan = scanWorktreeForSecrets({ workDir: run.worktreePath, baseCommit: run.baseCommit });
      if (!scan.ok || scan.findings.length) {
        throw Object.assign(taskError("直接信任校验未通过：检测到敏感凭据风险", 409), {
          code: "MERGE_VERIFY_FAILED",
          details: { code: "MERGE_VERIFY_FAILED", check: "secrets", paths: [...new Set(scan.findings.map(f => f.path))] },
        });
      }
    }
    if (verifyCommands.length) {
      const report = await executeTaskVerifyCommands({
        task: { id: task.id, runs: [{ id: run.id, worktreePath: run.worktreePath || proj.rootPath }], contract: { verifyCommands } },
        timeoutMs: 120000,
        verification: { ...verificationOptionsForTask(task), changedFiles: scope.changedFiles || [] },
      });
      if (!report.allPassed || report.totalCount !== report.verificationPlan.commands.length) {
        throw Object.assign(taskError("直接信任校验未通过：验收测试失败", 409), {
          code: "MERGE_VERIFY_FAILED",
          details: { code: "MERGE_VERIFY_FAILED", check: "tests", results: report.results },
        });
      }
    }
    return { ok: true, fromPrecheck: false };
  }

  async function mergeTask(taskId, options = {}) {
    const task = tasks.get(taskId);
    if (!task) throw taskError("任务不存在", 404);
    const runId = task.activeRunId, head = task.evidence?.headCommit;
    const attempt = task.supervision?.attemptId, contract = JSON.stringify(task.contract);
    return dispatchPipeline.withProjectMergeLock(task.projectId, async () => {
      if (orchestratorDisposed || tasks.get(taskId) !== task || task.activeRunId !== runId ||
          task.evidence?.headCommit !== head || task.supervision?.attemptId !== attempt ||
          JSON.stringify(task.contract) !== contract) throw taskError("排队期间送审轮次已变化", 409);
      let result;
      try {
        result = await mergeTaskLocked(taskId, options);
      } catch (err) {
        if (!orchestratorDisposed && err.statusCode !== 403) {
          dispatchPipeline.block(taskId, err.code || err.details?.code || "MERGE_FAILED");
        }
        throw err;
      }
      if (result.ok && !orchestratorDisposed) dispatchPipeline.merged(task);
      return result;
    });
  }

  async function mergeTaskLocked(
    taskId,
    options = {}
  ) {
    const { confirmedBy, transactionId, sourceHead, targetHead, protect, creativeApplyMode = "", resolvedAnnotationIds = [], reuseVerified } = options;
    const isDirectTrust = confirmedBy === "direct_trust" &&
      options[directTrustMergeToken] === true &&
      getApprovalPolicy() === "direct_trust";
    if (!isDirectTrust && confirmedBy !== "user") {
      throw taskError("合并门禁拦截：必须由用户显式确认合并", 403);
    }
    const effectiveConfirmedBy = isDirectTrust ? "direct_trust" : "user";
    const spec = mergeSpec(taskId);
    if (isDirectTrust && options.pipelineGuard) {
      const current = spec.current;
      spec.current = () => current() && options.pipelineGuard();
      if (!spec.current()) throw taskError("泳道、权限或送审证据已变化", 409);
    }
    const task = tasks.get(taskId);
    const proj = projects.get(task.projectId);
    const run = task.runs.find(r => r.id === spec.runId);
    const scope = verifyTaskScope(taskId);
    if (scope.scopeBlocked) {
      throw Object.assign(taskError("Scope Guard 拦截：请先清理越界文件", 409), {
        details: { code: "SCOPE_BLOCKED", outOfScopeFiles: scope.outOfScopeFiles,
          forbiddenHits: scope.forbiddenHits, suggestion: "请清理越界文件或打回返工。" } });
    }
    let creativePublish = null;
    let merged;
    const isCreative = run.sandboxMode === "creative_sandbox" || isCreativeSandbox(run.worktreePath);
    if (creativeApplyMode === "save_as_new_version") {
      // 创作者另存新版模式：保留主工作区原稿不动，把审定稿另存为递增新版本并核销勾选批注
      creativePublish = applyCreativeApprovalFiles({
        projectRoot: proj.rootPath,
        sourceDir: run.worktreePath,
        files: scope.changedFiles,
        mode: "save_as_new_version",
        author: effectiveConfirmedBy,
        resolvedAnnotationIds,
      });
      merged = { commit: `creative-vnew-${Date.now().toString(16)}`, warning: "" };
    } else if (isCreative) {
      if (creativeApplyMode === "overwrite_with_backup") {
        creativePublish = applyCreativeApprovalFiles({
          projectRoot: proj.rootPath,
          sourceDir: proj.rootPath,
          files: scope.changedFiles,
          mode: "overwrite_with_backup",
          author: effectiveConfirmedBy,
          resolvedAnnotationIds,
        });
      }
      try {
        merged = applyCreativeSandboxToWorkspace(proj.rootPath, run.worktreePath, {
          allowedPaths: task.contract.allowedPaths,
          forbiddenPaths: task.contract.forbiddenPaths,
          createRevisions: true,
          author: effectiveConfirmedBy,
        });
      } catch (err) {
        if (err.code === "CONTENT_CONFLICT" && task.status === "pending_review") transitionTask(taskId, "merge_conflict");
        throw err;
      }
      if (!creativePublish && Array.isArray(resolvedAnnotationIds) && resolvedAnnotationIds.length) {
        const resolvedAnnotations = resolveCheckedAnnotations(proj.rootPath, resolvedAnnotationIds);
        creativePublish = { ok: true, mode: "creative_sandbox", appliedFiles: scope.changedFiles, backups: [], newVersionFiles: [], resolvedAnnotations };
      }
    } else {
      if (creativeApplyMode === "overwrite_with_backup") {
        // 覆盖正稿前先自动将主工作区旧版备份至 .projectshow/revisions
        creativePublish = applyCreativeApprovalFiles({
          projectRoot: proj.rootPath,
          sourceDir: proj.rootPath,
          files: scope.changedFiles,
          mode: "overwrite_with_backup",
          author: effectiveConfirmedBy,
          resolvedAnnotationIds,
        });
      }
      try {
        merged = await mergeManager.execute(spec, "publish", { confirmedBy: effectiveConfirmedBy, transactionId, sourceHead, targetHead, protect, reuseVerified });
      } catch (err) {
        if (err.code === "CONTENT_CONFLICT") {
          if (task.status === "pending_review") transitionTask(taskId, "merge_conflict");
          try {
            const triage = await secretary.proposeMergeConflictResolution({
              projectId: task.projectId,
              taskId: task.id,
              task,
              conflictDetails: err.details || {},
              trigger: "auto_merge_conflict",
            });
            if (triage?.ok) {
              err.details = {
                ...(err.details || {}),
                conflictProposal: triage.plan,
                conflictTurnId: triage.turnId,
              };
              appendChatMessage({
                projectId: task.projectId,
                taskId: task.id,
                runId: run?.id || null,
                role: "assistant",
                sender: "智能助手 · 合并冲突自动分诊",
                channel: "secretary_merge_conflict",
                ok: true,
                text: `${triage.plan.summary}\n（已自动生成隔离区冲突处理提案，等待你确认后再执行，绝不自动合入主分支。）`,
                secretaryCard: {
                  cardType: "merge_conflict_card",
                  turnId: triage.turnId,
                  proposal: triage.plan,
                },
              });
            }
          } catch {}
        }
        throw err;
      }
      if (orchestratorDisposed) return { ok: false, disposed: true };
      if (isDirectTrust && merged.alreadyMerged) {
        await verifyAlreadyMergedForDirectTrust(task, run, proj, scope);
      }
      if (orchestratorDisposed) return { ok: false, disposed: true };
      if (!creativePublish && Array.isArray(resolvedAnnotationIds) && resolvedAnnotationIds.length) {
        const resolvedAnnotations = resolveCheckedAnnotations(proj.rootPath, resolvedAnnotationIds);
        creativePublish = { ok: true, mode: "git_merge", appliedFiles: scope.changedFiles, backups: [], newVersionFiles: [], resolvedAnnotations };
      }
    }
    let statsSnap = null;
    let headCommit = "";
    if (run.worktreePath && isGitRepository(run.worktreePath)) {
      try {
        statsSnap = collectFileStats(run.worktreePath, {
          baseCommit: run.baseCommit,
          changedFiles: scope.changedFiles,
          outOfScopeFiles: scope.outOfScopeFiles,
          forbiddenHits: scope.forbiddenHits,
        });
        headCommit = getHeadCommit(run.worktreePath);
      } catch {}
    }
    interactionBroker.invalidateDelivery(task.id);
    const prevMergeCs = task.completionSource, prevMergeCm = task.completionMeta;
    applyCompletionAnnotation(task, { approvalMode: isDirectTrust ? "direct_trust_merge" : "merge", headCommit });
    let tr;
    try {
      tr = transitionTask(taskId, "done", {
        confirmedBy: effectiveConfirmedBy,
        approvalPolicy: getApprovalPolicy(),
        [completionDecision]: true,
        evidence: {
          ...scope,
          ...(statsSnap || {}),
          attemptId: task.supervision?.attemptId || task.evidence?.attemptId || null,
          runId: run.id,
          commitVerified: task.evidence?.commitVerified === true || Boolean(headCommit),
          approvedBy: effectiveConfirmedBy,
          directTrustVerified: isDirectTrust,
          baseCommit: run.baseCommit || "",
          headCommit: headCommit || task.evidence?.headCommit || "",
          mergedCommit: merged.commit,
          mergeTransaction: merged,
          ...(creativePublish ? { creativePublish } : {}),
        },
      });
    } catch (err) {
      if (prevMergeCs === undefined) delete task.completionSource; else task.completionSource = prevMergeCs;
      if (prevMergeCm === undefined) delete task.completionMeta; else task.completionMeta = prevMergeCm;
      throw err;
    }
    const autoCompletedParents = [];
    const autoCompletedChildren = [];
    syncProjectTreeHtmlIfNeeded(task.projectId, `任务「${task.title}」已合并完成`);
    const projState = listProjectTasks(task.projectId);
    const payload = {
      ok: true,
      mergedCommit: merged.commit,
      alreadyMerged: Boolean(merged.alreadyMerged),
      approvedBy: effectiveConfirmedBy,
      warning: merged.warning,
      ...(creativePublish ? { creativePublish } : {}),
      task: tr.task,
      unlocked: tr.unlocked,
      dominoUnlocked: tr.dominoUnlocked || [],
      autoCompletedParents,
      autoCompletedChildren,
      progress: projState.progress,
    };
    persist({
      type: "task.merged",
      mergeTransaction: merged,
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      approvedBy: effectiveConfirmedBy,
      mergedCommit: merged.commit,
      unlocked: tr.unlocked,
      autoCompletedParents,
      autoCompletedChildren,
    });
    onEvent?.("task.merged", { projectId: task.projectId, taskId: task.id, ...payload });
    return payload;
  }

  function blockPipelineScope(task) {
    dispatchPipeline.block(task.id, "SCOPE_BLOCKED");
    // 不伪造已核验提交。将越界文件送到审核中心的验收失败视图，修复后可重新送审。
    if (task.status === "running") {
      const scope = verifyTaskScope(task.id);
      transitionTask(task.id, "verify_failed", { runId: task.activeRunId,
        evidence: { ...scope, runId: task.activeRunId, commitVerified: false } });
    }
  }

  async function verifyPipelineDelivery(task, lane) {
    const { headCommit, runId, attemptId, commitVerified } = task.evidence || {};
    const contract = JSON.stringify(task.contract);
    const current = () => !orchestratorDisposed && getApprovalPolicy() === "direct_trust" &&
      dispatchPipeline.active(task.id) === lane && lane.status === "running" &&
      tasks.get(task.id) === task && task.status === "pending_review" &&
      task.activeRunId === runId && task.supervision?.attemptId === attemptId &&
      task.evidence?.commitVerified && task.evidence.headCommit === headCommit &&
      JSON.stringify(task.contract) === contract;
    function check() {
      if (!commitVerified || !headCommit || !current()) throw taskError("泳道、权限或送审证据已变化", 409);
      guardReviewedCommit(task);
    }
    check();
    const verify = await runTaskVerifyCommands(task.id, { forceFull: true });
    check();
    if (!verify.allPassed) {
      throw Object.assign(taskError("泳道验收命令未通过", 409), { code: "DIRECT_TRUST_VERIFY_FAILED" });
    }
    prereviewProbe.trigger(task.id, { force: true, source: "dispatch_pipeline" });
    await prereviewProbe.whenDone(task.id);
    check();
    const report = task.precheck;
    if (report?.head !== headCommit || report.status !== "passed" ||
        !["verify", "scope", "secrets"].every(key => report.checks?.[key]?.status === "passed")) {
      throw Object.assign(taskError("泳道送审预检未通过", 409), {
        code: "DIRECT_TRUST_PRECHECK_FAILED", details: { failedChecks: report?.failedChecks || [] },
      });
    }
    return () => current() && task.precheck === report;
  }

  /**
   * 直接信任模式闭环：允许被派工 AI 自行测试通过后自动合并至主分支并标注完成。
   * 强制执行 Scope Guard + Secrets 扫描 + 验收测试（verifyCommands / npm test），任一失败即阻断并保留在审批中心。
   */
  async function directTrustCompleteTask(taskId, { trigger = "auto", actor = "direct_trust", summary = "" } = {}) {
    if (orchestratorDisposed) throw taskError("服务正在停止", 503);
    if (getApprovalPolicy() !== "direct_trust") {
      throw taskError("当前处于「需要审批」模式，仅直接信任模式允许 AI 测试通过后自动合并并标注完成", 403);
    }
    const task = tasks.get(taskId);
    if (!task) throw taskError(`任务不存在: ${taskId}`, 404);
    if (task.status === "done") {
      return { ok: true, alreadyDone: true, policy: "direct_trust", task };
    }
    if (task.status === "cancelled") {
      throw taskError("已取消任务不可自动合并完成", 409);
    }
    const lane = dispatchPipeline.active(taskId);
    if (lane && lane.status !== "running") throw taskError("泳道已暂停，请先恢复", 409);
    if (directTrustInFlight.has(taskId)) {
      return directTrustInFlight.get(taskId);
    }

    const work = (async () => {
      const proj = projects.get(task.projectId);
      if (!proj) throw taskError(`工程不存在: ${task.projectId}`, 404);
      const run = task.runs.find(r => r.id === task.activeRunId) || task.runs.at(-1) || null;
      const isCode = (task.kind || "code") === "code";
      const isGitWt = Boolean(run?.worktreePath && isGitRepository(run.worktreePath));
      const isCreativeWt = Boolean(run?.worktreePath && (run.sandboxMode === "creative_sandbox" || isCreativeSandbox(run.worktreePath)));
      const headNow = isGitWt ? (() => { try { return getHeadCommit(run.worktreePath); } catch { return ""; } })() : "";

      try {
        if (isCode && isGitWt) {
          if (["running", "waiting_user", "disconnected"].includes(task.status)) {
            const inspected = inspectTaskCommit(proj.rootPath, run, task.contract);
            if (!inspected.ready) {
              const reasonMap = {
                dirty: "隔离工作区存在未提交改动，请先完成测试并 git commit 后再触发直接信任合并",
                waiting: "隔离分支尚未产生新的代码提交",
                empty: "隔离分支提交为空，未检测到允许范围内的文件改动",
                blocked: "Scope Guard 拦截：存在越界或禁区文件修改",
                busy: "隔离工作区正在执行 Git 操作，请稍后重试",
              };
              throw Object.assign(taskError(reasonMap[inspected.reason] || "隔离分支提交尚未就绪", 409), {
                code: "DIRECT_TRUST_COMMIT_NOT_READY",
                details: { reason: inspected.reason, scope: inspected.scope },
              });
            }
            const delivery = activeTaskDeliveries.get(task.id);
            if (delivery?.gui) {
              delivery.stopped = true;
              delivery.controller.abort();
              activeTaskDeliveries.delete(task.id);
            }
            const commitSummary = scrubSecrets(String(
              summary || `已核验隔离分支提交 ${inspected.scope.headCommit.slice(0, 10)}，共 ${inspected.scope.changedFiles.length} 个文件，工作区干净。`
            )).slice(0, 600);
            task.evidence = {
              ...inspected.scope,
              attemptId: task.supervision?.attemptId || null,
              runId: run.id,
              commitVerified: true,
              summary: commitSummary,
              verifiedAt: new Date().toISOString(),
            };
            run.delivery = {
              ...run.delivery,
              attemptId: task.supervision?.attemptId || null,
              awaitingCommit: false,
              headCommit: inspected.scope.headCommit,
              reconciled: true,
              finishedAt: new Date().toISOString(),
            };
            advanceTaskToPendingReview(task);
          }

          if (task.status !== "pending_review") {
            throw taskError(`任务当前状态「${task.status}」不可直接信任合并完成`, 409);
          }
          const pipelineGuard = lane ? await verifyPipelineDelivery(task, lane) : null;
          if (task.precheck && task.precheck.head === (task.evidence?.headCommit || headNow) && task.precheck.status === "failed") {
            const failed = (task.precheck.failedChecks || []).join("、") || "verify";
            throw Object.assign(taskError(`直接信任自动合并已拦截：预检未通过（${failed}）`, 409), {
              code: "DIRECT_TRUST_PRECHECK_FAILED",
              details: { failedChecks: task.precheck.failedChecks || [], precheck: task.precheck },
            });
          }

          const merged = await mergeTask(taskId, {
            confirmedBy: "direct_trust",
            [directTrustMergeToken]: true,
            pipelineGuard,
            reuseVerified: !lane,
            protect: true,
          });
          if (orchestratorDisposed || merged?.disposed) return { ok: false, disposed: true };
          directTrustBlockedHead.delete(taskId);
          if (task.evidence?.directTrustBlocked) delete task.evidence.directTrustBlocked;
          const doneEvent = {
            type: "task.direct_trust_completed",
            projectId: task.projectId,
            taskId: task.id,
            runId: run.id,
            trigger,
            actor,
            mergedCommit: merged.mergedCommit,
            alreadyMerged: Boolean(merged.alreadyMerged),
          };
          persist(doneEvent);
          onEvent?.("task.direct_trust_completed", { ...doneEvent, task: merged.task, progress: merged.progress });
          appendChatMessage({
            projectId: task.projectId,
            taskId: task.id,
            runId: run.id,
            role: "system",
            sender: "ProjectShow · 直接信任",
            channel: "direct_trust",
            ok: true,
            text: `⚡ 直接信任模式：任务「${task.title}」测试与安全门禁全部通过，已自动合并至主分支（${String(merged.mergedCommit || "").slice(0, 10)}）并标为 ✅ 完成。`,
          });
          return { ok: true, policy: "direct_trust", trigger, actor, ...merged };
        }

        if (isCreativeWt) {
          if (["running", "waiting_user", "disconnected"].includes(task.status)) {
            advanceTaskToPendingReview(task);
          }
          if (task.status !== "pending_review") {
            throw taskError(`任务当前状态「${task.status}」不可直接信任完成`, 409);
          }
          if (Array.isArray(task.contract?.verifyCommands) && task.contract.verifyCommands.length) {
            const report = await executeTaskVerifyCommands({ task, timeoutMs: 120000, verification: verificationOptionsForTask(task) });
            if (!report.allPassed) {
              throw Object.assign(taskError("直接信任自动完成已拦截：验收命令未通过", 409), {
                code: "DIRECT_TRUST_VERIFY_FAILED",
                details: { results: report.results },
              });
            }
          }
          const merged = await mergeTask(taskId, {
            confirmedBy: "direct_trust",
            [directTrustMergeToken]: true,
          });
          directTrustBlockedHead.delete(taskId);
          const doneEvent = {
            type: "task.direct_trust_completed",
            projectId: task.projectId,
            taskId: task.id,
            runId: run?.id || null,
            trigger,
            actor,
            mergedCommit: merged.mergedCommit,
          };
          persist(doneEvent);
          onEvent?.("task.direct_trust_completed", { ...doneEvent, task: merged.task, progress: merged.progress });
          return { ok: true, policy: "direct_trust", trigger, actor, ...merged };
        }

        if (!isCode) {
          if (Array.isArray(task.contract?.verifyCommands) && task.contract.verifyCommands.length) {
            const report = await executeTaskVerifyCommands({ task, timeoutMs: 120000, verification: verificationOptionsForTask(task) });
            if (!report.allPassed) {
              throw Object.assign(taskError("直接信任自动完成已拦截：验收命令未通过", 409), {
                code: "DIRECT_TRUST_VERIFY_FAILED",
                details: { results: report.results },
              });
            }
          }
          advanceTaskToPendingReview(task);
          const prevEv = task.evidence || {};
          const nextEv = {
            ...prevEv,
            approvedBy: "direct_trust",
            directTrustVerified: true,
            summary: scrubSecrets(String(summary || prevEv.summary || "直接信任模式验证通过并自动标为完成")).slice(0, 600),
            verifiedAt: new Date().toISOString(),
          };
          interactionBroker.invalidateDelivery(task.id);
          applyCompletionAnnotation(task, { approvalMode: "direct_trust_auto" });
          const tr = transitionTask(task.id, "done", {
            confirmedBy: "direct_trust",
            approvalPolicy: getApprovalPolicy(),
            evidence: nextEv,
            [completionDecision]: true,
          });
          syncProjectTreeHtmlIfNeeded(task.projectId, `任务「${task.title}」在直接信任模式下已完成`);
          const projState = listProjectTasks(task.projectId);
          const doneEvent = {
            type: "task.direct_trust_completed",
            projectId: task.projectId,
            taskId: task.id,
            trigger,
            actor,
          };
          persist(doneEvent);
          onEvent?.("task.direct_trust_completed", { ...doneEvent, task: tr.task, progress: projState.progress });
          return { ok: true, policy: "direct_trust", trigger, actor, task: tr.task, unlocked: tr.unlocked, progress: projState.progress };
        }

        throw Object.assign(taskError("代码任务缺少隔离工作区或有效提交，无法在直接信任模式下自动测试并合并", 409), {
          code: "NO_VERIFIABLE_WORKTREE",
        });
      } catch (err) {
        if (headNow) directTrustBlockedHead.set(taskId, headNow);
        if (lane && !orchestratorDisposed && task.status !== "done" &&
            (err.code !== "DIRECT_TRUST_COMMIT_NOT_READY" || err.details?.reason === "blocked")) {
          if (err.details?.reason === "blocked") blockPipelineScope(task);
          else dispatchPipeline.block(taskId, err.code || err.details?.code || "DIRECT_TRUST_BLOCKED");
        }
        const blockedEvent = {
          type: "task.direct_trust_blocked",
          projectId: task.projectId,
          taskId: task.id,
          runId: run?.id || null,
          trigger,
          actor,
          code: err?.code || err?.details?.code || "DIRECT_TRUST_BLOCKED",
          error: scrubSecrets(String(err?.message || err)).slice(0, 400),
          details: err?.details || null,
        };
        if (!orchestratorDisposed) {
          task.evidence = {
            ...(task.evidence || {}),
            directTrustBlocked: {
              code: blockedEvent.code,
              error: blockedEvent.error,
              paths: Array.isArray(err?.details?.paths) ? err.details.paths : [],
              at: new Date().toISOString(),
            },
          };
          persist(blockedEvent);
          onEvent?.("task.direct_trust_blocked", blockedEvent);
          onEvent?.("task.updated", { task });
          appendChatMessage({
            projectId: task.projectId,
            taskId: task.id,
            runId: run?.id || null,
            role: "system",
            sender: "ProjectShow · 直接信任门禁",
            channel: "direct_trust",
            ok: false,
            text: `⚠ 直接信任自动合并已拦截（任务「${task.title}」）：${blockedEvent.error}。任务保留在审批中心，等待修复后重提或人工处理。`,
          });
        }
        throw err;
      }
    })();

    directTrustInFlight.set(taskId, work);
    const cleanup = () => {
      if (directTrustInFlight.get(taskId) === work) directTrustInFlight.delete(taskId);
    };
    work.then(cleanup, cleanup);
    return work;
  }

  function scheduleDirectTrustAutoMerge(taskId, trigger = "auto") {
    if (orchestratorDisposed || getApprovalPolicy() !== "direct_trust") return false;
    const task = tasks.get(taskId);
    if (!task || task.status !== "pending_review") return false;
    const lane = dispatchPipeline.active(taskId);
    if (lane && lane.status !== "running") return false;
    if (directTrustInFlight.has(taskId)) return false;
    const run = task.runs.find(r => r.id === task.activeRunId) || task.runs.at(-1) || null;
    if ((task.kind || "code") === "code" && (!run?.worktreePath || !isGitRepository(run.worktreePath))) {
      return false;
    }
    const head = task.evidence?.headCommit || (run?.worktreePath && isGitRepository(run.worktreePath) ? (() => { try { return getHeadCommit(run.worktreePath); } catch { return ""; } })() : "");
    if (head && directTrustBlockedHead.get(taskId) === head) return false;
    const timer = setTimeout(() => {
      directTrustTimers.delete(timer);
      if (orchestratorDisposed || getApprovalPolicy() !== "direct_trust") return;
      const cur = tasks.get(taskId);
      if (!cur || cur.status !== "pending_review") return;
      directTrustCompleteTask(taskId, { trigger, actor: "direct_trust" }).catch(() => {});
    }, 0);
    timer.unref?.();
    directTrustTimers.add(timer);
    return true;
  }

  function onPrecheckCompletedForDirectTrust(task, report) {
    if (dispatchPipeline.active(task.id)) {
      if (report?.status === "failed" && !directTrustInFlight.has(task.id)) dispatchPipeline.block(task.id, "PRECHECK_FAILED");
      return;
    }
    if (orchestratorDisposed || getApprovalPolicy() !== "direct_trust") return;
    if (!task || task.status !== "pending_review" || !report) return;
    if (report.status === "passed" &&
        report.checks?.scope?.status === "passed" &&
        report.checks?.secrets?.status === "passed" &&
        report.checks?.verify?.status !== "failed") {
      scheduleDirectTrustAutoMerge(task.id, "precheck_passed");
      return;
    }
    if (report.status === "failed") {
      const head = report.head || task.evidence?.headCommit || "";
      if (head && directTrustBlockedHead.get(task.id) === head) return;
      if (head) directTrustBlockedHead.set(task.id, head);
      const failed = (report.failedChecks || []).join("、") || "verify";
      const blockedEvent = {
        type: "task.direct_trust_blocked",
        projectId: task.projectId,
        taskId: task.id,
        trigger: "precheck_failed",
        code: "DIRECT_TRUST_PRECHECK_FAILED",
        failedChecks: report.failedChecks || [],
        error: `预检未通过（${failed}），已拦截自动合并`,
      };
      task.evidence = {
        ...(task.evidence || {}),
        directTrustBlocked: {
          code: blockedEvent.code,
          error: blockedEvent.error,
          paths: [],
          at: new Date().toISOString(),
        },
      };
      onEvent?.("task.direct_trust_blocked", blockedEvent);
      onEvent?.("task.updated", { task });
      appendChatMessage({
        projectId: task.projectId,
        taskId: task.id,
        role: "system",
        sender: "ProjectShow · 直接信任门禁",
        channel: "direct_trust",
        ok: false,
        text: `⚠ 直接信任自动合并已拦截（任务「${task.title}」）：预检未通过（${failed}），请修复后重新提交或在审批中心处理。`,
      });
    }
  }

  /** P4.3 打回返工闭环：保留原 Worktree 与历史改动，将结构化返工意见回灌执行者与智能助手 */
  function rejectTaskRework(taskId, { reason = "", tags = [], rejectedBy = "user", redeliver = true } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (!["pending_review", "merge_conflict", "verify_failed"].includes(task.status)) {
      throw Object.assign(
        new Error(`当前任务状态「${task.status}」不可打回返工（仅待验收、合并冲突或校验失败任务支持打回）`),
        { statusCode: 409 }
      );
    }

    const cleanTags = [...new Set(
      (Array.isArray(tags) ? tags : [])
        .map((t) => scrubSecrets(String(t ?? "").trim()).slice(0, 32))
        .filter(Boolean)
    )].slice(0, 8);
    const cleanReason = scrubSecrets(String(reason ?? "").trim()).slice(0, 1200);
    if (!cleanTags.length && !cleanReason) {
      throw Object.assign(new Error("请填写返工原因或至少选择一个返工问题标签"), { statusCode: 400 });
    }

    const run = task.runs.find((r) => r.id === task.activeRunId) || task.runs[task.runs.length - 1] || null;
    const member = task.assignee ? resolveMemberRef(task.assignee) : null;
    if (redeliver && member && member.kind !== "mcp" && run?.worktreePath && fs.existsSync(run.worktreePath)) {
      assertMemberEnabled(member);
    }
    if (run && !task.activeRunId) task.activeRunId = run.id;

    const history = Array.isArray(task.reworkHistory) ? task.reworkHistory : [];
    const rework = {
      id: `rw_${crypto.randomUUID().slice(0, 8)}`,
      runId: run?.id || null,
      round: history.length + 1,
      tags: cleanTags,
      reason: cleanReason,
      rejectedBy: String(rejectedBy || "user"),
      createdAt: new Date().toISOString(),
    };

    const rejectedBrief = reviewTraceRef(task);
    task.lastRework = rework;
    task.reworkHistory = [...history, rework].slice(-20);
    interactionBroker.invalidateDelivery(task.id);

    const tr = transitionTask(task.id, "running", {
      rejected: true,
      runId: run?.id || null,
    });

    let redelivered = false;
    let redeliverNote = "";
    if (redeliver && member && member.kind !== "mcp" && run?.worktreePath && fs.existsSync(run.worktreePath)) {
      taskSupervisor.start(task, run, member.name, true);
      monitorAttempt(task, run);
      task.supervision = {
        ...task.supervision,
        phase: "returned",
        lastRework: rework,
        updatedAt: new Date().toISOString(),
      };
      const attemptId = task.supervision.attemptId;
      redelivered = true;
      redeliverNote = `已将返工意见回传给 @${member.name}，原隔离工作区已保留。`;
      deliverTaskToMember(task, member, run, { mode: "develop", attemptId }).catch((err) => {
        if (!taskSupervisor.isCurrent(task, attemptId)) return;
        const error = scrubSecrets(String(err?.message || err)).slice(0, 300);
        if (task.status === "running") transitionTask(task.id, "failed", { runId: run.id });
        const event = { projectId: task.projectId, taskId: task.id, runId: run.id, attemptId, error };
        persist({ type: "task.delivery_failed", ...event });
        onEvent?.("task.delivery_failed", event);
      });
    } else {
      task.supervision = {
        ...(task.supervision || {}),
        runId: run?.id || task.supervision?.runId || null,
        memberName: member?.name || task.supervision?.memberName || "",
        phase: "returned",
        lastRework: rework,
        updatedAt: new Date().toISOString(),
      };
      redeliverNote = !member
        ? "任务已退回执行中（未绑定执行者，返工意见已记录，可稍后指派）。"
        : member.kind === "mcp"
          ? `任务已退回执行中（@${member.name} 为 MCP 通道，返工意见已写入上下文）。`
          : "任务已退回执行中，返工意见已记录（原 Worktree 状态保留）。";
    }

    const summaryParts = [];
    if (cleanTags.length) summaryParts.push(`标签：${cleanTags.join("、")}`);
    if (cleanReason) summaryParts.push(`说明：${cleanReason}`);
    appendChatMessage({
      projectId: task.projectId,
      taskId: task.id,
      runId: run?.id || null,
      role: "system",
      sender: "ProjectShow 审批中心",
      channel: "approval_rework",
      ok: true,
      text: `↩️ 已打回「${task.title}」进入第 ${rework.round} 轮返工（${summaryParts.join(" · ")}）。${redeliverNote}`,
    });

    if (rejectedBrief) secretary.trace.feedbackFor(rejectedBrief, "rejected", "task_rework");
    else secretary.trace.recordFeedback({
      projectId: task.projectId, taskId: task.id, runId: run?.id,
      outcome: "rejected", intent: "rework_rejected", note: cleanReason,
    });

    persist({
      type: "task.rejected_rework",
      projectId: task.projectId,
      taskId: task.id,
      runId: run?.id || null,
      reworkId: rework.id,
      round: rework.round,
      tags: cleanTags,
      reason: cleanReason,
      rejectedBy: rework.rejectedBy,
      preservedWorktree: Boolean(run?.worktreePath),
      redelivered,
      memberName: member?.name || null,
    });

    const projState = listProjectTasks(task.projectId);
    const result = {
      ok: true,
      task: tr.task,
      rework,
      runId: run?.id || null,
      worktreePath: run?.worktreePath || null,
      preservedWorktree: Boolean(run?.worktreePath),
      redelivered,
      memberName: member?.name || null,
      note: redeliverNote,
      progress: projState.progress,
    };
    onEvent?.("task.rejected_rework", {
      projectId: task.projectId,
      taskId: task.id,
      runId: run?.id || null,
      rework,
      task: tr.task,
      progress: projState.progress,
      redelivered,
      memberName: member?.name || null,
    });
    return result;
  }

  // 记住已导入任务树 HTML 地址并监听外部 AI 修改，自动刷新客户端任务树
  const treeHtmlWatchers = new Map();
  const selfWriteSuppressUntil = new Map();

  function markSelfTreeHtmlWrite(projectId) {
    if (!projectId) return;
    selfWriteSuppressUntil.set(projectId, Date.now() + 1200);
  }

  function rememberProjectTreeHtml(project, { targetPath, relPath, sourcePath = null } = {}) {
    if (!project || !targetPath) return;
    project.treeHtmlPath = targetPath;
    project.treeHtmlRelPath = relPath || path.relative(project.rootPath, targetPath) || "project-tree.html";
    if (sourcePath) project.treeHtmlSourcePath = sourcePath;
    else if (!project.treeHtmlSourcePath) project.treeHtmlSourcePath = targetPath;
    project.treeHtmlUpdatedAt = new Date().toISOString();
    try {
      project.treeHtmlMtimeMs = fs.existsSync(targetPath) ? fs.statSync(targetPath).mtimeMs : 0;
    } catch {
      project.treeHtmlMtimeMs = 0;
    }
    ensureTreeHtmlWatcher(project.id);
  }

  function ensureTreeHtmlWatcher(projectId) {
    const project = projects.get(projectId);
    if (!project?.treeHtmlPath) return;
    const targetPath = project.treeHtmlPath;
    const dir = path.dirname(targetPath);
    const baseName = path.basename(targetPath);
    if (!fs.existsSync(dir)) return;

    const existing = treeHtmlWatchers.get(projectId);
    if (existing && existing.targetPath === targetPath) return;
    if (existing) {
      try { existing.watcher.close(); } catch {}
      if (existing.timer) clearTimeout(existing.timer);
      treeHtmlWatchers.delete(projectId);
    }

    try {
      const entry = { targetPath, watcher: null, timer: null };
      entry.watcher = fs.watch(dir, (_eventType, filename) => {
        if (filename && String(filename) !== baseName) return;
        const suppressUntil = selfWriteSuppressUntil.get(projectId) || 0;
        if (Date.now() < suppressUntil) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          try {
            const res = refreshProjectTreeFromBoundHtml(projectId, {
              mode: "replace",
              force: false,
              trigger: "file_watch",
            });
            if (res?.refreshed) {
              appendChatMessage({
                projectId,
                role: "system",
                sender: "ProjectShow 任务树同步",
                channel: "tree_auto_refresh",
                ok: true,
                text: `🔄 检测到任务树 HTML（${res.htmlRelPath}）已更新，客户端已自动刷新（共 ${res.taskCount} 个节点）。`,
              });
            }
          } catch {}
        }, 450);
        entry.timer.unref?.();
      });
      entry.watcher.on?.("error", () => {
        try { entry.watcher.close(); } catch {}
        treeHtmlWatchers.delete(projectId);
      });
      entry.watcher.unref?.();
      treeHtmlWatchers.set(projectId, entry);
    } catch {}
  }

  /** 将最新工程进度树写回已绑定的任务树 HTML（默认 project-tree.html） */
  function syncProjectTreeHtmlIfNeeded(projectId, summary = "") {
    const project = projects.get(projectId);
    if (!project) return null;
    try {
      const { tasks: projTasks, progress } = listProjectTasks(projectId);
      if (!projTasks.length) return null;
      markSelfTreeHtmlWrite(projectId);
      const written = writeProjectTreeHtmlFile(project, {
        tasks: projTasks,
        progress,
        summary: summary || `${project.name} 工程进度树`,
        generatedBy: "ProjectShow 审批中心",
        filename: project.treeHtmlRelPath || "project-tree.html",
      });
      rememberProjectTreeHtml(project, { targetPath: written.filePath, relPath: written.relPath });
      return written;
    } catch {
      return null;
    }
  }

  /** 沿状态机合法路径推进至目标前置状态（绝不绕过状态机校验） */
  function advanceTaskToPendingReview(task) {
    if (!task) return;
    if (task.status === "done" || task.status === "cancelled" || task.status === "pending_review") return;
    if (task.status === "draft" || task.status === "blocked" || task.status === "verify_failed" || task.status === "failed") {
      transitionTask(task.id, "ready");
    }
    if (task.status === "ready" || task.status === "waiting_user") {
      transitionTask(task.id, "running");
    }
    if (task.status === "running" || task.status === "disconnected") {
      transitionTask(task.id, "pending_review");
    }
  }

  /** 审批通过 AI 工作成果并将工程进度树节点更新为已完成 ✅ */
  function approveTaskCompletion(taskId, { approvedBy = "user", summary = "", runId, attemptId } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (task.status !== "done" && dispatchPipeline.active(taskId)) throw taskError("泳道任务请通过合并入口验收", 409);
    const quorum = approvedBy === "crazy_quorum";
    if (quorum) {
      const run = currentRun(task);
      const dispatch = run?.dispatches?.at(-1);
      if (!canUseQuorum(task) || run.branch === projects.get(task.projectId)?.defaultBranch ||
          runId !== run.id || !attemptId || attemptId !== task.supervision?.attemptId ||
          attemptId !== dispatch?.attemptId || !task.evidence?.commitVerified) {
        throw taskError("crazy_quorum 仅可验收当前 crazy 沙箱分支已核验的派工成果", 403);
      }
    } else if (approvedBy !== "user") {
      throw taskError("审批门禁拦截：当前任务必须由用户显式确认", 403);
    }
    if (task.status === "done") {
      return { ok: true, alreadyDone: true, task, unlocked: [], autoCompletedParents: [], autoCompletedChildren: [] };
    }

    guardReviewedCommit(task);
    advanceTaskToPendingReview(task);
    const prevEvidence = task.evidence || {};
    let gitSnap = null;
    const activeRun = (task.runs || []).find((r) => r.id === task.activeRunId) || (task.runs || []).at(-1) || null;
    if (activeRun?.worktreePath && isGitRepository(activeRun.worktreePath)) {
      try {
        const sc = collectDiffAndScope(activeRun.worktreePath, {
          baseCommit: activeRun.baseCommit,
          allowedPaths: task.contract?.allowedPaths || [],
          forbiddenPaths: task.contract?.forbiddenPaths || [],
        });
        const st = collectFileStats(activeRun.worktreePath, {
          baseCommit: activeRun.baseCommit,
          changedFiles: sc.changedFiles,
          outOfScopeFiles: sc.outOfScopeFiles,
          forbiddenHits: sc.forbiddenHits,
        });
        gitSnap = {
          ...sc,
          ...st,
          baseCommit: activeRun.baseCommit || "",
          headCommit: getHeadCommit(activeRun.worktreePath),
        };
      } catch {}
    }
    const evidence = {
      ...prevEvidence,
      ...(gitSnap || {}),
      approvedBy,
      summary: scrubSecrets(String(summary || prevEvidence.summary || "用户审批通过 AI 工作成果")).slice(0, 600),
      changedFiles: gitSnap?.changedFiles || (Array.isArray(prevEvidence.changedFiles) ? prevEvidence.changedFiles : []),
      outOfScopeFiles: gitSnap?.outOfScopeFiles || (Array.isArray(prevEvidence.outOfScopeFiles) ? prevEvidence.outOfScopeFiles : []),
      verifiedAt: new Date().toISOString(),
    };

    const prevApproveCs = task.completionSource, prevApproveCm = task.completionMeta;
    applyCompletionAnnotation(task, { approvalMode: "manual_review", headCommit: gitSnap?.headCommit || "" });
    let tr;
    try {
      tr = transitionTask(task.id, "done", { confirmedBy: approvedBy, evidence, [completionDecision]: true });
    } catch (err) {
      if (prevApproveCs === undefined) delete task.completionSource; else task.completionSource = prevApproveCs;
      if (prevApproveCm === undefined) delete task.completionMeta; else task.completionMeta = prevApproveCm;
      throw err;
    }
    const autoCompletedParents = [];
    const autoCompletedChildren = [];
    syncProjectTreeHtmlIfNeeded(task.projectId, `任务「${task.title}」已通过审批并标为完成`);

    persist({
      type: "task.approved",
      projectId: task.projectId,
      taskId: task.id,
      approvedBy,
      unlocked: tr.unlocked,
      autoCompletedParents,
      autoCompletedChildren,
    });
    const projState = listProjectTasks(task.projectId);
    onEvent?.("task.updated", {
      projectId: task.projectId,
      task: tr.task,
      tasks: projState.tasks,
      progress: projState.progress,
      unlocked: tr.unlocked,
      autoCompletedParents,
      autoCompletedChildren,
    });
    return {
      ok: true,
      task: tr.task,
      unlocked: tr.unlocked,
      dominoUnlocked: tr.dominoUnlocked || [],
      autoCompletedParents,
      autoCompletedChildren,
      progress: projState.progress,
    };
  }

  /** M2 批次托管核验：只读硬条件检查 + 私有 Symbol 受信通道进入 done（绝不伪造 confirmedBy:"user"） */
  function tryAutoCompleteBatchTask(taskId, batchId) {
    const task = tasks.get(taskId);
    if (!task || task.status !== "pending_review") return { outcome: "wait_precheck", reason: "等待子任务进入待验收状态…" };
    if ((task.kind || "code") !== "code") {
      return { outcome: "wait_manual", reason: "非代码类型子任务按规则需人工验收，审批通过后自动执行下一项" };
    }
    const ev = task.evidence || {};
    if (ev.commitVerified !== true || !ev.headCommit || ev.attemptId !== task.supervision?.attemptId || ev.runId !== task.activeRunId) {
      return { outcome: "wait_precheck", reason: "等待本轮有效提交核验完成…" };
    }
    if (ev.scopeBlocked || ev.forbiddenHits?.length || ev.outOfScopeFiles?.length) {
      return { outcome: "failed", reason: "Scope Guard 检测到越界或禁区改动，禁止批次自动完成" };
    }
    const pc = task.precheck;
    if (!pc || pc.head !== ev.headCommit || pc.status === "idle" || pc.status === "running") {
      if (!pc || pc.status !== "running" || pc.head !== ev.headCommit) {
        try { prereviewProbe.trigger(taskId, { force: pc?.head !== ev.headCommit, source: "batch_auto_verify" }); } catch {}
      }
      return { outcome: "wait_precheck", reason: `第 ${task.title} 项正在运行测试、范围与密钥预检…` };
    }
    if (pc.status !== "passed" || pc.checks?.verify?.status !== "passed" ||
        pc.checks?.scope?.status !== "passed" || pc.checks?.secrets?.status !== "passed") {
      if (pc.status === "passed" && pc.checks?.verify?.status === "skipped") {
        return { outcome: "wait_manual", reason: "该子任务契约未配置 verifyCommands，为保证质量请人工验收后接续下一项" };
      }
      const failed = pc.failedChecks?.length ? pc.failedChecks.join("、") : "verify";
      return { outcome: "failed", reason: `预检未通过（${failed}）` };
    }
    try {
      guardReviewedCommit(task);
    } catch {
      return { outcome: "wait_precheck", reason: "送审后工作区或分支有变化，等待重新核验提交…" };
    }

    const prevEvidence = task.evidence;
    const nextEvidence = {
      ...prevEvidence,
      batchId,
      approvedBy: "batch_policy",
      summary: scrubSecrets(`由大节点顺序批次托管核验通过（预检全绿，commit ${String(ev.headCommit).slice(0, 10)}）`).slice(0, 600),
      verifiedAt: new Date().toISOString(),
    };
    const prevCs = task.completionSource, prevCm = task.completionMeta;
    applyCompletionAnnotation(task, { batchId, approvalMode: "batch_auto_verify", headCommit: ev.headCommit });
    try {
      transitionTask(task.id, "done", {
        confirmedBy: "batch_policy", batchId, evidence: nextEvidence, [completionDecision]: true,
      });
    } catch (err) {
      task.evidence = prevEvidence;
      if (prevCs === undefined) delete task.completionSource; else task.completionSource = prevCs;
      if (prevCm === undefined) delete task.completionMeta; else task.completionMeta = prevCm;
      return { outcome: "failed", reason: "完成门禁拒绝：" + String(err?.message || err).slice(0, 200) };
    }
    interactionBroker.invalidateDelivery(task.id);
    syncProjectTreeHtmlIfNeeded(task.projectId, `任务「${task.title}」由顺序批次核验完成（完成AI）`);
    persist({ type: "task.batch_auto_completed", projectId: task.projectId, taskId: task.id, batchId, attemptId: task.supervision?.attemptId, headCommit: ev.headCommit });
    appendChatMessage({
      projectId: task.projectId, taskId: task.id, role: "system", sender: "ProjectShow 批次托管", channel: "batch",
      text: `任务「${task.title}」已通过批次托管核验并标注「完成AI」（commit ${String(ev.headCommit).slice(0, 10)}）。`,
    });
    const projState = listProjectTasks(task.projectId);
    onEvent?.("task.updated", { projectId: task.projectId, task, tasks: projState.tasks, progress: projState.progress });
    return { outcome: "completed", headCommit: ev.headCommit };
  }

  subtreeRunner = createSubtreeBatchRunner({
    batches: subtreeBatches,
    getTask: id => tasks.get(id),
    listTasks: tasksForDispatch,
    getMember: ref => {
      const m = resolveMemberRef(ref);
      return m && m.enabled !== false ? m : null;
    },
    dispatchLeaf: (taskId, { memberId, baseRefOverride }) => taskSupervisor.dispatch(taskId, {
      memberId, mode: "develop", baseRefOverride, [subtreeBatchToken]: true,
    }),
    tryAutoComplete: tryAutoCompleteBatchTask,
    markManualAiDone: (taskId, batchId) => {
      const task = tasks.get(taskId);
      if (!task || task.completionSource === "ai") return;
      applyCompletionAnnotation(task, { batchId, approvalMode: "manual_review" });
      task.completionSource = "ai";
      persist();
      syncProjectTreeHtmlIfNeeded(task.projectId, `任务「${task.title}」已完成并标注完成AI`);
      onEvent?.("task.updated", { task });
    },
    unlockDependencies: (projectId) => {
      const projTasks = [...tasks.values()].filter(t => t.projectId === projectId);
      const unlocked = unlockSatisfiedTasks(projTasks);
      if (unlocked.length) {
        persist({ type: "task.unlocked", projectId, unlocked });
        onEvent?.("task.updated", { projectId, unlocked });
      }
    },
    stopCurrentTask: (taskId, reason) => stopTask(taskId, { reason }),
    markVerifyFailed: (taskId, reason) => {
      const task = tasks.get(taskId);
      if (!task) return;
      if (task.status === "pending_review") transitionTask(task.id, "verify_failed", { runId: task.activeRunId });
      persist({ type: "task.verify_failed", projectId: task.projectId, taskId: task.id, reason: String(reason || "").slice(0, 300) });
      onEvent?.("task.updated", { task });
    },
    getBaseStartCommit: (projectId) => {
      const proj = projects.get(projectId);
      return proj?.rootPath && isGitRepository(proj.rootPath) ? getHeadCommit(proj.rootPath) : "";
    },
    persist,
    emit: (type, payload) => onEvent?.(type, payload),
    log: ({ projectId, taskId, text }) => appendChatMessage({
      projectId, taskId, role: "system", sender: "ProjectShow 顺序批次", channel: "batch", text,
    }),
  });

  /** 审批交互请求并联动工程树状态（delivery_approval 通过时自动将对应任务标为 ✅ 完成） */
  function resolveInteractionAndSync(requestId, decisionPayload = {}) {
    if (decisionPayload.decidedBy && !["user", "direct_trust"].includes(decisionPayload.decidedBy)) {
      throw taskError("审批身份无效", 403);
    }
    const pending = interactionBroker.listPending().find(item => item.requestId === requestId);
    if (pending?.kind === "delivery_approval") {
      const task = tasks.get(pending.taskId);
      if (task && (task.status !== "pending_review" || (pending.runId || null) !== (task.activeRunId || null) ||
          (task.supervision?.requestId && task.supervision.requestId !== requestId))) {
        return { ok: false, statusCode: 409, error: "成果审批已过期" };
      }
    }
    const resolved = interactionBroker.resolve(requestId, decisionPayload);
    if (!resolved.ok) return resolved;

    const rec = resolved.record;
    if (rec?.kind === "delivery_approval" && rec.taskId) {
      const action = String(decisionPayload.action || "");
      const task = tasks.get(rec.taskId);
      if (["approve", "allow_once", "allow_worktree_pattern"].includes(action) && task) {
        const completion = approveTaskCompletion(rec.taskId, {
          approvedBy: "user",
          summary: decisionPayload.replyText || rec.detail || "",
        });
        appendChatMessage({
          projectId: task.projectId,
          role: "system",
          sender: "ProjectShow 审批中心",
          channel: "approval_sync",
          ok: true,
          text: `✅ 已通过成果审批，工程进度树任务「${task.title}」已更新为完成 ✅（叶进度：${completion.progress?.doneLeaves ?? 0}/${completion.progress?.validLeaves ?? 0}）。`,
        });
        return { ...resolved, taskCompletion: completion };
      }
      if (["reject", "deny"].includes(action) && task && task.status === "pending_review") {
        transitionTask(task.id, "running", { rejected: true });
        appendChatMessage({
          projectId: task.projectId,
          role: "system",
          sender: "ProjectShow 审批中心",
          channel: "approval_sync",
          ok: true,
          text: `↩️ 已打回任务「${task.title}」的当前成果，状态回退为进行中，可继续向 AI 提出修改意见。`,
        });
      }
    }
    return resolved;
  }

  /** 切换审批权限模式（require_approval 需要审批 | direct_trust 直接信任，持续生效直至用户切回） */
  function setApprovalPolicy(policy) {
    if (!ALLOWED_APPROVAL_POLICIES.has(policy)) {
      throw Object.assign(new Error(`非法审批权限模式: ${policy}（仅支持 require_approval 或 direct_trust）`), { statusCode: 400 });
    }
    updateUiLayout({ approvalPolicy: policy });
    const completedTaskIds = [];
    const autoMergeQueuedTaskIds = [];
    const autoApproved = policy === "direct_trust" ? interactionBroker.autoApprovePendingByPolicy() : [];
    if (policy === "direct_trust") {
      directTrustBlockedHead.clear();
      for (const task of tasks.values()) {
        if (task.status !== "pending_review") continue;
        const run = task.runs.find(r => r.id === task.activeRunId) || task.runs.at(-1) || null;
        const isGitWt = Boolean(run?.worktreePath && isGitRepository(run.worktreePath));
        const isCreativeWt = Boolean(run?.worktreePath && (run.sandboxMode === "creative_sandbox" || isCreativeSandbox(run.worktreePath)));
        if (dispatchPipeline.active(task.id)) {
          if (scheduleDirectTrustAutoMerge(task.id, "policy_switched")) autoMergeQueuedTaskIds.push(task.id);
        } else if (isGitWt) {
          const head = task.evidence?.headCommit || (() => { try { return getHeadCommit(run.worktreePath); } catch { return ""; } })();
          const pc = task.precheck;
          if (pc && head && pc.head === head && pc.status === "passed" &&
              pc.checks?.scope?.status === "passed" && pc.checks?.secrets?.status === "passed" &&
              pc.checks?.verify?.status !== "failed") {
            if (scheduleDirectTrustAutoMerge(task.id, "policy_switched")) autoMergeQueuedTaskIds.push(task.id);
          } else {
            try { prereviewProbe.trigger(task.id, { force: pc?.head !== head, source: "direct_trust_switch" }); } catch {}
            autoMergeQueuedTaskIds.push(task.id);
          }
        } else if (isCreativeWt) {
          if (scheduleDirectTrustAutoMerge(task.id, "policy_switched")) autoMergeQueuedTaskIds.push(task.id);
        }
      }
    }
    persist({
      type: "approval.policy_changed",
      approvalPolicy: policy,
      autoApprovedCount: autoApproved.length,
      completedTaskIds,
      autoMergeQueuedTaskIds,
    });
    onEvent?.("approval.policy", {
      approvalPolicy: policy,
      autoApprovedCount: autoApproved.length,
      completedTaskIds,
      autoMergeQueuedTaskIds,
    });
    return {
      ok: true,
      approvalPolicy: policy,
      autoApprovedCount: autoApproved.length,
      completedTaskIds,
      autoMergeQueuedTaskIds,
    };
  }

  async function handshakeMember(memberId, { timeoutMs } = {}) {
    const member = memberRegistry.get(memberId);
    if (!member) throw Object.assign(new Error(`成员不存在: ${memberId}`), { statusCode: 404 });
    const result = await runMemberHandshake(member, { secretVault, timeoutMs });
    memberRegistry.setHandshakeResult(memberId, result);
    storage.appendEvent({
      type: "member.handshake",
      memberId,
      name: member.name,
      kind: member.kind,
      status: result.status,
      ok: result.ok,
      latencyMs: result.latencyMs,
    });
    onEvent?.("member.handshake", { memberId, result });
    return result;
  }

  async function handshakeAll({ timeoutMs } = {}) {
    const all = memberRegistry.list();
    const results = {};
    await Promise.all(
      all.map(async (m) => {
        results[m.id] = await handshakeMember(m.id, { timeoutMs });
      })
    );
    return results;
  }

  function upsertMember(input, existingId = null) {
    const saved = memberRegistry.upsert(input, existingId);
    persist({
      type: existingId ? "member.updated" : "member.created",
      memberId: saved.id,
      name: saved.name,
      kind: saved.kind,
    });
    onEvent?.("member.changed", saved);
    return saved;
  }

  function saveMemberIcon(memberId, dataUrl) {
    const member = memberRegistry.get(memberId);
    if (!member) throw Object.assign(new Error(`成员不存在: ${memberId}`), { statusCode: 404 });
    const match = String(dataUrl || "").match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
    if (!match) {
      throw Object.assign(new Error("仅支持 base64 dataUrl 格式图片（PNG/JPEG/WebP/GIF/SVG）"), { statusCode: 400 });
    }
    const mime = match[1].toLowerCase();
    const ext = ALLOWED_ICON_MIMES[mime];
    if (!ext) {
      throw Object.assign(new Error(`不支持的图标格式: ${mime}`), { statusCode: 400 });
    }
    const buf = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
    if (buf.length > MAX_ICON_BYTES) {
      throw Object.assign(new Error("图标体积超出 8MB 限制"), { statusCode: 413 });
    }

    // 清理该成员旧后缀文件
    for (const oldExt of Object.values(ALLOWED_ICON_MIMES)) {
      const oldFile = path.join(iconsDir, `${memberId}.${oldExt}`);
      if (fs.existsSync(oldFile)) fs.unlinkSync(oldFile);
    }

    const fileName = `${memberId}.${ext}`;
    fs.writeFileSync(path.join(iconsDir, fileName), buf);
    const iconUrl = `/icon/custom/${fileName}?v=${Date.now()}`;
    return upsertMember({ ...member, customIcon: iconUrl }, memberId);
  }

  function deleteMember(memberId) {
    const ok = memberRegistry.remove(memberId);
    if (!ok) throw Object.assign(new Error(`成员不存在: ${memberId}`), { statusCode: 404 });
    // 清理自定义图标文件
    for (const ext of Object.values(ALLOWED_ICON_MIMES)) {
      const f = path.join(iconsDir, `${memberId}.${ext}`);
      if (fs.existsSync(f)) {
        try { fs.unlinkSync(f); } catch {}
      }
    }
    persist({ type: "member.deleted", memberId });
    onEvent?.("member.deleted", { memberId });
    return { ok: true };
  }

  const chatHistoryPath = path.join(dataDir, "chat-history.json");
  const CHAT_BUCKET_GLOBAL = "__global__";
  const MAX_MESSAGES_PER_BUCKET = 200;
  const chatBuckets = new Map();
  if (fs.existsSync(chatHistoryPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(chatHistoryPath, "utf8"));
      if (Array.isArray(parsed)) {
        for (const msg of parsed) {
          if (!msg || typeof msg !== "object") continue;
          const key = msg.projectId || CHAT_BUCKET_GLOBAL;
          if (!chatBuckets.has(key)) chatBuckets.set(key, []);
          chatBuckets.get(key).push(msg);
        }
        for (const [k, list] of chatBuckets.entries()) {
          if (list.length > MAX_MESSAGES_PER_BUCKET) chatBuckets.set(k, list.slice(-MAX_MESSAGES_PER_BUCKET));
        }
      } else if (parsed && typeof parsed === "object" && parsed.buckets && typeof parsed.buckets === "object") {
        for (const [k, list] of Object.entries(parsed.buckets)) {
          if (Array.isArray(list)) chatBuckets.set(k, list.slice(-MAX_MESSAGES_PER_BUCKET));
        }
      }
    } catch {}
  }

  function saveChatHistory() {
    try {
      const payload = { version: 2, buckets: Object.fromEntries(chatBuckets.entries()) };
      const tmp = `${chatHistoryPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      fs.renameSync(tmp, chatHistoryPath);
    } catch {}
  }

  function sortByCreatedAt(list) {
    return [...list].sort((a, b) => String(a?.createdAt || "").localeCompare(String(b?.createdAt || "")));
  }

  function allChatMessages() {
    const merged = [];
    for (const list of chatBuckets.values()) merged.push(...list);
    return sortByCreatedAt(merged);
  }

  function appendChatMessage(entry) {
    const rec = {
      id: `msg_${crypto.randomBytes(5).toString("hex")}`,
      createdAt: new Date().toISOString(),
      projectId: entry.projectId || null,
      role: entry.role || "assistant",
      sender: entry.sender || "系统",
      memberId: entry.memberId || null,
      memberKind: entry.memberKind || null,
      channel: entry.channel || null,
      mode: entry.mode || "discuss",
      taskId: entry.taskId || null,
      runId: entry.runId || null,
      commandId: entry.commandId || null,
      ok: entry.ok !== false,
      latencyMs: entry.latencyMs ?? null,
      text: scrubSecrets(String(entry.text || "")),
      readyPrompt: entry.readyPrompt ? scrubSecrets(String(entry.readyPrompt)) : null,
      delivery: entry.delivery || null,
      needsAccessibility: Boolean(entry.needsAccessibility),
      bundleId: entry.bundleId || null,
      treeSync: entry.treeSync || null,
      secretaryCard: entry.secretaryCard || null,
    };
    const bucketKey = rec.projectId || CHAT_BUCKET_GLOBAL;
    if (!chatBuckets.has(bucketKey)) chatBuckets.set(bucketKey, []);
    const bucket = chatBuckets.get(bucketKey);
    bucket.push(rec);
    if (bucket.length > MAX_MESSAGES_PER_BUCKET) {
      chatBuckets.set(bucketKey, bucket.slice(-MAX_MESSAGES_PER_BUCKET));
    }
    saveChatHistory();
    onEvent?.("chat.message", rec);
    return rec;
  }

  function listMessages(projectId = "", taskId = "") {
    if (taskId) {
      if (projectId) {
        const scoped = [...(chatBuckets.get(projectId) || []), ...(chatBuckets.get(CHAT_BUCKET_GLOBAL) || [])];
        return sortByCreatedAt(scoped.filter((m) => m.taskId === taskId));
      }
      return allChatMessages().filter((m) => m.taskId === taskId);
    }
    if (!projectId) return allChatMessages();
    return sortByCreatedAt([
      ...(chatBuckets.get(CHAT_BUCKET_GLOBAL) || []),
      ...(chatBuckets.get(projectId) || []),
    ]);
  }

  function clearMessages(projectId = "") {
    if (projectId) {
      chatBuckets.delete(projectId);
    } else {
      chatBuckets.clear();
    }
    saveChatHistory();
    onEvent?.("chat.cleared", { projectId: projectId || null });
    return { ok: true };
  }

  /** 撤回一条对话消息：用户消息会连同其后到下一个用户消息前的 AI 回复一起移除（一次撤回 = 撤销一个回合） */
  function recallMessage(messageId) {
    const id = String(messageId || "").trim();
    if (!id) throw Object.assign(new Error("缺少要撤回的消息 id"), { statusCode: 400 });

    for (const [bucketKey, list] of chatBuckets.entries()) {
      const idx = list.findIndex((m) => m.id === id);
      if (idx === -1) continue;
      const target = list[idx];
      if (target.role !== "user" && target.role !== "system") {
        throw Object.assign(new Error("仅支持撤回用户消息或系统提示，AI 回复会随所在回合一并移除"), { statusCode: 400 });
      }

      let end = idx + 1;
      if (target.role === "user") {
        while (end < list.length && list[end].role !== "user") end += 1;
      }
      const removed = list.splice(idx, end - idx);
      if (!list.length) chatBuckets.delete(bucketKey);
      saveChatHistory();
      const removedIds = removed.map((m) => m.id);
      onEvent?.("chat.recalled", {
        projectId: target.projectId || null,
        messageId: id,
        removedIds,
        commandId: target.commandId || null,
      });
      return { ok: true, messageId: id, removedIds, projectId: target.projectId || null };
    }

    throw Object.assign(new Error(`未找到要撤回的消息: ${id}`), { statusCode: 404 });
  }

  // 预览与提交共用同一个无副作用的候选树。标题只用于显示，不用于继承审批、运行或证据。
  function prepareProjectTree(projectId, incomingTasks, mode) {
    const existing = [...tasks.values()].filter(t => t.projectId === projectId);
    const next = new Map();
    if (mode !== "replace") {
      // 解锁依赖可能修改 status，预览不能更改在线对象。
      for (const task of existing) next.set(task.id, { ...task });
    }
    const ids = new Map();
    for (const item of incomingTasks) {
      if (typeof item?.id !== "string" || !item.id.trim() || typeof item.title !== "string" || !item.title.trim()) {
        throw taskError("任务缺少 id 或标题");
      }
      if (item.dependsOn !== undefined && !Array.isArray(item.dependsOn)) throw taskError("dependsOn 必须为数组");
      if (ids.has(item.id)) throw taskError(`重复的任务 id: ${item.id}`);
      // 无 ID 的列表和大纲仅有位置编号，为不同项目分配稳定的本地 ID。
      const id = item.generatedId
        ? "tsk_auto_" + crypto.createHash("sha256").update(JSON.stringify([projectId, item.id, item.title])).digest("hex").slice(0, 24)
        : item.id;
      ids.set(item.id, id);
    }
    if (new Set(ids.values()).size !== ids.size) throw taskError("导入任务 id 冲突");
    const resolveId = id => ids.get(id) ?? id;
    const now = new Date().toISOString();
    const downgraded = [];
    for (const item of incomingTasks) {
      const id = resolveId(item.id);
      const prev = tasks.get(id);
      if (prev && prev.projectId !== projectId) throw taskError(`任务 id 已被其他工程使用: ${id}`, 409);
      const gate = gateImportedTaskStatus(item.status, prev);
      if (!VALID_STATUSES.has(gate.status)) throw taskError(`任务状态无效: ${id}`);
      if (prev && hasActiveWork(prev) && prev.status !== gate.status) {
        throw taskError(`不能通过导入更改执行中任务的状态: ${id}`, 409);
      }
      const contract = item.contract ?? item;
      const mergedContract = { goal: contract.goal || prev?.contract?.goal || item.title };
      for (const key of CONTRACT_LIST_FIELDS) {
        mergedContract[key] = contract[key]?.length ? contract[key] : (prev?.contract?.[key] || []);
      }
      const { taskDifficulty: nextDifficulty, taskDirection: nextDirection } = taskScoring(item);
      next.set(id, {
        id, projectId, parentId: resolveId(item.parentId) || null,
        kind: prev?.kind || "code", title: item.title, status: gate.status,
        dependsOn: (item.dependsOn || []).map(resolveId),
        difficulty: nextDifficulty,
        direction: nextDirection,
        contract: mergedContract,
        assignee: prev?.assignee || null, assigneeRef: prev?.assigneeRef || null,
        activeRunId: prev?.activeRunId || null, runs: prev?.runs || [],
        evidence: prev?.evidence || null,
        ...((item.completionSource || prev?.completionSource)
          ? { completionSource: item.completionSource || prev.completionSource }
          : {}),
        ...((item.completionMeta || prev?.completionMeta)
          ? { completionMeta: item.completionMeta || prev.completionMeta }
          : {}),
        createdAt: prev?.createdAt || now, updatedAt: now,
      });
      if (gate.gated) downgraded.push({
        id, title: item.title, from: "done", to: gate.status, reason: gate.reason, hadEvidence: gate.hadEvidence,
      });
    }
    const removed = existing.filter(t => !next.has(t.id));
    const active = removed.find(hasActiveWork);
    if (active) throw taskError(`请先停止或撤回执行中的任务再替换: ${active.id}`, 409);

    const candidateList = [...next.values()];
    const check = validateTaskGraph(candidateList);
    if (!check.ok) throw taskError(check.errors.join("; "));
    unlockSatisfiedTasks(candidateList);
    return {
      candidateList, removed, progress: computeTreeProgress(candidateList),
      gate: { enforced: true, downgradedCount: downgraded.length, downgraded },
    };
  }

  /** 将解析出的工程树安全应用到指定工程并同步输出可视化任务树 HTML（严格限定在工程目录内） */
  function applyProjectTree(
    projectId,
    {
      tasks: incomingTasks = [],
      mode = "merge",
      summary = "",
      generatedBy = "AI",
      source = "ai",
      writeHtml = true,
      htmlFilename = "",
      boundHtmlPath = "",
      sourceHtmlPath = "",
    } = {}
  ) {
    const project = projects.get(projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });

    const { candidateList, removed, progress, gate } = prepareProjectTree(projectId, incomingTasks, mode);

    const targetFilename = htmlFilename || project.treeHtmlRelPath || "project-tree.html";
    let htmlInfo = null;
    if (writeHtml) {
      markSelfTreeHtmlWrite(projectId);
      htmlInfo = writeProjectTreeHtmlFile(project, {
        tasks: candidateList,
        progress,
        summary,
        generatedBy,
        filename: targetFilename,
      });
      rememberProjectTreeHtml(project, {
        targetPath: htmlInfo.filePath,
        relPath: htmlInfo.relPath,
        sourcePath: sourceHtmlPath || project.treeHtmlSourcePath || htmlInfo.filePath,
      });
    } else if (boundHtmlPath) {
      rememberProjectTreeHtml(project, {
        targetPath: boundHtmlPath,
        relPath: htmlFilename || path.relative(project.rootPath, boundHtmlPath),
        sourcePath: sourceHtmlPath || boundHtmlPath,
      });
    }

    // 写 HTML 也可能失败，成功后才提交。已有节点保持原引用，避免正在运行的回调丢失更新。
    for (const old of removed) {
      interactionBroker.invalidateDelivery(old.id);
      tasks.delete(old.id);
    }
    for (const task of candidateList) {
      const current = tasks.get(task.id);
      if (current) {
        const from = current.status;
        Object.assign(current, task);
        // Map 更新已有键不会改变顺序。替换导入按候选树重排，保留运行中的对象引用。
        if (mode === "replace") {
          tasks.delete(task.id);
          tasks.set(task.id, current);
        }
        if (from !== current.status) taskSupervisor.onTransition(current, from, {});
      } else tasks.set(task.id, task);
    }
    migrateTaskAssignees();
    const treeHtml = getProjectTreeHtmlInfo(project);
    persist({
      type: "project_tree.synced",
      projectId,
      mode,
      source,
      taskCount: candidateList.length,
      htmlRelPath: treeHtml?.effectiveRelPath || null,
      htmlPath: treeHtml?.path || null,
      gate,
    });
    onEvent?.("task.updated", {
      projectId,
      tasks: candidateList,
      progress,
      htmlRelPath: treeHtml?.effectiveRelPath || null,
      treeHtml,
      gate,
    });

    return {
      ok: true,
      mode,
      source,
      summary,
      taskCount: candidateList.length,
      tasks: candidateList,
      progress,
      gate,
      htmlRelPath: htmlInfo?.relPath || project.treeHtmlRelPath || "project-tree.html",
      htmlPath: htmlInfo?.filePath || project.treeHtmlPath || null,
      treeHtml,
    };
  }

  /** 安全解析工程目录内或本机 $HOME 选中的 HTML 文件为工程进度树结构（供预览与导入共用） */
  function resolveAndParseHtmlTreeFile(
    projectId,
    { htmlPath = "project-tree.html", mode = "replace", allowHomeAbsolute = false } = {}
  ) {
    const project = projects.get(projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });

    const rawPath = String(htmlPath || "project-tree.html").trim();
    if (allowHomeAbsolute && path.isAbsolute(rawPath)) {
      const rawHome = path.resolve(os.homedir());
      const realHome = fs.realpathSync(rawHome);
      const candidate = path.resolve(rawPath);
      const insideLexical = (p, base) => p === base || p.startsWith(`${base}${path.sep}`);
      if (!insideLexical(candidate, realHome) && !insideLexical(candidate, rawHome)) {
        throw Object.assign(new Error("拒绝导入：所选 HTML 文件超出当前用户主目录 ($HOME) 边界"), { statusCode: 403 });
      }
      const ext = path.extname(candidate).toLowerCase();
      if (ext !== ".html" && ext !== ".htm") {
        throw Object.assign(new Error("拒绝导入：仅支持选择 .html / .htm 文件解析工程进度树"), { statusCode: 403 });
      }
      if (!fs.existsSync(candidate)) {
        throw Object.assign(new Error(`所选 HTML 文件不存在：${candidate}`), { statusCode: 404 });
      }
      const realTarget = fs.realpathSync(candidate);
      if (realTarget !== realHome && !realTarget.startsWith(`${realHome}${path.sep}`)) {
        throw Object.assign(new Error("拒绝导入：符号链接超出当前用户主目录 ($HOME) 边界"), { statusCode: 403 });
      }
      if (!fs.statSync(realTarget).isFile()) {
        throw Object.assign(new Error("所选路径不是文件"), { statusCode: 400 });
      }
      const rawHtml = fs.readFileSync(realTarget, "utf8");
      const parsed = parseProjectTreeOutput(rawHtml, { defaultMode: mode });
      if (!parsed.ok) {
        throw Object.assign(new Error(parsed.error), { statusCode: 400 });
      }
      const fileName = path.basename(realTarget);
      return {
        parsed,
        fileName,
        resolvedPath: realTarget,
        writeHtml: true,
      };
    }

    const checked = assertPathInsideWorkspace(project.rootPath, rawPath);
    if (!fs.existsSync(checked.targetPath)) {
      throw Object.assign(new Error(`工程目录内尚未找到工程树 HTML 文件：${checked.relPath}`), { statusCode: 404 });
    }
    const parsed = parseProjectTreeOutput("", {
      projectRoot: project.rootPath,
      htmlPath: checked.relPath,
      defaultMode: mode,
    });
    if (!parsed.ok) {
      throw Object.assign(new Error(parsed.error), { statusCode: 400 });
    }
    return {
      parsed,
      fileName: checked.relPath,
      resolvedPath: checked.targetPath,
      writeHtml: false,
    };
  }

  /** 仅解析 HTML 文件并生成工作项目任务树预览（不写入也不修改当前工程任务树） */
  function previewProjectTreeFromHtml(
    projectId,
    { htmlPath = "", mode = "replace", allowHomeAbsolute = false } = {}
  ) {
    const project = projects.get(projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    let effectiveHtmlPath = String(htmlPath || "").trim();
    let effectiveAllowHome = Boolean(allowHomeAbsolute);
    if (!effectiveHtmlPath) {
      const discovered = discoverProjectTreeHtml(project);
      if (discovered?.absPath) {
        const realRoot = fs.realpathSync(path.resolve(project.rootPath));
        const realDiscovered = fs.existsSync(discovered.absPath)
          ? fs.realpathSync(discovered.absPath)
          : path.resolve(discovered.absPath);
        const relFromRoot = path.relative(realRoot, realDiscovered);
        const insideWorkspace = Boolean(relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot));
        effectiveHtmlPath = insideWorkspace ? relFromRoot : realDiscovered;
        effectiveAllowHome = !insideWorkspace;
      } else {
        effectiveHtmlPath = project.treeHtmlRelPath || "project-tree.html";
      }
    }
    const { parsed, fileName, resolvedPath } = resolveAndParseHtmlTreeFile(projectId, {
      htmlPath: effectiveHtmlPath,
      mode,
      allowHomeAbsolute: effectiveAllowHome,
    });
    const { candidateList, progress, gate } = prepareProjectTree(projectId, parsed.tasks, parsed.mode);
    const previewTasks = candidateList.map(({ id, parentId, title, status, dependsOn, contract }) =>
      ({ id, parentId, title, status, dependsOn, contract }));
    return {
      ok: true,
      fileName,
      htmlPath: resolvedPath,
      mode: parsed.mode,
      source: parsed.source,
      summary: parsed.summary || `预览 ${fileName}`,
      taskCount: previewTasks.length,
      tasks: previewTasks,
      progress,
      gate,
    };
  }

  /** 从工程目录内或本机 $HOME 选中的 HTML 辅助文件重新解析并同步工程进度树，并记住该任务树地址 */
  function importProjectTreeFromHtml(
    projectId,
    { htmlPath = "", mode = "replace", allowHomeAbsolute = false } = {}
  ) {
    const project = projects.get(projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    let effectiveHtmlPath = String(htmlPath || "").trim();
    let effectiveAllowHome = Boolean(allowHomeAbsolute);
    if (!effectiveHtmlPath) {
      const discovered = discoverProjectTreeHtml(project);
      if (discovered?.absPath) {
        const realRoot = fs.realpathSync(path.resolve(project.rootPath));
        const realDiscovered = fs.existsSync(discovered.absPath)
          ? fs.realpathSync(discovered.absPath)
          : path.resolve(discovered.absPath);
        const relFromRoot = path.relative(realRoot, realDiscovered);
        const insideWorkspace = Boolean(relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot));
        effectiveHtmlPath = insideWorkspace ? relFromRoot : realDiscovered;
        effectiveAllowHome = !insideWorkspace;
      } else {
        effectiveHtmlPath = project.treeHtmlRelPath || "project-tree.html";
      }
    }
    const { parsed, fileName, resolvedPath, writeHtml } = resolveAndParseHtmlTreeFile(projectId, {
      htmlPath: effectiveHtmlPath,
      mode,
      allowHomeAbsolute: effectiveAllowHome,
    });
    // 若所选 HTML 位于当前工程目录内，直接记住其原始地址；若位于工程外 $HOME，写入工程内 project-tree.html 供 AI 安全修改并记录来源路径
    const realRoot = fs.realpathSync(path.resolve(project.rootPath));
    const relFromRoot = path.relative(realRoot, resolvedPath);
    const isInsideWorkspace = Boolean(relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot));

    return applyProjectTree(projectId, {
      tasks: parsed.tasks,
      mode: parsed.mode,
      summary: parsed.summary || `从 ${fileName} 导入`,
      generatedBy: fileName,
      source: parsed.source,
      writeHtml: !isInsideWorkspace && writeHtml,
      htmlFilename: isInsideWorkspace ? relFromRoot : "project-tree.html",
      boundHtmlPath: isInsideWorkspace ? resolvedPath : "",
      sourceHtmlPath: resolvedPath,
    });
  }

  /** 从已记住或自动发现的任务树 HTML 地址刷新客户端任务树（AI 修改 HTML 文件后自动或手动触发） */
  function refreshProjectTreeFromBoundHtml(
    projectId,
    { mode = "replace", force = true, trigger = "manual", allowUnbound = false } = {}
  ) {
    const project = projects.get(projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    const discovered = discoverProjectTreeHtml(project);
    const candidateRel = discovered?.relPath || project.treeHtmlRelPath || "project-tree.html";
    const candidateAbs = discovered?.absPath || project.treeHtmlPath || path.join(project.rootPath, candidateRel);
    const sourceAbs = project.treeHtmlSourcePath || discovered?.sourcePath || "";

    // 优先检查工作区内绑定/发现的 HTML；若工程外来源 HTML 比工作区内更新，也可同步过来
    let targetPath = candidateAbs;
    let allowHomeAbsolute = false;
    if (!fs.existsSync(targetPath) && sourceAbs && fs.existsSync(sourceAbs)) {
      targetPath = sourceAbs;
      allowHomeAbsolute = true;
    } else if (sourceAbs && sourceAbs !== candidateAbs && fs.existsSync(sourceAbs) && fs.existsSync(candidateAbs)) {
      const srcMtime = fs.statSync(sourceAbs).mtimeMs;
      const wsMtime = fs.statSync(candidateAbs).mtimeMs;
      if (srcMtime > wsMtime && srcMtime > (project.treeHtmlMtimeMs || 0)) {
        targetPath = sourceAbs;
        allowHomeAbsolute = true;
      }
    }

    if (!fs.existsSync(targetPath)) {
      const treeHtml = getProjectTreeHtmlInfo(project);
      if (allowUnbound) {
        return {
          ok: true,
          refreshed: false,
          unchanged: false,
          unbound: true,
          trigger,
          reason: `尚未绑定任务树 HTML，请先点击「导入 HTML」或「预览 HTML」选择任务树文件`,
          treeHtml,
        };
      }
      throw Object.assign(new Error(`尚未找到已绑定的任务树 HTML 文件：${candidateRel}，请先导入或生成任务树`), { statusCode: 404 });
    }

    const curMtime = fs.statSync(targetPath).mtimeMs;
    if (!force && project.treeHtmlMtimeMs && curMtime <= project.treeHtmlMtimeMs) {
      return {
        ok: true,
        refreshed: false,
        unchanged: true,
        unbound: false,
        trigger,
        htmlPath: targetPath,
        htmlRelPath: candidateRel,
        treeHtml: getProjectTreeHtmlInfo(project),
      };
    }

    const realRoot = fs.realpathSync(path.resolve(project.rootPath));
    const realTarget = fs.realpathSync(targetPath);
    const relFromRoot = path.relative(realRoot, realTarget);
    const isInsideWorkspace = Boolean(relFromRoot && !relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot));

    const res = importProjectTreeFromHtml(projectId, {
      htmlPath: isInsideWorkspace ? relFromRoot : realTarget,
      mode,
      allowHomeAbsolute: !isInsideWorkspace || allowHomeAbsolute,
    });
    onEvent?.("project.tree_refreshed", {
      projectId,
      trigger,
      taskCount: res.taskCount,
      progress: res.progress,
      htmlRelPath: res.htmlRelPath,
      htmlPath: res.htmlPath,
      treeHtml: res.treeHtml,
      gate: res.gate,
    });
    return { ...res, refreshed: true, unchanged: false, unbound: false, trigger };
  }

  function getProjectTreeHtmlFile(projectId, { htmlPath = "" } = {}) {
    const project = projects.get(projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    const effectivePath = String(htmlPath || project.treeHtmlRelPath || "project-tree.html").trim();
    const checked = assertPathInsideWorkspace(project.rootPath, effectivePath);
    if (!fs.existsSync(checked.targetPath)) {
      // 若尚未生成，按当前任务树即时渲染并写入工程目录内
      const { tasks: curTasks, progress } = listProjectTasks(projectId);
      markSelfTreeHtmlWrite(projectId);
      const written = writeProjectTreeHtmlFile(project, {
        tasks: curTasks,
        progress,
        summary: `${project.name} 实时工程进度树`,
        generatedBy: "ProjectShow",
        filename: effectivePath,
      });
      rememberProjectTreeHtml(project, { targetPath: written.filePath, relPath: written.relPath });
      return { filePath: written.filePath, relPath: written.relPath, html: fs.readFileSync(written.filePath, "utf8") };
    }
    return {
      filePath: checked.targetPath,
      relPath: checked.relPath,
      html: fs.readFileSync(checked.targetPath, "utf8"),
    };
  }

  /** 执行真实命令对话（系统命令 / L4 API 直连 / L3 CLI 真实调用 / L1 GUI 桌面连接直推 + 工作区锁定 + 工程树生成/修改） */
  /** 秘书只读步骤通道：直连目标成员对话适配器，彻底跳过 git worktree 创建 */
  async function executeDirectMemberRead({
    project = null,
    task = null,
    member,
    prompt,
    fileRefs = [],
    timeoutMs = 45_000,
    signal = null,
  } = {}) {
    const cwd = project?.rootPath || process.cwd();
    const { systemPrompt, fullPrompt } = buildWorkspacePrompt({
      project,
      selectedTask: task,
      activeWorktree: "",
      mode: "discuss",
      fileRefs,
      treeIntent: null,
      existingTasks: project ? listProjectTasks(project.id).tasks : [],
      fileTreeNodes: [],
      userBody: prompt,
    });

    if (member.kind === "api") {
      const res = await sendApiChat(member, secretVault.getKey(member.id), {
        systemPrompt,
        messages: [{ role: "user", content: prompt }],
        timeoutMs,
        signal,
      });
      if (res.ok && res.usage) {
        tokenLedger.recordUsage({
          requestId: res.requestId,
          workspaceId: project?.workspaceId || "",
          workspaceName: project?.workspaceName || "",
          projectId: project?.id || "unassigned",
          projectName: project?.name || "未选工程",
          cwd,
          taskId: task?.id || "",
          channel: "api",
          client: member.name,
          memberId: member.id,
          memberName: member.name,
          isSecretary: false,
          provider: res.provider,
          model: res.model || member.model,
          thinkingLevel: res.thinkingLevel || member.thinkingLevel,
          phase: "read_step",
          usage: res.usage,
          latencyMs: res.latencyMs,
        });
      }
      return res;
    }

    if (member.kind === "cli") {
      const res = await sendCliChat(member, {
        prompt,
        systemPrompt,
        mode: "discuss",
        cwd,
        timeoutMs,
        signal,
      });
      const isAuthErr = !res.ok && /MISSING_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED|Authentication required/i.test(res.error || "");
      if (isAuthErr && member.launchTarget) {
        return pushToGuiClient(member, {
          prompt: fullPrompt,
          autoSend: true,
          waitForReply: true,
          dryRun: dryRunLaunch,
          timeoutMs: Math.max(45_000, timeoutMs),
          signal,
        });
      }
      return res;
    }

    if (member.kind === "gui") {
      return pushToGuiClient(member, {
        prompt: fullPrompt,
        autoSend: true,
        waitForReply: true,
        dryRun: dryRunLaunch,
        timeoutMs: Math.max(50_000, timeoutMs),
        signal,
      });
    }

    return { ok: false, error: `@${member.name} 为 L2 MCP 通道，不支持对话调研` };
  }

  /** 秘书写入步骤通道：在隔离 git worktree 内执行，并强制采集 git diff 变更实证 */
  async function executeIsolatedMemberWrite({
    project = null,
    task = null,
    member,
    prompt,
    allowedPaths = [],
    forbiddenPaths = [],
    timeoutMs = 90_000,
    signal = null,
  } = {}) {
    if (!project || !task) {
      return { ok: false, error: "写入步骤需要关联一个已登记的本机工程与任务节点" };
    }
    throwIfAborted(signal);
    assertMemberEnabled(memberRegistry.get(member?.id) || member);
    let run = (task.runs || []).find((r) => r.id === task.activeRunId) || (task.runs || [])[(task.runs || []).length - 1] || null;
    const usable = Boolean(run && run.worktreePath && fs.existsSync(run.worktreePath));
    if (!usable) {
      if (task.status === "draft") transitionTask(task.id, "ready");
      run = dispatchWorktreeRun(task.id, { clientId: member.id }).run;
    }

    const workDir = run.worktreePath;
    const { systemPrompt, fullPrompt } = buildWorkspacePrompt({
      project,
      selectedTask: task,
      activeWorktree: workDir,
      mode: "develop",
      fileRefs: [],
      treeIntent: null,
      existingTasks: listProjectTasks(project.id).tasks,
      fileTreeNodes: [],
      userBody: prompt,
    });

    let execRes = { ok: false, error: "未支持通道" };
    if (member.kind === "api") {
      execRes = await sendApiChat(member, secretVault.getKey(member.id), {
        systemPrompt,
        messages: [{ role: "user", content: prompt }],
        maxTokens: 2000,
        timeoutMs,
        signal,
      });
      if (execRes.ok && execRes.usage) {
        tokenLedger.recordUsage({
          requestId: execRes.requestId,
          workspaceId: project.workspaceId || "",
          workspaceName: project.workspaceName || "",
          projectId: project.id,
          projectName: project.name,
          cwd: workDir,
          worktreePath: workDir,
          taskId: task?.id || "",
          runId: run?.id || "",
          channel: "api",
          client: member.name,
          memberId: member.id,
          memberName: member.name,
          isSecretary: false,
          provider: execRes.provider,
          model: execRes.model || member.model,
          thinkingLevel: execRes.thinkingLevel || member.thinkingLevel,
          phase: "write_step",
          usage: execRes.usage,
          latencyMs: execRes.latencyMs,
        });
      }
    } else if (member.kind === "cli") {
      execRes = await sendCliChat(member, {
        prompt,
        systemPrompt,
        mode: "develop",
        cwd: workDir,
        timeoutMs,
        signal,
      });
    } else if (member.kind === "gui") {
      execRes = await pushToGuiClient(member, {
        prompt: fullPrompt,
        autoSend: true,
        waitForReply: true,
        dryRun: dryRunLaunch,
        timeoutMs: Math.max(60_000, timeoutMs),
        signal,
      });
    }

    const effAllowed = allowedPaths?.length ? allowedPaths : (task.contract?.allowedPaths || []);
    const effForbidden = forbiddenPaths?.length ? forbiddenPaths : (task.contract?.forbiddenPaths || []);
    const diffScope = collectDiffAndScope(workDir, {
      baseCommit: run.baseCommit,
      allowedPaths: effAllowed,
      forbiddenPaths: effForbidden,
    });
    task.evidence = { ...(task.evidence || {}), ...diffScope, verifiedAt: new Date().toISOString() };

    return {
      ...execRes,
      worktreePath: workDir,
      branch: run.branch,
      diffScope,
    };
  }

  const secretary = createSecretaryEngine({
    dataDir,
    secretVault,
    tokenLedger,
    onEvent,
    onAudit: (ev) => storage.appendEvent(ev),
    deps: {
      getProject: (id) => projects.get(id) || null,
      listProjects,
      listProjectTasks,
      getTask: (id) => tasks.get(id) || null,
      createTask,
      assignTask,
      dispatchTaskToMember,
      editDockTask(task, action, value) {
        if (action === "rename") task.title = value;
        else task.contract.goal = value;
        task.updatedAt = new Date().toISOString();
        persist({ type: "task.updated", projectId: task.projectId, taskId: task.id, source: "local-command", action });
        onEvent?.("task.updated", { projectId: task.projectId, task });
      },
      listMembers: () => memberRegistry.list(),
      resolveMember: (ref) => resolveMemberRef(ref),
      appendChatMessage,
      executeDirectMemberRead,
      executeIsolatedMemberWrite,
      mergeTools,
      workspaceTools: {
        list: () => workspaceToolRegistry.list(),
        call: (name, args) => workspaceToolRegistry.call(name, args),
      },
    },
  });

  function throwIfAborted(signal) {
    if (!signal?.aborted) return;
    const err = new Error("命令已停止");
    err.name = "AbortError";
    err.stopped = true;
    err.statusCode = 499;
    throw err;
  }

  /** 对话框指令外壳：统一登记 commandId / AbortController，停止时中断底层 API / CLI / GUI 调用 */
  async function executeCommand({
    projectId = null,
    message,
    mode = "discuss",
    selectedTaskId = null,
    timeoutMs,
    guiAutoSend = true,
    delegationRequested = false,
    liveUiContext = {},
    bypassSecretary = false,
    commandId: requestedCommandId = "",
  } = {}) {
    const commandId = requestedCommandId || `cmd_${crypto.randomBytes(5).toString("hex")}`;
    // Guard even direct handoffs before broadcasting a command label,
    // parsing file references or honoring bypassSecretary.
    const text = String(message || "").trim();
    if (safetyViolation(text)) {
      const { result } = await secretary.intercept({ projectId, selectedTaskId, mode, message: text });
      return { ...result, commandId };
    }
    const label = scrubSecrets(text).slice(0, 60) || "对话框指令";
    let run = null;
    try {
      run = commandRuns.begin({ id: commandId, projectId, label, mode });
    } catch (err) {
      if (err?.statusCode === 409) return { ok: false, commandId, error: err.message, statusCode: 409 };
      throw err;
    }

    try {
      const result = await executeCommandCore({
        projectId,
        message,
        mode,
        selectedTaskId,
        timeoutMs,
        guiAutoSend,
        delegationRequested,
        liveUiContext,
        bypassSecretary,
        commandId,
        signal: run.signal,
      });

      if (run.signal.aborted) {
        const replyMessage = appendChatMessage({
          projectId,
          role: "system",
          sender: "ProjectShow · 已停止",
          channel: "command_stopped",
          mode,
          taskId: selectedTaskId || null,
          commandId,
          ok: false,
          text: "已停止本次请求。已接收到的部分输出保留在对话中；已创建的 Worktree 半成品不会被删除。",
        });
        return {
          ok: false,
          stopped: true,
          commandId,
          reason: run.stopReason || "user_stopped",
          parsed: result?.parsed || null,
          userMessage: result?.userMessage || null,
          replyMessage,
        };
      }
      return { ...result, commandId };
    } catch (err) {
      if (run.signal.aborted || err?.name === "AbortError") {
        const replyMessage = appendChatMessage({
          projectId,
          role: "system",
          sender: "ProjectShow · 已停止",
          channel: "command_stopped",
          mode,
          taskId: selectedTaskId || null,
          commandId,
          ok: false,
          text: "已停止本次请求。已接收到的部分输出保留在对话中；已创建的 Worktree 半成品不会被删除。",
        });
        return {
          ok: false,
          stopped: true,
          commandId,
          reason: run.stopReason || "user_stopped",
          userMessage: null,
          replyMessage,
        };
      }
      commandRuns.finish(commandId, { status: "failed", ok: false });
      throw err;
    } finally {
      commandRuns.finish(commandId);
    }
  }

  function stopCommand(commandId, reason = "user_stopped") {
    return commandRuns.stop(commandId, reason);
  }

  function listRunningCommands() {
    return commandRuns.list();
  }

  async function executeCommandCore({
    projectId = null,
    message,
    mode = "discuss",
    selectedTaskId = null,
    timeoutMs,
    guiAutoSend = true,
    delegationRequested = false,
    liveUiContext = {},
    bypassSecretary = false,
    commandId = null,
    signal = null,
  } = {}) {
    const trimmedMessage = String(message || "").trim();
    if (!trimmedMessage) {
      throw Object.assign(new Error("请输入消息内容后再发送"), { statusCode: 400 });
    }
    throwIfAborted(signal);
    const parsed = commandRouter.parse(trimmedMessage, { mode, selectedTaskId });
    const project = projectId ? projects.get(projectId) : null;
    const selectedTask = selectedTaskId ? tasks.get(selectedTaskId) : null;
    const selectedAttempt = selectedTask?.supervision?.attemptId;

    if (parsed.treeIntent && !project) {
      throw Object.assign(new Error("触发「工程树」关键字前，请先选择或登记一个本机工程文件夹"), { statusCode: 400 });
    }

    // 校验所有 #引用文件 均位于当前选中工程文件夹内（防止工作区逃逸）
    if (project && parsed.fileRefs?.length) {
      for (const ref of parsed.fileRefs) {
        assertPathInsideWorkspace(project.rootPath, ref);
      }
    }

    // M6-P0 秘书中间层前置拦截（显式 @成员 0ms 直通；@秘书 或开启秘书的无 @ 消息进入 L1）
    let preCreatedUserMsg = null;
    if (!bypassSecretary) {
      const intercepted = await secretary.intercept({
        projectId,
        message: trimmedMessage,
        parsedCommand: parsed,
        mode: parsed.mode,
        selectedTaskId,
        delegationRequested: Boolean(delegationRequested),
        liveUiContext,
        commandId,
        signal,
        appendUserMessage: (senderLabel) =>
          appendChatMessage({
            projectId,
            role: "user",
            sender: senderLabel,
            mode: parsed.mode,
            taskId: selectedTask?.id || null,
            commandId,
            ok: true,
            text: trimmedMessage,
          }),
      });
      if (intercepted.handled) {
        return intercepted.result;
      }
      if (intercepted.preCreatedUserMessage) {
        preCreatedUserMsg = intercepted.preCreatedUserMessage;
      }
    }

    const userMessage = preCreatedUserMsg || appendChatMessage({
      projectId,
      role: "user",
      sender: parsed.memberName ? `你 → @${parsed.memberName}` : "你",
      memberId: parsed.memberId || null,
      memberKind: parsed.memberKind || null,
      mode: parsed.mode,
      taskId: selectedTask?.id || null,
      commandId,
      ok: true,
      text: String(message || "").trim(),
    });

    if (parsed.routeType === "system_command" && parsed.action === "create_feature_draft") {
      if (!projectId) throw Object.assign(new Error("请先选择或登记工程后再创建 @新功能"), { statusCode: 400 });
      const title = parsed.body || "未命名新功能";
      const task = createTask(projectId, {
        title: title.length > 24 ? `${title.slice(0, 24)}…` : title,
        status: "draft",
        contract: { goal: title, contextFiles: parsed.fileRefs },
      });
      const replyMessage = appendChatMessage({
        projectId,
        taskId: task.id,
        role: "system",
        sender: "ProjectShow 编排器",
        channel: "system_command",
        mode: parsed.mode,
        text: `已创建草稿任务节点「${task.title}」(${task.id})，可在进度树中确认契约并派工。`,
      });
      return { ok: true, parsed, actionResult: { createdTask: task }, userMessage, replyMessage };
    }

    if (parsed.routeType === "system_command" && parsed.action === "create_checkpoint") {
      if (!selectedTaskId) throw Object.assign(new Error("请先选中一个带有 worktree 的任务"), { statusCode: 400 });
      const cp = checkpointTaskRun(selectedTaskId);
      const replyMessage = appendChatMessage({
        projectId,
        role: "system",
        sender: "ProjectShow 编排器",
        channel: "system_command",
        mode: parsed.mode,
        taskId: selectedTaskId,
        text: `已为任务创建轻量检查点：${cp.ref}`,
      });
      return { ok: true, parsed, actionResult: { checkpoint: cp }, userMessage, replyMessage };
    }

    if (parsed.routeType === "system_command" && parsed.action === "view_diff") {
      if (!selectedTaskId) throw Object.assign(new Error("请先选中一个带有 worktree 的任务"), { statusCode: 400 });
      const scope = verifyTaskScope(selectedTaskId);
      const replyMessage = appendChatMessage({
        projectId,
        role: "system",
        sender: "ProjectShow 编排器",
        channel: "system_command",
        mode: parsed.mode,
        taskId: selectedTaskId,
        text: `变更文件（${scope.changedFiles.length}）：${scope.changedFiles.join(", ") || "无"}\n越界文件（${scope.outOfScopeFiles.length}）：${scope.outOfScopeFiles.join(", ") || "无"}`,
      });
      return { ok: true, parsed, actionResult: { scope }, userMessage, replyMessage };
    }

    // 统一解析目标成员（含显式 @成员 与 未加 @ 时的默认总规划 AI）
    const targetMember = parsed.memberId ? memberRegistry.get(parsed.memberId) : null;
    if (targetMember && parsed.mode === "develop") assertMemberEnabled(targetMember);
    if (!targetMember) {
      const hasAnyMember = memberRegistry.list().length > 0;
      const text = hasAnyMember
        ? `未找到可调用的 AI 成员（目标：${parsed.memberName || "未指定"}）。请输入 @ 选择已配置的 L3 CLI、L1 GUI 或 L4 API Key 成员。`
        : "当前尚未配置任何 AI 成员。请先点击右上角「设置」添加 L3 CLI、L1 GUI 或 L4 API Key 成员后，再开始对话或派工。";
      const replyMessage = appendChatMessage({
        projectId,
        role: "system",
        sender: hasAnyMember ? "ProjectShow 路由" : "ProjectShow 引导",
        channel: hasAnyMember ? "unrouted" : "cold_start_guide",
        mode: parsed.mode,
        taskId: selectedTaskId,
        ok: false,
        text,
      });
      return {
        ok: false,
        statusCode: hasAnyMember ? 404 : 400,
        coldStart: !hasAnyMember,
        parsed,
        error: replyMessage.text,
        userMessage,
        replyMessage,
      };
    }

    const promptBody = parsed.body || String(message || "").trim();
    const activeRun = selectedTask
      ? (selectedTask.runs || []).find((r) => r.id === selectedTask.activeRunId) ||
        (selectedTask.runs || [])[(selectedTask.runs || []).length - 1]
      : null;
    // 严格锁定工作目录在选中工程文件夹（或其受控 worktree）内
    const workDir = activeRun?.worktreePath || project?.rootPath || process.cwd();
    const existingTasks = project ? listProjectTasks(project.id).tasks : [];
    const fileTreeNodes = project && parsed.treeIntent ? scanProjectFileTree(project.rootPath, { maxDepth: 3 }).nodes : [];

    const { systemPrompt: sysPrompt, fullPrompt: workspaceFullPrompt } = buildWorkspacePrompt({
      project,
      selectedTask,
      activeWorktree: activeRun?.worktreePath || "",
      mode: parsed.mode,
      fileRefs: parsed.fileRefs,
      treeIntent: parsed.treeIntent,
      existingTasks,
      fileTreeNodes,
      userBody: promptBody,
    });

    const treeHtmlRel = project?.treeHtmlRelPath || "project-tree.html";
    const treeHtmlAbs = project ? (project.treeHtmlPath || path.join(project.rootPath, treeHtmlRel)) : "";
    const beforeHtmlMtime = treeHtmlAbs && fs.existsSync(treeHtmlAbs) ? fs.statSync(treeHtmlAbs).mtimeMs : 0;

    function maybeSyncProjectTreeFromReply(replyText, senderLabel) {
      if (!project) return null;
      const htmlWasUpdated =
        Boolean(treeHtmlAbs && fs.existsSync(treeHtmlAbs) && fs.statSync(treeHtmlAbs).mtimeMs > beforeHtmlMtime);
      const scriptMatch = String(replyText || "").match(
        /<script[^>]*id=["']projectshow-(?:task-)?tree["'][^>]*>([\s\S]*?)<\/script>/i
      );
      const hasExplicitTreeScript = Boolean(scriptMatch && /"tasks"\s*:\s*\[/.test(scriptMatch[1]));
      if (!parsed.treeIntent && !htmlWasUpdated && !hasExplicitTreeScript) return null;

      const parsedTree = parseProjectTreeOutput(replyText, {
        projectRoot: project.rootPath,
        htmlPath: htmlWasUpdated ? treeHtmlRel : "",
        defaultMode: parsed.treeIntent?.action === "modify" ? "merge" : "replace",
      });
      if (!parsedTree.ok) {
        return parsed.treeIntent ? { applied: false, error: parsedTree.error } : null;
      }
      // 非显式「工程树」指令且磁盘 HTML 未更新时，仅接受嵌入式 script JSON 数据块，绝不用零散列表覆盖现有任务树
      if (!parsed.treeIntent && !htmlWasUpdated && parsedTree.source !== "script_json") {
        return null;
      }
      const synced = applyProjectTree(project.id, {
        tasks: parsedTree.tasks,
        mode: parsedTree.mode,
        summary:
          parsedTree.summary ||
          `${senderLabel} ${parsed.treeIntent?.action === "modify" ? "修改" : "更新"}的任务树`,
        generatedBy: senderLabel,
        source: parsedTree.source,
        writeHtml: !htmlWasUpdated,
        htmlFilename: treeHtmlRel,
        boundHtmlPath: htmlWasUpdated ? treeHtmlAbs : "",
      });
      return {
        applied: true,
        projectId: project.id,
        mode: synced.mode,
        source: synced.source,
        taskCount: synced.taskCount,
        progress: synced.progress,
        gate: synced.gate,
        htmlRelPath: synced.htmlRelPath,
        htmlPath: synced.htmlPath,
        htmlWasUpdated,
      };
    }

    let selectedReceipt;
    function guiCommandPrompt(prompt) {
      if (parsed.treeIntent || parsed.mode !== "develop" || !selectedTask || !activeRun ||
          (selectedTask.kind || "code") !== "code" || activeTaskDeliveries.has(selectedTask.id)) return prompt;
      selectedReceipt = guiCodeReceipt(selectedTask, activeRun, prompt);
      return selectedReceipt.prompt;
    }

    /** 对话成果一律送入审批中心。 */
    function finalizeTaskDelivery(replyText, { delivery = null } = {}) {
      if (parsed.treeIntent || !selectedTask) return null;
      const curTask = tasks.get(selectedTask.id);
      if (curTask !== selectedTask || curTask.supervision?.attemptId !== selectedAttempt ||
          activeTaskDeliveries.has(curTask.id) || (projectId && curTask.projectId !== projectId)) return null;
      if (curTask.status === "done" || curTask.status === "cancelled" || curTask.supervision?.git) return null;
      if (awaitingGuiReply(delivery) || !String(replyText || "").trim()) return null;
      if (delivery && (curTask.kind || "code") === "code") {
        replyText = selectedReceipt?.accept(replyText);
        if (!replyText) return null;
      }
      if (!curTask.assignee) curTask.assignee = targetMember.name;
      const result = taskSupervisor.feedback(curTask, replyText, targetMember.name);
      return {
        ...result,
        notice: `\n\n🛡 已在审批中心生成「${curTask.title}」的成果审批单，等待用户验收。`,
      };
    }

    // 1. L4 API Key 直连成员
    if (targetMember.kind === "api") {
      const apiKey = secretVault.getKey(targetMember.id);
      const chatRes = await sendApiChat(targetMember, apiKey, {
        systemPrompt: sysPrompt,
        messages: [{ role: "user", content: promptBody }],
        timeoutMs: timeoutMs || 45_000,
        signal,
      });
      if (chatRes.aborted || signal?.aborted) {
        return { ok: false, stopped: true, parsed, chat: chatRes, userMessage, replyMessage: null };
      }
      storage.appendEvent({
        type: "command.api_chat",
        memberId: targetMember.id,
        taskId: selectedTask?.id || null,
        memberName: targetMember.name,
        ok: chatRes.ok,
        latencyMs: chatRes.latencyMs || null,
        usage: chatRes.usage || null,
      });
      if (chatRes.ok && chatRes.usage) {
        tokenLedger.recordUsage({
          requestId: chatRes.requestId,
          workspaceId: project?.workspaceId || "",
          workspaceName: project?.workspaceName || "",
          projectId: project?.id || "unassigned",
          projectName: project?.name || "未选工程",
          cwd: workDir,
          worktreePath: activeRun?.worktreePath || "",
          taskId: selectedTask?.id || "",
          runId: activeRun?.id || "",
          channel: "api",
          client: targetMember.name,
          memberId: targetMember.id,
          memberName: targetMember.name,
          isSecretary: false,
          provider: chatRes.provider,
          model: chatRes.model || targetMember.model,
          thinkingLevel: chatRes.thinkingLevel || targetMember.thinkingLevel,
          phase: "chat",
          usage: chatRes.usage,
          latencyMs: chatRes.latencyMs,
        });
      }
      const treeSync = chatRes.ok ? maybeSyncProjectTreeFromReply(chatRes.reply, `@${targetMember.name}`) : null;
      const taskDelivery = chatRes.ok ? finalizeTaskDelivery(chatRes.reply) : null;
      const suffix =
        (treeSync?.applied
          ? `\n\n✅ 已自动解析并同步 ${treeSync.taskCount} 个工程进度树节点，且已生成辅助 HTML：${treeSync.htmlRelPath}`
          : "") + (taskDelivery?.notice || "");
      const apiRecovery = !chatRes.ok
        ? await maybeBuildChannelRecovery({ projectId, task: selectedTask, member: targetMember, result: chatRes, prompt: promptBody })
        : null;
      const replyMessage = appendChatMessage({
        projectId,
        role: "assistant",
        sender: `@${targetMember.name} · L4 API (${targetMember.model || "api"})`,
        memberId: targetMember.id,
        taskId: selectedTask?.id || null,
        memberKind: "api",
        channel: "api",
        mode: parsed.mode,
        ok: chatRes.ok,
        latencyMs: chatRes.latencyMs || null,
        text: chatRes.ok ? `${chatRes.reply}${suffix}` : `调用失败：${chatRes.error}`,
        treeSync,
        ...(apiRecovery
          ? { secretaryCard: { cardType: "channel_recovery_card", turnId: apiRecovery.turnId, recovery: apiRecovery.recovery } }
          : {}),
      });
      return {
        ok: chatRes.ok,
        parsed,
        chat: chatRes,
        projectTree: treeSync,
        taskDelivery,
        ...(apiRecovery ? { channelRecovery: apiRecovery.recovery, recoveryTurnId: apiRecovery.turnId } : {}),
        userMessage,
        replyMessage,
      };
    }

    // 2. L3 本地 CLI 成员（严格锁定 cwd 与工作区边界，缺凭证时自动带工作区约束切至无切窗 GUI 桥接）
    if (targetMember.kind === "cli") {
      const chatRes = await sendCliChat(targetMember, {
        prompt: promptBody,
        systemPrompt: sysPrompt,
        mode: parsed.mode,
        cwd: workDir,
        timeoutMs: timeoutMs || 90_000,
        signal,
      });
      if (chatRes.aborted || signal?.aborted) {
        return { ok: false, stopped: true, parsed, chat: chatRes, userMessage, replyMessage: null };
      }
      storage.appendEvent({
        type: "command.cli_chat",
        memberId: targetMember.id,
        taskId: selectedTask?.id || null,
        memberName: targetMember.name,
        adapter: chatRes.adapter || null,
        ok: chatRes.ok,
        latencyMs: chatRes.latencyMs || null,
        exitCode: chatRes.exitCode ?? null,
      });

      const isAuthErr = !chatRes.ok && /MISSING_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED|Authentication required/i.test(chatRes.error || "");
      if (isAuthErr && targetMember.launchTarget) {
        const guiPrompt = guiCommandPrompt(project || parsed.treeIntent ? workspaceFullPrompt : promptBody);
        const guiRes = await pushToGuiClient(targetMember, {
          prompt: guiPrompt,
          autoSend: guiAutoSend !== false,
          waitForReply: guiAutoSend !== false,
          dryRun: dryRunLaunch,
          timeoutMs: parsed.treeIntent ? 65_000 : 50_000,
          signal,
        });
        if (guiRes.aborted || signal?.aborted) {
          return { ok: false, stopped: true, parsed, chat: { ...guiRes, fallbackFromCli: true }, userMessage, replyMessage: null };
        }
        storage.appendEvent({
          type: "command.cli_fallback_gui",
          memberId: targetMember.id,
        taskId: selectedTask?.id || null,
          memberName: targetMember.name,
          delivery: guiRes.delivery || null,
          suppressed: Boolean(guiRes.suppressed),
          ok: guiRes.ok,
          latencyMs: guiRes.latencyMs || null,
        });
        if (guiRes.ok && guiRes.suppressed) {
          scheduleGuiCompletionWatcher({
            member: targetMember,
            projectId,
            prompt: guiPrompt,
            mode: parsed.mode,
            senderPrefix: `@${targetMember.name} · 无切窗 GUI 桥接 (CLI 缺凭证自动接管)`,
            onCompleted: (replyText) => {
              const treeSync = maybeSyncProjectTreeFromReply(replyText, `@${targetMember.name}`);
              const taskDelivery = finalizeTaskDelivery(replyText, { delivery: "ax_replied" });
              return { treeSync, taskDelivery };
            },
          });
          return {
            ok: true,
            suppressed: true,
            pendingCompletion: true,
            parsed,
            chat: { ...guiRes, fallbackFromCli: true, cliError: chatRes.error, memberId: targetMember.id },
            projectTree: null,
            taskDelivery: null,
            userMessage,
            replyMessage: null,
          };
        }
        if (guiRes.ok) {
          const treeSync = maybeSyncProjectTreeFromReply(guiRes.reply, `@${targetMember.name}`);
          const taskDelivery = finalizeTaskDelivery(guiRes.reply, { delivery: guiRes.delivery });
          const suffix =
            (treeSync?.applied
              ? `\n\n✅ 已自动解析并同步 ${treeSync.taskCount} 个工程进度树节点，且已生成辅助 HTML：${treeSync.htmlRelPath}`
              : "") + (taskDelivery?.notice || "");
          const replyMessage = appendChatMessage({
            projectId,
            role: "assistant",
            sender: `@${targetMember.name} · 无切窗 GUI 桥接 (CLI 缺凭证自动接管)`,
            memberId: targetMember.id,
        taskId: selectedTask?.id || null,
            memberKind: "gui",
            channel: "gui_bridge",
            delivery: guiRes.delivery || null,
            needsAccessibility: Boolean(guiRes.needsAccessibility),
            bundleId: guiRes.bundleId || null,
            mode: parsed.mode,
            ok: true,
            latencyMs: (chatRes.latencyMs || 0) + (guiRes.latencyMs || 0),
            text: `${guiRes.reply}${suffix}`,
            readyPrompt: guiRes.delivery === "ax_replied" ? null : guiPrompt,
            treeSync,
          });
          return {
            ok: true,
            parsed,
            chat: { ...guiRes, fallbackFromCli: true, cliError: chatRes.error, memberId: targetMember.id },
            projectTree: treeSync,
            taskDelivery,
            userMessage,
            replyMessage,
          };
        }
      }

      const treeSync = chatRes.ok ? maybeSyncProjectTreeFromReply(chatRes.reply, `@${targetMember.name}`) : null;
      const taskDelivery = chatRes.ok ? finalizeTaskDelivery(chatRes.reply) : null;
      const suffix =
        (treeSync?.applied
          ? `\n\n✅ 已自动解析并同步 ${treeSync.taskCount} 个工程进度树节点，且已生成辅助 HTML：${treeSync.htmlRelPath}`
          : "") + (taskDelivery?.notice || "");
      const cliRecovery = !chatRes.ok
        ? await maybeBuildChannelRecovery({ projectId, task: selectedTask, member: targetMember, result: chatRes, prompt: promptBody })
        : null;
      const replyMessage = appendChatMessage({
        projectId,
        role: "assistant",
        sender: `@${targetMember.name} · L3 CLI (${chatRes.adapter || "cli"})`,
        memberId: targetMember.id,
        taskId: selectedTask?.id || null,
        memberKind: "cli",
        channel: `cli:${chatRes.adapter || "cli"}`,
        mode: parsed.mode,
        ok: chatRes.ok,
        latencyMs: chatRes.latencyMs || null,
        text: chatRes.ok ? `${chatRes.reply}${suffix}` : `执行未返回结果：${chatRes.error}`,
        readyPrompt: !chatRes.ok && targetMember.launchTarget ? workspaceFullPrompt : null,
        treeSync,
        ...(cliRecovery
          ? { secretaryCard: { cardType: "channel_recovery_card", turnId: cliRecovery.turnId, recovery: cliRecovery.recovery } }
          : {}),
      });
      return {
        ok: chatRes.ok,
        parsed,
        chat: chatRes,
        projectTree: treeSync,
        taskDelivery,
        ...(cliRecovery ? { channelRecovery: cliRecovery.recovery, recoveryTurnId: cliRecovery.turnId } : {}),
        userMessage,
        replyMessage,
      };
    }

    // 3. L1 独立桌面 GUI 客户端：始终携带工作区边界约束，无切窗静默推送并自动解析工程树
    if (targetMember.kind === "gui") {
      const pushPrompt = guiCommandPrompt(project || selectedTask || parsed.fileRefs?.length || parsed.treeIntent
        ? workspaceFullPrompt
        : promptBody);
      const pushRes = await pushToGuiClient(targetMember, {
        prompt: pushPrompt,
        autoSend: guiAutoSend !== false,
        waitForReply: guiAutoSend !== false,
        dryRun: dryRunLaunch,
        timeoutMs: timeoutMs || (parsed.treeIntent ? 65_000 : 50_000),
        signal,
      });
      if (pushRes.aborted || signal?.aborted) {
        return { ok: false, stopped: true, parsed, chat: { ...pushRes, memberId: targetMember.id }, userMessage, replyMessage: null };
      }

      storage.appendEvent({
        type: "command.gui_push",
        memberId: targetMember.id,
        taskId: selectedTask?.id || null,
        memberName: targetMember.name,
        delivery: pushRes.delivery || null,
        silent: Boolean(pushRes.silent),
        suppressed: Boolean(pushRes.suppressed),
        ok: pushRes.ok,
        needsAccessibility: Boolean(pushRes.needsAccessibility),
        latencyMs: pushRes.latencyMs || null,
      });

      // 后台算法判定 GUI 尚在生成或仅返回无意义中间态内容：不向软件返回无意义气泡，转入后台静默等待任务结束后再回传
      if (pushRes.ok && pushRes.suppressed) {
        scheduleGuiCompletionWatcher({
          member: targetMember,
          projectId,
          prompt: pushPrompt,
          mode: parsed.mode,
          senderPrefix: `@${targetMember.name} · L1 GUI (无切窗实时回传)`,
          onCompleted: (replyText) => {
            const treeSync = maybeSyncProjectTreeFromReply(replyText, `@${targetMember.name}`);
            const taskDelivery = finalizeTaskDelivery(replyText, { delivery: "ax_replied" });
            return { treeSync, taskDelivery };
          },
        });
        return {
          ok: true,
          suppressed: true,
          pendingCompletion: true,
          parsed,
          chat: { ...pushRes, memberId: targetMember.id },
          projectTree: null,
          taskDelivery: null,
          userMessage,
          replyMessage: null,
        };
      }

      const badgeMap = {
        ax_replied: "无切窗实时回传",
        ax_replied_partial: "无切窗回传·生成中",
        ax_pasted_only: "无切窗已填入",
        ax_sent_pending_reply: "无切窗已发送·待回复",
        needs_accessibility: "需刷新辅助功能授权",
      };
      const badge = badgeMap[pushRes.delivery] || (pushRes.ok ? "无切窗桥接" : "无切窗推送失败");
      const treeSync = pushRes.ok ? maybeSyncProjectTreeFromReply(pushRes.reply, `@${targetMember.name}`) : null;
      const taskDelivery = pushRes.ok ? finalizeTaskDelivery(pushRes.reply, { delivery: pushRes.delivery }) : null;
      const suffix =
        (treeSync?.applied
          ? `\n\n✅ 已自动解析并同步 ${treeSync.taskCount} 个工程进度树节点，且已生成辅助 HTML：${treeSync.htmlRelPath}`
          : "") + (taskDelivery?.notice || "");

      const guiRecovery = (!pushRes.ok || pushRes.needsAccessibility || pushRes.delivery === "needs_accessibility")
        ? await maybeBuildChannelRecovery({ projectId, task: selectedTask, member: targetMember, result: pushRes, prompt: pushPrompt })
        : null;
      const replyMessage = appendChatMessage({
        projectId,
        role: "assistant",
        sender: `@${targetMember.name} · L1 GUI (${badge})`,
        memberId: targetMember.id,
        taskId: selectedTask?.id || null,
        memberKind: "gui",
        channel: "gui_bridge",
        delivery: pushRes.delivery || null,
        needsAccessibility: Boolean(pushRes.needsAccessibility),
        bundleId: pushRes.bundleId || null,
        mode: parsed.mode,
        ok: pushRes.ok,
        latencyMs: pushRes.latencyMs || null,
        text: pushRes.ok ? `${pushRes.reply}${suffix}` : `无切窗推送未完成：${pushRes.error}`,
        readyPrompt: pushRes.ok && pushRes.delivery === "ax_replied" ? null : pushPrompt,
        treeSync,
        ...(guiRecovery
          ? { secretaryCard: { cardType: "channel_recovery_card", turnId: guiRecovery.turnId, recovery: guiRecovery.recovery } }
          : {}),
      });
      return {
        ok: pushRes.ok,
        parsed,
        chat: { ...pushRes, memberId: targetMember.id },
        projectTree: treeSync,
        taskDelivery,
        ...(guiRecovery ? { channelRecovery: guiRecovery.recovery, recoveryTurnId: guiRecovery.turnId } : {}),
        userMessage,
        replyMessage,
      };
    }

    // 4. L2 MCP 工具通道（不伪造对话回复）
    const mcpText = `@${targetMember.name} 为 L2 MCP 工具通道，当前仅承载权限审批与工程工具调用，不提供自由对话模型接口。请改用 L3 CLI、L1 GUI 或 L4 API Key 成员进行问答。`;
    storage.appendEvent({
      type: "command.routed",
      routeType: parsed.routeType,
      memberName: targetMember.name,
      mode: parsed.mode,
    });
    const replyMessage = appendChatMessage({
      projectId,
      role: "assistant",
      sender: `@${targetMember.name} · L2 MCP`,
      memberId: targetMember.id,
        taskId: selectedTask?.id || null,
      memberKind: "mcp",
      channel: "mcp_notice",
      mode: parsed.mode,
      ok: true,
      text: mcpText,
    });
    return { ok: true, parsed, chat: { ok: true, channel: "mcp_notice", reply: mcpText }, userMessage, replyMessage };
  }

  // 后台 GUI 任务完成监测器：当推送后目标客户端仍在思考/生成或仅呈现无意义中间态时，后台静默轮询并在确认任务结束后自动回传
  const activeGuiWatchers = new Map();
  async function watchGuiResult(member, prompt, signal, activity) {
    // 每个任务 attempt（或每次手动对话）拥有独立 watcher 槽位，绝不再按 member.id 互相中止。
    const wKey = activity?.watcherKey || `manual:${member.id}`;
    activeGuiWatchers.get(wKey)?.abort();
    const controller = new AbortController();
    activeGuiWatchers.set(wKey, controller);
    try {
      const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      const read = activity ? readGuiTask : readLatestFromGuiClient;
      const useSessionRead = Boolean(activity?.sessionAnchor) && guiMultiWindow &&
        (readGuiTask === readLatestFromGuiClient || Boolean(readGuiSessionTask));
      const readOnce = async (pollSignal) => {
        if (useSessionRead) {
          const sRes = await (readGuiSessionTask || readLatestFromGuiClientSession)(member, {
            sessionAnchor: activity.sessionAnchor, allowPrimaryFallback: Boolean(activity.allowPrimaryFallback),
            maxBlocks: 24, prompt, dryRun: dryRunLaunch, signal: pollSignal,
          });
          if (!sRes?.ok) return { ok: false };
          return {
            ok: true, text: sRes.text || "", suppressed: Boolean(sRes.suppressed),
            completionCheck: sRes.completionCheck,
            delivery: sRes.suppressed ? "ax_sent_pending_reply" : "ax_replied",
          };
        }
        return read(member, { maxBlocks: 24, prompt, dryRun: dryRunLaunch, signal: pollSignal });
      };
      const poll = pollSignal => waitForGuiResult(
        async () => {
          const result = await readOnce(pollSignal);
          if (!activity?.receipt || !result?.ok || result.suppressed) return result;
          if (result.completionCheck?.isTaskCompleted === false || awaitingGuiReply(result.delivery)) return null;
          const text = activity.receipt.accept(result.text);
          return text ? { ...result, text } : null;
        },
        pollSignal, activity ? { interval: guiPolling.interval, attempts: Infinity } : undefined,
      );
      return activity
        ? await waitWithGuiActivity(poll, { ...guiPolling, ...activity, signal: combined })
        : await poll(combined);
    } finally {
      if (activeGuiWatchers.get(wKey) === controller) activeGuiWatchers.delete(wKey);
    }
  }

  function scheduleGuiCompletionWatcher({
    member,
    projectId = null,
    prompt = "",
    mode = "discuss",
    senderPrefix = "",
    onCompleted = null,
  }) {
    if (!member?.id || dryRunLaunch) return;
    watchGuiResult(member, prompt).then(readRes => {
      if (!readRes) return;
      const extra = onCompleted ? onCompleted(readRes.text) : {};
      const treeSync = extra?.treeSync || null;
      const taskDelivery = extra?.taskDelivery || null;
      const suffix =
        (treeSync?.applied
          ? `\n\n✅ 已自动解析并同步 ${treeSync.taskCount} 个工程进度树节点，且已生成辅助 HTML：${treeSync.htmlRelPath}`
          : "") + (taskDelivery?.notice || "");
      appendChatMessage({
        projectId,
        role: "assistant",
        sender: senderPrefix || `@${member.name} · L1 GUI (无切窗实时回传)`,
        memberId: member.id,
        memberKind: "gui",
        channel: "gui_bridge",
        delivery: "ax_replied",
        needsAccessibility: false,
        mode,
        ok: true,
        latencyMs: readRes.latencyMs || null,
        text: `${readRes.text}${suffix}`,
        readyPrompt: null,
        treeSync,
      });
    }).catch(err => {
      if (err.name !== "AbortError") storage.appendEvent({ type: "gui.watch_failed", memberId: member.id, error: scrubSecrets(err.message) });
    });
  }

  async function pushGuiMember(memberId, { prompt, autoSend = true, waitForReply = true, projectId = null } = {}) {
    const member = memberRegistry.get(memberId);
    if (!member) throw Object.assign(new Error(`成员不存在: ${memberId}`), { statusCode: 404 });
    const res = await pushToGuiClient(member, {
      prompt,
      autoSend,
      waitForReply: Boolean(autoSend && waitForReply),
      dryRun: dryRunLaunch,
      timeoutMs: 50_000,
    });
    storage.appendEvent({
      type: "member.gui_push",
      memberId: member.id,
      memberName: member.name,
      delivery: res.delivery || null,
      silent: Boolean(res.silent),
      suppressed: Boolean(res.suppressed),
      ok: res.ok,
      needsAccessibility: Boolean(res.needsAccessibility),
      latencyMs: res.latencyMs || null,
    });
    if (res.ok && res.suppressed) {
      scheduleGuiCompletionWatcher({
        member,
        projectId,
        prompt,
        senderPrefix: `@${member.name} · L1 GUI (无切窗实时回传)`,
      });
      return { ...res, suppressed: true, pendingCompletion: true, replyMessage: null };
    }
    const badgeMap = {
      ax_replied: "无切窗实时回传",
      ax_replied_partial: "无切窗回传·生成中",
      ax_pasted_only: "无切窗已填入",
      ax_sent_pending_reply: "无切窗已发送·待回复",
      needs_accessibility: "需刷新辅助功能授权",
    };
    const badge = badgeMap[res.delivery] || (res.ok ? "无切窗桥接" : "无切窗推送失败");
    const replyMessage = appendChatMessage({
      projectId,
      role: "assistant",
      sender: `@${member.name} · L1 GUI (${badge})`,
      memberId: member.id,
      memberKind: "gui",
      channel: "gui_bridge",
      delivery: res.delivery || null,
      needsAccessibility: Boolean(res.needsAccessibility),
      bundleId: res.bundleId || null,
      ok: res.ok,
      latencyMs: res.latencyMs || null,
      text: res.ok ? res.reply : `无切窗推送未完成：${res.error}`,
      readyPrompt: res.ok && res.delivery === "ax_replied" ? null : prompt,
    });
    return { ...res, replyMessage };
  }

  async function readGuiMemberReply(memberId, { projectId = null, maxBlocks = 20, prompt = "" } = {}) {
    const member = memberRegistry.get(memberId);
    if (!member) throw Object.assign(new Error(`成员不存在: ${memberId}`), { statusCode: 404 });
    const res = await readLatestFromGuiClient(member, { maxBlocks, prompt, dryRun: dryRunLaunch });
    if (!res.ok) {
      return { ok: false, needsAccessibility: Boolean(res.needsAccessibility), error: res.error };
    }
    // 后台算法判定尚未结束或无有效正文：不向软件写入无意义对话气泡
    if (res.suppressed || !res.text) {
      return {
        ok: true,
        suppressed: true,
        message: null,
        completionCheck: res.completionCheck || null,
        blockCount: res.blockCount || 0,
        latencyMs: res.latencyMs || null,
      };
    }
    let treeSync = null;
    if (projectId && projects.has(projectId)) {
      try {
        const refreshed = refreshProjectTreeFromBoundHtml(projectId, {
          mode: "replace",
          force: false,
          trigger: "gui_read",
        });
        if (refreshed?.refreshed) {
          treeSync = {
            applied: true,
            refreshed: true,
            projectId,
            taskCount: refreshed.taskCount,
            htmlRelPath: refreshed.htmlRelPath,
            htmlPath: refreshed.htmlPath,
          };
        }
      } catch {}
      if (!treeSync && /<script[^>]*id=["']projectshow-(?:task-)?tree["']/i.test(String(res.text || ""))) {
        try {
          const parsedTree = parseProjectTreeOutput(res.text, { defaultMode: "replace" });
          if (parsedTree.ok) {
            const synced = applyProjectTree(projectId, {
              tasks: parsedTree.tasks,
              mode: parsedTree.mode,
              summary: parsedTree.summary || `@${member.name} 回复同步任务树`,
              generatedBy: `@${member.name}`,
              source: parsedTree.source,
              writeHtml: true,
            });
            treeSync = {
              applied: true,
              refreshed: true,
              projectId,
              taskCount: synced.taskCount,
              gate: synced.gate,
              htmlRelPath: synced.htmlRelPath,
              htmlPath: synced.htmlPath,
            };
          }
        } catch {}
      }
    }
    const suffix = treeSync?.applied
      ? `\n\n✅ 已同步最新任务树（${treeSync.taskCount} 个节点，来源：${treeSync.htmlRelPath}）。`
      : "";
    const rec = appendChatMessage({
      projectId,
      role: "assistant",
      sender: `@${member.name} · 无切窗读取最新对话`,
      memberId: member.id,
      memberKind: member.kind || "gui",
      channel: "gui_bridge",
      delivery: "ax_read",
      ok: true,
      latencyMs: res.latencyMs || null,
      text: `${res.text}${suffix}`,
      readyPrompt: null,
      treeSync,
    });
    return { ok: true, suppressed: false, message: rec, treeSync, completionCheck: res.completionCheck || null, blockCount: res.blockCount || 0, latencyMs: res.latencyMs || null };
  }

  function importClipboardReply({ memberId = null, projectId = null, textOverride = null } = {}) {
    const member = memberId ? memberRegistry.get(memberId) : null;
    const raw = textOverride !== null ? { ok: true, text: String(textOverride) } : readSystemClipboard();
    if (!raw.ok || !raw.text.trim()) {
      throw Object.assign(new Error(raw.error || "系统剪贴板为空，请先在桌面客户端复制回复内容"), { statusCode: 400 });
    }
    const rec = appendChatMessage({
      projectId,
      role: "assistant",
      sender: member ? `@${member.name} · GUI 回复回传` : "桌面 GUI 回复回传",
      memberId: member?.id || null,
      memberKind: member?.kind || "gui",
      channel: "gui_reply_import",
      ok: true,
      text: raw.text.trim(),
    });
    return { ok: true, message: rec };
  }

  // 启动即恢复/自动绑定任务树 HTML 的文件变更监听；若磁盘任务树比快照更新则自动同步
  const snapshotSavedMs = loaded?.savedAt ? Date.parse(loaded.savedAt) || 0 : 0;
  for (const proj of projects.values()) {
    if (!proj?.rootPath) continue;
    const discovered = discoverProjectTreeHtml(proj);
    if (discovered?.absPath && fs.existsSync(discovered.absPath)) {
      const fileMtimeMs = (() => {
        try { return fs.statSync(discovered.absPath).mtimeMs; } catch { return 0; }
      })();
      const prevMtimeMs = proj.treeHtmlMtimeMs || 0;
      if (!proj.treeHtmlPath) {
        rememberProjectTreeHtml(proj, {
          targetPath: discovered.absPath,
          relPath: discovered.relPath,
          sourcePath: discovered.sourcePath,
        });
      } else {
        ensureTreeHtmlWatcher(proj.id);
      }
      if (fileMtimeMs > Math.max(snapshotSavedMs, prevMtimeMs)) {
        try {
          refreshProjectTreeFromBoundHtml(proj.id, { mode: "replace", force: true, trigger: "startup_sync" });
        } catch {}
      }
    } else if (proj.treeHtmlPath) {
      ensureTreeHtmlWatcher(proj.id);
    }
  }

  // 启动即执行三路对账（持久化档案 vs 真实 OS PID vs Git worktree）
  const reconciliationReport = reconcileOnStartup({
    tasks,
    onDispatch: recordDispatch,
    onTransition: (taskId, nextStatus, ctx) => {
      try {
        transitionTask(taskId, nextStatus, ctx);
      } catch {}
    },
    onAudit: (ev) => storage.appendEvent(ev),
  });
  const lostDispatches = reconciliationReport.filter(entry => entry.action === "dispatch_lost");
  if (lostDispatches.length) {
    persist();
    for (const entry of lostDispatches) {
      onEvent?.("dispatch.lost", { ...entry, dispatchId: entry.attemptId, status: "lost" });
    }
  }

  // 直接信任模式启动恢复：若重启前已有预检全绿的待验收任务，延迟接续自动合并闭环
  if (getApprovalPolicy() === "direct_trust") {
    const startupTimer = setTimeout(() => {
      directTrustTimers.delete(startupTimer);
      if (orchestratorDisposed || getApprovalPolicy() !== "direct_trust") return;
      for (const task of tasks.values()) {
        if (task.status !== "pending_review") continue;
        const run = task.runs.find(r => r.id === task.activeRunId) || task.runs.at(-1) || null;
        if (!run?.worktreePath || !isGitRepository(run.worktreePath)) continue;
        const head = task.evidence?.headCommit || (() => { try { return getHeadCommit(run.worktreePath); } catch { return ""; } })();
        const pc = task.precheck;
        if (pc && head && pc.head === head && pc.status === "passed" &&
            pc.checks?.scope?.status === "passed" && pc.checks?.secrets?.status === "passed" &&
            pc.checks?.verify?.status !== "failed") {
          scheduleDirectTrustAutoMerge(task.id, "startup_resume");
        }
      }
    }, 600);
    startupTimer.unref?.();
    directTrustTimers.add(startupTimer);
  }

  // 工作区客观遥测引擎（fs.watch + 防抖 git diff/numstat + allowedPaths 越界红灯）
  workspaceTelemetry = createWorkspaceTelemetry({
    dataDir,
    isCheckingOut: id => checkingOut(id) || selections.has(id),
    sampleWorkspace: workspaceToolRegistry.sample,
    invalidateStats: workspaceToolRegistry.invalidateStats,
    getTaskCost: tokenLedger.getTaskCost,
    onFuse: (task, fuse) => stopTask(task.id, { reason: "thrashing_fuse", fuse }),
    getProject: id => {
      const p = projects.get(id);
      return p && workspaceAvailable(p) ? p : null;
    },
    // Watchers only need task records, not progress or tree HTML metadata.
    listProjectTasks: id => ({ tasks: [...tasks.values()].filter(task => task.projectId === id) }),
    getTask: (id) => tasks.get(id) || null,
    getLedgerSummary: (projectId) => {
      try {
        return tokenLedger.getSummary({ projectId, includeLocalLogs: false });
      } catch {
        return null;
      }
    },
    onTelemetry: (snapshot) => {
      onEvent?.("workspace.telemetry", snapshot);
    },
  });

  for (const task of tasks.values()) {
    const run = task.runs?.find(r => r.id === task.activeRunId);
    if (!run || run.stoppedAt || !task.supervision || task.supervision.runId !== run.id) continue;
    if ((task.kind || "code") !== "code") {
      if (task.status === "pending_review" && run.dispatches?.at(-1)?.attemptId === task.supervision.attemptId) {
        taskSupervisor.restoreReview(task);
      }
      continue;
    }
    if (task.status === "running" && run.delivery?.channel === "gui_bridge") {
      task.supervision.managed = true;
      task.supervision.phase = "awaiting_commit";
      run.delivery.awaitingCommit = true;
      task.evidence = null;
      delete task.recovered;
    }
    if (task.status === "running" || (task.status === "pending_review" && task.evidence?.commitVerified)) {
      run.commitBase ||= run.baseCommit;
      if (task.status === "pending_review") {
        try {
          guardReviewedCommit(task);
          taskSupervisor.restoreReview(task);
        } catch { /* The monitor will recheck stale or unavailable worktrees. */ }
      }
      commitMonitor.watch(task, run);
    }
  }

  for (const id of new Set([...tasks.values()].filter(t => t.status === "running" && t.activeRunId).map(t => t.projectId))) {
    workspaceTelemetry.watchProject(id);
  }
  dispatchPipeline.restore();
  try { subtreeRunner.restoreOnStartup(); } catch {}
  try { guiSessionScheduler?.restoreOnStartup({ deferMs: 500 }); } catch {}

  // 灵感记录、内嵌 Agent 整理、提醒计数与任务树孵化存储
  const inspirationStore = createInspirationStore({ dataDir, onEvent });

  function listInspirations(opts = {}) {
    return inspirationStore.list(opts);
  }

  function createInspiration(input = {}) {
    const project = input.projectId ? projects.get(input.projectId) : null;
    return inspirationStore.create({
      ...input,
      projectId: project ? project.id : (input.projectId || null),
      projectName: input.projectName || project?.name || "",
    });
  }

  function updateInspiration(id, patch = {}) {
    const nextPatch = { ...patch };
    if (patch.projectId && !patch.projectName) {
      const proj = projects.get(patch.projectId);
      if (proj) nextPatch.projectName = proj.name;
    }
    return inspirationStore.update(id, nextPatch);
  }

  function deleteInspiration(id) {
    return inspirationStore.remove(id);
  }

  async function organizeInspiration(id, { useLocalModel = true } = {}) {
    const item = inspirationStore.get(id);
    if (!item) throw Object.assign(new Error(`灵感不存在: ${id}`), { statusCode: 404 });
    const project = item.projectId ? projects.get(item.projectId) : null;
    return inspirationStore.organize(id, {
      secretary,
      project,
      members: memberRegistry.list(),
      useLocalModel,
    });
  }

  async function dispatchInspirationToTree(id, { target = "local_assistant", memberId = "", mode = "merge", projectId = "" } = {}) {
    if (target === "member") assertMemberEnabled(resolveMemberRef(memberId));
    return inspirationStore.dispatchToTaskTree(id, {
      target,
      memberId,
      mode,
      projectId,
      orchestrator: {
        getProject,
        memberRegistry,
        applyProjectTree,
        executeCommand,
      },
    });
  }

  return {
    storage,
    iconsDir,
    secretVault,
    tokenLedger,
    secretary,
    workspaceTelemetry,
    workspaceMemory,
    workspaceToolRegistry,
    workspaceTools: workspaceToolRegistry,
    inspirationStore,
    memberRegistry,
    interactionBroker,
    commandRouter,
    cliRunner,
    reconciliationReport,
    streamProgress,
    findProjectByRootPath,
    registerProject,
    listProjects,
    getProject,
    getProjectFiles,
    getProjectFile,
    getProjectFileRaw,
    getProjectFileForEdit,
    saveProjectFile,
    saveProjectFileAsVersion,
    listProjectFileRevisions,
    getProjectFileRevision,
    createProjectFileRevision,
    restoreProjectFileRevision,
    listProjectAnnotations,
    createProjectAnnotation,
    updateProjectAnnotation,
    deleteProjectAnnotation,
    cleanupCreativeSandbox: (projectId, sandboxPath) => cleanupCreativeSandbox(requireWorkspace(projectId).rootPath, sandboxPath),
    createProjectHandoff,
    listProjectHandoffs,
    getProjectHandoff,
    listProjectTasks,
    getModelAffinity,
    previewPoolRebalance,
    createTask,
    updateTask,
    deleteTask,
    transitionTask,
    dispatchWorktreeRun,
    assignTask,
    unassignTask,
    listTaskBinding,
    claimTask,
    getTaskContext,
    buildTaskDispatchPrompt,
    buildTaskDispatchPrompt,
    deliverTaskToMember,
    handoffTaskToMember,
    dispatchTaskToMember,
    dispatchHttp,
    stopTask,
    withdrawTask,
    recoverFailedTask,
    verifyTaskScope,
    submitWorktree,
    getTaskReview,
    getDeliveryDrafts,
    getTaskFileDiff,
    getProjectChanges,
    getProjectFileDiff,
    getProjectCodeStats,
    listWorkspaceTools: () => workspaceToolRegistry.list(),
    callWorkspaceTool: (name, args) => workspaceToolRegistry.call(name, args),
    getWorkspaceDirectory,
    getWorkspaceOverview,
    markWorkspaceAccessed,
    runTaskVerifyCommands,
    generateTaskReviewBrief,
    getTaskPrecheck: (taskId) => prereviewProbe.getReport(taskId),
    triggerTaskPrecheck: (taskId, options = {}) => prereviewProbe.trigger(taskId, options),
    checkpointTaskRun,
    resubmitTaskForReview,
    dryRunMergeRadar,
    scanProjectConflictRadar,
    getProjectTelemetry: (id, opts) => workspaceTelemetry.getProjectTelemetry(requireWorkspace(id).id, opts),
    watchProjectTelemetry(id, opts) {
      const project = requireWorkspace(id);
      if (opts?.selected) scheduleWarm(project);
      if (opts?.selected && opts.interactive && largeCheckout(project.rootPath)) {
        const scan = watchSelection(project, opts.cancelled);
        checkouts.protectSelection(scan);
        selections.set(id, scan);
        return scan.finally(() => {
          if (selections.get(id) === scan) selections.delete(id);
        });
      }
      return workspaceTelemetry.watchProject(id, opts);
    },
    refreshTaskTelemetry: (id) => workspaceTelemetry.refreshTaskTelemetry(id),
    listInspirations,
    createInspiration,
    updateInspiration,
    deleteInspiration,
    organizeInspiration,
    dispatchInspirationToTree,
    getUiLayout,
    updateUiLayout,
    getOnboardingStatus,
    getEffectiveWorkspaceProfile,
    updateProjectWorkspaceProfile,
    getApprovalPolicy,
    setApprovalPolicy,
    approveTaskCompletion,
    resolveInteractionAndSync,
    mergeTask,
    directTrustCompleteTask,
    rejectTaskRework,
    dispatchPipeline,
    listDirectDependents(taskId) {
      if (!tasks.has(taskId)) throw taskError("任务不存在", 404);
      return listDirectDependents([...tasks.values()], taskId);
    },
    previewSubtreeBatch: (taskId, body = {}) => subtreeRunner.preview(taskId, { includeDraft: body.includeDraft !== false }),
    startSubtreeBatch: (taskId, body = {}) => subtreeRunner.start({
      rootTaskId: taskId,
      memberId: body.memberId || "",
      approvalMode: body.approvalMode || "batch_auto_verify",
      includeDraft: body.includeDraft !== false,
      createdBy: "user",
      idempotencyKey: String(body.idempotencyKey || ""),
    }),
    pauseSubtreeBatch: (batchId) => subtreeRunner.pause(batchId),
    resumeSubtreeBatch: (batchId) => subtreeRunner.resume(batchId),
    retrySubtreeBatch: (batchId) => subtreeRunner.retry(batchId),
    skipSubtreeBatch: (batchId, body = {}) => subtreeRunner.skip(batchId, { confirm: body.confirm === true }),
    stopSubtreeBatch: (batchId, body = {}) => subtreeRunner.stop(batchId, { stopCurrent: body.stopCurrent === true }),
    listSubtreeBatches: (projectId) => subtreeRunner.listForProject(projectId),
    getTaskSubtreeBatch: (taskId) => subtreeRunner.getForRoot(taskId),
    listGuiSessionQueue: (projectId) => guiSessionScheduler.listQueue(projectId),
    cancelGuiSessionQueue: (taskId) => guiSessionScheduler.cancelQueued(taskId),
    prioritizeGuiSessionQueue: (taskId) => guiSessionScheduler.prioritizeQueued(taskId),
    upsertMember,
    saveMemberIcon,
    deleteMember,
    handshakeMember,
    handshakeAll,
    executeCommand,
    stopCommand,
    listRunningCommands,
    applyProjectTree,
    previewProjectTreeFromHtml,
    importProjectTreeFromHtml,
    refreshProjectTreeFromBoundHtml,
    syncProjectTreeHtmlNow: (projectId, summary = "") => syncProjectTreeHtmlIfNeeded(projectId, summary),
    getProjectTreeHtmlFile,
    pushGuiMember,
    readGuiMemberReply,
    importClipboardReply,
    probeGuiBridgePermission,
    openAccessibilitySettings: () => openAccessibilitySettings({ dryRun: dryRunLaunch }),
    listMessages,
    clearMessages,
    recallMessage,
    warRoomBus,
    postWarRoomMessage,
    getWarRoomMessage,
    listWarRoomMessages,
    getWarRoomDecision,
    listWarRoomDecisions,
    getWarRoomTopic,
    listWarRoomTopics,
    crazyScheduler,
    startCrazySession: (input) => crazyScheduler.startSession(input),
    getCrazySession: (id) => crazyScheduler.getSession(id),
    getCrazySessionDiff: (id, opts) => crazyScheduler.getSessionDiff(id, opts),
    listCrazySessions: (query) => crazyScheduler.listSessions(query),
    stopCrazySession: (id, opts) => crazyScheduler.stopSession(id, opts),
    dispose: () => {
      crazyScheduler.dispose();
      orchestratorDisposed = true;
      for (const timer of warmTimers.values()) clearTimeout(timer);
      warmTimers.clear();
      for (const timer of directTrustTimers) clearTimeout(timer);
      directTrustTimers.clear();
      try { subtreeRunner?.dispose(); } catch {}
      try { guiSessionScheduler?.dispose(); } catch {}
      commitMonitor.dispose();
      for (const controller of activeGuiWatchers.values()) controller.abort();
      activeGuiWatchers.clear();
      for (const entry of treeHtmlWatchers.values()) {
        try { entry.watcher?.close(); } catch {}
        if (entry.timer) clearTimeout(entry.timer);
      }
      treeHtmlWatchers.clear();
      for (const entry of activeTaskDeliveries.values()) {
        entry.stopped = true;
        try { entry.controller.abort("server_disposed"); } catch {}
      }
      activeTaskDeliveries.clear();
      mergeManager.dispose();
      prereviewProbe.dispose();
      workspaceTelemetry.dispose();
      workspaceToolRegistry.dispose();
      secretary.dispose?.();
      cliRunner.detachAll(); // 仅断开监听，绝不杀死运行中的托管子进程
      interactionBroker.dispose();
      storage.close();
      return Promise.allSettled([...memberTurns.values(), checkouts.dispose()]);
    },
  };
}
