/**
 * web/console/secretary-memory.js — M6-P2 「秘书记忆与习惯」全局 / 当前工程双 Tab 透明管理抽屉
 */

const CATEGORY_LABELS = {
  preference: "个人偏好",
  member_habit: "成员偏好",
  convention: "目录与代码约定",
  pitfall: "高频踩坑",
  allowed_paths: "常用路径范围",
  contract: "接口/字段契约",
  general: "通用记忆",
};

const SOURCE_LABELS = {
  explicit_teach: "显式教导",
  implicit_trace: "行为自迭代",
  manual: "手动添加",
};

export function createSecretaryMemoryDrawer({
  api,
  getProjectContext,
  onStatus,
  onConfigRefresh,
  documentRef = document,
} = {}) {
  const modal = documentRef.getElementById("sec-memory-modal");
  const tabGlobal = documentRef.getElementById("sec-mem-tab-global");
  const tabProject = documentRef.getElementById("sec-mem-tab-project");
  const paneGlobal = documentRef.getElementById("sec-mem-pane-global");
  const paneProject = documentRef.getElementById("sec-mem-pane-project");

  let activeTab = "global";
  let returnFocusEl = null;
  let latestSnapshot = null;
  let editingEntryId = null;

  function isOpen() {
    return Boolean(modal?.classList.contains("open"));
  }

  function updateEntryBadges(stats) {
    const topBtn = documentRef.getElementById("btn-open-sec-memory");
    const settingsSub = documentRef.getElementById("sec-memory-settings-summary");
    const total = Number(stats?.totalActiveCount) || 0;
    const pending = Number(stats?.pendingProposalCount) || 0;
    if (topBtn) {
      topBtn.textContent = pending > 0
        ? `记忆与习惯 (${total} · 待确认${pending})`
        : (total > 0 ? `记忆与习惯 (${total})` : "记忆与习惯");
    }
    if (settingsSub) {
      settingsSub.textContent = `生效中：全局习惯 ${stats?.activeGlobalCount ?? 0} 条 · 当前工程记忆 ${stats?.activeProjectCount ?? 0} 条${pending > 0 ? ` · ${pending} 项高敏感提议待确认` : ""}`;
    }
  }

  async function loadSnapshot() {
    const ctx = getProjectContext?.() || {};
    const q = ctx.projectId ? `?projectId=${encodeURIComponent(ctx.projectId)}` : "";
    const res = await api("GET", `/api/secretary/memory${q}`);
    latestSnapshot = res;
    updateEntryBadges(res.stats);
    if (isOpen()) renderAll();
    return res;
  }

  function switchTab(nextTab) {
    activeTab = nextTab === "project" ? "project" : "global";
    const isGlobal = activeTab === "global";
    tabGlobal?.setAttribute("aria-selected", String(isGlobal));
    tabProject?.setAttribute("aria-selected", String(!isGlobal));
    if (tabGlobal) tabGlobal.tabIndex = isGlobal ? 0 : -1;
    if (tabProject) tabProject.tabIndex = !isGlobal ? 0 : -1;
    paneGlobal?.classList.toggle("hidden", !isGlobal);
    paneProject?.classList.toggle("hidden", isGlobal);
  }

  async function openDrawer(initialTab = "") {
    returnFocusEl = documentRef.activeElement;
    const ctx = getProjectContext?.() || {};
    const targetTab = initialTab || (ctx.projectId ? "project" : "global");
    switchTab(targetTab);
    modal?.classList.add("open");
    try {
      await loadSnapshot();
    } catch (err) {
      onStatus?.(`加载智能助手记忆失败：${err.message}`);
    }
    setTimeout(() => {
      (activeTab === "project" ? tabProject : tabGlobal)?.focus();
    }, 0);
  }

  function closeDrawer() {
    editingEntryId = null;
    modal?.classList.remove("open");
    returnFocusEl?.focus?.();
    returnFocusEl = null;
  }

  function renderEntryList(container, entries, { scope, projectId }) {
    if (!container) return;
    container.textContent = "";
    if (!entries?.length) {
      const empty = documentRef.createElement("div");
      empty.className = "sec-mem-empty";
      empty.textContent = scope === "project"
        ? "当前工程尚无长期记忆。可在上方手动添加，或在对话中输入「@智能助手 记住本工程…」即时教导。"
        : "尚无全局个人习惯条目。可在对话中输入「@智能助手 全局记住…」或在上方手动添加。";
      container.appendChild(empty);
      return;
    }

    entries.forEach((entry) => {
      const card = documentRef.createElement("div");
      card.className = `sec-mem-item${entry.archived ? " is-archived" : ""}`;

      const head = documentRef.createElement("div");
      head.className = "sec-mem-item-head";

      const metaLeft = documentRef.createElement("div");
      metaLeft.className = "sec-mem-tags";

      const catTag = documentRef.createElement("span");
      catTag.className = "sec-mem-tag cat";
      catTag.textContent = CATEGORY_LABELS[entry.category] || entry.category;

      const srcTag = documentRef.createElement("span");
      srcTag.className = `sec-mem-tag src-${entry.source || "manual"}`;
      srcTag.textContent = SOURCE_LABELS[entry.source] || "手动";

      const statSpan = documentRef.createElement("span");
      statSpan.className = "sec-mem-stat";
      const weightVal = typeof entry.effectiveWeight === "number" ? entry.effectiveWeight.toFixed(2) : (entry.weight || 1);
      const statusSuffix = entry.archived
        ? ` · 已归档(${entry.archivedReason === "consecutive_rejections" ? "连续否决淘汰" : (entry.archivedReason === "stale_decay" ? "过期衰减" : "手动")})`
        : "";
      statSpan.textContent = `命中 ${entry.hits || 0} 次 · 权重 ${weightVal}${statusSuffix}`;

      metaLeft.append(catTag, srcTag, statSpan);

      const ops = documentRef.createElement("div");
      ops.className = "sec-mem-ops";

      const editBtn = documentRef.createElement("button");
      editBtn.type = "button";
      editBtn.className = "btn btn-xs";
      editBtn.textContent = editingEntryId === entry.id ? "取消编辑" : "编辑";
      editBtn.addEventListener("click", () => {
        editingEntryId = editingEntryId === entry.id ? null : entry.id;
        renderAll();
      });

      const toggleArcBtn = documentRef.createElement("button");
      toggleArcBtn.type = "button";
      toggleArcBtn.className = "btn btn-xs";
      toggleArcBtn.textContent = entry.archived ? "恢复启用" : "归档";
      toggleArcBtn.addEventListener("click", async () => {
        try {
          await api("PATCH", `/api/secretary/memory/${encodeURIComponent(entry.id)}`, {
            scope,
            projectId,
            archived: !entry.archived,
          });
          await loadSnapshot();
          onStatus?.(entry.archived ? "已恢复启用该记忆条目。" : "已归档该记忆条目（不再注入上下文）。");
        } catch (err) {
          onStatus?.(`更新状态失败：${err.message}`);
        }
      });

      const delBtn = documentRef.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn btn-xs btn-danger";
      delBtn.textContent = "删除";
      delBtn.addEventListener("click", async () => {
        try {
          const qs = `?scope=${encodeURIComponent(scope)}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ""}`;
          await api("DELETE", `/api/secretary/memory/${encodeURIComponent(entry.id)}${qs}`);
          await loadSnapshot();
          onStatus?.("已删除记忆条目。");
        } catch (err) {
          onStatus?.(`删除记忆失败：${err.message}`);
        }
      });

      ops.append(editBtn, toggleArcBtn, delBtn);
      head.append(metaLeft, ops);
      card.appendChild(head);

      if (editingEntryId === entry.id) {
        const editWrap = documentRef.createElement("div");
        editWrap.className = "sec-mem-edit-box";
        const catSel = documentRef.createElement("select");
        catSel.className = "pill-select";
        Object.entries(CATEGORY_LABELS).forEach(([k, lbl]) => {
          const opt = documentRef.createElement("option");
          opt.value = k;
          opt.textContent = lbl;
          if (k === entry.category) opt.selected = true;
          catSel.appendChild(opt);
        });
        const inp = documentRef.createElement("input");
        inp.type = "text";
        inp.value = entry.content || "";
        inp.className = "sec-mem-edit-input";
        const saveBtn = documentRef.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "btn btn-xs btn-primary";
        saveBtn.textContent = "保存";
        saveBtn.addEventListener("click", async () => {
          const nextContent = inp.value.trim();
          if (!nextContent) return;
          try {
            await api("PATCH", `/api/secretary/memory/${encodeURIComponent(entry.id)}`, {
              scope,
              projectId,
              category: catSel.value,
              title: nextContent.slice(0, 36),
              content: nextContent,
            });
            editingEntryId = null;
            await loadSnapshot();
            onStatus?.("已保存记忆修改（自动执行脱敏校验）。");
          } catch (err) {
            onStatus?.(`保存失败：${err.message}`);
          }
        });
        editWrap.append(catSel, inp, saveBtn);
        card.appendChild(editWrap);
      } else {
        const body = documentRef.createElement("div");
        body.className = "sec-mem-content";
        body.textContent = entry.content;
        card.appendChild(body);
      }

      container.appendChild(card);
    });
  }

  function renderAll() {
    if (!latestSnapshot) return;
    const ctx = getProjectContext?.() || {};
    const g = latestSnapshot.global || {};
    const p = latestSnapshot.project || {};

    // 1. 全局偏好控件同步
    const sumSel = documentRef.getElementById("sec-mem-summary-style");
    const toneSel = documentRef.getElementById("sec-mem-tone-style");
    const polishChk = documentRef.getElementById("sec-mem-auto-polish");
    if (sumSel && g.preferences?.summaryStyle) sumSel.value = g.preferences.summaryStyle;
    if (toneSel && g.preferences?.toneStyle) toneSel.value = g.preferences.toneStyle;
    if (polishChk) polishChk.checked = Boolean(g.preferences?.autoPolishDirectAt);

    renderEntryList(documentRef.getElementById("sec-mem-global-list"), g.entries || [], {
      scope: "global",
      projectId: null,
    });

    // 2. 当前工程隔离记忆页
    const banner = documentRef.getElementById("sec-mem-project-banner");
    const addProjBtn = documentRef.getElementById("btn-sec-mem-add-proj");
    const resetProjBtn = documentRef.getElementById("btn-sec-mem-reset-proj");
    if (banner) {
      if (ctx.projectId) {
        banner.textContent = `🔒 按工程物理隔离：${p.projectName || ctx.projectName || ctx.projectId} (${ctx.projectId}) · 单轮最多检索压缩注入 ~250 Tokens，绝不跨工程串扰`;
      } else {
        banner.textContent = "当前尚未选中本机工程；请先在顶栏选择工程后再管理工程级专属记忆。";
      }
    }
    if (addProjBtn) addProjBtn.disabled = !ctx.projectId;
    if (resetProjBtn) resetProjBtn.disabled = !ctx.projectId;

    // 高敏感权限边界待确认提议（0 静默自改）
    const propBox = documentRef.getElementById("sec-mem-proposals-box");
    if (propBox) {
      propBox.textContent = "";
      const props = latestSnapshot.pendingProposals || [];
      propBox.classList.toggle("hidden", props.length === 0);
      props.forEach((prop) => {
        const row = documentRef.createElement("div");
        row.className = "sec-mem-proposal";
        const info = documentRef.createElement("div");
        info.className = "sec-mem-proposal-info";
        const h = documentRef.createElement("strong");
        h.textContent = `🛡 高敏感边界询问：${prop.title}`;
        const d = documentRef.createElement("span");
        d.textContent = prop.description;
        info.append(h, d);

        const acts = documentRef.createElement("div");
        acts.className = "sec-mem-ops";
        const okBtn = documentRef.createElement("button");
        okBtn.type = "button";
        okBtn.className = "btn btn-xs btn-primary";
        okBtn.textContent = "确认采纳";
        okBtn.addEventListener("click", async () => {
          try {
            await api("POST", `/api/secretary/memory/proposals/${encodeURIComponent(prop.id)}/resolve`, {
              decision: "approve",
            });
            await loadSnapshot();
            await onConfigRefresh?.();
            onStatus?.(`已显式批准：${prop.title}`);
          } catch (err) {
            onStatus?.(`处理提议失败：${err.message}`);
          }
        });
        const noBtn = documentRef.createElement("button");
        noBtn.type = "button";
        noBtn.className = "btn btn-xs";
        noBtn.textContent = "拒绝";
        noBtn.addEventListener("click", async () => {
          try {
            await api("POST", `/api/secretary/memory/proposals/${encodeURIComponent(prop.id)}/resolve`, {
              decision: "reject",
            });
            await loadSnapshot();
            onStatus?.("已拒绝该边界提议，保持原安全策略不变。");
          } catch (err) {
            onStatus?.(`处理提议失败：${err.message}`);
          }
        });
        acts.append(okBtn, noBtn);
        row.append(info, acts);
        propBox.appendChild(row);
      });
    }

    // 成员历史契合度
    const statsBox = documentRef.getElementById("sec-mem-member-stats");
    if (statsBox) {
      statsBox.textContent = "";
      const entries = Object.entries(p.memberStats || {});
      if (!entries.length) {
        statsBox.textContent = "本工程暂无成员协作轨迹统计（确认建议卡或改派后将自动积累推荐权重）。";
      } else {
        entries
          .sort((a, b) => (b[1].score || 1) - (a[1].score || 1))
          .forEach(([mName, st]) => {
            const chip = documentRef.createElement("span");
            chip.className = "sec-mem-tag cat";
            chip.textContent = `@${mName} · 权重 ${st.score ?? 1} (采纳${st.accepted || 0} / 改派${st.overridden || 0})`;
            statsBox.appendChild(chip);
          });
      }
    }

    renderEntryList(documentRef.getElementById("sec-mem-project-list"), p.entries || [], {
      scope: "project",
      projectId: ctx.projectId || null,
    });

    // 3. 自迭代留痕与一键回滚列表
    const auditBox = documentRef.getElementById("sec-mem-audit-list");
    if (auditBox) {
      auditBox.textContent = "";
      const recents = (latestSnapshot.recentIterations || []).slice(0, 8);
      if (!recents.length) {
        const empty = documentRef.createElement("div");
        empty.className = "sec-mem-empty";
        empty.textContent = "尚无自迭代变更记录。";
        auditBox.appendChild(empty);
      } else {
        recents.forEach((mut) => {
          const row = documentRef.createElement("div");
          row.className = "sec-mem-audit-row";
          const txt = documentRef.createElement("span");
          const kindLbl = mut.kind === "low_risk_autotune"
            ? "自动微调"
            : (mut.kind === "explicit_teach" ? "显式教导" : "手动修改");
          txt.textContent = `[${kindLbl}] ${mut.summary}${mut.undone ? "（已回滚）" : ""}`;
          row.appendChild(txt);

          if (!mut.undone) {
            const undoBtn = documentRef.createElement("button");
            undoBtn.type = "button";
            undoBtn.className = "btn btn-xs";
            undoBtn.textContent = "回滚";
            undoBtn.addEventListener("click", async () => {
              try {
                await api("POST", `/api/secretary/memory/undo/${encodeURIComponent(mut.mutationId)}`, {});
                await loadSnapshot();
                onStatus?.(`已回滚记忆变更：${mut.summary}`);
              } catch (err) {
                onStatus?.(`回滚失败：${err.message}`);
              }
            });
            row.appendChild(undoBtn);
          }
          auditBox.appendChild(row);
        });
      }
    }
  }

  // 事件绑定
  [tabGlobal, tabProject].forEach((tabBtn) => {
    tabBtn?.addEventListener("click", () => switchTab(tabBtn.dataset.secMemTab));
    tabBtn?.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const next = activeTab === "global" ? "project" : "global";
        switchTab(next);
        (next === "project" ? tabProject : tabGlobal)?.focus();
      }
    });
  });

  documentRef.querySelectorAll("[data-sec-mem-close]").forEach((btn) => {
    btn.addEventListener("click", closeDrawer);
  });
  modal?.addEventListener("click", (e) => {
    if (e.target === modal) closeDrawer();
  });

  const saveGlobalPrefs = async () => {
    const summaryStyle = documentRef.getElementById("sec-mem-summary-style")?.value || "concise";
    const toneStyle = documentRef.getElementById("sec-mem-tone-style")?.value || "direct";
    const autoPolishDirectAt = Boolean(documentRef.getElementById("sec-mem-auto-polish")?.checked);
    try {
      await api("PUT", "/api/secretary/memory/preferences", {
        summaryStyle,
        toneStyle,
        autoPolishDirectAt,
      });
      await loadSnapshot();
      onStatus?.("已更新智能助手全局个人偏好。");
    } catch (err) {
      onStatus?.(`更新全局偏好失败：${err.message}`);
    }
  };
  documentRef.getElementById("sec-mem-summary-style")?.addEventListener("change", saveGlobalPrefs);
  documentRef.getElementById("sec-mem-tone-style")?.addEventListener("change", saveGlobalPrefs);
  documentRef.getElementById("sec-mem-auto-polish")?.addEventListener("change", saveGlobalPrefs);

  documentRef.getElementById("btn-sec-mem-add-global")?.addEventListener("click", async () => {
    const inp = documentRef.getElementById("sec-mem-global-input");
    const cat = documentRef.getElementById("sec-mem-global-cat")?.value || "preference";
    const content = inp?.value.trim() || "";
    if (!content) return;
    try {
      await api("POST", "/api/secretary/memory", {
        scope: "global",
        category: cat,
        title: content.slice(0, 36),
        content,
        source: "manual",
      });
      if (inp) inp.value = "";
      await loadSnapshot();
      onStatus?.("已添加全局个人习惯（已通过本地脱敏校验）。");
    } catch (err) {
      onStatus?.(`添加全局习惯失败：${err.message}`);
    }
  });

  documentRef.getElementById("btn-sec-mem-add-proj")?.addEventListener("click", async () => {
    const ctx = getProjectContext?.() || {};
    if (!ctx.projectId) {
      onStatus?.("请先选择一个本机工程。");
      return;
    }
    const inp = documentRef.getElementById("sec-mem-proj-input");
    const cat = documentRef.getElementById("sec-mem-proj-cat")?.value || "convention";
    const content = inp?.value.trim() || "";
    if (!content) return;
    try {
      await api("POST", "/api/secretary/memory", {
        scope: "project",
        projectId: ctx.projectId,
        projectName: ctx.projectName || "",
        category: cat,
        title: content.slice(0, 36),
        content,
        source: "manual",
      });
      if (inp) inp.value = "";
      await loadSnapshot();
      onStatus?.(`已添加至工程「${ctx.projectName || ctx.projectId}」专属长期记忆。`);
    } catch (err) {
      onStatus?.(`添加工程记忆失败：${err.message}`);
    }
  });

  documentRef.getElementById("btn-sec-mem-reset-global")?.addEventListener("click", async () => {
    try {
      await api("POST", "/api/secretary/memory/reset", { scope: "global" });
      await loadSnapshot();
      onStatus?.("已一键重置全部全局个人习惯。");
    } catch (err) {
      onStatus?.(`重置全局习惯失败：${err.message}`);
    }
  });

  documentRef.getElementById("btn-sec-mem-reset-proj")?.addEventListener("click", async () => {
    const ctx = getProjectContext?.() || {};
    if (!ctx.projectId) return;
    try {
      await api("POST", "/api/secretary/memory/reset", {
        scope: "project",
        projectId: ctx.projectId,
      });
      await loadSnapshot();
      onStatus?.(`已一键重置工程「${ctx.projectName || ctx.projectId}」的全部长期记忆。`);
    } catch (err) {
      onStatus?.(`重置工程记忆失败：${err.message}`);
    }
  });

  return {
    isOpen,
    openDrawer,
    closeDrawer,
    refreshBadge: loadSnapshot,
    handleRemoteUpdate: () => {
      loadSnapshot().catch(() => {});
    },
  };
}
