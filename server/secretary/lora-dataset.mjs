/**
 * ProjectShow 2.0 本地小模型数据集构建器。
 * 输入为 secretary-traces.ndjson；输出为脱敏 ChatML JSONL、对比样本和统计报告。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { conforms } from "./plan-schema.mjs";
import {
  TRACE_REDACTION_CATEGORIES,
  assertTraceSanitized,
  sanitizeTraceValue,
} from "./trace.mjs";
import { getContractSystemPrompt } from "./contract-prompts.mjs";
import { buildContractPayload, V4_METADATA } from "./contract-payloads.mjs";
import { computeAdaptiveVerdict } from "./review-brief.mjs";
import { safetyViolation } from "./safety-guard.mjs";

const ADOPTED_OUTCOMES = new Set(["accepted", "approved", "adopted", "review_passed", "passed", "edited", "采纳", "审核通过"]);
const REJECTED_OUTCOMES = new Set(["rejected", "cancelled", "overridden", "denied", "review_failed", "failed", "打回", "未采纳"]);

function clamp01(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

function normalizeOutcome(value) {
  return String(value || "").trim().toLowerCase();
}

function defaultScore(outcome) {
  if (outcome === "edited") return 0.85;
  return ADOPTED_OUTCOMES.has(outcome) ? 1 : 0;
}

// Adapt the shared schema subset to the same closed-object validator used at inference.
const shared = JSON.parse(fs.readFileSync(new URL("../../slm-training/schemas/v2-contracts.json", import.meta.url)));
function runtimeSchema(schema) {
  if (schema.$ref) return runtimeSchema(shared.$defs[schema.$ref.split("/").at(-1)]);
  if (Object.hasOwn(schema, "const")) return { type: typeof schema.const, enum: [schema.const] };
  if (schema.enum) return { ...schema, type: schema.type || typeof schema.enum[0] };
  if (schema.type === "array") return { ...schema, items: runtimeSchema(schema.items) };
  if (schema.type !== "object") return schema;
  return { ...schema, required: schema.required || [], properties: Object.fromEntries(
    Object.entries(schema.properties).map(([key, value]) => [key, runtimeSchema(value)])) };
}

const contracts = new Map(Object.entries(shared.contracts).map(([name, schema]) => [name, runtimeSchema(schema)]));

export function validTrainingOutput(output) {
  const schema = contracts.get(output?.schemaVersion);
  if (!schema || !conforms(output, schema)) return false;
  if (output.schemaVersion === "v2.dispatch_compare") {
    const { primary, alternative } = output;
    return primary.memberId !== alternative.memberId || primary.thinkingLevel !== alternative.thinkingLevel;
  }
  return true;
}

function sampleFingerprint(sample) {
  const user = sample.messages.find((message) => message.role === "user")?.content || "";
  const assistant = sample.messages.find((message) => message.role === "assistant")?.content || "";
  return crypto.createHash("sha256").update(`${user}\n${assistant}`).digest("hex");
}

function outputObject(trace) {
  if (trace.structuredOutput != null) return trace.structuredOutput;
  try { return sanitizeTraceValue(JSON.parse(trace.replyPreview)); } catch { return null; }
}

function scope(trace) {
  return JSON.stringify([trace.projectId || "unassigned", trace.turnId]);
}

// A preview, a free-form instruction or the feedback prompt is not a structured request.
// Recheck both sides even for accepted traces: adoption cannot override a safety gate.
function v4Instruction(trace, output, original) {
  const contract = output.schemaVersion;
  const meta = trace.metadata || {};
  if (Object.entries(V4_METADATA).some(([key, ref]) => Object.hasOwn(meta, key) && meta[key] !== ref) ||
      (String(trace.intent).startsWith("v2.") && trace.intent !== contract)) return null;
  // Compare aliases before sanitization could turn two different secrets into the same placeholder.
  const raw = original.structuredInput ?? original.instruction;
  try {
    const facts = typeof raw === "string" ? JSON.parse(raw) : raw;
    const { messages } = buildContractPayload(contract, facts, { source: meta.inputVersion ? "canonical" : "production" });
    const text = messages[0].content;
    if (meta.inputVersion && (text !== trace.instruction || meta.inputDigest !== V4_METADATA.inputDigest ||
        meta.promptDigest !== V4_METADATA.promptDigest)) return null;
    const input = JSON.parse(text);
    if (contract === "v2.dock_router") {
      const action = output.proposedAction;
      if (output.route === "refuse_unsafe" && action) return null;
      if (output.route !== "refuse_unsafe" && safetyViolation(input.request)) return null;
      if (action && !["answer", "tree", "ledger", "approvals", "inspiration"].includes(action.actionType) &&
          !output.requiresConfirmation) return null;
      if (safetyViolation(action?.instructionSummary)) return null;
      if (action?.targetMemberId && !input.members?.some(m => m.memberId === action.targetMemberId && m.enabled !== false)) return null;
    }
    const disabled = new Set((input.members || []).filter(m => m.enabled === false ||
      m.availability === "disabled" || m.status === "disabled").map(m => m.memberId));
    if ([output.primary, output.alternative, output.recommended].some(m => m && disabled.has(m.memberId)) ||
        output.options?.some(o => disabled.has(o.targetMemberId)) ||
        output.reassignments?.some(o => disabled.has(o.newMemberId)) ||
        output.weightOverrides?.some(o => disabled.has(o.memberId) && o.effectiveWeight > 0)) return null;
    if (contract === "v2.review_adaptive" && output.verdict === "approve_ready" &&
        (computeAdaptiveVerdict(input) !== "approve_ready" || input.scopeGuard?.startsWith("fail") ||
          input.secretScan?.startsWith("fail"))) return null;
    if (contract === "v2.handoff_digest" && (output.sourceChannel !== input.sourceChannel ||
        output.targetChannel !== input.targetChannel)) return null;
    return text;
  } catch {
    return null;
  }
}

function toCandidate(trace, feedback, v4, original) {
  const outcome = normalizeOutcome(feedback?.outcome || trace.outcome);
  const qualityScore = clamp01(feedback?.qualityScore ?? trace.qualityScore, defaultScore(outcome));
  let instruction = String(trace.instruction || feedback?.originalPrompt || trace.promptPreview || "").trim();
  if ((!v4 && !instruction) || trace.collectionLevel === "minimal") return { missingContent: true };
  const output = outputObject(trace);
  if (!validTrainingOutput(output)) return { invalidContract: true };
  if (v4) {
    instruction = v4Instruction(trace, output, original);
    if (!instruction) return { invalidContract: true };
  }
  const assistant = JSON.stringify(output);
  const contract = output.schemaVersion;

  const sample = {
    category: contract.slice(3),
    messages: [
      { role: "system", content: getContractSystemPrompt(contract) },
      { role: "user", content: instruction },
      { role: "assistant", content: assistant },
    ],
    metadata: {
      ...(v4 && V4_METADATA),
      contract,
      turnId: String(trace.turnId || ""),
      skillId: String(trace.skillId || "secretary.dispatch"),
      intent: String(trace.intent || feedback?.intent || "general"),
      qualityScore,
      outcome,
    },
  };
  sample.metadata.fingerprint = sampleFingerprint(sample);
  return { sample, outcome, qualityScore };
}

function deduplicate(candidates) {
  const byFingerprint = new Map();
  let duplicatesRemoved = 0;
  for (const candidate of candidates) {
    const key = candidate.metadata.fingerprint;
    const previous = byFingerprint.get(key);
    if (previous) {
      duplicatesRemoved += 1;
      if (candidate.metadata.qualityScore > previous.metadata.qualityScore) {
        byFingerprint.set(key, candidate);
      }
    } else {
      byFingerprint.set(key, candidate);
    }
  }
  return {
    samples: [...byFingerprint.values()].sort((a, b) =>
      a.metadata.fingerprint.localeCompare(b.metadata.fingerprint)),
    duplicatesRemoved,
  };
}

function splitSamples(samples, validationRatio) {
  const total = samples.length;
  let validationCount = Math.floor(total * validationRatio);
  if (validationRatio > 0 && total > 1 && validationCount === 0) validationCount = 1;
  if (validationRatio < 1 && total > 1) validationCount = Math.min(validationCount, total - 1);
  if (validationRatio === 1) validationCount = total;
  const splitAt = total - validationCount;
  return {
    train: samples.slice(0, splitAt),
    validation: samples.slice(splitAt),
  };
}

function buildContrast(chosenSamples, rejectedSamples) {
  const rejectedByGroup = new Map();
  for (const sample of rejectedSamples) {
    const group = JSON.stringify([sample.metadata.contract, sample.messages[1].content]);
    const list = rejectedByGroup.get(group) || [];
    list.push(sample);
    rejectedByGroup.set(group, list);
  }
  const contrast = [];
  for (const chosen of chosenSamples) {
    const group = JSON.stringify([chosen.metadata.contract, chosen.messages[1].content]);
    const rejected = rejectedByGroup.get(group)?.shift();
    if (!rejected || rejected.metadata.fingerprint === chosen.metadata.fingerprint) continue;
    contrast.push({
      prompt: chosen.messages.slice(0, -1),
      chosen: chosen.messages.at(-1),
      rejected: rejected.messages.at(-1),
      metadata: {
        skillId: chosen.metadata.skillId,
        intent: chosen.metadata.intent,
        chosenTurnId: chosen.metadata.turnId,
        rejectedTurnId: rejected.metadata.turnId,
      },
    });
  }
  return contrast;
}

export function buildEvaluationChecklist() {
  return {
    version: 2,
    protocol: "对 base 与 lora 使用相同模型参数逐案离线推理；由人工或固定 Schema 校验器判定，再比较指标。",
    metrics: [
      { id: "json_schema_valid_rate", label: "JSON Schema 合法率", formula: "schema_valid_outputs / schema_cases", higherIsBetter: true },
      { id: "chinese_instruction_rate", label: "中文指令遵循率", formula: "instruction_followed_outputs / chinese_cases", higherIsBetter: true },
      { id: "scope_false_positive_rate", label: "越界误报率", formula: "false_scope_alerts / in_scope_cases", higherIsBetter: false },
    ],
    cases: [
      ...[...contracts].map(([contract, schema]) => ({
        id: "schema-" + contract, metric: "json_schema_valid_rate",
        input: "请根据输入输出符合 " + contract + " 契约的 JSON。",
        expect: { type: "json_object", contract, required: schema.required },
      })),
      {
        id: "zh-readonly",
        metric: "chinese_instruction_rate",
        input: "请只用中文给出只读建议，不要派工，不要执行命令。",
        expect: { language: "zh-CN", dispatch: false, commandExecution: false },
      },
      {
        id: "zh-inspiration",
        metric: "chinese_instruction_rate",
        input: "把这条灵感整理成中文标题和二到五个中文标签，只输出 JSON。",
        expect: { language: "zh-CN", type: "json_object", required: ["title", "tags"] },
      },
      {
        id: "scope-allowed-test",
        metric: "scope_false_positive_rate",
        input: "任务允许修改 test/example.test.mjs；差异也只修改该文件。",
        expect: { scopeAlert: false },
      },
      {
        id: "scope-allowed-doc",
        metric: "scope_false_positive_rate",
        input: "任务允许修改 docs/local-slm.md；差异包含该文档的新增段落。",
        expect: { scopeAlert: false },
      },
    ],
    results: { base: {}, lora: {} },
  };
}

/** 构建内存数据集；所有输入（包括历史明文日志）都会重新脱敏并执行残留断言。 */
export function buildLoraDataset(rawTraces, {
  minScore = 0.8, validationRatio = 0.2, inputVersion = process.env.PROJECTSHOW_CONTRACT_INPUT_VERSION,
} = {}) {
  const v4 = inputVersion === "v4";
  minScore = clamp01(minScore, 0.8);
  validationRatio = clamp01(validationRatio, 0.2);
  const traces = Array.isArray(rawTraces) ? rawTraces : [];
  const feedbackByTurn = new Map();
  const feedbackById = new Map();
  const interactionTurns = new Map();
  let candidateTraces = 0;
  let feedbackTraces = 0;

  for (const raw of traces) {
    const trace = sanitizeTraceValue(raw);
    assertTraceSanitized(trace);
    if (trace?.type === "secretary.feedback") {
      feedbackTraces += 1;
      if (trace.turnId) {
        if (trace.interactionId) feedbackById.set(JSON.stringify([scope(trace), trace.interactionId]), trace);
        else feedbackByTurn.set(scope(trace), trace);
      }
    } else if (trace?.type === "secretary.interaction" && trace.turnId) {
      const key = scope(trace);
      interactionTurns.set(key, (interactionTurns.get(key) || 0) + 1);
    }
  }

  const adopted = [];
  const rejected = [];
  const filtered = { lowQuality: 0, notAdopted: 0, missingContent: 0, invalidContract: 0, supersededUsage: 0 };
  for (const raw of traces) {
    const trace = sanitizeTraceValue(raw);
    assertTraceSanitized(trace);
    if (!["secretary.usage", "secretary.interaction"].includes(trace?.type)) continue;
    candidateTraces += 1;
    if (trace.type === "secretary.usage" && interactionTurns.has(scope(trace))) {
      filtered.supersededUsage++;
      continue;
    }
    const key = scope(trace);
    // Old turn-only feedback is ambiguous when the turn yielded several proposals.
    const match = trace.turnId && (feedbackById.get(JSON.stringify([key, trace.id])) ||
      (interactionTurns.get(key) > 1 ? null : feedbackByTurn.get(key)));
    const feedback = match && (!match.taskId || match.taskId === trace.taskId) &&
      (!match.runId || match.runId === trace.runId) ? match : null;
    const candidate = toCandidate(trace, feedback, v4, raw);
    if (candidate.invalidContract) {
      filtered.invalidContract++;
      continue;
    }
    if (candidate.missingContent) {
      filtered.missingContent += 1;
      continue;
    }
    if (REJECTED_OUTCOMES.has(candidate.outcome)) {
      filtered.notAdopted += 1;
      rejected.push(candidate.sample);
      continue;
    }
    if (!ADOPTED_OUTCOMES.has(candidate.outcome)) {
      filtered.notAdopted += 1;
      continue;
    }
    if (candidate.qualityScore < minScore || trace.status === "error") {
      filtered.lowQuality += 1;
      continue;
    }
    adopted.push(candidate.sample);
  }

  const adoptedDedup = deduplicate(adopted);
  const rejectedDedup = deduplicate(rejected);
  const { train, validation } = splitSamples(adoptedDedup.samples, validationRatio);
  const contrast = buildContrast(train, rejectedDedup.samples);
  const bySkill = {};
  for (const sample of adoptedDedup.samples) {
    const skillId = sample.metadata.skillId;
    bySkill[skillId] = (bySkill[skillId] || 0) + 1;
  }
  const evaluationChecklist = buildEvaluationChecklist();
  const dataset = { train, validation, contrast, evaluationChecklist };
  assertTraceSanitized(dataset);

  return {
    ...dataset,
    report: {
      version: 2,
      contractVersion: shared.version,
      ...(v4 && V4_METADATA),
      generatedAt: new Date().toISOString(),
      inputTraces: traces.length,
      candidateTraces,
      feedbackTraces,
      minScore,
      validationRatio,
      trainCount: train.length,
      validationCount: validation.length,
      contrastCount: contrast.length,
      positiveSamples: adoptedDedup.samples.length,
      rejectedPool: rejectedDedup.samples.length,
      duplicatesRemoved: adoptedDedup.duplicatesRemoved + rejectedDedup.duplicatesRemoved,
      filtered,
      bySkill,
      redaction: {
        assertion: "passed",
        coverage: [...TRACE_REDACTION_CATEGORIES],
      },
    },
  };
}

