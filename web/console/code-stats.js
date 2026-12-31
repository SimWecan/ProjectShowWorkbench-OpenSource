import { node, button, showDialog } from "./dom.js";

function fmtNum(n) {
  return Number(n || 0).toLocaleString("zh-CN");
}

function fmtSize(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

const LANG_SWATCH_COUNT = 8;

export function createCodeStatsModal(api, live) {
  let active = null;

  function close() {
    active?.close();
  }

  function open(projectId) {
    if (!projectId) return;
    close();

    const dialog = node("dialog", "file-modal code-stats-modal");
    active = dialog;
    dialog.setAttribute("aria-label", "工程代码统计");

    let revision = 0;

    const heading = node("header", "file-modal-head code-stats-head");
    const title = node("strong", "file-modal-title", "代码统计");
    const refresh = button("刷新", live?.refresh || load);
    const dismiss = button("关闭", close);
    dismiss.title = "关闭 (Esc)";
    dismiss.autofocus = true;
    heading.append(title, refresh, dismiss);

    const body = node("div", "code-stats-body");
    dialog.append(heading, body);

    dialog.addEventListener("close", () => {
      dialog.remove();
      if (active !== dialog) return;
      active = null;
      if (document.activeElement === document.body) {
        document.querySelector('[data-action="open-code-stats"]')?.focus({ preventScroll: true });
      }
    });

    showDialog(dialog);
    if (live) live.observe(dialog, load); else load();

    function current(req) {
      return active === dialog && dialog.open && req === revision;
    }

    function renderStats(stats) {
      title.textContent = `代码统计 · ${stats.title || projectId}`;
      title.title = stats.rootPath || "";

      const kpis = node("div", "code-stats-kpis");
      const kpiItems = [
        { label: "代码总行数", value: fmtNum(stats.totalLines), sub: `含空行 ${fmtNum(stats.blankLines)}` },
        { label: "有效代码行", value: fmtNum(stats.codeLines), sub: stats.totalLines ? `占比 ${((stats.codeLines / stats.totalLines) * 100).toFixed(1)}%` : "—" },
        { label: "编程语言", value: `${stats.languageCount} 种`, sub: stats.languages?.[0] ? `主力：${stats.languages[0].language}` : "暂无" },
        { label: "源码文件", value: `${fmtNum(stats.totalFiles)} 个`, sub: fmtSize(stats.totalBytes) },
      ];
      for (const item of kpiItems) {
        const card = node("div", "code-stats-kpi");
        card.append(
          node("span", "code-stats-kpi-label", item.label),
          node("strong", "code-stats-kpi-value", item.value),
          node("span", "code-stats-kpi-sub", item.sub)
        );
        kpis.append(card);
      }

      const langs = stats.languages || [];
      if (!langs.length) {
        body.replaceChildren(
          kpis,
          node("p", "changes-message", "当前工程目录下未检测到可统计的源码文件。")
        );
        return;
      }

      const bar = node("div", "code-stats-bar");
      bar.setAttribute("role", "img");
      bar.setAttribute("aria-label", "各编程语言代码行数占比条");
      langs.forEach((item, idx) => {
        if (item.percent <= 0) return;
        const seg = node("span", `code-stats-seg lang-swatch-${idx % LANG_SWATCH_COUNT}`);
        seg.style.width = `${Math.max(item.percent, 0.8)}%`;
        seg.title = `${item.language}：${fmtNum(item.totalLines)} 行 (${item.percent}%)`;
        bar.append(seg);
      });

      const tableWrap = node("div", "code-stats-table-wrap");
      const table = node("table", "code-stats-table");
      const thead = node("thead");
      const headRow = node("tr");
      for (const h of ["编程语言", "文件数", "总行数", "非空行", "占比"]) {
        headRow.append(node("th", "", h));
      }
      thead.append(headRow);
      table.append(thead);

      const tbody = node("tbody");
      langs.forEach((item, idx) => {
        const tr = node("tr");
        const tdLang = node("td");
        tdLang.className = "code-stats-lang-cell";
        tdLang.append(
          node("span", `code-stats-dot lang-swatch-${idx % LANG_SWATCH_COUNT}`),
          node("span", "", item.language)
        );

        const tdFiles = node("td", "num", fmtNum(item.files));
        const tdLines = node("td", "num", fmtNum(item.totalLines));
        const tdCode = node("td", "num", fmtNum(item.codeLines));

        const tdPct = node("td", "pct-cell");
        const pctTrack = node("span", "code-stats-pct-track");
        const pctFill = node("span", `code-stats-pct-fill lang-swatch-${idx % LANG_SWATCH_COUNT}`);
        pctFill.style.width = `${Math.min(100, Math.max(0, item.percent))}%`;
        pctTrack.append(pctFill);
        tdPct.append(pctTrack, node("span", "code-stats-pct-text", `${item.percent.toFixed(1)}%`));

        tr.append(tdLang, tdFiles, tdLines, tdCode, tdPct);
        tbody.append(tr);
      });
      table.append(tbody);
      tableWrap.append(table);

      const footParts = [
        `耗时 ${stats.durationMs ?? 0}ms`,
        "已自动排除 node_modules、.git、构建目录、锁文件与二进制文件",
      ];
      if (stats.skippedFiles > 0) footParts.push(`跳过 ${fmtNum(stats.skippedFiles)} 个非源码/大文件`);
      if (stats.truncated) footParts.push("已达文件扫描上限（部分目录未完全计入）");
      const foot = node("p", "code-stats-foot", footParts.join(" · "));

      body.replaceChildren(kpis, bar, tableWrap, foot);
    }

    async function load(data) {
      const req = ++revision;
      refresh.disabled = true;
      body.replaceChildren(node("p", "changes-message", "正在统计工程代码行数与语言分布…"));
      try {
        if (data?.error) throw Error(data.error);
        const { stats } = data?.sample || await api("GET", `/api/projects/${encodeURIComponent(projectId)}/code-stats`);
        if (!current(req)) return;
        if (!stats || stats.projectId !== projectId) {
          throw new Error("无法确认工程统计结果，请刷新重试。");
        }
        renderStats(stats);
      } catch (err) {
        if (!current(req)) return;
        const msg = node("p", "changes-message is-error", err.message || "统计代码失败，请刷新重试。");
        msg.append(button("重试", live?.refresh || load));
        body.replaceChildren(msg);
      } finally {
        if (active === dialog) refresh.disabled = false;
      }
    }
  }

  return { open, close };
}
