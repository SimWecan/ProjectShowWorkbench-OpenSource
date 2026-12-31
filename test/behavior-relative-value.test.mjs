import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COLD_START_WEIGHTS,
  createBehaviorModel,
  createBehaviorProfile,
  updateBehaviorProfile,
} from "../server/secretary/behavior-model.mjs";
import {
  buildDispatchComparison,
  rankRelativeValue,
  scoreRelativeValue,
} from "../server/secretary/relative-value.mjs";
import { createSecretaryMemory } from "../server/secretary/memory.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-behavior-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const qualityFirst = { quality: 0.4, cost: 0.2, quota: 0.15, speed: 0.15, habit: 0.1 };
const saveMoney = { quality: 0.2, cost: 0.35, quota: 0.3, speed: 0.1, habit: 0.05 };

test("T2 冷启动包含五维归一化先验与完整行为字段", () => {
  const profile = createBehaviorProfile({}, { now: 0 });
  assert.deepEqual(profile.W_user, COLD_START_WEIGHTS);
  assert.ok(Math.abs(Object.values(profile.W_user).reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.deepEqual(profile.invocationIntensity, {});
  assert.deepEqual(profile.thinkingHistogram, { none: 0, low: 0, medium: 0, high: 0 });
  assert.equal(profile.technicalDepth, 0.5);
  assert.equal(profile.sampleCount, 0);
  assert.equal(profile.coldStart, true);
  assert.equal(profile.updatedAt, "1970-01-01T00:00:00.000Z");
  assert.deepEqual(createBehaviorProfile({ W_user: { quality: 2, cost: 2 } }).W_user,
    { quality: 0.5, cost: 0.5, quota: 0, speed: 0, habit: 0 });
});

test("T2 EMA 平滑更新权重、技术深度、调用强度和 thinkingHistogram", () => {
  const cold = createBehaviorProfile({}, { now: 0 });
  const target = { quality: 0.6, cost: 0.1, quota: 0.1, speed: 0.1, habit: 0.1 };
  const first = updateBehaviorProfile(cold, {
    outcome: "accepted", finalMember: "member-a", thinkingLevel: "high",
    technicalDepth: 0.8, W_user: target,
  }, { alpha: 0.2, now: 1000 });
  assert.deepEqual(first.W_user, { quality: 0.4, cost: 0.18, quota: 0.14, speed: 0.18, habit: 0.1 });
  assert.equal(first.technicalDepth, 0.56);
  assert.equal(first.invocationIntensity["member-a"], 0.2);
  assert.equal(first.thinkingHistogram.high, 1);
  assert.equal(first.sampleCount, 1);
  assert.equal(cold.sampleCount, 0, "纯函数不得修改输入画像");
  const second = updateBehaviorProfile(first, {
    outcome: "overridden", finalMember: "member-a", thinkingLevel: "high",
  }, { alpha: 0.2 });
  assert.equal(second.invocationIntensity["member-a"], 0.36);
  assert.equal(second.thinkingHistogram.high, 2);
  const cancelled = updateBehaviorProfile(second, {
    outcome: "cancelled", memberId: "member-a", thinkingLevel: "high",
  }, { alpha: 0.2 });
  assert.equal(cancelled.invocationIntensity["member-a"], 0.288);
  assert.equal(cancelled.thinkingHistogram.high, 2, "取消不应记作实际思考调用");
  assert.throws(() => updateBehaviorProfile(cold, { W_user: { quality: 2 } }), { statusCode: 400 });
  assert.throws(() => updateBehaviorProfile(cold, {}, { alpha: 0 }), { statusCode: 400 });
});

test("T2 behavior-profile.json 原子持久化、0600、重启恢复与损坏降级", t => {
  const dataDir = tempDir(t);
  let clock = 1000;
  const store = createBehaviorModel({ dataDir, now: () => clock });
  const file = path.join(dataDir, "behavior-profile.json");
  assert.equal(fs.existsSync(file), false, "冷启动读取不应主动写盘");
  const saved = store.observe({ finalMember: "member-a", thinkingLevel: "low", technicalDepth: 0.9 });
  assert.equal(store.getProfile().sampleCount, 1);
  saved.sampleCount = 999;
  assert.equal(store.getProfile().sampleCount, 1, "返回值必须隔离内部状态");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).thinkingHistogram.low, 1);
  clock = 2000;
  const restarted = createBehaviorModel({ dataDir, now: () => clock });
  assert.equal(restarted.getProfile().sampleCount, 1);
  assert.equal(restarted.getProfile().technicalDepth, 0.58);
  assert.equal(restarted.getProfile().updatedAt, "1970-01-01T00:00:01.000Z");
  fs.writeFileSync(file, "{");
  assert.equal(createBehaviorModel({ dataDir }).getProfile().coldStart, true);
  assert.equal(fs.readFileSync(file, "utf8"), "{", "损坏文件保留用于诊断");
});

