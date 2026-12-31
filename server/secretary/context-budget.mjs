/**
 * server/secretary/context-budget.mjs — T40 4K 严格上下文压缩器
 *
 * 强制约束：
 * 1. 总上下文硬上限严格锁定 4096 token（输入 + 模板 + 预留输出 ≤ 4096）。
 * 2. 规划上下文采用多阶段确定性优先级裁剪：先移除界面噪声/历史会话/记忆附注，
 *    绝不抹除核心决策字段（W_user、technicalDepth、audienceMode、成员能力/计费/额度/一过率），
 *    极端情况下按成员优先级保留并仅对用户请求正文执行首尾保留二分裁剪。
 * 3. 结构化 JSON 输入支持显式开启的多档位安全结构化压缩（绝不破坏 JSON 合法性或丢失保护键），
 *    严格证据模式下超预算直接拒绝，防止截断证据误导判断。
 */

import { scrubSecrets } from "../core/protocol.mjs";

export const CONTEXT_LIMIT_TOKENS = 4096;
export const DEFAULT_INPUT_BUDGET_TOKENS = 2500;
export const DEGRADED_INPUT_BUDGET_TOKENS = 1600;
export const MIN_OUTPUT_RESERVE_TOKENS = 256;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1400;

const SAFE_TEXT = (value) =>
  String(value ?? "")
    .replaceAll("<|", "< |")
    .replaceAll("</data_context>", "＜/data_context＞");

const budgetFailure = (message, code = "CONTEXT_BUDGET_EXCEEDED") =>
  Object.assign(new Error(message), { statusCode: 503, code });

export const STRICT_PROTECTED_JSON_KEYS = Object.freeze(new Set([
  "taskId",
  "projectId",
  "schemaVersion",
  "fault",
  "faultCategory",
  "sourceChannel",
  "targetChannel",
  "goal",
  "technicalDepth",
  "audienceMode",
  "verdict",
  "scopeBlocked",
  "failedMember",
  "delegationMode",
  "workMode",
  "W_user",
  "memberId",
  "name",
  "status",
  "action",
  "intent",
  "kind",
  "title",
]));

const LOW_PRIORITY_JSON_KEYS = Object.freeze(new Set([
  "liveUiContext",
  "recentSession",
  "memory",
  "memoryContext",
  "rawDiff",
  "diff",
  "stdout",
  "stderr",
  "logs",
  "trace",
  "excerpt",
  "rawUpstream",
  "notes",
  "debug",
]));

/** 计算严格满足 inputBudget + minOutputTokens <= contextLimit 的预算配额 */
export function resolveTokenBudget({
  contextLimit = CONTEXT_LIMIT_TOKENS,
  inputBudget = DEFAULT_INPUT_BUDGET_TOKENS,
  requestedMaxTokens = DEFAULT_MAX_OUTPUT_TOKENS,
  minOutputTokens = MIN_OUTPUT_RESERVE_TOKENS,
} = {}) {
  const ctx = Number.isFinite(Number(contextLimit)) && Number(contextLimit) >= 512
    ? Math.floor(Number(contextLimit))
    : CONTEXT_LIMIT_TOKENS;
  const reserve = Number.isFinite(Number(minOutputTokens)) && Number(minOutputTokens) >= 32
    ? Math.min(Math.floor(Number(minOutputTokens)), Math.floor(ctx / 2))
    : MIN_OUTPUT_RESERVE_TOKENS;
  const maxAllowedInput = Math.max(256, ctx - reserve);
  const rawInput = Number.isFinite(Number(inputBudget)) && Number(inputBudget) > 0
    ? Math.floor(Number(inputBudget))
    : DEFAULT_INPUT_BUDGET_TOKENS;
  const effectiveInputBudget = Math.min(rawInput, maxAllowedInput);
  const rawOutput = Number.isFinite(Number(requestedMaxTokens)) && Number(requestedMaxTokens) > 0
    ? Math.floor(Number(requestedMaxTokens))
    : DEFAULT_MAX_OUTPUT_TOKENS;
  return {
    contextLimit: ctx,
    inputBudget: effectiveInputBudget,
    requestedMaxTokens: rawOutput,
    minOutputTokens: reserve,
  };
}

