import { byId, onClick, escapeHtml, fmtTokens, fmtMoney } from "./dom.js";

const esc = escapeHtml;
const tok = (n) => fmtTokens(n, { million: true, lower: true });
const pad2 = (n) => String(n).padStart(2, "0");
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const monthKey = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
const parseDayKey = (k) => { const [y, m, d] = String(k || "").split("-").map(Number); return new Date(y || 1970, (m || 1) - 1, d || 1); };
const shiftMonthKey = (mk, delta) => { const [y, m] = String(mk || monthKey()).split("-").map(Number); return monthKey(new Date(y, m - 1 + delta, 1)); };
const csvCell = (v) => { const s = String(v ?? ""); return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
const heatLevel = (tokens, max) => { const r = (Number(tokens) || 0) / (Number(max) || 0); return !(r > 0) ? 0 : r >= 0.75 ? 4 : r >= 0.45 ? 3 : r >= 0.2 ? 2 : 1; };

function bindTablistKeyboard(container, selector) {
  container?.addEventListener("keydown", (ev) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
    const tabs = [...container.querySelectorAll(selector)];
    const idx = tabs.indexOf(document.activeElement);
    if (!tabs.length || idx < 0) return;
    ev.preventDefault();
    const next = ev.key === "ArrowRight" ? (idx + 1) % tabs.length : ev.key === "ArrowLeft" ? (idx - 1 + tabs.length) % tabs.length : ev.key === "Home" ? 0 : tabs.length - 1;
    tabs[next]?.focus();
    tabs[next]?.click();
  });
}

