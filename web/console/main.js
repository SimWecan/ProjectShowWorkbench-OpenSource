(async function () {
"use strict";
const [{ byId, node, button, showDialog, onClick, fmtBytes }, { createFileBrowser }, { createTreeImport }, { createSecretaryCardRenderer, openProjectVscodeDialog }, { createMergeCardController }, { createChatDrawer }, { createInboxPanel }, { createTaskInteractions }, { createMemberAndShortcuts, QUOTA_LBL, quotaTip }] = await Promise.all([
import("/web/console/dom.js"), import("/web/console/file-browser.js"), import("/web/console/tree-import.js"),
import("/web/console/secretary-cards.js"), import("/web/console/merge-card-action.js"), import("/web/console/chat-drawer.js"),
import("/web/console/inbox-panel.js"), import("/web/console/task-interactions.js"), import("/web/console/member-and-shortcuts.js"),
]);
const { createWorkspace, savedProject, publishProject, resolveEffectiveProfile, applyWorkspaceProfileDom } = await import("/web/console/workspace.js");
const [ , { createTaskWindow, shouldRenderChildren, deriveTaskPill, buildChevronElement, createTreeCollapseController }, { createTreeBatchUi }] = await Promise.all([
import("/web/console/subtree-plan.js"), import("/web/console/tree-collapse.js"), import("/web/console/tree-batch-ui.js"),
]);
// Reuse only server-confirmed blocks, scoped to the requesting window.
const trees=new Map();
const workspace = createWorkspace(api, () => refreshTelemetry()), enc = encodeURIComponent, Q = s => document.querySelector(s), QA = s => document.querySelectorAll(s);
const tPost = (id, sub, b) => api("POST", `/api/tasks/${enc(id)}${sub}`, b), mPost = (id, sub, b) => api("POST", `/api/members/${enc(id)}${sub}`, b);
const currentProject = () => state.projects.find(p => p.id === state.currentProjectId);
const DEFAULT_LAYOUT = { panels: { sidebar: true, inspector: true, launcher: true }, minimized: { leftFoot: false, dock: false, composer: false }, sizes: { sidebarW: 272, inspectorW: 312, dockH: 310, composerH: 52 } };
const state = {
projects: [], currentProjectId: "", tasks: [], subtreeBatches: [], progress: null, treeHtml: null,
selectedTaskId: "", approvalFocusTaskId: "", taskStatusFilter: "all", fileNodes: [], openDirs: new Set(),
members: [], interactions: [], approvalPolicy: "require_approval", messages: [], pendingChats: [], queue: [], inflight: null,
panels: { ...DEFAULT_LAYOUT.panels }, minimized: { ...DEFAULT_LAYOUT.minimized }, sizes: { ...DEFAULT_LAYOUT.sizes, composerH: 40 },
leftTab: "tasks", detailTaskId: "", chatOpen: false, telemetry: null, editingMemberId: null, bubbleTaskId: "", bubbleData: null, bubbleLoading: false,
secretaryConfig: null, localSlmStatus: null, localWakeBusy: false, activeSecretaryTurnId: null, secretaryBusyText: "",
delegateOnce: false, delegateSticky: false, ledgerSummary: null, modelAffinity: null,
};
let affinityRequest = 0;
let appearanceController = null, appearanceSettings = null;
let appearancePreview = null;
let ledgerController = null, ledgerPricingController = null, secMemoryController = null, inspirationController = null, inspirationTriggerFn = null, flowLines = null;
let workerBoard = null, commandDock = null, reviewPanel = null, dominoGlow = null, inboxPanel = null, taskInteractions = null, memberShortcuts = null, onboardingTour = null;
const onboardingReady = import("/web/console/onboarding-tour.js").then(({ createOnboardingTour }) => { onboardingTour = createOnboardingTour({
api, getProjectId: () => state.currentProjectId, getProjects: () => state.projects, getMembers: () => state.members,
getTasks: () => state.tasks, getSelectedTaskId: () => state.selectedTaskId, getDetailTaskId: () => state.detailTaskId, getTreeHtml: () => state.treeHtml,
isProfileModalOpen: () => Boolean(byId("profile-onboard-modal")?.classList.contains("open")),
setStatus,
onEnsureTarget(stepId) {
if (stepId === "configure_channels" && !state.panels.launcher) { state.panels.launcher = true; applyPanels(); }
if ((stepId === "seed_tree_import" || stepId === "dispatch_agent") && (!state.panels.sidebar || state.leftTab !== "tasks" || (stepId === "seed_tree_import" && state.minimized.leftFoot))) {
state.panels.sidebar = true; state.leftTab = "tasks"; if (stepId === "seed_tree_import") state.minimized.leftFoot = false; applyPanels();
}
},
onPickProject: (p) => (p ? registerPickedFolder(p) : byId("btn-add-project")?.click()),
onSelectProject: (id) => refreshProjects(id),
onOpenMemberPreset(kind, preset) {
openMemberModal(null);
const fk = byId("f-kind");
if (fk && ["gui", "cli", "api"].includes(kind)) { fk.value = kind; fk.dispatchEvent(new Event("change")); }
if (preset) [["f-name", preset.name], ["f-brand", preset.brand], ["f-launch", preset.launchTarget], ["f-cli", preset.cliCommand]].forEach(([id, v]) => { if (v && byId(id)) byId(id).value = v; });
},
onRunHandshake: async () => { const r = await api("POST", "/api/diagnostics/handshake", {}); await refreshMembers(); return r; },
onCreateSeedTask: async (pl) => { const r = await api("POST", `/api/projects/${enc(state.currentProjectId)}/tasks`, pl); if (r?.task?.id) state.selectedTaskId = r.task.id; await refreshProjectData(); return r; },
onFillChatPrompt: (text) => { state.chatOpen = true; state.minimized.composer = false; applyPanels(); cmdInput.value = text; focusChatInput(); },
onPreviewTreeHtml: () => previewBoundOrPickedHtml(),
onImportTreeHtml: () => openSystemHtmlPicker("import"),
onRefreshTreeHtml: () => refreshBoundTaskTree({ force: true, allowUnbound: true }),
onBindTaskAgent: async (id, memberId) => { const r = await tPost(id, "/assign", { memberId }); await refreshProjectData(); return r; },
onOpenTaskDetails: (id) => { state.panels.sidebar = true; state.leftTab = "tasks"; applyPanels(); showTaskDetails(id, true); },
}); onboardingTour?.bindSettings(closeSettingsModal); return onboardingTour; }).catch(() => null);
const dominoGlowReady = import("/web/console/domino-glow.js").then(({ createDominoGlowController }) => {
dominoGlow = createDominoGlowController({ getTreeContainer: () => byId("task-tree-box"), onUnlocked: (payload) => commandDock?.showDominoUnlocks(payload) });
}).catch(() => null);
const commandDockReady = import("/web/console/command-dock.js").then(({ createCommandDock }) => (commandDock = createCommandDock({
getState: () => state, api,
navigate(action, payload) {
if (action === "ledger") ledgerReady.then(() => ledgerController?.openWindow());
if (action === "inspiration") inspirationReady.then(() => { inspirationController?.open({ seedText: payload?.seedText || "" }); setStatus(payload?.seedText ? "已弹出灵感记录并带入想法。" : "已弹出灵感记录。"); });
if (action === "workspace_changes" && payload?.projectId === state.currentProjectId) reviewPanel?.openProjectChanges(payload.projectId);
if (action === "code_stats" && payload?.projectId === state.currentProjectId) codeStatsModal?.open(payload.projectId);
if (action === "tree" || action === "approvals") executeSecretaryUiAction({ type: "ui.focus_panel", panel: action === "tree" ? "tasks" : "inbox" });
if (action === "select_task" && payload?.taskId) { state.panels.sidebar = true; state.leftTab = "tasks"; applyPanels(); showTaskDetails(payload.taskId, true); }
},
async applied(r, label) {
state.selectedTaskId = r.taskId; if (r.action === "assign") state.detailTaskId = r.taskId;
state.panels.sidebar = true; state.leftTab = "tasks"; applyPanels(); await refreshProjectData(); setStatus(label);
const card = Q(`[data-worker-task-id="${CSS.escape(r.taskId)}"]`);
if (card && ["dispatch", "assign"].includes(r.action)) { card.scrollIntoView({ block: "nearest" }); card.classList.add("just-dispatched"); }
flowLines?.scheduleRender();
},
}))).catch(() => null);
let localMonitor = null;
const localMonitorReady = import("/web/console/local-monitor.js").then(({ createLocalMonitor }) => { localMonitor = createLocalMonitor({ refresh: () => refreshLocalSlmStatus(), onLayout: () => flowLines?.scheduleRender() }); localMonitor.configure(state.secretaryConfig, state.localSlmStatus); }).catch(() => null);
try {
const s = JSON.parse(localStorage.getItem("ps-console-shell-v3") || localStorage.getItem("ps-console-shell-v2") || "null");
if (s && typeof s === "object") {
["panels", "minimized", "sizes"].forEach(k => s[k] && Object.assign(state[k], s[k]));
if (s.leftTab === "files" || s.leftTab === "tasks") state.leftTab = s.leftTab;
state.chatOpen = s.chatOpen ?? (s.stageView === "chat"); if (state.sizes.dockH < 260) state.sizes.dockH = 310;
}
} catch {}
const statusLine = byId("status-line"), setStatus = (msg) => { statusLine.textContent = msg; statusLine.classList.toggle("active", Boolean(msg)); };
const mergeCardController = createMergeCardController({ api, onStatus: setStatus, onMerged: ({ taskId, result }) => handleTaskMergeSuccess({ taskId, mode: "merge", result }), onError: () => renderInbox() });
const collapseController = createTreeCollapseController({ storage: localStorage, getProjectId: () => state.currentProjectId, getTasks: () => state.tasks, onChange: () => renderTasksAndBoard(), onSyncRemote: (pid, list) => api("POST", "/api/ui/layout", { treeCollapsedByProject: { [pid]: list } }).catch(() => {}) });
const treeBatchUi = createTreeBatchUi({ api, node, button, setStatus, getState: () => state, refreshProjectData, openNodeDetails: (id) => showTaskDetails(id) });
api("GET", "/api/ui/layout").then(r => collapseController.hydrateFromServer(r?.layout?.treeCollapsedByProject)).catch(() => {});

  const appearanceReady = Promise.all([
    import("/web/appearance-controller.js"),
    import("/web/console/appearance-settings.js"),
    import("/web/console/appearance-preview.js"),
  ]).then(async ([controllerModule, settingsModule, previewModule]) => {
    appearancePreview = previewModule.createAppearancePreview({
      root: byId("appearance-preview-root"),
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

  function ledgerApi(u, o = {}) { let b = o.body; if (typeof b === "string") try { b = JSON.parse(b); } catch {} return api(o.method || "GET", u, b); }
const getProjectContext = () => ({ projectId: state.currentProjectId || null, projectName: currentProject()?.name || "" });
const ledgerReady = import("/web/console/ledger.js").then(m => {
ledgerController = m.createLedgerController({ api: ledgerApi, getProjects: () => state.projects, getCurrentProjectId: () => state.currentProjectId, setStatus, openPricing: () => openSettingsModal("ledger") });
ledgerPricingController = m.createLedgerPricingController({ api: ledgerApi, setStatus, onSaved: () => { ledgerController?.refreshBadge(); ledgerController?.refresh(); } });
ledgerPricingController.load(); return ledgerController;
}).catch(() => null);
const secMemoryReady = import("/web/console/secretary-memory.js").then(m => (secMemoryController = m.createSecretaryMemoryDrawer({ api: scopedApi, getProjectContext, onStatus: setStatus, onConfigRefresh: refreshSecretaryConfig }))).catch(() => null);
let terminal;
onClick(byId("btn-terminal"), async () => { if (!currentProject()) return setStatus("请先选择工程"); try { terminal ??= (await import("/web/console/terminal-drawer.js")).createTerminalDrawer({ api, state, currentProject }); terminal.toggle(); } catch (e) { setStatus(e.message); } });
onClick(byId("btn-project-vscode"), () => { const p = currentProject(); if (!p) return setStatus("请先选择工程"); openProjectVscodeDialog({ project: p, api, setStatus, showDialog }); });
let sseOnJson, crazyWarRoom;
const inspirationReady = import("/web/console/inspirations.js").then(m => {
inspirationTriggerFn = m.isInspirationTriggerText;
return (inspirationController = m.createInspirationController({ api, getProjectContext, getMembers: () => state.members, onStatus: setStatus, onTreeUpdated: async () => { state.panels.sidebar = true; state.leftTab = "tasks"; applyPanels(); await refreshProjectData(); } }));
}).catch(() => null);
function applyTelemetry(d, streamed, seq) {
if (!workspace.accept(d, currentProject(), streamed, seq)) return;
state.telemetry = d; commandDock?.sync(); workerBoard?.render(); flowLines?.scheduleRender();
if (state.approvalFocusTaskId) { renderInbox(); if (streamed) reviewPanel?.handleSseEvent("workspace.telemetry", d); }
}
async function refreshTelemetry(sel = false) {
const pid = state.currentProjectId; if (!pid) return;
const seq = workspace.switchSeq;
try {
const base = `/api/projects/${enc(pid)}/telemetry`, r = sel ? await workspace.get(base + "/watch", { switchSeq: seq }) : await workspace.get(base);
if (r && (!sel || (r.switchSeq ?? seq) === seq)) applyTelemetry(r.telemetry, false, seq);
} catch (e) { if (seq !== workspace.switchSeq) return; if (e.statusCode === 409) { workspace.begin(); resetProject(); publishProject(""); picker.value = ""; } setStatus(e.message); }
}
const taskById = id => state.tasks.find(t => t.id === id);
async function focusTaskMemberWindow(taskId) {
const task = taskById(taskId); if (!task) return;
const m = state.members.find(x => x.id === task.assignee || x.name === task.assignee);
if (!m) return setStatus(`任务「${task.title}」未绑定可唤起客户端。`);
try {
const r = await mPost(m.id, "/focus-window", { taskId: task.id, projectId: state.currentProjectId });
if (r.mode === "focus_console") { focusChatInput(); setStatus(`@${m.name} 为直连 API，已切至控制台对话。`); }
else setStatus(r.ok ? `已切至 @${m.name} 窗口。` : `切至 @${m.name} 失败：${r.error || "未知"}`);
} catch (e) { setStatus(`唤起窗口失败：${e.message}`); }
}
async function verifyTaskScopeFromBoard(taskId) {
const task = taskById(taskId); if (!task) return;
try {
const r = await workspace.get(`/api/tasks/${enc(task.id)}/telemetry`, {}); if (!r) return;
applyTelemetry(r.projectTelemetry, false);
const tt = r.taskTelemetry || {}, oos = tt.outOfScopeFiles?.length || 0, ch = tt.changedCount || 0;
setStatus(oos ? `⚠ Scope 越界：「${task.title}」存在 ${oos} 个越界改动（共 ${ch} 项）。` : `Scope 核验通过：「${task.title}」共 ${ch} 项改动均合规。`);
workerBoard?.render(); flowLines?.scheduleRender();
} catch (e) { setStatus(`核验 Scope 失败：${e.message}`); }
  }
  async function openTaskReviewFromBoard(taskId) {
    const task = taskById(taskId); if (!task) return;
    state.selectedTaskId = state.approvalFocusTaskId = task.id; state.panels.inspector = true;
    applyPanels(); renderTasksAndBoard(); reviewPanel?.setTask(task.id);
    const p = byId("pane-right-inbox"); if (p) p.scrollTop = 0;
    try {
      if (task.status === "running" && !task.supervision?.managed && !task.supervision?.git) {
        await tPost(task.id, "/transition", { nextStatus: "pending_review" }); await refreshProjectData();
        setStatus(`「${task.title}」已送审，请在右栏核验变更。`);
      }
      await refreshInteractions();
    } catch (e) { setStatus(`送审失败 · ${e.message}`); }
  }
  async function stopTaskFromWorkbench(taskId) {
const t = taskById(taskId); if (!t) return;
try { await tPost(t.id, "/stop", { reason: "user_stopped_workbench" }); setStatus(`已停止「${t.title}」，文件已保留。`); await refreshProjectData(); }
catch (e) { setStatus(`停止任务失败：${e.message}`); }
}
async function withdrawTaskFromWorkbench(taskId) {
const t = taskById(taskId); if (!t) return;
try {
await tPost(t.id, "/withdraw", { reason: "user_withdrawn_workbench" });
if (state.detailTaskId === taskId) clearTaskDetails();
if (state.approvalFocusTaskId === taskId) { state.approvalFocusTaskId = ""; reviewPanel?.clear(); }
setStatus(`已撤回「${t.title}」至待派工。`); await refreshProjectData();
} catch (e) { setStatus(`撤回任务失败：${e.message}`); }
}
async function recoverFailedTaskFromWorkbench(taskId) {
const request = workerBoard?.beginTaskRecovery(taskId); if (!request) return;
const fin = o => workerBoard?.finishTaskRecovery(taskId, request.requestId, o);
try { const r = await tPost(taskId, "/recover", { projectId: request.projectId, runId: request.runId }), c = fin(r); if (c) { setStatus(c.message); if (r.recovered || r.monitoring) await refreshProjectData(); } }
catch (e) { const c = fin({ error: e.message }); if (c) setStatus(c.message); }
}
async function stopAllRunningWorkbenchTasks() {
const list = state.tasks.filter(t => ["running", "waiting_user", "disconnected"].includes(t.status)); if (!list.length) return;
const rs = await Promise.allSettled(list.map(t => tPost(t.id, "/stop", { reason: "user_stopped_all" })));
setStatus(`已停止 ${rs.filter(r => r.status === "fulfilled").length}/${list.length} 个任务。`); await refreshProjectData();
}
async function handleTaskMergeSuccess({ taskId, mode = "merge", result } = {}) {
if (!taskId) return;
mergeCardController.clearError(taskId); flowLines?.triggerLoopPulse(taskId, "merge_complete", { durationMs: 950 }); workerBoard?.triggerCardExit(taskId, { durationMs: 440 });
if (state.detailTaskId === taskId) clearTaskDetails();
const t = result?.task?.title || taskById(taskId)?.title || taskId;
setStatus(mode === "merge" ? `「${t}」已合并并标为 ✅ 完成。` : `审批通过，「${t}」已标为 ✅ 完成。`);
if (result?.warning) window.alert(result.warning.message + "\n" + result.warning.stash);
await Promise.all([refreshProjectData(), refreshInteractions()]);
}
async function handleTaskReworkSuccess({ taskId, rework, result } = {}) {
if (!taskId) return;
flowLines?.triggerLoopPulse(taskId, "rework_return", { durationMs: 1200 }); workerBoard?.highlightReworkCard(taskId, rework, { durationMs: 2600 });
setStatus(`已打回「${result?.task?.title || taskById(taskId)?.title || taskId}」第 ${rework?.round || 1} 轮返工。`);
await Promise.all([refreshProjectData(), refreshInteractions()]);
}
let codeStatsModal = null;
const workbenchReady = Promise.all([
import("/web/console/flow-lines.js"), import("/web/console/worker-board.js"), import("/web/console/review-panel.js"), import("/web/console/code-stats.js"),
]).then(([flowMod, boardMod, reviewMod, codeStatsMod]) => {
codeStatsModal = codeStatsMod.createCodeStatsModal(scopedApi, workspace);
const shellEl = byId("app-shell");
flowLines = flowMod.createFlowLineEngine({ shellEl, svgEl: byId("flow-lines-svg"), getTasks: () => state.tasks, getTelemetry: () => state.telemetry, isActive: () => true });
reviewPanel = reviewMod.createReviewPanel({
      containerEl: byId("review-panel-box"), api: scopedApi, workspace, onStatus: setStatus,
      onLayoutChange: () => flowLines?.scheduleRender(),
      onClose: () => { state.approvalFocusTaskId = ""; renderInbox(); },
      onMergeApproved: handleTaskMergeSuccess, onReworkDispatched: handleTaskReworkSuccess,
    });
    workerBoard = boardMod.createWorkerBoard({
      boardEl: byId("worker-board"), viewportEl: byId("worker-board-viewport"), telemetryBarEl: byId("telemetry-bar"), shellEl, getState: () => state,
      onSelectTask: (taskId) => {
        state.selectedTaskId = state.approvalFocusTaskId = taskId; state.panels.inspector = true; applyPanels();
        skipNextInbox = true; renderTasksAndBoard(); renderInbox(); reviewPanel?.setTask(taskId); refreshFiles();
const inboxPane = byId("pane-right-inbox"); if (inboxPane) inboxPane.scrollTop = 0;
},
onHoverTask: (taskId) => flowLines?.setHoveredTask(taskId), onFocusWindow: focusTaskMemberWindow, buildTaskDetails, onToggleDetails: toggleTaskDetails,
onStopTask: stopTaskFromWorkbench, onWithdrawTask: withdrawTaskFromWorkbench, onRecoverTask: recoverFailedTaskFromWorkbench, onStopAllTasks: stopAllRunningWorkbenchTasks,
onVerifyScope: verifyTaskScopeFromBoard, onOpenReview: openTaskReviewFromBoard,
onOpenHistory: (id) => { openTaskReviewFromBoard(id); reviewPanel?.openChanges(id); },
onRefreshTelemetry: workspace.refresh,
onOpenWorkspaceChanges: () => { if (state.currentProjectId) reviewPanel?.openProjectChanges(state.currentProjectId); },
onOpenCodeStats: () => { if (state.currentProjectId) codeStatsModal?.open(state.currentProjectId); },
onPreviewFile: openFilePreview, onLayoutChange: () => flowLines?.scheduleRender(), onCardTransition: () => flowLines?.trackTransition(280), onStatus: setStatus,
});
if (state.tasks.length) renderTasksAndBoard(); else workerBoard.render();
flowLines.scheduleRender();
}).catch(() => null);
async function api(method, url, body, signal) {
const opts={method,signal,headers:{},body:JSON.stringify(body)};
if(body!==undefined)opts.headers["Content-Type"]="application/json";
const tree=signal&&method==="GET"&&url.endsWith("/tasks"), prior=tree&&trees.get(url)||[];
if(tree)opts.headers["X-PS-Tree"]="v1."+prior.map(b=>b[0]).join(".");
const resp = await fetch(url, opts), data = await resp.json();
if (!resp.ok) { const err = new Error(data.error || `HTTP ${resp.status}`); err.statusCode = resp.status; err.details = data; throw err; }
if(tree&&!signal.aborted){
trees.delete(url);
if(data.blocks){
const blocks=data.blocks.map((b,i)=>{
if(b[1])return b;
if(prior[i]?.[0]!==b[0])throw Error("任务快照不匹配");
return prior[i];
});
data.tasks=blocks.flatMap(b=>b[1]);
trees.set(url,blocks);
if(trees.size>2)trees.delete(trees.keys().next().value);
}
}
return data;
}
async function scopedApi(method, url, body) { const signal = workspace.signal, res = await api(method, url, body, method === "GET" ? signal : undefined); signal.throwIfAborted(); return res; }
function applyPanels(persist=true){
const sb=byId("panel-sidebar"),ins=byId("panel-inspector"),dk=byId("panel-dock"),cmd=byId("cmd-input"),tog=(id,c,v)=>byId(id)?.classList.toggle(c,v),P=state.panels,M=state.minimized,Z=state.sizes;
sb?.classList.toggle("collapsed",!P.sidebar);tog("resizer-left","hidden",!P.sidebar);if(sb&&P.sidebar)sb.style.width=`${Z.sidebarW}px`;
ins?.classList.toggle("collapsed",!P.inspector);tog("resizer-right","hidden",!P.inspector);if(ins&&P.inspector)ins.style.width=`${Z.inspectorW}px`;
tog("panel-launcher","collapsed",!P.launcher);tog("panel-left-foot","minimized",!!M.leftFoot);
dk?.classList.toggle("minimized",!!M.dock);tog("resizer-dock","hidden",!!M.dock);if(dk&&!M.dock)dk.style.height=`${Z.dockH}px`;
tog("composer-wrap","minimized",!!M.composer);tog("resizer-composer","hidden",!!M.composer);if(cmd&&!M.composer)cmd.style.height=`${Z.composerH}px`;
QA("[data-panel]").forEach(b=>b.hasAttribute("aria-pressed")&&b.setAttribute("aria-pressed",String(!!P[b.dataset.panel])));
QA("[data-min-block]").forEach(b=>{const k=b.dataset.minBlock,m=!!M[k];b.textContent=k==="composer"?(m?"展开 ▴":"—"):(m?"▸":"▾");});
QA("[data-left-tab]").forEach(b=>b.setAttribute("aria-selected",String(b.dataset.leftTab===state.leftTab)));
tog("pane-left-tasks","hidden",state.leftTab!=="tasks");tog("pane-left-files","hidden",state.leftTab!=="files");
const host=P.inspector?ins:document.body;if(chatLaunch.parentElement!==host)host.append(chatLaunch);
chatWindow.hidden=!state.chatOpen;chatLaunch.setAttribute("aria-expanded",String(state.chatOpen));
Q('[data-min-block="dock"]')?.setAttribute("aria-expanded",String(!M.dock));
if(persist){workerBoard?.render();try{localStorage.setItem("ps-console-shell-v3",JSON.stringify({panels:P,minimized:M,sizes:Z,leftTab:state.leftTab,chatOpen:state.chatOpen}));}catch{}}
flowLines?.scheduleRender();
}
const togglePanel=k=>{if(k in state.panels){state.panels[k]=!state.panels[k];applyPanels();}},toggleMinBlock=k=>{if(k in state.minimized){state.minimized[k]=!state.minimized[k];applyPanels();}};
QA("[data-panel]").forEach(b=>onClick(b,()=>togglePanel(b.dataset.panel)));
QA("[data-min-block]").forEach(b=>onClick(b,e=>{e.stopPropagation();toggleMinBlock(b.dataset.minBlock);}));
QA("[data-min-block-header]").forEach(h=>onClick(h,()=>toggleMinBlock(h.dataset.minBlockHeader)));
onClick(byId("btn-reset-layout"),()=>{["panels","minimized","sizes"].forEach(k=>Object.assign(state[k],DEFAULT_LAYOUT[k]));applyPanels();setStatus("已重置布局。");});
const SPLIT_RESIZERS=[["left","sidebarW",190,540],["right","inspectorW",220,560],["dock","dockH",260,560],["composer","composerH",32,280]].map(([n,k,lo,hi])=>({handleId:"resizer-"+n,axis:k.endsWith("W")?"x":"y",getStart:()=>state.sizes[k],onDelta:(s,d)=>{state.sizes[k]=Math.max(lo,Math.min(hi,Math.round(s+(n==="left"?d:-d))));},onReset:()=>{state.sizes[k]=DEFAULT_LAYOUT.sizes[k];}}));
QA("[data-left-tab]").forEach(b=>onClick(b,()=>{state.leftTab=b.dataset.leftTab;applyPanels();if(state.leftTab==="files"&&filesDirty)refreshFiles(true);}));
onClick(byId("btn-quick-new-task"),()=>{byId("cmd-input").value="@新功能 ";focusChatInput();});
onClick(byId("btn-quick-gen-tree"),()=>{const p=state.members.find(m=>m.name==="DeepSeek-Harness")||state.members[0],pre=p?`@${p.name}`:"@任务树";byId("cmd-input").value=state.treeHtml?.path?`${pre} 请修改任务树 HTML（${state.treeHtml.relPath||state.treeHtml.path}）。`:`${pre} 请生成任务树（HTML 格式）`;focusChatInput();});
function renderTreeHtmlBinding(){
const info=state.treeHtml,b=Boolean(info?.path&&info?.exists!==false),s=b?(info.relPath||info.path.split(/[\\/]/).pop()||info.path):"";
byId("tree-html-binding")?.classList.toggle("unbound",!b);
const l=byId("tree-html-path-label"),g=byId("btn-quick-gen-tree"),imp=byId("btn-import-tree-html"),pre=byId("btn-preview-tree-html");
if(l){l.textContent=b?`📄 ${s}`:"未绑定任务树 HTML（点击导入）";l.title=b?`已绑定：${info.path}`:"点击选择 HTML 绑定";}
if(g){g.textContent=b?"AI 修改任务树":"生成任务树";g.title=b?`修改 ${s}`:"生成 HTML 任务树";}
if(imp)imp.title=b?`重选导入（${s}）`:"选择 HTML 直接导入";if(pre)pre.title=b?`预览 ${s}`:"选择 HTML 预览后导入";
}
async function refreshBoundTaskTree({force=true,silentIfUnchanged=false,allowUnbound=false}={}){
if(!state.currentProjectId){if(!silentIfUnchanged)setStatus("请先选择工程。");return{ok:false,error:"未选择工程"};}
try{
if(!silentIfUnchanged)setStatus("刷新任务树…");
const r=await scopedApi("POST",`/api/projects/${enc(state.currentProjectId)}/tree/refresh`,{mode:"replace",force,allowUnbound});
if(r.tasks)state.tasks=r.tasks;if(r.progress)state.progress=r.progress;if(r.treeHtml!==undefined)state.treeHtml=r.treeHtml;
renderTasksAndBoard();renderTreeHtmlBinding();
if(r.refreshed){await refreshFiles();onboardingTour?.notifyEvent("project.tree_refreshed");setStatus(`已刷新任务树：${r.taskCount} 节点。`);}
else if(!silentIfUnchanged)setStatus(r.unbound?(r.reason||"未绑定任务树 HTML。"):"任务树已是最新。");
return r;
}catch(e){if(!silentIfUnchanged)setStatus(`刷新任务树失败：${e.message}`);return{ok:false,error:e.message};}
}
onClick(byId("tree-html-path-label"), () => {
if (state.treeHtml?.relPath && state.treeHtml?.exists !== false) openFilePreview(state.treeHtml.relPath);
else if (state.treeHtml?.path && state.treeHtml?.exists !== false) previewPickedHtmlFile(state.treeHtml.path);
else openSystemHtmlPicker("import");
});
const TASK_STATUS_LABELS = { done: "已完成", pending_review: "待审批", running: "进行中", waiting_user: "待确认", ready: "就绪", draft: "草稿", blocked: "阻塞", verify_failed: "校验失败", merge_conflict: "合并冲突", failed: "失败", disconnected: "已断连", cancelled: "已取消" };
const TASK_FILTER_LABELS = { all: "全部", running: "进行中", pending_review: "待审批", draft: "草稿", done: "已完成", issue: "异常" };
const needsCommit = t => t.status === "running" && t.supervision?.git?.needsCommit;
  const taskLabel = t => t.guiQueue ? `排队 #${t.guiQueue.position}` : needsCommit(t) ? "待提交" : TASK_STATUS_LABELS[t.status] || t.status;
  function matchesTaskStatusFilter({status:s},key,counts) {
    const k=s==="waiting_user"?"running":s==="ready"?"draft":
      ["blocked","verify_failed","merge_conflict","failed","disconnected","cancelled"].includes(s)?"issue":s;
    if(counts&&Object.hasOwn(counts,k))counts[k]++;
    return key==="all"||k===key;
  }
function renderTaskFilterBar(children){
const bar=byId("task-filter-bar");
if(!bar)return;
const counts={all:0,running:0,pending_review:0,draft:0,done:0,issue:0};
for(const t of state.tasks)if(!children.has(t.id)){counts.all++;matchesTaskStatusFilter(t,"all",counts);}
bar.querySelectorAll("[data-task-filter]").forEach((btn) => {
const k = btn.dataset.taskFilter, badge = btn.querySelector("[data-filter-count]");
btn.setAttribute("aria-pressed", String(k === state.taskStatusFilter));
if (badge && k in counts) badge.textContent = String(counts[k]);
});
}
document.getElementById("task-filter-bar")?.addEventListener("click", (e) => {
const menuBtn = e.target.closest("[data-tree-bulk-menu]");
if (menuBtn) {
e.stopPropagation();
return treeBatchUi.openBulkMenu(menuBtn, (mode) => {
collapseController.bulk(mode);
setStatus(mode === "expand_all" ? "已展开全部子任务分支。" : mode === "collapse_all" ? "已收起全部含子任务的分支。" : "已收起全部叶子完成的顶层阶段。");
});
}
const btn = e.target.closest("[data-task-filter]");
if (!btn) return;
const next = btn.dataset.taskFilter || "all";
state.taskStatusFilter=state.taskStatusFilter===next?"all":next;
renderTasksAndBoard();
});
function createTaskCheckIcon(isDone) {
const icon = byId("task-check-template").content.firstElementChild.cloneNode(true);
if (isDone) icon.classList.add("done"); else icon.querySelector("path").remove();
return icon;
}
(() => {
const strip = byId("panel-launcher"), scroller = byId("launcher-icons");
if (!strip || !scroller) return;
strip.addEventListener("wheel", (e) => {
if (scroller.scrollWidth <= scroller.clientWidth) return;
const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
if (!d) return;
scroller.scrollLeft += d * (e.deltaMode === 1 ? 28 : (e.deltaMode === 2 ? scroller.clientWidth : 1));
e.preventDefault();
}, { passive: false });
})();
const { renderFiles, openFilePreview, getPreviewPath, clearPreview } = createFileBrowser({ state, api: scopedApi, setStatus, applyPanels, focusChatInput, formatBytes: fmtBytes });
const { openSystemHtmlPicker, previewPickedHtmlFile, previewBoundOrPickedHtml, closeTreePreviewModal } = createTreeImport({ state, api: scopedApi, setStatus, applyPanels, createTaskCheckIcon, TASK_STATUS_LABELS, renderTasksAndBoard, renderTreeHtmlBinding, refreshProjectData, registerPickedFolder, formatBytes: fmtBytes });
onClick(byId("btn-import-tree-html"), () => openSystemHtmlPicker("import"));
onClick(byId("btn-preview-tree-html"), () => previewBoundOrPickedHtml());
function renderIcon(box, member) {
box.textContent = "";
if (member.customIcon) { const img = node("img"); img.src = member.customIcon; img.alt = member.name; box.append(img); }
else box.append((byId(`brand-${member.brand}`)?.content || byId("brand-custom").content).cloneNode(true));
}

  function renderModelAffinity() {
    QA(".client-tile[data-member-id], .task-ai-badge[data-member-id]").forEach((badge) => {
      const recommendation = state.modelAffinity?.recommendations?.find((item) => item.memberId === badge.dataset.memberId) || null;
      const isRecommended = Boolean(recommendation?.label.startsWith("推荐"));
      badge.classList.toggle("is-recommended", isRecommended);
      if (badge.matches(".task-ai-badge")) {
        badge.setAttribute("aria-label", `${badge.dataset.memberName || "AI 成员"}${isRecommended ? "，推荐执行者" : ""}`);
      }
    });
  }

  let affinityTimer;
  function clearModelAffinity() {
    clearTimeout(affinityTimer);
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
      const result = await api("GET", `/api/projects/${enc(projectId)}/model-affinity?taskId=${enc(taskId)}`);
      if (request !== affinityRequest || state.currentProjectId !== projectId) return;
      state.modelAffinity = { taskId, projectId, status: "ready", recommendations: result.recommendations || [] };
      clearTimeout(affinityTimer);
      const next = Math.min(...state.modelAffinity.recommendations
        .map(item => Date.parse(item.quotaFeedback?.recoverAt)).filter(Number.isFinite));
      if (Number.isFinite(next)) affinityTimer = setTimeout(() => {
        if (request !== affinityRequest || state.currentProjectId !== projectId) return;
        clearModelAffinity();
        loadModelAffinity(taskId);
      }, Math.min(2_147_483_647, Math.max(100, next - Date.now() + 50)));
    } catch (error) {
      if (request !== affinityRequest || state.currentProjectId !== projectId) return;
      state.modelAffinity = { taskId, projectId, status: "error", recommendations: [], error: error.message };
    }
    if (request === affinityRequest) renderModelAffinity();
  }

  function renderLauncher() {
const lBox = byId("launcher-icons"); lBox.textContent = "";
state.members.filter(m => !m.hiddenCard).forEach(m => {
const tile = node("div", "client-tile"); tile.dataset.memberId = m.id; tile.dataset.memberName = m.name;
tile.title = `拖入任务分配给 ${m.name}；双击跳转（${m.handshake?.detail || "未探测"}）`;
const edit = node("button", "tile-edit", "⚙"); onClick(edit, e => { e.stopPropagation(); openMemberModal(m); });
const icon = node("div", "client-icon"); renderIcon(icon, m);
const info = node("div", "client-info"), hs = node("div"), st = m.handshake?.status || "unverified";
hs.className = `client-hs ${m.handshake?.ok ? "ok" : (st === "unverified" ? "" : "err")}`;
const ss = st === "gui_bridge_ready" ? "GUI 就绪" : (st === "connected" ? "CLI 连通" : st);
hs.textContent = m.handshake?.ok ? `${ss} · ${m.handshake.latencyMs}ms` : ss;
const meta = node("div", "client-meta-row"); meta.append(hs);
if (m.kind !== "mcp") {
const qs = m.quotaStatus || "normal"; tile.classList.toggle("quota-exhausted", qs === "exhausted");
const qb = node("button", `tile-quota qs-${qs}`, QUOTA_LBL[qs] || "额度"); qb.type = "button"; qb.title = quotaTip(m);
onClick(qb, e => { e.stopPropagation(); openQuotaModal(m, "card"); }); meta.append(qb);
}
info.append(node("div","client-name",m.name),meta);tile.append(icon,info,edit);
tile.addEventListener("dblclick",async()=>{try{const r=await mPost(m.id,"/launch",{});if(r.spec?.action==="focus_chat"){byId("cmd-input").value=r.spec.prefill;focusChatInput();setStatus(`已选中 ${r.spec.prefill}`);}else setStatus(`已跳转：${m.name}`);}catch(e){setStatus(`跳转失败：${e.message}`);}});
lBox.append(tile);
});
renderModelAffinity();
}
const updateTree=createTaskWindow(byId("task-tree-box"),()=>{dominoGlow?.reapplyToDom();flowLines?.scheduleRender();});
let skipNextInbox = false;
function renderTasksAndBoard() {
const childrenByParent=new Map(),byTask=new Map();
for(const t of state.tasks)byTask.set(t.id,t);
const tBox = byId("task-tree-box"), focused = document.activeElement?.closest(".task-row")?.dataset.taskId;
if(state.detailTaskId&&(state.selectedTaskId!==state.detailTaskId||!byTask.has(state.detailTaskId)))clearTaskDetails();
byId("progress-summary").textContent = state.progress ? `真实叶进度：${state.progress.doneLeaves}/${state.progress.validLeaves}` : "叶进度：—";
if (!state.tasks.length) {
state.selectedTaskId = state.approvalFocusTaskId = ""; renderTaskFilterBar(childrenByParent); commandDock?.sync();
const emp = node("div", null, "尚无任务节点。输入 @新功能 或点下方按钮创建草稿。");
Object.assign(emp.style, { color: "var(--faint)", fontSize: "12px", padding: "10px 4px" });
updateTree([]);tBox.replaceChildren(emp); workerBoard?.render(); flowLines?.scheduleRender(); return renderInbox();
}
if (!byTask.has(state.selectedTaskId)) state.selectedTaskId = state.tasks[0].id;
commandDock?.sync();
state.tasks.forEach(t => { const k = t.parentId && byTask.has(t.parentId) && t.parentId !== t.id ? t.parentId : "__root__"; (childrenByParent.get(k) || childrenByParent.set(k, []).get(k)).push(t); });
renderTaskFilterBar(childrenByParent);
const activeFilter = state.taskStatusFilter || "all", direct = new Set(), vis = new Set();
if (activeFilter !== "all") state.tasks.forEach(t => {
if (!matchesTaskStatusFilter(t, activeFilter)) return; direct.add(t.id);
for(let c=t;c&&!vis.has(c.id);c=byTask.get(c.parentId))vis.add(c.id);
});
const collapsedSet = collapseController.current(byTask);
const rows=[];
function branch(pk, d) {
for(const t of childrenByParent.get(pk)||[]){
if(activeFilter!=="all"&&!vis.has(t.id))continue;
rows.push({t,d});
if (shouldRenderChildren(t.id, collapsedSet, activeFilter)) branch(t.id, d + 1);
}
}
function buildRow({t,d},old){
const kids = childrenByParent.get(t.id) || [], hk = kids.length > 0, pv = deriveTaskPill(state.tasks, t, taskLabel(t), childrenByParent), done = pv.isComplete === true, col = collapsedSet.has(t.id), isContextOnly = activeFilter !== "all" && !direct.has(t.id);
const bb=treeBatchUi.badgeForRoot(t.id), an=t.assignee&&assigneeDisplayName(t);
const key = bb ? null : JSON.stringify([state.currentProjectId,t.id,t.title,t.status,t.assignee,an,d,kids.length,col,activeFilter,isContextOnly,pv]);
if(key && old?.rowKey===key)return old;
const btn = node("button", `task-row${done ? " is-done" : ""}${isContextOnly ? " is-filter-context" : ""}`);
btn.dataset.taskId = t.id; btn.style.paddingLeft = `${10 + Math.min(d, 4) * 14}px`;
btn.setAttribute("aria-selected", String(t.id === state.selectedTaskId)); btn.setAttribute("aria-expanded", String(state.detailTaskId === t.id)); btn.setAttribute("aria-keyshortcuts", "Enter Alt+Enter");
btn.title = "点击选中 · 拖入工作台 · 右键菜单";
const left = node("span", "task-main");
if (hk) left.append(buildChevronElement(document, { task: t, childCount: kids.length, collapsed: col, bypassedByFilter: activeFilter !== "all" && col, onToggle: () => collapseController.toggle(t.id) }));
else if (d > 0) left.append(node("span", "task-prefix", "└"));
left.append(createTaskCheckIcon(done));
const ts = node("span", "task-title", t.title); ts.title = `${t.title} · ${btn.title}`; left.append(ts);
if (hk && col && activeFilter === "all") {
const st = pv.stats, tx = [`${st.done}/${st.total}`];
if (st.running) tx.push(`${st.running}跑`); if (st.pendingReview) tx.push(`${st.pendingReview}审`);
const sum = node("span", `task-leaf-summary${st.issue ? " has-issue" : ""}`, tx.join("·"));
sum.title = `已收起 ${st.done}/${st.total}（点击展开）`;
sum.addEventListener("click", e => { e.stopPropagation(); e.preventDefault(); collapseController.toggle(t.id); }); left.append(sum);
}
if (t.assignee) { const ch = node("span", "task-assignee", an); ch.title = `执行者：${an}`; left.append(ch); }
if (bb) left.append(bb);
const right = node("span", `st-pill st-${done ? "done" : t.status}${pv.isAiDone ? " is-ai-done" : ""}`, pv.text);
if (pv.aggregate) right.title = `全部 ${pv.stats.done}/${pv.stats.total} 子任务已完成`;
const fh = node("span", "task-flow-handle"); fh.title = "长按或双击拖入中栏";
btn.append(left, right, fh); attachTaskRowGestures(btn, t);
btn.addEventListener("mouseenter", () => flowLines?.setHoveredTask(t.id)); btn.addEventListener("mouseleave", () => flowLines?.setHoveredTask(null));
onClick(btn, () => {
if (taskInteractions?.isClickSuppressed()) return;
if(state.detailTaskId!==t.id)clearTaskDetails();
state.selectedTaskId=t.id;renderDetails();refreshFiles();
});
btn.rowKey=key;
return btn;
}
if (activeFilter !== "all" && !vis.size) {
const e = node("div", "task-filter-empty"); e.append(node("span", null, `「${TASK_FILTER_LABELS[activeFilter] || activeFilter}」下暂无任务。`), button("显示全部任务", () => { state.taskStatusFilter = "all"; renderTasksAndBoard(); })); updateTree([]);tBox.replaceChildren(e);
} else {
branch("__root__", 0);
updateTree(rows,buildRow,state.currentProjectId+":"+activeFilter);
selectTaskRowInPlace(state.selectedTaskId);
}
if (state.approvalFocusTaskId && !byTask.has(state.approvalFocusTaskId)) state.approvalFocusTaskId = "";
if (focused) tBox.querySelector(`[data-task-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
dominoGlow?.reapplyToDom(); workerBoard?.render(); flowLines?.scheduleRender();
if (skipNextInbox) skipNextInbox = false; else renderInbox();
}
function clearTaskDetails() { state.detailTaskId = state.bubbleTaskId = ""; state.bubbleData = null; state.bubbleLoading = false; }
function renderDetails(){
selectTaskRowInPlace(state.selectedTaskId);
commandDock?.sync();workerBoard?.render();flowLines?.scheduleRender();
}
function showTaskDetails(taskId, focus = false) {
if (!taskById(taskId)) return;
closeTaskAiPopover(); if (state.detailTaskId !== taskId) clearTaskDetails();
state.detailTaskId = state.selectedTaskId = taskId; renderDetails(); refreshFiles();
const card = Q(`[data-worker-task-id="${CSS.escape(taskId)}"]`); card?.scrollIntoView({ block: "nearest" });
if (focus) card?.querySelector(".detail-toggle")?.focus({ preventScroll: true });
}
function toggleTaskDetails(taskId) {
if (state.detailTaskId !== taskId) return showTaskDetails(taskId, true);
clearTaskDetails(); renderDetails();
const id = CSS.escape(taskId); (Q(`[data-worker-task-id="${id}"] .detail-toggle`) || Q(`.task-row[data-task-id="${id}"]`))?.focus({ preventScroll: true });
}
function buildTaskDetails(cur) { return taskInteractions?.buildTaskDetails(cur); }
taskInteractions = createTaskInteractions({
state, api, setStatus, renderIcon, treeBatchUi, refreshProjectData, renderTasksAndBoard, renderDetails, openTaskReviewFromBoard,
showTaskDetails, toggleTaskDetails, loadModelAffinity, clearModelAffinity,
getReviewPanel: () => reviewPanel, getFlowLines: () => flowLines, getWorkerBoard: () => workerBoard,
});
const {assigneeDisplayName,attachTaskRowGestures,selectTaskRowInPlace,closeTaskAiPopover}=taskInteractions;
const pipeline = (await import("/web/console/dispatch-pipeline.js")).mountDispatchPipeline({ state, api: scopedApi, taskLabel, showTaskDetails, refreshProjectData });
function renderApprovalPolicy() { inboxPanel?.renderApprovalPolicy(); pipeline.render(); }
function renderInbox() { inboxPanel?.renderInbox(); }
inboxPanel = createInboxPanel({
state, api, scopedApi, setStatus, mergeCardController, workbenchReady, getReviewPanel: () => reviewPanel, getFlowLines: () => flowLines,
needsCommit, taskLabel, assigneeDisplayName, openTaskReviewFromBoard, handleTaskMergeSuccess, refreshInteractions, refreshProjectData,
});
let filesDirty=false;
async function refreshFiles(force=false){
if(!state.currentProjectId){state.fileNodes=[];return renderFiles();}
if (!force && state.leftTab !== "files") { filesDirty = true; return; }
filesDirty=false;
const cur=taskById(state.selectedTaskId),q=cur?.contract?.allowedPaths?.length?`?allowedPaths=${enc(cur.contract.allowedPaths.join(","))}`:"";
const {currentProjectId:pid,selectedTaskId:tid}=state,res=await workspace.get(`/api/projects/${enc(pid)}/files${q}`);
if(!res||state.currentProjectId!==pid||state.selectedTaskId!==tid)return;
state.fileNodes=res.nodes||[];renderFiles();
}
let taskFetch=0,interactionFetch=0,treeTimer,treeAt;
async function refreshProjectData(skipTelemetry=false){
clearTimeout(treeTimer);treeTimer=null;
const seq=++taskFetch,id=state.currentProjectId;if(!id){state.treeHtml=null;return renderTreeHtmlBinding();}
const url=`/api/projects/${enc(id)}`;
const [res,b]=await Promise.all([workspace.get(url+"/tasks"),workspace.get(url+"/subtree-batches").catch(()=>null)]);
if(!res||seq!==taskFetch||id!==state.currentProjectId)return;
treeAt=res.streamId;state.tasks=res.tasks||[];if(b?.batches)state.subtreeBatches=b.batches;
terminal?.sync();pipeline.sync();state.progress=res.progress||null;
if(state.bubbleTaskId&&!taskById(state.bubbleTaskId)){state.bubbleTaskId="";state.bubbleData=null;state.bubbleLoading=false;}
state.treeHtml=res.treeHtml||null;dominoGlow?.syncTaskSnapshot(id,state.tasks);
renderTasksAndBoard();renderTreeHtmlBinding();onboardingTour?.scheduleRefresh();
await Promise.all([refreshFiles(),!skipTelemetry&&refreshTelemetry()]);
}
async function refreshMembers(){
state.members=(await api("GET","/api/members")).members||[];
pipeline.render();renderLauncher();onboardingTour?.scheduleRefresh();if(!state.messages.length)renderChatLog();
workerBoard?.render();flowLines?.scheduleRender();renderSettingsClients();
const target=state.modelAffinity?.taskId||state.selectedTaskId;
if(state.currentProjectId&&target){clearModelAffinity();loadModelAffinity(target);}
}
async function refreshInteractions(){const seq=++interactionFetch,res=await api("GET","/api/interactions");if(seq!==interactionFetch)return;state.interactions=res.pending||[];if(res.approvalPolicy)state.approvalPolicy=res.approvalPolicy;renderInbox();}
function updateWorkspaceLockBadge(){
commandDock?.sync();const p=currentProject(),b=byId("workspace-lock-badge");byId("classic-project").textContent=p?.name||"未选择工程";
if(b){b.textContent=p?`🔒 仅限：${p.name}`:"🔒 未选工程目录";b.title=p?`工作区锁定：${p.rootPath}`:"请先选择本机工程文件夹";}
}
const chatDrafts=new Map(),picker=byId("project-select");
function syncProjectShortName(p){
byId("project-short-name").textContent=p?.name||"请选择工程";
byId("project-picker-wrap").title=picker.title=p?p.name+" — "+p.rootPath:"选择本机工程";
}
function resetProject(){
treeAt=0;
terminal?.reset();chatDrafts.set(state.currentProjectId,cmdInput.value);cmdInput.value="";
closeAtSuggest();taskInteractions?.resetInteractions();clearTaskDetails();codeStatsModal?.close();reviewPanel?.clear();clearPreview();closeTreePreviewModal();
if(secMemoryController?.isOpen())secMemoryController.closeDrawer();
Object.assign(state,{currentProjectId:"",tasks:[],subtreeBatches:[],messages:[],progress:null,telemetry:null,treeHtml:null,selectedTaskId:"",approvalFocusTaskId:"",taskStatusFilter:"all",fileNodes:[]});
pipeline.sync();state.openDirs.clear();unread.hidden=true;unread.textContent="";
syncProjectShortName(null);updateWorkspaceLockBadge();renderTreeHtmlBinding();renderTasksAndBoard();renderFiles();renderChatLog();renderQueue();
}
async function refreshProjects(id=savedProject(),rootPath=""){
const sig=workspace.begin();if(state.currentProjectId)publishProject("");resetProject();setStatus("核实工程目录…");
try{
if(rootPath){const r=await api("POST","/api/projects",{rootPath},sig);if(sig.aborted)return;id=r.project.id;}
const res=await workspace.get("/api/projects");if(sig.aborted||!res)return;state.projects=res.projects;
const ph=new Option("请选择工程","");ph.disabled=true;picker.replaceChildren(ph);
for(const p of state.projects){const o=new Option(`${p.name} (${p.rootPath})`,p.id);if(p.available===false)o.textContent+=" · 目录失效";picker.add(o);}
const p=workspace.select(state.projects,id);if(!p)return setStatus("请登记或选择可用工程");
picker.value=state.currentProjectId=p.id;syncProjectShortName(p);cmdInput.value=chatDrafts.get(p.id)||"";
updateWorkspaceLockBadge();syncWorkspaceProfile();renderChatLog();renderQueue();setStatus(rootPath?"已登记工程："+p.name:"");
secMemoryReady.then(()=>!sig.aborted&&secMemoryController?.refreshBadge()).catch(()=>{});
const tree=refreshProjectData(true);
const watch=Promise.race([tree,new Promise(r=>setTimeout(r,80))]).finally(()=>!sig.aborted&&refreshTelemetry(true));
await Promise.all([tree,watch,refreshMessages(),refreshInteractions()]);
if(sig.aborted)return;
onboardingTour?.notifyEvent("project.changed");
}catch(e){if(!sig.aborted){if(!state.currentProjectId)picker.value="";setStatus(e.message);}}
}
picker.addEventListener("change",()=>refreshProjects(picker.value));
window.addEventListener("focus",()=>{if(state.currentProjectId)publishProject(state.currentProjectId);});
function registerPickedFolder(path){if(path?.trim())return refreshProjects("",path.trim());}
window.__psOnFolderPicked=registerPickedFolder;
async function runGlobalRefresh(){
const btn=byId("btn-handshake-all");if(!btn||btn.disabled)return;btn.disabled=true;btn.classList.add("spinning");setStatus("全局刷新中…");
try{
const[,ok,treeRes]=await Promise.all([api("POST","/api/diagnostics/handshake",{}),refreshGuiBridgeStatus(),state.currentProjectId?refreshBoundTaskTree({force:true,silentIfUnchanged:true,allowUnbound: true}):Promise.resolve(null)]);
await Promise.all([refreshMembers(),refreshProjectData(),refreshInteractions(),refreshSecretaryConfig()]);
const sf=treeRes?.refreshed?` · 任务树刷新 ${treeRes.taskCount} 节点`:(treeRes?.unbound?" · 未绑定任务树 HTML":(treeRes?.ok===false&&treeRes.error?` · 任务树失败：${treeRes.error}`:""));
setStatus(`全局刷新完成（GUI：${ok?"已授权":"待授权"}${sf}）。`);
}catch(e){setStatus(`全局刷新失败：${e.message}`);}finally{btn.disabled=false;btn.classList.remove("spinning");}
}
onClick(byId("btn-handshake-all"), runGlobalRefresh);
const modal = byId("member-modal"), settingsModal = byId("settings-modal");
let activeSettingsTab = "appearance", settingsReturnFocus = null;
const DEFAULT_SHORTCUTS = [...byId("settings-shortcuts-list").children].map(row => ({ id: row.dataset.shortcut, combo: row.dataset.shortcut === "openInspiration" ? "Mod+Shift+I" : row.dataset.combo, button: row.querySelector("button") }));
function openMemberModal(existing) { memberShortcuts?.openMemberModal(existing); }
function closeMemberModal() { memberShortcuts?.closeMemberModal(); }
function openQuotaModal(m, src = "card") { memberShortcuts?.openQuotaModal(m, src); }
const renderSettingsClients = () => memberShortcuts?.renderSettingsClients(), renderSettingsShortcuts = () => memberShortcuts?.renderSettingsShortcuts();
const syncHotkey = config => memberShortcuts?.syncHotkey(config), getProviderMeta = k => memberShortcuts?.getProviderMeta(k);
memberShortcuts = createMemberAndShortcuts({
state, api, setStatus, renderIcon, refreshMembers, modal, settingsModal, DEFAULT_SHORTCUTS,
getActiveSettingsTab: () => activeSettingsTab, openSettingsModal, closeSettingsModal, runGlobalRefresh, applyPanels, focusChatInput, togglePanel,
inspirationReady, getInspirationController: () => inspirationController,
});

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

function renderLocalSlmSection(cfg=state.secretaryConfig,ls=state.localSlmStatus){
const loc=!cfg?.externalApiEnabled;["sec-local-section","sec-local-save-row"].forEach(id=>byId(id)?.classList.toggle("hidden",!loc));byId("sec-external-section")?.classList.toggle("hidden",loc);
if(!loc)return;
const meta=ls||cfg?.local||{},pill=byId("sec-local-status-pill"),msgEl=byId("sec-local-msg"),sec=meta.idleSeconds??1800,span=sec>=60&&sec%60===0?`${sec/60} 分钟`:`${sec} 秒`;
[["sec-local-model",`${meta.model||cfg?.model||"projectshow-qwen3"} (Qwen3-1.7B Q4_K_M)`],["sec-local-ctx",`${meta.context||4096} ctx · 上限 ${meta.inputLimit||2500} tok`],["sec-local-idle",`常驻 · 闲置 ${span}休眠（RSS ≤ 2GB）`]].forEach(([id,t])=>{if(byId(id))byId(id).textContent=t;});
const st=ls?.status||(meta.installed?"checking":"not_installed");
if(pill){const[c,l]={ready:["ready","在线就绪"],standby:["ready","低强度待命"],sleeping:["sleeping","深度休眠"],offline:["offline","未启动"],not_installed:["error","未安装"]}[st]||["","检测中…"];pill.className="slm-status-pill "+c;pill.textContent=l;}
if(msgEl&&ls){const lat=typeof ls.latencyMs==="number"?` · ${ls.latencyMs}ms`:"", [c,m]={ready:["status-success",`${meta.model||"projectshow-qwen3"}${lat} · 离线零费用`],standby:["status-success","低强度待命 · q8_0 · RSS ≤ 2GB"],sleeping:["accent","已休眠，发指令即唤醒。"],offline:["status-waiting","已安装，发指令自动拉起。"]}[ls.ok||st==="offline"?st:""]||["status-error",ls.error||"请运行 scripts/install-local-slm.sh 安装本地模型。"];msgEl.style.color=`var(--${c})`;msgEl.textContent=m;}
}
function renderSecretaryBar() {
localMonitor?.configure(state.secretaryConfig,state.localSlmStatus);renderLocalStartControl();commandDock?.sync();
const dot=byId("sec-bar-dot"),txt=byId("sec-bar-text");if(!dot||!txt)return;
const cfg=state.secretaryConfig,busy=Boolean(state.activeSecretaryTurnId),set=(c,m)=>{dot.className=c;txt.textContent=m;};
byId("btn-sec-cancel-turn")?.classList.toggle("hidden",!busy);
if(busy)return set("secretary-dot busy",state.secretaryBusyText||"智能助手调度中…");
if(!cfg?.enabled)return set("secretary-dot off","智能助手：已关闭（@成员 0ms 直控）");
const mode=cfg.defaultDelegationMode==="delegate"?"放权档":"建议档";
if(!cfg.externalApiEnabled){
const ls=state.localSlmStatus,mn=cfg.model||cfg.local?.model||"projectshow-qwen3";
if(!cfg.local?.installed&&!ls?.ok)return set("secretary-dot off","智能助手：本地模型未就绪");
if(ls?.ok&&ls.status==="standby")return set("secretary-dot",`智能助手：待命 · ${mn}（${mode}）`);
if(ls?.ok&&ls.status==="sleeping")return set("secretary-dot",`智能助手 · 休眠 · ${mode} · ${mn}`);
return set(ls&&!ls.ok?"secretary-dot busy":"secretary-dot",`智能助手 · ${ls?(ls.ok?"就绪":"待唤醒"):"检测中"} · ${mode} · ${mn}`);
}
if(!cfg.hasApiKey)return set("secretary-dot busy","智能助手：未填 API Key");
const pm=getProviderMeta(cfg.provider),th=cfg.thinkingLevel&&cfg.thinkingLevel!=="none"?`思考:${cfg.thinkingLevel}`:"极速";
set("secretary-dot",`智能助手：在线 · ${pm.label||cfg.provider} (${cfg.model}) · ${th} · ${mode}`);
}
let remoteFetchedModels=[];
function populateSecModelPresets(pk,cur="",extra=[]){
const sel=byId("sec-model-preset");if(!sel)return;
const ms=[],seen=new Set();
[...(getProviderMeta(pk).models||[]),...(extra||[]),...(cur?[cur]:[])].forEach(e=>{const id=String((typeof e==="object"&&e?e.id:e)||"").trim();if(id&&!seen.has(id)){seen.add(id);ms.push([id,String((typeof e==="object"&&e?e.label:null)||id).trim()]);}});
sel.textContent="";ms.forEach(([id,l])=>sel.append(new Option(l,id)));sel.append(new Option("手填其他模型 ID…","__custom__"));
sel.value=cur&&seen.has(cur)?cur:(ms[0]?.[0]||"__custom__");
}
const setSecretaryMsg=(t,c="var(--muted)")=>{const el=byId("sec-handshake-msg");if(el){el.style.color=c;el.textContent=t;}};
function applySecretaryConfigToForm(cfg){
if(!cfg)return;
const setV=(id,v)=>{const el=byId(id);if(el)el.value=v;};
setV("sec-enabled",String(Boolean(cfg.enabled)));setV("sec-default-mode",cfg.defaultDelegationMode==="delegate"?"delegate":"suggest");
if(byId("sec-direct-bypass"))byId("sec-direct-bypass").checked=cfg.directBypass!==false;
renderLocalSlmSection(cfg,state.localSlmStatus);if(!cfg.externalApiEnabled)return;
[["sec-provider",cfg.provider||"deepseek"],["sec-thinking",cfg.thinkingLevel||"none"],["sec-baseurl",cfg.baseUrl||""],["sec-model",cfg.model||""]].forEach(([id,v])=>setV(id,v));
populateSecModelPresets(cfg.provider||"deepseek",cfg.model||"",remoteFetchedModels);
const keyEl=byId("sec-apikey");if(keyEl){keyEl.value="";keyEl.placeholder=cfg.hasApiKey?`已保存 ${cfg.keyPreview||"***"}`:"填入 API Key";}
const hs=cfg.lastHandshake;
setSecretaryMsg(hs?(hs.ok?`握手通过（${hs.latencyMs??0}ms）`:`握手失败(${hs.status})：${hs.detail||"请检查配置"}`):(cfg.hasApiKey?"密钥已就绪。":"未配置 API Key。"),hs?(hs.ok?"var(--status-success)":"var(--status-error)"):"var(--muted)");
}
const syncLocalRes=r=>{state.localSlmStatus=r;renderLocalSlmSection(state.secretaryConfig,r);renderSecretaryBar();return r;};
async function refreshLocalSlmStatus({silent=true}={}){if(state.secretaryConfig?.externalApiEnabled)return null;try{return syncLocalRes(await api("GET","/api/secretary/local/status"));}catch(e){if(!silent)setStatus(`读取本地模型失败：${e.message}`);return null;}}
let localWakePromise=null;
async function wakeLocalSlm({silent=false}={}){
if(localWakePromise)return localWakePromise;
state.localWakeBusy = true;renderLocalStartControl();
const m=byId("sec-local-msg");if(m){m.style.color="var(--status-waiting)";m.textContent="唤醒本地模型…";}
if(!silent)setStatus("启动内嵌模型…");
return(localWakePromise=(async()=>{try{const r=syncLocalRes(await api("POST", "/api/secretary/local/wake", {}));if(!silent)setStatus(r.ok?`本地模型就绪（${r.latencyMs??0}ms）。`:`唤醒失败：${r.error||"未知"}`);return r;}catch(e){if(m){m.style.color="var(--status-error)";m.textContent=`唤醒失败：${e.message}`;}if(!silent)setStatus(`唤醒失败：${e.message}`);return null;}})().finally(()=>{state.localWakeBusy = false;localWakePromise=null;renderLocalStartControl();}));
}
const syncSecCfg=cfg=>{state.secretaryConfig=cfg;applySecretaryConfigToForm(cfg);renderSecretaryBar();return cfg;};
async function refreshSecretaryConfig(){try{const cfg=syncSecCfg((await api("GET","/api/secretary/config")).config);if(!cfg?.externalApiEnabled)await refreshLocalSlmStatus({silent:true});return cfg;}catch{return null;}}

  function collectSecretaryFormPayload() {
    const base = { enabled: byId("sec-enabled")?.value === "true", defaultDelegationMode: byId("sec-default-mode")?.value || "suggest", directBypass: byId("sec-direct-bypass")?.checked !== false };
    if (!state.secretaryConfig?.externalApiEnabled) return base;
    const rawKey = byId("sec-apikey")?.value.trim() || "";
    const payload = { ...base, provider: byId("sec-provider")?.value || "deepseek", thinkingLevel: byId("sec-thinking")?.value || "none", baseUrl: byId("sec-baseurl")?.value.trim() || "", model: byId("sec-model")?.value.trim() || "" };
    if (rawKey) payload.apiKey = rawKey;
    return payload;
  }

  let secretaryDetectSeq = 0, secretaryDetectTimer = null;
const describeDiscoveryFailure = r => {
const d = (Array.isArray(r?.tried) ? r.tried : []).map(t => `${t.provider}${t.httpStatus ? `(${t.httpStatus})` : ""}${t.error ? `: ${String(t.error).slice(0, 60)}` : ""}`).join("；");
return `${r?.error || "未能识别厂商"}${d ? ` · ${d}` : ""}`;
};
  async function detectSecretaryProvider({ autoTest = true } = {}) {
    const k = byId("sec-apikey")?.value.trim() || "", prov = byId("sec-provider")?.value || "deepseek", bu = byId("sec-baseurl")?.value.trim() || "";
    if (!k && !state.secretaryConfig?.hasApiKey) return setSecretaryMsg("请先粘贴 API Key。", "var(--status-waiting)"), null;
    if (prov === "custom" && !bu) return setSecretaryMsg("自定义接口请先填 Base URL。", "var(--status-waiting)"), null;
    const seq = ++secretaryDetectSeq;
    setSecretaryMsg("正在识别厂商并拉取模型…");
    try {
      const r = await api("POST", "/api/secretary/discover", { ...(k ? { apiKey: k } : {}), ...(prov === "custom" && bu ? { provider: "custom", baseUrl: bu } : {}) });
      if (seq !== secretaryDetectSeq) return null;
      if (!r.ok) return setSecretaryMsg(`识别失败：${describeDiscoveryFailure(r)}`, "var(--status-error)"), null;
      const pe = byId("sec-provider"), ue = byId("sec-baseurl"), me = byId("sec-model");
      if (pe && r.provider) pe.value = r.provider; if (ue && r.baseUrl) ue.value = r.baseUrl;
      const ms = Array.isArray(r.models) ? r.models : [];
      remoteFetchedModels = ms.map(m => (typeof m === "string" ? m : m?.id)).filter(Boolean);
      const cur = me?.value.trim() || "", sel = remoteFetchedModels.includes(cur) ? cur : (r.recommendedModel && remoteFetchedModels.includes(r.recommendedModel) ? r.recommendedModel : (remoteFetchedModels[0] || ""));
      populateSecModelPresets(r.provider || pe?.value || "deepseek", sel, remoteFetchedModels);
      if (me) me.value = sel;
      const lb = getProviderMeta(r.provider)?.label || r.provider;
      setSecretaryMsg(`已识别：${lb} · 可用模型 ${ms.length} 个`, "var(--status-success)");
      setStatus(`已识别智能助手厂商：${lb}（${ms.length} 个模型）。`);
      if (autoTest && sel) await testSecretaryConnection({ silent: true, prefix: `已识别：${lb} · ` });
      return r;
    } catch (e) { if (seq === secretaryDetectSeq) setSecretaryMsg(`识别失败：${e.message}`, "var(--status-error)"); return null; }
  }
  async function testSecretaryConnection({ silent = false, prefix = "" } = {}) {
    const pl = collectSecretaryFormPayload(), mod = pl.model || "";
    if (!mod) return setSecretaryMsg(`${prefix}请先选填模型。`, "var(--status-waiting)"), null;
    if (!pl.apiKey && !state.secretaryConfig?.hasApiKey) return setSecretaryMsg(`${prefix}请先填 API Key。`, "var(--status-waiting)"), null;
    setSecretaryMsg(`${prefix}测试连接：${getProviderMeta(pl.provider)?.label || pl.provider} · ${mod}…`, "var(--status-waiting)");
    try {
      const r = await api("POST", "/api/secretary/test", pl), hs = r.handshake || {};
      setSecretaryMsg(hs.ok ? `${prefix}连接通过（${hs.latencyMs ?? 0}ms · ${r.model || mod}）` : `${prefix}连接未通过：${hs.detail || r.error || "请检查配置"}`, hs.ok ? "var(--status-success)" : "var(--status-error)");
      if (!silent) setStatus(hs.ok ? `连接通过：${r.model || mod}（${hs.latencyMs ?? 0}ms）。` : `连接未通过：${hs.detail || hs.status || "未知"}`);
      return r;
    } catch (e) { setSecretaryMsg(`${prefix}测试失败：${e.message}`, "var(--status-error)"); return null; }
  }
  const scheduleSecretaryKeyDetection = () => { clearTimeout(secretaryDetectTimer); secretaryDetectTimer = setTimeout(() => { secretaryDetectTimer = null; if ((byId("sec-apikey")?.value.trim() || "").length >= 8) detectSecretaryProvider({ autoTest: true }); }, 250); };
  byId("sec-provider")?.addEventListener("change", e => {
    const pk = e.target.value, pm = getProviderMeta(pk), ue = byId("sec-baseurl"), me = byId("sec-model");
    remoteFetchedModels = []; if (ue && pm.baseUrl) ue.value = pm.baseUrl; if (me && pm.defaultModel) me.value = pm.defaultModel;
    populateSecModelPresets(pk, me?.value || pm.defaultModel || "", []);
  });
  document.getElementById("sec-model-preset")?.addEventListener("change", e => {
    if (e.target.value && e.target.value !== "__custom__") { if (byId("sec-model")) byId("sec-model").value = e.target.value; testSecretaryConnection(); }
    else byId("sec-model")?.focus();
  });
  byId("sec-model")?.addEventListener("change", e => { if (e.target.value.trim()) testSecretaryConnection(); });
  const secApiKeyEl = byId("sec-apikey");
  secApiKeyEl?.addEventListener("paste", () => setTimeout(scheduleSecretaryKeyDetection, 0));
  secApiKeyEl?.addEventListener("change", () => { if (secApiKeyEl.value.trim()) scheduleSecretaryKeyDetection(); });
  onClick(byId("btn-sec-detect"), () => detectSecretaryProvider({ autoTest: true }));
  onClick(byId("btn-sec-test"), () => testSecretaryConnection());
  onClick(byId("btn-sec-fetch-models"), async () => {
    const p = byId("sec-provider")?.value || "deepseek", bu = byId("sec-baseurl")?.value.trim() || "", k = byId("sec-apikey")?.value.trim() || undefined;
    try {
      setSecretaryMsg("拉取远端模型…");
      const r = await api("POST", "/api/secretary/models", { provider: p, baseUrl: bu, apiKey: k });
      remoteFetchedModels = (r.models || []).map(m => m.id || m);
      populateSecModelPresets(p, byId("sec-model")?.value.trim() || remoteFetchedModels[0] || "", remoteFetchedModels);
      setSecretaryMsg(`已拉取 ${remoteFetchedModels.length} 个模型。`, "var(--status-success)");
    } catch (e) { setSecretaryMsg(`拉取失败：${e.message}`, "var(--status-error)"); }
  });
  onClick(byId("btn-sec-clear-key"), async () => { try { syncSecCfg((await api("PUT", "/api/secretary/config", { clearApiKey: true, enabled: false })).config); setStatus("已清除 API Key。"); } catch (e) { setStatus(`清除失败：${e.message}`); } });
async function saveSecretaryConfig() {
try { const c = syncSecCfg((await api("PUT", "/api/secretary/config", collectSecretaryFormPayload())).config); setStatus(`配置已保存（${c.externalApiEnabled ? `${c.provider} · ${c.model}` : `本地 ${c.model || "projectshow-qwen3"}`}）。`); }
catch (e) { setStatus(`保存失败：${e.message}`); }
}
onClick(byId("btn-sec-save"), saveSecretaryConfig); onClick(byId("btn-sec-save-local"), saveSecretaryConfig);
onClick(byId("btn-sec-local-refresh"), async () => { const s = await refreshLocalSlmStatus({ silent: false }); if (s) setStatus(`本地模型状态：${s.status}`); });
onClick(byId("btn-sec-local-wake"), () => wakeLocalSlm({ silent: false }));
document.getElementById("btn-sec-local-start")?.addEventListener("click", () => { wakeLocalSlm({ silent: false }); });
onClick(byId("btn-sec-handshake"), async () => {
try {
setSecretaryMsg("握手探测中…", "var(--status-waiting)");
const r = await api("POST", "/api/secretary/handshake", collectSecretaryFormPayload()); syncSecCfg(r.config);
setStatus(r.handshake?.ok ? `握手成功 (${r.handshake.latencyMs ?? 0}ms)` : `握手未通过：${r.handshake?.detail || r.handshake?.status}`);
} catch (e) { setSecretaryMsg(`握手失败：${e.message}`, "var(--status-error)"); setStatus(`握手失败：${e.message}`); }
});
onClick(byId("btn-sec-cancel-turn"), async () => {
const id = state.activeSecretaryTurnId; if (!id) return;
try { await api("POST", `/api/secretary/turn/${enc(id)}/cancel`, {}); state.activeSecretaryTurnId = null; state.secretaryBusyText = ""; renderSecretaryBar(); setStatus("已中断智能助手会话。"); }
catch (e) { setStatus(`中断失败：${e.message}`); }
});
const SETTINGS_TABS=["appearance","secretary","ledger","clients","shortcuts","permissions"];
function switchSettingsTab(tab){
activeSettingsTab=SETTINGS_TABS.includes(tab)?tab:"appearance";memberShortcuts?.clearRecording();
QA("[data-settings-tab]").forEach(b=>{const s=b.dataset.settingsTab===activeSettingsTab;b.setAttribute("aria-selected",String(s));b.tabIndex=s?0:-1;});
SETTINGS_TABS.forEach(k=>byId(`settings-pane-${k}`)?.classList.toggle("hidden",k!==activeSettingsTab));
({appearance:()=>{appearanceSettings?.refresh();onboardingTour?.refreshStatus();},secretary:refreshSecretaryConfig,ledger:()=>ledgerPricingController?.load(),clients:renderSettingsClients,shortcuts:renderSettingsShortcuts,permissions:renderApprovalPolicy})[activeSettingsTab]?.();
}
function openSettingsModal(tab="appearance"){settingsReturnFocus=document.activeElement;switchSettingsTab(tab);settingsModal?.classList.add("open");}
function closeSettingsModal() { appearancePreview?.hide({ restoreFocus: false }); memberShortcuts?.clearRecording(); settingsModal?.classList.remove("open"); settingsReturnFocus?.focus(); settingsReturnFocus = null; }
[["btn-open-settings","appearance"],["btn-workspace-profile","appearance"],["btn-open-sec-settings","secretary"],["btn-open-perm-settings","permissions"]].forEach(([id,tab])=>onClick(byId(id),()=>openSettingsModal(tab)));
onClick(byId("btn-reopen-profile-guide"),()=>{closeSettingsModal();byId("profile-onboard-modal")?.classList.add("open");});
function syncWorkspaceProfile(l){
if(l?.workspaceProfile){state.workspaceProfile=l.workspaceProfile;state.workspaceProfileOnboarded=!!l.workspaceProfileOnboarded;}
const p=currentProject(),g=byId("settings-workspace-profile"),s=byId("settings-project-profile");
applyWorkspaceProfileDom(resolveEffectiveProfile(state.workspaceProfile,p));
if(g)g.value=state.workspaceProfile||"developer";if(s){s.value=p?.workspaceProfile||"inherit";s.disabled=!p;}
if(state.workspaceProfileOnboarded===false)byId("profile-onboard-modal")?.classList.add("open");
}
const setProf=async w=>{
const r=await api("POST","/api/ui/layout",{workspaceProfile:w,workspaceProfileOnboarded:true,projectId:state.currentProjectId||undefined});
byId("profile-onboard-modal")?.classList.remove("open");syncWorkspaceProfile(r.layout);refreshFiles(true);
if(r.onboarding)onboardingReady.then(()=>onboardingTour?.syncFromServer(r.onboarding,{afterProfilePick: true}));
};
QA("[data-pick-profile]").forEach(b=>onClick(b,()=>setProf(b.dataset.pickProfile)));
byId("settings-workspace-profile")?.addEventListener("change",e=>setProf(e.target.value));
byId("settings-project-profile")?.addEventListener("change",async e=>{const p=currentProject();if(!p)return;p.workspaceProfile=(await api("PATCH",`/api/projects/${enc(p.id)}/profile`,{workspaceProfile:e.target.value})).project.workspaceProfile;syncWorkspaceProfile();refreshFiles(true);});
["btn-open-sec-memory","btn-sec-open-memory"].forEach(id=>onClick(byId(id),()=>secMemoryReady.then(()=>secMemoryController?.openDrawer())));
onClick(byId("btn-open-ledger-settings"),()=>ledgerReady.then(()=>ledgerController?.openWindow()));
onClick(byId("btn-ledger-open-window"),()=>{closeSettingsModal();ledgerReady.then(()=>ledgerController?.openWindow());});
onClick(byId("btn-close-settings"),closeSettingsModal);
onClick(settingsModal,e=>e.target===settingsModal&&closeSettingsModal());
const stBtns=[...QA("[data-settings-tab]")];
stBtns.forEach(b=>{onClick(b,()=>switchSettingsTab(b.dataset.settingsTab));b.addEventListener("keydown",ev=>{const i=stBtns.indexOf(b),n=stBtns.length,nx=["ArrowDown","ArrowRight"].includes(ev.key)?(i+1)%n:(["ArrowUp","ArrowLeft"].includes(ev.key)?(i-1+n)%n:(ev.key==="Home"?0:(ev.key==="End"?n-1:null)));if(nx===null)return;ev.preventDefault();stBtns[nx].focus();switchSettingsTab(stBtns[nx].dataset.settingsTab);});});
onClick(byId("btn-settings-add-member"),()=>openMemberModal(null));
const onGuiPermClick=async()=>{if (guiBridgeGranted) return setStatus((await refreshGuiBridgeStatus())?"GUI 桥接已授权就绪。":"辅助功能权限已失效，请重新开启。");await openAccessibilityPrompt();setTimeout(refreshGuiBridgeStatus,1800);};
  onClick(byId("btn-settings-gui-perm"), onGuiPermClick);

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && modal?.classList.contains("open")) {
      e.preventDefault();
      closeMemberModal();
      return;
    }
    if (memberShortcuts?.handleRecordingKey(e)) return;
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
    if (e.key === "Escape" && onboardingTour?.isOpen()) {
      e.preventDefault();
      onboardingTour.dismiss();
      return;
    }
    memberShortcuts?.handleShortcutKey(e);
  });

const chatWindow=byId("classic-chat"),chatLaunch=byId("chat-launch"),unread=byId("chat-unread"),btnGuiPerm=byId("btn-gui-perm"),cmdMode=byId("cmd-mode"),cmdInput=byId("cmd-input");
async function openAccessibilityPrompt(){
if(window.webkit?.messageHandlers?.psHost){window.webkit.messageHandlers.psHost.postMessage({action:"open_accessibility_settings"});return setStatus("已打开辅助功能设置，勾选 ProjectShow 后重试。");}
try{await api("POST","/api/gui/open-accessibility",{});setStatus("已打开辅助功能设置，授权后重试。");}catch(e){setStatus(`打开辅助功能设置失败：${e.message}`);}
}
let guiBridgeGranted=false,lastBridgeFocusCheckAt=0;
async function refreshGuiBridgeStatus(){
const stEl=byId("settings-gui-perm-status"),stBtn=byId("btn-settings-gui-perm");
try{
const res=await api("GET","/api/gui/status"),ok=Boolean(res.permission?.granted);
guiBridgeGranted=ok;btnGuiPerm.dataset.granted=String(ok);btnGuiPerm.textContent=ok?"GUI 桥接：已授权":"开启辅助功能授权";
btnGuiPerm.classList.toggle("btn-primary",ok);btnGuiPerm.classList.toggle("btn-warn",!ok);btnGuiPerm.title=res.permission?.detail||"";
if(stEl)stEl.textContent=ok?"已授权就绪（后台无切窗推送）":(res.permission?.detail||"未授权：请开启辅助功能权限");
if(stBtn){stBtn.textContent=ok?"复核状态":"开启辅助功能授权";stBtn.classList.toggle("btn-primary",ok);stBtn.classList.toggle("btn-warn",!ok);}
return ok;
}catch{guiBridgeGranted=false;btnGuiPerm.dataset.granted="false";btnGuiPerm.textContent="GUI 桥接";if(stEl)stEl.textContent="检测失败";return false;}
}
onClick(btnGuiPerm,onGuiPermClick);
window.addEventListener("focus",()=>{if(!guiBridgeGranted&&Date.now()-lastBridgeFocusCheckAt>=2500){lastBridgeFocusCheckAt=Date.now();refreshGuiBridgeStatus();}});
function executeSecretaryUiAction(act){
if(!act?.type)return;
if(act.type==="ui.focus_panel"){
const p=({project_tree:"tasks",file_browser:"files",approval_center:"inbox"})[act.panel]||act.panel;
if(p==="token_ledger")return void ledgerReady.then(()=>ledgerController?.openWindow());
if(p==="tasks"||p==="files"){state.panels.sidebar=true;state.leftTab=p;applyPanels();}
else if(p==="sidebar"){state.panels.sidebar=true;applyPanels();}
else if(p==="contract")showTaskDetails(state.selectedTaskId);
else if(p==="inbox"){state.panels.inspector=true;applyPanels();}
else if(p==="dock"){state.panels.inspector=true;state.minimized.dock=false;applyPanels();}
else if(p==="secretary_memory"||p==="memory")secMemoryReady.then(()=>secMemoryController?.openDrawer());
else if(["secretary_settings","secretary","ledger","settings"].includes(p))openSettingsModal(p==="secretary_settings"?"secretary":(p==="settings"?"appearance":p));
}else if(act.type==="ui.prefill_composer"&&act.text){if(state.minimized.composer){state.minimized.composer=false;applyPanels();}if(cmdInput){cmdInput.value=act.text;focusChatInput();}}
else if(act.type==="ui.toggle_mode"&&(act.mode==="discuss"||act.mode==="develop")&&cmdMode)cmdMode.value=act.mode;
}
const renderSecretaryCard = createSecretaryCardRenderer({state,api,setStatus,openSettingsModal,refreshSecretaryConfig,refreshMemoryBadge:()=>secMemoryController?.refreshBadge().catch(()=>{}),openMemoryDrawer:tab=>secMemoryReady.then(()=>secMemoryController?.openDrawer(tab)),executeSecretaryUiAction,openFilePreview,upsertChatMessage,refreshProjectData,refreshInteractions,openTaskReview:openTaskReviewFromBoard,openMergeConflictEditor:async id=>{await openTaskReviewFromBoard(id);await workbenchReady;await reviewPanel?.openConflictEditor(id);}});
const chatDrawer=createChatDrawer({state,api,workspace,setStatus,applyPanels,renderIcon,renderSecretaryCard,openAccessibilityPrompt,refreshGuiBridgeStatus,refreshProjectData,refreshInteractions,getPreviewPath,getInspiration:()=>({triggerFn:inspirationTriggerFn,ready:inspirationReady,controller:inspirationController})});
function focusChatInput(){chatDrawer.focusChatInput();}function upsertChatMessage(r){chatDrawer.upsertChatMessage(r);}
const {closeAtSuggest,renderQueue,renderChatLog,refreshMessages}=chatDrawer;
async function connectSse(){
const {createSseClient}=await import("/web/console/sse-client.js");
const {createRuntimePortSync,consumePortMigrationNotice}=await import("/web/floatbar/port-sync.js");
const es=createSseClient({badge:byId("sse-badge"),onReconnect(){treeAt=0;refreshInteractions();scheduleTaskRefresh();}});
const jp=ev=>JSON.parse(ev.data),on=(n,fn)=>es.addEventListener(n,fn),onJson=(n,fn)=>on(n,ev=>{try{fn(jp(ev));}catch{}});
const sameProj=d=>!d?.projectId||d.projectId===state.currentProjectId,onRev=ev=>{try{reviewPanel?.handleSseEvent(ev.type,jp(ev));}catch{}};
const sync=createRuntimePortSync({
notifyHost:m=>window.webkit?.messageHandlers?.psHost?.postMessage(m),
onNotice:setStatus,onBeforeSwitch:es.close,onReconnectSse:()=>{es.close();connectSse();}
});
const m=consumePortMigrationNotice();if(m)setStatus(m.message);
onJson("runtime.port_migrated",sync.handleMigrationEvent);
on("error",sync.notifyStreamError);
onJson("hello",d=>{
sync.observeEndpoint(d.runtimeEndpoint);
if(d.uiLayout)syncWorkspaceProfile(d.uiLayout);if(d.approvalPolicy){state.approvalPolicy=d.approvalPolicy;renderApprovalPolicy();}
if(d.secretaryConfig){state.secretaryConfig=d.secretaryConfig;renderSecretaryBar();}
if(typeof d.pendingInspirationCount==="number")inspirationController?.updateReminderBadge(d.pendingInspirationCount);
if(d.onboarding)onboardingReady.then(()=>onboardingTour?.syncFromServer(d.onboarding));
});
sseOnJson=onJson;crazyWarRoom?.bindSse(onJson);
const clearSecBusy=()=>{state.activeSecretaryTurnId=null;state.secretaryBusyText="";if(state.inflight)state.inflight.secretaryTurnId=null;renderSecretaryBar();};
onJson("secretary.config",d=>{state.secretaryConfig=d;renderSecretaryBar();if(settingsModal?.classList.contains("open")&&activeSettingsTab==="secretary")applySecretaryConfigToForm(d);});
onJson("secretary.local.metrics",d=>localMonitor?.receive(d));
onJson("secretary.turn_started",d=>{state.activeSecretaryTurnId=d.turnId||null;if(state.inflight&&d.turnId)state.inflight.secretaryTurnId=d.turnId;state.secretaryBusyText=`智能助手 (${d.model||""}) 规划中…`;renderSecretaryBar();});
onJson("secretary.step_status",d=>{if(d.status==="running"){state.activeSecretaryTurnId=d.turnId||state.activeSecretaryTurnId;state.secretaryBusyText=`智能助手编排 @${d.member}…`;renderSecretaryBar();}});
onJson("secretary.ui_action",d=>d?.action&&executeSecretaryUiAction(d.action));
["secretary.turn_finished","secretary.stop_loss_triggered"].forEach(n=>on(n,clearSecBusy));
on("secretary.memory_updated",()=>secMemoryController?.handleRemoteUpdate());
onJson("inspiration.capture_config",syncHotkey);
es.addEventListener("inspiration.updated",ev=>{try{inspirationController?.handleRemoteUpdate(jp(ev));}catch{inspirationController?.refresh();}});
on("ledger.recorded",ev=>{try{ledgerController?.handleRecordedEvent(jp(ev));}catch{ledgerController?.handleRecordedEvent();}});
on("ledger.cleared",()=>ledgerController?.handleClearedEvent());
on("ledger.config.updated",()=>{ledgerController?.handleConfigUpdatedEvent();if(settingsModal?.classList.contains("open")&&activeSettingsTab==="ledger")ledgerPricingController?.load();});
onJson("ui.layout",data=>{if(data?.appearance){appearanceController?.applyRemote(data.appearance);appearanceSettings?.refresh();}if(data?.workspaceProfile)syncWorkspaceProfile(data);if(data?.onboardingTour)onboardingTour?.syncTourState(data.onboardingTour);});
on("approval.policy",ev=>{try{const d=jp(ev);if(d.approvalPolicy){state.approvalPolicy=d.approvalPolicy;renderApprovalPolicy();}}catch{}refreshInteractions();refreshProjectData();});
onJson("interaction.created",r=>{if(!sameProj(r))return;state.panels.inspector=true;applyPanels();refreshInteractions();});
["interaction.resolved","interaction.expired"].forEach(n=>on(n,refreshInteractions));
["member.changed", "member.deleted", "member.handshake"].forEach(n=>on(n,async()=>{await refreshMembers();onboardingTour?.notifyEvent(n);}));
function scheduleTaskRefresh(){
treeTimer??=setTimeout(()=>{
treeTimer=null;
if(es.coveredBy(treeAt))refreshTelemetry();
else refreshProjectData();
},32);
}
onJson("dispatch_pipeline.updated",d=>sameProj(d)&&scheduleTaskRefresh());
onJson("secretary.task_status",e=>e.projectId===state.currentProjectId&&scheduleTaskRefresh());
["task.updated","task.stopped","task.withdrawn","task.unassigned","gui.session_queue_cancelled","gui.session_queue_prioritized","gui.session_queue_dispatch_failed"].forEach(n=>on(n,scheduleTaskRefresh));
["task.assigned","task.dispatched"].forEach(n=>on(n,()=>{scheduleTaskRefresh();onboardingTour?.notifyEvent(n);}));
es.addEventListener("task.domino_unlocked",ev=>{try{const d=jp(ev);if(d?.unlockedTasks?.length&&sameProj(d))dominoGlow?.trigger(d);}catch{}});
["subtree.batch_started","subtree.batch_progress","subtree.batch_paused","subtree.batch_completed","subtree.batch_resumed","subtree.batch_stopped"].forEach(n=>onJson(n,d=>{if(!sameProj(d))return;if(d.batch){const l=[...(state.subtreeBatches||[])],i=l.findIndex(b=>b.id===d.batch.id);i>=0?(l[i]=d.batch):l.push(d.batch);state.subtreeBatches=l;}renderTasksAndBoard();}));
onJson("task.checkout",taskInteractions.checkout);
onJson("gui.session_queued",d=>{if(sameProj(d))setStatus(d.message||"已进入 GUI 排队");scheduleTaskRefresh();});
onJson("task.merge_prepared",d=>mergeCardController.handleStage("prepared",d));
onJson("task.merge_verified",d=>mergeCardController.handleStage("verified",d));
onJson("task.direct_trust_completed",d=>{if(sameProj(d)){setStatus(`⚡ 直接信任：「${d?.task?.title||d?.taskId||""}」已合并完成。`);refreshInteractions();scheduleTaskRefresh();}});
onJson("task.direct_trust_blocked",d=>{if(sameProj(d)){setStatus(`⚠ 直接信任拦截：${d?.error||"验证未通过"}`);refreshInteractions();scheduleTaskRefresh();}});
es.addEventListener("task.merged",ev=>{try{const d=jp(ev);if(d?.taskId&&sameProj(d)){flowLines?.triggerLoopPulse(d.taskId, "merge_complete",{durationMs:950});workerBoard?.triggerCardExit(d.taskId,{durationMs:440});}}catch{}scheduleTaskRefresh();});
es.addEventListener("task.rejected_rework",ev=>{try{const d=jp(ev);if(d?.taskId&&sameProj(d)){flowLines?.triggerLoopPulse(d.taskId, "rework_return",{durationMs:1200});workerBoard?.highlightReworkCard(d.taskId,d.rework||null,{durationMs:2600});reviewPanel?.handleSseEvent("task.rejected_rework",d);}}catch{}scheduleTaskRefresh();});
onJson("project.updated",()=>refreshProjects(state.currentProjectId));
es.addEventListener("task.verify_commands",onRev);
es.addEventListener("task.review_brief",onRev);
es.addEventListener("secretary.merge_conflict_proposal",ev=>{try{const d=jp(ev);if(sameProj(d)){reviewPanel?.handleSseEvent("secretary.merge_conflict_proposal",d);setStatus(`已生成冲突建议（${d.proposal?.conflictFiles?.length||0} 个文件）。`);scheduleTaskRefresh();}}catch{}});
es.addEventListener("workspace.telemetry",ev=>{try{applyTelemetry(jp(ev),true);}catch{}});
es.addEventListener("project.tree_refreshed",ev=>{try{const d=jp(ev);if(sameProj(d)){refreshProjectData().then(()=>onboardingTour?.notifyEvent("project.tree_refreshed"));setStatus(`任务树 HTML 已更新（${d.taskCount??""} 节点）。`);}}catch{refreshProjectData();}});
onJson("chat.message",upsertChatMessage);
on("chat.cleared",()=>{state.messages=[];renderChatLog();});
}
applyPanels();
const uiPolishReady = import("/web/console/ui-polish.js").then(({ initUiPolish }) => initUiPolish({
onFocusCommandDock: () => { state.panels.inspector = true; state.minimized.dock = false; applyPanels(); },
onResetTaskFilter: () => { if (state.taskStatusFilter !== "all") { state.taskStatusFilter = "all"; renderTasksAndBoard(); } },
resizers: SPLIT_RESIZERS, onResizePreview: () => applyPanels(false), onResizeCommit: () => applyPanels(true),
})).catch(() => null);
await Promise.all([
workbenchReady, localMonitorReady, dominoGlowReady, commandDockReady, uiPolishReady,
refreshProjects(["#tasks", "#inbox"].includes(location.hash) ? savedProject("localStorage") || savedProject() : savedProject()),
refreshMembers(), refreshInteractions(), refreshGuiBridgeStatus(), refreshSecretaryConfig(),
ledgerReady.then(() => ledgerController?.refreshBadge()), secMemoryReady, inspirationReady.then(() => inspirationController?.refresh()),
]);
await connectSse();
import("/web/console/crazy-warroom.js").then(({ mountCrazyWarRoom }) => { crazyWarRoom = mountCrazyWarRoom({ api, state, currentProject, setStatus, showDialog, onJson: sseOnJson, onOpenTaskDiff: (id) => { openTaskReviewFromBoard(id); reviewPanel?.openChanges(id); } }); }).catch(() => {});
import("/web/console/ai-config-panel.js").then(({ mountExtAiConfig }) => mountExtAiConfig({ openClients: () => openSettingsModal("clients"), setStatus })).catch(() => {});
})().catch((err) => { const s = document.getElementById("status-line"); s.textContent = "控制台初始化失败，请刷新页面。"; s.classList.add("active"); console.error(err); });
