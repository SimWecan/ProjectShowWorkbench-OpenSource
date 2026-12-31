/**
 * routes/api.mjs — ProjectShow REST + SSE 路由注册
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createTerminalSession, terminalTarget } from "../terminal/session.mjs";
import { PROJECTSHOW_VERSION } from "../core/version.mjs";
import { sendJson, sendTaskList, sendError, readJsonBody } from "../core/http.mjs";
import {
  listHomeDirectories,
  listHomeHtmlBrowser,
  saveImageAnnotationArtifacts,
  listImageAnnotationArtifacts,
} from "../orchestrator/file-tree.mjs";
import {
  buildClientLaunchSpec,
  buildTerminalSpawnSpec,
  executeLaunchSpec,
  focusClientWindow,
} from "../platform/index.mjs";
import { createModelKnowledgeStore, createSubscriptionPrompts, knowledgeSchema, QUOTA_STATUSES } from "../secretary/model-knowledge.mjs";
import { createVscodeBridge } from "../ide/vscode-bridge.mjs";

export function registerApiRoutes(router, ctx) {
  const { orchestrator, streamHub, dryRunLaunch = false, vscodeBridge, security, getRuntimeEndpoint } = ctx;
  const vscode = vscodeBridge || createVscodeBridge({ orchestrator, streamHub, dryRunLaunch });

  let knowledgeStore, prompts;
  const knowledge = () => knowledgeStore ??= createModelKnowledgeStore({ dataDir: orchestrator.storage.dataDir });
  const memberChanged = member => streamHub.broadcast("member.changed", { id: member.id });
  const subscriptions = () => prompts ??= createSubscriptionPrompts({
    store: knowledge(), broker: orchestrator.interactionBroker, registry: orchestrator.memberRegistry, changed: memberChanged,
  });
  function listMembers() {
    const list = orchestrator.memberRegistry.list();
    try {
      return list.map(knowledge().decorate);
    } catch (error) {
      // A damaged optional catalog must not break the console's SSE handshake.
      if (error.statusCode === 500) return list;
      throw error;
    }
  }

  /** 灵感后台捕获时使用的轻量工程/阶段上下文，只读取已注册工程的顶层阶段 */
  function inspirationCaptureContext() {
    try {
      const projects = (orchestrator.listProjects() || []).map((p) => ({ id: p.id, name: p.name }));
      const stages = [];
      for (const project of projects) {
        const tasks = orchestrator.listProjectTasks(project.id)?.tasks || [];
        for (const task of tasks.filter((t) => !t.parentId).slice(0, 8)) {
          stages.push({ projectId: project.id, id: task.id, title: task.title });
        }
      }
      return { projects: projects.slice(0, 30), stages: stages.slice(0, 60) };
    } catch {
      return { projects: [], stages: [] };
    }
  }

  const inspirationClassifier =
    typeof orchestrator.secretary?.classifyInspiration === "function"
      ? (payload) => orchestrator.secretary.classifyInspiration(payload)
      : null;

  // 健康检查（无需鉴权；仅暴露非敏感运行时端口公告，绝不泄露 Token 或 Proof）
  router.get("/health", async (req, res) => {
    const runtime = typeof getRuntimeEndpoint === "function"
      ? getRuntimeEndpoint({ req, includeProof: false })
      : null;
    sendJson(res, 200, {
      ok: true,
      service: "projectshow-command-center",
      version: PROJECTSHOW_VERSION,
      pid: process.pid,
      aiTools: { manifest: "/api/ai-tools/manifest", guide: "/api/ai-tools/guide", call: "/api/ai-tools/call" },
      url: runtime?.url,
      host: runtime?.host || "127.0.0.1",
      activePort: runtime?.activePort ?? null,
      preferredPort: runtime?.preferredPort ?? null,
      fallbackReason: runtime?.fallbackReason ?? null,
      migrationEpoch: runtime?.migrationEpoch ?? 0,
      time: new Date().toISOString(),
    });
  }, { public: true });

  // 运行时端点公告与防伪自检（需本机 Token 鉴权，支持 ?expectedPid=<pid> 同机 PID 校验）
  router.get("/api/runtime/endpoint", async (req, res, _params, url) => {
    const expectedPidRaw = url.searchParams.get("expectedPid");
    if (expectedPidRaw !== null && expectedPidRaw !== "") {
      const expectedPid = Number(expectedPidRaw);
      if (!Number.isInteger(expectedPid) || expectedPid <= 0 || expectedPid !== process.pid) {
        return sendJson(res, 409, {
          ok: false,
          code: "PID_MISMATCH",
          error: "同机 PID 校验不匹配，疑似端口劫持",
          expectedPid: Number.isFinite(expectedPid) ? expectedPid : expectedPidRaw,
          actualPid: process.pid,
        });
      }
    }

    const runtime = typeof getRuntimeEndpoint === "function"
      ? getRuntimeEndpoint({ req, includeProof: true })
      : {
          service: "projectshow-command-center",
          version: PROJECTSHOW_VERSION,
          pid: process.pid,
          host: "127.0.0.1",
          activePort: null,
          preferredPort: null,
          fallbackReason: null,
          migrationEpoch: 0,
          previousPort: null,
          url: null,
          consoleUrl: null,
          healthUrl: null,
          startedAt: null,
          migratedAt: null,
        };

    sendJson(res, 200, {
      ok: true,
      ...runtime,
      verified: {
        loopbackOnly: Boolean(security?.isLoopbackHostHeader ? security.isLoopbackHostHeader(req.headers.host) : true),
        pidMatchesLocalProcess: true,
        tokenVerified: true,
      },
    });
  });

  // SSE 实时事件流
  router.get("/stream", async (req, res) => {
    streamHub.attach(req, res, {
      runtimeEndpoint: getRuntimeEndpoint?.({ req }),
      ...orchestrator.streamProgress(),
      projects: orchestrator.listProjects(),
      members: listMembers(),
      pendingInteractions: orchestrator.interactionBroker.listPending(),
      approvalPolicy: orchestrator.getApprovalPolicy(),
      uiLayout: orchestrator.getUiLayout(),
      onboarding: orchestrator.getOnboardingStatus(),
      secretaryConfig: orchestrator.secretary.getConfig(),
      pendingInspirationCount: orchestrator.listInspirations().allPendingCount,
    });
  });

  // 工程管理与沙箱文件树
  router.get("/api/projects", async (_req, res) => {
    sendJson(res, 200, { ok: true, projects: orchestrator.listProjects({ checkRoots: true }) });
  });

  router.post("/api/projects", async (req, res) => {
    const body = await readJsonBody(req);
    const existed = Boolean(orchestrator.findProjectByRootPath(body.rootPath));
    const project = orchestrator.registerProject(body);
    sendJson(res, existed ? 200 : 201, { ok: true, project, deduplicated: existed });
  });

  // 浏览本机 $HOME 下文件夹（供浏览器端手动选择工程目录）
  router.get("/api/fs/dirs", async (_req, res, _params, url) => {
    const target = url.searchParams.get("path") || "";
    const listing = listHomeDirectories(target);
    sendJson(res, 200, { ok: true, ...listing });
  });

  // 浏览本机 $HOME 下文件夹与 .html/.htm 文件（供导入 HTML 解析工程树使用）
  router.get("/api/fs/files", async (_req, res, _params, url) => {
    const target = url.searchParams.get("path") || "";
    const listing = listHomeHtmlBrowser(target);
    sendJson(res, 200, { ok: true, ...listing });
  });

  router.get("/api/projects/:id/profile", async (_req, res, params) => {
    if (!orchestrator.getProject(params.id)) return sendError(res, 404, `工程不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, projectId: params.id, ...orchestrator.getEffectiveWorkspaceProfile(params.id) });
  });

  const handleProjectProfileUpdate = async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.updateProjectWorkspaceProfile(params.id, body?.workspaceProfile, {
      syncAssistantTone: body?.syncAssistantTone !== false,
    });
    sendJson(res, 200, result);
  };
  router.patch("/api/projects/:id/profile", handleProjectProfileUpdate);
  router.put("/api/projects/:id/profile", handleProjectProfileUpdate);

  router.get("/api/projects/:id/files", async (req, res, params, url) => {
    const subpath = url.searchParams.get("subpath") || "";
    const allowedRaw = url.searchParams.get("allowedPaths") || "";
    const allowedPaths = allowedRaw ? allowedRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const workspaceProfile = url.searchParams.get("profile") || "";
    const includeAll = url.searchParams.get("includeAll") === "1";
    const tree = orchestrator.getProjectFiles(params.id, { subpath, allowedPaths, workspaceProfile, includeAll });
    sendJson(res, 200, { ok: true, ...tree });
  });

  // 安全预览工程目录内单个文件（点击文件树弹出浏览窗口；mode=edit 返回未脱敏内容与乐观锁令牌）
  router.get("/api/projects/:id/file", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    const mode = url.searchParams.get("mode") || "";
    if (mode === "edit") {
      try {
        const file = orchestrator.getProjectFileForEdit(params.id, relPath);
        return sendJson(res, 200, { ok: true, file });
      } catch (err) {
        return sendError(res, Number(err?.statusCode) || 500, err?.message || "读取编辑文件失败", {
          ...(err?.details || {}),
          ...(err?.code ? { code: err.code } : {}),
        });
      }
    }
    const file = orchestrator.getProjectFile(params.id, relPath);
    sendJson(res, 200, {
      ok: true,
      file: {
        ...file,
        rawUrl: `/api/projects/${encodeURIComponent(params.id)}/file/raw?path=${encodeURIComponent(file.relPath)}`,
      },
    });
  });

  // 未脱敏编辑读取接口（返回原文 + mtimeMs + sha256 乐观锁令牌）
  router.get("/api/projects/:id/file/edit", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    try {
      const file = orchestrator.getProjectFileForEdit(params.id, relPath);
      sendJson(res, 200, { ok: true, file });
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "读取编辑文件失败", {
        ...(err?.details || {}),
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  // 基于 mtimeMs + sha256 乐观锁的原子写盘（自动记录 .projectshow/revisions 历史快照）
  router.put("/api/projects/:id/file", async (req, res, params, url) => {
    try {
      const body = await readJsonBody(req, 3 * 1024 * 1024);
      const relPath = body.path || body.relPath || url.searchParams.get("path") || "";
      const result = orchestrator.saveProjectFile(params.id, relPath, {
        content: body.content,
        expectedMtimeMs: body.expectedMtimeMs,
        expectedSha256: body.expectedSha256,
        createSnapshot: body.createSnapshot !== false,
        author: body.author || "user",
        note: body.note || "",
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "保存文件失败", {
        ...(err?.details || {}),
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  // 另存为新版本接口（绝不静默覆盖既有文件，原子写盘并记录快照）
  router.post("/api/projects/:id/file/save-as", async (req, res, params, url) => {
    try {
      const body = await readJsonBody(req, 3 * 1024 * 1024);
      const sourceRelPath = body.path || body.sourcePath || body.relPath || url.searchParams.get("path") || "";
      const result = orchestrator.saveProjectFileAsVersion(params.id, sourceRelPath, {
        content: body.content,
        targetRelPath: body.targetPath || body.targetRelPath || "",
        suffix: body.suffix || "",
        author: body.author || "user",
        note: body.note || "",
      });
      sendJson(res, 201, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "另存新版本失败", {
        ...(err?.details || {}),
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  // .projectshow/revisions 历史快照列表、单条读取与回滚恢复
  router.get("/api/projects/:id/file/revisions", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    try {
      const data = orchestrator.listProjectFileRevisions(params.id, relPath);
      sendJson(res, 200, { ok: true, ...data });
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "读取历史快照列表失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  router.get("/api/projects/:id/file/revisions/:revId", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    try {
      const revision = orchestrator.getProjectFileRevision(params.id, relPath, params.revId);
      sendJson(res, 200, { ok: true, revision });
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "读取历史快照失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  router.post("/api/projects/:id/file/revisions/:revId/restore", async (req, res, params, url) => {
    try {
      const body = await readJsonBody(req);
      const relPath = body.path || body.relPath || url.searchParams.get("path") || "";
      const result = orchestrator.restoreProjectFileRevision(params.id, relPath, params.revId, {
        expectedMtimeMs: body.expectedMtimeMs,
        expectedSha256: body.expectedSha256,
        author: body.author || "user",
        note: body.note || "",
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "恢复历史快照失败", {
        ...(err?.details || {}),
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  // 文件批注 sidecar CRUD（.projectshow/annotations/*.json）
  router.get("/api/projects/:id/annotations", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    const status = url.searchParams.get("status") || "";
    try {
      const data = orchestrator.listProjectAnnotations(params.id, { relPath, status });
      sendJson(res, 200, { ok: true, ...data });
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "读取批注列表失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  router.post("/api/projects/:id/annotations", async (req, res, params) => {
    try {
      const body = await readJsonBody(req);
      const result = orchestrator.createProjectAnnotation(params.id, {
        relPath: body.path || body.relPath || "",
        body: body.body ?? body.comment ?? body.text,
        quote: body.quote,
        anchor: body.anchor,
        kind: body.kind,
        author: body.author,
        tags: body.tags,
      });
      sendJson(res, 201, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "创建批注失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  const handleUpdateAnnotation = async (req, res, params) => {
    try {
      const body = await readJsonBody(req);
      const result = orchestrator.updateProjectAnnotation(params.id, params.annId, {
        relPath: body.path || body.relPath || "",
        body: body.body,
        quote: body.quote,
        anchor: body.anchor,
        kind: body.kind,
        status: body.status,
        tags: body.tags,
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "更新批注失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  };
  router.patch("/api/projects/:id/annotations/:annId", handleUpdateAnnotation);
  router.put("/api/projects/:id/annotations/:annId", handleUpdateAnnotation);

  router.delete("/api/projects/:id/annotations/:annId", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    try {
      const result = orchestrator.deleteProjectAnnotation(params.id, params.annId, { relPath });
      sendJson(res, 200, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "删除批注失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  router.get("/api/projects/:id/file/raw", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    const raw = orchestrator.getProjectFileRaw(params.id, relPath);
    res.writeHead(200, {
      "Content-Type": raw.mime,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": raw.buffer.length,
    });
    res.end(raw.buffer);
  });

  // T31 图片矢量批注合成图、局部重绘二值 Mask 与归一化坐标 JSON 导出（原图留底）
  router.post("/api/projects/:id/image/artifacts", async (req, res, params) => {
    const project = orchestrator.getProject(params.id);
    if (!project) return sendError(res, 404, `工程不存在: ${params.id}`);
    try {
      const body = await readJsonBody(req, 24 * 1024 * 1024);
      const sourcePath = body.sourcePath || body.path || "";
      const result = saveImageAnnotationArtifacts(project.rootPath, sourcePath, body);
      streamHub.broadcast("project.file_updated", {
        projectId: project.id,
        sourceRelPath: result.sourceRelPath,
        artifacts: result.artifacts,
      });
      sendJson(res, 201, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "保存图片批注产物失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  // T32 多模态交接包构建与一键分发给指定 @AI / 孵化为图文任务
  router.post("/api/projects/:id/handoff", async (req, res, params) => {
    try {
      const body = await readJsonBody(req, 4 * 1024 * 1024);
      const result = await orchestrator.createProjectHandoff(params.id, body);
      sendJson(res, result.action === "send_ai" ? 200 : 201, result);
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "构建多模态交接包失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  router.get("/api/projects/:id/image/artifacts", async (_req, res, params, url) => {
    const project = orchestrator.getProject(params.id);
    if (!project) return sendError(res, 404, `工程不存在: ${params.id}`);
    const sourcePath = url.searchParams.get("path") || "";
    try {
      const data = listImageAnnotationArtifacts(project.rootPath, sourcePath);
      sendJson(res, 200, { ok: true, ...data });
    } catch (err) {
      sendError(res, Number(err?.statusCode) || 500, err?.message || "查询图片批注产物失败", {
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  });

  router.get("/api/projects/:id/handoffs", async (_req, res, params, url) => {
    const sourcePath = url.searchParams.get("path") || "";
    const handoffs = orchestrator.listProjectHandoffs(params.id, { sourcePath });
    sendJson(res, 200, { ok: true, handoffs });
  });

  router.get("/api/projects/:id/handoffs/:bundleId", async (_req, res, params) => {
    const bundle = orchestrator.getProjectHandoff(params.id, params.bundleId);
    sendJson(res, 200, { ok: true, bundle });
  });

  router.get("/api/projects/:id/tasks", async (req, res, params) => {
    const data = orchestrator.listProjectTasks(params.id, { withQueue: true });
    // Capture the stream position synchronously with the list, before gzip yields.
    await sendTaskList(req, res, { ok: true, ...data, streamId: streamHub?.cursor });
  });

  // 执行者真实战绩与当前任务匹配推荐（只读，不自动分配或派工）
  router.post("/api/projects/:id/pool-rebalance", async (req, res, params) => {
    const plan = orchestrator.previewPoolRebalance(params.id, (await readJsonBody(req)) ?? {});
    sendJson(res, 200, { ok: true, plan, ...(plan ? {} : { reason: "no_available_members" }) });
  });

  router.get("/api/projects/:id/model-affinity", async (_req, res, params, url) => {
    const affinity = orchestrator.getModelAffinity(params.id, { taskId: url.searchParams.get("taskId") || "" });
    sendJson(res, 200, { ok: true, ...affinity });
  });

  // 工程树 HTML 辅助预览与导入（支持工程目录内或本机 $HOME 选中的 .html 文件；缺省 htmlPath 时自动复用已绑定的 HTML）
  router.post("/api/projects/:id/tree/preview-html", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.previewProjectTreeFromHtml(params.id, {
      htmlPath: body.htmlPath || "",
      mode: body.mode || "replace",
      allowHomeAbsolute: Boolean(body.allowHomeAbsolute),
    });
    sendJson(res, 200, result);
  });

  router.post("/api/projects/:id/tree/import-html", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.importProjectTreeFromHtml(params.id, {
      htmlPath: body.htmlPath || "",
      mode: body.mode || "replace",
      allowHomeAbsolute: Boolean(body.allowHomeAbsolute),
    });
    sendJson(res, 200, result);
  });

  // 从已记住的任务树 HTML 地址刷新任务树（AI 修改 HTML 后客户端一键/自动刷新）
  router.post("/api/projects/:id/tree/refresh", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.refreshProjectTreeFromBoundHtml(params.id, {
      mode: body.mode || "replace",
      force: body.force !== false,
      trigger: body.trigger || "manual",
      allowUnbound: Boolean(body.allowUnbound),
    });
    sendJson(res, 200, result);
  });

  router.get("/api/projects/:id/tree/html", async (_req, res, params, url) => {
    const htmlPath = url.searchParams.get("path") || "";
    const file = orchestrator.getProjectTreeHtmlFile(params.id, { htmlPath });
    const buf = Buffer.from(file.html, "utf8");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": buf.length,
    });
    res.end(buf);
  });

  router.get("/api/projects/:id/radar", async (_req, res, params) => {
    const radar = orchestrator.scanProjectConflictRadar(params.id);
    sendJson(res, 200, { ok: true, ...radar });
  });

  // 工作区客观遥测：Git 真实改动/越界告警/任务健康态（支持 fs.watch 主动推送）
  // A post-dispatch refresh and a second window can join a selection in flight.
  // Each response still carries its own switch sequence. Never reuse completed samples.
  const selections = new Map();
  function selection(id, res) {
    let entry = selections.get(id);
    if (!entry) {
      const clients = new Set([res]);
      const result = orchestrator.watchProjectTelemetry(id, {
        selected: true, interactive: true, cancelled: () => [...clients].every(r => r.destroyed),
      });
      entry = { clients, result: Promise.resolve(result).finally(() => selections.delete(id)) };
      selections.set(id, entry);
    }
    entry.clients.add(res);
    return entry.result;
  }

  router.get("/api/projects/:id/telemetry", async (_req, res, params, url) => {
    const refresh = url.searchParams.get("refresh") !== "0";
    const telemetry = refresh && selections.has(params.id) ? await selection(params.id, res)
      : orchestrator.getProjectTelemetry(params.id, { refresh });
    if (!telemetry) return sendError(res, 404, `工程不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, telemetry });
  });

  router.post("/api/projects/:id/telemetry/watch", async (req, res, params) => {
    const { switchSeq } = await readJsonBody(req);
    if (switchSeq !== undefined && (!Number.isSafeInteger(switchSeq) || switchSeq < 1)) {
      return sendError(res, 400, "切换序号无效");
    }
    const telemetry = switchSeq === undefined ? orchestrator.watchProjectTelemetry(params.id)
      : await selection(params.id, res);
    if (!telemetry) return sendError(res, 404, `工程不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, telemetry, switchSeq });
  });

  router.get("/api/projects/:id/changes", async (_req, res, params) => {
    const changes = orchestrator.getProjectChanges(params.id);
    sendJson(res, 200, { ok: true, changes });
  });

  router.get("/api/projects/:id/diff", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    const diff = orchestrator.getProjectFileDiff(params.id, relPath);
    sendJson(res, 200, { ok: true, diff });
  });

  router.get("/api/projects/:id/code-stats", async (_req, res, params) => {
    const stats = orchestrator.getProjectCodeStats(params.id);
    sendJson(res, 200, { ok: true, stats });
  });

  // T14：显式项目级 VS Code 绑定；任务操作优先使用实际执行 Worktree。
  async function sendVscodeResult(res, operation) {
    try {
      const result = await operation();
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) {
      sendError(res, Number(error?.statusCode) || 500, error?.message || "VS Code 桥接失败", {
        code: error?.code || "VSCODE_BRIDGE_ERROR",
      });
    }
  }

  const getProjectVscode = async (_req, res, params, url) => {
    const refresh = url.searchParams.get("refresh") === "1";
    const probeCli = refresh || url.searchParams.get("probe") === "1";
    await sendVscodeResult(res, () => vscode.status(params.id, { probeCli, refresh }));
  };
  router.get("/api/projects/:id/vscode", getProjectVscode);
  router.get("/api/projects/:id/vscode/status", getProjectVscode);

  router.post("/api/projects/:id/vscode/probe", async (_req, res, params) => {
    await sendVscodeResult(res, () => vscode.probeProject(params.id));
  });

  const setProjectVscode = async (req, res, params) => {
    const body = await readJsonBody(req);
    await sendVscodeResult(res, () => vscode.setEnabled(params.id, body.enabled));
  };
  router.post("/api/projects/:id/vscode", setProjectVscode);
  router.put("/api/projects/:id/vscode", setProjectVscode);
  router.post("/api/projects/:id/vscode/binding", setProjectVscode);

  router.post("/api/projects/:id/vscode/open", async (req, res, params) => {
    const body = await readJsonBody(req);
    await sendVscodeResult(res, () => vscode.openProject(params.id, body));
  });
  router.post("/api/projects/:id/vscode/debug", async (req, res, params) => {
    const body = await readJsonBody(req);
    await sendVscodeResult(res, () => vscode.debugProject(params.id, body));
  });

  // 单任务级 VS Code 路由已停用：调试仅面向整个大工程，绝不在单个子任务中探测或调试
  const rejectTaskVscode = async (_req, res) => {
    await sendVscodeResult(res, () => vscode.taskStatus());
  };
  router.get("/api/tasks/:id/vscode", rejectTaskVscode);
  router.post("/api/tasks/:id/vscode/open", rejectTaskVscode);
  router.post("/api/tasks/:id/vscode/diff", rejectTaskVscode);
  router.post("/api/tasks/:id/vscode/debug", rejectTaskVscode);

  // P7.2：Agent 调度层受限工作区工具目录与调用入口。
  function sendWorkspaceToolResult(res, invoke) {
    try {
      sendJson(res, 200, invoke());
    } catch (error) {
      if (!error?.statusCode) throw error;
      sendError(res, error.statusCode, error.message, error.code ? { code: error.code } : {});
    }
  }

  for (const prefix of ["/api/workspace/tools", "/api/workspace-tools"]) {
    router.get(prefix, async (_req, res) => {
      sendJson(res, 200, { ok: true, tools: orchestrator.listWorkspaceTools() });
    });
    router.get(`${prefix}/:name`, async (_req, res, params) => {
      const tool = orchestrator.workspaceToolRegistry.get(params.name);
      if (!tool) return sendError(res, 404, `未注册的工作区工具: ${params.name}`, { code: "WORKSPACE_TOOL_NOT_FOUND" });
      sendJson(res, 200, { ok: true, tool });
    });
    router.post(prefix, async (req, res) => {
      const body = await readJsonBody(req);
      const name = body?.name || body?.tool || "";
      const args = body?.args ?? body?.arguments ?? {};
      sendWorkspaceToolResult(res, () => orchestrator.callWorkspaceTool(name, args));
    });
    router.post(`${prefix}/invoke`, async (req, res) => {
      const body = await readJsonBody(req);
      const name = body?.name || body?.tool || "";
      const args = body?.args ?? body?.arguments ?? {};
      sendWorkspaceToolResult(res, () => orchestrator.callWorkspaceTool(name, args));
    });
    router.post(`${prefix}/:name`, async (req, res, params) => {
      const args = await readJsonBody(req);
      sendWorkspaceToolResult(res, () => orchestrator.callWorkspaceTool(params.name, args));
    });
  }

  // P7.3：登记表实时目录、独立历史快照、实时摘要与上次快照比较。
  for (const route of ["/api/workspace/directory", "/api/workspaces"]) {
    router.get(route, async (_req, res) => {
      sendWorkspaceToolResult(res, () => orchestrator.getWorkspaceDirectory());
    });
  }

  function sendWorkspaceOverview(res, projectId) {
    if (!projectId) return sendError(res, 400, "缺少 projectId");
    sendWorkspaceToolResult(res, () => orchestrator.getWorkspaceOverview(projectId));
  }

  for (const prefix of ["/api/workspace/overview", "/api/workspace/memory"]) {
    router.get(prefix, async (_req, res, _params, url) => {
      const projectId = url.searchParams.get("projectId");
      const selected = url.searchParams.get("selectedProjectId");
      if (projectId && selected && projectId !== selected) return sendError(res, 400, "工程 ID 与会话选择不一致");
      sendWorkspaceOverview(res, projectId || selected);
    });
  }
  router.get("/api/projects/:id/workspace-memory", async (_req, res, params) => {
    sendWorkspaceOverview(res, params.id);
  });
  router.post("/api/projects/:id/workspace-memory/access", async (_req, res, params) => {
    sendWorkspaceToolResult(res, () => orchestrator.markWorkspaceAccessed(params.id));
  });
  router.post("/api/workspace/access", async (req, res) => {
    const body = await readJsonBody(req);
    sendWorkspaceToolResult(res, () => orchestrator.markWorkspaceAccessed(body?.projectId || ""));
  });

  router.post("/api/tasks/:id/telemetry", async (_req, res, params) => {
    const result = orchestrator.refreshTaskTelemetry(params.id);
    sendJson(res, 200, { ok: true, ...result });
  });

  router.get("/api/ui/layout", async (_req, res, _params, url) => {
    const projectId = url.searchParams.get("projectId") || "";
    sendJson(res, 200, {
      ok: true,
      layout: orchestrator.getUiLayout(),
      onboarding: orchestrator.getOnboardingStatus({ projectId }),
    });
  });

  router.post("/api/ui/layout", async (req, res) => {
    const body = await readJsonBody(req);
    const layout = orchestrator.updateUiLayout(body);
    const onboarding = orchestrator.getOnboardingStatus({ projectId: body?.projectId || "" });
    sendJson(res, 200, { ok: true, layout, onboarding });
  });

  router.get("/api/onboarding/status", async (_req, res, _params, url) => {
    const projectId = url.searchParams.get("projectId") || "";
    sendJson(res, 200, {
      ok: true,
      onboarding: orchestrator.getOnboardingStatus({ projectId }),
    });
  });

  router.post("/api/projects/:id/tasks", async (req, res, params) => {
    const body = await readJsonBody(req);
    const task = orchestrator.createTask(params.id, body);
    sendJson(res, 201, { ok: true, task });
  });

  // 任务 REST 编辑/删除：状态迁移仍走 /transition 与审批门禁；删除默认拒绝有子节点/被依赖/执行中的任务
  router.patch("/api/tasks/:id", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.updateTask(params.id, body);
    sendJson(res, 200, { ok: true, ...result });
  });

  router.delete("/api/tasks/:id", async (_req, res, params, url) => {
    const flag = (name) => {
      const value = url.searchParams.get(name);
      return value === "1" || value === "true";
    };
    const result = orchestrator.deleteTask(params.id, {
      cascade: flag("cascade"),
      force: flag("force"),
    });
    sendJson(res, 200, { ok: true, ...result });
  });

  // 任务状态迁移、Worktree 派工、验收、检查点、合并
  router.post("/api/tasks/:id/transition", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.transitionTask(params.id, body.nextStatus, body);
    sendJson(res, 200, { ok: true, ...result });
  });

  router.post("/api/tasks/:id/dispatch", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.dispatchWorktreeRun(params.id, body);
    sendJson(res, 200, { ok: true, ...result });
  });

  // 任务执行者分配（仅绑定 memberId，不创建 worktree；供长按气泡、拖拽到 AI 图标与契约页选择器共用）
  router.post("/api/tasks/:id/assign", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.assignTask(params.id, {
      memberId: body.memberId || "",
      assignedBy: body.assignedBy || "user",
    });
    sendJson(res, 200, { ok: true, ...result });
  });

  router.delete("/api/tasks/:id/assign", async (_req, res, params) => {
    const result = orchestrator.unassignTask(params.id, { assignedBy: "user" });
    sendJson(res, 200, { ok: true, ...result });
  });

  // 两段式：绑定执行者 → 创建隔离 worktree → 真正把任务推送给该 AI（结果经 SSE 回传）
  async function handleDispatch(req, res, params) {
    try {
      const body = await readJsonBody(req);
      const progressId = typeof body.progressId === "string" && /^[a-f0-9-]{36}$/.test(body.progressId)
        ? body.progressId : undefined;
      await orchestrator.dispatchHttp(params.id, {
        progressId,
        memberId: body.memberId || "",
        mode: body.mode || "develop",
      }, receipt => sendJson(res, 202, receipt));
    } catch (err) { sendSubtreeBatchError(res, err); }
  }
  router.post("/api/tasks/:id/assign-and-dispatch", handleDispatch);
  router.post("/api/tasks/:id/dispatch-to-member", handleDispatch);

  router.get("/api/projects/:id/gui-session-queue", async (_req, res, params) => {
    sendJson(res, 200, { ok: true, queue: orchestrator.listGuiSessionQueue(params.id) });
  });

  router.post("/api/projects/:id/tree-html/sync", async (req, res, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const result = orchestrator.syncProjectTreeHtmlNow(params.id, body?.summary || "");
    sendJson(res, result ? 200 : 404, result ? { ok: true, relPath: result.relPath || null } : { ok: false, error: "工程未绑定进度树 HTML 或暂无可写任务" });
  });

  router.post("/api/tasks/:id/gui-queue/cancel", async (_req, res, params) => {
    const r = orchestrator.cancelGuiSessionQueue(params.id);
    sendJson(res, 200, { ok: true, removed: r.removed, task: r.task });
  });

  router.post("/api/tasks/:id/gui-queue/prioritize", async (_req, res, params) => {
    sendJson(res, 200, orchestrator.prioritizeGuiSessionQueue(params.id));
  });

  // 中栏工作台控制：停止执行中的任务 / 撤回误派发或误绑定的任务卡（保留工作区文件）
  router.post("/api/tasks/:id/stop", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.stopTask(params.id, {
      reason: body.reason || "user_stopped",
    });
    sendJson(res, 200, result);
  });

  router.post("/api/tasks/:id/withdraw", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.withdrawTask(params.id, {
      reason: body.reason || "user_withdrawn",
    });
    sendJson(res, 200, result);
  });

  router.post("/api/tasks/:id/submit-worktree", async (req, res, params) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, await orchestrator.submitWorktree(params.id, body));
  });

  // 失败卡片回收：仅提交当前工程与执行轮次；目录、Diff 和目标状态均由服务端实证决定。
  router.post("/api/tasks/:id/recover", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.recoverFailedTask(params.id, {
      projectId: body.projectId || "",
      runId: body.runId || "",
    });
    sendJson(res, 200, result);
  });

  // 任务绑定摘要：执行者 + 历史 run + 按 taskId 关联的消息（长按任务节点的气泡数据源）
  router.get("/api/tasks/:id/binding", async (_req, res, params) => {
    const binding = orchestrator.listTaskBinding(params.id);
    sendJson(res, 200, { ok: true, ...binding });
  });

  // MCP 双向编排：认领 ready 任务并拉取脱敏上下文
  router.post("/api/tasks/claim", async (req, res) => {
    const body = await readJsonBody(req);
    const result = orchestrator.claimTask(body);
    sendJson(res, 200, result);
  });

  router.get("/api/tasks/:id/context", async (_req, res, params) => {
    const result = orchestrator.getTaskContext(params.id);
    sendJson(res, 200, result);
  });

  router.post("/api/tasks/:id/verify", async (_req, res, params) => {
    const scope = orchestrator.verifyTaskScope(params.id);
    sendJson(res, 200, { ok: true, scope });
  });

  // P4.2 右栏实证审核区：真实变更摘要 + 单文件 Unified Diff + verifyCommands 实跑 + 智能助手 3 点验收简报
  router.get("/api/tasks/:id/review", async (_req, res, params) => {
    const review = orchestrator.getTaskReview(params.id);
    sendJson(res, 200, { ok: true, review });
  });

  // P6.7：只读生成 Commit 草案与当日日报；不提供暂存、Commit 或写回入口。
  router.get("/api/tasks/:id/delivery-drafts", async (_req, res, params, url) => {
    const result = orchestrator.getDeliveryDrafts(params.id, {
      date: url.searchParams.has("date") ? url.searchParams.get("date") : undefined,
    });
    sendJson(res, 200, result);
  });

  router.get("/api/tasks/:id/diff", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    const commit = url.searchParams.get("commit") || "";
    const diff = orchestrator.getTaskFileDiff(params.id, relPath, { commit });
    sendJson(res, 200, { ok: true, diff });
  });

  router.post("/api/tasks/:id/verify-commands", async (req, res, params) => {
    const body = await readJsonBody(req);
    const verifyRun = await orchestrator.runTaskVerifyCommands(params.id, {
      commandIndex: body.commandIndex ?? null,
      timeoutMs: body.timeoutMs,
      forceFull: body.full === true,
    });
    sendJson(res, 200, { ok: true, verifyRun });
  });

  router.post("/api/tasks/:id/review-brief", async (_req, res, params) => {
    const result = await orchestrator.generateTaskReviewBrief(params.id);
    sendJson(res, 200, { ok: true, ...result });
  });

  // P6.3 送审瞬间后台静默预检：读取最新报告 / 手动重新触发（立即返回，不阻塞 HTTP）
  router.get("/api/tasks/:id/precheck", async (_req, res, params) => {
    const precheck = orchestrator.getTaskPrecheck(params.id);
    sendJson(res, 200, { ok: true, precheck, autoprobe: precheck });
  });

  router.post("/api/tasks/:id/precheck", async (_req, res, params) => {
    const result = orchestrator.triggerTaskPrecheck(params.id, { force: true, source: "manual" });
    sendJson(res, 200, { ok: true, ...result, autoprobe: result.precheck });
  });

  router.post("/api/tasks/:id/checkpoint", async (_req, res, params) => {
    const checkpoint = orchestrator.checkpointTaskRun(params.id);
    sendJson(res, 201, { ok: true, checkpoint });
  });

  router.post("/api/tasks/:id/resubmit", async (_req, res, params) => {
    const result = orchestrator.resubmitTaskForReview(params.id);
    sendJson(res, 200, result);
  });

  router.get("/api/secretary/merge-tools", async (_req, res) => {
    sendJson(res, 200, { tools: orchestrator.secretary.mergeTools?.list() || [] });
  });
  router.post("/api/secretary/merge-suggestion", async (req, res) => {
    sendJson(res, 200, await orchestrator.secretary.suggestMergeResolution(await readJsonBody(req)));
  });
  router.post("/api/secretary/merge-conflict-triage", async (req, res) => {
    const body = await readJsonBody(req);
    const taskId = String(body?.taskId || "").trim();
    if (!taskId) return sendError(res, 400, "缺少 taskId");
    const result = await orchestrator.secretary.proposeMergeConflictResolution({
      projectId: body?.projectId || null,
      taskId,
      conflictDetails: body.conflictDetails || body,
      trigger: body?.trigger || "manual_triage",
    });
    sendJson(res, 200, { ...result, proposal: result.plan });
  });
  router.post("/api/secretary/merge-tools/:name", async (req, res, params) => {
    if (!orchestrator.secretary.mergeTools) return sendError(res, 403, "本地合并工具未启用");
    const body = await readJsonBody(req);
    try {
      sendJson(res, 200, await orchestrator.secretary.mergeTools.call(params.name, body));
    } catch (err) {
      if (!err.details) throw err;
      sendError(res, err.statusCode, err.message, err.details);
    }
  });

  router.post("/api/tasks/:id/merge", async (req, res, params) => {
    const body = await readJsonBody(req);
    try {
      const result = body?.confirmedBy === "direct_trust"
        ? await orchestrator.directTrustCompleteTask(params.id, {
            trigger: "merge_api",
            actor: body.actor || "ai",
            summary: body.summary || "",
          })
        : await orchestrator.mergeTask(params.id, body);
      sendJson(res, 200, result);
    } catch (err) {
      if (err?.details) {
        return sendError(res, Number(err.statusCode) || 409, err.message, err.details);
      }
      throw err;
    }
  });

  // 直接信任模式专属入口：仅当审批策略为 direct_trust 时允许被派工 AI 触发测试验证 → 合并 → 标注完成
  router.post("/api/tasks/:id/direct-trust-complete", async (req, res, params) => {
    const body = await readJsonBody(req);
    try {
      const result = await orchestrator.directTrustCompleteTask(params.id, {
        trigger: "api",
        actor: body.actor || "ai",
        summary: body.summary || "",
      });
      sendJson(res, 200, result);
    } catch (err) {
      if (err?.details) {
        return sendError(res, Number(err.statusCode) || 409, err.message, err.details);
      }
      throw err;
    }
  });

  // P4.3 打回返工：退回 running 保留原 Worktree，结构化返工意见回灌执行者与智能助手
  router.post("/api/tasks/:id/reject", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.rejectTaskRework(params.id, {
      reason: body.reason || "",
      tags: Array.isArray(body.tags) ? body.tags : [],
      rejectedBy: "user",
      redeliver: body.redeliver !== false,
    });
    sendJson(res, 200, result);
  });

  // 显式审批通过 AI 工作成果并将工程进度树节点标为完成 ✅
  // 大节点（子树）顺序执行批次：预览、启动、查询、暂停/恢复/重试/跳过/终止
  function sendSubtreeBatchError(res, err) {
    const extra = { ...(err?.details || {}) };
    if (err?.code && !extra.code) extra.code = err.code;
    return sendError(res, Number(err?.statusCode) || 400, err?.message || "批次操作失败", extra);
  }

  router.get("/api/tasks/:id/dependents", async (_req, res, { id }) => {
    sendJson(res, 200, { ok: true, dependents: orchestrator.listDirectDependents(id) });
  });

  const lanePath = "/api/projects/:id/dispatch-pipeline/lanes";
  const pipeline = orchestrator.dispatchPipeline;
  router.get(lanePath, async (_req, res, { id }) => {
    sendJson(res, 200, { ok: true, approvalPolicy: orchestrator.getApprovalPolicy(), lanes: pipeline.list(id) });
  });
  router.post(lanePath, async (req, res, { id }) => {
    sendJson(res, 201, { ok: true, lane: pipeline.create(id, await readJsonBody(req)) });
  });
  router.patch(lanePath + "/:laneId", async (req, res, { id, laneId }) => {
    sendJson(res, 200, { ok: true, lane: pipeline.edit(id, laneId, await readJsonBody(req)) });
  });
  router.delete(lanePath + "/:laneId", async (_req, res, { id, laneId }) => {
    sendJson(res, 200, { ok: true, lane: pipeline.remove(id, laneId) });
  });
  for (const action of ["start", "pause", "resume", "reorder"]) {
    router.post(lanePath + "/:laneId/" + action, async (req, res, { id, laneId }) => {
      const order = action === "reorder" ? (await readJsonBody(req)).taskIds : undefined;
      sendJson(res, 200, { ok: true, lane: pipeline[action](id, laneId, order) });
    });
  }

  router.post("/api/tasks/:id/dispatch-subtree/preview", async (req, res, params) => {
    try {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: true, preview: orchestrator.previewSubtreeBatch(params.id, body) });
    } catch (err) { sendSubtreeBatchError(res, err); }
  });

  router.post("/api/tasks/:id/dispatch-subtree", async (req, res, params) => {
    try {
      const body = await readJsonBody(req);
      const batch = orchestrator.startSubtreeBatch(params.id, body);
      sendJson(res, 202, { ok: true, batch });
    } catch (err) { sendSubtreeBatchError(res, err); }
  });

  router.get("/api/projects/:id/subtree-batches", async (_req, res, params) => {
    sendJson(res, 200, { ok: true, batches: orchestrator.listSubtreeBatches(params.id) });
  });

  router.get("/api/tasks/:id/subtree-batch", async (_req, res, params) => {
    sendJson(res, 200, { ok: true, batch: orchestrator.getTaskSubtreeBatch(params.id) });
  });

  for (const action of ["pause", "resume", "retry", "skip", "stop"]) {
    router.post(`/api/subtree-batches/:id/${action}`, async (req, res, params) => {
      try {
        const body = await readJsonBody(req);
        const fn = {
          pause: orchestrator.pauseSubtreeBatch,
          resume: orchestrator.resumeSubtreeBatch,
          retry: orchestrator.retrySubtreeBatch,
          skip: orchestrator.skipSubtreeBatch,
          stop: orchestrator.stopSubtreeBatch,
        }[action];
        const batch = action === "skip" || action === "stop" ? fn(params.id, body) : fn(params.id);
        sendJson(res, 200, { ok: true, batch });
      } catch (err) { sendSubtreeBatchError(res, err); }
    });
  }

  router.post("/api/tasks/:id/approve", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.approveTaskCompletion(params.id, {
      approvedBy: "user",
      summary: body.summary || "",
    });
    sendJson(res, 200, result);
  });

  // 成员管理（本地客户端 + API Key 成员）与真实协议握手
  router.get("/api/members", async (_req, res) => {
    sendJson(res, 200, { ok: true, members: listMembers() });
  });

  function saveMember(body, id) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw Object.assign(new Error("成员参数无效"), { statusCode: 400 });
    }
    if (!id && body.id && orchestrator.memberRegistry.get(body.id)) {
      throw Object.assign(new Error("成员 id 已存在"), { statusCode: 409 });
    }
    const old = id && orchestrator.memberRegistry.get(id);
    const input = old ? { name: old.name, kind: old.kind, ...body } : body;
    const store = knowledge();
    const planId = input.subscriptionPlanId;
    if (planId != null) {
      store.pick({ kind: String(input.kind || "api").toLowerCase(), brand: String(input.brand || old?.brand || "custom") }, planId);
    }
    const member = orchestrator.upsertMember(input, id);
    const newIdentity = old?.kind !== member.kind || old?.brand !== member.brand;
    if (newIdentity || planId !== undefined) {
      prompts?.cancel(member.id);
      store.bind(member, planId ?? null);
    }
    const result = { ok: true, member: store.decorate(member) };
    if (member.kind === "gui" && planId === undefined && !result.member.subscriptionPlanId &&
        (newIdentity || old.name !== member.name)) result.subscriptionPrompt = subscriptions().ask(member);
    return result;
  }

  router.post("/api/members", async (req, res) => {
    sendJson(res, 201, saveMember(await readJsonBody(req)));
  });

  router.patch("/api/members/:id", async (req, res, params) => {
    sendJson(res, 200, saveMember(await readJsonBody(req), params.id));
  });

  function guiMember(id) {
    const member = orchestrator.memberRegistry.get(id);
    if (!member) throw Object.assign(new Error("成员不存在"), { statusCode: 404 });
    if (member.kind !== "gui") throw Object.assign(new Error("仅 GUI 成员支持订阅方案"), { statusCode: 400 });
    return member;
  }

  router.get("/api/members/:id/subscription", async (_req, res, { id }) => {
    const member = guiMember(id);
    sendJson(res, 200, { ok: true, member: knowledge().decorate(member), subscriptionPlans: knowledge().plans(member) });
  });

  router.put("/api/members/:id/subscription", async (req, res, { id }) => {
    const body = await readJsonBody(req);
    const member = guiMember(id);
    knowledge().bind(member, body?.planId);
    prompts?.cancel(id);
    memberChanged(member);
    sendJson(res, 200, { ok: true, member: knowledge().decorate(member) });
  });

  router.post("/api/members/:id/subscription/prompt", async (_req, res, { id }) => {
    sendJson(res, 201, { ok: true, subscriptionPrompt: subscriptions().ask(guiMember(id)) });
  });

  router.get("/api/members/quota", async (_req, res) => {
    sendJson(res, 200, {
      ok: true,
      statuses: QUOTA_STATUSES,
      quotaFeedback: knowledge().listQuotaFeedback(),
    });
  });

  router.get("/api/members/:id/quota", async (_req, res, { id }) => {
    const member = orchestrator.memberRegistry.get(id);
    if (!member) throw Object.assign(new Error("成员不存在"), { statusCode: 404 });
    const store = knowledge();
    sendJson(res, 200, {
      ok: true,
      member: store.decorate(member),
      quotaFeedback: store.getQuotaFeedback(id),
    });
  });

  async function updateMemberQuota(req, res, { id }) {
    const body = await readJsonBody(req);
    const member = orchestrator.memberRegistry.get(id);
    if (!member) throw Object.assign(new Error("成员不存在"), { statusCode: 404 });
    const store = knowledge();
    const quotaFeedback = store.setQuotaFeedback(member, {
      status: body?.status,
      recoverAt: body?.recoverAt,
      recoverInMinutes: body?.recoverInMinutes,
      note: body?.note,
      source: body?.source || "api",
    });
    memberChanged(member);
    sendJson(res, 200, {
      ok: true,
      member: store.decorate(member),
      quotaFeedback,
    });
  }

  router.put("/api/members/:id/quota", updateMemberQuota);
  router.patch("/api/members/:id/quota", updateMemberQuota);

  router.delete("/api/members/:id/quota", async (_req, res, { id }) => {
    const member = orchestrator.memberRegistry.get(id);
    if (!member) throw Object.assign(new Error("成员不存在"), { statusCode: 404 });
    const store = knowledge();
    store.clearQuotaFeedback(member);
    memberChanged(member);
    sendJson(res, 200, {
      ok: true,
      member: store.decorate(member),
      quotaFeedback: null,
    });
  });

  router.delete("/api/members/:id", async (_req, res, params) => {
    const store = knowledge();
    const resDel = orchestrator.deleteMember(params.id);
    prompts?.cancel(params.id);
    store.bind({ id: params.id }, null);
    store.clearQuotaFeedback(params.id);
    sendJson(res, 200, resDel);
  });

  router.post("/api/members/:id/handshake", async (req, res, params) => {
    const body = await readJsonBody(req);
    const handshake = await orchestrator.handshakeMember(params.id, { timeoutMs: body.timeoutMs });
    sendJson(res, 200, { ok: true, handshake });
  });

  router.post("/api/members/:id/icon", async (req, res, params) => {
    const body = await readJsonBody(req, 12 * 1024 * 1024);
    const store = knowledge();
    const member = orchestrator.saveMemberIcon(params.id, body.dataUrl);
    sendJson(res, 200, { ok: true, member: store.decorate(member) });
  });

  router.post("/api/members/:id/launch", async (req, res, params) => {
    const body = await readJsonBody(req);
    const member = orchestrator.memberRegistry.get(params.id);
    if (!member) return sendError(res, 404, `成员不存在: ${params.id}`);
    const spec = buildClientLaunchSpec(member);
    const launched = executeLaunchSpec(spec, { dryRun: Boolean(dryRunLaunch || body.dryRun) });
    sendJson(res, 200, launched);
  });

  // 精确窗口唤起：供中栏状态卡一键跳回对应的外部 GUI/IDE/终端窗口
  router.post("/api/members/:id/focus-window", async (req, res, params) => {
    const body = await readJsonBody(req);
    const member = orchestrator.memberRegistry.get(params.id);
    if (!member) return sendError(res, 404, `成员不存在: ${params.id}`);
    let workDir = typeof body.workDir === "string" ? body.workDir.trim() : "";
    if (!workDir && body.taskId) {
      try {
        const ctxData = orchestrator.getTaskContext(body.taskId);
        workDir = ctxData?.worktreePath || ctxData?.projectRoot || "";
      } catch {}
    }
    if (!workDir && body.projectId) {
      const proj = orchestrator.getProject(body.projectId);
      if (proj?.rootPath) workDir = proj.rootPath;
    }
    const focused = focusClientWindow(member, {
      dryRun: Boolean(dryRunLaunch || body.dryRun),
      workDir,
    });
    sendJson(res, 200, focused);
  });

  // 独立桌面 GUI 无切窗双向桥接与最新回复拉取
  router.post("/api/members/:id/gui-push", async (req, res, params) => {
    const body = await readJsonBody(req);
    const pushed = await orchestrator.pushGuiMember(params.id, {
      prompt: body.prompt,
      autoSend: body.autoSend !== false,
      waitForReply: body.waitForReply !== false,
      projectId: body.projectId || null,
    });
    sendJson(res, pushed.ok ? 200 : 502, pushed);
  });

  router.post("/api/members/:id/gui-read", async (req, res, params) => {
    const body = await readJsonBody(req);
    const readRes = await orchestrator.readGuiMemberReply(params.id, {
      projectId: body.projectId || null,
      maxBlocks: Number(body.maxBlocks) || 20,
    });
    sendJson(res, readRes.ok ? 200 : 502, readRes);
  });

  router.get("/api/gui/status", async (_req, res) => {
    const permission = await orchestrator.probeGuiBridgePermission();
    sendJson(res, 200, { ok: true, permission });
  });

  router.post("/api/gui/open-accessibility", async (_req, res) => {
    const opened = await orchestrator.openAccessibilitySettings();
    sendJson(res, 200, opened);
  });

  router.post("/api/messages/import-clipboard", async (req, res) => {
    const body = await readJsonBody(req);
    const imported = orchestrator.importClipboardReply({
      memberId: body.memberId || null,
      projectId: body.projectId || null,
      textOverride: typeof body.text === "string" ? body.text : null,
    });
    sendJson(res, 201, imported);
  });

  // 全通道真实连接体检
  router.post("/api/diagnostics/handshake", async (req, res) => {
    const body = await readJsonBody(req);
    const results = await orchestrator.handshakeAll({ timeoutMs: body.timeoutMs });
    sendJson(res, 200, { ok: true, results });
  });

  // 统一权限审批与信息确认/补充代理中心
  router.get("/api/interactions", async (_req, res) => {
    sendJson(res, 200, {
      ok: true,
      approvalPolicy: orchestrator.getApprovalPolicy(),
      pending: orchestrator.interactionBroker.listPending(),
      recent: orchestrator.interactionBroker.listRecent(30),
    });
  });

  // 审批权限策略（需要审批 require_approval | 直接信任 direct_trust）
  router.get("/api/approval-policy", async (_req, res) => {
    sendJson(res, 200, { ok: true, approvalPolicy: orchestrator.getApprovalPolicy() });
  });

  router.post("/api/approval-policy", async (req, res) => {
    const body = await readJsonBody(req);
    const result = orchestrator.setApprovalPolicy(body.approvalPolicy);
    sendJson(res, 200, result);
  });

  // Hook / MCP 阻塞等待端点（用户在本软件点击批准/补充后即时返回；直接信任模式下自动放行）
  router.post("/api/interactions/wait", async (req, res) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.interactionBroker.waitForDecision(body);
    sendJson(res, result.ok ? 200 : 408, result);
  });

  // 仅同步通知（非阻塞，适用于 L1 外部 GUI）
  router.post("/api/interactions/notify", async (req, res) => {
    const body = await readJsonBody(req);
    const created = orchestrator.interactionBroker.createRequest({
      ...body,
      channelMode: body.channelMode || "notify_only",
    });
    sendJson(res, created.deduped ? 200 : 201, { ok: true, deduped: created.deduped, record: created.record });
  });

  router.post("/api/interactions/:id/resolve", async (req, res, params) => {
    const body = await readJsonBody(req);
    const resolved = prompts?.resolve(params.id, body) ?? orchestrator.resolveInteractionAndSync(params.id, body);
    sendJson(res, resolved.statusCode, resolved);
  });

  // @ 命令路由与安全终端唤起
  router.get("/api/command/autocomplete", async (_req, res, _params, url) => {
    const q = url.searchParams.get("q") || "";
    sendJson(res, 200, { ok: true, ...orchestrator.commandRouter.autocomplete(q) });
  });

  router.post("/api/command/parse", async (req, res) => {
    const body = await readJsonBody(req);
    const parsed = orchestrator.commandRouter.parse(body.message, {
      mode: body.mode,
      selectedTaskId: body.selectedTaskId,
    });
    sendJson(res, 200, { ok: true, parsed });
  });

  router.post("/api/command/send", async (req, res) => {
    const body = await readJsonBody(req);
    const commandId = typeof body.commandId === "string" ? body.commandId.trim() : "";
    if (commandId) {
      // 浏览器关闭 / 刷新 / 主动断开时，立即停止仍在执行的底层 API/CLI/GUI 调用
      res.on("close", () => {
        if (!res.writableEnded) orchestrator.stopCommand(commandId, "client_disconnected");
      });
    }
    const result = await orchestrator.executeCommand(body);
    const status = result.stopped ? 200 : (result.ok ? 200 : (result.statusCode || 502));
    sendJson(res, status, result);
  });

  router.post("/api/command/:id/stop", async (_req, res, params) => {
    const result = orchestrator.stopCommand(params.id, "user_stopped");
    if (!result.ok && result.notFound) {
      return sendError(res, 404, `未找到正在执行的命令: ${params.id}`, { stopped: false, notFound: true });
    }
    sendJson(res, 200, {
      ok: true,
      stopped: true,
      commandId: params.id,
      alreadyFinished: Boolean(result.alreadyFinished),
      running: orchestrator.listRunningCommands(),
    });
  });

  router.get("/api/commands/running", async (_req, res) => {
    sendJson(res, 200, { ok: true, commands: orchestrator.listRunningCommands() });
  });

  router.get("/api/messages", async (_req, res, _params, url) => {
    const projectId = url.searchParams.get("projectId") || "";
    const taskId = url.searchParams.get("taskId") || "";
    sendJson(res, 200, { ok: true, messages: orchestrator.listMessages(projectId, taskId) });
  });

  router.delete("/api/messages", async (_req, res, _params, url) => {
    const projectId = url.searchParams.get("projectId") || "";
    sendJson(res, 200, orchestrator.clearMessages(projectId));
  });

  router.delete("/api/messages/:id", async (_req, res, params) => {
    sendJson(res, 200, orchestrator.recallMessage(params.id));
  });

  // T61 War-Room 结构化协作总线（PROPOSAL/CHALLENGE/DECISION/CLAIM/EVIDENCE/VERDICT + 同议题首决防冲突门禁）
  const handlePostWarRoomMessage = async (req, res, params = {}) => {
    const body = await readJsonBody(req);
    const input = params.id ? { ...body, projectId: params.id } : body;
    const result = orchestrator.postWarRoomMessage(input);
    if (!result.ok) {
      return sendJson(res, result.statusCode || 409, result);
    }
    sendJson(res, result.idempotent ? 200 : 201, result);
  };

  const handleListWarRoomMessages = async (_req, res, params, url) => {
    const projectIdParam = params?.id ?? (url.searchParams.has("projectId")
      ? (url.searchParams.get("projectId") === "null" ? null : url.searchParams.get("projectId"))
      : undefined);
    const taskIdParam = url.searchParams.has("taskId")
      ? (url.searchParams.get("taskId") === "null" ? null : url.searchParams.get("taskId"))
      : undefined;
    const runIdParam = url.searchParams.has("runId")
      ? (url.searchParams.get("runId") === "null" ? null : url.searchParams.get("runId"))
      : undefined;
    const data = orchestrator.listWarRoomMessages({
      projectId: projectIdParam,
      taskId: taskIdParam,
      runId: runIdParam,
      topicId: url.searchParams.get("topicId") || undefined,
      type: url.searchParams.get("type") || undefined,
      sender: url.searchParams.get("sender") || undefined,
      memberId: url.searchParams.get("memberId") || undefined,
      cursor: url.searchParams.get("cursor"),
      limit: url.searchParams.get("limit") || 100,
      order: url.searchParams.get("order") || "asc",
    });
    sendJson(res, 200, { ok: true, ...data });
  };

  router.post("/api/war-room/messages", handlePostWarRoomMessage);
  router.get("/api/war-room/messages", handleListWarRoomMessages);
  router.post("/api/projects/:id/war-room/messages", handlePostWarRoomMessage);
  router.get("/api/projects/:id/war-room/messages", handleListWarRoomMessages);

  router.get("/api/war-room/messages/:id", async (_req, res, params) => {
    const message = orchestrator.getWarRoomMessage(params.id);
    if (!message) return sendError(res, 404, `War-Room 消息不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, message });
  });

  const handleListWarRoomTopics = async (_req, res, params, url) => {
    const projectId = params?.id ?? (url.searchParams.has("projectId")
      ? (url.searchParams.get("projectId") === "null" ? null : url.searchParams.get("projectId"))
      : undefined);
    const taskId = url.searchParams.has("taskId")
      ? (url.searchParams.get("taskId") === "null" ? null : url.searchParams.get("taskId"))
      : undefined;
    const decidedRaw = url.searchParams.get("decided");
    const decided = decidedRaw === "true" ? true : (decidedRaw === "false" ? false : undefined);
    const topics = orchestrator.listWarRoomTopics({ projectId, taskId, decided });
    sendJson(res, 200, { ok: true, topics });
  };

  router.get("/api/war-room/topics", handleListWarRoomTopics);
  router.get("/api/projects/:id/war-room/topics", handleListWarRoomTopics);

  const handleGetWarRoomTopic = async (_req, res, params, url) => {
    const projectId = params?.id ?? (url.searchParams.get("projectId") || null);
    const taskId = url.searchParams.get("taskId") || null;
    const summary = orchestrator.getWarRoomTopic({
      projectId,
      taskId,
      topicId: params.topicId,
    });
    sendJson(res, 200, { ok: true, ...summary });
  };

  router.get("/api/war-room/topics/:topicId", handleGetWarRoomTopic);
  router.get("/api/projects/:id/war-room/topics/:topicId", handleGetWarRoomTopic);

  router.get("/api/war-room/decisions", async (_req, res, _params, url) => {
    const projectId = url.searchParams.has("projectId")
      ? (url.searchParams.get("projectId") === "null" ? null : url.searchParams.get("projectId"))
      : undefined;
    const taskId = url.searchParams.has("taskId")
      ? (url.searchParams.get("taskId") === "null" ? null : url.searchParams.get("taskId"))
      : undefined;
    const topicId = url.searchParams.get("topicId") || "";
    if (topicId) {
      const decision = orchestrator.getWarRoomDecision({
        projectId: projectId ?? null,
        taskId: taskId ?? null,
        topicId,
      });
      return sendJson(res, 200, { ok: true, decided: Boolean(decision), decision });
    }
    const decisions = orchestrator.listWarRoomDecisions({ projectId, taskId });
    sendJson(res, 200, { ok: true, decisions });
  });

  // T63 疯狂模式四角色自治编排器与沙箱分支会话接口
  const handleStartCrazySession = async (req, res, params = {}) => {
    const body = await readJsonBody(req);
    const input = params.id ? { ...body, projectId: params.id } : body;
    const raw = await orchestrator.startCrazySession(input);
    const { donePromise: _ignored, ...session } = raw || {};
    sendJson(res, input.awaitCompletion === true ? 200 : 202, { ok: true, session });
  };
  router.post("/api/crazy/sessions", handleStartCrazySession);
  router.post("/api/projects/:id/crazy/sessions", handleStartCrazySession);

  const handleListCrazySessions = async (_req, res, params, url) => {
    const projectId = params?.id || url.searchParams.get("projectId") || undefined;
    const taskId = url.searchParams.get("taskId") || undefined;
    const status = url.searchParams.get("status") || undefined;
    const sessions = orchestrator.listCrazySessions({ projectId, taskId, status });
    sendJson(res, 200, { ok: true, sessions });
  };
  router.get("/api/crazy/sessions", handleListCrazySessions);
  router.get("/api/projects/:id/crazy/sessions", handleListCrazySessions);

  router.get("/api/crazy/sessions/:id", async (_req, res, params) => {
    const session = orchestrator.getCrazySession(params.id);
    if (!session) return sendError(res, 404, `疯狂模式会话不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, session });
  });

  router.get("/api/crazy/sessions/:id/diff", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    const diff = orchestrator.getCrazySessionDiff(params.id, { path: relPath });
    sendJson(res, 200, { ok: true, ...diff });
  });

  router.post("/api/crazy/sessions/:id/stop", async (req, res, params) => {
    const body = await readJsonBody(req);
    const session = orchestrator.stopCrazySession(params.id, { reason: body.reason });
    sendJson(res, 200, { ok: true, session });
  });

  router.get("/api/reconciliation", async (_req, res) => {
    sendJson(res, 200, { ok: true, report: orchestrator.reconciliationReport });
  });

  router.get("/api/events", async (_req, res, _params, url) => {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 80));
    sendJson(res, 200, { ok: true, events: orchestrator.storage.readEvents(limit) });
  });

  // T1 本机模型认知包与订阅方案
  router.get("/api/secretary/model-knowledge", async (_req, res) => {
    sendJson(res, 200, { ok: true, schema: knowledgeSchema, ...knowledge().catalog() });
  });

  router.post("/api/secretary/model-knowledge/import", async (req, res) => {
    const limit = 1024 * 1024;
    let input;
    if (/^text\/markdown(?:;|$)/i.test(req.headers["content-type"] || "")) {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > limit) return sendError(res, 413, "认知包超过 1 MiB");
        chunks.push(chunk);
      }
      input = Buffer.concat(chunks).toString("utf8");
    } else {
      const body = await readJsonBody(req, limit);
      if (body?.format !== undefined && !["json", "markdown"].includes(body.format)) {
        return sendError(res, 400, "仅支持 JSON 或 Markdown");
      }
      input = body?.content ?? body;
    }
    const catalog = knowledge().importPack(input);
    prompts?.refresh();
    streamHub.broadcast("member.changed", { reason: "model-knowledge" });
    sendJson(res, 200, { ok: true, ...catalog });
  });

  // M6-P0 秘书 Agent 配置、真实协议握手、远端模型发现与会话编排接口
  router.get("/api/secretary/local/status", async (_req, res) => {
    sendJson(res, 200, await orchestrator.secretary.localStatus());
  });

  router.get("/api/secretary/local/guard", async (_req, res) => {
    sendJson(res, 200, { ok: true, guard: orchestrator.secretary.runtimeGuardStatus() });
  });

  router.post("/api/secretary/local/wake", async (_req, res) => {
    const status = await orchestrator.secretary.wakeLocal();
    sendJson(res, status.ok ? 200 : 503, status);
  });

  router.get("/api/secretary/config", async (_req, res) => {
    sendJson(res, 200, { ok: true, config: orchestrator.secretary.getConfig() });
  });

  router.put("/api/secretary/config", async (req, res) => {
    const body = await readJsonBody(req);
    const config = orchestrator.secretary.updateConfig(body);
    sendJson(res, 200, { ok: true, config });
  });

  router.post("/api/secretary/handshake", async (req, res) => {
    const body = await readJsonBody(req);
    if (body && Object.keys(body).some((k) => k !== "timeoutMs")) {
      orchestrator.secretary.updateConfig(body);
    }
    const handshake = await orchestrator.secretary.probeHandshake({ timeoutMs: body.timeoutMs });
    sendJson(res, 200, { ok: true, handshake, config: orchestrator.secretary.getConfig() });
  });

  router.post("/api/secretary/models", async (req, res) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.secretary.fetchModels(body);
    sendJson(res, result.ok ? 200 : 502, result);
  });

  router.post("/api/secretary/discover", async (req, res) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.secretary.discoverProvider(body);
    sendJson(res, 200, result);
  });

  router.post("/api/secretary/test", async (req, res) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.secretary.testConnection(body);
    sendJson(res, 200, result);
  });

  router.post("/api/secretary/turn", async (req, res) => {
    const body = await readJsonBody(req);
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    const result = await orchestrator.secretary.runTurn({
      projectId: body.projectId, message: body.message, selectedTaskId: body.selectedTaskId,
      mode: body.mode, delegationRequested: body.delegationRequested === true,
      liveUiContext: body.liveUiContext, signal: controller.signal,
    });
    if (result?.quotaFeedback?.memberId) {
      memberChanged({ id: result.quotaFeedback.memberId });
    }
    sendJson(res, result.ok ? 200 : 502, result);
  });

  router.get("/api/secretary/turn/:id", async (_req, res, params) => {
    const turn = orchestrator.secretary.getTurn(params.id);
    if (!turn) return sendError(res, 404, `秘书会话不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, turn });
  });

  router.post("/api/secretary/turn/:id/select", async (req, res, params) => {
    const body = await readJsonBody(req);
    sendJson(res, 200, orchestrator.secretary.selectDispatch(params.id, body?.choice));
  });

  router.post("/api/secretary/turn/:id/confirm", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.secretary.confirmTurn(params.id, body);
    sendJson(res, 200, result);
  });

  router.post("/api/secretary/turn/:id/cancel", async (_req, res, params) => {
    const result = orchestrator.secretary.cancelTurn(params.id);
    sendJson(res, 200, result);
  });

  // M6-P2 秘书 Agent 两层长期记忆与分级习惯自迭代接口
  router.get("/api/secretary/memory", async (_req, res, _params, url) => {
    const projectId = url.searchParams.get("projectId") || "";
    const project = projectId ? orchestrator.listProjects().find((p) => p.id === projectId) : null;
    const snapshot = orchestrator.secretary.memory.getSnapshot({
      projectId: projectId || null,
      projectName: project?.name || "",
    });
    sendJson(res, 200, { ok: true, ...snapshot });
  });

  router.post("/api/secretary/memory", async (req, res) => {
    const body = await readJsonBody(req);
    const projectId = body.projectId || null;
    const project = projectId ? orchestrator.listProjects().find((p) => p.id === projectId) : null;
    const created = orchestrator.secretary.memory.upsertEntry({
      scope: body.scope || (projectId ? "project" : "global"),
      projectId,
      projectName: body.projectName || project?.name || "",
      category: body.category || "general",
      title: body.title || "",
      content: body.content || "",
      tags: body.tags || [],
      source: body.source || "manual",
      weight: body.weight,
      preferencePatch: body.preferencePatch || null,
    });
    sendJson(res, 201, { ok: true, ...created });
  });

  router.put("/api/secretary/memory/technical-depth", async (req, res) => {
    const body = await readJsonBody(req);
    const behaviorProfile = orchestrator.secretary.memory.setTechnicalDepth(body?.technicalDepth);
    sendJson(res, 200, { ok: true, behaviorProfile });
  });

  router.put("/api/secretary/memory/preferences", async (req, res) => {
    const body = await readJsonBody(req);
    const updated = orchestrator.secretary.memory.updateGlobalPreferences(body, { source: "manual" });
    sendJson(res, 200, { ok: true, ...updated });
  });

  router.patch("/api/secretary/memory/:id", async (req, res, params) => {
    const body = await readJsonBody(req);
    const entry = orchestrator.secretary.memory.updateEntry(params.id, body, {
      scope: body.scope || "",
      projectId: body.projectId || null,
    });
    sendJson(res, 200, { ok: true, entry });
  });

  router.delete("/api/secretary/memory/:id", async (_req, res, params, url) => {
    const scope = url.searchParams.get("scope") || "";
    const projectId = url.searchParams.get("projectId") || null;
    const result = orchestrator.secretary.memory.deleteEntry(params.id, { scope, projectId });
    sendJson(res, 200, result);
  });

  router.post("/api/secretary/memory/reset", async (req, res) => {
    const body = await readJsonBody(req);
    const result = orchestrator.secretary.memory.resetMemory({
      scope: body.scope || "project",
      projectId: body.projectId || null,
    });
    sendJson(res, 200, result);
  });

  router.post("/api/secretary/memory/undo/:mutationId", async (_req, res, params) => {
    const result = orchestrator.secretary.memory.undoMutation(params.mutationId);
    sendJson(res, 200, result);
  });

  router.post("/api/secretary/memory/proposals/:id/resolve", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.secretary.memory.resolveProposal(params.id, {
      decision: body.decision === "approve" ? "approve" : "reject",
    });
    sendJson(res, 200, result);
  });

  router.post("/api/secretary/feedback", async (req, res) => {
    const body = await readJsonBody(req);
    const result = orchestrator.secretary.recordFeedback(body);
    sendJson(res, 200, result);
  });

  // P6.6 后台灵感快速捕获：来源标记、指纹去重、开关/静默配置与本机模型异步归类
  router.get("/api/inspirations/capture/config", async (_req, res) => {
    sendJson(res, 200, {
      ok: true,
      config: orchestrator.inspirationStore.getCaptureConfig(),
    });
  });

  const updateInspirationCaptureConfig = async (req, res) => {
    const body = await readJsonBody(req);
    const result = orchestrator.inspirationStore.updateCaptureConfig(body);
    sendJson(res, 200, { ok: true, ...result });
  };
  router.patch("/api/inspirations/capture/config", updateInspirationCaptureConfig);
  router.put("/api/inspirations/capture/config", updateInspirationCaptureConfig);

  router.post("/api/inspirations/capture", async (req, res) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.inspirationStore.capture(body, {
      classify: inspirationClassifier,
      context: inspirationCaptureContext(),
      waitForClassification: body?.waitForClassification === true,
    });
    sendJson(res, result.skipped || result.deduped ? 200 : 201, { ok: true, ...result });
  });

  // P3.4 灵感记录、内嵌 Agent 整理、客户端提醒计数与任务树生成闭环接口
  router.get("/api/inspirations", async (_req, res, _params, url) => {
    const projectId = url.searchParams.get("projectId") || "";
    const includeArchived = url.searchParams.get("includeArchived") === "1";
    const data = orchestrator.listInspirations({ projectId, includeArchived });
    sendJson(res, 200, { ok: true, ...data });
  });

  router.post("/api/inspirations", async (req, res) => {
    const body = await readJsonBody(req);
    const created = orchestrator.createInspiration(body);
    sendJson(res, 201, { ok: true, ...created });
  });

  router.patch("/api/inspirations/:id", async (req, res, params) => {
    const body = await readJsonBody(req);
    const updated = orchestrator.updateInspiration(params.id, body);
    sendJson(res, 200, { ok: true, ...updated });
  });

  router.delete("/api/inspirations/:id", async (_req, res, params) => {
    const removed = orchestrator.deleteInspiration(params.id);
    sendJson(res, 200, removed);
  });

  router.post("/api/inspirations/:id/organize", async (req, res, params) => {
    const body = await readJsonBody(req);
    const organized = await orchestrator.organizeInspiration(params.id, {
      useLocalModel: body.useLocalModel !== false,
    });
    sendJson(res, 200, { ok: true, ...organized });
  });

  router.post("/api/inspirations/:id/dispatch-tree", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.dispatchInspirationToTree(params.id, {
      target: body.target || "local_assistant",
      memberId: body.memberId || "",
      mode: body.mode || "merge",
      projectId: body.projectId || "",
    });
    sendJson(res, result.ok ? 200 : 502, result);
  });

  // P6.6 灵感一键转为任务草稿 / 忽略（归档）
  router.post("/api/inspirations/:id/task-draft", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = await orchestrator.inspirationStore.createTaskDraft(params.id, {
      projectId: body?.projectId || "",
      orchestrator,
    });
    sendJson(res, 201, { ok: true, ...result });
  });

  router.post("/api/inspirations/:id/ignore", async (_req, res, params) => {
    const result = orchestrator.updateInspiration(params.id, { status: "archived", needsFollowup: false });
    sendJson(res, 200, { ok: true, ...result });
  });

  const terminal = createTerminalSession(orchestrator);
  for (const action of ["run", "diagnose", "open"]) {
    router.post(`/api/terminal/${action}`, async (req, res) => {
      // A browser cookie alone must never authorize a cross-origin shell request.
      const origin = req.headers.origin;
      if (origin ? origin !== "http://" + req.headers.host : !req.headers["x-ps-token"] && !req.headers.authorization) {
        return sendError(res, 403, "请从本机 ProjectShow 控制台操作");
      }
      if (!/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) return sendError(res, 415, "需要 JSON");
      const body = await readJsonBody(req, 32768);
      if (!body || typeof body !== "object") return sendError(res, 400, "缺少终端参数");
      if (action === "open") {
        const { cwd } = terminalTarget(orchestrator, body);
        const spec = { action: "spawn", ...buildTerminalSpawnSpec(cwd) };
        if (dryRunLaunch || body.dryRun) return sendJson(res, 200, executeLaunchSpec(spec, { dryRun: true }));
        const child = spawn(spec.bin, spec.args, { detached: true, stdio: "ignore" });
        await once(child, "spawn");
        child.unref();
        return sendJson(res, 200, { ok: true, executed: true });
      }
      const controller = new AbortController();
      res.once("close", () => { if (!res.writableEnded) controller.abort(); });
      const result = await terminal[action](body, controller.signal);
      if (!res.destroyed) sendJson(res, 200, result);
    });
  }
}
