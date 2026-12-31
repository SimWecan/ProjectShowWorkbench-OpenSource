/**
 * server/secretary/review-brief.mjs — 本地智能助手双人群自适应实证审核简报（v2.review_adaptive）
 *
 * 原则：
 * - 仅使用本机小模型（ready / standby / sleeping）；绝不静默把代码 diff 或工程路径发往外部云端 API；
 * - 按 technicalDepth 输出 v2.review_adaptive（vibe 白话进度 / hybrid 均衡 / pro_dev 文件 Diff 与测试实证）；
 * - 取消粗暴覆写：诚实且与客观事实不冲突的模型表述原样保留，仅在检测到事实幻觉或越界/测试/密钥矛盾时定点纠偏；
 * - 严守无证据禁判通过门禁：无实跑通过验证证据或无改动文件时，强制禁止 approve_ready / approve；
 * - 非 approve_ready 时支持一键草拟返工单（reworkDraft <= 240 字 + 结构化 reworkOrder）。
 */

import { scrubSecrets } from "../core/protocol.mjs";
import { getContractSystemPrompt } from "./contract-prompts.mjs";
import { productionPayload } from "./contract-payloads.mjs";
import { conforms } from "./plan-schema.mjs";
import { audienceForTechnicalDepth } from "./relative-value.mjs";

const DEFAULT_TIMEOUT_MS = 8500;
const STATUS_TIMEOUT_MS = 2500;

export const REVIEW_ADAPTIVE_SCHEMA_VERSION = "v2.review_adaptive";
export const AUDIENCE_MODES = Object.freeze(["vibe", "hybrid", "pro_dev"]);
export const ADAPTIVE_VERDICTS = Object.freeze([
  "approve_ready",
  "needs_rework",
  "needs_evidence",
  "blocked_by_risk",
]);

const VERDICT_SEVERITY = Object.freeze({
  approve_ready: 0,
  needs_evidence: 1,
  needs_rework: 2,
  blocked_by_risk: 3,
});

export function buildReviewAdaptiveSchema({ includeReworkDraft = false } = {}) {
  const properties = {
    schemaVersion: { type: "string", enum: [REVIEW_ADAPTIVE_SCHEMA_VERSION] },
    audienceMode: { type: "string", enum: [...AUDIENCE_MODES] },
    verdict: { type: "string", enum: [...ADAPTIVE_VERDICTS] },
    headline: { type: "string", maxLength: 120 },
    points: {
      type: "array",
      minItems: 2,
      maxItems: 4,
      items: { type: "string", maxLength: 180 },
    },
    evidenceGrounded: { type: "boolean" },
    ...(includeReworkDraft ? { reworkDraft: { type: "string", maxLength: 240 } } : {}),
  };
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
  };
}

export const REVIEW_ADAPTIVE_SCHEMA = buildReviewAdaptiveSchema({ includeReworkDraft: true });

