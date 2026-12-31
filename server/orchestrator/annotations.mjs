/**
 * orchestrator/annotations.mjs — 文件批注 sidecar CRUD（存储于 <projectRoot>/.projectshow/annotations/）
 *
 * 严格隔离在工程根目录内，原子落盘，不污染用户文稿与源码目录。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeSha256, resolveWritableWorkspaceFile } from "./file-tree.mjs";

const ALLOWED_KINDS = new Set(["comment", "todo", "ai_suggestion", "highlight"]);
const ALLOWED_STATUSES = new Set(["open", "resolved"]);

function httpError(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function annotationsRootDir(projectRoot) {
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  return { realRoot, dir: path.join(realRoot, ".projectshow", "annotations") };
}

function sidecarPathForFile(realRoot, relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  const hash = computeSha256(norm).slice(0, 16);
  const slug = norm.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48) || "file";
  return path.join(realRoot, ".projectshow", "annotations", `${slug}-${hash}.json`);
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

function readSidecar(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      version: 1,
      relPath: String(parsed.relPath || ""),
      updatedAt: parsed.updatedAt || "",
      items: Array.isArray(parsed.items) ? parsed.items : [],
    };
  } catch {
    return null;
  }
}

function normalizeAnchor(raw) {
  if (!raw || typeof raw !== "object") {
    return { lineStart: null, lineEnd: null, charStart: null, charEnd: null, section: "" };
  }
  const toPosInt = (v) => (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null);
  const lineStart = toPosInt(raw.lineStart);
  const lineEnd = toPosInt(raw.lineEnd ?? lineStart);
  const charStart = toPosInt(raw.charStart);
  const charEnd = toPosInt(raw.charEnd);
  return {
    lineStart,
    lineEnd: lineStart !== null && lineEnd !== null && lineEnd < lineStart ? lineStart : lineEnd,
    charStart,
    charEnd: charStart !== null && charEnd !== null && charEnd < charStart ? charStart : charEnd,
    section: String(raw.section || "").trim().slice(0, 120),
  };
}

function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((t) => String(t ?? "").trim().slice(0, 32)).filter(Boolean))].slice(0, 12);
}

function validateTargetRelPath(projectRoot, relPath) {
  const info = resolveWritableWorkspaceFile(projectRoot, relPath, { mustExist: false, allowInternal: false });
  return info;
}

/** 列出指定文件或整个工程的批注列表 */
export function listAnnotations(projectRoot, relPath = "", { status = "" } = {}) {
  const { realRoot, dir } = annotationsRootDir(projectRoot);
  const cleanStatus = ALLOWED_STATUSES.has(status) ? status : "";

  if (relPath && String(relPath).trim()) {
    const target = validateTargetRelPath(projectRoot, relPath);
    const sidecarPath = sidecarPathForFile(realRoot, target.relPath);
    const doc = readSidecar(sidecarPath);
    const allItems = doc?.items || [];
    const items = cleanStatus ? allItems.filter((i) => i.status === cleanStatus) : allItems;
    return {
      relPath: target.relPath,
      sidecarPath: path.relative(realRoot, sidecarPath).replace(/\\/g, "/"),
      total: allItems.length,
      openCount: allItems.filter((i) => i.status !== "resolved").length,
      items,
    };
  }

  const items = [];
  if (fs.existsSync(dir)) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const doc = readSidecar(path.join(dir, ent.name));
      if (!doc) continue;
      for (const item of doc.items) {
        if (!cleanStatus || item.status === cleanStatus) items.push(item);
      }
    }
  }
  items.sort((a, b) => String(b.updatedAt || b.createdAt || "").localeCompare(String(a.updatedAt || a.createdAt || "")));
  return {
    relPath: "",
    total: items.length,
    openCount: items.filter((i) => i.status !== "resolved").length,
    items,
  };
}

