(function () {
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
    if (!notifyNativeHost({ action: "open_console", focus })) {
      window.open(focus ? `/console#${focus}` : "/console", "projectshow_console");
    }
  }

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

  async function refreshSummary() {
    try {
      const [pRes, iRes] = await Promise.all([
        fetch("/api/projects").then((r) => r.json()),
        fetch("/api/interactions").then((r) => r.json()),
      ]);
      const projects = pRes.projects || [];
      const pendingInteractions = (iRes.pending || []).length;
      let running = 0, review = 0, failed = 0, waitingTasks = 0;

      if (projects.length) {
        projEl.textContent = projects[0].name;
        const tRes = await fetch(`/api/projects/${encodeURIComponent(projects[0].id)}/tasks`).then((r) => r.json());
        const tasks = tRes.tasks || [];
        running = tasks.filter((t) => t.status === "running").length;
        review = tasks.filter((t) => t.status === "pending_review").length;
        failed = tasks.filter((t) => t.status === "verify_failed" || t.status === "merge_conflict").length;
        waitingTasks = tasks.filter((t) => t.status === "waiting_user").length;
      } else {
        projEl.textContent = "未登记";
      }

      const waitCount = Math.max(pendingInteractions, waitingTasks);
      cntRun.textContent = String(running);
      cntWait.textContent = String(waitCount);
      cntRev.textContent = String(review);

      const mood = failed > 0 ? "error" : (waitCount > 0 ? "waiting" : "calm");
      barEl.dataset.mood = mood;
      dotEl.dataset.mood = mood;

      const alertTotal = waitCount + failed;
      dotBadge.textContent = String(alertTotal);
      dotBadge.classList.toggle("show", alertTotal > 0);
    } catch {}
  }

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

  fetch("/api/ui/layout")
    .then((r) => r.json())
    .then((d) => {
      if (d?.layout?.floatbarMode === "dot") setMode("dot", false);
    })
    .catch(() => {});

  const es = new EventSource("/stream");
  es.addEventListener("ui.layout", (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data?.appearance) appearanceController?.applyRemote(data.appearance);
    } catch {}
  });
  ["hello", "interaction.created", "interaction.resolved", "interaction.expired", "task.created", "task.updated", "project.registered"].forEach((ev) => {
    es.addEventListener(ev, () => refreshSummary());
  });
  refreshSummary();
})();
