/**
 * orchestrator/handoff-bundle.mjs — 多模态交接包构建器
 *
 * 将原文、编辑 Diff、文本批注、原图、标注合成图与局部重绘二值 Mask 打包为标准化交接包，
 * 严格校验工程根目录边界并强制对所有文本/Diff/批注执行密钥脱敏，原子落盘于
 * <projectRoot>/.projectshow/handoffs/<bundleId>.{json,md}。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";

const IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

const MAX_SOURCE_EXCERPT_BYTES = 64 * 1024;
const MAX_DIFF_BYTES = 48 * 1024;
const HANDOFF_VERSION = "projectshow.handoff.v1";

function httpError(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function sha256Of(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function writeAtomic(absPath, content) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.ps-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, absPath);
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function resolveSafeFile(projectRoot, relPath, { mustExist = true } = {}) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const raw = String(relPath || "").trim();
  if (!raw) throw httpError("缺少文件路径参数", 400);
  if (raw.includes("\0")) throw httpError("路径包含非法空字节", 400);
  const candidate = path.resolve(realRoot, raw);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw httpError(`拒绝访问：路径超出工程目录边界 (${raw})`, 403, { code: "OUT_OF_WORKSPACE" });
  }
  if (!fs.existsSync(candidate)) {
    if (mustExist) throw httpError(`文件不存在: ${raw}`, 404, { code: "FILE_NOT_FOUND" });
    return null;
  }
  const realTarget = fs.realpathSync(candidate);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw httpError(`拒绝访问：符号链接超出工程目录边界 (${raw})`, 403, { code: "SYMLINK_ESCAPE" });
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) throw httpError(`目标不是普通文件: ${raw}`, 400);
  return {
    realRoot,
    absPath: realTarget,
    relPath: path.relative(realRoot, realTarget).replace(/\\/g, "/"),
    stat,
  };
}

function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** 轻量行级 Unified 风格 Diff（自动密钥脱敏） */
export function computeLineDiff(beforeText, afterText, relPath = "file") {
  const a = String(beforeText ?? "").split(/\r?\n/);
  const b = String(afterText ?? "").split(/\r?\n/);
  const lines = [`--- a/${relPath}`, `+++ b/${relPath}`];
  let changed = false;
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (a[i] === b[i]) {
      if (a[i] !== undefined) lines.push(` ${a[i]}`);
    } else {
      changed = true;
      if (a[i] !== undefined) lines.push(`-${a[i]}`);
      if (b[i] !== undefined) lines.push(`+${b[i]}`);
    }
  }
  if (!changed) return { hasDiff: false, diff: "", truncated: false };
  const raw = scrubSecrets(lines.join("\n"));
  const truncated = Buffer.byteLength(raw, "utf8") > MAX_DIFF_BYTES;
  return { hasDiff: true, diff: truncated ? raw.slice(0, MAX_DIFF_BYTES) : raw, truncated };
}

function loadSidecarAnnotations(realRoot, relPath) {
  const annDir = path.join(realRoot, ".projectshow", "annotations");
  if (!fs.existsSync(annDir)) return [];
  const norm = String(relPath || "").replace(/\\/g, "/");
  const hash = sha256Of(norm).slice(0, 16);
  const slug = norm.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48) || "file";
  const sidecar = path.join(annDir, `${slug}-${hash}.json`);
  if (!fs.existsSync(sidecar)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(sidecar, "utf8"));
    return Array.isArray(parsed?.items) ? parsed.items : [];
  } catch {
    return [];
  }
}

function loadLatestRevisionContent(realRoot, relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  const hash = sha256Of(norm).slice(0, 16);
  const slug = norm.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48) || "file";
  const bucket = path.join(realRoot, ".projectshow", "revisions", `${slug}-${hash}`);
  const idxPath = path.join(bucket, "index.json");
  if (!fs.existsSync(idxPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8"));
    const latest = Array.isArray(parsed?.revisions) ? parsed.revisions[0] : null;
    if (!latest?.id) return null;
    const snapPath = path.join(bucket, `${latest.id}.snap`);
    if (!fs.existsSync(snapPath)) return null;
    return { revisionId: latest.id, content: fs.readFileSync(snapPath, "utf8") };
  } catch {
    return null;
  }
}

