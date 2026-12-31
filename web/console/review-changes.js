// A read-only view. Its selection and scroll position are independent of inbox SSE renders.
export function parseDiffLines(diffText = "") {
  diffText = String(diffText ?? "");
  if (!diffText.trim()) return [];
  let oldLine, newLine;
  const lines = diffText.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.map(text => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      return { type: "hunk", text };
    }
    if (text.startsWith("diff --git ")) oldLine = newLine = undefined;
    if (oldLine === undefined) {
      if (/^(diff --git |index |--- |\+\+\+ )/.test(text)) return { type: "header", text };
      return { type: text.startsWith("+") ? "add" : text.startsWith("-") ? "del" : "context", text };
    }
    // Inside a hunk, "+++ " and "--- " can be ordinary source lines.
    if (text.startsWith("+")) return { type: "add", newLine: newLine++, text };
    if (text.startsWith("-")) return { type: "del", oldLine: oldLine++, text };
    if (text.startsWith(" ")) return { type: "context", oldLine: oldLine++, newLine: newLine++, text };
    return { type: "context", text };
  });
}

function node(tag, cls, text = "") {
  const item = document.createElement(tag);
  item.className = cls;
  item.textContent = text;
  return item;
}

function button(label, action, cls = "btn btn-xs") {
  const item = node("button", cls, label);
  item.type = "button";
  item.addEventListener("click", action);
  return item;
}

export function fileStats(file) {
  const stats = node("span", "review-file-stats");
  if (file.outOfScope) stats.append(node("span", "review-oos-tag", file.forbidden ? "禁区" : "越界"));
  if (file.binary) stats.append(node("span", "review-stat-bin", "BIN"));
  else stats.append(node("span", "review-stat-add", "+" + file.added), node("span", "review-stat-del", "-" + file.deleted));
  return stats;
}

function renderDiff(view, diff) {
  if (diff.binary) {
    view.replaceChildren(node("p", "changes-message", "二进制文件，无法逐行显示改动。"));
    return;
  }
  const lines = parseDiffLines(diff.diff).filter(line => line.type !== "header");
  if (!lines.length) {
    view.replaceChildren(node("p", "changes-message", "该文件相对基线无文本差异。"));
    return;
  }
  const rows = node("div", "changes-rows");
  const more = button("", appendPage, "btn changes-more");
  view.replaceChildren(rows, more);
  if (diff.truncated) view.append(node("p", "review-diff-note", "差异过长，服务端仅返回了部分内容。"));
  let offset = 0;
  function appendPage() {
    const batch = document.createDocumentFragment();
    for (const line of lines.slice(offset, offset + 800)) {
      const row = node("div", "changes-line is-" + line.type);
      if (line.type === "hunk") {
        row.textContent = line.text;
      } else {
        const numbered = line.oldLine != null || line.newLine != null;
        row.append(node("span", "changes-number", line.oldLine), node("span", "changes-number", line.newLine),
          node("span", "changes-sign", numbered ? line.text[0] : ""),
          node("span", "changes-source", numbered ? line.text.slice(1) || " " : line.text));
      }
      batch.append(row);
      offset++;
    }
    rows.append(batch);
    if (offset >= lines.length) more.remove();
    else more.textContent = "继续显示 · 剩余 " + (lines.length - offset) + " 行";
  }
  appendPage();
}

