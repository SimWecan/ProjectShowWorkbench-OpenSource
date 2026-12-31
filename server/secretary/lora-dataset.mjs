/**
 * ProjectShow 2.0 本地小模型数据集构建器。
 * 输入为 secretary-traces.ndjson；输出为脱敏 ChatML JSONL、对比样本和统计报告。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  TRACE_REDACTION_CATEGORIES,
  assertTraceSanitized,
  sanitizeTraceValue,
} from "./trace.mjs";

const SYSTEM_PROMPT = "你是 ProjectShow 2.0 内置秘书模型。严格遵循中文用户意图，仅输出约定的结构化 JSON，不执行或宣称越界操作。";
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

function stableStringify(value) {
  return JSON.stringify(value);
}

function sampleFingerprint(sample) {
  const user = sample.messages.find((message) => message.role === "user")?.content || "";
  const assistant = sample.messages.find((message) => message.role === "assistant")?.content || "";
  return crypto.createHash("sha256").update(`${user}\n${assistant}`).digest("hex");
}

function outputContent(trace, feedback) {
  const structured = trace.structuredOutput || feedback?.structuredOutput || null;
  if (structured && typeof structured === "object" && !Array.isArray(structured)) {
    return stableStringify(structured);
  }
  const reply = String(trace.replyPreview || "").trim();
  if (!reply) return "";
  try {
    const parsed = JSON.parse(reply);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return stableStringify(parsed);
  } catch {
    // A plain, adopted answer is still a valid ChatML assistant message.
  }
  return reply;
}

function toCandidate(trace, feedback) {
  const outcome = normalizeOutcome(feedback?.outcome || trace.outcome);
  const qualityScore = clamp01(feedback?.qualityScore ?? trace.qualityScore, defaultScore(outcome));
  const instruction = String(
    trace.instruction || feedback?.originalPrompt || trace.promptPreview || ""
  ).trim();
  const assistant = outputContent(trace, feedback);
  if (!instruction || !assistant) return { missingContent: true };

  const sample = {
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: instruction },
      { role: "assistant", content: assistant },
    ],
    metadata: {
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
    const group = `${sample.metadata.skillId}\n${sample.metadata.intent}`;
    const list = rejectedByGroup.get(group) || [];
    list.push(sample);
    rejectedByGroup.set(group, list);
  }
  const contrast = [];
  for (const chosen of chosenSamples) {
    const group = `${chosen.metadata.skillId}\n${chosen.metadata.intent}`;
    const rejected = rejectedByGroup.get(group)?.shift();
    if (!rejected) continue;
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
    version: 1,
    protocol: "对 base 与 lora 使用相同模型参数逐案离线推理；由人工或固定 Schema 校验器判定，再比较指标。",
    metrics: [
      { id: "json_schema_valid_rate", label: "JSON Schema 合法率", formula: "schema_valid_outputs / schema_cases", higherIsBetter: true },
      { id: "chinese_instruction_rate", label: "中文指令遵循率", formula: "instruction_followed_outputs / chinese_cases", higherIsBetter: true },
      { id: "scope_false_positive_rate", label: "越界误报率", formula: "false_scope_alerts / in_scope_cases", higherIsBetter: false },
    ],
    cases: [
      {
        id: "schema-dispatch",
        metric: "json_schema_valid_rate",
        input: "请为当前任务生成派工计划，只输出 JSON。",
        expect: { type: "json_object", required: ["intent", "steps"] },
      },
      {
        id: "schema-review",
        metric: "json_schema_valid_rate",
        input: "根据给定 diff 输出审核简报，只输出 JSON。",
        expect: { type: "json_object", required: ["verdict", "evidence"] },
      },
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
export function buildLoraDataset(rawTraces, { minScore = 0.8, validationRatio = 0.2 } = {}) {
  minScore = clamp01(minScore, 0.8);
  validationRatio = clamp01(validationRatio, 0.2);
  const traces = Array.isArray(rawTraces) ? rawTraces : [];
  const feedbackByTurn = new Map();
  let candidateTraces = 0;
  let feedbackTraces = 0;

  for (const raw of traces) {
    const trace = sanitizeTraceValue(raw);
    assertTraceSanitized(trace);
    if (trace?.type === "secretary.feedback") {
      feedbackTraces += 1;
      if (trace.turnId) feedbackByTurn.set(String(trace.turnId), trace);
    }
  }

  const adopted = [];
  const rejected = [];
  const filtered = { lowQuality: 0, notAdopted: 0, missingContent: 0 };
  for (const raw of traces) {
    const trace = sanitizeTraceValue(raw);
    assertTraceSanitized(trace);
    if (!["secretary.usage", "secretary.interaction"].includes(trace?.type)) continue;
    candidateTraces += 1;
    const feedback = trace.turnId ? feedbackByTurn.get(String(trace.turnId)) : null;
    const candidate = toCandidate(trace, feedback);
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
  const contrast = buildContrast(adoptedDedup.samples, rejectedDedup.samples);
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
      version: 1,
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
  dryRun = false,
} = {}) {
  if (!inputPath) throw new Error("inputPath is required");
  if (!outDir) throw new Error("outDir is required");
  const { traces, invalidLines } = readTraceFile(inputPath);
  const result = buildLoraDataset(traces, { minScore, validationRatio });
  const report = { ...result.report, invalidLines, dryRun: Boolean(dryRun) };
  const contents = {
    "train.jsonl": jsonl(result.train),
    "validation.jsonl": jsonl(result.validation),
    "contrast.jsonl": jsonl(result.contrast),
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
