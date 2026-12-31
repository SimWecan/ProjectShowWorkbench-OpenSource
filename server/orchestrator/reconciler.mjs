/**
 * orchestrator/reconciler.mjs — 启动三路对账协议（持久化档案 vs 真实 OS PID vs Git Worktree）
 *
 * 绝不盲信快照里的 status === "running"：
 * 1. 进程存活 + worktree 存在 -> 保持 running（标记 attached_alive）
 * 2. 进程已退出 + worktree 存在新增改动/提交 -> 自动回收至 pending_review
 * 3. 进程已退出 + 无交付产出（或无 PID） -> 标记 disconnected 并保留工作区现场
 */

import fs from "node:fs";
import { isPidAlive } from "./adapters/cli-runner.mjs";
import { collectDiffAndScope } from "./worktree.mjs";

export function reconcileOnStartup({ tasks, onTransition, onAudit }) {
  const report = [];

  for (const task of tasks.values()) {
    if (task.status !== "running") continue;
    const run =
      (task.runs || []).find((r) => r.id === task.activeRunId) ||
      (task.runs || [])[task.runs.length - 1] ||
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

    if (wtExists) {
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

  return report;
}
