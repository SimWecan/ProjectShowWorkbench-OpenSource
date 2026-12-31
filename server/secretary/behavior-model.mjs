/**
 * T2 · 用户行为画像：冷启动先验 + 有界 EMA 校准。
 * 仅保存聚合数值，不保存指令原文、路径或凭证。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { scrubSecrets } from "../core/protocol.mjs";

export const UTILITY_DIMENSIONS = Object.freeze(["quality", "cost", "quota", "speed", "habit"]);
export const THINKING_LEVELS = Object.freeze(["none", "low", "medium", "high"]);
export const DEFAULT_EMA_ALPHA = 0.2;
export const COLD_START_WEIGHTS = Object.freeze({
  quality: 0.35,
  cost: 0.2,
  quota: 0.15,
  speed: 0.2,
  habit: 0.1,
});

function clamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

function rounded(value) {
  return Number(value.toFixed(6));
}

function invalid(message) {
  throw Object.assign(new Error(message), { statusCode: 400 });
}

function cleanMemberId(value) {
  const id = scrubSecrets(String(value || "").replace(/^@/, "").trim()).slice(0, 96);
  return id && !["__proto__", "prototype", "constructor"].includes(id) ? id : "";
}

export function normalizeUtilityWeights(value, fallback = COLD_START_WEIGHTS) {
  const hasValue = Boolean(value && typeof value === "object" && !Array.isArray(value));
  const source = hasValue ? value : fallback;
  const weights = Object.fromEntries(UTILITY_DIMENSIONS.map(key => [
    key,
    Math.max(0, clamp(source[key], 0, 1, hasValue ? 0 : (fallback[key] ?? 0))),
  ]));
  const total = UTILITY_DIMENSIONS.reduce((sum, key) => sum + weights[key], 0);
  if (total <= 0) return { ...COLD_START_WEIGHTS };
  return Object.fromEntries(UTILITY_DIMENSIONS.map(key => [key, rounded(weights[key] / total)]));
}

function normalizeHistogram(value) {
  return Object.fromEntries(THINKING_LEVELS.map(level => [
    level,
    Math.floor(clamp(value?.[level], 0, 1_000_000, 0)),
  ]));
}

function normalizeIntensity(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [rawId, rawValue] of Object.entries(value).slice(0, 256)) {
    const id = cleanMemberId(rawId);
    if (id) result[id] = rounded(clamp(rawValue, 0, 1, 0));
  }
  return result;
}

export function createBehaviorProfile(overrides = {}, { now = Date.now() } = {}) {
  const sampleCount = Math.floor(clamp(overrides.sampleCount, 0, 1_000_000, 0));
  const timestamp = new Date(now).toISOString();
  return {
    version: 1,
    W_user: normalizeUtilityWeights(overrides.W_user),
    invocationIntensity: normalizeIntensity(overrides.invocationIntensity),
    thinkingHistogram: normalizeHistogram(overrides.thinkingHistogram),
    technicalDepth: rounded(clamp(overrides.technicalDepth, 0, 1, 0.5)),
    sampleCount,
    coldStart: sampleCount === 0,
    createdAt: typeof overrides.createdAt === "string" ? overrides.createdAt : timestamp,
    updatedAt: timestamp,
  };
}

export const createColdStartProfile = createBehaviorProfile;

function observedWeights(observation) {
  const value = observation.W_user ?? observation.utilityWeights ?? observation.targetWeights;
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("W_user 必须是对象");
  for (const key of UTILITY_DIMENSIONS) {
    if (!Number.isFinite(Number(value[key])) || Number(value[key]) < 0 || Number(value[key]) > 1) {
      invalid(`W_user.${key} 必须在 0–1 之间`);
    }
  }
  return normalizeUtilityWeights(value);
}

/** Pure EMA update. No single feedback event can replace the whole profile. */
export function updateBehaviorProfile(profile, observation = {}, {
  alpha = DEFAULT_EMA_ALPHA,
  now = Date.now(),
} = {}) {
  alpha = Number(alpha);
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1) invalid("EMA alpha 必须在 (0, 1] 之间");
  const current = createBehaviorProfile(profile, { now });
  const targetWeights = observedWeights(observation);
  const outcome = ["accepted", "edited", "cancelled", "overridden"].includes(observation.outcome)
    ? observation.outcome
    : "accepted";
  const selectedId = cleanMemberId(observation.finalMember || observation.memberId || observation.suggestedMember);
  const invoked = outcome !== "cancelled" && Boolean(selectedId);
  const invocationIntensity = {};

  for (const [id, value] of Object.entries(current.invocationIntensity)) {
    invocationIntensity[id] = rounded(value * (1 - alpha));
  }
  if (selectedId) {
    const previous = current.invocationIntensity[selectedId] || 0;
    invocationIntensity[selectedId] = invoked
      ? rounded(previous + alpha * (1 - previous))
      : rounded(previous * (1 - alpha));
  }

  const thinkingHistogram = { ...current.thinkingHistogram };
  if (invoked && THINKING_LEVELS.includes(observation.thinkingLevel)) {
    thinkingHistogram[observation.thinkingLevel] += 1;
  }

  let technicalDepth = current.technicalDepth;
  if (observation.technicalDepth !== undefined) {
    const observedDepth = Number(observation.technicalDepth);
    if (!Number.isFinite(observedDepth) || observedDepth < 0 || observedDepth > 1) {
      invalid("technicalDepth 必须在 0–1 之间");
    }
    technicalDepth = rounded(current.technicalDepth + alpha * (observedDepth - current.technicalDepth));
  }

  const W_user = targetWeights
    ? normalizeUtilityWeights(Object.fromEntries(UTILITY_DIMENSIONS.map(key => [
      key,
      current.W_user[key] + alpha * (targetWeights[key] - current.W_user[key]),
    ])))
    : current.W_user;
  const sampleCount = Math.min(1_000_000, current.sampleCount + 1);
  return {
    ...current,
    W_user,
    invocationIntensity,
    thinkingHistogram,
    technicalDepth,
    sampleCount,
    coldStart: false,
    updatedAt: new Date(now).toISOString(),
  };
}

