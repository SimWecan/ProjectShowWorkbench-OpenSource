/**
 * routes/web.mjs — 正式控制台、悬浮指挥条静态资源与自定义图标托管（自动签发回环 SameSite=Strict Cookie）
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sendError } from "../core/http.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(path.dirname(__dirname));
const WEB_DIR = path.join(REPO_ROOT, "web");

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

const BASE_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const HTML_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};

function serveFile(res, absPath, extraHeaders = {}) {
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    return sendError(res, 404, "Static asset not found");
  }
  const ext = path.extname(absPath).toLowerCase();
  const body = fs.readFileSync(absPath);
  const secHeaders = ext === ".html" ? HTML_SECURITY_HEADERS : BASE_SECURITY_HEADERS;
  res.writeHead(200, {
    "Content-Type": MIME_MAP[ext] || "application/octet-stream",
    "Cache-Control": "no-store",
    "Content-Length": body.length,
    ...secHeaders,
    ...extraHeaders,
  });
  res.end(body);
}

export function registerWebRoutes(router, ctx) {
  const { security, orchestrator } = ctx;

  const serveConsole = async (_req, res) => {
    serveFile(res, path.join(WEB_DIR, "console.html"), {
      "Set-Cookie": security.buildSessionCookieHeader(),
    });
  };
  const serveFloatbar = async (_req, res) => {
    serveFile(res, path.join(WEB_DIR, "floatbar.html"), {
      "Set-Cookie": security.buildSessionCookieHeader(),
    });
  };

  router.get("/", serveConsole, { public: true });
  router.get("/console", serveConsole, { public: true });
  router.get("/floatbar", serveFloatbar, { public: true });

  router.get("/web/themes.css", async (_req, res) => {
    serveFile(res, path.join(WEB_DIR, "themes.css"));
  }, { public: true });

  for (const file of ["appearance.js", "appearance-controller.js"]) {
    router.get(`/web/${file}`, async (_req, res) => {
      serveFile(res, path.join(WEB_DIR, file));
    }, { public: true });
  }

  router.get("/web/console/:file", async (_req, res, params) => {
    serveFile(res, path.join(WEB_DIR, "console", path.basename(params.file)));
  }, { public: true });

  router.get("/web/floatbar/:file", async (_req, res, params) => {
    serveFile(res, path.join(WEB_DIR, "floatbar", path.basename(params.file)));
  }, { public: true });

  router.get("/brand/:file", async (_req, res, params) => {
    serveFile(res, path.join(WEB_DIR, "brand", path.basename(params.file)));
  }, { public: true });

  router.get("/icon/custom/:file", async (_req, res, params) => {
    serveFile(res, path.join(orchestrator.iconsDir, path.basename(params.file)));
  });
}
