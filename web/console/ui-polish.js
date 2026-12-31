const $ = id => document.getElementById(id), noop = () => {}, PTR = ["pointermove", "pointerup", "pointercancel"], INTERACTIVE = "button,select,input,option,a";
const on = (t, e, fn, o) => t.addEventListener(e, fn, o), off = (t, e, fn) => t.removeEventListener(e, fn);
const onPtr = (add, mv, up) => PTR.forEach((t, i) => (add ? on : off)(window, t, i ? up : mv));
const cl = (v, lo, hi) => Math.round(Math.min(hi, Math.max(lo, v)));
const normPlat = v => { const s = String(v || "").trim().toLowerCase(); return /^(macos|mac|darwin)$/.test(s) ? "macos" : /^(win11|win|windows)$/.test(s) ? "win11" : ""; };

export function detectNativePlatform(e = {}) {
  const g = globalThis, n = g.navigator, q = String(e.search ?? g.location?.search ?? "").match(/[?&]platform=([^&]+)/i);
  return normPlat(e.hostPlatform ?? g.__PS_PLATFORM__) || (q && normPlat(decodeURIComponent(q[1])))
    || (/win/i.test([e.userAgentDataPlatform ?? n?.userAgentData?.platform, e.platform ?? n?.platform, e.userAgent ?? n?.userAgent].join(" ")) ? "win11" : "macos");
}

export const formatPlatformShortcut = (c, p = "macos") => String(c || "").replace(/\b(mod|alt|shift)\+/gi, (_, k) => ({ mod: p === "macos" ? "⌘" : "Ctrl+", alt: p === "macos" ? "⌥" : "Alt+", shift: p === "macos" ? "⇧" : "Shift+" })[k.toLowerCase()]);

export function applyNativePlatform(root = globalThis.document?.documentElement ?? null, env = {}) {
  const p = detectNativePlatform(env);
  if (root?.dataset) root.dataset.platform = p;
  return p;
}

export const findNextTreeRowIndex = (cur, key, total) => !Number.isInteger(total) || total <= 0 ? -1
  : key === "Home" ? 0 : key === "End" ? total - 1
  : key === "ArrowDown" ? (cur < 0 ? 0 : Math.min(total - 1, cur + 1))
  : key === "ArrowUp" ? (cur <= 0 ? 0 : cur - 1) : cur;

