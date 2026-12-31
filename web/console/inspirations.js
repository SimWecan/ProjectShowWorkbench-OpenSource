/**
 * web/console/inspirations.js — P3.4 灵感记录、内嵌智能助手整理、客户端未完提醒与任务树孵化闭环 UI
 */

const STATUS_LABELS = {
  draft: "草稿待完善",
  organized: "已整理待派发",
  dispatched: "已生成任务树",
  archived: "已归档",
};

const TRIGGER_RE =
  /^(?:(?:@(?:智能助手|助手|秘书|secretary|管家)\s+)?(?:[【\[]\s*灵感\s*[】\]]\s*([\s\S]*)|(?:\/?灵感|@灵感|记录灵感|灵感记录)(?:$|[\s,，:：;；!！?？]+([\s\S]*))))$/i;

export function isInspirationTriggerText(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return { matched: false, seedText: "" };
  const m = text.match(TRIGGER_RE);
  if (!m) return { matched: false, seedText: "" };
  const seed = m[1] !== undefined ? m[1] : m[2];
  return { matched: true, seedText: String(seed || "").trim() };
}

export function formatInspirationStatus(status) {
  return STATUS_LABELS[status] || status || "草稿";
}

export function formatInspirationSource(source) {
  switch (String(source || "").toLowerCase()) {
    case "hotkey": return "热键";
    case "clipboard": return "剪贴板";
    case "manual": return "手动";
    default: return "";
  }
}

export function formatInspirationClassification(classification) {
  const cls = classification || {};
  if (cls.status === "pending") return "自动归类中…";
  if (cls.status === "ready") {
    return cls.engine === "local_slm"
      ? `本机模型归类${cls.latencyMs != null ? ` · ${cls.latencyMs}ms` : ""}`
      : "规则归类";
  }
  if (cls.status === "fallback") return "规则归类（本机模型离线 / 超时降级）";
  return "未归类";
}

