import { byId, node, onClick } from "./dom.js";
import { guiSessionMemberForm as guiMForm } from "./tree-batch-ui.js";
import { assistantDialogs } from "./secretary-cards.js";

const IS_MAC_PLATFORM = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");

export const QUOTA_LBL = { normal: "额度", ample: "充裕", tight: "紧张", exhausted: "耗尽" };
export const quotaTip = (m) => m.quotaFeedback
  ? `实时额度：${m.quotaFeedback.label || QUOTA_LBL[m.quotaFeedback.status]}${m.quotaFeedback.recoverAt ? ` · ${new Date(m.quotaFeedback.recoverAt).toLocaleString()}复原` : ""}`
  : "点击录入实时额度（充裕/紧张/耗尽）";

export function formatShortcutLabel(combo, isMac = IS_MAC_PLATFORM) {
  if (!combo) return "未设置";
  const keyMap = { Comma: ",", Period: ".", Slash: "/", Space: "Space", Enter: "↵" };
  const parts = combo.split("+").map((p) => {
    if (p === "Mod") return isMac ? "⌘" : "Ctrl";
    if (p === "Shift") return isMac ? "⇧" : "Shift";
    if (p === "Alt") return isMac ? "⌥" : "Alt";
    return keyMap[p] || p;
  });
  return isMac ? parts.join("") : parts.join("+");
}

