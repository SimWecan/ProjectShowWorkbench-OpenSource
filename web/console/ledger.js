function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

function formatMoney(amount, symbol = "¥", currency = "CNY") {
  const num = Number(amount) || 0;
  const cur = String(currency || "CNY").toUpperCase();
  if (cur === "JPY") return `${symbol}${Math.round(num).toLocaleString("en-US")}`;
  if (num > 0 && num < 0.01) return `${symbol}${num.toFixed(4)}`;
  return `${symbol}${num.toFixed(2)}`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function csvCell(value) {
  const str = String(value ?? "");
  if (/[",\n\r]/.test(str)) return `"${str.replaceAll('"', '""')}"`;
  return str;
}

function getCurrentMonthKey() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function getTodayKey() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function shiftMonthKey(monthKey, delta) {
  const [yStr, mStr] = String(monthKey || getCurrentMonthKey()).split("-");
  const d = new Date(Number(yStr), Number(mStr) - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function heatLevel(tokens, maxTokens) {
  const t = Number(tokens) || 0;
  const m = Number(maxTokens) || 0;
  if (t <= 0 || m <= 0) return 0;
  const ratio = t / m;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.45) return 3;
  if (ratio >= 0.2) return 2;
  return 1;
}

function bindTablistKeyboard(container, selector) {
  container?.addEventListener("keydown", (ev) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
    const tabs = Array.from(container.querySelectorAll(selector));
    if (!tabs.length) return;
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    ev.preventDefault();
    let nextIdx = idx;
    if (ev.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (ev.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (ev.key === "Home") nextIdx = 0;
    else if (ev.key === "End") nextIdx = tabs.length - 1;
    tabs[nextIdx]?.focus();
    tabs[nextIdx]?.click();
  });
}

export function createLedgerController({
  api,
  getProjects,
  getCurrentProjectId,
  setStatus,
  openPricing,
  openLedgerTab,
}) {
  let viewMode = "workspace";
  let selectedMonth = getCurrentMonthKey();
  let selectedDay = null;
  let period = "today";
  let lastSummary = null;
  let lastCalendar = null;
  let badgeTimer = null;
  let refreshTimer = null;
  let inlineStatusTimer = null;
  let isOpen = false;
  let isMaximized = false;
  let modelSearch = "";
  let modelSortKey = "cost";
  let modelSortDir = "desc";
  const collapsedWorkspaces = new Set();
  const knownWorkspaces = new Map();
  const knownProjects = new Map();

  const badgeEl = document.getElementById("ledger-today-badge");
  const modalEl = document.getElementById("ledger-modal");
  const dialogEl = document.getElementById("ledger-modal-dialog");
  const closeEls = Array.from(document.querySelectorAll("[data-ledger-close]"));
  const openPricingEl = document.getElementById("ledger-open-pricing");
  const scopeTabsEl = document.getElementById("ledger-scope-tabs");
  const periodTabsEl = document.getElementById("ledger-period-tabs");
  const periodBtns = Array.from(document.querySelectorAll("[data-ledger-period]"));
  const rangeBadgeEl = document.getElementById("ledger-range-badge");
  const summaryLineEl = document.getElementById("ledger-summary-line");
  const currencyLabelEl = document.getElementById("ledger-currency-label");
  const currencySelectEl = document.getElementById("ledger-currency-select");
  const maximizeBtn = document.getElementById("btn-ledger-maximize");
  const inlineStatusEl = document.getElementById("ledger-inline-status");
  const activeFiltersEl = document.getElementById("ledger-active-filters");
  const metaEl = document.getElementById("ledger-view-hint");
  const wsFilterEl = document.getElementById("ledger-workspace-filter");
  const projFilterEl = document.getElementById("ledger-project-filter");
  const scanBtn = document.getElementById("btn-ledger-scan-local");
  const copyBtn = document.getElementById("btn-ledger-copy");
  const exportBtn = document.getElementById("btn-ledger-export");
  const refreshBtn = document.getElementById("btn-ledger-refresh");
  const clearBtn = document.getElementById("btn-ledger-clear");
  const kpiGridEl = document.getElementById("ledger-kpi-grid");
  const calPrevBtn = document.getElementById("btn-ledger-cal-prev");
  const calTodayBtn = document.getElementById("btn-ledger-cal-today");
  const calNextBtn = document.getElementById("btn-ledger-cal-next");
  const calMonthEl = document.getElementById("ledger-cal-month");
  const calWrapEl = document.getElementById("ledger-calendar-wrap");
  const calDetailEl = document.getElementById("ledger-cal-detail");
  const viewTabsEl = document.getElementById("ledger-view-tabs");
  const viewBodyEl = document.getElementById("ledger-view-body");
  const byModelEl = document.getElementById("ledger-by-model");
  const modelSearchEl = document.getElementById("ledger-model-search");
  const viewTabBtns = Array.from(document.querySelectorAll("[data-ledger-view]"));

  function showInlineStatus(message, kind = "", autoHideMs = 4500) {
    if (inlineStatusTimer) {
      clearTimeout(inlineStatusTimer);
      inlineStatusTimer = null;
    }
    if (!inlineStatusEl) return;
    if (!message) {
      inlineStatusEl.classList.add("hidden");
      inlineStatusEl.textContent = "";
      return;
    }
    inlineStatusEl.classList.remove("hidden", "is-ok", "is-error");
    if (kind === "is-ok" || kind === "is-error") inlineStatusEl.classList.add(kind);
    inlineStatusEl.innerHTML = `
      <span>${escapeHtml(message)}</span>
      <button type="button" class="btn btn-ghost btn-xs" data-dismiss-inline-status aria-label="关闭提示">✕</button>
    `;
    inlineStatusEl.querySelector("[data-dismiss-inline-status]")?.addEventListener("click", () => {
      showInlineStatus("");
    });
    if (autoHideMs > 0) {
      inlineStatusTimer = setTimeout(() => {
        inlineStatusTimer = null;
        inlineStatusEl.classList.add("hidden");
      }, autoHideMs);
    }
  }

  function toLocalDayKey(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function parseDayKey(dateKey) {
    const [y, m, d] = String(dateKey || "").split("-").map(Number);
    return new Date(y || 1970, (m || 1) - 1, d || 1);
  }

  function getPeriodRange(targetPeriod = period) {
    const today = getTodayKey();
    const todayDate = parseDayKey(today);
    if (targetPeriod === "week") {
      const offset = (todayDate.getDay() + 6) % 7; // 周一 = 0
      const start = new Date(todayDate);
      start.setDate(todayDate.getDate() - offset);
      return { start: toLocalDayKey(start), end: today };
    }
    if (targetPeriod === "7d") {
      const start = new Date(todayDate);
      start.setDate(todayDate.getDate() - 6);
      return { start: toLocalDayKey(start), end: today };
    }
    if (targetPeriod === "month") {
      const month = selectedMonth || getCurrentMonthKey();
      const [y, m] = month.split("-").map(Number);
      const lastDay = new Date(y, m, 0).getDate();
      const end = month === getCurrentMonthKey() ? today : `${month}-${String(lastDay).padStart(2, "0")}`;
      return { start: `${month}-01`, end };
    }
    return { start: today, end: today };
  }

  function periodRangeLabel(targetPeriod = period) {
    const range = getPeriodRange(targetPeriod);
    if (targetPeriod === "today") return `今日 ${range.start}`;
    if (targetPeriod === "month") return selectedMonth || getCurrentMonthKey();
    return `${range.start.slice(5)} ~ ${range.end.slice(5)}`;
  }

  function aggregateDays(days = [], data = null) {
    let totalTokens = 0;
    let mainTokens = 0;
    let secretaryTokens = 0;
    let costUsd = 0;
    let fallbackCost = 0;
    let hasUsd = false;
    let calls = 0;
    for (const d of days) {
      totalTokens += Number(d.totalTokens) || 0;
      mainTokens += Number(d.mainTokens) || 0;
      secretaryTokens += Number(d.secretaryTokens) || 0;
      if (d.costUsd !== undefined && d.costUsd !== null) {
        costUsd += Number(d.costUsd) || 0;
        hasUsd = true;
      }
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
      if (day) {
        return {
          totalTokens: Number(day.totalTokens ?? day.tokens) || 0,
          mainTokens: Number(day.mainTokens) || 0,
          secretaryTokens: Number(day.secretaryTokens) || 0,
          cost: Number(day.cost ?? day.displayCost ?? 0) || 0,
          calls: Number(day.calls) || 0,
          label: selectedDay,
          isDay: true,
        };
      }
    }
    const range = getPeriodRange(period);
    const byDay = (data?.byDay || []).filter((d) => d.date >= range.start && d.date <= range.end);
    return {
      ...aggregateDays(byDay, data),
      label:
        period === "today"
          ? `今日 ${range.start}`
          : period === "month"
            ? `本月 ${selectedMonth || getCurrentMonthKey()}`
            : period === "week"
              ? "本周"
              : "近 7 日",
      isDay: false,
    };
  }

  function buildFilterParams({ includeMonth = true, includeDateRange = false } = {}) {
    const qs = new URLSearchParams();
    const wsId = wsFilterEl?.value || "";
    const projVal = projFilterEl?.value || "";
    if (wsId) qs.set("workspaceId", wsId);
    if (projVal === "__current__") {
      const cur = typeof getCurrentProjectId === "function" ? getCurrentProjectId() : "";
      if (cur) qs.set("projectId", cur);
    } else if (projVal) {
      qs.set("projectId", projVal);
    }
    if (includeMonth && selectedMonth) qs.set("month", selectedMonth);
    if (includeDateRange) {
      if (selectedDay) {
        qs.set("startDate", selectedDay);
        qs.set("endDate", selectedDay);
      } else {
        const range = getPeriodRange(period);
        if (range?.start) qs.set("startDate", range.start);
        if (range?.end) qs.set("endDate", range.end);
      }
    }
    return qs;
  }

  function updateBadgeFromSummary(data) {
    if (!badgeEl || !data?.totals) return;
    const sym = data.symbol || "¥";
    const cur = data.currency || "CNY";
    const todayTok = formatTokens(data.totals.todayTokens || 0);
    const todayCost = formatMoney(
      data.totals.todayCost ?? data.totals.todayDisplayCost ?? 0,
      sym,
      cur,
    );
    badgeEl.textContent = `今日：${todayTok} tok · ${todayCost}`;
    badgeEl.title = `今日 Token 消耗：${(data.totals.todayTokens || 0).toLocaleString("en-US")} tok / ${todayCost}（点击打开 Token 账本）`;
  }

  function syncFilterOptions(data) {
    if (Array.isArray(data?.byWorkspace)) {
      for (const ws of data.byWorkspace) {
        const id = ws.workspaceId || ws.workspaceName || "";
        if (id) knownWorkspaces.set(id, ws.workspaceName || id);
      }
    }
    if (wsFilterEl) {
      const prev = wsFilterEl.value;
      const existing = new Set([""]);
      const opts = ['<option value="">全部工作区</option>'];
      for (const [id, name] of knownWorkspaces.entries()) {
        if (!id || existing.has(id)) continue;
        existing.add(id);
        opts.push(`<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`);
      }
      wsFilterEl.innerHTML = opts.join("");
      wsFilterEl.value = existing.has(prev) ? prev : "";
    }
    const projects = typeof getProjects === "function" ? getProjects() || [] : [];
    const registered = Array.isArray(data?.registeredProjects) ? data.registeredProjects : [];
    for (const p of registered) {
      if (p?.projectId) knownProjects.set(p.projectId, p.projectName || p.projectId);
    }
    for (const p of projects) {
      if (p?.id) knownProjects.set(p.id, p.name || p.id);
    }
    if (Array.isArray(data?.byProject)) {
      for (const p of data.byProject) {
        if (p?.projectId) knownProjects.set(p.projectId, p.projectName || p.projectId);
      }
    }
    if (projFilterEl) {
      const prev = projFilterEl.value;
      const seen = new Set(["", "__current__"]);
      const opts = [
        '<option value="">全部本机工程（总览）</option>',
        '<option value="__current__">仅当前选中工程</option>',
      ];
      for (const [id, name] of knownProjects.entries()) {
        if (!id || seen.has(id)) continue;
        seen.add(id);
        opts.push(`<option value="${escapeHtml(id)}">${escapeHtml(name)}</option>`);
      }
      projFilterEl.innerHTML = opts.join("");
      projFilterEl.value = seen.has(prev) ? prev : "";
    }
    renderScopeTabs(data);
    if (currencyLabelEl && data?.currency) {
      currencyLabelEl.textContent = `${data.symbol || "¥"} ${data.currency}`;
    }
    if (currencySelectEl && data?.currency) {
      currencySelectEl.value = data.currency;
    }
  }

  function renderActiveFilters() {
    if (!activeFiltersEl) return;
    const chips = [];
    const wsVal = wsFilterEl?.value || "";
    const projVal = projFilterEl?.value || "";
    if (wsVal) {
      const label = wsFilterEl?.selectedOptions?.[0]?.textContent || wsVal;
      chips.push(
        `<span class="ledger-filter-chip">工作区：${escapeHtml(label)}<button type="button" data-clear-filter="workspace" aria-label="清除工作区筛选">✕</button></span>`,
      );
    }
    if (projVal) {
      const label = projFilterEl?.selectedOptions?.[0]?.textContent || projVal;
      chips.push(
        `<span class="ledger-filter-chip">工程：${escapeHtml(label)}<button type="button" data-clear-filter="project" aria-label="清除工程筛选">✕</button></span>`,
      );
    }
    if (selectedDay) {
      chips.push(
        `<span class="ledger-filter-chip">单日：${escapeHtml(selectedDay)}<button type="button" data-clear-filter="day" aria-label="取消单日筛选">✕</button></span>`,
      );
    }
    if (modelSearch.trim()) {
      chips.push(
        `<span class="ledger-filter-chip">模型搜索：${escapeHtml(modelSearch.trim())}<button type="button" data-clear-filter="model" aria-label="清除模型搜索">✕</button></span>`,
      );
    }
    if (!chips.length) {
      activeFiltersEl.classList.add("hidden");
      activeFiltersEl.innerHTML = "";
      return;
    }
    activeFiltersEl.classList.remove("hidden");
    activeFiltersEl.innerHTML = `${chips.join("")}<button type="button" class="btn btn-ghost btn-xs" data-clear-filter="all">清除全部筛选</button>`;
  }

  function getActiveScopeProjectId() {
    const raw = projFilterEl?.value || "";
    if (raw === "__current__") {
      return typeof getCurrentProjectId === "function" ? getCurrentProjectId() || "" : "";
    }
    return raw;
  }

  function renderScopeTabs(data) {
    if (!scopeTabsEl) return;
    const activePid = getActiveScopeProjectId();
    const list = [];
    const seen = new Set();
    const registered = Array.isArray(data?.registeredProjects) ? data.registeredProjects : [];
    for (const p of registered) {
      if (!p?.projectId || seen.has(p.projectId)) continue;
      seen.add(p.projectId);
      list.push({ id: p.projectId, name: p.projectName || p.projectId });
    }
    const localProjects = typeof getProjects === "function" ? getProjects() || [] : [];
    for (const p of localProjects) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      list.push({ id: p.id, name: p.name || p.id });
    }
    const tabs = [
      `<button type="button" role="tab" data-ledger-scope="" aria-selected="${activePid === "" ? "true" : "false"}">总览</button>`,
      ...list.map(
        (p) =>
          `<button type="button" role="tab" data-ledger-scope="${escapeHtml(p.id)}" aria-selected="${activePid === p.id ? "true" : "false"}">${escapeHtml(p.name)}</button>`,
      ),
    ];
    scopeTabsEl.innerHTML = tabs.join("");
  }

  function renderKpis(data) {
    if (!kpiGridEl || !data?.totals) return;
    const t = data.totals;
    const allTime = data.allTimeTotals || t;
    const sym = data.symbol || "¥";
    const cur = data.currency || "CNY";
    const active = getActiveStats(data);
    const allCost = formatMoney(allTime.cost ?? allTime.displayCost ?? 0, sym, cur);
    const activeCost = formatMoney(active.cost, sym, cur);
    const secShare = active.totalTokens > 0 ? ((active.secretaryTokens / active.totalTokens) * 100).toFixed(1) : "0.0";
    const mainShare = active.totalTokens > 0 ? ((active.mainTokens / active.totalTokens) * 100).toFixed(1) : "0.0";
    const rangeLabel = active.label || periodRangeLabel();
    const local = data.localSecretary || {};
    const rss = local.peakRssBytes > 0 ? (local.peakRssBytes / 1e6).toFixed(1) + " MB" : "暂无采样";

    kpiGridEl.innerHTML = `
      <div class="ledger-kpi">
        <div class="ledger-kpi-label">总 Token · ${escapeHtml(rangeLabel)}</div>
        <div class="ledger-kpi-val">${escapeHtml(formatTokens(active.totalTokens))}</div>
        <div class="ledger-kpi-sub">${escapeHtml(String(active.calls || 0))} 次调用 · 累计 ${escapeHtml(formatTokens(allTime.totalTokens || 0))}</div>
      </div>
      <div class="ledger-kpi">
        <div class="ledger-kpi-label">估算费用 (${escapeHtml(cur)})</div>
        <div class="ledger-kpi-val">${escapeHtml(activeCost)}</div>
        <div class="ledger-kpi-sub">累计 ${escapeHtml(allCost)} · 今日 ${escapeHtml(formatMoney(t.todayCost ?? t.todayDisplayCost ?? 0, sym, cur))}</div>
      </div>
      <div class="ledger-kpi">
        <div class="ledger-kpi-label">主力 AI 消耗</div>
        <div class="ledger-kpi-val">${escapeHtml(formatTokens(active.mainTokens))}</div>
        <div class="ledger-kpi-sub">占 ${escapeHtml(mainShare)}% · 累计 ${escapeHtml(formatTokens(allTime.mainTokens ?? allTime.executionTokens ?? 0))}</div>
      </div>
      <div class="ledger-kpi">
        <div class="ledger-kpi-label">外接智能助手 Token 占比</div>
        <div class="ledger-kpi-val">${escapeHtml(secShare)}%</div>
        <div class="ledger-kpi-sub">智能助手 ${escapeHtml(formatTokens(active.secretaryTokens))} tok · 累计占比 ${escapeHtml(Number(allTime.secretarySharePct ?? 0).toFixed(1))}%</div>
      </div>
      <div class="ledger-kpi" style="grid-column:1/-1">
        <div class="ledger-kpi-label">本地智能助手 · 端侧运行 · API 费用为零</div>
        <div class="ledger-kpi-sub">${Number(local.calls || 0)} 次推理 · 累计 ${(Number(local.latencyMs || 0) / 1000).toFixed(2)} 秒 · RSS 采样峰值 ${rss}</div>
      </div>
    `;
  }

  function renderCalendar(cal, symbol = "¥", currency = "CNY") {
    lastCalendar = cal;
    if (calMonthEl && cal?.month) {
      calMonthEl.textContent = cal.month;
    }
    if (calTodayBtn) {
      const isCurrentMonth = (cal?.month || selectedMonth) === getCurrentMonthKey();
      calTodayBtn.disabled = isCurrentMonth && !selectedDay;
    }
    if (!calWrapEl) return;
    if (!cal || !Array.isArray(cal.days)) {
      calWrapEl.innerHTML = '<div class="empty-hint">暂无日历数据</div>';
      return;
    }

    const today = getTodayKey();
    const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
    const firstWeekday = Number(cal.firstWeekday) || 0;
    const maxTok = Number(cal.maxDayTokens) || 0;
    const cells = [];
    const range = getPeriodRange(period);

    for (let i = 0; i < firstWeekday; i += 1) {
      cells.push('<div class="ledger-cal-cell is-pad" aria-hidden="true"></div>');
    }

    for (const d of cal.days) {
      const dayTokens = Number(d.totalTokens ?? d.tokens) || 0;
      const level = heatLevel(dayTokens, maxTok);
      const isToday = d.date === today;
      const isSelected = d.date === selectedDay;
      const isFuture = d.date > today;
      const inPeriod =
        !isFuture &&
        (period === "month"
          ? String(d.date).startsWith(selectedMonth || getCurrentMonthKey())
          : d.date >= range.start && d.date <= range.end);
      const dayNum = Number(String(d.date).split("-")[2]) || "";
      const costStr = formatMoney(d.cost ?? d.displayCost ?? 0, symbol, currency);
      const classes = [
        "ledger-cal-cell",
        isToday ? "is-today" : "",
        isSelected ? "is-selected" : "",
        inPeriod ? "is-in-period" : "",
        isFuture ? "is-future" : "",
      ]
        .filter(Boolean)
        .join(" ");
      cells.push(`
        <button type="button" class="${classes}" data-cal-day="${escapeHtml(d.date)}" data-level="${level}" aria-pressed="${isSelected ? "true" : "false"}" ${isFuture ? "disabled" : ""} title="${escapeHtml(d.date)} · ${escapeHtml(formatTokens(dayTokens))} tok · ${escapeHtml(costStr)}">
          <span class="ledger-cal-num">${escapeHtml(dayNum)}</span>
          ${dayTokens > 0 ? `<span class="ledger-cal-tok">${escapeHtml(formatTokens(dayTokens))}</span>` : ""}
        </button>
      `);
    }

    calWrapEl.innerHTML = `
      <div class="ledger-cal-weekdays">${weekdays.map((w) => `<span>${w}</span>`).join("")}</div>
      <div class="ledger-cal-grid">${cells.join("")}</div>
    `;

    renderCalendarDetail(cal, symbol, currency);
  }

  function renderCalendarDetail(cal, symbol = "¥", currency = "CNY") {
    if (!calDetailEl) return;
    if (!cal) {
      calDetailEl.textContent = "";
      return;
    }
    const dayObj = selectedDay ? cal.days?.find((x) => x.date === selectedDay) : null;
    if (dayObj) {
      const dayTokens = Number(dayObj.totalTokens ?? dayObj.tokens) || 0;
      const costStr = formatMoney(dayObj.cost ?? dayObj.displayCost ?? 0, symbol, currency);
      const secShare =
        dayTokens > 0 ? (((dayObj.secretaryTokens || 0) / dayTokens) * 100).toFixed(1) : "0.0";
      calDetailEl.innerHTML = `
        <span>
          <strong>${escapeHtml(dayObj.date)}</strong>：
          共 ${escapeHtml(formatTokens(dayTokens))} tok（${escapeHtml(costStr)}，${escapeHtml(String(dayObj.calls || 0))} 次调用），
          主力 ${escapeHtml(formatTokens(dayObj.mainTokens || 0))} · 智能助手 ${escapeHtml(formatTokens(dayObj.secretaryTokens || 0))}（${escapeHtml(secShare)}%）
        </span>
        <button type="button" class="btn btn-xs" data-cal-clear-day>取消单日筛选</button>
      `;
    } else {
      const mCost = formatMoney(cal.totalCost ?? 0, symbol, currency);
      calDetailEl.innerHTML = `
        <span>
          <strong>${escapeHtml(cal.month)} 月度汇总</strong>：
          共 ${escapeHtml(formatTokens(cal.totalTokens || 0))} tok · ${escapeHtml(mCost)} · ${escapeHtml(String(cal.totalCalls || 0))} 次调用（点击任意日期查看当日明细）
        </span>
      `;
    }
  }

  function renderSummaryLine(data) {
    if (!summaryLineEl || !data?.totals) return;
    const sym = data.symbol || "¥";
    const cur = data.currency || "CNY";
    const byDay = Array.isArray(data.byDay) ? data.byDay : [];
    const todayKey = getTodayKey();
    const todayDay = byDay.find((d) => d.date === todayKey) || null;
    const weekRange = getPeriodRange("week");
    const weekStat = aggregateDays(byDay.filter((d) => d.date >= weekRange.start && d.date <= weekRange.end), data);
    const d7Range = getPeriodRange("7d");
    const d7Stat = aggregateDays(byDay.filter((d) => d.date >= d7Range.start && d.date <= d7Range.end), data);
    const month = selectedMonth || getCurrentMonthKey();
    const monthStat = aggregateDays(byDay.filter((d) => String(d.date).startsWith(month)), data);
    const cost = (amount) => formatMoney(amount, sym, cur);
    const todayTokens = todayDay ? Number(todayDay.totalTokens) || 0 : Number(data.totals.todayTokens) || 0;
    const todayCost = todayDay
      ? Number(todayDay.cost ?? todayDay.displayCost ?? 0)
      : Number(data.totals.todayCost ?? data.totals.todayDisplayCost ?? 0);
    summaryLineEl.textContent =
      `今日：${formatTokens(todayTokens)} tok（约 ${cost(todayCost)}） · ` +
      `本周：${formatTokens(weekStat.totalTokens)} tok（约 ${cost(weekStat.cost)}） · ` +
      `近 7 日：${formatTokens(d7Stat.totalTokens)} tok（约 ${cost(d7Stat.cost)}） · ` +
      `${month}：${formatTokens(monthStat.totalTokens)} tok（约 ${cost(monthStat.cost)}）`;
  }

  function renderRangeBadge() {
    if (!rangeBadgeEl) return;
    rangeBadgeEl.textContent = selectedDay ? selectedDay : periodRangeLabel();
  }

  function renderPeriodTabs() {
    for (const btn of periodBtns) {
      btn.setAttribute("aria-selected", btn.dataset.ledgerPeriod === period ? "true" : "false");
    }
  }

  function renderSplitBar(mainTokens, secretaryTokens, totalTokens) {
    const total = Math.max(0, Number(totalTokens) || 0);
    const secPct = total > 0 ? Math.min(100, Math.max(0, ((Number(secretaryTokens) || 0) / total) * 100)) : 0;
    const mainPct = total > 0 ? Math.max(0, 100 - secPct) : 0;
    return `
      <div class="ledger-split-wrap" title="主力 AI ${mainPct.toFixed(1)}% · 智能助手 ${secPct.toFixed(1)}%">
        <div class="ledger-split-bar">
          <div class="ledger-split-main" style="width:${mainPct.toFixed(1)}%"></div>
          <div class="ledger-split-sec" style="width:${secPct.toFixed(1)}%"></div>
        </div>
        <div class="ledger-split-legend">
          <span>主力 AI ${escapeHtml(formatTokens(mainTokens))} (${mainPct.toFixed(0)}%)</span>
          <span>智能助手 ${escapeHtml(formatTokens(secretaryTokens))} (${secPct.toFixed(1)}%)</span>
        </div>
      </div>
    `;
  }

  function renderWorktreeChips(worktrees) {
    if (!Array.isArray(worktrees) || worktrees.length === 0) return "";
    const chips = worktrees
      .map((wt) => {
        const label = wt.label || wt.name || wt.worktreePath || "worktree";
        const title = wt.worktreePath || wt.path || label;
        return `<span class="ledger-wt-chip" title="${escapeHtml(title)}">${escapeHtml(label)} · ${escapeHtml(formatTokens(wt.totalTokens || 0))}</span>`;
      })
      .join("");
    return `<div class="ledger-wt-chips">${chips}</div>`;
  }

  function renderProjectCard(p, symbol, currency, showWorkspace = false) {
    const costStr = formatMoney(p.cost ?? p.displayCost ?? 0, symbol, currency);
    const mainTok = p.mainTokens ?? p.executionTokens ?? 0;
    const secTok = p.secretaryTokens ?? 0;
    const isFiltered = Boolean(projFilterEl && p.projectId && projFilterEl.value === p.projectId);
    const drillBtn = p.projectId && p.projectId !== "unassigned"
      ? `<button type="button" class="ledger-proj-drill" data-drill-project="${escapeHtml(p.projectId)}">${isFiltered ? "取消仅看" : "仅看此工程"}</button>`
      : "";
    return `
      <div class="ledger-proj-card">
        <div class="ledger-proj-head">
          <div class="ledger-proj-title">
            <strong>${escapeHtml(p.projectName || p.projectId || "未归属工程")}</strong>
            ${showWorkspace && p.workspaceName ? `<span class="role-tag">${escapeHtml(p.workspaceName)}</span>` : ""}
            ${drillBtn}
          </div>
          <div class="ledger-proj-meta">
            <span>${escapeHtml(formatTokens(p.totalTokens || 0))} tok</span>
            <strong>${escapeHtml(costStr)}</strong>
            <span class="muted">${escapeHtml(String(p.calls || 0))} 次</span>
          </div>
        </div>
        ${renderSplitBar(mainTok, secTok, p.totalTokens || 0)}
        ${renderWorktreeChips(p.worktrees)}
      </div>
    `;
  }

  function renderActiveView(data) {
    if (!viewBodyEl) return;
    const sym = data?.symbol || "¥";
    const cur = data?.currency || "CNY";

    for (const btn of viewTabBtns) {
      btn.setAttribute("aria-selected", btn.dataset.ledgerView === viewMode ? "true" : "false");
    }

    if (viewMode === "workspace") {
      const list = data?.byWorkspace || [];
      if (list.length === 0) {
        viewBodyEl.innerHTML = '<div class="empty-hint">暂无工作区账本记录</div>';
        return;
      }
      const projectsByWs = new Map();
      for (const p of data?.byProject || []) {
        const key = p.workspaceId || p.workspaceName || "default";
        if (!projectsByWs.has(key)) projectsByWs.set(key, []);
        projectsByWs.get(key).push(p);
      }
      viewBodyEl.innerHTML = list
        .map((ws) => {
          const key = ws.workspaceId || ws.workspaceName || "default";
          const projs = ws.projects || projectsByWs.get(key) || [];
          const costStr = formatMoney(ws.cost ?? ws.displayCost ?? 0, sym, cur);
          const collapsed = collapsedWorkspaces.has(key);
          return `
            <div class="ledger-ws-card ${collapsed ? "is-collapsed" : ""}" data-ws-card="${escapeHtml(key)}">
              <div class="ledger-ws-head">
                <button type="button" class="ledger-ws-toggle" data-toggle-ws="${escapeHtml(key)}" aria-expanded="${collapsed ? "false" : "true"}">
                  <span>${collapsed ? "▸" : "▾"}</span>
                  <strong>${escapeHtml(ws.workspaceName || ws.workspaceId || "默认工作区")}</strong>
                  <span class="muted">（${escapeHtml(String(projs.length))} 个工程 · ${escapeHtml(String(ws.calls || 0))} 次调用）</span>
                </button>
                <div class="ledger-proj-meta">
                  <span>${escapeHtml(formatTokens(ws.totalTokens || 0))} tok</span>
                  <strong>${escapeHtml(costStr)}</strong>
                  <span class="role-tag is-sec">智能助手 ${Number(ws.secretarySharePct || 0).toFixed(1)}%</span>
                </div>
              </div>
              <div class="ledger-ws-projects">
                ${projs.map((p) => renderProjectCard(p, sym, cur, false)).join("")}
              </div>
            </div>
          `;
        })
        .join("");
      return;
    }

    if (viewMode === "project") {
      const list = data?.byProject || [];
      if (list.length === 0) {
        viewBodyEl.innerHTML = '<div class="empty-hint">暂无工程账本记录</div>';
        return;
      }
      viewBodyEl.innerHTML = list.map((p) => renderProjectCard(p, sym, cur, true)).join("");
      return;
    }

    // client view
    const clients = data?.byClient || [];
    const missingChatGPT = data?.thinkingDesktopReference?.available &&
      !data.thinkingDesktopReference.byClient?.some((row) => row.client === "chatgpt-desktop") &&
      !clients.some((row) => row.client === "chatgpt-desktop");
    const note = missingChatGPT
      ? '<div class="empty-hint">ChatGPT Desktop 未提供本期 Token 数据，实际用量未知。</div>' : "";
    if (clients.length === 0) {
      viewBodyEl.innerHTML = note || '<div class="empty-hint">暂无 AI 客户端消耗记录</div>';
      return;
    }
    const grandTotal = Math.max(1, Number(data?.totals?.totalTokens) || 0);
    viewBodyEl.innerHTML = `
      <table class="ledger-table">
        <thead>
          <tr>
            <th>AI 客户端 / 来源</th>
            <th>调用次数</th>
            <th>输入 / 输出</th>
            <th>总 Token</th>
            <th>占比</th>
            <th>估算费用</th>
          </tr>
        </thead>
        <tbody>
          ${clients
            .map((c) => {
              const pct = (((Number(c.totalTokens) || 0) / grandTotal) * 100).toFixed(1);
              const isSec = c.client === "secretary-api" || c.client === "secretary-local" || c.isSecretary;
              return `
                <tr>
                  <td>
                    <span class="role-tag ${isSec ? "is-sec" : ""}">${escapeHtml(c.label || c.client || "未知")}</span>
                  </td>
                  <td>${escapeHtml(String(c.calls || 0))}</td>
                  <td>${escapeHtml(formatTokens(c.inputTokens || 0))} / ${escapeHtml(formatTokens(c.outputTokens || 0))}</td>
                  <td>${escapeHtml(formatTokens(c.totalTokens || 0))}</td>
                  <td>${escapeHtml(pct)}%</td>
                  <td>${escapeHtml(formatMoney(c.cost ?? c.displayCost ?? 0, sym, cur))}</td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
      ${note}
    `;
  }

  function renderByModel(data) {
    if (!byModelEl) return;
    const rawRows = Array.isArray(data?.byModel) ? data.byModel : [];
    const sym = data?.symbol || "¥";
    const cur = data?.currency || "CNY";
    const q = modelSearch.trim().toLowerCase();
    const filtered = q
      ? rawRows.filter((m) =>
          `${m.provider || ""} ${m.model || ""} ${m.role || ""}`.toLowerCase().includes(q),
        )
      : rawRows;

    const sorted = [...filtered].sort((a, b) => {
      const mul = modelSortDir === "asc" ? 1 : -1;
      if (modelSortKey === "calls") return mul * ((Number(a.calls) || 0) - (Number(b.calls) || 0));
      if (modelSortKey === "tokens") return mul * ((Number(a.totalTokens) || 0) - (Number(b.totalTokens) || 0));
      const aCost = Number(a.displayCost ?? a.cost ?? 0) || 0;
      const bCost = Number(b.displayCost ?? b.cost ?? 0) || 0;
      return mul * (aCost - bCost);
    });

    if (sorted.length === 0) {
      byModelEl.innerHTML = `<div class="empty-hint">${q ? "未找到匹配的模型记录" : "暂无模型调用记录"}</div>`;
      return;
    }

    const sortArrow = (key) => (modelSortKey === key ? (modelSortDir === "asc" ? "↑" : "↓") : "↕");
    const sortCls = (key) => (modelSortKey === key ? "ledger-sort-btn is-active" : "ledger-sort-btn");

    byModelEl.innerHTML = `
      <table class="ledger-table">
        <thead>
          <tr>
            <th>角色</th>
            <th>厂商 / 模型</th>
            <th><button type="button" class="${sortCls("calls")}" data-model-sort="calls">调用 ${sortArrow("calls")}</button></th>
            <th>输入 / 输出 / 缓存</th>
            <th><button type="button" class="${sortCls("tokens")}" data-model-sort="tokens">总 Token ${sortArrow("tokens")}</button></th>
            <th><button type="button" class="${sortCls("cost")}" data-model-sort="cost">估算费用 ${sortArrow("cost")}</button></th>
          </tr>
        </thead>
        <tbody>
          ${sorted
            .map(
              (m) => `
              <tr>
                <td><span class="role-tag ${m.isSecretary ? "is-sec" : ""}">${escapeHtml(m.role || (m.isSecretary ? "智能助手" : "执行 AI"))}</span></td>
                <td><code>${escapeHtml(m.provider || "—")}/${escapeHtml(m.model || "—")}</code></td>
                <td>${escapeHtml(String(m.calls || 0))}</td>
                <td>${escapeHtml(formatTokens(m.inputTokens || 0))} / ${escapeHtml(formatTokens(m.outputTokens || 0))} / ${escapeHtml(formatTokens(m.cachedTokens || 0))}</td>
                <td>${escapeHtml(formatTokens(m.totalTokens || 0))}</td>
                <td>${escapeHtml(formatMoney(m.displayCost ?? m.cost ?? 0, sym, cur))}</td>
              </tr>
            `,
            )
            .join("")}
        </tbody>
      </table>
    `;
  }

  function buildSummaryText(data) {
    if (!data?.totals) return "";
    const sym = data.symbol || "¥";
    const cur = data.currency || "CNY";
    const active = getActiveStats(data);
    const allTime = data.allTimeTotals || data.totals;
    const lines = [
      `ProjectShow Token 账本摘要（${active.label} · ${cur}）`,
      `周期消耗：${(active.totalTokens || 0).toLocaleString("en-US")} tok · ${formatMoney(active.cost, sym, cur)} · ${active.calls || 0} 次调用`,
      `累计总计：${(allTime.totalTokens || 0).toLocaleString("en-US")} tok · ${formatMoney(allTime.cost ?? allTime.displayCost ?? 0, sym, cur)} · ${allTime.calls || 0} 次调用`,
    ];
    if (Array.isArray(data.byProject) && data.byProject.length) {
      lines.push(`按工程（${active.label}）：`);
      for (const p of data.byProject.slice(0, 8)) {
        lines.push(
          `- ${p.projectName || p.projectId}: ${(p.totalTokens || 0).toLocaleString("en-US")} tok / ${formatMoney(p.cost ?? p.displayCost ?? 0, sym, cur)} (${p.calls || 0} 次)`,
        );
      }
    }
    return lines.join("\n");
  }

  function exportCsv(data) {
    if (!data) return;
    const cur = data.currency || "CNY";
    const lines = [
      ["维度", "日期或模型", "角色", "调用次数", "输入Tokens", "输出Tokens", "缓存Tokens", "总Tokens", `估算费用(${cur})`].map(csvCell).join(","),
    ];
    for (const d of data.byDay || []) {
      lines.push(
        ["按日", d.date, "合计", d.calls || 0, "", "", "", d.totalTokens || 0, d.cost ?? 0].map(csvCell).join(","),
      );
    }
    for (const m of data.byModel || []) {
      lines.push(
        [
          "按模型",
          `${m.provider || "unknown"}/${m.model || "unknown"}`,
          m.role || (m.isSecretary ? "智能助手" : "执行 AI"),
          m.calls || 0,
          m.inputTokens || 0,
          m.outputTokens || 0,
          m.cachedTokens || 0,
          m.totalTokens || 0,
          m.displayCost ?? m.cost ?? 0,
        ]
          .map(csvCell)
          .join(","),
      );
    }
    const blob = new Blob([`\uFEFF${lines.join("\n")}`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `projectshow-token-ledger-${selectedMonth || getCurrentMonthKey()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function refreshBadge() {
    try {
      const data = await api("/api/ledger/summary");
      updateBadgeFromSummary(data);
    } catch {
      // ignore badge fetch errors when server is starting
    }
  }

  async function refresh({ notify = false } = {}) {
    try {
      const qs = buildFilterParams({ includeMonth: true, includeDateRange: true });
      const data = await api(`/api/ledger/summary?${qs.toString()}`);
      lastSummary = data;
      syncFilterOptions(data);
      updateBadgeFromSummary(data);
      renderActiveFilters();
      renderCalendar(data.calendar, data.symbol, data.currency);
      renderSummaryLine(data);
      renderRangeBadge();
      renderPeriodTabs();
      renderKpis(data);
      renderActiveView(data);
      renderByModel(data);
      const active = getActiveStats(data);
      if (metaEl) {
        const activePid = getActiveScopeProjectId();
        const scopeLabel = activePid ? knownProjects.get(activePid) || activePid : "总览";
        const source = data.refreshing ? "Thinking Desktop 同步中，暂用已有记录" : {
          "live-api": "Thinking Desktop 同步",
          "cached-api": "Thinking Desktop 离线快照",
          "disk-stats": "Thinking Desktop 磁盘记录（未对账）",
        }[data.fusionStats?.thinkingDesktopSource];
        metaEl.textContent = [scopeLabel, active.label, source].filter(Boolean).join(" · ");
      }
      if (data.refreshing && isOpen) scheduleWindowRefresh(5000);
      if (notify && !data.refreshing) {
        showInlineStatus(`账本已刷新（${active.label} ${formatTokens(data.totals?.totalTokens || 0)} tok，${data.totals?.calls || 0} 次调用）。`, "is-ok", 3000);
      }
    } catch (err) {
      const msg = `Token 账本加载失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0);
      if (typeof setStatus === "function") setStatus(msg);
    }
  }

  async function switchMonth(nextMonth) {
    selectedMonth = nextMonth || getCurrentMonthKey();
    selectedDay = null;
    if (period === "month") {
      await refresh();
      return;
    }
    try {
      const qs = buildFilterParams({ includeMonth: true, includeDateRange: false });
      const cal = await api(`/api/ledger/calendar?${qs.toString()}`);
      renderCalendar(
        cal.calendar || cal,
        cal.symbol || lastSummary?.symbol || "¥",
        cal.currency || lastSummary?.currency || "CNY",
      );
      renderActiveFilters();
      if (lastSummary) {
        renderSummaryLine(lastSummary);
        renderRangeBadge();
        renderKpis(lastSummary);
      }
    } catch (err) {
      const msg = `月度日历加载失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0);
      if (typeof setStatus === "function") setStatus(msg);
    }
  }

  function scheduleBadgeRefresh() {
    if (badgeTimer) clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      badgeTimer = null;
      refreshBadge();
    }, 250);
  }

  function handleRecordedEvent({ taskWarning } = {}) {
    if (taskWarning?.taskId) {
      const text = `任务「${taskWarning.title || taskWarning.taskId}」本轮已消耗 ${formatTokens(taskWarning.totalTokens)} token，达到预警阈值 ${formatTokens(taskWarning.threshold)}。`;
      if (isOpen) showInlineStatus(text, "is-error", 12000);
      else setStatus?.(text);
    }
    scheduleBadgeRefresh();
    if (isOpen) scheduleWindowRefresh();
  }

  function handleClearedEvent() {
    selectedDay = null;
    scheduleBadgeRefresh();
    if (isOpen) refresh();
  }

  function handleConfigUpdatedEvent() {
    scheduleBadgeRefresh();
    if (isOpen) refresh();
  }

  function scheduleWindowRefresh(delay = 300) {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (isOpen) refresh();
    }, delay);
  }

  function openWindow() {
    if (!modalEl) {
      if (typeof openLedgerTab === "function") openLedgerTab();
      return;
    }
    selectedDay = null;
    showInlineStatus("");
    modalEl.classList.add("open");
    isOpen = true;
    refresh();
    setTimeout(() => modalEl.querySelector("[data-ledger-close]")?.focus?.(), 0);
  }

  function closeWindow() {
    if (!modalEl) return;
    modalEl.classList.remove("open");
    isOpen = false;
  }

  function isWindowOpen() {
    return Boolean(modalEl?.classList.contains("open"));
  }

  function clearSingleDaySelection() {
    if (!selectedDay) return;
    selectedDay = null;
    refresh();
  }

  // Event bindings
  badgeEl?.addEventListener("click", () => openWindow());
  for (const el of closeEls) el.addEventListener("click", () => closeWindow());
  modalEl?.addEventListener("click", (ev) => {
    if (ev.target === modalEl) closeWindow();
  });
  openPricingEl?.addEventListener("click", () => {
    closeWindow();
    if (typeof openPricing === "function") openPricing();
  });

  maximizeBtn?.addEventListener("click", () => {
    isMaximized = !isMaximized;
    dialogEl?.classList.toggle("maximized", isMaximized);
    maximizeBtn.setAttribute("aria-pressed", isMaximized ? "true" : "false");
    maximizeBtn.textContent = isMaximized ? "⤡" : "⤢";
    maximizeBtn.title = isMaximized ? "还原账本窗口尺寸" : "最大化账本窗口";
  });

  currencySelectEl?.addEventListener("change", async () => {
    const nextCurrency = currencySelectEl.value || "CNY";
    currencySelectEl.disabled = true;
    try {
      await api("/api/ledger/config", {
        method: "PUT",
        body: JSON.stringify({ currency: nextCurrency }),
      });
      await refresh();
      showInlineStatus(`已切换结算币种为 ${nextCurrency} 并实时重算。`, "is-ok", 3000);
    } catch (err) {
      showInlineStatus(`切换币种失败：${err.message || err}`, "is-error", 0);
    } finally {
      currencySelectEl.disabled = false;
    }
  });

  wsFilterEl?.addEventListener("change", () => refresh());
  projFilterEl?.addEventListener("change", () => refresh());

  activeFiltersEl?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-clear-filter]");
    if (!btn) return;
    const target = btn.dataset.clearFilter;
    let needRefresh = false;
    if (target === "workspace" || target === "all") {
      if (wsFilterEl && wsFilterEl.value) {
        wsFilterEl.value = "";
        needRefresh = true;
      }
    }
    if (target === "project" || target === "all") {
      if (projFilterEl && projFilterEl.value) {
        projFilterEl.value = "";
        needRefresh = true;
      }
    }
    if (target === "day" || target === "all") {
      if (selectedDay) {
        selectedDay = null;
        needRefresh = true;
      }
    }
    if (target === "model" || target === "all") {
      modelSearch = "";
      if (modelSearchEl) modelSearchEl.value = "";
    }
    if (needRefresh) {
      refresh();
    } else {
      renderActiveFilters();
      if (lastSummary) renderByModel(lastSummary);
    }
  });

  for (const btn of periodBtns) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.ledgerPeriod || "today";
      period = next;
      selectedDay = null;
      if (next === "month" || selectedMonth !== getCurrentMonthKey()) {
        selectedMonth = getCurrentMonthKey();
      }
      refresh();
    });
  }

  scopeTabsEl?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-ledger-scope]");
    if (!btn) return;
    const nextPid = btn.dataset.ledgerScope || "";
    if (projFilterEl) projFilterEl.value = nextPid;
    if (wsFilterEl) wsFilterEl.value = "";
    refresh();
  });

  bindTablistKeyboard(scopeTabsEl, "[data-ledger-scope]");
  bindTablistKeyboard(periodTabsEl, "[data-ledger-period]");
  bindTablistKeyboard(viewTabsEl, "[data-ledger-view]");

  modalEl?.addEventListener("keydown", (ev) => {
    if (!isOpen) return;
    const tag = String(document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (ev.key === "[") {
      ev.preventDefault();
      switchMonth(shiftMonthKey(selectedMonth, -1));
    } else if (ev.key === "]") {
      ev.preventDefault();
      switchMonth(shiftMonthKey(selectedMonth, 1));
    }
  });

  scanBtn?.addEventListener("click", async () => {
    scanBtn.disabled = true;
    showInlineStatus("正在扫描已配置的本地客户端日志…", "", 0);
    try {
      const res = await api("/api/ledger/scan-local", {
        method: "POST",
        body: JSON.stringify({ force: true }),
      });
      const msg = `本地 CLI 日志扫描完成：扫描 ${res.filesScanned ?? 0} 个文件，识别 ${res.recordsFound ?? 0} 条记录。`;
      showInlineStatus(msg, "is-ok", 4500);
      if (typeof setStatus === "function") setStatus(msg);
      await refresh();
    } catch (err) {
      const msg = `扫描本地日志失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0);
      if (typeof setStatus === "function") setStatus(msg);
    } finally {
      scanBtn.disabled = false;
    }
  });

  copyBtn?.addEventListener("click", async () => {
    if (!lastSummary) return;
    const text = buildSummaryText(lastSummary);
    try {
      await navigator.clipboard.writeText(text);
      showInlineStatus("已复制当前账本统计摘要到剪贴板。", "is-ok", 3000);
    } catch {
      showInlineStatus("剪贴板不可用，请改用「导出 CSV」。", "is-error", 3500);
    }
  });

  exportBtn?.addEventListener("click", () => {
    if (!lastSummary) {
      showInlineStatus("暂无可导出的账本数据。", "is-error", 3000);
      return;
    }
    exportCsv(lastSummary);
    showInlineStatus("已导出当前筛选条件下的 Token 账本 CSV。", "is-ok", 3000);
  });

  refreshBtn?.addEventListener("click", () => refresh({ notify: true }));

  clearBtn?.addEventListener("click", async () => {
    if (!window.confirm("确定清空所有 Token 账本记录吗？此操作不可撤销。")) return;
    try {
      await api("/api/ledger/records", { method: "DELETE" });
      selectedDay = null;
      await refresh();
      showInlineStatus("Token 账本记录已全部清空。", "is-ok", 4000);
      if (typeof setStatus === "function") setStatus("Token 账本已清空。");
    } catch (err) {
      const msg = `清空账本失败：${err.message || err}`;
      showInlineStatus(msg, "is-error", 0);
      if (typeof setStatus === "function") setStatus(msg);
    }
  });

  calPrevBtn?.addEventListener("click", () => switchMonth(shiftMonthKey(selectedMonth, -1)));
  calTodayBtn?.addEventListener("click", () => switchMonth(getCurrentMonthKey()));
  calNextBtn?.addEventListener("click", () => switchMonth(shiftMonthKey(selectedMonth, 1)));

  calWrapEl?.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-cal-day]");
    if (!btn) return;
    const day = btn.dataset.calDay;
    selectedDay = selectedDay === day ? null : day;
    refresh();
  });

  calDetailEl?.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-cal-clear-day]")) {
      clearSingleDaySelection();
    }
  });

  viewBodyEl?.addEventListener("click", (ev) => {
    const toggleBtn = ev.target.closest("[data-toggle-ws]");
    if (toggleBtn) {
      const key = toggleBtn.dataset.toggleWs;
      if (collapsedWorkspaces.has(key)) collapsedWorkspaces.delete(key);
      else collapsedWorkspaces.add(key);
      if (lastSummary) renderActiveView(lastSummary);
      return;
    }
    const drillBtn = ev.target.closest("[data-drill-project]");
    if (drillBtn && projFilterEl) {
      const pid = drillBtn.dataset.drillProject || "";
      projFilterEl.value = projFilterEl.value === pid ? "" : pid;
      refresh();
    }
  });

  modelSearchEl?.addEventListener("input", () => {
    modelSearch = modelSearchEl.value || "";
    renderActiveFilters();
    if (lastSummary) renderByModel(lastSummary);
  });

  byModelEl?.addEventListener("click", (ev) => {
    const sortBtn = ev.target.closest("[data-model-sort]");
    if (!sortBtn) return;
    const nextKey = sortBtn.dataset.modelSort || "cost";
    if (modelSortKey === nextKey) {
      modelSortDir = modelSortDir === "desc" ? "asc" : "desc";
    } else {
      modelSortKey = nextKey;
      modelSortDir = "desc";
    }
    if (lastSummary) renderByModel(lastSummary);
  });

  for (const btn of viewTabBtns) {
    btn.addEventListener("click", () => {
      viewMode = btn.dataset.ledgerView || "workspace";
      if (lastSummary) renderActiveView(lastSummary);
    });
  }

  return {
    refresh,
    refreshBadge,
    handleRecordedEvent,
    handleClearedEvent,
    handleConfigUpdatedEvent,
    openWindow,
    closeWindow,
    isOpen: isWindowOpen,
  };
}

export function createLedgerPricingController({ api, setStatus, onSaved } = {}) {
  const currencyEl = document.getElementById("ledger-pricing-currency");
  const rateCnyEl = document.getElementById("ledger-pricing-rate-cny");
  const rateEurEl = document.getElementById("ledger-pricing-rate-eur");
  const rateJpyEl = document.getElementById("ledger-pricing-rate-jpy");
  const searchEl = document.getElementById("ledger-pricing-search");
  const customOnlyEl = document.getElementById("ledger-pricing-custom-only");
  const countEl = document.getElementById("ledger-pricing-count");
  const bodyEl = document.getElementById("ledger-pricing-body");
  const msgEl = document.getElementById("ledger-pricing-msg");
  const saveBtn = document.getElementById("btn-ledger-pricing-save");
  const resetBtn = document.getElementById("btn-ledger-pricing-reset");
  const addBtn = document.getElementById("btn-ledger-pricing-add");
  const newModelEl = document.getElementById("ledger-pricing-new-model");
  const newInputEl = document.getElementById("ledger-pricing-new-input");
  const newCacheEl = document.getElementById("ledger-pricing-new-cache");
  const newOutputEl = document.getElementById("ledger-pricing-new-output");

  let config = null;
  let rows = [];
  let dirty = false;
  let searchQuery = "";
  let customOnly = false;

  function setDirty(nextDirty) {
    dirty = Boolean(nextDirty);
    if (saveBtn) {
      saveBtn.textContent = dirty ? "保存并重算 *" : "保存并重算";
    }
  }

  function setMsg(message, kind = "") {
    if (!msgEl) return;
    msgEl.textContent = message || "";
    msgEl.classList.toggle("is-error", kind === "is-error");
    msgEl.classList.toggle("is-ok", kind === "is-ok");
  }

  function effectiveCacheRead(rate) {
    if (!rate) return 0;
    if (rate.cacheRead !== undefined) return Math.max(0, Number(rate.cacheRead) || 0);
    return Math.max(0, (Number(rate.input) || 0) * 0.1);
  }

  function isRowModified(r) {
    const d = r.defaults;
    if (!d) return true;
    return (
      Number(r.input) !== Math.max(0, Number(d.input) || 0) ||
      Number(r.cacheRead) !== effectiveCacheRead(d) ||
      Number(r.output) !== Math.max(0, Number(d.output) || 0)
    );
  }

  function buildRows(cfg) {
    const defaults = cfg?.defaultPricing || {};
    const custom = cfg?.customPricing || {};
    const keys = [...new Set([...Object.keys(defaults), ...Object.keys(custom)])];
    return keys
      .map((model) => {
        const d = defaults[model] || null;
        const c = custom[model] || null;
        const src = c || d || { input: 0, output: 0 };
        return {
          model,
          input: Math.max(0, Number(src.input) || 0),
          cacheRead: effectiveCacheRead(src),
          output: Math.max(0, Number(src.output) || 0),
          custom: Boolean(c),
          defaults: d,
        };
      })
      .sort((a, b) => {
        const aDefault = a.defaults ? 0 : 1;
        const bDefault = b.defaults ? 0 : 1;
        return aDefault - bDefault || a.model.localeCompare(b.model);
      });
  }

  function render() {
    if (!bodyEl) return;
    const q = searchQuery.trim().toLowerCase();
    const visible = rows.filter((r) => {
      if (customOnly && !(r.custom || isRowModified(r))) return false;
      if (q && !r.model.toLowerCase().includes(q)) return false;
      return true;
    });
    if (countEl) {
      countEl.textContent = `显示 ${visible.length} / ${rows.length} 个模型`;
    }
    if (!visible.length) {
      bodyEl.innerHTML = `<tr><td colspan="5"><div class="empty-hint">${rows.length ? "没有符合筛选条件的模型" : "暂无可用模型单价"}</div></td></tr>`;
      return;
    }
    bodyEl.innerHTML = visible
      .map((r) => {
        const modified = isRowModified(r);
        const showCustom = r.custom || modified;
        return `
        <tr class="ledger-pricing-row ${modified && !r.custom ? "is-dirty" : ""}" data-model="${escapeHtml(r.model)}">
          <td>
            <code>${escapeHtml(r.model)}</code>
            <span class="role-tag ${showCustom ? "is-sec" : ""}">${showCustom ? "自定义" : "内置"}</span>
          </td>
          <td><input class="ledger-price-input" type="number" min="0" step="0.0001" data-price-field="input" value="${escapeHtml(r.input)}" aria-label="${escapeHtml(r.model)} 输入单价"></td>
          <td><input class="ledger-price-input" type="number" min="0" step="0.0001" data-price-field="cacheRead" value="${escapeHtml(r.cacheRead)}" aria-label="${escapeHtml(r.model)} 缓存读单价"></td>
          <td><input class="ledger-price-input" type="number" min="0" step="0.0001" data-price-field="output" value="${escapeHtml(r.output)}" aria-label="${escapeHtml(r.model)} 输出单价"></td>
          <td>${showCustom ? `<button type="button" class="btn btn-ghost btn-xs" data-remove-model="${escapeHtml(r.model)}">${r.defaults ? "恢复内置" : "移除"}</button>` : "—"}</td>
        </tr>`;
      })
      .join("");

    bodyEl.querySelectorAll("[data-remove-model]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const model = btn.dataset.removeModel;
        const row = rows.find((r) => r.model === model);
        if (!row) return;
        if (row.defaults) {
          row.input = Math.max(0, Number(row.defaults.input) || 0);
          row.cacheRead = effectiveCacheRead(row.defaults);
          row.output = Math.max(0, Number(row.defaults.output) || 0);
          row.custom = false;
        } else {
          rows = rows.filter((r) => r.model !== model);
        }
        setDirty(true);
        render();
        setMsg("已修改自定义单价，点击「保存并重算」后生效。", "is-ok");
      });
    });

    bodyEl.querySelectorAll("[data-price-field]").forEach((input) => {
      input.addEventListener("input", () => {
        const tr = input.closest(".ledger-pricing-row");
        const row = rows.find((r) => r.model === tr?.dataset.model);
        if (!row) return;
        const value = Number(input.value);
        row[input.dataset.priceField] = Number.isFinite(value) && value >= 0 ? value : 0;
        tr?.classList.toggle("is-dirty", isRowModified(row));
        setDirty(true);
      });
    });
  }

  function readRowsFromDom() {
    if (!bodyEl) return;
    bodyEl.querySelectorAll(".ledger-pricing-row").forEach((tr) => {
      const row = rows.find((r) => r.model === tr.dataset.model);
      if (!row) return;
      tr.querySelectorAll("[data-price-field]").forEach((input) => {
        const value = Number(input.value);
        row[input.dataset.priceField] = Number.isFinite(value) && value >= 0 ? value : 0;
      });
    });
  }

  async function load() {
    try {
      const res = await api("/api/ledger/config");
      const cfg = res?.config || res;
      if (!cfg) return;
      config = cfg;
      rows = buildRows(cfg);
      if (currencyEl) currencyEl.value = cfg.currency || "CNY";
      if (rateCnyEl) rateCnyEl.value = String(cfg.rates?.CNY ?? cfg.usdToCnyRate ?? 7.25);
      if (rateEurEl) rateEurEl.value = String(cfg.rates?.EUR ?? 0.92);
      if (rateJpyEl) rateJpyEl.value = String(cfg.rates?.JPY ?? 152);
      setDirty(false);
      render();
    } catch (err) {
      setMsg(`加载 Token 单价失败：${err.message || err}`, "is-error");
      if (typeof setStatus === "function") setStatus(`加载 Token 单价失败：${err.message || err}`);
    }
  }

  function resetDefaults() {
    if (!config) return;
    rows = buildRows({ defaultPricing: config.defaultPricing, customPricing: {} });
    if (currencyEl) currencyEl.value = "CNY";
    if (rateCnyEl) rateCnyEl.value = "7.25";
    if (rateEurEl) rateEurEl.value = "0.92";
    if (rateJpyEl) rateJpyEl.value = "152";
    setDirty(true);
    render();
    setMsg("已恢复默认单价、币种与汇率，点击「保存并重算」后生效。", "is-ok");
  }

  function addRow() {
    const model = String(newModelEl?.value || "").trim();
    if (!model) {
      setMsg("请先填写模型名称。", "is-error");
      return;
    }
    if (rows.some((r) => r.model.toLowerCase() === model.toLowerCase())) {
      setMsg(`模型 ${model} 已存在。`, "is-error");
      return;
    }
    const num = (el) => {
      const value = Number(el?.value);
      return Number.isFinite(value) && value >= 0 ? value : 0;
    };
    rows.push({
      model,
      input: num(newInputEl),
      cacheRead: num(newCacheEl),
      output: num(newOutputEl),
      custom: true,
      defaults: null,
    });
    for (const el of [newModelEl, newInputEl, newCacheEl, newOutputEl]) {
      if (el) el.value = "";
    }
    setDirty(true);
    render();
    setMsg(`已添加 ${model}，点击「保存并重算」后生效。`, "is-ok");
  }

  async function save() {
    readRowsFromDom();
    const currency = currencyEl?.value || "CNY";
    const rates = {
      USD: 1,
      CNY: Number(rateCnyEl?.value),
      EUR: Number(rateEurEl?.value),
      JPY: Number(rateJpyEl?.value),
    };
    for (const [code, value] of Object.entries(rates)) {
      if (!(value > 0) || !Number.isFinite(value)) {
        setMsg(`汇率 ${code} 必须为正数。`, "is-error");
        return;
      }
    }
    const customPricing = {};
    for (const r of rows) {
      if (r.custom || isRowModified(r)) {
        customPricing[r.model] = {
          input: Math.max(0, Number(r.input) || 0),
          output: Math.max(0, Number(r.output) || 0),
          cacheRead: Math.max(0, Number(r.cacheRead) || 0),
        };
      }
    }
    if (saveBtn) saveBtn.disabled = true;
    try {
      const res = await api("/api/ledger/config", {
        method: "PUT",
        body: JSON.stringify({ currency, rates, customPricing }),
      });
      config = res?.config || config;
      setDirty(false);
      setMsg("已保存并重算：账本与顶栏「今日消耗」将使用新单价与币种。", "is-ok");
      if (typeof setStatus === "function") setStatus("Token 单价与币种已保存并重算。");
      if (typeof onSaved === "function") onSaved(res?.config || config);
      await load();
    } catch (err) {
      setMsg(`保存 Token 单价失败：${err.message || err}`, "is-error");
      if (typeof setStatus === "function") setStatus(`保存 Token 单价失败：${err.message || err}`);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  for (const el of [currencyEl, rateCnyEl, rateEurEl, rateJpyEl]) {
    el?.addEventListener("change", () => setDirty(true));
    el?.addEventListener("input", () => setDirty(true));
  }
  searchEl?.addEventListener("input", () => {
    searchQuery = searchEl.value || "";
    render();
  });
  customOnlyEl?.addEventListener("change", () => {
    customOnly = Boolean(customOnlyEl.checked);
    render();
  });
  saveBtn?.addEventListener("click", () => {
    save();
  });
  resetBtn?.addEventListener("click", () => resetDefaults());
  addBtn?.addEventListener("click", () => addRow());
  for (const el of [newModelEl, newInputEl, newCacheEl, newOutputEl]) {
    el?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        addRow();
      }
    });
  }

  return { load, refresh: load, save };
}
