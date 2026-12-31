import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  assertTraceSanitized,
  createSecretaryTrace,
  sanitizeTraceValue,
} from "../server/secretary/trace.mjs";
import { buildLoraDataset } from "../server/secretary/lora-dataset.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const CLI = path.join(ROOT, "scripts/export-lora-dataset.mjs");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "projectshow-trace-lora-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function acceptedTrace(turnId, n = 0, score = 1) {
  return {
    type: "secretary.interaction",
    turnId,
    skillId: "skill.project_dispatch",
    intent: "dispatch",
    instruction: `请为第 ${n} 个任务生成只读派工计划`,
    structuredOutput: { intent: "dispatch", taskId: `task-${n}`, steps: [] },
    outcome: "accepted",
    qualityScore: score,
  };
}

test("落盘前剥离密钥、私钥、邮箱、用户路径和敏感环境变量", (t) => {
  const dir = tempDir(t);
  const trace = createSecretaryTrace({ dataDir: dir });
  const pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nsuper-private-key-material\n-----END OPENSSH PRIVATE KEY-----";
  const result = trace.recordInteraction({
    turnId: "turn-sensitive",
    collectionLevel: "rich",
    skillId: "skill.review_brief",
    intent: "review",
    instruction: [
      "API key sk-live-abcdefghijklmnopqrstuvwxyz",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      "联系 alice@example.com",
      "路径 /Users/alice/ProjectShow 与 /home/bob/project",
      "Windows 路径 C:\\Users\\carol\\ProjectShow",
      "OPENAI_API_KEY=super-secret-env-value",
      pem,
    ].join("\n"),
    structuredOutput: {
      summary: "审核 alice@example.com 在 /Users/alice/ProjectShow 的改动",
      AWS_SECRET_ACCESS_KEY: "aws-secret-value",
      nested: { token: "nested-token-value", pem },
    },
  });

  assert.equal(result.collectionLevel, "rich");
  assert.equal(result.intent, "review");
  assert.doesNotThrow(() => assertTraceSanitized(result));
  assert.throws(() => assertTraceSanitized({ token: "still-sensitive" }), /token/);

  const raw = fs.readFileSync(path.join(dir, "secretary-traces.ndjson"), "utf8");
  for (const forbidden of [
    "sk-live-abcdefghijklmnopqrstuvwxyz",
    "abcdefghijklmnopqrstuvwxyz",
    "alice@example.com",
    "/Users/alice",
    "/home/bob",
    "C:\\Users\\carol",
    "super-secret-env-value",
    "aws-secret-value",
    "nested-token-value",
    "super-private-key-material",
    "OPENSSH PRIVATE KEY",
  ]) {
    assert.ok(!raw.includes(forbidden), `trace still contains ${forbidden}`);
  }
  assert.ok(raw.includes("/Users/[USER]/ProjectShow"));
  assert.ok(raw.includes("/home/[USER]/project"));
  assert.ok(result.instruction.includes("C:\\Users\\[USER]\\ProjectShow"));
  assert.deepEqual(sanitizeTraceValue({ email: "a@b.com" }), { email: "[REDACTED]" });
});

test("兼容现有用量记录并保留可训练的意图和结构化 JSON", (t) => {
  const dir = tempDir(t);
  const trace = createSecretaryTrace({ dataDir: dir });
  const { trace: usage } = trace.recordTurnUsage({
    turnId: "turn-json",
    phase: "plan",
    skillId: "secretary.dispatch",
    isLocalZeroCost: false,
    promptPreview: "请规划任务",
    replyPreview: '{"intent":"dispatch","steps":[],"directAnswer":"已生成"}',
  });
  assert.equal(usage.intent, "dispatch");
  assert.deepEqual(usage.structuredOutput.steps, []);
  assert.doesNotThrow(() => assertTraceSanitized(usage));

  const local = trace.recordTurnUsage({
    turnId: "turn-local-private",
    isLocalZeroCost: true,
    replyPreview: '{"intent":"general","directAnswer":"PRIVATE-JSON-ANSWER"}',
  });
  assert.equal(local.trace.structuredOutput, null);
  assert.equal(local.trace.intent, "general");
  assert.ok(!fs.readFileSync(path.join(dir, "secretary-traces.ndjson"), "utf8").includes("PRIVATE-JSON-ANSWER"));
});

test("训练集过滤低质量与未采纳样本，并为对比集保留 rejected", () => {
  const traces = [
    acceptedTrace("chosen", 1, 0.96),
    acceptedTrace("low", 2, 0.2),
    { ...acceptedTrace("rejected", 3, 0.1), outcome: "rejected" },
    { ...acceptedTrace("unreviewed", 4, 1), outcome: "" },
  ];
  const result = buildLoraDataset(traces, { minScore: 0.8, validationRatio: 0 });
  assert.deepEqual(result.train.map((x) => x.metadata.turnId), ["chosen"]);
  assert.equal(result.validation.length, 0);
  assert.equal(result.contrast.length, 1);
  assert.equal(result.contrast[0].chosen.content, result.train[0].messages[2].content);
  assert.match(result.contrast[0].rejected.content, /task-3/);
  assert.equal(result.report.filtered.lowQuality, 1);
  assert.equal(result.report.filtered.notAdopted, 2);
  assert.equal(result.report.rejectedPool, 1);
});

