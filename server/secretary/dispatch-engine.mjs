// T37. Pure previews from a single snapshot. No provider, storage or dispatch calls.
import { scrubSecrets } from "../core/protocol.mjs";
import { taskScoring } from "../orchestrator/project-tree.mjs";
import { audienceForTechnicalDepth, bestRelativeOption, memberPolicy } from "./relative-value.mjs";

const events = new Set(["member_removed", "member_added", "quota_expiring", "quota_scarce",
  "composite_rebalance", "unmerged_branch_backlog"]);
const compareId = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const bounded = (n, max, fallback) => Number.isFinite(n) ? Math.max(0, Math.min(max, n)) : fallback;
const round = n => Math.round(n * 10000) / 10000;
const audience = input => ["vibe", "hybrid", "pro_dev"].includes(input.audienceMode)
  ? input.audienceMode : audienceForTechnicalDepth(input.technicalDepth ?? input.profile?.technicalDepth);
const validId = id => typeof id === "string" && id.trim() && id.length <= 64 && scrubSecrets(id) === id;
function invalid(message) { throw Object.assign(new Error(message), { statusCode: 400 }); }

export function scoreDispatchMember(member, context, policy = memberPolicy(member, context.now)) {
  const { taskDifficulty, taskDirection, profile, W_user } = context;
  const taskType = taskDirection || context.taskType || "coding";
  const card = member.modelKnowledge || {};
  const priceIndex = bounded(member.priceIndex ?? card.priceIndex, 10,
    10 * bounded(member.costIndex, 1, 1 - bounded(member.cost, 1, 0.5)));
  const candidate = { ...member, channel: policy.channel, priceIndex, quotaAbundance: policy.remaining };
  // GUI/CLI deliveries cannot override the model's thinking level.
  if (policy.channel !== "api") Object.assign(candidate, { thinking: "none", thinkingLevel: "none" });
  const best = bestRelativeOption(candidate, { taskType, complexity: taskDifficulty, profile, W_user });
  const utility = best.score / 100;
  const affinity = bounded(member.affinityScore, 100, null);
  const weight = bounded(member.weight, 1, null);
  let fit = null;
  let unit = utility;
  if (taskDifficulty !== null) {
    const caps = card.capabilities || member.capabilities || {};
    const capability = bounded(caps[taskType] ?? member[taskType] ?? (taskType === "ui_design" ? member.ui : null),
      10, 5) / 10;
    const power = 0.35 + 0.60 * taskDifficulty;
    const economy = 0.65 * (1 - priceIndex / 10) + 0.35 * policy.remaining / 100;
    fit = power * capability + (1 - power) * economy;
    unit = 0.85 * fit + 0.15 * utility;
  } else if (weight !== null) {
    unit = 0.7 * weight + 0.3 * utility;
  }
  if (affinity !== null) unit = 0.65 * affinity / 100 + 0.35 * unit;
  const rawAdjustment = ({ ample: 6, tight: -15, exhausted: -55 })[policy.quota.status] ??
    (policy.policyTag === "expiry_boost" ? 6 : 0);
  const adjustment = rawAdjustment > 0 && (!policy.eligible || policy.remaining <= 0) ? 0 : rawAdjustment;
  const score = bounded(100 * unit + adjustment, 100, 0);
  return { ...best, score: round(score), adjustment, fit, policy };
}

function pool(input) {
  const removed = new Set(input.removedMembers || []);
  const added = new Set(input.addedMembers || []);
  const now = input.now ?? Date.now();
  const entries = new Map();
  for (const m of input.members || []) {
    const id = m.memberId || m.id;
    if (!validId(id) || entries.has(id)) invalid("成员编号无效或重复");
    const member = { ...m, memberId: id };
    if (removed.has(id)) member.enabled = false;
    if (added.has(id) && (member.availability || member.status || "active") === "active") member.availability = "newly_added";
    const policy = memberPolicy(member, now);
    entries.set(id, { member, policy });
  }
  for (const id of removed) {
    if (!validId(id)) invalid("移除成员编号无效");
    if (!entries.has(id)) {
      const member = { memberId: id, enabled: false };
      entries.set(id, { member, policy: memberPolicy(member, now) });
    }
  }
  return [...entries.values()].sort((a, b) => compareId(a.member.memberId, b.member.memberId));
}

function rank(entries, context) {
  return entries.filter(e => e.policy.eligible).map(({ member, policy }) =>
    scoreDispatchMember(member, context, policy)).sort((a, b) =>
    b.score - a.score || compareId(a.memberId, b.memberId));
}

export function buildNodeDispatchRecommendation(input) {
  const task = input.task || input;
  const taskId = task.id || task.taskId;
  if (!validId(taskId)) invalid("任务编号无效");
  const scoring = taskScoring(task);
  return formatNodeDispatch(task, scoring, rank(pool(input), { ...input, ...scoring }), input);
}

