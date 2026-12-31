/**
 * 大节点（子树）顺序批次编排器：
 * - 按 DFS 叶序 + 稳定拓扑顺序串行执行子任务，绝不并发派发下一棒；
 * - 支持链式 Git 基线（baseRefOverride）、在途任务附着、外部依赖等待与级联跳过；
 * - 支持 M1 逐审接续（人工审批 done 后自动下一棒）与 M2 批次托管核验（受信证据门禁通过后自动 done 并标完成AI）；
 * - 所有批次状态纯 JSON 存于外部传入的 Map，随 snapshot 持久化；重启恢复不盲目重发。
 */
import { randomUUID } from "node:crypto";
import { buildSubtreeQueuePlan } from "./subtree-plan.mjs";

const TERMINAL_BATCH = new Set(["completed", "cancelled"]);
const IN_QUEUE_DONE = new Set(["done", "skipped"]);
const DISPATCHABLE_STATUSES = new Set(["ready", "draft", "failed", "verify_failed", "disconnected", "merge_conflict"]);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isoNow() {
  return new Date().toISOString();
}

export function createSubtreeBatchRunner({
  batches, // Map<string, batch> 外部持有并纳入快照持久化
  getTask,
  listTasks,
  getMember,
  dispatchLeaf, // (taskId, { memberId, baseRefOverride }) => { run } 同步发起，内部投递异步
  tryAutoComplete, // (taskId, batchId) => { outcome: "completed"|"wait_precheck"|"wait_manual"|"failed", reason?, headCommit? }
  markManualAiDone, // (taskId, batchId) => void 为批次内由用户/外部完成项兜底写入「完成AI」标注
  unlockDependencies, // (projectId) => void
  stopCurrentTask, // (taskId, reason) => void
  markVerifyFailed, // (taskId, reason) => void
  getBaseStartCommit, // (projectId) => string
  persist, // (auditEventObj) => void  落 snapshot + appendEvent
  emit, // (sseType, payload) => void
  log, // ({ projectId, taskId, text }) => void
  retryDelayMs = 2500,
  watchdogMs = 4000,
} = {}) {
  let restored = false;
  let disposed = false;
  const timers = new Set();
  const scheduled = new Set();
  const advancing = new Set();
  const pendingRerun = new Set();

  function later(fn, ms) {
    if (disposed) return null;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (disposed) return;
      fn();
    }, Math.max(0, ms));
    timer.unref?.();
    timers.add(timer);
    return timer;
  }

  function saveBatch(batch, sseType = "subtree.batch_progress", auditType = null) {
    batch.updatedAt = isoNow();
    persist(auditType ? { type: auditType, projectId: batch.projectId, taskId: batch.rootTaskId, batchId: batch.id, status: batch.status } : null);
    emit(sseType, { projectId: batch.projectId, taskId: batch.rootTaskId, batch: clone(batch) });
  }

  function saveBatchIfChanged(batch, fields, sseType = "subtree.batch_progress") {
    const changed = Object.entries(fields).some(([k, v]) => JSON.stringify(batch[k]) !== JSON.stringify(v));
    if (!changed) return;
    Object.assign(batch, fields);
    saveBatch(batch, sseType);
  }

  function activeBatchForRoot(rootTaskId) {
    for (const b of batches.values()) if (b.rootTaskId === rootTaskId && b.status === "active") return b;
    return null;
  }

  function findCurrentIndex(batch) {
    return batch.queue.findIndex(q => !IN_QUEUE_DONE.has(q.state));
  }

  function finishCompleted(batch) {
    batch.completedCount = batch.queue.filter(q => q.state === "done").length;
    batch.queueSkippedCount = batch.queue.filter(q => q.state === "skipped").length;
    batch.cursor = batch.queue.length;
    batch.status = "completed";
    batch.finishedAt = isoNow();
    batch.pauseReason = "";
    batch.waitingSummary = "";
    saveBatch(batch, "subtree.batch_completed", "task.subtree_batch_completed");
    log({
      projectId: batch.projectId,
      taskId: batch.rootTaskId,
      text: `大节点「${batch.rootTitle}」顺序批次已结束队列：${batch.completedCount}/${batch.totalCount} 项完成并标注「完成AI」，跳过 ${batch.skipCount + batch.queueSkippedCount} 项（已完成/取消/手动跳过）。`,
    });
  }

  function pauseBatchInternal(batch, reason) {
    if (TERMINAL_BATCH.has(batch.status)) return;
    batch.status = "paused";
    batch.pauseReason = String(reason || "批次已暂停").slice(0, 300);
    batch.waitingSummary = "";
    saveBatch(batch, "subtree.batch_paused", "task.subtree_batch_paused");
  }

  function scheduleAdvance(batchId, delayMs = 20) {
    if (!restored || disposed || scheduled.has(batchId)) return;
    scheduled.add(batchId);
    later(() => {
      scheduled.delete(batchId);
      void runAdvance(batchId);
    }, delayMs);
  }

  function runAdvance(batchId) {
    if (disposed) return;
    if (advancing.has(batchId)) {
      pendingRerun.add(batchId);
      return;
    }
    advancing.add(batchId);
    try {
      const batch = batches.get(batchId);
      if (batch) advanceBatch(batch);
    } catch (err) {
      const batch = batches.get(batchId);
      if (batch && !TERMINAL_BATCH.has(batch.status)) {
        pauseBatchInternal(batch, "批次调度异常：" + String(err?.message || err).slice(0, 200));
      }
    } finally {
      advancing.delete(batchId);
      if (pendingRerun.delete(batchId)) scheduleAdvance(batchId, 20);
    }
  }

  function advanceBatch(batch) {
    if (batch.status !== "active") return;
    const rootTask = getTask(batch.rootTaskId);
    if (!rootTask) {
      batch.status = "cancelled";
      batch.finishedAt = isoNow();
      batch.pauseReason = "大节点已被删除，批次自动终止（已完成的子任务与标注保留）";
      saveBatch(batch, "subtree.batch_stopped", "task.subtree_batch_cancelled");
      return;
    }

    for (let guard = 0; guard <= batch.queue.length + 2; guard++) {
      batch.completedCount = batch.queue.filter(q => q.state === "done").length;
      const idx = findCurrentIndex(batch);
      if (idx === -1) {
        finishCompleted(batch);
        return;
      }
      batch.cursor = idx;
      const item = batch.queue[idx];
      const task = getTask(item.taskId);
      const posLabel = `${idx + 1}/${batch.totalCount}`;

      if (!task || task.status === "cancelled") {
        item.state = "skipped";
        item.skipReason = !task ? "节点已被删除，自动跳过" : "任务已取消";
        continue;
      }

      if (task.status === "done") {
        if (item.state !== "done") {
          item.state = "done";
          item.headCommit = task.evidence?.headCommit || item.headCommit || "";
          if (item.headCommit) batch.lastChainCommit = item.headCommit;
          if (task.completionSource !== "ai") {
            markManualAiDone(task.id, batch.id);
          }
          saveBatch(batch, "subtree.batch_progress");
        }
        continue;
      }

      // 当前项已派出或待验收：严格核对在途状态，绝不重复派发
      if (item.state === "dispatched" || item.state === "awaiting_review") {
        if (task.status === "pending_review") {
          item.state = "awaiting_review";
          if (batch.approvalMode === "batch_auto_verify") {
            let result;
            try {
              result = tryAutoComplete(item.taskId, batch.id);
            } catch (err) {
              result = { outcome: "failed", reason: "批次托管核验异常：" + String(err?.message || err).slice(0, 200) };
            }
            if (result?.outcome === "completed") {
              item.state = "done";
              item.headCommit = result.headCommit || task.evidence?.headCommit || item.headCommit || "";
              if (item.headCommit) batch.lastChainCommit = item.headCommit;
              saveBatch(batch, "subtree.batch_progress");
              continue;
            }
            if (result?.outcome === "failed") {
              try { markVerifyFailed(item.taskId, result.reason || "批次验证未通过"); } catch {}
              item.state = "failed";
              pauseBatchInternal(batch, `第 ${posLabel} 项验证未通过：${result.reason || "预检失败"}。可重试本项、跳过本项或终止批次`);
              return;
            }
            saveBatchIfChanged(batch, { waitingSummary: result?.reason || `第 ${posLabel} 项正在运行验证预检…` });
            later(() => scheduleAdvance(batch.id, 0), watchdogMs);
            return;
          }
          saveBatchIfChanged(batch, { waitingSummary: `第 ${posLabel} 项已送审，等待人工验收（审批通过或合并后自动执行下一项）` });
          later(() => scheduleAdvance(batch.id, 0), watchdogMs);
          return;
        }

        if (task.status === "running" || task.status === "waiting_user") {
          item.state = "dispatched";
          if (item.attemptId && task.supervision?.attemptId && task.supervision.attemptId !== item.attemptId) {
            if (task.assignee && task.assignee !== batch.memberId) {
              pauseBatchInternal(batch, `第 ${posLabel} 项已被手动改派给其他执行者，批次已暂停`);
              return;
            }
            // 同一任务返工新轮次：更新 attemptId 继续跟踪，不重派
            item.runId = task.activeRunId;
            item.attemptId = task.supervision.attemptId;
          }
          saveBatchIfChanged(batch, {
            waitingSummary: task.status === "waiting_user"
              ? `第 ${posLabel} 项等待用户确认权限…`
              : `第 ${posLabel} 项正在由 @${batch.memberName} 执行…`,
          });
          later(() => scheduleAdvance(batch.id, 0), watchdogMs);
          return;
        }

        if (["verify_failed", "merge_conflict", "failed"].includes(task.status)) {
          item.state = "failed";
          pauseBatchInternal(batch, `第 ${posLabel} 项进入「${task.status}」，批次已按遇阻暂停处理，不会自动重试消耗额度`);
          return;
        }

        if (["ready", "draft", "disconnected"].includes(task.status)) {
          item.state = "pending";
          pauseBatchInternal(batch, `第 ${posLabel} 项被停止或撤回（当前状态 ${task.status}），批次已暂停，可选择重试本项`);
          return;
        }
      }

      // 以下为待派发分支（pending / waiting_dep）
      if (batch.status !== "active") return;
      if (task.status === "pending_review") {
        item.state = "awaiting_review";
        continue;
      }

      // 附着批次启动时已在途的任务（或当前已处于 running 的项），绝不重发 prompt
      if (task.status === "running" || (task.status === "waiting_user" && item.initialAction === "resume_running")) {
        item.state = "dispatched";
        item.attachedExisting = true;
        item.runId = task.activeRunId || "";
        item.attemptId = task.supervision?.attemptId || "";
        item.baseRefUsed = task.runs?.find(r => r.id === task.activeRunId)?.baseCommit || item.baseRefUsed || "";
        saveBatch(batch, "subtree.batch_progress");
        return;
      }

      // 依赖硬检查：任何 dependsOn 未 done 都不强行派发，也不越过它抢跑后续项
      const deps = Array.isArray(task.dependsOn) ? task.dependsOn : [];
      const missingDeps = deps.filter(d => !getTask(d));
      if (missingDeps.length) {
        pauseBatchInternal(batch, `第 ${posLabel} 项的前置任务不存在或已被删除（${missingDeps.join(", ")}），批次已暂停`);
        return;
      }
      const unmetDeps = deps.filter(d => getTask(d)?.status !== "done");
      if (unmetDeps.length) {
        const names = unmetDeps.map(d => getTask(d).title || d).slice(0, 3).join("、");
        item.state = "waiting_dep";
        saveBatchIfChanged(batch, {
          waitingSummary: `第 ${posLabel} 项等待前置/外部依赖完成：${names}（依赖全部完成后自动继续）`,
        });
        later(() => scheduleAdvance(batch.id, 0), watchdogMs);
        return;
      }

      if (task.status === "blocked" || task.status === "draft") {
        unlockDependencies(batch.projectId);
      }
      if (!DISPATCHABLE_STATUSES.has(task.status)) {
        pauseBatchInternal(batch, `第 ${posLabel} 项当前状态「${task.status}」不可直接派工，批次已暂停`);
        return;
      }

      const baseRef = batch.lastChainCommit || batch.baseStartRef || "";
      try {
        dispatchLeaf(item.taskId, { memberId: batch.memberId, baseRefOverride: baseRef });
      } catch (err) {
        const msg = String(err?.message || err || "派发失败");
        if (err?.statusCode === 409 && /仍在回传其他任务|并发会话已达上限|GUI_SESSION_LIMIT|工程正在合并|Git 索引已锁定|MERGE_BUSY/.test(msg)) {
          item.deliveryRetries = (item.deliveryRetries || 0) + 1;
          if (item.deliveryRetries <= 20) {
            saveBatchIfChanged(batch, { waitingSummary: `第 ${posLabel} 项等待上一会话通道释放后自动派发…` });
            later(() => scheduleAdvance(batch.id, 0), retryDelayMs);
            return;
          }
        }
        item.state = "failed";
        item.lastError = msg.slice(0, 300);
        pauseBatchInternal(batch, `第 ${posLabel} 项派发失败：${item.lastError}`);
        return;
      }

      const after = getTask(item.taskId);
      item.state = "dispatched";
      item.runId = after?.activeRunId || "";
      item.attemptId = after?.supervision?.attemptId || "";
      item.baseRefUsed = baseRef;
      item.headCommit = "";
      item.deliveryRetries = 0;
      item.lastError = "";
      saveBatch(batch, "subtree.batch_progress");
      return;
    }
  }

  function preview(rootTaskId, { includeDraft = true } = {}) {
    const root = getTask(rootTaskId);
    if (!root) throw Object.assign(new Error(`任务不存在: ${rootTaskId}`), { statusCode: 404 });
    const plan = buildSubtreeQueuePlan(listTasks(root.projectId), rootTaskId, { includeDraft });
    const runningRootBatch = activeBatchForRoot(rootTaskId) || [...batches.values()].find(b => b.rootTaskId === rootTaskId && b.status === "paused") || null;
    return { ...plan, rootTaskId, rootTitle: root.title, activeBatch: runningRootBatch ? clone(runningRootBatch) : null };
  }

  function start({ rootTaskId, memberId, approvalMode = "batch_auto_verify", includeDraft = true, createdBy = "user", idempotencyKey = "" } = {}) {
    if (!restored) restored = true;
    if (idempotencyKey) {
      const dup = [...batches.values()].find(b => b.idempotencyKey === idempotencyKey && b.idempotencyKey !== "");
      if (dup) return clone(dup);
    }
    const root = getTask(rootTaskId);
    if (!root) throw Object.assign(new Error(`任务不存在: ${rootTaskId}`), { statusCode: 404 });
    const member = getMember(memberId);
    if (!member) throw Object.assign(new Error(`成员不存在或未启用: ${memberId}`), { statusCode: 404 });
    if (member.kind === "mcp") throw Object.assign(new Error(`@${member.name} 为 MCP 工具通道，不支持执行任务`), { statusCode: 400 });
    if (!["batch_auto_verify", "manual_review"].includes(approvalMode)) {
      throw Object.assign(new Error("无效的批次验收模式"), { statusCode: 400 });
    }
    const active = activeBatchForRoot(rootTaskId);
    if (active) {
      throw Object.assign(new Error(`该大节点已有进行中的顺序执行批次（当前第 ${active.cursor + 1}/${active.totalCount} 项），不重复启动`), {
        statusCode: 409,
        code: "SUBTREE_BATCH_EXISTS",
        details: { code: "SUBTREE_BATCH_EXISTS", batchId: active.id },
      });
    }
    const plan = buildSubtreeQueuePlan(listTasks(root.projectId), rootTaskId, { includeDraft });
    if (!plan.ok) throw Object.assign(new Error(plan.error), { statusCode: 409 });
    if (!plan.queue.length) {
      throw Object.assign(new Error("该大节点下没有待执行的子任务（均已跳过或已完成），无需启动顺序批次"), { statusCode: 409 });
    }

    const now = isoNow();
    const batch = {
      id: "sb_" + randomUUID().replace(/-/g, "").slice(0, 12),
      projectId: root.projectId,
      rootTaskId,
      rootTitle: root.title,
      memberId: member.id,
      memberName: member.name,
      memberBrand: member.brand || "",
      approvalMode,
      includeDraft: includeDraft !== false,
      status: "active",
      queue: plan.queue.map(q => ({
        taskId: q.taskId, title: q.title, seq: q.seq, dependsOn: q.dependsOn,
        initialAction: q.action, state: "pending",
        runId: "", attemptId: "", baseRefUsed: "", headCommit: "", skipReason: "",
      })),
      skipped: plan.skipped,
      skipCount: plan.skipCount,
      totalCount: plan.queue.length,
      completedCount: 0,
      cursor: 0,
      baseStartRef: getBaseStartCommit(root.projectId) || "",
      lastChainCommit: "",
      pauseReason: "",
      waitingSummary: "",
      createdBy,
      idempotencyKey: String(idempotencyKey || ""),
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    batches.set(batch.id, batch);
    saveBatch(batch, "subtree.batch_started", "task.subtree_batch_started");
    log({
      projectId: batch.projectId,
      taskId: rootTaskId,
      text: `已启动大节点「${root.title}」顺序执行批次（@${member.name}，${approvalMode === "batch_auto_verify" ? "批次托管核验，完成后统一标注完成AI" : "逐审接续，人工验收后自动下一棒"}）：共 ${batch.totalCount} 项待执行，跳过 ${batch.skipCount} 项。`,
    });
    scheduleAdvance(batch.id, 10);
    return clone(batch);
  }

  function requireBatch(batchId) {
    const batch = batches.get(batchId);
    if (!batch) throw Object.assign(new Error(`批次不存在: ${batchId}`), { statusCode: 404 });
    return batch;
  }

  function pause(batchId) {
    const batch = requireBatch(batchId);
    if (TERMINAL_BATCH.has(batch.status)) return clone(batch);
    pauseBatchInternal(batch, `已手动暂停批次：当前第 ${batch.cursor + 1}/${batch.totalCount} 项继续跑到送审，后续任务暂不派发`);
    return clone(batch);
  }

  function resume(batchId) {
    const batch = requireBatch(batchId);
    if (batch.status !== "paused") return clone(batch);
    const cur = batch.queue[findCurrentIndex(batch)];
    if (cur?.state === "failed") cur.state = "pending";
    if (cur?.state === "waiting_dep") cur.state = "pending";
    batch.status = "active";
    batch.pauseReason = "";
    batch.waitingSummary = "";
    saveBatch(batch, "subtree.batch_resumed", "task.subtree_batch_resumed");
    scheduleAdvance(batch.id, 10);
    return clone(batch);
  }

  function retry(batchId) {
    const batch = requireBatch(batchId);
    if (TERMINAL_BATCH.has(batch.status)) throw Object.assign(new Error("批次已结束，无法重试"), { statusCode: 409 });
    const cur = batch.queue[findCurrentIndex(batch)];
    if (!cur) throw Object.assign(new Error("批次队列已无待执行项"), { statusCode: 409 });
    cur.state = "pending";
    cur.lastError = "";
    cur.deliveryRetries = 0;
    batch.status = "active";
    batch.pauseReason = "";
    batch.waitingSummary = "";
    saveBatch(batch, "subtree.batch_progress", "task.subtree_batch_retry");
    scheduleAdvance(batch.id, 10);
    return clone(batch);
  }

  function skip(batchId, { confirm = false } = {}) {
    const batch = requireBatch(batchId);
    if (TERMINAL_BATCH.has(batch.status)) throw Object.assign(new Error("批次已结束，无法跳过"), { statusCode: 409 });
    const curIdx = findCurrentIndex(batch);
    if (curIdx === -1) return clone(batch);
    const cur = batch.queue[curIdx];
    const skippedIds = new Set([cur.taskId]);
    const cascade = [];
    let changed = true;
    while (changed) {
      changed = false;
      for (const q of batch.queue.slice(curIdx + 1)) {
        if (IN_QUEUE_DONE.has(q.state) || skippedIds.has(q.taskId)) continue;
        if ((q.dependsOn || []).some(d => skippedIds.has(d))) {
          skippedIds.add(q.taskId);
          cascade.push(q);
          changed = true;
        }
      }
    }
    if (cascade.length && confirm !== true) {
      throw Object.assign(new Error(
        `跳过第 ${curIdx + 1} 项「${cur.title}」将同时跳过依赖它的 ${cascade.length} 个后续任务：${cascade.map(q => q.title).join("、")}。确认继续？`
      ), { statusCode: 409, details: { code: "CASCADE_SKIP_CONFIRM_REQUIRED", affectedTaskIds: cascade.map(q => q.taskId) } });
    }
    cur.state = "skipped";
    cur.skipReason = "用户手动跳过";
    for (const q of cascade) {
      q.state = "skipped";
      q.skipReason = `依赖被跳过的节点「${cur.title}」，按规则一并跳过`;
    }
    batch.status = "active";
    batch.pauseReason = "";
    saveBatch(batch, "subtree.batch_progress", "task.subtree_batch_skip");
    scheduleAdvance(batch.id, 10);
    return clone(batch);
  }

  function stop(batchId, { stopCurrent = false } = {}) {
    const batch = requireBatch(batchId);
    if (TERMINAL_BATCH.has(batch.status)) return clone(batch);
    const curIdx = findCurrentIndex(batch);
    const cur = curIdx === -1 ? null : batch.queue[curIdx];
    batch.status = "cancelled";
    batch.finishedAt = isoNow();
    batch.pauseReason = "用户终止批次（已完成任务及「完成AI」标注全部保留，未执行项保持原状态）";
    saveBatch(batch, "subtree.batch_stopped", "task.subtree_batch_stopped");
    if (stopCurrent && cur) {
      const task = getTask(cur.taskId);
      if (task && ["running", "waiting_user", "disconnected"].includes(task.status)) {
        try { stopCurrentTask(cur.taskId, "batch_stopped"); } catch {}
      }
    }
    return clone(batch);
  }

  function notifyTaskTransition(taskId) {
    if (!restored || disposed) return;
    for (const b of batches.values()) {
      if (b.status !== "active") continue;
      if (b.queue.some(q => q.taskId === taskId && !IN_QUEUE_DONE.has(q.state))) scheduleAdvance(b.id);
    }
  }

  function notifyPrecheck(taskId, report) {
    if (!restored || disposed || !taskId) return;
    if (report?.status === "running") return;
    for (const b of batches.values()) {
      if (b.status !== "active") continue;
      if (b.queue.some(q => q.taskId === taskId && !IN_QUEUE_DONE.has(q.state))) scheduleAdvance(b.id);
    }
  }

  function findBatchForTask(taskId) {
    for (const b of batches.values()) {
      if (!["active", "paused"].includes(b.status)) continue;
      if (b.queue.some(q => q.taskId === taskId && !IN_QUEUE_DONE.has(q.state))) return b;
    }
    return null;
  }

  function restoreOnStartup() {
    // 先对齐持久化批次与真实任务状态；在跑且轮次匹配的附着继续，状态不明的一律 paused 待人工确认，绝不盲目重发。
    for (const batch of batches.values()) {
      if (batch.status !== "active") continue;
      const curIdx = findCurrentIndex(batch);
      const cur = curIdx === -1 ? null : batch.queue[curIdx];
      if (!cur) {
        batch.status = "paused";
        batch.pauseReason = "服务重启恢复：批次队列游标需确认，请检查后恢复";
        continue;
      }
      const task = getTask(cur.taskId);
      if (cur.state === "pending" || cur.state === "waiting_dep") {
        batch.status = "paused";
        batch.pauseReason = "服务重启已恢复批次进度（当前项尚未派出，点击「恢复」继续按顺序派发）";
        continue;
      }
      if (task?.status === "running" && cur.runId && task.activeRunId === cur.runId &&
          (!cur.attemptId || task.supervision?.attemptId === cur.attemptId)) {
        cur.state = "dispatched";
        continue;
      }
      if (task && ["pending_review", "done"].includes(task.status)) {
        if (task.status === "done") cur.state = "done";
        else cur.state = "awaiting_review";
        continue;
      }
      batch.status = "paused";
      batch.pauseReason = `服务重启恢复：第 ${curIdx + 1} 项状态待确认（当前 ${task?.status || "已删除"}），为避免重复派工已自动暂停`;
    }
    restored = true;
    for (const batch of batches.values()) {
      if (batch.status === "active") scheduleAdvance(batch.id, 150);
    }
    return [...batches.values()].map(clone);
  }

  function dispose() {
    disposed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    scheduled.clear();
  }

  return {
    preview, start, pause, resume, retry, skip, stop,
    notifyTaskTransition, notifyPrecheck, findBatchForTask, restoreOnStartup, dispose,
    getById: (id) => batches.has(id) ? clone(batches.get(id)) : null,
    listForProject: (projectId) => [...batches.values()].filter(b => b.projectId === projectId).map(clone),
    getForRoot: (rootTaskId) => {
      const list = [...batches.values()].filter(b => b.rootTaskId === rootTaskId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return list.length ? clone(list[0]) : null;
    },
  };
}