export function createReviewChanges(api) {
  let active = null;

  function close() {
    active?.close();
  }

  function open(taskId, preferredPath = "") {
    if (!taskId) return;
    close();
    const dialog = node("dialog", "file-modal review-changes");
    active = dialog;
    dialog.setAttribute("aria-label", "查看改动");
    const base = "/api/tasks/" + encodeURIComponent(taskId);
    let revision = 0;
    let selection = preferredPath;
    const heading = node("header", "file-modal-head changes-heading");
    const title = node("strong", "file-modal-title changes-title", "查看改动");
    const summary = node("div", "changes-summary");
    const refresh = button("刷新", load);
    const maximize = button("放大", () => {
      maximize.textContent = dialog.classList.toggle("maximized") ? "还原" : "放大";
    });
    maximize.title = "最大化 / 还原窗口";
    const dismiss = button("关闭", close);
    dismiss.title = "关闭预览 (Esc)";
    dismiss.autofocus = true;
    heading.append(title, summary, refresh, maximize, dismiss);
    const body = node("div", "changes-body");
    const list = node("nav", "changes-files");
    list.setAttribute("aria-label", "改动文件");
    const detail = node("section", "changes-detail");
    const bar = node("div", "changes-bar");
    const path = node("strong", "changes-path");
    path.setAttribute("aria-live", "polite");
    const wrap = button("自动换行", () => {
      wrap.setAttribute("aria-pressed", String(view.classList.toggle("is-wrapped")));
    });
    wrap.setAttribute("aria-pressed", "true");
    bar.append(path, wrap);
    const view = node("div", "changes-diff is-wrapped");
    view.tabIndex = 0;
    view.setAttribute("aria-label", "文件差异，左列为原行号，右列为新行号");
    detail.append(bar, view);
    dialog.append(heading, body);
    // Keep global console shortcuts out of the modal. Native Escape still closes it.
    dialog.addEventListener("keydown", event => event.stopPropagation());
    dialog.addEventListener("click", event => {
      if (event.target !== dialog) return;
      // The resize handle belongs to the dialog itself. Only dismiss clicks on the backdrop.
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom) close();
    });
    const resize = new ResizeObserver(() => {
      list.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    resize.observe(list);
    dialog.addEventListener("close", () => {
      resize.disconnect();
      dialog.remove();
      if (active !== dialog) return;
      active = null;
      // The trigger may have been replaced by an inbox refresh while the dialog was open.
      if (document.activeElement === document.body) {
        const fileRow = preferredPath && [...document.querySelectorAll("[data-review-file]")].find(el =>
          el.dataset.reviewFile === preferredPath && el.closest("[data-review-task-id]")?.dataset.reviewTaskId === taskId);
        const trigger = fileRow || [...document.querySelectorAll("[data-changes-task]")].find(el => el.dataset.changesTask === taskId);
        trigger?.focus({ preventScroll: true });
      }
    });
    document.body.append(dialog);
    dialog.showModal();
    load();

    function current(request) {
      return active === dialog && dialog.open && request === revision;
    }

    async function select(file, row) {
      const request = ++revision;
      selection = file.path;
      list.querySelector("[aria-current]")?.removeAttribute("aria-current");
      row.setAttribute("aria-current", "true");
      row.scrollIntoView({ block: "nearest", inline: "nearest" });
      path.textContent = path.title = file.path;
      view.scrollTo(0, 0);
      view.replaceChildren(node("p", "changes-message", "正在读取文件差异…"));
      try {
        const { diff } = await api("GET", base + "/diff?path=" + encodeURIComponent(file.path));
        if (!current(request)) return;
        if (!diff || diff.path !== file.path) throw new Error("文件已变化，请刷新改动清单。");
        renderDiff(view, diff);
      } catch (error) {
        if (!current(request)) return;
        const message = node("p", "changes-message is-error", error.message || "读取差异失败");
        message.append(button("重试", () => select(file, row)));
        view.replaceChildren(message);
      }
    }

    async function load() {
      const request = ++revision;
      refresh.disabled = true;
      summary.replaceChildren();
      body.replaceChildren(node("p", "changes-message", "正在读取改动清单…"));
      try {
        const { review } = await api("GET", base + "/review");
        if (!current(request)) return;
        if (review?.taskId !== taskId) throw new Error("无法确认任务，请刷新后重试。");
        title.textContent = "查看改动 · " + (review.title || taskId);
        title.title = [review.title, review.branch || review.workDir].filter(Boolean).join(" · ");
        const files = review.fileStats || [];
        if (!review.isGitRepo || !files.length) {
          const text = review.isGitRepo ? "当前工作区相对基线暂无改动。" : "当前工作区不是 Git 仓库，无法显示差异。";
          body.replaceChildren(node("p", "changes-message", text));
          return;
        }
        summary.append(node("span", "", files.length + " 个文件"),
          fileStats({ added: review.totalAdded, deleted: review.totalDeleted }));
        list.replaceChildren();
        body.replaceChildren(list, detail);
        const index = selection ? files.findIndex(file => file.path === selection) : 0;
        for (const file of files) {
          const row = button("", () => select(file, row), "changes-file");
          const split = file.path.lastIndexOf("/") + 1;
          const name = node("span", "changes-name", file.path.slice(split));
          const directory = node("span", "changes-dir", file.path.slice(0, split) || "根目录");
          const status = { deleted: "删除", untracked: "新增" }[file.status] || "修改";
          row.title = status + " · " + file.path;
          row.setAttribute("aria-label", row.title);
          row.append(name, fileStats(file), directory, node("span", "changes-status", status));
          list.append(row);
        }
        if (index < 0) {
          path.textContent = path.title = selection;
          view.replaceChildren(node("p", "changes-message", "该文件已不在改动清单中，请选择其他文件。"));
          return;
        }
        select(files[index], list.children[index]);
      } catch (error) {
        if (current(request)) body.replaceChildren(node("p", "changes-message is-error", error.message || "读取改动失败，请刷新重试。"));
      } finally {
        if (active === dialog) refresh.disabled = false;
      }
    }
  }

  return { open, close };
}