export function formatNodeDispatch(task, scoring, [first, second], input) {
  const taskId = task.id || task.taskId;
  if (!validId(taskId)) return null;
  if (!second) return null;
  const audienceMode = audience(input);
  const option = ({ memberId, channel, thinkingLevel, score, policy }) => ({
    memberId, channel, thinkingLevel,
    relativeValueReason: audienceMode === "vibe"
      ? (scoring.fallbackApplied ? "未标难度，按你的偏好与可用额度选择。" : "按任务要求、擅长方向和可用额度选择。")
      : (scoring.fallbackApplied ? "未标难度，按原权重" : `外部难度 ${scoring.taskDifficulty}`) +
        `，额度 ${Math.round(policy.remaining)}%，综合 ${score.toFixed(1)} 分`,
    refinedInstruction: scrubSecrets("请按任务约定完成 " + (task.title || taskId)).slice(0, 280),
  });
  return { schemaVersion: "v2.node_dispatch_recommend", taskId, ...scoring, audienceMode,
    recommended: option(first), alternative: option(second), needsUserConfirmation: true };
}

const reasons = {
  zero_disabled: "停用、限流或额度耗尽，不接新任务",
  scarcity_guard: "剩余额度有限，最多同时承担一项",
  expiry_boost: "七天内到期且剩余较多，优先使用",
  newly_onboarded: "新成员分担积压任务",
  balanced_load: "按现有权重和在途任务分摊",
};

export function buildPoolRebalance(input) {
  const triggerEvent = input.triggerEvent ?? input.event ?? "composite_rebalance";
  if (!events.has(triggerEvent)) invalid("未知重算事件");
  const entries = pool(input);
  const tasks = input.pendingTasks ?? input.tasks ?? [];
  if (entries.length > 8 || tasks.length > 12) invalid("每批最多 8 名成员和 12 项任务");
  const seen = new Set();
  const work = tasks.map(t => {
    const taskId = t.taskId || t.id;
    if (!validId(taskId) || seen.has(taskId)) invalid("任务编号无效或重复");
    seen.add(taskId);
    const committed = t.branchHasCommit === true || t.hasUnmergedBranch === true || t.evidence?.commitVerified;
    let mode = "defer_to_next_batch";
    if (["failed", "disconnected", "verify_failed", "merge_conflict"].includes(t.status)) mode = "verify_and_recover";
    else if (!t.status || t.status === "ready" || t.status === "pending_review") {
      mode = committed ? "rebase_and_merge" : t.status === "pending_review" ? "verify_and_recover" : "dispatch_new";
    }
    return { task: t, taskId, mode };
  }).sort((a, b) => Number(b.mode === "rebase_and_merge") - Number(a.mode === "rebase_and_merge") ||
    compareId(a.taskId, b.taskId));
  if (!work.length || !entries.some(e => e.policy.eligible)) return null;
  const protectedQuotas = [];
  const assigned = new Map();
  const weights = entries.map(({ member, policy }) => policy.factor * bounded(member.weight, 1, 1));
  if (!weights.some(Boolean)) entries.forEach(({ policy }, i) => { weights[i] = policy.factor; });
  const total = weights.reduce((n, w) => n + w, 0);
  let cumulative = 0;
  const weightOverrides = entries.map(({ member, policy }, i) => {
    const { availability, policyTag, maxConcurrentTasks } = policy;
    const memberId = member.memberId;
    const previous = round(cumulative / total);
    cumulative += weights[i];
    const effectiveWeight = round(round(cumulative / total) - previous);
    const reason = !policy.eligible && policyTag !== "zero_disabled" ? "忙碌或并发已满" : reasons[policyTag];
    if (policyTag === "scarcity_guard") protectedQuotas.push({ memberId, rule: reason, capTasks: maxConcurrentTasks });
    assigned.set(memberId, { count: policy.load, weight: effectiveWeight });
    return { memberId, availability, policyTag, effectiveWeight, maxConcurrentTasks, reason };
  });
  if (protectedQuotas.length > 6) invalid("每批最多保护 6 名额度紧张的成员");
  const reassignments = work.map(({ task, taskId, mode }) => {
    const context = { profile: input.profile, W_user: input.W_user, ...taskScoring(task) };
    const options = rank(entries, context).map(option => {
      const { count, weight } = assigned.get(option.memberId);
      return { ...option, free: count < option.policy.maxConcurrentTasks && weight > 0,
        priority: option.score * weight / (1 + count - option.policy.load) };
    }).sort((a, b) => Number(b.free) - Number(a.free) || b.priority - a.priority || compareId(a.memberId, b.memberId));
    const pick = options[0];
    const actionMode = pick.free ? mode : "defer_to_next_batch";
    const previous = task.previousMemberId ?? task.assigneeRef?.id ?? task.assignee;
    if (actionMode !== "defer_to_next_batch") assigned.get(pick.memberId).count++;
    const reason = { rebase_and_merge: "优先核对已有提交，合入另需确认", verify_and_recover: "先核验原工作区",
      defer_to_next_batch: "保留原任务状态，暂不派工", dispatch_new: "按可用额度、负载与任务匹配度推荐" }[actionMode];
    return { taskId, actionMode, previousMemberId: validId(previous) ? previous : null,
      newMemberId: pick.memberId, thinkingLevel: pick.thinkingLevel, reason };
  });
  return { schemaVersion: "v2.pool_rebalance", triggerEvent, audienceMode: audience(input),
    deltaSummary: `按当前成员和额度重算 ${work.length} 项任务，确认前保留原分配。`,
    weightOverrides, protectedQuotas, reassignments, needsUserConfirmation: true };
}
