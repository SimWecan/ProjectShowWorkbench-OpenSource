import { isInspirationTriggerText } from "./inspirations.js";

const phaseLabels = {
  monitoring: "执行中", awaiting_send: "已粘贴，等待发送", awaiting_reply: "等待完整回复",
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
    const status = approvedBy === "direct_trust" ? "直接信任，已完成" : phaseLabels[phase] || task.status;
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
  const byId = id => document.getElementById(id);
  const form = byId("mini-form"), input = byId("mini-input"), send = byId("mini-send");
  const log = byId("mini-log"), target = byId("mini-target"), shortcuts = byId("mini-actions");
  const activity = document.createElement("div");
  activity.id = "mini-activity";
  activity.setAttribute("aria-live", "polite");
  target.after(activity);
  const dominoHost = document.createElement("div");
  dominoHost.id = "mini-domino";
  dominoHost.className = "domino-suggest-host";
  dominoHost.setAttribute("aria-live", "polite");
  dominoHost.hidden = true;
  activity.after(dominoHost);
  let dominoState = null; // { projectId, completedTaskId, completedTitle, tasks: [], pickerTaskId: "", dispatchingTaskId: "", error: "" }
  function renderDominoSuggestions() {
    const s = getState();
    if (!dominoState || dominoState.projectId !== s.currentProjectId) {
      dominoState = null;
      dominoHost.replaceChildren();
      dominoHost.hidden = true;
      return;
    }
    const eligible = new Set(["draft", "ready", "blocked"]);
    const liveTasks = dominoState.tasks
      .map((item) => s.tasks.find((t) => t.id === item.id) || item)
      .filter((t) => t && eligible.has(t.status));
    if (!liveTasks.length) {
      dominoState = null;
      dominoHost.replaceChildren();
      dominoHost.hidden = true;
      return;
    }
    dominoState.tasks = liveTasks;
    dominoHost.hidden = false;
    dominoHost.replaceChildren();

    const card = document.createElement("div");
    card.className = "domino-suggest-card";
    const head = document.createElement("div");
    head.className = "domino-suggest-head";
    const title = document.createElement("span");
    title.className = "domino-suggest-title";
    title.textContent = `✨ 下游已解锁（${liveTasks.length}）· 一键派发建议`;
    title.title = dominoState.completedTitle
      ? `上游「${dominoState.completedTitle}」完成后解锁`
      : title.textContent;
    const dismissBtn = document.createElement("button");
    dismissBtn.type = "button";
    dismissBtn.className = "btn btn-ghost btn-xs";
    dismissBtn.textContent = "✕";
    dismissBtn.title = "关闭解锁建议";
    dismissBtn.addEventListener("click", () => {
      dominoState = null;
      renderDominoSuggestions();
    });
    head.append(title, dismissBtn);
    card.append(head);

    const list = document.createElement("div");
    list.className = "domino-suggest-list";
    const runnableMembers = (s.members || []).filter((m) => m.kind !== "mcp" && m.enabled !== false);

    async function dispatchUnlockedTask(task, memberId) {
      if (!dominoState || dominoState.dispatchingTaskId) return;
      dominoState.dispatchingTaskId = task.id;
      dominoState.error = "";
      renderDominoSuggestions();
      try {
        await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/assign-and-dispatch`, {
          memberId,
          mode: "develop",
        });
        if (dominoState) {
          dominoState.tasks = dominoState.tasks.filter((item) => item.id !== task.id);
          dominoState.dispatchingTaskId = "";
          dominoState.pickerTaskId = "";
        }
        renderDominoSuggestions();
        await applied({ action: "dispatch", taskId: task.id }, `已一键派发新解锁任务「${task.title}」`);
      } catch (err) {
        if (dominoState) {
          dominoState.dispatchingTaskId = "";
          dominoState.error = err?.message || "一键派发失败";
          renderDominoSuggestions();
        }
      }
    }

    for (const task of liveTasks) {
      const item = document.createElement("div");
      item.className = "domino-suggest-item";
      item.dataset.dominoTaskId = task.id;
      const row = document.createElement("div");
      row.className = "domino-suggest-row";
      const name = document.createElement("span");
      name.className = "domino-suggest-name";
      name.textContent = task.title;
      name.title = task.title;

      const actions = document.createElement("div");
      actions.className = "domino-suggest-actions";

      const viewBtn = document.createElement("button");
      viewBtn.type = "button";
      viewBtn.className = "btn btn-ghost btn-xs";
      viewBtn.textContent = "选中查看";
      viewBtn.addEventListener("click", () => navigate("select_task", { taskId: task.id }));

      const boundMember = task.assignee
        ? runnableMembers.find((m) => m.id === task.assignee || m.name === task.assignee)
        : null;
      const isDispatching = dominoState.dispatchingTaskId === task.id;
      const dispatchBtn = document.createElement("button");
      dispatchBtn.type = "button";
      dispatchBtn.className = "btn btn-xs btn-primary";
      dispatchBtn.disabled = Boolean(dominoState.dispatchingTaskId);
      dispatchBtn.textContent = isDispatching
        ? "派发中…"
        : boundMember ? `一键派发 @${boundMember.name}` : "一键派发";
      dispatchBtn.addEventListener("click", () => {
        if (boundMember) {
          dispatchUnlockedTask(task, boundMember.id);
        } else if (dominoState) {
          dominoState.pickerTaskId = dominoState.pickerTaskId === task.id ? "" : task.id;
          dominoState.error = "";
          renderDominoSuggestions();
        }
      });

      actions.append(viewBtn, dispatchBtn);
      row.append(name, actions);
      item.append(row);

      if (dominoState.pickerTaskId === task.id) {
        const picker = document.createElement("div");
        picker.className = "domino-member-picker";
        if (!runnableMembers.length) {
          picker.textContent = "暂无可用执行成员，请先在设置中启用 AI 客户端或点击「选中查看」。";
        } else {
          const hint = document.createElement("span");
          hint.textContent = "选择执行者：";
          picker.append(hint);
          for (const member of runnableMembers.slice(0, 6)) {
            const mb = document.createElement("button");
            mb.type = "button";
            mb.className = "btn btn-xs";
            mb.textContent = `@${member.name}`;
            mb.disabled = Boolean(dominoState.dispatchingTaskId);
            mb.addEventListener("click", () => dispatchUnlockedTask(task, member.id));
            picker.append(mb);
          }
        }
        item.append(picker);
      }

      list.append(item);
    }

    card.append(list);
    if (dominoState.error) {
      const errEl = document.createElement("div");
      errEl.className = "domino-suggest-err";
      errEl.textContent = dominoState.error;
      card.append(errEl);
    }
    dominoHost.append(card);
  }
  function showDominoUnlocks({ projectId, completedTaskId, completedTitle, unlockedTasks = [] } = {}) {
    const s = getState();
    const pid = projectId || s.currentProjectId;
    if (!pid || pid !== s.currentProjectId || !unlockedTasks.length) return;
    const existing = dominoState && dominoState.projectId === pid ? dominoState.tasks : [];
    const merged = new Map(existing.map((t) => [t.id, t]));
    for (const t of unlockedTasks) {
      if (t?.id) merged.set(t.id, t);
    }
    dominoState = {
      projectId: pid,
      completedTaskId: completedTaskId || "",
      completedTitle: completedTitle || "",
      tasks: [...merged.values()],
      pickerTaskId: "",
      dispatchingTaskId: "",
      error: "",
    };
    renderDominoSuggestions();
  }
  let lastActivity = "";
  function syncActivity(state) {
    const rows = supervisionRows(state);
    const key = JSON.stringify(rows);
    if (key === lastActivity) return;
    lastActivity = key;
    activity.replaceChildren(...rows.map(({ id, phase, text, alert }) => {
      const line = document.createElement("div");
      line.dataset.activityTask = id;
      line.dataset.phase = phase;
      line.classList.toggle("is-alert", alert);
      line.textContent = line.title = text;
      return line;
    }));
  }
  let scope, selection, pending, busy = false, available = false, generation = 0;
  function bubble(text, type = "") {
    const row = document.createElement("div");
    row.className = type;
    row.textContent = text;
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
  function sync() {
    const s = getState(), cfg = s.secretaryConfig;
    syncActivity(s);
    renderDominoSuggestions();
    const task = s.tasks.find(t => t.id === s.selectedTaskId && t.projectId === s.currentProjectId);
    const project = s.projects.find(p => p.id === s.currentProjectId);
    available = Boolean(cfg?.enabled && cfg.providerKind === "local" && cfg.local?.installed);
    const label = !cfg ? "检测中" : cfg.externalApiEnabled ? "Lite 模式" : !cfg.local?.installed ? "未安装" :
      !cfg.enabled ? "已停用" : "Qwen3 · 本机";
    byId("mini-runtime").textContent = label;
    target.textContent = task ? "当前任务 · " + task.title : project?.name || "未选择工程";
    target.title = target.textContent;
    const next = JSON.stringify([s.currentProjectId, label]);
    if (next !== scope || selection !== task?.id) {
      if (pending) cancel(pending);
      if (next !== scope) {
        scope = next;
        log.replaceChildren();
        input.value = "";
        bubble(available ? "可直接提问，或让我修改任务、分配成员。更改前会请你确认。" :
          cfg?.externalApiEnabled ? "本机指令窗在 Lite 模式下不可用。请使用多 AI 对话。" :
          "请在智能助手设置中启用本机模型。", "mini-hint");
      } else if (pending) {
        log.querySelector(".mini-confirm")?.remove();
        bubble("已切换任务，上一条待确认指令已取消。", "mini-hint");
      } else if (busy && log.lastElementChild?.classList.contains("mini-hint")) {
        log.lastElementChild.textContent = "已切换任务，忽略上一条指令。";
      }
      selection = task?.id;
      generation++;
      pending = null;
      busy = false;
    }
    controls();
  }
  function confirmRow(row, data, token) {
    pending = data.turnId;
    const buttons = document.createElement("div");
    buttons.className = "mini-confirm";
    const finish = async accept => {
      if (busy || token !== generation || pending !== data.turnId) return;
      buttons.remove();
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
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn btn-xs" + (accept ? " btn-primary" : "");
      button.textContent = accept ? (data.command.action === "dispatch" ? "确认派工" : "确认") : "取消";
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
      row.className = "";
      row.textContent = result.command.message;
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
      const members = getState().members.filter(m => m.kind !== "mcp" && m.enabled !== false);
      const row = bubble(members.length ? "选择执行者 " : "请先在设置中添加执行成员。", "mini-hint");
      for (const member of members) {
        const b = document.createElement("button");
        b.className = "btn btn-xs";
        b.textContent = member.name;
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
