/**
 * orchestrator/adapters/api-client.mjs — 多厂商 L4 API 直连与秘书大脑适配器（零依赖）
 *
 * 原生支持主流厂商：
 * - DeepSeek (https://api.deepseek.com/v1)
 * - Kimi / Moonshot (https://api.moonshot.cn/v1)
 * - Google Gemini (兼容 /v1beta/openai 与原生 /v1beta/models/*:generateContent)
 * - ChatGPT / OpenAI (https://api.openai.com/v1，兼容 max_completion_tokens 与 reasoning_effort)
 * - 自定义 OpenAI 兼容接口（SiliconFlow / OpenRouter / Ollama / 百炼 / 火山方舟等）
 *
 * 支持：自主模型选择、思考强度（none / low / medium / high）映射与自动降级重试、
 *       JSON 结构化模式、真实模型列表拉取、上游 requestId 透传与无 usage 保守估算兜底。
 */

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { matchGlob, scrubSecrets } from "../../core/protocol.mjs";
import { redactSensitiveText } from "../../core/redaction.mjs";

const MULTIMODAL_IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const MAX_API_IMAGE_BYTES = 8 * 1024 * 1024;

export function encodeImageToDataUrl(imageInput, { maxBytes = MAX_API_IMAGE_BYTES, baseDir = "" } = {}) {
  if (!imageInput) return null;
  if (typeof imageInput === "string") {
    if (imageInput.startsWith("data:image/")) {
      return encodeImageToDataUrl({ dataUrl: imageInput }, { maxBytes, baseDir });
    }
    return encodeImageToDataUrl({ path: imageInput }, { maxBytes, baseDir });
  }
  const detail = ["low", "high", "auto"].includes(imageInput.detail) ? imageInput.detail : "auto";
  const label = String(imageInput.label || "").slice(0, 120);
  if (typeof imageInput.dataUrl === "string" && imageInput.dataUrl.trim()) {
    const m = imageInput.dataUrl.trim().match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i);
    if (!m) throw Object.assign(new Error("不支持的图片 DataURL 格式"), { statusCode: 400 });
    const mime = m[1].toLowerCase() === "image/jpg" ? "image/jpeg" : m[1].toLowerCase();
    const b64 = m[2].replace(/\s+/g, "");
    const bytes = Buffer.from(b64, "base64").length;
    if (!bytes || bytes > maxBytes) throw Object.assign(new Error("图片体积超出限制"), { statusCode: 413 });
    return { mime, base64: b64, dataUrl: `data:${mime};base64,${b64}`, bytes, detail, label, path: imageInput.path || "" };
  }
  const rawPath = String(imageInput.path || imageInput.relPath || "").trim();
  if (!rawPath) return null;
  const absPath = path.isAbsolute(rawPath) ? rawPath : (baseDir ? path.resolve(baseDir, rawPath) : path.resolve(rawPath));
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw Object.assign(new Error(`图片文件不存在: ${rawPath}`), { statusCode: 404 });
  }
  const ext = path.extname(absPath).toLowerCase();
  const mime = MULTIMODAL_IMAGE_MIMES[ext];
  if (!mime) throw Object.assign(new Error(`不支持的图片扩展名: ${ext}`), { statusCode: 415 });
  const buf = fs.readFileSync(absPath);
  if (!buf.length || buf.length > maxBytes) throw Object.assign(new Error("图片体积超出限制"), { statusCode: 413 });
  const b64 = buf.toString("base64");
  return { mime, base64: b64, dataUrl: `data:${mime};base64,${b64}`, bytes: buf.length, detail, label, path: absPath };
}

export function estimateImageTokens(image) {
  if (!image) return 0;
  if (image.detail === "low") return 85;
  const tiles = Math.min(8, Math.max(1, Math.ceil((Number(image.bytes) || 65536) / (128 * 1024))));
  return 255 + tiles * 170;
}

export function buildMultimodalContent(text, images = []) {
  const cleanText = scrubSecrets(String(text || ""));
  if (!Array.isArray(images) || !images.length) return cleanText;
  const parts = [];
  if (cleanText) parts.push({ type: "text", text: cleanText });
  for (const img of images) {
    if (!img?.dataUrl) continue;
    parts.push({
      type: "image_url",
      image_url: { url: img.dataUrl, detail: img.detail || "auto" },
    });
  }
  return parts.length ? parts : cleanText;
}

function extractMessagePlainText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p?.type === "text" && typeof p.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function countImagesInMessages(messages = []) {
  let count = 0;
  let tokens = 0;
  for (const m of messages) {
    if (!Array.isArray(m?.content)) continue;
    for (const part of m.content) {
      if (part?.type === "image_url" && part.image_url?.url) {
        count += 1;
        const url = String(part.image_url.url);
        const comma = url.indexOf(",");
        const b64Len = comma >= 0 ? url.length - comma - 1 : 0;
        const estBytes = Math.floor((b64Len * 3) / 4);
        tokens += estimateImageTokens({ bytes: estBytes, detail: part.image_url.detail || "auto" });
      }
    }
  }
  return { count, tokens };
}

export const THINKING_LEVELS = ["none", "low", "medium", "high"];

export const MAINSTREAM_PROVIDERS = {
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: [
      { id: "deepseek-chat", label: "DeepSeek-V3 (deepseek-chat · 极速通用)", supportsThinking: false },
      { id: "deepseek-reasoner", label: "DeepSeek-R1 (deepseek-reasoner · 深度思考)", supportsThinking: true },
    ],
  },
  kimi: {
    id: "kimi",
    label: "Kimi (Moonshot)",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "kimi-k2.5",
    models: [
      { id: "kimi-k2.5", label: "Kimi K2.5 (支持思考开关)", supportsThinking: true },
      { id: "kimi-k2-thinking", label: "Kimi K2 Thinking (长链推理)", supportsThinking: true },
      { id: "kimi-k2-0905-preview", label: "Kimi K2 Preview (高速指令)", supportsThinking: false },
      { id: "moonshot-v1-128k", label: "Moonshot v1 128K", supportsThinking: false },
      { id: "moonshot-v1-32k", label: "Moonshot v1 32K", supportsThinking: false },
    ],
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
    models: [
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash (可控思考强度 · 推荐)", supportsThinking: true },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro (高阶推理)", supportsThinking: true },
      { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite (超低延迟)", supportsThinking: true },
      { id: "gemini-2.0-flash", label: "Gemini 2.0 Flash", supportsThinking: false },
    ],
  },
  chatgpt: {
    id: "chatgpt",
    label: "ChatGPT (OpenAI)",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    models: [
      { id: "gpt-5.4", label: "GPT-5.4 (支持思考强度)", supportsThinking: true },
      { id: "gpt-5", label: "GPT-5 (支持思考强度)", supportsThinking: true },
      { id: "gpt-5-mini", label: "GPT-5 Mini (高性价比推理)", supportsThinking: true },
      { id: "o4-mini", label: "o4-mini (推理模型)", supportsThinking: true },
      { id: "o3", label: "o3 (深度推理)", supportsThinking: true },
      { id: "gpt-4.1", label: "GPT-4.1 (编码与指令)", supportsThinking: false },
      { id: "gpt-4o", label: "GPT-4o (通用极速)", supportsThinking: false },
      { id: "gpt-4o-mini", label: "GPT-4o Mini (轻量低成本)", supportsThinking: false },
    ],
  },
  custom: {
    id: "custom",
    label: "自定义兼容接口",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    models: [],
  },
};

export function normalizeThinkingLevel(level, fallback = "none") {
  const clean = String(level || "").trim().toLowerCase();
  if (clean === "off" || clean === "disabled") return "none";
  return THINKING_LEVELS.includes(clean) ? clean : fallback;
}

export function detectProviderFromConfig({ provider = "", baseUrl = "", brand = "" } = {}) {
  const p = String(provider || brand || "").trim().toLowerCase();
  if (p === "openai") return "chatgpt";
  if (Object.hasOwn(MAINSTREAM_PROVIDERS, p)) return p;
  const u = String(baseUrl || "").toLowerCase();
  if (u.includes("deepseek.com")) return "deepseek";
  if (u.includes("moonshot.cn") || u.includes("moonshot.ai")) return "kimi";
  if (u.includes("generativelanguage.googleapis.com")) return "gemini";
  if (u.includes("api.openai.com")) return "chatgpt";
  return "custom";
}

export function isNativeGeminiBaseUrl(baseUrl = "") {
  const u = String(baseUrl || "").replace(/\/+$/, "");
  return /generativelanguage\.googleapis\.com\/v1(?:beta)?$/i.test(u) || /:generateContent$/i.test(u);
}

/** 保守估算 Token（仅当上游中转站未返回 usage 字段时触发，并强制标记 approximate: true） */
export function estimateTokensApprox(text = "") {
  const s = String(text || "");
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
    else other += 1;
  }
  return Math.max(1, Math.ceil(cjk * 0.68 + other / 3.8));
}

