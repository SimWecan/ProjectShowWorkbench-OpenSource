/**
 * web/console/flow-lines.js — ProjectShow 2.0 原生 SVG 跨三栏活体贝塞尔连线引擎（零依赖）
 *
 * 视觉协议：
 * - 左→中：任务树节点（[data-task-id]）→ 中栏运行态状态卡（[data-flow-card-in]）
 * - 中→右：状态卡（[data-flow-card-out]）→ 右栏对应的成果审批卡（[data-flow-review-target]）
 * - 中栏红弧：两个不同执行工作区改动了同一文件，独立于送审和越界状态。
 * - 五种生命态：dragging（拖拽实时橡皮筋）| working（流动脉冲）| alert（越界/故障红线）| review（待验收/聚焦流线）| idle_assigned（淡虚线绑定）
 * - 滚动越界钳制：当左栏或中栏滚动使锚点滚出可视区时，自动贴边钳制，不飞出容器
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export const LOOP_PULSE_STATES = {
  MERGE_COMPLETE: "merge_complete",
  REWORK_RETURN: "rework_return",
};

/** 构造 P4.3 闭环瞬态脉冲连线描述（合入绿脉正向中→右 / 返工琥珀逆脉右→中） */
export function buildLoopPulseDescriptor({
  taskId,
  mode = LOOP_PULSE_STATES.MERGE_COMPLETE,
  centerPoint,
  rightPoint,
  reducedMotion = false,
} = {}) {
  if (!taskId || !centerPoint || !rightPoint) return null;
  const isRework = mode === LOOP_PULSE_STATES.REWORK_RETURN;
  return {
    id: `pulse:${mode}:${taskId}`,
    taskId,
    mode: isRework ? LOOP_PULSE_STATES.REWORK_RETURN : LOOP_PULSE_STATES.MERGE_COMPLETE,
    kind: isRework ? "right_to_center" : "center_to_right",
    state: isRework ? LOOP_PULSE_STATES.REWORK_RETURN : LOOP_PULSE_STATES.MERGE_COMPLETE,
    direction: isRework ? "reverse" : "forward",
    animated: !reducedMotion,
    x1: isRework ? rightPoint.x : centerPoint.x,
    y1: isRework ? rightPoint.y : centerPoint.y,
    x2: isRework ? centerPoint.x : rightPoint.x,
    y2: isRework ? centerPoint.y : rightPoint.y,
  };
}

