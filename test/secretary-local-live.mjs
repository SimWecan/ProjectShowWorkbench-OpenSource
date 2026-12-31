// Opt-in, real P1.1 runtime. Only the model directory is shared with ProjectShow.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-live-"));
const runtime = fileURLToPath(new URL("../data/local-slm", import.meta.url));
fs.symlinkSync(runtime, path.join(dataDir, "local-slm"), "dir");
const app = createSecretaryApp({ port: 0, dataDir, dryRunLaunch: true });
try {
  const info = await app.start();
  async function api(route, body) {
    const response = await fetch("http://127.0.0.1:" + info.port + "/api/secretary/" + route, {
      headers: { "x-ps-token": info.token, "Content-Type": "application/json" },
      method: body ? "POST" : "GET", body: JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(response.status, 200, value.error);
    return value;
  }
  const status = await api("local/status");
  console.log("initial", status);
  assert.equal(status.ok, true);
  assert.equal((await api("local/wake", {})).sleeping, false);
  for (const message of ["请直接回答，17 加 25 等于多少？", "请概括以下重复内容。" + "项目进度测试。".repeat(1750) + "只需一句话。"]) {
    const result = await api("turn", { message });
    console.log(result.status, result.plan.intent, result.plan.skillId, result.local,
      result.plan.directAnswer.slice(0, 100), result.replyMessage.latencyMs);
    assert.ok(result.local.inputTokens <= 2500);
    assert.ok(result.local.tokensPerSecond > 0 && Number.isFinite(result.local.tokensPerSecond));
    const { metrics } = await api("local/status");
    assert.equal(metrics.costUsd, 0);
    assert.equal(metrics.inference.phase, "completed");
    for (const field of ["tokensPerSecond", "inputTokens", "latencyMs", "peakRssBytes", "outputTokens"]) {
      assert.equal(metrics.inference[field], result.local[field], field);
    }
    assert.equal(result.local.requestClipped, message.length > 5000);
    assert.equal(result.plan.delegationMode, "suggest");
    assert.equal(result.plan.steps.length, 0);
    if (message.length < 100) assert.match(result.plan.directAnswer, /42|四十二/);
  }
  const snapshot = await api("ledger");
  assert.equal(snapshot.localSecretary.calls, 2);
  assert.ok(snapshot.localSecretary.latencyMs > 0);
  assert.equal(snapshot.overview.totalTokens, 0);
  assert.equal(snapshot.overview.cost, 0);
  assert.equal(snapshot.overview.calls, 0);
  console.log("local ledger", snapshot.localSecretary);

  // Isolate the real model from production records; only synthetic usage is supplied.
  const { orchestrator } = app;
  for (const [id, name] of [["ps", "ProjectShow"], ["td", "Thinking Desktop"]]) {
    const rootPath = path.join(dataDir, name);
    fs.mkdirSync(rootPath);
    orchestrator.registerProject({ id, name, rootPath });
  }
  const task = orchestrator.createTask("ps", { id: "verify", title: "账本核对" });
  orchestrator.tokenLedger.recordUsage({ taskId: task.id, projectId: "ps", inputTokens: 54321, model: "gpt-4o" });
  orchestrator.tokenLedger.recordUsage({ projectId: "td", inputTokens: 1234, model: "gpt-4o" });
  const answer = await api("turn", { projectId: "ps", selectedTaskId: task.id,
    message: "根据账本直接回答当前任务本轮消耗的 Token 数量，只返回数字。" });
  const result = await api("ledger?taskId=verify&projectId=ps");
  console.log("task", answer.plan.directAnswer.slice(0, 80), result.task.delta, result.task.warning, result.task.reviewCost.localSecretary);
  assert.equal(result.task.delta.totalTokens, 54321);
  assert.equal(result.overview.totalTokens, 55555);
  assert.equal(result.task.warning.active, true);
  assert.equal(result.task.reviewCost.localSecretary.calls, 1);
  assert.match(answer.plan.directAnswer.replaceAll(",", ""), /54321/);
} finally {
  await app.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
