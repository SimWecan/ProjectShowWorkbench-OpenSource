import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import { SKILL_PACKS } from "../server/secretary/skill-packs.mjs";
import { validateAndNormalizePlan } from "../server/secretary/schema.mjs";
import { buildSecretaryPlanningPrompts } from "../server/secretary/context.mjs";

test("P0.2 默认不激活旧配置，所有外接入口均拒绝请求，保留本地记忆能力", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p0-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const keyFile = path.join(dataDir, ".secretary-key");
  const configFile = path.join(dataDir, "secretary-config.json");
  const legacy = JSON.stringify({
    enabled: true, provider: "custom", model: "old-model", baseUrl: "http://127.0.0.1:1",
    lastHandshake: { ok: true }, hasApiKey: true, externalApiEnabled: true,
  });
  fs.writeFileSync(keyFile, "legacy-fixture");
  fs.writeFileSync(configFile, legacy);
  const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true });
  const { port, token } = await app.start();
  const base = `http://127.0.0.1:${port}`;
  const request = fetch;
  const upstream = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected upstream"); });
  try {
    const api = (route, method = "GET", body) => request(base + "/api/secretary/" + route, {
      method, headers: { "x-ps-token": token, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const { config } = await (await api("config")).json();
    assert.equal(config.externalApiEnabled, false);
    assert.equal(config.enabled, false);
    assert.equal(config.provider, "none");
    assert.equal(config.hasApiKey, false);
    assert.equal(config.lastHandshake, null);
    assert.equal(config.baseUrl, "");
    assert.equal(config.model, "");
    assert.deepEqual(config.skillPacks, SKILL_PACKS);
    assert.doesNotMatch(JSON.stringify(config), /legacy-fixture|old-model/);

    for (const route of ["config", "handshake", "test", "models", "discover", "turn"]) {
      const res = await api(route, route === "config" ? "PUT" : "POST", {
        enabled: true, externalApiEnabled: true, provider: "custom", apiKey: "new-fixture",
        baseUrl: "http://127.0.0.1:1", message: "测试",
      });
      assert.equal(res.status, 409, route);
      assert.match((await res.json()).error, /外接 API 已关闭/);
    }
    assert.equal((await api("handshake", "POST", {})).status, 409);
    assert.equal(fs.readFileSync(configFile, "utf8"), legacy);
    assert.equal(fs.readFileSync(keyFile, "utf8"), "legacy-fixture");
    const sec = app.orchestrator.secretary;
    const explicit = await sec.intercept({ message: "@秘书 帮我评审代码" });
    assert.equal(explicit.handled, true);
    assert.match(explicit.result.replyMessage.text, /外接 API 已关闭/);
    assert.equal((await sec.intercept({ message: "普通输入" })).handled, false);
    assert.equal((await api("memory")).status, 200);
    const cleared = await api("config", "PUT", { clearApiKey: true, enabled: false });
    assert.equal(cleared.status, 200);
    assert.equal(fs.existsSync(keyFile), false);
    assert.equal(JSON.parse(fs.readFileSync(configFile, "utf8")).baseUrl, "");
    assert.equal(upstream.mock.callCount(), 0);
  } finally {
    await app.stop();
  }
});

test("P0.2 五张官方技能卡的 v1 输入输出、步骤及规划器白名单保持一致", () => {
  const expected = [
    ["skill.cross_review", "代码评审", "diff", "allowedPaths", "findings", "outOfScope"],
    ["skill.bug_triage_relay", "测试修复", "verifyCommands", "failure", "fix", "verified"],
    ["skill.repo_guide_and_tree", "进度同步", "status", "checks", "proposedStatus", "blockers"],
    ["skill.ledger_reconcile", "账本核对", "partition", "baseline", "current", "deltaTokens", "anomalies"],
    ["skill.release_package", "发布打包", "version", "artifacts", "checksums", "blockers"],
  ];
  const { systemPrompt } = buildSecretaryPlanningPrompts({ userPrompt: "核对" });
  assert.equal(SKILL_PACKS.length, expected.length);
  for (const [i, pack] of SKILL_PACKS.entries()) {
    assert.equal(pack.version, 1);
    assert.ok(pack.trigger && pack.stopOn && pack.steps.length);
    assert.deepEqual([pack.id, pack.title, ...pack.inputSchema.required.slice(1),
      ...pack.outputSchema.required.slice(2)], expected[i]);
    assert.deepEqual(pack.outputSchema.required.slice(0, 2), ["summary", "evidence"]);
    assert.equal(pack.inputSchema.required[0], "taskId");
    for (const schema of [pack.inputSchema, pack.outputSchema]) {
      assert.deepEqual(Object.keys(schema.properties), schema.required);
      assert.equal(schema.additionalProperties, false);
      assert.throws(() => { schema.properties[schema.required[0]].type = "null"; }, TypeError);
    }
    assert.ok(systemPrompt.includes(pack.id));
    assert.equal(validateAndNormalizePlan({ skillId: pack.id }).plan.skillId, pack.id);
  }
  assert.equal(validateAndNormalizePlan({ skillId: "invented", intent: "review" }).plan.skillId, "skill.cross_review");
  assert.equal(validateAndNormalizePlan({ skillId: "invented" }).plan.skillId, "skill.general_dispatch");
});