export function createLedgerController({ api, getProjects, getCurrentProjectId, setStatus, openPricing, openLedgerTab }) {
  let viewMode = "workspace", selectedMonth = monthKey(), selectedDay = null, period = "today";
  let lastSummary = null, lastCalendar = null, badgeTimer = null, refreshTimer = null, inlineStatusTimer = null;
  let isOpen = false, isMaximized = false, modelSearch = "", modelSortKey = "cost", modelSortDir = "desc";
  const collapsedWorkspaces = new Set(), knownWorkspaces = new Map(), knownProjects = new Map();

  const badgeEl = byId("ledger-today-badge"), modalEl = byId("ledger-modal"), dialogEl = byId("ledger-modal-dialog");
  const closeEls = [...document.querySelectorAll("[data-ledger-close]")], openPricingEl = byId("ledger-open-pricing");
  const scopeTabsEl = byId("ledger-scope-tabs"), periodTabsEl = byId("ledger-period-tabs");
  const periodBtns = [...document.querySelectorAll("[data-ledger-period]")], rangeBadgeEl = byId("ledger-range-badge");
  const summaryLineEl = byId("ledger-summary-line"), currencyLabelEl = byId("ledger-currency-label"), currencySelectEl = byId("ledger-currency-select");
  const maximizeBtn = byId("btn-ledger-maximize"), inlineStatusEl = byId("ledger-inline-status"), activeFiltersEl = byId("ledger-active-filters");
  const metaEl = byId("ledger-view-hint"), wsFilterEl = byId("ledger-workspace-filter"), projFilterEl = byId("ledger-project-filter");
  const scanBtn = byId("btn-ledger-scan-local"), copyBtn = byId("btn-ledger-copy"), exportBtn = byId("btn-ledger-export");
  const refreshBtn = byId("btn-ledger-refresh"), clearBtn = byId("btn-ledger-clear"), kpiGridEl = byId("ledger-kpi-grid");
  const calPrevBtn = byId("btn-ledger-cal-prev"), calTodayBtn = byId("btn-ledger-cal-today"), calNextBtn = byId("btn-ledger-cal-next");
  const calMonthEl = byId("ledger-cal-month"), calWrapEl = byId("ledger-calendar-wrap"), calDetailEl = byId("ledger-cal-detail");
  const viewTabsEl = byId("ledger-view-tabs"), viewBodyEl = byId("ledger-view-body"), byModelEl = byId("ledger-by-model");
  const modelSearchEl = byId("ledger-model-search"), viewTabBtns = [...document.querySelectorAll("[data-ledger-view]")];

  function showInlineStatus(message, kind = "", autoHideMs = 4500) {
    if (inlineStatusTimer) { clearTimeout(inlineStatusTimer); inlineStatusTimer = null; }
    if (!inlineStatusEl) return;
    if (!message) { inlineStatusEl.classList.add("hidden"); inlineStatusEl.textContent = ""; return; }
    inlineStatusEl.classList.remove("hidden", "is-ok", "is-error");
    if (kind === "is-ok" || kind === "is-error") inlineStatusEl.classList.add(kind);
    inlineStatusEl.innerHTML = `<span>${esc(message)}</span><button type="button" class="btn btn-ghost btn-xs" data-dismiss-inline-status aria-label="关闭提示">✕</button>`;
    onClick(inlineStatusEl.querySelector("[data-dismiss-inline-status]"), () => showInlineStatus(""));
    if (autoHideMs > 0) inlineStatusTimer = setTimeout(() => { inlineStatusTimer = null; inlineStatusEl.classList.add("hidden"); }, autoHideMs);
  }

  function getPeriodRange(target = period) {
    const today = dayKey(), td = parseDayKey(today);
    if (target === "week" || target === "7d") {
      const start = new Date(td);
      start.setDate(td.getDate() - (target === "week" ? (td.getDay() + 6) % 7 : 6));
      return { start: dayKey(start), end: today };
    }
    if (target === "month") {
      const m = selectedMonth || monthKey(), [y, mm] = m.split("-").map(Number);
      const end = m === monthKey() ? today : `${m}-${pad2(new Date(y, mm, 0).getDate())}`;
      return { start: `${m}-01`, end };
    }
    return { start: today, end: today };
  }

  function periodRangeLabel(target = period) {
    const r = getPeriodRange(target);
    return target === "today" ? `今日 ${r.start}` : target === "month" ? (selectedMonth || monthKey()) : `${r.start.slice(5)} ~ ${r.end.slice(5)}`;
  }

  function aggregateDays(days = [], data = null) {
    let totalTokens = 0, mainTokens = 0, secretaryTokens = 0, costUsd = 0, fallbackCost = 0, hasUsd = false, calls = 0;
    for (const d of days) {
      totalTokens += Number(d.totalTokens) || 0;
      mainTokens += Number(d.mainTokens) || 0;
      secretaryTokens += Number(d.secretaryTokens) || 0;
      if (d.costUsd != null) { costUsd += Number(d.costUsd) || 0; hasUsd = true; }
      fallbackCost += Number(d.cost ?? d.displayCost ?? 0) || 0;
      calls += Number(d.calls) || 0;
    }
    const cur = String(data?.currency || "CNY").toUpperCase();
    const rate = Number(data?.rates?.[cur] ?? (cur === "CNY" ? data?.usdToCnyRate : 1)) || 1;
    const cost = hasUsd && data ? Number((costUsd * rate).toFixed(cur === "JPY" ? 2 : 4)) : fallbackCost;
    return { totalTokens, mainTokens, secretaryTokens, cost, costUsd, calls };
  }

  function getActiveStats(data) {
    if (selectedDay) {
      const day = data?.calendar?.days?.find((d) => d.date === selectedDay);
      if (day) return {
        totalTokens: Number(day.totalTokens ?? day.tokens) || 0, mainTokens: Number(day.mainTokens) || 0,
        secretaryTokens: Number(day.secretaryTokens) || 0, cost: Number(day.cost ?? day.displayCost ?? 0) || 0,
        calls: Number(day.calls) || 0, label: selectedDay, isDay: true,
      };
    }
    const r = getPeriodRange(period);
    const byDay = (data?.byDay || []).filter((d) => d.date >= r.start && d.date <= r.end);
    const label = period === "today" ? `今日 ${r.start}` : period === "month" ? `本月 ${selectedMonth || monthKey()}` : period === "week" ? "本周" : "近 7 日";
    return { ...aggregateDays(byDay, data), label, isDay: false };
  }

  function buildFilterParams({ includeMonth = true, includeDateRange = false } = {}) {
    const qs = new URLSearchParams();
    const wsId = wsFilterEl?.value || "", projVal = projFilterEl?.value || "";
    if (wsId) qs.set("workspaceId", wsId);
    const pid = projVal === "__current__" ? (getCurrentProjectId?.() || "") : projVal;
    if (pid) qs.set("projectId", pid);
    if (includeMonth && selectedMonth) qs.set("month", selectedMonth);
    if (includeDateRange) {
      const r = selectedDay ? { start: selectedDay, end: selectedDay } : getPeriodRange(period);
      if (r?.start) qs.set("startDate", r.start);
      if (r?.end) qs.set("endDate", r.end);
    }
    return qs;
  }

  function updateBadgeFromSummary(data) {
    if (!badgeEl || !data?.totals) return;
    const t = data.totals, todayCost = fmtMoney(t.todayCost ?? t.todayDisplayCost ?? 0, data.symbol || "¥", data.currency || "CNY");
    badgeEl.textContent = `今日：${tok(t.todayTokens || 0)} tok · ${todayCost}`;
    badgeEl.title = `今日 Token 消耗：${(t.todayTokens || 0).toLocaleString("en-US")} tok / ${todayCost}（点击打开 Token 账本）`;
  }

  function syncFilterOptions(data) {
    for (const ws of data?.byWorkspace || []) { const id = ws.workspaceId || ws.workspaceName || ""; if (id) knownWorkspaces.set(id, ws.workspaceName || id); }
    if (wsFilterEl) {
      const prev = wsFilterEl.value, seen = new Set([""]), opts = ['<option value="">全部工作区</option>'];
      for (const [id, name] of knownWorkspaces) if (id && !seen.has(id)) { seen.add(id); opts.push(`<option value="${esc(id)}">${esc(name)}</option>`); }
      wsFilterEl.innerHTML = opts.join("");
      wsFilterEl.value = seen.has(prev) ? prev : "";
    }
    for (const p of [...(data?.registeredProjects || []), ...(data?.byProject || [])]) if (p?.projectId) knownProjects.set(p.projectId, p.projectName || p.projectId);
    for (const p of getProjects?.() || []) if (p?.id) knownProjects.set(p.id, p.name || p.id);
    if (projFilterEl) {
      const prev = projFilterEl.value, seen = new Set(["", "__current__"]);
      const opts = ['<option value="">全部本机工程（总览）</option>', '<option value="__current__">仅当前选中工程</option>'];
      for (const [id, name] of knownProjects) if (id && !seen.has(id)) { seen.add(id); opts.push(`<option value="${esc(id)}">${esc(name)}</option>`); }
      projFilterEl.innerHTML = opts.join("");
      projFilterEl.value = seen.has(prev) ? prev : "";
    }
    renderScopeTabs(data);
    if (currencyLabelEl && data?.currency) currencyLabelEl.textContent = `${data.symbol || "¥"} ${data.currency}`;
    if (currencySelectEl && data?.currency) currencySelectEl.value = data.currency;
  }

  function renderActiveFilters() {
    if (!activeFiltersEl) return;
    const chips = [], chip = (label, key, aria) => `<span class="ledger-filter-chip">${label}<button type="button" data-clear-filter="${key}" aria-label="${aria}">✕</button></span>`;
    if (wsFilterEl?.value) chips.push(chip(`工作区：${esc(wsFilterEl.selectedOptions?.[0]?.textContent || wsFilterEl.value)}`, "workspace", "清除工作区筛选"));
    if (projFilterEl?.value) chips.push(chip(`工程：${esc(projFilterEl.selectedOptions?.[0]?.textContent || projFilterEl.value)}`, "project", "清除工程筛选"));
    if (selectedDay) chips.push(chip(`单日：${esc(selectedDay)}`, "day", "取消单日筛选"));
    if (modelSearch.trim()) chips.push(chip(`模型搜索：${esc(modelSearch.trim())}`, "model", "清除模型搜索"));
    activeFiltersEl.classList.toggle("hidden", !chips.length);
    activeFiltersEl.innerHTML = chips.length ? `${chips.join("")}<button type="button" class="btn btn-ghost btn-xs" data-clear-filter="all">清除全部筛选</button>` : "";
  }

  const getActiveScopeProjectId = () => { const raw = projFilterEl?.value || ""; return raw === "__current__" ? (getCurrentProjectId?.() || "") : raw; };

  function renderScopeTabs(data) {
    if (!scopeTabsEl) return;
    const activePid = getActiveScopeProjectId(), list = [], seen = new Set();
    for (const p of data?.registeredProjects || []) if (p?.projectId && !seen.has(p.projectId)) { seen.add(p.projectId); list.push({ id: p.projectId, name: p.projectName || p.projectId }); }
    for (const p of getProjects?.() || []) if (p?.id && !seen.has(p.id)) { seen.add(p.id); list.push({ id: p.id, name: p.name || p.id }); }
    scopeTabsEl.innerHTML = [
      `<button type="button" role="tab" data-ledger-scope="" aria-selected="${activePid === ""}">总览</button>`,
      ...list.map((p) => `<button type="button" role="tab" data-ledger-scope="${esc(p.id)}" aria-selected="${activePid === p.id}">${esc(p.name)}</button>`),
    ].join("");
  }

  function renderKpis(data) {
    if (!kpiGridEl || !data?.totals) return;
    const t = data.totals, allTime = data.allTimeTotals || t, sym = data.symbol || "¥", cur = data.currency || "CNY";
    const active = getActiveStats(data), allCost = fmtMoney(allTime.cost ?? allTime.displayCost ?? 0, sym, cur), activeCost = fmtMoney(active.cost, sym, cur);
    const secShare = active.totalTokens > 0 ? ((active.secretaryTokens / active.totalTokens) * 100).toFixed(1) : "0.0";
    const mainShare = active.totalTokens > 0 ? ((active.mainTokens / active.totalTokens) * 100).toFixed(1) : "0.0";
    const local = data.localSecretary || {}, rss = local.peakRssBytes > 0 ? (local.peakRssBytes / 1e6).toFixed(1) + " MB" : "暂无采样";
    const kpi = (l, v, s) => `<div class="ledger-kpi"><div class="ledger-kpi-label">${esc(l)}</div><div class="ledger-kpi-val">${esc(v)}</div><div class="ledger-kpi-sub">${esc(s)}</div></div>`;
    const today = fmtMoney(t.todayCost ?? t.todayDisplayCost ?? 0, sym, cur);
    const main = tok(allTime.mainTokens ?? allTime.executionTokens ?? 0);
    const share = Number(allTime.secretarySharePct ?? 0).toFixed(1);
    kpiGridEl.innerHTML = `${kpi(`总 Token · ${active.label || periodRangeLabel()}`, tok(active.totalTokens), `${active.calls || 0} 次调用 · 累计 ${tok(allTime.totalTokens || 0)}`)}${kpi(`估算费用 (${cur})`, activeCost, `累计 ${allCost} · 今日 ${today}`)}${kpi("主力 AI 消耗", tok(active.mainTokens), `占 ${mainShare}% · 累计 ${main}`)}${kpi("外接智能助手 Token 占比", secShare + "%", `智能助手 ${tok(active.secretaryTokens)} tok · 累计占比 ${share}%`)}<div class="ledger-kpi" style="grid-column:1/-1"><div class="ledger-kpi-label">本地智能助手 · 端侧运行 · API 费用为零</div><div class="ledger-kpi-sub">${Number(local.calls || 0)} 次推理 · 累计 ${(Number(local.latencyMs || 0) / 1000).toFixed(2)} 秒 · RSS 采样峰值 ${rss}</div></div>`;
  }

  function renderCalendar(cal, symbol = "¥", currency = "CNY") {
    lastCalendar = cal;
    if (calMonthEl && cal?.month) calMonthEl.textContent = cal.month;
    if (calTodayBtn) calTodayBtn.disabled = (cal?.month || selectedMonth) === monthKey() && !selectedDay;
    if (!calWrapEl) return;
    if (!cal || !Array.isArray(cal.days)) { calWrapEl.innerHTML = '<div class="empty-hint">暂无日历数据</div>'; return; }
    const today = dayKey(), range = getPeriodRange(period), maxTok = Number(cal.maxDayTokens) || 0;
    const cells = Array.from({ length: Number(cal.firstWeekday) || 0 }, () => '<div class="ledger-cal-cell is-pad" aria-hidden="true"></div>');
    for (const d of cal.days) {
      const dayTokens = Number(d.totalTokens ?? d.tokens) || 0, isFuture = d.date > today, isSel = d.date === selectedDay;
      const inPeriod = !isFuture && (period === "month" ? String(d.date).startsWith(selectedMonth || monthKey()) : d.date >= range.start && d.date <= range.end);
      const cls = ["ledger-cal-cell", d.date === today && "is-today", isSel && "is-selected", inPeriod && "is-in-period", isFuture && "is-future"].filter(Boolean).join(" ");
      cells.push(`<button type="button" class="${cls}" data-cal-day="${esc(d.date)}" data-level="${heatLevel(dayTokens, maxTok)}" aria-pressed="${isSel}" ${isFuture ? "disabled" : ""} title="${esc(d.date)} · ${esc(tok(dayTokens))} tok · ${esc(fmtMoney(d.cost ?? d.displayCost ?? 0, symbol, currency))}"><span class="ledger-cal-num">${esc(Number(String(d.date).split("-")[2]) || "")}</span>${dayTokens > 0 ? `<span class="ledger-cal-tok">${esc(tok(dayTokens))}</span>` : ""}</button>`);
    }
    calWrapEl.innerHTML = `<div class="ledger-cal-weekdays">${["日", "一", "二", "三", "四", "五", "六"].map((w) => `<span>${w}</span>`).join("")}</div><div class="ledger-cal-grid">${cells.join("")}</div>`;
    renderCalendarDetail(cal, symbol, currency);
  }

  function renderCalendarDetail(cal, symbol = "¥", currency = "CNY") {
    if (!calDetailEl) return;
    if (!cal) { calDetailEl.textContent = ""; return; }
    const dayObj = selectedDay ? cal.days?.find((x) => x.date === selectedDay) : null;
    if (dayObj) {
      const dayTokens = Number(dayObj.totalTokens ?? dayObj.tokens) || 0;
      const secShare = dayTokens > 0 ? (((dayObj.secretaryTokens || 0) / dayTokens) * 100).toFixed(1) : "0.0";
      calDetailEl.innerHTML = `<span><strong>${esc(dayObj.date)}</strong>：共 ${esc(tok(dayTokens))} tok（${esc(fmtMoney(dayObj.cost ?? dayObj.displayCost ?? 0, symbol, currency))}，${esc(String(dayObj.calls || 0))} 次调用），主力 ${esc(tok(dayObj.mainTokens || 0))} · 智能助手 ${esc(tok(dayObj.secretaryTokens || 0))}（${esc(secShare)}%）</span><button type="button" class="btn btn-xs" data-cal-clear-day>取消单日筛选</button>`;
    } else {
      calDetailEl.innerHTML = `<span><strong>${esc(cal.month)} 月度汇总</strong>：共 ${esc(tok(cal.totalTokens || 0))} tok · ${esc(fmtMoney(cal.totalCost ?? 0, symbol, currency))} · ${esc(String(cal.totalCalls || 0))} 次调用（点击任意日期查看当日明细）</span>`;
    }
  }

  function renderSummaryLine(data) {
    if (!summaryLineEl || !data?.totals) return;
    const sym = data.symbol || "¥", cur = data.currency || "CNY", byDay = Array.isArray(data.byDay) ? data.byDay : [];
    const cost = (a) => fmtMoney(a, sym, cur), todayDay = byDay.find((d) => d.date === dayKey());
    const inRange = (p) => { const r = getPeriodRange(p); return aggregateDays(byDay.filter((d) => d.date >= r.start && d.date <= r.end), data); };
    const wk = inRange("week"), d7 = inRange("7d"), m = selectedMonth || monthKey();
    const mo = aggregateDays(byDay.filter((d) => String(d.date).startsWith(m)), data);
    const tTok = todayDay ? Number(todayDay.totalTokens) || 0 : Number(data.totals.todayTokens) || 0;
    const tCost = todayDay ? Number(todayDay.cost ?? todayDay.displayCost ?? 0) : Number(data.totals.todayCost ?? data.totals.todayDisplayCost ?? 0);
    summaryLineEl.textContent = `今日：${tok(tTok)} tok（约 ${cost(tCost)}） · 本周：${tok(wk.totalTokens)} tok（约 ${cost(wk.cost)}） · 近 7 日：${tok(d7.totalTokens)} tok（约 ${cost(d7.cost)}） · ${m}：${tok(mo.totalTokens)} tok（约 ${cost(mo.cost)}）`;
  }

  const renderRangeBadge = () => { if (rangeBadgeEl) rangeBadgeEl.textContent = selectedDay || periodRangeLabel(); };
  const renderPeriodTabs = () => { for (const b of periodBtns) b.setAttribute("aria-selected", String(b.dataset.ledgerPeriod === period)); };

  function renderSplitBar(mainTokens, secretaryTokens, totalTokens) {
    const total = Math.max(0, Number(totalTokens) || 0);
    const secPct = total > 0 ? Math.min(100, Math.max(0, ((Number(secretaryTokens) || 0) / total) * 100)) : 0;
    const mainPct = total > 0 ? Math.max(0, 100 - secPct) : 0;
    return `<div class="ledger-split-wrap" title="主力 AI ${mainPct.toFixed(1)}% · 智能助手 ${secPct.toFixed(1)}%"><div class="ledger-split-bar"><div class="ledger-split-main" style="width:${mainPct.toFixed(1)}%"></div><div class="ledger-split-sec" style="width:${secPct.toFixed(1)}%"></div></div><div class="ledger-split-legend"><span>主力 AI ${esc(tok(mainTokens))} (${mainPct.toFixed(0)}%)</span><span>智能助手 ${esc(tok(secretaryTokens))} (${secPct.toFixed(1)}%)</span></div></div>`;
  }

  function renderWorktreeChips(worktrees) {
    if (!Array.isArray(worktrees) || !worktrees.length) return "";
    return `<div class="ledger-wt-chips">${worktrees.map((wt) => { const l = wt.label || wt.name || wt.worktreePath || "worktree"; return `<span class="ledger-wt-chip" title="${esc(wt.worktreePath || wt.path || l)}">${esc(l)} · ${esc(tok(wt.totalTokens || 0))}</span>`; }).join("")}</div>`;
  }

  function renderProjectCard(p, symbol, currency, showWorkspace = false) {
    const isFiltered = Boolean(projFilterEl && p.projectId && projFilterEl.value === p.projectId);
    const drillBtn = p.projectId && p.projectId !== "unassigned" ? `<button type="button" class="ledger-proj-drill" data-drill-project="${esc(p.projectId)}">${isFiltered ? "取消仅看" : "仅看此工程"}</button>` : "";
    return `<div class="ledger-proj-card"><div class="ledger-proj-head"><div class="ledger-proj-title"><strong>${esc(p.projectName || p.projectId || "未归属工程")}</strong>${showWorkspace && p.workspaceName ? `<span class="role-tag">${esc(p.workspaceName)}</span>` : ""}${drillBtn}</div><div class="ledger-proj-meta"><span>${esc(tok(p.totalTokens || 0))} tok</span><strong>${esc(fmtMoney(p.cost ?? p.displayCost ?? 0, symbol, currency))}</strong><span class="muted">${esc(String(p.calls || 0))} 次</span></div></div>${renderSplitBar(p.mainTokens ?? p.executionTokens ?? 0, p.secretaryTokens ?? 0, p.totalTokens || 0)}${renderWorktreeChips(p.worktrees)}</div>`;
  }

  function renderActiveView(data) {
    if (!viewBodyEl) return;
    const sym = data?.symbol || "¥", cur = data?.currency || "CNY";
    for (const b of viewTabBtns) b.setAttribute("aria-selected", String(b.dataset.ledgerView === viewMode));

    if (viewMode === "workspace") {
      const list = data?.byWorkspace || [];
      if (!list.length) { viewBodyEl.innerHTML = '<div class="empty-hint">暂无工作区账本记录</div>'; return; }
      const projectsByWs = new Map();
      for (const p of data?.byProject || []) {
        const key = p.workspaceId || p.workspaceName || "default";
        (projectsByWs.get(key) || projectsByWs.set(key, []).get(key)).push(p);
      }
      viewBodyEl.innerHTML = list.map((ws) => {
        const key = ws.workspaceId || ws.workspaceName || "default", projs = ws.projects || projectsByWs.get(key) || [];
        const collapsed = collapsedWorkspaces.has(key);
        return `<div class="ledger-ws-card ${collapsed ? "is-collapsed" : ""}" data-ws-card="${esc(key)}"><div class="ledger-ws-head"><button type="button" class="ledger-ws-toggle" data-toggle-ws="${esc(key)}" aria-expanded="${!collapsed}"><span>${collapsed ? "▸" : "▾"}</span><strong>${esc(ws.workspaceName || ws.workspaceId || "默认工作区")}</strong><span class="muted">（${esc(String(projs.length))} 个工程 · ${esc(String(ws.calls || 0))} 次调用）</span></button><div class="ledger-proj-meta"><span>${esc(tok(ws.totalTokens || 0))} tok</span><strong>${esc(fmtMoney(ws.cost ?? ws.displayCost ?? 0, sym, cur))}</strong><span class="role-tag is-sec">智能助手 ${Number(ws.secretarySharePct || 0).toFixed(1)}%</span></div></div><div class="ledger-ws-projects">${projs.map((p) => renderProjectCard(p, sym, cur, false)).join("")}</div></div>`;
      }).join("");
      return;
    }

    if (viewMode === "project") {
      const list = data?.byProject || [];
      viewBodyEl.innerHTML = list.length ? list.map((p) => renderProjectCard(p, sym, cur, true)).join("") : '<div class="empty-hint">暂无工程账本记录</div>';
      return;
    }

    const clients = data?.byClient || [];
    const missingChatGPT = data?.thinkingDesktopReference?.available && !data.thinkingDesktopReference.byClient?.some((r) => r.client === "chatgpt-desktop") && !clients.some((r) => r.client === "chatgpt-desktop");
    const note = missingChatGPT ? '<div class="empty-hint">ChatGPT Desktop 未提供本期 Token 数据，实际用量未知。</div>' : "";
    if (!clients.length) { viewBodyEl.innerHTML = note || '<div class="empty-hint">暂无 AI 客户端消耗记录</div>'; return; }
    const grandTotal = Math.max(1, Number(data?.totals?.totalTokens) || 0);
    viewBodyEl.innerHTML = `<table class="ledger-table"><thead><tr><th>AI 客户端 / 来源</th><th>调用次数</th><th>输入 / 输出</th><th>总 Token</th><th>占比</th><th>估算费用</th></tr></thead><tbody>${clients.map((c) => {
      const pct = (((Number(c.totalTokens) || 0) / grandTotal) * 100).toFixed(1);
      const isSec = c.client === "secretary-api" || c.client === "secretary-local" || c.isSecretary;
      return `<tr><td><span class="role-tag ${isSec ? "is-sec" : ""}">${esc(c.label || c.client || "未知")}</span></td><td>${esc(String(c.calls || 0))}</td><td>${esc(tok(c.inputTokens || 0))} / ${esc(tok(c.outputTokens || 0))}</td><td>${esc(tok(c.totalTokens || 0))}</td><td>${esc(pct)}%</td><td>${esc(fmtMoney(c.cost ?? c.displayCost ?? 0, sym, cur))}</td></tr>`;
    }).join("")}</tbody></table>${note}`;
  }

  function renderByModel(data) {
    if (!byModelEl) return;
    const rawRows = Array.isArray(data?.byModel) ? data.byModel : [], sym = data?.symbol || "¥", cur = data?.currency || "CNY";
    const q = modelSearch.trim().toLowerCase();
    const filtered = q ? rawRows.filter((m) => `${m.provider || ""} ${m.model || ""} ${m.role || ""}`.toLowerCase().includes(q)) : rawRows;
    const valOf = (m) => modelSortKey === "calls" ? (Number(m.calls) || 0) : modelSortKey === "tokens" ? (Number(m.totalTokens) || 0) : (Number(m.displayCost ?? m.cost ?? 0) || 0);
    const sorted = [...filtered].sort((a, b) => (modelSortDir === "asc" ? 1 : -1) * (valOf(a) - valOf(b)));
    if (!sorted.length) { byModelEl.innerHTML = `<div class="empty-hint">${q ? "未找到匹配的模型记录" : "暂无模型调用记录"}</div>`; return; }
    const sortBtn = (k, label) => `<button type="button" class="${modelSortKey === k ? "ledger-sort-btn is-active" : "ledger-sort-btn"}" data-model-sort="${k}">${label} ${modelSortKey === k ? (modelSortDir === "asc" ? "↑" : "↓") : "↕"}</button>`;
    byModelEl.innerHTML = `<table class="ledger-table"><thead><tr><th>角色</th><th>厂商 / 模型</th><th>${sortBtn("calls", "调用")}</th><th>输入 / 输出 / 缓存</th><th>${sortBtn("tokens", "总 Token")}</th><th>${sortBtn("cost", "估算费用")}</th></tr></thead><tbody>${sorted.map((m) => `<tr><td><span class="role-tag ${m.isSecretary ? "is-sec" : ""}">${esc(m.role || (m.isSecretary ? "智能助手" : "执行 AI"))}</span></td><td><code>${esc(m.provider || "—")}/${esc(m.model || "—")}</code></td><td>${esc(String(m.calls || 0))}</td><td>${esc(tok(m.inputTokens || 0))} / ${esc(tok(m.outputTokens || 0))} / ${esc(tok(m.cachedTokens || 0))}</td><td>${esc(tok(m.totalTokens || 0))}</td><td>${esc(fmtMoney(m.displayCost ?? m.cost ?? 0, sym, cur))}</td></tr>`).join("")}</tbody></table>`;
  }

  function buildSummaryText(data) {
    if (!data?.totals) return "";
    const sym = data.symbol || "¥", cur = data.currency || "CNY", active = getActiveStats(data), all = data.allTimeTotals || data.totals;
    const lines = [
      `ProjectShow Token 账本摘要（${active.label} · ${cur}）`,
      `周期消耗：${(active.totalTokens || 0).toLocaleString("en-US")} tok · ${fmtMoney(active.cost, sym, cur)} · ${active.calls || 0} 次调用`,
      `累计总计：${(all.totalTokens || 0).toLocaleString("en-US")} tok · ${fmtMoney(all.cost ?? all.displayCost ?? 0, sym, cur)} · ${all.calls || 0} 次调用`,
    ];
    if (data.byProject?.length) {
      lines.push(`按工程（${active.label}）：`);
      for (const p of data.byProject.slice(0, 8)) lines.push(`- ${p.projectName || p.projectId}: ${(p.totalTokens || 0).toLocaleString("en-US")} tok / ${fmtMoney(p.cost ?? p.displayCost ?? 0, sym, cur)} (${p.calls || 0} 次)`);
    }
    return lines.join("\n");
  }

  function exportCsv(data) {
    if (!data) return;
    const lines = [["维度", "日期或模型", "角色", "调用次数", "输入Tokens", "输出Tokens", "缓存Tokens", "总Tokens", `估算费用(${data.currency || "CNY"})`].map(csvCell).join(",")];
    for (const d of data.byDay || []) lines.push(["按日", d.date, "合计", d.calls || 0, "", "", "", d.totalTokens || 0, d.cost ?? 0].map(csvCell).join(","));
    for (const m of data.byModel || []) lines.push(["按模型", `${m.provider || "unknown"}/${m.model || "unknown"}`, m.role || (m.isSecretary ? "智能助手" : "执行 AI"), m.calls || 0, m.inputTokens || 0, m.outputTokens || 0, m.cachedTokens || 0, m.totalTokens || 0, m.displayCost ?? m.cost ?? 0].map(csvCell).join(","));
    const url = URL.createObjectURL(new Blob([`\uFEFF${lines.join("\n")}`], { type: "text/csv;charset=utf-8;" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `projectshow-token-ledger-${selectedMonth || monthKey()}.csv` });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function refreshBadge() {
    try { updateBadgeFromSummary(await api("/api/ledger/summary")); } catch {}
  }

  async function refresh({ notify = false } = {}) {
    try {
      const data = await api(`/api/ledger/summary?${buildFilterParams({ includeMonth: true, includeDateRange: true })}`);
      lastSummary = data;
      syncFilterOptions(data); updateBadgeFromSummary(data); renderActiveFilters();
      renderCalendar(data.calendar, data.symbol, data.currency); renderSummaryLine(data);
      renderRangeBadge(); renderPeriodTabs(); renderKpis(data); renderActiveView(data); renderByModel(data);
      const active = getActiveStats(data);
      if (metaEl) {
        const pid = getActiveScopeProjectId(), scopeLabel = pid ? knownProjects.get(pid) || pid : "总览";
        const src = data.refreshing ? "Thinking Desktop 同步中，暂用已有记录" : { "live-api": "Thinking Desktop 同步", "cached-api": "Thinking Desktop 离线快照", "disk-stats": "Thinking Desktop 磁盘记录（未对账）" }[data.fusionStats?.thinkingDesktopSource];
        metaEl.textContent = [scopeLabel, active.label, src].filter(Boolean).join(" · ");
      }
      if (data.refreshing && isOpen) scheduleWindowRefresh(5000);
      if (notify && !data.refreshing) showInlineStatus(`账本已刷新（${active.label} ${tok(data.totals?.totalTokens || 0)} tok，${data.totals?.calls || 0} 次调用）。`, "is-ok", 3000);
    } catch (err) {
      const msg = `Token 账本加载失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0);
      setStatus?.(msg);
    }
  }

  async function switchMonth(nextMonth) {
    selectedMonth = nextMonth || monthKey();
    selectedDay = null;
    if (period === "month") return refresh();
    try {
      const cal = await api(`/api/ledger/calendar?${buildFilterParams({ includeMonth: true })}`);
      renderCalendar(cal.calendar || cal, cal.symbol || lastSummary?.symbol || "¥", cal.currency || lastSummary?.currency || "CNY");
      renderActiveFilters();
      if (lastSummary) { renderSummaryLine(lastSummary); renderRangeBadge(); renderKpis(lastSummary); }
    } catch (err) {
      const msg = `月度日历加载失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0);
      setStatus?.(msg);
    }
  }

  const scheduleBadgeRefresh = () => { if (badgeTimer) clearTimeout(badgeTimer); badgeTimer = setTimeout(() => { badgeTimer = null; refreshBadge(); }, 250); };
  const scheduleWindowRefresh = (delay = 300) => { if (refreshTimer) clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { refreshTimer = null; if (isOpen) refresh(); }, delay); };

  function handleRecordedEvent({ taskWarning } = {}) {
    if (taskWarning?.taskId) {
      const text = `任务「${taskWarning.title || taskWarning.taskId}」本轮已消耗 ${tok(taskWarning.totalTokens)} token，达到预警阈值 ${tok(taskWarning.threshold)}。`;
      if (isOpen) showInlineStatus(text, "is-error", 12000); else setStatus?.(text);
    }
    scheduleBadgeRefresh();
    if (isOpen) scheduleWindowRefresh();
  }
  const handleClearedEvent = () => { selectedDay = null; scheduleBadgeRefresh(); if (isOpen) refresh(); };
  const handleConfigUpdatedEvent = () => { scheduleBadgeRefresh(); if (isOpen) refresh(); };

  function openWindow() {
    if (!modalEl) return openLedgerTab?.();
    selectedDay = null; showInlineStatus(""); modalEl.classList.add("open"); isOpen = true; refresh();
    setTimeout(() => modalEl.querySelector("[data-ledger-close]")?.focus?.(), 0);
  }
  const closeWindow = () => { if (!modalEl) return; modalEl.classList.remove("open"); isOpen = false; };
  const isWindowOpen = () => Boolean(modalEl?.classList.contains("open"));

  onClick(badgeEl, openWindow);
  for (const el of closeEls) onClick(el, closeWindow);
  onClick(modalEl, (ev) => { if (ev.target === modalEl) closeWindow(); });
  onClick(openPricingEl, () => { closeWindow(); openPricing?.(); });
  onClick(maximizeBtn, () => {
    isMaximized = !isMaximized;
    dialogEl?.classList.toggle("maximized", isMaximized);
    maximizeBtn.setAttribute("aria-pressed", String(isMaximized));
    maximizeBtn.textContent = isMaximized ? "⤡" : "⤢";
    maximizeBtn.title = isMaximized ? "还原账本窗口尺寸" : "最大化账本窗口";
  });
  currencySelectEl?.addEventListener("change", async () => {
    const nextCurrency = currencySelectEl.value || "CNY";
    currencySelectEl.disabled = true;
    try {
      await api("/api/ledger/config", { method: "PUT", body: JSON.stringify({ currency: nextCurrency }) });
      await refresh();
      showInlineStatus(`已切换结算币种为 ${nextCurrency} 并实时重算。`, "is-ok", 3000);
    } catch (err) { showInlineStatus(`切换币种失败：${err.message || err}`, "is-error", 0); }
    finally { currencySelectEl.disabled = false; }
  });
  wsFilterEl?.addEventListener("change", () => refresh());
  projFilterEl?.addEventListener("change", () => refresh());
  onClick(activeFiltersEl, (ev) => {
    const target = ev.target.closest("[data-clear-filter]")?.dataset.clearFilter;
    if (!target) return;
    let needRefresh = false;
    if ((target === "workspace" || target === "all") && wsFilterEl?.value) { wsFilterEl.value = ""; needRefresh = true; }
    if ((target === "project" || target === "all") && projFilterEl?.value) { projFilterEl.value = ""; needRefresh = true; }
    if ((target === "day" || target === "all") && selectedDay) { selectedDay = null; needRefresh = true; }
    if (target === "model" || target === "all") { modelSearch = ""; if (modelSearchEl) modelSearchEl.value = ""; }
    if (needRefresh) refresh(); else { renderActiveFilters(); if (lastSummary) renderByModel(lastSummary); }
  });
  for (const btn of periodBtns) onClick(btn, () => {
    period = btn.dataset.ledgerPeriod || "today"; selectedDay = null;
    if (period === "month" || selectedMonth !== monthKey()) selectedMonth = monthKey();
    refresh();
  });
  onClick(scopeTabsEl, (ev) => {
    const btn = ev.target.closest("[data-ledger-scope]");
    if (!btn) return;
    if (projFilterEl) projFilterEl.value = btn.dataset.ledgerScope || "";
    if (wsFilterEl) wsFilterEl.value = "";
    refresh();
  });
  bindTablistKeyboard(scopeTabsEl, "[data-ledger-scope]");
  bindTablistKeyboard(periodTabsEl, "[data-ledger-period]");
  bindTablistKeyboard(viewTabsEl, "[data-ledger-view]");
  modalEl?.addEventListener("keydown", (ev) => {
    if (!isOpen || ["input", "textarea", "select"].includes(String(document.activeElement?.tagName || "").toLowerCase())) return;
    if (ev.key === "[" || ev.key === "]") { ev.preventDefault(); switchMonth(shiftMonthKey(selectedMonth, ev.key === "[" ? -1 : 1)); }
  });
  onClick(scanBtn, async () => {
    scanBtn.disabled = true; showInlineStatus("正在扫描已配置的本地客户端日志…", "", 0);
    try {
      const res = await api("/api/ledger/scan-local", { method: "POST", body: JSON.stringify({ force: true }) });
      const msg = `本地 CLI 日志扫描完成：扫描 ${res.filesScanned ?? 0} 个文件，识别 ${res.recordsFound ?? 0} 条记录。`;
      showInlineStatus(msg, "is-ok", 4500); setStatus?.(msg); await refresh();
    } catch (err) {
      const msg = `扫描本地日志失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0); setStatus?.(msg);
    } finally { scanBtn.disabled = false; }
  });
  onClick(copyBtn, async () => {
    if (!lastSummary) return;
    try { await navigator.clipboard.writeText(buildSummaryText(lastSummary)); showInlineStatus("已复制当前账本统计摘要到剪贴板。", "is-ok", 3000); }
    catch { showInlineStatus("剪贴板不可用，请改用「导出 CSV」。", "is-error", 3500); }
  });
  onClick(exportBtn, () => {
    if (!lastSummary) return showInlineStatus("暂无可导出的账本数据。", "is-error", 3000);
    exportCsv(lastSummary); showInlineStatus("已导出当前筛选条件下的 Token 账本 CSV。", "is-ok", 3000);
  });
  onClick(refreshBtn, () => refresh({ notify: true }));
  onClick(clearBtn, async () => {
    if (!window.confirm("确定清空所有 Token 账本记录吗？此操作不可撤销。")) return;
    try {
      await api("/api/ledger/records", { method: "DELETE" }); selectedDay = null; await refresh();
      showInlineStatus("Token 账本记录已全部清空。", "is-ok", 4000); setStatus?.("Token 账本已清空。");
    } catch (err) {
      const msg = `清空账本失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0); setStatus?.(msg);
    }
  });
  onClick(calPrevBtn, () => switchMonth(shiftMonthKey(selectedMonth, -1)));
  onClick(calTodayBtn, () => switchMonth(monthKey()));
  onClick(calNextBtn, () => switchMonth(shiftMonthKey(selectedMonth, 1)));
  onClick(calWrapEl, (ev) => { const day = ev.target.closest("[data-cal-day]")?.dataset.calDay; if (!day) return; selectedDay = selectedDay === day ? null : day; refresh(); });
  onClick(calDetailEl, (ev) => { if (ev.target.closest("[data-cal-clear-day]") && selectedDay) { selectedDay = null; refresh(); } });
  onClick(viewBodyEl, (ev) => {
    const toggleBtn = ev.target.closest("[data-toggle-ws]");
    if (toggleBtn) {
      const k = toggleBtn.dataset.toggleWs;
      if (collapsedWorkspaces.has(k)) collapsedWorkspaces.delete(k); else collapsedWorkspaces.add(k);
      if (lastSummary) renderActiveView(lastSummary);
      return;
    }
    const drillBtn = ev.target.closest("[data-drill-project]");
    if (drillBtn && projFilterEl) { const pid = drillBtn.dataset.drillProject || ""; projFilterEl.value = projFilterEl.value === pid ? "" : pid; refresh(); }
  });
  modelSearchEl?.addEventListener("input", () => { modelSearch = modelSearchEl.value || ""; renderActiveFilters(); if (lastSummary) renderByModel(lastSummary); });
  onClick(byModelEl, (ev) => {
    const nextKey = ev.target.closest("[data-model-sort]")?.dataset.modelSort;
    if (!nextKey) return;
    if (modelSortKey === nextKey) modelSortDir = modelSortDir === "desc" ? "asc" : "desc";
    else { modelSortKey = nextKey; modelSortDir = "desc"; }
    if (lastSummary) renderByModel(lastSummary);
  });
  for (const btn of viewTabBtns) onClick(btn, () => { viewMode = btn.dataset.ledgerView || "workspace"; if (lastSummary) renderActiveView(lastSummary); });

  return { refresh, refreshBadge, handleRecordedEvent, handleClearedEvent, handleConfigUpdatedEvent, openWindow, closeWindow, isOpen: isWindowOpen };
}

