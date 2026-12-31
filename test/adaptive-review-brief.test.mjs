import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  REVIEW_ADAPTIVE_SCHEMA_VERSION,
  ADAPTIVE_VERDICTS,
  buildReviewAdaptiveSchema,
  resolveAudienceContext,
  computeAdaptiveVerdict,
  computeEvidenceVerdict,
  clampAdaptiveVerdict,
  buildReworkOrder,
  buildReworkDraft,
  buildDeterministicReviewBrief,
  auditAdaptivePoints,
  generateReviewBriefWithLocalModel,
} from "../server/secretary/review-brief.mjs";
import { conforms } from "../server/secretary/plan-schema.mjs";

const contractsJson = JSON.parse(
  fs.readFileSync(new URL("../slm-training/schemas/v2-contracts.json", import.meta.url), "utf8")
);
const v2ReviewContract = contractsJson.contracts["v2.review_adaptive"];

function assertStrictV2Adaptive(envelope, { expectReworkDraft = false } = {}) {
  assert.equal(envelope.schemaVersion, REVIEW_ADAPTIVE_SCHEMA_VERSION);
  assert.ok(["vibe", "hybrid", "pro_dev"].includes(envelope.audienceMode));
  assert.ok(ADAPTIVE_VERDICTS.includes(envelope.verdict));
  assert.equal(typeof envelope.headline, "string");
  assert.ok(envelope.headline.length > 0 && Array.from(envelope.headline).length <= 120);
  assert.ok(Array.isArray(envelope.points) && envelope.points.length >= 2 && envelope.points.length <= 4);
  for (const pt of envelope.points) {
    assert.equal(typeof pt, "string");
    assert.ok(pt.length > 0 && Array.from(pt).length <= 180);
  }
  assert.equal(envelope.evidenceGrounded, true);

  // Align strictly with slm-training/schemas/v2-contracts.json required & allowed keys
  for (const reqKey of v2ReviewContract.required) {
    assert.ok(Object.hasOwn(envelope, reqKey), `missing required v2.review_adaptive field: ${reqKey}`);
  }
  const allowedKeys = new Set(Object.keys(v2ReviewContract.properties));
  for (const key of Object.keys(envelope)) {
    assert.ok(allowedKeys.has(key), `unexpected extra field in v2.review_adaptive: ${key}`);
  }
  if (expectReworkDraft) {
    assert.equal(typeof envelope.reworkDraft, "string");
    assert.ok(envelope.reworkDraft.length > 0 && Array.from(envelope.reworkDraft).length <= 240);
  } else {
    assert.equal(envelope.reworkDraft, undefined);
  }

  // Must also pass plan-schema.mjs conforms() for local-slm constrained decoding
  const runtimeSchema = buildReviewAdaptiveSchema({ includeReworkDraft: Boolean(envelope.reworkDraft) });
  assert.equal(conforms(envelope, runtimeSchema), true, "envelope must conform to local-slm runtime schema");
}

test("T7 按 technicalDepth 自适应输出 vibe / hybrid / pro_dev 且严格对齐 v2.review_adaptive 契约", () => {
  const cleanReview = {
    title: "登录态刷新改造",
    goal: "改用 HttpOnly Cookie 刷新登录态",
    changedFiles: ["server/auth/cookie.mjs", "web/api/interceptor.js"],
    fileStats: [
      { path: "server/auth/cookie.mjs", added: 60, deleted: 10 },
      { path: "web/api/interceptor.js", added: 24, deleted: 9 },
    ],
    totalAdded: 84,
    totalDeleted: 19,
    allowedPaths: ["server/auth/**", "web/api/**"],
    scopeBlocked: false,
    verifyCommands: ["npm test"],
    lastVerify: { allPassed: true, passedCount: 42, failedCount: 0, totalCount: 42, durationMs: 310 },
    precheck: { status: "passed", checks: { verify: { status: "passed", allPassed: true }, scope: { status: "passed" }, secrets: { status: "passed", findings: [] } } },
  };

  assert.deepEqual(resolveAudienceContext({}, { technicalDepth: 0.15 }), { technicalDepth: 0.15, audienceMode: "vibe" });
  assert.deepEqual(resolveAudienceContext({}, { technicalDepth: 0.5 }), { technicalDepth: 0.5, audienceMode: "hybrid" });
  assert.deepEqual(resolveAudienceContext({}, { technicalDepth: 0.88 }), { technicalDepth: 0.88, audienceMode: "pro_dev" });

  const vibeBrief = buildDeterministicReviewBrief(cleanReview, { technicalDepth: 0.15 });
  assert.equal(vibeBrief.audienceMode, "vibe");
  assert.equal(vibeBrief.adaptiveVerdict, "approve_ready");
  assert.equal(vibeBrief.verdict, "approve");
  assertStrictV2Adaptive(vibeBrief.adaptive, { expectReworkDraft: false });
  assert.doesNotMatch(vibeBrief.points[0], /server\/auth\/cookie\.mjs|\+84/);
  assert.match(vibeBrief.headline, /顺利完成|全部通过/);

  const proBrief = buildDeterministicReviewBrief(cleanReview, { technicalDepth: 0.88 });
  assert.equal(proBrief.audienceMode, "pro_dev");
  assert.equal(proBrief.adaptiveVerdict, "approve_ready");
  assert.equal(proBrief.verdict, "approve");
  assertStrictV2Adaptive(proBrief.adaptive, { expectReworkDraft: false });
  assert.match(proBrief.points[0], /server\/auth\/cookie\.mjs/);
  assert.match(proBrief.points[0], /\+84\s*\/\s*-19/);
  assert.match(proBrief.points[1], /42\/42/);
});

