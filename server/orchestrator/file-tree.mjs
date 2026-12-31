/**
 * orchestrator/file-tree.mjs — 沙箱工程文件树扫描器（防路径穿越 + Scope Guard 标注）
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { matchGlob, scrubSecrets } from "../core/protocol.mjs";

const IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

const MAX_PREVIEW_TEXT_BYTES = 512 * 1024;
const MAX_EDIT_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_RAW_FILE_BYTES = 16 * 1024 * 1024;
const PROTECTED_EXPORT_DIRS = new Set([".git", ".td-worktrees"]);
const EXPORT_IMAGE_MIMES = {
  "image/png": { ext: ".png", check: (b) => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  "image/jpeg": { ext: ".jpg", check: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/webp": { ext: ".webp", check: (b) => b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP" },
};
const CIRCLED_NUMS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";

function imgHttpError(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, Number(n.toFixed(6))));
}

const PROTECTED_TOP_DIRS = new Set([".git", ".td-worktrees", ".projectshow"]);

function httpError(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

export function computeSha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hasBinaryNul(buf) {
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function assertNotProtectedPath(relPath, allowInternal = false) {
  if (allowInternal) return;
  const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const firstSeg = norm.split("/")[0];
  if (PROTECTED_TOP_DIRS.has(firstSeg)) {
    throw httpError(`拒绝写入受保护的内部目录: ${firstSeg}`, 403, { code: "PROTECTED_PATH" });
  }
}

function nearestExistingRealpath(targetPath) {
  let cursor = path.resolve(targetPath);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return fs.realpathSync(cursor);
}

export function resolveWritableWorkspaceFile(projectRoot, relPath, { mustExist = true, allowInternal = false } = {}) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const rawRel = String(relPath || "").trim();
  if (!rawRel) {
    throw httpError("缺少文件路径参数", 400);
  }
  if (rawRel.includes("\0")) {
    throw httpError("文件路径包含非法空字节", 400);
  }
  const candidate = path.resolve(realRoot, rawRel);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw httpError("拒绝访问：请求文件超出当前工程根目录边界", 403, { code: "OUT_OF_WORKSPACE" });
  }
  if (candidate === realRoot) {
    throw httpError("文件路径不能指向工程根目录本身", 400);
  }
  const lexicalRel = path.relative(realRoot, candidate).replace(/\\/g, "/");
  assertNotProtectedPath(lexicalRel, allowInternal);

  if (fs.existsSync(candidate)) {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      const realTarget = fs.realpathSync(candidate);
      if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
        throw httpError("拒绝访问：符号链接超出当前工程根目录边界", 403, { code: "SYMLINK_ESCAPE" });
      }
      const resolvedRel = path.relative(realRoot, realTarget).replace(/\\/g, "/");
      assertNotProtectedPath(resolvedRel, allowInternal);
      const stat = fs.statSync(realTarget);
      if (!stat.isFile()) throw httpError("仅支持读写普通文件，不支持目录", 400);
      return { realRoot, absPath: realTarget, relPath: resolvedRel, exists: true, stat };
    }
    const realTarget = fs.realpathSync(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
      throw httpError("拒绝访问：符号链接超出当前工程根目录边界", 403, { code: "SYMLINK_ESCAPE" });
    }
    const resolvedRel = path.relative(realRoot, realTarget).replace(/\\/g, "/");
    assertNotProtectedPath(resolvedRel, allowInternal);
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) throw httpError("仅支持读写普通文件，不支持目录", 400);
    return { realRoot, absPath: realTarget, relPath: resolvedRel, exists: true, stat };
  }

  if (mustExist) {
    throw httpError(`文件不存在: ${rawRel}`, 404, { code: "FILE_NOT_FOUND" });
  }

  const ancestorReal = nearestExistingRealpath(path.dirname(candidate));
  if (ancestorReal !== realRoot && !ancestorReal.startsWith(`${realRoot}${path.sep}`)) {
    throw httpError("拒绝访问：父目录符号链接超出当前工程根目录边界", 403, { code: "SYMLINK_ESCAPE" });
  }
  return { realRoot, absPath: candidate, relPath: lexicalRel, exists: false, stat: null };
}

function writeBufferAtomically(absPath, buffer, { mode } = {}) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.ps-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    const fd = fs.openSync(tmpPath, "w", mode ?? 0o644);
    try {
      fs.writeSync(fd, buffer, 0, buffer.length, 0);
      try { fs.fsyncSync(fd); } catch {}
    } finally {
      fs.closeSync(fd);
    }
    if (mode !== undefined) {
      try { fs.chmodSync(tmpPath, mode); } catch {}
    }
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function revisionBucketDir(realRoot, relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  const hash = computeSha256(norm).slice(0, 16);
  const slug = norm.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48) || "file";
  return path.join(realRoot, ".projectshow", "revisions", `${slug}-${hash}`);
}

function readRevisionIndex(bucketDir) {
  const indexPath = path.join(bucketDir, "index.json");
  if (!fs.existsSync(indexPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    return Array.isArray(parsed?.revisions) ? parsed.revisions : [];
  } catch {
    return [];
  }
}

function writeRevisionIndex(bucketDir, relPath, revisions) {
  const indexPath = path.join(bucketDir, "index.json");
  const payload = JSON.stringify(
    { version: 1, relPath, updatedAt: new Date().toISOString(), revisions },
    null,
    2
  ) + "\n";
  writeBufferAtomically(indexPath, Buffer.from(payload, "utf8"));
}

/** 创建 .projectshow/revisions 历史快照 */
export function createFileRevisionSnapshot(
  projectRoot,
  relPath,
  { reason = "before_edit", author = "user", note = "", maxRevisions = 50 } = {}
) {
  const { realRoot, absPath, relPath: safeRel, stat } = resolveWritableWorkspaceFile(projectRoot, relPath, {
    mustExist: true,
  });
  if (stat.size > MAX_EDIT_TEXT_BYTES) {
    throw httpError("文件超过 2MB 快照上限", 413);
  }
  const buf = fs.readFileSync(absPath);
  const sha256 = computeSha256(buf);
  const bucketDir = revisionBucketDir(realRoot, safeRel);
  fs.mkdirSync(bucketDir, { recursive: true });

  const now = new Date();
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const revId = `rev_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
  const blobPath = path.join(bucketDir, `${revId}.snap`);
  writeBufferAtomically(blobPath, buf);

  const entry = {
    id: revId,
    relPath: safeRel,
    sha256,
    size: buf.length,
    mtimeMs: stat.mtimeMs,
    createdAt: now.toISOString(),
    reason: String(reason || "before_edit").slice(0, 48),
    author: String(author || "user").slice(0, 64),
    note: String(note || "").slice(0, 240),
  };

  const existing = readRevisionIndex(bucketDir);
  const next = [entry, ...existing];
  const limit = Math.max(1, Math.min(200, Number(maxRevisions) || 50));
  const kept = next.slice(0, limit);
  const dropped = next.slice(limit);
  for (const old of dropped) {
    try {
      const oldBlob = path.join(bucketDir, `${old.id}.snap`);
      if (fs.existsSync(oldBlob)) fs.unlinkSync(oldBlob);
    } catch {}
  }
  writeRevisionIndex(bucketDir, safeRel, kept);
  return entry;
}

/** 列出指定文件的 .projectshow/revisions 历史快照（新到旧） */
export function listFileRevisions(projectRoot, relPath) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const rawRel = String(relPath || "").trim();
  if (!rawRel) throw httpError("缺少文件路径参数", 400);
  const candidate = path.resolve(realRoot, rawRel);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw httpError("拒绝访问：请求文件超出当前工程根目录边界", 403);
  }
  const safeRel = path.relative(realRoot, candidate).replace(/\\/g, "/");
  assertNotProtectedPath(safeRel, false);
  const bucketDir = revisionBucketDir(realRoot, safeRel);
  return {
    relPath: safeRel,
    revisions: readRevisionIndex(bucketDir),
  };
}

/** 读取单条历史快照内容（未脱敏，用于预览/恢复） */
export function readFileRevision(projectRoot, relPath, revisionId) {
  const cleanId = String(revisionId || "").trim();
  if (!/^rev_[a-zA-Z0-9_-]+$/.test(cleanId)) {
    throw httpError("无效的历史快照 ID", 400);
  }
  const { relPath: safeRel, revisions } = listFileRevisions(projectRoot, relPath);
  const meta = revisions.find((r) => r.id === cleanId);
  if (!meta) {
    throw httpError(`历史快照不存在: ${cleanId}`, 404, { code: "REVISION_NOT_FOUND" });
  }
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const blobPath = path.join(revisionBucketDir(realRoot, safeRel), `${cleanId}.snap`);
  if (!fs.existsSync(blobPath)) {
    throw httpError(`历史快照文件已丢失: ${cleanId}`, 404, { code: "REVISION_BLOB_MISSING" });
  }
  const content = fs.readFileSync(blobPath, "utf8");
  return { ...meta, content };
}

/** 未脱敏安全读取文件用于编辑器（附带 mtimeMs + sha256 乐观锁令牌） */
export function readProjectFileForEdit(projectRoot, relPath) {
  const { absPath, relPath: safeRel, stat } = resolveWritableWorkspaceFile(projectRoot, relPath, {
    mustExist: true,
  });
  const name = path.basename(absPath);
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_MIMES[ext]) {
    throw httpError("图片文件不支持文本编辑", 415, { code: "UNSUPPORTED_MEDIA_TYPE" });
  }
  if (stat.size > MAX_EDIT_TEXT_BYTES) {
    throw httpError("文件超过 2MB 文本编辑上限", 413, { code: "FILE_TOO_LARGE" });
  }
  const buf = fs.readFileSync(absPath);
  if (hasBinaryNul(buf)) {
    throw httpError("二进制文件不支持文本编辑", 415, { code: "BINARY_FILE" });
  }
  const content = buf.toString("utf8");
  const sha256 = computeSha256(buf);
  const lineCount = content ? content.split(/\r?\n/).length : 0;
  const kind = ext === ".html" || ext === ".htm" ? "html" : ext === ".md" || ext === ".markdown" ? "markdown" : "text";
  return {
    name,
    relPath: safeRel,
    ext,
    kind,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
    mtimeMs: stat.mtimeMs,
    sha256,
    lineCount,
    content,
    editable: true,
    unscrubbed: true,
  };
}

/** 基于 mtimeMs + sha256 乐观锁的原子写盘（自动生成 .projectshow/revisions 历史快照） */
export function writeProjectFileAtomic(
  projectRoot,
  relPath,
  {
    content,
    expectedMtimeMs,
    expectedSha256,
    createSnapshot = true,
    author = "user",
    note = "",
    reason = "before_edit",
  } = {}
) {
  if (typeof content !== "string") {
    throw httpError("缺少有效的文本内容字段 content", 400);
  }
  const nextBuf = Buffer.from(content, "utf8");
  if (nextBuf.length > MAX_EDIT_TEXT_BYTES) {
    throw httpError("写入内容超过 2MB 限制", 413, { code: "FILE_TOO_LARGE" });
  }
  if (hasBinaryNul(nextBuf)) {
    throw httpError("不允许写入包含二进制 NUL 字节的内容", 400);
  }

  const hasMtime = expectedMtimeMs !== undefined && expectedMtimeMs !== null && expectedMtimeMs !== "";
  const hasSha = typeof expectedSha256 === "string" && expectedSha256.trim().length > 0;
  if (!hasMtime && !hasSha) {
    throw httpError("缺少乐观锁校验参数 expectedMtimeMs / expectedSha256", 428, {
      code: "PRECONDITION_REQUIRED",
    });
  }

  const { absPath, relPath: safeRel, stat } = resolveWritableWorkspaceFile(projectRoot, relPath, {
    mustExist: true,
  });
  const ext = path.extname(absPath).toLowerCase();
  if (IMAGE_MIMES[ext]) {
    throw httpError("图片文件不支持文本覆盖写入", 415, { code: "UNSUPPORTED_MEDIA_TYPE" });
  }
  const currentBuf = fs.readFileSync(absPath);
  if (hasBinaryNul(currentBuf)) {
    throw httpError("二进制文件不支持文本覆盖写入", 415, { code: "BINARY_FILE" });
  }

  const actualMtimeMs = stat.mtimeMs;
  const actualSha256 = computeSha256(currentBuf);
  const mtimeMismatch = hasMtime && (!Number.isFinite(Number(expectedMtimeMs)) || Math.abs(Number(expectedMtimeMs) - actualMtimeMs) > 1);
  const shaMismatch = hasSha && String(expectedSha256).trim().toLowerCase() !== actualSha256;

  if (mtimeMismatch || shaMismatch) {
    throw httpError("文件已被外部修改，乐观锁校验未通过，请刷新或另存为新版本", 409, {
      code: "FILE_CONFLICT",
      details: {
        code: "FILE_CONFLICT",
        relPath: safeRel,
        mtimeMismatch,
        shaMismatch,
        expectedMtimeMs: hasMtime ? Number(expectedMtimeMs) : null,
        actualMtimeMs,
        expectedSha256: hasSha ? String(expectedSha256).trim().toLowerCase() : null,
        actualSha256,
        currentContent: currentBuf.toString("utf8"),
      },
    });
  }

  const nextSha256 = computeSha256(nextBuf);
  const changed = nextSha256 !== actualSha256;
  let snapshot = null;
  if (createSnapshot && changed) {
    snapshot = createFileRevisionSnapshot(projectRoot, safeRel, { reason, author, note });
  }

  writeBufferAtomically(absPath, nextBuf, { mode: stat.mode & 0o777 });
  const afterStat = fs.statSync(absPath);
  const lineCount = content ? content.split(/\r?\n/).length : 0;
  return {
    ok: true,
    changed,
    snapshot,
    file: {
      name: path.basename(absPath),
      relPath: safeRel,
      ext,
      size: afterStat.size,
      mtime: afterStat.mtime.toISOString(),
      mtimeMs: afterStat.mtimeMs,
      sha256: nextSha256,
      lineCount,
    },
  };
}

/** 恢复指定历史快照（走乐观锁原子写盘并在恢复前备份当前版本） */
export function restoreFileRevision(
  projectRoot,
  relPath,
  revisionId,
  { expectedMtimeMs, expectedSha256, author = "user", note = "" } = {}
) {
  const rev = readFileRevision(projectRoot, relPath, revisionId);
  const written = writeProjectFileAtomic(projectRoot, rev.relPath, {
    content: rev.content,
    expectedMtimeMs,
    expectedSha256,
    createSnapshot: true,
    author,
    note: note || `恢复自快照 ${rev.id}`,
    reason: "before_restore",
  });
  return {
    ...written,
    restoredFrom: rev.id,
  };
}

function deriveNextVersionRelPath(realRoot, sourceRel, suffix = "") {
  const dir = path.posix.dirname(sourceRel);
  const ext = path.posix.extname(sourceRel);
  const base = path.posix.basename(sourceRel, ext);
  const cleanSuffix = String(suffix || "").trim().replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "-");
  if (cleanSuffix) {
    const cand = dir === "." ? `${base}-${cleanSuffix}${ext}` : `${dir}/${base}-${cleanSuffix}${ext}`;
    if (!fs.existsSync(path.resolve(realRoot, cand))) return cand;
  }
  const stem = base.replace(/\.v\d+$/i, "");
  for (let v = 2; v <= 999; v += 1) {
    const cand = dir === "." ? `${stem}.v${v}${ext}` : `${dir}/${stem}.v${v}${ext}`;
    if (!fs.existsSync(path.resolve(realRoot, cand))) return cand;
  }
  const fallback = `${stem}.v${Date.now()}${ext}`;
  return dir === "." ? fallback : `${dir}/${fallback}`;
}

/** 另存为新版本（绝不静默覆盖既有文件，原子写盘并记录初始快照） */
export function saveProjectFileAsNewVersion(
  projectRoot,
  sourceRelPath,
  { content, targetRelPath = "", suffix = "", author = "user", note = "" } = {}
) {
  const source = resolveWritableWorkspaceFile(projectRoot, sourceRelPath, { mustExist: true });
  let text = content;
  if (text === undefined) {
    const rawBuf = fs.readFileSync(source.absPath);
    if (hasBinaryNul(rawBuf)) {
      throw httpError("二进制文件不支持文本另存为新版本", 415, { code: "BINARY_FILE" });
    }
    text = rawBuf.toString("utf8");
  }
  if (typeof text !== "string") {
    throw httpError("另存内容必须是字符串", 400);
  }
  const outBuf = Buffer.from(text, "utf8");
  if (outBuf.length > MAX_EDIT_TEXT_BYTES) {
    throw httpError("另存内容超过 2MB 限制", 413, { code: "FILE_TOO_LARGE" });
  }
  if (hasBinaryNul(outBuf)) {
    throw httpError("不允许写入包含二进制 NUL 字节的内容", 400);
  }

  const chosenRel = String(targetRelPath || "").trim() || deriveNextVersionRelPath(source.realRoot, source.relPath, suffix);
  const target = resolveWritableWorkspaceFile(projectRoot, chosenRel, { mustExist: false });
  if (target.exists) {
    throw httpError(`目标文件已存在，请更换新版本路径: ${target.relPath}`, 409, {
      code: "FILE_EXISTS",
      details: { code: "FILE_EXISTS", targetRelPath: target.relPath },
    });
  }

  writeBufferAtomically(target.absPath, outBuf, { mode: source.stat.mode & 0o777 });
  const afterStat = fs.statSync(target.absPath);
  const sha256 = computeSha256(outBuf);
  const snapshot = createFileRevisionSnapshot(projectRoot, target.relPath, {
    reason: "save_as",
    author,
    note: note || `另存自 ${source.relPath}`,
  });
  const lineCount = text ? text.split(/\r?\n/).length : 0;
  return {
    ok: true,
    sourceRelPath: source.relPath,
    snapshot,
    file: {
      name: path.basename(target.absPath),
      relPath: target.relPath,
      ext: path.extname(target.absPath).toLowerCase(),
      size: afterStat.size,
      mtime: afterStat.mtime.toISOString(),
      mtimeMs: afterStat.mtimeMs,
      sha256,
      lineCount,
    },
  };
}

export function decodeImageDataUrl(dataUrl, { maxBytes = MAX_RAW_FILE_BYTES } = {}) {
  const raw = String(dataUrl || "").trim();
  const match = raw.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (!match) {
    throw imgHttpError("无效的图片 DataURL（仅支持 PNG / JPEG / WebP Base64）", 400, { code: "INVALID_IMAGE_DATA" });
  }
  const mime = match[1].toLowerCase();
  const spec = EXPORT_IMAGE_MIMES[mime];
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (!buffer.length || buffer.length > maxBytes) {
    throw imgHttpError(`图片产物大小不合法或超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`, 413, { code: "IMAGE_TOO_LARGE" });
  }
  if (!spec.check(buffer)) {
    throw imgHttpError(`图片二进制头与声明类型 ${mime} 不匹配`, 400, { code: "INVALID_IMAGE_MAGIC" });
  }
  return { mime, ext: spec.ext, buffer };
}

export function normalizeImageAnnotationsPayload(raw = {}) {
  const width = Math.max(1, Math.round(Number(raw.width) || 1));
  const height = Math.max(1, Math.round(Number(raw.height) || 1));
  const shapesIn = Array.isArray(raw.shapes) ? raw.shapes : [];
  const shapes = [];
  const pins = [];

  for (const s of shapesIn.slice(0, 500)) {
    if (!s || typeof s !== "object") continue;
    const type = String(s.type || "").trim();
    const color = String(s.color || "#ef4444").slice(0, 32);
    const strokeWidth = Math.max(1, Math.min(64, Number(s.strokeWidth) || 3));
    const id = String(s.id || `sh_${shapes.length + 1}`).slice(0, 64);
    if (type === "rect" || type === "ellipse") {
      shapes.push({ id, type, x: clamp01(s.x), y: clamp01(s.y), w: clamp01(s.w), h: clamp01(s.h), color, strokeWidth, label: String(s.label || "").slice(0, 300) });
    } else if (type === "arrow") {
      shapes.push({ id, type, x1: clamp01(s.x1), y1: clamp01(s.y1), x2: clamp01(s.x2), y2: clamp01(s.y2), color, strokeWidth, label: String(s.label || "").slice(0, 300) });
    } else if (type === "brush") {
      const pts = (Array.isArray(s.points) ? s.points : []).slice(0, 2000).map((pt) => [clamp01(pt?.[0]), clamp01(pt?.[1])]);
      if (pts.length) shapes.push({ id, type, points: pts, color, strokeWidth });
    } else if (type === "pin") {
      const num = Math.max(1, Math.round(Number(s.number) || pins.length + 1));
      const badge = num >= 1 && num <= CIRCLED_NUMS.length ? CIRCLED_NUMS[num - 1] : `(${num})`;
      const pin = { id, type: "pin", number: num, badge, x: clamp01(s.x), y: clamp01(s.y), color, comment: String(s.comment || "").trim().slice(0, 1000) };
      shapes.push(pin);
      pins.push(pin);
    }
  }

  const maskIn = Array.isArray(raw.maskStrokes) ? raw.maskStrokes : [];
  const maskStrokes = maskIn.slice(0, 500).map((st) => ({
    radius: clamp01(st?.radius ?? 0.02),
    points: (Array.isArray(st?.points) ? st.points : []).slice(0, 2000).map((pt) => [clamp01(pt?.[0]), clamp01(pt?.[1])]),
  })).filter((st) => st.points.length > 0);

  const rawRot = Number(raw.transform?.rotation ?? raw.rotation ?? 0);
  const rotation = [0, 90, 180, 270].includes(((rawRot % 360) + 360) % 360) ? ((rawRot % 360) + 360) % 360 : 0;
  const rawCrop = raw.transform?.crop ?? raw.crop ?? null;
  const crop = rawCrop && typeof rawCrop === "object"
    ? { x: clamp01(rawCrop.x), y: clamp01(rawCrop.y), w: clamp01(rawCrop.w), h: clamp01(rawCrop.h) }
    : null;

  return {
    version: 1,
    coordinateSpace: "normalized_0_1",
    width,
    height,
    transform: { rotation, crop },
    shapes,
    pins,
    mask: { hasMask: maskStrokes.length > 0 || Boolean(raw.maskDataUrl), strokeCount: maskStrokes.length, strokes: maskStrokes },
  };
}

function resolveSafeExportDir(realRoot, outputDir = "", sourceRelPath = "") {
  const relDir = String(outputDir || "").trim() || path.posix.dirname(sourceRelPath.replace(/\\/g, "/"));
  const cleanDir = relDir === "." ? "" : relDir;
  const absDir = path.resolve(realRoot, cleanDir || ".");
  if (absDir !== realRoot && !absDir.startsWith(`${realRoot}${path.sep}`)) {
    throw imgHttpError("拒绝写入：导出目录超出工程根目录边界", 403, { code: "OUT_OF_WORKSPACE" });
  }
  const relOut = path.relative(realRoot, absDir).replace(/\\/g, "/");
  const top = relOut.split("/")[0];
  if (PROTECTED_EXPORT_DIRS.has(top)) {
    throw imgHttpError(`拒绝写入受保护目录: ${top}`, 403, { code: "PROTECTED_PATH" });
  }
  return { absDir, relDir: relOut };
}

/** 原图留底保存图片矢量标注合成图、二值 Mask 与归一化坐标 JSON */
export function saveImageAnnotationArtifacts(projectRoot, sourceRelPath, payload = {}) {
  const source = resolveWorkspaceFile(projectRoot, sourceRelPath);
  const srcExt = path.extname(source.absPath).toLowerCase();
  if (!IMAGE_MIMES[srcExt]) {
    throw imgHttpError("仅支持对图片文件保存矢量批注与 Mask 产物", 415, { code: "NOT_AN_IMAGE" });
  }

  const normalized = normalizeImageAnnotationsPayload(payload);
  const annotatedDecoded = payload.annotatedDataUrl ? decodeImageDataUrl(payload.annotatedDataUrl) : null;
  const maskDecoded = payload.maskDataUrl ? decodeImageDataUrl(payload.maskDataUrl) : null;
  if (!annotatedDecoded && !maskDecoded && !normalized.shapes.length && !normalized.mask.hasMask) {
    throw imgHttpError("未提供可导出的标注合成图、Mask 或批注数据", 400);
  }

  const { absDir, relDir } = resolveSafeExportDir(source.realRoot, payload.outputDir, source.relPath);
  const srcBase = path.basename(source.absPath, srcExt).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_");
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14) + "_" + crypto.randomBytes(2).toString("hex");
  const prefix = `${srcBase}.${stamp}`;

  const toRel = (name) => (relDir ? `${relDir}/${name}` : name);
  const artifacts = { annotatedPath: null, maskPath: null, metadataPath: null };

  if (annotatedDecoded) {
    const fname = `${prefix}.annotated${annotatedDecoded.ext}`;
    const rel = toRel(fname);
    if (rel === source.relPath) throw imgHttpError("严禁覆盖原图文件", 409, { code: "ORIGINAL_PROTECTED" });
    writeBufferAtomically(path.join(absDir, fname), annotatedDecoded.buffer);
    artifacts.annotatedPath = rel;
  }
  if (maskDecoded) {
    const fname = `${prefix}.mask${maskDecoded.ext}`;
    const rel = toRel(fname);
    if (rel === source.relPath) throw imgHttpError("严禁覆盖原图文件", 409, { code: "ORIGINAL_PROTECTED" });
    writeBufferAtomically(path.join(absDir, fname), maskDecoded.buffer);
    artifacts.maskPath = rel;
  }

  const metaFname = `${prefix}.annotations.json`;
  const metaRel = toRel(metaFname);
  const metadata = {
    ...normalized,
    sourceRelPath: source.relPath,
    sourceSha256: crypto.createHash("sha256").update(fs.readFileSync(source.absPath)).digest("hex"),
    artifacts: { ...artifacts, metadataPath: metaRel },
    createdAt: new Date().toISOString(),
  };
  writeBufferAtomically(path.join(absDir, metaFname), Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, "utf8"));
  artifacts.metadataPath = metaRel;

  return {
    ok: true,
    sourceRelPath: source.relPath,
    originalPreserved: true,
    artifacts,
    metadata,
  };
}

/** 列出指定图片已导出的标注与 Mask 产物 */
export function listImageAnnotationArtifacts(projectRoot, sourceRelPath) {
  const source = resolveWorkspaceFile(projectRoot, sourceRelPath);
  const dir = path.dirname(source.absPath);
  const exportsList = [];
  if (fs.existsSync(dir)) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".annotations.json")) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, ent.name), "utf8"));
        if (parsed?.sourceRelPath === source.relPath) exportsList.push(parsed);
      } catch {}
    }
  }
  exportsList.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return { sourceRelPath: source.relPath, exports: exportsList };
}

function resolveWorkspaceFile(projectRoot, relPath) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const rawRel = String(relPath || "").trim();
  if (!rawRel) {
    throw Object.assign(new Error("缺少文件路径参数"), { statusCode: 400 });
  }
  const candidate = path.resolve(realRoot, rawRel);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw Object.assign(new Error("拒绝访问：请求文件超出当前工程根目录边界"), { statusCode: 403 });
  }
  if (!fs.existsSync(candidate)) {
    throw Object.assign(new Error(`文件不存在: ${rawRel}`), { statusCode: 404 });
  }
  const realTarget = fs.realpathSync(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw Object.assign(new Error("拒绝访问：符号链接超出当前工程根目录边界"), { statusCode: 403 });
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw Object.assign(new Error("仅支持预览文件，不支持直接读取目录"), { statusCode: 400 });
  }
  return {
    realRoot,
    absPath: realTarget,
    relPath: path.relative(realRoot, realTarget).replace(/\\/g, "/"),
    stat,
  };
}

/** 安全读取工程目录内单个文件（防越界 + 密钥脱敏 + 图片/HTML/文本/二进制识别） */
export function readProjectFile(projectRoot, relPath) {
  const { absPath, relPath: safeRel, stat } = resolveWorkspaceFile(projectRoot, relPath);
  const name = path.basename(absPath);
  const ext = path.extname(name).toLowerCase();
  const baseInfo = {
    name,
    relPath: safeRel,
    ext,
    size: stat.size,
    mtime: stat.mtime.toISOString(),
  };

  if (IMAGE_MIMES[ext]) {
    return { ...baseInfo, kind: "image", mime: IMAGE_MIMES[ext] };
  }

  const readSize = Math.min(stat.size, MAX_PREVIEW_TEXT_BYTES);
  const fd = fs.openSync(absPath, "r");
  let buf;
  try {
    buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, 0);
  } finally {
    fs.closeSync(fd);
  }

  // 检测是否包含二进制 NUL 字节
  const sampleLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }
  if (isBinary) {
    return { ...baseInfo, kind: "binary" };
  }

  const text = scrubSecrets(buf.toString("utf8"));
  const lineCount = text ? text.split(/\r?\n/).length : 0;
  const kind = ext === ".html" || ext === ".htm" ? "html" : "text";
  return {
    ...baseInfo,
    kind,
    content: text,
    lineCount,
    truncated: stat.size > MAX_PREVIEW_TEXT_BYTES,
  };
}

/** 安全读取工程目录内原始文件字节（供图片预览与沙箱 HTML 预览使用） */
export function readProjectFileRaw(projectRoot, relPath) {
  const { absPath, relPath: safeRel, stat } = resolveWorkspaceFile(projectRoot, relPath);
  if (stat.size > MAX_RAW_FILE_BYTES) {
    throw Object.assign(new Error("文件超过 16MB 预览上限"), { statusCode: 413 });
  }
  const ext = path.extname(absPath).toLowerCase();
  const mime =
    IMAGE_MIMES[ext] ||
    (ext === ".html" || ext === ".htm" ? "text/html; charset=utf-8" : "text/plain; charset=utf-8");
  return {
    absPath,
    relPath: safeRel,
    mime,
    buffer: fs.readFileSync(absPath),
  };
}

/**
 * 列出用户主目录 ($HOME) 下指定路径的子文件夹，供浏览器端可视化文件夹选择器使用。
 * 严格限制在 $HOME 边界内，仅返回目录（并标注是否包含 .git）。
 */
export function listHomeDirectories(requestedPath = "", { rootOverride = "" } = {}) {
  const rawHome = path.resolve(rootOverride || os.homedir());
  const realHome = fs.realpathSync(rawHome);
  const raw = String(requestedPath || "").trim();
  const candidate = raw ? path.resolve(raw) : realHome;

  const insideLexical = (p, base) => p === base || p.startsWith(`${base}${path.sep}`);
  if (!insideLexical(candidate, realHome) && !insideLexical(candidate, rawHome)) {
    const err = new Error("拒绝访问：文件夹浏览器仅允许在当前用户主目录内浏览");
    err.statusCode = 403;
    throw err;
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    const err = new Error(`目录不存在: ${candidate}`);
    err.statusCode = 404;
    throw err;
  }
  const realDir = fs.realpathSync(candidate);
  if (realDir !== realHome && !realDir.startsWith(`${realHome}${path.sep}`)) {
    const err = new Error("拒绝访问：符号链接超出当前用户主目录边界");
    err.statusCode = 403;
    throw err;
  }

  let entries = [];
  try {
    entries = fs.readdirSync(realDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const dirs = [];
  for (const ent of entries) {
    if (ent.name.startsWith(".") || ent.name === "node_modules") continue;
    if (!ent.isDirectory()) continue;
    const abs = path.join(realDir, ent.name);
    let isGit = false;
    try {
      isGit = fs.existsSync(path.join(abs, ".git"));
    } catch {}
    dirs.push({ name: ent.name, path: abs, isGit });
  }
  dirs.sort((a, b) => {
    if (a.isGit !== b.isGit) return a.isGit ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const parentPath = realDir === realHome ? null : path.dirname(realDir);
  return {
    home: realHome,
    current: realDir,
    parent: parentPath,
    isGit: fs.existsSync(path.join(realDir, ".git")),
    dirs,
  };
}

/**
 * 列出用户主目录 ($HOME) 下指定路径的子文件夹与 .html/.htm 文件，
 * 供浏览器端可视化文件选择器导入本地 HTML 生成工程进度树使用（严格限制在 $HOME 边界内）。
 */
export function listHomeHtmlBrowser(requestedPath = "", { rootOverride = "" } = {}) {
  const base = listHomeDirectories(requestedPath, { rootOverride });
  let entries = [];
  try {
    entries = fs.readdirSync(base.current, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const files = [];
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (ext !== ".html" && ext !== ".htm") continue;
    const abs = path.join(base.current, ent.name);
    let size = 0;
    let mtime = "";
    try {
      const st = fs.statSync(abs);
      size = st.size;
      mtime = st.mtime.toISOString();
    } catch {}
    files.push({ name: ent.name, path: abs, size, mtime });
  }
  files.sort((a, b) => a.name.localeCompare(b.name));

  return { ...base, files };
}

const DEFAULT_IGNORE = new Set([".git", "node_modules", ".td-worktrees", ".projectshow", ".DS_Store"]);

export function scanProjectFileTree(
  projectRoot,
  {
    subpath = "",
    maxDepth = 5,
    maxEntries = 1000,
    allowedPaths = [],
    outOfScopeFiles = [],
  } = {}
) {
  const realRoot = fs.realpathSync(projectRoot);
  const candidate = path.resolve(realRoot, subpath || ".");

  // 先做词法边界校验，避免对不存在的越界路径泄露 ENOENT
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    const err = new Error("拒绝访问：请求路径超出当前工程根目录边界");
    err.statusCode = 403;
    throw err;
  }

  const realTarget = fs.realpathSync(candidate);

  // 再做 realpath 校验，防符号链接逃逸
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    const err = new Error("拒绝访问：请求路径超出当前工程根目录边界");
    err.statusCode = 403;
    throw err;
  }

  const outOfScopeSet = new Set(outOfScopeFiles.map((f) => f.replace(/\\/g, "/")));
  let count = 0;
  let truncated = false;

  function walk(dirAbs, relPrefix, depth) {
    if (depth > maxDepth) return [];
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return [];
    }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const nodes = [];
    for (const ent of entries) {
      if (DEFAULT_IGNORE.has(ent.name)) continue;
      if (count >= maxEntries) {
        truncated = true;
        break;
      }
      const abs = path.join(dirAbs, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;

      // 跳过指向根目录之外的符号链接
      try {
        const realEnt = fs.realpathSync(abs);
        if (realEnt !== realRoot && !realEnt.startsWith(`${realRoot}${path.sep}`)) continue;
      } catch {
        continue;
      }

      count += 1;
      if (ent.isDirectory()) {
        nodes.push({
          name: ent.name,
          path: rel,
          type: "dir",
          children: walk(abs, rel, depth + 1),
        });
      } else {
        const inScope = allowedPaths.some((p) => matchGlob(rel, p));
        const outOfScope = outOfScopeSet.has(rel);
        nodes.push({
          name: ent.name,
          path: rel,
          type: "file",
          inScope,
          outOfScope,
        });
      }
    }
    return nodes;
  }

  const startRel = realTarget === realRoot ? "" : path.relative(realRoot, realTarget).replace(/\\/g, "/");
  return {
    root: realRoot,
    subpath: startRel,
    truncated,
    totalEntries: count,
    nodes: walk(realTarget, startRel, 0),
  };
}