export const shouldHandleQuickFocus = (e = {}) => Boolean(e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && String(e.key || "").toLowerCase() === "k";

export function positionAnchoredPopover(a, p, v, { gap = 8, margin = 8 } = {}) {
  const r = a.right + gap, left = r + p.width <= v.width - margin || a.left - p.width - gap < margin ? r : a.left - p.width - gap;
  const { left: x, top } = clampFloatingRect({ left, top: a.top - gap, width: p.width, height: p.height }, v, { minW: 0, minH: 0, margin });
  return { left: x, top };
}

export function clampFloatingRect({ left = 12, top = 12, width = 620, height = 560 } = {}, { width: vw = 1280, height: vh = 800 } = {}, { minW = 360, minH = 320, margin: m = 12 } = {}) {
  const w = cl(width, minW, Math.max(minW, vw - m * 2)), h = cl(height, minH, Math.max(minH, vh - m * 2));
  return { left: cl(left, m, Math.max(m, vw - w - m)), top: cl(top, m, Math.max(m, vh - h - m)), width: w, height: h };
}

export function computeFloatingRect(s, d = "", { dx = 0, dy = 0 } = {}, vp = { width: 1280, height: 800 }, lim = { minW: 420, minH: 260, margin: 12 }) {
  const { minW, minH, margin } = lim;
  let { left, top, width, height } = s, r = left + width, b = top + height;
  if (!d) { left += dx; top += dy; }
  else {
    if (d.includes("e")) width = Math.max(minW, width + dx);
    if (d.includes("s")) height = Math.max(minH, height + dy);
    if (d.includes("w")) { left = Math.min(r - minW, Math.max(margin, left + dx)); width = r - left; }
    if (d.includes("n")) { top = Math.min(b - minH, Math.max(margin, top + dy)); height = b - top; }
  }
  return clampFloatingRect({ left, top, width, height }, vp, lim);
}

export function bindFloatingWindow({ win: w, head: h = w.querySelector("header"), handles, limits: l = { minW: 360, minH: 320, margin: 12 }, isLarge = () => w.classList.contains("large"), onExpand }) {
  const apply = r => { const c = clampFloatingRect(r, { width: innerWidth, height: innerHeight }, l); w.classList.add("is-custom"); for (const k of ["left", "top", "width", "height"]) w.style[k] = c[k] + "px"; };
  const start = (e, d) => {
    if (e.button || isLarge() || (!d && e.target.closest(INTERACTIVE))) return;
    e.preventDefault();
    const { left, top, width, height } = w.getBoundingClientRect(), s = { left, top, width, height }, x = e.clientX, y = e.clientY, tgt = e.currentTarget;
    if (!d) w.classList.add("is-dragging");
    try { tgt.setPointerCapture(e.pointerId); } catch {}
    let raf = 0, last = e;
    const mv = ev => { last = ev; if (!raf) raf = requestAnimationFrame(() => { raf = 0; apply(computeFloatingRect(s, d, { dx: last.clientX - x, dy: last.clientY - y }, { width: innerWidth, height: innerHeight }, l)); }); };
    const up = () => { if (raf) cancelAnimationFrame(raf); w.classList.remove("is-dragging"); try { tgt.releasePointerCapture(e.pointerId); } catch {} onPtr(0, mv, up); };
    onPtr(1, mv, up);
  };
  if (h) { on(h, "pointerdown", e => start(e, "")); on(h, "dblclick", e => { if (!e.target.closest(INTERACTIVE)) onExpand(); }); }
  w.querySelectorAll(handles).forEach(el => on(el, "pointerdown", e => start(e, el.dataset.termResize || el.dataset.chatResize)));
  const resize = () => { if (w.classList.contains("is-custom") && !w.hidden && !isLarge()) apply(w.getBoundingClientRect()); };
  on(window, "resize", resize, { passive: true });
  return { apply, dispose: () => off(window, "resize", resize) };
}

export function bindSplitResizers(specs = [], { onPreview = noop, onCommit = noop } = {}) {
  for (const { handleId, axis, getStart, onDelta, onReset } of specs) {
    const el = $(handleId);
    if (!el) continue;
    const isX = axis === "x";
    on(el, "dblclick", () => { onReset(); onCommit(); });
    on(el, "pointerdown", e => {
      if (e.button !== 0) return;
      e.preventDefault();
      const pos0 = isX ? e.clientX : e.clientY, val0 = getStart(), cls = isX ? "resizing-col" : "resizing-row";
      el.classList.add("dragging"); document.body.classList.add(cls);
      try { el.setPointerCapture(e.pointerId); } catch {}
      let raf = 0;
      const mv = ev => { onDelta(val0, (isX ? ev.clientX : ev.clientY) - pos0); if (!raf) raf = requestAnimationFrame(() => { raf = 0; onPreview(); }); };
      const up = () => { if (raf) cancelAnimationFrame(raf); el.classList.remove("dragging"); document.body.classList.remove(cls); try { el.releasePointerCapture(e.pointerId); } catch {} onPtr(0, mv, up); onCommit(); };
      onPtr(1, mv, up);
    });
  }
}

function bindFloatingChat() {
  const win = $("classic-chat"), head = win?.querySelector(".classic-head");
  return win && head ? bindFloatingWindow({ win, head, handles: "[data-chat-resize]", onExpand: () => $("chat-expand")?.click() }).dispose : noop;
}

function bindPolicyPopover() {
  const wrap = $("policy-pop-wrap"), btn = $("btn-approval-policy-pop"), pop = $("approval-policy-popover");
  if (!wrap || !btn || !pop) return noop;
  const set = o => { pop.hidden = !o; btn.setAttribute("aria-expanded", String(o)); };
  on(btn, "click", e => { e.stopPropagation(); set(pop.hidden); });
  on(pop, "click", e => { if (e.target.closest("[data-approval-policy], #btn-open-perm-settings")) set(false); });
  const dc = e => { if (!pop.hidden && !wrap.contains(e.target)) set(false); };
  const dk = e => { if (e.key === "Escape" && !pop.hidden) { e.stopPropagation(); set(false); btn.focus(); } };
  on(document, "click", dc); on(document, "keydown", dk);
  return () => { off(document, "click", dc); off(document, "keydown", dk); };
}

export function initUiPolish({ onFocusCommandDock = noop, onResetTaskFilter = noop, resizers = [], onResizePreview = noop, onResizeCommit = noop } = {}) {
  applyNativePlatform();
  if (typeof window !== "undefined") window.__psOpenSettings = () => $("btn-open-settings")?.click();
  if (resizers.length) bindSplitResizers(resizers, { onPreview: onResizePreview, onCommit: onResizeCommit });
  const uChat = bindFloatingChat(), uPol = bindPolicyPopover(), tree = $("task-tree-box"), status = $("status-line");
  let tF = 0, tC = 0, tP = 0, obs = null;
  if (tree) on(tree, "keydown", ev => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    if (ev.key === "Escape") return onResetTaskFilter();
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
    const order = tree.taskOrder;
    const next = findNextTreeRowIndex(order?.get(ev.target.closest(".task-row")?.dataset.taskId) ?? -1, ev.key, order?.size);
    if (next >= 0) { ev.preventDefault(); tree.focusRow(next); }
  });
  const onKey = ev => {
    if (!shouldHandleQuickFocus(ev) || document.querySelector(".modal-bg.open, dialog[open]")) return;
    ev.preventDefault(); onFocusCommandDock();
    const dock = $("panel-dock"), input = $("mini-input");
    if (dock) { dock.classList.remove("is-shortcut-focus"); void dock.offsetWidth; dock.classList.add("is-shortcut-focus"); clearTimeout(tP); tP = setTimeout(() => dock.classList.remove("is-shortcut-focus"), 480); }
    if (input && !input.disabled) { input.focus(); input.select?.(); }
  };
  on(window, "keydown", onKey);
  if (status && typeof MutationObserver === "function") {
    obs = new MutationObserver(() => {
      clearTimeout(tF); clearTimeout(tC); status.classList.remove("is-fading");
      const text = (status.textContent || "").trim();
      if (!text) return;
      tF = setTimeout(() => { status.classList.add("is-fading"); tC = setTimeout(() => { if ((status.textContent || "").trim() === text) { status.textContent = ""; status.classList.remove("is-fading"); } }, 1600); }, 4600);
    });
    obs.observe(status, { childList: true, characterData: true, subtree: true });
  }
  return { dispose() { uChat(); uPol(); off(window, "keydown", onKey); obs?.disconnect(); clearTimeout(tF); clearTimeout(tC); clearTimeout(tP); } };
}
