/**
 * web/console/review-panel.js — P4.2 右栏实证审核区与本地智能助手 3 点验收简报（零依赖）
 *
 * 职责：
 * - 锚定中→右 SVG 活体连线（[data-flow-review-target]），展示聚焦/待审任务的真实 Git 变更摘要
 * - 改动文件清单与「查看改动」共用独立差异预览窗
 * - 展示 allowedPaths / forbiddenPaths Scope Guard 越界红警
 * - 支持 verifyCommands 一键实跑并展示真实退出码与脱敏 stdout/stderr
 * - 调用本机智能助手生成 3 点实证验收简报，并展示任务级真实 Token 成本
 */

import { createReviewChanges, fileStats } from "./review-changes.js";
export { parseDiffLines } from "./review-changes.js";

export const VERDICT_META = {
  approve: { label: "建议合入", cls: "is-approve" },
  caution: { label: "建议复核", cls: "is-caution" },
  reject: { label: "阻断合入", cls: "is-reject" },
};

export const REWORK_QUICK_TAGS = [
  "功能未达标",
  "测试未通过",
  "越界修改",
  "合并冲突",
  "补充边界校验",
  "代码需重构",
];

/** 校验并构造结构化打回返工载荷（纯函数，便于单测） */
export function buildReworkPayload({ tags = [], reason = "" } = {}) {
  const cleanTags = [...new Set(
    (Array.isArray(tags) ? tags : [])
      .map((t) => String(t ?? "").trim())
      .filter(Boolean)
  )].slice(0, 8);
  const cleanReason = String(reason ?? "").trim();
  if (!cleanTags.length && !cleanReason) {
    return {
      ok: false,
      tags: [],
      reason: "",
      error: "请选择至少一个返工标签或填写具体修改要点",
    };
  }
  return {
    ok: true,
    tags: cleanTags,
    reason: cleanReason,
    error: "",
  };
}

/** 格式化合并拦截/冲突响应为右栏原位提示结构（纯函数，便于单测） */
export function formatMergeErrorDetail(err) {
  const details = err?.details || err || {};
  const code = String(details.code || "");
  const message = String(err?.message || details.error || "合并操作未通过");
  if (code === "MERGE_CONFLICT" || details.conflict) {
    return {
      kind: "conflict",
      title: "分支合并冲突已自动中止并保护主分支",
      files: Array.isArray(details.conflictFiles) ? details.conflictFiles : [],
      suggestion: details.suggestion || "请核对冲突文件并在隔离分支解决，或直接打回返工交由执行者处理。",
      prefillTag: "合并冲突",
      message,
    };
  }
  if (code === "SCOPE_BLOCKED" || (Array.isArray(details.outOfScopeFiles) && details.outOfScopeFiles.length)) {
    return {
      kind: "scope",
      title: "Scope Guard 越界拦截 · 已阻断合入",
      files: Array.isArray(details.outOfScopeFiles) ? details.outOfScopeFiles : [],
      suggestion: details.suggestion || "请先清理越界文件或点击打回返工，让执行者在允许路径内修正。",
      prefillTag: "越界修改",
      message,
    };
  }
  return {
    kind: "error",
    title: "合入未完成",
    files: [],
    suggestion: details.suggestion || "请核对当前工作区与分支状态后重试。",
    prefillTag: "",
    message,
  };
}

const FILE_STATUS_LABELS = {
  untracked: "新增",
  modified: "修改",
  deleted: "删除",
};

/** 格式化任务级 Token 成本条（复用 P1.3 tokenLedger.getTaskCost 数据结构） */
export function formatTokenCostStrip(taskCost) {
  if (!taskCost) {
    return {
      hasUsage: false,
      tokensText: "0 tokens",
      costText: "¥0.00",
      localText: "",
      warningActive: false,
      warningText: "",
    };
  }
  const symbol = taskCost.symbol || "¥";
  const rc = taskCost.reviewCost || taskCost.delta || {};
  const tokens = Number(rc.totalTokens || 0);
  const cost = Number(rc.cost || 0);
  const localCalls = Number(rc.localSecretary?.calls || 0);
  const costText =
    cost === 0
      ? `${symbol}0.00`
      : cost < 0.01
        ? `${symbol}${cost.toFixed(4)}`
        : `${symbol}${cost.toFixed(2)}`;
  const warningActive = Boolean(taskCost.warning?.active);
  const threshold = Number(taskCost.warning?.threshold || 0);
  return {
    hasUsage: Boolean(rc.hasUsage || tokens > 0 || localCalls > 0),
    tokensText: `${tokens.toLocaleString("en-US")} tokens`,
    costText,
    localText: localCalls > 0 ? `本机智能助手 ${localCalls} 次 · ${symbol}0` : "",
    warningActive,
    warningText: warningActive && threshold > 0
      ? `超阈值 (${threshold.toLocaleString("en-US")})`
      : warningActive ? "超预算预警" : "",
  };
}

