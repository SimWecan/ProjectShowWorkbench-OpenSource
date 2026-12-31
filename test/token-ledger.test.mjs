import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createTokenLedger,
  computeRecordCostUsd,
  convertUsdToCurrency,
  resolveAttributionByPath,
  mergeAndDeduplicateRecords,
} from "../server/ledger/index.mjs";
import { createSecretaryTrace } from "../server/secretary/trace.mjs";
import { createApp } from "../server/app.mjs";

function makeTempDir(prefix = "ps-ledger-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("multi-currency pricing, cache discount, custom override and local zero-cost", () => {
  const deepseekCost = computeRecordCostUsd(
    { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedTokens: 500_000 },
    "deepseek-chat"
  );
  // nonCachedInput = 500k * 0.27/1M = 0.135, cached = 500k * 0.07/1M = 0.035, output = 1M * 1.10/1M = 1.10 => 1.27
  assert.ok(Math.abs(deepseekCost - 1.27) < 1e-4, `expected ~1.27, got ${deepseekCost}`);

  const localCost = computeRecordCostUsd(
    { inputTokens: 500_000, outputTokens: 200_000 },
    "qwen2.5:14b",
    { isLocalZeroCost: true }
  );
  assert.equal(localCost, 0);

  const ollamaCost = computeRecordCostUsd(
    { inputTokens: 500_000, outputTokens: 200_000 },
    "ollama/llama3"
  );
  assert.equal(ollamaCost, 0);

  const customCost = computeRecordCostUsd(
    { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    "my-custom-model",
    { customPricing: { "my-custom-model": { input: 2.0, output: 8.0 } } }
  );
  assert.equal(customCost, 10);

  const rates = { USD: 1, CNY: 7.25, EUR: 0.92, JPY: 152 };
  assert.equal(convertUsdToCurrency(1, "USD", rates), 1);
  assert.equal(convertUsdToCurrency(1, "CNY", rates), 7.25);
  assert.equal(convertUsdToCurrency(1, "EUR", rates), 0.92);
  assert.equal(convertUsdToCurrency(1, "JPY", rates), 152);
});

test("multi-workspace, multi-project and worktree longest-prefix cwd attribution", () => {
  const projects = [
    { id: "proj-a", name: "App", rootPath: "/Users/dev/work/app", workspaceId: "ws-work", workspaceName: "work" },
    { id: "proj-a2", name: "AppV2", rootPath: "/Users/dev/work/app-v2", workspaceId: "ws-work", workspaceName: "work" },
    { id: "proj-b", name: "Lab", rootPath: "/Users/dev/personal/lab", workspaceId: "ws-personal", workspaceName: "personal" },
  ];
  const tasks = [
    {
      id: "t-wt-1",
      projectId: "proj-a",
      runs: [{ worktreePath: "/Users/dev/work/app/.worktrees/feat-auth" }],
    },
  ];

  // Longest prefix must match app-v2 instead of app
  const attrV2 = resolveAttributionByPath("/Users/dev/work/app-v2/src/index.mjs", projects, tasks);
  assert.equal(attrV2.projectId, "proj-a2");
  assert.equal(attrV2.workspaceName, "work");

  // Worktree path attribution
  const attrWt = resolveAttributionByPath("/Users/dev/work/app/.worktrees/feat-auth/server.mjs", projects, tasks);
  assert.equal(attrWt.projectId, "proj-a");
  assert.equal(attrWt.taskId, "t-wt-1");
  assert.equal(attrWt.worktreePath, "/Users/dev/work/app/.worktrees/feat-auth");

  // Unmatched path falls back to unassigned
  const attrNone = resolveAttributionByPath("/tmp/random-dir", projects, tasks);
  assert.equal(attrNone.projectId, "unassigned");
});

