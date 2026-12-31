/**
 * orchestrator/creative-workspace.mjs — 无 .git 创作模式轻量运行沙箱
 *
 * 为不含 .git 的文稿/素材/创作目录提供与 Git worktree 对齐的隔离生命周期：
 * - 隔离副本创建与基线清单（manifest sha256）采集
 * - 轻量检查点快照
 * - 基于基线清单的真实变更识别 + Scope Guard（allowedPaths / forbiddenPaths）
 * - 人类可读文本 Diff 生成（自动密钥脱敏）
 * - 冲突检测 + 写前 .projectshow/revisions 备份 + 原子回写主目录
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { matchGlob, scrubSecrets } from "../core/protocol.mjs";
import { computeSha256, createFileRevisionSnapshot } from "./file-tree.mjs";

const SANDBOX_IGNORE = new Set([".git", ".td-worktrees", ".projectshow", "node_modules", ".DS_Store"]);
const MAX_SANDBOX_FILES = 5000;
const MAX_SANDBOX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_DIFF_PREVIEW_BYTES = 64 * 1024;

function httpError(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.ps-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function writeFileAtomic(absPath, buffer, mode) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.ps-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, buffer);
    if (mode !== undefined) {
      try { fs.chmodSync(tmp, mode); } catch {}
    }
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function metaFilePath(sandboxPath) {
  return `${path.resolve(sandboxPath)}.meta.json`;
}

export function isCreativeSandbox(sandboxPath) {
  if (!sandboxPath) return false;
  return fs.existsSync(metaFilePath(sandboxPath));
}

function readSandboxMeta(sandboxPath) {
  const mp = metaFilePath(sandboxPath);
  if (!fs.existsSync(mp)) {
    throw httpError("创作沙箱元数据不存在", 404, { code: "SANDBOX_META_MISSING" });
  }
  return JSON.parse(fs.readFileSync(mp, "utf8"));
}

function scanDirectoryManifest(rootDir) {
  const realRoot = fs.realpathSync(path.resolve(rootDir));
  const files = {};
  let count = 0;

  function walk(dirAbs, prefix) {
    let entries = [];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (SANDBOX_IGNORE.has(ent.name)) continue;
      if (count >= MAX_SANDBOX_FILES) break;
      const abs = path.join(dirAbs, ent.name);
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;

      // 跳过逃逸出根目录的符号链接
      let realEnt;
      try {
        realEnt = fs.realpathSync(abs);
      } catch {
        continue;
      }
      if (realEnt !== realRoot && !realEnt.startsWith(`${realRoot}${path.sep}`)) continue;

      let stat;
      try {
        stat = fs.statSync(realEnt);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(realEnt, rel);
      } else if (stat.isFile()) {
        if (stat.size > MAX_SANDBOX_FILE_BYTES) continue;
        count += 1;
        const buf = fs.readFileSync(realEnt);
        files[rel] = {
          sha256: computeSha256(buf),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          mode: stat.mode & 0o777,
        };
      }
    }
  }

  walk(realRoot, "");
  return { realRoot, files, fileCount: count };
}

function hashManifest(filesMap) {
  const lines = Object.keys(filesMap)
    .sort()
    .map((rel) => `${rel}:${filesMap[rel].sha256}:${filesMap[rel].size}`)
    .join("\n");
  return computeSha256(lines);
}

/** 创建无 .git 创作模式轻量运行沙箱 */
export function createCreativeSandbox(projectRoot, { taskId, runId, sandboxPath, branch = "" } = {}) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const safeTask = String(taskId || "task").replace(/[^a-zA-Z0-9._-]/g, "-");
  const safeRun = String(runId || "run_01").replace(/[^a-zA-Z0-9._-]/g, "-");
  const targetDir = path.resolve(
    sandboxPath || path.join(realRoot, ".projectshow", "sandboxes", `${safeTask}-${safeRun}`)
  );

  // 确保沙箱位于工程根目录或指定路径下，不会覆盖工程根目录本身
  if (targetDir === realRoot) {
    return { ok: false, error: "创作沙箱目录不能与工程根目录相同" };
  }

  const { files: baselineManifest, fileCount } = scanDirectoryManifest(realRoot);
  fs.mkdirSync(targetDir, { recursive: true });

  for (const rel of Object.keys(baselineManifest)) {
    const src = path.join(realRoot, rel);
    const dst = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  const baseHash = hashManifest(baselineManifest);
  const resolvedBranch = branch || `creative/${safeTask}-${safeRun}`;
  const meta = {
    version: 1,
    mode: "creative_sandbox",
    projectRoot: realRoot,
    taskId: String(taskId || ""),
    runId: String(runId || ""),
    branch: resolvedBranch,
    sandboxPath: targetDir,
    baseHash,
    fileCount,
    createdAt: new Date().toISOString(),
    baselineManifest,
    checkpoints: [],
  };
  writeJsonAtomic(metaFilePath(targetDir), meta);

  return {
    ok: true,
    mode: "creative_sandbox",
    branch: resolvedBranch,
    worktreePath: targetDir,
    sandboxPath: targetDir,
    baseCommit: baseHash,
    baseHash,
    fileCount,
  };
}

