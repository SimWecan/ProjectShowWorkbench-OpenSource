import { node, byId } from "./dom.js";
const E = encodeURIComponent, G = byId;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

export function computeTextStats(t) {
  const s = String(t ?? ""), lines = s ? s.split(/\r?\n/).length : 0;
  const cjk = (s.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  const words = cjk + (s.replace(/[\u4e00-\u9fff\u3400-\u4dbf]/g, " ").match(/[A-Za-z0-9_'-]+/g) || []).length;
  return { lines, chars: s.length, words, cjk, readingMin: words ? Math.max(1, Math.ceil(words / 260)) : 0 };
}

export function renderMarkdownSafe(md) {
  const o = []; let code = 0, ls = "";
  const cl = () => { if (ls) { o.push(`</${ls}>`); ls = ""; } };
  const inl = t => esc(t).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\*([^*]+)\*/g, "<em>$1</em>").replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, l, u) => /^(https?:\/\/|#|\/)/i.test(u) ? `<a href="${u}" target="_blank" rel="noopener">${l}</a>` : l);
  for (const l of String(md ?? "").split(/\r?\n/)) {
    if (/^```/.test(l)) { cl(); o.push(code ? "</code></pre>" : "<pre><code>"); code = !code; continue; }
    if (code) { o.push(esc(l) + "\n"); continue; }
    let m;
    if ((m = l.match(/^(#{1,6})\s+(.+)$/))) { cl(); o.push(`<h${m[1].length}>${inl(m[2])}</h${m[1].length}>`); }
    else if (/^\s*[-*_]{3,}\s*$/.test(l)) { cl(); o.push("<hr>"); }
    else if ((m = l.match(/^>\s?(.*)$/))) { cl(); o.push(`<blockquote>${inl(m[1])}</blockquote>`); }
    else if ((m = l.match(/^\s*([-*+]|\d+\.)\s+(.+)$/))) { const k = /\d/.test(m[1]) ? "ol" : "ul"; if (ls !== k) { cl(); ls = k; o.push(`<${k}>`); } o.push(`<li>${inl(m[2])}</li>`); }
    else { cl(); if (l.trim()) o.push(`<p>${inl(l)}</p>`); }
  }
  cl(); return code ? o.join("") + "</code></pre>" : o.join("");
}

export function findMatches(t, q) {
  const s = String(t ?? ""), f = String(q ?? ""); if (!f) return [];
  const lo = s.toLowerCase(), ql = f.toLowerCase(), r = [];
  for (let i = 0; (i = lo.indexOf(ql, i)) !== -1; i += ql.length) r.push({ start: i, end: i + f.length });
  return r;
}

export function replaceMatches(t, q, rep, { all = false, index = 0 } = {}) {
  const s = String(t ?? ""), ms = findMatches(s, q); if (!ms.length) return { text: s, count: 0 };
  if (all) { let o = "", p = 0; for (const m of ms) { o += s.slice(p, m.start) + rep; p = m.end; } return { text: o + s.slice(p), count: ms.length }; }
  const m = ms[Math.max(0, Math.min(index, ms.length - 1))];
  return { text: s.slice(0, m.start) + rep + s.slice(m.end), count: 1 };
}

export function buildLineConflictDiff(aText, bText) {
  const a = String(aText ?? "").split(/\r?\n/), b = String(bText ?? "").split(/\r?\n/), d = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) { if (a[i] !== undefined) d.push({ kind: "eq", line: i + 1, text: a[i] }); }
    else { if (a[i] !== undefined) d.push({ kind: "local", line: i + 1, text: a[i] }); if (b[i] !== undefined) d.push({ kind: "remote", line: i + 1, text: b[i] }); }
  }
  return d;
}

export function selectionToLineRange(t, s0, e0) {
  const s = String(t ?? ""), a = Math.max(0, Math.min(s0, e0)), b = Math.max(a, Math.max(s0, e0));
  return { lineStart: s.slice(0, a).split(/\r?\n/).length, lineEnd: s.slice(0, b).split(/\r?\n/).length, charStart: a, charEnd: b, quote: s.slice(a, b).trim().slice(0, 300) };
}

export function aggregateOpenAnnotationCounts(items = []) {
  const m = new Map();
  for (const x of items || []) if (x?.status !== "resolved" && x?.relPath) m.set(x.relPath, (m.get(x.relPath) || 0) + 1);
  return m;
}

export function createFileEditor({ api, getProjectId, setStatus, onSaved, onAnnotationsChanged }) {
  const on = (id, ev, fn) => G(id)?.addEventListener(ev, fn), T = (id, v) => { const e = G(id); if (e) e.textContent = v; }, H = (id, v) => G(id)?.classList.toggle("hidden", v);
  const ta = G("fe-textarea"), gut = G("fe-gutter"), mdView = G("fe-md-preview"), findIn = G("fe-find-input");
  const u = p => `/api/projects/${E(getProjectId())}/${p}`;
  let doc = null, split = false, fi = 0, conf = null, anchor = null, anns = [];
  const updFind = () => { if (!findIn || !ta) return; const ms = findMatches(ta.value, findIn.value); T("fe-find-count", ms.length ? `${(fi % ms.length) + 1}/${ms.length}` : "0/0"); };
  const sync = () => {
    if (!ta) return;
    const st = computeTextStats(ta.value);
    if (gut) gut.textContent = Array.from({ length: Math.max(1, st.lines) }, (_, i) => i + 1).join("\n");
    T("fe-stats", `${st.lines}行·${st.words}词·${st.chars}字${st.readingMin ? `·${st.readingMin}分` : ""}`);
    T("fe-dirty", doc && ta.value !== doc.saved ? "●未保存" : "");
    if (split && mdView) mdView.innerHTML = renderMarkdownSafe(ta.value);
    updFind();
  };
  const setSplit = v => { split = !!v; G("fe-stage")?.classList.toggle("is-split", split); H("fe-md-preview", !split); T("fe-md-toggle", split ? "关闭分屏" : "分屏预览"); if (split && mdView && ta) mdView.innerHTML = renderMarkdownSafe(ta.value); };
  const hideConf = () => { conf = null; H("fe-conflict", 1); };
  const showConf = d => {
    conf = d; H("fe-conflict", 0); const cd = G("fe-conflict-diff"); if (!cd || !ta) return;
    cd.textContent = "";
    for (const r of buildLineConflictDiff(ta.value, d.currentContent || "")) cd.appendChild(node("span", `fe-diff-${r.kind}`, `${r.kind === "local" ? "-本地" : r.kind === "remote" ? "+磁盘" : " "} L${r.line}: ${r.text}`));
  };
  const applyDoc = (f, content) => { doc = { relPath: f.relPath, mtimeMs: f.mtimeMs, sha256: f.sha256, saved: content }; hideConf(); sync(); };
  async function openEdit(rel) {
    if (!getProjectId() || !rel) return false;
    const { file: f } = await api("GET", u(`file/edit?path=${E(rel)}`));
    if (ta) ta.value = f.content;
    const md = /\.(md|markdown)$/i.test(f.relPath); H("fe-md-toggle", !md); setSplit(md); applyDoc(f, f.content); return true;
  }
  async function save() {
    if (!getProjectId() || !doc || !ta) return;
    try {
      const r = await api("PUT", u("file"), { path: doc.relPath, content: ta.value, expectedMtimeMs: doc.mtimeMs, expectedSha256: doc.sha256 });
      applyDoc(r.file, ta.value); setStatus(`已保存 ${r.file.relPath}`); onSaved?.(r.file);
    } catch (e) {
      const info = e?.details || e?.data || e;
      if (e?.statusCode === 409 || e?.status === 409 || info?.code === "FILE_CONFLICT") { showConf(info); setStatus("并发冲突，请对比"); }
      else setStatus(`保存失败：${e.message}`);
    }
  }
  async function saveAs() {
    if (!getProjectId() || !doc || !ta) return;
    try { const r = await api("POST", u("file/save-as"), { path: doc.relPath, content: ta.value }); applyDoc(r.file, ta.value); setStatus(`已另存 ${r.file.relPath}`); onSaved?.(r.file); }
    catch (e) { setStatus(`另存失败：${e.message}`); }
  }
  const setSelection = sel => {
    anchor = sel || null;
    T("fe-ann-quote", sel?.quote ? `L${sel.lineStart}${sel.lineEnd > sel.lineStart ? `-L${sel.lineEnd}` : ""}：「${sel.quote.slice(0, 40)}」` : "框选正文或直接批注");
  };
  function renderAnns() {
    const box = G("fe-ann-list"), f = G("fe-ann-filter")?.value || "all";
    T("fp-ann-count", String(anns.filter(i => i.status !== "resolved").length));
    if (!box) return;
    const list = f === "all" ? anns : anns.filter(i => i.status === f); box.textContent = "";
    if (!list.length) return void box.appendChild(node("div", "fe-ann-excerpt", "暂无批注"));
    const K = { todo: "待修改", highlight: "摘录", ai_suggestion: "AI建议" };
    for (const it of list) {
      const c = node("div", `fe-ann-card${it.status === "resolved" ? " is-resolved" : ""}`), h = node("div", "fe-ann-card-head");
      h.append(node("strong", "", K[it.kind] || "批注"));
      if (it.anchor?.lineStart) h.append(node("span", "fe-ann-tag", `L${it.anchor.lineStart}${it.anchor.lineEnd > it.anchor.lineStart ? `-${it.anchor.lineEnd}` : ""}`));
      c.appendChild(h);
      if (it.quote) c.appendChild(node("div", "fe-ann-excerpt", it.quote));
      c.appendChild(node("div", "", it.body));
      if (it.tags?.length) { const tg = node("div", "fe-ann-card-tags"); it.tags.forEach(t => tg.appendChild(node("span", "fe-ann-tag", `#${t}`))); c.appendChild(tg); }
      const act = node("div", "fe-ann-card-actions"), b1 = node("button", "btn btn-xs", it.status === "resolved" ? "重开" : "已处理"), b2 = node("button", "btn btn-xs", "删除");
      b1.addEventListener("click", async () => { await api("PATCH", u(`annotations/${E(it.id)}`), { path: it.relPath, status: it.status === "resolved" ? "open" : "resolved" }); await loadAnnotations(it.relPath); await onAnnotationsChanged?.(); });
      b2.addEventListener("click", async () => { await api("DELETE", u(`annotations/${E(it.id)}?path=${E(it.relPath)}`)); await loadAnnotations(it.relPath); await onAnnotationsChanged?.(); });
      act.append(b1, b2); c.appendChild(act); box.appendChild(c);
    }
  }
  async function loadAnnotations(rel) {
    if (!getProjectId() || !rel) return;
    try { anns = (await api("GET", u(`annotations?path=${E(rel)}`))).items || []; } catch { anns = []; }
    renderAnns();
  }
  ta?.addEventListener("input", sync);
  ta?.addEventListener("scroll", () => { if (gut) gut.scrollTop = ta.scrollTop; });
  ta?.addEventListener("keydown", e => {
    const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
    if (mod && k === "s") { e.preventDefault(); save(); }
    else if (mod && k === "f") { e.preventDefault(); H("fe-find-bar", 0); findIn?.focus(); }
    else if (e.key === "Tab") { e.preventDefault(); const s = ta.selectionStart; ta.value = `${ta.value.slice(0, s)}  ${ta.value.slice(ta.selectionEnd)}`; ta.selectionStart = ta.selectionEnd = s + 2; sync(); }
  });
  on("fe-save", "click", save); on("fe-save-as", "click", saveAs); on("fe-md-toggle", "click", () => setSplit(!split));
  on("fe-find-toggle", "click", () => { const b = G("fe-find-bar"); b?.classList.toggle("hidden"); if (b && !b.classList.contains("hidden")) findIn?.focus(); });
  on("fe-find-close", "click", () => H("fe-find-bar", 1)); on("fe-find-input", "input", () => { fi = 0; updFind(); });
  on("fe-find-next", "click", () => { const ms = findMatches(ta?.value, findIn?.value); if (!ms.length || !ta) return; const m = ms[fi % ms.length]; fi = (fi + 1) % ms.length; ta.focus(); ta.setSelectionRange?.(m.start, m.end); updFind(); });
  const doRep = all => { if (!ta || !findIn?.value) return; const r = replaceMatches(ta.value, findIn.value, G("fe-replace-input")?.value || "", { all, index: fi }); if (r.count) { ta.value = r.text; sync(); if (all) setStatus(`替换 ${r.count} 处`); } };
  on("fe-replace-one", "click", () => doRep(false)); on("fe-replace-all", "click", () => doRep(true));
  on("fe-conflict-reload", "click", () => { if (!conf || !ta || !doc) return; ta.value = conf.currentContent ?? ""; applyDoc({ ...doc, mtimeMs: conf.actualMtimeMs, sha256: conf.actualSha256 }, ta.value); setStatus("已载入最新"); });
  on("fe-conflict-saveas", "click", saveAs); on("fe-ann-filter", "change", renderAnns);
  on("fe-tag-presets", "click", e => { const t = e.target?.dataset?.annTag, i = G("fe-ann-tags"); if (!t || !i) return; const s = new Set(i.value.split(/[,，]/).map(x => x.trim()).filter(Boolean)); s.add(t); i.value = [...s].join(", "); });
  on("fe-ann-capture", "click", () => {
    if (ta && ta.selectionEnd > ta.selectionStart) setSelection(selectionToLineRange(ta.value, ta.selectionStart, ta.selectionEnd));
    else { const txt = globalThis.window?.getSelection?.()?.toString?.().trim(); if (txt) setSelection({ lineStart: 1, lineEnd: 1, quote: txt.slice(0, 300) }); }
  });
  on("fe-ann-submit", "click", async () => {
    const rel = doc?.relPath || G("fp-path")?.textContent, body = G("fe-ann-body")?.value?.trim();
    if (!getProjectId() || !rel || rel === "—" || !body) return setStatus("请输入批注");
    const tags = (G("fe-ann-tags")?.value || "").split(/[,，]/).map(x => x.trim()).filter(Boolean);
    await api("POST", u("annotations"), { path: rel, body, quote: anchor?.quote || "", anchor: anchor || undefined, kind: G("fe-ann-kind")?.value || "comment", tags });
    if (G("fe-ann-body")) G("fe-ann-body").value = "";
    setSelection(null); await loadAnnotations(rel); await onAnnotationsChanged?.(); setStatus("已添加批注");
  });
  return { openEdit, save, saveAs, loadAnnotations, setSelection, reset() { doc = null; anns = []; hideConf(); setSelection(null); }, getCurrentDoc: () => doc };
}