export const calibrateBehaviorProfile = updateBehaviorProfile;

export function createBehaviorModel({ dataDir, alpha = DEFAULT_EMA_ALPHA, now = () => Date.now() } = {}) {
  if (!dataDir) throw new Error("behavior model 需要 dataDir");
  const filePath = path.join(path.resolve(dataDir), "behavior-profile.json");
  let profile = createBehaviorProfile({}, { now: now() });
  if (fs.existsSync(filePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("invalid profile");
      profile = createBehaviorProfile(saved, { now: now() });
      // Restart must not rewrite the observation timestamp.
      profile.updatedAt = typeof saved.updatedAt === "string" ? saved.updatedAt : profile.updatedAt;
    } catch {
      // A damaged sidecar cannot block the memory service; retain the file for diagnosis.
      profile = createBehaviorProfile({}, { now: now() });
    }
  }

  function getProfile() {
    return structuredClone(profile);
  }
  function commit(next) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, filePath);
      profile = next;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  function observe(observation = {}, options = {}) {
    const next = updateBehaviorProfile(profile, observation, {
      alpha: options.alpha ?? alpha,
      now: options.now ?? now(),
    });
    commit(next);
    return getProfile();
  }
  function reset() {
    commit(createBehaviorProfile({}, { now: now() }));
    return getProfile();
  }
  return {
    filePath,
    getProfile,
    setTechnicalDepth(value) {
      if (!Number.isFinite(value) || value < 0 || value > 1) invalid("视角必须在 0–1 之间");
      commit({ ...profile, technicalDepth: rounded(value), updatedAt: new Date(now()).toISOString() });
      return getProfile();
    },
    get: getProfile,
    observe,
    record: observe,
    update: observe,
    reset,
  };
}
