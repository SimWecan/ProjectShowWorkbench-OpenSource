export function createFileBrowser({ state, api, setStatus, applyPanels, focusChatInput, formatBytes }) {
  let highlighter;
  function renderFileNodes(nodes, container) {
    nodes.forEach((n) => {
      if (n.type === "dir") {
        const open = state.openDirs.has(n.path);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ft-dir";
        btn.textContent = `${open ? "▾" : "▸"} ${n.name}/`;
        btn.addEventListener("click", () => {
          if (state.openDirs.has(n.path)) state.openDirs.delete(n.path);
          else state.openDirs.add(n.path);
          renderFiles();
        });
        const kids = document.createElement("div");
        kids.className = open ? "ft-kids" : "ft-kids closed";
        renderFileNodes(n.children || [], kids);
        container.append(btn, kids);
      } else {
        const row = document.createElement("div");
        row.className = "ft-file";
        row.title = `点击浏览 ${n.path}`;
        const nm = document.createElement("span");
        nm.className = "ft-file-name";
        nm.textContent = `📄 ${n.name}`;
        row.addEventListener("click", () => openFilePreview(n.path));

        const ref = document.createElement("button");
        ref.type = "button";
        ref.className = "btn btn-xs";
        ref.textContent = n.outOfScope ? "越界" : (n.inScope ? "范围·引用" : "引用");
        ref.addEventListener("click", (e) => {
          e.stopPropagation();
          if (state.minimized.composer) { state.minimized.composer = false; applyPanels(); }
          const inp = document.getElementById("cmd-input");
          inp.value = `${inp.value.trim()} #${n.path} `.trimStart();
          focusChatInput();
        });
        row.append(nm, ref);
        container.appendChild(row);
      }
    });
  }

  // File Preview Popup Window (点击文件树中的文件弹出安全浏览窗口)
  const fpModal = document.getElementById("file-preview-modal");
  const fpDialog = document.getElementById("file-preview-dialog");
  const fpTitle = document.getElementById("fp-title");
  const fpPath = document.getElementById("fp-path");
  const fpMeta = document.getElementById("fp-meta");
  const fpBody = document.getElementById("fp-body");
  const fpToggleHtml = document.getElementById("fp-toggle-html");
  const fpToggleWrap = document.getElementById("fp-toggle-wrap");
  let fpCurrent = null;
  let fpHtmlRenderMode = false;
  let fpWrap = false;

  function renderFilePreviewBody() {
    fpBody.textContent = "";
    fpBody.classList.toggle("wrap", fpWrap);
    if (!fpCurrent) return;

    if (fpCurrent.kind === "image") {
      const stage = document.createElement("div");
      stage.className = "file-img-stage";
      const img = document.createElement("img");
      img.src = fpCurrent.rawUrl;
      img.alt = fpCurrent.name;
      stage.appendChild(img);
      fpBody.appendChild(stage);
      return;
    }

    if (fpCurrent.kind === "html" && fpHtmlRenderMode) {
      const iframe = document.createElement("iframe");
      iframe.className = "file-html-frame";
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.src = fpCurrent.rawUrl;
      fpBody.appendChild(iframe);
      return;
    }

    if (fpCurrent.kind === "binary") {
      const card = document.createElement("div");
      card.className = "file-bin-card";
      const h = document.createElement("strong");
      h.style.color = "var(--text)";
      h.textContent = `二进制文件：${fpCurrent.name}`;
      const p1 = document.createElement("div");
      p1.textContent = `大小：${formatBytes(fpCurrent.size)} · 类型：${fpCurrent.ext || "未知"}`;
      const p2 = document.createElement("div");
      p2.style.fontSize = "12px";
      p2.textContent = "二进制文件不支持以纯文本直接渲染，你仍可点击上方「# 引用到对话」在指令中引用它。";
      card.append(h, p1, p2);
      fpBody.appendChild(card);
      return;
    }

    const lang = highlighter.detectCodeLang(fpCurrent.ext, fpCurrent.name);
    const lines = String(fpCurrent.content || "").split(/\r?\n/);
    const table = document.createElement("table");
    table.className = "code-table";
    const tbody = document.createElement("tbody");
    const frag = document.createDocumentFragment();
    const hlCtx = { inBlockComment: false, inHtmlComment: false, embedMode: null };

    lines.forEach((line, idx) => {
      const tr = document.createElement("tr");
      const tdLn = document.createElement("td");
      tdLn.className = "code-ln";
      tdLn.textContent = String(idx + 1);
      const tdCode = document.createElement("td");
      tdCode.className = "code-line";

      if (!line) {
        tdCode.textContent = " ";
      } else {
        const tokens = highlighter.tokenizeLineByLang(line, lang.id, hlCtx);
        for (const tok of tokens) {
          if (tok.cls) {
            const span = document.createElement("span");
            span.className = tok.cls;
            span.textContent = tok.text;
            tdCode.appendChild(span);
          } else {
            tdCode.appendChild(document.createTextNode(tok.text));
          }
        }
      }
      tr.append(tdLn, tdCode);
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);
    table.appendChild(tbody);
    fpBody.appendChild(table);
  }

  async function openFilePreview(relPath) {
    if (!state.currentProjectId || !relPath) return;
    try {
      setStatus(`正在打开文件：${relPath}…`);
      // 首次打开文件才加载高亮器，与文件请求并行，后续复用模块缓存。
      const [res, syntax] = await Promise.all([
        api("GET", `/api/projects/${encodeURIComponent(state.currentProjectId)}/file?path=${encodeURIComponent(relPath)}`),
        import("./syntax-highlight.js"),
      ]);
      highlighter = syntax;
      fpCurrent = res.file;
      fpHtmlRenderMode = false;
      fpTitle.textContent = fpCurrent.kind === "image" ? `🖼 ${fpCurrent.name}` : `📄 ${fpCurrent.name}`;
      fpPath.textContent = fpCurrent.relPath;
      fpPath.title = fpCurrent.relPath;
      const parts = [];
      if (fpCurrent.kind === "text" || fpCurrent.kind === "html") {
        const lang = highlighter.detectCodeLang(fpCurrent.ext, fpCurrent.name);
        if (lang.id !== "plain") parts.push(lang.label);
      }
      parts.push(formatBytes(fpCurrent.size));
      if (typeof fpCurrent.lineCount === "number") parts.push(`${fpCurrent.lineCount} 行`);
      if (fpCurrent.truncated) parts.push("仅显示前 512KB");
      fpMeta.textContent = parts.join(" · ");

      fpToggleHtml.style.display = fpCurrent.kind === "html" ? "inline-flex" : "none";
      fpToggleHtml.textContent = "渲染预览";
      fpToggleWrap.style.display = (fpCurrent.kind === "text" || fpCurrent.kind === "html") ? "inline-flex" : "none";
      document.getElementById("fp-copy").style.display = (fpCurrent.kind === "text" || fpCurrent.kind === "html") ? "inline-flex" : "none";

      renderFilePreviewBody();
      fpModal.classList.add("open");
      setStatus(`正在浏览文件：${fpCurrent.relPath}`);
    } catch (err) {
      setStatus(`打开文件失败：${err.message}`);
    }
  }

  document.getElementById("fp-close")?.addEventListener("click", () => fpModal.classList.remove("open"));
  fpModal?.addEventListener("click", (e) => {
    if (e.target === fpModal) fpModal.classList.remove("open");
  });
  document.getElementById("fp-maximize")?.addEventListener("click", () => {
    const max = fpDialog.classList.toggle("maximized");
    document.getElementById("fp-maximize").textContent = max ? "⤡" : "⤢";
  });
  fpToggleHtml?.addEventListener("click", () => {
    fpHtmlRenderMode = !fpHtmlRenderMode;
    fpToggleHtml.textContent = fpHtmlRenderMode ? "查看源码" : "渲染预览";
    renderFilePreviewBody();
  });
  fpToggleWrap?.addEventListener("click", () => {
    fpWrap = !fpWrap;
    fpToggleWrap.textContent = fpWrap ? "换行：开" : "换行：关";
    renderFilePreviewBody();
  });
  document.getElementById("fp-copy")?.addEventListener("click", async () => {
    if (!fpCurrent?.content) return;
    try {
      await navigator.clipboard.writeText(fpCurrent.content);
      setStatus(`已复制 ${fpCurrent.name} 内容到剪贴板。`);
    } catch {
      setStatus("复制受限，请直接选中正文复制。");
    }
  });
  document.getElementById("fp-ref-chat")?.addEventListener("click", () => {
    if (!fpCurrent?.relPath) return;
    fpModal.classList.remove("open");
    if (state.minimized.composer) state.minimized.composer = false;
    applyPanels();
    const inp = document.getElementById("cmd-input");
    inp.value = `${inp.value.trim()} #${fpCurrent.relPath} `.trimStart();
    focusChatInput();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && fpModal?.classList.contains("open")) {
      fpModal.classList.remove("open");
    }
  });

  function renderFiles() {
    const box = document.getElementById("file-tree-box");
    box.textContent = "";
    if (!state.fileNodes.length) {
      box.textContent = state.currentProjectId ? "目录为空。" : "请先点击顶部「＋ 登记本地工程」。";
      return;
    }
    renderFileNodes(state.fileNodes, box);
  }

  return { renderFiles, openFilePreview, getPreviewPath: () => fpCurrent?.relPath || null };
}
