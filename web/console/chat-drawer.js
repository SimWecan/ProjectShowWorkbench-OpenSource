import { byId, node, onClick, fmtClock } from "./dom.js";

export function createChatDrawer({
  state, api, workspace, setStatus, applyPanels, renderIcon, renderSecretaryCard,
  openAccessibilityPrompt, refreshGuiBridgeStatus, refreshProjectData, refreshInteractions,
  getPreviewPath, getInspiration,
}) {
  const chatWindow = byId("classic-chat");
  const chatLaunch = byId("chat-launch");
  const unread = byId("chat-unread");
  const chatViewport = byId("chat-viewport");
  const chatLog = byId("chat-log");
  const cmdMode = byId("cmd-mode");
  const guiSendMode = byId("gui-send-mode");
  const cmdInput = byId("cmd-input");
  const cmdSuggest = byId("cmd-suggest");
  const btnSecDelegate = byId("btn-sec-delegate");
  const queueDock = byId("queue-dock");
  const queueList = byId("queue-list");
  const queueTitle = byId("queue-title");
  const btnQueueClear = byId("btn-queue-clear");
  const btnStopRun = byId("btn-stop-run");
  const runPill = byId("run-pill");
  const btnSendKeyMode = byId("btn-send-key-mode");
  const btnSend = byId("cmd-send");

  let acSeq = 0;
  let acItems = [];
  let acActiveIdx = 0;
  let acRange = null;
  let busyTicker = null;
  let sendKeyMode = "mod_enter"; // "mod_enter" | "enter"
  let isImeComposing = false;
  let lastImeEndAt = 0;
  let lastSendAt = 0;

  try {
    const savedMode = localStorage.getItem("ps-send-key-mode");
    if (savedMode === "enter" || savedMode === "mod_enter") sendKeyMode = savedMode;
  } catch {}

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

  function focusChatInput() {
    if (!state.chatOpen || state.minimized.composer) setChatCollapsed(false);
    byId("cmd-input")?.focus();
  }

  function foldChat() {
    setChatCollapsed(true);
    chatLaunch.focus();
  }

  onClick(chatLaunch, focusChatInput);
  onClick(byId("chat-fold"), foldChat);
  onClick(byId("chat-expand"), (e) => {
    e.currentTarget.setAttribute("aria-pressed", String(chatWindow.classList.toggle("large")));
  });
  chatWindow.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented && !e.isComposing) {
      e.stopPropagation();
      foldChat();
    }
  });

  onClick(byId("btn-clear-chat"), async () => {
    try {
      await api("DELETE", `/api/messages${state.currentProjectId ? `?projectId=${encodeURIComponent(state.currentProjectId)}` : ""}`);
      state.messages = [];
      state.queue = state.queue.filter((item) => item.projectId !== state.currentProjectId);
      renderQueue();
      renderChatLog();
      setStatus("已清空当前对话记录。");
    } catch (err) {
      setStatus(`清空失败：${err.message}`);
    }
  });

  function createAvatarForMessage(m) {
    const av = node("div", "msg-avatar");
    const member = m.memberId ? state.members.find((x) => x.id === m.memberId) : null;
    if (member) {
      renderIcon(av, member);
    } else {
      const img = node("img");
      img.src = "/brand/logo-64.png";
      img.alt = "ProjectShow";
      av.append(img);
    }
    return av;
  }

  function renderChatLog() {
    chatLog.textContent = "";
    const pending = state.pendingChats.filter((item) => item.projectId === state.currentProjectId);
    if (!state.messages.length && !pending.length) {
      const empty = node("div", "chat-empty");
      const logo = node("img");
      logo.src = "/brand/logo-256.png";
      logo.alt = "ProjectShow";
      const title = node("h1", null, "ProjectShow · 多 AI 协同指挥台");
      const desc = node("p", null, "不切换软件即可直接向本机独立桌面 GUI、CLI 与 API Key 智能体发信并获取回复。在下方输入 @ 呼出智能体（↓/↑ 切换 · Tab 选中）。");

      const chips = node("div", "starter-chips");
      const workers = state.members.filter((m) => m.enabled !== false && m.kind !== "mcp" && !m.hiddenCard);
      const starters = workers.length ? [
        `@${workers[0].name} 帮我生成工程树`,
        `@${(workers[1] || workers[0]).name} 帮我修改工程树`,
        `@${workers[0].name} 你好`,
      ] : [];
      starters.push("@新功能 ");
      starters.forEach((txt) => {
        const b = node("button", "starter-chip", txt.trim());
        onClick(b, () => {
          const inp = byId("cmd-input");
          inp.value = txt;
          focusChatInput();
        });
        chips.append(b);
      });

      empty.append(logo, title, desc, chips);
      chatLog.append(empty);
      return;
    }

    state.messages.forEach((m) => {
      const cls = !m.ok ? "error" : (m.role === "user" ? "user" : "assistant");
      const row = node("div", `chat-msg ${cls}`);

      if (m.role !== "user") {
        row.append(createAvatarForMessage(m));
      }

      const item = node("div", "chat-bubble");

      const meta = node("div", "chat-meta");
      const left = node("strong", null, m.sender || m.role);
      const right = node("span", null, `${fmtClock(m.createdAt, true)}${typeof m.latencyMs === "number" ? ` · ${m.latencyMs}ms` : ""}`);
      meta.append(left, right);

      const body = node("div", "chat-body", m.text);
      item.append(meta, body);

      if (m.role === "user") {
        const recallRow = node("div", "actions-row");
        recallRow.style.marginTop = "4px";
        const recallBtn = node("button", "btn btn-ghost btn-xs recall-btn", "撤回");
        recallBtn.title = "撤回这条消息：正在执行时会先停止，并移除同回合 AI 回复";
        recallBtn.setAttribute("aria-label", `撤回消息：${String(m.text || "").slice(0, 24)}`);
        onClick(recallBtn, () => { recallSentMessage(m); });
        recallRow.append(recallBtn);
        item.append(recallRow);
      }

      if (m.secretaryCard) {
        item.append(renderSecretaryCard(m.secretaryCard, m));
      }

      if (m.treeSync?.applied && state.currentProjectId) {
        const treeActions = node("div", "actions-row");
        treeActions.style.marginTop = "4px";
        const viewBtn = node("button", "btn btn-xs btn-primary", `查看工程树 HTML (${m.treeSync.taskCount} 节点)`);
        onClick(viewBtn, () => {
          window.open(`/api/projects/${encodeURIComponent(m.treeSync.projectId || state.currentProjectId)}/tree/html`, "_blank");
        });
        const reimportBtn = node("button", "btn btn-xs", "从 HTML 重新同步任务树");
        onClick(reimportBtn, async () => {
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
        item.append(treeActions);
      }

      const pushGuiPrompt = async (m, busyMsg, okMsg, errPrefix, handleSuppressed = false) => {
        try {
          setStatus(busyMsg);
          const resp = await fetch(`/api/members/${encodeURIComponent(m.memberId)}/gui-push`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ prompt: m.readyPrompt, autoSend: guiSendMode.value !== "paste", projectId: state.currentProjectId || null }),
          });
          const res = await resp.json();
          if (res.replyMessage) upsertChatMessage(res.replyMessage);
          if (handleSuppressed && res.suppressed) setStatus("已静默推送，后台正在监测任务结束并自动过滤无意义中间内容，完成后将自动回传。");
          else setStatus(res.ok ? okMsg : `无切窗推送未完成：${res.error || "请检查辅助功能授权"}`);
          refreshGuiBridgeStatus();
        } catch (err) { setStatus(`${errPrefix}：${err.message}`); }
      };

      if ((m.channel === "gui_bridge" || m.channel === "gui_handoff") && m.memberId) {
        const actions = node("div", "actions-row");
        actions.style.marginTop = "4px";
        if (m.needsAccessibility) {
          const permBtn = node("button", "btn btn-xs btn-warn", "开启辅助功能授权");
          onClick(permBtn, openAccessibilityPrompt);
          actions.append(permBtn);
        }
        const isReturnedContent = Boolean(m.ok && !m.needsAccessibility && m.delivery !== "ax_pasted_only" && m.delivery !== "ax_failed");
        if (m.readyPrompt && !isReturnedContent && (!m.ok || m.needsAccessibility)) {
          const retryBtn = node("button", "btn btn-xs btn-primary", "重试无切窗推送");
          onClick(retryBtn, () => pushGuiPrompt(m, "正在后台无切窗推送并等待 GUI 回复…", "已完成后台无切窗推送与回传。", "重试推送失败", true));
          actions.append(retryBtn);
        }
        const pullBtn = node("button", "btn btn-xs", "无切窗拉取最新回复");
        onClick(pullBtn, async () => {
          try {
            setStatus("正在后台静默读取目标 GUI 窗口最新回复…");
            const res = await api("POST", `/api/members/${encodeURIComponent(m.memberId)}/gui-read`, { projectId: state.currentProjectId || null });
            if (res.suppressed || !res.message) setStatus("后台判定 GUI 任务尚未结束或暂无有效正文，已过滤无意义内容。");
            else {
              upsertChatMessage(res.message);
              if (res.treeSync?.applied) { await refreshProjectData(); setStatus(`已无切窗拉取最新有效回复，并同步任务树 ${res.treeSync.taskCount} 个节点。`); }
              else setStatus(`已无切窗拉取最新有效回复（${res.latencyMs || 0}ms）。`);
            }
          } catch (err) { setStatus(`拉取失败：${err.message}`); }
        });
        const openBtn = node("button", "btn btn-xs", "切到窗口查看");
        onClick(openBtn, async () => {
          try { await api("POST", `/api/members/${encodeURIComponent(m.memberId)}/launch`, {}); setStatus("已切换到对应桌面客户端窗口。"); }
          catch (err) { setStatus(`切换窗口失败：${err.message}`); }
        });
        actions.append(pullBtn, openBtn);
        item.append(actions);
      } else if (!m.ok && m.memberId && m.readyPrompt) {
        const actions = node("div", "actions-row");
        actions.style.marginTop = "4px";
        const guiBtn = node("button", "btn btn-xs btn-primary", "无切窗推送至桌面 GUI 并获取回复");
        onClick(guiBtn, () => pushGuiPrompt(m, "正在后台无切窗推送至桌面 GUI 并等待回复…", "已完成无切窗推送并回传结果。", "无切窗 GUI 推送失败"));
        actions.append(guiBtn);
        item.append(actions);
      }

      row.append(item);
      chatLog.append(row);
    });

    pending.forEach((p) => {
      const row = node("div", "chat-msg pending");
      const av = node("div", "msg-avatar");
      const img = node("img");
      img.src = "/brand/logo-64.png";
      img.alt = "ProjectShow";
      av.append(img);

      const item = node("div", "chat-bubble");
      const meta = node("div", "chat-meta");
      const left = node("strong", null, p.label);
      meta.append(left);
      const body = node("div", "chat-body", "正在真实调用本机客户端 / API 等待响应，请稍候…");
      item.append(meta, body);

      if (p.commandId && state.inflight && p.commandId === state.inflight.commandId) {
        const actions = node("div", "actions-row");
        actions.style.marginTop = "4px";
        const stopBtn = node("button", "btn btn-xs stop-btn", state.inflight.stopping ? "停止中…" : "停止");
        stopBtn.disabled = Boolean(state.inflight.stopping);
        onClick(stopBtn, () => { stopActiveRun(); });
        actions.append(stopBtn);
        item.append(actions);
      }

      row.append(av, item);
      chatLog.append(row);
    });

    if (chatViewport) {
      chatViewport.scrollTop = chatViewport.scrollHeight;
    }
  }

  async function refreshMessages() {
    const id = state.currentProjectId;
    const q = id ? `?projectId=${encodeURIComponent(id)}` : "";
    const res = await workspace.get(`/api/messages${q}`);
    if (!res || id !== state.currentProjectId) return;
    state.messages = res.messages || [];
    renderChatLog();
  }

  function upsertChatMessage(rec) {
    if (!rec || !rec.id) return;
    if (rec.projectId && rec.projectId !== state.currentProjectId) return;
    if (state.messages.some((x) => x.id === rec.id)) return;
    state.messages.push(rec);
    if (state.messages.length > 100) state.messages = state.messages.slice(-100);
    if (!state.chatOpen) {
      unread.hidden = false;
      unread.textContent = String(Number(unread.textContent) + 1);
    }
    renderChatLog();
  }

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
    const val = cmdInput.value, caret = typeof cmdInput.selectionStart === "number" ? cmdInput.selectionStart : val.length;
    const match = val.slice(0, caret).match(/(?:^|[^A-Za-z0-9._-])@([^\s@]*)$/);
    if (!match) return closeAtSuggest();
    const q = match[1], atPos = caret - q.length - 1, seq = ++acSeq;
    try {
      const ac = await api("GET", `/api/command/autocomplete?q=${encodeURIComponent(q)}`);
      if (seq !== acSeq) return;
      const items = [
        ...ac.localClients.map((x) => ({ ins: x.insert, lbl: `${x.insert.trim()} (${x.tier})` })),
        ...ac.apiMembers.map((x) => ({ ins: x.insert, lbl: `${x.insert.trim()} (API·${x.model})` })),
        ...ac.commands.map((x) => ({ ins: `${x.command} `, lbl: `${x.command} · ${x.label}` })),
      ];
      if (!items.length) return closeAtSuggest();
      acItems = items; acRange = { atPos, caret }; acActiveIdx = 0; cmdSuggest.textContent = "";
      items.forEach((it, idx) => {
        const b = node("button", `btn btn-xs ac-item${idx === 0 ? " active" : ""}`, it.lbl);
        b.setAttribute("aria-selected", String(idx === 0));
        b.addEventListener("mouseenter", () => highlightAtItem(idx));
        b.addEventListener("mousedown", (e) => e.preventDefault());
        onClick(b, () => applyAtSelection(idx));
        cmdSuggest.append(b);
      });
      cmdSuggest.append(node("span", "suggest-hint", "↓/↑ 切换 · Tab / Enter 选中 · Esc 关闭"));
      cmdSuggest.classList.add("open");
    } catch { closeAtSuggest(); }
  }

  cmdInput.addEventListener("input", updateAtSuggest);
  onClick(cmdInput, updateAtSuggest);
  cmdInput.addEventListener("keyup", (e) => { if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) updateAtSuggest(); });

  function syncDelegateBtnUi() {
    if (!btnSecDelegate) return;
    btnSecDelegate.setAttribute("aria-pressed", String(Boolean(state.delegateOnce || state.delegateSticky)));
    btnSecDelegate.textContent = state.delegateSticky ? "持续放权中" : state.delegateOnce ? "已放权本次" : "放权本次";
  }

  onClick(btnSecDelegate, (e) => {
    if (e.shiftKey) {
      state.delegateSticky = !state.delegateSticky; state.delegateOnce = false; syncDelegateBtnUi();
      setStatus(state.delegateSticky ? "已锁定本会话「持续放权」：无 @ 指令将授权智能助手自动编排（显式 @成员 仍 0ms 直通）。" : "已退出持续放权，恢复默认档位。");
      return;
    }
    if (state.delegateSticky) { state.delegateSticky = false; state.delegateOnce = false; }
    else state.delegateOnce = !state.delegateOnce;
    syncDelegateBtnUi();
  });

  const newCommandId = () => `cmd_${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 8)}`;

  function renderBusyUi() {
    const inf = state.inflight;
    btnStopRun?.classList.toggle("hidden", !inf);
    runPill?.classList.toggle("hidden", !inf);
    if (inf) {
      const sec = Math.max(0, Math.floor((Date.now() - inf.startedAt) / 1000));
      runPill.textContent = `${inf.stopping ? "停止中" : "运行中"} · ${sec}s · ${inf.label}`;
      runPill.classList.toggle("stopping", Boolean(inf.stopping));
      if (btnStopRun) { btnStopRun.textContent = inf.stopping ? "停止中…" : "停止"; btnStopRun.disabled = Boolean(inf.stopping); }
      if (!busyTicker) busyTicker = setInterval(() => { if (!state.inflight) { clearInterval(busyTicker); busyTicker = null; } renderBusyUi(); }, 1000);
    } else if (busyTicker) { clearInterval(busyTicker); busyTicker = null; }
    const sendBtn = byId("cmd-send");
    if (sendBtn) sendBtn.textContent = inf ? "排队发送" : (sendKeyMode === "enter" ? "发送 ↵" : "发送 ⌘↵");
    btnQueueClear?.classList.toggle("hidden", !state.queue.length);
  }

  function renderQueue() {
    if (!queueDock) return;
    queueDock.classList.toggle("hidden", !state.queue.length);
    queueTitle.textContent = `排队中 ${state.queue.length} 条 · 当前请求结束后按顺序自动发送`;
    queueList.textContent = "";
    state.queue.forEach((item, idx) => {
      const chip = node("div", "queue-chip"), project = state.projects.find((p) => p.id === item.projectId);
      const text = node("span", "q-text", (item.projectId === state.currentProjectId ? "" : `「${project?.name || "其他工程"}」`) + item.text);
      const recall = node("button", "btn btn-ghost btn-xs", "撤回");
      recall.setAttribute("aria-label", `撤回第 ${idx + 1} 条排队消息`);
      onClick(recall, () => recallQueuedMessage(item.id));
      chip.append(node("span", "q-index", `${idx + 1}`), text, recall);
      queueList.append(chip);
    });
    btnQueueClear?.classList.toggle("hidden", !state.queue.length);
  }

  function enqueueMessage(text, { delegationRequested = false } = {}) {
    state.queue.push({
      projectId: state.currentProjectId, selectedTaskId: state.selectedTaskId, mode: cmdMode.value,
      guiAutoSend: guiSendMode.value !== "paste", id: `q_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      text, delegationRequested: Boolean(delegationRequested), createdAt: Date.now(),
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
    inf.stopping = true; renderBusyUi();
    try {
      await api("POST", inf.secretaryTurnId ? `/api/secretary/turn/${encodeURIComponent(inf.secretaryTurnId)}/cancel` : `/api/command/${encodeURIComponent(inf.commandId)}/stop`, {});
      setStatus("已发出停止请求，正在中断底层 API / CLI / GUI 调用…");
    } catch (err) { inf.stopping = false; renderBusyUi(); setStatus(`停止失败：${err.message}`); }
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

  onClick(btnStopRun, () => { stopActiveRun(); });
  onClick(btnQueueClear, () => { clearQueuedMessages(); });

  async function dispatchMessage(msg, {
    delegationRequested = false,
    commandId = "",
    projectId = state.currentProjectId,
    selectedTaskId = state.selectedTaskId,
    mode = cmdMode.value,
    guiAutoSend = guiSendMode.value !== "paste",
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
          setStatus("🛡 已在右侧「审批中心」生成成果审批单，审批通过后工程树将标为 ✅ 完成。");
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

    const insp = getInspiration?.() || {};
    const inspMatch = insp.triggerFn
      ? insp.triggerFn(msg)
      : (/^(?:\/?灵感|@灵感|记录灵感|灵感记录)(?:$|[\s,，:：])/i.test(msg)
          ? { matched: true, seedText: msg.replace(/^(?:\/?灵感|@灵感|记录灵感|灵感记录)[\s,，:：]*/i, "").trim() }
          : { matched: false, seedText: "" });
    if (inspMatch?.matched) {
      cmdInput.value = "";
      await insp.ready;
      getInspiration?.()?.controller?.open({ seedText: inspMatch.seedText });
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

  function syncSendKeyUi() {
    const isMod = sendKeyMode === "mod_enter";
    if (btnSendKeyMode) {
      btnSendKeyMode.textContent = isMod ? "⌘↵ 发送" : "↵ 直接发送";
      btnSendKeyMode.classList.toggle("btn-primary", isMod);
    }
    const settingsSendSel = byId("settings-send-key-mode");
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

  onClick(btnSendKeyMode, () => {
    setSendKeyMode(sendKeyMode === "mod_enter" ? "enter" : "mod_enter");
  });
  byId("settings-send-key-mode")?.addEventListener("change", (e) => {
    setSendKeyMode(e.target.value);
  });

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

  onClick(btnSend, guardedSendCmd);
  cmdInput.addEventListener("keydown", (e) => {
    if (isImeComposing || e.isComposing || e.keyCode === 229) return;
    const justEndedIme = Date.now() - lastImeEndAt < 220;
    if (cmdSuggest.classList.contains("open") && acItems.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); highlightAtItem(acActiveIdx + (e.key === "ArrowDown" ? 1 : -1)); return; }
      if (e.key === "Tab") { e.preventDefault(); if (e.shiftKey) highlightAtItem(acActiveIdx - 1); else applyAtSelection(acActiveIdx); return; }
      if (e.key === "Enter" && !justEndedIme) { e.preventDefault(); applyAtSelection(acActiveIdx); return; }
      if (e.key === "Escape") { e.preventDefault(); closeAtSuggest(); return; }
    }
    if (e.key === "Enter" && !justEndedIme) {
      if (sendKeyMode === "mod_enter" ? (e.metaKey || e.ctrlKey) : !e.shiftKey) { e.preventDefault(); guardedSendCmd(); }
    }
  });

  return {
    focusChatInput,
    foldChat,
    setChatCollapsed,
    renderChatLog,
    refreshMessages,
    upsertChatMessage,
    closeAtSuggest,
    renderQueue,
    renderBusyUi,
    syncDelegateBtnUi,
    stopActiveRun,
    recallSentMessage,
    enqueueMessage,
    dispatchMessage,
    sendCmd,
  };
}
