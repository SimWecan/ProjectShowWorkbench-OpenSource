/**
 * orchestrator/index.mjs — 本地任务编排核心组合器（含 M2 托管 CLI、L4 API 对话、重启三路对账与图标管理）
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStorage } from "./storage.mjs";
import {
  validateTaskGraph,
  computeTreeProgress,
  unlockSatisfiedTasks,
  computeNewlyUnlockedTasks,
} from "./graph.mjs";
import { createStateMachine, VALID_STATUSES } from "./state-machine.mjs";
import { createSecretVault } from "./secret-vault.mjs";
import { createMemberRegistry } from "./members.mjs";
import { createInteractionBroker } from "./interaction-broker.mjs";
import { createCommandRouter } from "./router.mjs";
import { createCommandRunRegistry } from "./command-runs.mjs";
import { runMemberHandshake } from "./handshake.mjs";
import { scanProjectFileTree, readProjectFile, readProjectFileRaw } from "./file-tree.mjs";
import {
  assertPathInsideWorkspace,
  buildWorkspacePrompt,
  parseProjectTreeOutput,
  writeProjectTreeHtmlFile,
} from "./project-tree.mjs";
import { sendApiChat } from "./adapters/api-client.mjs";
import { sendCliChat } from "./adapters/cli-chat.mjs";
import {
  pushToGuiClient,
  readLatestFromGuiClient,
  probeGuiBridgePermission,
  openAccessibilitySettings,
  readSystemClipboard,
} from "./adapters/gui-bridge.mjs";
import { createCliRunner } from "./adapters/cli-runner.mjs";
import { scrubSecrets } from "../core/protocol.mjs";
import { sanitizeAppearance } from "../../web/appearance.js";
import { createTokenLedger, deriveWorkspaceMeta } from "../ledger/index.mjs";
import { createTaskSupervisor, awaitingGuiReply, waitForGuiResult } from "../secretary/task-supervisor.mjs";
import { createSecretaryEngine } from "../secretary/index.mjs";
import { reconcileOnStartup } from "./reconciler.mjs";
import { createWorkspaceTelemetry } from "./telemetry.mjs";
import { createInspirationStore } from "./inspirations.mjs";
import {
  createWorktree,
  createCheckpoint,
  collectDiffAndScope,
  dryRunMergeRadar,
  mergeTaskBranch,
} from "./worktree.mjs";
import {
  buildTaskReviewSnapshot,
  getTaskFileDiff as readTaskFileDiff,
  executeTaskVerifyCommands,
} from "./review.mjs";
import { createPrereviewProbe } from "./prereview-probe.mjs";
import { buildModelAffinity } from "./model-affinity.mjs";
import {
  buildCommitDrafts,
  buildDailyDigest,
  normalizeDigestDate,
} from "./delivery-drafts.mjs";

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

function validateContract(contract) {
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) {
    throw taskError("contract 必须为 JSON 对象");
  }
  for (const key of CONTRACT_LIST_FIELDS) {
    if (contract[key] !== undefined && !Array.isArray(contract[key])) throw taskError(`contract.${key} 必须为数组`);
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

export function createOrchestrator({ dataDir, onEvent, dryRunLaunch = false } = {}) {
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
  const uiLayoutPath = path.join(dataDir, "ui-state.json");
  const ALLOWED_APPROVAL_POLICIES = new Set(["require_approval", "direct_trust"]);
  let uiLayout = {
    floatbarMode: "bar",
    appearance: sanitizeAppearance(),
    approvalPolicy: "require_approval",
    panels: { files: true, progress: true, contract: true, live: true, launcher: true, dock: true },
  };
  if (fs.existsSync(uiLayoutPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(uiLayoutPath, "utf8"));
      if (parsed && typeof parsed === "object") uiLayout = sanitizeUiLayout(parsed, uiLayout);
    } catch {}
  }

  function sanitizeUiLayout(input, base) {
    const next = {
      floatbarMode: input.floatbarMode === "dot" ? "dot" : (input.floatbarMode === "bar" ? "bar" : base.floatbarMode),
      appearance: sanitizeAppearance(input.appearance, base.appearance),
      approvalPolicy: ALLOWED_APPROVAL_POLICIES.has(input.approvalPolicy)
        ? input.approvalPolicy
        : (base.approvalPolicy || "require_approval"),
      panels: { ...base.panels },
    };
    if (input.panels && typeof input.panels === "object") {
      for (const k of ["files", "progress", "contract", "live", "launcher", "dock"]) {
        if (typeof input.panels[k] === "boolean") next.panels[k] = input.panels[k];
      }
    }
    return next;
  }

  function getUiLayout() {
    return {
      ...uiLayout,
      appearance: sanitizeAppearance(uiLayout.appearance),
      panels: { ...uiLayout.panels },
    };
  }

  function updateUiLayout(patch = {}) {
    uiLayout = sanitizeUiLayout(patch, uiLayout);
    const tmp = `${uiLayoutPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(uiLayout, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, uiLayoutPath);
    onEvent?.("ui.layout", uiLayout);
    return getUiLayout();
  }

  function getApprovalPolicy() {
    return uiLayout.approvalPolicy || "require_approval";
  }

  function scanProjectConflictRadar(projectId) {
    const proj = projects.get(projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    const projTasks = [...tasks.values()].filter((t) => t.projectId === projectId && !["done", "cancelled"].includes(t.status));
    const activeRuns = [];
    for (const t of projTasks) {
      const r = (t.runs || []).find((x) => x.id === t.activeRunId) || (t.runs || [])[t.runs.length - 1];
      if (r && r.branch) activeRuns.push({ taskId: t.id, title: t.title, branch: r.branch });
    }
    const baseBranch = proj.defaultBranch || "main";
    const pairs = [];
    for (const item of activeRuns) {
      const vsBase = dryRunMergeRadar(proj.rootPath, baseBranch, item.branch);
      pairs.push({ target: baseBranch, branch: item.branch, taskId: item.taskId, ...vsBase });
    }
    for (let i = 0; i < activeRuns.length; i++) {
      for (let j = i + 1; j < activeRuns.length; j++) {
        const res = dryRunMergeRadar(proj.rootPath, activeRuns[i].branch, activeRuns[j].branch);
        pairs.push({
          target: activeRuns[i].branch,
          branch: activeRuns[j].branch,
          taskA: activeRuns[i].taskId,
          taskB: activeRuns[j].taskId,
          ...res,
        });
      }
    }
    return { projectId, baseBranch, activeBranchCount: activeRuns.length, pairs };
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
  const taskSupervisor = createTaskSupervisor({
    prepareDispatch, deliver: deliverTaskToMember, getTask: id => tasks.get(id),
    transitionTask, advanceTaskToPendingReview, approveTaskCompletion,
    getApprovalPolicy, interactionBroker, onEvent, persist,
  });
  const dispatchTaskToMember = taskSupervisor.dispatch;
  const prereviewProbe = createPrereviewProbe({
    getTask: (id) => tasks.get(id),
    getProject: (id) => projects.get(id) || null,
    onPersist: (task, report) => {
      persist({
        type: "task.precheck_updated",
        projectId: task.projectId,
        taskId: task.id,
        status: report.status,
        failedChecks: report.failedChecks || [],
      });
    },
    onEvent,
  });
  const commandRouter = createCommandRouter({ memberRegistry });
  const commandRuns = createCommandRunRegistry({ onEvent });

  /** 统一解析执行者引用：支持 memberId、@名称 或成员名（兼容历史仅存名称的任务） */
  function resolveMemberRef(ref) {
    const raw = String(ref || "").trim().replace(/^@/, "");
    if (!raw) return null;
    return memberRegistry.get(raw) || memberRegistry.findByName(raw) || null;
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

  function persist(auditEvent = null) {
    if (auditEvent) storage.appendEvent(auditEvent);
    storage.saveSnapshot({
      version: 1,
      savedAt: new Date().toISOString(),
      projects: [...projects.values()],
      tasks: [...tasks.values()],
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
      const existingCanonical = fs.existsSync(proj.rootPath)
        ? fs.realpathSync(proj.rootPath)
        : path.resolve(proj.rootPath);
      if (existingCanonical === canonicalRoot) return proj;
    }
    return null;
  }

  function registerProject({ id, name, rootPath, defaultBranch = "main", workspaceName = "", workspaceId = "" }) {
    const absRoot = path.resolve(String(rootPath || ""));
    if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
      throw Object.assign(new Error(`工程目录不存在: ${absRoot}`), { statusCode: 400 });
    }
    const canonicalRoot = fs.realpathSync(absRoot);
    const existing = findProjectByRootPath(canonicalRoot);
    if (existing) {
      if (workspaceName || workspaceId) {
        const ws = deriveWorkspaceMeta({ ...existing, workspaceName: workspaceName || existing.workspaceName, workspaceId: workspaceId || existing.workspaceId });
        existing.workspaceId = ws.workspaceId;
        existing.workspaceName = ws.workspaceName;
        persist({ type: "project.workspace_updated", projectId: existing.id, workspaceId: ws.workspaceId, workspaceName: ws.workspaceName });
      }
      return existing;
    }
    const projId = id || `prj_${crypto.randomBytes(4).toString("hex")}`;
    const ws = deriveWorkspaceMeta({ rootPath: canonicalRoot, workspaceName, workspaceId });
    const project = {
      id: projId,
      name: String(name || path.basename(canonicalRoot)),
      rootPath: canonicalRoot,
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      defaultBranch,
      createdAt: new Date().toISOString(),
    };
    projects.set(projId, project);
    persist({ type: "project.registered", projectId: projId, name: project.name });
    onEvent?.("project.registered", project);
    return project;
  }

  function listProjects() {
    return [...projects.values()];
  }

  function getProject(projectId) {
    return projects.get(projectId) || null;
  }

  function getProjectFiles(projectId, options = {}) {
    const proj = projects.get(projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    return scanProjectFileTree(proj.rootPath, options);
  }

  function getProjectFile(projectId, relPath) {
    const proj = projects.get(projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    return readProjectFile(proj.rootPath, relPath);
  }

  function getProjectFileRaw(projectId, relPath) {
    const proj = projects.get(projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${projectId}`), { statusCode: 404 });
    return readProjectFileRaw(proj.rootPath, relPath);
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

  function listProjectTasks(projectId) {
    const list = [...tasks.values()].filter((t) => t.projectId === projectId);
    const project = projects.get(projectId) || null;
    return {
      tasks: list,
      progress: computeTreeProgress(list),
      treeHtml: getProjectTreeHtmlInfo(project),
    };
  }

  function getModelAffinity(projectId, { taskId = "" } = {}) {
    if (!projects.has(projectId)) throw taskError(`工程不存在: ${projectId}`, 404);
    if (taskId) {
      const target = tasks.get(taskId);
      if (!target || target.projectId !== projectId) throw taskError(`任务不存在或不属于当前工程: ${taskId}`, 404);
    }
    return buildModelAffinity({
      projectId,
      taskId,
      tasks: [...tasks.values()],
      members: memberRegistry.list(),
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
    const assignedMember = input.assignee ? resolveMemberRef(input.assignee) : null;

    const task = {
      id,
      projectId,
      parentId: input.parentId || null,
      kind: input.kind || "code",
      title: String(input.title || "").trim() || "未命名任务",
      status: initialStatus,
      dependsOn,
      contract: {
        goal: String(input.contract?.goal || input.goal || ""),
        nonGoals: input.contract?.nonGoals || [],
        allowedPaths: input.contract?.allowedPaths || [],
        forbiddenPaths: input.contract?.forbiddenPaths || [],
        contextFiles: input.contract?.contextFiles || [],
        verifyCommands: input.contract?.verifyCommands || [],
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
    };
    if (input.goal !== undefined) nextContract.goal = String(input.goal ?? "").trim();
    if (input.contract !== undefined) {
      validateContract(input.contract);
      if (input.contract.goal !== undefined) nextContract.goal = String(input.contract.goal ?? "").trim();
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

  function transitionTask(taskId, nextStatus, context = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });

    const res = stateMachine.transition(task, nextStatus, context);
    if (!res.ok) {
      throw Object.assign(new Error(res.error), { statusCode: 409 });
    }
    if (res.deduped) return { task, deduped: true, unlocked: [] };
    taskSupervisor.onTransition(task, res.from, context);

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
    // P6.3：仅追加送审预检 hook；不改动既有返工/合入状态机与审批逻辑。
    try { prereviewProbe.onTransition(task, res.from, res.to); } catch {}
    return { task, deduped: false, unlocked, dominoUnlocked };
  }

  function dispatchWorktreeRun(
    taskId,
    { clientId, branch, worktreePath, spawnCommand, spawnArgs = [], spawnEnv = {} } = {},
    managed = false
  ) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const proj = projects.get(task.projectId);
    if (!proj) throw Object.assign(new Error(`工程不存在: ${task.projectId}`), { statusCode: 404 });

    const attempt = (task.runs?.length || 0) + 1;
    const runId = `run_${String(attempt).padStart(2, "0")}`;
    const safeSlug = task.id.replace(/[^a-zA-Z0-9._-]/g, "-");
    const runBranch = branch || `td/${safeSlug}-r${attempt}`;
    const runWtPath =
      worktreePath ||
      path.join(proj.rootPath, ".td-worktrees", `${safeSlug}-r${attempt}`);

    const wt = createWorktree(proj.rootPath, {
      branch: runBranch,
      worktreePath: runWtPath,
      baseRef: proj.defaultBranch || "HEAD",
    });
    if (!wt.ok) throw Object.assign(new Error(wt.error), { statusCode: 500 });

    const cp = createCheckpoint(wt.worktreePath, { taskId: task.id, runId, seq: 1 });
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

    const assigneeMember = resolveMemberRef(clientId) || (task.assignee ? resolveMemberRef(task.assignee) : null);
    const runClientId = assigneeMember ? assigneeMember.id : (clientId || task.assignee || "unassigned");

    const run = {
      id: runId,
      attempt,
      clientId: runClientId,
      branch: wt.branch,
      worktreePath: wt.worktreePath,
      baseCommit: wt.baseCommit,
      pid: procInfo?.pid || null,
      logPath: procInfo?.logPath || null,
      checkpoints: cp.ok ? [cp.ref] : [],
      startedAt: new Date().toISOString(),
    };

    task.assignee = runClientId;
    task.assigneeRef = memberSnapshot(assigneeMember) || task.assigneeRef || null;
    task.activeRunId = runId;
    task.runs.push(run);

    const tr = transitionTask(task.id, "running", { runId });
    taskSupervisor.start(task, run, assigneeMember?.name || runClientId, managed);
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
      const snap = workspaceTelemetry.watchProject(task.projectId);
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
    if (task.assignee === member.id) {
      return { ok: true, unchanged: true, task, assignee: memberSnapshot(member), member };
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
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (["running", "waiting_user", "disconnected"].includes(task.status)) {
      throw Object.assign(new Error("任务存在进行中的执行 run，请先收回/结束后再取消分配"), { statusCode: 409 });
    }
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
    };
  }


  /** 构造派工提示词：把任务契约、隔离工作区、返工意见与验收命令一并交给目标 AI */
  function buildTaskDispatchPrompt(task, project, run) {
    const allowed = (task.contract?.allowedPaths || []).join(", ") || "（未限制，但仍严禁越出工作区）";
    const verify = (task.contract?.verifyCommands || []).join(" && ") || "npm test";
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
    return [
      `【ProjectShow 派工】任务「${task.title}」（${task.id}）`,
      `目标：${task.contract?.goal || task.title}`,
      project ? `工程根目录：${project.rootPath}` : "",
      run ? `隔离工作区：${run.worktreePath}（分支 ${run.branch}）` : "",
      `允许改动范围：${allowed}`,
      `验收命令：${verify}`,
      ...reworkLines,
      "要求：严格在工作区内实现任务，完成后简要汇报改动文件、执行过的验证命令与结果；禁止修改工作区外任何文件。",
    ].filter(Boolean).join("\n");
  }

  const activeTaskDeliveries = new Map(); // taskId -> { controller, runId, stopped, reason }

  /** 真正把任务推送给目标 AI：L3 CLI 在隔离 worktree 内执行、L1 GUI 无切窗推送、L4 API 直连 */
  async function deliverTaskToMember(task, member, run, { mode = "develop", attemptId } = {}) {
    const started = Date.now();
    const prompt = buildTaskDispatchPrompt(task, projects.get(task.projectId), run);
    const prevDelivery = activeTaskDeliveries.get(task.id);
    if (prevDelivery) {
      prevDelivery.stopped = true;
      try { prevDelivery.controller.abort("superseded"); } catch {}
    }
    const controller = new AbortController();
    const deliveryCtx = { controller, runId: run.id, stopped: false, reason: "", memberId: member.id };
    activeTaskDeliveries.set(task.id, deliveryCtx);

    async function pushGui() {
      activeGuiWatchers.get(member.id)?.abort();
      const sent = await pushToGuiClient(member, {
        prompt, autoSend: true, waitForReply: true, dryRun: dryRunLaunch,
        timeoutMs: 90_000, signal: controller.signal,
      });
      if (!sent.ok || !awaitingGuiReply(sent.delivery) || sent.delivery === "ax_pasted_only" ||
          deliveryCtx.stopped || (attemptId && !taskSupervisor.isCurrent(task, attemptId))) return sent;
      taskSupervisor.finish(task, sent, member.name);
      persist();
      const reply = await watchGuiResult(member, prompt, controller.signal);
      if (!reply) return { ok: false, error: "等待 GUI 完整回复超时" };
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
    const replyText = result.ok ? String(result.reply || "").trim() : "";
    if (result.ok && !replyText && !awaitingGuiReply(result.delivery)) {
      result = { ...result, ok: false, error: "成员未返回成果正文" };
    }
    run.delivery = {
      attemptId,
      channel,
      ok: Boolean(result.ok),
      latencyMs,
      finishedAt: new Date().toISOString(),
      error: result.ok ? null : scrubSecrets(String(result.error || "")).slice(0, 300),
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
    });
    const completion = taskSupervisor.finish(task, result, member.name);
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
      completion,
    });
    return { ok: Boolean(result.ok), channel, latencyMs, reply: replyText, error: result.ok ? null : String(result.error || ""), completion };
  }

  /** 分配并真正派工：绑定执行者 → 确保隔离 worktree → 异步推送任务给 AI（HTTP 立即返回，结果走 SSE） */
  function prepareDispatch(taskId, { memberId = "" } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (task.status === "done" || task.status === "cancelled") {
      throw Object.assign(new Error(`任务「${task.title}」已${task.status === "done" ? "完成" : "取消"}，不可再派工`), { statusCode: 409 });
    }
    const member = resolveMemberRef(memberId || task.assignee);
    if (!member) {
      throw Object.assign(new Error(`成员不存在: ${String(memberId || task.assignee || "").trim() || "（空）"}`), { statusCode: 404 });
    }
    if (member.kind === "mcp") {
      throw Object.assign(new Error(`@${member.name} 为 L2 MCP 工具通道，不支持执行任务，请选择 L3 CLI / L1 GUI / L4 API 成员`), { statusCode: 400 });
    }
    const project = projects.get(task.projectId);
    if (!project) throw Object.assign(new Error(`工程不存在: ${task.projectId}`), { statusCode: 404 });

    if (task.status === "blocked") throw Object.assign(new Error("任务仍被依赖阻塞，暂不可派工"), { statusCode: 409 });
    if (member.kind === "gui" && [...activeTaskDeliveries].some(([id, ctx]) => id !== taskId && ctx.memberId === member.id)) {
      throw taskError("该 GUI 成员仍在回传其他任务，请等待完成或选择其他成员", 409);
    }
    assignTask(taskId, { memberId: member.id, assignedBy: "user" });

    let run = (task.runs || []).find((r) => r.id === task.activeRunId) || (task.runs || [])[(task.runs || []).length - 1] || null;
    const runUsable = Boolean(run && run.worktreePath && fs.existsSync(run.worktreePath));
    if (!runUsable) {
      if (task.status === "draft") transitionTask(taskId, "ready");
      run = dispatchWorktreeRun(taskId, { clientId: member.id }, true).run;
    } else {
      task.activeRunId = run.id;
      if (task.status !== "running") transitionTask(taskId, "running", { runId: run.id });
      run.clientId = member.id;
      run.delivery = null;
      taskSupervisor.start(task, run, member.name, true);
      workspaceTelemetry.watchProject(task.projectId);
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
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (task.status === "done" || task.status === "cancelled") {
      throw Object.assign(new Error(`任务「${task.title}」已${task.status === "done" ? "完成" : "取消"}，无需停止`), { statusCode: 409 });
    }
    const prevStatus = task.status;
    const { abortedInflight, killedProcess, activeRun } = abortActiveTaskExecution(task, reason);
    if (fuse) {
      fuse.controlled = killedProcess || (abortedInflight && task.assigneeRef?.kind !== "gui");
      task.supervision.fuse = fuse;
    }
    if (["running", "waiting_user", "disconnected"].includes(task.status)) {
      transitionTask(task.id, "ready", { runId: activeRun?.id });
    }
    task.updatedAt = new Date().toISOString();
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
    });
    persist({
      type: "task.stopped",
      ...(fuse && { fuse }),
      projectId: task.projectId,
      taskId: task.id,
      runId: activeRun?.id || null,
      prevStatus,
      abortedInflight,
      killedProcess,
      reason,
    });
    onEvent?.("task.stopped", { projectId: task.projectId, taskId: task.id, task, abortedInflight, killedProcess, message });
    try {
      const snap = workspaceTelemetry.getProjectTelemetry(task.projectId, { refresh: true });
      if (snap) onEvent?.("workspace.telemetry", snap);
    } catch {}
    return { ok: true, stopped: true, prevStatus, abortedInflight, killedProcess, task, message };
  }

  /** 撤回中栏误派发/误绑定的任务卡：先停止运行，再清除 activeRunId 与执行者绑定，回归左栏 ready 态（保留全部历史与文件） */
  function withdrawTask(taskId, { reason = "user_withdrawn" } = {}) {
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
    try {
      const snap = workspaceTelemetry.getProjectTelemetry(task.projectId, { refresh: true });
      if (snap) onEvent?.("workspace.telemetry", snap);
    } catch {}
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

  function verifyTaskScope(taskId) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const run = task.runs.find((r) => r.id === task.activeRunId) || task.runs[task.runs.length - 1];
    if (!run) throw Object.assign(new Error("任务尚无关联执行 worktree"), { statusCode: 400 });

    const result = collectDiffAndScope(run.worktreePath, {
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
    const snap = buildTaskReviewSnapshot({ task, project, tokenLedger });
    return {
      ...snap,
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
    const auditEvents = storage.readEvents(0);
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
    return readTaskFileDiff({ task, project, relPath, maxBytes: opts.maxBytes });
  }

  async function runTaskVerifyCommands(taskId, { commandIndex = null, timeoutMs } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    const project = projects.get(task.projectId) || null;
    const verifyRun = await executeTaskVerifyCommands({ task, project, commandIndex, timeoutMs });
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
    const brief = await secretary.generateReviewBrief(review);
    task.evidence = { ...(task.evidence || {}), reviewBrief: brief };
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
    const cp = createCheckpoint(run.worktreePath, { taskId: task.id, runId: run.id, seq });
    if (!cp.ok) throw Object.assign(new Error(cp.error), { statusCode: 500 });
    run.checkpoints.push(cp.ref);
    persist({ type: "run.checkpoint", taskId, runId: run.id, ref: cp.ref });
    return cp;
  }

  function mergeTask(taskId, { confirmedBy, allowOutOfScopeOverride = false } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (confirmedBy !== "user") {
      throw Object.assign(new Error("合并门禁拦截：必须由用户显式确认合并"), { statusCode: 403 });
    }
    const proj = projects.get(task.projectId);
    const run = task.runs.find((r) => r.id === task.activeRunId) || task.runs[task.runs.length - 1];
    if (!proj || !run) throw Object.assign(new Error("缺少工程或任务分支信息"), { statusCode: 400 });

    const scope = verifyTaskScope(taskId);
    if (scope.scopeBlocked && !allowOutOfScopeOverride) {
      throw Object.assign(
        new Error(`Scope Guard 拦截：越界文件 (${scope.outOfScopeFiles.join(", ")}) 阻断合并`),
        {
          statusCode: 409,
          details: {
            code: "SCOPE_BLOCKED",
            outOfScopeFiles: scope.outOfScopeFiles,
            forbiddenHits: scope.forbiddenHits || [],
            suggestion: "请先清理越界文件，或点击「打回返工」让执行者在允许路径内修正后再合入。",
          },
        }
      );
    }

    const targetBranch = proj.defaultBranch || "main";
    const merged = mergeTaskBranch(proj.rootPath, {
      taskBranch: run.branch,
      targetBranch,
    });
    if (!merged.ok) {
      let conflictFiles = [];
      if (merged.conflict) {
        try {
          const radar = dryRunMergeRadar(proj.rootPath, targetBranch, run.branch);
          conflictFiles = Array.isArray(radar?.conflictFiles) ? radar.conflictFiles : [];
        } catch {}
        transitionTask(taskId, "merge_conflict");
      }
      throw Object.assign(new Error(merged.error), {
        statusCode: 409,
        details: {
          code: merged.conflict ? "MERGE_CONFLICT" : "MERGE_FAILED",
          conflict: Boolean(merged.conflict),
          conflictFiles,
          branch: run.branch,
          targetBranch,
          suggestion: merged.conflict
            ? "存在分支合并冲突，请核对冲突文件后在隔离分支解决，或点击「打回返工」携带冲突说明交由执行者处理。"
            : "合并未完成，请检查目标分支状态后重试。",
        },
      });
    }

    interactionBroker.invalidateDelivery(task.id);
    const tr = transitionTask(taskId, "done", {
      confirmedBy: "user",
      evidence: { ...scope, mergedCommit: merged.commit },
      allowOutOfScopeOverride,
    });
    const autoCompletedParents = autoCompleteSatisfiedParents(task, "user");
    syncProjectTreeHtmlIfNeeded(task.projectId, `任务「${task.title}」已合并完成`);
    const projState = listProjectTasks(task.projectId);
    const payload = {
      ok: true,
      mergedCommit: merged.commit,
      task: tr.task,
      unlocked: tr.unlocked,
      dominoUnlocked: tr.dominoUnlocked || [],
      autoCompletedParents,
      progress: projState.progress,
    };
    persist({
      type: "task.merged",
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      mergedCommit: merged.commit,
      unlocked: tr.unlocked,
      autoCompletedParents,
    });
    onEvent?.("task.merged", { projectId: task.projectId, taskId: task.id, ...payload });
    return payload;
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

    task.lastRework = rework;
    task.reworkHistory = [...history, rework].slice(-20);
    interactionBroker.invalidateDelivery(task.id);

    const tr = transitionTask(task.id, "running", {
      rejected: true,
      runId: run?.id || null,
    });

    const member = task.assignee ? resolveMemberRef(task.assignee) : null;
    let redelivered = false;
    let redeliverNote = "";
    if (redeliver && member && member.kind !== "mcp" && run?.worktreePath && fs.existsSync(run.worktreePath)) {
      taskSupervisor.start(task, run, member.name, Boolean(task.supervision?.managed));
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

    try {
      secretary.recordFeedback?.({
        projectId: task.projectId,
        taskId: task.id,
        kind: "rework_rejected",
        tags: cleanTags,
        note: cleanReason,
      });
    } catch {}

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

  /** 若父节点下全部子节点均已完成，则向上级联将父节点自动标为 done */
  function autoCompleteSatisfiedParents(childTask, approvedBy = "user") {
    const completedParents = [];
    let currentParentId = childTask?.parentId || null;
    const guard = new Set();
    while (currentParentId && !guard.has(currentParentId)) {
      guard.add(currentParentId);
      const parent = tasks.get(currentParentId);
      if (!parent || parent.status === "done" || parent.status === "cancelled") break;
      const children = [...tasks.values()].filter(
        (t) => t.projectId === parent.projectId && t.parentId === parent.id && t.status !== "cancelled"
      );
      if (!children.length || !children.every((c) => c.status === "done")) break;
      advanceTaskToPendingReview(parent);
      const ev = parent.evidence || {
        approvedBy,
        summary: "全部子节点均已通过审批完成",
        changedFiles: [],
        outOfScopeFiles: [],
        verifiedAt: new Date().toISOString(),
      };
      transitionTask(parent.id, "done", { confirmedBy: approvedBy, evidence: ev });
      completedParents.push(parent.id);
      currentParentId = parent.parentId || null;
    }
    return completedParents;
  }

  /** 审批通过 AI 工作成果并将工程进度树节点更新为已完成 ✅ */
  function approveTaskCompletion(taskId, { approvedBy = "user", summary = "" } = {}) {
    const task = tasks.get(taskId);
    if (!task) throw Object.assign(new Error(`任务不存在: ${taskId}`), { statusCode: 404 });
    if (approvedBy !== "user" && approvedBy !== "direct_trust") {
      throw Object.assign(new Error("审批门禁拦截：仅允许用户审批或开启直接信任模式完成任务"), { statusCode: 403 });
    }
    if (task.status === "done") {
      return { ok: true, alreadyDone: true, task, unlocked: [], autoCompletedParents: [] };
    }

    advanceTaskToPendingReview(task);
    const prevEvidence = task.evidence || {};
    const evidence = {
      ...prevEvidence,
      approvedBy,
      summary: scrubSecrets(String(summary || prevEvidence.summary || "用户审批通过 AI 工作成果")).slice(0, 600),
      changedFiles: Array.isArray(prevEvidence.changedFiles) ? prevEvidence.changedFiles : [],
      outOfScopeFiles: Array.isArray(prevEvidence.outOfScopeFiles) ? prevEvidence.outOfScopeFiles : [],
      verifiedAt: new Date().toISOString(),
    };

    const tr = transitionTask(task.id, "done", { confirmedBy: approvedBy, evidence });
    const autoCompletedParents = autoCompleteSatisfiedParents(tr.task, approvedBy);
    syncProjectTreeHtmlIfNeeded(task.projectId, `任务「${task.title}」已通过审批并标为完成`);

    persist({
      type: "task.approved",
      projectId: task.projectId,
      taskId: task.id,
      approvedBy,
      unlocked: tr.unlocked,
      autoCompletedParents,
    });
    const projState = listProjectTasks(task.projectId);
    onEvent?.("task.updated", {
      projectId: task.projectId,
      task: tr.task,
      tasks: projState.tasks,
      progress: projState.progress,
      unlocked: tr.unlocked,
      autoCompletedParents,
    });
    return {
      ok: true,
      task: tr.task,
      unlocked: tr.unlocked,
      dominoUnlocked: tr.dominoUnlocked || [],
      autoCompletedParents,
      progress: projState.progress,
    };
  }

  /** 审批交互请求并联动工程树状态（delivery_approval 通过时自动将对应任务标为 ✅ 完成） */
  function resolveInteractionAndSync(requestId, decisionPayload = {}) {
    const resolved = interactionBroker.resolve(requestId, decisionPayload);
    if (!resolved.ok) return resolved;

    const rec = resolved.record;
    if (rec?.kind === "delivery_approval" && rec.taskId) {
      const action = String(decisionPayload.action || "");
      const task = tasks.get(rec.taskId);
      if (["approve", "allow_once", "allow_worktree_pattern"].includes(action) && task) {
        const completion = approveTaskCompletion(rec.taskId, {
          approvedBy: decisionPayload.decidedBy === "direct_trust" ? "direct_trust" : "user",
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

  /** 切换审批权限模式（require_approval 需要审批 | direct_trust 直接信任） */
  function setApprovalPolicy(policy) {
    if (!ALLOWED_APPROVAL_POLICIES.has(policy)) {
      throw Object.assign(new Error(`非法审批权限模式: ${policy}（仅支持 require_approval 或 direct_trust）`), { statusCode: 400 });
    }
    updateUiLayout({ approvalPolicy: policy });
    let autoApproved = [];
    const completedTaskIds = [];
    if (policy === "direct_trust") {
      autoApproved = interactionBroker.autoApprovePendingByPolicy();
      for (const rec of autoApproved) {
        if (rec.kind === "delivery_approval" && rec.taskId && tasks.has(rec.taskId)) {
          try {
            const comp = approveTaskCompletion(rec.taskId, {
              approvedBy: "direct_trust",
              summary: "已切换为直接信任模式，自动放行成果审批",
            });
            if (comp.ok) completedTaskIds.push(rec.taskId);
          } catch {}
        }
      }
    }
    persist({
      type: "approval.policy_changed",
      approvalPolicy: policy,
      autoApprovedCount: autoApproved.length,
      completedTaskIds,
    });
    onEvent?.("approval.policy", {
      approvalPolicy: policy,
      autoApprovedCount: autoApproved.length,
      completedTaskIds,
    });
    return {
      ok: true,
      approvalPolicy: policy,
      autoApprovedCount: autoApproved.length,
      completedTaskIds,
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
      next.set(id, {
        id, projectId, parentId: resolveId(item.parentId) || null,
        kind: prev?.kind || "code", title: item.title, status: gate.status,
        dependsOn: (item.dependsOn || []).map(resolveId),
        contract: mergedContract,
        assignee: prev?.assignee || null, assigneeRef: prev?.assigneeRef || null,
        activeRunId: prev?.activeRunId || null, runs: prev?.runs || [],
        evidence: prev?.evidence || null,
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
    const label = String(message || "").trim().slice(0, 60) || "对话框指令";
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

    /** AI 完成当前选中任务后，按审批权限模式决定直接标记 ✅ 完成，或送入右侧审批中心等待用户确认 */
    function finalizeTaskDelivery(replyText, { delivery = null } = {}) {
      if (parsed.treeIntent || !selectedTask) return null;
      const curTask = tasks.get(selectedTask.id);
      if (curTask !== selectedTask || curTask.supervision?.attemptId !== selectedAttempt ||
          activeTaskDeliveries.has(curTask.id) || (projectId && curTask.projectId !== projectId)) return null;
      if (curTask.status === "done" || curTask.status === "cancelled") return null;
      if (awaitingGuiReply(delivery) || !String(replyText || "").trim()) return null;
      if (!curTask.assignee) curTask.assignee = targetMember.name;
      const result = taskSupervisor.feedback(curTask, replyText, targetMember.name);
      return {
        ...result,
        notice: result.completed
          ? `\n\n⚡ 直接信任模式：无需人工审批，工程进度树「${curTask.title}」已自动标记为 ✅ 完成。`
          : `\n\n🛡 需要审批模式：已在右侧「审批中心」生成成果审批单，点击审批通过后「${curTask.title}」将自动标为 ✅ 完成。`,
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
      });
      return {
        ok: chatRes.ok,
        parsed,
        chat: chatRes,
        projectTree: treeSync,
        taskDelivery,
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
        const guiPrompt = project || parsed.treeIntent ? workspaceFullPrompt : promptBody;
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
      });
      return {
        ok: chatRes.ok,
        parsed,
        chat: chatRes,
        projectTree: treeSync,
        taskDelivery,
        userMessage,
        replyMessage,
      };
    }

    // 3. L1 独立桌面 GUI 客户端：始终携带工作区边界约束，无切窗静默推送并自动解析工程树
    if (targetMember.kind === "gui") {
      const pushPrompt = project || selectedTask || parsed.fileRefs?.length || parsed.treeIntent
        ? workspaceFullPrompt
        : promptBody;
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
      });
      return {
        ok: pushRes.ok,
        parsed,
        chat: { ...pushRes, memberId: targetMember.id },
        projectTree: treeSync,
        taskDelivery,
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
  async function watchGuiResult(member, prompt, signal) {
    // 同一个成员的 GUI 只暴露最新对话，新一轮取代旧轮，禁止串回其他任务。
    activeGuiWatchers.get(member.id)?.abort();
    const controller = new AbortController();
    activeGuiWatchers.set(member.id, controller);
    try {
      return await waitForGuiResult(
        () => readLatestFromGuiClient(member, { maxBlocks: 24, prompt, dryRun: dryRunLaunch }),
        signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      );
    } finally {
      if (activeGuiWatchers.get(member.id) === controller) activeGuiWatchers.delete(member.id);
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
    onTransition: (taskId, nextStatus, ctx) => {
      try {
        transitionTask(taskId, nextStatus, ctx);
      } catch {}
    },
    onAudit: (ev) => storage.appendEvent(ev),
  });

  // 工作区客观遥测引擎（fs.watch + 防抖 git diff/numstat + allowedPaths 越界红灯）
  workspaceTelemetry = createWorkspaceTelemetry({
    getTaskCost: tokenLedger.getTaskCost,
    onFuse: (task, fuse) => stopTask(task.id, { reason: "thrashing_fuse", fuse }),
    getProject: (id) => projects.get(id) || null,
    listProjectTasks: (id) => {
      try {
        return listProjectTasks(id);
      } catch {
        return { tasks: [] };
      }
    },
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

  for (const id of new Set([...tasks.values()].filter(t => t.status === "running" && t.activeRunId).map(t => t.projectId))) {
    workspaceTelemetry.watchProject(id);
  }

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
    inspirationStore,
    memberRegistry,
    interactionBroker,
    commandRouter,
    cliRunner,
    reconciliationReport,
    findProjectByRootPath,
    registerProject,
    listProjects,
    getProject,
    getProjectFiles,
    getProjectFile,
    getProjectFileRaw,
    listProjectTasks,
    getModelAffinity,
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
    deliverTaskToMember,
    dispatchTaskToMember,
    stopTask,
    withdrawTask,
    verifyTaskScope,
    getTaskReview,
    getDeliveryDrafts,
    getTaskFileDiff,
    runTaskVerifyCommands,
    generateTaskReviewBrief,
    getTaskPrecheck: (taskId) => prereviewProbe.getReport(taskId),
    triggerTaskPrecheck: (taskId, options = {}) => prereviewProbe.trigger(taskId, options),
    checkpointTaskRun,
    dryRunMergeRadar,
    scanProjectConflictRadar,
    getProjectTelemetry: (id, opts) => workspaceTelemetry.getProjectTelemetry(id, opts),
    watchProjectTelemetry: (id) => workspaceTelemetry.watchProject(id),
    refreshTaskTelemetry: (id) => workspaceTelemetry.refreshTaskTelemetry(id),
    listInspirations,
    createInspiration,
    updateInspiration,
    deleteInspiration,
    organizeInspiration,
    dispatchInspirationToTree,
    getUiLayout,
    updateUiLayout,
    getApprovalPolicy,
    setApprovalPolicy,
    approveTaskCompletion,
    resolveInteractionAndSync,
    mergeTask,
    rejectTaskRework,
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
    getProjectTreeHtmlFile,
    pushGuiMember,
    readGuiMemberReply,
    importClipboardReply,
    probeGuiBridgePermission,
    openAccessibilitySettings: () => openAccessibilitySettings({ dryRun: dryRunLaunch }),
    listMessages,
    clearMessages,
    recallMessage,
    dispose: () => {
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
      prereviewProbe.dispose();
      workspaceTelemetry.dispose();
      secretary.dispose?.();
      cliRunner.detachAll(); // 仅断开监听，绝不杀死运行中的托管子进程
      interactionBroker.dispose();
    },
  };
}
