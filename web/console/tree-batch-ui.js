// 大节点顺序批次的前端交互组件：确认派工弹窗、批次控制面板、左栏批量展开/收起菜单。
import { BATCH_APPROVAL_MODES, buildSubtreeQueuePlan } from "./subtree-plan.js";

export const BATCH_STATUS_LABELS = Object.freeze({
  active: "执行中", paused: "已暂停", completed: "已完成", cancelled: "已终止",
});

export const BATCH_ITEM_LABELS = Object.freeze({
  pending: "待执行", dispatched: "执行中", awaiting_review: "待验收",
  waiting_dep: "等待依赖", done: "完成AI", skipped: "已跳过", failed: "受阻",
});

export function batchStatusLabel(status) {
  return BATCH_STATUS_LABELS[status] || status || "未知";
}

export function batchItemLabel(state) {
  return BATCH_ITEM_LABELS[state] || state || "—";
}

export function findRootBatch(batches, rootTaskId, { activeOnly = false } = {}) {
  const list = (Array.isArray(batches) ? batches : [])
    .filter(b => b?.rootTaskId === rootTaskId && (!activeOnly || b.status === "active" || b.status === "paused"))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return list[0] || null;
}

export async function requestBatchSkip(api, batchId, confirmFn = (msg) => window.confirm(msg)) {
  try {
    return await api("POST", `/api/subtree-batches/${encodeURIComponent(batchId)}/skip`, { confirm: false });
  } catch (err) {
    const code = err?.details?.code || "";
    if (code === "CASCADE_SKIP_CONFIRM_REQUIRED") {
      const msg = err?.message || "跳过该项将级联跳过依赖它的后续任务，确认继续？";
      if (confirmFn(msg)) {
        return api("POST", `/api/subtree-batches/${encodeURIComponent(batchId)}/skip`, { confirm: true });
      }
      return { cancelled: true };
    }
    throw err;
  }
}

export function guiSessionMemberForm(action, byId, { existing = null, kind = "", payload = null } = {}) {
  if (action === "sync") {
    byId("row-gui-sessions").style.display = kind === "gui" ? "flex" : "none";
    return;
  }
  if (action === "fill") {
    byId("f-gui-max").value = existing?.maxConcurrentGuiSessions || 3;
    byId("f-gui-queue").checked = existing?.queueWhenFull !== false;
    byId("f-gui-multi").value = String(existing?.supportsMultiWindowConcurrent === true);
    return;
  }
  if (action === "read" && kind === "gui" && payload) {
    payload.maxConcurrentGuiSessions = Number(byId("f-gui-max").value) || 3;
    payload.queueWhenFull = byId("f-gui-queue").checked;
    payload.supportsMultiWindowConcurrent = byId("f-gui-multi").value === "true";
  }
}

