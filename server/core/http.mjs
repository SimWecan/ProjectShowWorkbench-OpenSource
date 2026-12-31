/**
 * core/http.mjs — 微型零依赖 HTTP 路由器与限长 JSON 请求体读取
 */

export function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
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