function timeoutWith(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function cleanText(value, maxLen = 180) {
  return scrubSecrets(String(value ?? "").replace(/\s+/g, " ").trim()).slice(0, maxLen);
}

function clampDepth(value, fallback = 0.5) {
  if (value === null || value === undefined || value === "") return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? Math.min(1, Math.max(0, num)) : fallback;
}

export function resolveAudienceContext(review = {}, options = {}) {
  const rawDepth =
    options.technicalDepth ??
    review?.technicalDepth ??
    options.behaviorProfile?.technicalDepth ??
    review?.behaviorProfile?.technicalDepth;
  const technicalDepth = Number(clampDepth(rawDepth, 0.5).toFixed(4));
  const explicitMode = options.audienceMode ?? review?.audienceMode;
  const audienceMode = AUDIENCE_MODES.includes(explicitMode)
    ? explicitMode
    : audienceForTechnicalDepth(technicalDepth);
  return { technicalDepth, audienceMode };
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
 * 这里的密钥/越界/验证失败也必须能独立阻断合入。
 */
// 单条重跑也会写入 lastVerify，成功的子集不能代表整份任务契约。
function failed(run) {
  return run?.allPassed === false || run?.failedCount > 0 ||
    (Array.isArray(run?.results) && run.results.some(r => r?.ok === false || r?.exitCode > 0));
}

function complete(run, commands) {
  if (run?.allPassed !== true || run.aborted || run.partial || failed(run)) return false;
  const { totalCount, passedCount, results } = run;
  if (!Number.isInteger(totalCount) || totalCount < Math.max(1, commands.length) || passedCount !== totalCount) return false;
  if (results === undefined) return true; // 兼容只持久化计数的历史快照
  return Array.isArray(results) && results.length === totalCount &&
    results.every((r, i) => r?.ok === true && (r.exitCode == null || r.exitCode === 0) &&
      (!commands.length || r.command === commands[i]));
}

function precheckSignals(review, commands) {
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
  const verifyFailed = Boolean(checks.verify?.status === "failed" || failed(checks.verify));
  const verifyPassed = Boolean(checks.verify?.status === "passed" && complete(checks.verify, commands));
  const secretScanFailed = checks.secrets?.status === "failed";
  const status = String(precheck?.status || "idle");
  return {
    precheck,
    checks,
    status,
    secretFindings,
    secretCount,
    secretScanFailed,
    scopeFailed,
    verifyFailed,
    verifyPassed,
    topFailed: status === "failed",
    outOfScopeFiles: scopeFiles,
    forbiddenHits,
  };
}

function evaluateReviewEvidence(review = {}) {
  const changedFiles = Array.isArray(review.changedFiles) ? review.changedFiles.filter(p => typeof p === "string" && p.trim()) : [];
  const outOfScopeFiles = Array.isArray(review.outOfScopeFiles) ? review.outOfScopeFiles : [];
  const forbiddenHits = Array.isArray(review.forbiddenHits) ? review.forbiddenHits : [];
  const totalAdded = Number(review.totalAdded || 0);
  const totalDeleted = Number(review.totalDeleted || 0);
  const last = review.lastVerify;
  const verify = review.runId && last?.runId && last.runId !== review.runId ? null : last;
  const verifyCommands = Array.isArray(review.verifyCommands) ? review.verifyCommands : [];
  const precheck = precheckSignals(review, verifyCommands);

  const scopeFiles = [...new Set([...outOfScopeFiles, ...precheck.outOfScopeFiles])];
  const allForbidden = [...new Set([...forbiddenHits, ...precheck.forbiddenHits])];
  const scopeRisk = Boolean(review.scopeBlocked || scopeFiles.length > 0 || allForbidden.length > 0 || precheck.scopeFailed);
  const secretRisk = Boolean(precheck.secretCount > 0 || precheck.secretScanFailed);
  const verifyFailed = failed(verify) || precheck.verifyFailed;
  const verified = verify || (precheck.status === "passed" && precheck.verifyPassed ? precheck.checks.verify : null);
  const verifyPassed = !verifyFailed && complete(verified, verifyCommands);
  const failedCommands = Array.isArray(verify?.results)
    ? verify.results.filter((r) => r && r.ok === false).map((r) => cleanText(r.command, 64)).filter(Boolean)
    : [];

  return {
    changedFiles,
    changedCount: changedFiles.length,
    totalAdded,
    totalDeleted,
    totalLines: totalAdded + totalDeleted,
    scopeFiles,
    forbiddenHits: allForbidden,
    scopeRisk,
    secretRisk,
    riskBlocked: scopeRisk || secretRisk,
    verify: verified,
    verifyCommands,
    hasVerifyCmds: verifyCommands.length > 0,
    verifyFailed,
    verifyPassed,
    failedCommands,
    precheck,
    precheckRunning: ["running", "pending"].includes(precheck.status) ||
      Object.values(precheck.checks).some(c => ["pending", "running"].includes(c?.status)),
  };
}

/** 严格基于客观实证的四态判定（无证据禁判 approve_ready） */
export function computeAdaptiveVerdict(review = {}) {
  const ev = evaluateReviewEvidence(review);
  if (ev.riskBlocked) return "blocked_by_risk";
  if (ev.verifyFailed || ev.precheck.topFailed) return "needs_rework";
  if (ev.precheckRunning || ev.changedCount === 0 || !ev.verifyPassed) return "needs_evidence";
  return "approve_ready";
}

export function mapAdaptiveToLegacyVerdict(adaptiveVerdict) {
  if (adaptiveVerdict === "blocked_by_risk" || adaptiveVerdict === "needs_rework") return "reject";
  if (adaptiveVerdict === "needs_evidence") return "caution";
  return "approve";
}

/** 兼容旧调用方的三态证据判定（统一收敛自四态门禁） */
export function computeEvidenceVerdict(review = {}) {
  return mapAdaptiveToLegacyVerdict(computeAdaptiveVerdict(review));
}

function normalizeModelAdaptiveVerdict(rawVerdict, fallback) {
  if (ADAPTIVE_VERDICTS.includes(rawVerdict)) return rawVerdict;
  if (rawVerdict === "approve") return "approve_ready";
  if (rawVerdict === "caution") return "needs_evidence";
  if (rawVerdict === "reject") return fallback === "blocked_by_risk" ? "blocked_by_risk" : "needs_rework";
  return fallback;
}

export function clampAdaptiveVerdict(modelVerdict, evidenceVerdict) {
  const picked = normalizeModelAdaptiveVerdict(modelVerdict, evidenceVerdict);
  if (evidenceVerdict === "blocked_by_risk") return "blocked_by_risk";
  if (evidenceVerdict === "needs_rework") {
    return picked === "blocked_by_risk" ? "blocked_by_risk" : "needs_rework";
  }
  if (evidenceVerdict === "needs_evidence") {
    return VERDICT_SEVERITY[picked] >= VERDICT_SEVERITY.needs_evidence ? picked : "needs_evidence";
  }
  return picked;
}

/** 根据真实客观阻断项一键草拟返工单（含结构化标签与 <=240 字可直接派发文本） */
export function buildReworkOrder(review = {}, options = {}) {
  const ev = evaluateReviewEvidence(review);
  const adaptiveVerdict = options.adaptiveVerdict || computeAdaptiveVerdict(review);
  if (adaptiveVerdict === "approve_ready") return null;

  const { audienceMode } = resolveAudienceContext(review, options);
  const tags = [];
  const actions = [];

  if (ev.scopeRisk) {
    tags.push("越界修改");
    const paths = ev.scopeFiles.slice(0, 3).map((p) => cleanText(p, 52));
    if (audienceMode === "vibe") {
      actions.push(paths.length ? `撤回允许范围之外的 ${ev.scopeFiles.length} 处文件改动，只保留本任务目标改动` : "清理超出任务边界的文件改动");
    } else {
      actions.push(paths.length
        ? `回滚越界文件（${paths.join("、")}${ev.scopeFiles.length > 3 ? " 等" : ""}），仅保留 allowedPaths 内改动`
        : "清理 Scope Guard 越界或禁区改动");
    }
  }

  if (ev.secretRisk) {
    tags.push("敏感信息泄露");
    const secretPaths = [...new Set(ev.precheck.secretFindings.map((f) => cleanText(f?.path, 48)).filter(Boolean))].slice(0, 2);
    if (audienceMode === "vibe") {
      actions.push("移除代码中疑似写死的密钥或凭据，改用环境变量或安全凭据库");
    } else {
      actions.push(secretPaths.length
        ? `清理 ${secretPaths.join("、")} 中命中的 ${ev.precheck.secretCount || secretPaths.length} 处疑似密钥（严禁硬编码凭据）`
        : "排查并移除密钥扫描命中的敏感凭据后重新扫描");
    }
  }

  if (ev.verifyFailed) {
    tags.push("测试未通过");
    if (audienceMode === "vibe") {
      actions.push("修复导致自动检查失败的问题并重新验证通过");
    } else {
      const cmdStr = ev.failedCommands.slice(0, 2).join(" / ");
      actions.push(cmdStr
        ? `修复失败验证命令（${cmdStr}）并重跑输出全绿实证`
        : "定位失败用例并重新实跑 verifyCommands 至全部通过");
    }
  } else if (ev.changedCount === 0) {
    tags.push("功能未达标");
    actions.push(audienceMode === "vibe"
      ? "当前尚未检测到实际改动，请完成目标修改后再提交验收"
      : "当前工作区无有效代码 Diff，请在允许路径内落盘改动并附验证输出");
  } else if (!ev.verifyPassed) {
    tags.push("补充验证证据");
    const cmds = ev.verifyCommands.slice(0, 2).map((c) => cleanText(c, 48)).join(" / ");
    const files = ev.changedFiles.slice(0, 2).map((p) => cleanText(p, 48)).join("、");
    if (audienceMode === "vibe") {
      actions.push("请补跑自动检查或单元测试，确认改动没有引入回归后再提交验收");
    } else if (cmds) {
      actions.push(`请实跑验证命令（${cmds}）并回传完整通过输出`);
    } else {
      actions.push(files
        ? `请针对 ${files} 的本次改动补充并运行自动化测试，回传完整验证输出`
        : "请补充可复现的验证测试输出后再进入合入审批");
    }
  }

  if (!actions.length) {
    tags.push("补充验证证据");
    actions.push(ev.precheckRunning ? "等待后台预检结束，再核对结果" : "核对审核意见并附复验结果");
  }
  const prefix = audienceMode === "vibe" ? "请按以下要点返工修改：" : "请基于当前隔离 Worktree 完成返工：";
  const draft = cleanText(`${prefix}${actions.join("；")}。`, 240);
  return {
    tags: [...new Set(tags)],
    reason: draft,
    draft,
  };
}

export function buildReworkDraft(review = {}, options = {}) {
  return buildReworkOrder(review, options)?.draft || null;
}

function buildAudienceSections(review, ev, adaptiveVerdict, audienceMode) {
  const title = cleanText(review.title || "当前任务", 40);
  const costText = formatCostLabel(review.taskCost);
  const fileStats = Array.isArray(review.fileStats) ? review.fileStats : [];

  const scopePart = ev.scopeFiles.length
    ? `Scope Guard 红警：越界改动 ${ev.scopeFiles.length} 个文件（${ev.scopeFiles.slice(0, 2).join("、")}）`
    : (ev.scopeRisk
      ? "Scope Guard 红警：后台预检发现禁区/越界改动"
      : (review.allowedPaths?.length ? "Scope Guard 通过（改动均在白名单路径内）" : "Scope Guard 无越界告警"));

  let verifyPart = "尚未执行验证命令（无通过实证）";
  if (ev.verifyFailed) {
    verifyPart = ev.precheck.verifyFailed ? "后台预检验证失败" : "实跑验证失败，请检查失败明细";
  } else if (ev.verifyPassed) {
    const timing = Number.isFinite(ev.verify.durationMs) ? "，" + ev.verify.durationMs + "ms" : "";
    verifyPart = `实跑验证全部通过（${ev.verify.passedCount}/${ev.verify.totalCount}${timing}）`;
  } else if (ev.verify || ev.hasVerifyCmds) {
    verifyPart = "尚未取得全部验证命令的通过实证";
  }

  let secretPart = "未运行";
  if (ev.precheck.secretCount > 0) secretPart = `命中 ${ev.precheck.secretCount} 处疑似密钥（已脱敏）`;
  else if (ev.precheck.secretScanFailed) secretPart = "扫描失败";
  else if (ev.precheckRunning) secretPart = "进行中";
  else if (ev.precheck.status === "passed" || ev.precheck.status === "failed") secretPart = "未命中";

  const precheckPart =
    ev.precheckRunning ? "后台预检进行中"
      : ev.precheck.status === "failed" ? "后台预检未通过"
        : ev.precheck.status === "passed" ? "后台预检通过"
          : "";

  if (audienceMode === "vibe") {
    const headline =
      adaptiveVerdict === "blocked_by_risk"
        ? `「${title}」存在安全或越界风险，已暂停合入`
        : adaptiveVerdict === "needs_rework"
          ? `「${title}」自动检查未通过，建议先返工修复`
          : adaptiveVerdict === "needs_evidence"
            ? (ev.changedCount === 0
              ? `「${title}」暂未检测到实际改动，请先核实产出`
              : ev.precheckRunning
                ? `「${title}」后台检查进行中，请稍候确认`
                : `「${title}」已完成修改，但缺少测试验证证据，暂勿直接合入`)
            : `「${title}」已顺利完成，自动检查通过`;

    const p1 = ev.changedCount > 0
      ? `进度概况：本次共更新 ${ev.changedCount} 个相关文件，任务主要改动已落地。`
      : "进度概况：目前还没有检测到实际的新增或修改文件，请先确认 AI 是否已完成落盘。";

    const vibeRisks = [];
    if (ev.scopeRisk) vibeRisks.push(`触碰了任务允许范围之外的 ${ev.scopeFiles.length || 1} 处文件（越界风险）`);
    if (ev.secretRisk) vibeRisks.push(`安全扫描命中 ${ev.precheck.secretCount || 1} 处疑似密钥（已脱敏）`);
    if (ev.verifyFailed) vibeRisks.push(`自动验证失败（${ev.verify?.failedCount || 1}/${ev.verify?.totalCount || 1} 项未通过）`);
    else if (ev.precheckRunning) vibeRisks.push("后台安全与验证检查仍在运行中");
    else if (!ev.verifyPassed) vibeRisks.push("尚未拿到通过的自动测试证据，无法确认未引入问题");

    const p2 = vibeRisks.length
      ? `安全与检查：${vibeRisks.join("；")}。`
      : `安全与检查：未发现越界，密钥扫描${secretPart}，全部 ${ev.verify?.passedCount || 1} 项自动验证已通过。`;

    const vibeAdvice =
      adaptiveVerdict === "blocked_by_risk"
        ? "暂勿合入，建议直接点击下方返工单清理越界或密钥风险"
        : adaptiveVerdict === "needs_rework"
          ? "暂勿合入，建议用一键返工单让 AI 修好失败项后再验收"
          : adaptiveVerdict === "needs_evidence"
            ? "暂勿直接合入，请先补跑验证检查拿到通过结果后再确认"
            : "可以放心确认合入主分支";
    const p3 = `操作建议：${vibeAdvice}；本次任务消耗 ${costText}。`;

    return {
      headline: cleanText(headline, 120),
      points: [cleanText(p1, 180), cleanText(p2, 180), cleanText(p3, 180)],
      summary: cleanText(headline, 160),
    };
  }

  if (audienceMode === "pro_dev") {
    const detailedFiles = fileStats.length
      ? fileStats.slice(0, 3).map((f) => `${cleanText(f.path, 42)}(+${f.added || 0}/-${f.deleted || 0})`).join("、")
      : ev.changedFiles.slice(0, 3).join("、");

    const headline =
      adaptiveVerdict === "blocked_by_risk"
        ? `门禁阻断：${ev.scopeRisk ? `越界 ${ev.scopeFiles.length || 1} 文件` : ""}${ev.scopeRisk && ev.secretRisk ? " + " : ""}${ev.secretRisk ? `密钥扫描命中 ${ev.precheck.secretCount || 1} 处` : ""}`
        : adaptiveVerdict === "needs_rework"
          ? `verifyCommands 实跑失败（${ev.verify?.failedCount || 1}/${ev.verify?.totalCount || 1}），阻断合入并建议返工`
          : adaptiveVerdict === "needs_evidence"
            ? (ev.changedCount === 0
              ? "工作区无有效 Diff（+0/-0），门禁禁止直接判通过"
              : "缺少实跑验证通过证据，门禁禁止直接判通过")
            : `改动收敛于 ${ev.changedCount} 个文件（+${ev.totalAdded}/-${ev.totalDeleted}），通过全部验证与门禁`;

    const p1 = ev.changedCount > 0
      ? `Diff 实证：变更 ${ev.changedCount} 个文件（+${ev.totalAdded} / -${ev.totalDeleted}），涉及 ${detailedFiles}${ev.changedCount > 3 ? " 等" : ""}。`
      : "Diff 实证：工作区相对基线无文件变更（+0 / -0）。";

    const p2 = `门禁与验证：${scopePart}；${verifyPart}；密钥扫描：${secretPart}${precheckPart ? `；${precheckPart}` : ""}。`;

    const proAdvice =
      adaptiveVerdict === "blocked_by_risk"
        ? "暂勿合入，需先清理越界路径/敏感凭据（可直接使用返工单）"
        : adaptiveVerdict === "needs_rework"
          ? "暂勿合入，需修复失败命令并重跑验证（可直接使用返工单）"
          : adaptiveVerdict === "needs_evidence"
            ? "暂勿直接合入，需补跑 verifyCommands 或单元测试取得通过实证"
            : "Diff 与验证实证齐备，可确认合入主分支";
    const p3 = `合入决策与成本：${proAdvice}；成本 ${costText}。`;

    return {
      headline: cleanText(headline, 120),
      points: [cleanText(p1, 180), cleanText(p2, 180), cleanText(p3, 180)],
      summary: cleanText(headline, 160),
    };
  }

  // hybrid（默认均衡视角：兼容原有清晰 3 点实证表达 + 补齐无证据门禁）
  const filePreview = ev.changedFiles.slice(0, 3).join("、");
  const p1 = ev.changedCount > 0
    ? `改动事实：共变更 ${ev.changedCount} 个文件（+${ev.totalAdded} / -${ev.totalDeleted}），涉及 ${filePreview}${ev.changedCount > 3 ? " 等" : ""}。`
    : "改动事实：当前工作区未检测到新增或修改文件（+0 / -0）。";

  const p2 = `边界与实证：${scopePart}；${verifyPart}；密钥扫描：${secretPart}${precheckPart ? `；${precheckPart}` : ""}。`;

  const decisionText =
    adaptiveVerdict === "blocked_by_risk" || adaptiveVerdict === "needs_rework"
      ? "建议先打回修复越界、失败测试或密钥风险，暂勿合入"
      : adaptiveVerdict === "needs_evidence"
        ? "当前缺少实跑通过证据，暂勿直接合入，建议先执行验证并核对 Diff"
        : "实证完整，可确认合入主分支";
  const p3 = `验收建议与成本：${decisionText}；本次任务成本 ${costText}。`;

  const headline =
    adaptiveVerdict === "blocked_by_risk"
      ? "存在越界或密钥泄露风险，阻断直接合入。"
      : adaptiveVerdict === "needs_rework"
        ? "实跑验证未通过或后台预检异常，建议打回返工。"
        : adaptiveVerdict === "needs_evidence"
          ? "缺少有效验证通过证据，暂不建议直接合入。"
          : `改动 ${ev.changedCount} 个文件且实证通过，建议确认合入。`;

  return {
    headline: cleanText(headline, 120),
    points: [cleanText(p1, 180), cleanText(p2, 180), cleanText(p3, 180)],
    summary: cleanText(headline, 160),
  };
}

function buildAdaptiveEnvelope({ audienceMode, adaptiveVerdict, headline, points, reworkDraft }) {
  return {
    schemaVersion: REVIEW_ADAPTIVE_SCHEMA_VERSION,
    audienceMode,
    verdict: adaptiveVerdict,
    headline: cleanText(headline, 120),
    points: points.slice(0, 4).map((p) => cleanText(p, 180)),
    evidenceGrounded: true,
    ...(reworkDraft ? { reworkDraft: cleanText(reworkDraft, 240) } : {}),
  };
}

export function buildDeterministicReviewBrief(review = {}, { reason = "rules_only", technicalDepth, audienceMode } = {}) {
  const ev = evaluateReviewEvidence(review);
  const audience = resolveAudienceContext(review, { technicalDepth, audienceMode });
  const adaptiveVerdict = computeAdaptiveVerdict(review);
  const legacyVerdict = mapAdaptiveToLegacyVerdict(adaptiveVerdict);
  const sections = buildAudienceSections(review, ev, adaptiveVerdict, audience.audienceMode);
  const reworkOrder = buildReworkOrder(review, { ...audience, adaptiveVerdict });
  const reworkDraft = reworkOrder?.draft || undefined;
  const adaptive = buildAdaptiveEnvelope({
    audienceMode: audience.audienceMode,
    adaptiveVerdict,
    headline: sections.headline,
    points: sections.points,
    reworkDraft,
  });

  return {
    ok: true,
    schemaVersion: REVIEW_ADAPTIVE_SCHEMA_VERSION,
    engine: "local_rules",
    reason,
    model: "deterministic-evidence-rules",
    audienceMode: audience.audienceMode,
    technicalDepth: audience.technicalDepth,
    verdict: legacyVerdict,
    adaptiveVerdict,
    headline: adaptive.headline,
    points: adaptive.points,
    summary: sections.summary,
    evidenceGrounded: true,
    ...(reworkDraft ? { reworkDraft, reworkOrder } : {}),
    adaptive,
    generatedAt: new Date().toISOString(),
  };
}

function hasFactualContradiction(text, ev, finalAdaptiveVerdict) {
  const s = String(text || "");
  if (!s) return true;

  // 1. 混淆文件数与行数（仅在显式写出“共修改 N 行”且 N === 文件数 !== 总增删行时判定矛盾）
  const misstatedLines = s.match(/共修改\s*(\d+)\s*行/);
  if (ev.changedCount > 0 && misstatedLines && Number(misstatedLines[1]) === ev.changedCount && ev.totalLines !== ev.changedCount) {
    return true;
  }

  // 2. 有实际改动却声称无改动
  if (ev.changedCount > 0 && /(无任何改动|没有改动|未修改任何文件|(?:^|\D)0\s*个文件)/.test(s) && !/越界/.test(s)) {
    return true;
  }

  // 3. 否认 Scope Guard 越界或禁区风险
  if (ev.scopeRisk && /(没有越界|未越界|无越界|均在白名单|白名单合规|scope[^，。；]*通过|未涉及\s*scope\s*阻止)/i.test(s)) {
    return true;
  }

  // 4. 编造或误报验证测试结果（无实证却声称已通过 / 失败却声称通过）
  const claimsVerifyPass = /(实际执行了|已执行通过|验证通过|全部通过|测试通过|实跑通过|符合预期)/.test(s) && !/(未通过|失败|尚未|缺少|未执行)/.test(s);
  if (!ev.verifyPassed && claimsVerifyPass) {
    return true;
  }

  // 5. 否认密钥扫描命中或失败
  if (
    ev.secretRisk &&
    /(没有[^，。；]{0,4}(密钥|凭据|泄露)|无[^，。；]{0,4}(密钥|凭据|泄露)|未发现[^，。；]{0,4}(密钥|凭据|泄露)|密钥[^，。；]*(通过|正常|干净|未命中))/i.test(s)
  ) {
    return true;
  }

  // 6. 否认后台预检失败
  if (
    (ev.precheck.topFailed || ev.scopeRisk || ev.verifyFailed || ev.secretRisk) &&
    /后台预检[^，。；]*(通过|正常|完成)/.test(s) &&
    !/失败|未通过|进行中/.test(s)
  ) {
    return true;
  }

  // 7. 门禁非 approve_ready 却给出放行/合入建议
  if (
    finalAdaptiveVerdict !== "approve_ready" &&
    /((?:建议|可|允许|放心|立即)(?:以|直接|确认|放心|立即|安全){0,3}(?:合入|合并|放行|批准|通过审核))/.test(s) &&
    !/(暂勿|不要|不建议|阻断|打回|后再|核验后|修复后|补跑)/.test(s)
  ) {
    return true;
  }

  return false;
}

/**
 * 非粗暴定点事实审计（取代旧版强制匹配数字的粗暴覆写）：
 * 仅在模型陈述与客观实证发生真实矛盾时替换对应条目，保留诚实的 Vibe/Hybrid/Pro 表达。
 */
export function auditAdaptivePoints(modelPoints, factualPoints, review = {}, finalAdaptiveVerdict = "needs_evidence") {
  const ev = evaluateReviewEvidence(review);
  const out = [...modelPoints];
  let correctedCount = 0;

  for (let i = 0; i < out.length; i += 1) {
    if (hasFactualContradiction(out[i], ev, finalAdaptiveVerdict)) {
      out[i] = factualPoints[Math.min(i, factualPoints.length - 1)] || out[i];
      correctedCount += 1;
    }
  }

  return { points: out, correctedCount };
}

/** 兼容旧导出名 reconcileBriefPoints，同时底层已升级为非粗暴事实审计 */
export function reconcileBriefPoints(modelPoints, factualPoints, review = {}, finalVerdict = "caution") {
  const adaptiveVerdict = normalizeModelAdaptiveVerdict(finalVerdict, computeAdaptiveVerdict(review));
  return auditAdaptivePoints(modelPoints, factualPoints, review, adaptiveVerdict);
}

function legacyReviewPayload(review, audience, ev, evidenceAdaptiveVerdict) {
  const verifyOutput = ev.verify
    ? (ev.verifyPassed
      ? `passed ${ev.verify.passedCount}/${ev.verify.totalCount} (${ev.verify.durationMs}ms)`
      : ev.verifyFailed ? "failed " + ev.failedCommands.join(", ") : null)
    : (ev.precheck.verifyFailed
      ? "precheck_verify_failed"
      : (ev.verifyPassed ? "precheck_verify_passed" : null));

  const compactPayload = {
    technicalDepth: audience.technicalDepth,
    audienceMode: audience.audienceMode,
    title: cleanText(review.title, 80),
    goal: cleanText(review.goal, 140),
    changedFiles: ev.changedFiles.slice(0, 8).map((p) => cleanText(p, 64)),
    diffStats: { files: ev.changedCount, added: ev.totalAdded, removed: ev.totalDeleted },
    topFiles: (review.fileStats || []).slice(0, 6).map((f) => `${cleanText(f.path, 60)} (+${f.added || 0}/-${f.deleted || 0}${f.outOfScope ? ",越界" : ""})`),
    scopeGuard: ev.scopeRisk ? `fail(${ev.scopeFiles.length} outOfScope)` : "pass",
    secretScan: ev.precheck.secretCount > 0
      ? `fail(${ev.precheck.secretCount} redacted)`
      : ev.precheck.secretScanFailed
        ? "fail"
        : ev.precheckRunning
          ? "running"
          : (ev.precheck.status === "idle" ? "idle" : "pass"),
    verifyOutput,
    verifyCommandsCount: ev.verifyCommands.length,
    precheckStatus: ev.precheck.status,
    requiredVerdict: evidenceAdaptiveVerdict,
    cost: formatCostLabel(review.taskCost),
  };

  const systemPrompt = getContractSystemPrompt("v2.review_adaptive");

  return { systemPrompt, structuredInput: true, messages: [{ role: "user", content: JSON.stringify(compactPayload) }] };
}

export async function generateReviewBriefWithLocalModel({
  provider,
  config,
  review = {},
  technicalDepth,
  audienceMode,
  inputVersion = config?.inputVersion,
  onInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const audience = resolveAudienceContext(review, { technicalDepth, audienceMode });
  const v4 = inputVersion === "v4";
  let payload;
  if (v4) {
    // Compact negative signals can only block approval. A positive summary
    // never replaces the original run, command results or precheck.
    if (typeof review.scopeGuard === "string" && review.scopeGuard.startsWith("fail")) {
      return buildDeterministicReviewBrief({ ...review, scopeBlocked: true }, { reason: "risk_signal", ...audience });
    }
    if (typeof review.secretScan === "string" && review.secretScan.startsWith("fail")) {
      const pre = review.precheck || review.autoprobe;
      const checks = { ...pre?.checks, secrets: { ...pre?.checks?.secrets, status: "failed" } };
      return buildDeterministicReviewBrief({ ...review, precheck: { ...pre, checks } }, { reason: "risk_signal", ...audience });
    }
    try {
      payload = productionPayload(REVIEW_ADAPTIVE_SCHEMA_VERSION, {
        ...review, ...audience, ...(review.taskCost && { cost: formatCostLabel(review.taskCost) }),
      });
    } catch {
      // Conflicting aliases/counts invalidate otherwise positive evidence even offline.
      const safe = computeAdaptiveVerdict(review) === "approve_ready"
        ? { ...review, lastVerify: null, precheck: null, autoprobe: null } : review;
      return buildDeterministicReviewBrief(safe, { reason: "invalid_contract_input", ...audience });
    }
  }
  const ev = evaluateReviewEvidence(review);
  const evidenceAdaptiveVerdict = computeAdaptiveVerdict(review);

  if ((v4 && config?.enabled === false) || !provider || provider.kind !== "local" || typeof provider.status !== "function" || typeof provider.chat !== "function") {
    return buildDeterministicReviewBrief(review, { reason: "local_model_not_active", ...audience });
  }
  if ("ready" in provider && !provider.ready) {
    return buildDeterministicReviewBrief(review, { reason: "local_model_not_installed", ...audience });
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
      ...audience,
    });
  }

  const det = buildDeterministicReviewBrief(review, { reason: "fact_anchor", ...audience });
  const includeReworkDraft = evidenceAdaptiveVerdict !== "approve_ready";
  const schema = buildReviewAdaptiveSchema({ includeReworkDraft });

  if (v4) onInput?.(payload.messages[0].content);
  else payload = legacyReviewPayload(review, audience, ev, evidenceAdaptiveVerdict);

  const result = await timeoutWith(
    Promise.resolve().then(() => provider.chat(config, {
      ...payload,
      schema,
      maxTokens: 420,
      timeoutMs,
    })).catch((err) => ({ ok: false, error: err?.message || "本地模型生成简报异常" })),
    timeoutMs,
    { ok: false, reason: "local_model_timeout" }
  );

  if (!result?.ok) {
    return buildDeterministicReviewBrief(review, {
      reason: result?.reason || "local_model_failed",
      ...audience,
    });
  }

  let parsed = null;
  try { parsed = JSON.parse(String(result.reply || "")); } catch {}
  const rawPoints = Array.isArray(parsed?.points)
    ? parsed.points.map((p) => cleanText(p, 180)).filter(Boolean)
    : [];
  if (!parsed || (v4 && !conforms(parsed, schema)) || rawPoints.length < 2 || rawPoints.length > 4) {
    return buildDeterministicReviewBrief(review, { reason: "local_model_invalid_json", ...audience });
  }

  const finalAdaptiveVerdict = clampAdaptiveVerdict(parsed.verdict, evidenceAdaptiveVerdict);
  const finalLegacyVerdict = mapAdaptiveToLegacyVerdict(finalAdaptiveVerdict);
  const { points, correctedCount } = auditAdaptivePoints(rawPoints, det.points, review, finalAdaptiveVerdict);

  const rawHeadline = cleanText(parsed.headline || parsed.summary || "", 120);
  const headline = rawHeadline && !hasFactualContradiction(rawHeadline, ev, finalAdaptiveVerdict)
    ? rawHeadline
    : det.headline;

  const reworkOrder = buildReworkOrder(review, { ...audience, adaptiveVerdict: finalAdaptiveVerdict });
  const rawReworkDraft = finalAdaptiveVerdict !== "approve_ready"
    ? cleanText(parsed.reworkDraft || "", 240)
    : "";
  const reworkDraft = finalAdaptiveVerdict !== "approve_ready"
    ? (rawReworkDraft && !hasFactualContradiction(rawReworkDraft, ev, finalAdaptiveVerdict)
      ? rawReworkDraft
      : reworkOrder?.draft)
    : undefined;
  const finalReworkOrder = reworkOrder && reworkDraft
    ? { ...reworkOrder, reason: reworkDraft, draft: reworkDraft }
    : reworkOrder;

  const adaptive = buildAdaptiveEnvelope({
    audienceMode: audience.audienceMode,
    adaptiveVerdict: finalAdaptiveVerdict,
    headline,
    points,
    reworkDraft,
  });

  const summary = cleanText(
    parsed.summary && !hasFactualContradiction(parsed.summary, ev, finalAdaptiveVerdict)
      ? parsed.summary
      : adaptive.headline,
    160
  );

  return {
    ok: true,
    schemaVersion: REVIEW_ADAPTIVE_SCHEMA_VERSION,
    engine: "local_slm",
    model: result.model || "projectshow-qwen3",
    latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
    woke: Boolean(result.local?.woke),
    factGuardCorrected: correctedCount,
    audienceMode: audience.audienceMode,
    technicalDepth: audience.technicalDepth,
    verdict: finalLegacyVerdict,
    adaptiveVerdict: finalAdaptiveVerdict,
    headline: adaptive.headline,
    points: adaptive.points,
    summary,
    evidenceGrounded: true,
    ...(reworkDraft ? { reworkDraft, reworkOrder: finalReworkOrder } : {}),
    adaptive,
    generatedAt: new Date().toISOString(),
  };
}