/** 汇总实证状态摘要（纯函数，用于徽标与判定渲染） */
export function summarizeReviewState(review = {}) {
  const changedCount = Array.isArray(review.changedFiles) ? review.changedFiles.length : 0;
  const outOfScopeCount = Array.isArray(review.outOfScopeFiles) ? review.outOfScopeFiles.length : 0;
  const scopeAlert = Boolean(review.scopeBlocked || outOfScopeCount > 0);
  const verify = review.lastVerify || null;
  const verifyCmdCount = Array.isArray(review.verifyCommands) ? review.verifyCommands.length : 0;

  let verifyStatus = "none";
  let verifyLabel = "未配置验证命令";
  if (verify) {
    if (verify.allPassed) {
      verifyStatus = "pass";
      verifyLabel = `验证通过 ${verify.passedCount}/${verify.totalCount} · ${verify.durationMs}ms`;
    } else {
      verifyStatus = "fail";
      verifyLabel = `验证失败 ${verify.failedCount}/${verify.totalCount}`;
    }
  } else if (verifyCmdCount > 0) {
    verifyStatus = "pending";
    verifyLabel = `待实跑 ${verifyCmdCount} 条命令`;
  }

  let verdict = "approve";
  if (scopeAlert || verifyStatus === "fail") verdict = "reject";
  else if (verifyStatus === "pending" || changedCount === 0) verdict = "caution";

  const scopeLabel = scopeAlert
    ? `Scope Guard 越界红警 · ${outOfScopeCount} 个文件超出允许路径`
    : (review.allowedPaths?.length ? "Scope Guard 通过 · 改动均在白名单路径内" : "Scope Guard 无越界告警");

  return {
    verdict: review.reviewBrief?.verdict || verdict,
    scopeAlert,
    scopeLabel,
    verifyStatus,
    verifyLabel,
    changedCount,
    totalAdded: Number(review.totalAdded || 0),
    totalDeleted: Number(review.totalDeleted || 0),
  };
}

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

