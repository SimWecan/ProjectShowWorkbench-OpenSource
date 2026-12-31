/** T2 · 个人相对性价比：同一认知卡在不同 W_user 下得到不同排序。 */
import { normalizeTaskDifficulty } from "../orchestrator/project-tree.mjs";
import { resolveEffectiveQuotaFeedback, QUOTA_ABUNDANCE_BY_STATUS } from "./model-knowledge.mjs";
import { scrubSecrets } from "../core/protocol.mjs";
import {
  THINKING_LEVELS,
  UTILITY_DIMENSIONS,
  createBehaviorProfile,
  normalizeUtilityWeights,
} from "./behavior-model.mjs";

export const TASK_TYPES = Object.freeze([
  "planning", "coding", "refactor", "debugging", "review", "research", "ui_design", "writing",
]);

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}
function rounded(value) {
  return Number(value.toFixed(4));
}
function reject(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}
function memberId(member) {
  const value = String(member?.memberId || member?.id || "").trim();
  if (!value || value.length > 96) reject("成员缺少有效 memberId");
  return value;
}
const bounded = (n, max, fallback) => Number.isFinite(n) ? clamp(n, 0, max, fallback) : fallback;

// Manual feedback overrides subscription data until its recovery time. Recovery
// is not a subscription reset and must never be treated as an expiry boost.
export function memberPolicy(member, now = Date.now()) {
  const quota = resolveEffectiveQuotaFeedback(member.quotaFeedback || { status: member.quotaStatus }, now);
  const status = member.availability || member.status;
  const channel = member.kind || member.channel || "api";
  const ratio = member.remainingQuotaRatio ?? member.quota;
  const recoveredBase = quota.recovered && member.quotaFeedback &&
    Object.hasOwn(member.quotaFeedback, "baseQuotaAbundance")
    ? member.quotaFeedback.baseQuotaAbundance : undefined;
  const base = member.quotaRemainPct ?? recoveredBase ?? member.quotaAbundance ??
    member.modelKnowledge?.quotaAbundance ?? (Number.isFinite(ratio) ? ratio * 100 : undefined);
  const balance = bounded(base, 100, member.billing === "subscription_capped" ? 50 : 100);
  const remaining = !quota.active ? balance : quota.status === "ample"
    ? (balance === 0 ? 0 : Math.max(balance, QUOTA_ABUNDANCE_BY_STATUS.ample))
    : Math.min(balance, quota.quotaAbundance);
  const days = member.daysToExpiry ?? member.daysToReset;
  const disabled = member.enabled === false || member.hiddenCard || member.online === false ||
    ["removed", "disabled", "offline", "failed", "error"].includes(status) ||
    ["offline", "failed", "error"].includes(member.handshake?.status) || !["api", "cli", "gui"].includes(channel);
  const limited = !remaining || member.rateLimited || status === "rate_limited" || member.handshake?.status === "rate_limited";
  const availability = disabled ? "disabled" : limited ? "rate_limited" :
    status === "newly_added" ? "newly_added" : "active";
  const scarce = remaining <= 25;
  const expiring = Number.isFinite(days) && days >= 0 && days <= 7 && remaining >= 40;
  const capacity = Math.floor(bounded(member.maxConcurrentTasks, 10, 10));
  const maxConcurrentTasks = disabled || limited || member.busy ? 0 : Math.min(capacity, scarce ? 1 : 10);
  const load = Math.floor(bounded(member.queueLoad, 1e6, 0));
  const eligible = maxConcurrentTasks > load;
  const policyTag = disabled || limited ? "zero_disabled" : scarce ? "scarcity_guard" :
    expiring ? "expiry_boost" : availability === "newly_added" ? "newly_onboarded" : "balanced_load";
  const factor = !eligible ? 0 : (scarce ? 0.45 : expiring ? 1.5 : availability === "newly_added" ? 1.2 : 1) / (1 + load);
  return { channel, availability, eligible, policyTag, maxConcurrentTasks, load, factor, remaining, quota };
}

