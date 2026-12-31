/**
 * orchestrator/reconciler.mjs — 启动三路对账协议（持久化档案 vs 真实 OS PID vs Git Worktree）
 *
 * 绝不盲信快照里的 status === "running"：
 * 1. 进程存活 + worktree 存在 -> 保持 running（标记 attached_alive）
 * 2. 代码派工重启后恢复提交监测，进程退出和未提交的改动均不能直接送审
 * 3. 进程已退出 + 无交付产出（或无 PID） -> 标记 disconnected 并保留工作区现场
 */

import fs from "node:fs";
import { lockRunMode, transitionDispatch } from "./state-machine.mjs";
import { isPidAlive } from "./adapters/cli-runner.mjs";
import { collectDiffAndScope } from "./worktree.mjs";

export function reconcileOnStartup({ tasks, onTransition, onAudit, onDispatch }) {
  const report = [];
  const lost = [];

  for (const task of tasks.values()) {
    // The transport can be lost while a Git monitor can still recover the work.
    // A live PID belongs only to the current attempt, never a previous retry.
    for (const candidate of task.runs || []) {
      const current = candidate.id === task.activeRunId && ["running", "waiting_user", "disconnected"].includes(task.status);
      // Reconstruct only an unfinished legacy delivery. Never rewrite archived runs.
      if (current && !candidate.dispatches && !candidate.stoppedAt &&
          task.supervision?.runId === candidate.id && task.supervision.attemptId) {
        candidate.dispatches = [{ taskId: task.id, projectId: task.projectId, runId: candidate.id,
          attemptId: task.supervision.attemptId, clientId: candidate.clientId, mode: candidate.mode ?? "normal",
          status: "active", createdAt: task.supervision.startedAt || candidate.startedAt }];
      }
      if (candidate.mode !== undefined || candidate.dispatches?.length) lockRunMode(candidate);
      for (const dispatch of candidate.dispatches || []) {
        if (!["queued", "active"].includes(dispatch.status)) continue;
        const attached = dispatch.status === "active" && task.activeRunId === candidate.id &&
          dispatch === candidate.dispatches.at(-1) &&
          ["running", "waiting_user"].includes(task.status) && !candidate.stoppedAt &&
          dispatch.attemptId && task.supervision?.attemptId === dispatch.attemptId && candidate.pid && isPidAlive(candidate.pid) &&
          candidate.worktreePath && fs.existsSync(candidate.worktreePath);
        if (attached) continue;
        transitionDispatch(dispatch, "lost", { reason: "restart" });
        onDispatch?.(candidate, dispatch);
        const entry = { taskId: task.id, projectId: task.projectId, runId: candidate.id,
          attemptId: dispatch.attemptId, action: "dispatch_lost" };
        lost.push(entry);
        onAudit?.({ type: "reconcile.dispatch_lost", ...entry });
      }
    }
    if (task.status !== "running") continue;
    const run =
      (task.runs || []).find((r) => r.id === task.activeRunId) ||
      (!task.activeRunId && task.runs?.at(-1)) ||
      null;

    const pidAlive = run?.pid ? isPidAlive(run.pid) : false;
    const wtExists = Boolean(run?.worktreePath && fs.existsSync(run.worktreePath));

    if (pidAlive && wtExists) {
      const entry = {
        taskId: task.id,
        runId: run.id,
        pid: run.pid,
        action: "kept_running",
        reason: "重启对账：托管子进程仍存活且 worktree 完好",
      };
      report.push(entry);
      onAudit?.({ type: "reconcile.kept_running", ...entry });
      continue;
    }

    if (wtExists && (task.kind || "code") === "code" && task.supervision && !run.stoppedAt) {
      const entry = { taskId: task.id, runId: run.id, action: "monitoring_commit",
        reason: "恢复本轮 Git 监测，等待有效提交" };
      report.push(entry);
      onAudit?.({ type: "reconcile.monitoring_commit", ...entry });
      continue;
    }

    if (wtExists && task.kind && task.kind !== "code") {
      const diff = collectDiffAndScope(run.worktreePath, {
        baseCommit: run.baseCommit,
        allowedPaths: task.contract?.allowedPaths || [],
        forbiddenPaths: task.contract?.forbiddenPaths || [],
      });
      if (diff.changedFiles.length > 0) {
        onTransition(task.id, "pending_review", {
          runId: run.id,
          evidence: {
            ...diff,
            recoveredAfterRestart: true,
            summary: `重启对账回收到 ${diff.changedFiles.length} 个变更文件，等待用户验收`,
          },
        });
        const entry = {
          taskId: task.id,
          runId: run.id,
          pid: run?.pid || null,
          action: "recovered_pending_review",
          changedFiles: diff.changedFiles.length,
        };
        report.push(entry);
        onAudit?.({ type: "reconcile.recovered_delivery", ...entry });
        continue;
      }
    }

    onTransition(task.id, "disconnected", {
      runId: run?.id || "",
      reason: "重启对账：未检测到存活执行进程且无待回收交付，已保留现场",
    });
    const entry = {
      taskId: task.id,
      runId: run?.id || null,
      pid: run?.pid || null,
      action: "marked_disconnected",
    };
    report.push(entry);
    onAudit?.({ type: "reconcile.disconnected", ...entry });
  }

  return [...report, ...lost];
}