export function normalizeApiUsage(
  rawUsage,
  { promptText = "", replyText = "", reasoningText = "", imageCount = 0, imageTokens = 0 } = {}
) {
  const imgMeta = imageCount > 0 ? { imageCount, multimodal: true } : {};
  if (rawUsage && typeof rawUsage === "object") {
    const inputTokens = Number(
      rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? rawUsage.promptTokenCount ?? 0
    ) || 0;
    const outputTokens = Number(
      rawUsage.completion_tokens ?? rawUsage.output_tokens ?? rawUsage.candidatesTokenCount ?? 0
    ) || 0;
    const reasoningTokens = Number(
      rawUsage.completion_tokens_details?.reasoning_tokens ??
      rawUsage.output_tokens_details?.reasoning_tokens ??
      rawUsage.reasoning_tokens ??
      rawUsage.thoughtsTokenCount ??
      0
    ) || 0;
    const cachedTokens = Number(
      rawUsage.prompt_tokens_details?.cached_tokens ??
      rawUsage.prompt_cache_hit_tokens ??
      rawUsage.cache_read_input_tokens ??
      rawUsage.cachedContentTokenCount ??
      0
    ) || 0;
    const totalTokens = Number(rawUsage.total_tokens ?? rawUsage.totalTokenCount) || (inputTokens + outputTokens);
    if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0) {
      return {
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedTokens,
        totalTokens,
        approximate: false,
        ...imgMeta,
      };
    }
  }

  const estImg = imageCount > 0 ? Math.max(imageCount * 85, Number(imageTokens) || 0) : 0;
  const estIn = estimateTokensApprox(promptText) + estImg;
  const estReason = reasoningText ? estimateTokensApprox(reasoningText) : 0;
  const estOut = estimateTokensApprox(replyText) + estReason;
  return {
    inputTokens: estIn,
    outputTokens: estOut,
    reasoningTokens: estReason,
    cachedTokens: 0,
    totalTokens: estIn + estOut,
    approximate: true,
    ...(imageCount > 0 ? { imageCount, imageTokens: estImg, multimodal: true } : {}),
  };
}

function isOpenAiReasoningModel(model = "") {
  return /^(?:o1|o3|o4|gpt-5)/i.test(String(model || "").trim());
}

/** 构造 OpenAI 兼容请求体（按厂商与思考强度注入专属推理参数） */
export function buildChatCompletionPayload({
  provider = "custom",
  model = "gpt-4o-mini",
  messages = [],
  maxTokens = 1024,
  thinkingLevel = "none",
  responseFormat = null,
  tools = null,
  toolChoice = null,
  stream = false,
  stripOptionalParams = false,
  useMaxCompletionTokens = false,
} = {}) {
  const level = normalizeThinkingLevel(thinkingLevel, "none");
  const cleanModel = String(model || "gpt-4o-mini").trim();
  const payload = {
    model: cleanModel,
    stream: Boolean(stream),
    messages,
  };

  if (Array.isArray(tools) && tools.length > 0) {
    payload.tools = tools;
    if (toolChoice) payload.tool_choice = toolChoice;
  }

  if (stream) {
    payload.stream_options = { include_usage: true };
  }

  // o1 / o3 / o4 / gpt-5 系列优先使用 max_completion_tokens
  if (useMaxCompletionTokens || (provider === "chatgpt" && isOpenAiReasoningModel(cleanModel))) {
    payload.max_completion_tokens = maxTokens;
  } else {
    payload.max_tokens = maxTokens;
  }

  if (!stripOptionalParams) {
    if (responseFormat === "json_object" || responseFormat?.type === "json_object") {
      // deepseek-reasoner 部分版本不支持 response_format，通过 prompt 约束 JSON 即可
      if (!(provider === "deepseek" && /reasoner/i.test(cleanModel))) {
        payload.response_format = { type: "json_object" };
      }
    }

    if (provider === "kimi" && /^kimi-k2/i.test(cleanModel)) {
      if (!/thinking/i.test(cleanModel)) {
        payload.thinking = { type: level === "none" ? "disabled" : "enabled" };
      }
    } else if (provider === "gemini") {
      if (level !== "none") {
        payload.reasoning_effort = level;
      }
    } else if (provider === "chatgpt") {
      if (level !== "none" && isOpenAiReasoningModel(cleanModel)) {
        payload.reasoning_effort = level;
      }
    } else if (provider === "deepseek") {
      // DeepSeek 通过模型选择或 reasoning_effort（若兼容层支持）控制
      if (level !== "none" && !/deepseek-chat/i.test(cleanModel) && !/deepseek-reasoner/i.test(cleanModel)) {
        payload.reasoning_effort = level;
      }
    } else if (level !== "none") {
      payload.reasoning_effort = level;
    }
  }

  return payload;
}

function createAbortBridge(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("timeout"), timeoutMs);
  const onAbort = () => {
    try { controller.abort(externalSignal?.reason || "external"); } catch {}
  };
  if (externalSignal) {
    if (externalSignal.aborted) onAbort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      try { externalSignal?.removeEventListener?.("abort", onAbort); } catch {}
    },
  };
}

