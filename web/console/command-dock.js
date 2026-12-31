import { comparisonCard } from "./secretary-cards.js";
import { node, byId, button } from "./dom.js";
import { isInspirationTriggerText } from "./inspirations.js";

export function formatWorkspaceReport(telemetry, projects, projectId) {
  const sample = telemetry?.sample, summary = sample?.summary, stats = sample?.stats;
  if (telemetry?.projectId !== projectId || summary?.projectId !== projectId || stats?.projectId !== projectId) return "";
  const n = value => Number(value || 0).toLocaleString("zh-CN");
  const at = new Date(stats.capturedAt);
  const time = Number.isFinite(at.getTime()) ? at.toLocaleString("zh-CN", { hour12: false }) : "未知";
  return `已核验当前工程「${summary.name}」，共登记 ${n(projects.length)} 个工程。\n` +
    `分支：${summary.branch || (summary.isGitRepo ? "HEAD" : "非 Git / 未知")}；改动文件 ${n(summary.changedCount)} 个（+${n(summary.totalAdded)} / -${n(summary.totalDeleted)}）。\n` +
    `有效代码 ${n(summary.codeLines)} 行，总行数 ${n(summary.totalLines)}；采样时间 ${time}。`;
}

const phaseLabels = {
  monitoring: "执行中", awaiting_send: "已粘贴，等待发送", awaiting_reply: "等待完整回复", awaiting_commit: "等待 Git 提交",
  waiting_user: "等待确认", disconnected: "连接中断", review: "待验收",
  failed: "执行失败", error: "回传异常", returned: "已打回，待修改", verify_failed: "校验失败",
  merge_conflict: "合并冲突", stopped: "已停止", cancelled: "已取消", done: "验收完成",
};

export function supervisionRows({ tasks, currentProjectId, selectedTaskId, telemetry }) {
  const tracked = tasks.filter(t => t.projectId === currentProjectId && t.supervision)
    .sort((a, b) => b.supervision.updatedAt.localeCompare(a.supervision.updatedAt));
  return tracked.filter((task, index) => !index || task.id === selectedTaskId ||
    !["done", "cancelled", "ready"].includes(task.status)).map(task => {
    const { phase, memberName, approvedBy } = task.supervision;
    const tel = telemetry?.projectId === currentProjectId && telemetry.tasks?.[task.id];
    const status = approvedBy === "direct_trust" ? "直接信任，已完成" : (task.status === "running" && task.supervision.git?.message) || phaseLabels[phase] || task.status;
    const parts = [task.title, "@" + memberName, status];
    if (tel?.hasWorktree && ["running", "waiting_user", "pending_review"].includes(task.status)) {
      parts.push(tel.changedCount + " 个文件");
      if (tel.outOfScopeCount) parts.push("越界 " + tel.outOfScopeCount);
    }
    return { id: task.id, phase, text: parts.join(" · "), alert: !!tel?.scopeBlocked || phase === "failed" || phase === "error" };
  });
}