function discoverLatestImageExport(realRoot, sourceRelPath) {
  const srcAbs = path.resolve(realRoot, sourceRelPath);
  const dir = path.dirname(srcAbs);
  if (!fs.existsSync(dir)) return null;
  const found = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".annotations.json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, ent.name), "utf8"));
      if (parsed?.sourceRelPath === sourceRelPath) found.push(parsed);
    } catch {}
  }
  found.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return found[0] || null;
}

function describeArtifactFile(projectRoot, relPath) {
  if (!relPath) return null;
  const info = resolveSafeFile(projectRoot, relPath, { mustExist: true });
  const ext = path.extname(info.absPath).toLowerCase();
  const buf = fs.readFileSync(info.absPath);
  return {
    relPath: info.relPath,
    mime: IMAGE_MIMES[ext] || "application/octet-stream",
    size: info.stat.size,
    sha256: sha256Of(buf),
  };
}

function sanitizeAnnotations(items = []) {
  return (Array.isArray(items) ? items : [])
    .filter((x) => x && typeof x === "object")
    .slice(0, 100)
    .map((x) => ({
      id: String(x.id || ""),
      kind: String(x.kind || "comment"),
      status: String(x.status || "open"),
      lineStart: Number.isInteger(x.anchor?.lineStart) ? x.anchor.lineStart : (Number.isInteger(x.lineStart) ? x.lineStart : null),
      lineEnd: Number.isInteger(x.anchor?.lineEnd) ? x.anchor.lineEnd : (Number.isInteger(x.lineEnd) ? x.lineEnd : null),
      quote: scrubSecrets(String(x.quote || "")).slice(0, 300),
      body: scrubSecrets(String(x.body || "")).slice(0, 1000),
      tags: Array.isArray(x.tags) ? x.tags.map((t) => scrubSecrets(String(t)).slice(0, 32)).filter(Boolean) : [],
    }));
}

function sanitizePins(pins = []) {
  return (Array.isArray(pins) ? pins : [])
    .filter((p) => p && typeof p === "object")
    .slice(0, 50)
    .map((p, idx) => ({
      number: Number(p.number) || idx + 1,
      badge: String(p.badge || `(${idx + 1})`),
      x: Number.isFinite(Number(p.x)) ? Number(Number(p.x).toFixed(4)) : 0,
      y: Number.isFinite(Number(p.y)) ? Number(Number(p.y).toFixed(4)) : 0,
      comment: scrubSecrets(String(p.comment || "")).slice(0, 500),
    }));
}

/** 将多模态交接包渲染为结构化、可直接发给外部 @AI 的 Markdown 提示词 */
export function renderHandoffPrompt(bundle) {
  const lines = [
    `【ProjectShow 多模态交接包 · ${bundle.id}】`,
    bundle.instruction ? `目标要求：${bundle.instruction}` : "目标要求：请结合以下原文/批注/视觉标注产物协助优化或修改。",
  ];

  if (bundle.source) {
    lines.push(`主文件：#${bundle.source.relPath}（类型：${bundle.source.kind}，${bundle.source.size} B）`);
  }

  if (bundle.textAnnotations?.length) {
    lines.push("", "【文本批注】");
    for (const a of bundle.textAnnotations) {
      const loc = a.lineStart ? `L${a.lineStart}${a.lineEnd && a.lineEnd > a.lineStart ? `-L${a.lineEnd}` : ""}` : "全文";
      const tagStr = a.tags?.length ? ` [${a.tags.map((t) => `#${t}`).join(" ")}]` : "";
      const quoteStr = a.quote ? `「${a.quote}」→ ` : "";
      lines.push(`- (${loc}${tagStr}) ${quoteStr}${a.body}`);
    }
  }

  if (bundle.textDiff?.hasDiff && bundle.textDiff.diff) {
    lines.push("", "【编辑改动 Diff】", "```diff", bundle.textDiff.diff, "```");
  } else if (bundle.source?.kind === "text" && bundle.source.excerpt) {
    lines.push("", "【原文摘录】", "```", bundle.source.excerpt, "```");
  }

  const vis = bundle.visualArtifacts;
  if (vis && (vis.originalImage || vis.annotatedImage || vis.maskImage || vis.pins?.length)) {
    lines.push("", "【视觉产物与标注坐标】");
    if (vis.originalImage) lines.push(`- 原图留底：#${vis.originalImage.relPath}`);
    if (vis.annotatedImage) lines.push(`- 标注合成图：#${vis.annotatedImage.relPath}`);
    if (vis.maskImage) lines.push(`- 局部重绘二值 Mask（白区重绘/黑区保留）：#${vis.maskImage.relPath}`);
    if (vis.transform?.rotation) lines.push(`- 旋转角度：${vis.transform.rotation}°`);
    if (vis.transform?.crop) {
      const c = vis.transform.crop;
      lines.push(`- 裁剪区域（归一化）：x=${c.x}, y=${c.y}, w=${c.w}, h=${c.h}`);
    }
    if (vis.pins?.length) {
      lines.push("- 序号图钉意见（归一化坐标 0~1）：");
      for (const p of vis.pins) {
        lines.push(`  ${p.badge} (${p.x}, ${p.y}) ${p.comment || "见图钉标注位置"}`);
      }
    }
  }

  if (bundle.attachments?.length) {
    lines.push("", "【附加参考文件】");
    for (const att of bundle.attachments) lines.push(`- #${att.relPath}`);
  }

  lines.push("", `交接包清单：#${bundle.bundleRelPath}`);
  return scrubSecrets(lines.join("\n"));
}

