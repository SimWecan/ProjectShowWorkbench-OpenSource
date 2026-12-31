const phases = {
  checking: "检测中", ready: "就绪", standby: "低强度待命", sleeping: "休眠", not_installed: "未安装",
  offline: "离线", error: "连接中断", preparing: "准备中", generating: "推理中",
};
const captions = {
  preparing: "正在准备输入", generating: "实时解码速度", completed: "上轮解码速度",
  failed: "上轮失败", cancelled: "上轮已取消",
};
const mb = bytes => Number.isFinite(bytes) && bytes > 0 ? (bytes / 1e6).toFixed(1) : "—";

function formatIdlePolicy(status) {
  if (status?.keepalive?.rssGuardTriggered || status?.guard?.rssGuardTriggered) return "RSS 超限降频 · 允许自动休眠";
  if (status?.guard?.ttftDegraded) return "TTFT 降载保护 · 紧凑上下文";
  if (status?.guard?.rssSoftWarning) return "RSS 预警降载 · 紧凑上下文";
  const sec = Number(status?.idleSeconds) || 0;
  if (status?.keepalive?.mode === "low_power_resident" && sec > 0) {
    const span = sec >= 60 && sec % 60 === 0 ? `${sec / 60} 分钟` : `${sec} 秒`;
    return `低功耗常驻 · 闲置 ${span}后休眠`;
  }
  return sec ? "闲置 " + sec + " 秒休眠" : "按需唤醒";
}

export function modelReadout(status, metrics) {
  const s = metrics?.inference;
  const busy = s?.phase === "generating" || s?.phase === "preparing";
  const rawPhase = status?.powerMode === "low_power_standby" ? "standby" : (status?.status || "checking");
  const phase = busy ? s.phase : rawPhase;
  const completed = s?.phase === "completed";
  const capacity = status?.context || 4096;
  const ttftVal = s?.ttftMs ?? status?.guard?.lastTtftMs;
  return {
    phase, state: phases[phase] || "未知", caption: captions[s?.phase] || (phase === "standby" ? "低强度保活热待命" : "等待首次推理"),
    period: busy ? "实时" : completed ? "上轮" : "解码",
    rate: (busy || completed) && s.tokensPerSecond > 0 ? s.tokensPerSecond.toFixed(1) : "—",
    latency: s?.latencyMs ?? "—", ttft: ttftVal ?? "—", output: s?.outputTokens ?? "—",
    rss: mb(metrics?.rssBytes), peak: mb(s?.peakRssBytes),
    context: (s?.inputTokens ?? "—") + " / " + capacity, capacity, input: s?.inputTokens ?? 0,
    guardState: status?.guard?.state || (status?.keepalive?.rssGuardTriggered ? "rss_blocked" : "healthy"),
    idle: formatIdlePolicy(status),
  };
}