/** 为创作沙箱创建轻量检查点（保存当前清单与相对基线改动的文件副本） */
export function createCreativeCheckpoint(sandboxPath, { taskId, runId, seq = 1 } = {}) {
  const meta = readSandboxMeta(sandboxPath);
  const { files: currentManifest } = scanDirectoryManifest(sandboxPath);
  const currentHash = hashManifest(currentManifest);
  const safeTask = String(taskId || meta.taskId || "task").replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeRun = String(runId || meta.runId || "run").replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeSeq = String(seq).padStart(3, "0");
  const ref = `creative-cp/${safeTask}/${safeRun}/${safeSeq}`;

  const cpDir = path.join(
    meta.projectRoot,
    ".projectshow",
    "sandboxes",
    ".checkpoints",
    safeTask,
    safeRun,
    safeSeq
  );
  fs.mkdirSync(cpDir, { recursive: true });

  let changedCount = 0;
  for (const [rel, entry] of Object.entries(currentManifest)) {
    const base = meta.baselineManifest?.[rel];
    if (!base || base.sha256 !== entry.sha256) {
      changedCount += 1;
      const dst = path.join(cpDir, "files", rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(sandboxPath, rel), dst);
    }
  }
  writeJsonAtomic(path.join(cpDir, "manifest.json"), {
    ref,
    hash: currentHash,
    createdAt: new Date().toISOString(),
    changedCount,
    files: currentManifest,
  });

  meta.checkpoints = [...(meta.checkpoints || []), { ref, hash: currentHash, createdAt: new Date().toISOString(), changedCount }];
  writeJsonAtomic(metaFilePath(sandboxPath), meta);

  return { ok: true, ref, commit: currentHash, hash: currentHash, changedCount };
}

function countTextLines(buf) {
  const text = buf.toString("utf8");
  return text ? text.split(/\r?\n/).length : 0;
}

