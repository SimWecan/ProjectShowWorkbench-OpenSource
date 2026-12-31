import { node, onClick, fmtClock } from "./dom.js";
import { positionAnchoredPopover } from "./ui-polish.js";
import { hasChildren as hasTaskChildren } from "./subtree-plan.js";

const enc = encodeURIComponent;
const TASK_LONG_PRESS_MS = 480, TASK_DOUBLE_CLICK_MS = 380, TASK_DOUBLE_CLICK_DISTANCE = 18, TASK_DRAG_THRESHOLD = 6;

export function createTaskInteractions({
  state, api, setStatus, renderIcon, treeBatchUi, refreshProjectData, renderTasksAndBoard, renderDetails = renderTasksAndBoard,
  openTaskReviewFromBoard, showTaskDetails, toggleTaskDetails, loadModelAffinity, clearModelAffinity,
  getReviewPanel, getFlowLines, getWorkerBoard,
}) {
const assigning = new Set(), dispatching = new Map();
let suppressClickUntil = 0;
let lastTaskTap = null;
let taskGesture = null, stickyTaskDrag = null;
let dragGhostEl = null, dragTargetEl = null, taskAiPopoverEl = null, taskAiPopoverTaskId = "", taskAiPopoverCleanup = null, bubbleRequest = 0;
function canonicalMember(ref) {
const m = typeof ref === "object" && ref ? ref : state.members.find((x) => x.id === ref || x.name === ref);
return (m?.canonicalMemberId && state.members.find((x) => x.id === m.canonicalMemberId)) || m || null;
}
function assigneeDisplayName(task) {
if (!task?.assignee) return "未分配";
const m = canonicalMember(task.assigneeRef?.id || task.assignee);
if (m?.name) return `@${m.name}`;
if (task.assigneeRef?.name) return `@${task.assigneeRef.name}`;
return String(task.assignee);
}
function availableExecutors() {
return state.members.filter(m => m.enabled !== false && m.kind !== "mcp" && !m.hiddenCard);
}
function canAssignTask(task) {
return !["done", "cancelled", "running", "waiting_user", "disconnected"].includes(task.status);
}

function buildTaskDetails(cur) {
const post = (route, data = {}) => api("POST", `/api/tasks/${enc(cur.id)}/${route}`, data);
const card = node("div", "task-details");
const dl = node("dl", "kv");
const addKv = (k, v) => {
const dt = node("dt", null, k);
const dd = node("dd", null, v || "—");
dl.append(dt, dd);
};
addKv("目标", cur.contract?.goal);
addKv("允许范围", (cur.contract?.allowedPaths || []).join(", "));
if (cur.contract?.forbiddenPaths?.length) addKv("禁止范围", cur.contract.forbiddenPaths.join(", "));
if (cur.contract?.verifyCommands?.length) addKv("验证命令", cur.contract.verifyCommands.join("\n"));
if (cur.dependsOn?.length) addKv("依赖任务", cur.dependsOn.map(id => state.tasks.find(t => t.id === id)?.title || id).join("、"));
const lastRun = cur.runs?.at(-1);
addKv("Worktree", cur.guiQueue ? "等待窗口" : lastRun ? `${lastRun.branch} (${lastRun.worktreePath})` : "待派工");
if (cur.completionSource === "ai") addKv("完成标注", "完成AI · " + (cur.completionMeta?.memberName || "") + (cur.completionMeta?.approvalMode === "batch_auto_verify" ? "（顺序批次托管核验）" : cur.completionMeta?.approvalMode === "merge" ? "（确认合并）" : "（验收通过）"));
if (lastRun) addKv("检查点", lastRun.checkpoints?.join(" → "));
const row = node("div", "actions-row");
const addBtn = (label, cls, fn) => {
const b = node("button", `btn btn-xs ${cls || ""}`.trim(), label);
onClick(b, async () => {
b.disabled = true;
try { await fn(); }
catch (err) { setStatus(err.message); }
finally { b.disabled = false; }
});
row.append(b);return b;
};
if (cur.status === "draft") {
addBtn("确认待派工", "btn-primary", async () => {
await post("transition", { nextStatus: "ready" });
await refreshProjectData();
});
}
if (lastRun && !["done", "cancelled"].includes(cur.status)) {
addBtn("检查 Scope Guard", "", async () => {
const r = await post("verify");
setStatus(`Scope 检查：变更 ${r.scope.changedFiles.length} 个，越界 ${r.scope.outOfScopeFiles.length} 个`);
await refreshProjectData();
});
addBtn("创建检查点", "", async () => {
const r = await post("checkpoint");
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
await api("DELETE", `/api/tasks/${enc(cur.id)}/assign`);
setStatus(`已取消任务「${cur.title}」的执行者分配。`);
await refreshProjectData();
} catch (err) {
setStatus(`取消分配失败：${err.message}`);
}
});
}
let button;
const runSingleDispatch = async (memberId) => {
if (dispatching.has(cur.id)) throw Error("派工中，请稍候");
const project=state.currentProjectId,list=state.tasks;
const progressId=button&&globalThis.crypto?.randomUUID?.(),label=button?.textContent;
dispatching.set(cur.id,{button,progressId});
try {
if(button){
button.ariaBusy="true";
button.textContent="正在派工…";
}
setStatus("正在派工…");
const dr=await post("assign-and-dispatch",{memberId,progressId});
dispatching.set(cur.id,null);
if(button)button.textContent=dr.queued?"已排队":"已受理";
if (project !== state.currentProjectId) return;
const name=dr.member?.name||canonicalMember(memberId)?.name||memberId;
setStatus(dr.queued ? `等待窗口，排队第 ${dr.position} 位` : `已派发「${cur.title}」给 @${name}，等待回执。`);
try {
const i=list.findIndex(t=>t.id===cur.id);
if(dr.accepted && list===state.tasks && i>=0 && dr.task?.id===cur.id && dr.task.projectId===project){
list[i]=dr.task;
renderTasksAndBoard();
}
await refreshProjectData(true);
if(!dr.queued && project===state.currentProjectId && state.detailTaskId===cur.id) await openTaskBubbles(cur.id,{silent:true});
} catch {
if(project===state.currentProjectId) setStatus("已受理，请刷新进度。");
}
} finally {
if(button){button.ariaBusy=null;button.textContent=label;}
dispatching.delete(cur.id);
}
};
if (!cur.guiQueue && hasTaskChildren(state.tasks, cur.id) && !["done", "cancelled", "running", "waiting_user"].includes(cur.status)) {
addBtn("指派 AI 顺序执行子任务", "btn-primary", async () => {
treeBatchUi.openDispatchDialog(cur, { onSingleDispatch: runSingleDispatch });
});
} else if (!cur.guiQueue && cur.assignee && !["done", "cancelled", "running", "waiting_user", "blocked"].includes(cur.status)) {
const redispatch = ["disconnected", "failed", "verify_failed", "pending_review"].includes(cur.status);
button=addBtn(redispatch ? "重新派工给执行者" : "分配并派工", "btn-warn", async () => {
try {
await runSingleDispatch(cur.assignee);
} catch (err) {
if (cur.projectId === state.currentProjectId) setStatus(`分配并派工失败：${err.message}`);
}
});
}
card.append(dl, execEditor, row);
const batchPanel = treeBatchUi.panelForTask(cur);
[batchPanel, treeBatchUi.guiQueuePanel?.(cur)].forEach(x => { if (x) card.append(x); });
renderTaskBubbles(card, cur);
return card;
}