test("T7 严守无证据禁判通过门禁：无验证输出、无代码改动或预检进行中均强制阻断 approve_ready", async () => {
  // 1) 有改动但 verifyOutput 为空且未配置 verifyCommands：依然禁止 approve_ready！
  const noVerifyReview = {
    title: "计费逻辑调整",
    changedFiles: ["server/billing/calc.mjs"],
    totalAdded: 45,
    totalDeleted: 12,
    scopeBlocked: false,
    verifyCommands: [],
    lastVerify: null,
  };
  assert.equal(computeAdaptiveVerdict(noVerifyReview), "needs_evidence");
  assert.equal(computeEvidenceVerdict(noVerifyReview), "caution");
  assert.equal(clampAdaptiveVerdict("approve_ready", "needs_evidence"), "needs_evidence");
  assert.equal(clampAdaptiveVerdict("approve", "needs_evidence"), "needs_evidence");

  const detNoVerify = buildDeterministicReviewBrief(noVerifyReview, { technicalDepth: 0.85 });
  assert.equal(detNoVerify.adaptiveVerdict, "needs_evidence");
  assert.equal(detNoVerify.verdict, "caution");
  assertStrictV2Adaptive(detNoVerify.adaptive, { expectReworkDraft: true });
  assert.match(detNoVerify.reworkDraft, /server\/billing\/calc\.mjs|测试/);

  // 2) 无任何文件改动：禁止 approve_ready
  const emptyDiffReview = {
    title: "空改动",
    changedFiles: [],
    totalAdded: 0,
    totalDeleted: 0,
    lastVerify: { allPassed: true, passedCount: 1, failedCount: 0, totalCount: 1, durationMs: 12 },
  };
  assert.equal(computeAdaptiveVerdict(emptyDiffReview), "needs_evidence");
  assert.equal(computeEvidenceVerdict(emptyDiffReview), "caution");

  // 3) 即使本地模型在无测试证据时幻觉输出 approve_ready，门禁必须钳制为 needs_evidence 并纠偏幻觉要点
  const hallucinatingProvider = {
    kind: "local",
    ready: true,
    status: async () => ({ ok: true, status: "ready" }),
    chat: async () => ({
      ok: true,
      model: "projectshow-qwen3",
      latencyMs: 55,
      reply: JSON.stringify({
        schemaVersion: "v2.review_adaptive",
        audienceMode: "vibe",
        verdict: "approve_ready",
        headline: "全部通过，可以放心合入",
        points: [
          "计费功能已经顺利完成并整理完毕。",
          "所有单元测试全部通过，没有任何问题。",
          "建议合入主分支。",
        ],
        evidenceGrounded: true,
      }),
    }),
  };
  const guarded = await generateReviewBriefWithLocalModel({
    provider: hallucinatingProvider,
    config: {},
    review: noVerifyReview,
    technicalDepth: 0.2,
  });
  assert.equal(guarded.engine, "local_slm");
  assert.equal(guarded.adaptiveVerdict, "needs_evidence");
  assert.equal(guarded.verdict, "caution");
  assert.equal(guarded.factGuardCorrected, 2, "only the 2 hallucinated points should be corrected; honest point 0 stays intact");
  assert.equal(guarded.points[0], "计费功能已经顺利完成并整理完毕。");
  assertStrictV2Adaptive(guarded.adaptive, { expectReworkDraft: true });
});