export function eventToShortcutCombo(e) {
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

export function createMemberAndShortcuts({
  state, api, setStatus, renderIcon, refreshMembers, modal, settingsModal, DEFAULT_SHORTCUTS,
  getActiveSettingsTab, openSettingsModal, closeSettingsModal, runGlobalRefresh,
  applyPanels, focusChatInput, togglePanel, inspirationReady, getInspirationController,
}) {
  const fKind = byId("f-kind");
  const fProvider = byId("f-provider");
  const PROVIDER_DEFAULTS = Object.fromEntries([...(fProvider?.options || [])].map(o => {
    const models = o.dataset.models?.split(" ") || [];
    return [o.value, { label: o.text, baseUrl: o.dataset.url, models, defaultModel: models[0] || "" }];
  }));
  function syncKindRows() {
    for (const field of ["provider", "thinking", "baseurl", "model", "apikey", "cli", "mcp"]) {
      const kind = ["cli", "mcp"].includes(field) ? field : "api";
      byId(`row-${field}`).style.display = kind === fKind.value ? "flex" : "none";
    }
    guiMForm("sync", byId, { kind: fKind.value });
  }
  fKind?.addEventListener("change", syncKindRows);
  fProvider?.addEventListener("change", () => {
    const preset = state.secretaryConfig?.providers?.[fProvider.value] || PROVIDER_DEFAULTS[fProvider.value];
    if (!preset) return;
    if (preset.baseUrl) byId("f-baseurl").value = preset.baseUrl;
    if (preset.defaultModel) byId("f-model").value = preset.defaultModel;
    const brandEl = byId("f-brand");
    if (brandEl && ["deepseek", "kimi", "gemini", "chatgpt"].includes(fProvider.value)) {
      brandEl.value = fProvider.value;
    }
  });

  let memberReturnFocus = null;
  function openMemberModal(existing) {
    memberReturnFocus = document.activeElement;
    state.editingMemberId = existing ? existing.id : null;
    byId("modal-title").textContent = existing ? `编辑成员 · ${existing.name}` : "添加 AI 客户端 / API Key 成员";
    document.getElementById("f-name").value = existing?.name || "";
    fKind.value = existing?.kind || "api";
    byId("f-brand").value = existing?.brand || "deepseek";
    byId("f-launch").value = existing?.launchTarget || "";
    guiMForm("fill", byId, { existing });
    if (fProvider) fProvider.value = existing?.provider || "deepseek";
    const fThink = byId("f-thinking");
    if (fThink) fThink.value = existing?.thinkingLevel || "none";
    byId("f-baseurl").value = existing?.baseUrl || "https://api.deepseek.com/v1";
    byId("f-model").value = existing?.model || "deepseek-reasoner";
    const fApiKey = byId("f-apikey");
    fApiKey.value = "";
    fApiKey.placeholder = existing?.keyPreview ? `已存 ${existing.keyPreview}（留空保持不变）` : "sk-...";
    byId("f-cli").value = existing?.cliCommand || "";
    byId("f-mcp").value = existing?.mcpEndpoint || "";
    byId("f-icon").value = "";
    byId("modal-msg").textContent = "";
    byId("btn-del-member").style.display = existing ? "inline-flex" : "none";
    syncKindRows();
    modal.classList.add("open");
    setTimeout(() => document.getElementById("f-name")?.focus(), 0);
  }
  function closeMemberModal() {
    modal.classList.remove("open");
    memberReturnFocus?.focus();
    memberReturnFocus = null;
  }

  const qModal = byId("quota-modal"), qPreset = byId("q-recover-preset");
  let qTarget = null, qSrc = "card";
  const syncQP = () => { const r = byId("q-recover-custom-row"); if (r) r.style.display = qPreset?.value === "custom" ? "flex" : "none"; };
  qPreset?.addEventListener("change", syncQP);
  function openQuotaModal(m, src = "card") {
    qTarget = m; qSrc = src;
    const fb = m.quotaFeedback;
    byId("quota-modal-title").textContent = `实时额度 · ${m.name}`;
    byId("q-status").value = m.quotaStatus || "normal";
    byId("q-note").value = fb?.note || "";
    qPreset.value = fb?.recoverAt ? "custom" : "";
    const d = fb?.recoverAt ? new Date(fb.recoverAt) : null;
    byId("q-recover-at").value = d && Number.isFinite(d.getTime()) ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
    byId("quota-modal-msg").textContent = "";
    syncQP();
    qModal?.classList.add("open");
  }
  const closeQuotaModal = () => { qModal?.classList.remove("open"); qTarget = null; };
  onClick(byId("btn-close-quota"), closeQuotaModal);
  onClick(byId("btn-cancel-quota"), closeQuotaModal);
  async function saveQuotaFeedback(id, body) {
    const res = await api("PUT", `/api/members/${encodeURIComponent(id)}/quota`, body);
    await refreshMembers();
    setStatus(`已更新 @${res.member?.name || id} 实时额度：${res.quotaFeedback?.label || "正常"}`);
  }
  onClick(byId("btn-save-quota"), async () => {
    if (!qTarget) return;
    try {
      const status = byId("q-status").value, p = qPreset.value;
      const body = { status, note: byId("q-note").value.trim(), source: qSrc };
      if (status !== "normal" && p === "custom" && byId("q-recover-at").value) body.recoverAt = new Date(byId("q-recover-at").value).toISOString();
      else if (status !== "normal" && p && p !== "custom") body.recoverInMinutes = Number(p);
      await saveQuotaFeedback(qTarget.id, body);
      closeQuotaModal();
    } catch (err) { byId("quota-modal-msg").textContent = err.message; }
  });
  onClick(byId("btn-reset-quota"), async () => {
    if (!qTarget) return;
    try { await saveQuotaFeedback(qTarget.id, { status: "normal", source: qSrc }); closeQuotaModal(); }
    catch (err) { byId("quota-modal-msg").textContent = err.message; }
  });

  onClick(byId("btn-close-modal"), closeMemberModal);
  onClick(byId("btn-cancel-modal"), closeMemberModal);

  const showSubscription = assistantDialogs(api, state, setStatus);
  onClick(byId("btn-save-member"), async () => {
    const payload = {
      name: document.getElementById("f-name").value.trim(),
      kind: fKind.value,
      brand: byId("f-brand").value,
      provider: byId("f-provider")?.value || "deepseek",
      thinkingLevel: byId("f-thinking")?.value || "none",
      launchTarget: byId("f-launch").value.trim(),
      baseUrl: byId("f-baseurl").value.trim(),
      model: byId("f-model").value.trim(),
      apiKey: byId("f-apikey").value.trim() || undefined,
      cliCommand: byId("f-cli").value.trim(),
      mcpEndpoint: byId("f-mcp").value.trim(),
    };
    guiMForm("read", byId, { kind: fKind.value, payload });
    try {
      const saved = state.editingMemberId
        ? await api("PATCH", `/api/members/${encodeURIComponent(state.editingMemberId)}`, payload)
        : await api("POST", "/api/members", payload);
      const iconFile = byId("f-icon").files?.[0];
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
      showSubscription(saved.subscriptionPrompt);
      await refreshMembers();
      setStatus(`成员 @${saved.member.name} 已保存；真实握手结果：${hs.handshake.detail}`);
    } catch (err) {
      byId("modal-msg").textContent = err.message;
    }
  });
  onClick(byId("btn-del-member"), async () => {
    if (!state.editingMemberId) return;
    await api("DELETE", `/api/members/${encodeURIComponent(state.editingMemberId)}`);
    closeMemberModal();
    await refreshMembers();
  });

  function renderSettingsClients() {
    const box = byId("settings-clients-list");
    if (!box) return;
    box.textContent = "";
    if (!state.members.length) return box.append(node("div", "muted", "点击「＋ 添加客户端」开始配置。"));
    state.members.forEach((m) => {
      const row = node("div", "client-list-row");
      const left = node("div", "client-list-left");
      const icon = node("div", "client-icon");
      renderIcon(icon, m);
      const info = node("div", "settings-row-info");
      const title = node("span", "settings-row-title");
      const thinkHint = m.kind === "api" && m.thinkingLevel && m.thinkingLevel !== "none" ? ` · 思考:${m.thinkingLevel}` : "";
      const modelHint = m.kind === "api" && m.model ? ` (${m.model}${thinkHint})` : "";
      const canon = m.hiddenCard && m.canonicalMemberId ? state.members.find((x) => x.id === m.canonicalMemberId) : null;
      title.textContent = `${m.name} · ${m.tier || m.kind}${modelHint}${canon ? ` · 后端通道(并入 @${canon.name})` : ""}`;
      const sub = node("span", "settings-row-sub");
      const hs = m.handshake;
      sub.textContent = hs?.ok ? `已连通 · ${hs.detail || hs.status} (${hs.latencyMs ?? 0}ms)` : (hs?.detail || "未握手");
      info.append(title, sub);
      left.append(icon, info);

      const acts = node("div");
      acts.style.display = "flex";
      acts.style.gap = "6px";
      if (m.kind !== "mcp") {
        const qSel = byId("q-status").cloneNode(true);
        qSel.removeAttribute("id");
        qSel.className = "settings-quota-select";
        qSel.title = quotaTip(m);
        qSel.value = m.quotaStatus || "normal";
        qSel.addEventListener("change", () => saveQuotaFeedback(m.id, { status: qSel.value, source: "settings" }).catch((e) => setStatus(e.message)));
        const bQ = node("button", "btn btn-xs", m.quotaFeedback?.recoverAt ? "定时" : "额度");
        bQ.title = "设置恢复时间与备注";
        onClick(bQ, () => openQuotaModal(m, "settings"));
        acts.append(qSel, bQ);
      }
      const bHs = node("button", "btn btn-xs", "握手");
      onClick(bHs, async () => {
        try {
          setStatus(`正在对 @${m.name} 执行握手测试…`);
          const res = await api("POST", `/api/members/${encodeURIComponent(m.id)}/handshake`, {});
          await refreshMembers();
          setStatus(`@${m.name} 握手完成：${res.handshake?.detail || res.handshake?.status}`);
        } catch (err) {
          setStatus(`握手失败：${err.message}`);
        }
      });
      const bEdit = node("button", "btn btn-xs btn-primary", "编辑");
      onClick(bEdit, () => openMemberModal(m));
      acts.append(bHs, bEdit);
      row.append(left, acts);
      box.append(row);
    });
  }

  function getProviderMeta(providerKey) {
    return state.secretaryConfig?.providers?.[providerKey] || PROVIDER_DEFAULTS[providerKey] || PROVIDER_DEFAULTS.custom;
  }

  let recordingShortcutId = null;
  const defaultBindings = () => Object.fromEntries(DEFAULT_SHORTCUTS.map(s => [s.id, s.combo]));
  let shortcutBindings = defaultBindings();
  try {
    const savedSc = JSON.parse(localStorage.getItem("ps-shortcuts-v1") || "null");
    if (savedSc && typeof savedSc === "object") {
      for (const s of DEFAULT_SHORTCUTS) {
        if (typeof savedSc[s.id] === "string" && savedSc[s.id].trim()) shortcutBindings[s.id] = savedSc[s.id].trim();
      }
    }
  } catch {}
  function saveShortcuts() {
    try { localStorage.setItem("ps-shortcuts-v1", JSON.stringify(shortcutBindings)); } catch {}
  }

  const captureUrl = "/api/inspirations/capture/config";
  let captureEnabled = false, savingHotkey = false;
  function syncHotkey(config) {
    captureEnabled = config.enabled;
    const parts = config.hotkey.toLowerCase().split("+").map(k => k.trim());
    const key = parts.pop();
    if (!/^[a-z0-9]$/.test(key) || !parts.length) return;
    const combo = [parts.some(k => ["cmd", "command", "ctrl", "control"].includes(k)) && "Mod",
      parts.includes("shift") && "Shift", parts.some(k => ["alt", "option"].includes(k)) && "Alt",
      key.toUpperCase()].filter(Boolean).join("+");
    shortcutBindings.openInspiration = combo;
    saveShortcuts();
    syncShortcutTooltips();
    if (getActiveSettingsTab?.() === "shortcuts") renderSettingsShortcuts();
  }
  async function changeHotkey(combo, reset = false) {
    if (savingHotkey) return;
    savingHotkey = true;
    try {
      const hotkey = combo.toLowerCase().replace("mod", "command").replace("alt", "option");
      const { config } = await api("PATCH", captureUrl, { hotkey });
      if (reset) shortcutBindings = defaultBindings();
      syncHotkey(config);
      window.webkit?.messageHandlers?.psHost?.postMessage({ action: "inspiration_capture_refresh" });
      setStatus(config.enabled ? "灵感热键已同步" : "已保存，开启灵感捕获后全局生效");
    } catch (e) { setStatus("热键保存失败 " + e.message); }
    finally { savingHotkey = false; renderSettingsShortcuts(); }
  }
  api("GET", captureUrl).then(r => syncHotkey(r.config)).catch(() => setStatus("未能读取全局热键"));
  window.__psHotkeyConflict = () => setStatus("全局热键被占用，请在设置中更换");
  window.__psQuickNote = async seed => {
    await inspirationReady;
    const insp = getInspirationController?.();
    if (insp?.isOpen()) return byId("insp-content")?.focus();
    if (seed === undefined && captureEnabled) {
      try { seed = await navigator.clipboard.readText(); } catch {}
    }
    if (insp?.isOpen()) return;
    if (/PRIVATE KEY|(?:sk-|pk-|rk-|ps_|tf_|gh[pousr]_|github_pat_|AIza|AKIA|Bearer\s|eyJ)[\w.~-]{8,}|(?:api.?key|token|secret|password|passwd|pwd|密码)\s*[:=：]/i.test(seed)) seed = "";
    await insp?.open({ seedText: seed?.slice(0, 4000) });
    if (!seed) byId("btn-insp-new")?.click();
  };

  function syncShortcutTooltips() {
    for (const btn of document.querySelectorAll("[data-hotkey]")) {
      btn.title = btn.title.replace(/\([^)]*\)/, "(" + formatShortcutLabel(shortcutBindings[btn.dataset.hotkey]) + ")");
    }
  }
  for (const { id, button } of DEFAULT_SHORTCUTS) {
    onClick(button, () => {
      recordingShortcutId = recordingShortcutId === id ? null : id;
      renderSettingsShortcuts();
    });
  }
  function renderSettingsShortcuts() {
    for (const { id, button } of DEFAULT_SHORTCUTS) {
      const active = recordingShortcutId === id;
      button.classList.toggle("recording", active);
      button.textContent = active ? "请按下组合键…" : formatShortcutLabel(shortcutBindings[id]);
      button.title = active ? "按下新快捷键组合，或按 Esc 取消" : "点击重新录制此快捷键";
    }
    syncShortcutTooltips();
  }
  onClick(byId("btn-reset-shortcuts"), () => {
    recordingShortcutId = null;
    changeHotkey("Mod+Alt+I", true);
  });

  async function triggerShortcutAction(actionId) {
    switch (actionId) {
      case "globalRefresh":
        await runGlobalRefresh();
        break;
      case "openSettings":
        if (settingsModal?.classList.contains("open")) closeSettingsModal();
        else openSettingsModal(getActiveSettingsTab?.());
        break;
      case "focusInput":
        if (state.minimized.composer) { state.minimized.composer = false; applyPanels(); }
        focusChatInput();
        break;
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
        const inp = byId("cmd-input");
        if (inp) { inp.value = "@新功能 "; focusChatInput(); }
        break;
      }
      case "openInspiration":
        await window.__psQuickNote();
        break;
    }
  }

  function handleRecordingKey(e) {
    if (!recordingShortcutId) return false;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      recordingShortcutId = null;
      renderSettingsShortcuts();
      return true;
    }
    const combo = eventToShortcutCombo(e);
    if (!combo) return true;
    if (DEFAULT_SHORTCUTS.some(s => s.id !== recordingShortcutId && shortcutBindings[s.id] === combo)) {
      setStatus("快捷键已占用，请换一个组合键");
      return true;
    }
    if (recordingShortcutId === "openInspiration") {
      if (!/\+[A-Z0-9]$/.test(combo)) { setStatus("灵感热键仅支持字母或数字组合键"); return true; }
      recordingShortcutId = null;
      changeHotkey(combo);
      return true;
    }
    shortcutBindings[recordingShortcutId] = combo;
    recordingShortcutId = null;
    saveShortcuts();
    renderSettingsShortcuts();
    setStatus(`已更新快捷键：${formatShortcutLabel(combo)}`);
    return true;
  }

  function handleShortcutKey(e) {
    if (e.isComposing || e.keyCode === 229) return false;
    const combo = eventToShortcutCombo(e);
    if (!combo) return false;
    const matched = DEFAULT_SHORTCUTS.find((s) => shortcutBindings[s.id] === combo);
    if (!matched) return false;
    e.preventDefault();
    if (!e.repeat) triggerShortcutAction(matched.id);
    return true;
  }

  syncShortcutTooltips();

  return {
    openMemberModal,
    closeMemberModal,
    openQuotaModal,
    renderSettingsClients,
    renderSettingsShortcuts,
    getProviderMeta,
    syncHotkey,
    triggerShortcutAction,
    handleRecordingKey,
    handleShortcutKey,
    clearRecording: () => { recordingShortcutId = null; },
  };
}