function closeTaskAiPopover() {
taskAiPopoverCleanup?.();
taskAiPopoverCleanup = null;
taskAiPopoverEl?.remove();
taskAiPopoverEl = null;
taskAiPopoverTaskId = "";
clearModelAffinity();
document.querySelectorAll(".task-row.is-longpressing").forEach((el) => el.classList.remove("is-longpressing"));
}
async function assignTaskToMember(task, memberId, memberName = "") {
if (!task?.id || !memberId || assigning.has(task.id)) return;
if (!canAssignTask(task) || !availableExecutors().some(m => m.id === memberId)) {
setStatus("当前任务或成员不支持分配。");
return;
}
const projectId = state.currentProjectId;
const targetName=memberName||state.members.find(x=>x.id===memberId)?.name||memberId;
const pop = taskAiPopoverEl, selected = state.selectedTaskId;
const badges = pop?.querySelector(".task-ai-badges");
const hint = pop?.querySelector(".task-ai-popover-hint");
assigning.add(task.id);
badges?.setAttribute("aria-busy", "true");
if (hint) hint.textContent = "正在绑定 @" + targetName + "…";
try {
await api("POST", `/api/tasks/${enc(task.id)}/assign`, { memberId });
if (state.currentProjectId !== projectId) return;
setStatus(`已将任务「${task.title}」分配给 @${targetName}（仅绑定，未派工）。`);
const follow = pop === taskAiPopoverEl && selected === state.selectedTaskId;
if (follow) closeTaskAiPopover();
try {
await refreshProjectData(true);
if (follow && !taskAiPopoverEl && state.currentProjectId === projectId && selected === state.selectedTaskId)
  await openTaskBubbles(task.id, { silent: true });
} catch { setStatus("已绑定，请刷新查看执行成员。"); }
} catch (err) {
if (state.currentProjectId !== projectId) return;
const message = "绑定失败：" + err.message;
if (hint) hint.textContent = message;
setStatus(message);
} finally {
assigning.delete(task.id);
badges?.removeAttribute("aria-busy");
}
}
function openTaskHistoryFromMenu(task) {
closeTaskAiPopover();
void openTaskReviewFromBoard(task.id);
const reviewPanel = getReviewPanel?.();
reviewPanel?.openChanges(task.id);
}
function renderTaskHistoryMenu(pop, task) {
const hint = node("div", "task-ai-popover-hint", `已完成 · ${task.title}`);
const summary = node("div", "task-ai-popover-summary", "历史改动概括：正在读取…");
const foot = node("div", "task-ai-popover-foot");
const historyBtn = node("button", "btn btn-xs btn-primary", "查看历史改动");
historyBtn.dataset.changesTask = task.id;
historyBtn.setAttribute("aria-haspopup", "dialog");
onClick(historyBtn, () => openTaskHistoryFromMenu(task));
foot.append(historyBtn);
pop.append(hint, summary, foot);
void (async () => {
try {
const res = await api("GET", `/api/tasks/${encodeURIComponent(task.id)}/review`);
if (taskAiPopoverEl !== pop || taskAiPopoverTaskId !== task.id) return;
const review = res.review || {};
const fileCount = Array.isArray(review.fileStats) ? review.fileStats.length : (review.changedFiles?.length || 0);
summary.textContent = `历史改动概括：${fileCount} 个变更文件 · +${Number(review.totalAdded || 0)} / −${Number(review.totalDeleted || 0)}`;
} catch (err) {
if (taskAiPopoverEl !== pop || taskAiPopoverTaskId !== task.id) return;
summary.textContent = `历史改动概括读取失败：${err.message}`;
summary.classList.add("is-error");
}
})();
}
function renderTaskReviewMenu(pop, task) {
const hint = node("div", "task-ai-popover-hint", `待审核 · ${task.title}`);
const summary = node("div", "task-ai-popover-summary", "任务已提交验收，请检查实际改动与验证结果。审核通过前不会自动完成。");
const foot = node("div", "task-ai-popover-foot");
const reviewBtn = node("button", "btn btn-xs btn-primary", "打开审核中心");
onClick(reviewBtn, () => {
closeTaskAiPopover();
void openTaskReviewFromBoard(task.id);
});
const changesBtn = node("button", "btn btn-xs", "查看改动");
changesBtn.dataset.changesTask = task.id;
changesBtn.setAttribute("aria-haspopup", "dialog");
onClick(changesBtn, () => {
closeTaskAiPopover();
void openTaskReviewFromBoard(task.id);
const reviewPanel = getReviewPanel?.();
reviewPanel?.openChanges(task.id);
});
foot.append(reviewBtn, changesBtn);
pop.append(hint, summary, foot);
}
function openTaskAiPopover(task, anchorEl) {
task = state.tasks.find(t => t.id === task?.id);
if (!task || !anchorEl) return;
closeTaskAiPopover();
taskAiPopoverTaskId = task.id;
anchorEl.classList.add("is-longpressing");
const menuKind = task.status === "done" ? "history" : (task.status === "pending_review" ? "review" : "dispatch");
const pop = node("div", "task-ai-popover");
pop.dataset.menuKind = menuKind;
pop.setAttribute("role", "dialog");
pop.setAttribute("aria-label", menuKind === "history" ? `任务「${task.title}」历史改动菜单` : (menuKind === "review" ? `任务「${task.title}」审核菜单` : `为任务「${task.title}」选择或拖拽分配 AI`));
const head = node("div", "task-ai-popover-head");
const title = node("span", "task-ai-popover-title", menuKind === "history" ? "历史改动菜单" : (menuKind === "review" ? "审核菜单" : (task.assignee ? `已绑定 ${assigneeDisplayName(task)}` : "拖拽或点击分配 AI")));
const closeBtn = node("button", "btn btn-ghost btn-xs", "✕");
closeBtn.title = "关闭 (Esc)";
onClick(closeBtn, (e) => {
e.stopPropagation();
closeTaskAiPopover();
});
head.append(title, closeBtn);
pop.append(head);
if (menuKind === "history") {
renderTaskHistoryMenu(pop, task);
} else if (menuKind === "review") {
renderTaskReviewMenu(pop, task);
} else {
const hint = node("div", "task-ai-popover-hint", canAssignTask(task) ? "点击成员图标完成绑定，派工需在信息卡中操作。" : "当前任务状态不可更换执行者。");
hint.setAttribute("role", "status");
pop.append(hint);
const badgesWrap = node("div", "task-ai-badges");
const executors = availableExecutors();
if (!executors.length) {
const empty = node("div", "bubble-empty", "尚未配置 AI 客户端，请先在右上角设置中添加。");
badgesWrap.append(empty);
} else {
executors.forEach((m) => {
const isAssigned = task.assignee === m.id || task.assignee === m.name;
const badge = node("button", `task-ai-badge${isAssigned ? " is-assigned" : ""}`);
badge.disabled = !canAssignTask(task);
badge.dataset.memberId = m.id;
badge.dataset.memberName = m.name;
badge.title = `${isAssigned ? "当前已绑定" : "拖拽松手或点击分配给"} @${m.name} (${m.tier || m.kind})`;
const iconBox = node("span", "task-ai-badge-icon");
renderIcon(iconBox, m);
badge.append(iconBox,node("span",null,m.name),node("span","task-ai-badge-dot"+(m.handshake?.ok?" ok":"")));
if (isAssigned) badge.append(node("span","task-ai-badge-check","✓"));
onClick(badge, async (e) => {
e.stopPropagation();
await assignTaskToMember(task, m.id, m.name);
});
badgesWrap.append(badge);
});
}
pop.append(badgesWrap);
const foot = node("div", "task-ai-popover-foot");
const view = node("button", "btn btn-xs", "查看详情");
onClick(view, () => showTaskDetails(task.id, true));
foot.append(view);
const bubbleBtn = node("button", "btn btn-xs", "💬 查看对话气泡");
onClick(bubbleBtn, (e) => {
e.stopPropagation();
closeTaskAiPopover();
openTaskBubbles(task.id);
});
foot.append(bubbleBtn);
if (task.assignee && canAssignTask(task)) {
const clearBtn = node("button", "btn btn-ghost btn-xs", "取消绑定");
onClick(clearBtn, async (e) => {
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
foot.append(clearBtn);
}
pop.append(foot);
}
document.body.append(pop);
taskAiPopoverEl = pop;
const positionPopover = () => {
if (taskAiPopoverEl !== pop) return;
if (!anchorEl.isConnected) {
closeTaskAiPopover();
return;
}
const next = positionAnchoredPopover(
anchorEl.getBoundingClientRect(),
{ width: pop.offsetWidth, height: pop.offsetHeight },
{ width: window.innerWidth, height: window.innerHeight }
);
pop.style.left = `${next.left}px`;
pop.style.top = `${next.top}px`;
};
positionPopover();
const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(positionPopover) : null;
resizeObserver?.observe(pop);
window.addEventListener("resize", positionPopover, { passive: true });
document.addEventListener("scroll", positionPopover, { capture: true, passive: true });
taskAiPopoverCleanup = () => {
resizeObserver?.disconnect();
window.removeEventListener("resize", positionPopover);
document.removeEventListener("scroll", positionPopover, true);
};
if (menuKind === "dispatch") loadModelAffinity(task.id);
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
async function openTaskBubbles(taskId, { silent = false } = {}) {
if (!state.tasks.some(t => t.id === taskId)) return;
const request = ++bubbleRequest;
state.detailTaskId = taskId;
state.bubbleTaskId = taskId;
state.bubbleData = null;
state.bubbleLoading = true;
state.selectedTaskId = taskId;
renderDetails();
try {
const res = await api("GET", `/api/tasks/${enc(taskId)}/binding`);
if (request !== bubbleRequest || state.bubbleTaskId !== taskId) return;
state.bubbleData = res;
} catch (err) {
if (request !== bubbleRequest || state.bubbleTaskId !== taskId) return;
state.bubbleData = { error: err.message };
if (!silent) setStatus(`读取绑定 AI 气泡失败：${err.message}`);
} finally {
if (request === bubbleRequest && state.bubbleTaskId === taskId) {
state.bubbleLoading = false;
renderDetails();
}
}
}
function closeTaskBubbles() {
state.bubbleTaskId = "";
state.bubbleData = null;
state.bubbleLoading = false;
renderDetails();
}
function renderTaskBubbles(container, cur) {
if (state.bubbleTaskId !== cur.id) return;
const section = node("div", "bubble-stack");
const head = node("div", "bubble-head");
const title = node("span", "bubble-title", "绑定 AI · 对话气泡");
const closeBtn = node("button", "btn btn-ghost btn-xs", "收起");
onClick(closeBtn, closeTaskBubbles);
head.append(title, closeBtn);
section.append(head);
const data=state.bubbleData;
if (state.bubbleLoading || !data || data.error) {
section.append(node("div","bubble-empty",state.bubbleLoading?"正在读取绑定 AI 与关联对话…":data?.error?`读取失败：${data.error}`:"暂无绑定信息"));
return container.append(section);
}
const {assignee}=data;
const member=assignee&&(state.members.find(m=>m.id===assignee.id)||state.members.find(m=>m.name===assignee.name));
const memberRow = node("div", "bubble-member");
const avatar = node("span", "bubble-avatar");
if (member) {
renderIcon(avatar, member);
} else {
avatar.textContent = "AI";
}
const info=node("div","bubble-member-info");
const sub=node("span","bubble-member-sub");
if (assignee) {
sub.textContent = `${assignee.tier || "AI"} · ${assignee.kind || "member"}${data.assigneeAvailable === false ? " · 已离线" : ""}`;
} else {
sub.textContent = "长按或双击任务拖到顶部 AI 图标，或右键分配成员";
}
info.append(node("span","bubble-member-name",assignee?"@"+assignee.name:"尚未绑定 AI"),sub);
memberRow.append(avatar,info);
section.append(memberRow);
const activeRun = data.runs?.find(r => r.active) || data.runs?.at(-1);
if (activeRun) {
const deliveryState = activeRun.delivery
? (activeRun.delivery.ok ? ` · 已交付 ${activeRun.delivery.channel}（${activeRun.delivery.latencyMs}ms）` : ` · 交付失败：${activeRun.delivery.error || "未知错误"}`)
: " · 等待交付";
section.append(node("div","bubble-run",`${activeRun.id} · ${activeRun.branch} · ${fmtClock(activeRun.startedAt)}${deliveryState}`));
}
const messages=data.messages||[];
if (!messages.length) {
section.append(node("div","bubble-empty","尚无对话。拖到 AI 图标绑定成员，或 @ 成员继续。"));
} else {
messages.forEach((m) => {
const row = node("div", `bubble-row${m.role === "user" ? " is-user" : ""}${String(m.channel || "").startsWith("task_") ? " is-system" : ""}`);
const bubble = node("div", "bubble");
const meta = node("div", "bubble-meta");
meta.append(node("span",null,m.sender||"AI"),node("span",null,fmtClock(m.createdAt)));
bubble.append(meta,node("div","bubble-text",m.text||""));
if (m.channel==="task_dispatch" && m.runId) bubble.append(node("span","bubble-tag",m.runId));
row.append(bubble);
section.append(row);
});
}
container.append(section);
}
function buildExecutorEditor(cur) {
const wrap = node("div", "exec-editor");
const label = node("span", "exec-label", "执行者");
const select = node("select", "exec-select");
select.setAttribute("aria-label", "为当前任务查看或分配执行者");
const none = node("option");
none.value = "";
none.textContent = "未分配";
select.append(none);
let matched = false;
select.disabled = !canAssignTask(cur);
availableExecutors().forEach((m) => {
const opt = node("option");
opt.value = m.id;
opt.textContent = `${m.name} · ${m.tier || "AI"}${m.handshake?.ok ? " · 已握手" : ""}`;
if (m.id === cur.assignee) {
opt.selected = true;
matched = true;
}
select.append(opt);
});
if (cur.assignee && !matched) {
const ghost = node("option");
ghost.value = "";
ghost.textContent = `${cur.assigneeRef?.name || cur.assignee}（未注册 / 已离线）`;
ghost.selected = true;
select.append(ghost);
}
select.addEventListener("change", async () => {
const memberId = select.value, project = state.currentProjectId;
select.disabled = true;
try {
await api(memberId ? "POST" : "DELETE", `/api/tasks/${enc(cur.id)}/assign`, memberId ? { memberId } : undefined);
if (state.currentProjectId !== project) return;
const name=canonicalMember(memberId)?.name||memberId;
setStatus((cur.guiQueue ? "已移出原队列，" : "") + (memberId ? `已绑定 @${name}，尚未派工` : "已取消分配"));
await refreshProjectData(true);
if (state.detailTaskId === cur.id) await openTaskBubbles(cur.id, { silent: true });
} catch (err) {
if (state.currentProjectId === project) setStatus(`更新执行者失败：${err.message}`);
select.value = cur.assignee || "";
} finally { select.disabled = !canAssignTask(cur); }
});
wrap.append(label, select);
return wrap;
}
function selectTaskRowInPlace(taskId) {
state.selectedTaskId = taskId;
for(const attr of ["aria-selected","aria-expanded"]){
const id=attr==="aria-selected"?taskId:state.detailTaskId;
for(const el of document.querySelectorAll(`.task-row[${attr}="true"]`))
if(el.dataset.taskId!==id)el.setAttribute(attr,"false");
if(id)document.querySelector(`.task-row[data-task-id="${CSS.escape(id)}"]:not([${attr}="true"])`)?.setAttribute(attr,"true");
}
}
function cancelStickyTaskDrag(showCancelStatus = false) {
const s = stickyTaskDrag;
if (!s) return;
s.cleanup();
if (showCancelStatus) {
suppressClickUntil = Date.now() + 450;
setStatus("已取消拖动。");
}
getFlowLines?.()?.endDragLine();
getWorkerBoard?.()?.setDropHighlight(false);
closeDragGhost();
}
function startStickyTaskDrag(task, ev) {
cancelStickyTaskDrag(false);
startTaskDrag(task, ev);
setStatus("已双击选中，移动并点击工作台查看详情或顶部 AI 图标绑定成员；按 Esc 或点击空白取消。");
const s = { taskId: task.id, projectId: state.currentProjectId };
stickyTaskDrag = s;
const onDropDown = (downEv) => {
if (downEv.pointerType === "mouse") return;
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
onClick(window, swallowNextClick, { capture: true, once: true });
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
const listeners = new AbortController();
const { signal } = listeners;
s.cleanup = () => {
stickyTaskDrag = null;
listeners.abort();
};
window.addEventListener("pointermove", e => { if (e.pointerType !== "mouse") moveTaskDrag(e); }, { signal });
window.addEventListener("mousemove", moveTaskDrag, { signal });
window.addEventListener("pointerdown", onDropDown, { capture: true, signal });
window.addEventListener("mousedown", onDropDown, { capture: true, signal });
window.addEventListener("contextmenu", onContext, { capture: true, signal });
window.addEventListener("keydown", onKey, { signal });
window.addEventListener("blur", cancelTaskGesture, { signal });
window.addEventListener("pointercancel", cancelTaskGesture, { signal });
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
getFlowLines?.()?.endDragLine();
getWorkerBoard?.()?.setDropHighlight(false);
closeDragGhost();
}
function attachTaskRowGestures(btn, task) {
function onPress(e) {
const mouse = e.type === "mousedown";
if (stickyTaskDrag || e.button !== 0 || e.ctrlKey || e.target.closest(".task-history-btn")) return;
if (!mouse) {
if (!e.isPrimary || e.pointerType === "mouse") return;
e.preventDefault();
}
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
const listeners = new AbortController();
const options = { capture: true, signal: listeners.signal };
g.cleanup = () => {
taskGesture = null;
clearTimeout(g.timer);
btn.classList.remove("is-longpressing");
listeners.abort();
};
window.addEventListener(mouse ? "mousemove" : "pointermove", onWindowMove, options);
window.addEventListener(mouse ? "mouseup" : "pointerup", onWindowUp, options);
window.addEventListener("pointercancel", cancelTaskGesture, options);
window.addEventListener("blur", cancelTaskGesture, { signal: listeners.signal });
window.addEventListener("keydown", onKey, options);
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
}
btn.addEventListener("pointerdown", onPress);
btn.addEventListener("mousedown", onPress);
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
dragGhostEl = node("div");
dragGhostEl.className = "drag-ghost";
dragGhostEl.textContent = `查看详情 · ${task.title}`;
if (ev) {
dragGhostEl.style.left = `${ev.clientX + 12}px`;
dragGhostEl.style.top = `${ev.clientY + 12}px`;
getFlowLines?.()?.startDragLine(task.id, ev.clientX, ev.clientY, false);
}
document.body.append(dragGhostEl);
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
getWorkerBoard?.()?.setDropHighlight(overBoard);
getFlowLines?.()?.moveDragLine(e.clientX, e.clientY, overBoard);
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
getFlowLines?.()?.endDragLine();
getWorkerBoard?.()?.setDropHighlight(false);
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

return {
  checkout({taskId,projectId,progressId}) {
    const job=dispatching.get(taskId);
    if(projectId===state.currentProjectId&&progressId&&job?.progressId===progressId)
      job.button.textContent="正在检出工作区…";
  },
  buildTaskDetails,
  buildExecutorEditor,
  assigneeDisplayName,
  openTaskAiPopover,
  closeTaskAiPopover,
  openTaskBubbles,
  closeTaskBubbles,
  attachTaskRowGestures,
  selectTaskRowInPlace,
  startStickyTaskDrag,
  endTaskDrag,
  closeDragGhost,
  cancelTaskGesture,
  isClickSuppressed: () => Date.now() < suppressClickUntil,
  resetInteractions() {
    lastTaskTap = null;
    cancelTaskGesture();
    closeTaskAiPopover();
  },
};
}
