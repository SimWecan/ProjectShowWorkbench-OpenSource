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
    structuredOutput: { schemaVersion: "v2.dock_router", route: "status_or_advice",
      audienceMode: "hybrid", reply: `task-${n}`, requiresConfirmation: false },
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
    { ...acceptedTrace("rejected", 3, 0.1), instruction: acceptedTrace("chosen", 1).instruction, outcome: "rejected" },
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

test("T8 零成本不清空配对预览，minimal、账本与事件中不含正文", t => {
  const dir = tempDir(t), events = [];
  const trace = createSecretaryTrace({ dataDir: dir, onEvent: (_, event) => events.push(event),
    tokenLedger: { recordUsage: record => events.push(record) } });
  const sample = acceptedTrace("paired");
  const usage = trace.recordTurnUsage({
    turnId: sample.turnId, isLocalZeroCost: true, promptPreview: "本地请求 test@example.com",
    replyPreview: JSON.stringify(sample.structuredOutput),
  }).trace;
  assert.equal(usage.promptPreview, "本地请求 [REDACTED]");
  assert.deepEqual(JSON.parse(usage.replyPreview), sample.structuredOutput);
  assert.deepEqual(usage.structuredOutput, sample.structuredOutput);
  const minimal = { collectionLevel: "minimal", isLocalZeroCost: true, instruction: "私有指令",
    structuredOutput: { ...sample.structuredOutput, reply: "私有回复" }, metadata: { text: "私有上下文" } };
  trace.recordInteraction(minimal);
  trace.recordTurnUsage(minimal);
  trace.recordInteraction({ instruction: JSON.stringify({ credentials: "私有字段" }),
    structuredOutput: { token: "私有数据" } });
  assert.doesNotMatch(JSON.stringify(events), /本地请求|task-0|私有/);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "secretary-traces.ndjson"), "utf8"), /私有|test@example/);
});

test("T8 种子契约可导出，未知版本、额外字段、嵌套越界和无确认标记均被拦截", () => {
  const seeds = JSON.parse(fs.readFileSync(path.join(ROOT, "test/fixtures/counterfactual-outputs.json"), "utf8"));
  const byName = Object.fromEntries(seeds.map(obj => [obj.schemaVersion, obj]));
  assert.equal(Object.keys(byName).length, 8);
  const pair = byName["v2.dispatch_compare"], recovery = byName["v2.channel_recovery"];
  const bad = [null, "普通回答", { intent: "dispatch" }, { ...pair, schemaVersion: "v3.dispatch_compare" },
    { ...pair, primary: { ...pair.primary, extra: true } }, { ...pair, alternative: pair.primary },
    { ...pair, estimatedComplexity: 0 }, { ...pair, needsUserConfirmation: false },
    { ...recovery, options: recovery.options.slice(0, 1) },
    { ...recovery, faultCategory: "unknown" }, { ...recovery, rootCauseSummary: "字".repeat(181) },
    { ...byName["v2.dock_router"], requiresConfirmation: "false" },
    { ...byName["v2.review_adaptive"], points: [] }, { ...byName["v2.handoff_digest"], goal: null }];
  const rows = [...seeds, ...bad].map((structuredOutput, i) => ({ ...acceptedTrace("v2-" + i, i), structuredOutput }));
  const result = buildLoraDataset(rows, { validationRatio: 0 });
  assert.equal(result.train.length, seeds.length);
  assert.equal(result.report.filtered.invalidContract, bad.length);
  for (const row of result.train) assert.equal(JSON.parse(row.messages.at(-1).content).schemaVersion, row.metadata.contract);
});

test("T8 同轮多交互按工程和交互编号反馈，旧反馈不误采纳同轮建议，重复用量不入集", () => {
  const base = { ...acceptedTrace("shared"), projectId: "p", taskId: "t", runId: "r", outcome: "", id: "i" };
  const fb = { type: "secretary.feedback", turnId: base.turnId, projectId: "p", outcome: "accepted" };
  const rows = [base, { ...base, id: "b", instruction: "第二个建议" },
    { ...base, projectId: "other", instruction: "另一个工程" },
    { ...base, type: "secretary.usage", outcome: "accepted" }, fb,
    { ...fb, interactionId: "b", runId: "old" }, { ...fb, interactionId: "i", taskId: "other" }];
  assert.equal(buildLoraDataset(rows).train.length, 0);
  const result = buildLoraDataset([...rows, { ...fb, interactionId: "i", runId: "r", taskId: "t" }]);
  assert.deepEqual(result.train.map(s => s.messages[1].content), [base.instruction]);
  assert.equal(result.report.filtered.supersededUsage, 1);
});

test("T8 完整版独立执行导出，ORPO 只配对相同问题，Lite 不带训练工具", async t => {
  const { buildReleaseBundle, RELEASE_EDITIONS } = await import("../scripts/package-release.mjs");
  const dir = tempDir(t), input = path.join(dir, "source.ndjson");
  const { stageDir } = buildReleaseBundle({ outDir: dir, edition: "full", includeModel: false });
  assert.ok(!RELEASE_EDITIONS.lite.includePaths.includes("scripts/export-lora-dataset.mjs"));
  const good = acceptedTrace("chosen", 1);
  const bad = { ...acceptedTrace("rejected", 2), outcome: "cancelled" };
  fs.writeFileSync(input, [good, bad, { ...bad, instruction: good.instruction }].map(row => JSON.stringify(row)).join("\n"));
  const run = spawnSync(process.execPath, ["scripts/export-lora-dataset.mjs", "--input", input, "--out-dir", dir],
    { cwd: stageDir, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const pair = JSON.parse(fs.readFileSync(path.join(dir, "orpo.jsonl"), "utf8"));
  assert.ok(pair.prompt.includes(good.instruction));
  assert.deepEqual(JSON.parse(pair.chosen), good.structuredOutput);
  assert.deepEqual(JSON.parse(pair.rejected), bad.structuredOutput);
});
