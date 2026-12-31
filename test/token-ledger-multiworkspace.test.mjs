import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import { createTokenLedger } from "../server/ledger/index.mjs";
import { toLocalDayKey } from "../server/ledger/usage-analyzer.mjs";
import { createSecretaryTrace } from "../server/secretary/trace.mjs";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-partitions-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const projects = ["ProjectShow", "Thinking Desktop"].map((name, i) => ({
    name, id: "p" + i, workspaceId: "w" + i, workspaceName: "Workspace " + i,
    rootPath: path.join(dataDir, name),
  }));
  const runs = ["first", "retry"].map((id, i) => ({
    id, worktreePath: path.join(projects[0].rootPath, ".td-worktrees", id),
    startedAt: new Date(Date.now() - (2 - i) * 60000).toISOString(),
  }));
  const task = { id: "task", projectId: "p0", title: "评审任务", runs, activeRunId: "retry" };
  const events = [];
  const open = () => createTokenLedger({
    dataDir, getProjects: () => projects, getTasks: () => [task],
    thinkingDesktopApiUrl: false, onEvent: (type, payload) => events.push({ type, payload }),
  });
  const ledger = open();
  const write = patch => ledger.recordUsage({
    projectId: "p0", taskId: "task", runId: "retry", model: "fixture",
    inputTokens: 100, ...patch,
  });
  return { dataDir, projects, runs, task, ledger, open, write, events };
}

test("P1.3 基线按轮次恢复，不把别的任务、别的工程或回填估算当成审核证据", t => {
  const { ledger, write, open, runs, events } = fixture(t);
  ledger.updateConfig({ currency: "USD", taskTokenWarning: 150,
    customPricing: { fixture: { input: 10, output: 20, cacheRead: 1 } } });
  write({ requestId: "old", runId: "first", inputTokens: 120 });
  write({ requestId: "a", cachedTokens: 50, outputTokens: 10 });
  write({ requestId: "a", inputTokens: 99 });
  write({ taskId: "another", inputTokens: 9999 });
  write({ projectId: "p1", inputTokens: 9999 });
  write({ phase: "backfill-estimated", inputTokens: 9999 });
  write({ taskId: "", runId: "", cwd: runs[1].worktreePath, inputTokens: 40 });
  write({ inputTokens: 5 });
  const report = open().getTaskCost("task");
  assert.equal(report.runId, "retry");
  assert.equal(report.baseline.totalTokens, 120);
  assert.equal(report.delta.totalTokens, 155);
  assert.equal(report.reviewCost.costUsd, 0.0012);
  assert.equal(report.reviewCost.calls, 3);
  assert.equal(report.warning.active, true);
  assert.equal(events.filter(e => e.type === "ledger.task.warning").length, 1);
  assert.equal(ledger.getTaskCost("task", { runId: "first" }).delta.totalTokens, 120);
  assert.throws(() => ledger.getTaskCost("task", { projectId: "p1" }), { statusCode: 404 });
  assert.throws(() => ledger.getTaskCost("task", { runId: "absent" }), { statusCode: 404 });
  assert.throws(() => ledger.updateConfig({ taskTokenWarning: -1 }), { statusCode: 400 });
  ledger.updateConfig({ taskTokenWarning: 0, customPricing: { fixture: { input: 20, output: 40, cacheRead: 2 } } });
  assert.equal(ledger.getTaskCost("task").reviewCost.costUsd, 0.0024);
  assert.equal(ledger.getTaskCost("task").warning.active, false);
  ledger.clearRecords();
  assert.equal(ledger.getTaskCost("task").reviewCost.hasUsage, false);
});

test("P1.3 同一工作树重试按时间划分 CLI 用量，其他工程的相同用量不影响任务去重", t => {
  const { dataDir, ledger, runs, write } = fixture(t);
  runs[1].worktreePath = runs[0].worktreePath;
  const file = path.join(dataDir, "usage.jsonl");
  const usage = { model: "fixture", inputTokens: 517, cwd: runs[1].worktreePath };
  const ts = new Date().toISOString();
  fs.writeFileSync(file, [
    { ...usage, ts: runs[0].startedAt, requestId: "before" },
    { ...usage, ts, requestId: "cli" },
    { ...usage, ts, requestId: "cli" },
  ].map(row => JSON.stringify(row)).join("\n"));
  ledger.updateConfig({ enableLocalLogFusion: true, localLogPaths: [file], taskTokenWarning: 500 });
  write({ ts, projectId: "p1", taskId: "other", inputTokens: 517 });
  const report = ledger.getTaskCost("task");
  assert.equal(report.baseline.totalTokens, 517);
  assert.equal(report.delta.totalTokens, 517);
  assert.equal(report.warning.active, true);
});

test("P1.3 对账总览按工程守恒，任务成本只使用可追溯的原始用量", async t => {
  const { dataDir, ledger, write } = fixture(t);
  const dir = path.join(dataDir, "td");
  fs.mkdirSync(dir);
  const date = toLocalDayKey();
  fs.writeFileSync(path.join(dir, "stats-" + date + ".json"), JSON.stringify({
    date, usage: { codex: { input: 1000, output: 500, turns: 3, model: "gpt-4o" } },
  }));
  ledger.updateConfig({ enableLocalLogFusion: true, localLogPaths: [{ client: "thinking-desktop", dir }] });
  write({ client: "codex", inputTokens: 1000 });
  write({ client: "codex", projectId: "p1", taskId: "other", inputTokens: 2000 });
  const snapshot = await ledger.getSecretarySnapshot({ projectId: "p0", taskId: "task" });
  assert.equal(snapshot.source, "disk-stats");
  assert.equal(snapshot.overview.totalTokens, 1500);
  assert.equal(snapshot.partitions.find(p => p.id === "p0").totalTokens, 500);
  assert.equal(snapshot.partitions.find(p => p.id === "p1").totalTokens, 1000);
  assert.equal(snapshot.task.delta.totalTokens, 1000);
  ledger.clearRecords();
  write({ client: "codex", inputTokens: 100 });
  const partial = await ledger.getSecretarySnapshot({ taskId: "task" });
  assert.equal(partial.partitions.find(p => p.id === "unassigned").totalTokens, 1400);
  assert.equal(partial.task.delta.totalTokens, 100);
  assert.ok(!JSON.stringify(snapshot).includes(dataDir));
});

