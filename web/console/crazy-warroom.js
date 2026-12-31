import { node, button, byId, onClick, fmtClock, fmtTokens } from "./dom.js";

export const CRAZY_ROLE_META = Object.freeze([
  { id: "chair", label: "Chair · 主席", desc: "拆分任务与首决锁定" },
  { id: "worker", label: "Worker · 执行", desc: "隔离 Worktree 实施" },
  { id: "critic", label: "Critic · 评审", desc: "预检核验与 VERDICT" },
  { id: "chronicler", label: "Chronicler · 记录", desc: "复盘摘要与交接" },
]);

const STATUS_LABELS = Object.freeze({ running: "运行中", completed: "沙箱已完成", halted: "硬护栏熔断", stopped: "已紧急刹车", failed: "执行异常" });

export function filterEligibleCrazyMembers(members = []) {
  const eligible = [], excludedGui = [], excludedDisabled = [];
  for (const m of Array.isArray(members) ? members : []) {
    if (!m?.id) continue;
    const kind = String(m.kind || "").toLowerCase();
    if (kind === "gui") excludedGui.push(m);
    else if (m.enabled === false) excludedDisabled.push(m);
    else if (["api", "cli", "mcp"].includes(kind)) eligible.push(m);
  }
  return { eligible, excludedGui, excludedDisabled };
}

export function validateGuardrailConfig(raw = {}, members = []) {
  const errors = [], goal = String(raw.goal || "").trim();
  if (!goal) errors.push("请填写疯狂模式的目标方向。");
  const maxRounds = Number(raw.maxRounds ?? 6), maxTokens = Number(raw.maxTokens ?? 150000);
  const maxCostUsd = Number(raw.maxCostUsd ?? 5), thrashingMaxReturns = Number(raw.thrashingMaxReturns ?? 2);
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 50) errors.push("最大轮次须为 1–50 的整数。");
  if (!Number.isFinite(maxTokens) || maxTokens < 100 || maxTokens > 10_000_000) errors.push("Token 预算上限须在 100 至 10,000,000 之间。");
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0.01 || maxCostUsd > 500) errors.push("费用上限（USD）须在 0.01 至 500 之间。");
  if (!Number.isInteger(thrashingMaxReturns) || thrashingMaxReturns < 1 || thrashingMaxReturns > 20) errors.push("文件震荡熔断阈值须为 1–20 的整数。");

  const byIdMap = new Map((Array.isArray(members) ? members : []).map((m) => [m.id, m])), roles = {};
  if (raw.roles && typeof raw.roles === "object") {
    for (const meta of CRAZY_ROLE_META) {
      const mid = String(raw.roles[meta.id] || "").trim();
      if (!mid) continue;
      const found = byIdMap.get(mid);
      if (found && String(found.kind || "").toLowerCase() === "gui") errors.push(`角色 ${meta.label} 禁止绑定 kind=gui 成员（@${found.name || mid}）。`);
      else roles[meta.id] = mid;
    }
  }
  if (errors.length) return { ok: false, errors, payload: null };
  const split = (v, re) => String(v || "").split(re).map((s) => s.trim()).filter(Boolean);
  const allowedPaths = Array.isArray(raw.allowedPaths) ? raw.allowedPaths : split(raw.allowedPathsText, /[\n,]+/);
  const verifyCommands = Array.isArray(raw.verifyCommands) ? raw.verifyCommands : split(raw.verifyCommandsText, /\r?\n/);
  return {
    ok: true, errors: [],
    payload: {
      goal,
      ...(raw.taskId ? { taskId: String(raw.taskId).trim() } : {}),
      ...(Object.keys(roles).length ? { roles } : {}),
      ...(allowedPaths.length ? { allowedPaths } : {}),
      ...(verifyCommands.length ? { verifyCommands } : {}),
      guardrails: { maxRounds, maxTokens: Math.floor(maxTokens), maxCostUsd: Number(maxCostUsd.toFixed(4)), thrashingMaxReturns },
    },
  };
}

