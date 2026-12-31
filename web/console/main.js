(async function () {
  "use strict";

  const [{ createFileBrowser }, { createTreeImport }, { createSecretaryCardRenderer }] = await Promise.all([
    import("/web/console/file-browser.js"),
    import("/web/console/tree-import.js"),
    import("/web/console/secretary-cards.js"),
  ]);

  const BRAND_SVGS = {
    kimi: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9.5" stroke="#75baff" stroke-width="1.8"/><path d="M9 7.5v9M15.2 7.5L10.3 12l5.2 4.5" stroke="#edf5f7" stroke-width="2" stroke-linecap="round"/></svg>',
    openai: '<svg viewBox="0 0 24 24" fill="none"><polygon points="12,3 19.5,7.3 19.5,16.7 12,21 4.5,16.7 4.5,7.3" stroke="#71e4bd" stroke-width="1.8"/><circle cx="12" cy="12" r="3" fill="#71e4bd"/></svg>',
    chatgpt: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.8" stroke="#71e4bd" stroke-width="1.8"/><path d="M8.5 12c0-2 1.6-3.5 3.5-3.5s3.5 1.5 3.5 3.5-1.6 3.5-3.5 3.5" stroke="#edf5f7" stroke-width="1.8" stroke-linecap="round"/></svg>',
    claude: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 3.2v17.6M3.2 12h17.6M5.8 5.8l12.4 12.4M18.2 5.8L5.8 18.2" stroke="#ffd27d" stroke-width="1.9" stroke-linecap="round"/></svg>',
    deepseek: '<svg viewBox="0 0 24 24" fill="none"><path d="M4.5 14.2c1.2-4.6 5.4-7.4 10-6.8 2.8.4 4.8 2.2 5.4 4.7-2.2 1.2-3.9 2.9-5.8 4-3 1.7-6.8 1.5-9.6-1.9z" stroke="#75baff" stroke-width="1.8" fill="rgba(117,186,255,0.2)"/></svg>',
    gemini: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 3c1.2 5.2 3.8 7.8 9 9-5.2 1.2-7.8 3.8-9 9-1.2-5.2-3.8-7.8-9-9 5.2-1.2 7.8-3.8 9-9z" stroke="#75baff" stroke-width="1.8" fill="rgba(117,186,255,0.22)"/></svg>',
    antigravity: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 3.5L19.2 19h-3.6l-3.6-8.2L8.4 19H4.8L12 3.5z" stroke="#71e4bd" stroke-width="1.7" fill="rgba(113,228,189,0.18)" stroke-linejoin="round"/><ellipse cx="12" cy="14.5" rx="8.2" ry="2.6" stroke="#bda3ff" stroke-width="1.5" transform="rotate(-14 12 14.5)"/></svg>',
    cursor: '<svg viewBox="0 0 24 24" fill="none"><path d="M5 4l14 6.5-6.2 2.3L10.5 19 5 4z" stroke="#71e4bd" stroke-width="1.8" fill="rgba(113,228,189,0.2)"/></svg>',
    custom: '<svg viewBox="0 0 24 24" fill="none"><rect x="4" y="4" width="16" height="16" rx="5" stroke="#9eb3bf" stroke-width="1.8"/><path d="M9 12h6M12 9v6" stroke="#71e4bd" stroke-width="1.8" stroke-linecap="round"/></svg>',
  };

  const state = {
    projects: [],
    currentProjectId: "",
    tasks: [],
    progress: null,
    treeHtml: null,
    selectedTaskId: "",
    approvalFocusTaskId: "",
    taskStatusFilter: "all",
    fileNodes: [],
    openDirs: new Set(),
    members: [],
    interactions: [],
    approvalPolicy: "require_approval",
    messages: [],
    pendingChats: [],
    queue: [],
    inflight: null,
    panels: { sidebar: true, inspector: true, launcher: true },
    minimized: { leftFoot: false, dock: false, composer: false },
    sizes: { sidebarW: 272, inspectorW: 312, dockH: 310, composerH: 40 },
    leftTab: "tasks",
    detailTaskId: "",
    chatOpen: false,
    telemetry: null,
    editingMemberId: null,
    bubbleTaskId: "",
    bubbleData: null,
    bubbleLoading: false,
    secretaryConfig: null,
    localSlmStatus: null,
    localWakeBusy: false,
    activeSecretaryTurnId: null,
    secretaryBusyText: "",
    delegateOnce: false,
    delegateSticky: false,
    ledgerSummary: null,
    modelAffinity: null,
  };
  let affinityRequest = 0;

  const DEFAULT_LAYOUT = {
    panels: { sidebar: true, inspector: true, launcher: true },
    minimized: { leftFoot: false, dock: false, composer: false },
    sizes: { sidebarW: 272, inspectorW: 312, dockH: 310, composerH: 52 },
  };

  let appearanceController = null;
  let appearanceSettings = null;
  let appearancePreview = null;
  let ledgerController = null;
  let ledgerPricingController = null;
  let secMemoryController = null;
  let inspirationController = null;
  let inspirationTriggerFn = null;
  let flowLines = null;
  let workerBoard = null, commandDock = null, reviewPanel = null, dominoGlow = null;
  const dominoGlowReady = import("/web/console/domino-glow.js").then(({ createDominoGlowController }) => {
    dominoGlow = createDominoGlowController({
      getTreeContainer: () => document.getElementById("task-tree-box"),
      onUnlocked: (payload) => commandDock?.showDominoUnlocks(payload),
    });
  }).catch(() => null);
  const commandDockReady = import("/web/console/command-dock.js").then(({ createCommandDock }) => {
    commandDock = createCommandDock({
      getState: () => state, api,
      navigate(action, payload) {
        if (action === "ledger") ledgerReady.then(() => ledgerController?.openWindow());
        if (action === "inspiration") {
          inspirationReady.then(() => {
            inspirationController?.open({ seedText: payload?.seedText || "" });
            setStatus(payload?.seedText ? "已弹出灵感记录界面并带入你的想法。" : "已弹出灵感记录界面。");
          });
        }
        if (action === "tree" || action === "approvals") {
          executeSecretaryUiAction({ type: "ui.focus_panel", panel: action === "tree" ? "tasks" : "inbox" });
        }
        if (action === "select_task" && payload?.taskId) {
          state.panels.sidebar = true;
          state.leftTab = "tasks";
          applyPanels();
          showTaskDetails(payload.taskId, true);
        }
      },
      async applied(result, label) {
        state.selectedTaskId = result.taskId;
        if (result.action === "assign") state.detailTaskId = result.taskId;
        state.panels.sidebar = true;
        state.leftTab = "tasks";
        applyPanels();
        await refreshProjectData();
        setStatus(label);
        const card = [...document.querySelectorAll("[data-worker-task-id]")].find(el => el.dataset.workerTaskId === result.taskId);
        if (card && ["dispatch", "assign"].includes(result.action)) {
          card.scrollIntoView({ block: "nearest" });
          card.classList.add("just-dispatched");
        }
        flowLines?.scheduleRender();
      },
    });
  }).catch(err => console.warn("指令窗初始化失败", err));
  let localMonitor = null;
  const localMonitorReady = import("/web/console/local-monitor.js").then(({ createLocalMonitor }) => {
    localMonitor = createLocalMonitor({
      refresh: () => refreshLocalSlmStatus(),
      onLayout: () => flowLines?.scheduleRender(),
    });
    localMonitor.configure(state.secretaryConfig, state.localSlmStatus);
  }).catch(err => console.warn("本地性能监视窗未加载", err));

  try {
    const saved = JSON.parse(localStorage.getItem("ps-console-shell-v3") || localStorage.getItem("ps-console-shell-v2") || "null");
    if (saved && typeof saved === "object") {
      if (saved.panels) Object.assign(state.panels, saved.panels);
      if (saved.minimized) Object.assign(state.minimized, saved.minimized);
      if (saved.sizes) Object.assign(state.sizes, saved.sizes);
      if (saved.leftTab === "files" || saved.leftTab === "tasks") state.leftTab = saved.leftTab;
      state.chatOpen = saved.chatOpen ?? (saved.stageView === "chat");
      if (state.sizes.dockH < 260) state.sizes.dockH = 310;
    }
  } catch {}

  const statusLine = document.getElementById("status-line");
  const setStatus = (msg) => {
    statusLine.textContent = msg;
    statusLine.classList.toggle("active", Boolean(msg));
  };

  const appearanceReady = Promise.all([
    import("/web/appearance-controller.js"),
    import("/web/console/appearance-settings.js"),
    import("/web/console/appearance-preview.js"),
  ]).then(async ([controllerModule, settingsModule, previewModule]) => {
    appearancePreview = previewModule.createAppearancePreview({
      root: document.getElementById("appearance-preview-root"),
    });
    appearanceController = controllerModule.createAppearanceController({
      root: document.documentElement,
      onStatus: setStatus,
      onChange: (current) => {
        appearanceSettings?.renderContrast();
        if (appearancePreview?.isOpen()) appearancePreview.render(current);
      },
    });
    appearanceSettings = settingsModule.createAppearanceSettings({
      controller: appearanceController,
      onStatus: setStatus,
      onUserChange: (current) => {
        appearancePreview?.render(current);
        appearancePreview?.show({ autoHideMs: 1000 });
      },
    });
    await appearanceController.ready;
    appearanceSettings.refresh();
  }).catch(() => setStatus("外观配置加载失败，当前使用默认外观。"));

  function ledgerApi(url, options = {}) {
    const method = options.method || "GET";
    let body;
    if (options.body !== undefined) {
      try {
        body = typeof options.body === "string" ? JSON.parse(options.body) : options.body;
      } catch {
        body = options.body;
      }
    }
    return api(method, url, body);
  }

  const ledgerReady = import("/web/console/ledger.js").then((mod) => {
    ledgerController = mod.createLedgerController({
      api: ledgerApi,
      getProjects: () => state.projects,
      getCurrentProjectId: () => state.currentProjectId,
      setStatus,
      openPricing: () => openSettingsModal("ledger"),
    });
    ledgerPricingController = mod.createLedgerPricingController({
      api: ledgerApi,
      setStatus,
      onSaved: () => {
        ledgerController?.refreshBadge();
        ledgerController?.refresh();
      },
    });
    ledgerPricingController.load();
    return ledgerController;
  }).catch(() => null);

  const secMemoryReady = import("/web/console/secretary-memory.js").then((mod) => {
    secMemoryController = mod.createSecretaryMemoryDrawer({
      api,
      getProjectContext: () => {
        const proj = state.projects.find((p) => p.id === state.currentProjectId);
        return {
          projectId: state.currentProjectId || null,
          projectName: proj?.name || "",
        };
      },
      onStatus: setStatus,
      onConfigRefresh: refreshSecretaryConfig,
    });
    return secMemoryController;
  }).catch(() => null);

  const inspirationReady = import("/web/console/inspirations.js").then((mod) => {
    inspirationTriggerFn = mod.isInspirationTriggerText;
    inspirationController = mod.createInspirationController({
      api,
      getProjectContext: () => {
        const proj = state.projects.find((p) => p.id === state.currentProjectId);
        return {
          projectId: state.currentProjectId || null,
          projectName: proj?.name || "",
        };
      },
      getMembers: () => state.members,
      onStatus: setStatus,
      onTreeUpdated: async () => {
        state.panels.sidebar = true;
        state.leftTab = "tasks";
        applyPanels();
        await refreshProjectData();
      },
    });
    return inspirationController;
  }).catch(() => null);

  async function refreshTelemetry({ refresh = true, silent = true } = {}) {
    if (!state.currentProjectId) {
      state.telemetry = null;
      workerBoard?.render();
      flowLines?.scheduleRender();
      if (state.approvalFocusTaskId) renderInbox();
      return null;
    }
    try {
      const q = refresh ? "?refresh=1" : "?refresh=0";
      const projectId = state.currentProjectId;
      const res = await api("GET", `/api/projects/${encodeURIComponent(projectId)}/telemetry${q}`);
      if (projectId !== state.currentProjectId) return null;
      state.telemetry = res.telemetry || null;
      commandDock?.sync();
      workerBoard?.render();
      flowLines?.scheduleRender();
      if (state.approvalFocusTaskId) renderInbox();
      return state.telemetry;
    } catch (err) {
      if (!silent) setStatus(`刷新工作区遥测失败：${err.message}`);
      return null;
    }
  }

  async function focusTaskMemberWindow(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const member = state.members.find((m) => m.id === task.assignee || m.name === task.assignee);
    if (!member) {
      setStatus(`任务「${task.title}」尚未绑定可唤起的 AI 客户端。`);
      return;
    }
    try {
      const res = await api("POST", `/api/members/${encodeURIComponent(member.id)}/focus-window`, {
        taskId: task.id,
        projectId: state.currentProjectId,
      });
      if (res.mode === "focus_console") {
        focusChatInput();
        setStatus(`@${member.name} 为直连 API 通道，已切换到控制台对话视图。`);
      } else if (res.ok) {
        setStatus(`已切至 @${member.name} 的桌面窗口。`);
      } else {
        setStatus(`切至 @${member.name} 窗口未成功：${res.error || "未知原因"}`);
      }
    } catch (err) {
      setStatus(`唤起窗口失败：${err.message}`);
    }
  }

  async function verifyTaskScopeFromBoard(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    try {
      const res = await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/telemetry`, {});
      if (res.projectTelemetry) state.telemetry = res.projectTelemetry;
      const tTel = res.taskTelemetry || {};
      const oos = tTel.outOfScopeFiles?.length || 0;
      const changed = tTel.changedCount || 0;
      if (oos > 0) {
        setStatus(`⚠ Scope 越界告警：「${task.title}」存在 ${oos} 个越界文件改动（共 ${changed} 个变动）。`);
      } else {
        setStatus(`Scope 核验通过：「${task.title}」共 ${changed} 个改动，全部位于允许范围内。`);
      }
      workerBoard?.render();
      flowLines?.scheduleRender();
    } catch (err) {
      setStatus(`核验 Scope 失败：${err.message}`);
    }
  }

  async function openTaskReviewFromBoard(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    state.selectedTaskId = task.id;
    state.approvalFocusTaskId = task.id;
    state.panels.inspector = true;
    applyPanels();
    renderTasksAndBoard();
    renderInbox();
    reviewPanel?.setTask(task.id);
    const inboxPane = document.getElementById("pane-right-inbox");
    if (inboxPane) inboxPane.scrollTop = 0;
    try {
      if (task.status === "running" && !task.supervision?.managed) {
        await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/transition`, { nextStatus: "pending_review" });
        await refreshProjectData();
        setStatus(`「${task.title}」已送审，请在右侧审批中心核验变更。`);
      }
      await refreshInteractions();
    } catch (err) {
      setStatus(`送审失败 · ${err.message}`);
    }
  }

  async function stopTaskFromWorkbench(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    try {
      await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/stop`, { reason: "user_stopped_workbench" });
      setStatus(`已停止中栏任务「${task.title}」，工作区已有文件均已安全保留。`);
      await refreshProjectData();
    } catch (err) {
      setStatus(`停止任务失败：${err.message}`);
    }
  }

  async function withdrawTaskFromWorkbench(taskId) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;
    try {
      await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/withdraw`, { reason: "user_withdrawn_workbench" });
      if (state.detailTaskId === taskId) clearTaskDetails();
      if (state.approvalFocusTaskId === taskId) {
        state.approvalFocusTaskId = "";
        reviewPanel?.clear();
      }
      setStatus(`已从中栏撤回「${task.title}」，任务已退回左栏待派工（工作区文件均安全保留）。`);
      await refreshProjectData();
    } catch (err) {
      setStatus(`撤回任务失败：${err.message}`);
    }
  }

  async function stopAllRunningWorkbenchTasks() {
    const running = state.tasks.filter((t) => ["running", "waiting_user", "disconnected"].includes(t.status));
    if (!running.length) return;
    const results = await Promise.allSettled(
      running.map((t) => api("POST", `/api/tasks/${encodeURIComponent(t.id)}/stop`, { reason: "user_stopped_all" }))
    );
    const okCount = results.filter((r) => r.status === "fulfilled").length;
    setStatus(`已停止 ${okCount}/${running.length} 个中栏运行中任务，工作区文件均已保留。`);
    await refreshProjectData();
  }

  async function handleTaskMergeSuccess({ taskId, mode = "merge", result } = {}) {
    if (!taskId) return;
    flowLines?.triggerLoopPulse(taskId, "merge_complete", { durationMs: 950 });
    workerBoard?.triggerCardExit(taskId, { durationMs: 440 });
    if (state.detailTaskId === taskId) clearTaskDetails();
    const taskTitle = result?.task?.title || state.tasks.find((t) => t.id === taskId)?.title || taskId;
    setStatus(
      mode === "merge"
        ? `任务「${taskTitle}」已确认合并并标为 ✅ 完成。`
        : `已通过审批，工程进度树「${taskTitle}」已标为 ✅ 完成。`
    );
    await Promise.all([refreshProjectData(), refreshInteractions()]);
  }

  async function handleTaskReworkSuccess({ taskId, rework, result } = {}) {
    if (!taskId) return;
    flowLines?.triggerLoopPulse(taskId, "rework_return", { durationMs: 1200 });
    workerBoard?.highlightReworkCard(taskId, rework, { durationMs: 2600 });
    const taskTitle = result?.task?.title || state.tasks.find((t) => t.id === taskId)?.title || taskId;
    setStatus(`已打回「${taskTitle}」进入第 ${rework?.round || 1} 轮返工，${result?.note || "已回传执行者。"}`);
    await Promise.all([refreshProjectData(), refreshInteractions()]);
  }

  const workbenchReady = Promise.all([
    import("/web/console/flow-lines.js"),
    import("/web/console/worker-board.js"),
    import("/web/console/review-panel.js"),
  ]).then(([flowMod, boardMod, reviewMod]) => {
    const shellEl = document.getElementById("app-shell");
    const svgEl = document.getElementById("flow-lines-svg");
    flowLines = flowMod.createFlowLineEngine({
      shellEl,
      svgEl,
      getTasks: () => state.tasks,
      getTelemetry: () => state.telemetry,
      isActive: () => true,
    });
    reviewPanel = reviewMod.createReviewPanel({
      containerEl: document.getElementById("review-panel-box"),
      api,
      onStatus: setStatus,
      onLayoutChange: () => flowLines?.scheduleRender(),
      onClose: () => {
        state.approvalFocusTaskId = "";
        renderInbox();
      },
      onMergeApproved: handleTaskMergeSuccess,
      onReworkDispatched: handleTaskReworkSuccess,
    });
    workerBoard = boardMod.createWorkerBoard({
      boardEl: document.getElementById("worker-board"),
      viewportEl: document.getElementById("worker-board-viewport"),
      telemetryBarEl: document.getElementById("telemetry-bar"),
      shellEl,
      getState: () => state,
      onSelectTask: (taskId) => {
        state.selectedTaskId = taskId;
        state.approvalFocusTaskId = taskId;
        state.panels.inspector = true;
        applyPanels();
        renderTasksAndBoard();
        renderInbox();
        reviewPanel?.setTask(taskId);
        refreshFiles();
        const inboxPane = document.getElementById("pane-right-inbox");
        if (inboxPane) inboxPane.scrollTop = 0;
      },
      onHoverTask: (taskId) => flowLines?.setHoveredTask(taskId),
      onFocusWindow: focusTaskMemberWindow,
      buildTaskDetails,
      onToggleDetails: toggleTaskDetails,
      onStopTask: stopTaskFromWorkbench,
      onWithdrawTask: withdrawTaskFromWorkbench,
      onStopAllTasks: stopAllRunningWorkbenchTasks,
      onVerifyScope: verifyTaskScopeFromBoard,
      onOpenReview: openTaskReviewFromBoard,
      onRefreshTelemetry: () => refreshTelemetry({ refresh: true, silent: false }),
      onPreviewFile: openFilePreview,
      onLayoutChange: () => flowLines?.scheduleRender(),
      onCardTransition: () => flowLines?.trackTransition(280),
      onStatus: setStatus,
    });
    workerBoard.render();
    flowLines.scheduleRender();
  }).catch(() => null);

  async function api(method, url, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(url, opts);
    const data = await resp.json();
    if (!resp.ok) {
      const err = new Error(data.error || `HTTP ${resp.status}`);
      err.statusCode = resp.status;
      err.details = data;
      throw err;
    }
    return data;
  }

  function applyPanels() {
    const sb = document.getElementById("panel-sidebar");
    const ins = document.getElementById("panel-inspector");
    const ln = document.getElementById("panel-launcher");
    const rLeft = document.getElementById("resizer-left");
    const rRight = document.getElementById("resizer-right");
    const rDock = document.getElementById("resizer-dock");
    const rComp = document.getElementById("resizer-composer");
    const leftFoot = document.getElementById("panel-left-foot");
    const dockPane = document.getElementById("panel-dock");
    const compWrap = document.getElementById("composer-wrap");
    const cmdEl = document.getElementById("cmd-input");

    sb?.classList.toggle("collapsed", !state.panels.sidebar);
    rLeft?.classList.toggle("hidden", !state.panels.sidebar);
    if (sb && state.panels.sidebar) sb.style.width = `${state.sizes.sidebarW}px`;

    ins?.classList.toggle("collapsed", !state.panels.inspector);
    rRight?.classList.toggle("hidden", !state.panels.inspector);
    if (ins && state.panels.inspector) ins.style.width = `${state.sizes.inspectorW}px`;

    ln?.classList.toggle("collapsed", !state.panels.launcher);

    leftFoot?.classList.toggle("minimized", !!state.minimized.leftFoot);
    dockPane?.classList.toggle("minimized", !!state.minimized.dock);
    rDock?.classList.toggle("hidden", !!state.minimized.dock);
    if (dockPane && !state.minimized.dock) dockPane.style.height = `${state.sizes.dockH}px`;

    compWrap?.classList.toggle("minimized", !!state.minimized.composer);
    rComp?.classList.toggle("hidden", !!state.minimized.composer);
    if (cmdEl && !state.minimized.composer) cmdEl.style.height = `${state.sizes.composerH}px`;

    document.querySelectorAll("[data-panel]").forEach((b) => {
      if (b.hasAttribute("aria-pressed")) {
        b.setAttribute("aria-pressed", String(!!state.panels[b.dataset.panel]));
      }
    });
    document.querySelectorAll("[data-min-block]").forEach((b) => {
      const k = b.dataset.minBlock;
      const isMin = !!state.minimized[k];
      if (k === "composer") {
        b.textContent = isMin ? "展开 ▴" : "—";
      } else {
        b.textContent = isMin ? "▸" : "▾";
      }
    });

    document.querySelectorAll("[data-left-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.leftTab === state.leftTab));
    });
    document.getElementById("pane-left-tasks")?.classList.toggle("hidden", state.leftTab !== "tasks");
    document.getElementById("pane-left-files")?.classList.toggle("hidden", state.leftTab !== "files");

    const inspector = state.panels.inspector ? ins : document.body;
    if (chatLaunch.parentElement !== inspector) inspector.appendChild(chatLaunch);
    chatWindow.hidden = !state.chatOpen;
    chatLaunch.setAttribute("aria-expanded", String(state.chatOpen));
    document.querySelector('[data-min-block="dock"]')?.setAttribute("aria-expanded", String(!state.minimized.dock));

    workerBoard?.render();
    flowLines?.scheduleRender();

    try {
      localStorage.setItem(
        "ps-console-shell-v3",
        JSON.stringify({
          panels: state.panels,
          minimized: state.minimized,
          sizes: state.sizes,
          leftTab: state.leftTab,
          chatOpen: state.chatOpen,
        })
      );
    } catch {}
  }

  function togglePanel(key) {
    if (key in state.panels) {
      state.panels[key] = !state.panels[key];
      applyPanels();
    }
  }

  document.querySelectorAll("[data-panel]").forEach((b) => b.addEventListener("click", () => togglePanel(b.dataset.panel)));
  function toggleMinBlock(k) {
    if (k in state.minimized) {
      state.minimized[k] = !state.minimized[k];
      applyPanels();
    }
  }
  document.querySelectorAll("[data-min-block]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleMinBlock(b.dataset.minBlock);
    });
  });
  document.querySelectorAll("[data-min-block-header]").forEach((hdr) => {
    hdr.addEventListener("click", () => toggleMinBlock(hdr.dataset.minBlockHeader));
  });
  document.getElementById("btn-reset-layout")?.addEventListener("click", () => {
    Object.assign(state.panels, DEFAULT_LAYOUT.panels);
    Object.assign(state.minimized, DEFAULT_LAYOUT.minimized);
    Object.assign(state.sizes, DEFAULT_LAYOUT.sizes);
    applyPanels();
    setStatus("已重置所有划分区块尺寸与展开状态。");
  });

  function wireSplitResizer(handleId, { axis, getStart, onDelta, onReset }) {
    const el = document.getElementById(handleId);
    if (!el) return;
    el.addEventListener("dblclick", () => {
      onReset();
      applyPanels();
    });
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startPos = axis === "x" ? e.clientX : e.clientY;
      const startVal = getStart();
      el.classList.add("dragging");
      document.body.classList.add(axis === "x" ? "resizing-col" : "resizing-row");
      try { el.setPointerCapture(e.pointerId); } catch {}

      const onMove = (ev) => {
        const curPos = axis === "x" ? ev.clientX : ev.clientY;
        onDelta(startVal, curPos - startPos);
        applyPanels();
      };
      const onUp = (ev) => {
        el.classList.remove("dragging");
        document.body.classList.remove("resizing-col", "resizing-row");
        try { el.releasePointerCapture(ev.pointerId); } catch {}
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
  }

  wireSplitResizer("resizer-left", {
    axis: "x",
    getStart: () => state.sizes.sidebarW,
    onDelta: (start, dx) => { state.sizes.sidebarW = Math.max(190, Math.min(540, Math.round(start + dx))); },
    onReset: () => { state.sizes.sidebarW = DEFAULT_LAYOUT.sizes.sidebarW; },
  });
  wireSplitResizer("resizer-right", {
    axis: "x",
    getStart: () => state.sizes.inspectorW,
    onDelta: (start, dx) => { state.sizes.inspectorW = Math.max(220, Math.min(560, Math.round(start - dx))); },
    onReset: () => { state.sizes.inspectorW = DEFAULT_LAYOUT.sizes.inspectorW; },
  });
  wireSplitResizer("resizer-dock", {
    axis: "y",
    getStart: () => state.sizes.dockH,
    onDelta: (start, dy) => { state.sizes.dockH = Math.max(260, Math.min(560, Math.round(start - dy))); },
    onReset: () => { state.sizes.dockH = DEFAULT_LAYOUT.sizes.dockH; },
  });
  wireSplitResizer("resizer-composer", {
    axis: "y",
    getStart: () => state.sizes.composerH,
    onDelta: (start, dy) => { state.sizes.composerH = Math.max(32, Math.min(280, Math.round(start - dy))); },
    onReset: () => { state.sizes.composerH = DEFAULT_LAYOUT.sizes.composerH; },
  });
  document.querySelectorAll("[data-left-tab]").forEach((b) => {
    b.addEventListener("click", () => {
      state.leftTab = b.dataset.leftTab;
      applyPanels();
    });
  });
  document.getElementById("btn-quick-new-task")?.addEventListener("click", () => {
    const inp = document.getElementById("cmd-input");
    inp.value = "@新功能 ";
    focusChatInput();
  });
  document.getElementById("btn-quick-gen-tree")?.addEventListener("click", () => {
    const inp = document.getElementById("cmd-input");
    const preferred = state.members.find((m) => m.name === "DeepSeek-Harness") || state.members[0];
    const targetPrefix = preferred ? `@${preferred.name}` : "@任务树";
    if (state.treeHtml?.path) {
      const displayPath = state.treeHtml.relPath || state.treeHtml.path;
      inp.value = `${targetPrefix} 请根据当前工程进度修改任务树 HTML（${displayPath}），更新完成后我会刷新客户端任务树。`;
    } else {
      inp.value = `${targetPrefix} 请根据当前工程进度生成任务树（HTML 格式）`;
    }
    focusChatInput();
  });

  function renderTreeHtmlBinding() {
    const bar = document.getElementById("tree-html-binding");
    const label = document.getElementById("tree-html-path-label");
    const genBtn = document.getElementById("btn-quick-gen-tree");
    const importBtn = document.getElementById("btn-import-tree-html");
    const previewBtn = document.getElementById("btn-preview-tree-html");
    const info = state.treeHtml;
    const bound = Boolean(info?.path && info?.exists !== false);
    const shortName = bound ? (info.relPath || info.path.split(/[\\/]/).pop() || info.path) : "";
    if (bar) bar.classList.toggle("unbound", !bound);
    if (label) {
      if (bound) {
        label.textContent = `📄 ${shortName}`;
        label.title = `已绑定任务树 HTML：${info.path}${info.sourcePath && info.sourcePath !== info.path ? `\n导入来源：${info.sourcePath}` : ""}\n点击查看 HTML 文件；点击顶部刷新按钮可从该文件重新同步任务树`;
      } else {
        label.textContent = "未绑定任务树 HTML（点击导入）";
        label.title = "尚未绑定任务树 HTML，点击此处或下方「导入 HTML」/「预览 HTML」选择文件绑定，绑定后点击顶部刷新按钮可同步";
      }
    }
    if (genBtn) {
      genBtn.textContent = bound ? "AI 修改任务树" : "生成任务树";
      genBtn.title = bound
        ? `向 AI 发送修改指令，直接指向已绑定的 ${shortName}`
        : "向 AI 发送生成 HTML 任务树的指令";
    }
    if (importBtn) {
      importBtn.title = bound
        ? `重新选择 HTML 文件并导入绑定（当前已绑定：${shortName}）`
        : "打开系统文件浏览，选择 HTML 文件直接导入并绑定工程进度树";
    }
    if (previewBtn) {
      previewBtn.title = bound
        ? `预览已绑定的任务树 HTML（${shortName}），弹窗内可直接同步或重新选择其他 HTML`
        : "打开系统文件浏览，选择 HTML 文件先预览任务树，确认后导入并绑定";
    }
  }

  async function refreshBoundTaskTree({ force = true, silentIfUnchanged = false, allowUnbound = false } = {}) {
    if (!state.currentProjectId) {
      if (!silentIfUnchanged) setStatus("请先选择一个本地工程。");
      return { ok: false, error: "未选择工程" };
    }
    try {
      if (!silentIfUnchanged) setStatus("正在从已绑定的任务树 HTML 刷新任务树…");
      const res = await api(
        "POST",
        `/api/projects/${encodeURIComponent(state.currentProjectId)}/tree/refresh`,
        { mode: "replace", force, allowUnbound }
      );
      if (res.tasks) state.tasks = res.tasks;
      if (res.progress) state.progress = res.progress;
      if (res.treeHtml !== undefined) state.treeHtml = res.treeHtml;
      renderTasksAndBoard();
      renderTreeHtmlBinding();
      if (res.refreshed) {
        await refreshFiles();
        setStatus(`已刷新任务树：同步 ${res.taskCount} 个节点（来源：${res.htmlRelPath || res.htmlPath}）。`);
      } else if (res.unbound) {
        if (!silentIfUnchanged) setStatus(res.reason || "未绑定任务树 HTML，请先点击「导入 HTML」或「预览 HTML」绑定。");
      } else if (!silentIfUnchanged) {
        setStatus("任务树 HTML 未检测到变化，已是最新状态。");
      }
      return res;
    } catch (err) {
      if (!silentIfUnchanged) setStatus(`刷新任务树失败：${err.message}`);
      return { ok: false, error: err.message };
    }
  }
  document.getElementById("tree-html-path-label")?.addEventListener("click", () => {
    if (state.treeHtml?.relPath && state.treeHtml?.exists !== false) {
      openFilePreview(state.treeHtml.relPath);
    } else if (state.treeHtml?.path && state.treeHtml?.exists !== false) {
      previewPickedHtmlFile(state.treeHtml.path);
    } else {
      openSystemHtmlPicker("import");
    }
  });
  const TASK_STATUS_LABELS = {
    done: "已完成",
    pending_review: "待审批",
    running: "进行中",
    waiting_user: "待确认",
    ready: "就绪",
    draft: "草稿",
    blocked: "阻塞",
    verify_failed: "校验失败",
    merge_conflict: "合并冲突",
    failed: "失败",
    disconnected: "已断连",
    cancelled: "已取消",
  };
  const TASK_FILTER_LABELS = {
    all: "全部",
    running: "进行中",
    pending_review: "待审批",
    draft: "草稿",
    done: "已完成",
    issue: "异常",
  };
  function matchesTaskStatusFilter(task, filterKey = state.taskStatusFilter) {
    if (!task) return false;
    if (!filterKey || filterKey === "all") return true;
    const st = task.status;
    if (filterKey === "running") return st === "running" || st === "waiting_user";
    if (filterKey === "pending_review") return st === "pending_review";
    if (filterKey === "draft") return st === "draft" || st === "ready";
    if (filterKey === "done") return st === "done";
    if (filterKey === "issue") {
      return st === "blocked" || st === "verify_failed" || st === "merge_conflict" ||
        st === "failed" || st === "disconnected" || st === "cancelled";
    }
    return true;
  }
  function renderTaskFilterBar(childrenByParent = new Map()) {
    const bar = document.getElementById("task-filter-bar");
    if (!bar) return;
    const leaves = state.tasks.filter((t) => !(childrenByParent.get(t.id) || []).length);
    const counts = {
      all: leaves.length,
      running: 0,
      pending_review: 0,
      draft: 0,
      done: 0,
      issue: 0,
    };
    leaves.forEach((t) => {
      for (const key of ["running", "pending_review", "draft", "done", "issue"]) {
        if (matchesTaskStatusFilter(t, key)) counts[key] += 1;
      }
    });
    bar.querySelectorAll("[data-task-filter]").forEach((btn) => {
      const key = btn.dataset.taskFilter;
      btn.setAttribute("aria-pressed", String(key === state.taskStatusFilter));
      const badge = btn.querySelector("[data-filter-count]");
      if (badge && key in counts) badge.textContent = String(counts[key]);
    });
  }
  document.getElementById("task-filter-bar")?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-task-filter]");
    if (!btn) return;
    const next = btn.dataset.taskFilter || "all";
    state.taskStatusFilter = (next !== "all" && state.taskStatusFilter === next) ? "all" : next;
    renderTasksAndBoard();
  });

  const SVG_NS = "http://www.w3.org/2000/svg";
  function createTaskCheckIcon(isDone) {
    const wrap = document.createElement("span");
    wrap.className = isDone ? "task-check done" : "task-check";
    wrap.setAttribute("aria-hidden", "true");
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    const circle = document.createElementNS(SVG_NS, "circle");
    circle.setAttribute("class", "tc-ring");
    circle.setAttribute("cx", "8");
    circle.setAttribute("cy", "8");
    circle.setAttribute("r", "6.25");
    svg.appendChild(circle);
    if (isDone) {
      const tick = document.createElementNS(SVG_NS, "path");
      tick.setAttribute("class", "tc-tick");
      tick.setAttribute("d", "M5.1 8.15L7.1 10.15L11.05 5.95");
      svg.appendChild(tick);
    }
    wrap.appendChild(svg);
    return wrap;
  }

  (() => {
    const strip = document.getElementById("panel-launcher");
    const scroller = document.getElementById("launcher-icons");
    if (!strip || !scroller) return;
    strip.addEventListener("wheel", (e) => {
      const maxScroll = scroller.scrollWidth - scroller.clientWidth;
      if (maxScroll <= 0) return;
      const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (!rawDelta) return;
      const unitScale = e.deltaMode === 1 ? 28 : (e.deltaMode === 2 ? scroller.clientWidth : 1);
      scroller.scrollLeft += rawDelta * unitScale;
      e.preventDefault();
    }, { passive: false });
  })();

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  const { renderFiles, openFilePreview, getPreviewPath } = createFileBrowser({
    state, api, setStatus, applyPanels, focusChatInput, formatBytes,
  });
  const { openSystemHtmlPicker, previewPickedHtmlFile, previewBoundOrPickedHtml } = createTreeImport({
    state, api, setStatus, applyPanels, createTaskCheckIcon, TASK_STATUS_LABELS,
    renderTasksAndBoard, renderTreeHtmlBinding, refreshProjectData, registerPickedFolder, formatBytes,
  });
  document.getElementById("btn-import-tree-html")?.addEventListener("click", () => openSystemHtmlPicker("import"));
  document.getElementById("btn-preview-tree-html")?.addEventListener("click", () => previewBoundOrPickedHtml());

  function renderIcon(box, member) {
    box.textContent = "";
    if (member.customIcon) {
      const img = document.createElement("img");
      img.src = member.customIcon;
      img.alt = member.name;
      box.appendChild(img);
    } else {
      box.innerHTML = BRAND_SVGS[member.brand] || BRAND_SVGS.custom;
    }
  }

  function modelAffinityFallback() {
    if (state.modelAffinity?.status === "loading") return "画像加载中…";
    if (state.modelAffinity?.status === "error") return "画像加载失败";
    return "暂无画像";
  }

  function renderModelAffinity() {
    document.querySelectorAll(".client-affinity[data-member-id], .task-ai-affinity[data-member-id]").forEach((badge) => {
      const recommendation = state.modelAffinity?.recommendations?.find((item) => item.memberId === badge.dataset.memberId) || null;
      badge.hidden = !state.modelAffinity;
      if (recommendation) badge.textContent = recommendation.label;
      else badge.textContent = modelAffinityFallback();
      badge.title = recommendation?.reasons?.join("\n") || "至少 5 个真实已完成任务后才生成评分；缺失成本不计为 0。";
      badge.classList.toggle("is-enough", Boolean(recommendation?.sampleEnough));
      badge.classList.toggle("is-recommended", Boolean(recommendation?.label.startsWith("推荐")));
    });
  }

  function clearModelAffinity() {
    affinityRequest += 1;
    state.modelAffinity = null;
    renderModelAffinity();
  }

  async function loadModelAffinity(taskId) {
    const projectId = state.currentProjectId;
    if (!taskId || !projectId) return;
    if (state.modelAffinity?.taskId === taskId && state.modelAffinity?.projectId === projectId
      && ["loading", "ready"].includes(state.modelAffinity.status)) {
      renderModelAffinity();
      return;
    }
    const request = ++affinityRequest;
    state.modelAffinity = { taskId, projectId, status: "loading", recommendations: [] };
    renderModelAffinity();
    try {
      const result = await api("GET", `/api/projects/${encodeURIComponent(projectId)}/model-affinity?taskId=${encodeURIComponent(taskId)}`);
      if (request !== affinityRequest || state.currentProjectId !== projectId) return;
      state.modelAffinity = { taskId, projectId, status: "ready", recommendations: result.recommendations || [] };
    } catch (error) {
      if (request !== affinityRequest || state.currentProjectId !== projectId) return;
      state.modelAffinity = { taskId, projectId, status: "error", recommendations: [], error: error.message };
    }
    if (request === affinityRequest) renderModelAffinity();
  }

  function renderLauncher() {
    const lBox = document.getElementById("launcher-icons");
    lBox.textContent = "";

    state.members.forEach((m) => {
      const tile = document.createElement("div");
      tile.className = "client-tile";
      tile.dataset.memberId = m.id;
      tile.dataset.memberName = m.name;
      tile.title = `长按或双击任务拖到此图标即分配给 ${m.name}；双击图标跳转（实测握手：${m.handshake?.detail || "未探测"}）`;

      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "tile-edit";
      edit.textContent = "⚙";
      edit.addEventListener("click", (e) => { e.stopPropagation(); openMemberModal(m); });

      const icon = document.createElement("div");
      icon.className = "client-icon";
      renderIcon(icon, m);

      const info = document.createElement("div");
      info.className = "client-info";

      const nm = document.createElement("div");
      nm.className = "client-name";
      nm.textContent = m.name;

      const hs = document.createElement("div");
      const st = m.handshake?.status || "unverified";
      hs.className = `client-hs ${m.handshake?.ok ? "ok" : (st === "unverified" ? "" : "err")}`;
      const shortSt = st === "gui_bridge_ready" ? "GUI 就绪" : (st === "connected" ? "CLI 连通" : st);
      hs.textContent = m.handshake?.ok ? `${shortSt} · ${m.handshake.latencyMs}ms` : shortSt;

      const affinity = document.createElement("span");
      affinity.className = "client-affinity";
      affinity.dataset.memberId = m.id;
      affinity.hidden = !state.modelAffinity;

      info.append(nm, hs, affinity);
      tile.append(icon, info, edit);
      tile.addEventListener("dblclick", async () => {
        try {
          const res = await api("POST", `/api/members/${encodeURIComponent(m.id)}/launch`, {});
          if (res.spec?.action === "focus_chat") {
            const inp = document.getElementById("cmd-input");
            inp.value = res.spec.prefill;
            focusChatInput();
            setStatus(`已聚焦命令框并选中 ${res.spec.prefill}`);
          } else {
            setStatus(`已触发白名单客户端跳转：${m.name}`);
          }
        } catch (err) {
          setStatus(`跳转失败：${err.message}`);
        }
      });
      lBox.appendChild(tile);

    });
    renderModelAffinity();
  }

  function renderTasksAndBoard() {
    const tBox = document.getElementById("task-tree-box");
    const focusedRow = document.activeElement?.closest(".task-row")?.dataset.taskId;
    tBox.textContent = "";
    if (state.detailTaskId && (state.selectedTaskId !== state.detailTaskId ||
        !state.tasks.some(task => task.id === state.detailTaskId))) clearTaskDetails();

    document.getElementById("progress-summary").textContent = state.progress
      ? `真实叶进度：${state.progress.doneLeaves}/${state.progress.validLeaves}`
      : "叶进度：—";

    if (!state.tasks.length) {
      state.selectedTaskId = "";
      state.approvalFocusTaskId = "";
      renderTaskFilterBar();
      commandDock?.sync();
      const tEmpty = document.createElement("div");
      tEmpty.style.color = "var(--faint)";
      tEmpty.style.fontSize = "12px";
      tEmpty.style.padding = "10px 4px";
      tEmpty.textContent = "尚无任务节点。可在右下角多 AI 对话输入 @新功能 <描述> 或点击下方按钮创建草稿。";
      tBox.appendChild(tEmpty);

      workerBoard?.render();
      flowLines?.scheduleRender();
      renderInbox();
      return;
    }
    if (!state.tasks.some((t) => t.id === state.selectedTaskId)) {
      state.selectedTaskId = state.tasks[0].id;
    }

    commandDock?.sync();
    // 按父子层级渲染真正的工程进度树缩进
    const childrenByParent = new Map();
    const taskById = new Map(state.tasks.map((t) => [t.id, t]));
    state.tasks.forEach((t) => {
      const key = t.parentId && taskById.has(t.parentId) && t.parentId !== t.id ? t.parentId : "__root__";
      if (!childrenByParent.has(key)) childrenByParent.set(key, []);
      childrenByParent.get(key).push(t);
    });
    renderTaskFilterBar(childrenByParent);

    const activeFilter = state.taskStatusFilter || "all";
    const directMatchIds = new Set();
    const visibleIds = new Set();
    if (activeFilter !== "all") {
      state.tasks.forEach((t) => {
        if (!matchesTaskStatusFilter(t, activeFilter)) return;
        directMatchIds.add(t.id);
        let cur = t;
        const seen = new Set();
        while (cur && !seen.has(cur.id)) {
          seen.add(cur.id);
          visibleIds.add(cur.id);
          cur = cur.parentId && cur.parentId !== cur.id ? taskById.get(cur.parentId) : null;
        }
      });
    }

    function renderTaskBranch(parentKey, depth) {
      const list = childrenByParent.get(parentKey) || [];
      list.forEach((t) => {
        if (activeFilter !== "all" && !visibleIds.has(t.id)) return;
        const hasKids = (childrenByParent.get(t.id) || []).length > 0;
        const isDone = t.status === "done";
        const isContextOnly = activeFilter !== "all" && !directMatchIds.has(t.id);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `task-row${isDone ? " is-done" : ""}${isContextOnly ? " is-filter-context" : ""}`;
        btn.dataset.taskId = t.id;
        btn.style.paddingLeft = `${10 + Math.min(depth, 4) * 14}px`;
        btn.setAttribute("aria-selected", String(t.id === state.selectedTaskId));
        btn.title = "点击选中 · 长按或双击拖入工作台查看详情 · 右键分配 AI · Enter 展开或收起";
        btn.setAttribute("aria-expanded", String(state.detailTaskId === t.id));
        btn.setAttribute("aria-keyshortcuts", "Enter Alt+Enter");

        const left = document.createElement("span");
        left.className = "task-main";
        const prefixText = depth > 0 ? "└" : (hasKids ? "▾" : "");
        if (prefixText) {
          const pref = document.createElement("span");
          pref.className = "task-prefix";
          pref.textContent = prefixText;
          left.appendChild(pref);
        }
        left.appendChild(createTaskCheckIcon(isDone));
        const titleSpan = document.createElement("span");
        titleSpan.className = "task-title";
        titleSpan.textContent = t.title;
        titleSpan.title = t.title + " · " + btn.title;
        left.appendChild(titleSpan);
        if (t.assignee) {
          const chip = document.createElement("span");
          chip.className = "task-assignee";
          chip.textContent = assigneeDisplayName(t);
          chip.title = `执行者：${assigneeDisplayName(t)}`;
          left.appendChild(chip);
        }

        const right = document.createElement("span");
        right.className = `st-pill st-${t.status}`;
        right.textContent = TASK_STATUS_LABELS[t.status] || t.status;
        const flowHandle = document.createElement("span");
        flowHandle.className = "task-flow-handle";
        flowHandle.title = "长按或双击后拖入中栏查看详情";
        btn.append(left, right, flowHandle);
        attachTaskRowGestures(btn, t);
        btn.addEventListener("mouseenter", () => flowLines?.setHoveredTask(t.id));
        btn.addEventListener("mouseleave", () => flowLines?.setHoveredTask(null));
        btn.addEventListener("click", () => {
          if (Date.now() < suppressClickUntil) return;
          if (state.bubbleTaskId && state.bubbleTaskId !== t.id) {
            state.bubbleTaskId = "";
            state.bubbleData = null;
          }
          state.selectedTaskId = t.id;
          renderTasksAndBoard();
          refreshFiles();
        });
        tBox.appendChild(btn);
        renderTaskBranch(t.id, depth + 1);
      });
    }
    if (activeFilter !== "all" && !visibleIds.size) {
      const empty = document.createElement("div");
      empty.className = "task-filter-empty";
      const msg = document.createElement("span");
      msg.textContent = `当前「${TASK_FILTER_LABELS[activeFilter] || activeFilter}」筛选下暂无任务节点。`;
      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "btn btn-xs";
      resetBtn.textContent = "显示全部任务";
      resetBtn.addEventListener("click", () => {
        state.taskStatusFilter = "all";
        renderTasksAndBoard();
      });
      empty.append(msg, resetBtn);
      tBox.appendChild(empty);
    } else {
      renderTaskBranch("__root__", 0);
    }

    if (state.approvalFocusTaskId && !state.tasks.some((t) => t.id === state.approvalFocusTaskId)) {
      state.approvalFocusTaskId = "";
    }
    if (focusedRow) tBox.querySelector(`[data-task-id="${CSS.escape(focusedRow)}"]`)?.focus({ preventScroll: true });
    dominoGlow?.reapplyToDom();
    workerBoard?.render();
    flowLines?.scheduleRender();
    renderInbox();
  }

  function clearTaskDetails() {
    state.detailTaskId = "";
    state.bubbleTaskId = "";
    state.bubbleData = null;
    state.bubbleLoading = false;
  }

  function showTaskDetails(taskId, focus = false) {
    if (!taskId || !state.tasks.some(t => t.id === taskId)) return;
    closeTaskAiPopover();
    if (state.detailTaskId !== taskId) clearTaskDetails();
    state.detailTaskId = state.selectedTaskId = taskId;
    renderTasksAndBoard();
    refreshFiles();
    const card = document.querySelector(`[data-worker-task-id="${CSS.escape(taskId)}"]`);
    card?.scrollIntoView({ block: "nearest" });
    if (focus) card?.querySelector(".detail-toggle")?.focus({ preventScroll: true });
  }

  function toggleTaskDetails(taskId) {
    if (state.detailTaskId !== taskId) return showTaskDetails(taskId, true);
    clearTaskDetails();
    renderTasksAndBoard();
    const id = CSS.escape(taskId);
    const origin = document.querySelector(`[data-worker-task-id="${id}"] .detail-toggle`) ||
      document.querySelector(`.task-row[data-task-id="${id}"]`);
    origin?.focus({ preventScroll: true });
  }

  function buildTaskDetails(cur) {
    const card = document.createElement("div");
    card.className = "task-details";
    const dl = document.createElement("dl");
    dl.className = "kv";
    const addKv = (k, v) => {
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd"); dd.textContent = v || "—";
      dl.append(dt, dd);
    };
    addKv("目标", cur.contract?.goal);
    addKv("允许范围", (cur.contract?.allowedPaths || []).join(", "));
    if (cur.contract?.forbiddenPaths?.length) addKv("禁止范围", cur.contract.forbiddenPaths.join(", "));
    if (cur.contract?.verifyCommands?.length) addKv("验证命令", cur.contract.verifyCommands.join("\n"));
    if (cur.dependsOn?.length) addKv("依赖任务", cur.dependsOn.map(id => state.tasks.find(t => t.id === id)?.title || id).join("、"));
    const lastRun = (cur.runs || [])[cur.runs.length - 1];
    addKv("Worktree", lastRun ? `${lastRun.branch} (${lastRun.worktreePath})` : "待派工");
    if (lastRun) addKv("检查点", lastRun.checkpoints?.join(" → "));

    const row = document.createElement("div");
    row.className = "actions-row";
    const addBtn = (label, cls, fn) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = `btn btn-xs ${cls || ""}`.trim(); b.textContent = label;
      b.addEventListener("click", async () => {
        b.disabled = true;
        try { await fn(); }
        catch (err) { setStatus(err.message); }
        finally { b.disabled = false; }
      });
      row.appendChild(b);
    };
    if (cur.status === "draft") {
      addBtn("确认待派工", "btn-primary", async () => {
        await api("POST", `/api/tasks/${encodeURIComponent(cur.id)}/transition`, { nextStatus: "ready" });
        await refreshProjectData();
      });
    }
    if (lastRun && !["done", "cancelled"].includes(cur.status)) {
      addBtn("检查 Scope Guard", "", async () => {
        const r = await api("POST", `/api/tasks/${encodeURIComponent(cur.id)}/verify`, {});
        setStatus(`Scope 检查：变更 ${r.scope.changedFiles.length} 个，越界 ${r.scope.outOfScopeFiles.length} 个`);
        await refreshProjectData();
      });
      addBtn("创建检查点", "", async () => {
        const r = await api("POST", `/api/tasks/${encodeURIComponent(cur.id)}/checkpoint`, {});
        setStatus(`已创建轻量检查点：${r.checkpoint.ref}`);
        await refreshProjectData();
      });
    }
    const execEditor = buildExecutorEditor(cur);
    addBtn(state.bubbleTaskId === cur.id ? "收起绑定 AI 气泡" : "查看绑定 AI 气泡", "", () => {
      if (state.bubbleTaskId === cur.id) closeTaskBubbles();
      else openTaskBubbles(cur.id);
    });
    if (cur.assignee && canAssignTask(cur)) {
      addBtn("取消分配", "", async () => {
        try {
          await api("DELETE", `/api/tasks/${encodeURIComponent(cur.id)}/assign`);
          setStatus(`已取消任务「${cur.title}」的执行者分配。`);
          await refreshProjectData();
        } catch (err) {
          setStatus(`取消分配失败：${err.message}`);
        }
      });
    }
    if (cur.assignee && !["done", "cancelled", "running", "waiting_user", "blocked"].includes(cur.status)) {
      const redispatch = ["disconnected", "failed", "verify_failed", "pending_review"].includes(cur.status);
      addBtn(redispatch ? "重新派工给执行者" : "分配并派工", "btn-warn", async () => {
        try {
          if (cur.status === "draft") {
            await api("POST", `/api/tasks/${encodeURIComponent(cur.id)}/transition`, { nextStatus: "ready" });
          }
          await api("POST", `/api/tasks/${encodeURIComponent(cur.id)}/assign-and-dispatch`, { memberId: cur.assignee });
          setStatus(`已派发任务「${cur.title}」给 ${assigneeDisplayName(cur)}，AI 正在隔离工作区执行，完成后自动回传成果。`);
          await refreshProjectData();
          if (state.detailTaskId === cur.id) await openTaskBubbles(cur.id, { silent: true });
        } catch (err) {
          setStatus(`分配并派工失败：${err.message}`);
        }
      });
    }
    card.append(dl, execEditor, row);
    renderTaskBubbles(card, cur);
    return card;
  }


  const TASK_LONG_PRESS_MS = 480;
  const TASK_DOUBLE_CLICK_MS = 380;
  const TASK_DOUBLE_CLICK_DISTANCE = 18;
  const TASK_DRAG_THRESHOLD = 6;
  let suppressClickUntil = 0;
  let lastTaskTap = null;
  let taskGesture = null;
  let stickyTaskDrag = null;
  let dragGhostEl = null;
  let dragTargetEl = null;
  let taskAiPopoverEl = null;
  let taskAiPopoverTaskId = "";

  function formatClock(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function assigneeDisplayName(task) {
    if (!task?.assignee) return "未分配";
    if (task.assigneeRef?.name) return `@${task.assigneeRef.name}`;
    const m = state.members.find((x) => x.id === task.assignee || x.name === task.assignee);
    return m ? `@${m.name}` : String(task.assignee);
  }

  function closeTaskAiPopover() {
    taskAiPopoverEl?.remove();
    taskAiPopoverEl = null;
    taskAiPopoverTaskId = "";
    clearModelAffinity();
    document.querySelectorAll(".task-row.is-longpressing").forEach((el) => el.classList.remove("is-longpressing"));
  }

  function availableExecutors() {
    return state.members.filter(m => m.enabled !== false && m.kind !== "mcp");
  }
  function canAssignTask(task) {
    return !["done", "cancelled", "running", "waiting_user", "disconnected"].includes(task.status);
  }

  async function assignTaskToMember(task, memberId, memberName = "") {
    if (!task?.id || !memberId) return;
    if (!canAssignTask(task) || !availableExecutors().some(m => m.id === memberId)) {
      setStatus("当前任务或成员不支持分配。");
      return;
    }
    const projectId = state.currentProjectId;
    const targetName = memberName || state.members.find((x) => x.id === memberId)?.name || memberId;
    try {
      await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/assign`, { memberId });
      if (state.currentProjectId !== projectId) return;
      setStatus(`已将任务「${task.title}」分配给 @${targetName}（仅绑定，未派工）。`);
      closeTaskAiPopover();
      await refreshProjectData();
      if (state.currentProjectId === projectId) await openTaskBubbles(task.id, { silent: true });
    } catch (err) {
      setStatus(`分配任务失败：${err.message}`);
    }
  }

  function openTaskAiPopover(task, anchorEl) {
    if (!task || !anchorEl) return;
    closeTaskAiPopover();
    taskAiPopoverTaskId = task.id;
    anchorEl.classList.add("is-longpressing");

    const pop = document.createElement("div");
    pop.className = "task-ai-popover";
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", `为任务「${task.title}」选择或拖拽分配 AI`);

    const head = document.createElement("div");
    head.className = "task-ai-popover-head";
    const title = document.createElement("span");
    title.className = "task-ai-popover-title";
    title.textContent = task.assignee ? `已绑定 ${assigneeDisplayName(task)}` : "拖拽或点击分配 AI";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-ghost btn-xs";
    closeBtn.textContent = "✕";
    closeBtn.title = "关闭 (Esc)";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTaskAiPopover();
    });
    head.append(title, closeBtn);
    pop.appendChild(head);

    const hint = document.createElement("div");
    hint.className = "task-ai-popover-hint";
    hint.textContent = canAssignTask(task) ? "点击成员图标完成绑定，派工需在信息卡中操作。" : "当前任务状态不可更换执行者。";
    pop.appendChild(hint);

    const badgesWrap = document.createElement("div");
    badgesWrap.className = "task-ai-badges";

    const executors = availableExecutors();
    if (!executors.length) {
      const empty = document.createElement("div");
      empty.className = "bubble-empty";
      empty.textContent = "尚未配置 AI 客户端，请先在右上角设置中添加。";
      badgesWrap.appendChild(empty);
    } else {
      executors.forEach((m) => {
        const isAssigned = task.assignee === m.id || task.assignee === m.name;
        const badge = document.createElement("button");
        badge.type = "button";
        badge.className = `task-ai-badge${isAssigned ? " is-assigned" : ""}`;
        badge.disabled = !canAssignTask(task);
        badge.dataset.memberId = m.id;
        badge.dataset.memberName = m.name;
        badge.title = `${isAssigned ? "当前已绑定" : "拖拽松手或点击分配给"} @${m.name} (${m.tier || m.kind})`;

        const iconBox = document.createElement("span");
        iconBox.className = "task-ai-badge-icon";
        renderIcon(iconBox, m);

        const nameSpan = document.createElement("span");
        nameSpan.textContent = m.name;

        const dot = document.createElement("span");
        dot.className = `task-ai-badge-dot${m.handshake?.ok ? " ok" : ""}`;

        const affinity = document.createElement("span");
        affinity.className = "task-ai-affinity";
        affinity.dataset.memberId = m.id;
        affinity.hidden = !state.modelAffinity;

        badge.append(iconBox, nameSpan, dot);
        if (isAssigned) {
          const chk = document.createElement("span");
          chk.className = "task-ai-badge-check";
          chk.textContent = "✓";
          badge.appendChild(chk);
        }
        badge.appendChild(affinity);

        badge.addEventListener("click", async (e) => {
          e.stopPropagation();
          await assignTaskToMember(task, m.id, m.name);
        });
        badgesWrap.appendChild(badge);
      });
    }
    pop.appendChild(badgesWrap);

    const foot = document.createElement("div");
    foot.className = "task-ai-popover-foot";
    const view = document.createElement("button");
    view.type = "button";
    view.className = "btn btn-xs";
    view.textContent = "查看详情";
    view.addEventListener("click", () => showTaskDetails(task.id, true));
    foot.appendChild(view);
    const bubbleBtn = document.createElement("button");
    bubbleBtn.type = "button";
    bubbleBtn.className = "btn btn-xs";
    bubbleBtn.textContent = "💬 查看对话气泡";
    bubbleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTaskAiPopover();
      openTaskBubbles(task.id);
    });
    foot.appendChild(bubbleBtn);

    if (task.assignee && canAssignTask(task)) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "btn btn-ghost btn-xs";
      clearBtn.textContent = "取消绑定";
      clearBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        try {
          await api("DELETE", `/api/tasks/${encodeURIComponent(task.id)}/assign`);
          setStatus(`已取消任务「${task.title}」的执行者分配。`);
          closeTaskAiPopover();
          await refreshProjectData();
        } catch (err) {
          setStatus(`取消分配失败：${err.message}`);
        }
      });
      foot.appendChild(clearBtn);
    }
    pop.appendChild(foot);

    document.body.appendChild(pop);
    taskAiPopoverEl = pop;

    // 紧贴任务节点右侧浮现，并自动防越界贴边
    const rect = anchorEl.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    let left = rect.right + 10;
    if (left + popRect.width > window.innerWidth - 12) {
      left = Math.max(12, rect.left - popRect.width - 10);
    }
    let top = rect.top - 8;
    if (top + popRect.height > window.innerHeight - 12) {
      top = Math.max(12, window.innerHeight - popRect.height - 12);
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    loadModelAffinity(task.id);
  }

  document.addEventListener("pointerdown", (e) => {
    if (!taskAiPopoverEl) return;
    if (taskAiPopoverEl.contains(e.target)) return;
    if (e.target.closest?.(".task-row.is-longpressing")) return;
    closeTaskAiPopover();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && taskAiPopoverEl) {
      e.preventDefault();
      closeTaskAiPopover();
    }
  });

  let bubbleRequest = 0;
  async function openTaskBubbles(taskId, { silent = false } = {}) {
    if (!state.tasks.some(t => t.id === taskId)) return;
    const request = ++bubbleRequest;
    state.detailTaskId = taskId;
    state.bubbleTaskId = taskId;
    state.bubbleData = null;
    state.bubbleLoading = true;
    state.selectedTaskId = taskId;
    renderTasksAndBoard();
    try {
      const res = await api("GET", `/api/tasks/${encodeURIComponent(taskId)}/binding`);
      if (request !== bubbleRequest || state.bubbleTaskId !== taskId) return;
      state.bubbleData = res;
    } catch (err) {
      if (request !== bubbleRequest || state.bubbleTaskId !== taskId) return;
      state.bubbleData = { error: err.message };
      if (!silent) setStatus(`读取绑定 AI 气泡失败：${err.message}`);
    } finally {
      if (request === bubbleRequest && state.bubbleTaskId === taskId) {
        state.bubbleLoading = false;
        renderTasksAndBoard();
      }
    }
  }

  function closeTaskBubbles() {
    state.bubbleTaskId = "";
    state.bubbleData = null;
    state.bubbleLoading = false;
    renderTasksAndBoard();
  }

  function renderTaskBubbles(container, cur) {
    if (state.bubbleTaskId !== cur.id) return;
    const section = document.createElement("div");
    section.className = "bubble-stack";
    const head = document.createElement("div");
    head.className = "bubble-head";
    const title = document.createElement("span");
    title.className = "bubble-title";
    title.textContent = "绑定 AI · 对话气泡";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-ghost btn-xs";
    closeBtn.textContent = "收起";
    closeBtn.addEventListener("click", closeTaskBubbles);
    head.append(title, closeBtn);
    section.appendChild(head);

    if (state.bubbleLoading) {
      const loading = document.createElement("div");
      loading.className = "bubble-empty";
      loading.textContent = "正在读取绑定 AI 与关联对话…";
      section.appendChild(loading);
      container.appendChild(section);
      return;
    }
    const data = state.bubbleData;
    if (!data || data.error) {
      const errBox = document.createElement("div");
      errBox.className = "bubble-empty";
      errBox.textContent = data?.error ? `读取失败：${data.error}` : "暂无绑定信息";
      section.appendChild(errBox);
      container.appendChild(section);
      return;
    }

    const assignee = data.assignee;
    const member = assignee
      ? (state.members.find((m) => m.id === assignee.id) || state.members.find((m) => m.name === assignee.name) || null)
      : null;
    const memberRow = document.createElement("div");
    memberRow.className = "bubble-member";
    const avatar = document.createElement("span");
    avatar.className = "bubble-avatar";
    if (member) {
      renderIcon(avatar, member);
    } else {
      avatar.textContent = "AI";
    }
    const memberInfo = document.createElement("div");
    memberInfo.className = "bubble-member-info";
    const memberName = document.createElement("span");
    memberName.className = "bubble-member-name";
    memberName.textContent = assignee ? `@${assignee.name}` : "尚未绑定 AI";
    const memberSub = document.createElement("span");
    memberSub.className = "bubble-member-sub";
    if (assignee) {
      memberSub.textContent = `${assignee.tier || "AI"} · ${assignee.kind || "member"}${data.assigneeAvailable === false ? " · 已离线" : ""}`;
    } else {
      memberSub.textContent = "长按或双击任务拖到顶部 AI 图标，或右键分配成员";
    }
    memberInfo.append(memberName, memberSub);
    memberRow.append(avatar, memberInfo);
    section.appendChild(memberRow);

    const activeRun = (data.runs || []).find((r) => r.active) || (data.runs || [])[(data.runs || []).length - 1];
    if (activeRun) {
      const runBadge = document.createElement("div");
      runBadge.className = "bubble-run";
      const deliveryState = activeRun.delivery
        ? (activeRun.delivery.ok ? ` · 已交付 ${activeRun.delivery.channel}（${activeRun.delivery.latencyMs}ms）` : ` · 交付失败：${activeRun.delivery.error || "未知错误"}`)
        : " · 等待交付";
      runBadge.textContent = `${activeRun.id} · ${activeRun.branch} · ${formatClock(activeRun.startedAt)}${deliveryState}`;
      section.appendChild(runBadge);
    }

    const messages = data.messages || [];
    if (!messages.length) {
      const empty = document.createElement("div");
      empty.className = "bubble-empty";
      empty.textContent = "该任务尚未与 AI 交互。长按或双击任务拖到顶部 AI 图标完成分配，或 @ 该 AI 继续对话。";
      section.appendChild(empty);
    } else {
      messages.forEach((m) => {
        const row = document.createElement("div");
        row.className = `bubble-row${m.role === "user" ? " is-user" : ""}${String(m.channel || "").startsWith("task_") ? " is-system" : ""}`;
        const bubble = document.createElement("div");
        bubble.className = "bubble";
        const meta = document.createElement("div");
        meta.className = "bubble-meta";
        const who = document.createElement("span");
        who.textContent = m.sender || "AI";
        const when = document.createElement("span");
        when.textContent = formatClock(m.createdAt);
        meta.append(who, when);
        const body = document.createElement("div");
        body.className = "bubble-text";
        body.textContent = m.text || "";
        bubble.append(meta, body);
        if (m.channel === "task_dispatch" && m.runId) {
          const tag = document.createElement("span");
          tag.className = "bubble-tag";
          tag.textContent = m.runId;
          bubble.appendChild(tag);
        }
        row.appendChild(bubble);
        section.appendChild(row);
      });
    }
    container.appendChild(section);
  }

  function buildExecutorEditor(cur) {
    const wrap = document.createElement("div");
    wrap.className = "exec-editor";
    const label = document.createElement("span");
    label.className = "exec-label";
    label.textContent = "执行者";
    const select = document.createElement("select");
    select.className = "exec-select";
    select.setAttribute("aria-label", "为当前任务查看或分配执行者");
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "未分配";
    select.appendChild(none);
    let matched = false;
    select.disabled = !canAssignTask(cur);
    availableExecutors().forEach((m) => {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = `${m.name} · ${m.tier || "AI"}${m.handshake?.ok ? " · 已握手" : ""}`;
      if (m.id === cur.assignee) {
        opt.selected = true;
        matched = true;
      }
      select.appendChild(opt);
    });
    if (cur.assignee && !matched) {
      const ghost = document.createElement("option");
      ghost.value = "";
      ghost.textContent = `${cur.assigneeRef?.name || cur.assignee}（未注册 / 已离线）`;
      ghost.selected = true;
      select.appendChild(ghost);
    }
    select.addEventListener("change", async () => {
      const memberId = select.value;
      try {
        if (!memberId) {
          await api("DELETE", `/api/tasks/${encodeURIComponent(cur.id)}/assign`);
          setStatus(`已取消任务「${cur.title}」的执行者分配。`);
        } else {
          await api("POST", `/api/tasks/${encodeURIComponent(cur.id)}/assign`, { memberId });
          const m = state.members.find((x) => x.id === memberId);
          setStatus(`已将任务「${cur.title}」分配给 ${m ? `@${m.name}` : memberId}（仅绑定，未派工）。`);
        }
        await refreshProjectData();
        if (state.detailTaskId === cur.id) await openTaskBubbles(cur.id, { silent: true });
      } catch (err) {
        setStatus(`分配执行者失败：${err.message}`);
        select.value = cur.assignee || "";
      }
    });
    wrap.append(label, select);
    return wrap;
  }

  function selectTaskRowInPlace(taskId) {
    state.selectedTaskId = taskId;
    document.querySelectorAll(".task-row[data-task-id]").forEach(el => {
      el.setAttribute("aria-selected", el.dataset.taskId === taskId ? "true" : "false");
    });
  }

  function cancelStickyTaskDrag(showCancelStatus = false) {
    const s = stickyTaskDrag;
    if (!s) return;
    s.cleanup();
    if (showCancelStatus) {
      suppressClickUntil = Date.now() + 450;
      setStatus("已取消拖动。");
    }
    flowLines?.endDragLine();
    workerBoard?.setDropHighlight(false);
    closeDragGhost();
  }

  function startStickyTaskDrag(task, ev) {
    cancelStickyTaskDrag(false);
    startTaskDrag(task, ev);
    setStatus("已双击选中，移动并点击工作台查看详情或顶部 AI 图标绑定成员；按 Esc 或点击空白取消。");
    const s = { taskId: task.id, projectId: state.currentProjectId };
    stickyTaskDrag = s;
    const onMove = (moveEv) => {
      moveTaskDrag(moveEv);
    };
    const onDropDown = (downEv) => {
      if (downEv.button !== 0) {
        downEv.preventDefault();
        downEv.stopPropagation();
        cancelStickyTaskDrag(true);
        return;
      }
      const current = state.tasks.find(t => t.id === s.taskId);
      if (!current || state.currentProjectId !== s.projectId) {
        cancelStickyTaskDrag(true);
        return;
      }
      downEv.preventDefault();
      downEv.stopPropagation();
      suppressClickUntil = Date.now() + 450;
      const swallowNextClick = (clickEv) => {
        clickEv.preventDefault();
        clickEv.stopPropagation();
      };
      window.addEventListener("click", swallowNextClick, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallowNextClick, true), 450);
      s.cleanup();
      endTaskDrag(downEv, current);
    };
    const onContext = (ctxEv) => {
      ctxEv.preventDefault();
      cancelStickyTaskDrag(true);
    };
    const onKey = (keyEv) => {
      if (keyEv.key === "Escape") {
        keyEv.preventDefault();
        cancelStickyTaskDrag(true);
      }
    };
    const onBlur = () => cancelStickyTaskDrag(true);
    s.cleanup = () => {
      stickyTaskDrag = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerdown", onDropDown, true);
      window.removeEventListener("contextmenu", onContext, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerdown", onDropDown, true);
    window.addEventListener("contextmenu", onContext, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
  }

  function cancelTaskGesture() {
    cancelStickyTaskDrag(true);
    const g = taskGesture;
    if (!g) return;
    g.cleanup();
    if (g.longPressed) {
      suppressClickUntil = Date.now() + 450;
      setStatus("已取消拖动。");
    }
    flowLines?.endDragLine();
    workerBoard?.setDropHighlight(false);
    closeDragGhost();
  }

  function attachTaskRowGestures(btn, task) {
    btn.addEventListener("pointerdown", (e) => {
      if (stickyTaskDrag) return;
      if (e.button !== 0 || !e.isPrimary || e.ctrlKey) return;
      cancelTaskGesture();
      closeTaskAiPopover();
      suppressClickUntil = 0;
      const now = Date.now();
      const isDoubleTap = Boolean(
        lastTaskTap
        && lastTaskTap.taskId === task.id
        && lastTaskTap.projectId === state.currentProjectId
        && (now - lastTaskTap.time) <= TASK_DOUBLE_CLICK_MS
        && Math.hypot(e.clientX - lastTaskTap.x, e.clientY - lastTaskTap.y) <= TASK_DOUBLE_CLICK_DISTANCE
      );
      const g = {
        pointerId: e.pointerId, startX: e.clientX, startY: e.clientY,
        projectId: state.currentProjectId, dragged: false, longPressed: false, doubleClick: false,
      };
      taskGesture = g;
      const onWindowMove = (ev) => {
        if (ev.pointerId !== g.pointerId) return;
        if (!g.dragged && Math.hypot(ev.clientX - g.startX, ev.clientY - g.startY) > TASK_DRAG_THRESHOLD) {
          if (!g.longPressed) {
            lastTaskTap = null;
            suppressClickUntil = Date.now() + 450;
            cancelTaskGesture();
            return;
          }
          g.dragged = true;
          startTaskDrag(task, ev);
        }
        if (g.dragged) moveTaskDrag(ev);
      };
      const onWindowUp = (ev) => {
        if (ev.pointerId !== g.pointerId) return;
        const current = state.tasks.find(t => t.id === task.id);
        if (!current || state.currentProjectId !== g.projectId) return cancelTaskGesture();
        g.cleanup();
        if (!g.longPressed) {
          lastTaskTap = {
            taskId: task.id,
            projectId: g.projectId,
            time: Date.now(),
            x: ev.clientX,
            y: ev.clientY,
          };
          return;
        }
        suppressClickUntil = Date.now() + 450;
        if (g.dragged) endTaskDrag(ev, current);
        else if (g.doubleClick) startStickyTaskDrag(current, ev);
        else {
          setStatus("");
          const row = document.querySelector(`.task-row[data-task-id="${CSS.escape(task.id)}"]`);
          if (row) openTaskAiPopover(current, row);
        }
      };
      const onKey = ev => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          cancelTaskGesture();
        }
      };
      g.cleanup = () => {
        taskGesture = null;
        clearTimeout(g.timer);
        btn.classList.remove("is-longpressing");
        window.removeEventListener("pointermove", onWindowMove);
        window.removeEventListener("pointerup", onWindowUp);
        window.removeEventListener("pointercancel", cancelTaskGesture);
        window.removeEventListener("blur", cancelTaskGesture);
        window.removeEventListener("keydown", onKey);
      };
      window.addEventListener("pointermove", onWindowMove);
      window.addEventListener("pointerup", onWindowUp);
      window.addEventListener("pointercancel", cancelTaskGesture);
      window.addEventListener("blur", cancelTaskGesture);
      window.addEventListener("keydown", onKey);
      if (isDoubleTap) {
        lastTaskTap = null;
        selectTaskRowInPlace(task.id);
        g.longPressed = true;
        g.doubleClick = true;
        btn.classList.add("is-longpressing");
        setStatus("已双击选中，拖动到工作台查看详情或顶部 AI 图标绑定成员，松开后也可移动再点击放下。");
      } else {
        g.timer = setTimeout(() => {
          lastTaskTap = null;
          g.longPressed = true;
          btn.classList.add("is-longpressing");
          setStatus("拖入工作台查看详情，拖到顶部 AI 图标绑定成员，原地松开查看菜单。");
        }, TASK_LONG_PRESS_MS);
      }
    });

    btn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (taskGesture?.longPressed) return;
      cancelTaskGesture();
      openTaskAiPopover(task, btn);
    });
    btn.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      if (e.repeat) return;
      if (e.altKey) openTaskAiPopover(task, btn);
      else toggleTaskDetails(task.id);
    });
  }

  function startTaskDrag(task, ev = null) {
    closeDragGhost();
    dragGhostEl = document.createElement("div");
    dragGhostEl.className = "drag-ghost";
    dragGhostEl.textContent = `查看详情 · ${task.title}`;
    if (ev) {
      dragGhostEl.style.left = `${ev.clientX + 12}px`;
      dragGhostEl.style.top = `${ev.clientY + 12}px`;
      flowLines?.startDragLine(task.id, ev.clientX, ev.clientY, false);
    }
    document.body.appendChild(dragGhostEl);
    setStatus(`拖入工作台查看「${task.title}」，或拖到顶部 AI 图标绑定成员。`);
    loadModelAffinity(task.id);
  }

  function moveTaskDrag(e) {
    if (!dragGhostEl) return;
    dragGhostEl.style.left = `${e.clientX + 12}px`;
    dragGhostEl.style.top = `${e.clientY + 12}px`;
    const hitEl = document.elementFromPoint(e.clientX, e.clientY);
    const target = hitEl?.closest?.("[data-member-id]") || null;
    const overBoard = Boolean(!target && hitEl?.closest?.("#worker-board-viewport"));
    workerBoard?.setDropHighlight(overBoard);
    flowLines?.moveDragLine(e.clientX, e.clientY, overBoard);
    if (dragTargetEl !== target) {
      dragTargetEl?.classList.remove("drop-target");
      dragTargetEl = target;
      dragTargetEl?.classList.add("drop-target");
    }
  }

  async function endTaskDrag(e, task) {
    const hitEl = document.elementFromPoint(e.clientX, e.clientY);
    const target = hitEl?.closest?.("[data-member-id]") || null;
    const overBoard = Boolean(!target && hitEl?.closest?.("#worker-board-viewport"));
    const memberId = target?.dataset.memberId || "";
    const memberName = target?.dataset.memberName || memberId;
    flowLines?.endDragLine();
    workerBoard?.setDropHighlight(false);
    closeDragGhost();
    if (memberId) {
      await assignTaskToMember(task, memberId, memberName);
      return;
    }
    if (overBoard) {
      showTaskDetails(task.id);
      setStatus("");
      return;
    }
    closeTaskAiPopover();
    setStatus("已取消拖动。");
  }

  function closeDragGhost() {
    dragGhostEl?.remove();
    dragGhostEl = null;
    dragTargetEl?.classList.remove("drop-target");
    dragTargetEl = null;
    clearModelAffinity();
  }

  function renderApprovalPolicy() {
    const bar = document.getElementById("approval-policy-bar");
    const isDirect = state.approvalPolicy === "direct_trust";
    if (bar) {
      bar.title = isDirect
        ? "当前：直接信任（AI 成果免审批直接通过并标为 ✅）"
        : "当前：需要审批（AI 成果与权限需你审批通过后生效）";
    }
    const hint = document.getElementById("inbox-policy-summary");
    if (hint) {
      hint.textContent = isDirect ? "审批权限：⚡ 直接信任" : "审批权限：🛡 需要审批";
    }
    document.querySelectorAll("[data-approval-policy]").forEach((btn) => {
      btn.setAttribute("aria-checked", String(btn.dataset.approvalPolicy === state.approvalPolicy));
    });
  }

  document.querySelectorAll("[data-approval-policy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const nextPolicy = btn.dataset.approvalPolicy;
      if (nextPolicy === state.approvalPolicy) return;
      try {
        const res = await api("POST", "/api/approval-policy", { approvalPolicy: nextPolicy });
        state.approvalPolicy = res.approvalPolicy;
        renderApprovalPolicy();
        await Promise.all([refreshInteractions(), refreshProjectData()]);
        if (nextPolicy === "direct_trust") {
          const extra = res.autoApprovedCount ? `，并已自动放行 ${res.autoApprovedCount} 条挂起审批` : "";
          setStatus(`已切换为「⚡ 直接信任」模式：AI 成果将免审批直接返回并标为 ✅ 完成${extra}。`);
        } else {
          setStatus("已切换为「🛡 需要审批」模式：AI 成果与权限申请均需你审批确认后生效。");
        }
      } catch (err) {
        setStatus(`切换审批权限失败：${err.message}`);
      }
    });
  });

  function changesButton(taskId) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    button.textContent = "查看改动";
    button.dataset.changesTask = taskId;
    button.setAttribute("aria-haspopup", "dialog");
    button.addEventListener("click", async () => {
      await workbenchReady;
      if (reviewPanel) reviewPanel.openChanges(taskId);
      else setStatus("审核区加载失败，请刷新页面。");
    });
    return button;
  }

  function renderInbox() {
    renderApprovalPolicy();
    const box = document.getElementById("inbox-box");
    const badge = document.getElementById("inbox-badge");
    const reviews = new Map(state.tasks.filter(t => t.status === "pending_review").map(t => [t.id, t]));
    const interactions = state.interactions.filter(req => {
      if (req.projectId && req.projectId !== state.currentProjectId) return false;
      if (req.kind !== "delivery_approval") return true;
      const task = reviews.get(req.taskId);
      return task && (!req.runId || req.runId === task.activeRunId) &&
        (!task.supervision?.requestId || task.supervision.requestId === req.requestId);
    });
    for (const req of interactions) {
      if (req.kind === "delivery_approval") reviews.delete(req.taskId);
    }
    if (badge) {
      const count = interactions.length + reviews.size;
      badge.textContent = String(count);
      badge.classList.toggle("show", count > 0);
    }
    const drafts = new Map([...box.querySelectorAll("input[data-request-id]")].map(el => [el.dataset.requestId, el]));
    const focusedInput = document.activeElement;
    const expandedTask = box.querySelector("details[open]")?.dataset.approvalTaskId;
    box.replaceChildren();
    flowLines?.scheduleRender();
    function anchor(card, id) {
      card.dataset.flowReviewTarget = id;
      const dot = document.createElement("span");
      dot.className = "review-flow-anchor";
      card.append(dot);
    }
    const focusTask = state.approvalFocusTaskId
      ? state.tasks.find((t) => t.id === state.approvalFocusTaskId) || null
      : null;
    if (state.approvalFocusTaskId && !focusTask) {
      state.approvalFocusTaskId = "";
      reviewPanel?.clear();
    } else if (!state.approvalFocusTaskId && reviewPanel?.getTaskId()) {
      reviewPanel.clear();
    } else if (focusTask && reviewPanel && reviewPanel.getTaskId() !== focusTask.id) {
      reviewPanel.setTask(focusTask.id);
    }

    const matchedInteractions = focusTask
      ? interactions.filter((req) => req.taskId === focusTask.id)
      : [];
    const otherInteractions = focusTask
      ? interactions.filter((req) => req.taskId !== focusTask.id)
      : interactions;
    const orderedInteractions = [...matchedInteractions, ...otherInteractions];

    const matchedDelivery = matchedInteractions.find(req => req.kind === "delivery_approval");
    let approvalDetails;
    if (focusTask) {
      const runs = Array.isArray(focusTask.runs) ? focusTask.runs : [];
      const lastRun = runs[runs.length - 1] || null;
      const tTel = state.telemetry?.tasks?.[focusTask.id] || null;
      const changedFiles = Array.isArray(tTel?.changedFiles) ? tTel.changedFiles : [];
      const outOfScopeFiles = Array.isArray(tTel?.outOfScopeFiles) ? tTel.outOfScopeFiles : [];

      const focusCard = document.createElement(matchedDelivery ? "details" : "div");
      focusCard.className = matchedDelivery ? "inbox-task-approval" : "inbox-card delivery is-focused inbox-task-approval";
      focusCard.dataset.approvalTaskId = focusTask.id;
      if (reviews.delete(focusTask.id)) anchor(focusCard, focusTask.id);

      const head = document.createElement("div");
      head.className = "inbox-task-head";
      const titleEl = document.createElement("strong");
      titleEl.textContent = `审批详情 · ${focusTask.title}`;
      const meta = document.createElement("div");
      meta.className = "inbox-task-meta";
      const pill = document.createElement("span");
      pill.className = `st-pill st-${focusTask.status}`;
      pill.textContent = TASK_STATUS_LABELS[focusTask.status] || focusTask.status;
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "btn btn-xs";
      closeBtn.title = "关闭当前任务审批聚焦";
      closeBtn.textContent = "✕";
      closeBtn.addEventListener("click", () => {
        state.approvalFocusTaskId = "";
        renderInbox();
      });
      meta.append(pill, closeBtn);
      head.append(titleEl, meta);

      const det = document.createElement("div");
      det.className = "inbox-cmd";
      const detailLines = [
        `执行者：${assigneeDisplayName(focusTask)}`,
        `Worktree：${lastRun ? `${lastRun.branch} (${lastRun.worktreePath})` : "未创建"}`,
        `变更遥测：${changedFiles.length} 个改动文件${outOfScopeFiles.length ? ` · 越界 ${outOfScopeFiles.length} 个（${outOfScopeFiles.slice(0, 3).join(", ")}）` : ""}`,
      ];
      if (tTel?.monitorSummary) detailLines.push(`监控摘要：${tTel.monitorSummary}`);
      detailLines.push(`关联待审批项：${matchedInteractions.length} 条`);
      det.textContent = detailLines.join("\n");

      const row = document.createElement("div");
      row.className = "actions-row";
      if (focusTask.status === "running" && !focusTask.supervision?.managed) {
        const bReview = document.createElement("button");
        bReview.type = "button";
        bReview.className = "btn btn-xs";
        bReview.textContent = "送审验收";
        bReview.addEventListener("click", () => openTaskReviewFromBoard(focusTask.id));
        row.appendChild(bReview);
      }
      if (focusTask.status === "pending_review" && lastRun) {
        const bMerge = document.createElement("button");
        bMerge.type = "button";
        bMerge.className = "btn btn-xs btn-primary";
        bMerge.textContent = "用户确认合并 → ✅ 完成";
        bMerge.addEventListener("click", async () => {
          try {
            const res = await api("POST", `/api/tasks/${encodeURIComponent(focusTask.id)}/merge`, { confirmedBy: "user" });
            await handleTaskMergeSuccess({ taskId: focusTask.id, mode: "merge", result: res });
          } catch (err) {
            setStatus(`合并拦截：${err.message}`);
          }
        });
        row.appendChild(bMerge);
      }
      if (focusTask.status === "pending_review" && !matchedDelivery) {
        const bApprove = document.createElement("button");
        bApprove.type = "button";
        bApprove.className = "btn btn-xs btn-primary";
        bApprove.textContent = "✅ 审批通过 → 标为完成";
        bApprove.addEventListener("click", async () => {
          try {
            const res = await api("POST", `/api/tasks/${encodeURIComponent(focusTask.id)}/approve`, {});
            await handleTaskMergeSuccess({ taskId: focusTask.id, mode: "approve", result: res });
          } catch (err) {
            setStatus(`审批完成失败：${err.message}`);
          }
        });
        row.appendChild(bApprove);
      }
      if (matchedDelivery) {
        const summary = document.createElement("summary");
        summary.textContent = "查看工作区详情与合并选项";
        focusCard.append(summary);
        focusCard.open = expandedTask === focusTask.id;
        focusCard.addEventListener("toggle", () => flowLines?.scheduleRender());
        approvalDetails = focusCard;
      } else {
        box.appendChild(focusCard);
      }
      focusCard.append(head, det);
      if (row.childElementCount) focusCard.appendChild(row);
    }

    // 手工送审、导入和重启后没有在线审批单的任务，也保留可定位的入口。
    for (const task of reviews.values()) {
      const card = document.createElement("div");
      card.className = "inbox-card delivery";
      anchor(card, task.id);
      const open = document.createElement("button");
      open.type = "button";
      open.className = "btn btn-xs";
      open.textContent = "查看待验收成果 · " + task.title;
      open.addEventListener("click", () => openTaskReviewFromBoard(task.id));
      card.append(open, changesButton(task.id));
      box.append(card);
    }
    if (!focusTask && !orderedInteractions.length && !reviews.size) {
      const empty = document.createElement("div");
      empty.style.color = "var(--faint)";
      empty.style.fontSize = "12px";
      empty.style.padding = "10px 4px";
      empty.textContent = state.approvalPolicy === "direct_trust"
        ? "当前处于「⚡ 直接信任」模式：AI 权限与成果会自动通过并同步工程树 ✅。"
        : "暂无待审批项（AI 完成工程任务或触发 Hook / MCP 权限弹窗时将实时出现在此处）。";
      box.appendChild(empty);
      return;
    }
    orderedInteractions.forEach((req) => {
      const card = document.createElement("div");
      const kindCls = req.kind === "delivery_approval" ? "delivery" : (req.risk === "high" ? "high" : "");
      const isMatched = Boolean(focusTask && req.taskId === focusTask.id);
      card.className = `inbox-card ${kindCls} ${isMatched ? "is-focused" : ""}`.trim();
      if (req.taskId) card.dataset.taskId = req.taskId;
      if (req.kind === "delivery_approval") anchor(card, req.taskId);
      const head = document.createElement("strong");
      head.textContent = req.kind === "delivery_approval"
        ? `待验收 · ${req.clientId} · ${req.title.replace(/^验收 AI 工作成果：/, "")}`
        : `[${req.channelMode}] ${req.clientId} · ${req.title}`;
      const det = document.createElement("div");
      det.className = "inbox-cmd";
      det.textContent = req.detail;

      const row = document.createElement("div");
      row.className = "actions-row";
      const resolveReq = async (payload) => {
        try {
          const res = await api("POST", `/api/interactions/${encodeURIComponent(req.requestId)}/resolve`, payload);
          if (res.taskCompletion?.ok) {
            setStatus("审批通过，工程进度树任务已更新为 ✅ 完成。");
          } else {
            setStatus(`已在本平台完成审批/回传：${req.requestId}`);
          }
        } catch (err) {
          setStatus("审批未生效 · " + err.message);
        }
        await Promise.all([refreshInteractions(), refreshProjectData()]);
      };

      if (req.kind === "delivery_approval") {
        const bApprove = document.createElement("button");
        bApprove.type = "button";
        bApprove.className = "btn btn-xs btn-primary";
        bApprove.textContent = "✅ 审批通过 → 标为完成";
        bApprove.addEventListener("click", () => resolveReq({ action: "approve" }));
        const bReject = document.createElement("button");
        bReject.type = "button";
        bReject.className = "btn btn-xs btn-danger";
        bReject.textContent = "打回修改";
        bReject.addEventListener("click", () => resolveReq({ action: "reject" }));
        row.append(changesButton(req.taskId), bApprove, bReject);
      } else if (req.kind === "permission") {
        const b1 = document.createElement("button"); b1.type = "button"; b1.className = "btn btn-xs btn-primary"; b1.textContent = "仅本次允许";
        b1.addEventListener("click", () => resolveReq({ action: "allow_once" }));
        const b2 = document.createElement("button"); b2.type = "button"; b2.className = "btn btn-xs"; b2.textContent = "工作区放行同类";
        b2.addEventListener("click", () => resolveReq({ action: "allow_worktree_pattern" }));
        const b3 = document.createElement("button"); b3.type = "button"; b3.className = "btn btn-xs btn-danger"; b3.textContent = "拒绝";
        b3.addEventListener("click", () => resolveReq({ action: "deny" }));
        row.append(b1, b2, b3);
      } else if (req.kind === "choice" && req.options?.length) {
        req.options.forEach((opt) => {
          const b = document.createElement("button"); b.type = "button"; b.className = "btn btn-xs btn-primary"; b.textContent = opt;
          b.addEventListener("click", () => resolveReq({ action: "choose", selectedOption: opt }));
          row.appendChild(b);
        });
      } else {
        const inp = drafts.get(req.requestId) || document.createElement("input");
        inp.dataset.requestId = req.requestId;
        inp.placeholder = "输入补充信息…";
        inp.style.flex = "1"; inp.style.background = "#08121c"; inp.style.border = "1px solid #314a5e"; inp.style.borderRadius = "6px"; inp.style.padding = "4px 7px";
        const b = document.createElement("button"); b.type = "button"; b.className = "btn btn-xs btn-primary"; b.textContent = "回传";
        b.addEventListener("click", () => resolveReq({ action: "clarify", replyText: inp.value.trim() }));
        row.append(inp, b);
      }
      card.append(head, det, row);
      if (req === matchedDelivery) card.append(approvalDetails);
      box.appendChild(card);
    });
    if (focusedInput?.isConnected && focusedInput.dataset.requestId) focusedInput.focus({ preventScroll: true });
  }

  async function refreshFiles() {
    if (!state.currentProjectId) { state.fileNodes = []; renderFiles(); return; }
    const cur = state.tasks.find((t) => t.id === state.selectedTaskId);
    const q = cur?.contract?.allowedPaths?.length
      ? `?allowedPaths=${encodeURIComponent(cur.contract.allowedPaths.join(","))}`
      : "";
    const { currentProjectId, selectedTaskId } = state;
    const res = await api("GET", `/api/projects/${encodeURIComponent(currentProjectId)}/files${q}`);
    if (state.currentProjectId !== currentProjectId || state.selectedTaskId !== selectedTaskId) return;
    state.fileNodes = res.nodes || [];
    renderFiles();
  }

  let taskFetch = 0, interactionFetch = 0;
  async function refreshProjectData() {
    const seq = ++taskFetch;
    if (!state.currentProjectId) {
      state.treeHtml = null;
      renderTreeHtmlBinding();
      return;
    }
    const id = state.currentProjectId;
    const res = await api("GET", `/api/projects/${encodeURIComponent(id)}/tasks`);
    if (seq !== taskFetch || id !== state.currentProjectId) return;
    state.tasks = res.tasks || [];
    state.progress = res.progress || null;
    if (state.bubbleTaskId && !state.tasks.some((t) => t.id === state.bubbleTaskId)) {
      state.bubbleTaskId = "";
      state.bubbleData = null;
      state.bubbleLoading = false;
    }
    state.treeHtml = res.treeHtml || null;
    dominoGlow?.syncTaskSnapshot(id, state.tasks);
    renderTasksAndBoard();
    renderTreeHtmlBinding();
    await Promise.all([refreshFiles(), refreshTelemetry({ refresh: true, silent: true })]);
  }

  async function refreshMembers() {
    const res = await api("GET", "/api/members");
    state.members = res.members || [];
    renderLauncher();
    if (!state.messages.length) renderChatLog();
    workerBoard?.render();
    flowLines?.scheduleRender();
    if (typeof renderSettingsClients === "function") renderSettingsClients();
  }

  async function refreshInteractions() {
    const seq = ++interactionFetch;
    const res = await api("GET", "/api/interactions");
    if (seq !== interactionFetch) return;
    state.interactions = res.pending || [];
    if (res.approvalPolicy) state.approvalPolicy = res.approvalPolicy;
    renderInbox();
  }

  function updateWorkspaceLockBadge() {
    commandDock?.sync();
    document.getElementById("classic-project").textContent = state.projects.find(p => p.id === state.currentProjectId)?.name || "未选择工程";
    const badge = document.getElementById("workspace-lock-badge");
    if (!badge) return;
    const proj = state.projects.find((p) => p.id === state.currentProjectId);
    if (!proj) {
      badge.textContent = "🔒 未选工程目录";
      badge.title = "请先选择本机工程文件夹，选定后全部 AI 与 GUI 通道都将锁定在该目录内工作";
      return;
    }
    badge.textContent = `🔒 仅限：${proj.name}`;
    badge.title = `工作区边界锁定：所有 CLI / API / GUI 客户端均限定在 ${proj.rootPath} 内工作`;
  }

  async function refreshProjects() {
    const res = await api("GET", "/api/projects");
    state.projects = res.projects || [];
    const sel = document.getElementById("project-select");
    sel.textContent = "";
    if (!state.projects.length) {
      const opt = document.createElement("option"); opt.value = ""; opt.textContent = "（尚未登记本地工程）";
      sel.appendChild(opt);
      state.currentProjectId = "";
      updateWorkspaceLockBadge();
      renderFiles();
      return;
    }
    state.projects.forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = `${p.name} (${p.rootPath})`;
      sel.appendChild(opt);
    });
    if (!state.projects.some((p) => p.id === state.currentProjectId)) {
      state.currentProjectId = state.projects[0].id;
    }
    sel.value = state.currentProjectId;
    updateWorkspaceLockBadge();
    await Promise.all([refreshProjectData(), refreshMessages()]);
  }

  const chatDrafts = new Map();
  function switchChatProject(projectId) {
    if (state.currentProjectId === projectId) return;
    chatDrafts.set(state.currentProjectId, cmdInput.value);
    cmdInput.value = chatDrafts.get(projectId) || "";
    closeAtSuggest();
    lastTaskTap = null;
    cancelTaskGesture();
    closeTaskAiPopover();
    clearTaskDetails();
    state.telemetry = null;
    state.progress = null;
    state.currentProjectId = projectId;
    refreshInteractions();
    state.selectedTaskId = "";
    state.approvalFocusTaskId = "";
    state.taskStatusFilter = "all";
    state.tasks = [];
    renderTasksAndBoard();
    state.messages = [];
    unread.hidden = true;
    unread.textContent = "";
    renderChatLog();
    renderQueue();
  }

  document.getElementById("project-select").addEventListener("change", (e) => {
    switchChatProject(e.target.value);
    updateWorkspaceLockBadge();
    refreshProjectData();
    refreshMessages();
    secMemoryController?.refreshBadge().catch(() => {});
  });

  // 统一文件夹登记处理（原生 NSOpenPanel 与浏览器可视化文件夹选择器共用）
  async function registerPickedFolder(rootPath) {
    if (!rootPath) return;
    try {
      const r = await api("POST", "/api/projects", { rootPath: String(rootPath).trim() });
      switchChatProject(r.project.id);
      setStatus(`已登记工程：${r.project.name} (${r.project.rootPath})`);
      await refreshProjects();
    } catch (err) {
      setStatus(`登记失败：${err.message}`);
    }
  }
  window.__psOnFolderPicked = registerPickedFolder;

  // 顶部全局刷新按钮：统一绑定全通道协议握手、GUI 桥接状态、任务树 HTML 重载、文件树与审批列表刷新
  async function runGlobalRefresh() {
    const btn = document.getElementById("btn-handshake-all");
    if (!btn || btn.disabled) return;
    btn.disabled = true;
    btn.classList.add("spinning");
    setStatus("正在全局刷新：全通道协议握手、GUI 桥接状态与任务树…");
    try {
      const [, bridgeGranted, treeRes] = await Promise.all([
        api("POST", "/api/diagnostics/handshake", {}),
        refreshGuiBridgeStatus(),
        state.currentProjectId
          ? refreshBoundTaskTree({ force: true, silentIfUnchanged: true, allowUnbound: true })
          : Promise.resolve(null),
      ]);
      await Promise.all([refreshMembers(), refreshProjectData(), refreshInteractions(), refreshSecretaryConfig()]);
      let treeSuffix = "";
      if (treeRes?.refreshed) {
        const shortName = treeRes.htmlRelPath || treeRes.htmlPath || "";
        treeSuffix = ` · 任务树已刷新 ${treeRes.taskCount} 节点${shortName ? `（${shortName}）` : ""}`;
      } else if (treeRes?.unbound) {
        treeSuffix = " · 未绑定任务树 HTML（请点击左下「导入 HTML」或「预览 HTML」绑定）";
      } else if (treeRes && treeRes.ok === false && treeRes.error) {
        treeSuffix = ` · 任务树刷新失败：${treeRes.error}`;
      }
      setStatus(`全局刷新完成（GUI 桥接：${bridgeGranted ? "已授权" : "待开启辅助功能"}${treeSuffix}）。`);
    } catch (err) {
      setStatus(`全局刷新失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.classList.remove("spinning");
    }
  }
  document.getElementById("btn-handshake-all")?.addEventListener("click", runGlobalRefresh);

  // Member Modal
  const PROVIDER_DEFAULTS = {
    deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", defaultModel: "deepseek-chat", models: ["deepseek-chat", "deepseek-reasoner"] },
    kimi: { label: "Kimi (Moonshot)", baseUrl: "https://api.moonshot.cn/v1", defaultModel: "kimi-k2.5", models: ["kimi-k2.5", "kimi-k2-thinking", "kimi-k2-0905-preview", "moonshot-v1-128k", "moonshot-v1-32k"] },
    gemini: { label: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", defaultModel: "gemini-2.5-flash", models: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.5-flash-lite", "gemini-2.0-flash"] },
    chatgpt: { label: "ChatGPT (OpenAI)", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-5.4", models: ["gpt-5.4", "gpt-5", "gpt-5-mini", "o4-mini", "o3", "gpt-4.1", "gpt-4o"] },
    custom: { label: "自定义兼容接口", baseUrl: "", defaultModel: "", models: [] },
  };
  const modal = document.getElementById("member-modal");
  const fKind = document.getElementById("f-kind");
  const fProvider = document.getElementById("f-provider");
  function syncKindRows() {
    const k = fKind.value;
    const rowProv = document.getElementById("row-provider");
    const rowThink = document.getElementById("row-thinking");
    if (rowProv) rowProv.style.display = k === "api" ? "flex" : "none";
    if (rowThink) rowThink.style.display = k === "api" ? "flex" : "none";
    document.getElementById("row-baseurl").style.display = k === "api" ? "flex" : "none";
    document.getElementById("row-model").style.display = k === "api" ? "flex" : "none";
    document.getElementById("row-apikey").style.display = k === "api" ? "flex" : "none";
    document.getElementById("row-cli").style.display = k === "cli" ? "flex" : "none";
    document.getElementById("row-mcp").style.display = k === "mcp" ? "flex" : "none";
  }
  fKind.addEventListener("change", syncKindRows);
  fProvider?.addEventListener("change", () => {
    const preset = state.secretaryConfig?.providers?.[fProvider.value] || PROVIDER_DEFAULTS[fProvider.value];
    if (!preset) return;
    if (preset.baseUrl) document.getElementById("f-baseurl").value = preset.baseUrl;
    if (preset.defaultModel) document.getElementById("f-model").value = preset.defaultModel;
    const brandEl = document.getElementById("f-brand");
    if (brandEl && ["deepseek", "kimi", "gemini", "chatgpt"].includes(fProvider.value)) {
      brandEl.value = fProvider.value;
    }
  });

  let memberReturnFocus = null;
  function openMemberModal(existing) {
    memberReturnFocus = document.activeElement;
    state.editingMemberId = existing ? existing.id : null;
    document.getElementById("modal-title").textContent = existing ? `编辑成员 · ${existing.name}` : "添加 AI 客户端 / API Key 成员";
    document.getElementById("f-name").value = existing?.name || "";
    fKind.value = existing?.kind || "api";
    document.getElementById("f-brand").value = existing?.brand || "deepseek";
    document.getElementById("f-launch").value = existing?.launchTarget || "";
    if (fProvider) fProvider.value = existing?.provider || "deepseek";
    const fThink = document.getElementById("f-thinking");
    if (fThink) fThink.value = existing?.thinkingLevel || "none";
    document.getElementById("f-baseurl").value = existing?.baseUrl || "https://api.deepseek.com/v1";
    document.getElementById("f-model").value = existing?.model || "deepseek-reasoner";
    const fApiKey = document.getElementById("f-apikey");
    fApiKey.value = "";
    fApiKey.placeholder = existing?.keyPreview ? `已存 ${existing.keyPreview}（留空保持不变）` : "sk-...";
    document.getElementById("f-cli").value = existing?.cliCommand || "";
    document.getElementById("f-mcp").value = existing?.mcpEndpoint || "";
    document.getElementById("f-icon").value = "";
    document.getElementById("modal-msg").textContent = "";
    document.getElementById("btn-del-member").style.display = existing ? "inline-flex" : "none";
    syncKindRows();
    modal.classList.add("open");
    setTimeout(() => document.getElementById("f-name")?.focus(), 0);
  }
  function closeMemberModal() {
    modal.classList.remove("open");
    memberReturnFocus?.focus();
    memberReturnFocus = null;
  }

  document.getElementById("btn-close-modal")?.addEventListener("click", closeMemberModal);
  document.getElementById("btn-cancel-modal")?.addEventListener("click", closeMemberModal);

  // Unified Settings Modal
  const settingsModal = document.getElementById("settings-modal");
  let activeSettingsTab = "appearance";
  let settingsReturnFocus = null;
  let recordingShortcutId = null;

  const DEFAULT_SHORTCUTS = [
    { id: "globalRefresh", label: "全局刷新", desc: "同步全通道协议握手、GUI 桥接状态与任务树", combo: "Mod+Shift+R" },
    { id: "openSettings", label: "打开设置窗口", desc: "管理外观、AI 客户端、快捷键与审批权限", combo: "Mod+Comma" },
    { id: "focusInput", label: "聚焦对话输入框", desc: "快速展开并聚焦底部指令输入框", combo: "Mod+K" },
    { id: "toggleSidebar", label: "切换左侧任务/文件栏", desc: "显示或折叠左侧任务树与文件树", combo: "Mod+B" },
    { id: "toggleInspector", label: "切换右侧审批与助手栏", desc: "显示或折叠审批中心与本机助手", combo: "Mod+I" },
    { id: "toggleApprovalPolicy", label: "切换审批权限模式", desc: "在「需要审批」与「直接信任」之间快速切换", combo: "Mod+Shift+A" },
    { id: "quickNewTask", label: "快速新建草稿任务", desc: "在输入框填入 @新功能 并聚焦", combo: "Mod+Shift+N" },
    { id: "openInspiration", label: "打开灵感记录", desc: "弹出灵感记录与整理窗口，随时记录并孵化为任务树", combo: "Mod+Shift+I" },
  ];

  const IS_MAC_PLATFORM = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  let shortcutBindings = Object.fromEntries(DEFAULT_SHORTCUTS.map((s) => [s.id, s.combo]));
  try {
    const savedSc = JSON.parse(localStorage.getItem("ps-shortcuts-v1") || "null");
    if (savedSc && typeof savedSc === "object") {
      for (const s of DEFAULT_SHORTCUTS) {
        if (typeof savedSc[s.id] === "string" && savedSc[s.id].trim()) {
          shortcutBindings[s.id] = savedSc[s.id].trim();
        }
      }
    }
  } catch {}

  function saveShortcuts() {
    try { localStorage.setItem("ps-shortcuts-v1", JSON.stringify(shortcutBindings)); } catch {}
  }

  function formatShortcutLabel(combo) {
    if (!combo) return "未设置";
    const keyMap = { Comma: ",", Period: ".", Slash: "/", Space: "Space", Enter: "↵" };
    const parts = combo.split("+").map((p) => {
      if (p === "Mod") return IS_MAC_PLATFORM ? "⌘" : "Ctrl";
      if (p === "Shift") return IS_MAC_PLATFORM ? "⇧" : "Shift";
      if (p === "Alt") return IS_MAC_PLATFORM ? "⌥" : "Alt";
      return keyMap[p] || p;
    });
    return IS_MAC_PLATFORM ? parts.join("") : parts.join("+");
  }

  function eventToShortcutCombo(e) {
    const mod = e.metaKey || e.ctrlKey;
    const alt = e.altKey;
    const shift = e.shiftKey;
    const code = e.code || "";
    const key = e.key || "";
    if (["Meta", "Control", "Shift", "Alt"].includes(key)) return null;
    if (!mod && !alt) return null;
    let mainKey = "";
    if (/^Key[A-Z]$/.test(code)) mainKey = code.slice(3);
    else if (/^Digit[0-9]$/.test(code)) mainKey = code.slice(5);
    else if (code === "Comma" || key === ",") mainKey = "Comma";
    else if (code === "Period" || key === ".") mainKey = "Period";
    else if (code === "Slash" || key === "/") mainKey = "Slash";
    else if (key.length === 1 && /[A-Za-z0-9]/.test(key)) mainKey = key.toUpperCase();
    else return null;
    const parts = [];
    if (mod) parts.push("Mod");
    if (shift) parts.push("Shift");
    if (alt) parts.push("Alt");
    parts.push(mainKey);
    return parts.join("+");
  }

  function syncShortcutTooltips() {
    const refreshBtn = document.getElementById("btn-handshake-all");
    if (refreshBtn) {
      refreshBtn.title = `全局刷新：全通道协议握手、GUI 桥接状态与任务树 (${formatShortcutLabel(shortcutBindings.globalRefresh)})`;
    }
    const settingsBtn = document.getElementById("btn-open-settings");
    if (settingsBtn) {
      settingsBtn.title = `设置：外观、智能助手、Token 单价、客户端、快捷键与审批权限 (${formatShortcutLabel(shortcutBindings.openSettings)})`;
    }
    const inspBtn = document.getElementById("btn-inspiration-reminder");
    if (inspBtn) {
      inspBtn.title = `灵感记录与未完灵感提醒 (${formatShortcutLabel(shortcutBindings.openInspiration)})：记录闪念、由智能助手整理并一键生成新任务树`;
    }
  }

  function renderSettingsShortcuts() {
    const box = document.getElementById("settings-shortcuts-list");
    if (!box) return;
    box.textContent = "";
    DEFAULT_SHORTCUTS.forEach((item) => {
      const row = document.createElement("div");
      row.className = "settings-row";
      const info = document.createElement("div");
      info.className = "settings-row-info";
      const title = document.createElement("span");
      title.className = "settings-row-title";
      title.textContent = item.label;
      const sub = document.createElement("span");
      sub.className = "settings-row-sub";
      sub.textContent = item.desc;
      info.append(title, sub);

      const btn = document.createElement("button");
      btn.type = "button";
      const isRec = recordingShortcutId === item.id;
      btn.className = `btn btn-xs shortcut-key-btn${isRec ? " recording" : ""}`;
      btn.textContent = isRec ? "请按下组合键…" : formatShortcutLabel(shortcutBindings[item.id]);
      btn.title = isRec ? "按下新快捷键组合，或按 Esc 取消" : "点击重新录制此快捷键";
      btn.addEventListener("click", () => {
        recordingShortcutId = isRec ? null : item.id;
        renderSettingsShortcuts();
      });
      row.append(info, btn);
      box.appendChild(row);
    });
    syncShortcutTooltips();
  }

  function renderSettingsClients() {
    const box = document.getElementById("settings-clients-list");
    if (!box) return;
    box.textContent = "";
    if (!state.members.length) {
      const empty = document.createElement("div");
      empty.style.color = "var(--faint)";
      empty.style.fontSize = "12px";
      empty.textContent = "尚未添加 AI 客户端，点击右上角「＋ 添加客户端」开始配置。";
      box.appendChild(empty);
      return;
    }
    state.members.forEach((m) => {
      const row = document.createElement("div");
      row.className = "client-list-row";
      const left = document.createElement("div");
      left.className = "client-list-left";
      const icon = document.createElement("div");
      icon.className = "client-icon";
      renderIcon(icon, m);
      const info = document.createElement("div");
      info.className = "settings-row-info";
      const title = document.createElement("span");
      title.className = "settings-row-title";
      const thinkHint = m.kind === "api" && m.thinkingLevel && m.thinkingLevel !== "none" ? ` · 思考:${m.thinkingLevel}` : "";
      const modelHint = m.kind === "api" && m.model ? ` (${m.model}${thinkHint})` : "";
      title.textContent = `${m.name} · ${m.tier || m.kind}${modelHint}`;
      const sub = document.createElement("span");
      sub.className = "settings-row-sub";
      const hs = m.handshake;
      sub.textContent = hs?.ok
        ? `已连通 · ${hs.detail || hs.status} (${hs.latencyMs ?? 0}ms)`
        : (hs?.detail || "未握手");
      info.append(title, sub);
      left.append(icon, info);

      const acts = document.createElement("div");
      acts.style.display = "flex";
      acts.style.gap = "6px";
      const bHs = document.createElement("button");
      bHs.type = "button";
      bHs.className = "btn btn-xs";
      bHs.textContent = "握手";
      bHs.addEventListener("click", async () => {
        try {
          setStatus(`正在对 @${m.name} 执行握手测试…`);
          const res = await api("POST", `/api/members/${encodeURIComponent(m.id)}/handshake`, {});
          await refreshMembers();
          setStatus(`@${m.name} 握手完成：${res.handshake?.detail || res.handshake?.status}`);
        } catch (err) {
          setStatus(`握手失败：${err.message}`);
        }
      });
      const bEdit = document.createElement("button");
      bEdit.type = "button";
      bEdit.className = "btn btn-xs btn-primary";
      bEdit.textContent = "编辑";
      bEdit.addEventListener("click", () => openMemberModal(m));
      acts.append(bHs, bEdit);
      row.append(left, acts);
      box.appendChild(row);
    });
  }

  // M6-P0 Secretary Agent Settings, Status Bar & Token Ledger UI
  function getProviderMeta(providerKey) {
    return state.secretaryConfig?.providers?.[providerKey] || PROVIDER_DEFAULTS[providerKey] || PROVIDER_DEFAULTS.custom;
  }

  function isLocalAssistantConfig(cfg = state.secretaryConfig) {
    return Boolean(cfg && !cfg.externalApiEnabled);
  }

  function renderLocalStartControl() {
    const btn = document.getElementById("btn-sec-local-start");
    if (!btn) return;
    const cfg = state.secretaryConfig;
    const status = state.localSlmStatus;
    const busy = Boolean(state.localWakeBusy);
    const localMode = Boolean(cfg && cfg.providerKind === "local" && !cfg.externalApiEnabled);
    const installed = Boolean(cfg?.local?.installed || status?.installed);
    const running = Boolean(status?.ok && (status.status === "ready" || status.status === "standby"));
    const actionable = Boolean(localMode && installed && status && !running);
    btn.classList.toggle("hidden", !(actionable || (busy && localMode && installed)));
    btn.disabled = busy;
    btn.setAttribute("aria-busy", busy ? "true" : "false");
    btn.textContent = busy ? "启动中…" : "启动内嵌模型";
    const sleeping = Boolean(status?.ok && status.status === "sleeping");
    btn.title = busy
      ? "正在启动内嵌模型并验证真实响应…"
      : sleeping
        ? "内嵌模型处于省内存休眠，点击立即唤醒"
        : "启动本机内嵌模型（离线时拉起 llama-server）";
  }

  function renderLocalSlmSection(cfg = state.secretaryConfig, localStatus = state.localSlmStatus) {
    const localSec = document.getElementById("sec-local-section");
    const extSec = document.getElementById("sec-external-section");
    const localSaveRow = document.getElementById("sec-local-save-row");
    const isLocal = !cfg?.externalApiEnabled;
    localSec?.classList.toggle("hidden", !isLocal);
    localSaveRow?.classList.toggle("hidden", !isLocal);
    extSec?.classList.toggle("hidden", isLocal);
    if (!isLocal) return;

    const meta = localStatus || cfg?.local || {};
    const pill = document.getElementById("sec-local-status-pill");
    const modelEl = document.getElementById("sec-local-model");
    const ctxEl = document.getElementById("sec-local-ctx");
    const idleEl = document.getElementById("sec-local-idle");
    const msgEl = document.getElementById("sec-local-msg");

    if (modelEl) modelEl.textContent = `${meta.model || cfg?.model || "projectshow-qwen3"} (Qwen3-1.7B Q4_K_M)`;
    if (ctxEl) ctxEl.textContent = `${meta.context || 4096} ctx · 输入上限 ${meta.inputLimit || 2500} tok`;
    const idleSec = meta.idleSeconds ?? 1800;
    const idleSpan = idleSec >= 60 && idleSec % 60 === 0 ? `${idleSec / 60} 分钟` : `${idleSec} 秒`;
    if (idleEl) idleEl.textContent = `低功耗常驻 · 闲置 ${idleSpan}后休眠（RSS ≤ 2GB）`;

    const st = localStatus?.status || (meta.installed ? "checking" : "not_installed");
    if (pill) {
      pill.className = "slm-status-pill";
      if (st === "ready") {
        pill.classList.add("ready");
        pill.textContent = "在线就绪";
      } else if (st === "standby") {
        pill.classList.add("ready");
        pill.textContent = "低强度待命";
      } else if (st === "sleeping") {
        pill.classList.add("sleeping");
        pill.textContent = "深度休眠";
      } else if (st === "offline") {
        pill.classList.add("offline");
        pill.textContent = "未启动（按需唤醒）";
      } else if (st === "not_installed") {
        pill.classList.add("error");
        pill.textContent = "未安装本地模型";
      } else {
        pill.textContent = "检测中…";
      }
    }
    if (msgEl && localStatus) {
      if (localStatus.ok && localStatus.status === "ready") {
        const lat = typeof localStatus.latencyMs === "number" ? ` · 握手延迟 ${localStatus.latencyMs}ms` : "";
        msgEl.style.color = "var(--status-success)";
        msgEl.textContent = `本机离线模型热响应在线中（${meta.model || "projectshow-qwen3"}${lat}），零费用直连 127.0.0.1。`;
      } else if (localStatus.ok && localStatus.status === "standby") {
        msgEl.style.color = "var(--status-success)";
        msgEl.textContent = `本机离线模型处于「低强度待命」常驻保活态（q8_0 低占用 KV 缓存 · 降频心跳 · RSS ≤ 2GB），发指令即毫秒级热响应。`;
      } else if (localStatus.ok && localStatus.status === "sleeping") {
        msgEl.style.color = "var(--accent)";
        msgEl.textContent = "本机离线模型处于省内存休眠状态（约释放 90% 内存），发送指令或点击「唤醒并握手测试」即毫秒级唤醒。";
      } else if (st === "offline") {
        msgEl.style.color = "var(--status-waiting)";
        msgEl.textContent = "本机模型文件已安装，服务尚未启动；点击「唤醒并握手测试」或发送指令将自动拉起 llama-server。";
      } else {
        msgEl.style.color = "var(--status-error)";
        msgEl.textContent = localStatus.error || "本机离线模型尚未安装，请运行 scripts/install-local-slm.sh 完成安装。";
      }
    }
  }

  function renderSecretaryBar() {
    localMonitor?.configure(state.secretaryConfig, state.localSlmStatus);
    renderLocalStartControl();
    commandDock?.sync();
    const dot = document.getElementById("sec-bar-dot");
    const txt = document.getElementById("sec-bar-text");
    const cancelBtn = document.getElementById("btn-sec-cancel-turn");
    if (!dot || !txt) return;

    const cfg = state.secretaryConfig;
    const isBusy = Boolean(state.activeSecretaryTurnId);
    cancelBtn?.classList.toggle("hidden", !isBusy);

    if (isBusy) {
      dot.className = "secretary-dot busy";
      txt.textContent = state.secretaryBusyText || "智能助手正在规划与调度中…";
      return;
    }

    if (!cfg || !cfg.enabled) {
      dot.className = "secretary-dot off";
      txt.textContent = "智能助手：已关闭（显式 @成员 保持 0ms 直控，可随时输入 @智能助手 或在设置中开启）";
      return;
    }

    if (!cfg.externalApiEnabled) {
      const modeLabel = cfg.defaultDelegationMode === "delegate" ? "放权档" : "建议档";
      const localSt = state.localSlmStatus;
      const modelName = cfg.model || cfg.local?.model || "projectshow-qwen3";
      if (!cfg.local?.installed && !localSt?.ok) {
        dot.className = "secretary-dot off";
        txt.textContent = "智能助手：本地模型未就绪（点击右侧「智能助手设置」查看）";
        return;
      }
      if (localSt?.ok && localSt.status === "standby") {
        dot.className = "secretary-dot";
        txt.textContent = `智能助手：低强度待命 · ${modelName}（热响应保活 · 零费用 · 默认${modeLabel}）`;
        return;
      }
      if (localSt?.ok && localSt.status === "sleeping") {
        dot.className = "secretary-dot";
        txt.textContent = `智能助手 · 休眠 · ${modeLabel} · ${modelName}`;
        return;
      }
      if (localSt && !localSt.ok) {
        dot.className = "secretary-dot busy";
        txt.textContent = `智能助手 · 待唤醒 · ${modeLabel} · ${modelName}`;
        return;
      }
      dot.className = "secretary-dot";
      txt.textContent = `智能助手 · ${localSt ? "就绪" : "检测中"} · ${modeLabel} · ${modelName}`;
      return;
    }

    if (!cfg.hasApiKey) {
      dot.className = "secretary-dot busy";
      txt.textContent = "智能助手：已开启但尚未填入 API Key（点击右侧「智能助手设置」完成配置）";
      return;
    }

    const pMeta = getProviderMeta(cfg.provider);
    const modeLabel = cfg.defaultDelegationMode === "delegate" ? "放权档" : "建议档";
    const thinkLabel = cfg.thinkingLevel && cfg.thinkingLevel !== "none" ? `思考:${cfg.thinkingLevel}` : "极速无思考";
    dot.className = "secretary-dot";
    txt.textContent = `智能助手：在线 · ${pMeta.label || cfg.provider} (${cfg.model}) · ${thinkLabel} · 默认${modeLabel}`;
  }

  let remoteFetchedModels = [];
  function populateSecModelPresets(providerKey, selectedModel = "", extraModels = []) {
    const sel = document.getElementById("sec-model-preset");
    if (!sel) return;
    const pMeta = getProviderMeta(providerKey);
    const merged = [];
    const seen = new Set();
    const pushModel = (entry) => {
      const rawId = typeof entry === "object" && entry !== null ? entry.id : entry;
      const rawLabel = typeof entry === "object" && entry !== null ? (entry.label || entry.id) : entry;
      const clean = String(rawId || "").trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      merged.push({ id: clean, label: String(rawLabel || clean).trim() });
    };
    (pMeta.models || []).forEach(pushModel);
    (extraModels || []).forEach(pushModel);
    if (selectedModel) pushModel(selectedModel);

    sel.textContent = "";
    merged.forEach((mItem) => {
      const opt = document.createElement("option");
      opt.value = mItem.id;
      opt.textContent = mItem.label;
      sel.appendChild(opt);
    });
    const customOpt = document.createElement("option");
    customOpt.value = "__custom__";
    customOpt.textContent = "手填其他模型 ID…";
    sel.appendChild(customOpt);

    if (selectedModel && seen.has(selectedModel)) {
      sel.value = selectedModel;
    } else if (merged.length) {
      sel.value = merged[0].id;
    } else {
      sel.value = "__custom__";
    }
  }

  function applySecretaryConfigToForm(cfg) {
    if (!cfg) return;
    const enEl = document.getElementById("sec-enabled");
    const modeEl = document.getElementById("sec-default-mode");
    const bypassEl = document.getElementById("sec-direct-bypass");
    const provEl = document.getElementById("sec-provider");
    const thinkEl = document.getElementById("sec-thinking");
    const urlEl = document.getElementById("sec-baseurl");
    const modEl = document.getElementById("sec-model");
    const keyEl = document.getElementById("sec-apikey");
    const hsEl = document.getElementById("sec-handshake-msg");

    if (enEl) enEl.value = String(Boolean(cfg.enabled));
    if (modeEl) modeEl.value = cfg.defaultDelegationMode === "delegate" ? "delegate" : "suggest";
    if (bypassEl) bypassEl.checked = cfg.directBypass !== false;
    renderLocalSlmSection(cfg, state.localSlmStatus);
    if (!cfg.externalApiEnabled) return;

    if (provEl) provEl.value = cfg.provider || "deepseek";
    if (thinkEl) thinkEl.value = cfg.thinkingLevel || "none";
    if (urlEl) urlEl.value = cfg.baseUrl || "";
    if (modEl) modEl.value = cfg.model || "";
    populateSecModelPresets(cfg.provider || "deepseek", cfg.model || "", remoteFetchedModels);
    if (keyEl) {
      keyEl.value = "";
      keyEl.placeholder = cfg.hasApiKey
        ? `已隔离保存密钥 ${cfg.keyPreview || "***"}（留空保持不变）`
        : "填入对应厂商 API Key";
    }
    if (hsEl) {
      const hs = cfg.lastHandshake;
      if (hs) {
        hsEl.style.color = hs.ok ? "var(--status-success)" : "var(--status-error)";
        hsEl.textContent = hs.ok
          ? `真实协议握手通过：${hs.detail || hs.status}（${hs.latencyMs ?? 0}ms · ${hs.model || cfg.model}）`
          : `握手未通过 (${hs.status})：${hs.detail || "请检查 API Key、Base URL 或模型名称"}`;
      } else {
        hsEl.style.color = "var(--muted)";
        hsEl.textContent = cfg.hasApiKey ? "密钥已就绪，点击「保存并真实握手测试」验证连通性。" : "尚未配置智能助手 API Key。";
      }
    }
  }

  async function refreshLocalSlmStatus({ silent = true } = {}) {
    if (state.secretaryConfig?.externalApiEnabled) return null;
    try {
      const res = await api("GET", "/api/secretary/local/status");
      state.localSlmStatus = res;
      renderLocalSlmSection(state.secretaryConfig, res);
      renderSecretaryBar();
      return res;
    } catch (err) {
      if (!silent) setStatus(`读取本地模型状态失败：${err.message}`);
      return null;
    }
  }

  let localWakePromise = null;

  async function wakeLocalSlm({ silent = false } = {}) {
    if (localWakePromise) return localWakePromise;
    state.localWakeBusy = true;
    renderLocalStartControl();
    const msgEl = document.getElementById("sec-local-msg");
    if (msgEl) {
      msgEl.style.color = "var(--status-waiting)";
      msgEl.textContent = "正在唤醒本机离线模型并执行真实握手探测…";
    }
    if (!silent) setStatus("正在启动内嵌模型并验证真实响应…");
    localWakePromise = (async () => {
      try {
        const res = await api("POST", "/api/secretary/local/wake", {});
        state.localSlmStatus = res;
        renderLocalSlmSection(state.secretaryConfig, res);
        renderSecretaryBar();
        if (!silent) {
          setStatus(res.ok
            ? `智能助手本地模型已就绪（${res.model || "projectshow-qwen3"} · ${res.latencyMs ?? 0}ms · 零费用）。`
            : `本地模型唤醒未通过：${res.error || "请检查本机日志"}`);
        }
        return res;
      } catch (err) {
        if (msgEl) {
          msgEl.style.color = "var(--status-error)";
          msgEl.textContent = `本地模型唤醒失败：${err.message}`;
        }
        if (!silent) setStatus(`本地模型唤醒失败：${err.message}`);
        return null;
      }
    })().finally(() => {
      state.localWakeBusy = false;
      localWakePromise = null;
      renderLocalStartControl();
    });
    return localWakePromise;
  }

  async function refreshSecretaryConfig() {
    try {
      const res = await api("GET", "/api/secretary/config");
      state.secretaryConfig = res.config;
      applySecretaryConfigToForm(res.config);
      renderSecretaryBar();
      if (!res.config?.externalApiEnabled) {
        await refreshLocalSlmStatus({ silent: true });
      }
      return res.config;
    } catch {
      return null;
    }
  }

  function collectSecretaryFormPayload() {
    const base = {
      enabled: document.getElementById("sec-enabled")?.value === "true",
      defaultDelegationMode: document.getElementById("sec-default-mode")?.value || "suggest",
      directBypass: document.getElementById("sec-direct-bypass")?.checked !== false,
    };
    if (!state.secretaryConfig?.externalApiEnabled) {
      return base;
    }
    const rawKey = document.getElementById("sec-apikey")?.value.trim() || "";
    const payload = {
      ...base,
      provider: document.getElementById("sec-provider")?.value || "deepseek",
      thinkingLevel: document.getElementById("sec-thinking")?.value || "none",
      baseUrl: document.getElementById("sec-baseurl")?.value.trim() || "",
      model: document.getElementById("sec-model")?.value.trim() || "",
    };
    if (rawKey) payload.apiKey = rawKey;
    return payload;
  }

  let secretaryDetectSeq = 0;
  let secretaryDetectTimer = null;

  function setSecretaryMsg(text, color = "var(--muted)") {
    const hsEl = document.getElementById("sec-handshake-msg");
    if (!hsEl) return;
    hsEl.style.color = color;
    hsEl.textContent = text;
  }

  function describeDiscoveryFailure(res) {
    const tried = Array.isArray(res?.tried) ? res.tried : [];
    const detail = tried
      .map((t) => `${t.provider}${t.httpStatus ? `(${t.httpStatus})` : ""}${t.error ? `: ${String(t.error).slice(0, 60)}` : ""}`)
      .join("；");
    return `${res?.error || "未能识别厂商"}${detail ? ` · 已尝试：${detail}` : ""}`;
  }

  /** 根据输入的 API Key 自动识别厂商并拉取可用模型；成功后自动选择模型并连接测试 */
  async function detectSecretaryProvider({ autoTest = true } = {}) {
    const apiKey = document.getElementById("sec-apikey")?.value.trim() || "";
    const provider = document.getElementById("sec-provider")?.value || "deepseek";
    const baseUrl = document.getElementById("sec-baseurl")?.value.trim() || "";
    if (!apiKey && !state.secretaryConfig?.hasApiKey) {
      setSecretaryMsg("请先粘贴 API Key，再自动识别厂商与可用模型。", "var(--status-waiting)");
      return null;
    }
    if (provider === "custom" && !baseUrl) {
      setSecretaryMsg("当前选择的是自定义兼容接口，请先填写 Base URL，再自动识别模型。", "var(--status-waiting)");
      return null;
    }
    const payload = {};
    if (apiKey) payload.apiKey = apiKey;
    if (provider === "custom" && baseUrl) {
      payload.provider = "custom";
      payload.baseUrl = baseUrl;
    }
    const seq = ++secretaryDetectSeq;
    setSecretaryMsg("正在根据 API Key 自动识别厂商并拉取可用模型（探测官方 /models 端点）…", "var(--muted)");
    try {
      const res = await api("POST", "/api/secretary/discover", payload);
      if (seq !== secretaryDetectSeq) return null;
      if (!res.ok) {
        setSecretaryMsg(`自动识别失败：${describeDiscoveryFailure(res)}`, "var(--status-error)");
        return null;
      }
      const provEl = document.getElementById("sec-provider");
      const urlEl = document.getElementById("sec-baseurl");
      const modEl = document.getElementById("sec-model");
      if (provEl && res.provider) provEl.value = res.provider;
      if (urlEl && res.baseUrl) urlEl.value = res.baseUrl;
      const models = Array.isArray(res.models) ? res.models : [];
      remoteFetchedModels = models
        .map((m) => (typeof m === "string" ? m : m?.id))
        .filter(Boolean);
      const currentModel = modEl?.value.trim() || "";
      const selectedModel = remoteFetchedModels.includes(currentModel)
        ? currentModel
        : (res.recommendedModel && remoteFetchedModels.includes(res.recommendedModel)
            ? res.recommendedModel
            : (remoteFetchedModels[0] || ""));
      populateSecModelPresets(res.provider || provEl?.value || "deepseek", selectedModel, remoteFetchedModels);
      if (modEl) modEl.value = selectedModel;
      const label = getProviderMeta(res.provider)?.label || res.provider;
      const remoteCount = Number(res.remoteCount ?? 0);
      const filteredCount = Math.max(0, Number(res.totalRemoteCount ?? remoteCount) - remoteCount);
      const detectedSummary = `已识别厂商：${label} · 可用模型 ${models.length} 个（远端 ${remoteCount} 个${filteredCount ? `，过滤非对话模型 ${filteredCount} 个` : ""}）`;
      setSecretaryMsg(detectedSummary, "var(--status-success)");
      setStatus(`已识别智能助手 API 厂商：${label}（${models.length} 个可用模型）。`);
      if (autoTest && selectedModel) {
        await testSecretaryConnection({ silent: true, prefix: `已识别厂商：${label} · ` });
      } else {
        setSecretaryMsg(detectedSummary, "var(--status-success)");
      }
      return res;
    } catch (err) {
      if (seq !== secretaryDetectSeq) return null;
      setSecretaryMsg(`自动识别请求失败：${err.message}`, "var(--status-error)");
      return null;
    }
  }

  /** 用当前表单（厂商 / Base URL / 模型 / API Key）做真实连接测试，不保存配置 */
  async function testSecretaryConnection({ silent = false, prefix = "" } = {}) {
    const payload = collectSecretaryFormPayload();
    const model = payload.model || "";
    if (!model) {
      setSecretaryMsg(`${prefix}请先选择或填写模型，再执行连接测试。`, "var(--status-waiting)");
      return null;
    }
    if (!payload.apiKey && !state.secretaryConfig?.hasApiKey) {
      setSecretaryMsg(`${prefix}请先粘贴 API Key，再执行连接测试。`, "var(--status-waiting)");
      return null;
    }
    const label = getProviderMeta(payload.provider)?.label || payload.provider;
    setSecretaryMsg(`${prefix}正在测试连接：${label} · ${model} …`, "var(--status-waiting)");
    try {
      const res = await api("POST", "/api/secretary/test", payload);
      const hs = res.handshake || {};
      if (hs.ok) {
        setSecretaryMsg(
          `${prefix}连接测试通过：${hs.detail || "connected"}（${hs.latencyMs ?? 0}ms · ${payload.provider}/${res.model || model}）`,
          "var(--status-success)"
        );
        if (!silent) setStatus(`智能助手连接测试通过：${res.model || model}（${hs.latencyMs ?? 0}ms）。`);
      } else {
        setSecretaryMsg(
          `${prefix}连接测试未通过（${hs.status || res.error || "error"}）：${hs.detail || res.error || "请检查 API Key、Base URL 或模型名称"}`,
          "var(--status-error)"
        );
        if (!silent) setStatus(`智能助手连接测试未通过：${hs.detail || hs.status || "未知错误"}`);
      }
      return res;
    } catch (err) {
      setSecretaryMsg(`${prefix}连接测试请求失败：${err.message}`, "var(--status-error)");
      return null;
    }
  }

  function scheduleSecretaryKeyDetection() {
    if (secretaryDetectTimer) clearTimeout(secretaryDetectTimer);
    secretaryDetectTimer = setTimeout(() => {
      secretaryDetectTimer = null;
      const key = document.getElementById("sec-apikey")?.value.trim() || "";
      if (!key || key.length < 8) return;
      detectSecretaryProvider({ autoTest: true });
    }, 250);
  }

  document.getElementById("sec-provider")?.addEventListener("change", (e) => {
    const pKey = e.target.value;
    const pMeta = getProviderMeta(pKey);
    remoteFetchedModels = [];
    const urlEl = document.getElementById("sec-baseurl");
    const modEl = document.getElementById("sec-model");
    if (urlEl && pMeta.baseUrl) urlEl.value = pMeta.baseUrl;
    if (modEl && pMeta.defaultModel) modEl.value = pMeta.defaultModel;
    populateSecModelPresets(pKey, modEl?.value || pMeta.defaultModel || "", []);
  });

  document.getElementById("sec-model-preset")?.addEventListener("change", (e) => {
    if (e.target.value && e.target.value !== "__custom__") {
      const modEl = document.getElementById("sec-model");
      if (modEl) modEl.value = e.target.value;
      testSecretaryConnection();
    } else {
      document.getElementById("sec-model")?.focus();
    }
  });

  document.getElementById("sec-model")?.addEventListener("change", (e) => {
    if (e.target.value.trim()) testSecretaryConnection();
  });

  const secApiKeyEl = document.getElementById("sec-apikey");
  secApiKeyEl?.addEventListener("paste", () => {
    setTimeout(scheduleSecretaryKeyDetection, 0);
  });
  secApiKeyEl?.addEventListener("change", () => {
    if (secApiKeyEl.value.trim()) scheduleSecretaryKeyDetection();
  });

  document.getElementById("btn-sec-detect")?.addEventListener("click", () => {
    detectSecretaryProvider({ autoTest: true });
  });

  document.getElementById("btn-sec-test")?.addEventListener("click", () => {
    testSecretaryConnection();
  });

  document.getElementById("btn-sec-fetch-models")?.addEventListener("click", async () => {
    const hsEl = document.getElementById("sec-handshake-msg");
    const provider = document.getElementById("sec-provider")?.value || "deepseek";
    const baseUrl = document.getElementById("sec-baseurl")?.value.trim() || "";
    const apiKey = document.getElementById("sec-apikey")?.value.trim() || undefined;
    try {
      if (hsEl) {
        hsEl.style.color = "var(--muted)";
        hsEl.textContent = "正在向厂商端点拉取远端可用模型列表…";
      }
      const res = await api("POST", "/api/secretary/models", { provider, baseUrl, apiKey });
      remoteFetchedModels = (res.models || []).map((m) => m.id || m);
      const curModel = document.getElementById("sec-model")?.value.trim() || remoteFetchedModels[0] || "";
      populateSecModelPresets(provider, curModel, remoteFetchedModels);
      if (hsEl) {
        hsEl.style.color = "var(--status-success)";
        hsEl.textContent = `已从远端拉取 ${remoteFetchedModels.length} 个模型，可在下拉框中直接选择。`;
      }
    } catch (err) {
      if (hsEl) {
        hsEl.style.color = "var(--status-error)";
        hsEl.textContent = `拉取远端模型失败：${err.message}（你仍可直接在模型框手填模型 ID）`;
      }
    }
  });

  document.getElementById("btn-sec-clear-key")?.addEventListener("click", async () => {
    try {
      const res = await api("PUT", "/api/secretary/config", { clearApiKey: true, enabled: false });
      state.secretaryConfig = res.config;
      applySecretaryConfigToForm(res.config);
      renderSecretaryBar();
      setStatus("已清除本机保存的智能助手 API Key 并关闭自动接管。");
    } catch (err) {
      setStatus(`清除密钥失败：${err.message}`);
    }
  });

  async function saveSecretaryConfig() {
    try {
      const res = await api("PUT", "/api/secretary/config", collectSecretaryFormPayload());
      state.secretaryConfig = res.config;
      applySecretaryConfigToForm(res.config);
      renderSecretaryBar();
      const summary = res.config.externalApiEnabled
        ? `${res.config.provider} · ${res.config.model} · 思考:${res.config.thinkingLevel}`
        : `本地模型 ${res.config.model || "projectshow-qwen3"} · ${res.config.enabled ? "已开启" : "已关闭"}`;
      setStatus(`智能助手配置已保存（${summary}）。`);
    } catch (err) {
      setStatus(`保存智能助手配置失败：${err.message}`);
    }
  }

  document.getElementById("btn-sec-save")?.addEventListener("click", saveSecretaryConfig);
  document.getElementById("btn-sec-save-local")?.addEventListener("click", saveSecretaryConfig);
  document.getElementById("btn-sec-local-refresh")?.addEventListener("click", async () => {
    const st = await refreshLocalSlmStatus({ silent: false });
    if (st) {
      setStatus(`已刷新本地模型状态：${st.status === "ready" ? "在线就绪" : st.status === "sleeping" ? "休眠待命" : st.status}。`);
    }
  });
  document.getElementById("btn-sec-local-wake")?.addEventListener("click", () => {
    wakeLocalSlm({ silent: false });
  });
  document.getElementById("btn-sec-local-start")?.addEventListener("click", () => {
    wakeLocalSlm({ silent: false });
  });

  document.getElementById("btn-sec-handshake")?.addEventListener("click", async () => {
    const hsEl = document.getElementById("sec-handshake-msg");
    try {
      if (hsEl) {
        hsEl.style.color = "var(--status-waiting)";
        hsEl.textContent = "正在保存配置并发起真实协议握手探测…";
      }
      const res = await api("POST", "/api/secretary/handshake", collectSecretaryFormPayload());
      state.secretaryConfig = res.config;
      applySecretaryConfigToForm(res.config);
      renderSecretaryBar();
      setStatus(
        res.handshake?.ok
          ? `智能助手真实握手成功：${res.handshake.detail || res.handshake.status} (${res.handshake.latencyMs ?? 0}ms)`
          : `智能助手握手未通过：${res.handshake?.detail || res.handshake?.status}`
      );
    } catch (err) {
      if (hsEl) {
        hsEl.style.color = "var(--status-error)";
        hsEl.textContent = `握手请求失败：${err.message}`;
      }
      setStatus(`智能助手握手失败：${err.message}`);
    }
  });

  document.getElementById("btn-sec-cancel-turn")?.addEventListener("click", async () => {
    const turnId = state.activeSecretaryTurnId;
    if (!turnId) return;
    try {
      await api("POST", `/api/secretary/turn/${encodeURIComponent(turnId)}/cancel`, {});
      state.activeSecretaryTurnId = null;
      state.secretaryBusyText = "";
      renderSecretaryBar();
      setStatus("已中断当前智能助手放权会话，已生成的隔离 Worktree 半成品文件均已安全保留。");
    } catch (err) {
      setStatus(`中断会话失败：${err.message}`);
    }
  });

  const SETTINGS_TABS = ["appearance", "secretary", "ledger", "clients", "shortcuts", "permissions"];
  function switchSettingsTab(tab) {
    activeSettingsTab = SETTINGS_TABS.includes(tab) ? tab : "appearance";
    recordingShortcutId = null;
    document.querySelectorAll("[data-settings-tab]").forEach((button) => {
      const selected = button.dataset.settingsTab === activeSettingsTab;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    for (const key of SETTINGS_TABS) {
      document.getElementById(`settings-pane-${key}`)?.classList.toggle("hidden", key !== activeSettingsTab);
    }
    if (activeSettingsTab === "appearance") appearanceSettings?.refresh();
    if (activeSettingsTab === "secretary") refreshSecretaryConfig();
    if (activeSettingsTab === "ledger") ledgerPricingController?.load();
    if (activeSettingsTab === "clients") renderSettingsClients();
    if (activeSettingsTab === "shortcuts") renderSettingsShortcuts();
    if (activeSettingsTab === "permissions") renderApprovalPolicy();
  }

  function openSettingsModal(tab = "appearance") {
    settingsReturnFocus = document.activeElement;
    switchSettingsTab(tab);
    settingsModal?.classList.add("open");
  }

  function closeSettingsModal() {
    appearancePreview?.hide({ restoreFocus: false });
    recordingShortcutId = null;
    settingsModal?.classList.remove("open");
    settingsReturnFocus?.focus();
    settingsReturnFocus = null;
  }

  document.getElementById("btn-open-settings")?.addEventListener("click", () => openSettingsModal("appearance"));
  document.getElementById("btn-open-sec-settings")?.addEventListener("click", () => openSettingsModal("secretary"));
  document.getElementById("btn-open-sec-memory")?.addEventListener("click", () => {
    secMemoryReady.then(() => secMemoryController?.openDrawer());
  });
  document.getElementById("btn-sec-open-memory")?.addEventListener("click", () => {
    secMemoryReady.then(() => secMemoryController?.openDrawer());
  });
  document.getElementById("btn-open-ledger-settings")?.addEventListener("click", () => {
    ledgerReady.then(() => ledgerController?.openWindow());
  });
  document.getElementById("btn-ledger-open-window")?.addEventListener("click", () => {
    closeSettingsModal();
    ledgerReady.then(() => ledgerController?.openWindow());
  });
  document.getElementById("btn-open-perm-settings")?.addEventListener("click", () => openSettingsModal("permissions"));
  document.getElementById("btn-close-settings")?.addEventListener("click", closeSettingsModal);
  settingsModal?.addEventListener("click", (e) => {
    if (e.target === settingsModal) closeSettingsModal();
  });
  const settingsTabButtons = [...document.querySelectorAll("[data-settings-tab]")];
  settingsTabButtons.forEach((button) => {
    button.addEventListener("click", () => switchSettingsTab(button.dataset.settingsTab));
    button.addEventListener("keydown", (event) => {
      const current = settingsTabButtons.indexOf(button);
      let next = null;
      if (["ArrowDown", "ArrowRight"].includes(event.key)) next = (current + 1) % settingsTabButtons.length;
      if (["ArrowUp", "ArrowLeft"].includes(event.key)) next = (current - 1 + settingsTabButtons.length) % settingsTabButtons.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = settingsTabButtons.length - 1;
      if (next === null) return;
      event.preventDefault();
      settingsTabButtons[next].focus();
      switchSettingsTab(settingsTabButtons[next].dataset.settingsTab);
    });
  });
  document.getElementById("btn-settings-add-member")?.addEventListener("click", () => openMemberModal(null));
  document.getElementById("btn-reset-shortcuts")?.addEventListener("click", () => {
    shortcutBindings = Object.fromEntries(DEFAULT_SHORTCUTS.map((s) => [s.id, s.combo]));
    recordingShortcutId = null;
    saveShortcuts();
    renderSettingsShortcuts();
    setStatus("已恢复默认快捷键配置。");
  });
  document.getElementById("btn-settings-gui-perm")?.addEventListener("click", async () => {
    if (guiBridgeGranted) {
      const ok = await refreshGuiBridgeStatus();
      setStatus(ok ? "GUI 桥接已授权就绪，无需重复确认。" : "辅助功能权限已失效，请重新开启授权。");
      return;
    }
    await openAccessibilityPrompt();
    setTimeout(refreshGuiBridgeStatus, 1800);
  });

  async function triggerShortcutAction(actionId) {
    switch (actionId) {
      case "globalRefresh":
        await runGlobalRefresh();
        break;
      case "openSettings":
        if (settingsModal?.classList.contains("open")) closeSettingsModal();
        else openSettingsModal(activeSettingsTab);
        break;
      case "focusInput": {
        if (state.minimized.composer) { state.minimized.composer = false; applyPanels(); }
        focusChatInput();
        break;
      }
      case "toggleSidebar":
        togglePanel("sidebar");
        break;
      case "toggleInspector":
        togglePanel("inspector");
        break;
      case "toggleApprovalPolicy": {
        const next = state.approvalPolicy === "direct_trust" ? "require_approval" : "direct_trust";
        document.querySelector(`[data-approval-policy="${next}"]`)?.click();
        break;
      }
      case "quickNewTask": {
        if (state.minimized.composer) { state.minimized.composer = false; applyPanels(); }
        const inp = document.getElementById("cmd-input");
        if (inp) { inp.value = "@新功能 "; focusChatInput(); }
        break;
      }
      case "openInspiration": {
        await inspirationReady;
        if (inspirationController?.isOpen()) inspirationController.close();
        else inspirationController?.open();
        break;
      }
    }
  }

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal?.classList.contains("open")) {
      e.preventDefault();
      closeMemberModal();
      return;
    }
    if (recordingShortcutId) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        recordingShortcutId = null;
        renderSettingsShortcuts();
        return;
      }
      const combo = eventToShortcutCombo(e);
      if (!combo) return;
      shortcutBindings[recordingShortcutId] = combo;
      recordingShortcutId = null;
      saveShortcuts();
      renderSettingsShortcuts();
      setStatus(`已更新快捷键：${formatShortcutLabel(combo)}`);
      return;
    }
    if (e.key === "Escape" && appearancePreview?.isOpen()) {
      e.preventDefault();
      appearancePreview?.hide();
      return;
    }
    if (e.key === "Escape" && secMemoryController?.isOpen()) {
      e.preventDefault();
      secMemoryController.closeDrawer();
      return;
    }
    if (e.key === "Escape" && inspirationController?.isOpen()) {
      e.preventDefault();
      inspirationController.close();
      return;
    }
    if (e.key === "Escape" && ledgerController?.isOpen()) {
      e.preventDefault();
      ledgerController?.closeWindow();
      return;
    }
    if (e.key === "Escape" && settingsModal?.classList.contains("open")) {
      e.preventDefault();
      closeSettingsModal();
      return;
    }
    if (e.isComposing || e.keyCode === 229) return;
    const combo = eventToShortcutCombo(e);
    if (!combo) return;
    const matched = DEFAULT_SHORTCUTS.find((s) => shortcutBindings[s.id] === combo);
    if (matched) {
      e.preventDefault();
      triggerShortcutAction(matched.id);
    }
  });
  syncShortcutTooltips();

  document.getElementById("btn-save-member").addEventListener("click", async () => {
    const payload = {
      name: document.getElementById("f-name").value.trim(),
      kind: fKind.value,
      brand: document.getElementById("f-brand").value,
      provider: document.getElementById("f-provider")?.value || "deepseek",
      thinkingLevel: document.getElementById("f-thinking")?.value || "none",
      launchTarget: document.getElementById("f-launch").value.trim(),
      baseUrl: document.getElementById("f-baseurl").value.trim(),
      model: document.getElementById("f-model").value.trim(),
      apiKey: document.getElementById("f-apikey").value.trim() || undefined,
      cliCommand: document.getElementById("f-cli").value.trim(),
      mcpEndpoint: document.getElementById("f-mcp").value.trim(),
    };
    try {
      const saved = state.editingMemberId
        ? await api("PATCH", `/api/members/${encodeURIComponent(state.editingMemberId)}`, payload)
        : await api("POST", "/api/members", payload);

      const iconFile = document.getElementById("f-icon").files?.[0];
      if (iconFile) {
        const dataUrl = await new Promise((resolve, reject) => {
          const r = new FileReader();
          r.onload = () => resolve(String(r.result || ""));
          r.onerror = reject;
          r.readAsDataURL(iconFile);
        });
        await api("POST", `/api/members/${encodeURIComponent(saved.member.id)}/icon`, { dataUrl });
      }

      const hs = await api("POST", `/api/members/${encodeURIComponent(saved.member.id)}/handshake`, {});
      closeMemberModal();
      await refreshMembers();
      setStatus(`成员 @${saved.member.name} 已保存；真实握手结果：${hs.handshake.detail}`);
    } catch (err) {
      document.getElementById("modal-msg").textContent = err.message;
    }
  });

  document.getElementById("btn-del-member").addEventListener("click", async () => {
    if (!state.editingMemberId) return;
    await api("DELETE", `/api/members/${encodeURIComponent(state.editingMemberId)}`);
    closeMemberModal();
    await refreshMembers();
  });

  // The classic chat keeps its existing composer, queue and message stream.
  const chatWindow = document.getElementById("classic-chat");
  const chatLaunch = document.getElementById("chat-launch");
  const unread = document.getElementById("chat-unread");
  function focusChatInput() {
    if (!state.chatOpen || state.minimized.composer) setChatCollapsed(false);
    document.getElementById("cmd-input")?.focus();
  }
  chatLaunch.addEventListener("click", focusChatInput);
  function foldChat() {
    setChatCollapsed(true);
    chatLaunch.focus();
  }
  document.getElementById("chat-fold").addEventListener("click", foldChat);
  document.getElementById("chat-expand").addEventListener("click", e => {
    e.currentTarget.setAttribute("aria-pressed", String(chatWindow.classList.toggle("large")));
  });
  chatWindow.addEventListener("keydown", e => {
    if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) {
      e.stopPropagation();
      foldChat();
    }
  });
  const chatViewport = document.getElementById("chat-viewport");
  const chatLog = document.getElementById("chat-log");
  const btnGuiPerm = document.getElementById("btn-gui-perm");
  const cmdMode = document.getElementById("cmd-mode");
  const guiSendMode = document.getElementById("gui-send-mode");

  async function openAccessibilityPrompt() {
    if (window.webkit?.messageHandlers?.psHost) {
      window.webkit.messageHandlers.psHost.postMessage({ action: "open_accessibility_settings" });
      setStatus("已打开 macOS 辅助功能设置，请在列表中勾选 ProjectShow 后重试推送。");
      return;
    }
    try {
      await api("POST", "/api/gui/open-accessibility", {});
      setStatus("已打开系统设置 → 隐私与安全性 → 辅助功能，授权后点击刷新或重试推送。");
    } catch (err) {
      setStatus(`打开辅助功能设置失败：${err.message}`);
    }
  }

  let guiBridgeGranted = false;
  let lastBridgeFocusCheckAt = 0;
  async function refreshGuiBridgeStatus() {
    const stEl = document.getElementById("settings-gui-perm-status");
    const stBtn = document.getElementById("btn-settings-gui-perm");
    try {
      const res = await api("GET", "/api/gui/status");
      const granted = Boolean(res.permission?.granted);
      guiBridgeGranted = granted;
      btnGuiPerm.dataset.granted = String(granted);
      btnGuiPerm.textContent = granted ? "GUI 桥接：已授权" : "开启辅助功能授权";
      btnGuiPerm.classList.toggle("btn-primary", granted);
      btnGuiPerm.classList.toggle("btn-warn", !granted);
      btnGuiPerm.title = res.permission?.detail || "";
      if (stEl) stEl.textContent = granted ? "已授权就绪（支持后台无切窗推送与读取）" : (res.permission?.detail || "未授权：请开启 macOS 辅助功能权限");
      if (stBtn) {
        stBtn.textContent = granted ? "复核状态" : "开启辅助功能授权";
        stBtn.classList.toggle("btn-primary", granted);
        stBtn.classList.toggle("btn-warn", !granted);
      }
      return granted;
    } catch {
      guiBridgeGranted = false;
      btnGuiPerm.dataset.granted = "false";
      btnGuiPerm.textContent = "GUI 桥接";
      if (stEl) stEl.textContent = "检测失败";
      return false;
    }
  }
  btnGuiPerm.addEventListener("click", async () => {
    if (guiBridgeGranted) {
      const ok = await refreshGuiBridgeStatus();
      setStatus(ok ? "GUI 桥接已授权就绪，无需重复确认。" : "辅助功能权限已失效，请重新开启授权。");
      return;
    }
    await openAccessibilityPrompt();
    setTimeout(refreshGuiBridgeStatus, 1800);
  });
  window.addEventListener("focus", () => {
    if (guiBridgeGranted) return;
    const now = Date.now();
    if (now - lastBridgeFocusCheckAt < 2500) return;
    lastBridgeFocusCheckAt = now;
    refreshGuiBridgeStatus();
  });

  function setChatCollapsed(collapsed) {
    state.chatOpen = !collapsed;
    if (!collapsed) {
      state.minimized.composer = false;
      unread.hidden = true;
      unread.textContent = "";
    }
    applyPanels();
    if (!collapsed) chatViewport.scrollTop = chatViewport.scrollHeight;
  }

  document.getElementById("btn-clear-chat").addEventListener("click", async () => {
    try {
      await api("DELETE", `/api/messages${state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : ""}`);
      state.messages = [];
      state.queue = state.queue.filter(item => item.projectId !== state.currentProjectId);
      renderQueue();
      renderChatLog();
      setStatus("已清空当前对话记录。");
    } catch (err) {
      setStatus(`清空失败：${err.message}`);
    }
  });

  function createAvatarForMessage(m) {
    const av = document.createElement("div");
    av.className = "msg-avatar";
    const member = m.memberId ? state.members.find((x) => x.id === m.memberId) : null;
    if (member) {
      renderIcon(av, member);
    } else {
      const img = document.createElement("img");
      img.src = "/brand/logo-64.png";
      img.alt = "ProjectShow";
      av.appendChild(img);
    }
    return av;
  }

  function renderChatLog() {
    chatLog.textContent = "";
    const pending = state.pendingChats.filter(item => item.projectId === state.currentProjectId);
    if (!state.messages.length && !pending.length) {
      const empty = document.createElement("div");
      empty.className = "chat-empty";
      const logo = document.createElement("img");
      logo.src = "/brand/logo-256.png";
      logo.alt = "ProjectShow";
      const title = document.createElement("h1");
      title.textContent = "ProjectShow · 多 AI 协同指挥台";
      const desc = document.createElement("p");
      desc.textContent = "不切换软件即可直接向本机独立桌面 GUI、CLI 与 API Key 智能体发信并获取回复。在下方输入 @ 呼出智能体（↓/↑ 切换 · Tab 选中）。";

      const chips = document.createElement("div");
      chips.className = "starter-chips";
      const workers = state.members.filter(m => m.enabled !== false && m.kind !== "mcp");
      const starters = workers.length ? [
        "@" + workers[0].name + " 帮我生成工程树",
        "@" + (workers[1] || workers[0]).name + " 帮我修改工程树",
        "@" + workers[0].name + " 你好",
      ] : [];
      starters.push("@新功能 ");
      starters.forEach((txt) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "starter-chip";
        b.textContent = txt.trim();
        b.addEventListener("click", () => {
          const inp = document.getElementById("cmd-input");
          inp.value = txt;
          focusChatInput();
        });
        chips.appendChild(b);
      });

      empty.append(logo, title, desc, chips);
      chatLog.appendChild(empty);
      return;
    }

    state.messages.forEach((m) => {
      const cls = !m.ok ? "error" : (m.role === "user" ? "user" : "assistant");
      const row = document.createElement("div");
      row.className = `chat-msg ${cls}`;

      if (m.role !== "user") {
        row.appendChild(createAvatarForMessage(m));
      }

      const item = document.createElement("div");
      item.className = "chat-bubble";

      const meta = document.createElement("div");
      meta.className = "chat-meta";
      const left = document.createElement("strong");
      left.textContent = m.sender || m.role;
      const right = document.createElement("span");
      const timeStr = m.createdAt ? new Date(m.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
      const latStr = typeof m.latencyMs === "number" ? ` · ${m.latencyMs}ms` : "";
      right.textContent = `${timeStr}${latStr}`;
      meta.append(left, right);

      const body = document.createElement("div");
      body.className = "chat-body";
      body.textContent = m.text;
      item.append(meta, body);

      if (m.role === "user") {
        const recallRow = document.createElement("div");
        recallRow.className = "actions-row";
        recallRow.style.marginTop = "4px";
        const recallBtn = document.createElement("button");
        recallBtn.type = "button";
        recallBtn.className = "btn btn-ghost btn-xs recall-btn";
        recallBtn.textContent = "撤回";
        recallBtn.title = "撤回这条消息：正在执行时会先停止，并移除同回合 AI 回复";
        recallBtn.setAttribute("aria-label", `撤回消息：${String(m.text || "").slice(0, 24)}`);
        recallBtn.addEventListener("click", () => { recallSentMessage(m); });
        recallRow.appendChild(recallBtn);
        item.appendChild(recallRow);
      }

      if (m.secretaryCard) {
        item.appendChild(renderSecretaryCard(m.secretaryCard, m));
      }

      if (m.treeSync?.applied && state.currentProjectId) {
        const treeActions = document.createElement("div");
        treeActions.className = "actions-row";
        treeActions.style.marginTop = "4px";
        const viewBtn = document.createElement("button");
        viewBtn.type = "button";
        viewBtn.className = "btn btn-xs btn-primary";
        viewBtn.textContent = `查看工程树 HTML (${m.treeSync.taskCount} 节点)`;
        viewBtn.addEventListener("click", () => {
          window.open(`/api/projects/${encodeURIComponent(m.treeSync.projectId || state.currentProjectId)}/tree/html`, "_blank");
        });
        const reimportBtn = document.createElement("button");
        reimportBtn.type = "button";
        reimportBtn.className = "btn btn-xs";
        reimportBtn.textContent = "从 HTML 重新同步任务树";
        reimportBtn.addEventListener("click", async () => {
          try {
            const r = await api(
              "POST",
              `/api/projects/${encodeURIComponent(m.treeSync.projectId || state.currentProjectId)}/tree/import-html`,
              { htmlPath: m.treeSync.htmlRelPath || "project-tree.html" }
            );
            setStatus(`已从 ${r.htmlRelPath} 同步 ${r.taskCount} 个节点。`);
            await refreshProjectData();
          } catch (err) {
            setStatus(`同步失败：${err.message}`);
          }
        });
        treeActions.append(viewBtn, reimportBtn);
        item.appendChild(treeActions);
      }

      if ((m.channel === "gui_bridge" || m.channel === "gui_handoff") && m.memberId) {
        const actions = document.createElement("div");
        actions.className = "actions-row";
        actions.style.marginTop = "4px";

        if (m.needsAccessibility) {
          const permBtn = document.createElement("button");
          permBtn.type = "button";
          permBtn.className = "btn btn-xs btn-warn";
          permBtn.textContent = "开启辅助功能授权";
          permBtn.addEventListener("click", openAccessibilityPrompt);
          actions.appendChild(permBtn);
        }

        // 已返回内容的 GUI 窗口不再提供重复推送按钮，仅在推送失败或缺少权限时提供重试入口
        const isReturnedContent = Boolean(m.ok && !m.needsAccessibility && m.delivery !== "ax_pasted_only" && m.delivery !== "ax_failed");
        if (m.readyPrompt && !isReturnedContent && (!m.ok || m.needsAccessibility)) {
          const retryBtn = document.createElement("button");
          retryBtn.type = "button";
          retryBtn.className = "btn btn-xs btn-primary";
          retryBtn.textContent = "重试无切窗推送";
          retryBtn.addEventListener("click", async () => {
            try {
              setStatus("正在后台无切窗推送并等待 GUI 回复…");
              const resp = await fetch(`/api/members/${encodeURIComponent(m.memberId)}/gui-push`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  prompt: m.readyPrompt,
                  autoSend: guiSendMode.value !== "paste",
                  projectId: state.currentProjectId || null,
                }),
              });
              const res = await resp.json();
              if (res.replyMessage) upsertChatMessage(res.replyMessage);
              if (res.suppressed) {
                setStatus("已静默推送，后台正在监测任务结束并自动过滤无意义中间内容，完成后将自动回传。");
              } else {
                setStatus(res.ok ? "已完成后台无切窗推送与回传。" : `无切窗推送未完成：${res.error || "请检查辅助功能授权"}`);
              }
              refreshGuiBridgeStatus();
            } catch (err) {
              setStatus(`重试推送失败：${err.message}`);
            }
          });
          actions.appendChild(retryBtn);
        }

        const pullBtn = document.createElement("button");
        pullBtn.type = "button";
        pullBtn.className = "btn btn-xs";
        pullBtn.textContent = "无切窗拉取最新回复";
        pullBtn.addEventListener("click", async () => {
          try {
            setStatus("正在后台静默读取目标 GUI 窗口最新回复…");
            const res = await api("POST", `/api/members/${encodeURIComponent(m.memberId)}/gui-read`, {
              projectId: state.currentProjectId || null,
            });
            if (res.suppressed || !res.message) {
              setStatus("后台判定 GUI 任务尚未结束或暂无有效正文，已过滤无意义内容。");
            } else {
              upsertChatMessage(res.message);
              if (res.treeSync?.applied) {
                await refreshProjectData();
                setStatus(`已无切窗拉取最新有效回复，并同步任务树 ${res.treeSync.taskCount} 个节点。`);
              } else {
                setStatus(`已无切窗拉取最新有效回复（${res.latencyMs || 0}ms）。`);
              }
            }
          } catch (err) {
            setStatus(`拉取失败：${err.message}`);
          }
        });
        actions.appendChild(pullBtn);

        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "btn btn-xs";
        openBtn.textContent = "切到窗口查看";
        openBtn.addEventListener("click", async () => {
          try {
            await api("POST", `/api/members/${encodeURIComponent(m.memberId)}/launch`, {});
            setStatus("已切换到对应桌面客户端窗口。");
          } catch (err) {
            setStatus(`切换窗口失败：${err.message}`);
          }
        });
        actions.appendChild(openBtn);

        item.appendChild(actions);
      } else if (!m.ok && m.memberId && m.readyPrompt) {
        const actions = document.createElement("div");
        actions.className = "actions-row";
        actions.style.marginTop = "4px";
        const guiBtn = document.createElement("button");
        guiBtn.type = "button";
        guiBtn.className = "btn btn-xs btn-primary";
        guiBtn.textContent = "无切窗推送至桌面 GUI 并获取回复";
        guiBtn.addEventListener("click", async () => {
          try {
            setStatus("正在后台无切窗推送至桌面 GUI 并等待回复…");
            const resp = await fetch(`/api/members/${encodeURIComponent(m.memberId)}/gui-push`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                prompt: m.readyPrompt,
                autoSend: guiSendMode.value !== "paste",
                projectId: state.currentProjectId || null,
              }),
            });
            const res = await resp.json();
            if (res.replyMessage) upsertChatMessage(res.replyMessage);
            setStatus(res.ok ? "已完成无切窗推送并回传结果。" : `无切窗推送未完成：${res.error || "请检查辅助功能授权"}`);
            refreshGuiBridgeStatus();
          } catch (err) {
            setStatus(`无切窗 GUI 推送失败：${err.message}`);
          }
        });
        actions.appendChild(guiBtn);
        item.appendChild(actions);
      }

      row.appendChild(item);
      chatLog.appendChild(row);
    });

    pending.forEach((p) => {
      const row = document.createElement("div");
      row.className = "chat-msg pending";
      const av = document.createElement("div");
      av.className = "msg-avatar";
      const img = document.createElement("img");
      img.src = "/brand/logo-64.png";
      img.alt = "ProjectShow";
      av.appendChild(img);

      const item = document.createElement("div");
      item.className = "chat-bubble";
      const meta = document.createElement("div");
      meta.className = "chat-meta";
      const left = document.createElement("strong");
      left.textContent = p.label;
      meta.appendChild(left);
      const body = document.createElement("div");
      body.className = "chat-body";
      body.textContent = "正在真实调用本机客户端 / API 等待响应，请稍候…";
      item.append(meta, body);

      if (p.commandId && state.inflight && p.commandId === state.inflight.commandId) {
        const actions = document.createElement("div");
        actions.className = "actions-row";
        actions.style.marginTop = "4px";
        const stopBtn = document.createElement("button");
        stopBtn.type = "button";
        stopBtn.className = "btn btn-xs stop-btn";
        stopBtn.textContent = state.inflight.stopping ? "停止中…" : "停止";
        stopBtn.disabled = Boolean(state.inflight.stopping);
        stopBtn.addEventListener("click", () => { stopActiveRun(); });
        actions.appendChild(stopBtn);
        item.appendChild(actions);
      }

      row.append(av, item);
      chatLog.appendChild(row);
    });

    if (chatViewport) {
      chatViewport.scrollTop = chatViewport.scrollHeight;
    }
  }

  async function refreshMessages() {
    const id = state.currentProjectId;
    const q = id ? `?projectId=${encodeURIComponent(id)}` : "";
    const res = await api("GET", `/api/messages${q}`);
    if (id !== state.currentProjectId) return;
    state.messages = res.messages || [];
    renderChatLog();
  }

  function upsertChatMessage(rec) {
    if (!rec || !rec.id) return;
    if (rec.projectId && state.currentProjectId && rec.projectId !== state.currentProjectId) return;
    if (state.messages.some((x) => x.id === rec.id)) return;
    state.messages.push(rec);
    if (state.messages.length > 100) state.messages = state.messages.slice(-100);
    if (!state.chatOpen) {
      unread.hidden = false;
      unread.textContent = String(Number(unread.textContent) + 1);
    }
    renderChatLog();
  }

  // Dynamic @ Command Box（支持光标前 @ 触发 + ↑/↓/Tab/Enter/Esc 键盘直选）
  const cmdInput = document.getElementById("cmd-input");
  const cmdSuggest = document.getElementById("cmd-suggest");
  let acSeq = 0;
  let acItems = [];
  let acActiveIdx = 0;
  let acRange = null;

  function closeAtSuggest() {
    acSeq += 1;
    acItems = [];
    acActiveIdx = 0;
    acRange = null;
    cmdSuggest.classList.remove("open");
  }

  function highlightAtItem(nextIdx) {
    if (!acItems.length) return;
    acActiveIdx = ((nextIdx % acItems.length) + acItems.length) % acItems.length;
    const btns = cmdSuggest.querySelectorAll(".ac-item");
    btns.forEach((btn, idx) => {
      const isAct = idx === acActiveIdx;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-selected", String(isAct));
      if (isAct) btn.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  function applyAtSelection(index = acActiveIdx) {
    const it = acItems[index];
    if (!it || !acRange) return false;
    const curVal = cmdInput.value;
    const { atPos, caret } = acRange;
    const afterCaret = curVal.slice(caret);
    const insertText = afterCaret.startsWith(" ") ? it.ins.trimEnd() : it.ins;
    const nextPos = atPos + insertText.length;
    cmdInput.value = curVal.slice(0, atPos) + insertText + afterCaret;
    closeAtSuggest();
    cmdInput.focus();
    try { cmdInput.setSelectionRange(nextPos, nextPos); } catch {}
    return true;
  }

  async function updateAtSuggest() {
    const val = cmdInput.value;
    const caret = typeof cmdInput.selectionStart === "number" ? cmdInput.selectionStart : val.length;
    const beforeCaret = val.slice(0, caret);
    const match = beforeCaret.match(/(?:^|[^A-Za-z0-9._-])@([^\s@]*)$/);
    if (!match) {
      closeAtSuggest();
      return;
    }

    const q = match[1];
    const atPos = caret - q.length - 1;
    const seq = ++acSeq;
    try {
      const ac = await api("GET", `/api/command/autocomplete?q=${encodeURIComponent(q)}`);
      if (seq !== acSeq) return;
      const items = [
        ...ac.localClients.map((x) => ({ ins: x.insert, lbl: `${x.insert.trim()} (${x.tier})` })),
        ...ac.apiMembers.map((x) => ({ ins: x.insert, lbl: `${x.insert.trim()} (API·${x.model})` })),
        ...ac.commands.map((x) => ({ ins: `${x.command} `, lbl: `${x.command} · ${x.label}` })),
      ];
      if (!items.length) {
        closeAtSuggest();
        return;
      }

      acItems = items;
      acRange = { atPos, caret };
      acActiveIdx = 0;

      cmdSuggest.textContent = "";
      items.forEach((it, idx) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = `btn btn-xs ac-item${idx === 0 ? " active" : ""}`;
        b.setAttribute("aria-selected", String(idx === 0));
        b.textContent = it.lbl;
        b.addEventListener("mouseenter", () => highlightAtItem(idx));
        b.addEventListener("mousedown", (e) => {
          // 防止点击补全项时丢失输入框光标
          e.preventDefault();
        });
        b.addEventListener("click", () => applyAtSelection(idx));
        cmdSuggest.appendChild(b);
      });

      const hint = document.createElement("span");
      hint.className = "suggest-hint";
      hint.textContent = "↓/↑ 切换 · Tab / Enter 选中 · Esc 关闭";
      cmdSuggest.appendChild(hint);

      cmdSuggest.classList.add("open");
    } catch {
      closeAtSuggest();
    }
  }

  cmdInput.addEventListener("input", updateAtSuggest);
  cmdInput.addEventListener("click", updateAtSuggest);
  cmdInput.addEventListener("keyup", (e) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      updateAtSuggest();
    }
  });

  function executeSecretaryUiAction(act) {
    if (!act || !act.type) return;
    if (act.type === "ui.focus_panel") {
      const p = ({ project_tree: "tasks", file_browser: "files", approval_center: "inbox" })[act.panel] || act.panel;
      if (p === "token_ledger") { ledgerReady.then(() => ledgerController?.openWindow()); return; }
      if (p === "tasks" || p === "files") {
        state.panels.sidebar = true;
        state.leftTab = p;
        applyPanels();
      } else if (p === "sidebar") {
        state.panels.sidebar = true;
        applyPanels();
      } else if (p === "contract") {
        showTaskDetails(state.selectedTaskId);
      } else if (p === "inbox") {
        state.panels.inspector = true;
        applyPanels();
      } else if (p === "dock") {
        state.panels.inspector = true;
        state.minimized.dock = false;
        applyPanels();
      } else if (p === "secretary_memory" || p === "memory") {
        secMemoryReady.then(() => secMemoryController?.openDrawer());
      } else if (p === "secretary_settings" || p === "secretary" || p === "ledger" || p === "settings") {
        openSettingsModal(p === "secretary_settings" ? "secretary" : (p === "settings" ? "appearance" : p));
      }
    } else if (act.type === "ui.prefill_composer" && act.text) {
      if (state.minimized.composer) {
        state.minimized.composer = false;
        applyPanels();
      }
      const inp = document.getElementById("cmd-input");
      if (inp) {
        inp.value = act.text;
        focusChatInput();
      }
    } else if (act.type === "ui.toggle_mode" && (act.mode === "discuss" || act.mode === "develop")) {
      if (cmdMode) cmdMode.value = act.mode;
    }
  }

  const renderSecretaryCard = createSecretaryCardRenderer({
    state, api, setStatus, openSettingsModal, refreshSecretaryConfig,
    refreshMemoryBadge: () => secMemoryController?.refreshBadge().catch(() => {}),
    openMemoryDrawer: (tab) => secMemoryReady.then(() => secMemoryController?.openDrawer(tab)),
    executeSecretaryUiAction, openFilePreview, upsertChatMessage, refreshProjectData, refreshInteractions,
  });

  const btnSecDelegate = document.getElementById("btn-sec-delegate");
  function syncDelegateBtnUi() {
    if (!btnSecDelegate) return;
    const active = Boolean(state.delegateOnce || state.delegateSticky);
    btnSecDelegate.setAttribute("aria-pressed", String(active));
    if (state.delegateSticky) {
      btnSecDelegate.textContent = "持续放权中";
    } else if (state.delegateOnce) {
      btnSecDelegate.textContent = "已放权本次";
    } else {
      btnSecDelegate.textContent = "放权本次";
    }
  }
  btnSecDelegate?.addEventListener("click", (e) => {
    if (e.shiftKey) {
      state.delegateSticky = !state.delegateSticky;
      state.delegateOnce = false;
      syncDelegateBtnUi();
      setStatus(state.delegateSticky ? "已锁定本会话「持续放权」：无 @ 指令将授权智能助手自动编排（显式 @成员 仍 0ms 直通）。" : "已退出持续放权，恢复默认档位。");
      return;
    }
    if (state.delegateSticky) {
      state.delegateSticky = false;
      state.delegateOnce = false;
    } else {
      state.delegateOnce = !state.delegateOnce;
    }
    syncDelegateBtnUi();
  });

  // 对话框在途控制：停止 / 排队 / 撤回（排队只存在当前页面会话，刷新后自然清空）
  const queueDock = document.getElementById("queue-dock");
  const queueList = document.getElementById("queue-list");
  const queueTitle = document.getElementById("queue-title");
  const btnQueueClear = document.getElementById("btn-queue-clear");
  const btnStopRun = document.getElementById("btn-stop-run");
  const runPill = document.getElementById("run-pill");
  let busyTicker = null;

  function newCommandId() {
    return `cmd_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 8)}`;
  }

  function renderBusyUi() {
    const inf = state.inflight;
    btnStopRun?.classList.toggle("hidden", !inf);
    runPill?.classList.toggle("hidden", !inf);

    if (inf) {
      const sec = Math.max(0, Math.floor((Date.now() - inf.startedAt) / 1000));
      runPill.textContent = `${inf.stopping ? "停止中" : "运行中"} · ${sec}s · ${inf.label}`;
      runPill.classList.toggle("stopping", Boolean(inf.stopping));
      if (btnStopRun) {
        btnStopRun.textContent = inf.stopping ? "停止中…" : "停止";
        btnStopRun.disabled = Boolean(inf.stopping);
      }
      if (!busyTicker) {
        busyTicker = setInterval(() => {
          if (!state.inflight) {
            clearInterval(busyTicker);
            busyTicker = null;
            renderBusyUi();
            return;
          }
          renderBusyUi();
        }, 1000);
      }
    } else if (busyTicker) {
      clearInterval(busyTicker);
      busyTicker = null;
    }

    const sendBtn = document.getElementById("cmd-send");
    if (sendBtn) {
      sendBtn.textContent = inf ? "排队发送" : (sendKeyMode === "enter" ? "发送 ↵" : "发送 ⌘↵");
    }
    btnQueueClear?.classList.toggle("hidden", !state.queue.length);
  }

  function renderQueue() {
    if (!queueDock) return;
    queueDock.classList.toggle("hidden", !state.queue.length);
    queueTitle.textContent = `排队中 ${state.queue.length} 条 · 当前请求结束后按顺序自动发送`;
    queueList.textContent = "";
    state.queue.forEach((item, idx) => {
      const chip = document.createElement("div");
      chip.className = "queue-chip";
      const order = document.createElement("span");
      order.className = "q-index";
      order.textContent = `${idx + 1}`;
      const text = document.createElement("span");
      text.className = "q-text";
      const project = state.projects.find(p => p.id === item.projectId);
      text.textContent = (item.projectId === state.currentProjectId ? "" : "「" + (project?.name || "其他工程") + "」") + item.text;
      const recall = document.createElement("button");
      recall.type = "button";
      recall.className = "btn btn-ghost btn-xs";
      recall.textContent = "撤回";
      recall.setAttribute("aria-label", `撤回第 ${idx + 1} 条排队消息`);
      recall.addEventListener("click", () => recallQueuedMessage(item.id));
      chip.append(order, text, recall);
      queueList.appendChild(chip);
    });
    btnQueueClear?.classList.toggle("hidden", !state.queue.length);
  }

  function enqueueMessage(text, { delegationRequested = false } = {}) {
    state.queue.push({
      projectId: state.currentProjectId, selectedTaskId: state.selectedTaskId,
      mode: cmdMode.value, guiAutoSend: guiSendMode.value !== "paste",
      id: `q_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      text,
      delegationRequested: Boolean(delegationRequested),
      createdAt: Date.now(),
    });
    renderQueue();
  }

  function recallQueuedMessage(id) {
    const before = state.queue.length;
    state.queue = state.queue.filter((item) => item.id !== id);
    renderQueue();
    if (state.queue.length < before) setStatus("已撤回排队消息，该条不会再发送。");
  }

  function clearQueuedMessages() {
    if (!state.queue.length) return;
    const count = state.queue.length;
    state.queue = [];
    renderQueue();
    setStatus(`已撤回全部 ${count} 条排队消息。`);
  }

  async function stopActiveRun() {
    const inf = state.inflight;
    if (!inf || inf.stopping) return;
    inf.stopping = true;
    renderBusyUi();
    try {
      if (inf.secretaryTurnId) {
        await api("POST", `/api/secretary/turn/${encodeURIComponent(inf.secretaryTurnId)}/cancel`, {});
      } else {
        await api("POST", `/api/command/${encodeURIComponent(inf.commandId)}/stop`, {});
      }
      setStatus("已发出停止请求，正在中断底层 API / CLI / GUI 调用…");
    } catch (err) {
      inf.stopping = false;
      renderBusyUi();
      setStatus(`停止失败：${err.message}`);
    }
  }

  async function recallSentMessage(m) {
    if (!m || m.role !== "user") return;
    const inf = state.inflight;
    const isCurrent = Boolean(inf && m.commandId && inf.commandId === m.commandId);
    const ok = window.confirm(
      isCurrent
        ? "撤回将立即停止当前请求，并删除这条消息及其同回合输出。继续？"
        : "撤回会删除这条消息，以及它后面属于同一回合的 AI 回复。继续？"
    );
    if (!ok) return;
    try {
      if (isCurrent) {
        await stopActiveRun();
        await Promise.race([inf.done, new Promise((resolve) => setTimeout(resolve, 4000))]);
      }
      const res = await api("DELETE", `/api/messages/${encodeURIComponent(m.id)}`);
      const removed = new Set(res.removedIds || [m.id]);
      state.messages = state.messages.filter((x) => !removed.has(x.id));
      renderChatLog();
      if (!cmdInput.value.trim() && m.text) cmdInput.value = m.text;
      setStatus(`已撤回消息（同回合共移除 ${removed.size} 条记录）。`);
    } catch (err) {
      setStatus(`撤回失败：${err.message}`);
    }
  }

  btnStopRun?.addEventListener("click", () => { stopActiveRun(); });
  btnQueueClear?.addEventListener("click", () => { clearQueuedMessages(); });

  async function dispatchMessage(msg, {
    delegationRequested = false, commandId = "", projectId = state.currentProjectId, selectedTaskId = state.selectedTaskId,
    mode = cmdMode.value, guiAutoSend = guiSendMode.value !== "paste",
  } = {}) {
    const pendingId = `pend_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    const explicitAt = msg.match(/^@([^\s,，:：]+)/)?.[1] || "";
    const isAssistantReady = Boolean(
      state.secretaryConfig?.externalApiEnabled
        ? state.secretaryConfig?.hasApiKey
        : state.secretaryConfig?.local?.installed
    );
    const secretaryWillHandle = /^智能助手$|^助手$|^秘书$|^secretary$|^管家$/i.test(explicitAt) ||
      (!explicitAt && state.secretaryConfig?.enabled && isAssistantReady);
    const atTarget = secretaryWillHandle ? "智能助手" : (explicitAt || "默认总规划 AI");
    const cid = commandId || newCommandId();
    let resolveDone = () => {};
    const done = new Promise((resolve) => { resolveDone = resolve; });

    state.pendingChats.push({
      projectId,
      id: pendingId,
      commandId: cid,
      label: `等待 ${secretaryWillHandle ? "智能助手" : `@${atTarget}`} 响应…`,
    });
    state.inflight = {
      commandId: cid,
      secretaryTurnId: null,
      label: secretaryWillHandle ? "智能助手" : `@${atTarget}`,
      text: msg,
      startedAt: Date.now(),
      stopping: false,
      done,
    };
    renderChatLog();
    renderBusyUi();
    renderQueue();
    setStatus(`已发送给 ${secretaryWillHandle ? "智能助手" : `@${atTarget}`}，正在等待真实响应…`);

    try {
      const resp = await fetch("/api/command/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: projectId || null,
          message: msg,
          commandId: cid,
          mode: mode || "discuss",
          guiAutoSend,
          selectedTaskId: selectedTaskId || null,
          delegationRequested: Boolean(delegationRequested),
          liveUiContext: {
            activeLeftTab: state.leftTab,
            activeRightTab: "inbox",
            previewFile: getPreviewPath(),
            approvalPolicy: state.approvalPolicy,
          },
        }),
      });
      const res = await resp.json();
      state.pendingChats = state.pendingChats.filter((p) => p.id !== pendingId);
      if (projectId !== state.currentProjectId) return;
      if (res.userMessage) upsertChatMessage(res.userMessage);
      if (res.replyMessage) upsertChatMessage(res.replyMessage);
      renderChatLog();

      if (res.stopped) {
        setStatus("已停止当前请求；已收到的部分输出与 Worktree 半成品均已保留。");
      } else if (res.turnId) {
        if (res.digest) {
          await Promise.all([refreshProjectData(), refreshInteractions()]);
          setStatus(`智能助手实证汇报（${res.digest.verdictLabel}）：${res.digest.summary}`);
        } else if (res.status === "awaiting_confirm") {
          setStatus("智能助手已生成调度建议卡，确认后将立即派发执行。");
        } else {
          setStatus("智能助手已回复。");
        }
      } else if (res.projectTree?.applied) {
        state.panels.sidebar = true;
        state.leftTab = "tasks";
        applyPanels();
        await refreshProjectData();
        setStatus(`已根据 @${res.parsed?.memberName || atTarget} 输出同步 ${res.projectTree.taskCount} 个工程进度树节点（含 ${res.projectTree.htmlRelPath}）。`);
      } else if (res.taskDelivery) {
        await Promise.all([refreshProjectData(), refreshInteractions()]);
        if (res.taskDelivery.completed) {
          setStatus(`⚡ 直接信任模式：@${res.parsed?.memberName || atTarget} 成果已自动通过，工程树已标为 ✅ 完成。`);
        } else {
          state.panels.inspector = true;
          applyPanels();
          setStatus(`🛡 已在右侧「审批中心」生成成果审批单，审批通过后工程树将标为 ✅ 完成。`);
        }
      } else if (res.actionResult?.createdTask) {
        setStatus(`已创建草稿任务：${res.actionResult.createdTask.title}`);
        await refreshProjectData();
      } else if (res.suppressed || res.pendingCompletion) {
        setStatus(`@${res.parsed?.memberName || atTarget} 任务仍在后台执行中，已过滤无意义中间内容，任务结束后将自动回传。`);
      } else if (res.chat?.ok) {
        const preview = String(res.chat.reply || "").replace(/\s+/g, " ").slice(0, 90);
        setStatus(`@${res.parsed?.memberName || atTarget} 已回复（${res.chat.latencyMs ? `${res.chat.latencyMs}ms` : "实时"}）：${preview}`);
      } else {
        setStatus(`@${res.parsed?.memberName || atTarget} 未返回有效结果：${res.chat?.error || res.error || `HTTP ${resp.status}`}`);
      }
    } catch (err) {
      state.pendingChats = state.pendingChats.filter((p) => p.id !== pendingId);
      renderChatLog();
      setStatus(`命令执行失败：${err.message}`);
    } finally {
      resolveDone();
      state.inflight = null;
      renderBusyUi();
      const next = state.queue.shift();
      if (next) {
        renderQueue();
        setTimeout(() => {
          dispatchMessage(next.text, next);
        }, 0);
      }
    }
  }

  async function sendCmd() {
    const msg = cmdInput.value.trim();
    closeAtSuggest();
    if (!msg) return;

    const inspMatch = inspirationTriggerFn
      ? inspirationTriggerFn(msg)
      : (/^(?:\/?灵感|@灵感|记录灵感|灵感记录)(?:$|[\s,，:：])/i.test(msg)
          ? { matched: true, seedText: msg.replace(/^(?:\/?灵感|@灵感|记录灵感|灵感记录)[\s,，:：]*/i, "").trim() }
          : { matched: false, seedText: "" });
    if (inspMatch?.matched) {
      cmdInput.value = "";
      await inspirationReady;
      inspirationController?.open({ seedText: inspMatch.seedText });
      setStatus(inspMatch.seedText ? "已弹出灵感记录界面并带入你的想法。" : "已弹出灵感记录界面。");
      return;
    }

    const isDelegated = Boolean(state.delegateOnce || state.delegateSticky);
    if (state.delegateOnce && !state.delegateSticky) {
      state.delegateOnce = false;
      syncDelegateBtnUi();
    }

    cmdInput.value = "";
    setChatCollapsed(false);
    if (state.inflight) {
      enqueueMessage(msg, { delegationRequested: isDelegated });
      setStatus(`当前请求仍在执行，已加入排队（第 ${state.queue.length} 位）；点「停止」可中断当前请求。`);
      return;
    }
    await dispatchMessage(msg, { delegationRequested: isDelegated });
  }
  // 防误发确认交互：默认 ⌘+Enter / Ctrl+Enter 发送（Enter 正常换行），并严格拦截中文输入法组合态与 220ms 缓冲窗
  const btnSendKeyMode = document.getElementById("btn-send-key-mode");
  const btnSend = document.getElementById("cmd-send");
  let sendKeyMode = "mod_enter"; // "mod_enter" | "enter"
  try {
    const savedMode = localStorage.getItem("ps-send-key-mode");
    if (savedMode === "enter" || savedMode === "mod_enter") sendKeyMode = savedMode;
  } catch {}

  function syncSendKeyUi() {
    const isMod = sendKeyMode === "mod_enter";
    if (btnSendKeyMode) {
      btnSendKeyMode.textContent = isMod ? "⌘↵ 发送" : "↵ 直接发送";
      btnSendKeyMode.classList.toggle("btn-primary", isMod);
    }
    const settingsSendSel = document.getElementById("settings-send-key-mode");
    if (settingsSendSel) settingsSendSel.value = sendKeyMode;
    renderBusyUi();
    cmdInput.placeholder = isMod
      ? "输入 @ 呼出智能体（↓/↑ 切换 · Tab 选中）· ⌘+Enter 确认发送 · Enter 换行防误发…"
      : "输入 @ 呼出智能体（↓/↑ 切换 · Tab 选中）· Enter 发送 · Shift+Enter 换行…";
  }
  syncSendKeyUi();

  function setSendKeyMode(nextMode) {
    sendKeyMode = nextMode === "enter" ? "enter" : "mod_enter";
    try { localStorage.setItem("ps-send-key-mode", sendKeyMode); } catch {}
    syncSendKeyUi();
    setStatus(sendKeyMode === "mod_enter" ? "已切换为 ⌘+Enter 确认发送（Enter 仅换行，彻底防误发）。" : "已切换为 Enter 直接发送（已开启中文输入法防误发保护）。");
  }

  btnSendKeyMode?.addEventListener("click", () => {
    setSendKeyMode(sendKeyMode === "mod_enter" ? "enter" : "mod_enter");
  });
  document.getElementById("settings-send-key-mode")?.addEventListener("change", (e) => {
    setSendKeyMode(e.target.value);
  });

  let isImeComposing = false;
  let lastImeEndAt = 0;
  let lastSendAt = 0;

  cmdInput.addEventListener("compositionstart", () => { isImeComposing = true; });
  cmdInput.addEventListener("compositionend", () => {
    isImeComposing = false;
    lastImeEndAt = Date.now();
  });

  async function guardedSendCmd() {
    const now = Date.now();
    if (now - lastSendAt < 350) return;
    if (!cmdInput.value.trim()) return;
    lastSendAt = now;
    await sendCmd();
  }

  btnSend.addEventListener("click", guardedSendCmd);
  cmdInput.addEventListener("keydown", (e) => {
    // 严格保护中文输入法：组合态中或刚结束选词 220ms 内绝不误触发发送或劫持回车
    if (isImeComposing || e.isComposing || e.keyCode === 229) return;
    const justEndedIme = Date.now() - lastImeEndAt < 220;

    const suggestOpen = cmdSuggest.classList.contains("open") && acItems.length > 0;
    if (suggestOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        highlightAtItem(acActiveIdx + 1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        highlightAtItem(acActiveIdx - 1);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        if (e.shiftKey) {
          highlightAtItem(acActiveIdx - 1);
        } else {
          applyAtSelection(acActiveIdx);
        }
        return;
      }
      if (e.key === "Enter" && !justEndedIme) {
        e.preventDefault();
        applyAtSelection(acActiveIdx);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeAtSuggest();
        return;
      }
    }

    if (e.key === "Enter") {
      if (justEndedIme) return;
      const isModPress = e.metaKey || e.ctrlKey;
      if (sendKeyMode === "mod_enter") {
        if (isModPress) {
          e.preventDefault();
          guardedSendCmd();
        }
        // 未按 ⌘/Ctrl 时让 textarea 自然换行，绝不误发
        return;
      }
      if (!e.shiftKey) {
        e.preventDefault();
        guardedSendCmd();
      }
    }
  });

  // Live SSE
  function connectSse() {
    const badge = document.getElementById("sse-badge");
    const es = new EventSource("/stream");
    let connected = false;
    es.addEventListener("hello", (ev) => {
      if (connected) {
        refreshInteractions();
        scheduleTaskRefresh();
      }
      connected = true;
      badge.textContent = "SSE 实时已连通";
      badge.classList.add("live");
      try {
        const d = JSON.parse(ev.data);
        if (d.approvalPolicy) {
          state.approvalPolicy = d.approvalPolicy;
          renderApprovalPolicy();
        }
        if (d.secretaryConfig) {
          state.secretaryConfig = d.secretaryConfig;
          renderSecretaryBar();
        }
        if (typeof d.pendingInspirationCount === "number") {
          inspirationController?.updateReminderBadge(d.pendingInspirationCount);
        }
      } catch {}
    });
    es.addEventListener("secretary.config", (ev) => {
      try {
        state.secretaryConfig = JSON.parse(ev.data);
        renderSecretaryBar();
        if (settingsModal?.classList.contains("open") && activeSettingsTab === "secretary") {
          applySecretaryConfigToForm(state.secretaryConfig);
        }
      } catch {}
    });
    es.addEventListener("secretary.local.metrics", (ev) => {
      try { localMonitor?.receive(JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener("secretary.turn_started", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        state.activeSecretaryTurnId = d.turnId || null;
        if (state.inflight && d.turnId) state.inflight.secretaryTurnId = d.turnId;
        state.secretaryBusyText = `智能助手 (${d.model || ""}) 正在理解意图与规划调度…`;
        renderSecretaryBar();
      } catch {}
    });
    es.addEventListener("secretary.step_status", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.status === "running") {
          state.activeSecretaryTurnId = d.turnId || state.activeSecretaryTurnId;
          state.secretaryBusyText = `智能助手编排中：正在调用 @${d.member} (${d.mode === "write" ? "隔离 Worktree 写入" : "只读快答"})…`;
          renderSecretaryBar();
        }
      } catch {}
    });
    es.addEventListener("secretary.ui_action", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d?.action) executeSecretaryUiAction(d.action);
      } catch {}
    });
    es.addEventListener("secretary.turn_finished", () => {
      state.activeSecretaryTurnId = null;
      state.secretaryBusyText = "";
      if (state.inflight) state.inflight.secretaryTurnId = null;
      renderSecretaryBar();
    });
    es.addEventListener("secretary.stop_loss_triggered", () => {
      state.activeSecretaryTurnId = null;
      state.secretaryBusyText = "";
      if (state.inflight) state.inflight.secretaryTurnId = null;
      renderSecretaryBar();
    });
    es.addEventListener("secretary.memory_updated", () => {
      secMemoryController?.handleRemoteUpdate();
    });
    es.addEventListener("inspiration.updated", (ev) => {
      try { inspirationController?.handleRemoteUpdate(JSON.parse(ev.data)); } catch { inspirationController?.refresh(); }
    });
    es.addEventListener("ledger.recorded", (ev) => {
      try { ledgerController?.handleRecordedEvent(JSON.parse(ev.data)); } catch { ledgerController?.handleRecordedEvent(); }
    });
    es.addEventListener("ledger.cleared", () => {
      ledgerController?.handleClearedEvent();
    });
    es.addEventListener("ledger.config.updated", () => {
      ledgerController?.handleConfigUpdatedEvent();
      if (settingsModal?.classList.contains("open") && activeSettingsTab === "ledger") {
        ledgerPricingController?.load();
      }
    });
    es.addEventListener("ui.layout", (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data?.appearance) {
          appearanceController?.applyRemote(data.appearance);
          appearanceSettings?.refresh();
        }
      } catch {}
    });
    es.addEventListener("approval.policy", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.approvalPolicy) {
          state.approvalPolicy = d.approvalPolicy;
          renderApprovalPolicy();
        }
      } catch {}
      refreshInteractions();
      refreshProjectData();
    });
    es.addEventListener("interaction.created", (ev) => {
      const req = JSON.parse(ev.data);
      if (req.projectId && req.projectId !== state.currentProjectId) return;
      state.panels.inspector = true;
      applyPanels();
      refreshInteractions();
    });
    es.addEventListener("interaction.resolved", () => refreshInteractions());
    es.addEventListener("interaction.expired", () => refreshInteractions());
    es.addEventListener("member.changed", () => refreshMembers());
    es.addEventListener("member.handshake", () => refreshMembers());
    // 同步派工会连续产生绑定、状态、工作区与助手事件，一轮只读取一次快照。
    let taskRefreshTimer;
    function scheduleTaskRefresh() {
      if (taskRefreshTimer) return;
      taskRefreshTimer = setTimeout(() => {
        taskRefreshTimer = null;
        refreshProjectData();
      }, 32);
    }
    es.addEventListener("secretary.task_status", (ev) => {
      const event = JSON.parse(ev.data);
      if (event.projectId === state.currentProjectId) scheduleTaskRefresh();
    });
    es.addEventListener("task.updated", scheduleTaskRefresh);
    es.addEventListener("task.assigned", scheduleTaskRefresh);
    es.addEventListener("task.dispatched", scheduleTaskRefresh);
    es.addEventListener("task.stopped", scheduleTaskRefresh);
    es.addEventListener("task.withdrawn", scheduleTaskRefresh);
    es.addEventListener("task.domino_unlocked", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d?.unlockedTasks?.length && (!d.projectId || d.projectId === state.currentProjectId)) {
          dominoGlow?.trigger(d);
        }
      } catch {}
    });
    es.addEventListener("task.merged", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d?.taskId && (!d.projectId || d.projectId === state.currentProjectId)) {
          flowLines?.triggerLoopPulse(d.taskId, "merge_complete", { durationMs: 950 });
          workerBoard?.triggerCardExit(d.taskId, { durationMs: 440 });
        }
      } catch {}
      scheduleTaskRefresh();
    });
    es.addEventListener("task.rejected_rework", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d?.taskId && (!d.projectId || d.projectId === state.currentProjectId)) {
          flowLines?.triggerLoopPulse(d.taskId, "rework_return", { durationMs: 1200 });
          workerBoard?.highlightReworkCard(d.taskId, d.rework || null, { durationMs: 2600 });
          reviewPanel?.handleSseEvent("task.rejected_rework", d);
        }
      } catch {}
      scheduleTaskRefresh();
    });
    es.addEventListener("task.verify_commands", (ev) => {
      try { reviewPanel?.handleSseEvent("task.verify_commands", JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener("task.review_brief", (ev) => {
      try { reviewPanel?.handleSseEvent("task.review_brief", JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener("workspace.telemetry", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (!d?.projectId || d.projectId === state.currentProjectId) {
          state.telemetry = d;
          commandDock?.sync();
          workerBoard?.render();
          flowLines?.scheduleRender();
          if (state.approvalFocusTaskId) {
            renderInbox();
            reviewPanel?.handleSseEvent("workspace.telemetry", d);
          }
        }
      } catch {}
    });
    es.addEventListener("project.tree_refreshed", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (!d.projectId || d.projectId === state.currentProjectId) {
          refreshProjectData();
          setStatus(`检测到任务树 HTML 更新（${d.htmlRelPath || d.htmlPath || "project-tree.html"}），已自动刷新 ${d.taskCount ?? ""} 个节点。`);
        }
      } catch {
        refreshProjectData();
      }
    });
    es.addEventListener("chat.message", (ev) => {
      try { upsertChatMessage(JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener("chat.cleared", () => { state.messages = []; renderChatLog(); });
    es.onerror = () => { badge.textContent = "SSE 重连中…"; badge.classList.remove("live"); };
  }

  applyPanels();
  await Promise.all([
    workbenchReady, localMonitorReady, dominoGlowReady, commandDockReady,
    refreshProjects(), refreshMembers(), refreshInteractions(), refreshGuiBridgeStatus(), refreshSecretaryConfig(),
    ledgerReady.then(() => ledgerController?.refreshBadge()),
    secMemoryReady.then(() => secMemoryController?.refreshBadge()),
    inspirationReady.then(() => inspirationController?.refresh()),
  ]);
  connectSse();
})().catch((err) => {
  const status = document.getElementById("status-line");
  status.textContent = "控制台初始化失败，请刷新页面。";
  status.classList.add("active");
  console.error(err);
});
