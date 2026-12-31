import { node, button, fmtMoney } from "./dom.js";
import { createReviewChanges, fileStats } from "./review-changes.js";
export { parseDiffLines } from "./review-changes.js";

export const VERDICT_META = {
  approve: { label: "建议合入", cls: "is-approve" },
  caution: { label: "建议复核", cls: "is-caution" },
  reject: { label: "阻断合入", cls: "is-reject" },
};

export const REWORK_QUICK_TAGS = ["功能未达标", "测试未通过", "越界修改", "合并冲突", "补充边界校验", "代码需重构"];

export const clampSwipeRatio = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 50;
};

export function computeWordDiffSegments(beforeText = "", afterText = "") {
  const tok = (t) => String(t || "").match(/[\u4e00-\u9fff\u3400-\u4dbf]|[A-Za-z0-9_'-]+|\s+|[^\s]/g) || [];
  const a = tok(beforeText), b = tok(afterText);
  if (!a.length && !b.length) return [];
  const m = a.length, n = b.length;
  if (m * n > 20000) return [...(m ? [{ kind: "del", text: a.join("") }] : []), ...(n ? [{ kind: "add", text: b.join("") }] : [])];
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  const push = (kind, text) => { if (out.length && out[out.length - 1].kind === kind) out[out.length - 1].text += text; else out.push({ kind, text }); };
  while (i < m && j < n) {
    if (a[i] === b[j]) { push("eq", a[i++]); j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) push("del", a[i++]);
    else push("add", b[j++]);
  }
  while (i < m) push("del", a[i++]);
  while (j < n) push("add", b[j++]);
  return out;
}

export function buildCreativeDecisionPayload({ creativeApplyMode = "overwrite_with_backup", resolvedAnnotationIds = [], basePayload = {} } = {}) {
  const mode = creativeApplyMode === "save_as_new_version" ? "save_as_new_version" : "overwrite_with_backup";
  const ids = [...new Set((Array.isArray(resolvedAnnotationIds) ? resolvedAnnotationIds : []).map((x) => String(x || "").trim()).filter(Boolean))];
  return { ...basePayload, creativeApplyMode: mode, resolvedAnnotationIds: ids };
}

export function buildReworkPayload({ tags = [], reason = "" } = {}) {
  const cleanTags = [...new Set((Array.isArray(tags) ? tags : []).map((t) => String(t ?? "").trim()).filter(Boolean))].slice(0, 8);
  const cleanReason = String(reason ?? "").trim();
  if (!cleanTags.length && !cleanReason) {
    return { ok: false, tags: [], reason: "", error: "请选择至少一个返工标签或填写具体修改要点" };
  }
  return { ok: true, tags: cleanTags, reason: cleanReason, error: "" };
}

export function formatMergeErrorDetail(err) {
  const details = err?.details || err || {};
  const code = String(details.code || "");
  const message = String(err?.message || details.error || "合并操作未通过");
  if (code === "CONTENT_CONFLICT" || code === "MERGE_CONFLICT" || details.conflict) {
    return {
      kind: "conflict",
      title: "内容冲突 · 主分支保持原状",
      files: Array.isArray(details.conflictFiles) ? details.conflictFiles : [],
      suggestion: details.suggestion || "请核对冲突文件并在隔离分支解决，或直接打回返工交由执行者处理。",
      prefillTag: "合并冲突",
      message,
    };
  }
  const reason = {
    TARGET_WORKTREE_DIRTY: ["dirty", "本地修改与合入文件重叠"],
    UNTRACKED_OVERWRITE: ["dirty", "未跟踪文件会被覆盖"],
    GIT_INDEX_LOCKED: ["locked", "Git 索引已锁定"],
    MERGE_BUSY: ["locked", "工程正在合并"],
    MERGE_ALREADY_IN_PROGRESS: ["locked", "请先完成已有 Git 操作"],
    MERGE_VERIFY_FAILED: ["verify", "候选合并验证失败"],
    STALE_TARGET_HEAD: ["stale", "目标分支已变化"],
    STALE_SOURCE_HEAD: ["stale", "任务分支或工作区已变化"],
  }[code];
  if (reason) return {
    kind: reason[0], title: reason[1], files: details.paths || [],
    suggestion: details.tests?.find(t => !t.ok)?.stderr || details.suggestion || "",
    transactionId: details.manual ? null : details.transactionId, message,
  };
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
  return { kind: "error", title: "合入未完成", files: [], suggestion: details.suggestion || "请核对当前工作区与分支状态后重试。", prefillTag: "", message };
}

const FILE_STATUS_LABELS = {
  untracked: "新增",
  modified: "修改",
  deleted: "删除",
};

export function formatTokenCostStrip(taskCost) {
  if (!taskCost) return { hasUsage: false, tokensText: "0 tokens", costText: "¥0.00", localText: "", warningActive: false, warningText: "" };
  const symbol = taskCost.symbol || "¥", rc = taskCost.reviewCost || taskCost.delta || {};
  const tokens = Number(rc.totalTokens || 0), cost = Number(rc.cost || 0), localCalls = Number(rc.localSecretary?.calls || 0);
  const costText = fmtMoney(cost, symbol);
  const warningActive = Boolean(taskCost.warning?.active), threshold = Number(taskCost.warning?.threshold || 0);
  return {
    hasUsage: Boolean(rc.hasUsage || tokens > 0 || localCalls > 0),
    tokensText: `${tokens.toLocaleString("en-US")} tokens`,
    costText,
    localText: localCalls > 0 ? `本机智能助手 ${localCalls} 次 · ${symbol}0` : "",
    warningActive,
    warningText: warningActive && threshold > 0 ? `超阈值 (${threshold.toLocaleString("en-US")})` : warningActive ? "超预算预警" : "",
  };
}

export function summarizeReviewState(review = {}) {
  const changedCount = Array.isArray(review.changedFiles) ? review.changedFiles.length : 0;
  const outOfScopeCount = Array.isArray(review.outOfScopeFiles) ? review.outOfScopeFiles.length : 0;
  const scopeAlert = Boolean(review.scopeBlocked || outOfScopeCount > 0);
  const verify = review.lastVerify || (review.precheck?.status === "passed" && review.precheck.checks?.verify?.allPassed && review.precheck.checks.verify);
  const commands = Array.isArray(review.verifyCommands) ? review.verifyCommands : [];
  const verifyCmdCount = commands.length;
  const currentPlan = review.verificationPlan || null;
  const actualPlan = verify?.verificationPlan || null;
  const resultsMatch = !Array.isArray(verify?.results) || verify.results.every((result, index) => result?.command === commands[index]);
  const contractCommands = Array.isArray(review.contractVerifyCommands) ? review.contractVerifyCommands : [];
  const fullCoversTargeted = actualPlan?.scope === "full" && currentPlan?.scope === "targeted" &&
    actualPlan.commands?.length === contractCommands.length && actualPlan.commands.every((command, index) => command === contractCommands[index]);
  const legacyCountUnknown = verifyCmdCount === 0 && !currentPlan;
  const planMatches = legacyCountUnknown || (resultsMatch && (!verify || verify.totalCount === verifyCmdCount)) || fullCoversTargeted;
  let verifyStatus = "none", verifyLabel = "未配置验证命令";
  if (verify?.allPassed && (verify.failedCount || verify.results?.some(r => !r.ok) || verify.partial || verify.aborted || !verify.totalCount || verify.passedCount !== verify.totalCount || !planMatches)) {
    verifyStatus = "pending";
    verifyLabel = currentPlan?.scope === "full" ? "待全量验证" : "待完整验证";
  } else if (verify) {
    verifyStatus = verify.allPassed ? "pass" : "fail";
    const scopeLabel = actualPlan?.scope === "targeted" ? "定向" : actualPlan?.scope === "full" ? "全量" : "验证";
    verifyLabel = verify.allPassed
      ? `${scopeLabel}通过 ${verify.passedCount}/${verify.totalCount}${actualPlan?.fullDeferred ? " · 阶段全量待执行" : ` · ${verify.durationMs}ms`}`
      : `${scopeLabel}失败 ${verify.failedCount}/${verify.totalCount}`;
  } else if (verifyCmdCount > 0) {
    verifyStatus = "pending";
    verifyLabel = currentPlan?.reason === "phase_gate" ? "阶段收口全量验证"
      : currentPlan?.reason === "phase_node" ? "阶段节点全量验证"
        : currentPlan?.scope === "full" ? `待全量实跑 ${verifyCmdCount} 条命令`
          : currentPlan?.fullDeferred ? `待定向实跑 ${verifyCmdCount} 条命令`
            : `待实跑 ${verifyCmdCount} 条命令`;
  }
  const verdict = (scopeAlert || verifyStatus === "fail" || review.precheck?.status === "failed" || review.reviewBrief?.verdict === "reject") ? "reject" : (verifyStatus !== "pass" || !changedCount || review.precheck?.status === "running") ? "caution" : "approve";
  const scopeLabel = scopeAlert
    ? `Scope Guard 越界红警 · ${outOfScopeCount} 个文件超出允许路径`
    : (review.allowedPaths?.length ? "Scope Guard 通过 · 改动均在白名单路径内" : "Scope Guard 无越界告警");
  return { verdict: verdict === "approve" ? review.reviewBrief?.verdict || verdict : verdict, scopeAlert, scopeLabel, verifyStatus, verifyLabel, changedCount, totalAdded: Number(review.totalAdded || 0), totalDeleted: Number(review.totalDeleted || 0) };
}

const el = (tag, cls, text, attrs) => Object.assign(node(tag, cls, text), attrs);
const mkBtn = (cls, text, action, attrs) => Object.assign(button(text, action, cls), attrs);

export function formatVerifyFailure(result = {}) {
  const command = String(result.command ?? "");
  const exitCode = result.exitCode ?? "unknown";
  const stdout = String(result.stdout ?? "");
  const stderr = String(result.stderr ?? "");
  const sections = [`$ ${command}`, `exit code: ${exitCode}`];
  if (stdout) sections.push(`--- stdout ---\n${stdout}`);
  if (stderr) sections.push(`--- stderr ---\n${stderr}`);
  if (!stdout && !stderr) sections.push("命令无终端输出。");
  return sections.join("\n\n");
}

export function createReviewPanel({
  containerEl,
  api, workspace,
  onStatus = () => {},
  onLayoutChange = () => {},
  onClose = () => {},
  onMergeApproved = () => {},
  onReworkDispatched = () => {},
} = {}) {
  const changes = createReviewChanges(api, workspace);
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
    feedback: null,
    reqSeq: 0,
    draftSeq: 0,
    cDocIdx: 0,
    cImgIdx: 0,
    imgMode: "swipe",
    swipePct: 50,
    checkedAnns: new Set(),
    creativeApplyMode: "overwrite_with_backup",
  };

  const resetTaskState = () => Object.assign(st, { review: null, reworkOpen: false, reworkTags: new Set(), reworkReason: "", reworkError: "", feedback: null, draftsLoading: false, drafts: null, draftError: "", draftSeq: st.draftSeq + 1, cDocIdx: 0, cImgIdx: 0, swipePct: 50, checkedAnns: new Set(), creativeApplyMode: "overwrite_with_backup" });

  function clear() {
    changes.close();
    st.reqSeq++;
    Object.assign(st, { taskId: "", loading: false, error: "", verifying: false, briefLoading: false, merging: false, approving: false, rejecting: false });
    resetTaskState();
    render();
  }

  async function loadReview(taskId) {
    if (!taskId) return clear();
    const seq = ++st.reqSeq;
    if (st.taskId !== taskId) changes.close();
    if (st.taskId !== taskId) st.merging = st.approving = false;
    Object.assign(st, { taskId, loading: true, error: "" });
    if (st.review?.taskId !== taskId) resetTaskState();
    render();
    try {
      const res = await api("GET", `/api/tasks/${encodeURIComponent(taskId)}/review`);
      if (seq !== st.reqSeq) return;
      Object.assign(st, { loading: false, review: res.review || null });
      const tx = st.review?.mergeTransaction;
      if (tx?.code && !st.feedback && st.review.status !== "done") st.feedback = formatMergeErrorDetail(tx);
      render();
    } catch (err) {
      if (seq !== st.reqSeq) return;
      Object.assign(st, { loading: false, error: err?.message || "加载实证审核数据失败" });
      render();
    }
  }

  async function runVerify(commandIndex = null, { full = false } = {}) {
    if (!st.taskId || st.verifying) return;
    const taskId = st.taskId;
    st.verifying = true;
    render();
    onStatus(`正在${full ? "全量" : ""}实跑「${st.review?.title || taskId}」的验证命令…`);
    try {
      const res = await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/verify-commands`, {
        ...(commandIndex !== null ? { commandIndex } : {}),
        ...(full ? { full: true } : {}),
      });
      if (st.taskId !== taskId) return;
      st.verifying = false;
      if (st.review && res.verifyRun) {
        st.review = { ...st.review, lastVerify: res.verifyRun, reviewBrief: null };
      }
      const vr = res.verifyRun;
      const scope = vr?.verificationPlan?.scope === "targeted" ? "定向" : "全量";
      onStatus(
        vr?.partial && vr.allPassed ? "单条通过，仍需跑完当前验证计划" : vr?.allPassed
          ? `${scope}验证通过（${vr.passedCount}/${vr.totalCount}，${vr.durationMs}ms）${vr.verificationPlan?.fullDeferred ? "；全量测试延期到阶段收口" : ""}。`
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

  function selectVerifyFailureForManualCopy(text) {
    const textarea = el("textarea", "review-copy-fallback", "", { value: text, readOnly: true });
    textarea.setAttribute("aria-label", "失败报错，已全选，请手动复制");
    textarea.addEventListener("blur", () => textarea.remove(), { once: true });
    document.body.append(textarea);
    textarea.focus();
    textarea.select();
  }

  async function copyVerifyFailure(result, copyButton) {
    const text = formatVerifyFailure(result);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      copyButton.textContent = "已复制";
      onStatus("已复制失败报错。");
      const timer = setTimeout(() => { copyButton.textContent = "复制报错"; }, 1500);
      timer.unref?.();
    } catch {
      selectVerifyFailureForManualCopy(text);
      onStatus("剪贴板不可用，报错已全选，请按 Ctrl/⌘+C 手动复制。");
    }
  }

  async function resolveConflicts() {
    const taskId = st.taskId;
    const dialog = el("dialog", "ps-merge-editor");
    const title = el("strong", "ps-merge-title", "隔离试合");
    const note = el("p", "ps-merge-note", "正在核对冲突文件…");
    const input = el("textarea", "", "", { spellcheck: false, readOnly: true, hidden: true });
    input.setAttribute("aria-label", "解决后的完整文件内容");
    const footer = el("div", "ps-merge-footer");
    const controls = el("div", "review-decision-row");
    const close = mkBtn("btn btn-xs", "关闭", () => dialog.close());
    footer.append(controls, close);
    dialog.append(title, note, input, footer);
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
    const active = () => dialog.open && st.taskId === taskId;
    const tool = (name, args) => api("POST", "/api/secretary/merge-tools/merge." + name, args);
    async function prepareFresh() {
      note.classList.remove("is-error");
      note.textContent = "正在重新创建隔离试合工作区…";
      input.hidden = true;
      await show(await tool("prepare", { taskId }));
    }
    async function run(action) {
      if (!active()) return;
      controls.inert = true;
      try {
        note.classList.remove("is-error");
        await action();
      } catch (err) {
        note.textContent = err.message;
        note.classList.add("is-error");
        if (!input.value) input.hidden = true;
        if (input.hidden) {
          controls.replaceChildren(mkBtn("btn btn-xs btn-primary", "🔄 重新试合", () => run(prepareFresh)));
        }
      } finally {
        controls.inert = false;
      }
    }
    async function show(tx) {
      if (!active()) return;
      const ref = { taskId, transactionId: tx.transactionId };
      const path = tx.conflictFiles[0];
      controls.replaceChildren();
      if (!path) {
        input.hidden = true;
        input.value = "";
        title.textContent = "冲突已处理";
        note.textContent = "验证通过后还需人工确认合并。";
        controls.append(mkBtn("btn btn-xs btn-primary", "验证候选提交", () => run(async () => {
          note.textContent = "正在检查范围、密钥并运行测试…";
          const verified = await tool("verify", ref);
          if (!active()) return;
          st.review.mergeTransaction = verified;
          st.feedback = { kind: "success", title: "候选验证通过", message: verified.candidateCommit.slice(0, 10) + " · 等待人工确认" };
          dialog.close();
          render();
        })));
        return;
      }
      title.textContent = path + " · 剩余 " + tx.conflictFiles.length + " 个冲突";
      const file = await tool("conflicts", { ...ref, path });
      if (!active()) return;
      input.hidden = false;
      input.value = file.content;
      input.readOnly = file.truncated || file.redacted;
      if (input.readOnly) {
        note.textContent = "文件过长或包含脱敏内容。请打回返工，在任务分支处理。";
        return;
      }
      note.textContent = "编辑完整文件并移除冲突标记，保存只影响隔离工作区。";
      controls.append(mkBtn("btn btn-xs", "本地模型建议", () => run(async () => {
        const prior = input.value;
        note.textContent = "等待本地模型建议…";
        const suggestion = await api("POST", "/api/secretary/merge-suggestion", { ...ref, path });
        if (!active() || prior !== input.value || suggestion.expectedHash !== file.expectedHash) {
          note.textContent = "内容已变化，保留当前编辑。";
          return;
        }
        input.value = suggestion.content;
        note.textContent = "请核对建议，确认后保存。";
      })), mkBtn("btn btn-xs", "恢复原文", () => { input.value = file.content; }),
      mkBtn("btn btn-xs btn-primary", "保存解决结果", () => run(async () => {
        await show(await tool("resolve", { ...ref, path, expectedHash: file.expectedHash, content: input.value }));
      })));
    }
    await run(async () => {
      const id = st.review?.mergeTransaction?.transactionId;
      if (id) {
        try { return await show(await tool("conflicts", { taskId, transactionId: id })); }
        catch (err) { if (err.details?.code !== "TRANSACTION_EXPIRED") throw err; }
      }
      await show(await tool("prepare", { taskId }));
    });
  }

  async function openConflictEditor(taskId) {
    if (taskId && (st.taskId !== taskId || !st.review)) {
      await loadReview(taskId);
    }
    if (!st.taskId) return;
    await resolveConflicts();
  }

  async function triageConflicts() {
    if (!st.taskId) return;
    const taskId = st.taskId;
    const tx = st.review?.mergeTransaction || null;
    const conflicts = Array.isArray(tx?.conflictFiles) && tx.conflictFiles.length
      ? tx.conflictFiles
      : (Array.isArray(st.feedback?.files) ? st.feedback.files : []);
    onStatus(`正在调用智能助手分诊「${st.review?.title || taskId}」的合并冲突…`);
    try {
      const res = await api("POST", "/api/secretary/merge-conflict-triage", {
        taskId,
        projectId: st.review?.projectId || null,
        transactionId: tx?.transactionId || null,
        conflicts,
        trigger: "review_panel_button",
      });
      if (st.taskId !== taskId) return;
      if (res?.proposal && st.review) {
        st.review = { ...st.review, mergeConflictProposal: res.proposal };
        st.feedback = {
          ...(st.feedback || { kind: "conflict", title: "内容冲突 · 主分支保持原状", prefillTag: "合并冲突" }),
          suggestion: res.proposal.summary || st.feedback?.suggestion || "",
          files: Array.isArray(res.proposal.conflictFiles) && res.proposal.conflictFiles.length
            ? res.proposal.conflictFiles.map((f) => f.path).filter((p) => p && !p.startsWith("("))
            : conflicts,
        };
        render();
      }
      onStatus("智能助手已生成合并冲突分诊卡（已同步至对话窗，严禁自动合入）。");
    } catch (err) {
      if (st.taskId !== taskId) return;
      onStatus(`合并冲突分诊失败：${err?.message || "未知错误"}`);
    }
  }

  function submitMerge(options = {}) {
    const protect = options.protect === true;
    if (protect && !window.confirm("将重叠的本地修改和未跟踪文件放入 stash，合入后尝试恢复。恢复冲突时保留 stash。确认继续？")) return;
    const tx = st.review?.mergeTransaction;
    const basePayload = { confirmedBy: "user", protect,
      ...(options.fresh ? { reuseVerified: false } : {}),
      transactionId: options.fresh ? undefined : (options.transactionId || (tx?.verified ? tx.transactionId : undefined)) };
    const body = st.review?.creativeReview
      ? buildCreativeDecisionPayload({ creativeApplyMode: st.creativeApplyMode, resolvedAnnotationIds: [...st.checkedAnns], basePayload })
      : basePayload;
    return decide("merge", body);
  }

  function submitApprove() {
    return decide("approve", { summary: st.review?.reviewBrief?.summary || "" });
  }

  async function resubmitReview() {
    const { taskId } = st;
    if (!taskId || st.merging || st.approving || st.rejecting || st.resubmitting) return;
    st.resubmitting = true;
    st.feedback = null;
    render();
    onStatus("正在提交工作区改动并重新送审…");
    try {
      const res = await api("POST", "/api/tasks/" + encodeURIComponent(taskId) + "/resubmit", {});
      if (st.taskId !== taskId) return;
      if (res.review) st.review = res.review;
      st.feedback = { kind: "success", title: "已重新送审", message: "已刷新分支提交与审查快照，现在可确认合并。" };
      onStatus("已重新送审，可确认合并。");
    } catch (err) {
      if (st.taskId !== taskId) return;
      st.feedback = formatMergeErrorDetail(err);
      onStatus("重新送审失败：" + (err?.message || "未知错误"));
    } finally {
      if (st.taskId === taskId) { st.resubmitting = false; render(); }
    }
  }

  async function decide(mode, body) {
    const { taskId } = st;
    if (!taskId || st.merging || st.approving || st.rejecting) return;
    const merge = mode === "merge", busy = merge ? "merging" : "approving";
    st[busy] = true;
    st.feedback = null;
    render();
    onStatus(merge ? "正在验证候选提交并合并…" : "正在审批…");
    try {
      const result = await api("POST", "/api/tasks/" + encodeURIComponent(taskId) + (merge ? "/merge" : "/approve"), body);
      if (st.taskId !== taskId) return;
      st.reworkOpen = false;
      st.feedback = { kind: "success", title: merge ? "已合入主分支" : "已审批通过", message: result.mergedCommit?.slice(0, 10) };
      if (st.review) st.review.status = "done";
      onMergeApproved({ taskId, mode, result });
    } catch (err) {
      const warning = err.details?.warning;
      if (warning) window.alert(warning.message + "\n" + warning.stash);
      if (st.taskId !== taskId) return;
      st.feedback = formatMergeErrorDetail(err);
      if (st.review && merge) {
        st.review.mergeTransaction = err.details;
        if (st.feedback.kind === "conflict") st.review.status = "merge_conflict";
      }
      onStatus(st.feedback.message);
    } finally {
      if (st.taskId === taskId) { st[busy] = false; render(); }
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
    if (feedback?.reworkDraft && !st.reworkReason.trim()) {
      st.reworkReason = feedback.reworkDraft;
      for (const tag of feedback.reworkOrder?.tags || []) st.reworkTags.add(tag);
    }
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
    const isHist = Boolean(st.review?.isHistory || st.review?.status === "done");
    const titleEl = el("strong", "review-panel-title", `${isHist ? "代码变动历史" : "实证审核"} · ${st.review?.title || st.taskId}`);
    titleWrap.append(anchorDot, titleEl);

    const headActions = el("div", "review-panel-actions");
    headActions.append(
      mkBtn("btn btn-ghost btn-xs", "刷新", () => loadReview(st.taskId), { title: "重新采集工作区真实 Git 变更与 Token 成本", disabled: st.loading }),
      mkBtn("btn btn-ghost btn-xs", "✕", () => { clear(); onClose(); }, { title: "关闭实证审核区" })
    );
    head.append(titleWrap, headActions);
    card.append(head);

    if (st.loading && !st.review) { card.append(el("div", "review-empty", "正在采集 Git 改动、Scope Guard 与 Token 成本…")); containerEl.append(card); onLayoutChange(); return; }
    if (st.error && !st.review) { card.append(el("div", "review-empty is-error", st.error)); containerEl.append(card); onLayoutChange(); return; }
    const review = st.review;
    if (!review) { containerEl.append(card); onLayoutChange(); return; }

    const summary = summarizeReviewState(review);
    const metaRow = el("div", "review-meta-row");
    if (review.branch) metaRow.append(el("span", "review-chip", `分支 ${review.branch}`));
    const histTag = isHist
      ? ({ merged_commit: `已合入 ${String(review.mergedCommit || "").slice(0, 7)}`, worktree: "Worktree 历史", branch: "分支历史", checkpoint: "检查点历史", evidence_snapshot: "历史快照", git_log: "Git 提交历史" }[review.historySource] || "已完成")
      : (review.workDirSource === "worktree" ? "隔离 Worktree" : "工程根目录");
    metaRow.append(el("span", "review-chip", histTag), el("span", "review-chip", `${summary.changedCount} 文件  +${summary.totalAdded} / -${summary.totalDeleted}`));
    card.append(metaRow);

    const scopeBox = el("div", `review-scope-banner ${summary.scopeAlert ? "is-danger" : "is-ok"}`);
    scopeBox.append(el("strong", "", summary.scopeAlert ? "⚠ Scope Guard 越界红警" : "✓ 路径边界校验"), el("span", "", summary.scopeLabel));
    if (summary.scopeAlert && review.outOfScopeFiles?.length) {
      const list = el("div", "review-scope-files");
      for (const fp of review.outOfScopeFiles.slice(0, 8)) {
        const isForbid = review.forbiddenHits?.includes(fp);
        list.append(el("code", isForbid ? "is-forbidden" : "", `${isForbid ? "禁区: " : ""}${fp}`));
      }
      scopeBox.append(list);
    }
    card.append(scopeBox);

    if (review.creativeReview && (review.creativeReview.documents?.length || review.creativeReview.images?.length || review.creativeReview.annotations?.length)) {
      const cr = review.creativeReview, cBox = el("div", "review-section review-creative-box");
      const cHead = el("div", "review-sec-head");
      cHead.append(el("span", "review-sec-title", "创作者成果对比与批注核销"));
      cBox.append(cHead);
      if (cr.documents?.length) {
        const docWrap = el("div", "review-doc-diff"), tabs = el("div", "rc-tabs");
        const curDoc = cr.documents[Math.min(st.cDocIdx, cr.documents.length - 1)] || cr.documents[0];
        cr.documents.forEach((d, idx) => {
          const b = mkBtn(`btn btn-xs${idx === st.cDocIdx ? " btn-primary" : ""}`, d.relPath, () => { st.cDocIdx = idx; render(); });
          tabs.append(b);
        });
        docWrap.append(tabs, el("div", "rc-doc-meta", `段落变更 ${curDoc.changedParagraphs || 0} 处 · +${curDoc.addedWords || 0} / -${curDoc.deletedWords || 0} 词`));
        const paraBox = el("div", "rc-paras");
        for (const p of (curDoc.paragraphs || []).slice(0, 40)) {
          const pEl = el("div", `rc-para is-${p.status || "unchanged"}`);
          for (const seg of p.segments || []) {
            if (seg.kind === "add") pEl.append(el("ins", "rc-ins", seg.text));
            else if (seg.kind === "del") pEl.append(el("del", "rc-del", seg.text));
            else pEl.append(document.createTextNode(seg.text));
          }
          paraBox.append(pEl);
        }
        docWrap.append(paraBox);
        cBox.append(docWrap);
      }
      if (cr.images?.length) {
        const imgWrap = el("div", "review-img-compare");
        const curImg = cr.images[Math.min(st.cImgIdx, cr.images.length - 1)] || cr.images[0];
        const bar = el("div", "rc-img-bar");
        bar.append(
          el("span", "rc-img-name", curImg.relPath),
          mkBtn(`btn btn-xs${st.imgMode === "side_by_side" ? " btn-primary" : ""}`, "并排对比", () => { st.imgMode = "side_by_side"; render(); }),
          mkBtn(`btn btn-xs${st.imgMode === "swipe" ? " btn-primary" : ""}`, "拖拽卷帘", () => { st.imgMode = "swipe"; render(); })
        );
        imgWrap.append(bar);
        if (st.imgMode === "side_by_side") {
          const grid = el("div", "rc-img-side");
          const c1 = el("figure", "rc-img-fig"), i1 = el("img", "rc-img", "", { src: curImg.beforeSrc, alt: "原图" });
          c1.append(el("figcaption", "", "原图"), i1);
          const c2 = el("figure", "rc-img-fig"), i2 = el("img", "rc-img", "", { src: curImg.afterSrc, alt: "修改后" });
          c2.append(el("figcaption", "", "修改后"), i2);
          grid.append(c1, c2);
          imgWrap.append(grid);
        } else {
          const pct = clampSwipeRatio(st.swipePct), sw = el("div", "rc-swipe");
          const afterImg = el("img", "rc-swipe-img", "", { src: curImg.afterSrc, alt: "修改后" });
          const over = el("div", "rc-swipe-overlay"), beforeImg = el("img", "rc-swipe-img", "", { src: curImg.beforeSrc, alt: "原图" });
          over.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
          over.append(beforeImg);
          const handle = el("div", "rc-swipe-handle");
          handle.style.left = `${pct}%`;
          const range = el("input", "rc-swipe-range", "", { type: "range", min: "0", max: "100", value: String(pct) });
          range.setAttribute("aria-label", "拖拽卷帘对比进度");
          range.addEventListener("input", () => {
            st.swipePct = clampSwipeRatio(range.value);
            over.style.clipPath = `inset(0 ${100 - st.swipePct}% 0 0)`;
            handle.style.left = `${st.swipePct}%`;
          });
          sw.append(afterImg, over, handle, range);
          imgWrap.append(sw);
        }
        cBox.append(imgWrap);
      }
      if (cr.annotations?.length) {
        const annBox = el("div", "review-ann-checklist");
        annBox.append(el("div", "rc-doc-meta", `批注逐条核销（已勾选 ${st.checkedAnns.size}/${cr.annotations.length} 条，审批通过时自动标为已处理）`));
        for (const a of cr.annotations) {
          const lbl = el("label", `rc-ann-item${st.checkedAnns.has(a.id) ? " is-checked" : ""}`);
          const cb = el("input", "", "", { type: "checkbox", checked: st.checkedAnns.has(a.id) });
          cb.dataset.annCheckId = a.id;
          cb.addEventListener("change", () => { if (cb.checked) st.checkedAnns.add(a.id); else st.checkedAnns.delete(a.id); render(); });
          const txt = el("span", "rc-ann-text", `${a.lineStart ? `L${a.lineStart} ` : ""}${a.tags?.length ? `[${a.tags.join(",")}] ` : ""}${a.body}`);
          lbl.append(cb, txt);
          annBox.append(lbl);
        }
        cBox.append(annBox);
      }
      if (["pending_review", "merge_conflict"].includes(review.status)) {
        const pub = el("div", "review-publish-mode");
        pub.append(
          el("span", "rc-doc-meta", "审批通过落盘方式："),
          mkBtn(`btn btn-xs${st.creativeApplyMode === "overwrite_with_backup" ? " btn-primary" : ""}`, "备份旧版并覆盖正稿", () => { st.creativeApplyMode = "overwrite_with_backup"; render(); }, { id: "btn-review-mode-overwrite" }),
          mkBtn(`btn btn-xs${st.creativeApplyMode === "save_as_new_version" ? " btn-primary" : ""}`, "保留原稿并另存新版", () => { st.creativeApplyMode = "save_as_new_version"; render(); }, { id: "btn-review-mode-newver" })
        );
        cBox.append(pub);
      }
      card.append(cBox);
    }

    const filesSec = el("div", "review-section");
    const filesHead = el("div", "review-sec-head review-files-head");
    const showChanges = mkBtn("btn btn-xs btn-primary", isHist ? "查看历史改动" : "查看改动", () => changes.open(review.taskId));
    showChanges.dataset.changesTask = st.taskId;
    showChanges.setAttribute("aria-haspopup", "dialog");
    filesHead.append(el("span", "review-sec-title", `${isHist ? "历史变更文件" : "文件变更实证"} (${review.fileStats?.length || 0})`), el("span", "review-sec-sub", `+${summary.totalAdded} / -${summary.totalDeleted}`), showChanges);
    filesSec.append(filesHead);

    if (!review.isGitRepo) {
      filesSec.append(el("div", "review-empty", "当前工作目录非 Git 仓库，无法采集文件级 Diff。"));
    } else if (!review.fileStats?.length) {
      filesSec.append(el("div", "review-empty", isHist ? "该已完成任务暂无可回溯的代码改动记录。" : "当前工作区相对基线暂无文件改动。"));
    } else {
      const fileList = el("div", "review-file-list");
      for (const f of review.fileStats) {
        const row = mkBtn(f.outOfScope ? "review-file-row is-oos" : "review-file-row", "", () => changes.open(review.taskId, f.path), { title: `在独立窗口查看 ${f.path} 的改动` });
        row.setAttribute("aria-haspopup", "dialog");
        row.dataset.reviewFile = f.path;
        const left = el("span", "review-file-name");
        left.append(el("span", `review-file-tag is-${f.status || "modified"}`, FILE_STATUS_LABELS[f.status] || "修改"), el("span", "review-file-path", f.path));
        row.append(left, fileStats(f));
        fileList.append(row);
      }
      filesSec.append(fileList);
    }
    card.append(filesSec);

    if (review.historyCommits?.length) {
      const histSec = el("div", "review-section"), histHead = el("div", "review-sec-head"), histList = el("div", "review-commit-list");
      histHead.append(el("span", "review-sec-title", `提交历史 (${review.historyCommits.length})`));
      for (const c of review.historyCommits) {
        const row = mkBtn("review-commit-row", "", () => changes.open(review.taskId, c.files?.[0]?.path || "", { commit: c.sha, files: c.files, label: `${c.shortSha} · ${c.subject}` }), { title: `${c.shortSha} · ${c.subject} (${c.author || ""} ${(c.date || "").slice(0, 10)})` });
        row.dataset.commitSha = c.sha;
        const top = el("span", "review-commit-top");
        top.append(el("code", "review-commit-sha", c.shortSha), el("span", "review-commit-subj", c.subject || "(无提交说明)"));
        row.append(top, el("span", "review-commit-meta", `${c.fileCount || 0} 文件  +${c.added || 0}/-${c.deleted || 0}`));
        histList.append(row);
      }
      histSec.append(histHead, histList);
      card.append(histSec);
    }

    const verifySec = el("div", "review-section"), verifyHead = el("div", "review-sec-head");
    const verificationPlan = review.verificationPlan || {};
    const targetedDeferred = verificationPlan.scope === "targeted" && verificationPlan.fullDeferred;
    verifyHead.append(el("span", "review-sec-title", "verifyCommands 实跑验证"), el("span", `review-verify-pill is-${summary.verifyStatus}`, summary.verifyLabel));
    verifySec.append(verifyHead);

    if (!review.verifyCommands?.length) {
      verifySec.append(el("div", "review-empty", "当前任务契约未声明 verifyCommands。"));
    } else {
      if (targetedDeferred) {
        verifySec.append(el("div", "review-draft-hint", `本次为定向计划：覆盖 ${verificationPlan.affectedTests?.length || 0} 个受影响测试，${verificationPlan.deferredCommands?.length || 0} 条全量命令延期到阶段收口；无法可靠判断影响范围时自动回退全量。`));
      } else if (verificationPlan.scope === "full") {
        const reason = { phase_gate: "阶段收口", phase_node: "阶段节点", contract_always_full: "高风险契约", manual_full: "手动指定" }[verificationPlan.reason];
        verifySec.append(el("div", "review-draft-hint", `${reason ? `${reason}：` : ""}执行全部契约命令，不缩减测试范围。`));
      }
      const cmdList = el("div", "review-cmd-list");
      review.verifyCommands.forEach((cmd, idx) => {
        const row = el("div", "review-cmd-row");
        row.append(el("code", "review-cmd-text", cmd));
        if (review.verifyCommands.length > 1) row.append(mkBtn("btn btn-ghost btn-xs", "▶", () => runVerify(idx), { title: `单独运行：${cmd}`, disabled: st.verifying }));
        cmdList.append(row);
      });
      verifySec.append(cmdList);
      if (targetedDeferred && verificationPlan.deferredCommands?.length) {
        const deferred = el("details", "review-verification-plan");
        deferred.append(el("summary", "", `延期到阶段执行的全量命令 (${verificationPlan.deferredCommands.length})`));
        const deferredList = el("div", "review-cmd-list");
        for (const command of verificationPlan.deferredCommands) deferredList.append(el("code", "review-cmd-text", command));
        deferred.append(deferredList);
        verifySec.append(deferred);
      }
      const verifyActions = el("div", "review-decision-row");
      const runLabel = st.verifying ? "正在实跑验证…" : targetedDeferred ? "▶ 定向验证" : verificationPlan.scope === "full" ? "▶ 全量验证" : "▶ 一键实跑验证";
      verifyActions.append(mkBtn("btn btn-xs btn-primary review-run-verify-btn", runLabel, () => runVerify(null), { id: "btn-review-run-verify", disabled: st.verifying }));
      if (targetedDeferred) {
        verifyActions.append(mkBtn("btn btn-xs", "全量验证", () => runVerify(null, { full: true }), {
          id: "btn-review-run-full", disabled: st.verifying,
          title: `忽略定向筛选，执行契约中的全部 ${review.contractVerifyCommands?.length || 0} 条验证命令`,
        }));
      }
      verifySec.append(verifyActions);

      if (review.lastVerify?.results?.length) {
        const resList = el("div", "review-verify-results");
        for (const r of review.lastVerify.results) {
          const item = el("details", `review-verify-item ${r.ok ? "is-pass" : "is-fail"}`, "", !r.ok ? { open: true } : null);
          const sum = el("summary", "review-verify-sum");
          const side = el("span", "review-verify-side");
          side.append(el("span", "review-verify-meta", `exit ${r.exitCode} · ${r.durationMs}ms`));
          if (r.ok === false) {
            const copyButton = mkBtn("btn btn-ghost btn-xs review-copy-verify-btn", "复制报错", async (event) => {
              event?.preventDefault();
              event?.stopPropagation();
              await copyVerifyFailure(r, copyButton);
            }, { title: "复制命令、退出码和完整终端输出" });
            side.append(copyButton);
          }
          sum.append(el("span", "", `${r.ok ? "✓" : "✕"} ${r.command}`), side);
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

    const briefSec = el("div", "review-section review-brief-box"), briefHead = el("div", "review-sec-head");
    briefHead.append(el("span", "review-sec-title", "智能助手 3 点验收简报"), mkBtn("btn btn-xs", st.briefLoading ? "生成中…" : (review.reviewBrief ? "刷新简报" : "生成简报"), generateBrief, { id: "btn-review-gen-brief", disabled: st.briefLoading }));
    briefSec.append(briefHead);

    if (review.reviewBrief?.points?.length) {
      const brief = review.reviewBrief, vm = VERDICT_META[summary.verdict] || VERDICT_META.caution, badges = el("div", "review-brief-badges");
      badges.append(el("span", `review-verdict-pill ${vm.cls}`, vm.label), el("span", "review-engine-pill", brief.engine === "local_slm" ? `本机模型${brief.latencyMs ? ` · ${brief.latencyMs}ms` : ""}` : "实证规则"));
      const ol = el("ol", "review-brief-points");
      for (const pt of brief.points) ol.append(el("li", "", pt));
      briefSec.append(badges, ol);
    } else {
      briefSec.append(el("div", "review-empty", "点击「生成简报」，由本机智能助手基于真实 Diff、越界检查与验证日志提炼 3 点验收要点。"));
    }
    card.append(briefSec);

    const draftSec = el("div", "review-section review-delivery-drafts"), draftHead = el("div", "review-sec-head");
    draftHead.append(el("span", "review-sec-title", "分组 Commit 草案与当日日报"), mkBtn("btn btn-xs", st.draftsLoading ? "生成中…" : (st.drafts ? "刷新草案与日报" : "生成 Commit 草案与日报"), generateDeliveryDrafts, { id: "btn-review-delivery-drafts", disabled: st.draftsLoading }));
    draftSec.append(draftHead, el("div", "review-draft-hint", "草案可直接编辑、复制；系统不会自动暂存或 Commit。"));

    if (st.draftError) {
      draftSec.append(el("div", "review-empty is-error", st.draftError));
    } else if (st.draftsLoading && !st.drafts) {
      draftSec.append(el("div", "review-empty", "正在汇总真实改动、验证、审批与当日 Token 账本…"));
    } else if (st.drafts) {
      const commitList = el("div", "review-commit-draft-list");
      if (!st.drafts.commitDrafts.length) commitList.append(el("div", "review-empty", "当前工作区暂无文件改动，未生成 Commit 草案。"));
      function editor(draft, daily = false) {
        const key = daily ? "markdown" : "message";
        const label = daily ? "当日工程日报" : draft.module + " 模块 Commit 草案";
        const item = el("article", daily ? "review-daily-digest" : "review-commit-draft");
        const head = el("div", "review-draft-item-head");
        const textarea = el("textarea", "review-draft-textarea " + (daily ? "review-daily-textarea" : "review-commit-textarea"), "", {
          rows: daily ? 16 : 12, spellcheck: false, value: draft[key] || "",
        });
        textarea.setAttribute("aria-label", label + "，可编辑");
        textarea.oninput = () => { draft[key] = textarea.value; };
        head.append(el("strong", "", daily ? label + " · " + (draft.date || "今天") : draft.module + " · " + draft.type),
          mkBtn("btn btn-ghost btn-xs", daily ? "复制日报" : "复制 Commit", () => copyDraft(textarea.value, label, textarea)));
        item.append(head, textarea);
        return item;
      }
      for (const draft of st.drafts.commitDrafts) commitList.append(editor(draft));
      draftSec.append(commitList);
      if (st.drafts.dailyDigest) draftSec.append(editor(st.drafts.dailyDigest, true));
    } else {
      draftSec.append(el("div", "review-empty", "点击生成后按模块汇总 Commit message，并生成当日工程日报。"));
    }
    card.append(draftSec);

    const costInfo = formatTokenCostStrip(review.taskCost), costStrip = el("div", `review-cost-strip ${costInfo.warningActive ? "is-warn" : ""}`), costVals = el("div", "review-cost-vals");
    costVals.append(el("strong", "", `${costInfo.tokensText} · ${costInfo.costText}`));
    if (costInfo.localText) costVals.append(el("span", "review-cost-sub", costInfo.localText));
    if (costInfo.warningActive) costVals.append(el("span", "review-cost-warn", costInfo.warningText));
    costStrip.append(el("span", "review-cost-label", "任务成本"), costVals);
    card.append(costStrip);

    if (review.lastRework) {
      const rw = review.lastRework, rwBox = el("div", "review-last-rework");
      rwBox.append(el("strong", "", `↩ 第 ${rw.round || 1} 轮返工意见`));
      if (rw.tags?.length) {
        const tagRow = el("div", "review-rework-tag-list");
        for (const tag of rw.tags) tagRow.append(el("span", "review-rework-tag-pill", tag));
        rwBox.append(tagRow);
      }
      if (rw.reason) rwBox.append(el("div", "review-last-rework-text", rw.reason));
      card.append(rwBox);
    }

    if (st.feedback) {
      const fb = st.feedback, fbCls = fb.kind === "success" ? "is-success" : fb.kind === "rework" ? "is-rework" : "is-danger";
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
      if (fb.kind === "dirty" && fb.transactionId) fbBox.append(mkBtn("btn btn-xs btn-warn", "保护现场并继续合并",
        () => submitMerge({ protect: true, transactionId: fb.transactionId })));
      if (fb.kind === "stale") fbBox.append(mkBtn("btn btn-xs btn-primary", st.resubmitting ? "正在重新送审…" : "📤 提交改动并重新送审", resubmitReview, { disabled: st.resubmitting || st.merging }));
      if (fb.kind === "conflict" || fb.kind === "scope") fbBox.append(mkBtn("btn btn-xs btn-warn review-prefill-rework", "带入返工意见 ↩", () => openReworkWithPrefill(fb)));
      card.append(fbBox);
    }

    if (["pending_review", "merge_conflict", "verify_failed"].includes(review.status)) {
      const loopSec = el("div", "review-section review-loop-actions"), busy = st.merging || st.approving || st.rejecting || st.resubmitting, btnRow = el("div", "review-decision-row");
      if (review.status === "merge_conflict" && !review.mergeTransaction?.verified) {
        btnRow.append(
          mkBtn("btn btn-xs btn-primary", "在隔离区处理冲突", resolveConflicts, { disabled: busy }),
          mkBtn("btn btn-xs", st.merging ? "正在重试合并…" : "🔄 重试合并", () => submitMerge({ fresh: true }), { id: "btn-review-retry-merge", disabled: busy, title: "基于最新主分支重新尝试合并" }),
          mkBtn("btn btn-xs", st.resubmitting ? "正在重新送审…" : "📤 重新送审", resubmitReview, { id: "btn-review-resubmit", disabled: busy, title: "提交工作区改动并刷新送审快照" }),
          mkBtn("btn btn-xs", "🤖 智能助手分诊", triageConflicts, { disabled: busy })
        );
      } else if (review.status === "verify_failed" || st.feedback?.kind === "stale") {
        btnRow.append(
          mkBtn("btn btn-xs", st.resubmitting ? "正在重新送审…" : "📤 重新送审", resubmitReview, { id: "btn-review-resubmit", disabled: busy, title: "提交工作区改动并刷新送审快照" })
        );
      }
      if ((review.status === "pending_review" || review.mergeTransaction?.verified) && (review.branch || review.runId)) {
        btnRow.append(mkBtn("btn btn-xs btn-primary review-btn-merge", st.merging ? "正在合并…" : "✅ 确认合并 → 完成", submitMerge, { id: "btn-review-merge", disabled: busy }));
      }
      if (review.status === "pending_review") {
        const hasBranch = Boolean(review.branch || review.runId);
        btnRow.append(mkBtn(
          `btn btn-xs ${hasBranch ? "" : "btn-primary"} review-btn-approve`.trim(),
          st.approving ? "正在审批…" : (hasBranch ? "仅标完成（不合入）" : "审批通过 → ✅ 完成"),
          submitApprove,
          { id: "btn-review-approve", disabled: busy, title: hasBranch ? "仅标记任务完成，不把工作区分支合入主分支" : "" }
        ));
      }
      const rejectToggle = mkBtn(`btn btn-xs btn-warn review-btn-reject${st.reworkOpen ? " is-open" : ""}`, st.reworkOpen ? "收起返工表单" : "↩ 打回返工", () => { st.reworkOpen = !st.reworkOpen; st.reworkError = ""; render(); }, { id: "btn-review-rework-toggle", disabled: busy });
      rejectToggle.setAttribute("aria-expanded", String(st.reworkOpen));
      btnRow.append(rejectToggle);
      if (review.reviewBrief?.reworkDraft) btnRow.append(mkBtn("btn btn-xs", "带入返工草稿", () => openReworkWithPrefill(review.reviewBrief), { disabled: busy }));
      loopSec.append(btnRow);

      if (st.reworkOpen) {
        const form = el("div", "review-rework-form"), tagsWrap = el("div", "review-rework-tags");
        form.append(el("div", "review-rework-hint", "选择返工标签或填写修改要点（将保留原隔离 Worktree 与历史改动）："));
        for (const tag of new Set([...REWORK_QUICK_TAGS, ...st.reworkTags])) {
          const active = st.reworkTags.has(tag);
          const chip = mkBtn(`review-tag-chip${active ? " is-selected" : ""}`, tag, () => { if (st.reworkTags.has(tag)) st.reworkTags.delete(tag); else st.reworkTags.add(tag); st.reworkError = ""; render(); }, { disabled: busy });
          chip.dataset.reworkTag = tag;
          chip.setAttribute("aria-pressed", String(active));
          tagsWrap.append(chip);
        }
        const textarea = el("textarea", "review-rework-input", "", { id: "review-rework-reason", rows: 3, maxLength: 1200, placeholder: "补充具体返工意见（例如：修复边界条件、清理 docs/ 越界改动、补充单元测试）…", value: st.reworkReason, disabled: busy });
        textarea.addEventListener("input", () => { st.reworkReason = textarea.value; st.reworkError = ""; });
        form.append(tagsWrap, textarea);
        if (st.reworkError) form.append(el("div", "review-empty is-error", st.reworkError));
        const formActions = el("div", "review-rework-actions");
        formActions.append(
          mkBtn("btn btn-xs btn-warn", st.rejecting ? "正在回传返工意见…" : "确认打回返工 ↩", submitRework, { id: "btn-review-rework-submit", disabled: busy }),
          mkBtn("btn btn-ghost btn-xs", "取消", () => { st.reworkOpen = false; st.reworkError = ""; render(); }, { disabled: busy })
        );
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
      st.review = { ...st.review, lastVerify: payload.verifyRun, reviewBrief: null };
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
    if (type === "secretary.merge_conflict_proposal" && payload.proposal && st.review) {
      st.review = { ...st.review, mergeConflictProposal: payload.proposal };
      if (!st.feedback || st.feedback.kind === "conflict") {
        st.feedback = {
          ...(st.feedback || { kind: "conflict", title: "内容冲突 · 主分支保持原状", prefillTag: "合并冲突" }),
          suggestion: payload.proposal.summary || st.feedback?.suggestion || "",
          files: Array.isArray(payload.proposal.conflictFiles) && payload.proposal.conflictFiles.length
            ? payload.proposal.conflictFiles.map((f) => f.path).filter((p) => p && !p.startsWith("("))
            : (st.feedback?.files || []),
        };
      }
      render();
      return;
    }
    if (type === "workspace.telemetry" && payload.tasks?.[st.taskId]) {
      loadReview(st.taskId);
    }
  }

  return {
    openChanges: changes.open,
    openProjectChanges: changes.openProject,
    openConflictEditor,
    setTask: loadReview,
    refresh: () => (st.taskId ? loadReview(st.taskId) : Promise.resolve()),
    clear,
    handleSseEvent,
    getTaskId: () => st.taskId,
  };
}
