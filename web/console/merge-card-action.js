// 小卡片快捷合并控制器：防连点、跨重绘保留进度态、复用已验证合并事务并在基线过期时自动重验一次。
const RETRYABLE_TX_CODES = new Set(["TRANSACTION_EXPIRED", "STALE_TARGET_HEAD", "STALE_SOURCE_HEAD"]);

export function mergeErrorText(err) {
  const details = err?.details && typeof err.details === "object" ? err.details : {};
  const code = String(details.code || details.details?.code || "");
  const message = String(err?.message || details.error || "合并操作未通过");
  const suggestion = String(details.suggestion || details.details?.suggestion || "");
  const rawFiles = details.conflictFiles || details.outOfScopeFiles || details.paths;
  const files = Array.isArray(rawFiles) ? rawFiles.filter(Boolean).slice(0, 3) : [];
  const parts = [message];
  if (files.length && !files.every(f => message.includes(f))) parts.push("涉及：" + files.join("、"));
  if (suggestion && !message.includes(suggestion)) parts.push(suggestion);
  return { code, message, text: parts.join("；").slice(0, 260) };
}

export function createMergeCardController({ api, onStatus = () => {}, onMerged = null, onError = null } = {}) {
  const inflight = new Map();
  const errors = new Map();

  function busyLabel(taskId) {
    const entry = inflight.get(taskId);
    if (!entry) return "";
    if (entry.phase === "publishing") return "正在合入…";
    if (entry.phase === "verifying") return "正在验证测试…";
    return entry.fast ? "正在快捷合入…" : "正在验证并合并…";
  }

  function verifiedTx(task) {
    const tx = task?.evidence?.mergeTransaction;
    return tx?.verified && tx.transactionId && (!tx.expiresAt || tx.expiresAt > Date.now()) ? tx : null;
  }

  async function merge(task, { button = null } = {}) {
    const taskId = task?.id;
    if (!taskId) return { ok: false, error: new Error("缺少任务 ID") };
    if (inflight.has(taskId)) return { ok: false, skipped: true, reason: "in_progress" };
    errors.delete(taskId);
    const tx = verifiedTx(task);
    const origText = button ? button.textContent : "";
    const syncButton = () => {
      if (button && button.isConnected !== false) {
        button.disabled = true;
        button.setAttribute?.("aria-busy", "true");
        button.textContent = busyLabel(taskId);
      }
    };
    inflight.set(taskId, { phase: "preparing", fast: Boolean(tx), syncButton });
    syncButton();
    onStatus(tx ? "正在快捷合入已验证的候选提交…" : "正在验证候选提交并合并…（需运行测试验证，请稍候）");

    let result;
    try {
      const postMerge = (body) => api("POST", `/api/tasks/${encodeURIComponent(taskId)}/merge`, body);
      try {
        result = await postMerge(tx ? { confirmedBy: "user", transactionId: tx.transactionId } : { confirmedBy: "user" });
      } catch (firstErr) {
        const code = firstErr?.details?.code || firstErr?.details?.details?.code || "";
        if (!tx || !RETRYABLE_TX_CODES.has(code)) throw firstErr;
        const entry = inflight.get(taskId);
        if (entry) { entry.fast = false; entry.phase = "verifying"; }
        syncButton();
        onStatus("合并事务或分支基线已变化，正在重新验证后合入…");
        result = await postMerge({ confirmedBy: "user", reuseVerified: false });
      }
    } catch (err) {
      const info = mergeErrorText(err);
      errors.set(taskId, info);
      onStatus("合并未完成：" + info.text);
      if (onError) { try { onError(taskId, err); } catch {} }
      return { ok: false, error: err };
    } finally {
      inflight.delete(taskId);
      if (button && button.isConnected !== false) {
        button.disabled = false;
        button.removeAttribute?.("aria-busy");
        button.textContent = origText;
      }
    }

    try {
      if (onMerged) await onMerged({ taskId, result });
    } catch {
      onStatus("已合入主分支并标为完成（界面数据刷新稍后将自动重试）。");
    }
    return { ok: true, result };
  }

  function handleStage(stage, detail) {
    const taskId = detail?.taskId;
    const entry = taskId ? inflight.get(taskId) : null;
    if (!entry) return;
    if (stage === "prepared") {
      entry.phase = "verifying";
      entry.syncButton?.();
      onStatus("候选合并已建立，正在后台运行测试验证（首次约数十秒）…");
    } else if (stage === "verified") {
      entry.phase = "publishing";
      entry.syncButton?.();
      onStatus("候选验证通过，正在合入主分支…");
    }
  }

  return {
    isBusy: (taskId) => inflight.has(taskId),
    busyLabel,
    getError: (taskId) => errors.get(taskId) || null,
    clearError: (taskId) => errors.delete(taskId),
    handleStage,
    merge,
  };
}