export function computeBezierPath(x1, y1, x2, y2) {
  const dx = Math.abs(x2 - x1);
  const dy = Math.abs(y2 - y1);
  const ctrl = Math.max(40, Math.min(180, dx * 0.48 + dy * 0.06));
  const dir = x2 >= x1 ? 1 : -1;
  const cx1 = x1 + ctrl * dir;
  const cx2 = x2 - ctrl * dir;
  return `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${y1.toFixed(1)}, ${cx2.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

export function clampAnchorY(rect, containerRect, margin = 12) {
  const centerY = rect.top + rect.height / 2;
  if (!containerRect || containerRect.height <= margin * 2) {
    return { y: centerY, clamped: null };
  }
  const minY = containerRect.top + margin;
  const maxY = containerRect.bottom - margin;
  if (centerY < minY) return { y: minY, clamped: "top" };
  if (centerY > maxY) return { y: maxY, clamped: "bottom" };
  return { y: centerY, clamped: null };
}

export function classifyLinkState(task, taskTelemetry = null) {
  const health = taskTelemetry?.health || "";
  if (health === "alert" || taskTelemetry?.scopeBlocked || (taskTelemetry?.outOfScopeFiles?.length || 0) > 0) {
    return "alert";
  }
  const st = String(task?.status || "draft");
  if (["verify_failed", "merge_conflict", "failed", "disconnected"].includes(st)) {
    return "alert";
  }
  if (health === "review" || st === "pending_review") {
    return "review";
  }
  if (health === "working" || st === "running" || st === "waiting_user") {
    return "working";
  }
  if (st === "done") return "done";
  return "idle_assigned";
}

// Task and telemetry events may arrive in either order. Ignore results from a previous run.
export function currentCollisions(telemetry, tasks = []) {
  if (!telemetry?.collisions?.length) return [];
  const byId = new Map(tasks.map(t => [t.id, t]));
  const current = (id, runId) => {
    const task = byId.get(id);
    return task && task.projectId === telemetry.projectId && runId && task.activeRunId === runId &&
      task.status === telemetry.tasks?.[id]?.status;
  };
  return telemetry.collisions.filter(pair => current(pair.taskId, pair.runId) &&
    current(pair.peerTaskId, pair.peerRunId));
}

// The arc stays in the gutter, even on a narrow board. A cubic reaches 3/4 of its control offset.
export function collisionArc(start, end, viewport) {
  const a = clampAnchorY(start, viewport, 9);
  const b = clampAnchorY(end, viewport, 9);
  if (a.clamped && a.clamped === b.clamped) return null;
  const x1 = start.left + start.width / 2;
  const x2 = end.left + end.width / 2;
  const edge = Math.max(x1, x2);
  const width = Math.min(viewport.right - edge - 6, 24 + Math.abs(b.y - a.y) * 0.08, 66);
  if (width <= 0) return null;
  return { x1, y1: a.y, x2, y2: b.y, controlX: edge + width * 4 / 3,
    clampedStart: Boolean(a.clamped), clampedEnd: Boolean(b.clamped) };
}

export function buildLinkDescriptors({
  tasks = [],
  telemetryByTask = {},
  collisions = [],
  visibleCardIds = new Set(),
  reviewTargetTaskId = null,
  reviewTargetTaskIds = new Set([reviewTargetTaskId]),
} = {}) {
  const links = [];
  for (const task of tasks) {
    if (!task || !visibleCardIds.has(task.id)) continue;
    const tel = telemetryByTask[task.id] || null;
    const state = classifyLinkState(task, tel);
    links.push({
      id: `lc:${task.id}`,
      kind: "left_to_center",
      taskId: task.id,
      state,
    });
    if (task.status === "pending_review" && reviewTargetTaskIds.has(task.id)) {
      links.push({
        id: `cr:${task.id}`,
        kind: "center_to_right",
        taskId: task.id,
        state: state === "alert" ? "alert" : "review",
      });
    }
  }
  for (const { taskId, peerTaskId } of collisions) {
    if (!visibleCardIds.has(taskId) || !visibleCardIds.has(peerTaskId)) continue;
    links.push({ id: JSON.stringify([taskId, peerTaskId]), kind: "collision", state: "alert", taskId, peerTaskId });
  }
  return links;
}

function createSvgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  return el;
}

function isElementVisible(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

export function createFlowLineEngine({
  shellEl,
  svgEl,
  getTasks,
  getTelemetry,
  isActive = () => true,
} = {}) {
  let rafId = 0;
  let trackRafId = 0;
  let trackUntilMs = 0;
  let hoveredTaskId = null;
  let dragState = null; // { taskId, clientX, clientY, overBoard }
  const loopPulses = new Map(); // taskId -> { descriptor, timerId }
  let resizeObserver = null;
  const scrollTargets = [];

  function prefersReducedMotion() {
    return typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  function scheduleRender() {
    if (rafId) return;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        render();
      });
    } else {
      render();
    }
  }

  /** P3.6: 卡片收拢/展开过渡动画期间逐帧重绘 SVG 连线，确保跨栏贝塞尔曲线紧贴锚点不跳变 */
  function trackTransition(durationMs = 280) {
    if (prefersReducedMotion() || typeof requestAnimationFrame !== "function") {
      scheduleRender();
      return;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    trackUntilMs = Math.max(trackUntilMs, now + Math.max(60, Number(durationMs) || 280));
    if (trackRafId) return;
    const step = () => {
      trackRafId = 0;
      render();
      const cur = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (cur < trackUntilMs) {
        trackRafId = requestAnimationFrame(step);
      }
    };
    trackRafId = requestAnimationFrame(step);
  }

  function clearSvg() {
    if (!svgEl) return;
    while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild);
  }

  function render() {
    if (!shellEl || !svgEl) return;
    if (!isActive()) {
      clearSvg();
      return;
    }
    const shellRect = shellEl.getBoundingClientRect();
    if (shellRect.width <= 0 || shellRect.height <= 0) {
      clearSvg();
      return;
    }

    svgEl.setAttribute("viewBox", `0 0 ${Math.round(shellRect.width)} ${Math.round(shellRect.height)}`);
    svgEl.setAttribute("width", String(Math.round(shellRect.width)));
    svgEl.setAttribute("height", String(Math.round(shellRect.height)));
    clearSvg();

    const tasks = getTasks?.() || [];
    const telemetry = getTelemetry?.() || null;
    const telemetryByTask = telemetry?.tasks || {};

    const leftScrollEl = shellEl.querySelector("#task-tree-box") || shellEl.querySelector("#pane-left-tasks") || shellEl.querySelector("#panel-sidebar");
    const centerScrollEl = shellEl.querySelector("#worker-board-viewport");
    const rightScrollEl = shellEl.querySelector("#pane-right-inbox") || shellEl.querySelector("#panel-inspector");

    const leftContainerRect = leftScrollEl?.getBoundingClientRect() || null;
    const centerContainerRect = centerScrollEl?.getBoundingClientRect() || null;
    const rightContainerRect = rightScrollEl?.getBoundingClientRect() || null;

    // 收集当前中栏已渲染的状态卡入/出锚点
    const cardInMap = new Map();
    const cardOutMap = new Map();
    const visibleCardIds = new Set();
    for (const el of shellEl.querySelectorAll("[data-flow-card-in]")) {
      const id = el.dataset.flowCardIn;
      if (id && isElementVisible(el)) {
        cardInMap.set(id, el);
        visibleCardIds.add(id);
      }
    }
    for (const el of shellEl.querySelectorAll("[data-flow-card-out]")) {
      const id = el.dataset.flowCardOut;
      if (id && isElementVisible(el)) cardOutMap.set(id, el);
    }

    const collisionAnchors = new Map();
    for (const el of shellEl.querySelectorAll("[data-flow-collision]")) {
      if (isElementVisible(el)) collisionAnchors.set(el.dataset.flowCollision, el.getBoundingClientRect());
    }
    const reviewTargets = new Map();
    for (const el of shellEl.querySelectorAll("[data-flow-review-target]")) {
      if (isElementVisible(el)) reviewTargets.set(el.dataset.flowReviewTarget, el);
    }

    const descriptors = buildLinkDescriptors({
      tasks,
      telemetryByTask,
      collisions: currentCollisions(telemetry, tasks),
      visibleCardIds,
      reviewTargetTaskIds: reviewTargets,
    });

    const frag = document.createDocumentFragment();
    const hasFocus = Boolean(hoveredTaskId && visibleCardIds.has(hoveredTaskId));

    for (const link of descriptors) {
      const focused = hasFocus && (hoveredTaskId === link.taskId || hoveredTaskId === link.peerTaskId);
      const dimmed = hasFocus && !focused;

      if (link.kind === "collision") {
        const start = collisionAnchors.get(link.taskId);
        const end = collisionAnchors.get(link.peerTaskId);
        if (!start || !end || !centerContainerRect) continue;
        const arc = collisionArc(start, end, centerContainerRect);
        if (!arc) continue;
        drawCurveGroup(frag, {
          ...link, ...arc, focused, dimmed,
          x1: arc.x1 - shellRect.left, x2: arc.x2 - shellRect.left,
          y1: arc.y1 - shellRect.top, y2: arc.y2 - shellRect.top,
          controlX: arc.controlX - shellRect.left,
        });
      } else if (link.kind === "left_to_center") {
        const taskRow = shellEl.querySelector(`.task-row[data-task-id="${CSS.escape(link.taskId)}"]`);
        const cardIn = cardInMap.get(link.taskId);
        if (!isElementVisible(taskRow) || !cardIn) continue;

        const handleEl = taskRow.querySelector(".task-flow-handle");
        const srcRect = isElementVisible(handleEl) ? handleEl.getBoundingClientRect() : taskRow.getBoundingClientRect();
        const dstRect = cardIn.getBoundingClientRect();

        const srcY = clampAnchorY(srcRect, leftContainerRect, 14);
        const dstY = clampAnchorY(dstRect, centerContainerRect, 14);

        const x1 = srcRect.right - shellRect.left;
        const y1 = srcY.y - shellRect.top;
        const x2 = dstRect.left + dstRect.width / 2 - shellRect.left;
        const y2 = dstY.y - shellRect.top;

        drawCurveGroup(frag, {
          x1,
          y1,
          x2,
          y2,
          state: link.state,
          kind: link.kind,
          taskId: link.taskId,
          focused,
          dimmed,
          clampedStart: Boolean(srcY.clamped),
          clampedEnd: Boolean(dstY.clamped),
        });
      } else if (link.kind === "center_to_right") {
        const reviewTargetEl = reviewTargets.get(link.taskId);
        const cardOut = cardOutMap.get(link.taskId);
        if (!cardOut || !isElementVisible(reviewTargetEl)) continue;

        const reviewAnchor = reviewTargetEl.querySelector(".review-flow-anchor") || reviewTargetEl;
        const srcRect = cardOut.getBoundingClientRect();
        const dstRect = reviewAnchor.getBoundingClientRect();

        const srcY = clampAnchorY(srcRect, centerContainerRect, 14);
        const dstY = clampAnchorY(dstRect, rightContainerRect, 18);

        const x1 = srcRect.left + srcRect.width / 2 - shellRect.left;
        const y1 = srcY.y - shellRect.top;
        const x2 = (reviewAnchor === reviewTargetEl ? dstRect.left : dstRect.left + dstRect.width / 2) - shellRect.left;
        const y2 = dstY.y - shellRect.top;

        drawCurveGroup(frag, {
          x1,
          y1,
          x2,
          y2,
          state: link.state,
          kind: link.kind,
          taskId: link.taskId,
          focused,
          dimmed,
          clampedStart: Boolean(srcY.clamped),
          clampedEnd: Boolean(dstY.clamped),
        });
      }
    }

    // 拖拽派工实时橡皮筋连线（dragging 态）
    if (dragState && dragState.taskId) {
      const taskRow = shellEl.querySelector(`.task-row[data-task-id="${CSS.escape(dragState.taskId)}"]`);
      if (isElementVisible(taskRow)) {
        const handleEl = taskRow.querySelector(".task-flow-handle");
        const srcRect = isElementVisible(handleEl) ? handleEl.getBoundingClientRect() : taskRow.getBoundingClientRect();
        const srcY = clampAnchorY(srcRect, leftContainerRect, 14);
        const x1 = srcRect.right - shellRect.left;
        const y1 = srcY.y - shellRect.top;
        const x2 = dragState.clientX - shellRect.left;
        const y2 = dragState.clientY - shellRect.top;

        drawCurveGroup(frag, {
          x1,
          y1,
          x2,
          y2,
          state: dragState.overBoard ? "dragging_ready" : "dragging",
          kind: "drag",
          taskId: dragState.taskId,
          focused: true,
          dimmed: false,
          clampedStart: Boolean(srcY.clamped),
          clampedEnd: false,
        });
      }
    }

    // P4.3 验收合入正向完成脉冲（中→右）与打回返工逆向脉冲（右→中）
    for (const entry of loopPulses.values()) {
      const p = entry?.descriptor;
      if (!p) continue;
      drawCurveGroup(frag, {
        x1: p.x1,
        y1: p.y1,
        x2: p.x2,
        y2: p.y2,
        state: p.state,
        kind: p.kind,
        taskId: p.taskId,
        focused: true,
        dimmed: false,
        clampedStart: false,
        clampedEnd: false,
      });
    }

    svgEl.appendChild(frag);
  }

  function drawCurveGroup(frag, {
    x1,
    y1,
    x2,
    y2,
    state,
    kind,
    taskId,
    peerTaskId,
    controlX,
    focused,
    dimmed,
    clampedStart,
    clampedEnd,
  }) {
    const d = kind === "collision"
      ? `M ${x1} ${y1} C ${controlX} ${y1}, ${controlX} ${y2}, ${x2} ${y2}`
      : computeBezierPath(x1, y1, x2, y2);
    const cls = [
      "flow-link",
      `flow-state-${state}`,
      `flow-kind-${kind}`,
      focused ? "is-focused" : "",
      dimmed ? "is-dimmed" : "",
    ].filter(Boolean).join(" ");

    const g = createSvgEl("g", { class: cls, "data-flow-task": taskId, "data-flow-peer": peerTaskId });
    // 柔和底层光晕轨
    g.appendChild(createSvgEl("path", { d, class: "flow-path-base" }));
    // 前景活体流动/状态轨
    g.appendChild(createSvgEl("path", { d, class: "flow-path-live" }));
    // 起止锚点圆点
    g.appendChild(createSvgEl("circle", {
      cx: x1.toFixed(1),
      cy: y1.toFixed(1),
      r: clampedStart ? "2.6" : "3.6",
      class: `flow-dot${clampedStart ? " is-clamped" : ""}`,
    }));
    g.appendChild(createSvgEl("circle", {
      cx: x2.toFixed(1),
      cy: y2.toFixed(1),
      r: clampedEnd ? "2.6" : "3.6",
      class: `flow-dot${clampedEnd ? " is-clamped" : ""}`,
    }));
    frag.appendChild(g);
  }

  function setHoveredTask(taskId) {
    const next = taskId || null;
    if (hoveredTaskId === next) return;
    hoveredTaskId = next;
    scheduleRender();
  }

  function startDragLine(taskId, clientX, clientY, overBoard = false) {
    dragState = { taskId, clientX, clientY, overBoard: Boolean(overBoard) };
    scheduleRender();
  }

  function moveDragLine(clientX, clientY, overBoard = false) {
    if (!dragState) return;
    dragState.clientX = clientX;
    dragState.clientY = clientY;
    dragState.overBoard = Boolean(overBoard);
    scheduleRender();
  }

  function triggerLoopPulse(taskId, mode = LOOP_PULSE_STATES.MERGE_COMPLETE, { durationMs = 950 } = {}) {
    if (!taskId || !shellEl) return null;
    const reduced = prefersReducedMotion();
    if (reduced) {
      scheduleRender();
      return null;
    }
    const shellRect = shellEl.getBoundingClientRect();
    if (shellRect.width <= 0 || shellRect.height <= 0) return null;

    const cardOut = shellEl.querySelector(`[data-flow-card-out="${CSS.escape(taskId)}"]`) ||
      shellEl.querySelector(`[data-worker-task-id="${CSS.escape(taskId)}"]`);
    const reviewEl = shellEl.querySelector(`[data-review-task-id="${CSS.escape(taskId)}"]`) ||
      shellEl.querySelector(`[data-flow-review-target="${CSS.escape(taskId)}"]`) ||
      shellEl.querySelector("#approval-heading");
    if (!isElementVisible(cardOut) || !isElementVisible(reviewEl)) return null;

    const centerScrollEl = shellEl.querySelector("#worker-board-viewport");
    const rightScrollEl = shellEl.querySelector("#pane-right-inbox") || shellEl.querySelector("#panel-inspector");
    const reviewAnchor = reviewEl.querySelector(".review-flow-anchor") || reviewEl;
    const cRect = cardOut.getBoundingClientRect();
    const rRect = reviewAnchor.getBoundingClientRect();
    const cY = clampAnchorY(cRect, centerScrollEl?.getBoundingClientRect() || null, 14);
    const rY = clampAnchorY(rRect, rightScrollEl?.getBoundingClientRect() || null, 18);

    const descriptor = buildLoopPulseDescriptor({
      taskId,
      mode,
      reducedMotion: reduced,
      centerPoint: {
        x: (cardOut.hasAttribute("data-flow-card-out") ? cRect.left + cRect.width / 2 : cRect.right) - shellRect.left,
        y: cY.y - shellRect.top,
      },
      rightPoint: {
        x: (reviewAnchor === reviewEl ? rRect.left : rRect.left + rRect.width / 2) - shellRect.left,
        y: rY.y - shellRect.top,
      },
    });
    if (!descriptor) return null;

    const prev = loopPulses.get(taskId);
    if (prev?.timerId) clearTimeout(prev.timerId);
    const ttl = Math.max(300, Number(durationMs) || 950);
    const timerId = setTimeout(() => {
      loopPulses.delete(taskId);
      scheduleRender();
    }, ttl);
    loopPulses.set(taskId, { descriptor, timerId });
    scheduleRender();
    return descriptor;
  }

  function endDragLine() {
    if (!dragState) return;
    dragState = null;
    scheduleRender();
  }

  function bindObservers() {
    if (!shellEl) return;
    const onScrollOrResize = () => scheduleRender();
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    scrollTargets.push({ el: window, ev: "resize", fn: onScrollOrResize });

    for (const sel of ["#task-tree-box", "#pane-left-tasks", "#panel-sidebar", "#worker-board-viewport", "#pane-right-inbox", "#panel-inspector", "#inbox-box"]) {
      const el = shellEl.querySelector(sel);
      if (el) {
        el.addEventListener("scroll", onScrollOrResize, { passive: true });
        scrollTargets.push({ el, ev: "scroll", fn: onScrollOrResize });
      }
    }

    const boardEl = shellEl.querySelector("#worker-board");
    if (boardEl) {
      const onTransition = () => trackTransition(280);
      const onTransitionEnd = () => scheduleRender();
      boardEl.addEventListener("transitionstart", onTransition, { passive: true });
      boardEl.addEventListener("transitionend", onTransitionEnd, { passive: true });
      scrollTargets.push({ el: boardEl, ev: "transitionstart", fn: onTransition });
      scrollTargets.push({ el: boardEl, ev: "transitionend", fn: onTransitionEnd });
    }

    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => scheduleRender());
      resizeObserver.observe(shellEl);
      for (const sel of ["#panel-sidebar", "#worker-board-viewport", "#worker-board", "#panel-inspector"]) {
        const el = shellEl.querySelector(sel);
        if (el) resizeObserver.observe(el);
      }
    }
  }

  function dispose() {
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (trackRafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(trackRafId);
      trackRafId = 0;
    }
    trackUntilMs = 0;
    for (const item of scrollTargets) {
      item.el.removeEventListener(item.ev, item.fn);
    }
    scrollTargets.length = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    for (const entry of loopPulses.values()) {
      if (entry?.timerId) clearTimeout(entry.timerId);
    }
    loopPulses.clear();
    clearSvg();
  }

  bindObservers();

  return {
    render,
    scheduleRender,
    trackTransition,
    triggerLoopPulse,
    setHoveredTask,
    startDragLine,
    moveDragLine,
    endDragLine,
    dispose,
  };
}