export function createReviewPanel({
  containerEl,
  api,
  onStatus = () => {},
  onLayoutChange = () => {},
  onClose = () => {},
  onMergeApproved = () => {},
  onReworkDispatched = () => {},
} = {}) {
  const changes = createReviewChanges(api);
  const st = {
    taskId: "",
    loading: false,
    error: "",
    review: null,
    verifying: false,
    briefLoading: false,
    draftsLoading: false,
    drafts: null,
    draftError: "",
    merging: false,
    approving: false,
    rejecting: false,
    reworkOpen: false,
    reworkTags: new Set(),
    reworkReason: "",
    reworkError: "",
    feedback: null, // { kind: "conflict"|"scope"|"error"|"success", title, message, files, suggestion, prefillTag }
    reqSeq: 0,
    draftSeq: 0,
  };

  function clear() {
    changes.close();
    st.reqSeq++;
    st.taskId = "";
    st.loading = false;
    st.error = "";
    st.review = null;
    st.verifying = false;
    st.briefLoading = false;
    st.draftsLoading = false;
    st.drafts = null;
    st.draftError = "";
    st.draftSeq += 1;
    st.merging = false;
    st.approving = false;
    st.rejecting = false;
    st.reworkOpen = false;
    st.reworkTags = new Set();
    st.reworkReason = "";
    st.reworkError = "";
    st.feedback = null;
    render();
  }

  async function loadReview(taskId) {
    if (!taskId) {
      clear();
      return;
    }
    const seq = ++st.reqSeq;
    if (st.taskId !== taskId) changes.close();
    st.taskId = taskId;
    st.loading = true;
    st.error = "";
    if (st.review?.taskId !== taskId) {
      st.review = null;
      st.reworkOpen = false;
      st.reworkTags = new Set();
      st.reworkReason = "";
      st.reworkError = "";
      st.feedback = null;
      st.draftsLoading = false;
      st.drafts = null;
      st.draftError = "";
      st.draftSeq += 1;
    }
    render();

    try {
      const res = await api("GET", `/api/tasks/${encodeURIComponent(taskId)}/review`);
      if (seq !== st.reqSeq) return;
      st.loading = false;
      st.review = res.review || null;
      render();
    } catch (err) {
      if (seq !== st.reqSeq) return;
      st.loading = false;
      st.error = err?.message || "加载实证审核数据失败";
      render();
    }
  }

  async function runVerify(commandIndex = null) {
    if (!st.taskId || st.verifying) return;
    const taskId = st.taskId;
    st.verifying = true;
    render();
    onStatus(`正在实跑「${st.review?.title || taskId}」的验证命令…`);
    try {
      const res = await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/verify-commands`, {
        ...(commandIndex !== null ? { commandIndex } : {}),
      });
      if (st.taskId !== taskId) return;
      st.verifying = false;
      if (st.review && res.verifyRun) {
        st.review = { ...st.review, lastVerify: res.verifyRun };
      }
      const vr = res.verifyRun;
      onStatus(
        vr?.allPassed
          ? `验证命令全部通过（${vr.passedCount}/${vr.totalCount}，${vr.durationMs}ms）。`
          : `验证命令未通过（失败 ${vr?.failedCount || 0}/${vr?.totalCount || 0}），请查看右栏实证日志。`
      );
      render();
    } catch (err) {
      if (st.taskId !== taskId) return;
      st.verifying = false;
      onStatus(`实跑验证失败：${err?.message || "未知错误"}`);
      render();
    }
  }

  async function generateBrief() {
    if (!st.taskId || st.briefLoading) return;
    const taskId = st.taskId;
    st.briefLoading = true;
    render();
    onStatus(`正在调用本地智能助手生成「${st.review?.title || taskId}」的 3 点验收简报…`);
    try {
      const res = await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/review-brief`, {});
      if (st.taskId !== taskId) return;
      st.briefLoading = false;
      if (res.review) {
        st.review = res.review;
      } else if (st.review && res.brief) {
        st.review = { ...st.review, reviewBrief: res.brief };
      }
      const engineLabel = res.brief?.engine === "local_slm" ? "本机小模型" : "实证规则引擎";
      onStatus(`已更新 3 点审核简报（${engineLabel}）。`);
      render();
    } catch (err) {
      if (st.taskId !== taskId) return;
      st.briefLoading = false;
      onStatus(`生成审核简报失败：${err?.message || "未知错误"}`);
      render();
    }
  }

  async function generateDeliveryDrafts() {
    if (!st.taskId || st.draftsLoading) return;
    const taskId = st.taskId;
    const seq = ++st.draftSeq;
    st.draftsLoading = true;
    st.draftError = "";
    render();
    try {
      const res = await api("GET", `/api/tasks/${encodeURIComponent(taskId)}/delivery-drafts`);
      if (seq !== st.draftSeq || st.taskId !== taskId) return;
      st.draftsLoading = false;
      st.drafts = {
        commitDrafts: Array.isArray(res.commitDrafts) ? res.commitDrafts : [],
        dailyDigest: res.dailyDigest || null,
        generatedAt: res.generatedAt || "",
      };
      onStatus(`已生成 ${st.drafts.commitDrafts.length} 份 Commit 草案与当日日报；未执行暂存或提交。`);
      render();
    } catch (err) {
      if (seq !== st.draftSeq || st.taskId !== taskId) return;
      st.draftsLoading = false;
      st.draftError = err?.message || "生成 Commit 草案与日报失败";
      render();
    }
  }

  async function copyDraft(text, label, textarea) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(String(text || ""));
      onStatus(`已复制${label}。`);
    } catch {
      textarea?.focus();
      textarea?.select();
      onStatus(`复制${label}失败，已在文本框中全选，请手动复制。`);
    }
  }

  async function submitMerge() {
    if (!st.taskId || st.merging || st.approving || st.rejecting) return;
    const taskId = st.taskId;
    const title = st.review?.title || taskId;
    st.merging = true;
    st.feedback = null;
    render();
    onStatus(`正在合并「${title}」到目标分支…`);
    try {
      const result = await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/merge`, { confirmedBy: "user" });
      if (st.taskId !== taskId) return;
      st.merging = false;
      st.reworkOpen = false;
      st.feedback = {
        kind: "success",
        title: "已合入主分支并标为 ✅ 完成",
        message: result.mergedCommit ? `合并提交 ${String(result.mergedCommit).slice(0, 8)}` : "任务已合入完成。",
        files: [],
        suggestion: "",
        prefillTag: "",
      };
      if (st.review) st.review = { ...st.review, status: "done" };
      render();
      onMergeApproved({ taskId, mode: "merge", result });
    } catch (err) {
      if (st.taskId !== taskId) return;
      st.merging = false;
      st.feedback = formatMergeErrorDetail(err);
      if (st.feedback.kind === "conflict" && st.review) {
        st.review = { ...st.review, status: "merge_conflict" };
      }
      onStatus(`合并拦截：${st.feedback.message}`);
      render();
    }
  }

  async function submitApprove() {
    if (!st.taskId || st.merging || st.approving || st.rejecting) return;
    const taskId = st.taskId;
    const title = st.review?.title || taskId;
    st.approving = true;
    st.feedback = null;
    render();
    onStatus(`正在审批通过「${title}」…`);
    try {
      const result = await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/approve`, {
        summary: st.review?.reviewBrief?.summary || "",
      });
      if (st.taskId !== taskId) return;
      st.approving = false;
      st.reworkOpen = false;
      st.feedback = {
        kind: "success",
        title: "审批通过 · 已标为 ✅ 完成",
        message: "任务进度树与筛选计数已同步更新。",
        files: [],
        suggestion: "",
        prefillTag: "",
      };
      if (st.review) st.review = { ...st.review, status: "done" };
      render();
      onMergeApproved({ taskId, mode: "approve", result });
    } catch (err) {
      if (st.taskId !== taskId) return;
      st.approving = false;
      st.feedback = formatMergeErrorDetail(err);
      onStatus(`审批通过失败：${st.feedback.message}`);
      render();
    }
  }

  async function submitRework() {
    if (!st.taskId || st.merging || st.approving || st.rejecting) return;
    const payload = buildReworkPayload({
      tags: [...st.reworkTags],
      reason: st.reworkReason,
    });
    if (!payload.ok) {
      st.reworkError = payload.error;
      render();
      return;
    }
    const taskId = st.taskId;
    const title = st.review?.title || taskId;
    st.rejecting = true;
    st.reworkError = "";
    st.feedback = null;
    render();
    onStatus(`正在将返工意见回传给「${title}」执行者…`);
    try {
      const result = await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/reject`, {
        tags: payload.tags,
        reason: payload.reason,
        redeliver: true,
      });
      if (st.taskId !== taskId) return;
      st.rejecting = false;
      st.reworkOpen = false;
      st.reworkTags = new Set();
      st.reworkReason = "";
      st.reworkError = "";
      if (st.review) {
        st.review = {
          ...st.review,
          status: "running",
          lastRework: result.rework || null,
          reworkCount: (st.review.reworkCount || 0) + 1,
        };
      }
      st.feedback = {
        kind: "rework",
        title: `已打回第 ${result.rework?.round || 1} 轮返工`,
        message: result.note || "原隔离 Worktree 与历史改动已保留，任务已退回执行中。",
        files: [],
        suggestion: "",
        prefillTag: "",
      };
      render();
      onReworkDispatched({ taskId, rework: result.rework, result });
    } catch (err) {
      if (st.taskId !== taskId) return;
      st.rejecting = false;
      st.reworkError = err?.message || "打回返工失败";
      onStatus(`打回返工失败：${st.reworkError}`);
      render();
    }
  }

  function openReworkWithPrefill(feedback) {
    st.reworkOpen = true;
    st.reworkError = "";
    if (feedback?.prefillTag) st.reworkTags.add(feedback.prefillTag);
    if (feedback?.files?.length && !st.reworkReason.trim()) {
      st.reworkReason = `请处理以下文件：${feedback.files.join("、")}`;
    }
    render();
  }

  function render() {
    if (!containerEl) return;
    containerEl.replaceChildren();
    if (!st.taskId) {
      containerEl.hidden = true;
      onLayoutChange();
      return;
    }
    containerEl.hidden = false;

    const card = el("section", "review-panel");
    card.dataset.reviewTaskId = st.taskId;
    if (st.review?.status === "pending_review") {
      card.dataset.flowReviewTarget = st.taskId;
    }

    const head = el("header", "review-panel-head");
    const titleWrap = el("div", "review-panel-title-wrap");
    const anchorDot = el("span", "review-flow-anchor");
    anchorDot.setAttribute("aria-hidden", "true");
    const titleEl = el("strong", "review-panel-title", `实证审核 · ${st.review?.title || st.taskId}`);
    titleWrap.append(anchorDot, titleEl);

    const headActions = el("div", "review-panel-actions");
    const refreshBtn = el("button", "btn btn-ghost btn-xs", "刷新");
    refreshBtn.type = "button";
    refreshBtn.title = "重新采集工作区真实 Git 变更与 Token 成本";
    refreshBtn.disabled = st.loading;
    refreshBtn.addEventListener("click", () => loadReview(st.taskId));

    const closeBtn = el("button", "btn btn-ghost btn-xs", "✕");
    closeBtn.type = "button";
    closeBtn.title = "关闭实证审核区";
    closeBtn.addEventListener("click", () => {
      clear();
      onClose();
    });
    headActions.append(refreshBtn, closeBtn);
    head.append(titleWrap, headActions);
    card.append(head);

    if (st.loading && !st.review) {
      card.append(el("div", "review-empty", "正在采集 Git 改动、Scope Guard 与 Token 成本…"));
      containerEl.append(card);
      onLayoutChange();
      return;
    }

    if (st.error && !st.review) {
      card.append(el("div", "review-empty is-error", st.error));
      containerEl.append(card);
      onLayoutChange();
      return;
    }

    const review = st.review;
    if (!review) {
      containerEl.append(card);
      onLayoutChange();
      return;
    }

    const summary = summarizeReviewState(review);
    const metaRow = el("div", "review-meta-row");
    if (review.branch) metaRow.append(el("span", "review-chip", `分支 ${review.branch}`));
    metaRow.append(
      el("span", "review-chip", review.workDirSource === "worktree" ? "隔离 Worktree" : "工程根目录")
    );
    metaRow.append(
      el("span", "review-chip", `${summary.changedCount} 文件  +${summary.totalAdded} / -${summary.totalDeleted}`)
    );
    card.append(metaRow);

    // 1. Scope Guard 越界红警条
    const scopeBox = el("div", `review-scope-banner ${summary.scopeAlert ? "is-danger" : "is-ok"}`);
    scopeBox.append(el("strong", "", summary.scopeAlert ? "⚠ Scope Guard 越界红警" : "✓ 路径边界校验"));
    scopeBox.append(el("span", "", summary.scopeLabel));
    if (summary.scopeAlert && review.outOfScopeFiles?.length) {
      const list = el("div", "review-scope-files");
      for (const fp of review.outOfScopeFiles.slice(0, 8)) {
        const isForbid = review.forbiddenHits?.includes(fp);
        list.append(el("code", isForbid ? "is-forbidden" : "", `${isForbid ? "禁区: " : ""}${fp}`));
      }
      scopeBox.append(list);
    }
    card.append(scopeBox);

    // 2. 改动文件清单，差异只在独立窗口显示
    const filesSec = el("div", "review-section");
    const filesHead = el("div", "review-sec-head");
    filesHead.append(
      el("span", "review-sec-title", `文件变更实证 (${review.fileStats?.length || 0})`),
      el("span", "review-sec-sub", `+${summary.totalAdded} / -${summary.totalDeleted}`)
    );
    const showChanges = el("button", "btn btn-xs btn-primary", "查看改动");
    showChanges.type = "button";
    showChanges.dataset.changesTask = st.taskId;
    showChanges.setAttribute("aria-haspopup", "dialog");
    showChanges.addEventListener("click", () => changes.open(review.taskId));
    filesHead.append(showChanges);
    filesHead.classList.add("review-files-head");
    filesSec.append(filesHead);

    if (!review.isGitRepo) {
      filesSec.append(el("div", "review-empty", "当前工作目录非 Git 仓库，无法采集文件级 Diff。"));
    } else if (!review.fileStats?.length) {
      filesSec.append(el("div", "review-empty", "当前工作区相对基线暂无文件改动。"));
    } else {
      const fileList = el("div", "review-file-list");
      for (const f of review.fileStats) {
        const row = el("button", f.outOfScope ? "review-file-row is-oos" : "review-file-row");
        row.setAttribute("aria-haspopup", "dialog");
        row.type = "button";
        row.dataset.reviewFile = f.path;
        row.title = `在独立窗口查看 ${f.path} 的改动`;

        const left = el("span", "review-file-name");
        left.append(el("span", `review-file-tag is-${f.status || "modified"}`, FILE_STATUS_LABELS[f.status] || "修改"));
        left.append(el("span", "review-file-path", f.path));

        row.append(left, fileStats(f));
        row.addEventListener("click", () => changes.open(review.taskId, f.path));
        fileList.append(row);
      }
      filesSec.append(fileList);
    }
    card.append(filesSec);

    // 3. verifyCommands 一键实跑区
    const verifySec = el("div", "review-section");
    const verifyHead = el("div", "review-sec-head");
    verifyHead.append(
      el("span", "review-sec-title", "verifyCommands 实跑验证"),
      el("span", `review-verify-pill is-${summary.verifyStatus}`, summary.verifyLabel)
    );
    verifySec.append(verifyHead);

    if (!review.verifyCommands?.length) {
      verifySec.append(el("div", "review-empty", "当前任务契约未声明 verifyCommands。"));
    } else {
      const cmdList = el("div", "review-cmd-list");
      review.verifyCommands.forEach((cmd, idx) => {
        const row = el("div", "review-cmd-row");
        row.append(el("code", "review-cmd-text", cmd));
        if (review.verifyCommands.length > 1) {
          const singleBtn = el("button", "btn btn-ghost btn-xs", "▶");
          singleBtn.type = "button";
          singleBtn.title = `单独运行：${cmd}`;
          singleBtn.disabled = st.verifying;
          singleBtn.addEventListener("click", () => runVerify(idx));
          row.append(singleBtn);
        }
        cmdList.append(row);
      });
      verifySec.append(cmdList);

      const runAllBtn = el("button", "btn btn-xs btn-primary review-run-verify-btn", st.verifying ? "正在实跑验证…" : "▶ 一键实跑验证");
      runAllBtn.type = "button";
      runAllBtn.id = "btn-review-run-verify";
      runAllBtn.disabled = st.verifying;
      runAllBtn.addEventListener("click", () => runVerify(null));
      verifySec.append(runAllBtn);

      if (review.lastVerify?.results?.length) {
        const resList = el("div", "review-verify-results");
        for (const r of review.lastVerify.results) {
          const item = el("details", `review-verify-item ${r.ok ? "is-pass" : "is-fail"}`);
          if (!r.ok) item.open = true;
          const sum = el("summary", "review-verify-sum");
          sum.append(
            el("span", "", `${r.ok ? "✓" : "✕"} ${r.command}`),
            el("span", "review-verify-meta", `exit ${r.exitCode} · ${r.durationMs}ms`)
          );
          item.append(sum);
          if (r.stdout) item.append(el("pre", "review-verify-out", r.stdout));
          if (r.stderr) item.append(el("pre", "review-verify-err", r.stderr));
          if (!r.stdout && !r.stderr) item.append(el("div", "review-empty", "命令无终端输出。"));
          item.addEventListener("toggle", () => onLayoutChange());
          resList.append(item);
        }
        verifySec.append(resList);
      }
    }
    card.append(verifySec);

    // 4. 本机智能助手 3 点验收简报
    const briefSec = el("div", "review-section review-brief-box");
    const briefHead = el("div", "review-sec-head");
    const briefTitle = el("span", "review-sec-title", "智能助手 3 点验收简报");
    const briefBtn = el(
      "button",
      "btn btn-xs",
      st.briefLoading ? "生成中…" : (review.reviewBrief ? "刷新简报" : "生成简报")
    );
    briefBtn.type = "button";
    briefBtn.id = "btn-review-gen-brief";
    briefBtn.disabled = st.briefLoading;
    briefBtn.addEventListener("click", () => generateBrief());
    briefHead.append(briefTitle, briefBtn);
    briefSec.append(briefHead);

    if (review.reviewBrief?.points?.length) {
      const brief = review.reviewBrief;
      const vm = VERDICT_META[brief.verdict] || VERDICT_META.caution;
      const badges = el("div", "review-brief-badges");
      badges.append(el("span", `review-verdict-pill ${vm.cls}`, vm.label));
      badges.append(
        el(
          "span",
          "review-engine-pill",
          brief.engine === "local_slm"
            ? `本机模型${brief.latencyMs ? ` · ${brief.latencyMs}ms` : ""}`
            : "实证规则"
        )
      );
      briefSec.append(badges);

      const ol = el("ol", "review-brief-points");
      for (const pt of brief.points.slice(0, 3)) {
        ol.append(el("li", "", pt));
      }
      briefSec.append(ol);
    } else {
      briefSec.append(
        el("div", "review-empty", "点击「生成简报」，由本机智能助手基于真实 Diff、越界检查与验证日志提炼 3 点验收要点。")
      );
    }
    card.append(briefSec);

    // 5. P6.7 分组 Commit 草案与当日工程日报（只读生成，页面内编辑与复制）
    const draftSec = el("div", "review-section review-delivery-drafts");
    const draftHead = el("div", "review-sec-head");
    const draftBtn = el(
      "button",
      "btn btn-xs",
      st.draftsLoading ? "生成中…" : (st.drafts ? "刷新草案与日报" : "生成 Commit 草案与日报")
    );
    draftBtn.type = "button";
    draftBtn.id = "btn-review-delivery-drafts";
    draftBtn.disabled = st.draftsLoading;
    draftBtn.addEventListener("click", generateDeliveryDrafts);
    draftHead.append(el("span", "review-sec-title", "分组 Commit 草案与当日日报"), draftBtn);
    draftSec.append(draftHead);
    draftSec.append(el("div", "review-draft-hint", "草案可直接编辑、复制；系统不会自动暂存或 Commit。"));

    if (st.draftError) {
      draftSec.append(el("div", "review-empty is-error", st.draftError));
    } else if (st.draftsLoading && !st.drafts) {
      draftSec.append(el("div", "review-empty", "正在汇总真实改动、验证、审批与当日 Token 账本…"));
    } else if (st.drafts) {
      const commitList = el("div", "review-commit-draft-list");
      if (!st.drafts.commitDrafts.length) {
        commitList.append(el("div", "review-empty", "当前工作区暂无文件改动，未生成 Commit 草案。"));
      }
      st.drafts.commitDrafts.forEach((draft, index) => {
        const item = el("article", "review-commit-draft");
        const itemHead = el("div", "review-draft-item-head");
        itemHead.append(el("strong", "", `${draft.module} · ${draft.type}`));
        const copyBtn = el("button", "btn btn-ghost btn-xs", "复制 Commit");
        copyBtn.type = "button";
        const textarea = el("textarea", "review-draft-textarea review-commit-textarea");
        textarea.rows = 12;
        textarea.spellcheck = false;
        textarea.value = draft.message || "";
        textarea.setAttribute("aria-label", `${draft.module} 模块 Commit 草案，可编辑`);
        textarea.addEventListener("input", () => {
          if (st.drafts?.commitDrafts[index]) st.drafts.commitDrafts[index].message = textarea.value;
        });
        copyBtn.addEventListener("click", () => copyDraft(textarea.value, `${draft.module} 模块 Commit 草案`, textarea));
        itemHead.append(copyBtn);
        item.append(itemHead, textarea);
        commitList.append(item);
      });
      draftSec.append(commitList);

      if (st.drafts.dailyDigest) {
        const dailyBox = el("article", "review-daily-digest");
        const dailyHead = el("div", "review-draft-item-head");
        dailyHead.append(el("strong", "", `当日工程日报 · ${st.drafts.dailyDigest.date || "今天"}`));
        const dailyCopy = el("button", "btn btn-ghost btn-xs", "复制日报");
        dailyCopy.type = "button";
        const dailyText = el("textarea", "review-draft-textarea review-daily-textarea");
        dailyText.rows = 16;
        dailyText.spellcheck = false;
        dailyText.value = st.drafts.dailyDigest.markdown || "";
        dailyText.setAttribute("aria-label", "当日工程日报 Markdown，可编辑");
        dailyText.addEventListener("input", () => {
          if (st.drafts?.dailyDigest) st.drafts.dailyDigest.markdown = dailyText.value;
        });
        dailyCopy.addEventListener("click", () => copyDraft(dailyText.value, "当日工程日报", dailyText));
        dailyHead.append(dailyCopy);
        dailyBox.append(dailyHead, dailyText);
        draftSec.append(dailyBox);
      }
    } else {
      draftSec.append(el("div", "review-empty", "点击生成后按模块汇总 Commit message，并生成当日工程日报。"));
    }
    card.append(draftSec);

    // 6. 任务级真实 Token 成本条
    const costInfo = formatTokenCostStrip(review.taskCost);
    const costStrip = el("div", `review-cost-strip ${costInfo.warningActive ? "is-warn" : ""}`);
    costStrip.append(el("span", "review-cost-label", "任务成本"));
    const costVals = el("div", "review-cost-vals");
    costVals.append(el("strong", "", `${costInfo.tokensText} · ${costInfo.costText}`));
    if (costInfo.localText) costVals.append(el("span", "review-cost-sub", costInfo.localText));
    if (costInfo.warningActive) costVals.append(el("span", "review-cost-warn", costInfo.warningText));
    costStrip.append(costVals);
    card.append(costStrip);

    // 6. 最近一轮返工记录摘要（若有）
    if (review.lastRework) {
      const rw = review.lastRework;
      const rwBox = el("div", "review-last-rework");
      rwBox.append(el("strong", "", `↩ 第 ${rw.round || 1} 轮返工意见`));
      if (rw.tags?.length) {
        const tagRow = el("div", "review-rework-tag-list");
        for (const tag of rw.tags) tagRow.append(el("span", "review-rework-tag-pill", tag));
        rwBox.append(tagRow);
      }
      if (rw.reason) rwBox.append(el("div", "review-last-rework-text", rw.reason));
      card.append(rwBox);
    }

    // 7. 原位合入冲突 / 越界拦截 / 完成反馈条（不丢失当前审核上下文）
    if (st.feedback) {
      const fb = st.feedback;
      const fbCls = fb.kind === "success"
        ? "is-success"
        : fb.kind === "rework"
          ? "is-rework"
          : "is-danger";
      const fbBox = el("div", `review-feedback-banner ${fbCls}`);
      fbBox.setAttribute("role", fbCls === "is-danger" ? "alert" : "status");
      fbBox.append(el("strong", "", fb.title));
      if (fb.message) fbBox.append(el("div", "review-feedback-msg", fb.message));
      if (fb.files?.length) {
        const fl = el("div", "review-scope-files");
        for (const fp of fb.files.slice(0, 10)) fl.append(el("code", "is-forbidden", fp));
        fbBox.append(fl);
      }
      if (fb.suggestion) fbBox.append(el("div", "review-feedback-suggest", fb.suggestion));
      if (fb.kind === "conflict" || fb.kind === "scope") {
        const prefillBtn = el("button", "btn btn-xs btn-warn review-prefill-rework", "带入返工意见 ↩");
        prefillBtn.type = "button";
        prefillBtn.addEventListener("click", () => openReworkWithPrefill(fb));
        fbBox.append(prefillBtn);
      }
      card.append(fbBox);
    }

    // 8. P4.3 验收合入 & 打回返工闭环操作区（严格留在右侧审批中心）
    const canDecide = ["pending_review", "merge_conflict", "verify_failed"].includes(review.status);
    if (canDecide) {
      const loopSec = el("div", "review-section review-loop-actions");
      const busy = st.merging || st.approving || st.rejecting;
      const btnRow = el("div", "review-decision-row");

      if (review.status === "pending_review" && (review.branch || review.runId)) {
        const mergeBtn = el(
          "button",
          "btn btn-xs btn-primary review-btn-merge",
          st.merging ? "正在合并…" : "✅ 确认合并 → 完成"
        );
        mergeBtn.type = "button";
        mergeBtn.id = "btn-review-merge";
        mergeBtn.disabled = busy;
        mergeBtn.addEventListener("click", submitMerge);
        btnRow.append(mergeBtn);
      }

      if (review.status === "pending_review") {
        const approveBtn = el(
          "button",
          `btn btn-xs ${review.branch || review.runId ? "" : "btn-primary"} review-btn-approve`.trim(),
          st.approving ? "正在审批…" : "审批通过 → ✅ 完成"
        );
        approveBtn.type = "button";
        approveBtn.id = "btn-review-approve";
        approveBtn.disabled = busy;
        approveBtn.addEventListener("click", submitApprove);
        btnRow.append(approveBtn);
      }

      const rejectToggle = el(
        "button",
        `btn btn-xs btn-warn review-btn-reject${st.reworkOpen ? " is-open" : ""}`,
        st.reworkOpen ? "收起返工表单" : "↩ 打回返工"
      );
      rejectToggle.type = "button";
      rejectToggle.id = "btn-review-rework-toggle";
      rejectToggle.disabled = busy;
      rejectToggle.setAttribute("aria-expanded", String(st.reworkOpen));
      rejectToggle.addEventListener("click", () => {
        st.reworkOpen = !st.reworkOpen;
        st.reworkError = "";
        render();
      });
      btnRow.append(rejectToggle);
      loopSec.append(btnRow);

      if (st.reworkOpen) {
        const form = el("div", "review-rework-form");
        form.append(el("div", "review-rework-hint", "选择返工标签或填写修改要点（将保留原隔离 Worktree 与历史改动）："));

        const tagsWrap = el("div", "review-rework-tags");
        for (const tag of REWORK_QUICK_TAGS) {
          const active = st.reworkTags.has(tag);
          const chip = el("button", `review-tag-chip${active ? " is-selected" : ""}`, tag);
          chip.type = "button";
          chip.dataset.reworkTag = tag;
          chip.setAttribute("aria-pressed", String(active));
          chip.disabled = busy;
          chip.addEventListener("click", () => {
            if (st.reworkTags.has(tag)) st.reworkTags.delete(tag);
            else st.reworkTags.add(tag);
            st.reworkError = "";
            render();
          });
          tagsWrap.append(chip);
        }
        form.append(tagsWrap);

        const textarea = document.createElement("textarea");
        textarea.id = "review-rework-reason";
        textarea.className = "review-rework-input";
        textarea.rows = 3;
        textarea.maxLength = 1200;
        textarea.placeholder = "补充具体返工意见（例如：修复边界条件、清理 docs/ 越界改动、补充单元测试）…";
        textarea.value = st.reworkReason;
        textarea.disabled = busy;
        textarea.addEventListener("input", () => {
          st.reworkReason = textarea.value;
          st.reworkError = "";
        });
        form.append(textarea);

        if (st.reworkError) {
          form.append(el("div", "review-empty is-error", st.reworkError));
        }

        const formActions = el("div", "review-rework-actions");
        const submitBtn = el(
          "button",
          "btn btn-xs btn-warn",
          st.rejecting ? "正在回传返工意见…" : "确认打回返工 ↩"
        );
        submitBtn.type = "button";
        submitBtn.id = "btn-review-rework-submit";
        submitBtn.disabled = busy;
        submitBtn.addEventListener("click", submitRework);

        const cancelBtn = el("button", "btn btn-ghost btn-xs", "取消");
        cancelBtn.type = "button";
        cancelBtn.disabled = busy;
        cancelBtn.addEventListener("click", () => {
          st.reworkOpen = false;
          st.reworkError = "";
          render();
        });
        formActions.append(submitBtn, cancelBtn);
        form.append(formActions);
        loopSec.append(form);
      }

      card.append(loopSec);
    }

    containerEl.append(card);
    onLayoutChange();
  }

  function handleSseEvent(type, payload = {}) {
    if (!st.taskId || !payload) return;
    if (payload.taskId && payload.taskId !== st.taskId) return;
    if (type === "task.verify_commands" && payload.verifyRun && st.review) {
      st.review = { ...st.review, lastVerify: payload.verifyRun };
      render();
      return;
    }
    if (type === "task.review_brief" && payload.brief && st.review) {
      st.review = { ...st.review, reviewBrief: payload.brief };
      render();
      return;
    }
    if (type === "task.rejected_rework" && payload.rework && st.review) {
      st.review = {
        ...st.review,
        status: payload.task?.status || "running",
        lastRework: payload.rework,
      };
      render();
      return;
    }
    if (type === "workspace.telemetry" && payload.tasks?.[st.taskId]) {
      loadReview(st.taskId);
    }
  }

  return {
    openChanges: changes.open,
    setTask: loadReview,
    refresh: () => (st.taskId ? loadReview(st.taskId) : Promise.resolve()),
    clear,
    handleSseEvent,
    getTaskId: () => st.taskId,
  };
}