/** 根据实际输入 token 数计算不突破 4K 硬上限的最大输出 token */
export function computeOutputBudget(inputTokens, {
  contextLimit = CONTEXT_LIMIT_TOKENS,
  requestedMaxTokens = DEFAULT_MAX_OUTPUT_TOKENS,
} = {}) {
  const ctx = Number.isFinite(Number(contextLimit)) ? Math.floor(Number(contextLimit)) : CONTEXT_LIMIT_TOKENS;
  const used = Math.max(0, Math.floor(Number(inputTokens) || 0));
  const req = Number.isFinite(Number(requestedMaxTokens)) && Number(requestedMaxTokens) > 0
    ? Math.floor(Number(requestedMaxTokens))
    : DEFAULT_MAX_OUTPUT_TOKENS;
  return Math.max(0, Math.min(req, ctx - used));
}

function compactProtectedMember(member, tight = false) {
  if (typeof member === "string") return member ? { name: member } : null;
  if (!member || typeof member !== "object") return null;
  const name = member.name || member.id;
  if (!name) return null;
  const out = { name };
  if (member.kind) out.kind = member.kind;
  if (typeof member.online === "boolean") out.online = member.online;
  if (member.billing) out.billing = member.billing;
  if (!tight && member.subscriptionPlanId) out.subscriptionPlanId = member.subscriptionPlanId;
  if (member.priceIndex !== undefined && member.priceIndex !== null && Number.isFinite(Number(member.priceIndex))) {
    out.priceIndex = Number(member.priceIndex);
  }
  if (member.quotaAbundance !== undefined && member.quotaAbundance !== null && Number.isFinite(Number(member.quotaAbundance))) {
    out.quotaAbundance = Number(member.quotaAbundance);
  }
  if (member.quotaStatus && member.quotaStatus !== "normal") {
    out.quotaStatus = member.quotaStatus;
  }
  const caps = member.modelKnowledge?.capabilities || member.capabilities;
  if (caps && typeof caps === "object" && !Array.isArray(caps) && Object.keys(caps).length) {
    out.capabilities = caps;
  }
  const tp = member.modelKnowledge?.thinkingProfiles || member.thinkingProfiles;
  if (tp && typeof tp === "object" && !Array.isArray(tp) && Object.keys(tp).length) {
    if (tight) {
      const order = ["none", "low", "medium", "high"];
      const levels = order.filter((l) => Object.hasOwn(tp, l));
      out.maxThinking = levels.at(-1) || Object.keys(tp).at(-1);
    } else {
      out.thinkingProfiles = tp;
    }
  }
  const aff = member.affinity;
  if (aff && typeof aff === "object" && !Array.isArray(aff)) {
    if (tight) {
      if (Number.isFinite(Number(aff.firstPassRate))) out.firstPassRate = Number(aff.firstPassRate);
      if (Number.isFinite(Number(aff.sampleCount))) out.sampleCount = Number(aff.sampleCount);
    } else {
      out.affinity = {
        firstPassRate: Number.isFinite(Number(aff.firstPassRate)) ? Number(aff.firstPassRate) : 0,
        sampleCount: Number.isFinite(Number(aff.sampleCount)) ? Number(aff.sampleCount) : 0,
        sampleEnough: Boolean(aff.sampleEnough),
        ...(Number.isFinite(Number(aff.score)) ? { score: Number(aff.score) } : {}),
      };
    }
  } else if (member.firstPassRate !== undefined && Number.isFinite(Number(member.firstPassRate))) {
    out.firstPassRate = Number(member.firstPassRate);
  }
  return out;
}

