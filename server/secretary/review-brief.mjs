/**
 * server/secretary/review-brief.mjs — 本地智能助手 3 点实证验收简报生成器
 *
 * 原则：
 * - 仅使用本机小模型（ready / standby / sleeping）；绝不静默把代码 diff 或工程路径发往外部云端 API；
 * - 任何离线、超时或 JSON 畸形时，零报错降级为诚实的确定性实证简报（engine: "local_rules"）；
 * - 严格基于真实客观证据：只要存在 Scope Guard 越界或 verifyCommands 失败，强制钳制 verdict 不可为 "approve"。
 */

import { scrubSecrets } from "../core/protocol.mjs";

const DEFAULT_TIMEOUT_MS = 8500;
const STATUS_TIMEOUT_MS = 2500;

const BRIEF_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "caution", "reject"] },
    points: {
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: { type: "string", maxLength: 140 },
    },
    summary: { type: "string", maxLength: 160 },
  },
  required: ["verdict", "points", "summary"],
};

function timeoutWith(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function cleanText(value, maxLen = 140) {
  return scrubSecrets(String(value ?? "").replace(/\s+/g, " ").trim()).slice(0, maxLen);
}

function formatCostLabel(taskCost) {
  if (!taskCost) return "暂无记账";
  const delta = taskCost.reviewCost || taskCost.delta || {};
  const tokens = Number(delta.totalTokens || 0);
  const cost = Number(delta.cost || 0);
  const symbol = taskCost.symbol || "¥";
  const localCalls = Number(delta.localSecretary?.calls || 0);
  if (!tokens && localCalls > 0) {
    return `0 外部 Token（本机智能助手 ${localCalls} 次，${symbol}0）`;
  }
  if (!tokens) return `0 Token（${symbol}0）`;
  const costStr = cost > 0 && cost < 0.01 ? `${symbol}${cost.toFixed(4)}` : `${symbol}${cost.toFixed(2)}`;
  const warn = taskCost.warning?.active ? " · 已超预算预警" : "";
  return `${tokens.toLocaleString("en-US")} tokens / ${costStr}${warn}`;
}

/**
 * 汇总后台预检（P6.3）的客观风险信号。即使小模型给出乐观结论，
 * 这里的密钥/越界/验证失败也必须能独立将 verdict 钳制为 reject。
 */
function precheckSignals(review = {}) {
  const precheck = review?.precheck || review?.autoprobe || null;
  const checks = precheck?.checks && typeof precheck.checks === "object" ? precheck.checks : {};
  const secretFindings = Array.isArray(checks.secrets?.findings) ? checks.secrets.findings : [];
  const secretCount = Math.max(
    Number.isFinite(Number(checks.secrets?.count)) ? Number(checks.secrets.count) : 0,
    secretFindings.length
  );
  const scopeFiles = Array.isArray(checks.scope?.outOfScopeFiles) ? checks.scope.outOfScopeFiles : [];
  const forbiddenHits = Array.isArray(checks.scope?.forbiddenHits) ? checks.scope.forbiddenHits : [];
  const scopeFailed = Boolean(
    checks.scope?.scopeBlocked ||
    checks.scope?.status === "failed" ||
    scopeFiles.length > 0 ||
    forbiddenHits.length > 0
  );
  const verifyFailed = Boolean(checks.verify?.status === "failed" || checks.verify?.allPassed === false);
  const secretScanFailed = checks.secrets?.status === "failed";
  const status = String(precheck?.status || "idle");
  return {
    precheck,
    status,
    secretCount,
    secretScanFailed,
    scopeFailed,
    verifyFailed,
    topFailed: status === "failed",
    outOfScopeFiles: scopeFiles,
    forbiddenHits,
  };
}

/** 诚实的规则实证简报（同时用作兜底与 verdict 硬边界校验基准） */
export function computeEvidenceVerdict(review = {}) {
  const scopeBlocked = Boolean(review.scopeBlocked || (review.outOfScopeFiles?.length || 0) > 0);
  const verify = review.lastVerify || null;
  const verifyFailed = Boolean(verify && verify.allPassed === false);
  const precheck = precheckSignals(review);
  const hasVerifyCmds = Array.isArray(review.verifyCommands) && review.verifyCommands.length > 0;
  const verifyPassed = Boolean(verify && verify.allPassed === true);
  const changedCount = Array.isArray(review.changedFiles) ? review.changedFiles.length : 0;

  if (
    scopeBlocked ||
    verifyFailed ||
    precheck.secretCount > 0 ||
    precheck.secretScanFailed ||
    precheck.scopeFailed ||
    precheck.verifyFailed ||
    precheck.topFailed
  ) return "reject";
  if (precheck.status === "running") return "caution";
  if ((hasVerifyCmds && !verifyPassed) || changedCount === 0) return "caution";
  return "approve";
}

function clampVerdict(modelVerdict, evidenceVerdict) {
  const allowed = ["approve", "caution", "reject"];
  const picked = allowed.includes(modelVerdict) ? modelVerdict : evidenceVerdict;
  if (evidenceVerdict === "reject") return "reject";
  if (evidenceVerdict === "caution" && picked === "approve") return "caution";
  return picked;
}

export function buildDeterministicReviewBrief(review = {}, { reason = "rules_only" } = {}) {
  const changedFiles = Array.isArray(review.changedFiles) ? review.changedFiles : [];
  const outOfScope = Array.isArray(review.outOfScopeFiles) ? review.outOfScopeFiles : [];
  const totalAdded = Number(review.totalAdded || 0);
  const totalDeleted = Number(review.totalDeleted || 0);
  const verify = review.lastVerify || null;
  const hasVerifyCmds = Array.isArray(review.verifyCommands) && review.verifyCommands.length > 0;
  const verdict = computeEvidenceVerdict(review);
  const precheck = precheckSignals(review);

  const filePreview = changedFiles.slice(0, 3).join("、");
  const point1 = changedFiles.length
    ? `改动事实：共变更 ${changedFiles.length} 个文件（+${totalAdded} / -${totalDeleted}），涉及 ${filePreview}${changedFiles.length > 3 ? ` 等` : ""}。`
    : `改动事实：当前工作区未检测到新增或修改文件（+0 / -0）。`;

  const scopeFiles = outOfScope.length ? outOfScope : precheck.outOfScopeFiles;
  let scopePart = scopeFiles.length
    ? `Scope Guard 红警：越界改动 ${scopeFiles.length} 个文件（${scopeFiles.slice(0, 2).join("、")}）`
    : (precheck.scopeFailed
      ? "Scope Guard 红警：后台预检发现禁区/越界改动"
      : (review.allowedPaths?.length ? `Scope Guard 通过（改动均在白名单路径内）` : `Scope Guard 无越界告警`));
  let verifyPart = "未配置 verifyCommands";
  if (precheck.verifyFailed) {
    verifyPart = "后台预检验证失败";
  } else if (verify) {
    verifyPart = verify.allPassed
      ? `实跑验证全部通过（${verify.passedCount}/${verify.totalCount}，${verify.durationMs}ms）`
      : `实跑验证失败（失败 ${verify.failedCount}/${verify.totalCount} 条命令）`;
  } else if (hasVerifyCmds) {
    verifyPart = `尚有 ${review.verifyCommands.length} 条验证命令未执行`;
  }
  let secretPart = "未运行";
  if (precheck.secretCount > 0) {
    secretPart = `命中 ${precheck.secretCount} 处疑似密钥（已脱敏）`;
  } else if (precheck.secretScanFailed) {
    secretPart = "扫描失败";
  } else if (precheck.status === "running") {
    secretPart = "进行中";
  } else if (precheck.status === "passed" || precheck.status === "failed") {
    secretPart = "未命中";
  }
  const precheckPart =
    precheck.status === "running"
      ? "后台预检进行中"
      : precheck.status === "failed"
        ? "后台预检未通过"
        : precheck.status === "passed"
          ? "后台预检通过"
          : "";
  const point2 = `边界与实证：${scopePart}；${verifyPart}；密钥扫描：${secretPart}${precheckPart ? `；${precheckPart}` : ""}。`;

  const costText = formatCostLabel(review.taskCost);
  const decisionText =
    verdict === "reject"
      ? "建议先打回修复越界、失败测试或密钥风险，暂勿合入"
      : verdict === "caution"
        ? "建议先执行验证命令或核对文件 Diff 后再决定合入"
        : "实证完整，可确认合入主分支";
  const point3 = `验收建议与成本：${decisionText}；本次任务成本 ${costText}。`;

  const summary =
    verdict === "reject"
      ? "存在越界、验证失败、密钥泄露或后台预检异常，阻断直接合入。"
      : verdict === "caution"
        ? "实证尚未完成或仍有待核验项，建议核验后再合入。"
        : `改动 ${changedFiles.length} 个文件且实证通过，建议确认合入。`;

  return {
    ok: true,
    engine: "local_rules",
    reason,
    model: "deterministic-evidence-rules",
    verdict,
    points: [cleanText(point1, 140), cleanText(point2, 140), cleanText(point3, 140)],
    summary: cleanText(summary, 160),
    generatedAt: new Date().toISOString(),
  };
}

export async function generateReviewBriefWithLocalModel({
  provider,
  config,
  review = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const evidenceVerdict = computeEvidenceVerdict(review);

  if (!provider || provider.kind !== "local" || typeof provider.status !== "function" || typeof provider.chat !== "function") {
    return buildDeterministicReviewBrief(review, { reason: "local_model_not_active" });
  }
  if ("ready" in provider && !provider.ready) {
    return buildDeterministicReviewBrief(review, { reason: "local_model_not_installed" });
  }

  const status = await timeoutWith(
    Promise.resolve().then(() => provider.status()).catch(() => ({ ok: false, status: "offline" })),
    STATUS_TIMEOUT_MS,
    { ok: false, status: "offline" }
  );
  const statusName = String(status?.status || "offline");
  if (!status?.ok || !["ready", "standby", "sleeping"].includes(statusName)) {
    return buildDeterministicReviewBrief(review, {
      reason: statusName === "not_installed" ? "local_model_not_installed" : "local_model_offline",
    });
  }

  const det = buildDeterministicReviewBrief(review, { reason: "fact_anchor" });
  const precheck = precheckSignals(review);

  const compactPayload = {
    title: cleanText(review.title, 80),
    goal: cleanText(review.goal, 140),
    changedFilesCount: review.changedFiles?.length || 0,
    totalAdded: Number(review.totalAdded || 0),
    totalDeleted: Number(review.totalDeleted || 0),
    topFiles: (review.fileStats || []).slice(0, 6).map((f) => `${cleanText(f.path, 60)} (+${f.added}/-${f.deleted}${f.outOfScope ? ",越界" : ""})`),
    scopeStatus: review.scopeBlocked || precheck.scopeFailed
      ? `越界红警(${(review.outOfScopeFiles?.length || precheck.outOfScopeFiles.length)}个越界文件)`
      : "白名单合规(0越界)",
    verifyStatus: precheck.verifyFailed && !(review.lastVerify && review.lastVerify.allPassed === false)
      ? "后台预检验证失败"
      : review.lastVerify
      ? (review.lastVerify.allPassed
        ? `已实跑通过(${review.lastVerify.passedCount}/${review.lastVerify.totalCount})`
        : `已实跑失败(失败${review.lastVerify.failedCount}/${review.lastVerify.totalCount})`)
      : (review.verifyCommands?.length ? `尚未执行(${review.verifyCommands.length}条待跑)` : "未配置验证命令"),
    precheckStatus: precheck.status,
    secretScanStatus: precheck.secretCount > 0
      ? `命中${precheck.secretCount}处疑似密钥(已脱敏)`
      : precheck.secretScanFailed
        ? "密钥扫描失败"
        : precheck.status === "idle"
          ? "未运行"
          : precheck.status === "running"
            ? "进行中"
            : "未命中",
    requiredVerdict: evidenceVerdict,
    cost: formatCostLabel(review.taskCost),
  };

  const systemPrompt = [
    "你是 ProjectShow 的本地智能助手审核员。请严格复述并浓缩给定 JSON 中的客观事实，输出 3 条中文验收要点 points：",
    "第1条：改动文件数、增删行数与核心路径（不得把文件数写成行数）；",
    "第2条：严格按 scopeStatus、verifyStatus、precheckStatus 与 secretScanStatus 如实报告（未执行必须写未执行，越界必须写越界，密钥命中必须写已脱敏命中，失败必须写失败）；",
    "第3条：严格按 requiredVerdict（reject=暂勿合入先修复，caution=核验后合入，approve=可确认合入）和 cost 给出建议。",
    "绝不编造任何未发生的验证通过。只输出符合 JSON schema 的对象。",
  ].join("\n");

  const result = await timeoutWith(
    Promise.resolve().then(() => provider.chat(config, {
      structuredInput: true,
      systemPrompt,
      messages: [{ role: "user", content: JSON.stringify(compactPayload) }],
      schema: BRIEF_SCHEMA,
      maxTokens: 320,
      timeoutMs,
    })).catch((err) => ({ ok: false, error: err?.message || "本地模型生成简报异常" })),
    timeoutMs,
    { ok: false, reason: "local_model_timeout" }
  );

  if (!result?.ok) {
    return buildDeterministicReviewBrief(review, {
      reason: result?.reason || "local_model_failed",
    });
  }

  let parsed = null;
  try { parsed = JSON.parse(String(result.reply || "")); } catch {}
  const rawPoints = Array.isArray(parsed?.points)
    ? parsed.points.map((p) => cleanText(p, 140)).filter(Boolean)
    : [];
  if (!parsed || rawPoints.length !== 3) {
    return buildDeterministicReviewBrief(review, { reason: "local_model_invalid_json" });
  }

  const finalVerdict = clampVerdict(parsed.verdict, evidenceVerdict);
  const { points, correctedCount } = reconcileBriefPoints(rawPoints, det.points, review, finalVerdict);

  return {
    ok: true,
    engine: "local_slm",
    model: result.model || "projectshow-qwen3",
    latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
    woke: Boolean(result.local?.woke),
    factGuardCorrected: correctedCount,
    verdict: finalVerdict,
    points,
    summary: correctedCount > 0 ? det.summary : cleanText(parsed.summary || points[2], 160),
    generatedAt: new Date().toISOString(),
  };
}

/** 事实核验护栏：拦截小模型对文件数、越界红警、未执行测试或合入建议的幻觉陈述 */
export function reconcileBriefPoints(modelPoints, factualPoints, review = {}, finalVerdict = "caution") {
  const out = [...modelPoints];
  let correctedCount = 0;

  const changedCount = Array.isArray(review.changedFiles) ? review.changedFiles.length : 0;
  const precheck = precheckSignals(review);
  const scopeBlocked = Boolean(
    review.scopeBlocked ||
    (review.outOfScopeFiles?.length || 0) > 0 ||
    precheck.scopeFailed
  );
  const verify = review.lastVerify || null;
  const verifyFailed = Boolean((verify && verify.allPassed === false) || precheck.verifyFailed);

  // 点 1：若模型把文件数误写成“修改 N 行”或在有改动时声称无改动 / 否认越界
  const p0 = out[0] || "";
  if (
    (changedCount > 0 && /共修改\s*\d+\s*行/.test(p0)) ||
    (changedCount > 0 && !p0.includes(String(changedCount))) ||
    (scopeBlocked && /(没有越界|未越界|无越界|未涉及\s*scope\s*阻止)/i.test(p0))
  ) {
    out[0] = factualPoints[0];
    correctedCount += 1;
  }

  // 点 2：严格核验 Scope Guard 与 verifyCommands 实跑真相
  const p1 = out[1] || "";
  const falseCleanScope = scopeBlocked && /(没有越界|未越界|无越界|均在白名单|白名单合规|scope[^，。；]*通过)/i.test(p1);
  const falseVerifyRan = !verify && !precheck.verifyFailed && /(实际执行了|已执行|验证通过|全部通过|符合预期|实跑通过)/.test(p1);
  const falseVerifyPass = verifyFailed && /(全部通过|验证通过|实跑通过|符合预期)/.test(p1) && !/失败|未通过/.test(p1);
  const falseSecretClean =
    (precheck.secretCount > 0 || precheck.secretScanFailed) &&
    /(没有[^，。；]{0,4}(密钥|凭据|泄露)|无[^，。；]{0,4}(密钥|凭据|泄露)|未发现[^，。；]{0,4}(密钥|凭据|泄露)|密钥[^，。；]*(通过|正常|干净|未命中))/i.test(p1);
  const falsePrecheckPass =
    (precheck.topFailed || precheck.scopeFailed || precheck.verifyFailed || precheck.secretScanFailed) &&
    /后台预检[^，。；]*(通过|正常|完成)/.test(p1) &&
    !/失败|未通过|进行中/.test(p1);
  if (falseCleanScope || falseVerifyRan || falseVerifyPass || falseSecretClean || falsePrecheckPass) {
    out[1] = factualPoints[1];
    correctedCount += 1;
  }

  // 点 3：严格核验 verdict 与文字建议一致性
  const p2 = out[2] || "";
  const falseApproveAdvice =
    finalVerdict !== "approve" &&
    /(建议合入|可以合入|可确认合入|可直接合入)/.test(p2) &&
    !/(暂勿|不要|不建议|阻断|打回|后再|核验后)/.test(p2);
  if (falseApproveAdvice) {
    out[2] = factualPoints[2];
    correctedCount += 1;
  }

  return { points: out, correctedCount };
}