test("T7 取消粗暴覆写：诚实的 Vibe 白话表述即使未复述原始文件数字也必须原样保留", async () => {
  const cleanReview = {
    title: "首页按钮与登录续期",
    changedFiles: ["server/auth/cookie.mjs", "web/api/interceptor.js"],
    totalAdded: 84,
    totalDeleted: 19,
    scopeBlocked: false,
    verifyCommands: ["npm test"],
    lastVerify: { allPassed: true, passedCount: 42, failedCount: 0, totalCount: 42, durationMs: 280 },
  };

  let capturedSchema = null;
  let capturedPayload = null;
  const honestVibeProvider = {
    kind: "local",
    ready: true,
    status: async () => ({ ok: true, status: "ready" }),
    chat: async (_cfg, options) => {
      capturedSchema = options.schema;
      capturedPayload = JSON.parse(options.messages[0].content);
      return {
        ok: true,
        model: "projectshow-qwen3",
        latencyMs: 68,
        reply: JSON.stringify({
          schemaVersion: "v2.review_adaptive",
          audienceMode: "vibe",
          verdict: "approve_ready",
          headline: "登录续期功能已顺利完成，自动检查全部通过",
          points: [
            "本次按计划完成了登录凭证安全升级与断线自动续期。",
            "安全检查与改动范围检查均无异常，未波及无关功能。",
            "自动化验证全部通过，可以放心确认合入。",
          ],
          evidenceGrounded: true,
        }),
      };
    },
  };

  const brief = await generateReviewBriefWithLocalModel({
    provider: honestVibeProvider,
    config: {},
    review: cleanReview,
    technicalDepth: 0.15,
  });

  assert.equal(capturedPayload.audienceMode, "vibe");
  assert.equal(capturedPayload.technicalDepth, 0.15);
  assert.equal(capturedSchema.properties.schemaVersion.enum[0], "v2.review_adaptive");
  assert.equal(brief.engine, "local_slm");
  assert.equal(brief.factGuardCorrected, 0, "honest vibe brief without raw digits must NOT be bluntly overwritten");
  assert.equal(brief.headline, "登录续期功能已顺利完成，自动检查全部通过");
  assert.equal(brief.points[0], "本次按计划完成了登录凭证安全升级与断线自动续期。");
  assertStrictV2Adaptive(brief.adaptive, { expectReworkDraft: false });

  // 单点纠偏时也应保留诚实的 headline 与其余诚实要点
  const { points, correctedCount } = auditAdaptivePoints(
    [
      "登录凭证安全升级已落地。",
      "边界检查正常。",
      "可放心合入。",
    ],
    ["anchor0", "anchor1", "anchor2"],
    cleanReview,
    "approve_ready"
  );
  assert.equal(correctedCount, 0);
  assert.equal(points[0], "登录凭证安全升级已落地。");
});