test("T2 相对性价比遵循反事实能力分与个人权重", () => {
  const pair = [
    { memberId: "m_a", channel: "cli", debugging: 5.5, coding: 6, priceIndex: 1, quotaAbundance: 100 },
    { memberId: "m_b", channel: "cli", debugging: 9.4, coding: 9.1, priceIndex: 1.2, quotaAbundance: 90 },
  ];
  const ranked = rankRelativeValue({ members: pair, taskType: "debugging", complexity: 0.85, W_user: qualityFirst });
  assert.equal(ranked[0].memberId, "m_b");
  assert.ok(ranked[0].score > ranked[1].score);
  const swapped = pair.map(member => ({ ...member, debugging: member.debugging === 9.4 ? 5.5 : 9.4 }));
  assert.equal(rankRelativeValue({ members: swapped, taskType: "debugging", complexity: 0.85, W_user: qualityFirst })[0].memberId, "m_a");

  const lowCost = rankRelativeValue({
    taskType: "coding", complexity: 0.15, W_user: saveMoney,
    members: [
      { memberId: "low_cost_api", channel: "api", billing: "pay_per_token", priceIndex: 0.15, quotaAbundance: 100, coding: 7.5 },
      { memberId: "scarce_flagship", channel: "gui", billing: "subscription_capped", priceIndex: 5, quotaAbundance: 15, coding: 9.6 },
    ],
  });
  assert.equal(lowCost[0].memberId, "low_cost_api");
  assert.notEqual(lowCost[0].thinkingLevel, "high");
  assert.notEqual(scoreRelativeValue({ memberId: "x", coding: 8 }, { W_user: saveMoney }).score, NaN);
});

test("T2 调用习惯只影响 habit 维，不覆盖能力与费用证据", () => {
  const members = [
    { memberId: "familiar", coding: 8, priceIndex: 2, quotaAbundance: 80 },
    { memberId: "new", coding: 8, priceIndex: 2, quotaAbundance: 80 },
  ];
  const profile = createBehaviorProfile({ invocationIntensity: { familiar: 0.8 } });
  const ranked = rankRelativeValue({ members, profile, W_user: { quality: 0, cost: 0, quota: 0, speed: 0, habit: 1 } });
  assert.equal(ranked[0].memberId, "familiar");
  assert.equal(ranked[0].components.habit, 0.8);
  assert.equal(ranked[1].components.habit, 0);
});

test("T2 输出 v2 双方案，保留人工确认且备选配置有差异", () => {
  const profiles = Object.fromEntries(["none", "low", "medium", "high"].map((level, index) => [
    level, { quality: 6 + index, speed: 9 - index, priceIndex: index },
  ]));
  const result = buildDispatchComparison({
    task: "  排查   并发死锁  ", taskType: "debugging", complexity: 0.9, technicalDepth: 0.85,
    W_user: qualityFirst,
    members: [
      { memberId: "a", channel: "cli", priceIndex: 1, quotaAbundance: 100, modelKnowledge: { capabilities: { debugging: 9 }, thinkingProfiles: profiles } },
      { memberId: "b", channel: "api", priceIndex: 0.2, quotaAbundance: 100, modelKnowledge: { capabilities: { debugging: 7 }, thinkingProfiles: profiles } },
    ],
  });
  assert.equal(result.schemaVersion, "v2.dispatch_compare");
  assert.equal(result.audienceMode, "pro_dev");
  assert.equal(result.primary.memberId, "a");
  assert.equal(result.primary.thinkingLevel, "high");
  assert.equal(result.alternative.memberId, "b");
  assert.equal(result.needsUserConfirmation, true);
  assert.equal(result.primary.refinedInstruction, "请完成：排查 并发死锁");
  for (const option of [result.primary, result.alternative]) {
    assert.deepEqual(Object.keys(option).sort(), ["channel", "memberId", "refinedInstruction", "relativeValueReason", "thinkingLevel"].sort());
  }
  const single = buildDispatchComparison({ members: [{ memberId: "only", coding: 8 }], complexity: 0.9 });
  assert.equal(single.primary.memberId, single.alternative.memberId);
  assert.notEqual(single.primary.thinkingLevel, single.alternative.thinkingLevel);
});

test("T2 memory 反馈接线画像，工程重置不串改，全局重置恢复冷启动", t => {
  const dataDir = tempDir(t);
  const memory = createSecretaryMemory({ dataDir });
  const result = memory.ingestFeedbackSignal({
    projectId: "prj_a", outcome: "accepted", finalMember: "member-a",
    thinkingLevel: "medium", technicalDepth: 0.75,
    utilityWeights: qualityFirst,
  });
  assert.equal(result.behaviorProfile.sampleCount, 1);
  assert.equal(memory.getSnapshot({ projectId: "prj_a" }).behaviorProfile.thinkingHistogram.medium, 1);
  const file = path.join(dataDir, "secretary-memory", "behavior-profile.json");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).sampleCount, 1);
  memory.resetMemory({ scope: "project", projectId: "prj_a" });
  assert.equal(memory.getBehaviorProfile().sampleCount, 1);
  memory.resetMemory({ scope: "global" });
  assert.equal(memory.getBehaviorProfile().sampleCount, 0);
  assert.equal(memory.getBehaviorProfile().coldStart, true);
});