export function filterInspirations(items = [], tab = "pending") {
  const list = Array.isArray(items) ? items : [];
  if (tab === "pending") {
    return list.filter((it) => it.needsFollowup !== false && it.status !== "dispatched" && it.status !== "archived");
  }
  if (tab === "dispatched") {
    return list.filter((it) => it.status === "dispatched");
  }
  return list.filter((it) => it.status !== "archived");
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function createInspirationController({
  api,
  getProjectContext,
  getMembers,
  onStatus,
  onTreeUpdated,
  documentRef = document,
} = {}) {
  const modal = documentRef.getElementById("inspiration-modal");
  const reminderBtn = documentRef.getElementById("btn-inspiration-reminder");
  const listEl = documentRef.getElementById("insp-list");
  const titleInput = documentRef.getElementById("insp-title");
  const contentInput = documentRef.getElementById("insp-content");
  const tagsInput = documentRef.getElementById("insp-tags");
  const followupCheck = documentRef.getElementById("insp-followup");
  const organizedBox = documentRef.getElementById("insp-organized-box");
  const targetSelect = documentRef.getElementById("insp-dispatch-target");
  const modeSelect = documentRef.getElementById("insp-dispatch-mode");
  const msgEl = documentRef.getElementById("insp-inline-msg");
  const deleteBtn = documentRef.getElementById("btn-insp-delete");
  const organizeBtn = documentRef.getElementById("btn-insp-organize");
  const dispatchBtn = documentRef.getElementById("btn-insp-dispatch-tree");

  let items = [];
  let activeFilter = "pending";
  let selectedId = "";
  let returnFocusEl = null;
  let deleteArmedId = "";
  let deleteArmTimer = null;
  let captureConfig = null;
  let captureConfigBusy = false;
  let captureToggleBtn = null;
  let clipboardToggleBtn = null;
  let captureDot = null;
  let captureHint = null;
  let captureMeta = null;
  let quickDraftBtn = null;
  let ignoreBtn = null;
  let quickDraftBusy = false;
  let ignoreBusy = false;

  function isOpen() {
    return Boolean(modal?.classList.contains("open"));
  }

  function setMsg(text, color = "var(--muted)") {
    if (!msgEl) return;
    msgEl.style.color = color;
    msgEl.textContent = text;
  }

  function updateReminderBadge(pendingCount = 0) {
    if (!reminderBtn) return;
    const n = Number(pendingCount) || 0;
    reminderBtn.classList.toggle("has-pending", n > 0);
    reminderBtn.textContent = n > 0 ? `💡 灵感 (${n} 待完善)` : "💡 灵感";
    reminderBtn.setAttribute("data-pending-count", String(n));
  }

  function syncTargetOptions() {
    if (!targetSelect) return;
    const prev = targetSelect.value || "local_assistant";
    const members = (getMembers?.() || []).filter((m) => m && m.kind !== "mcp");
    targetSelect.innerHTML = [
      `<option value="local_assistant">智能助手（本机模型直接生成任务树）</option>`,
      ...members.map(
        (m) => `<option value="member:${escapeHtml(m.id)}">派发给 @${escapeHtml(m.name)}（${escapeHtml(m.tier || m.kind)}）生成任务树</option>`
      ),
    ].join("");
    if ([...targetSelect.options].some((o) => o.value === prev)) {
      targetSelect.value = prev;
    }
  }

  function renderFilterTabs() {
    modal?.querySelectorAll("[data-insp-filter]").forEach((btn) => {
      const sel = btn.dataset.inspFilter === activeFilter;
      btn.setAttribute("aria-selected", String(sel));
    });
  }

  function renderList() {
    if (!listEl) return;
    renderFilterTabs();
    const visible = filterInspirations(items, activeFilter);
    if (!visible.length) {
      listEl.innerHTML = `<div class="insp-empty">${
        activeFilter === "pending"
          ? "暂无待完善灵感。点击「＋ 新灵感」或按快捷键随时记录闪念。"
          : activeFilter === "dispatched"
            ? "暂无已转为任务树的灵感记录。"
            : "尚无灵感记录。"
      }</div>`;
      return;
    }
    listEl.innerHTML = visible.map((it) => {
      const sel = it.id === selectedId;
      const tagsHtml = (it.tags || []).slice(0, 4).map((t) => `<span class="insp-tag">#${escapeHtml(t)}</span>`).join("");
      const badgeCls = it.status === "dispatched" ? "done" : (it.status === "organized" ? "org" : "draft");
      return `
        <button type="button" class="insp-item${sel ? " is-selected" : ""}" data-insp-select="${escapeHtml(it.id)}">
          <div class="insp-item-head">
            <span class="insp-item-title">${escapeHtml(it.title)}</span>
            <span class="insp-status-pill ${badgeCls}">${escapeHtml(formatInspirationStatus(it.status))}</span>
          </div>
          <div class="insp-item-snippet">${escapeHtml(String(it.rawContent || "").slice(0, 80))}</div>
          <div class="insp-item-foot">
            ${sourceBadgeHtml(it.source)}
            ${classificationBadgeHtml(it.classification)}
            ${it.projectName ? `<span class="insp-proj">${escapeHtml(it.projectName)}</span>` : ""}
            ${tagsHtml}
          </div>
        </button>
      `;
    }).join("");
  }

  function renderOrganizedPreview(item) {
    if (!organizedBox) return;
    const org = item?.organized || null;
    if (!org) {
      organizedBox.innerHTML = `
        <div class="insp-org-empty">
          尚未经过智能助手整理。点击上方「✨ 智能助手整理」将碎片想法结构化为可执行目标、路径范围与子任务步骤。
        </div>
      `;
      return;
    }
    const engineLabel = org.engine === "local_slm"
      ? `本机模型 (${org.model || "projectshow-qwen3"} · ${org.latencyMs ?? 0}ms)`
      : "智能助手结构化规则提炼";
    const stepsHtml = (org.steps || [])
      .map((s, idx) => `<li><strong>${idx + 1}. ${escapeHtml(s.title)}</strong><div class="insp-step-goal">${escapeHtml(s.goal)}</div></li>`)
      .join("");
    const pathsHtml = (org.allowedPaths || []).map((p) => `<code>${escapeHtml(p)}</code>`).join(" ");

    organizedBox.innerHTML = `
      <div class="insp-org-head">
        <span class="insp-org-badge">✨ 智能助手整理结果 · ${escapeHtml(engineLabel)}</span>
        <button type="button" class="btn btn-ghost btn-xs" id="btn-insp-apply-org">写入正文继续完善</button>
      </div>
      <div class="insp-org-summary">${escapeHtml(org.summary || "")}</div>
      ${pathsHtml ? `<div class="insp-org-paths">建议范围：${pathsHtml}</div>` : ""}
      ${stepsHtml ? `<ol class="insp-org-steps">${stepsHtml}</ol>` : ""}
    `;
  }

  function formatCaptureHotkey(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    return text
      .replace(/\b(option|alt)\b/gi, "⌥")
      .replace(/\b(command|cmd)\b/gi, "⌘")
      .replace(/\b(control|ctrl)\b/gi, "⌃")
      .replace(/\bshift\b/gi, "⇧")
      .replace(/\s*\+\s*/g, "")
      .toUpperCase();
  }

  function sourceBadgeHtml(source) {
    const label = formatInspirationSource(source);
    if (!label) return "";
    const key = String(source || "").toLowerCase();
    const cls = ["hotkey", "clipboard", "manual"].includes(key) ? key : "manual";
    return `<span class="insp-source-badge ${cls}">${escapeHtml(label)}</span>`;
  }

  function classificationBadgeHtml(classification) {
    const status = classification?.status;
    if (!status) return "";
    const label = status === "pending" ? "归类中…" : status === "ready" ? "自动归类" : status === "fallback" ? "规则归类" : status;
    const cls = status === "ready" ? "ready" : status === "fallback" ? "fallback" : "pending";
    return `<span class="insp-class-badge ${cls}" title="${escapeHtml(formatInspirationClassification(classification))}">${escapeHtml(label)}</span>`;
  }

  function ensureCaptureUi() {
    if (captureToggleBtn || !modal) return;
    const styleId = "insp-capture-style";
    if (!documentRef.getElementById(styleId)) {
      const style = documentRef.createElement("style");
      style.id = styleId;
      style.textContent = `
        #insp-capture-bar { padding: 8px; border-bottom: 1px solid var(--line); background: var(--bg-stage); display: flex; flex-direction: column; gap: 6px; }
        #insp-capture-bar .insp-capture-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        #insp-capture-bar .insp-capture-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--faint); flex: 0 0 6px; }
        #insp-capture-bar .insp-capture-dot.is-on { background: var(--status-success); }
        #insp-capture-bar .insp-capture-hint { font-size: 10.5px; color: var(--muted); line-height: 1.4; }
        #insp-capture-bar .insp-capture-toggle.is-on { color: var(--status-success); border-color: var(--status-success); }
        #insp-capture-bar .insp-capture-toggle.is-off { color: var(--muted); }
        .insp-capture-meta { border: 1px solid var(--line-strong); background: var(--surface); border-radius: 10px; padding: 9px 11px; display: flex; flex-direction: column; gap: 5px; font-size: 11.5px; color: var(--muted); }
        .insp-capture-meta .insp-capture-meta-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; line-height: 1.5; }
        .insp-capture-meta .insp-capture-meta-title { color: var(--text); font-weight: 650; }
        .insp-source-badge, .insp-class-badge { font-size: 10px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--line); background: var(--code-bg); color: var(--faint); white-space: nowrap; }
        .insp-source-badge.hotkey { color: var(--accent); border-color: var(--accent-border); background: var(--accent-soft); }
        .insp-source-badge.clipboard { color: var(--status-success); border-color: var(--status-success); background: transparent; }
        .insp-source-badge.manual { color: var(--muted); }
        .insp-class-badge.pending { color: var(--status-waiting); border-color: var(--status-waiting); }
        .insp-class-badge.ready { color: var(--accent); border-color: var(--accent-border); }
        .insp-class-badge.fallback { color: var(--status-waiting); border-color: var(--status-waiting); }
      `;
      (documentRef.head || modal).appendChild(style);
    }

    const bar = documentRef.createElement("div");
    bar.id = "insp-capture-bar";
    bar.setAttribute("aria-label", "后台灵感静默捕获");
    const row = documentRef.createElement("div");
    row.className = "insp-capture-row";
    captureDot = documentRef.createElement("span");
    captureDot.className = "insp-capture-dot";
    captureDot.setAttribute("aria-hidden", "true");

    captureToggleBtn = documentRef.createElement("button");
    captureToggleBtn.type = "button";
    captureToggleBtn.id = "btn-insp-capture-toggle";
    captureToggleBtn.className = "btn btn-xs insp-capture-toggle";
    captureToggleBtn.textContent = "后台捕获：读取中…";
    captureToggleBtn.disabled = true;
    clipboardToggleBtn = documentRef.createElement("button");
    clipboardToggleBtn.type = "button";
    clipboardToggleBtn.id = "btn-insp-clipboard-toggle";
    clipboardToggleBtn.className = "btn btn-xs insp-capture-toggle";
    clipboardToggleBtn.textContent = "剪贴板监听：读取中…";
    clipboardToggleBtn.disabled = true;
    row.append(captureDot, captureToggleBtn, clipboardToggleBtn);
    captureHint = documentRef.createElement("div");
    captureHint.className = "insp-capture-hint";
    captureHint.textContent = "正在读取后台捕获策略…";
    bar.append(row, captureHint);
    const filterBar = modal.querySelector(".insp-filter-bar");
    if (filterBar?.parentElement) filterBar.parentElement.insertBefore(bar, filterBar);
    else modal.querySelector(".insp-sidebar")?.appendChild(bar);

    captureMeta = documentRef.createElement("div");
    captureMeta.id = "insp-capture-meta";
    captureMeta.className = "insp-capture-meta";
    captureMeta.style.display = "none";
    if (organizedBox?.parentElement) organizedBox.parentElement.insertBefore(captureMeta, organizedBox);

    const actionsHost = organizeBtn?.parentElement;
    if (actionsHost) {
      quickDraftBtn = documentRef.createElement("button");
      quickDraftBtn.type = "button";
      quickDraftBtn.id = "btn-insp-quick-draft";
      quickDraftBtn.className = "btn btn-xs";
      quickDraftBtn.textContent = "转为任务草稿";
      quickDraftBtn.title = "在当前工程创建一条草稿任务，不改任务树结构";
      quickDraftBtn.style.display = "none";
      ignoreBtn = documentRef.createElement("button");
      ignoreBtn.type = "button";
      ignoreBtn.id = "btn-insp-ignore";
      ignoreBtn.className = "btn btn-xs";
      ignoreBtn.textContent = "忽略";
      ignoreBtn.title = "忽略并归档这条灵感，不再出现在待完善列表";
      ignoreBtn.style.display = "none";
      actionsHost.append(quickDraftBtn, ignoreBtn);
    }
    renderCaptureControls();
  }

  function renderCaptureControls() {
    if (!captureToggleBtn || !clipboardToggleBtn) return;
    const known = Boolean(captureConfig && typeof captureConfig.enabled === "boolean");
    const enabled = Boolean(captureConfig?.enabled);
    const clipboardEnabled = Boolean(captureConfig?.clipboardEnabled);
    captureToggleBtn.disabled = !known || captureConfigBusy;
    clipboardToggleBtn.disabled = !known || captureConfigBusy;
    captureToggleBtn.classList.toggle("is-on", known && enabled);
    captureToggleBtn.classList.toggle("is-off", known && !enabled);
    captureToggleBtn.setAttribute("aria-pressed", String(known && enabled));
    captureToggleBtn.textContent = !known
      ? "后台捕获：读取中…"
      : enabled
        ? "后台捕获：已开启"
        : "后台捕获：已暂停";
    captureToggleBtn.title = enabled ? "点击暂停全局热键与剪贴板后台捕获" : "点击开启后台静默捕获";
    clipboardToggleBtn.classList.toggle("is-on", known && clipboardEnabled);
    clipboardToggleBtn.classList.toggle("is-off", known && !clipboardEnabled);
    clipboardToggleBtn.setAttribute("aria-pressed", String(known && clipboardEnabled));
    clipboardToggleBtn.textContent = !known
      ? "剪贴板监听：读取中…"
      : clipboardEnabled
        ? "剪贴板监听：开启"
        : "剪贴板监听：关闭";
    clipboardToggleBtn.title = clipboardEnabled ? "点击关闭剪贴板监听" : "点击开启剪贴板监听（仅采集新复制内容）";
    captureDot?.classList.toggle("is-on", known && enabled);
    if (captureHint) {
      if (!known) {
        captureHint.textContent = "正在读取后台捕获策略…";
      } else {
        const hotkey = formatCaptureHotkey(captureConfig.hotkey);
        const parts = [
          hotkey ? `全局热键 ${hotkey}` : "全局热键未配置",
          clipboardEnabled ? "剪贴板监听已开启" : "剪贴板监听关闭",
          enabled ? "本机模型离线时自动规则归类" : "后台捕获已暂停",
        ];
        captureHint.textContent = parts.join(" · ");
      }
    }
  }

  async function loadCaptureConfig() {
    try {
      const res = await api("GET", "/api/inspirations/capture/config");
      if (res?.config) captureConfig = res.config;
    } catch {}
    renderCaptureControls();
    return captureConfig;
  }

  function notifyHostCaptureConfigChanged() {
    const win = documentRef.defaultView;
    try {
      win?.webkit?.messageHandlers?.psHost?.postMessage({ action: "inspiration_capture_refresh" });
    } catch {}
  }

  async function updateCaptureConfig(patch) {
    if (captureConfigBusy) return null;
    captureConfigBusy = true;
    renderCaptureControls();
    try {
      const res = await api("PATCH", "/api/inspirations/capture/config", patch);
      if (res?.config) captureConfig = res.config;
      notifyHostCaptureConfigChanged();
      setMsg(
        patch.enabled === true
          ? "后台静默捕获已开启（全局热键与剪贴板按策略工作）。"
          : patch.enabled === false
            ? "后台静默捕获已暂停；手动记录与整理不受影响。"
            : patch.clipboardEnabled === true
              ? "剪贴板监听已开启，仅采集新复制内容。"
              : patch.clipboardEnabled === false
                ? "剪贴板监听已关闭。"
                : "后台捕获策略已更新。",
        "var(--status-success)"
      );
      return res;
    } catch (err) {
      setMsg(`更新后台捕获配置失败：${err.message}`, "var(--status-error)");
      return null;
    } finally {
      captureConfigBusy = false;
      renderCaptureControls();
    }
  }

  function renderCaptureMeta(item) {
    if (!captureMeta) return;
    if (!item || (!item.source && !item.classification)) {
      captureMeta.style.display = "none";
      captureMeta.innerHTML = "";
      return;
    }
    const statusText = formatInspirationClassification(item.classification);
    const projectLabel = item.classification?.projectName || item.classification?.projectId || "未识别";
    const stageLabel = item.classification?.stage || "未识别";
    const tags = (item.tags || []).slice(0, 10);
    const tagsHtml = tags.map((t) => `<span class="insp-tag">#${escapeHtml(t)}</span>`).join(" ");
    captureMeta.innerHTML = `
      <div class="insp-capture-meta-row">
        <span class="insp-capture-meta-title">后台捕获</span>
        ${sourceBadgeHtml(item.source)}
        ${classificationBadgeHtml(item.classification)}
        ${item.capture?.redacted ? `<span class="insp-class-badge fallback">已脱敏</span>` : ""}
      </div>
      <div class="insp-capture-meta-row">
        <span>${escapeHtml(statusText)}</span>
        <span>建议工程：<strong>${escapeHtml(projectLabel)}</strong></span>
        <span>建议阶段：<strong>${escapeHtml(stageLabel)}</strong></span>
      </div>
      <div class="insp-capture-meta-row">
        <span>自动标签：</span>${tagsHtml || '<span class="insp-tag">待归类</span>'}
      </div>
    `;
    captureMeta.style.display = "flex";
  }

  function renderQuickActions(item) {
    const show = Boolean(item && item.status !== "dispatched" && item.status !== "archived");
    if (quickDraftBtn) {
      quickDraftBtn.style.display = show ? "inline-flex" : "none";
      quickDraftBtn.disabled = quickDraftBusy;
    }
    if (ignoreBtn) {
      ignoreBtn.style.display = show ? "inline-flex" : "none";
      ignoreBtn.disabled = ignoreBusy;
    }
  }

  async function quickDraftCurrent() {
    if (quickDraftBusy) return;
    const saved = await saveCurrentDraft({ silent: true });
    if (!saved) return;
    const ctx = getProjectContext?.() || {};
    const current = items.find((it) => it.id === saved.id) || saved;
    const targetProjectId = ctx.projectId || current.projectId || "";
    quickDraftBusy = true;
    renderQuickActions(current);
    setMsg("正在将灵感转为任务草稿…", "var(--status-waiting)");
    try {
      const res = await api("POST", `/api/inspirations/${encodeURIComponent(saved.id)}/task-draft`, {
        projectId: targetProjectId,
      });
      selectedId = res.item?.id || saved.id;
      await refresh();
      await onTreeUpdated?.();
      setMsg(
        `已转为任务草稿「${res.task?.title || saved.title}」，可在左栏任务树中继续编辑。`,
        "var(--status-success)"
      );
      onStatus?.(`灵感「${saved.title}」已转为任务草稿。`);
    } catch (err) {
      setMsg(`转为任务草稿失败：${err.message}`, "var(--status-error)");
    } finally {
      quickDraftBusy = false;
      renderQuickActions(items.find((it) => it.id === selectedId));
    }
  }

  async function ignoreCurrent() {
    if (ignoreBusy || !selectedId) return;
    const item = items.find((it) => it.id === selectedId);
    if (!item) return;
    ignoreBusy = true;
    renderQuickActions(item);
    try {
      await api("POST", `/api/inspirations/${encodeURIComponent(selectedId)}/ignore`, {});
      selectedId = "";
      await refresh();
      setMsg("已忽略该灵感（已归档，不再出现在待完善列表）。", "var(--muted)");
      onStatus?.(`灵感「${item.title}」已忽略并归档。`);
    } catch (err) {
      setMsg(`忽略灵感失败：${err.message}`, "var(--status-error)");
    } finally {
      ignoreBusy = false;
      renderQuickActions(items.find((it) => it.id === selectedId));
    }
  }

  function renderEditor() {
    const item = items.find((it) => it.id === selectedId) || null;
    deleteArmedId = "";
    if (deleteArmTimer) { clearTimeout(deleteArmTimer); deleteArmTimer = null; }
    if (deleteBtn) {
      deleteBtn.style.display = item ? "inline-flex" : "none";
      deleteBtn.textContent = "删除";
      deleteBtn.classList.remove("is-armed");
    }
    if (!item) {
      if (titleInput) titleInput.value = "";
      if (contentInput) contentInput.value = "";
      if (tagsInput) tagsInput.value = "";
      if (followupCheck) followupCheck.checked = true;
      renderOrganizedPreview(null);
      renderCaptureMeta(null);
      renderQuickActions(null);
      return;
    }
    if (titleInput) titleInput.value = item.title || "";
    if (contentInput) contentInput.value = item.rawContent || "";
    if (tagsInput) tagsInput.value = (item.tags || []).join(", ");
    if (followupCheck) followupCheck.checked = item.needsFollowup !== false;
    renderOrganizedPreview(item);
    renderCaptureMeta(item);
    renderQuickActions(item);
  }

  async function refresh() {
    try {
      const res = await api("GET", "/api/inspirations");
      items = Array.isArray(res.items) ? res.items : [];
      if (res.captureConfig && typeof res.captureConfig === "object") {
        captureConfig = res.captureConfig;
      } else if (!captureConfig) {
        await loadCaptureConfig();
      }
      updateReminderBadge(res.allPendingCount ?? res.pendingCount ?? 0);
      renderCaptureControls();
      if (isOpen()) {
        syncTargetOptions();
        renderList();
        if (selectedId && !items.some((it) => it.id === selectedId)) selectedId = "";
        renderEditor();
      }
      return res;
    } catch {
      return null;
    }
  }

  function startNewDraft(seedText = "") {
    selectedId = "";
    renderList();
    renderEditor();
    if (seedText && contentInput) {
      contentInput.value = seedText;
    }
    setMsg("新灵感草稿：自由记录想法，支持点击「智能助手整理」或随时保存留待后续完善。", "var(--muted)");
    setTimeout(() => contentInput?.focus(), 0);
  }

  async function open({ seedText = "", inspirationId = "" } = {}) {
    returnFocusEl = documentRef.activeElement;
    modal?.classList.add("open");
    syncTargetOptions();
    await refresh();
    if (seedText) {
      startNewDraft(seedText);
      return;
    }
    if (inspirationId && items.some((it) => it.id === inspirationId)) {
      selectedId = inspirationId;
      renderList();
      renderEditor();
      setTimeout(() => contentInput?.focus(), 0);
      return;
    }
    const pending = filterInspirations(items, "pending");
    if (pending.length) {
      activeFilter = "pending";
      selectedId = pending[0].id;
      renderList();
      renderEditor();
      setMsg(`当前有 ${pending.length} 条未完善灵感，可继续编辑、请智能助手整理或一键生成任务树。`, "var(--accent)");
    } else {
      startNewDraft("");
    }
  }

  function close() {
    modal?.classList.remove("open");
    returnFocusEl?.focus?.();
    returnFocusEl = null;
  }

  async function saveCurrentDraft({ silent = false } = {}) {
    const rawContent = contentInput?.value.trim() || "";
    if (!rawContent) {
      setMsg("请先输入你的灵感内容再保存。", "var(--status-waiting)");
      contentInput?.focus();
      return null;
    }
    const ctx = getProjectContext?.() || {};
    const payload = {
      title: titleInput?.value.trim() || "",
      rawContent,
      tags: tagsInput?.value.trim() || "",
      needsFollowup: followupCheck ? Boolean(followupCheck.checked) : true,
      projectId: ctx.projectId || null,
      projectName: ctx.projectName || "",
    };
    try {
      const res = selectedId
        ? await api("PATCH", `/api/inspirations/${encodeURIComponent(selectedId)}`, payload)
        : await api("POST", "/api/inspirations", payload);
      selectedId = res.item?.id || selectedId;
      await refresh();
      if (!silent) {
        setMsg(`已保存灵感「${res.item?.title}」${res.item?.needsFollowup ? "（已在顶部保留未完提醒）" : ""}。`, "var(--status-success)");
        onStatus?.(`灵感「${res.item?.title}」已保存。`);
      }
      return res.item;
    } catch (err) {
      setMsg(`保存灵感失败：${err.message}`, "var(--status-error)");
      return null;
    }
  }

  async function organizeCurrent() {
    const saved = await saveCurrentDraft({ silent: true });
    if (!saved) return;
    if (organizeBtn) organizeBtn.disabled = true;
    setMsg("智能助手正在结构化整理灵感（提炼目标、路径范围与拆解步骤）…", "var(--status-waiting)");
    try {
      const res = await api("POST", `/api/inspirations/${encodeURIComponent(saved.id)}/organize`, {});
      await refresh();
      selectedId = res.item?.id || saved.id;
      renderList();
      renderEditor();
      const stepCount = res.organized?.steps?.length || 0;
      setMsg(`✨ 智能助手已完成整理：已提炼 ${stepCount} 个可执行步骤，可继续完善或一键派发生成任务树。`, "var(--status-success)");
      onStatus?.(`智能助手已整理灵感「${res.item?.title}」（${stepCount} 个步骤）。`);
    } catch (err) {
      setMsg(`整理灵感失败：${err.message}`, "var(--status-error)");
    } finally {
      if (organizeBtn) organizeBtn.disabled = false;
    }
  }

  async function dispatchCurrentToTree() {
    const saved = await saveCurrentDraft({ silent: true });
    if (!saved) return;
    const ctx = getProjectContext?.() || {};
    if (!ctx.projectId) {
      setMsg("请先在顶栏选择一个本机工程，再将灵感生成任务树节点。", "var(--status-waiting)");
      return;
    }
    const rawTarget = targetSelect?.value || "local_assistant";
    const isMember = rawTarget.startsWith("member:");
    const target = isMember ? "member" : "local_assistant";
    const memberId = isMember ? rawTarget.slice("member:".length) : "";
    const mode = modeSelect?.value === "replace" ? "replace" : "merge";

    if (dispatchBtn) dispatchBtn.disabled = true;
    setMsg(
      isMember
        ? "正在将整理后的灵感派发给所选 AI 生成工程任务树…"
        : "正在由本地智能助手孵化标准任务树节点并同步左栏…",
      "var(--status-waiting)"
    );
    try {
      const res = await api("POST", `/api/inspirations/${encodeURIComponent(saved.id)}/dispatch-tree`, {
        target,
        memberId,
        mode,
        projectId: ctx.projectId,
      });
      await refresh();
      selectedId = res.item?.id || saved.id;
      renderList();
      renderEditor();
      await onTreeUpdated?.();
      const count = res.generatedCount ?? res.item?.dispatchedTo?.generatedTaskIds?.length ?? 0;
      setMsg(`已成功将灵感「${res.item?.title}」转化为任务树节点${count ? `（新增 ${count} 个节点）` : ""}并同步到左栏。`, "var(--status-success)");
      onStatus?.(`灵感「${res.item?.title}」已生成任务树并同步左栏。`);
    } catch (err) {
      setMsg(`派发生成任务树失败：${err.message}`, "var(--status-error)");
    } finally {
      if (dispatchBtn) dispatchBtn.disabled = false;
    }
  }

  function bindEvents() {
    reminderBtn?.addEventListener("click", () => open());
    modal?.querySelectorAll("[data-insp-close]").forEach((btn) => btn.addEventListener("click", close));
    modal?.addEventListener("click", (e) => {
      if (e.target === modal) close();
    });
    modal?.querySelectorAll("[data-insp-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeFilter = btn.dataset.inspFilter || "pending";
        renderList();
      });
    });
    listEl?.addEventListener("click", (e) => {
      const itemBtn = e.target.closest("[data-insp-select]");
      if (!itemBtn) return;
      selectedId = itemBtn.dataset.inspSelect || "";
      renderList();
      renderEditor();
    });
    documentRef.getElementById("btn-insp-new")?.addEventListener("click", () => startNewDraft(""));
    documentRef.getElementById("btn-insp-save")?.addEventListener("click", () => saveCurrentDraft());
    organizeBtn?.addEventListener("click", () => organizeCurrent());
    dispatchBtn?.addEventListener("click", () => dispatchCurrentToTree());
    captureToggleBtn?.addEventListener("click", () => {
      if (!captureConfig) return;
      updateCaptureConfig({ enabled: !captureConfig.enabled });
    });
    clipboardToggleBtn?.addEventListener("click", () => {
      if (!captureConfig) return;
      updateCaptureConfig({ clipboardEnabled: !captureConfig.clipboardEnabled });
    });
    quickDraftBtn?.addEventListener("click", () => quickDraftCurrent());
    ignoreBtn?.addEventListener("click", () => ignoreCurrent());

    organizedBox?.addEventListener("click", (e) => {
      if (!e.target.closest("#btn-insp-apply-org")) return;
      const item = items.find((it) => it.id === selectedId);
      if (!item?.organized || !contentInput) return;
      const lines = [
        item.organized.summary,
        ...(item.organized.steps || []).map((s, i) => `${i + 1}. ${s.title}：${s.goal}`),
      ].filter(Boolean);
      contentInput.value = lines.join("\n");
      setMsg("已将整理后的结构写入正文，你可以继续补充完善或直接派发生成任务树。", "var(--accent)");
      contentInput.focus();
    });

    deleteBtn?.addEventListener("click", async () => {
      if (!selectedId) return;
      if (deleteArmedId !== selectedId) {
        deleteArmedId = selectedId;
        deleteBtn.textContent = "确认删除？";
        deleteBtn.classList.add("is-armed");
        if (deleteArmTimer) clearTimeout(deleteArmTimer);
        deleteArmTimer = setTimeout(() => {
          deleteArmedId = "";
          deleteBtn.textContent = "删除";
          deleteBtn.classList.remove("is-armed");
        }, 3500);
        return;
      }
      const targetId = selectedId;
      deleteArmedId = "";
      try {
        await api("DELETE", `/api/inspirations/${encodeURIComponent(targetId)}`);
        selectedId = "";
        await refresh();
        setMsg("已删除该灵感记录。", "var(--muted)");
      } catch (err) {
        setMsg(`删除失败：${err.message}`, "var(--status-error)");
      }
    });
  }

  ensureCaptureUi();
  bindEvents();

  return {
    open,
    close,
    isOpen,
    refresh,
    updateReminderBadge,
    handleRemoteUpdate: (payload) => {
      if (typeof payload?.pendingCount === "number") updateReminderBadge(payload.pendingCount);
      if (isOpen()) refresh();
    },
  };
}
