import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import {
  createModelKnowledgeStore,
  parseQuotaFeedbackCommand,
  resolveEffectiveQuotaFeedback,
} from "../server/secretary/model-knowledge.mjs";
import { buildModelAffinity } from "../server/orchestrator/model-affinity.mjs";
import { buildDeterministicChannelRecovery } from "../server/secretary/index.mjs";
import { rankRelativeValue } from "../server/secretary/relative-value.mjs";

function makeDoneTask(id, projectId, member, changedFiles = ["server/a.mjs"]) {
  return {
    id,
    projectId,
    title: `Task ${id}`,
    status: "done",
    assignee: member.name,
    assigneeRef: { id: member.id, name: member.name },
    runs: [{ id: `run_${id}`, clientId: member.id, status: "done" }],
    reworkHistory: [],
    evidence: { changedFiles, outOfScopeFiles: [] },
    contract: { allowedPaths: changedFiles, contextFiles: [] },
  };
}

test("T35 人工额度反馈持久化、跨实例同步与到点自动复原（零第三方网络请求）", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quota-store-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("forbidden third-party quota probe");
  };
  try {
    let clock = Date.parse("2026-12-22T10:00:00.000Z");
    const storeA = createModelKnowledgeStore({ dataDir, now: () => clock });
    const storeB = createModelKnowledgeStore({ dataDir, now: () => clock });
    const member = {
      id: "mem_codex",
      name: "Codex",
      kind: "cli",
      brand: "openai",
      createdAt: "2026-12-20T00:00:00.000Z",
      quotaAbundance: 80,
    };

    const saved = storeA.setQuotaFeedback(member, {
      status: "exhausted",
      recoverInMinutes: 120,
      note: "5小时窗口打满",
      source: "card",
    });
    assert.equal(saved.status, "exhausted");
    assert.equal(saved.active, true);
    assert.equal(saved.quotaAbundance, 0);
    assert.equal(saved.recoverAt, "2026-12-22T12:00:00.000Z");

    // 另一实例自动感知磁盘更新（syncFromDisk）
    const decB = storeB.decorate(member);
    assert.equal(decB.quotaStatus, "exhausted");
    assert.equal(decB.quotaAbundance, 0);
    assert.equal(decB.quotaFeedback.note, "5小时窗口打满");
    assert.equal(decB.quotaFeedback.baseQuotaAbundance, 80);

    // 充裕与紧张映射
    storeA.setQuotaFeedback(member, { status: "tight", recoverInMinutes: 30, source: "settings" });
    assert.equal(storeB.decorate(member).quotaAbundance, 20);
    assert.equal(storeB.decorate(member).quotaStatus, "tight");

    storeA.setQuotaFeedback(member, { status: "ample", recoverInMinutes: 60, source: "card" });
    assert.equal(storeB.decorate(member).quotaAbundance, 95);
    assert.equal(storeB.decorate(member).quotaStatus, "ample");

    // 到达恢复时间后自动复原为原始 quotaAbundance
    clock = Date.parse("2026-12-22T11:00:00.000Z");
    const recovered = storeB.decorate(member);
    assert.equal(recovered.quotaStatus, undefined);
    assert.equal(recovered.quotaFeedback, undefined);
    assert.equal(recovered.quotaAbundance, 80);
    assert.equal(storeB.getQuotaFeedback(member.id), null);
    assert.deepEqual(storeB.listQuotaFeedback(), []);

    // 非法输入与 MCP 只读成员拦截
    assert.throws(() => storeA.setQuotaFeedback({ id: "mem_mcp", kind: "mcp" }, { status: "tight" }), { statusCode: 400 });
    assert.throws(() => storeA.setQuotaFeedback(member, { status: "unknown_status" }), { statusCode: 400 });
    assert.throws(() => storeA.setQuotaFeedback(member, { status: "tight", recoverInMinutes: -5 }), { statusCode: 400 });
    assert.throws(() => storeA.setQuotaFeedback(member, { status: "tight", note: "sk-" + "a".repeat(32) }), { statusCode: 400 });

    const expiredMeta = resolveEffectiveQuotaFeedback({ status: "exhausted", recoverAt: "2026-12-22T10:30:00.000Z" }, clock);
    assert.equal(expiredMeta.active, false);
    assert.equal(expiredMeta.recovered, true);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T35 模型契合度、相对性价比与异常换道随人工额度即时反应并到点复原", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quota-route-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("forbidden third-party quota probe");
  };
  try {
    let clock = Date.parse("2026-12-22T10:00:00.000Z");
    const store = createModelKnowledgeStore({ dataDir, now: () => clock });
    const baseA = {
      id: "mem_a",
      name: "Codex",
      kind: "cli",
      brand: "openai",
      createdAt: "2026-12-20T00:00:00.000Z",
      online: true,
      capabilities: { coding: 9, debugging: 9 },
      quotaAbundance: 70,
    };
    const baseB = {
      id: "mem_b",
      name: "Gemini",
      kind: "api",
      brand: "gemini",
      createdAt: "2026-12-20T00:00:00.000Z",
      online: true,
      capabilities: { coding: 7, debugging: 7 },
      quotaAbundance: 70,
    };
    const projectId = "proj_q";
    const target = {
      id: "tsk_target",
      projectId,
      title: "Implement routing",
      status: "ready",
      runs: [],
      evidence: { changedFiles: ["server/route.mjs"] },
      contract: { allowedPaths: ["server/route.mjs"], contextFiles: [] },
    };
    const tasks = [
      target,
      ...Array.from({ length: 5 }, (_, i) => makeDoneTask(`a_${i}`, projectId, baseA, ["server/a.mjs"])),
      ...Array.from({ length: 5 }, (_, i) => makeDoneTask(`b_${i}`, projectId, baseB, ["server/b.mjs"])),
    ];

    // 1. 标记 Codex 耗尽（2小时后恢复），契合度立即避让并改推 Gemini
    store.setQuotaFeedback(baseA, { status: "exhausted", recoverInMinutes: 120, source: "card" });
    const decExhausted = [store.decorate(baseA), store.decorate(baseB)];
    const aff1 = buildModelAffinity({ projectId, taskId: target.id, tasks, members: decExhausted, now: clock });
    assert.equal(aff1.recommendations[0].memberId, "mem_b");
    assert.ok(aff1.recommendations[0].label.startsWith("推荐"));
    const profA1 = aff1.profiles.find((p) => p.memberId === "mem_a");
    assert.equal(profA1.quotaStatus, "exhausted");
    assert.equal(profA1.quotaAvoided, true);
    assert.equal(profA1.canRecommend, false);
    assert.ok(profA1.reasons.some((r) => r.includes("耗尽")));

    // 个人相对性价比排序同步降权避让
    const rv1 = rankRelativeValue({
      members: decExhausted,
      taskType: "coding",
      complexity: 0.4,
      W_user: { quality: 0.3, cost: 0.2, quota: 0.4, speed: 0.05, habit: 0.05 },
    });
    assert.equal(rv1[0].memberId, "mem_b");

    // 异常换道避开已耗尽的高能力候选 Codex，优先切换 Gemini
    const rec1 = buildDeterministicChannelRecovery({
      faultCategory: "timeout",
      failedMember: { id: "mem_c", name: "Claude", kind: "api", brand: "claude" },
      members: decExhausted,
      now: clock,
    });
    assert.equal(rec1.options[0].targetMemberId, "mem_b");

    // 2. 标记 Gemini 紧张、Codex 充裕 → Codex 跃升并加分
    store.setQuotaFeedback(baseA, { status: "ample", source: "settings" });
    store.setQuotaFeedback(baseB, { status: "tight", recoverInMinutes: 30, source: "settings" });
    const decBoost = [store.decorate(baseA), store.decorate(baseB)];
    const aff2 = buildModelAffinity({ projectId, taskId: target.id, tasks, members: decBoost, now: clock });
    assert.equal(aff2.recommendations[0].memberId, "mem_a");
    const profA2 = aff2.profiles.find((p) => p.memberId === "mem_a");
    const profB2 = aff2.profiles.find((p) => p.memberId === "mem_b");
    assert.equal(profA2.quotaAdjustment, 6);
    assert.equal(profB2.quotaAdjustment, -15);
    assert.ok(profA2.score > profB2.score);

    // 3. 重新设置 Codex 耗尽并带 60 分钟恢复期，推进时钟后全部自动复原
    store.setQuotaFeedback(baseA, { status: "exhausted", recoverInMinutes: 60, source: "chat" });
    store.clearQuotaFeedback(baseB);
    const staleDecorated = [store.decorate(baseA), store.decorate(baseB)];
    clock += 61 * 60_000;
    // 即使传入过期的 decorated 对象，affinity 与 recovery 内部也按 now 自动复原
    const affRecovered = buildModelAffinity({ projectId, taskId: target.id, tasks, members: staleDecorated, now: clock });
    const profARec = affRecovered.profiles.find((p) => p.memberId === "mem_a");
    assert.equal(profARec.quotaStatus, "normal");
    assert.equal(profARec.quotaAvoided, false);
    assert.equal(profARec.canRecommend, true);
    const recRecovered = buildDeterministicChannelRecovery({
      faultCategory: "timeout",
      failedMember: { id: "mem_c", name: "Claude", kind: "api", brand: "claude" },
      members: staleDecorated,
      now: clock,
    });
    assert.equal(recRecovered.options[0].targetMemberId, "mem_a");
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T35 智能助手对话离线解析自然语言额度反馈，不误拦截普通对话", () => {
  const now = Date.parse("2026-12-22T10:00:00.000Z");
  const members = [
    { id: "m1", name: "Codex", kind: "cli", brand: "openai" },
    { id: "m2", name: "Claude", kind: "gui", brand: "claude" },
    { id: "m3", name: "Gemini", kind: "api", brand: "gemini" },
  ];

  const p1 = parseQuotaFeedbackCommand("@Codex 额度耗尽，2小时后恢复", members, { now });
  assert.equal(p1.matched, true);
  assert.equal(p1.memberId, "m1");
  assert.equal(p1.status, "exhausted");
  assert.equal(p1.recoverAt, "2026-12-22T12:00:00.000Z");

  const p2 = parseQuotaFeedbackCommand("Claude 额度紧张，30分钟后恢复", members, { now });
  assert.equal(p2.memberId, "m2");
  assert.equal(p2.status, "tight");
  assert.equal(p2.recoverAt, "2026-12-22T10:30:00.000Z");

  const p3 = parseQuotaFeedbackCommand("把 Gemini 额度设为充裕", members, { now });
  assert.equal(p3.memberId, "m3");
  assert.equal(p3.status, "ample");
  assert.equal(p3.recoverAt, null);

  const p4 = parseQuotaFeedbackCommand("重置 Codex 额度", members, { now });
  assert.equal(p4.memberId, "m1");
  assert.equal(p4.status, null);
  assert.equal(p4.reset, true);

  const pMissing = parseQuotaFeedbackCommand("额度耗尽了，1小时后恢复", members, { now });
  assert.equal(pMissing.matched, true);
  assert.equal(pMissing.missingMember, true);

  assert.equal(parseQuotaFeedbackCommand("帮我把登录接口重构一下", members, { now }), null);
  assert.equal(parseQuotaFeedbackCommand("额度是怎么计算的？", members, { now }), null);
});

