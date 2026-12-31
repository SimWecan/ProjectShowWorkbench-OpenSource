import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { parseModelKnowledge } from "../server/secretary/model-knowledge.mjs";

const model = {
  id: "sample", name: "Sample", brand: "openai",
  capabilities: { planning: 5, coding: 8.5, refactor: 6, debugging: 8, review: 7, research: 4, ui_design: 3, writing: 9 },
  thinkingProfiles: Object.fromEntries(["none", "low", "medium", "high"].map((level, i) =>
    [level, { quality: i + 6, speed: 9 - i, priceIndex: i }])),
};
const plan = { id: "team", name: "团队", brand: "openai", modelId: "sample",
  billing: "subscription_capped", priceIndex: 1.5, quotaAbundance: 72 };
const pack = { version: 1, models: [model], subscriptionPlans: [plan] };
const base = "/secretary/model-knowledge";
const md = [
  "# models",
  "|id|name|brand|planning|coding|refactor|debugging|review|research|ui_design|writing|",
  "|---|---|---|---|---|---|---|---|---|---|---|",
  "|sample|Sample|openai|5|8.5|6|8|7|4|3|9|",
  "## thinkingProfiles",
  "|modelId|level|quality|speed|priceIndex|",
  "|sample|none|6|9|0|", "|sample|low|7|8|1|", "|sample|medium|8|7|2|", "|sample|high|9|6|3|",
  "## subscriptionPlans",
  "|id|name|brand|modelId|billing|priceIndex|quotaAbundance|",
  "|team|团队|openai|sample|subscription_capped|1.5|72|",
].join("\r\n");

test("T1 JSON、Markdown 表格与代码块导入结果一致，忽略包外字段", () => {
  const json = JSON.stringify({ ...pack, bindings: [{ memberId: "bogus" }] });
  for (const input of [json, "# 示例\n```json\n" + json + "\n```", md]) {
    assert.deepEqual(parseModelKnowledge(input), pack);
  }
});

test("T1 拒绝缺维、非法档位、越界、重复和敏感字段", () => {
  for (const bad of [
    md.replace("|high|", "|low|"), md.replace("|high|", "|max|"), md.replace("8.5", ""),
    md.replace("8.5", "10.1"), md.replace("72", "101"), md.replace("8.5", "-1"),
    { models: [model, model] }, { models: [{ ...model, thinkingProfiles: {} }] },
    { subscriptionPlans: [{ ...plan, name: "sk-" + "a".repeat(24) }] },
    { version: 2, models: [model] }, "# empty", "{", {},
  ]) assert.throws(() => parseModelKnowledge(bad), { statusCode: 400 });
});

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-knowledge-"));
  let app, info;
  async function restart() {
    if (app) await app.stop();
    app = createApp({ port: 0, dataDir, dryRunLaunch: true });
    info = await app.start();
  }
  t.after(async () => {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await restart();
  async function api(route, method = "GET", body, status = 200, type = "application/json") {
    const response = await fetch("http://127.0.0.1:" + info.port + "/api" + route, {
      method, headers: { "x-ps-token": status === 401 ? "" : info.token, "content-type": type },
      body: type === "application/json" ? JSON.stringify(body) : body,
    });
    const result = await response.json();
    assert.equal(response.status, status, route + " " + result.error);
    return result;
  }
  return { api, restart, file: path.join(dataDir, "model-knowledge.json") };
}

test("T1 认知库鉴权、合并更新、引用完整性与事务回滚", async t => {
  const { api, file } = await fixture(t);
  await api(base + "/import", "POST", pack, 401);
  await api(base, "GET", undefined, 401);
  await api(base + "/import", "POST", { subscriptionPlans: [plan] }, 400);
  assert.equal(fs.existsSync(file), false);
  await api(base + "/import", "POST", md, 200, "text/markdown; charset=utf-8");
  const before = fs.readFileSync(file, "utf8");
  await api(base + "/import", "POST", { models: [{ ...model, brand: "other" }] }, 400);
  await api(base + "/import", "POST", { format: "html", content: md }, 400);
  await api(base + "/import", "POST", "a".repeat(1024 * 1024 + 1), 413, "text/markdown");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  const catalog = await api(base);
  assert.deepEqual(catalog.models, [model]);
  assert.equal(catalog.schema.dimensions.length, 8);
  assert.equal(catalog.schema.levels.length, 4);
  const { member, subscriptionPrompt } = await api("/members", "POST", { name: "Remote", kind: "api", brand: model.brand, model: model.id }, 201);
  assert.deepEqual(member.modelKnowledge, model);
  const other = await api("/members", "POST", { name: "Other", kind: "api", brand: "claude", model: model.id }, 201);
  assert.equal(other.member.modelKnowledge, undefined);
  assert.equal(subscriptionPrompt, undefined);
  await api("/members/" + member.id + "/subscription", "PUT", { planId: "team" }, 400);
});

const gui = { name: "Local", kind: "gui", brand: "openai" };
const resolve = card => "/interactions/" + card.requestId + "/resolve";
const choose = card => ({ action: "choose", selectedOption: card.options.find(opt => opt.includes("[team]")) });

test("T1 即使直接信任也需显式选择，写入费用和充裕度，重启及重导后保持绑定", async t => {
  const { api, restart, file } = await fixture(t);
  await api("/approval-policy", "POST", { approvalPolicy: "direct_trust" });
  await api(base + "/import", "POST", { format: "json", content: pack });
  const { member, subscriptionPrompt: card } = await api("/members", "POST", { ...gui, priceIndex: 9 }, 201);
  assert.equal(member.priceIndex, undefined);
  assert.equal(card.kind, "choice");
  await api(resolve(card), "POST", { action: "allow_once" }, 400);
  await api(resolve(card), "POST", { action: "choose", selectedOption: "team" }, 400);
  const selected = await api(resolve(card), "POST", choose(card));
  assert.equal(selected.member.priceIndex, 1.5);
  assert.equal(selected.member.quotaAbundance, 72);
  assert.equal(selected.member.billing, plan.billing);
  assert.deepEqual(selected.member.modelKnowledge, model);
  await api(resolve(card), "POST", choose(card), 409);
  const route = "/members/" + member.id;
  await api(route, "PATCH", { name: "Renamed" });
  await restart();
  const saved = (await api("/members")).members.find(m => m.id === member.id);
  assert.equal(saved.name, "Renamed");
  assert.equal(saved.subscriptionPlanId, "team");
  await api(base + "/import", "POST", { subscriptionPlans: [{ ...plan, modelId: undefined }] }, 409);
  await api(base + "/import", "POST", { subscriptionPlans: [{ ...plan, priceIndex: 0, quotaAbundance: 98 }] });
  assert.equal((await api(route + "/subscription")).member.priceIndex, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).bindings[0].quotaAbundance, 98);
  assert.equal((await api(base)).bindings, undefined);
  await api(route, "DELETE");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).bindings, []);
});

