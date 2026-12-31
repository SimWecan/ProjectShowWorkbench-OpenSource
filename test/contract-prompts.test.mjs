import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  CONTRACT_NAMES,
  CONTRACT_PROMPT_DIGESTS,
  CONTRACT_PROMPT_VERSION,
  CONTRACT_REQUIRED_KEYS,
  CONTRACT_SYSTEM_PROMPTS,
  PROMPT_DIGEST,
  buildContractPromptManifest,
  computePromptDigest,
  getContractSystemPrompt,
  verifyPromptDigest,
} from "../server/secretary/contract-prompts.mjs";
import { generateReviewBriefWithLocalModel } from "../server/secretary/review-brief.mjs";
import { createSecretaryEngine } from "../server/secretary/index.mjs";
import { planDockCommand } from "../server/secretary/dock-command.mjs";
import { buildLoraDataset } from "../server/secretary/lora-dataset.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const CONTRACTS_JSON = JSON.parse(
  fs.readFileSync(path.join(ROOT, "slm-training/schemas/v2-contracts.json"), "utf8")
);

function collectRequiredKeys(schema, rootDoc, out = new Set()) {
  if (!schema || typeof schema !== "object") return out;
  if (schema.$ref) {
    const defName = schema.$ref.split("/").at(-1);
    return collectRequiredKeys(rootDoc.$defs?.[defName], rootDoc, out);
  }
  for (const key of schema.required || []) out.add(key);
  if (schema.properties && typeof schema.properties === "object") {
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      if ((schema.required || []).includes(key)) {
        collectRequiredKeys(propSchema, rootDoc, out);
      }
    }
  }
  if (schema.items) collectRequiredKeys(schema.items, rootDoc, out);
  return out;
}

test("8 大契约名称与 v2-contracts.json 严格一致且每条 prompt 均内嵌全部顶层与嵌套必填键骨架", () => {
  const schemaContracts = Object.keys(CONTRACTS_JSON.contracts).sort();
  assert.deepEqual([...CONTRACT_NAMES].sort(), schemaContracts);
  assert.deepEqual(Object.keys(CONTRACT_SYSTEM_PROMPTS).sort(), schemaContracts);
  assert.deepEqual(Object.keys(CONTRACT_REQUIRED_KEYS).sort(), schemaContracts);
  assert.deepEqual(Object.keys(CONTRACT_PROMPT_DIGESTS).sort(), schemaContracts);
  assert.equal(CONTRACT_NAMES.length, 8);

  for (const name of CONTRACT_NAMES) {
    const schema = CONTRACTS_JSON.contracts[name];
    const prompt = getContractSystemPrompt(name);
    assert.equal(prompt, CONTRACT_SYSTEM_PROMPTS[name]);
    assert.ok(prompt.includes(name), `${name} prompt 缺少契约名`);
    assert.ok(prompt.includes("必填键骨架："), `${name} prompt 缺少必填键骨架标记`);
    assert.deepEqual([...CONTRACT_REQUIRED_KEYS[name]], schema.required, `${name} 顶层必填键列表与 schema 不一致`);

    const allRequired = collectRequiredKeys(schema, CONTRACTS_JSON);
    for (const reqKey of allRequired) {
      assert.ok(prompt.includes(reqKey), `${name} prompt 缺失必填键 ${reqKey}`);
    }
  }

  assert.throws(() => getContractSystemPrompt("v2.nonexistent"), /未知契约名称/);
  assert.throws(() => getContractSystemPrompt(""), /未知契约名称/);
  assert.throws(() => getContractSystemPrompt(null), /未知契约名称/);
});