// Local-only conversation. A pending proposal is bound to the current project and selection.
export function createCommandDock({ getState, api, navigate, applied }) {
  const form = byId("mini-form"), input = byId("mini-input"), send = byId("mini-send");
  const log = byId("mini-log"), target = byId("mini-target"), shortcuts = byId("mini-actions");
  const activity = node("div");
  activity.id = "mini-activity";
  activity.setAttribute("aria-live", "polite");
  target.after(activity);
  const dominoHost = node("div");
  dominoHost.id = "mini-domino";
  dominoHost.className = "domino-suggest-host";
  dominoHost.setAttribute("aria-live", "polite");
  dominoHost.hidden = true;
  activity.after(dominoHost);
  let domino;
  function renderDominoSuggestions() {
    const d = domino, s = getState();
    dominoHost.replaceChildren();
    dominoHost.hidden = true;
    if (!d || d.projectId !== s.currentProjectId) { domino = null; return; }
    d.tasks = d.tasks.map(item => s.tasks.find(t => t.id === item.id) || item)
      .filter(t => ["draft", "ready", "blocked"].includes(t.status));
    if (!d.tasks.length) { domino = null; return; }

    const card = node("div", "domino-suggest-card"), head = node("div", "domino-suggest-head");
    const title = node("span", "domino-suggest-title", "✨ 下游已解锁（" + d.tasks.length + "）· 一键派发建议");
    title.title = d.title ? "上游「" + d.title + "」完成后解锁" : title.textContent;
    const close = button("✕", () => { domino = null; renderDominoSuggestions(); }, "btn btn-ghost btn-xs");
    close.title = "关闭解锁建议";
    head.append(title, close);
    const list = node("div", "domino-suggest-list");
    card.append(head, list);
    const members = s.members.filter(m => m.kind !== "mcp" && m.enabled !== false && !m.hiddenCard);

    async function dispatch(task, memberId) {
      if (d !== domino || d.busy) return;
      d.busy = task.id;
      d.error = "";
      renderDominoSuggestions();
      try {
        await api("POST", "/api/tasks/" + encodeURIComponent(task.id) + "/assign-and-dispatch", { memberId, mode: "develop" });
        d.tasks = d.tasks.filter(t => t.id !== task.id);
        d.picker = "";
        if (getState().currentProjectId === d.projectId)
          await applied({ action: "dispatch", taskId: task.id }, "已一键派发新解锁任务「" + task.title + "」");
      } catch (err) {
        d.error = err.message || "一键派发失败";
      } finally {
        d.busy = "";
        renderDominoSuggestions();
      }
    }

    for (const task of d.tasks) {
      const item = node("div", "domino-suggest-item"), row = node("div", "domino-suggest-row");
      item.dataset.dominoTaskId = task.id;
      const name = node("span", "domino-suggest-name", task.title);
      name.title = task.title;
      const actions = node("div", "domino-suggest-actions");
      const bound = task.assignee && members.find(m => m.id === task.assignee || m.name === task.assignee);
      const label = d.busy === task.id ? "派发中…" : "一键派发" + (bound ? " @" + bound.name : "");
      const sendTask = button(label, () => {
        if (bound) return dispatch(task, bound.id);
        d.picker = d.picker === task.id ? "" : task.id;
        d.error = "";
        renderDominoSuggestions();
      }, "btn btn-xs btn-primary");
      sendTask.disabled = !!d.busy;
      actions.append(button("选中查看", () => navigate("select_task", { taskId: task.id }), "btn btn-ghost btn-xs"), sendTask);
      row.append(name, actions);
      item.append(row);
      if (d.picker === task.id) {
        const picker = node("div", "domino-member-picker", members.length ? "选择执行者：" : "暂无可用执行成员，请先在设置中启用 AI 客户端或点击「选中查看」。");
        for (const m of members.slice(0, 6)) {
          const pick = button("@" + m.name, () => dispatch(task, m.id));
          pick.disabled = !!d.busy;
          picker.append(pick);
        }
        item.append(picker);
      }
      list.append(item);
    }
    if (d.error) card.append(node("div", "domino-suggest-err", d.error));
    dominoHost.append(card);
    dominoHost.hidden = false;
  }
  function showDominoUnlocks({ projectId = getState().currentProjectId, completedTitle, unlockedTasks = [] } = {}) {
    if (!projectId || projectId !== getState().currentProjectId || !unlockedTasks.length) return;
    if (domino?.projectId !== projectId) domino = { projectId, tasks: [] };
    domino.title = completedTitle;
    domino.tasks = [...new Map([...domino.tasks, ...unlockedTasks].filter(t => t?.id).map(t => [t.id, t])).values()];
    renderDominoSuggestions();
  }
  let lastActivity = "";
  function syncActivity(state) {
    const rows = supervisionRows(state);
    const key = JSON.stringify(rows);
    if (key === lastActivity) return;
    lastActivity = key;
    activity.replaceChildren(...rows.map(({ id, phase, text, alert }) => {
      const line = node("div");
      line.dataset.activityTask = id;
      line.dataset.phase = phase;
      line.classList.toggle("is-alert", alert);
      line.textContent = line.title = text;
      return line;
    }));
  }
  let scope, selection, pending, busy = false, available = false, generation = 0, reportProject = "", reported = false;
  function bubble(text, type = "") {
    const row = node("div", type, text);
    log.append(row);
    if (log.childElementCount > 60) log.firstElementChild.remove();
    log.scrollTop = log.scrollHeight;
    return row;
  }
  function controls() {
    const disabled = !available || busy || Boolean(pending);
    input.disabled = send.disabled = disabled;
    send.textContent = busy ? "…" : "↑";
    shortcuts.querySelectorAll("button").forEach(b => b.disabled = disabled);
  }
  function cancel(id) {
    return api("POST", "/api/secretary/turn/" + encodeURIComponent(id) + "/cancel", {}).catch(() => {});
  }
  function syncWorkspaceReport(state) {
    const projectId = state.currentProjectId || "";
    if (projectId !== reportProject) { reportProject = projectId; reported = false; }
    if (!projectId || reported === true) return;
    const telemetry = state.telemetry;
    if (!telemetry) {
      if (!reported) bubble("正在核验当前工程、分支、改动与代码行数…", "mini-hint");
      reported = "pending";
      return;
    }
    if (telemetry.projectId !== projectId) return;
    if (telemetry.error) {
      reported = true;
      bubble(`工程核验失败：${telemetry.error}`, "mini-error");
      return;
    }
    const text = formatWorkspaceReport(telemetry, state.projects, projectId);
    if (!text) return;
    reported = true;
    const row = bubble(text, "mini-workspace-report");
    row.dataset.workspaceReport = projectId;
    for (const [action, label] of [["workspace_changes", "改动详情"], ["code_stats", "代码统计"]]) {
      const open = node("button", "btn btn-xs");
      open.dataset.workspaceView = action;
      open.textContent = label;
      open.addEventListener("click", () => navigate(action, { projectId }));
      row.append(open);
    }
  }
  function sync() {
    const s = getState(), cfg = s.secretaryConfig;
    syncActivity(s);
    renderDominoSuggestions();
    const task = s.tasks.find(t => t.id === s.selectedTaskId && t.projectId === s.currentProjectId);
    const project = s.projects.find(p => p.id === s.currentProjectId);
    const localReady = Boolean(cfg?.enabled && cfg.providerKind === "local" && cfg.local?.installed);
    available = Boolean(localReady || project);
    const label = !cfg ? "检测中" : !localReady && project ? "结构化核验" : cfg.externalApiEnabled ? "Lite 模式" : !cfg.local?.installed ? "未安装" :
      !cfg.enabled ? "已停用" : "Qwen3 · 本机";
    byId("mini-runtime").textContent = label;
    target.textContent = task ? "当前任务 · " + task.title : project?.name || "未选择工程";
    target.title = target.textContent;
    const next = s.currentProjectId;
    if (next !== scope || selection !== task?.id) {
      if (pending) cancel(pending);
      if (next !== scope) {
        scope = next;
        log.replaceChildren();
        input.value = "";
        bubble(localReady ? "可直接提问，或让我修改任务、分配成员。更改前会请你确认。" : project ?
          "可查工程清单、改动、任务进度和成员额度，也可打开账本。修改与派工需启用本机模型。" :
          cfg?.externalApiEnabled ? "Lite 模式下可使用工程核验，其他指令请使用多 AI 对话。" :
          "请在智能助手设置中启用本机模型。", "mini-hint");
      } else if (pending) {
        log.querySelector(".mini-confirm")?.remove();
        bubble("已切换任务，上一条待确认指令已取消。", "mini-hint");
      } else if (busy && log.lastElementChild?.classList.contains("mini-hint")) {
        log.lastElementChild.textContent = "已切换任务，忽略上一条指令。";
      }
      selection = task?.id;
      log.querySelectorAll(".mini-compare").forEach(c => c.remove());
      generation++;
      pending = null;
      busy = false;
    }
    syncWorkspaceReport(s);
    controls();
  }
  function confirmRow(row, data, token) {
    pending = data.turnId;
    const buttons = node("div", "mini-confirm");
    const finish = async accept => {
      if (busy || token !== generation || pending !== data.turnId) return;
      buttons.remove();
      row.querySelector(".mini-compare")?.remove();
      pending = null;
      if (!accept) {
        cancel(data.turnId);
        bubble("已取消", "mini-hint");
        controls();
        input.focus();
        return;
      }
      busy = true;
      controls();
      try {
        const result = await api("POST", "/api/secretary/turn/" + encodeURIComponent(data.turnId) + "/confirm", {});
        if (token !== generation) return;
        const done = { create: "已创建草稿", rename: "已修改标题", goal: "已更新目标", assign: "已绑定成员", dispatch: "已启动派工" };
        bubble(done[result.action]);
        await applied(result, done[result.action]);
      } catch (err) {
        if (token === generation) bubble(err.message, "mini-error");
      } finally {
        if (token === generation) { busy = false; controls(); input.focus(); }
      }
    };
    for (const accept of [true, false]) {
      const button = node("button", "btn btn-xs" + (accept ? " btn-primary" : ""), accept ? (data.command.action === "dispatch" ? "确认派工" : "确认") : "取消");
      button.addEventListener("click", () => finish(accept));
      buttons.append(button);
    }
    row.append(buttons);
    log.scrollTop = log.scrollHeight;
  }
  form.addEventListener("submit", async e => {
    e.preventDefault();
    const message = input.value.trim();
    if (!message || input.disabled) return;
    const insp = isInspirationTriggerText(message);
    if (insp.matched) {
      input.value = "";
      bubble(message, "mini-user");
      bubble(insp.seedText ? "已打开灵感窗口并带入你的想法。" : "已打开灵感窗口。");
      navigate("inspiration", { seedText: insp.seedText });
      return;
    }
    const s = getState(), token = generation;
    input.value = "";
    bubble(message, "mini-user");
    const row = bubble("正在理解指令…", "mini-hint");
    busy = true;
    controls();
    try {
      const result = await api("POST", "/api/secretary/turn", {
        projectId: s.currentProjectId || null, selectedTaskId: s.selectedTaskId || null,
        message, liveUiContext: { commandDock: true },
      });
      if (token !== generation) {
        if (result.pending) cancel(result.turnId);
        return;
      }
      row.className = result.workspaceReport ? "mini-workspace-report" : "";
      row.textContent = result.command.message;
      if (result.workspaceReport) row.dataset.workspaceQuery = result.workspaceReport.kind;
      if (result.dispatchCompare) {
        const id = result.turnId;
        row.append(comparisonCard(result, getState().members, async choice => {
          if (token !== generation || busy || (pending && pending !== id)) return;
          busy = true;
          controls();
          try {
            const picked = await api("POST", "/api/secretary/turn/" + encodeURIComponent(id) + "/select", { choice });
            if (token !== generation) return cancel(id);
            row.textContent = picked.command.message;
            confirmRow(row, picked, token);
          } catch (err) {
            if (token === generation) bubble(err.message, "mini-error");
          } finally {
            if (token === generation) { busy = false; controls(); }
          }
        }));
      }
      if (result.pending) confirmRow(row, result, token);
      else navigate(result.command.action);
    } catch (err) {
      if (token !== generation) return;
      row.textContent = err.message;
      row.className = "mini-error";
    } finally {
      if (token === generation) {
        busy = false;
        controls();
        log.scrollTop = log.scrollHeight;
        if (!pending && !document.querySelector(".modal-bg.open")) input.focus();
      }
    }
  });
  let compositionEnd = -Infinity;
  input.addEventListener("compositionend", () => { compositionEnd = performance.now(); });
  input.addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && performance.now() - compositionEnd > 220) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  shortcuts.addEventListener("click", e => {
    const text = e.target.dataset.example;
    if (!text || input.disabled) return;
    input.value = text;
    input.focus();
    if (text.endsWith("」")) input.setSelectionRange(text.length - 1, text.length - 1);
    if (text === "打开账本") form.requestSubmit();
    if (text.endsWith("@")) {
      const members = getState().members.filter(m => m.kind !== "mcp" && m.enabled !== false && !m.hiddenCard);
      const row = bubble(members.length ? "选择执行者 " : "请先在设置中添加执行成员。", "mini-hint");
      for (const member of members) {
        const b = node("button", "btn btn-xs", member.name);
        b.onclick = () => {
          if (input.disabled) return;
          input.value = text + member.name;
          input.focus();
          row.remove();
        };
        row.append(b);
      }
      log.scrollTop = log.scrollHeight;
    }
  });
  sync();
  return { sync, showDominoUnlocks };
}
