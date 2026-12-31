import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isPidAlive } from "./adapters/cli-runner.mjs";
import { inspectGuiRun, gitOperationBusy, checkScopePaths } from "./worktree.mjs";
import { scanWorktreeForSecrets } from "./prereview-probe.mjs";
import { executeTaskVerifyCommands } from "./review.mjs";

function reject(message) {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

// Only an explicit user decision may fill in a missing commit. Bind the
// decision to the exact attempt, contract, branch, index and worktree bytes.
export function createWorktreeSubmit({ getTask, getProject, busy, audit, getVerificationOptions = () => ({}) }) {
  const verifying = new Set();
  return async function submitWorktree(id, request) {
    const task = getTask(id);
    const project = task && getProject(task.projectId);
    const run = task?.runs?.find(r => r.id === task.activeRunId);
    const cwd = run?.worktreePath;
    function active() {
      if (!run || !project || !cwd || getTask(id) !== task || getProject(task.projectId) !== project ||
          task.status !== "running" || task.projectId !== request.projectId ||
          !task.supervision?.git?.needsCommit || !request.attemptId ||
          task.supervision.attemptId !== request.attemptId || run.id !== request.runId ||
          task.activeRunId !== run.id || !task.runs.includes(run) || run.worktreePath !== cwd ||
          run.stoppedAt || busy(id) || isPidAlive(run.pid)) reject("任务已变化或执行器仍在运行，未补交");
    }
    active();
    if (verifying.has(id)) reject("本轮正在核验，请勿重复提交");
    function gitWith(env, ...args) {
      try {
        return execFileSync("git", ["--no-optional-locks", "--literal-pathspecs", ...args], {
          cwd, env, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
        });
      } catch { reject("Git 操作失败，请检查隔离分支、提交者配置及 Git 钩子"); }
    }
    const git = (...args) => gitWith(process.env, ...args);
    function snapshot(locked = false) {
      active();
      const scope = inspectGuiRun(project.rootPath, run, task.contract);
      if (!locked && gitOperationBusy(git)) reject("Git 正在执行其他操作，请稍后重试");
      const { allowedPaths, forbiddenPaths, verifyCommands } = task.contract;
      if (!allowedPaths?.length || !verifyCommands?.some(c => c.trim())) reject("补交需要明确的允许范围和验收命令");
      const base = run.commitBase || run.baseCommit;
      git("merge-base", "--is-ancestor", run.baseCommit, base);
      git("merge-base", "--is-ancestor", base, scope.headCommit);
      const records = git("status", "--porcelain", "-z", "--no-renames", "-uall").split("\0").filter(Boolean);
      const files = records.map(r => r.slice(3));
      if (!files.length || files.length > 200) reject("没有待提交文件或超过 200 个文件，请由执行者检查");
      if (scope.scopeBlocked || checkScopePaths(files, allowedPaths, forbiddenPaths).scopeBlocked) reject("包含越界改动，禁止补交");
      const hash = createHash("sha256").update(JSON.stringify([id, task.projectId, run.id,
        request.attemptId, run.branch, cwd, base, scope.headCommit, task.contract, records]));
      let size = 0;
      for (const record of records) {
        if (!/^(?:\?\?| [MD]|[MAD] ) /.test(record) || /[\x00-\x1f\uFFFD]/.test(record))
          reject("含冲突、部分暂存或特殊路径，请先在隔离区处理");
        if (record.slice(0, 2).includes("D")) continue;
        const file = path.join(cwd, record.slice(3));
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || (size += stat.size) > 8 * 1024 * 1024) reject("仅支持补交总计 8 MiB 内的普通文本文件");
        const bytes = fs.readFileSync(file);
        if (bytes.includes(0)) reject("二进制文件需由执行者单独提交");
        hash.update(JSON.stringify([stat.mode, bytes.length])).update(bytes);
      }
      const scan = scanWorktreeForSecrets({ workDir: cwd, baseCommit: run.baseCommit });
      if (!scan.ok || scan.findings.length || scan.skippedFiles.length) reject("密钥扫描未通过或存在未扫描文件，未补交");
      return { signature: hash.digest("hex"), files, head: scope.headCommit };
    }

    const preview = snapshot();
    if (!request.signature) {
      return { signature: preview.signature, prompt: [
        "请先确认执行者已结束。验收通过后仅提交到隔离分支，不合并或推送。",
        run.branch, ...task.contract.verifyCommands, ...preview.files,
      ].join("\n") };
    }
    if (request.confirmedBy !== "user" || request.signature !== preview.signature)
      reject("未确认或文件已变化，请重新预览");
    verifying.add(id);
    try {
      const checks = await executeTaskVerifyCommands({ task, project, verification: getVerificationOptions(task) });
      if (!checks.allPassed || checks.runId !== run.id || checks.workDir !== cwd || checks.workDirSource !== "worktree")
        reject("隔离区验收命令未通过，未补交");
      if (snapshot().signature !== preview.signature) reject("验收期间文件已变化，请重新预览");
      // Own Git's index lock only for the final synchronous write. A rejected
      // hook or a race before commit must leave the user's staging area intact.
      const index = path.join(git("rev-parse", "--absolute-git-dir").trim(), "index");
      const lock = index + ".lock";
      const staged = (...args) => gitWith({ ...process.env, GIT_INDEX_FILE: lock }, ...args);
      fs.copyFileSync(index, lock, fs.constants.COPYFILE_EXCL);
      try {
        staged("add", "--", ...preview.files);
        const paths = staged("diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--").split("\0").filter(Boolean);
        if (snapshot(true).signature !== preview.signature || JSON.stringify(paths.sort()) !== JSON.stringify(preview.files.sort()) ||
            git("rev-parse", "HEAD").trim() !== preview.head || git("branch", "--show-current").trim() !== run.branch)
          reject("分支或暂存内容已变化，请重新预览");
        staged("diff", "--quiet", "--");
        staged("commit", "-m", "ProjectShow: " + task.id + " " + task.title);
        fs.renameSync(lock, index);
      } catch (error) {
        fs.rmSync(lock, { force: true });
        throw error;
      }
      const head = git("rev-parse", "HEAD").trim();
      audit({ type: "task.worktree_submitted", projectId: task.projectId, taskId: id, runId: run.id,
        attemptId: request.attemptId, confirmedBy: "user", head });
      return { message: "已补交 " + head.slice(0, 10) + "，等待 Git 稳定核验后送审" };
    } finally {
      verifying.delete(id);
    }
  };
}