function channel(member) {
  const value = String(member.channel || member.kind || "api").toLowerCase();
  return ["gui", "cli", "api"].includes(value) ? value : "api";
}
function card(member) {
  return member.modelKnowledge && typeof member.modelKnowledge === "object" ? member.modelKnowledge : null;
}
function capability(member, taskType) {
  const capabilities = card(member)?.capabilities || member.capabilities || {};
  const aliases = taskType === "ui_design" ? ["ui_design", "ui"] : [taskType];
  for (const key of aliases) {
    const value = member[key] ?? capabilities[key];
    if (Number.isFinite(Number(value))) return clamp(value, 0, 10, 5);
  }
  return 5;
}
function maxThinking(member) {
  const explicit = member.thinking || member.thinkingLevel;
  if (THINKING_LEVELS.includes(explicit)) return explicit;
  return member.supportsHighThinking === false ? "medium" : "high";
}
function desiredThinking(complexity) {
  if (complexity === null) return "none";
  if (complexity <= 0.2) return "none";
  if (complexity <= 0.45) return "low";
  if (complexity <= 0.75) return "medium";
  return "high";
}
function habitValue(member, profile) {
  const id = memberId(member);
  const raw = profile.invocationIntensity?.[id] ?? 0;
  if (raw && typeof raw === "object") return clamp(raw.intensity ?? raw.value, 0, 1, 0);
  return clamp(raw, 0, 1, 0);
}

export function audienceForTechnicalDepth(technicalDepth = 0.5) {
  const depth = clamp(technicalDepth, 0, 1, 0.5);
  return depth < 0.34 ? "vibe" : depth >= 0.67 ? "pro_dev" : "hybrid";
}

export function scoreRelativeValue(candidate, {
  taskType = "coding",
  complexity = null,
  W_user,
  profile,
} = {}) {
  if (!TASK_TYPES.includes(taskType)) reject("未知 taskType");
  complexity = normalizeTaskDifficulty(complexity);
  const behavior = createBehaviorProfile({ ...(profile || {}), ...(W_user ? { W_user } : {}) });
  const weights = normalizeUtilityWeights(W_user || behavior.W_user);
  const level = THINKING_LEVELS.includes(candidate.thinkingLevel) ? candidate.thinkingLevel : desiredThinking(complexity);
  const thinkingProfiles = card(candidate)?.thinkingProfiles || candidate.thinkingProfiles || {};
  const thinking = thinkingProfiles[level] || {};
  const baseQuality = capability(candidate, taskType);
  const levelIndex = THINKING_LEVELS.indexOf(level);
  const inferredQuality = complexity === null ? baseQuality : Math.min(10, baseQuality + levelIndex * 0.35);
  const quality = clamp(thinking.quality ?? inferredQuality, 0, 10, inferredQuality) / 10;
  const speed = clamp(thinking.speed ?? candidate.speed ?? 7, 0, 10, 7) / 10;
  const priceIndex = clamp(thinking.priceIndex ?? candidate.priceIndex, 0, 10, 0);
  const defaultQuota = candidate.billing === "subscription_capped" ? 50 : 100;
  const quota = clamp(candidate.quotaAbundance, 0, 100, defaultQuota) / 100;
  const components = {
    quality: rounded(quality),
    cost: rounded(1 - priceIndex / 10),
    quota: rounded(quota),
    speed: rounded(speed),
    habit: rounded(habitValue(candidate, behavior)),
  };
  const weighted = UTILITY_DIMENSIONS.reduce((sum, key) => sum + weights[key] * components[key], 0);
  // Extra thinking is not inherently valuable on a simple task. This bounded
  // penalty prevents a high-quality profile from wasting scarce quota.
  const excess = Math.max(0, THINKING_LEVELS.indexOf(level) - THINKING_LEVELS.indexOf(desiredThinking(complexity)));
  const penalty = complexity === null ? 0 : excess * (0.025 + (1 - complexity) * 0.04) * (0.5 + weights.cost + weights.quota);
  const score = rounded(Math.max(0, Math.min(100, (weighted - penalty) * 100)));
  return {
    memberId: memberId(candidate),
    channel: channel(candidate),
    thinkingLevel: level,
    score,
    components,
    weights,
  };
}

function levelsFor(member, complexity) {
  const profiles = card(member)?.thinkingProfiles || member.thinkingProfiles;
  const maximum = THINKING_LEVELS.indexOf(maxThinking(member));
  let levels = profiles && typeof profiles === "object"
    ? THINKING_LEVELS.filter(level => Object.hasOwn(profiles, level))
    : THINKING_LEVELS.slice(0, maximum + 1);
  levels = levels.filter(level => THINKING_LEVELS.indexOf(level) <= maximum);
  if (!levels.length) levels = [THINKING_LEVELS[Math.min(maximum, THINKING_LEVELS.indexOf(desiredThinking(complexity)))]];
  return levels;
}

function evaluate(members, context) {
  const all = [];
  for (const member of members) {
    if (!member || typeof member !== "object" || Array.isArray(member)) reject("members 包含无效成员");
    memberId(member);
    for (const thinkingLevel of levelsFor(member, context.complexity)) {
      all.push(scoreRelativeValue({ ...member, thinkingLevel }, context));
    }
  }
  return all.sort((a, b) => b.score - a.score ||
    a.memberId.localeCompare(b.memberId) || a.channel.localeCompare(b.channel) ||
    THINKING_LEVELS.indexOf(a.thinkingLevel) - THINKING_LEVELS.indexOf(b.thinkingLevel));
}