/** 新建一条文件批注 */
export function createAnnotation(
  projectRoot,
  { relPath, body, comment, text, quote = "", anchor = null, kind = "comment", author = "user", tags = [] } = {}
) {
  const target = validateTargetRelPath(projectRoot, relPath);
  const cleanBody = String(body ?? comment ?? text ?? "").trim();
  if (!cleanBody) {
    throw httpError("批注正文不能为空（请传 body 或 comment 字段）", 400);
  }
  const cleanKind = ALLOWED_KINDS.has(kind) ? kind : "comment";
  const now = new Date().toISOString();
  const item = {
    id: `ann_${crypto.randomBytes(6).toString("hex")}`,
    relPath: target.relPath,
    quote: String(quote || "").slice(0, 1000),
    anchor: normalizeAnchor(anchor),
    body: cleanBody.slice(0, 8000),
    kind: cleanKind,
    status: "open",
    author: String(author || "user").trim().slice(0, 64) || "user",
    tags: normalizeTags(tags),
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
  };

  const sidecarPath = sidecarPathForFile(target.realRoot, target.relPath);
  const doc = readSidecar(sidecarPath) || { version: 1, relPath: target.relPath, updatedAt: now, items: [] };
  doc.relPath = target.relPath;
  doc.updatedAt = now;
  doc.items = [item, ...doc.items];
  writeJsonAtomic(sidecarPath, doc);

  return {
    ok: true,
    annotation: item,
    sidecarPath: path.relative(target.realRoot, sidecarPath).replace(/\\/g, "/"),
  };
}

function locateAnnotationSidecar(projectRoot, annotationId, relPath = "") {
  const cleanId = String(annotationId || "").trim();
  if (!cleanId) throw httpError("缺少批注 ID", 400);
  const { realRoot, dir } = annotationsRootDir(projectRoot);

  if (relPath && String(relPath).trim()) {
    const target = validateTargetRelPath(projectRoot, relPath);
    const sidecarPath = sidecarPathForFile(realRoot, target.relPath);
    const doc = readSidecar(sidecarPath);
    const idx = doc ? doc.items.findIndex((i) => i.id === cleanId) : -1;
    if (idx === -1) throw httpError(`批注不存在: ${cleanId}`, 404, { code: "ANNOTATION_NOT_FOUND" });
    return { realRoot, sidecarPath, doc, idx };
  }

  if (fs.existsSync(dir)) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const sidecarPath = path.join(dir, ent.name);
      const doc = readSidecar(sidecarPath);
      const idx = doc ? doc.items.findIndex((i) => i.id === cleanId) : -1;
      if (idx !== -1) return { realRoot, sidecarPath, doc, idx };
    }
  }
  throw httpError(`批注不存在: ${cleanId}`, 404, { code: "ANNOTATION_NOT_FOUND" });
}

/** 更新一条已有批注 */
export function updateAnnotation(projectRoot, annotationId, patch = {}, { relPath = "" } = {}) {
  const { realRoot, sidecarPath, doc, idx } = locateAnnotationSidecar(
    projectRoot,
    annotationId,
    relPath || patch?.relPath || ""
  );
  const current = doc.items[idx];
  const now = new Date().toISOString();
  const next = { ...current, updatedAt: now };

  if (patch.body !== undefined) {
    const cleanBody = String(patch.body || "").trim();
    if (!cleanBody) throw httpError("批注正文 body 不能为空", 400);
    next.body = cleanBody.slice(0, 8000);
  }
  if (patch.quote !== undefined) {
    next.quote = String(patch.quote || "").slice(0, 1000);
  }
  if (patch.anchor !== undefined) {
    next.anchor = normalizeAnchor(patch.anchor);
  }
  if (patch.kind !== undefined) {
    if (!ALLOWED_KINDS.has(patch.kind)) {
      throw httpError(`无效批注类型: ${patch.kind}`, 400);
    }
    next.kind = patch.kind;
  }
  if (patch.status !== undefined) {
    if (!ALLOWED_STATUSES.has(patch.status)) {
      throw httpError(`无效批注状态: ${patch.status}`, 400);
    }
    next.status = patch.status;
    next.resolvedAt = patch.status === "resolved" ? (current.resolvedAt || now) : null;
  }
  if (patch.tags !== undefined) {
    next.tags = normalizeTags(patch.tags);
  }

  doc.items[idx] = next;
  doc.updatedAt = now;
  writeJsonAtomic(sidecarPath, doc);

  return {
    ok: true,
    annotation: next,
    sidecarPath: path.relative(realRoot, sidecarPath).replace(/\\/g, "/"),
  };
}

/** 删除一条批注 */
export function deleteAnnotation(projectRoot, annotationId, { relPath = "" } = {}) {
  const { realRoot, sidecarPath, doc, idx } = locateAnnotationSidecar(projectRoot, annotationId, relPath);
  const [removed] = doc.items.splice(idx, 1);
  doc.updatedAt = new Date().toISOString();
  writeJsonAtomic(sidecarPath, doc);
  return {
    ok: true,
    deletedId: removed.id,
    relPath: removed.relPath,
    remaining: doc.items.length,
    sidecarPath: path.relative(realRoot, sidecarPath).replace(/\\/g, "/"),
  };
}