test("T35 HTTP 接口与智能助手对话全链路闭环（含鉴权、成员额度 CRUD 与契合度联动）", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quota-http-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quota-repo-"));
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  async function req(route, method = "GET", body = undefined, status = 200, withToken = true) {
    const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method,
      headers: {
        ...(withToken ? { "x-ps-token": info.token } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    assert.equal(res.status, status, `${method} ${route}: ${JSON.stringify(json)}`);
    return json;
  }

  // 鉴权拦截
  await req("/api/members/quota", "GET", undefined, 401, false);

  // 注册成员与工程
  const { member: mA } = await req("/api/members", "POST", { name: "Codex", kind: "api", brand: "openai", model: "gpt-5" }, 201);
  const { member: mB } = await req("/api/members", "POST", { name: "Gemini", kind: "api", brand: "gemini", model: "gemini-2.5-pro" }, 201);
  const { project } = await req("/api/projects", "POST", { name: "QuotaDemo", rootPath: repoDir }, 201);
  const { task } = await req(`/api/projects/${project.id}/tasks`, "POST", {
    title: "核心路由优化",
    difficulty: 0.6,
    direction: "coding",
  }, 201);

  // 1. 通过 PUT /api/members/:id/quota 标记 Codex 耗尽
  const putRes = await req(`/api/members/${mA.id}/quota`, "PUT", {
    status: "exhausted",
    recoverInMinutes: 90,
    note: "手动测试耗尽",
    source: "card",
  });
  assert.equal(putRes.member.quotaStatus, "exhausted");
  assert.equal(putRes.member.quotaAbundance, 0);

  const listQuota = await req("/api/members/quota");
  assert.equal(listQuota.quotaFeedback.length, 1);
  assert.equal(listQuota.quotaFeedback[0].memberId, mA.id);

  // 契合度接口即时避让 Codex，推荐 Gemini
  const aff1 = await req(`/api/projects/${project.id}/model-affinity?taskId=${task.id}`);
  assert.equal(aff1.recommendations[0].memberId, mB.id);
  assert.equal(aff1.profiles.find((p) => p.memberId === mA.id).quotaAvoided, true);

  // 2. 通过智能助手指令窗（离线，无需唤醒本地模型）修改 Gemini 额度为紧张，并复原 Codex
  const chat1 = await req("/api/secretary/turn", "POST", {
    projectId: project.id,
    selectedTaskId: task.id,
    message: "@Gemini 额度紧张，45分钟后恢复",
    liveUiContext: { commandDock: true },
  });
  assert.equal(chat1.ok, true);
  assert.equal(chat1.modelUsed, false);
  assert.equal(chat1.quotaFeedback.status, "tight");
  assert.equal(chat1.member.quotaStatus, "tight");

  const chat2 = await req("/api/secretary/turn", "POST", {
    projectId: project.id,
    selectedTaskId: task.id,
    message: "重置 @Codex 额度",
    liveUiContext: { commandDock: true },
  });
  assert.equal(chat2.ok, true);
  assert.equal(chat2.quotaFeedback.active, false);
  assert.equal(chat2.member.quotaStatus, undefined);

  // 复原后 Codex 重新高于处于“紧张”状态的 Gemini
  const aff2 = await req(`/api/projects/${project.id}/model-affinity?taskId=${task.id}`);
  assert.equal(aff2.recommendations[0].memberId, mA.id);

  // 3. DELETE /api/members/:id/quota 清除 Gemini 额度
  const delRes = await req(`/api/members/${mB.id}/quota`, "DELETE");
  assert.equal(delRes.quotaFeedback, null);
  assert.equal(delRes.member.quotaStatus, undefined);
  assert.deepEqual((await req("/api/members/quota")).quotaFeedback, []);
});

test("T35 前端控制台成员卡片与设置页正确挂载人工额度反馈控件", () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const memberShortcutsJs = fs.readFileSync(new URL("../web/console/member-and-shortcuts.js", import.meta.url), "utf8");
  assert.match(html, /id="quota-modal"/);
  assert.match(html, /id="q-status"/);
  assert.match(html, /id="q-recover-preset"/);
  assert.match(html, /id="q-recover-at"/);
  assert.match(mainJs, /import\("\/web\/console\/member-and-shortcuts\.js"\)/);
  assert.match(mainJs, /tile-quota qs-/);
  assert.match(mainJs, /openQuotaModal\(m,\s*"card"\)/);
  assert.match(memberShortcutsJs, /settings-quota-select/);
  assert.match(memberShortcutsJs, /\/api\/members\/\$\{encodeURIComponent\(id\)\}\/quota/);
  assert.match(memberShortcutsJs, /openQuotaModal\(m,\s*"settings"\)/);
});
