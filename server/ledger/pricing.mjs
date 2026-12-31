/**
 * server/ledger/pricing.mjs — 多币种汇率与主流模型 Token 单价计算引擎
 */

export const SUPPORTED_CURRENCIES = ["CNY", "USD", "EUR", "JPY"];

export const CURRENCY_SYMBOLS = {
  CNY: "¥",
  USD: "$",
  EUR: "€",
  JPY: "¥",
};

export const DEFAULT_EXCHANGE_RATES = {
  USD: 1,
  CNY: 7.25,
  EUR: 0.92,
  JPY: 152,
};

// 美元每百万 Token（USD / 1M tokens）参考价；用户可在账本设置中覆盖
export const DEFAULT_MODEL_PRICING_USD_PER_1M = {
  "deepseek-chat": { input: 0.27, output: 1.1, cacheRead: 0.07 },
  "deepseek-reasoner": { input: 0.55, output: 2.19, cacheRead: 0.14 },
  "moonshot-v1-8k": { input: 0.17, output: 0.17 },
  "moonshot-v1-32k": { input: 0.34, output: 0.34 },
  "moonshot-v1-128k": { input: 0.85, output: 0.85 },
  "kimi-k2-0711-preview": { input: 0.6, output: 2.5, cacheRead: 0.15 },
  "kimi-k2-thinking": { input: 0.6, output: 2.5, cacheRead: 0.15 },
  "gemini-2.5-flash": { input: 0.15, output: 0.6, cacheRead: 0.0375 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0, cacheRead: 0.3125 },
  "gemini-2.0-flash": { input: 0.1, output: 0.4, cacheRead: 0.025 },
  "gpt-4o": { input: 2.5, output: 10.0, cacheRead: 1.25 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075 },
  "gpt-4.1": { input: 2.0, output: 8.0, cacheRead: 0.5 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1 },
  "o3-mini": { input: 1.1, output: 4.4, cacheRead: 0.55 },
  "o4-mini": { input: 1.1, output: 4.4, cacheRead: 0.275 },
  "claude-3-7-sonnet": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-opus-4": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-3-5-haiku": { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  "codex-mini-latest": { input: 1.5, output: 6.0, cacheRead: 0.375 },
  "secretary-local": { input: 0, output: 0, cacheRead: 0 },
};

export function normalizeCurrency(currency) {
  const upper = String(currency || "CNY").trim().toUpperCase();
  return SUPPORTED_CURRENCIES.includes(upper) ? upper : "CNY";
}

export function getCurrencySymbol(currency) {
  return CURRENCY_SYMBOLS[normalizeCurrency(currency)] || "¥";
}

export function normalizeExchangeRates(rates = {}, usdToCnyRate = null) {
  const merged = { ...DEFAULT_EXCHANGE_RATES };
  if (rates && typeof rates === "object") {
    for (const code of SUPPORTED_CURRENCIES) {
      const val = Number(rates[code]);
      if (Number.isFinite(val) && val > 0) merged[code] = val;
    }
  }
  const cny = Number(usdToCnyRate);
  if (Number.isFinite(cny) && cny > 0) {
    merged.CNY = cny;
  }
  merged.USD = 1;
  return merged;
}

function findBestRateMatch(table, name, lower) {
  if (!table || typeof table !== "object") return null;
  if (table[name]) return table[name];
  let bestPrefixKey = "";
  let bestPrefixVal = null;
  for (const [key, val] of Object.entries(table)) {
    const keyLower = key.toLowerCase();
    if (keyLower === lower) return val;
    if (lower.startsWith(keyLower) && keyLower.length > bestPrefixKey.length) {
      bestPrefixKey = keyLower;
      bestPrefixVal = val;
    }
  }
  return bestPrefixVal;
}

export function lookupModelRateUsd(model, customPricing = {}) {
  const name = String(model || "").trim();
  const lower = name.toLowerCase();
  if (!name) return { input: 0.5, output: 1.5, cacheRead: 0.05 };
  if (
    lower === "secretary-local" ||
    lower.startsWith("local:") ||
    lower.startsWith("local/") ||
    lower.startsWith("ollama:") ||
    lower.startsWith("ollama/")
  ) {
    return { input: 0, output: 0, cacheRead: 0 };
  }
  const customHit = findBestRateMatch(customPricing, name, lower);
  if (customHit) return customHit;
  const defaultHit = findBestRateMatch(DEFAULT_MODEL_PRICING_USD_PER_1M, name, lower);
  if (defaultHit) return defaultHit;
  return { input: 0.5, output: 1.5, cacheRead: 0.05 };
}

export function computeRecordCostUsd(usage, model, { isLocalZeroCost = false, customPricing = {} } = {}) {
  if (isLocalZeroCost) return 0;
  const rate = lookupModelRateUsd(model, customPricing);
  const inputTokens = Math.max(0, Number(usage?.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(usage?.outputTokens) || 0);
  const cachedTokens = Math.min(inputTokens, Math.max(0, Number(usage?.cachedTokens) || 0));
  const cacheWriteTokens = Math.max(0, Number(usage?.cacheWriteTokens) || 0);
  const billableInput = Math.max(0, inputTokens - cachedTokens);
  const inputPrice = Number(rate?.input) || 0;
  const outputPrice = Number(rate?.output) || 0;
  const rawCacheRead = rate?.cacheRead !== undefined ? rate.cacheRead : rate?.cached;
  const cacheReadPrice = rawCacheRead !== undefined ? Number(rawCacheRead) || 0 : inputPrice * 0.1;
  const cacheWritePrice = rate?.cacheWrite !== undefined ? Number(rate.cacheWrite) || 0 : inputPrice * 1.25;
  const usd =
    (billableInput / 1_000_000) * inputPrice +
    (cachedTokens / 1_000_000) * cacheReadPrice +
    (cacheWriteTokens / 1_000_000) * cacheWritePrice +
    (outputTokens / 1_000_000) * outputPrice;
  return Number(usd.toFixed(8));
}

export function convertUsdToCurrency(usd, currency = "CNY", rates = DEFAULT_EXCHANGE_RATES) {
  const code = normalizeCurrency(currency);
  const factor = Number(rates?.[code]) || DEFAULT_EXCHANGE_RATES[code] || 1;
  const decimals = code === "JPY" ? 2 : 4;
  return Number(((Number(usd) || 0) * factor).toFixed(decimals));
}
