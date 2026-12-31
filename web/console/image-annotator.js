import { node, byId } from "./dom.js";

export const CIRCLED_NUMBERS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";
export const formatPinBadge = n => (n >= 1 && n <= CIRCLED_NUMBERS.length ? CIRCLED_NUMBERS[n - 1] : `(${n})`);
export const clamp01 = v => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(1, Number(n.toFixed(6)))) : 0; };
export const normalizePoint = (x, y, w, h) => [clamp01(x / Math.max(1, w)), clamp01(y / Math.max(1, h))];
export const applyZoomPan = (v, { deltaScale = 0, scale, dx = 0, dy = 0, minScale = 0.25, maxScale = 6 } = {}) => ({
  scale: Math.max(minScale, Math.min(maxScale, Number((scale ?? (v.scale + deltaScale)).toFixed(3)))),
  panX: Math.round((v.panX || 0) + dx), panY: Math.round((v.panY || 0) + dy),
});
export const rotateDimensions = (w, h, rot = 0) => {
  const r = ((Number(rot) % 360) + 360) % 360;
  return r === 90 || r === 270 ? { width: h, height: w, rotation: r } : { width: w, height: h, rotation: r };
};
export function computeCropBox(rect, w, h) {
  if (!rect) return null;
  const x = clamp01(Math.min(rect.x, rect.x + rect.w) / Math.max(1, w)), y = clamp01(Math.min(rect.y, rect.y + rect.h) / Math.max(1, h));
  const cw = clamp01(Math.abs(rect.w) / Math.max(1, w)), ch = clamp01(Math.abs(rect.h) / Math.max(1, h));
  return cw > 0.005 && ch > 0.005 ? { x, y, w: Math.min(1 - x, cw), h: Math.min(1 - y, ch) } : null;
}
export function normalizeShape(s, w, h) {
  const W = Math.max(1, w), H = Math.max(1, h);
  if (s.type === "rect" || s.type === "ellipse") return { ...s, x: clamp01(Math.min(s.x, s.x + s.w) / W), y: clamp01(Math.min(s.y, s.y + s.h) / H), w: clamp01(Math.abs(s.w) / W), h: clamp01(Math.abs(s.h) / H) };
  if (s.type === "arrow") return { ...s, x1: clamp01(s.x1 / W), y1: clamp01(s.y1 / H), x2: clamp01(s.x2 / W), y2: clamp01(s.y2 / H) };
  if (s.type === "brush") return { ...s, points: (s.points || []).map(([x, y]) => normalizePoint(x, y, W, H)) };
  if (s.type === "pin") return { ...s, badge: formatPinBadge(s.number), x: clamp01(s.x / W), y: clamp01(s.y / H), comment: String(s.comment || "") };
  return s;
}
export function buildNormalizedExportMetadata({ sourceRelPath, width, height, shapes = [], maskStrokes = [], transform = {} }) {
  const W = Math.max(1, width), H = Math.max(1, height), ns = shapes.map(s => normalizeShape(s, W, H));
  return {
    sourcePath: sourceRelPath, width: W, height: H,
    transform: { rotation: ((Number(transform.rotation) % 360) + 360) % 360, crop: transform.crop || null },
    shapes: ns, pins: ns.filter(s => s.type === "pin"),
    maskStrokes: maskStrokes.map(st => ({ radius: clamp01((st.radius || 16) / Math.max(W, H)), points: (st.points || []).map(([x, y]) => normalizePoint(x, y, W, H)) })),
  };
}
export function renderVectorShapes(ctx, shapes = []) {
  for (const s of shapes) {
    ctx.save(); ctx.strokeStyle = ctx.fillStyle = s.color || "#ef4444"; ctx.lineWidth = s.strokeWidth || 3; ctx.lineCap = ctx.lineJoin = "round";
    if (s.type === "rect") ctx.strokeRect(s.x, s.y, s.w, s.h);
    else if (s.type === "ellipse") { ctx.beginPath(); ctx.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.abs(s.w / 2), Math.abs(s.h / 2), 0, 0, Math.PI * 2); ctx.stroke(); }
    else if (s.type === "arrow") {
      ctx.beginPath(); ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2); ctx.stroke();
      const a = Math.atan2(s.y2 - s.y1, s.x2 - s.x1), l = Math.max(10, (s.strokeWidth || 3) * 4);
      ctx.beginPath(); ctx.moveTo(s.x2, s.y2); ctx.lineTo(s.x2 - l * Math.cos(a - 0.5), s.y2 - l * Math.sin(a - 0.5)); ctx.lineTo(s.x2 - l * Math.cos(a + 0.5), s.y2 - l * Math.sin(a + 0.5)); ctx.closePath(); ctx.fill();
    } else if (s.type === "brush" && s.points?.length) { ctx.beginPath(); s.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); }
    else if (s.type === "pin") { ctx.beginPath(); ctx.arc(s.x, s.y, 13, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = "#fff"; ctx.font = "bold 13px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(String(s.number), s.x, s.y + 0.5); }
    ctx.restore();
  }
}
export function renderBinaryMask(ctx, strokes = [], w, h) {
  ctx.save(); ctx.fillStyle = "#000000"; ctx.fillRect(0, 0, w, h); ctx.strokeStyle = ctx.fillStyle = "#ffffff"; ctx.lineCap = ctx.lineJoin = "round";
  for (const st of strokes) {
    if (!st.points?.length) continue;
    ctx.lineWidth = Math.max(2, (st.radius || 16) * 2); ctx.beginPath();
    if (st.points.length === 1) { ctx.arc(st.points[0][0], st.points[0][1], st.radius || 16, 0, Math.PI * 2); ctx.fill(); }
    else { st.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); }
  }
  ctx.restore();
}