export function createTreeBatchUi({
  api, node, button, setStatus, getState, refreshProjectData, openNodeDetails,
}) {
  function badgeForRoot(rootTaskId) {
    const batch = findRootBatch(getState().subtreeBatches, rootTaskId, { activeOnly: true });
    if (!batch) return null;
    const done = batch.queue.filter(q => q.state === "done").length;
    const b = node("span", `tree-batch-chip ${batch.status === "paused" ? "is-paused" : "is-active"}`, `批次 ${done}/${batch.totalCount}`);
    b.setAttribute("role", "button");
    b.title = `${batchStatusLabel(batch.status)}：${batch.pauseReason || batch.waitingSummary || "顺序执行子任务中"}（点击查看/控制批次）`;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      openNodeDetails(rootTaskId);
    });
    b.addEventListener("dblclick", e => e.stopPropagation());
    return b;
  }

  function openBulkMenu(anchorEl, onBulk) {
    document.querySelectorAll(".tree-bulk-pop").forEach(el => el.remove());
    const pop = node("div", "tree-bulk-pop");
    const items = [
      ["expand_all", "全部展开", "展开所有子分支（不改变任务状态）"],
      ["collapse_all", "全部收起", "收起所有含子任务的分支"],
      ["collapse_done", "收起已完成阶段", "收起全部叶子已完成的顶层大阶段"],
    ];
    for (const [mode, label, hint] of items) {
      const b = button(label, (e) => {
        e.stopPropagation();
        pop.remove();
        onBulk(mode);
      }, "tree-bulk-item");
      b.title = hint;
      pop.append(b);
    }
    document.body.append(pop);
    const rect = anchorEl?.getBoundingClientRect?.();
    if (rect) {
      pop.style.position = "fixed";
      pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 190))}px`;
      pop.style.top = `${rect.bottom + 4}px`;
    }
    const closeOnOutside = (ev) => {
      if (!pop.contains(ev.target)) {
        pop.remove();
        document.removeEventListener("pointerdown", closeOnOutside, true);
      }
    };
    setTimeout(() => {
      if (pop.isConnected) document.addEventListener("pointerdown", closeOnOutside, true);
    }, 0);
  }

  function openDispatchDialog(task, { onSingleDispatch } = {}) {
    if (!task) return;
    const existing = findRootBatch(getState().subtreeBatches, task.id, { activeOnly: true });
    if (existing) {
      setStatus(`该大节点已有进行中的顺序批次（第 ${existing.cursor + 1}/${existing.totalCount} 项），已为你打开批次控制区。`);
      openNodeDetails(task.id);
      return;
    }

    const dialog = document.getElementById("tree-dispatch-template").content.firstElementChild.cloneNode(true);
    const q = selector => dialog.querySelector(selector);
    const fields = q("fieldset"), member = q("select"), drafts = q("[type=checkbox]");
    const single = q("[value=single]"), manual = q("[value=manual]");
    const error = q(".tree-modal-error"), cancel = q("button"), ok = q(".btn-primary");
    const list = q("ul"), skipped = q("details");
    q("h3").textContent = "派工 · " + task.title;
    for (const m of getState().members) {
      if (m.enabled !== false && !m.hiddenCard && m.kind !== "mcp")
        member.add(new Option('@' + m.name + ' · ' + m.kind.toUpperCase(), m.id));
    }
    if (task.assignee) member.value = task.assignee;
    if (!member.value) member.selectedIndex = 0;

    function preview() {
      q(".tree-subtree-options").hidden = single.checked;
      const plan = single.checked ? null : buildSubtreeQueuePlan(getState().tasks, task.id, { includeDraft: drafts.checked });
      const queue = plan?.queue || [];
      error.textContent = !member.value ? "请先在设置中添加可用的执行成员" :
        single.checked ? "" : plan.error || (queue.length ? "" : "没有可执行的子任务");
      ok.disabled = !!error.textContent;
      ok.textContent = single.checked ? "派发父任务" : "确认开始";
      if (!plan) return;
      q(".tree-preview-head").textContent = "执行顺序 · " + queue.length + " 项";
      skipped.hidden = !plan.skipped?.length;
      skipped.open = false;
      if (!skipped.hidden) {
        q("summary").textContent = "跳过 " + plan.skipped.length + " 项，查看原因";
        q("details div").textContent = plan.skipped.map(s => s.title + "（" + s.reason + "）").join("、");
      }
      list.replaceChildren();
      list.scrollTop = 0;
      let offset = 0;
      function more() {
        for (const item of queue.slice(offset, offset + 50)) {
          const mode = item.action === "resume_running" ? "接续在途" : item.action === "await_review" ? "待审核" : "顺序执行";
          const wait = item.externalDeps.length ? " · 等待外部依赖 " + item.externalDeps.length + " 项" : "";
          list.append(node("li", "tree-preview-item", item.seq + ". " + item.title + " · " + mode + wait));
          offset++;
        }
        if (offset < queue.length) {
          const next = button("继续查看（剩余 " + (queue.length - offset) + " 项）", () => {
            next.remove();
            more();
          });
          list.append(next);
        }
      }
      more();
    }
    drafts.onchange = single.onchange = q("[value=subtree]").onchange = preview;
    preview();
    cancel.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.oncancel = e => { if (fields.disabled) e.preventDefault(); };
    dialog.onkeydown = e => {
      e.stopPropagation();
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        if (!fields.disabled) dialog.close();
      }
    };
    dialog.onclick = e => {
      if (e.target !== dialog || fields.disabled) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    };
    ok.onclick = async () => {
      if (fields.disabled) return;
      const label = ok.textContent;
      fields.disabled = ok.disabled = cancel.disabled = true;
      dialog.setAttribute("aria-busy", "true");
      ok.textContent = "正在派工…";
      error.textContent = "";
      const memberId = member.value;
      try {
        if (single.checked) await onSingleDispatch(memberId);
        else {
          const { batch } = await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/dispatch-subtree`, {
            memberId, approvalMode: manual.checked ? BATCH_APPROVAL_MODES.MANUAL : BATCH_APPROVAL_MODES.AUTO,
            includeDraft: drafts.checked,
          });
          setStatus(`已启动顺序批次，共 ${batch.totalCount} 项，${manual.checked ? "逐项审核" : "自动核验"}。`);
        }
      } catch (err) {
        error.textContent = err.message;
        setStatus("派工失败：" + err.message);
        fields.disabled = ok.disabled = cancel.disabled = false;
        dialog.removeAttribute("aria-busy");
        ok.textContent = label;
        member.focus();
        return;
      }
      dialog.close();
      if (!single.checked) await refreshProjectData().catch(() => setStatus("已启动批次，请刷新查看进度"));
    };
    document.body.append(dialog);
    dialog.showModal();
  }

  function panelForTask(task) {
    const batch = findRootBatch(getState().subtreeBatches, task.id);
    if (!batch) return null;
    const box = node("div", `tree-batch-panel is-${batch.status}`);
    const head = node("div", "tree-batch-head");
    head.append(
      node("strong", null, `顺序执行批次 · ${batch.memberName || batch.memberId}`),
      node("span", `st-pill tree-batch-status is-${batch.status}`, batchStatusLabel(batch.status)),
    );
    const doneCount = batch.queue.filter(q => q.state === "done").length;
    const pct = batch.totalCount ? Math.round((doneCount / batch.totalCount) * 100) : 0;
    const meta = node("div", "tree-batch-meta",
      `进度：${doneCount}/${batch.totalCount} 项完成` +
      `${batch.skipCount ? `，启动时跳过 ${batch.skipCount} 项` : ""}` +
      `${batch.queueSkippedCount ? `，执行中跳过 ${batch.queueSkippedCount} 项` : ""} · 模式：${batch.approvalMode === "batch_auto_verify" ? "托管核验（完成AI）" : "逐审接续"}`);
    const bar = node("div", "tree-batch-bar");
    const fill = node("i");
    fill.style.width = `${pct}%`;
    bar.append(fill);
    box.append(head, meta, bar);

    const noteText = batch.pauseReason || batch.waitingSummary ||
      (batch.status === "completed" ? "批次队列已执行完毕，完成的任务均已统一标注「完成AI」。" : "按顺序推进子任务…");
    box.append(node("div", "tree-batch-note", noteText));

    const list = node("ul", "tree-batch-queue");
    for (const q of batch.queue) {
      list.append(node("li", `tree-batch-qitem is-${q.state}`, `${q.seq}. ${q.title} — ${batchItemLabel(q.state)}${q.skipReason ? `（${q.skipReason}）` : ""}`));
    }
    box.append(list);

    if (batch.status === "active" || batch.status === "paused") {
      const row = node("div", "actions-row tree-batch-actions");
      const runAction = async (btn, fn) => {
        btn.disabled = true;
        try {
          const r = await fn();
          if (r?.cancelled) return;
          await refreshProjectData();
        } catch (err) {
          setStatus("批次操作失败：" + (err?.message || err));
        } finally {
          btn.disabled = false;
        }
      };
      const addAct = (label, cls, fn) => {
        const b = button(label, () => runAction(b, fn), cls);
        row.append(b);
      };
      if (batch.status === "active") {
        addAct("暂停后续", "btn btn-xs", () => api("POST", `/api/subtree-batches/${encodeURIComponent(batch.id)}/pause`, {}));
      } else {
        addAct("恢复批次", "btn btn-xs btn-primary", () => api("POST", `/api/subtree-batches/${encodeURIComponent(batch.id)}/resume`, {}));
        addAct("重试本项", "btn btn-xs", () => api("POST", `/api/subtree-batches/${encodeURIComponent(batch.id)}/retry`, {}));
      }
      addAct("跳过本项继续", "btn btn-xs", () => requestBatchSkip(api, batch.id));
      addAct("终止批次", "btn btn-xs btn-danger", async () => {
        if (window.confirm("确认终止该顺序批次？已完成并标注「完成AI」的子任务保持不变，未执行项不再派发。")) {
          return api("POST", `/api/subtree-batches/${encodeURIComponent(batch.id)}/stop`, { stopCurrent: false });
        }
        return { cancelled: true };
      });
      box.append(row);
    }
    return box;
  }

  function guiQueuePanel(task) {
    if (!task.guiQueue) return null;
    const { position, queueLength } = task.guiQueue;
    const box = node("div", "tree-batch-panel gui-queue-panel");
    const head = node("strong", "tree-batch-head", `等待窗口 · 第 ${position} 位，共 ${queueLength} 项`);
    const note = node("div", "tree-batch-note", "该成员的队列由所有工程共享。窗口空闲后自动派发，更换成员将退出队列。");
    const actions = node("div", "actions-row");
    const control = (label, action) => button(label, async e => {
      e.stopPropagation();
      const project = getState().currentProjectId;
      if (task.projectId !== project || box.inert) return;
      box.inert = true;
      try {
        const r = await api("POST", `/api/tasks/${encodeURIComponent(task.id)}/gui-queue/${action}`, {});
        if (project !== getState().currentProjectId) return;
        setStatus(r.removed ? "已移出队列，保留成员绑定" : r.changed ? "已排到该成员队首" : "队列已变化，正在刷新");
        await refreshProjectData(true);
      } catch (err) {
        if (project === getState().currentProjectId) setStatus(err.message);
      } finally { box.inert = false; }
    });
    actions.append(control("移出队列", "cancel"));
    if (position > 1) actions.append(control("优先下一位", "prioritize"));
    box.append(head, note, actions);
    return box;
  }

  return { badgeForRoot, openBulkMenu, openDispatchDialog, panelForTask, guiQueuePanel };
}
