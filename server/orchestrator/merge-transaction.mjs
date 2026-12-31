import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { matchGlob } from "../core/protocol.mjs";
import { dryRunMergeRadar } from "./worktree.mjs";
import { executeTaskVerifyCommands } from "./review.mjs";
import { scanWorktreeForSecrets, scanSecretsInText, redactSensitiveText } from "./prereview-probe.mjs";
import { scrubTraceText } from "../secretary/trace.mjs";

const messages = {
  CONTENT_CONFLICT: "存在真实内容冲突，请在隔离区解决后验证",
  TARGET_WORKTREE_DIRTY: "目标工作区的本地改动与合入路径重叠",
  UNTRACKED_OVERWRITE: "合入会覆盖未跟踪文件",
  GIT_INDEX_LOCKED: "Git 索引正在使用，请等待其他 Git 操作完成",
  MERGE_ALREADY_IN_PROGRESS: "目标工作区已有未完成的 Git 操作",
  STALE_TARGET_HEAD: "目标分支已经变化，请重新试合",
  STALE_SOURCE_HEAD: "任务分支、工作区或任务契约已变化，请提交改动后重新送审",
  MERGE_VERIFY_FAILED: "候选合并未通过验证",
  GIT_OPERATION_FAILED: "Git 操作失败，未确认发布",
  MERGE_BUSY: "工程正在处理另一项合并操作",
  TRANSACTION_EXPIRED: "合并事务已过期，请重新试合",
  SCOPE_BLOCKED: "Scope Guard 拦截：合并改动超出任务范围",
  UNSAFE_RESOLUTION: "冲突文件或解决内容不符合安全要求",
  STALE_CONFLICT: "冲突内容已变化，请重新读取",
  USER_APPROVAL_REQUIRED: "需要人工确认合并",
};
const clean = s => scrubTraceText(redactSensitiveText(s)).slice(0, 600);
const hash = s => createHash("sha256").update(s).digest("hex");
const split = s => s.split("\0").filter(Boolean);
const isCrazySandboxBranch = branch => typeof branch === "string" && /^crazy\/[a-zA-Z0-9_-]+$/.test(branch);
function failure(code, details = {}) {
  return Object.assign(new Error(messages[code]), { statusCode: code === "USER_APPROVAL_REQUIRED" ? 403 : 409,
    code, details: { code, conflict: code === "CONTENT_CONFLICT", suggestion: messages[code], ...details } });
}

function fail(code, details) { throw failure(code, details); }