export function createLocalMonitor({ refresh, onLayout }) {
  const byId = id => document.getElementById(id);
  const strip = byId("slm-strip"), toggle = byId("slm-toggle"), dialog = byId("slm-monitor");
  const open = byId("slm-open"), usage = byId("slm-usage"), curve = byId("slm-curve");
  const fields = document.querySelectorAll("[data-slm]");
  const key = "ps-local-monitor-collapsed";
  let collapsed = false, enabled = false, timer, pending, status, metrics;
  let points = [], sampleId;
  try { collapsed = localStorage.getItem(key) === "1"; } catch {}

  function layout() {
    toggle.classList.toggle("hidden", !enabled);
    toggle.setAttribute("aria-expanded", String(!collapsed));
    strip.hidden = !enabled || collapsed;
    if (!enabled && dialog.open) dialog.close();
    onLayout();
  }

  function render() {
    const data = modelReadout(status, metrics);
    for (const el of fields) {
      const field = el.dataset.slm;
      const text = String(data[field]);
      if (el.textContent !== text) el.textContent = text;
      if (field === "state") el.dataset.phase = data.phase;
    }
    usage.max = data.capacity;
    usage.value = data.input;
    usage.setAttribute("aria-valuetext", data.context);
    const s = metrics?.inference;
    if (s?.id !== sampleId) { points = []; sampleId = s?.id; }
    if (data.rate !== "—" && s.latencyMs !== points.at(-1)?.time) {
      points.push({ time: s.latencyMs, speed: s.tokensPerSecond });
      if (points.length > 60) points.shift();
    }
    const high = Math.max(1, ...points.map(p => p.speed));
    const low = Math.min(high * 0.9, ...points.map(p => p.speed));
    const span = points.length > 1 ? points.at(-1).time - points[0].time : 1;
    curve.setAttribute("points", points.map(p =>
      (2 + 164 * (p.time - points[0].time) / span) + "," +
      (50 - (p.speed - low) / (high - low) * 42)).join(" "));
  }

  function schedule(wait) {
    clearTimeout(timer);
    if (document.hidden || !enabled) return;
    const isLowPower = status?.status === "standby" || status?.status === "sleeping";
    const interval = wait ?? (dialog.open ? 2000 : collapsed ? 25000 : isLowPower ? 15000 : 6000);
    timer = setTimeout(poll, interval);
  }
  async function poll() {
    if (pending || !enabled || document.hidden) return;
    pending = true;
    try {
      const value = await refresh();
      if (!value && enabled) {
        status = { status: "error" };
        metrics = null;
        render();
      }
    } finally {
      pending = false;
      schedule();
    }
  }
  function configure(config, currentStatus) {
    const local = config?.providerKind === "local";
    if (enabled !== local) {
      enabled = local;
      status = metrics = null;
      layout();
      schedule();
    }
    if (!enabled || !currentStatus || status === currentStatus) return;
    if (currentStatus.metrics?.sampledAt < metrics?.sampledAt) return;
    status = currentStatus;
    if (!status.ok) metrics = null;
    else if (status.metrics) metrics = status.metrics;
    else schedule(100);
    render();
  }
  function receive(event) {
    if (!enabled || event.sampledAt < metrics?.sampledAt) return;
    const s = event.inference;
    metrics = { ...event, rssBytes: s?.rssBytes ?? metrics?.rssBytes };
    if (s?.phase === "completed" || s?.phase === "generating") {
      status = { ...status, status: "ready" };
    }
    render();
    if (s?.phase !== "generating" && s?.phase !== "preparing") schedule(300);
  }

  toggle.addEventListener("click", () => {
    collapsed = !collapsed;
    try { localStorage.setItem(key, collapsed ? "1" : "0"); } catch {}
    layout();
    if (collapsed) schedule();
    else poll();
  });
  open.addEventListener("click", () => {
    if (!dialog.open) dialog.show();
    clamp();
    poll();
  });
  byId("slm-close").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (enabled) (collapsed ? toggle : open).focus();
    schedule();
  });
  document.addEventListener("visibilitychange", () => schedule(0));
  window.addEventListener("keydown", e => {
    if (dialog.open && e.key === "Escape" && !document.querySelector(".modal-bg.open")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      dialog.close();
    }
  }, true);

  // Keep the floating monitor out of the way while the console remains usable.
  const handle = dialog.querySelector("header");
  let drag;
  function clamp(x = dialog.offsetLeft, y = dialog.offsetTop) {
    if (!dialog.open) return;
    dialog.style.inset = "auto";
    dialog.style.left = Math.max(8, Math.min(x, innerWidth - dialog.offsetWidth - 8)) + "px";
    dialog.style.top = Math.max(8, Math.min(y, innerHeight - dialog.offsetHeight - 8)) + "px";
  }
  handle.addEventListener("pointerdown", e => {
    if (e.button !== 0 || e.target.closest("button")) return;
    drag = { x: e.clientX - dialog.offsetLeft, y: e.clientY - dialog.offsetTop };
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener("pointermove", e => {
    if (drag) clamp(e.clientX - drag.x, e.clientY - drag.y);
  });
  handle.addEventListener("lostpointercapture", () => { drag = null; });
  window.addEventListener("resize", () => clamp());
  return { configure, receive };
}
