(async function () {
  const [{ activeKey, savedProject }, progress, portSyncMod] = await Promise.all([
    import("/web/console/workspace.js"),
    import("/web/floatbar/progress.js"),
    import("/web/floatbar/port-sync.js"),
  ]);
  const { buildInteractionNotice, buildTaskProgressNotice, selectTaskQuickView } = progress;
  const { createRuntimePortSync, consumePortMigrationNotice } = portSyncMod;
  "use strict";

  const barEl = document.getElementById("float-bar");
  const dotEl = document.getElementById("fb-dot");
  const dotBadge = document.getElementById("fb-dot-badge");
  const projEl = document.getElementById("fb-project");
  const cntRun = document.getElementById("cnt-run");
  const cntWait = document.getElementById("cnt-wait");
  const cntRev = document.getElementById("cnt-rev");
  const waitEl = document.getElementById("fb-waiting");
  const runEl = document.getElementById("fb-running");
  const revEl = document.getElementById("fb-review");
  const popupEl = document.getElementById("fb-progress-popup");
  const popupTitle = document.getElementById("fb-progress-title");
  const popupMessage = document.getElementById("fb-progress-message");
  const overviewEl = document.getElementById("fb-task-overview");
  const overviewList = document.getElementById("fb-task-overview-list");

  let currentTasks = [];
  const taskById = new Map();
  let popupTimer = null;
  let currentNotice = null;
  let currentOverlay = "";
  let overviewHoverTimer = null;
  let overviewHideTimer = null;
  let overviewPinned = false;
  const recentInteractions = new Set();

  let appearanceController = null;
  import("/web/appearance-controller.js").then(({ createAppearanceController }) => {
    appearanceController = createAppearanceController({ root: document.documentElement });
    return appearanceController.ready;
  }).catch(() => {});

  function notifyNativeHost(msg) {
    try {
      if (window.webkit?.messageHandlers?.psHost) {
        window.webkit.messageHandlers.psHost.postMessage(msg);
        return true;
      }
      if (window.chrome?.webview?.postMessage) {
        window.chrome.webview.postMessage(msg);
        return true;
      }
    } catch {}
    return false;
  }

  // 原生宿主吸附后回调：切换上下沿横向 / 左右沿竖列布局
  window.__psSetDockEdge = function (edge) {
    const safeEdge = ["top", "bottom", "left", "right", "float"].includes(edge) ? edge : "float";
    const orient = safeEdge === "left" || safeEdge === "right" ? "vertical" : "horizontal";
    document.body.dataset.edge = safeEdge;
    document.body.dataset.orient = orient;
  };

  function setMode(mode, persist = true) {
    const safe = mode === "dot" ? "dot" : "bar";
    hideProgress();
    hideOverview();
    document.body.dataset.mode = safe;
    notifyNativeHost({ action: "resize", mode: safe });
    if (persist) {
      fetch("/api/ui/layout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ floatbarMode: safe }),
      }).catch(() => {});
    }
  }

  function openConsole(focus = "") {
    const safeFocus = focus === "inbox" ? "inbox" : focus === "tasks" ? "tasks" : "";
    if (!notifyNativeHost({ action: "open_console", focus: safeFocus })) {
      window.open(safeFocus ? `/console#${safeFocus}` : "/console", "projectshow_console");
    }
  }

  function syncNativeOverlay() {
    const kind = !overviewEl.hidden ? "overview" : !popupEl.hidden ? "progress" : "";
    if (kind) document.body.dataset.overlay = kind;
    else delete document.body.dataset.overlay;
    if (kind === currentOverlay) return;
    currentOverlay = kind;
    notifyNativeHost({ action: "overlay_resize", overlay: kind });
  }

  function hideProgress() {
    clearTimeout(popupTimer);
    popupTimer = null;
    popupEl.hidden = true;
    currentNotice = null;
    syncNativeOverlay();
  }

  function hideOverview() {
    clearTimeout(overviewHoverTimer);
    clearTimeout(overviewHideTimer);
    overviewPinned = false;
    overviewEl.hidden = true;
    syncNativeOverlay();
  }

  function scheduleProgressHide(delay) {
    clearTimeout(popupTimer);
    popupTimer = setTimeout(hideProgress, delay);
  }

  function showProgressNotice(notice) {
    // Task updates are deduplicated against the preceding state in progress.js.
    // Only a request ID identifies an interaction for its entire lifetime.
    if (notice.key.startsWith("interaction:")) {
      if (recentInteractions.has(notice.key)) return;
      recentInteractions.add(notice.key);
      if (recentInteractions.size > 100) recentInteractions.delete(recentInteractions.values().next().value);
    }
    clearTimeout(overviewHoverTimer);
    clearTimeout(overviewHideTimer);
    overviewPinned = false;
    overviewEl.hidden = true;
    currentNotice = notice;
    popupTitle.textContent = notice.title;
    popupMessage.textContent = notice.message;
    popupEl.dataset.tone = notice.tone;
    popupEl.hidden = false;
    syncNativeOverlay();
    scheduleProgressHide(notice.durationMs);
  }

  function showTaskOverview() {
    clearTimeout(overviewHoverTimer);
    clearTimeout(overviewHideTimer);
    clearTimeout(popupTimer);
    popupEl.hidden = true;
    currentNotice = null;
    renderOverview();
    overviewEl.hidden = false;
    syncNativeOverlay();
  }

  function renderOverview() {
    const items = selectTaskQuickView(currentTasks, savedProject("localStorage"));
    overviewList.replaceChildren();
    if (!items.length) {
      const empty = document.createElement("li");
      empty.className = "overview-empty";
      empty.textContent = "当前工程暂无进行中或待处理任务。";
      overviewList.append(empty);
    } else {
      for (const item of items) {
        const row = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "overview-task";
        const status = document.createElement("span");
        status.className = "status";
        status.textContent = item.statusLabel;
        const title = document.createElement("span");
        title.className = "title";
        title.textContent = item.title;
        button.append(status, title);
        button.addEventListener("click", () => {
          hideOverview();
          openConsole(item.focus);
        });
        row.append(button);
        overviewList.append(row);
      }
    }
  }

  function scheduleOverviewHide() {
    clearTimeout(overviewHoverTimer);
    clearTimeout(overviewHideTimer);
    if (!overviewPinned && !overviewEl.hidden) overviewHideTimer = setTimeout(hideOverview, 300);
  }

  function wireOverviewTrigger(surface) {
    surface.addEventListener("mouseenter", () => {
      clearTimeout(overviewHideTimer);
      clearTimeout(overviewHoverTimer);
      if (overviewEl.hidden && popupEl.hidden) overviewHoverTimer = setTimeout(showTaskOverview, 180);
    });
    surface.addEventListener("mouseleave", scheduleOverviewHide);
    surface.addEventListener("contextmenu", event => {
      event.preventDefault();
      if (overviewPinned) return hideOverview();
      overviewPinned = true;
      showTaskOverview();
    });
  }

  document.addEventListener("pointerdown", event => {
    if (overviewPinned && !overviewEl.contains(event.target) &&
        !barEl.contains(event.target) && !dotEl.contains(event.target)) hideOverview();
  });
  document.getElementById("fb-overview-close").addEventListener("click", hideOverview);

  // 智能指针拖动：轻点按钮正常触发点击；在悬浮条任意位置按住拖动 > 4px 即进入平滑拖动，松手由原生宿主四边吸附与横竖转换
  function wireDraggable(surface) {
    let pointerDown = false;
    let moved = false;
    let pointerId = null;
    let startX = 0;
    let startY = 0;

    surface.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      pointerDown = true;
      moved = false;
      pointerId = e.pointerId;
      startX = e.screenX;
      startY = e.screenY;
    });

    window.addEventListener("pointermove", (e) => {
      if (!pointerDown || e.pointerId !== pointerId) return;
      if (!moved && (Math.abs(e.screenX - startX) > 4 || Math.abs(e.screenY - startY) > 4)) {
        moved = true;
        hideProgress();
        hideOverview();
        try { surface.setPointerCapture(pointerId); } catch {}
        surface.classList.add("dragging");
        notifyNativeHost({ action: "drag_begin" });
      }
      if (moved) {
        notifyNativeHost({ action: "drag_step" });
      }
    });

    const finishDrag = (e) => {
      if (!pointerDown || (pointerId !== null && e.pointerId !== pointerId)) return;
      pointerDown = false;
      const pid = pointerId;
      pointerId = null;
      surface.classList.remove("dragging");
      try { if (pid !== null) surface.releasePointerCapture(pid); } catch {}
      if (moved) {
        moved = false;
        notifyNativeHost({ action: "drag_end" });
        surface.dataset.justDragged = "1";
        setTimeout(() => { delete surface.dataset.justDragged; }, 160);
      }
    };

    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);

    // 拖动结束瞬间拦截误触发的按钮 click
    surface.addEventListener("click", (e) => {
      if (surface.dataset.justDragged) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  wireDraggable(barEl);
  wireDraggable(dotEl);

  let request, shown;
  function display(name, tasks = [], pending = []) {
    projEl.textContent = name;
    const count = (...statuses) => tasks.filter(t => statuses.includes(t.status)).length;
    const wait = Math.max(pending.length, count("waiting_user"));
    const alerts = wait + count("verify_failed", "merge_conflict");
    const running = count("running");
    cntRun.textContent = String(running);
    cntWait.textContent = String(wait);
    cntRev.textContent = String(count("pending_review"));
    barEl.dataset.mood = dotEl.dataset.mood = alerts ? "error" : running ? "working" : "calm";
    dotBadge.textContent = String(alerts);
    dotBadge.classList.toggle("show", alerts > 0);
  }

  async function refreshSummary() {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const id = savedProject("localStorage");
    if (shown !== id) {
      shown = id;
      currentTasks = [];
      taskById.clear();
      recentInteractions.clear();
      hideProgress();
      hideOverview();
      display(id ? "同步中…" : "未选择工程");
    }
    if (!id) return;
    async function read(url) {
      const response = await fetch(url, { signal });
      if (!response.ok) throw Error();
      return response.json();
    }
    try {
      const [{ projects }, { pending }, { tasks }] = await Promise.all([
        read("/api/projects"), read("/api/interactions"), read("/api/projects/" + encodeURIComponent(id) + "/tasks"),
      ]);
      if (signal.aborted || id !== savedProject("localStorage")) return;
      const project = projects.find(p => p.id === id);
      if (!project || project.available === false) {
        currentTasks = [];
        hideOverview();
        hideProgress();
        return display("工程已失效");
      }
      currentTasks = Array.isArray(tasks) ? tasks : [];
      // A snapshot can already contain the next transition before its SSE frame arrives.
      for (const task of currentTasks) {
        if (!taskById.has(task.id)) taskById.set(task.id, task);
      }
      if (!overviewEl.hidden) renderOverview();
      display(project.name, currentTasks, pending.filter(item => item.projectId === id));
    } catch {
      if (!signal.aborted) display("工程不可用");
    }
  }

  window.addEventListener("storage", e => {
    if (!e.key || e.key === activeKey) {
      refreshSummary();
    }
  });
  window.addEventListener("pageshow", refreshSummary);

  document.getElementById("fb-open-console").addEventListener("click", () => openConsole());
  waitEl.addEventListener("click", () => openConsole("inbox"));
  runEl.addEventListener("click", () => openConsole("tasks"));
  revEl.addEventListener("click", () => openConsole("tasks"));
  document.getElementById("fb-to-dot").addEventListener("click", () => setMode("dot"));
  dotEl.addEventListener("click", () => {
    if (dotEl.dataset.justDragged) return;
    setMode("bar");
  });
  dotEl.addEventListener("dblclick", () => openConsole());
  wireOverviewTrigger(barEl);
  wireOverviewTrigger(dotEl);

  document.getElementById("fb-progress-open").addEventListener("click", () => {
    const notice = currentNotice;
    hideProgress();
    if (notice) openConsole(notice.focus);
  });
  document.getElementById("fb-progress-close").addEventListener("click", hideProgress);
  popupEl.addEventListener("mouseenter", () => clearTimeout(popupTimer));
  popupEl.addEventListener("mouseleave", () => scheduleProgressHide(1200));
  overviewEl.addEventListener("mouseenter", () => {
    clearTimeout(overviewHideTimer);
    clearTimeout(overviewHoverTimer);
  });
  overviewEl.addEventListener("mouseleave", scheduleOverviewHide);
  document.getElementById("fb-overview-open").addEventListener("click", () => {
    hideOverview();
    openConsole("tasks");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    hideProgress();
    hideOverview();
  });

  fetch("/api/ui/layout")
    .then((r) => r.json())
    .then((d) => {
      if (d?.layout?.floatbarMode === "dot") setMode("dot", false);
    })
    .catch(() => {});

  let activeEs = null;
  const portSync = createRuntimePortSync({
    notifyHost: notifyNativeHost,
    onNotice: (message, parsed) => {
      showProgressNotice({
        key: `runtime-port:${parsed.migrationEpoch}:${parsed.activePort}`,
        title: "本地服务端口热迁移",
        message,
        tone: "info",
        focus: "tasks",
        durationMs: 3600,
      });
    },
    onBeforeSwitch: () => {
      activeEs?.close();
      activeEs = null;
    },
    onReconnectSse: () => {
      activeEs?.close();
      activeEs = null;
      connectFloatbarSse();
    },
  });

  function parseStreamPayload(event) {
    try { return JSON.parse(event.data); } catch { return null; }
  }

  function connectFloatbarSse() {
    activeEs?.close();
    const es = new EventSource("/stream");
    activeEs = es;
    es.addEventListener("ui.layout", (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data?.appearance) appearanceController?.applyRemote(data.appearance);
      } catch {}
    });
    es.addEventListener("runtime.port_migrated", (event) => {
      const payload = parseStreamPayload(event);
      if (payload) portSync.handleMigrationEvent(payload);
    });
    ["task.created", "task.dispatched", "task.updated"].forEach((eventName) => {
      es.addEventListener(eventName, (event) => {
        const payload = parseStreamPayload(event);
        const incoming = payload?.task || payload;
        const projectId = savedProject("localStorage");
        if (incoming?.projectId && incoming.projectId !== projectId) return;
        if (Array.isArray(payload?.tasks)) {
          taskById.clear();
          for (const task of payload.tasks) {
            if (task.projectId === projectId) taskById.set(task.id, task);
          }
        }
        const previousTask = incoming?.id ? taskById.get(incoming.id) : null;
        if (incoming?.id && incoming.projectId === projectId) taskById.set(incoming.id, incoming);
        const notice = buildTaskProgressNotice({ eventName, payload, projectId, previousTask });
        if (notice) showProgressNotice(notice);
        refreshSummary();
      });
    });
    es.addEventListener("interaction.created", (event) => {
      const notice = buildInteractionNotice({
        eventName: "interaction.created",
        payload: parseStreamPayload(event),
        projectId: savedProject("localStorage"),
      });
      if (notice) showProgressNotice(notice);
      refreshSummary();
    });
    es.addEventListener("hello", (event) => {
      const payload = parseStreamPayload(event);
      if (payload?.runtimeEndpoint) portSync.observeEndpoint(payload.runtimeEndpoint);
      taskById.clear();
      refreshSummary();
    });
    es.addEventListener("task.deleted", event => {
      const payload = parseStreamPayload(event);
      if (payload?.projectId !== shown) return;
      for (const id of payload.deletedIds || []) taskById.delete(id);
      refreshSummary();
    });
    ["interaction.resolved", "interaction.expired", "project.registered"].forEach((ev) => {
      es.addEventListener(ev, () => refreshSummary());
    });
    es.onerror = () => {
      portSync.notifyStreamError();
    };
  }

  connectFloatbarSse();
  const migratedNotice = consumePortMigrationNotice();
  if (migratedNotice) {
    showProgressNotice({
      key: `runtime-port-arrived:${migratedNotice.activePort || "sync"}`,
      title: "已切换本地服务端口",
      message: migratedNotice.message,
      tone: "info",
      focus: "tasks",
      durationMs: 3200,
    });
  }
  refreshSummary();
})();