/** 扫描创作沙箱相对基线的真实变更并执行 Scope Guard 校验 */
export function collectCreativeDiffAndScope(
  sandboxPath,
  { allowedPaths = [], forbiddenPaths = [] } = {}
) {
  const meta = readSandboxMeta(sandboxPath);
  const baseline = meta.baselineManifest || {};
  const { files: current } = scanDirectoryManifest(sandboxPath);

  const addedFiles = [];
  const modifiedFiles = [];
  const deletedFiles = [];
  const fileChanges = [];

  for (const rel of Object.keys(current).sort()) {
    if (!baseline[rel]) {
      addedFiles.push(rel);
      const addedLines = countTextLines(fs.readFileSync(path.join(sandboxPath, rel)));
      fileChanges.push({ path: rel, status: "added", addedLines, deletedLines: 0 });
    } else if (baseline[rel].sha256 !== current[rel].sha256) {
      modifiedFiles.push(rel);
      fileChanges.push({ path: rel, status: "modified", addedLines: 0, deletedLines: 0 });
    }
  }
  for (const rel of Object.keys(baseline).sort()) {
    if (!current[rel]) {
      deletedFiles.push(rel);
      fileChanges.push({ path: rel, status: "deleted", addedLines: 0, deletedLines: 0 });
    }
  }

  const changedFiles = [...addedFiles, ...modifiedFiles, ...deletedFiles].sort();
  const outOfScopeFiles = [];
  const forbiddenHits = [];

  for (const rel of changedFiles) {
    if (forbiddenPaths.length && forbiddenPaths.some((p) => matchGlob(rel, p))) {
      forbiddenHits.push(rel);
      outOfScopeFiles.push(rel);
      continue;
    }
    if (allowedPaths.length && !allowedPaths.some((p) => matchGlob(rel, p))) {
      outOfScopeFiles.push(rel);
    }
  }

  return {
    ok: true,
    mode: "creative_sandbox",
    changedFiles,
    addedFiles,
    modifiedFiles,
    deletedFiles,
    fileChanges,
    outOfScopeFiles,
    forbiddenHits,
    scopeBlocked: outOfScopeFiles.length > 0,
  };
}

/** 生成创作沙箱单文件文本 Diff（主目录基线 vs 沙箱改动，密钥脱敏） */
export function buildCreativeFileDiff(sandboxPath, relPath) {
  const meta = readSandboxMeta(sandboxPath);
  const norm = String(relPath || "").trim().replace(/\\/g, "/");
  if (!norm || norm.includes("..") || path.isAbsolute(norm)) {
    throw httpError("无效的文件相对路径", 400);
  }
  const srcRootFile = path.join(meta.projectRoot, norm);
  const sandboxFile = path.join(sandboxPath, norm);
  const beforeText = fs.existsSync(srcRootFile) ? fs.readFileSync(srcRootFile, "utf8") : "";
  const afterText = fs.existsSync(sandboxFile) ? fs.readFileSync(sandboxFile, "utf8") : "";
  const beforeLines = beforeText ? beforeText.split(/\r?\n/) : [];
  const afterLines = afterText ? afterText.split(/\r?\n/) : [];

  const diffLines = [`--- a/${norm}`, `+++ b/${norm}`];
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const a = beforeLines[i];
    const b = afterLines[i];
    if (a === b) {
      if (a !== undefined) diffLines.push(` ${a}`);
    } else {
      if (a !== undefined) diffLines.push(`-${a}`);
      if (b !== undefined) diffLines.push(`+${b}`);
    }
  }
  const rawDiff = scrubSecrets(diffLines.join("\n"));
  const truncated = Buffer.byteLength(rawDiff, "utf8") > MAX_DIFF_PREVIEW_BYTES;
  return {
    ok: true,
    mode: "creative_sandbox",
    relPath: norm,
    diff: truncated ? rawDiff.slice(0, MAX_DIFF_PREVIEW_BYTES) : rawDiff,
    truncated,
  };
}

