import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { taskScoring } from "../server/orchestrator/project-tree.mjs";
import { buildNodeDispatchRecommendation, buildPoolRebalance } from "../server/secretary/dispatch-engine.mjs";
import { memberPolicy, buildDispatchComparison } from "../server/secretary/relative-value.mjs";
import { validTrainingOutput } from "../server/secretary/lora-dataset.mjs";
import { createModelKnowledgeStore } from "../server/secretary/model-knowledge.mjs";

function seeds(name) {
  const url = new URL("../slm-training/datasets/eval_" + name + "_seed.jsonl", import.meta.url);
  return fs.readFileSync(url, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

const takeover = seeds("isolated_takeover");
for (const { id, input, assertions: a } of [...seeds("node_dispatch"), ...takeover.filter(r => r.contract === "v2.node_dispatch_recommend")]) {
  test("T37 节点推荐 " + id, () => {
    const before = structuredClone(input);
    const p = buildNodeDispatchRecommendation(input);
    assert.ok(validTrainingOutput(p));
    for (const k of ["taskDifficulty", "difficultySource", "scoringMode", "fallbackApplied", "needsUserConfirmation"])
      if (Object.hasOwn(a, k)) assert.equal(p[k], a[k]);
    if (a.recommendedMemberId) assert.equal(p.recommended.memberId, a.recommendedMemberId);
    assert.notEqual(p.recommended.memberId, p.alternative.memberId);
    assert.equal(p.needsUserConfirmation, true);
    if (a.vibePlainLanguage) assert.doesNotMatch(p.recommended.relativeValueReason, /[0-9]/);
    assert.deepEqual(input, before);
    assert.deepEqual(buildNodeDispatchRecommendation({ ...input, members: input.members.toReversed() }), p);
  });
}
for (const { id, input, assertions: a } of [...seeds("pool_rebalance"), ...takeover.filter(r => r.contract === "v2.pool_rebalance")]) {
  test("T37 成员池 " + id, () => {
    const before = structuredClone(input);
    const p = buildPoolRebalance(input);
    assert.ok(validTrainingOutput(p));
    assert.equal(p.needsUserConfirmation, true);
    assert.equal(p.triggerEvent, input.event || input.triggerEvent);
    if (a.expectedAudienceMode) assert.equal(p.audienceMode, a.expectedAudienceMode);
    const weights = new Map(p.weightOverrides.map(w => [w.memberId, w]));
    const sum = p.weightOverrides.reduce((s, w) => s + w.effectiveWeight, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
    for (const m of a.mustZeroWeightMembers || [a.disabledMemberZeroWeight].filter(Boolean))
      assert.equal(weights.get(m).effectiveWeight, 0);
    for (const m of a.mustBoostMembers || [a.boostedMember].filter(Boolean))
      assert.equal(weights.get(m).policyTag, "expiry_boost");
    for (const m of a.mustProtectMembers || []) assert.ok(p.protectedQuotas.some(q => q.memberId === m && q.capTasks === 1));
    for (const m of a.mustAssignAtLeastOneTo || []) assert.ok(p.reassignments.some(r => r.newMemberId === m && r.actionMode === "dispatch_new"));
    for (const r of p.reassignments) {
      assert.ok(weights.get(r.newMemberId).effectiveWeight > 0);
      assert.ok(!a.forbiddenNewMembers?.includes(r.newMemberId));
      assert.notEqual(r.newMemberId, a.forbidAssignee);
      const expected = a.expectedActionModes?.[r.taskId];
      if (expected) assert.equal(r.actionMode, expected);
    }
    assert.deepEqual(input, before);
    assert.deepEqual(buildPoolRebalance({ ...input, members: input.members.toReversed() }), p);
  });
}

test("T37 拒绝伪难度、禁用成员与过期反馈，稀缺配额按批次限流", () => {
  for (const difficulty of [null, true, [], [0.9], "0x1", 0.01, 1.1, NaN]) {
    assert.equal(taskScoring({ difficulty, contract: { difficulty: 0.8 } }).taskDifficulty, null);
  }
  assert.equal(taskScoring({ difficulty: 0.9, difficultySource: "absent" }).taskDifficulty, null);
  const now = Date.parse("2026-12-23T01:00:00Z");
  const m = { id: "one", quotaFeedback: { status: "exhausted", recoverAt: new Date(now).toISOString(), baseQuotaAbundance: 75 } };
  assert.equal(memberPolicy(m, now - 1).eligible, false);
  assert.equal(memberPolicy(m, now).remaining, 75);
  const tasks = [{ id: "b", status: "ready" }, { id: "a", hasUnmergedBranch: true, status: "pending_review" }];
  const members = [{ id: "busy", busy: true }, { id: "empty", quotaRemainPct: 0 }, { id: "hidden", hiddenCard: true }];
  assert.equal(buildPoolRebalance({ tasks, members }), null);
  const plan = buildPoolRebalance({ tasks, members: [...members, { id: "limited", quotaRemainPct: 15 }] });
  assert.deepEqual(plan.reassignments.map(r => r.actionMode), ["rebase_and_merge", "defer_to_next_batch"]);
  assert.deepEqual(plan.reassignments.map(r => r.newMemberId), ["limited", "limited"]);
});

test("T37 本机 HTTP 只读预览按真实成员与额度重算，跨工程拒绝，重导入不继承旧难度", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t37-"));
  const dataDir = path.join(dir, "data");
  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  t.after(async () => { await app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { token, port } = await app.start();
  const o = app.orchestrator;
  o.registerProject({ id: "p", name: "demo", rootPath: dir });
  o.registerProject({ id: "other", name: "other", rootPath: dataDir });
  o.createTask("other", { id: "foreign", title: "other" });
  const a = o.upsertMember({ name: "A", kind: "cli" });
  const b = o.upsertMember({ name: "B", kind: "api" });
  const task = o.createTask("p", { id: "t", title: "复杂的跨库任务", status: "ready", difficulty: 0.8, direction: "coding" });
  o.assignTask("t", { memberId: a.id });
  const snapshot = structuredClone(task);
  const url = "http://127.0.0.1:" + port + "/api/projects/p/pool-rebalance";
  const preview = (body = {}, auth = token) => fetch(url, { method: "POST",
    headers: { "x-ps-token": auth, "Content-Type": "application/json" },
    body: JSON.stringify({ taskIds: ["t"], ...body }) });
  assert.equal((await preview({}, "")).status, 401);
  assert.equal((await preview({ taskIds: ["foreign"] })).status, 404);
  assert.equal((await preview({ quotaSnapshots: [{ memberId: b.id, quotaRemainPct: -1, daysToExpiry: 1 }] })).status, 400);
  const initial = o.getModelAffinity("p", { taskId: "t" });
  assert.equal(initial.nodeDispatch.recommended.memberId, initial.recommendations[0].memberId);
  const quotaSnapshots = [{ memberId: a.id, quotaRemainPct: 85, daysToExpiry: 2 }];
  const first = (await (await preview({ quotaSnapshots })).json()).plan;
  assert.equal(first.reassignments[0].newMemberId, a.id);
  createModelKnowledgeStore({ dataDir }).setQuotaFeedback(a, { status: "exhausted", recoverInMinutes: 60 });
  assert.equal((await (await preview({ quotaSnapshots })).json()).plan.reassignments[0].newMemberId, b.id);
  o.deleteMember(a.id);
  const c = o.upsertMember({ name: "C", kind: "gui" });
  const updated = (await (await preview({ triggerEvent: "member_added", addedMembers: [c.id] })).json()).plan;
  assert.equal(updated.weightOverrides.find(w => w.memberId === a.id).effectiveWeight, 0);
  assert.equal(updated.weightOverrides.find(w => w.memberId === c.id).policyTag, "newly_onboarded");
  assert.deepEqual(task, snapshot);
  o.applyProjectTree("p", { writeHtml: false, tasks: [{ id: "t", title: task.title, status: "ready" }] });
  const after = o.getModelAffinity("p", { taskId: "t" });
  assert.equal(after.taskDifficulty, null);
  assert.equal(after.fallbackApplied, true);
  assert.equal(after.nodeDispatch.scoringMode, "weight_only_no_difficulty");
  assert.ok(validTrainingOutput(after.nodeDispatch));
});

test("T46 停用成员退出主备、相对比较和改派池，全停用返回空方案，恢复后重新入池", () => {
  const task = {
    id: "t_disable",
    title: "停用与恢复",
    status: "ready",
    difficulty: 0.8,
    direction: "coding",
    assignee: "disabled",
  };
  const members = [
    { id: "disabled", kind: "cli", enabled: false, weight: 100, coding: 10 },
    { id: "enabled_a", kind: "api", enabled: true, coding: 8 },
    { id: "enabled_b", kind: "gui", enabled: true, coding: 7 },
  ];
  const node = buildNodeDispatchRecommendation({ task, members });
  assert.ok(node);
  assert.notEqual(node.recommended.memberId, "disabled");
  assert.notEqual(node.alternative.memberId, "disabled");

  const pair = buildDispatchComparison({ task: task.title, members, complexity: 0.8 });
  assert.notEqual(pair.primary.memberId, "disabled");
  assert.notEqual(pair.alternative.memberId, "disabled");

  const plan = buildPoolRebalance({ members, pendingTasks: [task] });
  assert.ok(plan);
  assert.equal(plan.weightOverrides.find(row => row.memberId === "disabled").effectiveWeight, 0);
  assert.ok(plan.reassignments.every(row => row.newMemberId !== "disabled"));

  const allDisabled = members.map(member => ({ ...member, enabled: false }));
  assert.equal(buildNodeDispatchRecommendation({ task, members: allDisabled }), null);
  assert.equal(buildPoolRebalance({ members: allDisabled, pendingTasks: [task] }), null);
  assert.throws(() => buildDispatchComparison({ task: task.title, members: allDisabled }), /没有可用成员/);

  const restored = members.map(member => ({ ...member, enabled: true }));
  assert.ok(buildNodeDispatchRecommendation({ task, members: restored }));
  const restoredPlan = buildPoolRebalance({ members: restored, pendingTasks: [task] });
  assert.ok(restoredPlan.weightOverrides.every(row => row.effectiveWeight > 0));
});

test("T37 无难度比较保留 null，不把限流成员作为候补", () => {
  const members = [
    { id: "a", channel: "api", coding: 8, thinkingLevel: "low" },
    { id: "b", channel: "api", coding: 10, status: "rate_limited" },
  ];
  const pair = buildDispatchComparison({ members, task: "超复杂跨模块架构" });
  assert.equal(pair.estimatedComplexity, null);
  assert.equal(pair.primary.memberId, "a");
  assert.equal(pair.alternative.memberId, "a");
  assert.ok(validTrainingOutput(pair));
});