function git(cwd, ...args) {
  try {
    return execFileSync("git", ["--literal-pathspecs", ...args], { cwd, encoding: "utf8",
      timeout: 45000, maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const stderr = clean(e.stderr || e.code || "git failed");
    fail(/index\.lock/.test(stderr) ? "GIT_INDEX_LOCKED" : "GIT_OPERATION_FAILED", { stderr });
  }
}
const rev = (dir, ref) => git(dir, "rev-parse", "--verify", "--end-of-options", ref).trim();
function head(dir, branch, code) {
  try {
    if (!branch || branch.startsWith("-")) fail(code);
    git(dir, "check-ref-format", "refs/heads/" + branch);
    return rev(dir, "refs/heads/" + branch);
  } catch { fail(code); }
}
function isAncestor(dir, ancestor, descendant) {
  try {
    execFileSync("git", ["-C", dir, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function inspectRoot(root) {
  const dir = git(root, "rev-parse", "--absolute-git-dir").trim();
  if (fs.existsSync(path.join(dir, "index.lock"))) fail("GIT_INDEX_LOCKED");
  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].some(f => fs.existsSync(path.join(dir, f)))) {
    fail("MERGE_ALREADY_IN_PROGRESS");
  }
}

function allowed(file, contract) {
  return !contract.forbiddenPaths?.some(p => matchGlob(file, p)) &&
    (!contract.allowedPaths?.length || contract.allowedPaths.some(p => matchGlob(file, p)));
}
function changes(dir, base, tip) {
  return split(git(dir, "diff", "--no-renames", "--name-only", "-z", base, tip, "--"));
}
function checkScope(files, contract) {
  const outOfScopeFiles = files.filter(f => !allowed(f, contract));
  if (outOfScopeFiles.length) fail("SCOPE_BLOCKED", { outOfScopeFiles: outOfScopeFiles.map(clean) });
}

function checkHeads(tx) {
  const { root, targetBranch, taskBranch, sourceDir, targetDir, sourceHead, targetHead, sandboxRefOnly } = tx;
  if (Date.now() >= tx.expiresAt) fail("TRANSACTION_EXPIRED");
  if (head(root, targetBranch, "STALE_TARGET_HEAD") !== targetHead) fail("STALE_TARGET_HEAD");
  if (sandboxRefOnly) {
    if (git(root, "rev-parse", "--symbolic-full-name", "HEAD").trim() === "refs/heads/" + targetBranch) {
      fail("STALE_TARGET_HEAD");
    }
    if (targetDir && (!fs.existsSync(targetDir) || rev(targetDir, "HEAD") !== targetHead ||
        git(targetDir, "rev-parse", "--symbolic-full-name", "HEAD").trim() !== "refs/heads/" + targetBranch ||
        git(targetDir, "status", "--porcelain", "-z", "-uall"))) fail("STALE_TARGET_HEAD");
  } else if (git(root, "rev-parse", "--symbolic-full-name", "HEAD").trim() !== "refs/heads/" + targetBranch) {
    fail("STALE_TARGET_HEAD");
  }
  if (head(root, taskBranch, "STALE_SOURCE_HEAD") !== sourceHead || !tx.current()) fail("STALE_SOURCE_HEAD");
  if (sourceDir && (!fs.existsSync(sourceDir) || rev(sourceDir, "HEAD") !== sourceHead ||
      fs.realpathSync(git(sourceDir, "rev-parse", "--show-toplevel").trim()) !== fs.realpathSync(sourceDir) ||
      fs.realpathSync(git(sourceDir, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()) !==
        fs.realpathSync(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()) ||
      git(sourceDir, "rev-parse", "--symbolic-full-name", "HEAD").trim() !== "refs/heads/" + taskBranch ||
      git(sourceDir, "status", "--porcelain", "-z", "-uall"))) fail("STALE_SOURCE_HEAD");
}

function dirtyOverlap(root, files) {
  const tracked = split(git(root, "diff", "--name-only", "--no-renames", "-z", "HEAD", "--"));
  const staged = split(git(root, "diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--"));
  const untracked = split(git(root, "ls-files", "--others", "--exclude-standard", "-z"));
  const overlaps = f => files.some(p => p === f || p.startsWith(f + "/") || f.startsWith(p + "/"));
  // -u does not save ignored files. Never offer to stash those automatically.
  for (let i = 0; i < files.length; i += 100) {
    const ignored = split(git(root, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...files.slice(i, i + 100)));
    if (ignored.length) fail("UNTRACKED_OVERWRITE", { paths: ignored.map(clean), manual: true,
      suggestion: "重叠文件被 Git 忽略，请先手动备份并移走。" });
  }
  const unknown = untracked.filter(overlaps);
  const dirty = [...new Set([...tracked, ...staged].filter(overlaps))];
  return { paths: [...unknown, ...dirty], code: unknown.length ? "UNTRACKED_OVERWRITE" : "TARGET_WORKTREE_DIRTY" };
}

// Git owns its own locks. Only recover our lock if its owner no longer exists.
async function exclusive(root, fn) {
  const common = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
  const lock = path.join(common, "projectshow-merge.lock");
  const id = randomUUID();
  const claim = path.join(common, "projectshow-claim-" + id);
  fs.writeFileSync(claim, JSON.stringify({ pid: process.pid, id }), { flag: "wx", mode: 0o600 });
  try {
    try { fs.linkSync(claim, lock); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      const previous = fs.readFileSync(lock, "utf8");
      const { pid } = JSON.parse(previous);
      if (!Number.isSafeInteger(pid) || pid <= 0) fail("MERGE_BUSY");
      try { process.kill(pid, 0); fail("MERGE_BUSY"); }
      catch (err) { if (err.code !== "ESRCH") fail("MERGE_BUSY"); }
      if (fs.readFileSync(lock, "utf8") !== previous) fail("MERGE_BUSY");
      fs.unlinkSync(lock);
      try { fs.linkSync(claim, lock); } catch { fail("MERGE_BUSY"); }
    }
    try { return await fn(); }
    finally {
      if (fs.statSync(lock).ino === fs.statSync(claim).ino) fs.unlinkSync(lock);
    }
  } finally { fs.unlinkSync(claim); }
}

function safeConflict(tx, file) {
  if (typeof file !== "string" || !file || file.length > 512 || /[\\:\x00-\x1f]/.test(file) ||
      file.split("/").some(p => !p || [".", "..", ".git"].includes(p.toLowerCase())) ||
      !tx.conflicts.has(file) || !allowed(file, tx.contract)) fail("UNSAFE_RESOLUTION");
  const full = path.join(tx.dir, file);
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 65536 || fs.realpathSync(full) !== full ||
      !git(tx.dir, "ls-files", "-u", "--", file).trim()) fail("UNSAFE_RESOLUTION");
  const content = fs.readFileSync(full, "utf8");
  if (/[\0\ufffd]/.test(content)) fail("UNSAFE_RESOLUTION");
  return { full, content, expectedHash: hash(content) };
}

function describe(tx) {
  return { taskId: tx.taskId, transactionId: tx.id, sourceHead: tx.sourceHead, targetHead: tx.targetHead,
    conflictFiles: [...tx.conflicts].map(clean), candidateCommit: tx.candidateCommit, tests: tx.tests,
    verificationPlan: tx.verificationPlan || null, verified: !!tx.verified, expiresAt: tx.expiresAt };
}

function prepare(tx) {
  checkHeads(tx);
  const {root, targetHead, sourceHead, dir} = tx;
  const radar = dryRunMergeRadar(root, targetHead, sourceHead);
  if (!radar.ok) fail("GIT_OPERATION_FAILED", { stderr: clean(radar.stderr || "") });
  git(root, "worktree", "add", "--detach", dir, targetHead);
  try { git(dir, "merge", "--no-commit", "--no-ff", sourceHead); }
  catch (err) {
    const conflicts = split(git(dir, "diff", "--diff-filter=U", "--name-only", "-z"));
    if (!radar.hasConflict || !conflicts.length) throw err;
    tx.conflicts = new Set(conflicts);
  }
  if (!tx.conflicts.size && git(dir, "write-tree").trim() !== radar.tree) fail("GIT_OPERATION_FAILED");
  if (!fs.existsSync(git(dir, "rev-parse", "--absolute-git-dir").trim() + "/MERGE_HEAD")) fail("STALE_SOURCE_HEAD");
  tx.indexTree = git(dir, "ls-files", "--stage", "-z");
  return describe(tx);
}

export function validateResolution(content) {
  if (typeof content !== "string" || Buffer.byteLength(content) > 65536 ||
      /\0|^[ \t]*(?:<{7,}|={7,}|>{7,}|\|{7,})|\[REDACTED\]/m.test(content) ||
      scanSecretsInText(content).length || scrubTraceText(content) !== content) fail("UNSAFE_RESOLUTION");
}

function resolve(tx, { path: file, expectedHash, content }) {
  const current = safeConflict(tx, file);
  if (current.expectedHash !== expectedHash || tx.indexTree !== git(tx.dir, "ls-files", "--stage", "-z")) fail("STALE_CONFLICT");
  validateResolution(content);
  const temp = path.join(tx.dir, ".resolution-" + randomUUID());
  fs.writeFileSync(temp, content, { flag: "wx", mode: fs.statSync(current.full).mode });
  fs.renameSync(temp, current.full);
  git(tx.dir, "add", "--", file);
  tx.conflicts.delete(file);
  tx.indexTree = git(tx.dir, "ls-files", "--stage", "-z");
  return describe(tx);
}

// Classify only inside the isolated transaction. Propagate flags, never
// conflict content, into the error, event stream and secretary trace.
function conflictRisk(tx) {
  if (tx.conflicts.size > 12) return { truncated: true };
  for (const file of tx.conflicts) {
    try {
      const { content } = safeConflict(tx, file);
      if (content.length > 12000) return { truncated: true };
      if (clean(file) !== file || scrubTraceText(redactSensitiveText(content)) !== content) return { redacted: true };
    } catch {
      // Includes non-text, inaccessible and out-of-scope files.
      return { truncated: true };
    }
  }
  return {};
}

async function verify(tx) {
  const {dir, targetHead, taskBranch, targetBranch, contract} = tx;
  tx.verified = false;
  tx.verificationPlan = null;
  if (tx.conflicts.size) fail("CONTENT_CONFLICT", { ...describe(tx), ...conflictRisk(tx) });
  if (tx.indexTree !== git(dir, "ls-files", "--stage", "-z")) fail("STALE_CONFLICT");
  if (!tx.candidateCommit) {
    if (rev(dir, "HEAD") !== targetHead || rev(dir, "MERGE_HEAD") !== tx.sourceHead) fail("STALE_CONFLICT");
    git(dir, "commit", "-m", "merge: " + taskBranch + " into " + targetBranch);
    tx.candidateCommit = rev(dir, "HEAD");
  }
  const files = changes(dir, targetHead, tx.candidateCommit);
  checkScope(files, contract);
  const scan = scanWorktreeForSecrets({ workDir: dir, baseCommit: targetHead });
  if (!scan.ok || scan.findings.length) fail("MERGE_VERIFY_FAILED", {
    check: "secrets", paths: [...new Set(scan.findings.map(f => clean(f.path)))],
  });
  const verifyCommands = [...(contract.verifyCommands || [])];
  const manifest = path.join(dir, "package.json");
  if (fs.existsSync(manifest)) {
    if (!fs.lstatSync(manifest).isFile()) fail("MERGE_VERIFY_FAILED", { check: "package.json" });
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(manifest, "utf8")); }
    catch { fail("MERGE_VERIFY_FAILED", { check: "package.json" }); }
    if (pkg.scripts?.test && !verifyCommands.some(c => /^(?:PATH="\$PATH:\/opt\/homebrew\/bin" )?npm test$/.test(c.trim()))) {
      verifyCommands.push("npm test");
    }
  }
  tx.tests = [];
  assertCandidate(tx);
  if (verifyCommands.length) {
    const report = await executeTaskVerifyCommands({
      task: { id: tx.taskId, runs: [{ id: tx.runId, worktreePath: dir }], contract: { verifyCommands } },
      timeoutMs: 120000,
      verification: { ...tx.verification, changedFiles: files },
    });
    tx.verificationPlan = report.verificationPlan || null;
    tx.tests = report.results.map(r => {
      const rawErr = r.stderr?.trim()
        || (r.ok ? "" : (String(r.stdout || "").split("\n").filter(l => /✖|failing tests:|AssertionError|Error:/.test(l)).slice(0, 6).join("\n") || String(r.stdout || "").slice(-600)));
      return { index: r.index, ok: r.ok, exitCode: r.exitCode,
        timedOut: r.timedOut, durationMs: r.durationMs, stderr: clean(rawErr || "") };
    });
    if (!report.allPassed || report.totalCount !== report.verificationPlan.commands.length) fail("MERGE_VERIFY_FAILED", { check: "tests" });
  }
  checkHeads(tx);
  assertCandidate(tx);
  tx.verified = true;
  return describe(tx);
}

function assertCandidate(tx) {
  const {dir, candidateCommit, sourceHead, targetHead} = tx;
  if (rev(dir, "HEAD") !== candidateCommit ||
      git(dir, "show", "-s", "--format=%P", candidateCommit).trim() !== targetHead + " " + sourceHead ||
      git(dir, "status", "--porcelain", "-z", "-uall")) fail("MERGE_VERIFY_FAILED", { check: "candidate_changed" });
}

// Only human approval may publish to normal/default branches; crazy_quorum is
// strictly restricted to advancing isolated crazy/<runId> sandbox branches.
function publish(tx, protect) {
  const { root, candidateCommit, targetHead, targetBranch, targetDir, sandboxRefOnly } = tx;
  if (!tx.verified) fail("MERGE_VERIFY_FAILED");
  checkHeads(tx);
  inspectRoot(root);
  assertCandidate(tx);
  if (sandboxRefOnly) {
    if (!isCrazySandboxBranch(targetBranch)) fail("USER_APPROVAL_REQUIRED");
    if (targetDir) {
      git(targetDir, "merge", "--ff-only", "--no-overwrite-ignore", candidateCommit);
      if (rev(targetDir, "HEAD") !== candidateCommit) fail("STALE_TARGET_HEAD");
    } else {
      git(root, "update-ref", "refs/heads/" + targetBranch, candidateCommit, targetHead);
      if (head(root, targetBranch, "STALE_TARGET_HEAD") !== candidateCommit) fail("STALE_TARGET_HEAD");
    }
    return { ...describe(tx), ok: true, commit: candidateCommit, sandboxBranch: targetBranch };
  }
  const files = changes(root, targetHead, candidateCommit);
  const overlap = dirtyOverlap(root, files);
  if (overlap.paths.length && !protect) fail(overlap.code, { paths: overlap.paths.map(clean) });
  let stash, warning, error;
  try {
    if (overlap.paths.length) {
      const label = "projectshow-" + tx.id;
      git(root, "stash", "push", "--include-untracked", "-m", label, "--", ...overlap.paths);
      if (!git(root, "log", "-1", "--format=%s", "refs/stash").trim().endsWith(label)) fail("GIT_OPERATION_FAILED");
      stash = rev(root, "refs/stash");
    }
    checkHeads(tx);
    inspectRoot(root);
    const remaining = dirtyOverlap(root, files);
    if (remaining.paths.length) fail(remaining.code, { paths: remaining.paths.map(clean) });
    git(root, "merge", "--ff-only", "--no-overwrite-ignore", candidateCommit);
    if (rev(root, "HEAD") !== candidateCommit) fail("STALE_TARGET_HEAD");
  } catch (err) { error = err; }
  finally {
    if (stash) {
      try {
        git(root, "stash", "apply", "--index", stash);
        if (rev(root, "refs/stash") === stash) git(root, "stash", "drop", "stash@{0}");
      } catch {
        // 若 stash 还原发生冲突，清理残留的未合并索引（UU）与冲突标记，避免后续 Git 合并报 could not write index；
        // 用户原始改动已完整保留在 stash 中供人工核对。
        try {
          const unmerged = [...new Set(
            git(root, "ls-files", "-u", "-z").split("\0").filter(Boolean)
              .map((entry) => entry.slice(entry.indexOf("\t") + 1)).filter(Boolean)
          )];
          if (unmerged.length) {
            git(root, "reset", "HEAD", "--", ...unmerged);
            git(root, "checkout", "HEAD", "--", ...unmerged);
          }
        } catch {}
        warning = { stash, paths: overlap.paths.map(clean),
          message: "本地改动未能完整恢复或清理，已保留 stash，请人工核对。" };
      }
    }
  }
  if (error) {
    if (warning) error.details = { ...error.details, warning };
    throw error;
  }
  return { ...describe(tx), ok: true, commit: candidateCommit, warning };
}

export function createMergeTransactions({ ttlMs = 30 * 60_000, audit = () => {} } = {}) {
  const active = new Map();
  function discard(tx) {
    clearTimeout(tx.timer);
    active.delete(tx.id);
    try { git(tx.root, "worktree", "remove", "--force", tx.dir); } catch { /* never remove an unrelated directory */ }
    try { fs.rmdirSync(path.dirname(tx.dir)); } catch {}
  }
  function expire(tx) {
    if (!tx.busy) discard(tx);
    else tx.timer = setTimeout(() => expire(tx), 1000).unref();
  }
  async function execute(spec, operation, args = {}) {
    if (!fs.existsSync(spec.root)) fail("GIT_OPERATION_FAILED");
    const root = fs.realpathSync(spec.root);
    const { taskId, runId, targetBranch = "main", taskBranch, sourceDir, targetDir = null, contract = {}, verification = {}, current = () => true } = spec;
    let tx;
    try {
      return await exclusive(root, async () => {
        const isQuorumSandbox = args.confirmedBy === "crazy_quorum" && isCrazySandboxBranch(targetBranch);
        if (operation === "publish" && args.confirmedBy !== "user" && args.confirmedBy !== "direct_trust" && !isQuorumSandbox) {
          fail("USER_APPROVAL_REQUIRED");
        }
        const sandboxRefOnly = isCrazySandboxBranch(targetBranch) &&
          git(root, "rev-parse", "--symbolic-full-name", "HEAD").trim() !== "refs/heads/" + targetBranch;
        if (args.transactionId) {
          tx = active.get(args.transactionId);
          if (!tx || tx.taskId !== taskId || tx.root !== root || tx.runId !== runId || tx.taskBranch !== taskBranch ||
              tx.targetBranch !== targetBranch || JSON.stringify(contract) !== JSON.stringify(tx.contract) ||
              JSON.stringify(verification) !== JSON.stringify(tx.verification)) {
            tx = null;
            fail("TRANSACTION_EXPIRED");
          }
          tx.busy = true;
          checkHeads(tx);
        } else {
          if (operation !== "prepare" && operation !== "publish") fail("TRANSACTION_EXPIRED");
          // 小卡片等未显式携带 transactionId 的确认合并：优先复用同一任务已验证且基线/契约未变的事务，避免重跑数十秒测试
          if (operation === "publish" && args.reuseVerified !== false) {
            for (const candidate of active.values()) {
              if (candidate.taskId !== taskId || candidate.root !== root || candidate.runId !== runId ||
                  candidate.taskBranch !== taskBranch || candidate.targetBranch !== targetBranch ||
                  !candidate.verified || candidate.busy ||
                  (args.targetHead && args.targetHead !== candidate.targetHead) ||
                  (args.sourceHead && args.sourceHead !== candidate.sourceHead) ||
                  JSON.stringify(contract) !== JSON.stringify(candidate.contract) ||
                  JSON.stringify(verification) !== JSON.stringify(candidate.verification)) continue;
              try {
                checkHeads(candidate);
                tx = candidate;
                tx.busy = true;
                break;
              } catch { /* 基线或工作区已变化，落入下方新建事务完整重验 */ }
            }
          }
          if (!tx) {
          const targetHead = head(root, targetBranch, "STALE_TARGET_HEAD");
          const sourceHead = head(root, taskBranch, "STALE_SOURCE_HEAD");
          tx = { id: randomUUID(), busy: true, taskId, runId, root, sourceDir, targetDir, sandboxRefOnly, targetHead, sourceHead, targetBranch,
            taskBranch, contract: structuredClone(contract), verification: structuredClone(verification), current, expiresAt: Date.now() + ttlMs, conflicts: new Set() };
          inspectRoot(root);
          if (args.targetHead && args.targetHead !== targetHead) fail("STALE_TARGET_HEAD");
          if (args.sourceHead && args.sourceHead !== sourceHead) fail("STALE_SOURCE_HEAD");
          const sourceClean = !sourceDir || !fs.existsSync(sourceDir) || !git(sourceDir, "status", "--porcelain", "-z", "-uall");
          if (sourceClean && isAncestor(root, sourceHead, targetHead)) {
            for (const old of active.values()) if (old.taskId === taskId && old.root === root) discard(old);
            if (operation === "publish") {
              audit("published_already_merged", { taskId, targetHead, sourceHead });
              return { ...describe(tx), ok: true, alreadyMerged: true, commit: targetHead, warning: "该任务分支已合入目标分支，已自动同步完成状态。" };
            }
            if (operation === "prepare") {
              return { ...describe(tx), alreadyMerged: true, verified: true, candidateCommit: targetHead, conflictFiles: [] };
            }
          }
          for (const old of active.values()) if (old.taskId === taskId && old.root === root) discard(old);
          const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-merge-")));
          tx.dir = path.join(parent, "candidate");
          try { prepare(tx); } catch (e) { discard(tx); throw e; }
          active.set(tx.id, tx);
          tx.timer = setTimeout(() => expire(tx), ttlMs).unref();
          audit("prepared", describe(tx));
          }
        }
        if (operation === "prepare") return describe(tx);
        if (operation === "conflicts") {
          const result = describe(tx);
          if (args.path !== undefined) {
            const { content, expectedHash } = safeConflict(tx, args.path);
            const text = scrubTraceText(redactSensitiveText(content));
            Object.assign(result, { path: clean(args.path), expectedHash, content: text.slice(0, 12000),
              truncated: text.length > 12000, redacted: content !== text });
          }
          return result;
        }
        if (operation === "resolve") return resolve(tx, args);
        if (operation !== "publish" && operation !== "verify") fail("GIT_OPERATION_FAILED");
        if (!tx.verified || operation === "verify") {
          await verify(tx);
          audit("verified", describe(tx));
        }
        if (operation === "verify") return describe(tx);
        const result = publish(tx, args.protect === true);
        discard(tx);
        return result;
      });
    } catch (err) {
      if (!err.details) err = failure("GIT_OPERATION_FAILED");
      if (tx && ["STALE_TARGET_HEAD", "STALE_SOURCE_HEAD", "TRANSACTION_EXPIRED", "MERGE_VERIFY_FAILED"].includes(err.code)) {
        tx.verified = false;
      }
      err.details = { ...(tx && describe(tx)), ...err.details };
      audit("blocked", { taskId, ...err.details });
      throw err;
    } finally { if (tx) tx.busy = false; }
  }
  return { execute, dispose() { for (const tx of active.values()) expire(tx); } };
}

export async function mergeTaskBranch(root, options) {
  const manager = createMergeTransactions();
  try { return await manager.execute({ ...options, root }, "publish", options); }
  catch (err) { return { ok: false, error: err.message, ...err.details }; }
  finally { manager.dispose(); }
}