test("secretary per-project isolation, api vs local separation and scrubSecrets in trace log", () => {
  const dir = makeTempDir();
  try {
    const projects = [
      { id: "proj-alpha", name: "Alpha", rootPath: path.join(dir, "ws1", "alpha"), workspaceId: "ws-1", workspaceName: "WS1" },
      { id: "proj-beta", name: "Beta", rootPath: path.join(dir, "ws2", "beta"), workspaceId: "ws-2", workspaceName: "WS2" },
    ];
    const ledger = createTokenLedger({ dataDir: dir, getProjects: () => projects });
    const trace = createSecretaryTrace({ dataDir: dir, tokenLedger: ledger });

    // Record secretary-api call for Alpha with sensitive token in preview
    const resApi = trace.recordTurnUsage({
      project: projects[0],
      turnId: "turn-1",
      requestId: "req-alpha-1",
      phase: "plan",
      provider: "deepseek",
      model: "deepseek-chat",
      usage: { inputTokens: 10_000, outputTokens: 2_000, totalTokens: 12_000 },
      promptPreview: "Use key sk-1234567890abcdefghijklmnop to inspect Alpha",
      replyPreview: "Authorization: Bearer secret_token_abcdef123456",
    });
    assert.equal(resApi.ledgerRecord.client, "secretary-api");
    assert.equal(resApi.ledgerRecord.projectId, "proj-alpha");
    assert.ok(resApi.ledgerRecord.costUsd > 0);

    // Record secretary-local call for Beta (zero cost)
    const resLocal = trace.recordTurnUsage({
      project: projects[1],
      turnId: "turn-2",
      requestId: "req-beta-1",
      phase: "digest",
      provider: "ollama",
      model: "qwen2.5:14b",
      usage: { inputTokens: 8_000, outputTokens: 1_500, totalTokens: 9_500 },
      isLocalZeroCost: true,
    });
    assert.equal(resLocal.ledgerRecord.client, "secretary-local");
    assert.equal(resLocal.ledgerRecord.projectId, "proj-beta");
    assert.equal(resLocal.ledgerRecord.costUsd, 0);

    // Verify per-project isolation
    const sumAlpha = ledger.getSummary({ projectId: "proj-alpha" });
    assert.equal(sumAlpha.totals.totalTokens, 12_000);
    assert.equal(sumAlpha.totals.secretaryTokens, 12_000);
    const sumBeta = ledger.getSummary({ projectId: "proj-beta" });
    // P1.3: local generation uses the runtime counter, never paid API totals.
    assert.equal(sumBeta.totals.totalTokens, 0);
    assert.equal(sumBeta.localSecretary.calls, 1);
    assert.equal(sumBeta.totals.calls, 0);
    assert.equal(resLocal.ledgerRecord.totalTokens, 0);
    assert.equal(sumBeta.totals.costUsd, 0);

    // Verify scrubSecrets in secretary-traces.ndjson
    const traceFile = path.join(dir, "secretary-traces.ndjson");
    assert.ok(fs.existsSync(traceFile));
    const raw = fs.readFileSync(traceFile, "utf8");
    assert.ok(!raw.includes("sk-1234567890abcdefghijklmnop"), "API key should be scrubbed from trace file");
    assert.ok(!raw.includes("secret_token_abcdef123456"), "Bearer token should be scrubbed from trace file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("daily persistence, legacy ndjson compatibility and dual-source fusion dedup", () => {
  const dir = makeTempDir();
  try {
    const projRoot = path.join(dir, "workspace-x", "demo-app");
    fs.mkdirSync(projRoot, { recursive: true });
    const projects = [
      { id: "proj-demo", name: "DemoApp", rootPath: projRoot, workspaceId: "ws-x", workspaceName: "WorkspaceX" },
    ];

    // Write a legacy token-ledger.ndjson record from last month
    const legacyRecord = {
      id: "led-legacy-1",
      ts: "2026-10-15T09:00:00.000Z",
      source: "main",
      client: "api-member",
      isSecretary: false,
      provider: "openai",
      model: "gpt-4o",
      workspaceId: "ws-x",
      workspaceName: "WorkspaceX",
      projectId: "proj-demo",
      projectName: "DemoApp",
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      costUsd: 0.0075,
    };
    fs.writeFileSync(path.join(dir, "token-ledger.ndjson"), `${JSON.stringify(legacyRecord)}\n`, "utf8");

    const ledger = createTokenLedger({ dataDir: dir, getProjects: () => projects });

    // Record native entry on 2026-11-20
    const r1 = ledger.recordUsage({
      ts: "2026-11-20T10:00:00.000Z",
      requestId: "req-dup-100",
      client: "claude-code",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      cwd: projRoot,
      inputTokens: 4000,
      outputTokens: 1000,
      totalTokens: 5000,
    });
    assert.equal(r1.deduped, false);

    // Duplicate requestId must be ignored
    const rDup = ledger.recordUsage({
      ts: "2026-11-20T10:00:02.000Z",
      requestId: "req-dup-100",
      client: "claude-code",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      cwd: projRoot,
      inputTokens: 4000,
      outputTokens: 1000,
      totalTokens: 5000,
    });
    assert.equal(rDup.deduped, true);

    // Verify daily file exists
    const dailyFile = path.join(dir, "ledger", "ledger-2026-11-20.json");
    assert.ok(fs.existsSync(dailyFile), "daily ledger json file should be created");

    // Prepare local CLI JSONL log containing 1 duplicate (within ±10s) and 1 unique record
    const cliLogDir = path.join(dir, "mock-claude-logs");
    fs.mkdirSync(cliLogDir, { recursive: true });
    const logLines = [
      JSON.stringify({
        timestamp: "2026-11-20T10:00:04.000Z",
        cwd: projRoot,
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 4000, output_tokens: 1000 },
      }),
      JSON.stringify({
        timestamp: "2026-11-20T11:30:00.000Z",
        cwd: projRoot,
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 2000, output_tokens: 500 },
      }),
    ];
    fs.writeFileSync(path.join(cliLogDir, "session-1.jsonl"), `${logLines.join("\n")}\n`, "utf8");

    ledger.updateConfig({
      localLogPaths: [{ dir: cliLogDir, client: "claude-code" }],
      enableLocalLogFusion: true,
    });

    const summary = ledger.getSummary({ month: "2026-11", includeLocalLogs: true });
    // Legacy (1500) + native (5000) + 1 unique local CLI log (2500) = 9000; duplicate local log deduped
    assert.equal(summary.totals.totalTokens, 9000);
    assert.equal(summary.fusionStats.dedupedCount, 1);
    assert.equal(summary.fusionStats.localLogCount, 2);

    // Cross-month calendar check for Oct 2026 (legacy record) and Nov 2026
    const octCal = ledger.getCalendar({ month: "2026-10", includeLocalLogs: true });
    assert.equal(octCal.month, "2026-10");
    assert.equal(octCal.calendar.totalTokens, 1500);

    const novCal = ledger.getCalendar({ month: "2026-11", includeLocalLogs: true });
    assert.equal(novCal.month, "2026-11");
    assert.equal(novCal.calendar.totalTokens, 7500);

    // Pure function dedup check
    const merged = mergeAndDeduplicateRecords(
      [{ id: "n1", ts: "2026-11-20T12:00:00.000Z", model: "gpt-4o", inputTokens: 100, outputTokens: 50 }],
      [{ id: "l1", ts: "2026-11-20T12:00:05.000Z", model: "gpt-4o", inputTokens: 100, outputTokens: 50 }]
    );
    assert.equal(merged.records.length, 1);
    assert.equal(merged.stats.dedupedCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP /api/ledger/* endpoints enforce auth and support summary, calendar, config, scan-local and clear", async () => {
  const dir = makeTempDir();
  const repoDir = path.join(dir, "ws-http", "proj-http");
  fs.mkdirSync(repoDir, { recursive: true });

  const app = createApp({ dataDir: dir, port: 0, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  const authHeaders = { "x-ps-token": info.token, "Content-Type": "application/json" };

  try {
    // Route auth check: missing token must be rejected with 401
    const unauthRes = await fetch(`${baseUrl}/api/ledger/summary`);
    assert.equal(unauthRes.status, 401);

    const project = app.orchestrator.registerProject({
      rootPath: repoDir,
      name: "HttpProj",
      workspaceId: "ws-http",
      workspaceName: "HttpWS",
    });

    app.orchestrator.tokenLedger.recordUsage({
      ts: "2026-12-05T08:00:00.000Z",
      projectId: project.id,
      client: "api-member",
      provider: "deepseek",
      model: "deepseek-chat",
      inputTokens: 10_000,
      outputTokens: 5_000,
      totalTokens: 15_000,
    });
    app.orchestrator.tokenLedger.recordUsage({
      ts: "2026-12-05T08:10:00.000Z",
      projectId: project.id,
      client: "secretary-api",
      isSecretary: true,
      provider: "deepseek",
      model: "deepseek-chat",
      inputTokens: 3_000,
      outputTokens: 1_000,
      totalTokens: 4_000,
    });

    // GET /api/ledger/summary
    const sumRes = await fetch(
      `${baseUrl}/api/ledger/summary?month=2026-12&projectId=${encodeURIComponent(project.id)}`,
      { headers: authHeaders }
    );
    assert.equal(sumRes.status, 200);
    const sumData = await sumRes.json();
    assert.equal(sumData.ok, true);
    assert.equal(sumData.totals.totalTokens, 19_000);
    assert.equal(sumData.totals.secretaryTokens, 4_000);
    assert.equal(sumData.totals.mainTokens, 15_000);
    assert.ok(sumData.byWorkspace.some((w) => w.workspaceName === "HttpWS"));
    assert.ok(sumData.byProject.some((p) => p.projectId === project.id));
    assert.ok(sumData.byClient.length >= 2);

    // GET /api/ledger/calendar
    const calRes = await fetch(`${baseUrl}/api/ledger/calendar?month=2026-12`, { headers: authHeaders });
    assert.equal(calRes.status, 200);
    const calData = await calRes.json();
    assert.equal(calData.ok, true);
    assert.equal(calData.month, "2026-12");
    assert.equal(calData.calendar.totalTokens, 19_000);

    // PUT /api/ledger/config (switch currency to EUR)
    const putRes = await fetch(`${baseUrl}/api/ledger/config`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ currency: "EUR", rates: { EUR: 0.9 } }),
    });
    assert.equal(putRes.status, 200);
    const putData = await putRes.json();
    assert.equal(putData.config.currency, "EUR");
    assert.equal(putData.config.symbol, "€");

    // POST /api/ledger/scan-local
    const scanRes = await fetch(`${baseUrl}/api/ledger/scan-local`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ force: true }),
    });
    assert.equal(scanRes.status, 200);
    const scanData = await scanRes.json();
    assert.equal(scanData.ok, true);

    // DELETE /api/ledger/records
    const delRes = await fetch(`${baseUrl}/api/ledger/records`, { method: "DELETE", headers: authHeaders });
    assert.equal(delRes.status, 200);
    const afterDel = await (await fetch(`${baseUrl}/api/ledger/summary`, { headers: authHeaders })).json();
    assert.equal(afterDel.totals.totalTokens, 0);
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("修改 customPricing 自动按最长前缀重算历史账单，且 Anthropic 缓存读取不压扁未缓存输入", () => {
  const dir = makeTempDir("ps-ledger-recalc-");
  try {
    const ledger = createTokenLedger({ dataDir: dir });
    // 先按默认单价写入一条历史记录
    const rec = ledger.recordUsage({
      ts: "2026-12-10T12:00:00+08:00",
      client: "deepseek",
      provider: "deepseek",
      model: "deepseek-reasoner-v2",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
    });
    const oldCostUsd = rec.costUsd;

    // 故意把短前缀 "deepseek" 写在更精确前缀 "deepseek-reasoner" 之前，检验最长前缀命中
    ledger.updateConfig({
      currency: "CNY",
      rates: { USD: 1, CNY: 7.0, EUR: 0.92, JPY: 152 },
      customPricing: {
        deepseek: { input: 0.2, output: 0.8, cacheRead: 0.02 },
        "deepseek-reasoner": { input: 1.0, output: 4.0, cacheRead: 0.1 },
      },
    });

    // 预期：1M * 1.0 + 0.5M * 4.0 = 3.0 USD = 21.0 CNY
    const sum = ledger.getSummary();
    assert.notEqual(sum.totals.costUsd, oldCostUsd);
    assert.equal(sum.totals.costUsd, 3);
    assert.equal(sum.totals.cost, 21);

    // 磁盘持久化文件中的 costUsd 也应同步回写为 3
    const persisted = ledger.readAllRecords();
    assert.equal(persisted[0].costUsd, 3);

    // Anthropic JSONL：input_tokens=1000（未缓存），cache_read_input_tokens=50000，output_tokens=200
    const logDir = path.join(dir, "claude-logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, "session.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-12-10T13:00:00+08:00",
        model: "claude-sonnet-4",
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 50_000,
          cache_creation_input_tokens: 2_000,
          output_tokens: 200,
        },
      })}\n`,
      "utf8"
    );
    const scan = ledger.scanLocalLogs({ logPaths: [{ dir: logDir, client: "claude" }], force: true });
    assert.equal(scan.records.length, 1);
    const r = scan.records[0];
    assert.equal(r.inputTokens, 51_000);
    assert.equal(r.cachedTokens, 50_000);
    assert.equal(r.cacheWriteTokens, 2_000);
    assert.equal(r.totalTokens, 53_200);
    // 1000*3 + 50000*0.3 + 2000*3.75 + 200*15 = 3000 + 15000 + 7500 + 3000 = 28500 / 1e6 = 0.0285 USD
    assert.ok(Math.abs(r.costUsd - 0.0285) < 1e-6, `expected 0.0285 USD, got ${r.costUsd}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