export function createLedgerPricingController({ api, setStatus, onSaved } = {}) {
  const currencyEl = byId("ledger-pricing-currency"), rateCnyEl = byId("ledger-pricing-rate-cny"), rateEurEl = byId("ledger-pricing-rate-eur"), rateJpyEl = byId("ledger-pricing-rate-jpy");
  const searchEl = byId("ledger-pricing-search"), customOnlyEl = byId("ledger-pricing-custom-only"), countEl = byId("ledger-pricing-count");
  const bodyEl = byId("ledger-pricing-body"), msgEl = byId("ledger-pricing-msg"), saveBtn = byId("btn-ledger-pricing-save"), resetBtn = byId("btn-ledger-pricing-reset");
  const addBtn = byId("btn-ledger-pricing-add"), newModelEl = byId("ledger-pricing-new-model"), newInputEl = byId("ledger-pricing-new-input"), newCacheEl = byId("ledger-pricing-new-cache"), newOutputEl = byId("ledger-pricing-new-output"), effDateEl = byId("ledger-pricing-effective-from");
  let config = null, rows = [], dirty = false, searchQuery = "", customOnly = false;

  function setDirty(next) { dirty = Boolean(next); if (saveBtn) saveBtn.textContent = dirty ? "保存并重算 *" : "保存并重算"; }
  const setMsg = (m, k = "") => { if (!msgEl) return; msgEl.textContent = m || ""; msgEl.classList.toggle("is-error", k === "is-error"); msgEl.classList.toggle("is-ok", k === "is-ok"); };
  const effectiveCacheRead = (r) => !r ? 0 : Math.max(0, r.cacheRead !== undefined ? (Number(r.cacheRead) || 0) : (Number(r.input) || 0) * 0.1);
  const isRowModified = (r) => !r.defaults || Number(r.input) !== Math.max(0, Number(r.defaults.input) || 0) || Number(r.cacheRead) !== effectiveCacheRead(r.defaults) || Number(r.output) !== Math.max(0, Number(r.defaults.output) || 0);
  const buildRows = (cfg) => {
    const def = cfg?.defaultPricing || {}, cust = cfg?.customPricing || {};
    return [...new Set([...Object.keys(def), ...Object.keys(cust)])].map((model) => {
      const d = def[model] || null, c = cust[model] || null, src = c || d || { input: 0, output: 0 };
      return { model, input: Math.max(0, Number(src.input) || 0), cacheRead: effectiveCacheRead(src), output: Math.max(0, Number(src.output) || 0), custom: Boolean(c), defaults: d };
    }).sort((a, b) => (a.defaults ? 0 : 1) - (b.defaults ? 0 : 1) || a.model.localeCompare(b.model));
  };

  function render() {
    if (!bodyEl) return;
    const q = searchQuery.trim().toLowerCase();
    const visible = rows.filter((r) => (!customOnly || r.custom || isRowModified(r)) && (!q || r.model.toLowerCase().includes(q)));
    if (countEl) countEl.textContent = `显示 ${visible.length} / ${rows.length} 个模型`;
    if (!visible.length) { bodyEl.innerHTML = `<tr><td colspan="5"><div class="empty-hint">${rows.length ? "没有符合筛选条件的模型" : "暂无可用模型单价"}</div></td></tr>`; return; }
    bodyEl.innerHTML = visible.map((r) => {
      const mod = isRowModified(r), showCustom = r.custom || mod;
      const inp = (f, l) => `<td><input class="ledger-price-input" type="number" min="0" step="0.0001" data-price-field="${f}" value="${esc(r[f])}" aria-label="${esc(r.model)} ${l}"></td>`;
      return `<tr class="ledger-pricing-row ${mod && !r.custom ? "is-dirty" : ""}" data-model="${esc(r.model)}"><td><code>${esc(r.model)}</code><span class="role-tag ${showCustom ? "is-sec" : ""}">${showCustom ? "自定义" : "内置"}</span></td>${inp("input", "输入单价")}${inp("cacheRead", "缓存读单价")}${inp("output", "输出单价")}<td>${showCustom ? `<button type="button" class="btn btn-ghost btn-xs" data-remove-model="${esc(r.model)}">${r.defaults ? "恢复内置" : "移除"}</button>` : "—"}</td></tr>`;
    }).join("");
    bodyEl.querySelectorAll("[data-remove-model]").forEach((btn) => onClick(btn, () => {
      const model = btn.dataset.removeModel, row = rows.find((r) => r.model === model);
      if (!row) return;
      if (row.defaults) Object.assign(row, { input: Math.max(0, Number(row.defaults.input) || 0), cacheRead: effectiveCacheRead(row.defaults), output: Math.max(0, Number(row.defaults.output) || 0), custom: false });
      else rows = rows.filter((r) => r.model !== model);
      setDirty(true); render(); setMsg("已修改自定义单价，点击「保存并重算」后生效。", "is-ok");
    }));
    bodyEl.querySelectorAll("[data-price-field]").forEach((input) => input.addEventListener("input", () => {
      const tr = input.closest(".ledger-pricing-row"), row = rows.find((r) => r.model === tr?.dataset.model);
      if (!row) return;
      const v = Number(input.value);
      row[input.dataset.priceField] = Number.isFinite(v) && v >= 0 ? v : 0;
      tr?.classList.toggle("is-dirty", isRowModified(row));
      setDirty(true);
    }));
  }

  function readRowsFromDom() {
    bodyEl?.querySelectorAll(".ledger-pricing-row").forEach((tr) => {
      const row = rows.find((r) => r.model === tr.dataset.model);
      if (!row) return;
      tr.querySelectorAll("[data-price-field]").forEach((input) => { const v = Number(input.value); row[input.dataset.priceField] = Number.isFinite(v) && v >= 0 ? v : 0; });
    });
  }

  async function load() {
    try {
      const res = await api("/api/ledger/config"), cfg = res?.config || res;
      if (!cfg) return;
      config = cfg; rows = buildRows(cfg);
      if (currencyEl) currencyEl.value = cfg.currency || "CNY";
      if (rateCnyEl) rateCnyEl.value = String(cfg.rates?.CNY ?? cfg.usdToCnyRate ?? 7.25);
      if (rateEurEl) rateEurEl.value = String(cfg.rates?.EUR ?? 0.92);
      if (rateJpyEl) rateJpyEl.value = String(cfg.rates?.JPY ?? 152);
      setDirty(false); render();
    } catch (err) { const m = `加载 Token 单价失败：${err.message || err}`; setMsg(m, "is-error"); setStatus?.(m); }
  }

  function resetDefaults() {
    if (!config) return;
    rows = buildRows({ defaultPricing: config.defaultPricing, customPricing: {} });
    if (currencyEl) currencyEl.value = "CNY";
    if (rateCnyEl) rateCnyEl.value = "7.25";
    if (rateEurEl) rateEurEl.value = "0.92";
    if (rateJpyEl) rateJpyEl.value = "152";
    setDirty(true); render(); setMsg("已恢复默认单价、币种与汇率，点击「保存并重算」后生效。", "is-ok");
  }

  function addRow() {
    const model = String(newModelEl?.value || "").trim();
    if (!model) return setMsg("请先填写模型名称。", "is-error");
    if (rows.some((r) => r.model.toLowerCase() === model.toLowerCase())) return setMsg(`模型 ${model} 已存在。`, "is-error");
    const num = (el) => { const v = Number(el?.value); return Number.isFinite(v) && v >= 0 ? v : 0; };
    rows.push({ model, input: num(newInputEl), cacheRead: num(newCacheEl), output: num(newOutputEl), custom: true, defaults: null });
    for (const el of [newModelEl, newInputEl, newCacheEl, newOutputEl]) if (el) el.value = "";
    setDirty(true); render(); setMsg(`已添加 ${model}，点击「保存并重算」后生效。`, "is-ok");
  }

  async function save() {
    readRowsFromDom();
    const currency = currencyEl?.value || "CNY";
    const rates = { USD: 1, CNY: Number(rateCnyEl?.value), EUR: Number(rateEurEl?.value), JPY: Number(rateJpyEl?.value) };
    for (const [code, value] of Object.entries(rates)) if (!(value > 0) || !Number.isFinite(value)) return setMsg(`汇率 ${code} 必须为正数。`, "is-error");
    const customPricing = {};
    for (const r of rows) if (r.custom || isRowModified(r)) customPricing[r.model] = { input: Math.max(0, Number(r.input) || 0), output: Math.max(0, Number(r.output) || 0), cacheRead: Math.max(0, Number(r.cacheRead) || 0) };
    const d = String(effDateEl?.value || "").trim();
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await api("/api/ledger/config", { method: "PUT", body: JSON.stringify({ currency, rates, customPricing, pricingEffectiveFrom: d }) });
      config = res?.config || config; setDirty(false);
      setMsg(d ? `已自 ${d} 起重算 ✓` : "已保存并重算：账本与顶栏「今日消耗」将使用新单价与币种。", "is-ok");
      setStatus?.("Token 单价与币种已保存并重算。"); onSaved?.(config); await load();
    } catch (err) { const m = `保存 Token 单价失败：${err.message || err}`; setMsg(m, "is-error"); setStatus?.(m); }
    finally { if (saveBtn) saveBtn.disabled = false; }
  }

  for (const el of [currencyEl, rateCnyEl, rateEurEl, rateJpyEl]) { el?.addEventListener("change", () => setDirty(true)); el?.addEventListener("input", () => setDirty(true)); }
  searchEl?.addEventListener("input", () => { searchQuery = searchEl.value || ""; render(); });
  customOnlyEl?.addEventListener("change", () => { customOnly = Boolean(customOnlyEl.checked); render(); });
  onClick(saveBtn, save); onClick(resetBtn, resetDefaults); onClick(addBtn, addRow);
  for (const el of [newModelEl, newInputEl, newCacheEl, newOutputEl]) el?.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); addRow(); } });

  return { load, refresh: load, save };
}
