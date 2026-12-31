/**
 * orchestrator/adapters/cli-runner.mjs — L3 托管 CLI 独立守护子进程执行器
 *
 * 严格遵循 desktop-software-dev 进程生命周期纪律：
 * - 子进程以 detached: true 独立启动，不挂在应用进程树下；
 * - 应用退出时仅调用 detachAll() 断开监听，绝不向运行中的托管子进程发送 SIGTERM/SIGKILL；
 * - 真实 PID 写入运行档案，重启后由 reconciler.mjs 对账恢复。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function createCliRunner({ dataDir, onExit } = {}) {
  const logsDir = path.join(dataDir, "runs");
  fs.mkdirSync(logsDir, { recursive: true });
  const attachedChildren = new Map(); // runKey -> { child, logFd }

  function spawnManaged({
    taskId,
    runId,
    command,
    args = [],
    cwd,
    env = {},
  }) {
    if (!command) throw Object.assign(new Error("CLI command 不能为空"), { statusCode: 400 });
    if (!cwd || !fs.existsSync(cwd)) {
      throw Object.assign(new Error(`工作区目录不存在: ${cwd}`), { statusCode: 400 });
    }

    const logPath = path.join(logsDir, `${taskId}-${runId}.log`);
    const logFd = fs.openSync(logPath, "a");

    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        PROJECTSHOW_TASK_ID: taskId,
        PROJECTSHOW_RUN_ID: runId,
        PROJECTSHOW_WORKTREE: cwd,
        ...env,
      },
    });

    const runKey = `${taskId}:${runId}`;
    attachedChildren.set(runKey, { child, logFd });

    child.once("exit", (code, signal) => {
      attachedChildren.delete(runKey);
      try { fs.closeSync(logFd); } catch {}
      onExit?.({ taskId, runId, pid: child.pid, code, signal, logPath });
    });

    // 允许父进程退出时不阻塞等待该独立子进程
    child.unref();

    return {
      pid: child.pid,
      logPath,
      command,
      args,
      startedAt: new Date().toISOString(),
    };
  }

  /** 仅在用户主动点击「停止 / 撤回」任务时调用：安全终止该任务的托管子进程 */
  function stopManaged(taskId, runId, fallbackPid = null) {
    const runKey = `${taskId}:${runId}`;
    const entry = attachedChildren.get(runKey);
    const pid = entry?.child?.pid || fallbackPid;
    let killed = false;
    if (entry?.child && entry.child.exitCode === null) {
      try {
        process.kill(-entry.child.pid, "SIGTERM");
        killed = true;
      } catch {
        try {
          entry.child.kill("SIGTERM");
          killed = true;
        } catch {}
      }
      attachedChildren.delete(runKey);
      try { fs.closeSync(entry.logFd); } catch {}
    } else if (Number.isInteger(Number(pid)) && Number(pid) > 0 && isPidAlive(pid)) {
      try {
        process.kill(Number(pid), "SIGTERM");
        killed = true;
      } catch {}
    }
    return { ok: true, killed, pid: pid || null };
  }

  /** 应用退出前调用：只释放本地监听与句柄，绝不杀死托管中的 AI 子进程 */
  function detachAll() {
    for (const { child, logFd } of attachedChildren.values()) {
      try { child.removeAllListeners("exit"); } catch {}
      try { child.unref(); } catch {}
      try { fs.closeSync(logFd); } catch {}
    }
    attachedChildren.clear();
  }

  return {
    spawnManaged,
    stopManaged,
    detachAll,
    isPidAlive,
  };
}