/** 将创作沙箱变更安全回写到主工作区（Scope Guard + 基线冲突检测 + 写前 revisions 快照 + 原子写盘） */
export function applyCreativeSandboxToWorkspace(
  projectRoot,
  sandboxPath,
  { allowedPaths = [], forbiddenPaths = [], createRevisions = true, author = "user" } = {}
) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const meta = readSandboxMeta(sandboxPath);
  if (fs.realpathSync(meta.projectRoot) !== realRoot) {
    throw httpError("创作沙箱与目标工程根目录不匹配", 409, { code: "SANDBOX_ROOT_MISMATCH" });
  }

  const scope = collectCreativeDiffAndScope(sandboxPath, { allowedPaths, forbiddenPaths });
  if (scope.scopeBlocked) {
    throw httpError("Scope Guard 拦截：创作沙箱包含越界文件", 409, {
      code: "SCOPE_BLOCKED",
      details: {
        code: "SCOPE_BLOCKED",
        outOfScopeFiles: scope.outOfScopeFiles,
        forbiddenHits: scope.forbiddenHits,
      },
    });
  }

  // 检查主目录是否在沙箱运行期间被外部改动（防止静默覆盖用户的新修改）
  const baseline = meta.baselineManifest || {};
  const conflictFiles = [];
  for (const rel of scope.changedFiles) {
    const rootFile = path.join(realRoot, rel);
    const base = baseline[rel];
    const existsInRoot = fs.existsSync(rootFile);
    if (!base && existsInRoot) {
      // 沙箱新增了同名文件，但主目录也新出现了它
      const rootSha = computeSha256(fs.readFileSync(rootFile));
      const sandboxSha = computeSha256(fs.readFileSync(path.join(sandboxPath, rel)));
      if (rootSha !== sandboxSha) conflictFiles.push(rel);
    } else if (base && !existsInRoot && !scope.deletedFiles.includes(rel)) {
      conflictFiles.push(rel);
    } else if (base && existsInRoot) {
      const rootSha = computeSha256(fs.readFileSync(rootFile));
      if (rootSha !== base.sha256) conflictFiles.push(rel);
    }
  }
  if (conflictFiles.length) {
    throw httpError(`主目录文件已发生外部修改，合入中止: ${conflictFiles.join(", ")}`, 409, {
      code: "CONTENT_CONFLICT",
      details: { code: "CONTENT_CONFLICT", conflictFiles },
    });
  }

  const revisions = [];
  const appliedFiles = [];
  const deletedFiles = [];

  for (const rel of [...scope.addedFiles, ...scope.modifiedFiles]) {
    const src = path.join(sandboxPath, rel);
    const dst = path.join(realRoot, rel);
    if (createRevisions && fs.existsSync(dst)) {
      try {
        revisions.push(
          createFileRevisionSnapshot(realRoot, rel, {
            reason: "before_sandbox_apply",
            author,
            note: `合入创作沙箱 ${meta.runId || ""}`.trim(),
          })
        );
      } catch {}
    }
    const buf = fs.readFileSync(src);
    const mode = fs.statSync(src).mode & 0o777;
    writeFileAtomic(dst, buf, mode);
    appliedFiles.push(rel);
  }

  for (const rel of scope.deletedFiles) {
    const dst = path.join(realRoot, rel);
    if (fs.existsSync(dst)) {
      if (createRevisions) {
        try {
          revisions.push(
            createFileRevisionSnapshot(realRoot, rel, {
              reason: "before_sandbox_delete",
              author,
              note: `创作沙箱删除前备份 ${meta.runId || ""}`.trim(),
            })
          );
        } catch {}
      }
      fs.unlinkSync(dst);
      deletedFiles.push(rel);
    }
  }

  const afterHash = hashManifest(scanDirectoryManifest(realRoot).files);
  return {
    ok: true,
    mode: "creative_sandbox",
    commit: `creative-${afterHash.slice(0, 12)}`,
    appliedFiles,
    deletedFiles,
    changedFiles: scope.changedFiles,
    revisions,
    warning: "",
  };
}

/** 清理创作沙箱目录与元数据 */
export function cleanupCreativeSandbox(projectRoot, sandboxPath) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const sandboxesBase = path.join(realRoot, ".projectshow", "sandboxes");
  const target = path.resolve(sandboxPath);
  if (!target.startsWith(`${sandboxesBase}${path.sep}`)) {
    throw httpError("仅允许清理 .projectshow/sandboxes 下的创作沙箱", 403);
  }
  fs.rmSync(target, { recursive: true, force: true });
  const mp = metaFilePath(target);
  if (fs.existsSync(mp)) fs.unlinkSync(mp);
  return { ok: true, removed: target };
}
