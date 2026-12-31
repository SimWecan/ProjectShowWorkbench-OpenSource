export function createTreeImport({
  state, api, setStatus, applyPanels, createTaskCheckIcon, TASK_STATUS_LABELS,
  renderTasksAndBoard, renderTreeHtmlBinding, refreshProjectData, registerPickedFolder, formatBytes,
}) {
  let pendingHtmlPickMode = "import"; // "import" | "preview"
  let tpCurrentPreview = null;
  const tpModal = document.getElementById("tree-preview-modal");
  const tpFileEl = document.getElementById("tp-file");
  const tpMetaEl = document.getElementById("tp-meta");
  const tpSummaryEl = document.getElementById("tp-summary");
  const tpModeEl = document.getElementById("tp-mode");
  const tpBodyEl = document.getElementById("tp-body");

  function closeTreePreviewModal() {
    tpModal?.classList.remove("open");
  }

  function renderTreePreviewModal(preview) {
    tpCurrentPreview = preview;
    if (tpFileEl) {
      tpFileEl.textContent = preview.fileName || "—";
      tpFileEl.title = preview.htmlPath || "";
    }
    if (tpMetaEl) {
      const p = preview.progress;
      tpMetaEl.textContent = p
        ? `${preview.taskCount} 节点 · 叶进度 ${p.doneLeaves}/${p.validLeaves}`
        : `${preview.taskCount} 节点`;
    }
    if (tpSummaryEl) tpSummaryEl.textContent = preview.summary || "已解析工作项目任务树，确认后可直接导入。";
    if (tpModeEl) tpModeEl.value = preview.mode === "merge" ? "merge" : "replace";
    if (!tpBodyEl) return;
    tpBodyEl.textContent = "";

    const tasks = Array.isArray(preview.tasks) ? preview.tasks : [];
    const idSet = new Set(tasks.map((t) => t.id));
    const byParent = new Map();
    tasks.forEach((t) => {
      const key = t.parentId && idSet.has(t.parentId) && t.parentId !== t.id ? t.parentId : "__root__";
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(t);
    });

    function appendPreviewBranch(parentKey, depth) {
      const list = byParent.get(parentKey) || [];
      list.forEach((t) => {
        const isDone = t.status === "done";
        const hasKids = (byParent.get(t.id) || []).length > 0;
        const card = document.createElement("div");
        card.className = `tp-node${isDone ? " is-done" : ""}`;
        card.style.marginLeft = `${Math.min(depth, 4) * 18}px`;

        const head = document.createElement("div");
        head.className = "tp-node-head";
        const titleWrap = document.createElement("span");
        titleWrap.className = "tp-node-title";
        const prefixText = depth > 0 ? "└" : (hasKids ? "▾" : "");
        if (prefixText) {
          const pref = document.createElement("span");
          pref.className = "task-prefix";
          pref.textContent = prefixText;
          titleWrap.appendChild(pref);
        }
        titleWrap.appendChild(createTaskCheckIcon(isDone));
        const nameSpan = document.createElement("span");
        nameSpan.textContent = t.title;
        titleWrap.appendChild(nameSpan);

        const pill = document.createElement("span");
        pill.className = `st-pill st-${t.status}`;
        pill.textContent = TASK_STATUS_LABELS[t.status] || t.status;
        head.append(titleWrap, pill);
        card.appendChild(head);

        if (t.contract?.goal && t.contract.goal !== t.title) {
          const goalP = document.createElement("p");
          goalP.className = "tp-node-goal";
          goalP.textContent = t.contract.goal;
          card.appendChild(goalP);
        }
        const paths = t.contract?.allowedPaths || [];
        const deps = t.dependsOn || [];
        if (paths.length || deps.length) {
          const tags = document.createElement("div");
          tags.className = "tp-node-tags";
          paths.forEach((p) => {
            const c = document.createElement("code");
            c.textContent = p;
            tags.appendChild(c);
          });
          if (deps.length) {
            const depEl = document.createElement("span");
            depEl.textContent = `依赖：${deps.join(", ")}`;
            tags.appendChild(depEl);
          }
          card.appendChild(tags);
        }

        tpBodyEl.appendChild(card);
        appendPreviewBranch(t.id, depth + 1);
      });
    }
    appendPreviewBranch("__root__", 0);
    tpModal?.classList.add("open");
  }

  async function importPickedHtmlFile(absHtmlPath, { mode = "replace" } = {}) {
    if (!absHtmlPath) return;
    if (!state.currentProjectId) { setStatus("请先选择一个本地工程。"); return; }
    try {
      setStatus("正在解析 HTML 并导入绑定工程进度树…");
      const r = await api("POST", `/api/projects/${encodeURIComponent(state.currentProjectId)}/tree/import-html`, {
        htmlPath: String(absHtmlPath).trim(),
        mode,
        allowHomeAbsolute: true,
      });
      if (r.tasks) state.tasks = r.tasks;
      if (r.progress) state.progress = r.progress;
      if (r.treeHtml !== undefined) state.treeHtml = r.treeHtml;
      closeTreePreviewModal();
      state.panels.sidebar = true;
      state.leftTab = "tasks";
      applyPanels();
      renderTasksAndBoard();
      renderTreeHtmlBinding();
      await refreshProjectData();
      setStatus(`已导入并绑定 ${r.htmlRelPath || r.htmlPath}（同步 ${r.taskCount} 个节点，点击顶部刷新可随时重载）。`);
    } catch (err) {
      setStatus(`导入工程树 HTML 失败：${err.message}`);
    }
  }

  async function previewPickedHtmlFile(absHtmlPath) {
    if (!state.currentProjectId) { setStatus("请先选择一个本地工程。"); return; }
    try {
      setStatus("正在解析 HTML 并生成任务树预览…");
      const payload = absHtmlPath
        ? { htmlPath: String(absHtmlPath).trim(), mode: "replace", allowHomeAbsolute: true }
        : { mode: "replace" };
      const r = await api("POST", `/api/projects/${encodeURIComponent(state.currentProjectId)}/tree/preview-html`, payload);
      renderTreePreviewModal(r);
      setStatus(`已生成任务树预览（${r.fileName} · 共 ${r.taskCount} 个节点），确认无误后点击「确认直接导入」。`);
    } catch (err) {
      setStatus(`预览工程树 HTML 失败：${err.message}`);
    }
  }

  async function previewBoundOrPickedHtml() {
    if (!state.currentProjectId) { setStatus("请先选择一个本地工程。"); return; }
    if (state.treeHtml?.path && state.treeHtml?.exists !== false) {
      await previewPickedHtmlFile(state.treeHtml.path);
      return;
    }
    await openSystemHtmlPicker("preview");
  }

  async function handlePickedHtmlFile(absHtmlPath) {
    if (!absHtmlPath) return;
    if (pendingHtmlPickMode === "preview") {
      await previewPickedHtmlFile(absHtmlPath);
    } else {
      await importPickedHtmlFile(absHtmlPath, { mode: "replace" });
    }
  }
  window.__psOnHtmlFilePicked = handlePickedHtmlFile;

  async function openSystemHtmlPicker(pickMode = "import") {
    if (!state.currentProjectId) { setStatus("请先选择一个本地工程。"); return; }
    pendingHtmlPickMode = pickMode === "preview" ? "preview" : "import";
    const proj = state.projects.find((p) => p.id === state.currentProjectId);
    // 1. macOS 原生宿主直接唤起系统 Finder 文件浏览窗口 (NSOpenPanel)
    if (window.webkit?.messageHandlers?.psHost) {
      window.webkit.messageHandlers.psHost.postMessage({
        action: "pick_html_file",
        initialDir: proj?.rootPath || "",
      });
      return;
    }
    // 2. 普通浏览器打开内置可视化本机文件选择器
    try {
      await openFsBrowser("html", proj?.rootPath || browsingPath);
    } catch (err) {
      setStatus(`打开 HTML 文件浏览器失败：${err.message}`);
    }
  }

  document.getElementById("btn-tp-close")?.addEventListener("click", closeTreePreviewModal);
  document.getElementById("btn-tp-cancel")?.addEventListener("click", closeTreePreviewModal);
  tpModal?.addEventListener("click", (e) => {
    if (e.target === tpModal) closeTreePreviewModal();
  });
  document.getElementById("btn-tp-repick")?.addEventListener("click", () => {
    closeTreePreviewModal();
    openSystemHtmlPicker("preview");
  });
  document.getElementById("btn-tp-confirm-import")?.addEventListener("click", async () => {
    if (!tpCurrentPreview?.htmlPath) return;
    const mode = tpModeEl?.value === "merge" ? "merge" : "replace";
    await importPickedHtmlFile(tpCurrentPreview.htmlPath, { mode });
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && tpModal?.classList.contains("open")) {
      closeTreePreviewModal();
    }
  });

  // 浏览器端可视化本机文件/文件夹选择器（支持“选择工程文件夹”与“选择 HTML 文件导入”双模式）
  const folderModal = document.getElementById("folder-modal");
  const folderModalTitle = document.getElementById("folder-modal-title");
  const btnConfirmFolder = document.getElementById("btn-confirm-folder");
  let fsPickerMode = "folder"; // "folder" | "html"
  let browsingPath = "";
  let browsingParent = null;
  let selectedHtmlPath = "";

  async function loadFolderDir(targetPath = "") {
    const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
    const endpoint = fsPickerMode === "html" ? "/api/fs/files" : "/api/fs/dirs";
    const res = await api("GET", `${endpoint}${q}`);
    browsingPath = res.current;
    browsingParent = res.parent;
    selectedHtmlPath = "";
    document.getElementById("folder-current-path").textContent = res.current;
    document.getElementById("btn-folder-up").disabled = !res.parent;

    if (fsPickerMode === "html") {
      const isPreview = pendingHtmlPickMode === "preview";
      folderModalTitle.textContent = isPreview
        ? "选择本机 HTML 文件生成工作项目任务树预览"
        : "选择本机 HTML 文件直接导入工程进度树";
      btnConfirmFolder.textContent = isPreview ? "预览任务树" : "直接导入此 HTML";
      btnConfirmFolder.disabled = true;
      const htmlCount = (res.files || []).length;
      document.getElementById("folder-git-hint").textContent = htmlCount
        ? `当前目录发现 ${htmlCount} 个 HTML 文件：单击选中或双击${isPreview ? "生成任务树预览" : "直接导入"}`
        : "点击子文件夹进入，找到要选择的 .html / .htm 文件";
    } else {
      folderModalTitle.textContent = "手动选择本机工程文件夹";
      btnConfirmFolder.textContent = "选择当前文件夹";
      btnConfirmFolder.disabled = false;
      document.getElementById("folder-git-hint").textContent = res.isGit
        ? "当前目录包含 .git（标准 Git 工程）"
        : "点击子文件夹进入，或直接选择当前目录";
    }

    const listBox = document.getElementById("folder-list");
    listBox.textContent = "";
    const dirs = res.dirs || [];
    const files = fsPickerMode === "html" ? (res.files || []) : [];

    if (!dirs.length && !files.length) {
      const empty = document.createElement("div");
      empty.style.padding = "14px";
      empty.style.color = "var(--faint)";
      empty.textContent = fsPickerMode === "html"
        ? "该目录下没有子文件夹或 .html 文件。"
        : "该目录下没有可展开的子文件夹。";
      listBox.appendChild(empty);
      return;
    }

    files.forEach((f) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "folder-row";
      const left = document.createElement("span");
      left.textContent = `🌐 ${f.name}`;
      const tag = document.createElement("span");
      tag.className = "git-tag";
      tag.textContent = formatBytes(f.size || 0);
      row.append(left, tag);
      row.addEventListener("click", () => {
        selectedHtmlPath = f.path;
        listBox.querySelectorAll(".folder-row.selected").forEach((el) => el.classList.remove("selected"));
        row.classList.add("selected");
        btnConfirmFolder.disabled = false;
        document.getElementById("folder-git-hint").textContent = `已选中：${f.name}`;
      });
      row.addEventListener("dblclick", async () => {
        folderModal.classList.remove("open");
        await handlePickedHtmlFile(f.path);
      });
      listBox.appendChild(row);
    });

    dirs.forEach((d) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "folder-row";
      const left = document.createElement("span");
      left.textContent = `📁 ${d.name}`;
      row.appendChild(left);
      if (d.isGit) {
        const tag = document.createElement("span");
        tag.className = "git-tag";
        tag.textContent = "Git";
        row.appendChild(tag);
      }
      row.addEventListener("click", () => loadFolderDir(d.path));
      listBox.appendChild(row);
    });
  }

  async function openFsBrowser(mode = "folder", initialPath = "") {
    fsPickerMode = mode;
    await loadFolderDir(initialPath || "");
    folderModal.classList.add("open");
  }

  document.getElementById("btn-folder-up").addEventListener("click", () => {
    if (browsingParent) loadFolderDir(browsingParent);
  });
  document.getElementById("btn-close-folder").addEventListener("click", () => folderModal.classList.remove("open"));
  document.getElementById("btn-cancel-folder").addEventListener("click", () => folderModal.classList.remove("open"));
  btnConfirmFolder.addEventListener("click", async () => {
    folderModal.classList.remove("open");
    if (fsPickerMode === "html") {
      if (selectedHtmlPath) await handlePickedHtmlFile(selectedHtmlPath);
    } else {
      await registerPickedFolder(browsingPath);
    }
  });

  document.getElementById("btn-add-project").addEventListener("click", async () => {
    // 1. macOS 原生宿主优先弹出 Finder 原生文件夹选择框 (NSOpenPanel)
    if (window.webkit?.messageHandlers?.psHost) {
      window.webkit.messageHandlers.psHost.postMessage({ action: "pick_folder" });
      return;
    }
    // 2. 普通浏览器打开内置可视化本机文件夹选择器（绝不再用 window.prompt 手输路径）
    try {
      await openFsBrowser("folder", browsingPath);
    } catch (err) {
      setStatus(`打开文件夹浏览器失败：${err.message}`);
    }
  });

  return { openSystemHtmlPicker, previewPickedHtmlFile, previewBoundOrPickedHtml };
}