async function sendNativeGeminiChat(
  member,
  apiKey,
  { finalMessages = [], maxTokens = 1024, thinkingLevel = "none", responseFormat = null, timeoutMs = 30_000, started = Date.now(), signal: externalSignal = null }
) {
  const baseUrl = String(member.baseUrl || "").replace(/\/+$/, "");
  const model = String(member.model || "gemini-2.5-flash").trim().replace(/^models\//, "");
  const endpoint = baseUrl.endsWith(":generateContent")
    ? baseUrl
    : `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;

  const sysParts = [];
  const contents = [];
  for (const m of finalMessages) {
    if (m.role === "system") {
      sysParts.push({ text: extractMessagePlainText(m.content) });
    } else {
      const gemParts = [];
      if (Array.isArray(m.content)) {
        for (const p of m.content) {
          if (p?.type === "text" && typeof p.text === "string") {
            gemParts.push({ text: p.text });
          } else if (p?.type === "image_url" && typeof p.image_url?.url === "string") {
            const dm = p.image_url.url.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
            if (dm) gemParts.push({ inlineData: { mimeType: dm[1], data: dm[2] } });
          }
        }
      } else {
        gemParts.push({ text: String(m.content || "") });
      }
      contents.push({
        role: m.role === "assistant" ? "model" : "user",
        parts: gemParts.length ? gemParts : [{ text: "" }],
      });
    }
  }
  if (!contents.length) contents.push({ role: "user", parts: [{ text: "ping" }] });

  const level = normalizeThinkingLevel(thinkingLevel, "none");
  const budgetMap = { none: 0, low: 1024, medium: 4096, high: 12288 };
  const generationConfig = { maxOutputTokens: maxTokens };
  if (responseFormat === "json_object" || responseFormat?.type === "json_object") {
    generationConfig.responseMimeType = "application/json";
  }
  if (/^gemini-2\.5/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingBudget: budgetMap[level] ?? 0 };
  }

  const bodyObj = { contents, generationConfig };
  if (sysParts.length) bodyObj.systemInstruction = { parts: sysParts };

  const { controller, cleanup } = createAbortBridge(timeoutMs, externalSignal);
  try {
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    const raw = scrubSecrets(await resp.text());
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (!resp.ok) {
      return {
        ok: false,
        httpStatus: resp.status,
        latencyMs,
        error: `Gemini API 返回 HTTP ${resp.status}: ${raw.slice(0, 260)}`,
      };
    }
    const parts = parsed?.candidates?.[0]?.content?.parts || [];
    const textParts = [];
    const thoughtParts = [];
    for (const p of parts) {
      if (p?.thought && typeof p.text === "string") thoughtParts.push(p.text);
      else if (typeof p.text === "string") textParts.push(p.text);
    }
    const reply = textParts.join("\n").trim() || thoughtParts.join("\n").trim();
    if (!reply && !parts.length) {
      return {
        ok: false,
        httpStatus: resp.status,
        latencyMs,
        error: "Gemini 响应缺少 candidates[0].content.parts",
      };
    }
    const promptConcat = finalMessages.map((x) => extractMessagePlainText(x.content)).join("\n");
    const imgStats = countImagesInMessages(finalMessages);
    const normalizedUsage = normalizeApiUsage(parsed?.usageMetadata, {
      promptText: promptConcat,
      replyText: reply,
      reasoningText: thoughtParts.join("\n"),
      imageCount: imgStats.count,
      imageTokens: imgStats.tokens,
    });
    return {
      ok: true,
      httpStatus: resp.status,
      latencyMs,
      requestId: parsed?.responseId || null,
      provider: "gemini",
      model,
      thinkingLevel: level,
      reply: scrubSecrets(reply),
      reasoning: scrubSecrets(thoughtParts.join("\n")),
      usage: normalizedUsage,
      rawUsage: parsed?.usageMetadata || null,
    };
  } finally {
    cleanup();
  }
}

export async function sendApiChat(
  member,
  apiKey,
  {
    messages = [],
    systemPrompt = "",
    images = [],
    handoffBundle = null,
    cwd = "",
    tokenLedger = null,
    ledgerContext = null,
    toolLoop = null,
    sandbox = null,
    maxTokens = 1024,
    thinkingLevel = undefined,
    responseFormat = null,
    timeoutMs = 30_000,
    signal: externalSignal = null,
  } = {}
) {
  if (sandbox || (toolLoop && (toolLoop === true || toolLoop.enabled !== false))) {
    return runApiSandboxToolLoop(member, apiKey, {
      messages,
      systemPrompt,
      images,
      handoffBundle,
      cwd,
      tokenLedger,
      ledgerContext,
      sandbox,
      ...(toolLoop && typeof toolLoop === "object" ? toolLoop : {}),
      maxTokens,
      thinkingLevel,
      responseFormat,
      timeoutMs,
      signal: externalSignal,
    });
  }
  const started = Date.now();
  const baseUrl = String(member?.baseUrl || "").replace(/\/+$/, "");
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, error: "成员未配置合法 Base URL" };
  }
  if (!apiKey) {
    return { ok: false, error: `成员 @${member?.name || "API"} 的 API Key 未加载到当前密钥保险箱` };
  }

  const provider = detectProviderFromConfig({
    provider: member.provider,
    baseUrl,
    brand: member.brand,
  });
  const effectiveThinking = normalizeThinkingLevel(
    thinkingLevel !== undefined ? thinkingLevel : member.thinkingLevel,
    "none"
  );

  // DeepSeek 特化：若用户选了 deepseek-chat 但开启了高/中/低思考强度，自动切换至 deepseek-reasoner（若用户显式选了 reasoner 则保持）
  let targetModel = String(member.model || MAINSTREAM_PROVIDERS[provider]?.defaultModel || "gpt-4o-mini").trim();
  if (provider === "deepseek" && effectiveThinking !== "none" && targetModel === "deepseek-chat" && member.autoSwitchReasoner !== false) {
    targetModel = "deepseek-reasoner";
  }

  const baseDir = String(cwd || handoffBundle?.projectRoot || "").trim();
  const collectedImageInputs = [...(Array.isArray(images) ? images : [])];
  if (handoffBundle?.visualArtifacts) {
    const vis = handoffBundle.visualArtifacts;
    for (const [label, item] of [
      ["annotated", vis.annotatedImage],
      ["mask", vis.maskImage],
      ["original", vis.originalImage],
    ]) {
      if (item?.relPath || item?.path || item?.dataUrl) {
        collectedImageInputs.push({ ...item, label });
      }
    }
  }
  const encodedImages = [];
  const seenImgKey = new Set();
  for (const imgIn of collectedImageInputs) {
    try {
      const enc = encodeImageToDataUrl(imgIn, { baseDir });
      if (!enc) continue;
      const key = enc.path || enc.dataUrl.slice(0, 80);
      if (seenImgKey.has(key)) continue;
      seenImgKey.add(key);
      encodedImages.push(enc);
    } catch {}
  }

  const finalMessages = [];
  if (systemPrompt) finalMessages.push({ role: "system", content: scrubSecrets(systemPrompt) });
  for (const m of messages) {
    if (Array.isArray(m.content)) {
      const cleanedParts = m.content.map((p) => {
        if (p?.type === "text") return { type: "text", text: scrubSecrets(p.text || "") };
        if (p?.type === "image_url" && p.image_url?.url) {
          return { type: "image_url", image_url: { url: String(p.image_url.url), detail: p.image_url.detail || "auto" } };
        }
        return p;
      });
      finalMessages.push({ role: m.role || "user", content: cleanedParts });
    } else {
      finalMessages.push({ role: m.role || "user", content: scrubSecrets(m.content || "") });
    }
  }
  if (encodedImages.length) {
    let targetIdx = -1;
    for (let i = finalMessages.length - 1; i >= 0; i -= 1) {
      if (finalMessages[i].role === "user") { targetIdx = i; break; }
    }
    if (targetIdx === -1) {
      finalMessages.push({ role: "user", content: buildMultimodalContent("请结合附带图片分析并处理。", encodedImages) });
    } else {
      const prev = finalMessages[targetIdx].content;
      if (Array.isArray(prev)) {
        const extra = encodedImages.map((img) => ({ type: "image_url", image_url: { url: img.dataUrl, detail: img.detail || "auto" } }));
        finalMessages[targetIdx] = { ...finalMessages[targetIdx], content: [...prev, ...extra] };
      } else {
        finalMessages[targetIdx] = { ...finalMessages[targetIdx], content: buildMultimodalContent(prev, encodedImages) };
      }
    }
  }

  const recordToLedger = (resObj) => {
    if (!tokenLedger || !resObj?.ok || !resObj.usage) return;
    recordApiUsageToLedger(tokenLedger, {
      resObj,
      provider: resObj.provider || provider,
      model: resObj.model || targetModel,
      member,
      cwd: baseDir,
      ledgerContext,
      source: "api_chat",
    });
  };

  try {
    if (isNativeGeminiBaseUrl(baseUrl)) {
      const gemRes = await sendNativeGeminiChat(
        { ...member, model: targetModel },
        apiKey,
        { finalMessages, maxTokens, thinkingLevel: effectiveThinking, responseFormat, timeoutMs, started, signal: externalSignal }
      );
      recordToLedger(gemRes);
      return gemRes;
    }

    const endpoint = baseUrl.endsWith("/chat/completions")
      ? baseUrl
      : `${baseUrl}/chat/completions`;

    const doRequest = async ({ stripOptionalParams = false, useMaxCompletionTokens = false, requestMessages = finalMessages } = {}) => {
      const { controller, cleanup } = createAbortBridge(timeoutMs, externalSignal);
      try {
        const payload = buildChatCompletionPayload({
          provider,
          model: targetModel,
          messages: requestMessages,
          maxTokens,
          thinkingLevel: effectiveThinking,
          responseFormat,
          stream: false,
          stripOptionalParams,
          useMaxCompletionTokens,
        });
        const resp = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const raw = scrubSecrets(await resp.text());
        return { resp, raw };
      } finally {
        cleanup();
      }
    };

    let activeMessages = finalMessages;
    let multimodalDegraded = false;
    let { resp, raw } = await doRequest();

    // 若上游模型不支持 image_url 多模态消息块，自动优雅降级为纯文本+路径说明重试一次
    const imgStatsBefore = countImagesInMessages(finalMessages);
    if (
      resp.status === 400 &&
      imgStatsBefore.count > 0 &&
      /image_url|vision|multimodal|content must be a string|unknown variant|unsupported/i.test(raw)
    ) {
      multimodalDegraded = true;
      const fallbackNote = encodedImages.length
        ? `\n[附带图片已降级为文本引用：${encodedImages.map((x) => x.path || x.label || x.mime).join(", ")}]`
        : "\n[附带图片已降级为纯文本模式]";
      activeMessages = finalMessages.map((m, idx) => {
        if (!Array.isArray(m.content)) return m;
        const txt = extractMessagePlainText(m.content);
        return { ...m, content: idx === finalMessages.length - 1 ? `${txt}${fallbackNote}` : txt };
      });
      ({ resp, raw } = await doRequest({ requestMessages: activeMessages }));
    }

    // 若上游模型不识别 reasoning_effort / thinking / response_format 或要求 max_completion_tokens，自动兼容降级重试一次
    if (
      resp.status === 400 &&
      /reasoning_effort|thinking|response_format|max_tokens|max_completion_tokens|unknown|unrecognized|unsupported/i.test(raw)
    ) {
      const needMaxComp = /max_completion_tokens|max_tokens/i.test(raw);
      ({ resp, raw } = await doRequest({
        stripOptionalParams: true,
        useMaxCompletionTokens: needMaxComp,
        requestMessages: activeMessages,
      }));
    }

    const latencyMs = Date.now() - started;
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}

    if (!resp.ok) {
      return {
        ok: false,
        httpStatus: resp.status,
        latencyMs,
        provider,
        model: targetModel,
        error: `API 返回 HTTP ${resp.status}: ${raw.slice(0, 260)}`,
      };
    }

    const msgObj = parsed?.choices?.[0]?.message || {};
    const content = typeof msgObj.content === "string"
      ? msgObj.content
      : (Array.isArray(msgObj.content)
          ? msgObj.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("")
          : null);
    const reasoning = typeof msgObj.reasoning_content === "string"
      ? msgObj.reasoning_content
      : (typeof msgObj.reasoning === "string" ? msgObj.reasoning : "");

    if (typeof content !== "string") {
      return {
        ok: false,
        httpStatus: resp.status,
        latencyMs,
        provider,
        model: targetModel,
        error: "响应不符合 chat/completions 协议（缺少 choices[0].message.content）",
      };
    }

    const promptConcat = activeMessages.map((x) => extractMessagePlainText(x.content)).join("\n");
    const imgStats = countImagesInMessages(activeMessages);
    const normalizedUsage = normalizeApiUsage(parsed?.usage, {
      promptText: promptConcat,
      replyText: content,
      reasoningText: reasoning,
      imageCount: imgStats.count,
      imageTokens: imgStats.tokens,
    });

    const result = {
      ok: true,
      httpStatus: resp.status,
      latencyMs,
      requestId: parsed?.id ? String(parsed.id) : null,
      provider,
      model: parsed?.model || targetModel,
      thinkingLevel: effectiveThinking,
      reply: scrubSecrets(content),
      reasoning: reasoning ? scrubSecrets(reasoning) : "",
      usage: normalizedUsage,
      rawUsage: parsed?.usage || null,
      ...(imgStats.count > 0 ? { multimodal: true, imageCount: imgStats.count } : {}),
      ...(multimodalDegraded ? { multimodalDegraded: true } : {}),
    };
    recordToLedger(result);
    return result;
  } catch (err) {
    const aborted = Boolean(externalSignal?.aborted);
    return {
      ok: false,
      aborted,
      latencyMs: Date.now() - started,
      provider,
      model: targetModel,
      error: aborted ? "已停止" : scrubSecrets(err?.message || String(err)),
    };
  }
}

/** 真实拉取厂商可用模型列表（支持 OpenAI 兼容 /models 与原生 Gemini /models） */
export async function fetchProviderModels({ provider = "", baseUrl = "" } = {}, apiKey, { timeoutMs = 8000 } = {}) {
  const started = Date.now();
  const cleanUrl = String(baseUrl || "").replace(/\/+$/, "");
  const detected = detectProviderFromConfig({ provider, baseUrl: cleanUrl });
  const presetModels = (MAINSTREAM_PROVIDERS[detected]?.models || []).map((m) => ({
    id: m.id,
    label: m.label || m.id,
    supportsThinking: Boolean(m.supportsThinking),
  }));

  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    return { ok: false, error: "缺少合法的 HTTP(S) Base URL", models: presetModels, remoteModels: [] };
  }
  if (!apiKey) {
    return { ok: false, error: "请先填写 API Key 后再拉取远端模型列表", models: presetModels, remoteModels: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const isNativeGem = isNativeGeminiBaseUrl(cleanUrl);
    const endpoint = isNativeGem
      ? `${cleanUrl.replace(/:generateContent$/i, "")}/models`
      : `${cleanUrl.replace(/\/chat\/completions$/i, "")}/models`;
    const headers = isNativeGem
      ? { "x-goog-api-key": apiKey }
      : { "Authorization": `Bearer ${apiKey}` };

    const resp = await fetch(endpoint, { method: "GET", headers, signal: controller.signal });
    const raw = scrubSecrets(await resp.text());
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    if (!resp.ok) {
      return {
        ok: false,
        httpStatus: resp.status,
        latencyMs: Date.now() - started,
        error: `拉取模型失败 (HTTP ${resp.status}): ${raw.slice(0, 180)}`,
        models: presetModels,
        remoteModels: [],
      };
    }

    const remoteList = Array.isArray(parsed?.data)
      ? parsed.data
          .map((x) => {
            const id = String(x?.id || "").replace(/^models\//, "").trim();
            return id ? { id, label: id } : null;
          })
          .filter(Boolean)
      : (Array.isArray(parsed?.models)
          ? parsed.models
              .map((x) => {
                const id = String(x?.name || "").replace(/^models\//, "").trim();
                const label = String(x?.displayName || id).trim();
                return id ? { id, label } : null;
              })
              .filter(Boolean)
          : []);

    const byId = new Map();
    for (const m of presetModels) byId.set(m.id, m);
    for (const m of remoteList) {
      if (!byId.has(m.id)) byId.set(m.id, m);
    }
    const merged = [...byId.values()];
    return {
      ok: true,
      latencyMs: Date.now() - started,
      provider: detected,
      models: merged,
      remoteModels: remoteList,
      remoteCount: remoteList.length,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: scrubSecrets(err?.message || String(err)),
      models: presetModels,
      remoteModels: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 从 API Key 的强特征推断厂商（仅用于候选排序/提示，最终以真实 /models 探测为准） */
export function detectProviderFromApiKey(apiKey = "") {
  const key = String(apiKey || "").trim();
  if (!key) return "";
  if (/^AIza[0-9A-Za-z_-]{16,}$/.test(key)) return "gemini";
  if (/^sk-ant-/i.test(key)) return ""; // Anthropic 暂未内置为秘书厂商
  if (/^sk-(?:proj|svcacct|admin)-/i.test(key)) return "chatgpt";
  if (/^sk-or-v1-/i.test(key)) return "custom";
  return "";
}

/** 自动识别时需要探测的厂商顺序（避免把 Key 无谓发送到不相关厂商） */
export function probeProviderOrder({ apiKey = "", provider = "" } = {}) {
  const hint = detectProviderFromApiKey(apiKey);
  const current = String(provider || "").trim().toLowerCase();
  if (hint === "custom") return [];
  if (hint) return [hint];
  if (current === "custom") return [];
  const order = [];
  const push = (p) => {
    if (p && MAINSTREAM_PROVIDERS[p] && p !== "custom" && !order.includes(p)) order.push(p);
  };
  push(current);
  for (const p of ["deepseek", "kimi", "chatgpt"]) push(p);
  if (current === "gemini") push("gemini");
  return order;
}

const CHAT_MODEL_REJECT_RE = /(embedding|embed-|tts|whisper|dall-e|moderation|transcribe|audio|realtime|image-|imagen|veo|sora|search|rerank|aqa|speech)/i;

function isChatModelForProvider(provider, id) {
  const lower = String(id || "").trim().toLowerCase();
  if (!lower) return false;
  if (CHAT_MODEL_REJECT_RE.test(lower)) return false;
  if (provider === "chatgpt") return /^(gpt-|o[1-9]|chatgpt-)/.test(lower);
  if (provider === "gemini") return /^(gemini|gemma)/.test(lower);
  if (provider === "deepseek") return /^deepseek/.test(lower);
  if (provider === "kimi") return /^(kimi|moonshot)/.test(lower);
  return true;
}

/**
 * 根据 API Key 自动识别厂商并返回可用模型。
 * - 未指定 provider/baseUrl：按 Key 前缀与当前厂商排序，依次探测官方 /models 端点，命中即停；
 * - provider="custom" 或显式传入非默认 baseUrl：只探测该端点；
 * - candidates 仅用于测试注入自定义探测顺序。
 * 返回值永不包含 API Key；不会持久化任何配置。
 */
export async function discoverApiProvider({
  apiKey,
  provider = "",
  baseUrl = "",
  timeoutMs = 4000,
  candidates = null,
} = {}) {
  const started = Date.now();
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, error: "请先填写 API Key", tried: [] };
  if (/^sk-ant-/i.test(key)) {
    return {
      ok: false,
      error: "该 API Key 属于 Anthropic/Claude，当前内置秘书厂商暂不支持；请使用支持 OpenAI 兼容的自定义接口或其它厂商 Key",
      tried: [],
    };
  }
  const requested = String(provider || "").trim().toLowerCase();
  let probes = [];

  if (Array.isArray(candidates) && candidates.length > 0) {
    probes = candidates
      .map((c) => ({
        provider: String(c?.provider || "").trim().toLowerCase(),
        baseUrl: String(c?.baseUrl || "").trim(),
        resultBaseUrl: String(c?.resultBaseUrl || c?.baseUrl || "").trim(),
      }))
      .filter((c) => Object.hasOwn(MAINSTREAM_PROVIDERS, c.provider) && c.baseUrl);
  } else if (requested === "custom") {
    if (!/^https?:\/\//i.test(baseUrl)) {
      return { ok: false, error: "自定义接口需要合法的 HTTP(S) Base URL", tried: [] };
    }
    probes = [{ provider: "custom", baseUrl, resultBaseUrl: baseUrl }];
  } else if (
    requested &&
    requested !== "auto" &&
    MAINSTREAM_PROVIDERS[requested] &&
    baseUrl &&
    baseUrl !== MAINSTREAM_PROVIDERS[requested].baseUrl
  ) {
    probes = [{ provider: requested, baseUrl, resultBaseUrl: baseUrl }];
  } else {
    const order = probeProviderOrder({ apiKey: key, provider: requested === "auto" ? "" : requested });
    if (!order.length) {
      return {
        ok: false,
        error: detectProviderFromApiKey(key) === "custom"
          ? "该 API Key 疑似第三方中转服务，请选择「自定义兼容接口」并填写 Base URL"
          : "无法从该 API Key 判断厂商：请手动选择厂商，或选择「自定义兼容接口」并填写 Base URL",
        tried: [],
      };
    }
    probes = order.map((p) => {
      if (p === "gemini") {
        return {
          provider: "gemini",
          // Gemini /models 使用原生 v1beta + x-goog-api-key；识别成功后回填 OpenAI 兼容地址
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          resultBaseUrl: MAINSTREAM_PROVIDERS.gemini.baseUrl,
        };
      }
      return {
        provider: p,
        baseUrl: MAINSTREAM_PROVIDERS[p].baseUrl,
        resultBaseUrl: MAINSTREAM_PROVIDERS[p].baseUrl,
      };
    });
  }

  const tried = [];
  for (const probe of probes) {
    const pMeta = MAINSTREAM_PROVIDERS[probe.provider];
    const res = await fetchProviderModels(
      { provider: probe.provider, baseUrl: probe.baseUrl },
      key,
      { timeoutMs },
    );
    const remoteModels = Array.isArray(res.remoteModels) ? res.remoteModels : [];
    const chatRemote = remoteModels.filter((m) => isChatModelForProvider(probe.provider, m.id));
    tried.push({
      provider: probe.provider,
      ok: Boolean(res.ok && remoteModels.length > 0),
      httpStatus: res.httpStatus || null,
      remoteCount: remoteModels.length,
      error: res.ok ? (remoteModels.length ? null : "厂商未返回可用模型列表") : (res.error || "").slice(0, 200),
    });
    if (!res.ok || !remoteModels.length) continue;

    const presets = (pMeta?.models || []).map((m) => ({
      id: m.id,
      label: m.label || m.id,
      supportsThinking: Boolean(m.supportsThinking),
    }));
    const merged = [];
    const seen = new Set();
    const pushModel = (m) => {
      const id = String(m?.id || "").trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      merged.push({ id, label: String(m.label || id), supportsThinking: Boolean(m.supportsThinking) });
    };
    chatRemote.forEach(pushModel);
    presets.forEach(pushModel);
    const recommendedModel = seen.has(pMeta?.defaultModel || "")
      ? pMeta.defaultModel
      : (presets.find((m) => seen.has(m.id))?.id || chatRemote[0]?.id || presets[0]?.id || "");
    return {
      ok: true,
      provider: probe.provider,
      baseUrl: probe.resultBaseUrl,
      models: merged,
      remoteModels: chatRemote,
      remoteCount: chatRemote.length,
      totalRemoteCount: remoteModels.length,
      recommendedModel,
      latencyMs: Date.now() - started,
      tried,
    };
  }

  return {
    ok: false,
    error: "未能识别 API Key 对应的厂商：请确认 Key 有效，或手动选择厂商 / 自定义 Base URL",
    tried,
    latencyMs: Date.now() - started,
  };
}

// -----------------------------------------------------------------------------
// T62：API 通道受限沙箱多轮 tool-use 闭环
// 仅开放四项受限能力：read_file / write_file（绑定 Worktree + Scope Guard）/
// run_test（严格白名单测试）/ post_bus_message（War-Room 协作总线），
// 并在每轮推理后严格计入 Token 账本。
// -----------------------------------------------------------------------------

export const SANDBOX_TOOL_NAMES = Object.freeze([
  "read_file",
  "write_file",
  "run_test",
  "post_bus_message",
]);

const DEFAULT_HARD_FORBIDDEN_PATHS = Object.freeze([
  ".git",
  ".git/**",
  "data/.token",
  "**/.env",
  "**/.env.*",
]);

const SANDBOX_TEST_DANGEROUS_RE = /[;|\n\r\0`<>]|\$\(|\|\|/;
const SANDBOX_ENV_SECRET_KEY_RE = /(?:api_?key|secret|token|password|credential|private_?key|auth)/i;
const DEFAULT_MAX_READ_BYTES = 128 * 1024;
const DEFAULT_MAX_WRITE_BYTES = 512 * 1024;
const DEFAULT_MAX_OUTPUT_CHARS = 12 * 1024;

export const SANDBOX_TOOL_DEFINITIONS = Object.freeze([
  Object.freeze({
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file inside the bound task worktree (relative path only; forbids .git and secret files).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the bound worktree." },
          startLine: { type: "integer", description: "Optional 1-indexed inclusive start line." },
          endLine: { type: "integer", description: "Optional 1-indexed inclusive end line." },
        },
        required: ["path"],
      },
    },
  }),
  Object.freeze({
    type: "function",
    function: {
      name: "write_file",
      description: "Atomically write UTF-8 file content inside the bound task worktree, strictly enforced by Scope Guard (allowedPaths / forbiddenPaths).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside the bound worktree matching allowedPaths." },
          content: { type: "string", description: "Full UTF-8 text content to write." },
        },
        required: ["path", "content"],
      },
    },
  }),
  Object.freeze({
    type: "function",
    function: {
      name: "run_test",
      description: "Run an explicitly whitelisted test command inside the bound task worktree (no arbitrary shell commands).",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Exact test command matching the task whitelist." },
        },
        required: ["command"],
      },
    },
  }),
  Object.freeze({
    type: "function",
    function: {
      name: "post_bus_message",
      description: "Post a structured collaboration message (PROPOSAL/CHALLENGE/DECISION/CLAIM/EVIDENCE/VERDICT) to the War-Room bus.",
      parameters: {
        type: "object",
        properties: {
          type: { type: "string", enum: ["PROPOSAL", "CHALLENGE", "DECISION", "CLAIM", "EVIDENCE", "VERDICT"] },
          topicId: { type: "string", description: "Topic identifier." },
          text: { type: "string", description: "Structured message text." },
          answer: { description: "Canonical decision answer when type is DECISION." },
          replyTo: { type: "string" },
          refs: { type: "array", items: { type: "string" } },
          payload: { type: "object" },
        },
        required: ["type", "topicId", "text"],
      },
    },
  }),
]);

