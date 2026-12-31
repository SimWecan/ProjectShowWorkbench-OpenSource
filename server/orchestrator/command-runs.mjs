/**
 * orchestrator/command-runs.mjs — 对话框在途命令注册表（停止 / 排队 / 撤回的服务端底座）
 *
 * 职责：
 * - 每条对话框指令拥有稳定 commandId 与独立 AbortController；
 * - 停止接口通过 abort() 让 API / CLI / GUI 适配器立即中断，而不是等上游自然返回；
 * - 运行态只保存在内存，绝不再持久化“假在线”缓存；进程重启后自动清空。
 */

export function createCommandRunRegistry({ onEvent = () => {}, maxRetained = 60 } = {}) {
  const runs = new Map();

  function trim() {
    if (runs.size <= maxRetained) return;
    for (const [id, run] of runs) {
      if (runs.size <= Math.floor(maxRetained * 0.75)) break;
      if (run.status === "running" || run.status === "stopping") continue;
      runs.delete(id);
    }
  }

  function begin({ id, projectId = null, label = "", mode = "discuss", kind = "command" } = {}) {
    if (!id || typeof id !== "string") {
      throw Object.assign(new Error("commandId 不能为空"), { statusCode: 400 });
    }
    if (runs.has(id)) {
      throw Object.assign(new Error(`命令 ${id} 已在执行中`), { statusCode: 409 });
    }
    const controller = new AbortController();
    const run = {
      id,
      projectId,
      label,
      mode,
      kind,
      status: "running",
      startedAt: Date.now(),
      stoppedAt: null,
      stopReason: null,
      controller,
      signal: controller.signal,
    };
    runs.set(id, run);
    trim();
    onEvent("command.started", publicView(run));
    return run;
  }

  function get(id) {
    return runs.get(String(id || "")) || null;
  }

  function list() {
    return [...runs.values()]
      .filter((run) => run.status === "running" || run.status === "stopping")
      .map(publicView);
  }

  function stop(id, reason = "user_stopped") {
    const run = get(id);
    if (!run) return { ok: false, notFound: true };
    if (run.status !== "running" && run.status !== "stopping") {
      return { ok: false, alreadyFinished: true, status: run.status };
    }
    run.status = "stopping";
    run.stopReason = reason;
    run.stoppedAt = Date.now();
    try { run.controller.abort(reason); } catch {}
    onEvent("command.stopping", { ...publicView(run), reason });
    return { ok: true, commandId: run.id, reason };
  }

  function finish(id, { status = "finished", ok = true } = {}) {
    const run = get(id);
    if (!run) return null;
    if (run.status === "finished" || run.status === "failed" || run.status === "stopped") {
      return publicView(run);
    }
    const wasStopped = run.signal.aborted || run.status === "stopping";
    run.status = wasStopped ? "stopped" : (status === "failed" ? "failed" : "finished");
    const view = publicView(run);
    onEvent("command.finished", {
      ...view,
      ok,
      stopped: wasStopped,
      durationMs: Date.now() - run.startedAt,
    });
    return view;
  }

  function publicView(run) {
    const { controller: _c, signal: _s, ...rest } = run;
    return { ...rest, durationMs: Date.now() - run.startedAt };
  }

  function isStopping(id) {
    const run = get(id);
    return Boolean(run && (run.signal.aborted || run.status === "stopping"));
  }

  return { begin, get, list, stop, finish, isStopping };
}