export function groupMessagesByTopic(messages = [], topicsMeta = []) {
  const byTopic = new Map(), metaMap = new Map((Array.isArray(topicsMeta) ? topicsMeta : []).map((t) => [t.topicId, t]));
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg?.topicId) continue;
    let group = byTopic.get(msg.topicId);
    if (!group) {
      const m = metaMap.get(msg.topicId);
      group = { topicId: msg.topicId, decided: Boolean(m?.decided), winningDecision: null, latestVerdict: m?.latestVerdict || null, countsByType: { PROPOSAL: 0, CHALLENGE: 0, DECISION: 0, CLAIM: 0, EVIDENCE: 0, VERDICT: 0 }, messages: [], lastActivityAt: msg.createdAt || "" };
      byTopic.set(msg.topicId, group);
    }
    group.messages.push(msg);
    if (msg.type && Object.hasOwn(group.countsByType, msg.type)) group.countsByType[msg.type] += 1;
    if (msg.type === "DECISION" && !group.winningDecision) {
      group.decided = true;
      group.winningDecision = { id: msg.id, sender: msg.sender, answer: msg.decisionAnswer ?? msg.payload?.answer ?? msg.text, createdAt: msg.createdAt };
    }
    if (msg.type === "VERDICT") group.latestVerdict = { id: msg.id, sender: msg.sender, outcome: msg.payload?.outcome || null, text: msg.text, createdAt: msg.createdAt };
    if (String(msg.createdAt || "") >= String(group.lastActivityAt || "")) group.lastActivityAt = msg.createdAt || "";
  }
  return [...byTopic.values()].sort((a, b) => String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)));
}

export function deriveRoleCards(session, members = []) {
  const byIdMap = new Map((Array.isArray(members) ? members : []).map((m) => [m.id, m]));
  const lastRound = session?.rounds?.length ? session.rounds.at(-1) : null;
  const activeRole = session?.status !== "running" ? "" : !lastRound?.chair ? "chair" : !lastRound.worker ? "worker" : !lastRound.critic ? "critic" : "chronicler";
  const activeLabels = { chair: "拆分决策中", worker: "沙箱执行中", critic: "预检评审中", chronicler: "记录中" };
  return CRAZY_ROLE_META.map((meta) => {
    const bound = session?.roles?.[meta.id] || null, live = bound?.id ? byIdMap.get(bound.id) : null;
    const st = session?.status;
    let state = "idle", stateLabel = "待命";
    if (st === "running") { state = activeRole === meta.id ? "active" : "online"; stateLabel = activeRole === meta.id ? activeLabels[meta.id] : "在线值守"; }
    else if (st === "completed") { state = "done"; stateLabel = "已完成"; }
    else if (st === "halted" || st === "failed") { state = "halted"; stateLabel = "已熔断"; }
    else if (st === "stopped") { state = "stopped"; stateLabel = "已刹车"; }
    return { role: meta.id, label: meta.label, desc: meta.desc, memberId: bound?.id || null, memberName: bound?.name || live?.name || "未绑定", memberKind: bound?.kind || live?.kind || "", tokens: Number(session?.usage?.byRole?.[meta.id] || 0), state, stateLabel };
  });
}

export function buildSandboxDiffEntry(session) {
  if (!session?.sandboxBranch) return null;
  const baseShort = String(session.baseCommit || "main").slice(0, 10), headShort = String(session.sandboxHead || session.baseCommit || "").slice(0, 10);
  const mergedCount = Array.isArray(session.mergedCommits) ? session.mergedCommits.length : 0;
  const hasSandboxChanges = Boolean(mergedCount > 0 || (session.sandboxHead && session.sandboxHead !== session.baseCommit));
  return { sandboxBranch: session.sandboxBranch, baseCommit: session.baseCommit || "", sandboxHead: session.sandboxHead || "", baseShort, headShort, mergedCount, hasSandboxChanges, taskId: session.taskId || null, gitDiffCommand: `git diff ${baseShort}..${session.sandboxBranch}`, readyForHumanMainMerge: Boolean(session.chronicle?.readyForHumanMainMerge ?? hasSandboxChanges) };
}

