/**
 * server/secretary/inspiration-classifier.mjs — 灵感后台静默归类（仅使用本机小模型）
 *
 * 约束：
 * - 仅在本机模型已安装且当前可访问（ready / standby / sleeping）时调用，避免后台任务把已停止的 llama-server 拉起；
 * - 休眠态通过 provider.chat 的低功耗唤醒通道热起；
 * - 任何离线、超时、模型输出不合契约或异常都返回 { ok:false, reason }，由调用方零报错降级为规则归类；
 * - 不写聊天记录、不创建秘书 turn、不读取外接云端凭据。
 */

import { scrubSecrets } from "../core/protocol.mjs";

const DEFAULT_TIMEOUT_MS = 8000;
const STATUS_TIMEOUT_MS = 2500;
const MAX_CONTENT_CHARS = 1200;
const MAX_PROJECTS = 12;
const MAX_STAGES = 24;

const CLASSIFICATION_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", maxLength: 48 },
    tags: { type: "array", maxItems: 5, items: { type: "string", maxLength: 16 } },
    projectId: { type: "string", maxLength: 80 },
    stage: { type: "string", maxLength: 60 },
  },
  required: ["title", "tags", "projectId", "stage"],
};

function timeoutWith(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function cleanModelText(value, maxLength) {
  return scrubSecrets(String(value ?? "").trim()).slice(0, maxLength);
}

function cleanModelTags(tags) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(tags) ? tags : []) {
    const clean = sanitizeModelTag(raw);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 5) break;
  }
  return out;
}

function sanitizeModelTag(raw) {
  return scrubSecrets(String(raw ?? "").trim()).replace(/^#/, "").slice(0, 16);
}

/**
 * 用本机小模型对灵感做结构化归类。调用前不得使用外接 API 或云模型。
 * @param {{provider?: any, config?: any, input?: any, timeoutMs?: number}} args
 */
export async function classifyInspirationWithLocalModel({ provider, config, input = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!provider || provider.kind !== "local" || typeof provider.status !== "function" || typeof provider.chat !== "function") {
    return { ok: false, reason: "local_model_not_active" };
  }
  if ("ready" in provider && !provider.ready) {
    return { ok: false, reason: "local_model_not_installed" };
  }

  const status = await timeoutWith(
    Promise.resolve().then(() => provider.status()).catch(() => ({ ok: false, status: "offline" })),
    STATUS_TIMEOUT_MS,
    { ok: false, status: "offline" }
  );
  const statusName = String(status?.status || "offline");
  if (!status?.ok || !["ready", "standby", "sleeping"].includes(statusName)) {
    return {
      ok: false,
      reason: statusName === "not_installed" ? "local_model_not_installed" : "local_model_offline",
      status: statusName,
    };
  }

  const content = String(input.content ?? input.rawContent ?? "").trim().slice(0, MAX_CONTENT_CHARS);
  if (!content) return { ok: false, reason: "empty_content" };

  const currentProjectId = String(input.projectId || "").trim();
  const projects = (Array.isArray(input.projects) ? input.projects : [])
    .filter((p) => p && (p.id || p.name))
    .map((p) => ({ id: String(p.id || "").slice(0, 80), name: scrubSecrets(String(p.name || "")).slice(0, 80) }))
    .filter((p) => p.id || p.name);
  const projectById = new Map(projects.filter((p) => p.id).map((p) => [p.id, p]));
  const projectByName = new Map(projects.filter((p) => p.name).map((p) => [p.name.toLowerCase(), p]));
  // 让当前工程优先进入提示词，避免多工程时被截断
  const orderedProjects = currentProjectId && projectById.has(currentProjectId)
    ? [projectById.get(currentProjectId), ...projects.filter((p) => p.id !== currentProjectId)]
    : projects;
  const stages = (Array.isArray(input.stages) ? input.stages : [])
    .filter((s) => s && (s.id || s.title))
    .map((s) => ({
      projectId: String(s.projectId || "").slice(0, 80),
      id: String(s.id || "").slice(0, 80),
      title: scrubSecrets(String(s.title || "")).slice(0, 80),
    }))
    .filter((s) => s.projectId && (s.id || s.title))
    .slice(0, MAX_STAGES);

  const payload = {
    source: String(input.source || "manual"),
    content,
    currentProjectId,
    projects: orderedProjects.slice(0, MAX_PROJECTS),
    stages,
  };

  const systemPrompt = [
    "你是 ProjectShow 的灵感归类器。请只根据用户提供的 JSON 数据，提取一个简短标题、2-5 个中文短标签、最可能的归属工程 id 和阶段建议。",
    "projectId 只能从 projects 中的 id 里选择；无法判断时填 \"\"。stage 可以参考 stages，也可以填更简短的中文阶段名；无法判断时填 \"\"。",
    "不要编造工程或阶段，不要输出解释、Markdown 或额外字段，只输出 JSON。",
  ].join("\n");

  const result = await timeoutWith(
    Promise.resolve().then(() => provider.chat(config, {
      structuredInput: true,
      systemPrompt,
      messages: [{ role: "user", content: JSON.stringify(payload) }],
      schema: CLASSIFICATION_SCHEMA,
      maxTokens: 300,
      timeoutMs,
    })).catch((err) => ({ ok: false, error: err?.message || "本地模型归类异常" })),
    timeoutMs,
    { ok: false, reason: "local_model_timeout" }
  );

  if (!result?.ok) {
    return {
      ok: false,
      reason: result?.reason || (result?.aborted ? "local_model_timeout" : "local_model_failed"),
      ...(result?.error ? { error: cleanModelText(result.error, 200) } : {}),
    };
  }

  let parsed = null;
  try { parsed = JSON.parse(String(result.reply || "")); } catch {}
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "local_model_invalid_json" };
  }

  const title = cleanModelText(parsed.title, 64);
  const tags = cleanModelTags(parsed.tags);
  const rawProjectId = String(parsed.projectId || "").trim();
  const byName = projectByName.get(rawProjectId.toLowerCase()) || null;
  const matchedProject = projectById.get(rawProjectId) || byName;
  const projectId = matchedProject?.id || "";
  const rawStage = cleanModelText(parsed.stage, 60);
  let matchedStage = null;
  if (rawStage) {
    const pool = stages.filter((s) => !projectId || s.projectId === projectId);
    matchedStage = pool.find((s) => s.id === rawStage || s.title === rawStage || (s.title && s.title.includes(rawStage))) || null;
  }

  return {
    ok: true,
    engine: "local_slm",
    status: "ready",
    model: result.model || "projectshow-qwen3",
    latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
    title,
    tags,
    projectId,
    projectName: matchedProject?.name || "",
    stage: matchedStage?.title || rawStage,
    stageId: matchedStage?.id || "",
    woke: Boolean(result.local?.woke),
  };
}
