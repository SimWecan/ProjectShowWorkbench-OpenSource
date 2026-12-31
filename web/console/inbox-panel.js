import { byId, node, button, showDialog, onClick } from "./dom.js";

export function createInboxPanel({
  state, api, scopedApi, setStatus, mergeCardController, workbenchReady,
  getReviewPanel, getFlowLines, needsCommit, taskLabel, assigneeDisplayName,
  openTaskReviewFromBoard, handleTaskMergeSuccess, refreshInteractions, refreshProjectData,
}) {
  function renderApprovalPolicy() {
    const bar = byId("approval-policy-bar");
    const isDirect = state.approvalPolicy === "direct_trust";
    if (bar) {
      bar.title = isDirect
        ? "当前：直接信任（持续生效，允许被派工 AI 自行测试，通过后自动合并并标为 ✅）"
        : "当前：需要审批（AI 成果与权限需你审批通过后生效）";
    }
    const hint = byId("inbox-policy-summary");
    const popBtn = byId("btn-approval-policy-pop");
    const policyText = isDirect ? "审批权限：直接信任（持续生效，点击切换）" : "审批权限：需要审批（点击切换）";
    if (hint) hint.textContent = policyText;
    if (popBtn) { popBtn.dataset.policy = isDirect ? "direct_trust" : "require_approval"; popBtn.title = policyText; }
    document.querySelectorAll("[data-approval-policy]").forEach((btn) => {
      btn.setAttribute("aria-checked", String(btn.dataset.approvalPolicy === state.approvalPolicy));
    });
  }

  document.querySelectorAll("[data-approval-policy]").forEach((btn) => {
    onClick(btn, async () => {
      const nextPolicy = btn.dataset.approvalPolicy;
      if (nextPolicy === state.approvalPolicy) return;
      try {
        const res = await api("POST", "/api/approval-policy", { approvalPolicy: nextPolicy });
        state.approvalPolicy = res.approvalPolicy;
        renderApprovalPolicy();
        await Promise.all([refreshInteractions(), refreshProjectData()]);
        if (nextPolicy === "direct_trust") {
          const parts = [];
          if (res.autoApprovedCount) parts.push(`已放行 ${res.autoApprovedCount} 条挂起权限`);
          if (res.autoMergeQueuedTaskIds?.length) parts.push(`已排队自动验证合并 ${res.autoMergeQueuedTaskIds.length} 项待验收任务`);
          const extra = parts.length ? `（${parts.join("，")}）` : "";
          setStatus(`已切换为「⚡ 直接信任」模式（持续生效）：允许被派工 AI 自行测试，通过后自动合并并标为 ✅ 完成${extra}。`);
        } else {
          setStatus("已切换为「🛡 需要审批」模式：AI 成果与权限申请均需你审批确认后生效。");
        }
      } catch (err) {
        setStatus(`切换审批权限失败：${err.message}`);
      }
    });
  });

  function changesButton(taskId) {
    const btn = node("button", "btn btn-xs", "查看改动");
    btn.dataset.changesTask = taskId;
    btn.setAttribute("aria-haspopup", "dialog");
    onClick(btn, async () => {
      await workbenchReady;
      const reviewPanel = getReviewPanel?.();
      if (reviewPanel) reviewPanel.openChanges(taskId);
      else setStatus("审核区加载失败，请刷新页面。");
    });
    return btn;
  }

  async function previewSubmit(task) {
    const body = { projectId: task.projectId, runId: task.activeRunId, attemptId: task.supervision.attemptId };
    const send = fields => scopedApi("POST", `/api/tasks/${encodeURIComponent(task.id)}/submit-worktree`, { ...body, ...fields });
    try {
      const { prompt, signature } = await send();
      const d = node("dialog", "submit-preview");
      d.onclose = () => d.remove();
      d.append(node("strong", null, task.title), node("pre", null, prompt),
        button("取消", () => d.close()), button("确认核验并补交", async () => {
          d.close();
          if (body.projectId !== state.currentProjectId) return;
          setStatus("正在核验隔离分支…");
          try { setStatus((await send({ signature, confirmedBy: "user" })).message); }
          catch (e) { setStatus(e.message); }
        }, "btn btn-xs btn-primary"));
      showDialog(d);
    } catch (e) { setStatus(e.message); }
  }

  function renderInbox() {
    renderApprovalPolicy();
    const box = byId("inbox-box");
    const badge = byId("inbox-badge");
    const reviews = new Map(state.tasks.filter(t => t.status === "pending_review").map(t => [t.id, t]));
    const interactions = state.interactions.filter(req => {
      if (req.projectId && req.projectId !== state.currentProjectId) return false;
      if (req.kind !== "delivery_approval") return true;
      const task = reviews.get(req.taskId);
      return task && (!req.runId || req.runId === task.activeRunId) &&
        (!task.supervision?.requestId || task.supervision.requestId === req.requestId);
    });
    for (const req of interactions) {
      if (req.kind === "delivery_approval") reviews.delete(req.taskId);
    }
    if (badge) {
      const count = interactions.length + reviews.size;
      badge.textContent = String(count);
      badge.classList.toggle("show", count > 0);
    }
    const drafts = new Map([...box.querySelectorAll("input[data-request-id]")].map(el => [el.dataset.requestId, el]));
    const focusedInput = document.activeElement;
    const expandedTask = box.querySelector("details[open]")?.dataset.approvalTaskId;
    box.replaceChildren();
    getFlowLines?.()?.scheduleRender();
    const mergeBtnFor = (task, text, cls = "btn btn-xs btn-primary", title = "") => {
      const busy = mergeCardController.isBusy(task.id);
      const b = button(busy ? mergeCardController.busyLabel(task.id) : text, () => {
        mergeCardController.merge(task, { button: b }); // 确认走 /merge 接口
      }, cls);
      if (busy) { b.disabled = true; b.setAttribute("aria-busy", "true"); }
      if (title) b.title = title;
      return b;
    };
    const mergeErrFor = (taskId) => {
      const err = mergeCardController.getError(taskId);
      if (!err) return null;
      const el = node("div", "inbox-cmd", "合并未完成：" + err.text);
      el.style.color = "#f08a8a";
      return el;
    };
    function anchor(card, id) {
      card.dataset.flowReviewTarget = id;
      const dot = node("span", "review-flow-anchor");
      card.append(dot);
    }
    const focusTask = state.approvalFocusTaskId
      ? state.tasks.find((t) => t.id === state.approvalFocusTaskId) || null
      : null;
    const reviewPanel = getReviewPanel?.();
    if (state.approvalFocusTaskId && !focusTask) {
      state.approvalFocusTaskId = "";
      reviewPanel?.clear();
    } else if (!state.approvalFocusTaskId && reviewPanel?.getTaskId()) {
      reviewPanel.clear();
    } else if (focusTask && reviewPanel && reviewPanel.getTaskId() !== focusTask.id) {
      reviewPanel.setTask(focusTask.id);
    }

    const matchedInteractions = focusTask
      ? interactions.filter((req) => req.taskId === focusTask.id)
      : [];
    const otherInteractions = focusTask
      ? interactions.filter((req) => req.taskId !== focusTask.id)
      : interactions;
    const orderedInteractions = [...matchedInteractions, ...otherInteractions];

    const matchedDelivery = matchedInteractions.find(req => req.kind === "delivery_approval");
    let approvalDetails;
    if (focusTask) {
      const lastRun = focusTask.runs?.at(-1);
      const tTel = state.telemetry?.tasks?.[focusTask.id] || null;
      const changedFiles = tTel?.changedFiles || [];
      const outOfScopeFiles = tTel?.outOfScopeFiles || [];

      const focusCard = node(matchedDelivery ? "details" : "div");
      focusCard.className = matchedDelivery ? "inbox-task-approval" : "inbox-card delivery is-focused inbox-task-approval";
      focusCard.dataset.approvalTaskId = focusTask.id;
      if (reviews.delete(focusTask.id)) anchor(focusCard, focusTask.id);

      const head = node("div", "inbox-task-head");
      const titleEl = node("strong", null, `审批详情 · ${focusTask.title}`);
      const meta = node("div", "inbox-task-meta");
      const pill = node("span", `st-pill st-${focusTask.status}`, taskLabel(focusTask));
      const closeBtn = node("button", "btn btn-xs");
      closeBtn.title = "关闭当前任务审批聚焦";
      closeBtn.textContent = "✕";
      onClick(closeBtn, () => {
        state.approvalFocusTaskId = "";
        renderInbox();
      });
      meta.append(pill, closeBtn);
      head.append(titleEl, meta);

      const det = node("div", "inbox-cmd");
      const detailLines = [
        `执行者：${assigneeDisplayName(focusTask)}`,
        `Worktree：${lastRun ? `${lastRun.branch} (${lastRun.worktreePath})` : "未创建"}`,
        `变更遥测：${changedFiles.length} 个改动文件${outOfScopeFiles.length ? ` · 越界 ${outOfScopeFiles.length} 个（${outOfScopeFiles.slice(0, 3).join(", ")}）` : ""}`,
      ];
      if (tTel?.monitorSummary) detailLines.push(`监控摘要：${tTel.monitorSummary}`);
      detailLines.push(`关联待审批项：${matchedInteractions.length} 条`);
      det.textContent = detailLines.join("\n");

      const row = node("div", "actions-row");
      if (needsCommit(focusTask)) row.append(changesButton(focusTask.id),
        button("核验补交", () => previewSubmit(focusTask)));
      if (focusTask.status === "running" && !focusTask.supervision?.managed && !focusTask.supervision?.git) {
        row.append(button("送审验收", () => openTaskReviewFromBoard(focusTask.id)));
      }
      if (focusTask.status === "pending_review" || focusTask.status === "merge_conflict" || focusTask.status === "verify_failed") {
        const taskId = focusTask.id;
        const addAction = (mode, text, cls = "btn btn-xs btn-primary", title = "") => {
          const btn = mode === "merge" ? mergeBtnFor(focusTask, text, cls, title) : button(text, async () => {
            try {
              const result = await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/approve`, {});
              await handleTaskMergeSuccess({ taskId, mode, result });
            } catch (err) {
              setStatus("审批完成失败：" + err.message);
            }
          }, cls);
          if (title) btn.title = title;
          row.append(btn);
        };
        if (focusTask.status === "merge_conflict" || focusTask.status === "verify_failed") {
          if (focusTask.status === "merge_conflict" && lastRun) addAction("merge", "🔄 重试合并", "btn btn-xs btn-primary", "基于最新主分支重新尝试合并");
          row.append(button("📤 重新送审", async () => {
            setStatus("正在提交工作区改动并重新送审…");
            try {
              await api("POST", `/api/tasks/${encodeURIComponent(taskId)}/resubmit`, {});
              setStatus("已重新送审，可确认合并。");
              await Promise.all([refreshInteractions(), refreshProjectData()]);
              getReviewPanel?.()?.setTask?.(taskId);
            } catch (err) {
              setStatus("重新送审失败：" + err.message);
            }
          }, "btn btn-xs"));
          if (focusTask.status === "merge_conflict") {
            row.append(button("在隔离区处理冲突", () => getReviewPanel?.()?.openConflictEditor?.(taskId) || openTaskReviewFromBoard(taskId), "btn btn-xs"));
          }
        } else {
          if (lastRun) addAction("merge", "✅ 确认合并 → 完成", "btn btn-xs btn-primary", "将任务分支合入主分支并标记为完成");
          if (!matchedDelivery) {
            addAction(
              "approve",
              lastRun ? "仅标完成（不合入）" : "✅ 审批通过 → 标为完成",
              lastRun ? "btn btn-xs" : "btn btn-xs btn-primary",
              lastRun ? "仅标记任务完成，不把工作区分支合入主分支" : ""
            );
          }
        }
      }
      if (matchedDelivery) {
        const summary = node("summary", null, "查看工作区详情与合并选项");
        focusCard.append(summary);
        focusCard.open = expandedTask === focusTask.id;
        focusCard.addEventListener("toggle", () => getFlowLines?.()?.scheduleRender());
        approvalDetails = focusCard;
      } else {
        box.append(focusCard);
      }
      focusCard.append(head, det);
      if (row.childElementCount) focusCard.append(row);
      const fErr = mergeErrFor(focusTask.id);
      if (fErr) focusCard.append(fErr);
    }

    for (const task of reviews.values()) {
      const card = node("div", "inbox-card delivery");
      anchor(card, task.id);
      const open = node("button", "btn btn-xs", "查看待验收成果 · " + task.title);
      onClick(open, () => openTaskReviewFromBoard(task.id));
      card.append(open, changesButton(task.id));
      box.append(card);
    }
    if (!focusTask && !orderedInteractions.length && !reviews.size) {
      const empty = node("div");
      empty.style.color = "var(--faint)";
      empty.style.fontSize = "12px";
      empty.style.padding = "10px 4px";
      empty.textContent = state.approvalPolicy === "direct_trust"
        ? "当前处于「⚡ 直接信任」模式（持续生效）：允许被派工 AI 自行测试，通过后自动合并并标为 ✅ 完成；未通过测试、越界或冲突时将在此拦截。"
        : "暂无待审批项（AI 完成工程任务或触发 Hook / MCP 权限弹窗时将实时出现在此处）。";
      box.append(empty);
      return;
    }
    orderedInteractions.forEach((req) => {
      const card = node("div");
      const kindCls = req.kind === "delivery_approval" ? "delivery" : (req.risk === "high" ? "high" : "");
      const isMatched = Boolean(focusTask && req.taskId === focusTask.id);
      card.className = `inbox-card ${kindCls} ${isMatched ? "is-focused" : ""}`.trim();
      if (req.taskId) card.dataset.taskId = req.taskId;
      if (req.kind === "delivery_approval") anchor(card, req.taskId);
      const head = node("strong");
      head.textContent = req.kind === "delivery_approval"
        ? `待验收 · ${req.clientId} · ${req.title.replace(/^验收 AI 工作成果：/, "")}`
        : `[${req.channelMode}] ${req.clientId} · ${req.title}`;
      const det = node("div", "inbox-cmd", req.detail);

      const row = node("div", "actions-row");
      const resolveReq = async (payload) => {
        try {
          const res = await api("POST", `/api/interactions/${encodeURIComponent(req.requestId)}/resolve`, payload);
          if (res.taskCompletion?.ok) {
            setStatus("审批通过，工程进度树任务已更新为 ✅ 完成。");
          } else {
            setStatus(`已在本平台完成审批/回传：${req.requestId}`);
          }
        } catch (err) {
          setStatus("审批未生效 · " + err.message);
        }
        await Promise.all([refreshInteractions(), refreshProjectData()]);
      };

      const actionBtn = (text, action, cls = "", selectedOption, title = "") => {
        const b = button(text, () => resolveReq({ action, selectedOption }), "btn btn-xs " + cls);
        if (title) b.title = title;
        return b;
      };
      if (req.kind === "delivery_approval") {
        const reqTask = state.tasks.find((t) => t.id === req.taskId) || null;
        const reqLastRun = reqTask?.runs?.at(-1) || null;
        const hasBranch = Boolean(reqLastRun?.branch || reqLastRun?.worktreePath);
        if (hasBranch) {
          const mergeBtn = mergeBtnFor(reqTask || { id: req.taskId }, "✅ 确认合并 → 完成", "btn btn-xs btn-primary",
            `将分支 ${reqLastRun?.branch || ""} 合入主分支并标记任务完成`);
          row.append(
            changesButton(req.taskId),
            mergeBtn,
            actionBtn("仅标完成（不合入）", "approve", "", undefined, "仅标记任务完成，不把工作区分支代码合入主分支"),
            actionBtn("打回修改", "reject", "btn-danger")
          );
        } else {
          row.append(
            changesButton(req.taskId),
            actionBtn("✅ 审批通过 → 标为完成", "approve", "btn-primary"),
            actionBtn("打回修改", "reject", "btn-danger")
          );
        }
      } else if (req.kind === "permission") {
        row.append(actionBtn("仅本次允许", "allow_once", "btn-primary"),
          actionBtn("工作区放行同类", "allow_worktree_pattern"), actionBtn("拒绝", "deny", "btn-danger"));
      } else if (req.kind === "choice" && req.options?.length) {
        for (const opt of req.options) row.append(actionBtn(opt, "choose", "btn-primary", opt));
      } else {
        const inp = drafts.get(req.requestId) || node("input");
        inp.dataset.requestId = req.requestId;
        inp.placeholder = "输入补充信息…";
        inp.style.flex = "1"; inp.style.background = "#08121c"; inp.style.border = "1px solid #314a5e"; inp.style.borderRadius = "6px"; inp.style.padding = "4px 7px";
        const b = node("button", "btn btn-xs btn-primary", "回传");
        onClick(b, () => resolveReq({ action: "clarify", replyText: inp.value.trim() }));
        row.append(inp, b);
      }
      card.append(head, det, row);
      const cErr = mergeErrFor(req.taskId);
      if (cErr) card.append(cErr);
      if (req === matchedDelivery) card.append(approvalDetails);
      box.append(card);
    });
    if (focusedInput?.isConnected && focusedInput.dataset.requestId) focusedInput.focus({ preventScroll: true });
  }

  return {
    renderApprovalPolicy,
    renderInbox,
    changesButton,
    previewSubmit,
  };
}