export function createCrazyWarRoomController({ api, state, currentProject, setStatus = () => {}, showDialog = (d) => d.showModal?.(), onOpenTaskDiff = null } = {}) {
  let dialogEl = null, dialogMounted = false, activeTab = "warroom", sessions = [], selectedSessionId = "";
  let busMessages = [], busTopics = [], diffPreview = null, formError = "", busy = false, pollTimer = null;

  const updateToolbarIndicator = () => { const dot = byId("crazy-tb-dot"); if (dot) dot.hidden = !sessions.some((s) => s.status === "running"); };
  const currentSession = () => sessions.find((s) => s.id === selectedSessionId) || sessions[0] || null;
  const stopPolling = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } };
  const startPolling = () => { stopPolling(); pollTimer = setInterval(() => { if (!dialogEl?.open) return stopPolling(); if (sessions.some((s) => s.status === "running")) refreshData(); }, 2500); };

  async function refreshData() {
    const proj = currentProject?.();
    if (!proj) return;
    try {
      const pid = encodeURIComponent(proj.id);
      const [sessRes, msgRes, topicRes] = await Promise.all([
        api("GET", `/api/projects/${pid}/crazy/sessions`),
        api("GET", `/api/projects/${pid}/war-room/messages?limit=300`),
        api("GET", `/api/projects/${pid}/war-room/topics`),
      ]);
      sessions = Array.isArray(sessRes?.sessions) ? sessRes.sessions : [];
      if (!selectedSessionId || !sessions.some((s) => s.id === selectedSessionId)) selectedSessionId = sessions[0]?.id || "";
      busMessages = Array.isArray(msgRes?.items) ? msgRes.items : [];
      busTopics = Array.isArray(topicRes?.topics) ? topicRes.topics : [];
      updateToolbarIndicator();
      if (dialogEl?.open) renderBody();
    } catch (err) { setStatus(`战情室数据刷新失败：${err.message}`); }
  }

  function renderLaunchForm(bodyEl) {
    const proj = currentProject?.(), selectedTask = state?.tasks?.find((t) => t.id === state?.selectedTaskId) || null;
    const { eligible, excludedGui } = filterEligibleCrazyMembers(state?.members || []);
    const form = node("form", "crazy-form");
    const mkField = (label, input, small) => { const w = node("div", "crazy-field"); w.append(node("label", null, label), input); if (small) w.append(node("small", null, small)); return w; };

    const goalInput = Object.assign(node("textarea", "crazy-textarea"), {
      name: "goal", placeholder: "例如：完成模块重构、补齐回归测试并在沙箱分支 crazy/<runId> 验证通过",
      value: selectedTask ? `${selectedTask.title}${selectedTask.contract?.goal && selectedTask.contract.goal !== selectedTask.title ? `：${selectedTask.contract.goal}` : ""}` : "",
    });
    const goalField = mkField("目标方向（疯狂模式自治目标）", goalInput, selectedTask ? `已自动带入当前选中任务「${selectedTask.title}」的目标与范围（仅写入隔离沙箱分支，不触碰 main）。` : "");

    const gGrid = node("div", "crazy-grid-4"), numInputs = {};
    for (const [name, label, val, min, max, step = "1"] of [["maxRounds", "最大轮次", 6, 1, 50], ["maxTokens", "Token 预算上限", 150000, 100, 10000000, "1000"], ["maxCostUsd", "费用上限 (USD)", 5, 0.01, 500, "0.5"], ["thrashingMaxReturns", "震荡熔断回退次", 2, 1, 20]]) {
      const inp = Object.assign(node("input", "crazy-input"), { type: "number", name, value: String(val), min: String(min), max: String(max), step });
      numInputs[name] = inp;
      gGrid.append(mkField(label, inp));
    }

    const roleGrid = node("div", "crazy-grid-4"), roleSelects = {};
    for (const meta of CRAZY_ROLE_META) {
      const sel = Object.assign(node("select", "crazy-select"), { name: `role_${meta.id}` });
      sel.append(Object.assign(node("option", null, "自动分配非 GUI 成员"), { value: "" }));
      for (const m of eligible) {
        const k = String(m.kind || "").toLowerCase();
        sel.append(Object.assign(node("option", null, `@${m.name} (${k === "api" ? "API 工具沙箱" : k === "cli" ? "CLI 隔离 Worktree" : "MCP"})`), { value: m.id }));
      }
      roleSelects[meta.id] = sel;
      roleGrid.append(mkField(meta.label, sel, meta.desc));
    }

    const scopeGrid = node("div", "crazy-grid-2");
    const allowedInput = Object.assign(node("input", "crazy-input"), { name: "allowedPathsText", placeholder: "例如：server/**, test/**", value: (selectedTask?.contract?.allowedPaths || []).join(", ") });
    const verifyInput = Object.assign(node("input", "crazy-input"), { name: "verifyCommandsText", placeholder: "例如：npm test", value: (selectedTask?.contract?.verifyCommands || []).join("\n") });
    scopeGrid.append(mkField("允许修改范围 allowedPaths（可选，逗号分隔）", allowedInput), mkField("白名单验收命令 verifyCommands（可选，每行一条）", verifyInput));

    const guardNote = node("div", "crazy-note",
      `安全护栏：所有自治改动仅合入隔离沙箱分支 crazy/<runId>（绝不自动写入 main）；触发预算、轮次或文件震荡上限将自动熔断。` +
      (excludedGui.length ? ` 已自动硬隔离 ${excludedGui.length} 个 GUI 桌面通道成员。` : "") +
      (!eligible.length ? " ⚠ 当前无可参与的非 GUI（API/CLI/MCP）成员，请先在设置中启用。" : ""));
    form.append(goalField, gGrid, roleGrid, scopeGrid, guardNote);
    if (formError) form.append(node("div", "crazy-error", formError));

    const actions = node("div", "crazy-actions");
    const launchBtn = Object.assign(node("button", "btn btn-xs btn-primary", busy ? "正在启动沙箱…" : "⚡ 启动疯狂模式（沙箱分支）"), { type: "submit", disabled: busy || !eligible.length || !proj });
    actions.append(button("取消", () => { if (sessions.length) { activeTab = "warroom"; renderBody(); } else dialogEl?.close(); }, "btn btn-xs"), launchBtn);
    form.append(actions);

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (busy || !proj) return;
      const roles = {};
      for (const meta of CRAZY_ROLE_META) if (roleSelects[meta.id].value) roles[meta.id] = roleSelects[meta.id].value;
      const checked = validateGuardrailConfig({ goal: goalInput.value, taskId: selectedTask?.id || "", maxRounds: numInputs.maxRounds.value, maxTokens: numInputs.maxTokens.value, maxCostUsd: numInputs.maxCostUsd.value, thrashingMaxReturns: numInputs.thrashingMaxReturns.value, allowedPathsText: allowedInput.value, verifyCommandsText: verifyInput.value, roles }, state?.members || []);
      if (!checked.ok) { formError = checked.errors.join(" "); renderBody(); return; }
      formError = ""; busy = true; renderBody();
      try {
        const res = await api("POST", `/api/projects/${encodeURIComponent(proj.id)}/crazy/sessions`, checked.payload);
        if (res?.session?.id) selectedSessionId = res.session.id;
        activeTab = "warroom";
        setStatus(`⚡ 疯狂模式已启动：沙箱分支 ${res?.session?.sandboxBranch || "crazy/..."}（只读战情室实时监测中）。`);
        await refreshData(); startPolling();
      } catch (err) { formError = err.message || "启动疯狂模式失败"; }
      finally { busy = false; if (dialogEl?.open) renderBody(); }
    });
    bodyEl.append(form);
  }

  function renderWarRoom(bodyEl) {
    const proj = currentProject?.(), session = currentSession();
    if (!session) {
      const row = node("div", "crazy-actions");
      row.append(button("⚡ 配置护栏并启动", () => { activeTab = "launch"; renderBody(); }, "btn btn-xs btn-primary"));
      bodyEl.append(node("div", "crazy-note", "当前工程尚未启动疯狂模式会话。点击上方「护栏配置与启动」设置目标方向与护栏后即可创建隔离沙箱分支 crazy/<runId>。"), row);
      return;
    }

    const bar = node("div", "crazy-session-bar"), meta = node("div", "crazy-session-meta");
    if (sessions.length > 1) {
      const sel = node("select", "crazy-select");
      sel.style.width = "auto";
      for (const s of sessions) sel.append(Object.assign(node("option", null, `${s.sandboxBranch} (${STATUS_LABELS[s.status] || s.status})`), { value: s.id, selected: s.id === session.id }));
      sel.addEventListener("change", () => { selectedSessionId = sel.value; diffPreview = null; renderBody(); });
      meta.append(sel);
    } else meta.append(node("strong", null, session.sandboxBranch));
    meta.append(node("span", `crazy-pill is-${session.status}`, STATUS_LABELS[session.status] || session.status), node("span", "crazy-pill", `轮次 ${session.currentRound || 0}/${session.guardrails?.maxRounds || 6}`), node("span", "crazy-pill", `沙箱合入 ${session.mergedCommits?.length || 0} 次`));

    const ctrlRow = node("div", "crazy-session-meta");
    const brakeBtn = Object.assign(node("button", "btn btn-xs crazy-brake-btn", session.status === "running" ? "⛔ 紧急刹车 / 暂停" : "已停止"), { disabled: busy || session.status !== "running" });
    brakeBtn.dataset.crazyAction = "brake";
    onClick(brakeBtn, async () => {
      if (busy || session.status !== "running") return;
      busy = true; renderBody();
      try {
        await api("POST", `/api/crazy/sessions/${encodeURIComponent(session.id)}/stop`, { reason: "用户在只读战情室按下紧急刹车" });
        setStatus(`⛔ 已紧急中止疯狂模式会话 ${session.sandboxBranch}，已合入沙箱分支的提交完整保留。`);
        await refreshData();
      } catch (err) { setStatus(`紧急刹车失败：${err.message}`); }
      finally { busy = false; if (dialogEl?.open) renderBody(); }
    });
    ctrlRow.append(button("刷新", () => refreshData(), "btn btn-xs"), brakeBtn);
    bar.append(meta, ctrlRow);
    bodyEl.append(bar);
    if (session.haltCode) bodyEl.append(node("div", "crazy-error", `护栏 / 停止状态（${session.haltCode}）：${session.haltReason || "会话已中止"}`));

    const meters = node("div", "crazy-meters");
    const mkMeter = (label, curText, pct) => {
      const box = node("div", "crazy-meter"), head = node("div", "crazy-meter-head"), track = node("div", "crazy-bar-track");
      const fill = node("div", `crazy-bar-fill${pct >= 90 ? " is-danger" : pct >= 70 ? " is-warn" : ""}`);
      fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
      head.append(node("span", null, label), node("strong", null, curText));
      track.append(fill); box.append(head, track); return box;
    };
    const maxR = Math.max(1, session.guardrails?.maxRounds || 6), maxT = Math.max(1, session.guardrails?.maxTokens || 150000), maxC = Math.max(0.01, session.guardrails?.maxCostUsd || 5);
    meters.append(
      mkMeter("轮次进度", `${session.currentRound || 0} / ${maxR}`, ((session.currentRound || 0) / maxR) * 100),
      mkMeter("Token 预算", `${fmtTokens(session.usage?.totalTokens)} / ${fmtTokens(maxT)}`, ((session.usage?.totalTokens || 0) / maxT) * 100),
      mkMeter("费用预算", `$${Number(session.usage?.costUsd || 0).toFixed(4)} / $${maxC}`, ((session.usage?.costUsd || 0) / maxC) * 100)
    );
    bodyEl.append(meters, node("div", "crazy-section-head", "四角色在线状态卡（非 GUI 通道隔离执行）"));

    const roleGrid = node("div", "crazy-roles-grid");
    for (const rc of deriveRoleCards(session, state?.members || [])) {
      const card = node("div", `crazy-role-card${rc.state === "active" ? " is-active" : ""}`), head = node("div", "crazy-role-head"), sub = node("div", "crazy-role-sub");
      card.dataset.crazyRole = rc.role;
      head.append(node("span", null, rc.label), node("span", `crazy-role-dot${["active", "done", "halted"].includes(rc.state) ? ` is-${rc.state}` : ""}`));
      sub.append(node("span", null, `${rc.stateLabel}${rc.memberKind ? ` · ${rc.memberKind.toUpperCase()}` : ""}`), node("span", null, `${fmtTokens(rc.tokens)} tok`));
      card.append(head, node("div", "crazy-role-member", `@${rc.memberName}`), sub);
      roleGrid.append(card);
    }
    bodyEl.append(roleGrid);

    const sessionMsgs = busMessages.filter((m) => !session.topicId || String(m.topicId || "").startsWith(session.topicId));
    const grouped = groupMessagesByTopic(sessionMsgs.length ? sessionMsgs : busMessages, busTopics);
    const tlHead = node("div", "crazy-section-head");
    tlHead.append(node("span", null, `实时决策时间线（按议题折叠 · 只读 · ${grouped.length} 个议题）`), node("span", "crazy-ro-badge", "只读视图 · 严禁绕过决策门"));
    bodyEl.append(tlHead);

    const tl = node("div", "crazy-timeline");
    if (!grouped.length) tl.append(node("div", "crazy-note", "暂无 War-Room 协作总线记录（Chair / Worker / Critic 发言后将实时折叠呈现）。"));
    else grouped.forEach((grp, idx) => {
      const det = node("details", "crazy-topic"), sum = node("summary"), left = node("span", "crazy-topic-title");
      det.dataset.topicId = grp.topicId;
      if (idx === 0) det.open = true;
      left.append(node("strong", null, grp.topicId));
      if (grp.winningDecision) left.append(node("span", "crazy-pill is-completed", `首决：${String(grp.winningDecision.answer).slice(0, 32)}`));
      if (grp.latestVerdict?.outcome) left.append(node("span", `crazy-pill ${String(grp.latestVerdict.outcome).toUpperCase() === "PASS" ? "is-completed" : "is-stopped"}`, `VERDICT=${grp.latestVerdict.outcome}`));
      sum.append(left, node("span", "crazy-ro-badge", `${grp.messages.length} 条记录`));
      const list = node("div", "crazy-topic-body");
      for (const msg of grp.messages) {
        const row = node("div", "crazy-msg-row"), mh = node("div", "crazy-msg-head"), lm = node("span");
        lm.append(node("span", `crazy-type-tag t-${msg.type}`, msg.type), node("span", null, ` ${msg.sender || "AI"}`));
        mh.append(lm, node("span", null, fmtClock(msg.createdAt, true)));
        row.append(mh, node("div", "crazy-msg-text", msg.text || ""));
        list.append(row);
      }
      det.append(sum, list);
      tl.append(det);
    });
    bodyEl.append(tl);

    const diffEntry = buildSandboxDiffEntry(session);
    if (diffEntry) {
      const diffCard = node("div", "crazy-diff-card"), diffBar = node("div", "crazy-diff-bar"), diffBtnRow = node("div", "crazy-session-meta");
      diffBar.append(node("strong", null, `沙箱分支 Diff 审阅 · ${diffEntry.sandboxBranch} (${diffEntry.baseShort} → ${diffEntry.headShort})`));
      const reviewDiffBtn = button("审阅沙箱分支 Diff", async () => {
        if (diffEntry.taskId && typeof onOpenTaskDiff === "function") { dialogEl?.close(); onOpenTaskDiff(diffEntry.taskId); return; }
        if (!proj) return;
        try {
          let res;
          try { res = await api("GET", `/api/crazy/sessions/${encodeURIComponent(session.id)}/diff`); }
          catch { res = await api("GET", `/api/projects/${encodeURIComponent(proj.id)}/changes`); }
          const files = Array.isArray(res?.fileStats) ? res.fileStats : (Array.isArray(res?.changes?.files) ? res.changes.files : (Array.isArray(res?.files) ? res.files : []));
          diffPreview = { command: res?.gitDiffCommand || diffEntry.gitDiffCommand, mergedCommits: Array.isArray(res?.mergedCommits) ? res.mergedCommits : (session.mergedCommits || []), files, totalAdded: Number(res?.totalAdded) || 0, totalDeleted: Number(res?.totalDeleted) || 0 };
          renderBody();
        } catch (err) { setStatus(`加载沙箱 Diff 摘要失败：${err.message}`); }
      }, "btn btn-xs btn-primary");
      reviewDiffBtn.dataset.crazyAction = "review-diff";
      const copyCmdBtn = button("复制 Diff 命令", async () => {
        try { await globalThis.navigator?.clipboard?.writeText?.(diffEntry.gitDiffCommand); } catch {}
        setStatus(`已复制沙箱分支对比命令：${diffEntry.gitDiffCommand}`);
      }, "btn btn-xs");
      copyCmdBtn.dataset.crazyAction = "copy-diff-cmd";
      diffBtnRow.append(copyCmdBtn, reviewDiffBtn); diffBar.append(diffBtnRow);
      diffCard.append(diffBar, node("div", "crazy-code-cmd", diffEntry.gitDiffCommand));
      if (session.chronicle?.summary) diffCard.append(node("div", "crazy-note", `Chronicler 复盘：${session.chronicle.summary}`));
      if (diffPreview) {
        const listBox = node("div", "crazy-diff-files");
        if (diffPreview.files.length) {
          listBox.append(node("div", null, `沙箱变动文件（共 ${diffPreview.files.length} 个，+${diffPreview.totalAdded || 0} / -${diffPreview.totalDeleted || 0}）：`));
          for (const f of diffPreview.files.slice(0, 20)) listBox.append(node("div", null, `${f.status || "M"} ${f.path || f.relPath || ""}${f.added || f.deleted ? ` (+${f.added || 0}/-${f.deleted || 0})` : ""}`));
        }
        if (diffPreview.mergedCommits.length) for (const mc of diffPreview.mergedCommits) listBox.append(node("div", null, `✓ [${mc.subtaskId}] ${mc.workerBranch} → ${mc.sandboxBranch} (${String(mc.commit || "").slice(0, 10)} · crazy_quorum)`));
        else if (!diffPreview.files.length) listBox.append(node("div", null, "当前沙箱分支尚无已合入提交。"));
        diffCard.append(listBox);
      }
      bodyEl.append(diffCard);
    }
  }

  function renderBody() {
    const bodyEl = dialogEl?.querySelector(".crazy-body");
    if (!bodyEl) return;
    bodyEl.textContent = "";
    dialogEl.querySelectorAll(".crazy-tab").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.crazyTab === activeTab)));
    if (activeTab === "launch") renderLaunchForm(bodyEl); else renderWarRoom(bodyEl);
  }

  function ensureDialog() {
    if (dialogEl) return dialogEl;
    const d = node("dialog", "crazy-modal"), shell = node("div", "crazy-shell"), head = node("div", "crazy-head"), titleWrap = node("div", "crazy-head-title"), tabs = node("div", "crazy-tabs");
    d.id = "crazy-warroom-modal"; d.setAttribute("aria-label", "疯狂模式与只读战情室"); d.onclose = stopPolling;
    titleWrap.append(node("strong", null, "⚡ 疯狂模式 · 战情室"), node("span", "crazy-ro-badge", "沙箱隔离 crazy/<runId>"));
    tabs.setAttribute("role", "tablist");
    for (const [id, label] of [["launch", "护栏配置与启动"], ["warroom", "只读战情室"]]) {
      const tb = node("button", "crazy-tab", label);
      tb.setAttribute("role", "tab"); tb.dataset.crazyTab = id;
      onClick(tb, () => { activeTab = id; renderBody(); });
      tabs.append(tb);
    }
    const closeBtn = button("×", () => d.close(), "btn btn-ghost btn-icon");
    closeBtn.setAttribute("aria-label", "关闭疯狂模式战情室");
    head.append(titleWrap, tabs, closeBtn); shell.append(head, node("div", "crazy-body")); d.append(shell);
    return (dialogEl = d);
  }

  async function open({ tab = "" } = {}) {
    if (!currentProject?.()) return setStatus("请先选择本机工程后再打开疯狂模式战情室。");
    const d = ensureDialog();
    formError = ""; diffPreview = null; await refreshData();
    activeTab = tab || (sessions.length ? "warroom" : "launch");
    renderBody();
    if (!dialogMounted) { dialogMounted = true; showDialog(d); if (!d.parentNode && document.body) document.body.append(d); }
    else if (!d.open) d.showModal?.();
    startPolling();
  }

  function handleSseEvent(eventName, payload = {}) {
    const proj = currentProject?.();
    if (payload?.projectId && proj && payload.projectId !== proj.id) return;
    if (payload?.session?.id) {
      const idx = sessions.findIndex((s) => s.id === payload.session.id);
      if (idx >= 0) sessions[idx] = payload.session; else sessions.unshift(payload.session);
      if (!selectedSessionId) selectedSessionId = payload.session.id;
      updateToolbarIndicator();
    }
    if (eventName === "crazy.fuse_tripped") setStatus(`⛔ 疯狂模式触发文件震荡熔断：${payload?.fuse?.file || ""}`);
    else if (eventName === "crazy.session_halted") setStatus(`⚠ 疯狂模式已自动熔断：${payload?.haltReason || payload?.haltCode || ""}`);
    else if (eventName === "crazy.sandbox_merged") setStatus(`⚡ 沙箱自动合入：${payload?.subtaskId || ""} → ${payload?.sandboxBranch || "crazy/..."}`);
    if (dialogEl?.open) {
      if (eventName === "war_room.message" && payload?.id) { if (!busMessages.some((m) => m.id === payload.id)) busMessages.push(payload); renderBody(); }
      else refreshData();
    }
  }

  return { open, refreshData, handleSseEvent, dispose: stopPolling };
}

const CRAZY_SSE_EVENTS = Object.freeze(["crazy.session_started", "crazy.round_started", "crazy.round_completed", "crazy.sandbox_merged", "crazy.fuse_tripped", "crazy.session_halted", "crazy.session_stopped", "crazy.session_finished", "war_room.message", "war_room.decision_locked", "war_room.decision_conflict"]);

export function mountCrazyWarRoom(opts = {}) {
  const ctrl = createCrazyWarRoomController(opts), btn = byId("btn-crazy-warroom");
  if (btn && !btn.dataset.crazyBound) {
    btn.dataset.crazyBound = "1";
    onClick(btn, () => { if (!opts.currentProject?.()) return opts.setStatus?.("请先选择工程"); ctrl.open().catch((e) => opts.setStatus?.(e.message)); });
  }
  const bindSse = (onJson) => {
    if (typeof onJson !== "function") return;
    for (const n of CRAZY_SSE_EVENTS) onJson(n, (d) => {
      if (n.startsWith("crazy.session_")) { const dot = byId("crazy-tb-dot"); if (dot) dot.hidden = n !== "crazy.session_started"; }
      ctrl.handleSseEvent(n, d);
    });
  };
  bindSse(opts.onJson);
  return { ...ctrl, bindSse };
}
