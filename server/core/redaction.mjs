import { scrubSecrets } from "./protocol.mjs";

const REDACTED = "***REDACTED***";

/** 共享的日志、快照与 SSE 脱敏规则；扫描定位与验证计划必须复用同一套规则。 */
export const SECRET_RULES = [
  {
    kind: "pem_private_key",
    priority: 10,
    re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    redacted: "-----BEGIN *** PRIVATE KEY-----",
  },
  {
    kind: "jwt",
    priority: 20,
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    redacted: "eyJ***REDACTED***",
  },
  {
    kind: "database_url_with_password",
    priority: 30,
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|mssql|sqlserver):\/\/[^:\s\/]+:[^@\s]+@[^\s"'`]+/gi,
    redacted: "[REDACTED_CONNECTION_STRING]",
  },
  {
    kind: "aws_access_key",
    priority: 40,
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    redacted: "AKIA***REDACTED***",
  },
  {
    kind: "github_token",
    priority: 50,
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g,
    redacted: "gh***REDACTED***",
  },
  {
    kind: "openai_like_token",
    priority: 60,
    re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
    redacted: "sk-***REDACTED***",
  },
  {
    kind: "terrafin_token",
    priority: 62,
    re: /\btf_[A-Za-z0-9_-]{12,}\b/g,
    redacted: "tf_***REDACTED***",
  },
  {
    kind: "google_api_key",
    priority: 65,
    re: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    redacted: "AIza***REDACTED***",
  },
  {
    kind: "bearer_token",
    priority: 70,
    re: /\bBearer\s+[A-Za-z0-9._~+\/=-]{12,}/gi,
    redacted: "Bearer ***REDACTED***",
  },
  {
    kind: "generic_secret_assignment",
    priority: 80,
    re: /\b(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|aws_secret_access_key|password|passwd|pwd)\b\s*[:=]\s*["']?([^\s"'`,;]{6,})/gi,
    redacted: REDACTED,
  },
];

const cloneRuleRegex = rule => new RegExp(rule.re.source, rule.re.flags);

/** 对任意即将进入日志/快照/SSE 的文本再做一次密钥脱敏。 */
export function redactSensitiveText(value) {
  let text = scrubSecrets(String(value ?? ""));
  for (const rule of SECRET_RULES) text = text.replace(cloneRuleRegex(rule), rule.redacted);
  return text;
}
