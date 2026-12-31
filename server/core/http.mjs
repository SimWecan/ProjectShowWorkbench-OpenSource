/**
 * core/http.mjs — 微型零依赖 HTTP 路由器与限长 JSON 请求体读取
 */

import { createHash } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";

const compress = promisify(gzip);

function sendBody(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendJson(res, status, data) {
  if (!res.writableEnded) sendBody(res, status, JSON.stringify(data));
}

// A browser can reuse only blocks it already holds at the same index. Hash the
// actual wire content (including queue overlays), never timestamps or SSE IDs.
// Serialize once before yielding so metadata and rows describe one snapshot.
function taskBody(data, header) {
  const { tasks, ...meta } = data;
  if (!header?.startsWith("v1.") || tasks.length < 128) return JSON.stringify(data);
  const known = header.slice(3).split(".", 96);
  const width = Math.max(64, Math.ceil(tasks.length / 96)); // request header under 4.2 KiB
  const chunks = [];
  let size = 0;
  for (let i = 0; i < tasks.length; i += width) {
    const json = JSON.stringify(tasks.slice(i, i + width));
    size += Buffer.byteLength(json);
    if (size > 8 * 1024 * 1024) return JSON.stringify(data);
    const hash = createHash("sha256").update(json).digest("base64url");
    chunks.push(known[chunks.length] === hash ? '["' + hash + '"]' : '["' + hash + '",' + json + ']');
  }
  const fields = JSON.stringify(meta).slice(1, -1);
  return '{"blocks":[' + chunks.join(",") + ']' + (fields ? ',' + fields : '') + '}';
}

// Opt in only for large task lists. Do not buffer SSE or delay dispatch receipts.
export async function sendTaskList(req, res, data) {
  const header = req.headers["x-ps-tree"];
  const body = taskBody(data, header);
  res.setHeader("Vary", "Accept-Encoding, X-PS-Tree");
  const gzipAllowed = (req.headers["accept-encoding"] || "").split(",").some(value => {
    const match = /^\s*gzip\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(value);
    return match && Number(match[1] ?? 1) > 0;
  });
  if (!gzipAllowed || Buffer.byteLength(body) < (header && data.tasks.length >= 128 ? 4096 : 65536)) return sendBody(res, 200, body);
  const bytes = await compress(body, { level: 1 });
  if (res.destroyed || res.writableEnded) return;
  res.setHeader("Content-Encoding", "gzip");
  sendBody(res, 200, bytes);
}

export function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { ok: false, error: message, ...extra });
}

export async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds limit (${maxBytes} bytes)`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error("Invalid JSON body");
    err.statusCode = 400;
    throw err;
  }
}

function compilePattern(pattern) {
  const keys = [];
  const escaped = pattern
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { regex: new RegExp(`^${escaped}$`), keys };
}

export function createRouter() {
  const routes = [];

  function register(method, pattern, handler, options = {}) {
    const { regex, keys } = compilePattern(pattern);
    routes.push({ method: method.toUpperCase(), regex, keys, handler, options });
  }

  function match(method, pathname) {
    const m = method.toUpperCase();
    for (const r of routes) {
      if (r.method !== m) continue;
      const res = r.regex.exec(pathname);
      if (!res) continue;
      const params = {};
      r.keys.forEach((k, idx) => {
        params[k] = decodeURIComponent(res[idx + 1]);
      });
      return { handler: r.handler, params, options: r.options };
    }
    return null;
  }

  return {
    get: (p, h, o) => register("GET", p, h, o),
    post: (p, h, o) => register("POST", p, h, o),
    put: (p, h, o) => register("PUT", p, h, o),
    patch: (p, h, o) => register("PATCH", p, h, o),
    delete: (p, h, o) => register("DELETE", p, h, o),
    match,
  };
}
