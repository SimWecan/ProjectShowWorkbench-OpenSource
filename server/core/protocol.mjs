/**
 * core/protocol.mjs — 脱敏、标识规范化与公共协议工具（零依赖）
 */

const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\btf_[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /(?:api[_-]?key|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*["']?[^\s"',;]{8,}["']?/gi,
];

/** 擦除文本中可能误入的 API Key / Bearer Token / 密码片段 */
export function scrubSecrets(raw) {
  let s = String(raw ?? "");
  for (const re of SECRET_PATTERNS) {
    s = s.replace(re, "[REDACTED]");
  }
  return s;
}

/** 生成用于界面展示的脱敏密钥预览 */
export function maskApiKey(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.length <= 8) return `****${s.slice(-2)}`;
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

/** 规范化 @ 成员名称（禁止空白与特殊注入字符） */
export function sanitizeMemberName(raw) {
  const s = String(raw || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}._-]+/gu, "")
    .slice(0, 48);
  return s;
}

/** 简单通配符匹配（支持 ** / * / ?，用于 Scope Guard 与文件树标注） */
export function matchGlob(filePath, pattern) {
  const normFile = String(filePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const normPat = String(pattern || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normPat) return false;
  let reStr = "^";
  for (let i = 0; i < normPat.length; i++) {
    const ch = normPat[i];
    if (ch === "*" && normPat[i + 1] === "*") {
      if (normPat[i + 2] === "/") {
        reStr += "(?:.*/)?";
        i += 2;
      } else {
        reStr += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      reStr += "[^/]*";
    } else if (ch === "?") {
      reStr += "[^/]";
    } else {
      reStr += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  reStr += "$";
  return new RegExp(reStr).test(normFile);
}
