import { node, button, showDialog } from "./dom.js";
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

export function createReviewChanges(api, workspace) {
  let active = null;

  function close() {
    active?.close();
  }

  function openModal({ live, preferredPath = "", loadList, loadDiff, restoreFocus }) {
    close();
    const dialog = node("dialog", "file-modal review-changes");
    active = dialog;
    dialog.setAttribute("aria-label", "查看改动");
    let revision = 0;
    let selection = preferredPath;
    const heading = node("header", "file-modal-head changes-heading");
    const title = node("strong", "file-modal-title changes-title", "查看改动");
    const summary = node("div", "changes-summary");
    const refresh = button("刷新", live?.refresh || load);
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
        restoreFocus?.();
      }
    });
    showDialog(dialog);
    if (live) live.observe(dialog, load); else load();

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
        const diff = await loadDiff(file);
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

    async function load(snapshot) {
      const request = ++revision;
      refresh.disabled = true;
      summary.replaceChildren();
      body.replaceChildren(node("p", "changes-message", "正在读取改动清单…"));
      try {
        if (live && snapshot?.error) throw Error(snapshot.error);
        const data = await loadList(snapshot?.sample);
        if (!current(request)) return;
        const files = data.files || [];
        title.textContent = data.titleText || "查看改动";
        title.title = data.titleTooltip || title.textContent;
        if (!data.isGitRepo || !files.length) {
          body.replaceChildren(node("p", "changes-message", data.emptyText || "当前暂无改动。"));
          return;
        }
        summary.append(node("span", "", files.length + " 个文件"),
          fileStats({ added: data.totalAdded || 0, deleted: data.totalDeleted || 0 }));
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

  function open(taskId, preferredPath = "", opts = {}) {
    if (!taskId) return;
    const base = "/api/tasks/" + encodeURIComponent(taskId);
    const commit = opts.commit || "";
    openModal({
      preferredPath,
      async loadList() {
        const { review } = await api("GET", base + "/review");
        if (review?.taskId !== taskId) throw new Error("无法确认任务，请刷新后重试。");
        const matchedCommit = commit ? (review.historyCommits || []).find(c => c.sha === commit) : null;
        const files = commit ? (matchedCommit?.files || opts.files || []) : (review.fileStats || []);
        const totalAdded = commit ? (matchedCommit?.added ?? files.reduce((s, f) => s + (f.added || 0), 0)) : review.totalAdded;
        const totalDeleted = commit ? (matchedCommit?.deleted ?? files.reduce((s, f) => s + (f.deleted || 0), 0)) : review.totalDeleted;
        return {
          titleText: commit
            ? "提交改动 · " + (opts.label || commit.slice(0, 7))
            : (review.isHistory ? "历史改动 · " : "查看改动 · ") + (review.title || taskId),
          titleTooltip: [review.title, commit || review.branch || review.workDir].filter(Boolean).join(" · "),
          isGitRepo: Boolean(review.isGitRepo),
          files,
          totalAdded,
          totalDeleted,
          emptyText: review.isGitRepo
            ? (review.isHistory ? "该任务暂无历史代码改动。" : "当前工作区相对基线暂无改动。")
            : "当前工作区不是 Git 仓库，无法显示差异。",
        };
      },
      async loadDiff(file) {
        const q = "/diff?path=" + encodeURIComponent(file.path) + (commit ? "&commit=" + encodeURIComponent(commit) : "");
        const { diff } = await api("GET", base + q);
        return diff;
      },
      restoreFocus() {
        const fileRow = preferredPath && [...document.querySelectorAll("[data-review-file]")].find(el =>
          el.dataset.reviewFile === preferredPath && el.closest("[data-review-task-id]")?.dataset.reviewTaskId === taskId);
        const trigger = fileRow || [...document.querySelectorAll("[data-changes-task]")].find(el => el.dataset.changesTask === taskId);
        trigger?.focus({ preventScroll: true });
      },
    });
  }

  function openProject(projectId, preferredPath = "") {
    if (!projectId) return;
    const base = "/api/projects/" + encodeURIComponent(projectId);
    openModal({
      preferredPath, live: workspace,
      async loadList(sample) {
        const { changes } = sample || await api("GET", base + "/changes");
        if (changes?.projectId !== projectId) throw new Error("无法确认工程，请刷新后重试。");
        return {
          titleText: "工作区改动 · " + (changes.title || projectId),
          titleTooltip: [changes.title, changes.branch || changes.workDir].filter(Boolean).join(" · "),
          isGitRepo: Boolean(changes.isGitRepo),
          files: changes.fileStats || [],
          totalAdded: changes.totalAdded || 0,
          totalDeleted: changes.totalDeleted || 0,
          emptyText: changes.isGitRepo
            ? "当前工作区暂无未提交改动。"
            : "当前工程不是 Git 仓库，无法显示差异。",
        };
      },
      async loadDiff(file) {
        const { diff } = await api("GET", base + "/diff?path=" + encodeURIComponent(file.path));
        if (diff?.projectId && diff.projectId !== projectId) throw Error("工程已切换");
        return diff;
      },
      restoreFocus() {
        document.querySelector('[data-action="open-workspace-changes"]')?.focus({ preventScroll: true });
      },
    });
  }

  return { open, openProject, close };
}