export function prioritizeMembers(members = []) {
  return members
    .map((m, index) => ({
      m,
      index,
      score:
        (m?.online ? 4 : 0) +
        (m?.modelKnowledge || m?.capabilities ? 2 : 0) +
        (m?.billing || Number.isFinite(Number(m?.priceIndex)) ? 2 : 0) +
        ((m?.affinity?.sampleCount || 0) > 0 ? 1 : 0) +
        (m?.quotaStatus === "exhausted" ? -3 : m?.quotaStatus === "ample" ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.m);
}

export function buildProtectedCompactContext(context = {}, { tier = "protected_compact", maxMembers = Infinity } = {}) {
  const tight = tier === "tight_protected" || tier === "tight_capped";
  const rawMembers = Array.isArray(context.availableMembers) ? context.availableMembers : [];
  const selectedMembers = Number.isFinite(maxMembers) && rawMembers.length > maxMembers
    ? prioritizeMembers(rawMembers).slice(0, maxMembers)
    : rawMembers;
  const availableMembers = selectedMembers.map((m) => compactProtectedMember(m, tight)).filter(Boolean);
  const W_user = context.W_user || context.behaviorProfile?.W_user;
  const technicalDepth = context.technicalDepth ?? context.behaviorProfile?.technicalDepth;
  const snapshot = {
    delegationMode: context.delegationMode,
    workMode: context.workMode,
    ...(W_user ? { W_user } : {}),
    ...(technicalDepth !== undefined ? { technicalDepth } : {}),
    ...(context.audienceMode ? { audienceMode: context.audienceMode } : {}),
    project: typeof context.project === "string" ? context.project : context.project?.name,
    selectedTaskId: context.selectedTaskId,
    availableMembers,
  };
  if (!tight) {
    if (context.tokenLedger !== undefined) snapshot.tokenLedger = context.tokenLedger;
    const branchLimit = tier === "trim_noise" ? 3 : 1;
    snapshot.activeTaskTreeBranch = context.activeTaskTreeBranch?.slice(0, branchLimit);
  }
  return snapshot;
}

function shortenHeadTail(str, maxChars, marker = "\n[已压缩]\n") {
  const cleaned = scrubSecrets(String(str ?? ""));
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  const budget = Math.max(16, maxChars);
  const head = Math.ceil(budget * 0.6);
  const tail = Math.max(0, budget - head);
  return chars.slice(0, head).join("") + marker + (tail ? chars.slice(chars.length - tail).join("") : "");
}

/**
 * 确定性 JSON 安全结构化压缩器（level 1 / 2 / 3）。
 * 绝不按字节切片破坏 JSON 结构，保留保护键并脱敏敏感凭据。
 */
export function compressStructuredPayload(value, { level = 1, maxDepth = 6 } = {}) {
  const cfg = level >= 3
    ? { maxStr: 120, maxArr: 3, dropLow: true, maxKeys: 16 }
    : level === 2
      ? { maxStr: 240, maxArr: 6, dropLow: true, maxKeys: 28 }
      : { maxStr: 600, maxArr: 12, dropLow: false, maxKeys: 48 };
  const droppedFields = [];
  let truncatedArrays = 0;

  function walk(node, depth) {
    if (node === null || node === undefined) return node;
    if (typeof node === "string") {
      return shortenHeadTail(node, cfg.maxStr);
    }
    if (typeof node === "number" || typeof node === "boolean") return node;
    if (depth >= maxDepth) {
      if (Array.isArray(node)) return `[${node.length} items]`;
      return "[compressed]";
    }
    if (Array.isArray(node)) {
      if (node.length > cfg.maxArr) truncatedArrays += 1;
      return node.slice(0, cfg.maxArr).map((item) => walk(item, depth + 1));
    }
    if (typeof node === "object") {
      const entries = Object.entries(node);
      // 保护键优先保留，低优先级键靠后
      entries.sort(([ka], [kb]) => {
        const pa = STRICT_PROTECTED_JSON_KEYS.has(ka) ? 2 : (LOW_PRIORITY_JSON_KEYS.has(ka) ? 0 : 1);
        const pb = STRICT_PROTECTED_JSON_KEYS.has(kb) ? 2 : (LOW_PRIORITY_JSON_KEYS.has(kb) ? 0 : 1);
        return pb - pa;
      });
      const out = {};
      let kept = 0;
      for (const [k, v] of entries) {
        if (v === undefined) continue;
        if (!STRICT_PROTECTED_JSON_KEYS.has(k)) {
          if (cfg.dropLow && LOW_PRIORITY_JSON_KEYS.has(k)) {
            droppedFields.push(k);
            continue;
          }
          if (kept >= cfg.maxKeys) {
            droppedFields.push(k);
            continue;
          }
        }
        out[k] = walk(v, depth + 1);
        kept += 1;
      }
      return out;
    }
    return node;
  }

  return {
    payload: walk(value, 0),
    droppedFields: [...new Set(droppedFields)],
    truncatedArrays,
  };
}

function compressStructuredMessageList(messages, level) {
  const droppedFields = [];
  let truncatedArrays = 0;
  const maxPlainChars = level >= 3 ? 400 : level === 2 ? 900 : 1800;
  const next = messages.map((msg) => {
    if (!msg || typeof msg !== "object" || typeof msg.content !== "string") return msg;
    const trimmed = msg.content.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        const res = compressStructuredPayload(parsed, { level });
        droppedFields.push(...res.droppedFields);
        truncatedArrays += res.truncatedArrays;
        return { ...msg, content: JSON.stringify(res.payload) };
      } catch {
        // 非纯 JSON 文本回退首尾压缩
      }
    }
    return { ...msg, content: shortenHeadTail(msg.content, maxPlainChars) };
  });
  return {
    messages: next,
    droppedFields: [...new Set(droppedFields)],
    truncatedArrays,
  };
}

function makeBudgetReport({
  spec,
  inputTokens,
  stage,
  clipped,
  requestClipped = false,
  droppedFields = [],
  truncatedArrays = 0,
  keptMembers = null,
  totalMembers = null,
}) {
  const outputBudget = computeOutputBudget(inputTokens, {
    contextLimit: spec.contextLimit,
    requestedMaxTokens: spec.requestedMaxTokens,
  });
  return {
    contextLimit: spec.contextLimit,
    inputBudget: spec.inputBudget,
    inputTokens,
    outputBudget,
    totalPlannedTokens: inputTokens + outputBudget,
    remainingContextTokens: Math.max(0, spec.contextLimit - inputTokens - outputBudget),
    stage,
    compressed: Boolean(clipped),
    requestClipped: Boolean(requestClipped),
    droppedFields,
    truncatedArrays,
    ...(keptMembers !== null ? { keptMembers, totalMembers } : {}),
  };
}

/**
 * 4K 严格上下文压缩入口：保证返回 token 数 <= effectiveInputBudget，
 * 且 inputTokens + outputBudget <= 4096。
 */
export async function compressFor4KBudget(options = {}, encode) {
  const {
    systemPrompt = "",
    localInput,
    messages = [],
    structuredInput = false,
    allowStructuredCompression = false,
    inputBudget = DEFAULT_INPUT_BUDGET_TOKENS,
    contextLimit = CONTEXT_LIMIT_TOKENS,
    requestedMaxTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    maxTokens,
    minOutputTokens = MIN_OUTPUT_RESERVE_TOKENS,
  } = options;

  const spec = resolveTokenBudget({
    contextLimit,
    inputBudget,
    requestedMaxTokens: maxTokens ?? requestedMaxTokens,
    minOutputTokens,
  });

  if (structuredInput) {
    const baseMsgs = [{ role: "system", content: systemPrompt }, ...messages];
    const tokens = await encode(baseMsgs);
    if (tokens.length <= spec.inputBudget) {
      return {
        tokens,
        clipped: false,
        requestClipped: false,
        budget: makeBudgetReport({
          spec,
          inputTokens: tokens.length,
          stage: "structured_full",
          clipped: false,
        }),
      };
    }
    if (allowStructuredCompression) {
      for (const level of [1, 2, 3]) {
        const comp = compressStructuredMessageList(messages, level);
        const compressedTokens = await encode([{ role: "system", content: systemPrompt }, ...comp.messages]);
        if (compressedTokens.length <= spec.inputBudget) {
          return {
            tokens: compressedTokens,
            clipped: true,
            requestClipped: false,
            budget: makeBudgetReport({
              spec,
              inputTokens: compressedTokens.length,
              stage: `structured_level_${level}`,
              clipped: true,
              droppedFields: comp.droppedFields,
              truncatedArrays: comp.truncatedArrays,
            }),
          };
        }
      }
    }
    throw budgetFailure(`技能输入超过 ${spec.inputBudget} token，请缩小证据范围`);
  }

  const { request, context, memory } = localInput ?? {
    request: messages.at(-1)?.content ?? "",
    context: {},
    memory: "",
  };
  const totalMembers = Array.isArray(context?.availableMembers) ? context.availableMembers.length : 0;
  const system = systemPrompt + "\n不要逐字复述输入或重复句子。只使用已列出的成员。无需派工时用 directAnswer 回答，suggestedMember 为空，steps 为空。仅支持 ui.focus_panel，非导航请求 uiActions 为空。";
  const render = async (snapshot, notes, text) => {
    const data = scrubSecrets(JSON.stringify(snapshot));
    const content = "<data_context>\n" + SAFE_TEXT(data + (notes ? "\n" + notes : "")) +
      "\n</data_context>\n用户请求：" + SAFE_TEXT(text);
    return encode([{ role: "system", content: system }, { role: "user", content }]);
  };

  const chars = Array.from(String(request ?? ""));
  const shortened = (n) => chars.slice(0, Math.ceil(n / 2)).join("") +
    "\n[中间内容已裁剪]\n" + chars.slice(chars.length - Math.floor(n / 2)).join("");
  const initial = chars.length > 12000 ? shortened(12000) : String(request ?? "");

  const full = JSON.stringify(context ?? {}).length < 32000;
  if (full) {
    const tokens = await render(context, memory, initial);
    if (tokens.length <= spec.inputBudget) {
      const preClipped = initial !== request;
      return {
        tokens,
        clipped: preClipped,
        requestClipped: preClipped,
        budget: makeBudgetReport({
          spec,
          inputTokens: tokens.length,
          stage: preClipped ? "request_prefilter" : "full",
          clipped: preClipped,
          requestClipped: preClipped,
          keptMembers: totalMembers,
          totalMembers,
        }),
      };
    }
  }

  const tierEntries = [
    { stage: "trim_noise", snapshot: buildProtectedCompactContext(context, { tier: "trim_noise" }), dropped: ["liveUiContext", "recentSession", "memory"] },
    { stage: "protected_compact", snapshot: buildProtectedCompactContext(context, { tier: "protected_compact" }), dropped: ["liveUiContext", "recentSession", "memory", "activeTaskTreeBranch.tail"] },
    { stage: "tight_protected", snapshot: buildProtectedCompactContext(context, { tier: "tight_protected" }), dropped: ["liveUiContext", "recentSession", "memory", "activeTaskTreeBranch", "tokenLedger", "thinkingProfiles.detail"] },
  ];
  for (const entry of tierEntries) {
    const reduced = await render(entry.snapshot, "", initial);
    if (reduced.length <= spec.inputBudget) {
      return {
        tokens: reduced,
        clipped: true,
        requestClipped: initial !== request,
        budget: makeBudgetReport({
          spec,
          inputTokens: reduced.length,
          stage: entry.stage,
          clipped: true,
          requestClipped: initial !== request,
          droppedFields: entry.dropped,
          keptMembers: entry.snapshot.availableMembers.length,
          totalMembers,
        }),
      };
    }
  }

  const cappedEntries = [];
  for (let cap = Math.floor(totalMembers / 2); cap >= 1; cap = Math.floor(cap / 2)) {
    const snapshot = buildProtectedCompactContext(context, { tier: "tight_capped", maxMembers: cap });
    const entry = {
      stage: "tight_capped",
      snapshot,
      dropped: ["liveUiContext", "recentSession", "memory", "activeTaskTreeBranch", "tokenLedger", `availableMembers>${cap}`],
    };
    cappedEntries.push(entry);
    const reduced = await render(snapshot, "", initial);
    if (reduced.length <= spec.inputBudget) {
      return {
        tokens: reduced,
        clipped: true,
        requestClipped: initial !== request,
        budget: makeBudgetReport({
          spec,
          inputTokens: reduced.length,
          stage: entry.stage,
          clipped: true,
          requestClipped: initial !== request,
          droppedFields: entry.dropped,
          keptMembers: snapshot.availableMembers.length,
          totalMembers,
        }),
      };
    }
  }

  const fallbackEntries = [tierEntries[1], tierEntries[2], ...cappedEntries];
  const probeText = chars.length > 32 ? shortened(32) : String(request ?? "");
  let baseEntry = null;
  for (const entry of fallbackEntries) {
    const probe = await render(entry.snapshot, "", probeText);
    if (probe.length <= spec.inputBudget) {
      baseEntry = entry;
      break;
    }
  }
  if (!baseEntry) baseEntry = fallbackEntries.at(-1);

  let low = 0;
  let high = Math.min(chars.length, 12000);
  let best = null;
  while (low <= high) {
    const n = Math.floor((low + high) / 2);
    const tokens = await render(baseEntry.snapshot, "", shortened(n));
    if (tokens.length <= spec.inputBudget) {
      best = tokens;
      low = n + 1;
    } else {
      high = n - 1;
    }
  }
  if (!best || low <= 1) throw budgetFailure("本地秘书必要上下文超出输入预算");
  return {
    tokens: best,
    clipped: true,
    requestClipped: true,
    budget: makeBudgetReport({
      spec,
      inputTokens: best.length,
      stage: "request_bisect",
      clipped: true,
      requestClipped: true,
      droppedFields: [...baseEntry.dropped, "request.middle"],
      keptMembers: baseEntry.snapshot.availableMembers.length,
      totalMembers,
    }),
  };
}
