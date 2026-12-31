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

import { scrubSecrets } from "../../core/protocol.mjs";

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

export function normalizeApiUsage(rawUsage, { promptText = "", replyText = "", reasoningText = "" } = {}) {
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
      };
    }
  }

  const estIn = estimateTokensApprox(promptText);
  const estReason = reasoningText ? estimateTokensApprox(reasoningText) : 0;
  const estOut = estimateTokensApprox(replyText) + estReason;
  return {
    inputTokens: estIn,
    outputTokens: estOut,
    reasoningTokens: estReason,
    cachedTokens: 0,
    totalTokens: estIn + estOut,
    approximate: true,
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
      sysParts.push({ text: m.content });
    } else {
      contents.push({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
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
    const promptConcat = finalMessages.map((x) => x.content).join("\n");
    const normalizedUsage = normalizeApiUsage(parsed?.usageMetadata, {
      promptText: promptConcat,
      replyText: reply,
      reasoningText: thoughtParts.join("\n"),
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
    maxTokens = 1024,
    thinkingLevel = undefined,
    responseFormat = null,
    timeoutMs = 30_000,
    signal: externalSignal = null,
  } = {}
) {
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

  const finalMessages = [];
  if (systemPrompt) finalMessages.push({ role: "system", content: scrubSecrets(systemPrompt) });
  for (const m of messages) {
    finalMessages.push({ role: m.role || "user", content: scrubSecrets(m.content || "") });
  }

  try {
    if (isNativeGeminiBaseUrl(baseUrl)) {
      return await sendNativeGeminiChat(
        { ...member, model: targetModel },
        apiKey,
        { finalMessages, maxTokens, thinkingLevel: effectiveThinking, responseFormat, timeoutMs, started, signal: externalSignal }
      );
    }

    const endpoint = baseUrl.endsWith("/chat/completions")
      ? baseUrl
      : `${baseUrl}/chat/completions`;

    const doRequest = async ({ stripOptionalParams = false, useMaxCompletionTokens = false } = {}) => {
      const { controller, cleanup } = createAbortBridge(timeoutMs, externalSignal);
      try {
        const payload = buildChatCompletionPayload({
          provider,
          model: targetModel,
          messages: finalMessages,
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

    let { resp, raw } = await doRequest();

    // 若上游模型不识别 reasoning_effort / thinking / response_format 或要求 max_completion_tokens，自动兼容降级重试一次
    if (
      resp.status === 400 &&
      /reasoning_effort|thinking|response_format|max_tokens|max_completion_tokens|unknown|unrecognized|unsupported/i.test(raw)
    ) {
      const needMaxComp = /max_completion_tokens|max_tokens/i.test(raw);
      ({ resp, raw } = await doRequest({
        stripOptionalParams: true,
        useMaxCompletionTokens: needMaxComp,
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

    const promptConcat = finalMessages.map((x) => x.content).join("\n");
    const normalizedUsage = normalizeApiUsage(parsed?.usage, {
      promptText: promptConcat,
      replyText: content,
      reasoningText: reasoning,
    });

    return {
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
    };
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