test("P1.3 慢速对账先返回缓存，同月合并刷新，清空后不恢复迟到的响应", async t => {
  const { dataDir } = fixture(t);
  let calls = 0;
  let release;
  const server = http.createServer((_req, res) => {
    const totalTokens = ++calls * 100;
    const send = () => res.end(JSON.stringify({ days: [{ date: toLocalDayKey(), totalTokens,
      bySource: { codex: { input: totalTokens, output: 0 } } }] }));
    if (calls === 1) send();
    else release = send;
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const opts = { dataDir, enableAutoWorkspaceScan: false,
    thinkingDesktopApiUrl: "http://127.0.0.1:" + server.address().port };
  const ledger = createTokenLedger(opts);
  ledger.updateConfig({ enableLocalLogFusion: true });
  assert.equal((await ledger.getSecretarySnapshot({ fresh: true })).overview.totalTokens, 100);
  const restarted = createTokenLedger(opts);
  const cached = await restarted.getSecretarySnapshot();
  assert.equal(cached.refreshing, true);
  assert.equal(cached.source, "cached-api");
  assert.equal(cached.overview.totalTokens, 100);
  const waiting = restarted.getSecretarySnapshot({ fresh: true });
  release();
  const live = await waiting;
  assert.equal(live.source, "live-api");
  assert.equal(live.refreshing, false);
  assert.equal(live.overview.totalTokens, 200);
  assert.equal(calls, 2);
  const late = restarted.getSecretarySnapshot({ fresh: true });
  await new Promise(resolve => server.once("request", resolve));
  restarted.clearRecords();
  release();
  assert.equal((await late).overview.totalTokens, 0);
  assert.equal(createTokenLedger(opts).getSummary().fusionStats.thinkingDesktopSource, "none");
});

test("P1.3 本地推理只汇总耗时及内存，不泄露回复，不混入热力图、调用数或 Token", async t => {
  const { dataDir, projects, ledger, open, write } = fixture(t);
  const trace = createSecretaryTrace({ dataDir, tokenLedger: ledger });
  for (const n of [1, 2, 2]) {
    trace.recordTurnUsage({
      requestId: "sec-" + n, project: projects[0], taskId: "task", runId: "retry",
      provider: "local", isLocalZeroCost: true, latencyMs: n * 100, peakRssBytes: n * 800000000,
      usage: { inputTokens: 2500, outputTokens: 500 }, replyPreview: "PRIVATE-ANSWER",
    });
  }
  write({ requestId: "worker" });
  const restored = open();
  const s = restored.getSummary({ projectId: "p0" });
  assert.deepEqual(s.localSecretary, { calls: 2, latencyMs: 300, peakRssBytes: 1600000000, costUsd: 0 });
  assert.equal(s.totals.totalTokens, 100);
  assert.equal(s.calendar.totalCalls, 1);
  assert.equal(s.allTimeTotals.calls, 1);
  assert.equal(restored.getSummary({ projectId: "p1" }).localSecretary.calls, 0);
  assert.equal(restored.getSummary({ endDate: "2001-01-01" }).localSecretary.calls, 0);
  assert.equal(restored.getTaskCost("task").reviewCost.localSecretary.calls, 2);
  assert.equal(restored.getTaskCost("task").delta.totalTokens, 100);
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir, "secretary-traces.ndjson"), "utf8"), /PRIVATE-ANSWER/);
});

test("P1.3 秘书分区、任务和审核 HTTP 接口需要鉴权并校验工程归属", async t => {
  const { dataDir } = fixture(t);
  const app = createSecretaryApp({ port: 0, dataDir, dryRunLaunch: true });
  const { port, token } = await app.start();
  const api = async (route, body, auth = true) => {
    const res = await fetch("http://127.0.0.1:" + port + "/api/" + route, {
      method: body ? "POST" : "GET", headers: { "Content-Type": "application/json",
        "x-ps-token": auth ? token : "" }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  try {
    const project = (await api("projects", { name: "ProjectShow", rootPath: dataDir })).data.project;
    const task = (await api("projects/" + project.id + "/tasks", {
      title: "审核", contract: { goal: "核对账本" },
    })).data.task;
    app.orchestrator.tokenLedger.recordUsage({ projectId: project.id, taskId: task.id,
      model: "gpt-4o", inputTokens: 2000, outputTokens: 100 });
    const url = "ledger/tasks/" + task.id;
    for (const route of [url, url + "/review-cost", "secretary/ledger"]) {
      assert.equal((await api(route, null, false)).status, 401);
    }
    assert.equal((await api(url + "?projectId=wrong")).status, 404);
    assert.equal((await api(url)).data.delta.totalTokens, 2100);
    const review = (await api(url + "/review-cost")).data.reviewCost;
    assert.equal(review.hasUsage, true);
    assert.ok(review.costUsd > 0);
    const snapshot = (await api("secretary/ledger?taskId=" + task.id)).data;
    assert.deepEqual(snapshot.task.reviewCost, review);
  } finally { await app.stop(); }
});