function cleanSandboxOutput(raw, maxLen = DEFAULT_MAX_OUTPUT_CHARS) {
  const cleaned = redactSensitiveText(scrubSecrets(String(raw ?? "")));
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}\n...[TRUNCATED]`;
}

function recordApiUsageToLedger(
  tokenLedger,
  {
    resObj,
    provider = "custom",
    model = "",
    member = null,
    cwd = "",
    worktreePath = "",
    ledgerContext = null,
    source = "api_chat",
    phase = "chat",
    extraMetadata = null,
  } = {}
) {
  if (!tokenLedger || !resObj?.ok || !resObj.usage) return;
  const ctx = ledgerContext && typeof ledgerContext === "object" ? ledgerContext : {};
  const entry = {
    requestId: resObj.requestId || ctx.requestId || `api_${crypto.randomBytes(6).toString("hex")}`,
    source: ctx.source || source,
    channel: ctx.channel || "api",
    provider: resObj.provider || provider,
    model: resObj.model || model,
    thinkingLevel: resObj.thinkingLevel || member?.thinkingLevel || "none",
    memberId: member?.id || ctx.memberId || "",
    memberName: member?.name || ctx.memberName || "",
    client: ctx.client || member?.name || provider,
    phase: ctx.phase || phase,
    cwd: cwd || ctx.cwd || worktreePath || "",
    worktreePath: worktreePath || ctx.worktreePath || "",
    projectId: ctx.projectId || "",
    projectName: ctx.projectName || "",
    taskId: ctx.taskId || "",
    runId: ctx.runId || "",
    turnId: ctx.turnId || "",
    latencyMs: resObj.latencyMs ?? null,
    usage: resObj.usage,
    inputTokens: resObj.usage.inputTokens,
    outputTokens: resObj.usage.outputTokens,
    reasoningTokens: resObj.usage.reasoningTokens || 0,
    cachedTokens: resObj.usage.cachedTokens || 0,
    totalTokens: resObj.usage.totalTokens || (resObj.usage.inputTokens + resObj.usage.outputTokens),
    approximate: Boolean(resObj.usage.approximate),
    metadata: {
      multimodal: Boolean(resObj.usage.multimodal),
      imageCount: resObj.usage.imageCount || 0,
      ...(ctx.metadata && typeof ctx.metadata === "object" ? ctx.metadata : {}),
      ...(extraMetadata && typeof extraMetadata === "object" ? extraMetadata : {}),
    },
  };
  try {
    if (typeof tokenLedger.recordUsage === "function") {
      tokenLedger.recordUsage(entry);
    } else if (typeof tokenLedger.record === "function") {
      tokenLedger.record({ ...ctx, ...entry });
    }
  } catch {}
}

function normalizeCommandText(raw) {
  return String(raw || "").trim().replace(/\s+/g, " ");
}

function tokenizeSimpleCommand(segment) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        cur += segment[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

function buildSanitizedTestEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SANDBOX_ENV_SECRET_KEY_RE.test(k)) continue;
    env[k] = v;
  }
  return env;
}

function execWhitelistedCommand(command, { cwd, timeoutMs = 30_000, signal = null } = {}) {
  const segments = command.split(/\s*&&\s*/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) {
    return Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "空测试命令", durationMs: 0 });
  }
  const started = Date.now();
  return (async () => {
    const env = buildSanitizedTestEnv();
    const outChunks = [];
    const errChunks = [];
    for (const seg of segments) {
      const argv = tokenizeSimpleCommand(seg);
      if (!argv || !argv.length) {
        return {
          ok: false,
          exitCode: 1,
          stdout: cleanSandboxOutput(outChunks.join("\n")),
          stderr: "测试命令参数解析失败（不支持未闭合引号）",
          durationMs: Date.now() - started,
        };
      }
      const [bin, ...args] = argv;
      const stepRes = await new Promise((resolve) => {
        execFile(
          bin,
          args,
          { cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env, signal: signal || undefined },
          (err, stdout, stderr) => {
            if (!err) {
              resolve({ ok: true, exitCode: 0, stdout: String(stdout || ""), stderr: String(stderr || "") });
              return;
            }
            const exitCode = Number.isInteger(err.code) ? err.code : 1;
            resolve({
              ok: false,
              exitCode,
              timedOut: Boolean(err.killed && err.signal === "SIGTERM"),
              stdout: String(stdout || ""),
              stderr: String(stderr || err.message || ""),
            });
          }
        );
      });
      if (stepRes.stdout) outChunks.push(stepRes.stdout);
      if (stepRes.stderr) errChunks.push(stepRes.stderr);
      if (!stepRes.ok) {
        return {
          ok: false,
          exitCode: stepRes.exitCode,
          timedOut: Boolean(stepRes.timedOut),
          stdout: cleanSandboxOutput(outChunks.join("\n")),
          stderr: cleanSandboxOutput(errChunks.join("\n")),
          durationMs: Date.now() - started,
        };
      }
    }
    return {
      ok: true,
      exitCode: 0,
      timedOut: false,
      stdout: cleanSandboxOutput(outChunks.join("\n")),
      stderr: cleanSandboxOutput(errChunks.join("\n")),
      durationMs: Date.now() - started,
    };
  })();
}

/**
 * 创建 API 通道受限工具沙箱：
 * - 严格绑定唯一 worktreePath（realpath 边界 + 禁符号链接逃逸）
 * - 写入强制校验 Scope Guard（allowedPaths / forbiddenPaths）
 * - 测试仅允许运行显式白名单命令（无 shell 注入、剔除环境密钥）
 * - 总线消息固定绑定 projectId / taskId / runId / sender（防越权伪造）
 */
export function createApiToolSandbox({
  worktreePath,
  allowedPaths = [],
  forbiddenPaths = [],
  allowedTestCommands = [],
  warRoomBus = null,
  postBusMessage = null,
  projectId = null,
  taskId = null,
  runId = null,
  member = null,
  testTimeoutMs = 30_000,
  maxReadBytes = DEFAULT_MAX_READ_BYTES,
  maxWriteBytes = DEFAULT_MAX_WRITE_BYTES,
  runTestExecutor = null,
} = {}) {
  const rawWt = String(worktreePath || "").trim();
  if (!rawWt || !fs.existsSync(rawWt) || !fs.statSync(rawWt).isDirectory()) {
    throw Object.assign(new Error("API 工具沙箱必须绑定已存在的 Worktree 目录"), {
      statusCode: 400,
      code: "SANDBOX_WORKTREE_REQUIRED",
    });
  }
  const boundRoot = fs.realpathSync(rawWt);
  const normAllowed = Array.isArray(allowedPaths)
    ? allowedPaths.map((p) => String(p || "").trim()).filter(Boolean)
    : [];
  const normForbidden = [
    ...DEFAULT_HARD_FORBIDDEN_PATHS,
    ...(Array.isArray(forbiddenPaths) ? forbiddenPaths.map((p) => String(p || "").trim()).filter(Boolean) : []),
  ];
  const testWhitelist = new Map();
  if (Array.isArray(allowedTestCommands)) {
    for (const rawCmd of allowedTestCommands) {
      const norm = normalizeCommandText(rawCmd);
      if (norm && !SANDBOX_TEST_DANGEROUS_RE.test(norm)) {
        testWhitelist.set(norm, rawCmd);
      }
    }
  }

  const readFiles = new Set();
  const writtenFiles = new Set();
  const blockedCalls = [];
  const testRuns = [];
  const busMessages = [];
  const calls = [];

  function resolveBoundRelative(rawPath, { forWrite = false } = {}) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      return { ok: false, code: "SANDBOX_INVALID_PATH", error: "path 必须为非空相对路径" };
    }
    const trimmed = rawPath.trim();
    if (trimmed.includes("\0") || path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
      return { ok: false, code: "SANDBOX_PATH_OUTSIDE_WORKTREE", error: `禁止绝对路径或非法路径：${trimmed}` };
    }
    const absPath = path.resolve(boundRoot, trimmed);
    const relFromRoot = path.relative(boundRoot, absPath);
    if (!relFromRoot || relFromRoot === ".." || relFromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relFromRoot)) {
      return { ok: false, code: "SANDBOX_PATH_OUTSIDE_WORKTREE", error: `路径越出绑定 Worktree：${trimmed}` };
    }
    const relPosix = relFromRoot.split(path.sep).join("/");

    // 逐级检查符号链接，防止通过目录或文件 symlink 逃逸绑定 Worktree
    const segments = relPosix.split("/");
    let cur = boundRoot;
    for (let i = 0; i < segments.length; i += 1) {
      cur = path.join(cur, segments[i]);
      const stat = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink()) {
        if (forWrite) {
          return { ok: false, code: "SANDBOX_SYMLINK_FORBIDDEN", error: `禁止向符号链接路径写入：${relPosix}` };
        }
        let realTarget = "";
        try { realTarget = fs.realpathSync(cur); } catch {
          return { ok: false, code: "SANDBOX_SYMLINK_FORBIDDEN", error: `符号链接目标无效：${relPosix}` };
        }
        if (realTarget !== boundRoot && !realTarget.startsWith(boundRoot + path.sep)) {
          return { ok: false, code: "SANDBOX_PATH_OUTSIDE_WORKTREE", error: `符号链接越出绑定 Worktree：${relPosix}` };
        }
      }
    }

    if (normForbidden.some((pat) => matchGlob(relPosix, pat))) {
      return {
        ok: false,
        code: "SCOPE_FORBIDDEN_PATH",
        relPath: relPosix,
        error: `Scope Guard 拦截：命中禁区路径 ${relPosix}`,
      };
    }
    if (forWrite && normAllowed.length > 0 && !normAllowed.some((pat) => matchGlob(relPosix, pat))) {
      return {
        ok: false,
        code: "SCOPE_OUT_OF_ALLOWED_PATHS",
        relPath: relPosix,
        error: `Scope Guard 拦截：${relPosix} 不在 allowedPaths (${normAllowed.join(", ")}) 范围内`,
      };
    }
    return { ok: true, absPath, relPath: relPosix };
  }

  function recordBlocked(name, args, result) {
    blockedCalls.push({ name, args, code: result.code, error: result.error });
    return { ok: false, blocked: true, ...result };
  }

  async function execute(name, rawArgs = {}, { signal = null } = {}) {
    const started = Date.now();
    let args = rawArgs;
    if (typeof rawArgs === "string") {
      try { args = JSON.parse(rawArgs || "{}"); } catch {
        const res = recordBlocked(name, rawArgs, { code: "SANDBOX_INVALID_ARGS", error: "工具参数不是合法 JSON" });
        calls.push({ name, args: rawArgs, result: res, blocked: true, durationMs: Date.now() - started });
        return res;
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      const res = recordBlocked(name, args, { code: "SANDBOX_INVALID_ARGS", error: "工具参数必须为 JSON 对象" });
      calls.push({ name, args, result: res, blocked: true, durationMs: Date.now() - started });
      return res;
    }

    let result;
    if (name === "read_file") {
      const resolved = resolveBoundRelative(args.path, { forWrite: false });
      if (!resolved.ok) {
        result = recordBlocked(name, { path: args.path }, resolved);
      } else if (!fs.existsSync(resolved.absPath) || !fs.statSync(resolved.absPath).isFile()) {
        result = { ok: false, code: "FILE_NOT_FOUND", error: `文件不存在：${resolved.relPath}` };
      } else {
        const buf = fs.readFileSync(resolved.absPath);
        if (buf.includes(0)) {
          result = { ok: false, code: "BINARY_FILE_UNSUPPORTED", error: `不支持读取二进制文件：${resolved.relPath}` };
        } else {
          const truncatedByBytes = buf.length > maxReadBytes;
          const text = (truncatedByBytes ? buf.subarray(0, maxReadBytes) : buf).toString("utf8");
          const lines = text.split("\n");
          const totalLines = lines.length;
          const startLine = Number.isInteger(args.startLine) && args.startLine > 0 ? Math.min(args.startLine, totalLines) : 1;
          const endLine = Number.isInteger(args.endLine) && args.endLine >= startLine ? Math.min(args.endLine, totalLines) : totalLines;
          const slice = lines.slice(startLine - 1, endLine).join("\n");
          readFiles.add(resolved.relPath);
          result = {
            ok: true,
            path: resolved.relPath,
            startLine,
            endLine,
            totalLines,
            truncated: truncatedByBytes,
            content: redactSensitiveText(scrubSecrets(slice)),
          };
        }
      }
    } else if (name === "write_file") {
      const resolved = resolveBoundRelative(args.path, { forWrite: true });
      if (!resolved.ok) {
        result = recordBlocked(name, { path: args.path }, resolved);
      } else if (typeof args.content !== "string") {
        result = recordBlocked(name, { path: args.path }, { code: "SANDBOX_INVALID_ARGS", error: "write_file 的 content 必须为字符串" });
      } else {
        const bytes = Buffer.byteLength(args.content, "utf8");
        if (bytes > maxWriteBytes) {
          result = recordBlocked(name, { path: resolved.relPath, bytes }, {
            code: "SANDBOX_WRITE_TOO_LARGE",
            error: `写入体积 ${bytes} 字节超出上限 ${maxWriteBytes}`,
          });
        } else {
          fs.mkdirSync(path.dirname(resolved.absPath), { recursive: true });
          const tmpPath = `${resolved.absPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
          try {
            fs.writeFileSync(tmpPath, args.content, "utf8");
            fs.renameSync(tmpPath, resolved.absPath);
          } finally {
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
          }
          writtenFiles.add(resolved.relPath);
          result = { ok: true, path: resolved.relPath, bytes };
        }
      }
    } else if (name === "run_test") {
      const normCmd = normalizeCommandText(args.command);
      if (!normCmd || SANDBOX_TEST_DANGEROUS_RE.test(normCmd) || !testWhitelist.has(normCmd)) {
        result = recordBlocked(name, { command: String(args.command || "") }, {
          code: "TEST_COMMAND_NOT_WHITELISTED",
          error: `测试命令未在白名单中，已拦截：${scrubSecrets(String(args.command || ""))}`,
          whitelist: [...testWhitelist.keys()],
        });
      } else {
        const execFn = typeof runTestExecutor === "function"
          ? runTestExecutor
          : (cmd, opts) => execWhitelistedCommand(cmd, opts);
        const runRes = await execFn(normCmd, { cwd: boundRoot, timeoutMs: testTimeoutMs, signal });
        const cleanRun = {
          ok: Boolean(runRes?.ok),
          command: normCmd,
          exitCode: Number.isInteger(runRes?.exitCode) ? runRes.exitCode : (runRes?.ok ? 0 : 1),
          timedOut: Boolean(runRes?.timedOut),
          stdout: cleanSandboxOutput(runRes?.stdout || ""),
          stderr: cleanSandboxOutput(runRes?.stderr || ""),
          durationMs: Number(runRes?.durationMs) || (Date.now() - started),
        };
        testRuns.push(cleanRun);
        result = cleanRun;
      }
    } else if (name === "post_bus_message") {
      const poster = typeof postBusMessage === "function"
        ? postBusMessage
        : (warRoomBus && typeof warRoomBus.postMessage === "function" ? (m) => warRoomBus.postMessage(m) : null);
      if (!poster) {
        result = recordBlocked(name, { type: args.type, topicId: args.topicId }, {
          code: "WAR_ROOM_BUS_UNAVAILABLE",
          error: "当前沙箱未注入 War-Room 协作总线实例",
        });
      } else {
        try {
          const posted = await poster({
            type: args.type,
            topicId: args.topicId,
            text: args.text,
            ...(args.answer !== undefined ? { answer: args.answer } : {}),
            ...(args.replyTo ? { replyTo: args.replyTo } : {}),
            ...(Array.isArray(args.refs) ? { refs: args.refs } : {}),
            ...(args.payload && typeof args.payload === "object" ? { payload: args.payload } : {}),
            // 强制锁定作用域与发送者身份，禁止模型越权伪造
            projectId: projectId || null,
            taskId: taskId || null,
            runId: taskId && runId ? runId : null,
            sender: member?.name || "API-Worker",
            memberId: member?.id || null,
            memberKind: "api",
          });
          busMessages.push({
            type: args.type,
            topicId: args.topicId,
            ok: Boolean(posted?.ok),
            conflict: Boolean(posted?.conflict),
            code: posted?.code || null,
            messageId: posted?.message?.id || null,
          });
          result = posted;
        } catch (err) {
          result = {
            ok: false,
            code: err?.code || "WAR_ROOM_POST_FAILED",
            error: scrubSecrets(err?.message || String(err)),
          };
        }
      }
    } else {
      result = recordBlocked(name, args, {
        code: "TOOL_NOT_ALLOWED",
        error: `沙箱禁止调用未授权工具 "${name}"（仅允许 ${SANDBOX_TOOL_NAMES.join(", ")}）`,
      });
    }

    const durationMs = Date.now() - started;
    calls.push({ name, args, result, blocked: Boolean(result?.blocked), durationMs });
    return result;
  }

  return {
    boundRoot,
    toolNames: SANDBOX_TOOL_NAMES,
    tools: SANDBOX_TOOL_DEFINITIONS,
    execute,
    getSummary: () => ({
      boundRoot,
      readFiles: [...readFiles],
      writtenFiles: [...writtenFiles],
      blockedCalls: [...blockedCalls],
      testRuns: [...testRuns],
      busMessages: [...busMessages],
      calls: [...calls],
    }),
  };
}