export function bestRelativeOption(member, context) {
  return evaluate([member], context)[0];
}

function eligibleMembers(members, now) {
  if (!Array.isArray(members) || !members.length) reject("至少需要一个候选成员");
  return members.flatMap(member => {
    if (!member || typeof member !== "object" || Array.isArray(member)) reject("members 包含无效成员");
    // An already decorated card is a point-in-time snapshot. Only an explicit
    // evaluation clock may advance it beyond its recorded remaining time.
    const snapshot = now === undefined && member.quotaFeedback?.effectiveQuotaAbundance != null
      ? { ...member, quotaFeedback: null } : member;
    const policy = memberPolicy(snapshot, now);
    return policy.eligible ? [{ ...member, quotaAbundance: policy.remaining }] : [];
  });
}

export function rankRelativeValue({
  members,
  taskType = "coding",
  complexity = null,
  technicalDepth,
  W_user,
  profile,
  now,
} = {}) {
  members = eligibleMembers(members, now);
  if (!TASK_TYPES.includes(taskType)) reject("未知 taskType");
  const context = {
    taskType,
    complexity: normalizeTaskDifficulty(complexity),
    W_user,
    profile: createBehaviorProfile({
      ...(profile || {}),
      ...(technicalDepth !== undefined ? { technicalDepth } : {}),
    }),
  };
  const evaluated = evaluate(members, context);
  // Rank each member by its best thinking level. The alternative therefore
  // remains a genuinely different member whenever another member exists.
  const bestByMember = new Map();
  for (const option of evaluated) {
    const key = `${option.memberId}\0${option.channel}`;
    if (!bestByMember.has(key)) bestByMember.set(key, option);
  }
  return [...bestByMember.values()].sort((a, b) => b.score - a.score ||
    a.memberId.localeCompare(b.memberId) || a.channel.localeCompare(b.channel));
}

function cleanInstruction(task) {
  const text = scrubSecrets(String(task || "处理当前任务")).replace(/\s+/g, " ").trim();
  return `请完成：${text}`.slice(0, 280);
}
function dispatchOption(option, task, alternative = false) {
  return {
    memberId: option.memberId,
    channel: option.channel,
    thinkingLevel: option.thinkingLevel,
    relativeValueReason: `${alternative ? "差异化备选" : "主推"}：质量 ${Math.round(option.components.quality * 10)} / 10，费用 ${Math.round((1 - option.components.cost) * 10)} / 10，额度 ${Math.round(option.components.quota * 100)} / 100；个人相对性价比 ${option.score.toFixed(1)} / 100。`.slice(0, 160),
    refinedInstruction: cleanInstruction(task),
  };
}

export function buildDispatchComparison({
  task = "处理当前任务",
  members,
  taskType = "coding",
  complexity = null,
  technicalDepth,
  W_user,
  profile,
  now,
} = {}) {
  const behavior = createBehaviorProfile({
    ...(profile || {}),
    ...(technicalDepth !== undefined ? { technicalDepth } : {}),
  });
  const ranked = rankRelativeValue({ members, taskType, complexity, technicalDepth, W_user, profile: behavior, now });
  const primary = ranked[0];
  if (!primary) reject("没有可用成员");
  let alternative = ranked[1];
  if (!alternative) {
    const evaluated = evaluate(eligibleMembers(members, now), { taskType, complexity: normalizeTaskDifficulty(complexity), W_user, profile: behavior });
    alternative = evaluated.find(option => option.memberId !== primary.memberId ||
      option.channel !== primary.channel || option.thinkingLevel !== primary.thinkingLevel);
  }
  if (!alternative) reject("无法形成差异化备选，请提供另一种思考档位或候选成员");
  return {
    schemaVersion: "v2.dispatch_compare",
    taskType,
    estimatedComplexity: normalizeTaskDifficulty(complexity),
    audienceMode: audienceForTechnicalDepth(behavior.technicalDepth),
    primary: dispatchOption(primary, task),
    alternative: dispatchOption(alternative, task, true),
    needsUserConfirmation: true,
    safetyNotes: ["仅生成方案，确认后才会派工。"],
  };
}

export const compareRelativeValue = buildDispatchComparison;

export function createRelativeValueEngine(defaults = {}) {
  return {
    score: (candidate, context = {}) => scoreRelativeValue(candidate, { ...defaults, ...context }),
    rank: (options = {}) => rankRelativeValue({ ...defaults, ...options }),
    compare: (options = {}) => buildDispatchComparison({ ...defaults, ...options }),
  };
}
