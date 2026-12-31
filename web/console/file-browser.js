import { node, byId } from "./dom.js";

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|ico|avif)$/i;

export function classifyFileKind(file) {
  if (!file) return "text";
  const k = String(file.kind || "").toLowerCase();
  if (k === "image" || String(file.mime || "").startsWith("image/") || IMAGE_EXT_RE.test(String(file.ext || file.name || file.relPath || ""))) return "image";
  if (k === "binary") return "binary";
  return "text";
}

export function createFileBrowser({ state, api, setStatus, applyPanels, focusChatInput, formatBytes }) {
  const G = byId, E = encodeURIComponent, C = (id, fn) => G(id)?.addEventListener("click", fn), H = (id, on) => G(id)?.classList.toggle("hidden", on);
  let hl, edM, ed, imgAnnotator, cur = null, fileKind = "text", htmlM = 0, wrap = 0, imgAnnotMode = false, mode = "preview", lastP = "", sel = null;
  const cnts = new Map(), m = G("file-preview-modal"), dlg = G("file-preview-dialog"), bdy = G("fp-body"), th = G("fp-toggle-html"), tw = G("fp-toggle-wrap"), tia = G("fp-toggle-img-annot");
  const hoMember = G("fp-handoff-member"), hoNote = G("fp-handoff-note");
  const getEd = async () => ed || (edM = await import("./file-editor.js"), ed = edM.createFileEditor({
    api, getProjectId: () => state.currentProjectId, setStatus,
    onSaved: f => { if (cur) { cur = { ...cur, ...f, content: G("fe-textarea")?.value ?? cur.content }; if (G("fp-path")) G("fp-path").textContent = f.relPath; } },
    onAnnotationsChanged: () => refreshAnnotationBadges(true),
  }));
  function syncHandoffMembers() {
    if (!hoMember) return;
    const prev = hoMember.value || "";
    hoMember.textContent = "";
    const def = node("option", "", "选择 @AI 成员"); def.value = ""; hoMember.appendChild(def);
    for (const mb of state.members || []) {
      const opt = node("option", "", `@${mb.name}`); opt.value = mb.id || mb.name; hoMember.appendChild(opt);
    }
    if (prev) hoMember.value = prev;
    else if ((state.members || []).length === 1) hoMember.value = state.members[0].id || state.members[0].name;
  }
  async function runHandoff(action) {
    if (!state.currentProjectId || !cur?.relPath) return;
    const member = hoMember?.value || "";
    if (action === "send_ai" && !member) return setStatus("请先在底部快捷条选择目标 @AI 成员。");
    try {
      setStatus(action === "send_ai" ? "正在打包多模态交接包并发送给外部 AI…" : action === "create_task" ? "正在孵化图文任务…" : "正在构建多模态交接包…");
      const res = await api("POST", `/api/projects/${E(state.currentProjectId)}/handoff`, {
        action,
        sourcePath: cur.relPath,
        instruction: hoNote?.value?.trim() || "",
        ...(member ? { member } : {}),
      });
      if (action === "build") {
        try { await navigator.clipboard?.writeText?.(res.bundle?.prompt || ""); } catch {}
        setStatus(`已生成并复制多模态交接包：${res.bundle?.bundleRelPath || res.bundle?.id}`);
      } else if (action === "create_task") {
        setStatus(`已孵化图文任务「${res.task?.title || res.task?.id}」（交接包 ${res.bundle?.id}）。`);
      } else {
        setStatus(`已将多模态交接包（${res.bundle?.id}）发送给 @${res.member?.name || member}。`);
      }
      if (hoNote) hoNote.value = "";
      return res;
    } catch (err) {
      setStatus(`交接输出失败：${err.message}`);
    }
  }
  async function refreshAnnotationBadges(force = false) {
    const pid = state.currentProjectId; if (!pid || (!force && pid === lastP)) return;
    lastP = pid;
    try {
      const [r, mod] = await Promise.all([api("GET", `/api/projects/${E(pid)}/annotations?status=open`), edM || import("./file-editor.js")]);
      edM = mod; cnts.clear(); for (const [k, v] of mod.aggregateOpenAnnotationCounts(r.items || [])) cnts.set(k, v);
      renderFiles(true);
    } catch {}
  }
  function renderNodes(ns, box) {
    for (const n of ns) {
      if (n.type === "dir") {
        const op = state.openDirs.has(n.path), b = node("button", "ft-dir", `${op ? "▾" : "▸"} ${n.name}/`), k = node("div", op ? "ft-kids" : "ft-kids closed");
        b.addEventListener("click", () => { op ? state.openDirs.delete(n.path) : state.openDirs.add(n.path); renderFiles(true); });
        renderNodes(n.children || [], k); box.append(b, k);
      } else {
        const r = node("div", "ft-file"), oc = n.openAnnotationCount ?? cnts.get(n.path) ?? 0;
        r.title = n.path; r.addEventListener("click", () => openFilePreview(n.path));
        r.append(node("span", "ft-file-name", `📄 ${n.name}`));
        if (oc > 0) { const bd = node("span", "ft-ann-badge", String(oc)); bd.title = `${oc} 条未处理批注`; r.append(bd); }
        const ref = node("button", "btn btn-xs", n.outOfScope ? "越界" : n.inScope ? "范围·引用" : "引用");
        ref.addEventListener("click", e => { e.stopPropagation(); if (state.minimized.composer) { state.minimized.composer = false; applyPanels(); } const i = G("cmd-input"); i.value = `${i.value.trim()} #${n.path} `.trimStart(); focusChatInput(); });
        r.append(ref); box.appendChild(r);
      }
    }
  }
  function setHtmlLabel(label) {
    const sp = G("fp-html-label");
    if (sp) sp.textContent = label;
    else if (th) th.textContent = label;
  }
  function setWrapLabel(label) {
    const sp = G("fp-wrap-label");
    if (sp) sp.textContent = label;
    else if (tw) tw.textContent = label;
  }
  function syncHtmlBtn() {
    if (!th) return;
    const show = Boolean(cur && cur.kind === "html" && mode === "preview");
    th.classList.toggle("hidden", !show);
    th.style.display = show ? "" : "none";
  }
  function setMode(md) {
    if (fileKind === "binary") md = "preview";
    if (fileKind === "image" && md === "edit") md = "annotate";
    mode = md;
    imgAnnotMode = fileKind === "image" && md === "annotate";
    if (dlg) {
      dlg.setAttribute?.("data-file-kind", fileKind);
      dlg.setAttribute?.("data-view-mode", md);
    }
    if (tia) tia.textContent = imgAnnotMode ? "返回原图预览" : "标注 / 修图";
    for (const [k, id] of [["preview", "fp-tab-preview"], ["edit", "fp-tab-edit"], ["annotate", "fp-tab-annotate"]]) {
      const b = G(id);
      b?.classList.toggle("active", k === md);
      b?.setAttribute?.("aria-selected", String(k === md));
    }
    const showBody = (fileKind === "text" && (md === "preview" || md === "annotate")) || (fileKind === "image" && md === "preview") || fileKind === "binary";
    H("fp-body", !showBody);
    H("fe-pane", !(fileKind === "text" && md === "edit"));
    H("fe-ann-pane", !(fileKind === "text" && md === "annotate"));
    H("ia-pane", !(fileKind === "image" && md === "annotate"));
    H("fp-sel-bar", 1);
    syncHtmlBtn();
  }
  function renderBody() {
    bdy.textContent = ""; bdy.classList.toggle("wrap", !!wrap); if (!cur) return;
    if (fileKind === "image") {
      const s = node("div", "file-img-stage"), i = node("img");
      i.src = cur.rawUrl; i.alt = cur.name;
      i.addEventListener("load", () => {
        if (!cur || !i.naturalWidth || !i.naturalHeight) return;
        const extLabel = String(cur.ext || "").replace(/^\./, "").toUpperCase();
        const ps = [`${i.naturalWidth}×${i.naturalHeight}`, formatBytes(cur.size)];
        if (extLabel) ps.push(extLabel);
        if (G("fp-meta")) G("fp-meta").textContent = ps.join(" · ");
      });
      s.appendChild(i); return void bdy.appendChild(s);
    }
    if (cur.kind === "html" && htmlM && mode === "preview") {
      const f = node("iframe", "file-html-frame");
      f.setAttribute("sandbox", "allow-scripts");
      f.src = cur.rawUrl;
      return void bdy.appendChild(f);
    }
    if (fileKind === "binary") {
      const c = node("div", "file-bin-card");
      c.append(node("strong", "", `二进制：${cur.name}`), node("div", "", `${formatBytes(cur.size)} · ${cur.ext || "未知"}`));
      return void bdy.appendChild(c);
    }
    const l = hl.detectCodeLang(cur.ext, cur.name), tb = node("tbody"), t = node("table", "code-table"), fr = document.createDocumentFragment(), ctx = { inBlockComment: false, inHtmlComment: false, embedMode: null };
    String(cur.content || "").split(/\r?\n/).forEach((ln, i) => {
      const tr = node("tr"), c = node("td", "code-line");
      if (!ln) c.textContent = " ";
      else for (const tk of hl.tokenizeLineByLang(ln, l.id, ctx)) c.appendChild(tk.cls ? node("span", tk.cls, tk.text) : document.createTextNode(tk.text));
      tr.append(node("td", "code-ln", String(i + 1)), c); fr.appendChild(tr);
    });
    tb.appendChild(fr); t.appendChild(tb); bdy.appendChild(t);
  }
  async function openImageAnnotator() {
    if (!cur || fileKind !== "image") return;
    setMode("annotate");
    if (!imgAnnotator) imgAnnotator = (await import("./image-annotator.js")).createImageAnnotator({ api, getProjectId: () => state.currentProjectId, setStatus });
    imgAnnotator.open(cur.relPath, cur.rawUrl);
  }
  async function openFilePreview(rel) {
    if (!state.currentProjectId || !rel) return;
    try {
      const [res, syn] = await Promise.all([api("GET", `/api/projects/${E(state.currentProjectId)}/file?path=${E(rel)}`), import("./syntax-highlight.js")]);
      hl = syn; cur = res.file; fileKind = classifyFileKind(cur); htmlM = 0; sel = null;
      // Clean transient state from previous file
      ed?.reset();
      imgAnnotator?.reset?.();
      H("fe-find-bar", 1);
      H("fe-conflict", 1);
      H("fp-sel-bar", 1);
      const isImg = fileKind === "image", isBin = fileKind === "binary", isTxt = fileKind === "text";
      if (G("fp-title")) G("fp-title").textContent = `${isImg ? "🖼" : isBin ? "📦" : cur.kind === "html" ? "🌐" : "📄"} ${cur.name}`;
      if (G("fp-path")) G("fp-path").textContent = G("fp-path").title = cur.relPath;
      const ps = [];
      if (isTxt) { const l = hl.detectCodeLang(cur.ext, cur.name); if (l.id !== "plain") ps.push(l.label); }
      ps.push(formatBytes(cur.size));
      if (typeof cur.lineCount === "number") ps.push(`${cur.lineCount} 行`);
      if (cur.truncated) ps.push("前 512KB");
      if (isImg && cur.ext) ps.push(String(cur.ext).replace(/^\./, "").toUpperCase());
      if (G("fp-meta")) G("fp-meta").textContent = ps.join(" · ");
      const annLabel = G("fp-tab-annotate-label");
      if (annLabel) annLabel.textContent = isImg ? "编辑标注" : "批注";
      if (hoNote) hoNote.placeholder = isImg ? "补充交接要求（自动打包原图/标注图/Mask/图钉意见）…" : "补充交接要求（自动打包原文/Diff/批注）…";
      setHtmlLabel("渲染预览");
      if (tia) { tia.style.display = "none"; tia.textContent = "标注 / 修图"; }
      syncHandoffMembers();
      setMode("preview");
      renderBody();
      m.classList.add("open");
      setStatus(`正在浏览：${cur.relPath}`);
    } catch (e) { if (e.name !== "AbortError") setStatus(`打开失败：${e.message}`); }
  }
  bdy?.addEventListener("mouseup", () => {
    if (fileKind !== "text" || (cur?.kind === "html" && htmlM)) return void H("fp-sel-bar", 1);
    const sObj = globalThis.window?.getSelection?.(), t = sObj?.toString?.().trim();
    if (!t || !cur) return void H("fp-sel-bar", 1);
    const lnOf = nd => { const el = nd?.nodeType === 1 ? nd : nd?.parentElement; return Number(el?.closest?.("tr")?.querySelector?.(".code-ln")?.textContent) || 1; };
    const a = lnOf(sObj.anchorNode), b = lnOf(sObj.focusNode);
    sel = { lineStart: Math.min(a, b), lineEnd: Math.max(a, b), quote: t.slice(0, 300) };
    if (G("fp-sel-info")) G("fp-sel-info").textContent = `已选 L${sel.lineStart}${sel.lineEnd > sel.lineStart ? `-L${sel.lineEnd}` : ""}「${t.slice(0, 26)}」`;
    H("fp-sel-bar", 0);
  });
  C("fp-sel-dismiss", () => H("fp-sel-bar", 1));
  C("fp-sel-add", async () => { if (!cur || fileKind !== "text") return; const e = await getEd(); setMode("annotate"); renderBody(); e.setSelection(sel); await e.loadAnnotations(cur.relPath); G("fe-ann-body")?.focus?.(); });
  C("fp-tab-preview", () => { setMode("preview"); renderBody(); });
  C("fp-tab-edit", async () => { if (!cur || fileKind !== "text") return; try { const e = await getEd(); setMode("edit"); await e.openEdit(cur.relPath); G("fe-textarea")?.classList.toggle("wrap", !!wrap); } catch (er) { setMode("preview"); setStatus(`编辑失败：${er.message}`); } });
  C("fp-tab-annotate", async () => {
    if (!cur) return;
    if (fileKind === "image") return openImageAnnotator();
    if (fileKind !== "text") return;
    const e = await getEd();
    setMode("annotate");
    if (cur.kind === "html" && htmlM) { htmlM = 0; setHtmlLabel("渲染预览"); }
    renderBody();
    await e.loadAnnotations(cur.relPath);
  });
  C("fp-toggle-img-annot", async () => {
    if (!cur || fileKind !== "image") return;
    if (mode === "annotate") { setMode("preview"); renderBody(); }
    else await openImageAnnotator();
  });
  C("fp-handoff-send", () => runHandoff("send_ai"));
  C("fp-handoff-task", () => runHandoff("create_task"));
  C("fp-handoff-copy", () => runHandoff("build"));
  C("fp-close", () => m.classList.remove("open"));
  m?.addEventListener("click", e => { if (e.target === m) m.classList.remove("open"); });
  C("fp-maximize", () => { G("fp-maximize").textContent = G("file-preview-dialog").classList.toggle("maximized") ? "⤡" : "⤢"; });
  C("fp-toggle-html", () => { if (!cur || cur.kind !== "html") return; htmlM = !htmlM; setHtmlLabel(htmlM ? "查看源码" : "渲染预览"); H("fp-sel-bar", 1); renderBody(); });
  C("fp-toggle-wrap", () => { wrap = !wrap; setWrapLabel(wrap ? "换行：开" : "换行：关"); G("fe-textarea")?.classList.toggle("wrap", !!wrap); renderBody(); });
  C("fp-copy", async () => { const t = mode === "edit" ? G("fe-textarea")?.value : cur?.content; if (t) try { await navigator.clipboard.writeText(t); setStatus(`已复制 ${cur.name}`); } catch { setStatus("复制受限"); } });
  C("fp-ref-chat", () => { if (!cur?.relPath) return; m.classList.remove("open"); if (state.minimized.composer) { state.minimized.composer = false; applyPanels(); } const i = G("cmd-input"); i.value = `${i.value.trim()} #${cur.relPath} `.trimStart(); focusChatInput(); });
  window.addEventListener("keydown", e => { if (e.key === "Escape" && m?.classList.contains("open")) m.classList.remove("open"); });
  function renderFiles(skip = false) {
    const box = G("file-tree-box"); box.textContent = "";
    if (!state.fileNodes.length) { box.textContent = state.currentProjectId ? "目录为空。" : "请先登记工程。"; return; }
    renderNodes(state.fileNodes, box);
    if (!skip && typeof document.querySelectorAll === "function") refreshAnnotationBadges();
  }
  function clearPreview() {
    cur = null; fileKind = "text"; htmlM = 0; sel = null; imgAnnotMode = false;
    H("ia-pane", 1); H("fe-pane", 1); H("fe-ann-pane", 1); H("fp-sel-bar", 1);
    ed?.reset(); imgAnnotator?.reset?.();
    bdy.replaceChildren?.();
    m.classList.remove("open");
  }
  return { clearPreview, renderFiles, openFilePreview, refreshAnnotationBadges, runHandoff, getPreviewPath: () => cur?.relPath || null };
}
