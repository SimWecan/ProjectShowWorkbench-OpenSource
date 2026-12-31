import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectCaptureSensitivity } from "../orchestrator/inspirations.mjs";
import { buildCommandEnv } from "../orchestrator/review.mjs";

const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
const clean = text => detectCaptureSensitivity(text).redacted
  .replace(/\bps_[a-f0-9]{48}\b/gi, "[已脱敏]")
  .replace(/\b(?:token|secret|authorization)\s*[:=]\s*\S+/gi, "[已脱敏]");
const windows = process.platform === "win32";

// Only known simple commands skip the second click. Shell syntax, arbitrary
// scripts and compound commands always require review, including task commands.
export function needsConfirmation(command) {
  return !/^(?:pwd|dir|ls(?: -[alh]+)?|git (?:status(?: --short)?|diff --stat|branch --show-current)|node -v|npm -v)$/.test(command);
}

function gitPath(cwd, flag) {
  const result = execFileSync("git", ["rev-parse", flag], {
    cwd, timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  return fs.realpathSync(path.resolve(cwd, result.trim()));
}

export function terminalTarget(o, input) {
  const { projectId, taskId, runId } = input;
  if (!projectId || typeof projectId !== "string" || "cwd" in input || "targetDir" in input) fail("请选择已登记工程");
  const project = o.getProject(projectId);
  if (!project) fail("工程不存在", 404);
  const root = project.rootPath;
  try {
    if (fs.realpathSync(root) !== root || !fs.statSync(root).isDirectory()) throw Error();
  } catch { fail("工程目录已失效", 409); }
  const task = taskId && o.listProjectTasks(projectId).tasks.find(t => t.id === taskId);
  if (taskId && !task) fail("任务不属于当前工程", 403);
  if (!runId) return { cwd: root, task };
  const run = task?.runs?.find(r => r.id === runId);
  if (!run?.worktreePath || runId !== task.activeRunId) fail("任务工作区已变化，请重新选择", 409);
  const cwd = path.resolve(run.worktreePath);
  try {
    if (cwd === root || fs.realpathSync(cwd) !== cwd || gitPath(cwd, "--show-toplevel") !== cwd ||
        gitPath(cwd, "--git-common-dir") !== gitPath(root, "--git-common-dir")) throw Error();
  } catch { fail("任务工作区已失效或与登记仓库不符", 409); }
  return { cwd, task };
}

function execute(command, cwd, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const env = { ...buildCommandEnv(process.env), PWD: cwd };
    for (const key of Object.keys(env)) {
      if (/TOKEN|SECRET|PASSWORD|API_KEY|^GIT_(DIR|WORK_TREE|INDEX_FILE)|^PROJECTSHOW_/i.test(key)) delete env[key];
    }
    const child = spawn(windows ? "cmd.exe" : "/bin/sh", windows ? ["/d", "/s", "/c", command] : ["-c", command], {
      cwd, env, detached: !windows, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "", truncated = false, reason = "";
    function append(chunk) {
      const left = 65536 - output.length;
      if (chunk.length > left) truncated = true;
      output += chunk.slice(0, left);
    }
    child.stdout.setEncoding("utf8").on("data", append);
    child.stderr.setEncoding("utf8").on("data", append);
    function stop(why) {
      if (reason || !child.pid) return;
      reason = why;
      try {
        if (windows) execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { timeout: 3000 });
        else process.kill(-child.pid, "SIGKILL");
      } catch { child.kill("SIGKILL"); }
    }
    const abort = () => stop("已停止");
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => stop("命令超时"), timeoutMs);
    child.once("error", reject);
    child.once("close", (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve({ code, output: clean(output), truncated, reason: reason || exitSignal || "" });
    });
  });
}

export function createTerminalSession(o, { timeoutMs = 120000 } = {}) {
  const tickets = new Map();
  function issue(scope, value, ttl) {
    const key = randomUUID();
    if (tickets.size >= 64) tickets.delete(tickets.keys().next().value);
    tickets.set(key, { scope, value, until: Date.now() + ttl });
    setTimeout(() => tickets.delete(key), ttl).unref();
    return key;
  }
  function use(key, scope) {
    const ticket = tickets.get(key);
    tickets.delete(key);
    if (!ticket || ticket.until <= Date.now() || ticket.scope !== scope) fail("凭证已失效，请重新操作", 409);
    return ticket.value;
  }
  async function run(input, signal) {
    const { cwd, task } = terminalTarget(o, input);
    const { projectId, taskId, runId, verifyIndex, confirmation } = input;
    let command = input.command;
    if (verifyIndex !== undefined) {
      if (command !== undefined || !Number.isInteger(verifyIndex) || verifyIndex < 0) fail("验收命令索引不正确");
      command = task?.contract?.verifyCommands?.[verifyIndex];
    }
    if (typeof command !== "string" || !command.trim() || command.length > 8192 || command.includes("\0")) fail("命令无效");
    const scope = JSON.stringify([projectId, taskId, runId, cwd]);
    if (input.expectedCommand !== undefined && input.expectedCommand !== command) fail("验收命令已变化，请刷新", 409);
    if (needsConfirmation(command)) {
      const bound = JSON.stringify([scope, verifyIndex, command]);
      if (!confirmation) return { confirm: true, cwd, command: clean(command), confirmation: issue(bound, true, 60000) };
      use(confirmation, bound);
    } else if (confirmation) fail("命令已变化，请重新核对", 409);
    const result = await execute(command, cwd, signal, timeoutMs);
    const failure = result.code !== 0 || result.reason;
    const diagnostic = failure && !signal?.aborted
      ? issue(scope, { command: clean(command).slice(0, 240), code: result.code, error: result.reason || result.output.slice(-1400) }, 300000)
      : null;
    return { ...result, cwd, command: clean(command), diagnostic };
  }
  async function diagnose(input, signal) {
    const { cwd } = terminalTarget(o, input);
    const evidence = use(input.diagnostic, JSON.stringify([input.projectId, input.taskId, input.runId, cwd]));
    const answer = await o.secretary.diagnoseTerminal(evidence, signal);
    if (answer) return { engine: "local_slm", message: clean(answer) };
    const message = /ENOENT|No such file|not found|找不到/i.test(evidence.error) ? "检查命令是否已安装、文件路径和当前目录。"
      : /EACCES|permission denied|拒绝访问/i.test(evidence.error) ? "请检查当前用户对目标文件的访问权限。"
      : /EADDRINUSE/i.test(evidence.error) ? "端口已占用，请检查正在监听的服务。"
      : "请检查命令参数和输出中的首个错误，再复跑验收。";
    return { engine: "local_rules", message };
  }
  return { run, diagnose };
}