function aggregateRoundUsages(roundUsages = []) {
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cachedTokens = 0;
  let totalTokens = 0;
  let approximate = false;
  for (const u of roundUsages) {
    if (!u) continue;
    inputTokens += Number(u.inputTokens) || 0;
    outputTokens += Number(u.outputTokens) || 0;
    reasoningTokens += Number(u.reasoningTokens) || 0;
    cachedTokens += Number(u.cachedTokens) || 0;
    totalTokens += Number(u.totalTokens) || ((Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0));
    if (u.approximate) approximate = true;
  }
  return { inputTokens, outputTokens, reasoningTokens, cachedTokens, totalTokens, approximate };
}

/**
 * 可选多轮 API 通道受限沙箱 tool-use 闭环。
 * - 硬拒绝 kind=gui 通道成员（API 沙箱仅允许 API 通道）
 * - 仅开放 read_file / write_file / run_test / post_bus_message 四类工具
 * - 每轮调用后均实时向 Token 账本入账，并汇总返回全轮总消耗与审计轨迹
 */
export async function runApiSandboxToolLoop(
  member,
  apiKey,
  {
    messages = [],
    systemPrompt = "",
    sandbox = null,
    worktreePath = "",
    allowedPaths = [],
    forbiddenPaths = [],
    allowedTestCommands = [],
    warRoomBus = null,
    postBusMessage = null,
    projectId = null,
    taskId = null,
    runId = null,
    tokenLedger = null,
    ledgerContext = null,
    maxRounds = 8,
    maxToolCalls = 24,
    maxTotalTokens = 200_000,
    maxTokens = 1024,
    thinkingLevel = undefined,
    timeoutMs = 30_000,
    testTimeoutMs = 30_000,
    runTestExecutor = null,
    signal: externalSignal = null,
    onRound = null,
    onToolCall = null,
  } = {}
) {
  const started = Date.now();
  if (String(member?.kind || "").toLowerCase() === "gui") {
    return {
      ok: false,
      code: "CRAZY_GUI_CHANNEL_FORBIDDEN",
      error: "硬隔离拦截：kind=gui 桌面通道禁止进入 API 受限沙箱工具闭环",
      latencyMs: Date.now() - started,
    };
  }
  const baseUrl = String(member?.baseUrl || "").replace(/\/+$/, "");
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, error: "成员未配置合法 Base URL", latencyMs: Date.now() - started };
  }
  if (!apiKey) {
    return { ok: false, error: `成员 @${member?.name || "API"} 的 API Key 未加载到当前密钥保险箱`, latencyMs: Date.now() - started };
  }

  let activeSandbox = sandbox;
  if (!activeSandbox) {
    try {
      activeSandbox = createApiToolSandbox({
        worktreePath,
        allowedPaths,
        forbiddenPaths,
        allowedTestCommands,
        warRoomBus,
        postBusMessage,
        projectId: projectId || ledgerContext?.projectId || null,
        taskId: taskId || ledgerContext?.taskId || null,
        runId: runId || ledgerContext?.runId || null,
        member,
        testTimeoutMs,
        runTestExecutor,
      });
    } catch (err) {
      return {
        ok: false,
        code: err?.code || "SANDBOX_INIT_FAILED",
        error: scrubSecrets(err?.message || String(err)),
        latencyMs: Date.now() - started,
      };
    }
  }

  const provider = detectProviderFromConfig({
    provider: member.provider,
    baseUrl,
    brand: member.brand,
  });
  const effectiveThinking = normalizeThinkingLevel(
    thinkingLevel !== undefined ? thinkingLevel : member.thinkingLevel,
    "none"
  );
  let targetModel = String(member.model || MAINSTREAM_PROVIDERS[provider]?.defaultModel || "gpt-4o-mini").trim();
  if (provider === "deepseek" && effectiveThinking !== "none" && targetModel === "deepseek-chat" && member.autoSwitchReasoner !== false) {
    targetModel = "deepseek-reasoner";
  }

  const effectiveMaxRounds = Math.max(1, Math.min(32, Number(maxRounds) || 8));
  const effectiveMaxToolCalls = Math.max(1, Math.min(128, Number(maxToolCalls) || 24));
  const effectiveMaxTokensBudget = Math.max(1000, Number(maxTotalTokens) || 200_000);
  const loopId = `loop_${crypto.randomBytes(5).toString("hex")}`;

  const conversation = [];
  if (systemPrompt) conversation.push({ role: "system", content: scrubSecrets(systemPrompt) });
  for (const m of messages) {
    conversation.push({
      role: m.role || "user",
      content: typeof m.content === "string" ? scrubSecrets(m.content) : m.content,
    });
  }

  const roundUsages = [];
  const toolCallsTrace = [];
  const reasoningParts = [];
  let lastReply = "";
  let lastRequestId = null;
  let lastModel = targetModel;
  let finishedReason = "stop";
  let roundsExecuted = 0;

  const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  const useNativeGemini = isNativeGeminiBaseUrl(baseUrl);
  const geminiEndpoint = useNativeGemini
    ? (baseUrl.endsWith(":generateContent")
        ? baseUrl
        : `${baseUrl}/models/${encodeURIComponent(targetModel.replace(/^models\//, ""))}:generateContent`)
    : "";

  const geminiContents = [];
  const geminiSystemParts = [];
  if (useNativeGemini) {
    for (const m of conversation) {
      if (m.role === "system") geminiSystemParts.push({ text: extractMessagePlainText(m.content) });
      else geminiContents.push({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: extractMessagePlainText(m.content) }] });
    }
    if (!geminiContents.length) geminiContents.push({ role: "user", parts: [{ text: "start" }] });
  }

  try {
    for (let round = 1; round <= effectiveMaxRounds; round += 1) {
      if (externalSignal?.aborted) {
        return {
          ok: false,
          aborted: true,
          error: "已停止",
          rounds: roundsExecuted,
          toolCalls: toolCallsTrace,
          usage: aggregateRoundUsages(roundUsages),
          roundUsages,
          latencyMs: Date.now() - started,
          ...activeSandbox.getSummary(),
        };
      }

      roundsExecuted = round;
      const roundStart = Date.now();
      let roundReply = "";
      let roundReasoning = "";
      let roundToolCalls = [];
      let roundUsage = null;
      let roundRequestId = `${loopId}:r${round}`;
      let httpStatus = 200;

      if (useNativeGemini) {
        const bodyObj = {
          contents: geminiContents,
          tools: [{
            functionDeclarations: activeSandbox.tools.map((t) => ({
              name: t.function.name,
              description: t.function.description,
              parameters: t.function.parameters,
            })),
          }],
          generationConfig: { maxOutputTokens: maxTokens },
        };
        if (geminiSystemParts.length) bodyObj.systemInstruction = { parts: geminiSystemParts };
        const { controller, cleanup } = createAbortBridge(timeoutMs, externalSignal);
        let resp;
        let raw;
        try {
          resp = await fetch(geminiEndpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify(bodyObj),
            signal: controller.signal,
          });
          raw = scrubSecrets(await resp.text());
        } finally {
          cleanup();
        }
        httpStatus = resp.status;
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        if (!resp.ok) {
          return {
            ok: false,
            httpStatus,
            provider,
            model: lastModel,
            rounds: roundsExecuted,
            error: `Gemini API 返回 HTTP ${httpStatus}: ${raw.slice(0, 260)}`,
            toolCalls: toolCallsTrace,
            usage: aggregateRoundUsages(roundUsages),
            roundUsages,
            latencyMs: Date.now() - started,
            ...activeSandbox.getSummary(),
          };
        }
        const parts = parsed?.candidates?.[0]?.content?.parts || [];
        const textParts = [];
        const thoughtParts = [];
        for (let idx = 0; idx < parts.length; idx += 1) {
          const p = parts[idx];
          if (p?.thought && typeof p.text === "string") thoughtParts.push(p.text);
          else if (typeof p.text === "string") textParts.push(p.text);
          else if (p?.functionCall?.name) {
            roundToolCalls.push({
              id: `gem_fc_${round}_${idx}`,
              name: String(p.functionCall.name),
              rawArgs: p.functionCall.args || {},
            });
          }
        }
        roundReply = textParts.join("\n").trim();
        roundReasoning = thoughtParts.join("\n").trim();
        roundRequestId = parsed?.responseId ? `${parsed.responseId}:r${round}` : `${loopId}:r${round}`;
        roundUsage = normalizeApiUsage(parsed?.usageMetadata, {
          promptText: JSON.stringify(geminiContents),
          replyText: roundReply || JSON.stringify(roundToolCalls),
          reasoningText: roundReasoning,
        });
        if (parts.length) geminiContents.push({ role: "model", parts });
      } else {
        const doOpenAiRound = async ({ stripOptionalParams = false, useMaxCompletionTokens = false } = {}) => {
          const { controller, cleanup } = createAbortBridge(timeoutMs, externalSignal);
          try {
            const payload = buildChatCompletionPayload({
              provider,
              model: targetModel,
              messages: conversation,
              maxTokens,
              thinkingLevel: effectiveThinking,
              tools: activeSandbox.tools,
              toolChoice: "auto",
              stream: false,
              stripOptionalParams,
              useMaxCompletionTokens,
            });
            const resp = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`,
              },
              body: JSON.stringify(payload),
              signal: controller.signal,
            });
            const raw = scrubSecrets(await resp.text());
            return { resp, raw };
          } finally {
            cleanup();
          }
        };

        let { resp, raw } = await doOpenAiRound();
        if (
          resp.status === 400 &&
          /reasoning_effort|thinking|max_tokens|max_completion_tokens|unknown|unrecognized|unsupported/i.test(raw)
        ) {
          const needMaxComp = /max_completion_tokens|max_tokens/i.test(raw);
          ({ resp, raw } = await doOpenAiRound({ stripOptionalParams: true, useMaxCompletionTokens: needMaxComp }));
        }
        httpStatus = resp.status;
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        if (!resp.ok) {
          return {
            ok: false,
            httpStatus,
            provider,
            model: lastModel,
            rounds: roundsExecuted,
            error: `API 返回 HTTP ${httpStatus}: ${raw.slice(0, 260)}`,
            toolCalls: toolCallsTrace,
            usage: aggregateRoundUsages(roundUsages),
            roundUsages,
            latencyMs: Date.now() - started,
            ...activeSandbox.getSummary(),
          };
        }
        const msgObj = parsed?.choices?.[0]?.message || {};
        roundReply = typeof msgObj.content === "string"
          ? msgObj.content
          : (Array.isArray(msgObj.content)
              ? msgObj.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("")
              : "");
        roundReasoning = typeof msgObj.reasoning_content === "string"
          ? msgObj.reasoning_content
          : (typeof msgObj.reasoning === "string" ? msgObj.reasoning : "");
        const rawCalls = Array.isArray(msgObj.tool_calls) ? msgObj.tool_calls : [];
        roundToolCalls = rawCalls.map((tc, idx) => ({
          id: String(tc?.id || `call_${round}_${idx}`),
          name: String(tc?.function?.name || tc?.name || ""),
          rawArgs: tc?.function?.arguments ?? tc?.arguments ?? "{}",
        }));
        lastModel = parsed?.model || targetModel;
        roundRequestId = parsed?.id ? `${String(parsed.id)}:r${round}` : `${loopId}:r${round}`;
        const promptConcat = conversation.map((x) => extractMessagePlainText(x.content) || JSON.stringify(x.tool_calls || "")).join("\n");
        roundUsage = normalizeApiUsage(parsed?.usage, {
          promptText: promptConcat,
          replyText: roundReply || JSON.stringify(rawCalls),
          reasoningText: roundReasoning,
        });

        conversation.push({
          role: "assistant",
          content: roundReply || "",
          ...(rawCalls.length ? { tool_calls: rawCalls } : {}),
        });
      }

      lastRequestId = roundRequestId;
      if (roundReasoning) reasoningParts.push(scrubSecrets(roundReasoning));
      if (roundReply) lastReply = scrubSecrets(roundReply);
      roundUsages.push({ round, requestId: roundRequestId, ...roundUsage });

      // 每轮推理严格计入 Token 账本
      recordApiUsageToLedger(tokenLedger, {
        resObj: {
          ok: true,
          requestId: roundRequestId,
          provider,
          model: lastModel,
          thinkingLevel: effectiveThinking,
          latencyMs: Date.now() - roundStart,
          usage: roundUsage,
        },
        provider,
        model: lastModel,
        member,
        cwd: activeSandbox.boundRoot,
        worktreePath: activeSandbox.boundRoot,
        ledgerContext: {
          ...(ledgerContext && typeof ledgerContext === "object" ? ledgerContext : {}),
          ...(projectId ? { projectId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(runId ? { runId } : {}),
        },
        source: "api_sandbox_tool_loop",
        phase: "sandbox_tool_loop",
        extraMetadata: {
          loopId,
          round,
          toolCallCount: roundToolCalls.length,
        },
      });

      onRound?.({ round, usage: roundUsage, toolCallCount: roundToolCalls.length, reply: roundReply });

      if (!roundToolCalls.length) {
        finishedReason = "stop";
        break;
      }

      const geminiResponses = [];
      let budgetHit = false;
      for (const tc of roundToolCalls) {
        if (toolCallsTrace.length >= effectiveMaxToolCalls) {
          finishedReason = "max_tool_calls";
          budgetHit = true;
          break;
        }
        const toolStart = Date.now();
        const toolResult = await activeSandbox.execute(tc.name, tc.rawArgs, { signal: externalSignal });
        const traceItem = {
          round,
          id: tc.id,
          name: tc.name,
          result: toolResult,
          blocked: Boolean(toolResult?.blocked),
          durationMs: Date.now() - toolStart,
        };
        toolCallsTrace.push(traceItem);
        onToolCall?.(traceItem);

        if (useNativeGemini) {
          geminiResponses.push({
            functionResponse: {
              name: tc.name,
              response: toolResult && typeof toolResult === "object" ? toolResult : { value: toolResult },
            },
          });
        } else {
          conversation.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify(toolResult),
          });
        }
      }
      if (useNativeGemini && geminiResponses.length) {
        geminiContents.push({ role: "user", parts: geminiResponses });
      }
      if (budgetHit) break;

      const cumulative = aggregateRoundUsages(roundUsages);
      if (cumulative.totalTokens >= effectiveMaxTokensBudget) {
        finishedReason = "max_tokens";
        break;
      }
      if (round === effectiveMaxRounds) {
        finishedReason = "max_rounds";
      }
    }

    const totalUsage = aggregateRoundUsages(roundUsages);
    const summary = activeSandbox.getSummary();
    return {
      ok: true,
      loopId,
      httpStatus: 200,
      latencyMs: Date.now() - started,
      requestId: lastRequestId,
      provider,
      model: lastModel,
      thinkingLevel: effectiveThinking,
      reply: lastReply,
      reasoning: reasoningParts.join("\n"),
      rounds: roundsExecuted,
      finishedReason,
      toolCalls: toolCallsTrace,
      readFiles: summary.readFiles,
      writtenFiles: summary.writtenFiles,
      blockedCalls: summary.blockedCalls,
      testRuns: summary.testRuns,
      busMessages: summary.busMessages,
      usage: totalUsage,
      roundUsages,
    };
  } catch (err) {
    const aborted = Boolean(externalSignal?.aborted);
    return {
      ok: false,
      aborted,
      latencyMs: Date.now() - started,
      provider,
      model: lastModel,
      rounds: roundsExecuted,
      error: aborted ? "已停止" : scrubSecrets(err?.message || String(err)),
      toolCalls: toolCallsTrace,
      usage: aggregateRoundUsages(roundUsages),
      roundUsages,
      ...activeSandbox.getSummary(),
    };
  }
}