export function createImageAnnotator({ api, getProjectId, setStatus, onExported }) {
  const G = byId, on = (id, ev, fn) => G(id)?.addEventListener(ev, fn);
  const cv = G("ia-canvas"), vp = G("ia-viewport"), pinBox = G("ia-pin-list"), expBox = G("ia-export-box");
  let srcRel = "", img = null, tool = "rect", rot = 0, cropBox = null, pendCrop = null, shapes = [], masks = [], hist = [], draw = null, view = { scale: 1, panX: 0, panY: 0 }, pan = null;
  const baseSz = () => rotateDimensions(img?.naturalWidth || 800, img?.naturalHeight || 600, rot);
  const dims = () => { const b = baseSz(); return cropBox ? { width: Math.max(1, Math.round(b.width * cropBox.w)), height: Math.max(1, Math.round(b.height * cropBox.h)) } : { width: b.width, height: b.height }; };
  const syncCss = () => { if (cv) cv.style.transform = `translate(${view.panX}px,${view.panY}px) scale(${view.scale})`; if (G("ia-zoom-label")) G("ia-zoom-label").textContent = `${Math.round(view.scale * 100)}%`; };
  function drawBase(ctx, w, h) {
    if (!img) return;
    const b = baseSz(), t = document.createElement("canvas"); t.width = b.width; t.height = b.height;
    const tc = t.getContext("2d"); tc.translate(b.width / 2, b.height / 2); tc.rotate((rot * Math.PI) / 180); tc.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
    if (cropBox) ctx.drawImage(t, b.width * cropBox.x, b.height * cropBox.y, b.width * cropBox.w, b.height * cropBox.h, 0, 0, w, h);
    else ctx.drawImage(t, 0, 0, w, h);
  }
  function redraw() {
    if (!cv || !img) return;
    const { width: w, height: h } = dims(); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const ctx = cv.getContext("2d"); ctx.clearRect(0, 0, w, h); drawBase(ctx, w, h);
    const ms = [...masks, ...(draw?.type === "mask" ? [draw] : [])];
    if (ms.length) { ctx.save(); ctx.strokeStyle = "rgba(236,72,153,.55)"; ctx.lineCap = ctx.lineJoin = "round"; for (const st of ms) { if (!st.points?.length) continue; ctx.lineWidth = Math.max(4, (st.radius || 16) * 2); ctx.beginPath(); st.points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); } ctx.restore(); }
    renderVectorShapes(ctx, [...shapes, ...(draw && draw.type !== "mask" && draw.type !== "crop" ? [draw] : [])]);
    const cr = draw?.type === "crop" ? draw : pendCrop;
    if (cr) { ctx.save(); ctx.strokeStyle = "#38bdf8"; ctx.lineWidth = 2; ctx.setLineDash([6, 4]); ctx.strokeRect(cr.x, cr.y, cr.w, cr.h); ctx.restore(); }
    syncCss();
  }
  function renderPins() {
    if (!pinBox) return;
    pinBox.textContent = ""; const ps = shapes.filter(s => s.type === "pin");
    if (!ps.length) return void pinBox.appendChild(node("div", "", "选择「图钉①②③」在画布点击添加意见"));
    for (const p of ps) {
      const r = node("div", "ia-pin-row"), hd = node("div", "ia-pin-head"), del = node("button", "btn btn-xs", "删除");
      del.addEventListener("click", () => { shapes = shapes.filter(s => s.id !== p.id); renderPins(); redraw(); });
      hd.append(node("span", "", `${formatPinBadge(p.number)} #${p.number}`), del);
      const i = node("input", "ia-pin-input"); i.type = "text"; i.value = p.comment || ""; i.placeholder = "输入修改意见…";
      i.addEventListener("input", () => { p.comment = i.value; });
      r.append(hd, i); pinBox.appendChild(r);
    }
  }
  const setTool = t => { tool = t; for (const k of ["pan", "rect", "ellipse", "arrow", "brush", "pin", "crop", "mask"]) G(`ia-tool-${k}`)?.classList.toggle("active", k === t); if (vp) vp.style.cursor = t === "pan" ? "grab" : "crosshair"; };
  const pt = e => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * (cv.width / Math.max(1, r.width)), (e.clientY - r.top) * (cv.height / Math.max(1, r.height))]; };
  function open(rel, rawUrl) {
    srcRel = rel; rot = 0; cropBox = pendCrop = null; shapes = []; masks = []; hist = []; view = { scale: 1, panX: 0, panY: 0 };
    if (expBox) expBox.textContent = `原图留底：${rel}`;
    renderPins(); setTool("rect"); img = new Image(); img.crossOrigin = "anonymous"; img.onload = redraw; img.src = rawUrl;
  }
  async function exportArtifacts() {
    const pid = getProjectId(); if (!pid || !srcRel || !img) return null;
    const { width: w, height: h } = dims(), c1 = document.createElement("canvas"); c1.width = w; c1.height = h;
    const x1 = c1.getContext("2d"); drawBase(x1, w, h); renderVectorShapes(x1, shapes);
    const annotatedDataUrl = c1.toDataURL("image/png");
    let maskDataUrl = "";
    if (masks.length) { const c2 = document.createElement("canvas"); c2.width = w; c2.height = h; renderBinaryMask(c2.getContext("2d"), masks, w, h); maskDataUrl = c2.toDataURL("image/png"); }
    const meta = buildNormalizedExportMetadata({ sourceRelPath: srcRel, width: w, height: h, shapes, maskStrokes: masks, transform: { rotation: rot, crop: cropBox } });
    const res = await api("POST", `/api/projects/${encodeURIComponent(pid)}/image/artifacts`, { ...meta, annotatedDataUrl, ...(maskDataUrl ? { maskDataUrl } : {}) });
    const a = res.artifacts || {};
    if (expBox) expBox.textContent = `已导出（原图未改动）：${[a.annotatedPath, a.maskPath, a.metadataPath].filter(Boolean).join(" · ")}`;
    setStatus(`已导出图片产物：${a.annotatedPath || a.metadataPath}`); onExported?.(res); return res;
  }
  on("ia-toolbar", "click", e => { const t = e.target?.dataset?.iaTool; if (t) setTool(t); });
  on("ia-rotate", "click", () => { rot = (rot + 90) % 360; cropBox = pendCrop = null; redraw(); });
  on("ia-crop-apply", "click", () => { if (!pendCrop || !cv) return; const c = computeCropBox(pendCrop, cv.width, cv.height); if (c) { cropBox = c; pendCrop = null; shapes = []; masks = []; renderPins(); redraw(); } });
  on("ia-zoom-in", "click", () => { view = applyZoomPan(view, { deltaScale: 0.25 }); syncCss(); });
  on("ia-zoom-out", "click", () => { view = applyZoomPan(view, { deltaScale: -0.25 }); syncCss(); });
  on("ia-zoom-reset", "click", () => { view = { scale: 1, panX: 0, panY: 0 }; syncCss(); });
  on("ia-undo", "click", () => { const l = hist.pop(); if (l === "mask") masks.pop(); else if (l === "shape") shapes.pop(); renderPins(); redraw(); });
  on("ia-clear", "click", () => { shapes = []; masks = []; hist = []; cropBox = pendCrop = null; rot = 0; renderPins(); redraw(); });
  on("ia-export", "click", () => exportArtifacts().catch(e => setStatus(`导出失败：${e.message}`)));
  vp?.addEventListener("wheel", e => { e.preventDefault(); view = applyZoomPan(view, { deltaScale: e.deltaY < 0 ? 0.15 : -0.15 }); syncCss(); });
  vp?.addEventListener("pointerdown", e => {
    if (!cv || !img) return;
    if (tool === "pan") { pan = { x: e.clientX, y: e.clientY }; return; }
    const [x, y] = pt(e), color = G("ia-color")?.value || "#ef4444", sw = Number(G("ia-size")?.value) || 4;
    if (tool === "pin") { const n = shapes.filter(s => s.type === "pin").length + 1; shapes.push({ id: `pin_${Date.now()}_${n}`, type: "pin", number: n, x, y, color, comment: "" }); hist.push("shape"); renderPins(); redraw(); return; }
    if (tool === "mask") draw = { type: "mask", radius: Math.max(6, sw * 2), points: [[x, y]] };
    else if (tool === "brush") draw = { id: `br_${Date.now()}`, type: "brush", color, strokeWidth: sw, points: [[x, y]] };
    else if (tool === "arrow") draw = { id: `ar_${Date.now()}`, type: "arrow", color, strokeWidth: sw, x1: x, y1: y, x2: x, y2: y };
    else draw = { id: `sh_${Date.now()}`, type: tool, color, strokeWidth: sw, x, y, w: 0, h: 0 };
    redraw();
  });
  vp?.addEventListener("pointermove", e => {
    if (pan) { view = applyZoomPan(view, { dx: e.clientX - pan.x, dy: e.clientY - pan.y }); pan = { x: e.clientX, y: e.clientY }; syncCss(); return; }
    if (!draw || !cv) return;
    const [x, y] = pt(e);
    if (draw.type === "mask" || draw.type === "brush") draw.points.push([x, y]);
    else if (draw.type === "arrow") { draw.x2 = x; draw.y2 = y; }
    else { draw.w = x - draw.x; draw.h = y - draw.y; }
    redraw();
  });
  vp?.addEventListener("pointerup", () => {
    pan = null; if (!draw) return;
    if (draw.type === "crop") pendCrop = draw; else if (draw.type === "mask") { masks.push(draw); hist.push("mask"); } else { shapes.push(draw); hist.push("shape"); }
    draw = null; redraw();
  });
  const setSideCollapsed = collapsed => {
    G("ia-side")?.classList.toggle("is-collapsed", collapsed);
    G("ia-toggle-side")?.setAttribute("aria-pressed", String(!collapsed));
  };
  function reset() {
    srcRel = ""; img = null; rot = 0; cropBox = pendCrop = null; shapes = []; masks = []; hist = []; draw = null; pan = null;
    view = { scale: 1, panX: 0, panY: 0 };
    if (cv) { cv.width = 0; cv.height = 0; cv.style.transform = ""; }
    if (G("ia-zoom-label")) G("ia-zoom-label").textContent = "100%";
    if (pinBox) pinBox.textContent = "";
    if (expBox) expBox.textContent = "点击「导出合成图 + Mask + JSON」将在不覆盖原图的前提下生成产物。";
  }
  on("ia-toggle-side", "click", () => setSideCollapsed(!G("ia-side")?.classList.contains("is-collapsed")));
  on("ia-side-close", "click", () => setSideCollapsed(true));
  return { open, reset, setTool, exportArtifacts, getState: () => ({ srcRel, tool, rot, cropBox, shapes, masks, view }) };
}
