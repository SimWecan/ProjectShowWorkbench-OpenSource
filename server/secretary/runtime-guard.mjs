/**
 * server/secretary/runtime-guard.mjs — T40 2GB RSS / 600ms TTFT 运行时守卫
 *
 * 职责：
 * 1. 2GB RSS 硬护栏（软告警 1.85GB → 提前收紧输入与输出配额；超 2GB 硬限 → 阻断新推理与保活心跳，
 *    允许 llama-server 释放内存/休眠，并返回结构化降级信号交由确定性规则接管）。
 * 2. 600ms TTFT 滑动窗口守卫（追踪每次推理首字延迟，排除冷唤醒加载权重的一次性开销；
 *    热态连续越过 600ms 阈值自动切入降载态，收紧上下文预算至 1600 token 与输出上限 512 token，
 *    待 TTFT 回到 ≤600ms 后自动恢复；支持可选热态首字硬超时熔断）。
 */

import {
  DEFAULT_INPUT_BUDGET_TOKENS,
  DEGRADED_INPUT_BUDGET_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
} from "./context-budget.mjs";

export const DEFAULT_RSS_HARD_LIMIT_BYTES = 2_000_000_000; // 2GB 硬护栏
export const DEFAULT_RSS_SOFT_LIMIT_BYTES = 1_850_000_000; // 1.85GB 预降载软阈值
export const DEFAULT_TTFT_TARGET_MS = 600; // 600ms 热态 TTFT 目标
export const DEFAULT_TTFT_BREACH_STREAK = 2; // 连续 2 轮热态超 600ms 触发自动降载
export const DEFAULT_DEGRADED_MAX_OUTPUT_TOKENS = 512;
export const DEFAULT_RSS_COOLDOWN_MS = 30_000;
const MAX_TTFT_SAMPLES = 8;

function percentile95(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx];
}

export class LocalRuntimeGuard {
  #rssBytes = null;
  #peakRssBytes = null;
  #rssGuardTriggered = false;
  #rssSoftWarning = false;
  #rssBreaches = 0;
  #cooldownUntil = 0;

  #ttftSamples = [];
  #lastTtftMs = null;
  #ttftBreachStreak = 0;
  #ttftBreaches = 0;
  #ttftAborts = 0;
  #lastUpdatedAt = 0;

  constructor({
    rssHardLimitBytes = DEFAULT_RSS_HARD_LIMIT_BYTES,
    rssSoftLimitBytes = DEFAULT_RSS_SOFT_LIMIT_BYTES,
    ttftTargetMs = DEFAULT_TTFT_TARGET_MS,
    ttftAbortMs = 0,
    ttftBreachStreakLimit = DEFAULT_TTFT_BREACH_STREAK,
    defaultInputBudget = DEFAULT_INPUT_BUDGET_TOKENS,
    degradedInputBudget = DEGRADED_INPUT_BUDGET_TOKENS,
    defaultMaxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    degradedMaxOutputTokens = DEFAULT_DEGRADED_MAX_OUTPUT_TOKENS,
    cooldownMs = DEFAULT_RSS_COOLDOWN_MS,
  } = {}) {
    this.rssHardLimitBytes = Number.isFinite(Number(rssHardLimitBytes)) && Number(rssHardLimitBytes) > 0
      ? Math.floor(Number(rssHardLimitBytes))
      : DEFAULT_RSS_HARD_LIMIT_BYTES;
    const rawSoft = Number.isFinite(Number(rssSoftLimitBytes)) && Number(rssSoftLimitBytes) > 0
      ? Math.floor(Number(rssSoftLimitBytes))
      : Math.floor(this.rssHardLimitBytes * 0.925);
    this.rssSoftLimitBytes = Math.min(rawSoft, this.rssHardLimitBytes);
    this.ttftTargetMs = Number.isFinite(Number(ttftTargetMs)) && Number(ttftTargetMs) > 0
      ? Math.floor(Number(ttftTargetMs))
      : DEFAULT_TTFT_TARGET_MS;
    this.ttftAbortMs = Number.isFinite(Number(ttftAbortMs)) && Number(ttftAbortMs) > 0
      ? Math.floor(Number(ttftAbortMs))
      : 0;
    this.ttftBreachStreakLimit = Number.isFinite(Number(ttftBreachStreakLimit)) && Number(ttftBreachStreakLimit) >= 1
      ? Math.floor(Number(ttftBreachStreakLimit))
      : DEFAULT_TTFT_BREACH_STREAK;
    this.defaultInputBudget = Number.isFinite(Number(defaultInputBudget)) && Number(defaultInputBudget) > 0
      ? Math.floor(Number(defaultInputBudget))
      : DEFAULT_INPUT_BUDGET_TOKENS;
    this.degradedInputBudget = Number.isFinite(Number(degradedInputBudget)) && Number(degradedInputBudget) > 0
      ? Math.min(Math.floor(Number(degradedInputBudget)), this.defaultInputBudget)
      : Math.min(DEGRADED_INPUT_BUDGET_TOKENS, this.defaultInputBudget);
    this.defaultMaxOutputTokens = Number.isFinite(Number(defaultMaxOutputTokens)) && Number(defaultMaxOutputTokens) > 0
      ? Math.floor(Number(defaultMaxOutputTokens))
      : DEFAULT_MAX_OUTPUT_TOKENS;
    this.degradedMaxOutputTokens = Number.isFinite(Number(degradedMaxOutputTokens)) && Number(degradedMaxOutputTokens) > 0
      ? Math.min(Math.floor(Number(degradedMaxOutputTokens)), this.defaultMaxOutputTokens)
      : Math.min(DEFAULT_DEGRADED_MAX_OUTPUT_TOKENS, this.defaultMaxOutputTokens);
    this.cooldownMs = Number.isFinite(Number(cooldownMs)) && Number(cooldownMs) >= 0
      ? Math.floor(Number(cooldownMs))
      : DEFAULT_RSS_COOLDOWN_MS;
  }