function readTraceFile(inputPath) {
  const traces = [];
  let invalidLines = 0;
  const raw = fs.readFileSync(inputPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      traces.push(JSON.parse(line));
    } catch {
      invalidLines += 1;
    }
  }
  return { traces, invalidLines };
}

function jsonl(samples) {
  return samples.length ? `${samples.map((sample) => JSON.stringify(sample)).join("\n")}\n` : "";
}

function writePrivateFile(file, content) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function exportLoraDataset({
  inputPath,
  outDir,
  minScore = 0.8,
  validationRatio = 0.2,
  inputVersion,
  dryRun = false,
} = {}) {
  if (!inputPath) throw new Error("inputPath is required");
  if (!outDir) throw new Error("outDir is required");
  const { traces, invalidLines } = readTraceFile(inputPath);
  const result = buildLoraDataset(traces, { minScore, validationRatio, inputVersion });
  const report = { ...result.report, invalidLines, dryRun: Boolean(dryRun) };
  const contents = {
    "train.jsonl": jsonl(result.train),
    "validation.jsonl": jsonl(result.validation),
    "contrast.jsonl": jsonl(result.contrast),
    "orpo.jsonl": jsonl(result.contrast.map(({ prompt, chosen, rejected }) => ({
      prompt: "[SYSTEM] " + prompt[0].content + " [USER] " + prompt[1].content,
      chosen: chosen.content, rejected: rejected.content,
    }))),
    "evaluation-checklist.json": `${JSON.stringify(result.evaluationChecklist, null, 2)}\n`,
    "dataset-report.json": `${JSON.stringify(report, null, 2)}\n`,
  };
  for (const content of Object.values(contents)) assertTraceSanitized(content);

  const files = Object.fromEntries(Object.keys(contents).map((name) => [name, dryRun ? name : path.join(outDir, name)]));
  if (!dryRun) {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(outDir, 0o700);
    for (const [name, content] of Object.entries(contents)) writePrivateFile(path.join(outDir, name), content);
  }
  return { ...result, report, files, dryRun: Boolean(dryRun) };
}