/** 构建并持久化标准化多模态交接包 */
export function buildHandoffBundle(projectRoot, input = {}) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const sourcePath = String(input.sourcePath || input.path || "").trim();
  const instruction = scrubSecrets(String(input.instruction || input.note || "").trim()).slice(0, 4000);

  let source = null;
  let sourceTextRaw = "";
  let isImageSource = false;

  if (sourcePath) {
    const info = resolveSafeFile(realRoot, sourcePath, { mustExist: true });
    const ext = path.extname(info.absPath).toLowerCase();
    const buf = fs.readFileSync(info.absPath);
    const hash = sha256Of(buf);
    if (IMAGE_MIMES[ext]) {
      isImageSource = true;
      source = {
        relPath: info.relPath,
        kind: "image",
        mime: IMAGE_MIMES[ext],
        size: info.stat.size,
        sha256: hash,
      };
    } else if (isBinaryBuffer(buf)) {
      source = {
        relPath: info.relPath,
        kind: "binary",
        mime: "application/octet-stream",
        size: info.stat.size,
        sha256: hash,
      };
    } else {
      sourceTextRaw = buf.toString("utf8");
      const scrubbed = scrubSecrets(sourceTextRaw);
      const includeSource = input.includeSource !== false;
      const truncated = Buffer.byteLength(scrubbed, "utf8") > MAX_SOURCE_EXCERPT_BYTES;
      source = {
        relPath: info.relPath,
        kind: "text",
        mime: ext === ".html" || ext === ".htm" ? "text/html" : "text/plain",
        size: info.stat.size,
        sha256: hash,
        excerpt: includeSource ? (truncated ? scrubbed.slice(0, MAX_SOURCE_EXCERPT_BYTES) : scrubbed) : "",
        truncated: includeSource && truncated,
      };
    }
  }

  // 1. 编辑 Diff：支持显式 diff、调用方传入 editedContent 或自动对比最近历史快照
  let textDiff = { hasDiff: false, source: "none", diff: "", truncated: false };
  if (typeof input.diff === "string" && input.diff.trim()) {
    const clean = scrubSecrets(input.diff.trim());
    const truncated = Buffer.byteLength(clean, "utf8") > MAX_DIFF_BYTES;
    textDiff = { hasDiff: true, source: "explicit", diff: truncated ? clean.slice(0, MAX_DIFF_BYTES) : clean, truncated };
  } else if (typeof input.editedContent === "string" && source?.kind === "text") {
    const d = computeLineDiff(sourceTextRaw, input.editedContent, source.relPath);
    textDiff = { ...d, source: d.hasDiff ? "edited_content" : "none" };
  } else if (source?.kind === "text" && input.includeRevisionDiff !== false) {
    const rev = loadLatestRevisionContent(realRoot, source.relPath);
    if (rev && rev.content !== sourceTextRaw) {
      const d = computeLineDiff(rev.content, sourceTextRaw, source.relPath);
      textDiff = { ...d, source: d.hasDiff ? "revision_snapshot" : "none", revisionId: rev.revisionId };
    }
  }

  // 2. 文本批注：优先采用显式传入，否则自动读取 .projectshow/annotations sidecar
  const rawAnns = Array.isArray(input.annotations)
    ? input.annotations
    : (source?.relPath ? loadSidecarAnnotations(realRoot, source.relPath) : []);
  const textAnnotations = sanitizeAnnotations(
    input.onlyOpenAnnotations !== false ? rawAnns.filter((a) => a?.status !== "resolved") : rawAnns
  );

  // 3. 视觉产物：原图、标注合成图、局部重绘二值 Mask 与归一化坐标图钉
  let discoveredExport = null;
  if (isImageSource && source?.relPath && input.autoDiscoverImageArtifacts !== false) {
    discoveredExport = discoverLatestImageExport(realRoot, source.relPath);
  }
  const origImgPath = input.originalImagePath || (isImageSource ? source.relPath : "");
  const annotImgPath = input.annotatedImagePath || discoveredExport?.artifacts?.annotatedPath || "";
  const maskImgPath = input.maskImagePath || discoveredExport?.artifacts?.maskPath || "";
  const pins = sanitizePins(input.pins || discoveredExport?.pins || []);
  const transform = input.transform || discoveredExport?.transform || null;

  const originalImage = origImgPath ? describeArtifactFile(realRoot, origImgPath) : null;
  const annotatedImage = annotImgPath ? describeArtifactFile(realRoot, annotImgPath) : null;
  const maskImage = maskImgPath ? describeArtifactFile(realRoot, maskImgPath) : null;
  const hasVisual = Boolean(originalImage || annotatedImage || maskImage || pins.length);
  const visualArtifacts = hasVisual
    ? { originalImage, annotatedImage, maskImage, pins, transform }
    : null;

  // 4. 附加文件列表
  const attachments = [];
  for (const attPath of (Array.isArray(input.attachments) ? input.attachments : []).slice(0, 20)) {
    const desc = describeArtifactFile(realRoot, attPath);
    if (desc) attachments.push(desc);
  }

  const hasText = Boolean(source?.kind === "text" || textDiff.hasDiff || textAnnotations.length);
  const modality = hasText && hasVisual ? "multimodal" : hasVisual ? "image" : "text";

  const now = new Date();
  const stamp = now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const id = `hb_${stamp}_${crypto.randomBytes(3).toString("hex")}`;
  const bundleRelPath = `.projectshow/handoffs/${id}.json`;
  const promptRelPath = `.projectshow/handoffs/${id}.md`;

  const bundle = {
    version: HANDOFF_VERSION,
    id,
    createdAt: now.toISOString(),
    modality,
    instruction,
    source,
    textDiff,
    textAnnotations,
    visualArtifacts,
    attachments,
    bundleRelPath,
    promptRelPath,
    prompt: "",
  };
  bundle.prompt = renderHandoffPrompt(bundle);

  writeAtomic(path.join(realRoot, bundleRelPath), `${JSON.stringify(bundle, null, 2)}\n`);
  writeAtomic(path.join(realRoot, promptRelPath), `${bundle.prompt}\n`);

  return bundle;
}

/** 列出工程内已构建的多模态交接包（新到旧） */
export function listHandoffBundles(projectRoot, { sourcePath = "" } = {}) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const dir = path.join(realRoot, ".projectshow", "handoffs");
  if (!fs.existsSync(dir)) return [];
  const normFilter = String(sourcePath || "").trim().replace(/\\/g, "/");
  const list = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, ent.name), "utf8"));
      if (normFilter && parsed?.source?.relPath !== normFilter) continue;
      list.push(parsed);
    } catch {}
  }
  list.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return list;
}

/** 按 ID 安全读取单条交接包 */
export function readHandoffBundle(projectRoot, bundleId) {
  const cleanId = String(bundleId || "").trim();
  if (!/^hb_[a-zA-Z0-9_-]+$/.test(cleanId)) {
    throw httpError("无效的交接包 ID", 400);
  }
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const abs = path.join(realRoot, ".projectshow", "handoffs", `${cleanId}.json`);
  if (!fs.existsSync(abs)) {
    throw httpError(`交接包不存在: ${cleanId}`, 404, { code: "HANDOFF_NOT_FOUND" });
  }
  return JSON.parse(fs.readFileSync(abs, "utf8"));
}
