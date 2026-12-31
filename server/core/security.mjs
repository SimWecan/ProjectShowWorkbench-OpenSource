/**
 * core/security.mjs — 本机回环校验、主令牌签发与鉴权（支持 Header、Bearer 与 SameSite=Strict 回环 Cookie）
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function createSecurity({ dataDir, token: explicitToken } = {}) {
  let token = explicitToken || "";
  if (!token && dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tokenPath = path.join(dataDir, ".token");
    if (fs.existsSync(tokenPath)) {
      token = fs.readFileSync(tokenPath, "utf8").trim();
    }
    if (!token) {
      token = `ps_${crypto.randomBytes(24).toString("hex")}`;
      fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
    }
  }
  if (!token) {
    token = `ps_${crypto.randomBytes(24).toString("hex")}`;
  }

  function isLoopbackHostHeader(hostHeader) {
    if (!hostHeader) return true;
    const raw = String(hostHeader).trim().toLowerCase();
    const hostOnly = raw.startsWith("[")
      ? raw.slice(0, raw.indexOf("]") + 1)
      : raw.split(":")[0];
    return LOOPBACK_HOSTS.has(hostOnly);
  }

  function extractToken(req) {
    const hdr = req.headers["x-ps-token"];
    if (typeof hdr === "string" && hdr.trim()) return hdr.trim();
    const auth = req.headers["authorization"];
    if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
      return auth.slice(7).trim();
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.ps_token) return cookies.ps_token;
    return "";
  }

  function verifyToken(req) {
    const provided = extractToken(req);
    if (!provided || provided.length !== token.length) return false;
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(token));
  }

  function buildSessionCookieHeader() {
    return `ps_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`;
  }

  return {
    token,
    isLoopbackHostHeader,
    verifyToken,
    buildSessionCookieHeader,
  };
}