test("已采纳但缺少显式质量分的旧 Trace 使用默认采纳分", () => {
  const legacy = acceptedTrace("legacy-accepted", 9);
  legacy.qualityScore = null;
  const result = buildLoraDataset([legacy], { validationRatio: 0 });
  assert.equal(result.train.length, 1);
  assert.equal(result.train[0].metadata.qualityScore, 1);
});

test("重复交互只保留质量分数最高的版本", () => {
  const first = acceptedTrace("duplicate-low", 7, 0.81);
  const second = { ...acceptedTrace("duplicate-high", 7, 0.99) };
  const result = buildLoraDataset([first, second], { validationRatio: 0 });
  assert.equal(result.train.length, 1);
  assert.equal(result.train[0].metadata.turnId, "duplicate-high");
  assert.equal(result.train[0].metadata.qualityScore, 0.99);
  assert.equal(result.report.duplicatesRemoved, 1);
});

test("ChatML JSONL 样本合法且验证集按确定比例切分", () => {
  const traces = Array.from({ length: 10 }, (_, i) => acceptedTrace(`turn-${i}`, i));
  const result = buildLoraDataset(traces, { validationRatio: 0.2 });
  assert.equal(result.train.length, 8);
  assert.equal(result.validation.length, 2);
  assert.equal(result.report.validationRatio, 0.2);
  assert.equal(result.report.bySkill["skill.project_dispatch"], 10);

  const all = [...result.train, ...result.validation];
  assert.equal(new Set(all.map((x) => x.metadata.turnId)).size, 10);
  for (const sample of all) {
    assert.deepEqual(sample.messages.map((m) => m.role), ["system", "user", "assistant"]);
    assert.ok(sample.messages.every((m) => typeof m.content === "string" && m.content.length > 0));
    assert.doesNotThrow(() => JSON.parse(sample.messages[2].content));
    assert.doesNotThrow(() => assertTraceSanitized(sample));
  }
  assert.ok(result.evaluationChecklist.cases.some((x) => x.metric === "json_schema_valid_rate"));
  assert.ok(result.evaluationChecklist.cases.some((x) => x.metric === "chinese_instruction_rate"));
  assert.ok(result.evaluationChecklist.cases.some((x) => x.metric === "scope_false_positive_rate"));
});

test("CLI --dry-run 只输出统计，--out-dir 实际导出脱敏 JSONL", (t) => {
  const dir = tempDir(t);
  const input = path.join(dir, "traces.ndjson");
  const outDir = path.join(dir, "dataset");
  const traces = [
    acceptedTrace("high", 1, 0.95),
    acceptedTrace("middle", 2, 0.85),
    acceptedTrace("low", 3, 0.7),
  ];
  traces[0].instruction += "，联系 person@example.com";
  fs.writeFileSync(input, traces.map((x) => JSON.stringify(x)).join("\n") + "\n");

  const dry = spawnSync(process.execPath, [
    CLI, "--input", input, "--out-dir", outDir, "--min-score", "0.9", "--dry-run",
  ], { encoding: "utf8" });
  assert.equal(dry.status, 0, dry.stderr);
  const dryReport = JSON.parse(dry.stdout);
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.trainCount + dryReport.validationCount, 1);
  assert.equal(fs.existsSync(outDir), false);

  const exported = spawnSync(process.execPath, [
    CLI, "--input", input, "--out-dir", outDir, "--min-score", "0.9", "--validation-ratio", "0",
  ], { encoding: "utf8" });
  assert.equal(exported.status, 0, exported.stderr);
  const report = JSON.parse(exported.stdout);
  assert.equal(report.dryRun, false);
  assert.equal(report.trainCount, 1);
  const trainRaw = fs.readFileSync(path.join(outDir, "train.jsonl"), "utf8");
  assert.ok(!trainRaw.includes("person@example.com"));
  assert.equal(trainRaw.trim().split("\n").length, 1);
  assert.ok(fs.existsSync(path.join(outDir, "validation.jsonl")));
  assert.ok(fs.existsSync(path.join(outDir, "contrast.jsonl")));
  assert.ok(fs.existsSync(path.join(outDir, "dataset-report.json")));
  assert.ok(fs.existsSync(path.join(outDir, "evaluation-checklist.json")));
});

test("本地训练脚本与文档覆盖 MLX、llama.cpp 和三项离线指标", () => {
  const script = fs.readFileSync(path.join(ROOT, "scripts/train-local-lora.sh"), "utf8");
  const docs = fs.readFileSync(path.join(ROOT, "docs/local-slm.md"), "utf8");
  assert.match(script, /mlx_lm\.lora/);
  assert.match(script, /llama-finetune/);
  assert.match(docs, /JSON Schema 合法率/);
  assert.match(docs, /中文指令遵循率/);
  assert.match(docs, /越界误报率/);
  assert.match(docs, /Qwen3-1\.7B/);
});