test("PROMPT_DIGEST 确定性、清单结构与单字符篡改校验", () => {
  assert.match(PROMPT_DIGEST, /^[0-9a-f]{64}$/);
  assert.equal(computePromptDigest(CONTRACT_SYSTEM_PROMPTS, CONTRACT_PROMPT_VERSION), PROMPT_DIGEST);

  const manifest = buildContractPromptManifest();
  assert.equal(manifest.version, CONTRACT_PROMPT_VERSION);
  assert.equal(manifest.digest, PROMPT_DIGEST);
  assert.equal(manifest.contracts.length, 8);
  assert.deepEqual(verifyPromptDigest(PROMPT_DIGEST), {
    ok: true,
    expectedDigest: PROMPT_DIGEST,
    actualDigest: PROMPT_DIGEST,
    mismatches: [],
  });
  assert.deepEqual(verifyPromptDigest(manifest), {
    ok: true,
    expectedDigest: PROMPT_DIGEST,
    actualDigest: PROMPT_DIGEST,
    mismatches: [],
  });

  const tampered = {
    ...manifest,
    prompts: {
      ...manifest.prompts,
      "v2.dock_router": `${manifest.prompts["v2.dock_router"]} `,
    },
  };
  const res = verifyPromptDigest(tampered);
  assert.equal(res.ok, false);
  assert.ok(res.mismatches.includes("prompt_mismatch:v2.dock_router"));

  const wrongDigest = verifyPromptDigest("0".repeat(64));
  assert.equal(wrongDigest.ok, false);
  assert.deepEqual(wrongDigest.mismatches, ["digest_mismatch"]);
});

test("review-brief.mjs 使用一字不差的 v2.review_adaptive canonical system prompt", async () => {
  let capturedSystemPrompt = null;
  const mockProvider = {
    kind: "local",
    ready: true,
    status: async () => ({ ok: true, status: "ready" }),
    chat: async (_cfg, opts) => {
      capturedSystemPrompt = opts.systemPrompt;
      return {
        ok: true,
        reply: JSON.stringify({
          schemaVersion: "v2.review_adaptive",
          audienceMode: "pro_dev",
          verdict: "approve_ready",
          headline: "测试与门禁已全部通过",
          points: ["变更文件在允许范围内", "单测命令执行通过"],
          evidenceGrounded: true,
        }),
      };
    },
  };

  await generateReviewBriefWithLocalModel({
    provider: mockProvider,
    config: { enabled: true },
    review: {
      task: { id: "tsk_demo", title: "示例任务", status: "pending_review", contract: { verifyCommands: ["npm test"] } },
      scope: { changedFiles: ["server/secretary/contract-prompts.mjs"], outOfScopeFiles: [] },
      precheck: { status: "passed", secretCount: 0, secretScanFailed: false },
      lastVerify: { allPassed: true, results: [{ command: "npm test", ok: true, exitCode: 0 }] },
      diffStats: { additions: 10, deletions: 2 },
    },
    technicalDepth: 0.9,
    timeoutMs: 3000,
  });

  assert.equal(capturedSystemPrompt, getContractSystemPrompt("v2.review_adaptive"));
});

test("secretary/index.mjs 交接压缩使用一字不差的 v2.handoff_digest canonical system prompt", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-contract-prompts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "local-slm"), { recursive: true });
  fs.writeFileSync(path.join(dir, "local-slm/.api-key"), "local-fixture-only");

  let capturedSystemPrompt = null;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const route = new URL(url).pathname;
    const body = options?.body ? JSON.parse(options.body) : {};
    if (route === "/props") {
      return Response.json({
        model_alias: "projectshow-qwen3",
        total_slots: 1,
        is_sleeping: false,
        default_generation_settings: { n_ctx: 4096 },
      });
    }
    if (route === "/apply-template") {
      capturedSystemPrompt = body.messages?.find((m) => m.role === "system")?.content ?? null;
      return Response.json({ prompt: (body.messages || []).map((m) => m.content).join("|") });
    }
    if (route === "/tokenize") {
      return Response.json({ tokens: Array.from(String(body.content || ""), (c) => c.codePointAt(0)) });
    }
    return Response.json({
      content: JSON.stringify({
        schemaVersion: "v2.handoff_digest",
        sourceChannel: "gui",
        targetChannel: "cli",
        goal: "同步 8 契约 prompt",
        decisions: ["采用单一事实源模块"],
        constraints: ["严禁修改非允许目录"],
        nextStepPrompt: "运行单测验证零漂移",
        verificationChecklist: ["node --test test/contract-prompts.test.mjs"],
      }),
      tokens_predicted: 64,
      truncated: false,
    });
  });

  const sec = createSecretaryEngine({ dataDir: dir, deps: {} });
  t.after(() => sec.dispose?.());
  sec.updateConfig({ enabled: true });
  const res = await sec.compressCrossChannelHandoff({
    sourceChannel: "gui",
    targetChannel: "cli",
    goal: "同步 8 契约 prompt",
    upstreamText: "已完成单一事实源设计与接入，不要改无关文件。",
    constraints: ["严禁修改非允许目录"],
    verifyCommands: ["node --test test/contract-prompts.test.mjs"],
  });

  assert.equal(res.ok, true);
  assert.equal(res.engine, "local_slm");
  assert.equal(capturedSystemPrompt, getContractSystemPrompt("v2.handoff_digest"));
});