test("T7 一键草拟返工单：覆盖越界、脱敏密钥与测试失败，不泄露明文凭据且保留模型合理返工草稿", async () => {
  const fakeSecret = ["ghp", "zA7x".repeat(9)].join("_");
  const riskyReview = {
    title: "权限模块修复",
    changedFiles: ["server/auth.mjs", "README.md"],
    outOfScopeFiles: ["README.md"],
    scopeBlocked: true,
    totalAdded: 18,
    totalDeleted: 4,
    verifyCommands: ["npm test"],
    lastVerify: {
      allPassed: false,
      passedCount: 0,
      failedCount: 1,
      totalCount: 1,
      durationMs: 90,
      results: [{ command: "npm test", ok: false, exitCode: 1 }],
    },
    precheck: {
      status: "failed",
      checks: {
        scope: { status: "failed", outOfScopeFiles: ["README.md"], forbiddenHits: [] },
        secrets: {
          status: "failed",
          count: 1,
          findings: [{ path: "server/auth.mjs", line: 12, kind: "github_token", redacted: "ghp_***REDACTED***" }],
        },
        verify: { status: "failed", allPassed: false },
      },
    },
  };

  assert.equal(computeAdaptiveVerdict(riskyReview), "blocked_by_risk");
  const proOrder = buildReworkOrder(riskyReview, { technicalDepth: 0.9 });
  assert.ok(proOrder.tags.includes("越界修改"));
  assert.ok(proOrder.tags.includes("敏感信息泄露"));
  assert.ok(proOrder.tags.includes("测试未通过"));
  assert.match(proOrder.draft, /README\.md/);
  assert.match(proOrder.draft, /npm test/);
  assert.ok(Array.from(proOrder.draft).length <= 240);

  const vibeDraft = buildReworkDraft(riskyReview, { technicalDepth: 0.1 });
  assert.ok(vibeDraft && Array.from(vibeDraft).length <= 240);
  assert.match(vibeDraft, /允许范围|密钥|自动检查/);

  // 若本地模型输出合理返工草稿（含待脱敏凭据），应保留其草稿并彻底擦除敏感值
  const reworkProvider = {
    kind: "local",
    ready: true,
    status: async () => ({ ok: true, status: "ready" }),
    chat: async () => ({
      ok: true,
      model: "projectshow-qwen3",
      latencyMs: 72,
      reply: JSON.stringify({
        schemaVersion: "v2.review_adaptive",
        audienceMode: "pro_dev",
        verdict: "blocked_by_risk",
        headline: "越界修改与疑似密钥阻断合入，且 npm test 失败",
        points: [
          "Diff 涉及 server/auth.mjs 与越界文件 README.md（+18/-4）。",
          "Scope Guard 拦截越界文件 README.md，密钥扫描在 server/auth.mjs 命中疑似密钥，npm test 失败。",
          "暂勿合入，建议直接发送返工单清理越界文件、移除凭据并修通测试。",
        ],
        evidenceGrounded: true,
        reworkDraft: `请回滚 README.md，移除 server/auth.mjs 中的 ${fakeSecret}，并修复 npm test 失败用例。`,
      }),
    }),
  };

  const brief = await generateReviewBriefWithLocalModel({
    provider: reworkProvider,
    config: {},
    review: riskyReview,
    technicalDepth: 0.9,
  });
  assert.equal(brief.adaptiveVerdict, "blocked_by_risk");
  assert.equal(brief.verdict, "reject");
  assert.equal(brief.factGuardCorrected, 0);
  assert.match(brief.reworkDraft, /回滚 README\.md/);
  assert.ok(!JSON.stringify(brief).includes(fakeSecret), "raw secret must never leak in brief or reworkDraft");
  assertStrictV2Adaptive(brief.adaptive, { expectReworkDraft: true });
});

test("T7 验证记录必须覆盖当前轮次和完整契约，汇总与明细不能矛盾", () => {
  const review = { changedFiles: ["a"], runId: "current", verifyCommands: ["test"] };
  const pass = { allPassed: true, totalCount: 1, passedCount: 1, results: [{ command: "test", ok: true }] };
  for (const patch of [{ partial: true }, { aborted: true }, { runId: "old" }, { totalCount: 0, passedCount: 0 },
    { results: [] }, { results: [{ command: "old", ok: true }] }, { passedCount: 0 }]) {
    const brief = buildDeterministicReviewBrief({ ...review, lastVerify: { ...pass, ...patch } });
    assert.equal(brief.adaptiveVerdict, "needs_evidence");
    assert.doesNotMatch(brief.points.join(""), /验证全部通过/);
  }
  for (const patch of [{ failedCount: 1 }, { results: [{ command: "test", ok: false }] }]) {
    assert.equal(computeAdaptiveVerdict({ ...review, lastVerify: { ...pass, ...patch } }), "needs_rework");
  }
  const precheck = { status: "passed", checks: { verify: { status: "passed", ...pass } } };
  assert.equal(computeAdaptiveVerdict({ ...review, precheck }), "approve_ready");
  precheck.checks.verify.results = [];
  assert.equal(computeAdaptiveVerdict({ ...review, precheck }), "needs_evidence");
  const running = buildDeterministicReviewBrief({ ...review, lastVerify: pass, precheck: { status: "running" } });
  assert.match(running.reworkDraft, /等待后台预检/);
  assert.equal(computeAdaptiveVerdict({ ...review, changedFiles: [""], lastVerify: pass }), "needs_evidence");
});