  get rssGuardTriggered() {
    return this.#rssGuardTriggered;
  }

  recordRss(rssBytes, now = Date.now()) {
    if (!Number.isFinite(Number(rssBytes)) || Number(rssBytes) <= 0) {
      return this.snapshot(now);
    }
    const bytes = Math.floor(Number(rssBytes));
    this.#rssBytes = bytes;
    this.#peakRssBytes = Math.max(this.#peakRssBytes || 0, bytes);
    this.#lastUpdatedAt = now;

    if (bytes > this.rssHardLimitBytes) {
      if (!this.#rssGuardTriggered) this.#rssBreaches += 1;
      this.#rssGuardTriggered = true;
      this.#rssSoftWarning = true;
      this.#cooldownUntil = Math.max(this.#cooldownUntil, now + this.cooldownMs);
    } else {
      this.#rssGuardTriggered = false;
      this.#rssSoftWarning = bytes > this.rssSoftLimitBytes;
      if (bytes <= this.rssSoftLimitBytes) this.#cooldownUntil = 0;
    }
    return this.snapshot(now);
  }

  recordInference({
    ttftMs = null,
    woke = false,
    rssBytes = null,
    ttftAborted = false,
  } = {}, now = Date.now()) {
    this.#lastUpdatedAt = now;
    if (Number.isFinite(Number(rssBytes)) && Number(rssBytes) > 0) {
      this.recordRss(rssBytes, now);
    }
    if (ttftAborted) {
      this.#ttftAborts += 1;
      this.#ttftBreaches += 1;
      this.#ttftBreachStreak = Math.max(this.#ttftBreachStreak + 1, this.ttftBreachStreakLimit);
      if (Number.isFinite(Number(ttftMs)) && Number(ttftMs) >= 0) {
        this.#lastTtftMs = Math.round(Number(ttftMs));
      }
      return this.snapshot(now);
    }
    if (Number.isFinite(Number(ttftMs)) && Number(ttftMs) >= 0) {
      const value = Math.round(Number(ttftMs));
      this.#lastTtftMs = value;
      // 冷唤醒加载权重不计入热态 TTFT 连续超标计数，避免首次唤醒误判降载
      if (!woke) {
        this.#ttftSamples.push(value);
        if (this.#ttftSamples.length > MAX_TTFT_SAMPLES) this.#ttftSamples.shift();
        if (value > this.ttftTargetMs) {
          this.#ttftBreaches += 1;
          this.#ttftBreachStreak += 1;
        } else {
          this.#ttftBreachStreak = 0;
        }
      }
    }
    return this.snapshot(now);
  }

  beforeKeepalive({ rssBytes = null, now = Date.now() } = {}) {
    if (Number.isFinite(Number(rssBytes)) && Number(rssBytes) > 0) {
      this.recordRss(rssBytes, now);
    }
    if (this.#rssGuardTriggered || (this.#cooldownUntil > now && this.#rssBytes !== null && this.#rssBytes > this.rssSoftLimitBytes)) {
      return {
        allowed: false,
        guarded: true,
        reason: "rss_limit_exceeded",
        rssBytes: this.#rssBytes,
        rssLimitBytes: this.rssHardLimitBytes,
      };
    }
    return { allowed: true, guarded: false, rssBytes: this.#rssBytes };
  }

  beforeInference({ rssBytes = null, now = Date.now() } = {}) {
    if (Number.isFinite(Number(rssBytes)) && Number(rssBytes) > 0) {
      this.recordRss(rssBytes, now);
    }
    const inCooldown = this.#cooldownUntil > now;
    if (this.#rssGuardTriggered || (inCooldown && this.#rssBytes !== null && this.#rssBytes > this.rssHardLimitBytes)) {
      return {
        allowed: false,
        guarded: true,
        reason: "rss_limit_exceeded",
        state: "rss_blocked",
        rssBytes: this.#rssBytes,
        rssLimitBytes: this.rssHardLimitBytes,
        cooldownUntil: this.#cooldownUntil || null,
        fallbackRecommended: true,
      };
    }
    const snap = this.snapshot(now);
    return {
      allowed: true,
      guarded: false,
      state: snap.state,
      tightened: snap.state !== "healthy",
      reason: snap.degradedReason,
      inputBudget: snap.effectiveInputBudget,
      maxOutputTokens: snap.effectiveMaxOutputTokens,
      ttftAbortMs: this.ttftAbortMs,
      rssBytes: this.#rssBytes,
    };
  }

  snapshot(now = Date.now()) {
    const ttftDegraded = this.#ttftBreachStreak >= this.ttftBreachStreakLimit;
    let state = "healthy";
    let degradedReason = null;
    if (this.#rssGuardTriggered) {
      state = "rss_blocked";
      degradedReason = "rss_limit_exceeded";
    } else if (this.#rssSoftWarning) {
      state = "degraded_rss";
      degradedReason = "rss_soft_limit_exceeded";
    } else if (ttftDegraded) {
      state = "degraded_ttft";
      degradedReason = "ttft_budget_exceeded";
    }
    const tightened = state !== "healthy";
    const avgTtftMs = this.#ttftSamples.length
      ? Math.round(this.#ttftSamples.reduce((s, v) => s + v, 0) / this.#ttftSamples.length)
      : null;
    const p95TtftMs = percentile95(this.#ttftSamples);
    return {
      state,
      healthy: state === "healthy",
      rssBytes: this.#rssBytes,
      peakRssBytes: this.#peakRssBytes,
      rssSoftLimitBytes: this.rssSoftLimitBytes,
      rssLimitBytes: this.rssHardLimitBytes,
      rssSoftWarning: this.#rssSoftWarning,
      rssGuardTriggered: this.#rssGuardTriggered,
      rssBreaches: this.#rssBreaches,
      ttftTargetMs: this.ttftTargetMs,
      ttftAbortMs: this.ttftAbortMs,
      lastTtftMs: this.#lastTtftMs,
      avgTtftMs,
      p95TtftMs,
      ttftBreachStreak: this.#ttftBreachStreak,
      ttftBreaches: this.#ttftBreaches,
      ttftAborts: this.#ttftAborts,
      ttftDegraded,
      effectiveInputBudget: tightened ? this.degradedInputBudget : this.defaultInputBudget,
      effectiveMaxOutputTokens: tightened ? this.degradedMaxOutputTokens : this.defaultMaxOutputTokens,
      cooldownUntil: this.#cooldownUntil > now ? this.#cooldownUntil : null,
      degradedReason,
      sampleCount: this.#ttftSamples.length,
      updatedAt: this.#lastUpdatedAt || null,
    };
  }
}