test("dock-command.mjs 使用一字不差的 v2.dock_router canonical system prompt", async () => {
  let capturedSystemPrompt = null;
  const mockProvider = {
    chat: async (_cfg, opts) => {
      capturedSystemPrompt = opts.systemPrompt;
      return {
        ok: true,
        local: true,
        reply: JSON.stringify({
          schemaVersion: "v2.dock_router",
          route: "status_or_advice",
          audienceMode: "pro_dev",
          reply: "当前工程处于正常状态。",
          requiresConfirmation: false,
        }),
      };
    },
  };

  const res = await planDockCommand({
    provider: mockProvider,
    config: { enabled: true },
    message: "帮我查看当前任务进展如何？",
    project: { id: "prj_1", name: "ProjectShow" },
    task: { id: "tsk_1", title: "T66", status: "ready", updatedAt: "2026-12-25T00:00:00Z" },
    members: [],
    record: () => {},
    profile: { technicalDepth: 0.9 },
  });

  assert.equal(res.router.schemaVersion, "v2.dock_router");
  assert.equal(capturedSystemPrompt, getContractSystemPrompt("v2.dock_router"));
});

test("lora-dataset.mjs 导出的每条样本均使用对应契约的 canonical system prompt", () => {
  const traces = [
    {
      type: "secretary.interaction",
      turnId: "t-dock",
      instruction: "查看当前工程状态",
      outcome: "accepted",
      qualityScore: 0.95,
      structuredOutput: {
        schemaVersion: "v2.dock_router",
        route: "status_or_advice",
        audienceMode: "hybrid",
        reply: "工程正常。",
        requiresConfirmation: false,
      },
    },
    {
      type: "secretary.interaction",
      turnId: "t-review",
      instruction: "生成审核简报",
      outcome: "accepted",
      qualityScore: 0.95,
      structuredOutput: {
        schemaVersion: "v2.review_adaptive",
        audienceMode: "pro_dev",
        verdict: "approve_ready",
        headline: "测试全部通过",
        points: ["范围合规", "单测全绿"],
        evidenceGrounded: true,
      },
    },
  ];

  const built = buildLoraDataset(traces, { validationRatio: 0 });
  const allSamples = [...built.train, ...built.validation];
  assert.equal(allSamples.length, 2);
  for (const sample of allSamples) {
    const contract = sample.metadata.contract;
    const sysMsg = sample.messages.find((m) => m.role === "system");
    assert.equal(sysMsg?.content, getContractSystemPrompt(contract));
  }
});

test("scripts/eval-local-slm.mjs 与全部 5 处接入点均无硬编码漂移且 dry-run 输出 PROMPT_DIGEST", () => {
  const consumers = [
    "server/secretary/review-brief.mjs",
    "server/secretary/index.mjs",
    "server/secretary/dock-command.mjs",
    "server/secretary/lora-dataset.mjs",
    "scripts/eval-local-slm.mjs",
  ];
  for (const rel of consumers) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(src.includes("contract-prompts.mjs"), `${rel} 未引用 contract-prompts.mjs`);
    assert.ok(!src.includes("你是 ProjectShow 内嵌项目"), `${rel} 仍残留硬编码契约 prompt`);
    assert.ok(!src.includes("你是 ProjectShow 本机指令助手"), `${rel} 仍残留硬编码 dock prompt`);
    assert.ok(!src.includes("你是 ProjectShow 2.0 内置秘书模型"), `${rel} 仍残留旧版 lora-dataset prompt`);
  }

  const dry = spawnSync(process.execPath, ["scripts/eval-local-slm.mjs", "--dry-run"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(dry.status, 0, dry.stderr);
  const parsed = JSON.parse(dry.stdout);
  assert.equal(parsed.status, "dry_run");
  assert.equal(parsed.promptDigest, PROMPT_DIGEST);
});
