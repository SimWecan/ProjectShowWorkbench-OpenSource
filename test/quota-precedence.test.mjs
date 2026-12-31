import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApp } from "../server/app.mjs";
import { scoreDispatchMember } from "../server/secretary/dispatch-engine.mjs";
import { createModelKnowledgeStore } from "../server/secretary/model-knowledge.mjs";
import { memberPolicy } from "../server/secretary/relative-value.mjs";

async function api(base, token, method, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

function expectStatus(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
}

function weightFor(plan, memberId) {
  assert.ok(plan, "两名成员中至少一名可用时必须返回方案");
  const row = plan.weightOverrides.find(item => item.memberId === memberId);
  assert.ok(row, `缺少成员 ${memberId} 的权重记录`);
  return row;
}

test("T47 78%/2 天遵循人工状态优先级，零余额与不可用成员不得提权", () => {
  const now = Date.parse("2026-12-24T02:00:00.000Z");
  const base = { id: "mem_policy", kind: "api", quotaRemainPct: 78, daysToExpiry: 2 };
  const cases = [
    { name: "normal", patch: {}, remaining: 78, policyTag: "expiry_boost", eligible: true },
    { name: "ample", patch: { quotaFeedback: { status: "ample" } }, remaining: 95, policyTag: "expiry_boost", eligible: true },
    { name: "tight", patch: { quotaFeedback: { status: "tight" } }, remaining: 20, policyTag: "scarcity_guard", eligible: true },
    { name: "exhausted", patch: { quotaFeedback: { status: "exhausted" } }, remaining: 0, policyTag: "zero_disabled", eligible: false },
    { name: "disabled", patch: { enabled: false }, remaining: 78, policyTag: "zero_disabled", eligible: false },
    { name: "rate limited", patch: { rateLimited: true }, remaining: 78, policyTag: "zero_disabled", eligible: false },
    { name: "ample with actual zero", patch: { quotaRemainPct: 0, quotaFeedback: { status: "ample" } }, remaining: 0, policyTag: "zero_disabled", eligible: false },
  ];
  for (const item of cases) {
    const member = { ...base, ...item.patch };
    const policy = memberPolicy(member, now);
    assert.equal(policy.remaining, item.remaining, item.name);
    assert.equal(policy.policyTag, item.policyTag, item.name);
    assert.equal(policy.eligible, item.eligible, item.name);
    if (item.name === "tight") assert.equal(policy.maxConcurrentTasks, 1);
    if (!item.eligible) {
      const scored = scoreDispatchMember(member, { taskDifficulty: null, now }, policy);
      assert.ok(scored.adjustment <= 0, `${item.name} 不得获得正向额度调整`);
    }
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quota-zero-"));
  try {
    const store = createModelKnowledgeStore({ dataDir, now: () => now });
    const zeroMember = {
      id: "mem_zero",
      name: "Zero",
      kind: "api",
      createdAt: "2026-12-20T00:00:00.000Z",
      quotaAbundance: 0,
    };
    store.setQuotaFeedback(zeroMember, { status: "ample" });
    const decorated = store.decorate(zeroMember);
    assert.equal(decorated.quotaAbundance, 0);
    assert.equal(decorated.quotaFeedback.baseQuotaAbundance, 0);
    assert.equal(decorated.quotaFeedback.effectiveQuotaAbundance, 0);
    assert.equal(memberPolicy({ ...decorated, daysToExpiry: 2 }, now).eligible, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T47 固定时钟下 recoverAt 与订阅临期互不替代，恢复后本次快照优先", () => {
  const now = Date.parse("2026-12-24T02:00:00.000Z");
  const recoverAt = new Date(now + 60_000).toISOString();
  const recovering = {
    id: "mem_recovering",
    kind: "api",
    quotaRemainPct: 78,
    daysToExpiry: 2,
    quotaFeedback: { status: "exhausted", recoverAt, baseQuotaAbundance: 12 },
  };

  const before = memberPolicy(recovering, now + 59_999);
  assert.equal(before.remaining, 0);
  assert.equal(before.eligible, false);
  assert.equal(before.policyTag, "zero_disabled");

  const atRecovery = memberPolicy(recovering, now + 60_000);
  assert.equal(atRecovery.quota.recovered, true);
  assert.equal(atRecovery.remaining, 78, "恢复后必须采用本次 78% 快照，而非反馈保存的 12%");
  assert.equal(atRecovery.policyTag, "expiry_boost");
  assert.equal(atRecovery.eligible, true);

  const withoutSnapshot = {
    id: recovering.id,
    kind: recovering.kind,
    quotaFeedback: recovering.quotaFeedback,
  };
  const restoredOriginal = memberPolicy(withoutSnapshot, now + 60_000);
  assert.equal(restoredOriginal.remaining, 12);
  assert.equal(restoredOriginal.policyTag, "scarcity_guard");

  const noRecoveryClock = {
    ...recovering,
    quotaFeedback: { status: "exhausted", baseQuotaAbundance: 78 },
  };
  const stillExhausted = memberPolicy(noRecoveryClock, now + 365 * 86_400_000);
  assert.equal(stillExhausted.remaining, 0, "daysToExpiry 不能替代 recoverAt 解除人工耗尽状态");
  assert.equal(stillExhausted.eligible, false);
});

test("T47 真实 HTTP 保留 normal/ample 临期快照并限制 tight/exhausted，快照仅本次生效", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quota-precedence-http-"));
  const dataDir = path.join(root, "data");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;
  t.after(async () => {
    await app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  expectStatus(await api(base, info.token, "POST", "/api/projects", {
    id: "prj_quota_precedence",
    name: "Quota precedence",
    rootPath: repoDir,
  }), 201);
  const target = expectStatus(await api(base, info.token, "POST", "/api/members", {
    id: "mem_snapshot",
    name: "Snapshot",
    kind: "api",
  }), 201).member;
  const fallback = expectStatus(await api(base, info.token, "POST", "/api/members", {
    id: "mem_fallback",
    name: "Fallback",
    kind: "api",
  }), 201).member;
  expectStatus(await api(base, info.token, "POST", "/api/projects/prj_quota_precedence/tasks", {
    id: "tsk_quota_precedence",
    title: "验证额度快照优先级",
    status: "ready",
    difficulty: 0.8,
    direction: "coding",
  }), 201);

  async function pool(quotaSnapshots = []) {
    return expectStatus(await api(base, info.token, "POST", "/api/projects/prj_quota_precedence/pool-rebalance", {
      taskIds: ["tsk_quota_precedence"],
      triggerEvent: "quota_expiring",
      quotaSnapshots,
    }), 200);
  }
  const expiringSnapshot = () => [{ memberId: target.id, quotaRemainPct: 78, daysToExpiry: 2 }];
  async function setQuota(status) {
    const response = status === null
      ? await api(base, info.token, "DELETE", `/api/members/${target.id}/quota`)
      : await api(base, info.token, "PUT", `/api/members/${target.id}/quota`, { status, source: "api" });
    expectStatus(response, 200);
  }

  const normal = (await pool(expiringSnapshot())).plan;
  assert.equal(weightFor(normal, target.id).policyTag, "expiry_boost");
  assert.equal(normal.reassignments[0].newMemberId, target.id);

  await setQuota("ample");
  const ample = (await pool(expiringSnapshot())).plan;
  assert.equal(weightFor(ample, target.id).policyTag, "expiry_boost", "ample 不得再整条丢弃临期快照");
  assert.equal(ample.reassignments[0].newMemberId, target.id);

  await setQuota("tight");
  const tight = (await pool(expiringSnapshot())).plan;
  assert.equal(weightFor(tight, target.id).policyTag, "scarcity_guard");
  assert.equal(weightFor(tight, target.id).maxConcurrentTasks, 1);
  assert.ok(tight.protectedQuotas.some(row => row.memberId === target.id && row.capTasks === 1));

  await setQuota("exhausted");
  const exhausted = (await pool(expiringSnapshot())).plan;
  assert.equal(weightFor(exhausted, target.id).policyTag, "zero_disabled");
  assert.equal(weightFor(exhausted, target.id).effectiveWeight, 0);
  assert.equal(exhausted.reassignments[0].newMemberId, fallback.id);

  await setQuota(null);
  const withoutSnapshot = (await pool()).plan;
  assert.equal(weightFor(withoutSnapshot, target.id).policyTag, "balanced_load", "上一请求的临期快照不得残留");
  const listed = expectStatus(await api(base, info.token, "GET", "/api/members"), 200);
  const listedTarget = listed.members.find(member => member.id === target.id);
  assert.equal(Object.hasOwn(listedTarget, "quotaRemainPct"), false);
  assert.equal(Object.hasOwn(listedTarget, "daysToExpiry"), false);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8"));
  const diskTarget = disk.members.find(member => member.id === target.id);
  assert.equal(Object.hasOwn(diskTarget, "quotaRemainPct"), false);
  assert.equal(Object.hasOwn(diskTarget, "daysToExpiry"), false);

  for (const status of [null, "ample"]) {
    await setQuota(status);
    const zero = (await pool([{ memberId: target.id, quotaRemainPct: 0, daysToExpiry: 2 }])).plan;
    assert.equal(weightFor(zero, target.id).policyTag, "zero_disabled");
    assert.equal(weightFor(zero, target.id).effectiveWeight, 0);
    assert.equal(zero.reassignments[0].newMemberId, fallback.id);
  }
  await setQuota(null);

  expectStatus(await api(base, info.token, "PATCH", `/api/members/${target.id}`, { enabled: false }), 200);
  const disabled = (await pool(expiringSnapshot())).plan;
  assert.equal(weightFor(disabled, target.id).policyTag, "zero_disabled");
  assert.equal(disabled.reassignments[0].newMemberId, fallback.id);
  expectStatus(await api(base, info.token, "PATCH", `/api/members/${target.id}`, { enabled: true }), 200);
  assert.equal(weightFor((await pool(expiringSnapshot())).plan, target.id).policyTag, "expiry_boost");

  app.orchestrator.memberRegistry.setHandshakeResult(target.id, { status: "rate_limited", verifiedAt: new Date().toISOString() });
  const limited = (await pool(expiringSnapshot())).plan;
  assert.equal(weightFor(limited, target.id).policyTag, "zero_disabled");
  assert.equal(weightFor(limited, target.id).effectiveWeight, 0);
  assert.equal(limited.reassignments[0].newMemberId, fallback.id);
  app.orchestrator.memberRegistry.setHandshakeResult(target.id, { status: "unverified", verifiedAt: null });
  assert.equal(weightFor((await pool(expiringSnapshot())).plan, target.id).policyTag, "expiry_boost");
});

test("T47 HTTP 明确拒绝非法快照字段、单位类型、重复与未知成员", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quota-validation-"));
  const app = createApp({ port: 0, dataDir: path.join(root, "data"), dryRunLaunch: true });
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;
  t.after(async () => {
    await app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  expectStatus(await api(base, info.token, "POST", "/api/projects", {
    id: "prj_quota_validation",
    name: "Quota validation",
    rootPath: root,
  }), 201);
  const member = expectStatus(await api(base, info.token, "POST", "/api/members", {
    id: "mem_valid_snapshot",
    name: "ValidSnapshot",
    kind: "api",
  }), 201).member;
  expectStatus(await api(base, info.token, "POST", "/api/projects/prj_quota_validation/tasks", {
    id: "tsk_quota_validation",
    title: "校验快照",
    status: "ready",
  }), 201);
  const valid = { memberId: member.id, quotaRemainPct: 78, daysToExpiry: 2 };
  const invalidSnapshots = [
    null,
    [null],
    [[]],
    [{ ...valid, extra: true }],
    [{ ...valid, recoverAt: "2026-12-25T00:00:00.000Z" }],
    [{ memberId: member.id, quotaRemainPct: 78 }],
    [{ ...valid, quotaRemainPct: "78" }],
    [{ ...valid, quotaRemainPct: null }],
    [{ ...valid, quotaRemainPct: -1 }],
    [{ ...valid, quotaRemainPct: 101 }],
    [{ ...valid, daysToExpiry: "2" }],
    [{ ...valid, daysToExpiry: null }],
    [{ ...valid, daysToExpiry: -1 }],
    [{ ...valid, memberId: "mem_unknown" }],
    [valid, { ...valid }],
  ];
  for (const quotaSnapshots of invalidSnapshots) {
    const response = await api(base, info.token, "POST", "/api/projects/prj_quota_validation/pool-rebalance", {
      taskIds: ["tsk_quota_validation"],
      quotaSnapshots,
    });
    assert.equal(response.status, 400, JSON.stringify({ quotaSnapshots, response: response.data }));
    assert.equal(typeof response.data.error, "string");
    assert.ok(response.data.error.length > 0);
  }

  // 0.78 的单位仍是百分比，不按比率换算成 78%，因此只触发稀缺保护。
  const ratioNotConverted = expectStatus(await api(base, info.token, "POST", "/api/projects/prj_quota_validation/pool-rebalance", {
    taskIds: ["tsk_quota_validation"],
    quotaSnapshots: [{ ...valid, quotaRemainPct: 0.78 }],
  }), 200);
  const ratioRow = weightFor(ratioNotConverted.plan, member.id);
  assert.equal(ratioRow.policyTag, "scarcity_guard");
  assert.equal(ratioRow.maxConcurrentTasks, 1);
});
