/**
 * orchestrator/file-tree.mjs — 沙箱工程文件树扫描器（防路径穿越 + Scope Guard 标注）
 */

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
const MAX_RAW_FILE_BYTES = 16 * 1024 * 1024;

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

const DEFAULT_IGNORE = new Set([".git", "node_modules", ".td-worktrees", ".DS_Store"]);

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
