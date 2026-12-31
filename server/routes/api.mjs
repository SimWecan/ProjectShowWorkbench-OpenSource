/**
 * routes/api.mjs — ProjectShow REST + SSE 路由注册
 */

import { PROJECTSHOW_VERSION } from "../core/version.mjs";
import { sendJson, sendError, readJsonBody } from "../core/http.mjs";
import { listHomeDirectories, listHomeHtmlBrowser } from "../orchestrator/file-tree.mjs";
import {
  buildClientLaunchSpec,
  buildTerminalSpawnSpec,
  executeLaunchSpec,
  focusClientWindow,
} from "../platform/index.mjs";

export function registerApiRoutes(router, ctx) {
  const { orchestrator, streamHub, dryRunLaunch = false } = ctx;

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

  // 健康检查（无需鉴权）
  router.get("/health", async (_req, res) => {
    sendJson(res, 200, {
      ok: true,
      service: "projectshow-command-center",
      version: PROJECTSHOW_VERSION,
      pid: process.pid,
      time: new Date().toISOString(),
    });
  }, { public: true });

  // SSE 实时事件流
  router.get("/stream", async (req, res) => {
    streamHub.attach(req, res, {
      projects: orchestrator.listProjects(),
      members: orchestrator.memberRegistry.list(),
      pendingInteractions: orchestrator.interactionBroker.listPending(),
      approvalPolicy: orchestrator.getApprovalPolicy(),
      secretaryConfig: orchestrator.secretary.getConfig(),
      pendingInspirationCount: orchestrator.listInspirations().allPendingCount,
    });
  });

  // 工程管理与沙箱文件树
  router.get("/api/projects", async (_req, res) => {
    sendJson(res, 200, { ok: true, projects: orchestrator.listProjects() });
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

  router.get("/api/projects/:id/files", async (req, res, params, url) => {
    const subpath = url.searchParams.get("subpath") || "";
    const allowedRaw = url.searchParams.get("allowedPaths") || "";
    const allowedPaths = allowedRaw ? allowedRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const tree = orchestrator.getProjectFiles(params.id, { subpath, allowedPaths });
    sendJson(res, 200, { ok: true, ...tree });
  });

  // 安全预览工程目录内单个文件（点击文件树弹出浏览窗口）
  router.get("/api/projects/:id/file", async (_req, res, params, url) => {
    const relPath = url.searchParams.get("path") || "";
    const file = orchestrator.getProjectFile(params.id, relPath);
    sendJson(res, 200, {
      ok: true,
      file: {
        ...file,
        rawUrl: `/api/projects/${encodeURIComponent(params.id)}/file/raw?path=${encodeURIComponent(file.relPath)}`,
      },
    });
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

  router.get("/api/projects/:id/tasks", async (_req, res, params) => {
    const data = orchestrator.listProjectTasks(params.id);
    sendJson(res, 200, { ok: true, ...data });
  });

  // 执行者真实战绩与当前任务匹配推荐（只读，不自动分配或派工）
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
  router.get("/api/projects/:id/telemetry", async (_req, res, params, url) => {
    const refresh = url.searchParams.get("refresh") !== "0";
    const telemetry = orchestrator.getProjectTelemetry(params.id, { refresh });
    if (!telemetry) return sendError(res, 404, `工程不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, telemetry });
  });

  router.post("/api/projects/:id/telemetry/watch", async (_req, res, params) => {
    const telemetry = orchestrator.watchProjectTelemetry(params.id);
    if (!telemetry) return sendError(res, 404, `工程不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, telemetry });
  });

  router.post("/api/tasks/:id/telemetry", async (_req, res, params) => {
    const result = orchestrator.refreshTaskTelemetry(params.id);
    sendJson(res, 200, { ok: true, ...result });
  });

  router.get("/api/ui/layout", async (_req, res) => {
    sendJson(res, 200, { ok: true, layout: orchestrator.getUiLayout() });
  });

  router.post("/api/ui/layout", async (req, res) => {
    const body = await readJsonBody(req);
    const layout = orchestrator.updateUiLayout(body);
    sendJson(res, 200, { ok: true, layout });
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
  router.post("/api/tasks/:id/assign-and-dispatch", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.dispatchTaskToMember(params.id, {
      memberId: body.memberId || "",
      mode: body.mode || "develop",
    });
    sendJson(res, 202, { ok: true, ...result });
  });

  router.post("/api/tasks/:id/dispatch-to-member", async (req, res, params) => {
    const body = await readJsonBody(req);
    const result = orchestrator.dispatchTaskToMember(params.id, {
      memberId: body.memberId || "",
      mode: body.mode || "develop",
    });
    sendJson(res, 202, { ok: true, ...result });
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
    const diff = orchestrator.getTaskFileDiff(params.id, relPath);
    sendJson(res, 200, { ok: true, diff });
  });

  router.post("/api/tasks/:id/verify-commands", async (req, res, params) => {
    const body = await readJsonBody(req);
    const verifyRun = await orchestrator.runTaskVerifyCommands(params.id, {
      commandIndex: body.commandIndex ?? null,
      timeoutMs: body.timeoutMs,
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

  router.post("/api/tasks/:id/merge", async (req, res, params) => {
    const body = await readJsonBody(req);
    try {
      const result = orchestrator.mergeTask(params.id, body);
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
    sendJson(res, 200, { ok: true, members: orchestrator.memberRegistry.list() });
  });

  router.post("/api/members", async (req, res) => {
    const body = await readJsonBody(req);
    const member = orchestrator.upsertMember(body);
    sendJson(res, 201, { ok: true, member });
  });

  router.patch("/api/members/:id", async (req, res, params) => {
    const body = await readJsonBody(req);
    const member = orchestrator.upsertMember(body, params.id);
    sendJson(res, 200, { ok: true, member });
  });

  router.delete("/api/members/:id", async (_req, res, params) => {
    const resDel = orchestrator.deleteMember(params.id);
    sendJson(res, 200, resDel);
  });

  router.post("/api/members/:id/handshake", async (req, res, params) => {
    const body = await readJsonBody(req);
    const handshake = await orchestrator.handshakeMember(params.id, { timeoutMs: body.timeoutMs });
    sendJson(res, 200, { ok: true, handshake });
  });

  router.post("/api/members/:id/icon", async (req, res, params) => {
    const body = await readJsonBody(req, 12 * 1024 * 1024);
    const member = orchestrator.saveMemberIcon(params.id, body.dataUrl);
    sendJson(res, 200, { ok: true, member });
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
    const resolved = orchestrator.resolveInteractionAndSync(params.id, body);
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

  router.get("/api/reconciliation", async (_req, res) => {
    sendJson(res, 200, { ok: true, report: orchestrator.reconciliationReport });
  });

  router.get("/api/events", async (_req, res, _params, url) => {
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 80));
    sendJson(res, 200, { ok: true, events: orchestrator.storage.readEvents(limit) });
  });

  // M6-P0 秘书 Agent 配置、真实协议握手、远端模型发现与会话编排接口
  router.get("/api/secretary/local/status", async (_req, res) => {
    sendJson(res, 200, await orchestrator.secretary.localStatus());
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
    sendJson(res, result.ok ? 200 : 502, result);
  });

  router.get("/api/secretary/turn/:id", async (_req, res, params) => {
    const turn = orchestrator.secretary.getTurn(params.id);
    if (!turn) return sendError(res, 404, `秘书会话不存在: ${params.id}`);
    sendJson(res, 200, { ok: true, turn });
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

  router.post("/api/terminal/open", async (req, res) => {
    const body = await readJsonBody(req);
    const spec = buildTerminalSpawnSpec(body.targetDir, { terminalApp: body.terminalApp });
    const launched = executeLaunchSpec(
      { action: "spawn", ...spec },
      { dryRun: Boolean(dryRunLaunch || body.dryRun) }
    );
    sendJson(res, 200, launched);
  });
}