test("T1 重导、改品牌、移除时撤销旧卡，普通通知无法更改订阅", async t => {
  const { api } = await fixture(t);
  const { member, subscriptionPrompt: first } = await api("/members", "POST", gui, 201);
  const route = "/members/" + member.id;
  await api(base + "/import", "POST", { format: "markdown", content: md });
  await api(resolve(first), "POST", { action: "choose", selectedOption: first.options[0] }, 409);
  const { subscriptionPrompt: second } = await api(route + "/subscription/prompt", "POST", {}, 201);
  const { record } = await api("/interactions/notify", "POST", { ...second, requestId: "ordinary" }, 201);
  await api(resolve(record), "POST", choose(second));
  assert.equal((await api(route + "/subscription")).member.priceIndex, undefined);
  const { subscriptionPrompt: third } = await api(route, "PATCH", { brand: "claude" });
  assert.equal(choose(third).selectedOption, undefined);
  await api(resolve(second), "POST", choose(second), 409);
  await api(route + "/subscription", "PUT", { planId: "team" }, 400);
  await api(route, "DELETE");
  await api(resolve(third), "POST", { action: "choose", selectedOption: third.options[0] }, 409);
});

test("T1 显式指定、改选、清除或跳过方案，非法方案不创造成员", async t => {
  const { api } = await fixture(t);
  await api("/members", "POST", { ...gui, subscriptionPlanId: "missing" }, 400);
  const { member, subscriptionPrompt } = await api("/members", "POST", { ...gui, subscriptionPlanId: "ample" }, 201);
  assert.equal(subscriptionPrompt, undefined);
  assert.equal(member.priceIndex, 0);
  const path = "/members/" + member.id + "/subscription";
  assert.equal((await api(path, "PUT", { planId: "capped" })).member.quotaAbundance, 20);
  assert.equal((await api(path, "PUT", { planId: null })).member.subscriptionPlanId, undefined);
  const { subscriptionPrompt: card } = await api(path + "/prompt", "POST", {}, 201);
  await api(resolve(card), "POST", { action: "choose", selectedOption: "暂不设置" });
  assert.equal((await api(path)).member.priceIndex, undefined);
});

test("T1 多页订阅可选；认知库损坏时保留原文件与基础成员列表", async t => {
  const { api, restart, file } = await fixture(t);
  await api(base + "/import", "POST", { subscriptionPlans: Array.from({ length: 7 }, (_, i) =>
    ({ ...plan, modelId: undefined, id: "plan-" + i })) });
  const { member, subscriptionPrompt } = await api("/members", "POST", gui, 201);
  const next = await api(resolve(subscriptionPrompt), "POST", { action: "choose", selectedOption: "下一页" });
  const selectedOption = next.subscriptionPrompt.options.find(label => label.includes("[plan-6]"));
  const selected = await api(resolve(next.subscriptionPrompt), "POST", { action: "choose", selectedOption });
  assert.equal(selected.member.subscriptionPlanId, "plan-6");
  fs.writeFileSync(file, "{");
  await restart();
  await api(base + "/import", "POST", pack, 500);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  assert.ok((await api("/members")).members.some(m => m.id === member.id));
});

test("T5 视角持久化不改行为权重、调用记录或样本数，拒绝越界与非数字", async t => {
  const { api, restart } = await fixture(t);
  const memory = "/secretary/memory", url = memory + "/technical-depth";
  const before = (await api(memory)).behaviorProfile;
  await api(url, "PUT", { technicalDepth: 1 }, 401);
  for (const value of [null, "0.6", -1, 1.01]) await api(url, "PUT", { technicalDepth: value }, 400);
  const { behaviorProfile } = await api(url, "PUT", { technicalDepth: 0.9, sampleCount: 200 });
  assert.deepEqual(behaviorProfile, { ...before, updatedAt: behaviorProfile.updatedAt, technicalDepth: 0.9 });
  await restart();
  assert.deepEqual((await api(memory)).behaviorProfile, behaviorProfile);
});
