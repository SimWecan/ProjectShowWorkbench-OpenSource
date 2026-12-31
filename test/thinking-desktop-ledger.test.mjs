import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createTokenLedger, encodePathSlug } from "../server/ledger/index.mjs";

test("Thinking Desktop 每日真实账目作为总览总额基准，并按通道引擎归因拆分到各工程与未归属工作区", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-th-ledger-"));
  const thData = path.join(tmpRoot, "thinking-data");
  const ledgerData = path.join(tmpRoot, "ledger-data");
  fs.mkdirSync(thData, { recursive: true });
  fs.mkdirSync(ledgerData, { recursive: true });

  const usage = {
    "deepseek-harness": { input: 1_000_000, cacheRead: 2_000_000, output: 500_000, turns: 5, model: "deepseek-flash" },
    "kimi-desktop": { input: 100_000, cacheRead: 200_000, output: 50_000, turns: 2, model: "k3d1-agent" },
  };
  fs.writeFileSync(
    path.join(thData, "stats-2026-12-14.json"),
    JSON.stringify({ date: "2026-12-14", totalEvents: 1, tools: {}, sources: {}, tokens: {}, usage }),
  );
  // 非 stats 的 JSON 不得被当成用量文件
  fs.writeFileSync(path.join(thData, "other.json"), JSON.stringify({ usage: { "deepseek-harness": { input: 999, output: 999 } } }));

  const projects = [
    { id: "prj_ps", name: "ProjectShow", rootPath: path.join(tmpRoot, "repo", "ProjectShow"), workspaceId: "ws-repo", workspaceName: "repo" },
    { id: "prj_td", name: "Thinking Desktop", rootPath: path.join(tmpRoot, "repo", "Thinking Desktop"), workspaceId: "ws-repo", workspaceName: "repo" },
  ];

  const usdToCny = 6.67;
  const customPricing = {
    "deepseek-flash": { input: 2 / usdToCny, cacheRead: 0.04 / usdToCny, output: 8 / usdToCny },
    "k3d1-agent": { input: 13 / usdToCny, cacheRead: 1.3 / usdToCny, output: 68 / usdToCny },
  };
  const ledger = createTokenLedger({ dataDir: ledgerData, getProjects: () => projects, enableAutoWorkspaceScan: false });
  ledger.updateConfig({
    currency: "CNY",
    rates: { USD: 1, CNY: usdToCny, EUR: 0.92, JPY: 152 },
    customPricing,
    enableLocalLogFusion: true,
    localLogPaths: [{ dir: thData, client: "thinking-desktop" }],
  });

  // 写入一条 ProjectShow 的 deepseek-harness 归因记录（将从 deepseek-harness 的 3,500,000 中拆分出 150,000 归属 ProjectShow）
  ledger.recordUsage({
    ts: "2026-12-14T10:00:00+08:00",
    projectId: "prj_ps",
    client: "deepseek-harness",
    provider: "deepseek",
    model: "deepseek-flash",
    inputTokens: 100_000,
    outputTokens: 50_000,
    totalTokens: 150_000,
  });

  const summary = ledger.getSummary({ startDate: "2026-12-14", endDate: "2026-12-14" });
  assert.equal(summary.currency, "CNY");
  assert.equal(summary.fusionStats.enabled, true);
  assert.equal(summary.fusionStats.referenceCount, 2);

  // 总览总额必须与 Thinking Desktop 真实账目完全一致（3,500,000 + 350,000 = 3,850,000 tok，7 次，≈ 11.04 CNY）
  assert.equal(summary.totals.totalTokens, 3_850_000);
  assert.equal(summary.totals.calls, 7);
  assert.ok(Math.abs(summary.totals.cost - 11.04) < 0.02, `expected overview cost ≈ 11.04 CNY, got ${summary.totals.cost}`);

  // ProjectShow 获得 150,000 tok，Thinking Desktop 工程为 0，剩余 3,700,000 tok 归入其他工作区/未归属
  assert.ok(summary.byProject.some((p) => p.projectId === "prj_ps" && p.totalTokens === 150_000));
  assert.ok(summary.byProject.some((p) => p.projectId === "prj_td" && p.totalTokens === 0));
  assert.ok(summary.byProject.some((p) => p.projectId === "unassigned" && p.totalTokens === 3_700_000));
  assert.ok(!summary.byProject.some((p) => p.projectId === "local-clients-thinking-desktop"));
  assert.deepEqual(
    summary.registeredProjects.map((p) => p.projectName),
    ["ProjectShow", "Thinking Desktop"],
  );

  // 独立对照项依然保留以便核对覆盖率
  const ref = summary.thinkingDesktopReference;
  assert.equal(ref.available, true);
  assert.equal(ref.totals.calls, 7);
  assert.equal(ref.totals.totalTokens, 3_850_000);
  assert.ok(Math.abs(ref.totals.cost - 11.04) < 0.02);
  assert.equal(ref.comparison.mainTokens, 3_850_000);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("12-02 至 12-14 多日 Thinking Desktop 真实总账与通道引擎按工程拆分守恒", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-th-reconcile-"));
  const thData = path.join(tmpRoot, "thinking-data");
  const ledgerData = path.join(tmpRoot, "ledger-data");
  const psRoot = path.join(tmpRoot, "repo", "ProjectShow");
  const tdRoot = path.join(tmpRoot, "repo", "Thinking Desktop");
  const dshSessions = path.join(tmpRoot, "dsh", "sessions");
  const kimiSessions = path.join(tmpRoot, "kimi", "sessions");
  fs.mkdirSync(thData, { recursive: true });
  fs.mkdirSync(ledgerData, { recursive: true });
  fs.mkdirSync(path.join(dshSessions, encodePathSlug(psRoot)), { recursive: true });
  fs.mkdirSync(path.join(dshSessions, encodePathSlug(tdRoot)), { recursive: true });

  const psMd5 = crypto.createHash("md5").update(psRoot).digest("hex");
  fs.mkdirSync(path.join(kimiSessions, psMd5, "sess-1"), { recursive: true });

  // 12-02 & 12-14 Thinking Desktop 真实 stats 文件
  fs.writeFileSync(
    path.join(thData, "stats-2026-12-02.json"),
    JSON.stringify({
      date: "2026-12-02",
      usage: {
        "deepseek-harness": { input: 500_000, cacheRead: 1_000_000, output: 100_000, turns: 10, model: "deepseek-flash" },
      },
    }),
  );
  fs.writeFileSync(
    path.join(thData, "stats-2026-12-14.json"),
    JSON.stringify({
      date: "2026-12-14",
      usage: {
        "deepseek-harness": { input: 1_000_000, cacheRead: 2_000_000, output: 500_000, turns: 20, model: "deepseek-flash" },
        "kimi-desktop": { input: 200_000, cacheRead: 400_000, output: 100_000, turns: 10, model: "k3d1-agent" },
        "gemini-desktop": { input: 100_000, cacheRead: 0, output: 20_000, turns: 5, model: null },
      },
    }),
  );

  // 通道引擎日志：
  // 12-02 deepseek-harness -> Thinking Desktop 800,000 tok (占 1,600,000 的一半)
  fs.writeFileSync(
    path.join(dshSessions, encodePathSlug(tdRoot), "s-1202.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-02T11:00:00+08:00",
      model: "deepseek-flash",
      usage: { input_tokens: 300_000, cache_read_input_tokens: 450_000, output_tokens: 50_000 },
    }) + "\n",
  );
  // 12-14 deepseek-harness -> ProjectShow 1,400,000 tok + Thinking Desktop 700,000 tok (共 2,100,000 < 3,500,000)
  fs.writeFileSync(
    path.join(dshSessions, encodePathSlug(psRoot), "s-1214.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-14T10:00:00+08:00",
      model: "deepseek-flash",
      usage: { input_tokens: 400_000, cache_read_input_tokens: 800_000, output_tokens: 200_000 },
    }) + "\n",
  );
  fs.writeFileSync(
    path.join(dshSessions, encodePathSlug(tdRoot), "s-1214.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-14T12:00:00+08:00",
      model: "deepseek-flash",
      usage: { input_tokens: 200_000, cache_read_input_tokens: 400_000, output_tokens: 100_000 },
    }) + "\n",
  );
  // 12-14 kimi-desktop conversation-context-usage.json 回退 -> ProjectShow 350,000 tok (占 700,000 的一半)
  fs.writeFileSync(path.join(kimiSessions, psMd5, "sess-1", "wire.jsonl"), "{}\n");
  fs.writeFileSync(
    path.join(kimiSessions, psMd5, "sess-1", "conversation-context-usage.json"),
    JSON.stringify({
      updated_at: "2026-12-14T14:00:00+08:00",
      model: "k3d1-agent",
      usage: { input_other: 100_000, input_cache_read: 200_000, output: 50_000 },
    }),
  );

  const projects = [
    { id: "prj_ps", name: "ProjectShow", rootPath: psRoot, workspaceId: "ws-repo", workspaceName: "repo" },
    { id: "prj_td", name: "Thinking Desktop", rootPath: tdRoot, workspaceId: "ws-repo", workspaceName: "repo" },
  ];

  const usdToCny = 6.67;
  const customPricing = {
    "deepseek-flash": { input: 2 / usdToCny, cacheRead: 0.04 / usdToCny, output: 8 / usdToCny },
    "k3d1-agent": { input: 13 / usdToCny, cacheRead: 1.3 / usdToCny, output: 68 / usdToCny },
    "gemini-chat": { input: 2, cacheRead: 0.4, output: 9 },
  };

  try {
    const ledger = createTokenLedger({ dataDir: ledgerData, getProjects: () => projects, enableAutoWorkspaceScan: false });
    ledger.updateConfig({
      currency: "CNY",
      rates: { USD: 1, CNY: usdToCny, EUR: 0.92, JPY: 152 },
      customPricing,
      enableLocalLogFusion: true,
      enableWorkspaceAiScan: true,
      localLogPaths: [
        { dir: thData, client: "thinking-desktop" },
        { dir: dshSessions, client: "deepseek-harness" },
        { dir: kimiSessions, client: "kimi-desktop" },
      ],
    });

    // 12-02 ~ 12-14 总览应完全等于 Thinking Desktop 真实总额:
    // 12-02 (1,600,000) + 12-14 (3,500,000 + 700,000 + 120,000) = 5,920,000 tok
    const allRange = ledger.getSummary({ startDate: "2026-12-02", endDate: "2026-12-14" });
    assert.equal(allRange.totals.totalTokens, 5_920_000);
    assert.equal(allRange.totals.calls, 45);
    assert.equal(allRange.totals.cost, allRange.thinkingDesktopReference.totals.cost);

    // 工程拆分精确守恒：
    // ProjectShow = 1,400,000 (dsh 12-14) + 350,000 (kimi 12-14) = 1,750,000
    // Thinking Desktop = 800,000 (dsh 12-02) + 700,000 (dsh 12-14) = 1,500,000
    // 其他工作区/未归属 = 5,920,000 - 1,750,000 - 1,500,000 = 2,670,000
    const psRow = allRange.byProject.find((p) => p.projectId === "prj_ps");
    const tdRow = allRange.byProject.find((p) => p.projectId === "prj_td");
    const unRow = allRange.byProject.find((p) => p.projectId === "unassigned");
    assert.equal(psRow.totalTokens, 1_750_000);
    assert.equal(tdRow.totalTokens, 1_500_000);
    assert.equal(unRow.totalTokens, 2_670_000);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("周期/单日过滤（startDate/endDate）同步裁剪工程消费与对照项，并保留完整日历与已录入工程划分", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ledger-range-"));
  try {
    const projects = [
      { id: "proj-td", name: "Thinking Desktop", rootPath: path.join(tmpRoot, "ws-dev", "thinking-desktop"), workspaceId: "ws-dev", workspaceName: "dev" },
      { id: "proj-ps", name: "ProjectShow", rootPath: path.join(tmpRoot, "ws-dev", "projectshow"), workspaceId: "ws-dev", workspaceName: "dev" },
    ];
    const ledger = createTokenLedger({ dataDir: tmpRoot, getProjects: () => projects });

    // 12-10 Thinking Desktop 工程消费 10,000 tok
    ledger.recordUsage({
      ts: "2026-12-10T10:00:00+08:00",
      projectId: "proj-td",
      provider: "deepseek",
      model: "deepseek-chat",
      inputTokens: 6_000,
      outputTokens: 4_000,
      totalTokens: 10_000,
    });
    // 12-14 ProjectShow 工程消费 25,000 tok
    ledger.recordUsage({
      ts: "2026-12-14T15:00:00+08:00",
      projectId: "proj-ps",
      provider: "deepseek",
      model: "deepseek-chat",
      inputTokens: 15_000,
      outputTokens: 10_000,
      totalTokens: 25_000,
    });

    // 仅看 2026-12-14 单日总览：两个已录入工程均展示，ProjectShow=25,000、Thinking Desktop=0（不混入 12-10 数据）
    const daySum = ledger.getSummary({
      month: "2026-12",
      startDate: "2026-12-14",
      endDate: "2026-12-14",
    });
    assert.deepEqual(daySum.dateRange, { startDate: "2026-12-14", endDate: "2026-12-14" });
    assert.equal(daySum.totals.totalTokens, 25_000);
    assert.equal(daySum.byProject.length, 2);
    assert.equal(daySum.byProject.find((p) => p.projectId === "proj-ps").totalTokens, 25_000);
    assert.equal(daySum.byProject.find((p) => p.projectId === "proj-td").totalTokens, 0);
    // 全量累计与月历仍保留 12-10 + 12-14 = 35,000
    assert.equal(daySum.allTimeTotals.totalTokens, 35_000);
    assert.equal(daySum.calendar.totalTokens, 35_000);
    assert.equal(daySum.byDay.length, 2);

    // 切换到单个工程「Thinking Desktop」：仅返回该工程
    const tdOnly = ledger.getSummary({ projectId: "proj-td" });
    assert.equal(tdOnly.totals.totalTokens, 10_000);
    assert.equal(tdOnly.byProject.length, 1);
    assert.equal(tdOnly.byProject[0].projectId, "proj-td");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("不可读本地日志路径降级跳过不崩溃，并记录 skippedPaths", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-th-perm-"));
  const ledgerData = path.join(tmpRoot, "ledger-data");
  fs.mkdirSync(ledgerData, { recursive: true });

  try {
    const ledger = createTokenLedger({ dataDir: ledgerData });
    ledger.updateConfig({
      enableLocalLogFusion: true,
      localLogPaths: [{ dir: path.join(tmpRoot, "non-existent-path"), client: "thinking-desktop" }],
    });

    const summary = ledger.getSummary();
    assert.equal(summary.fusionStats.skippedPaths.length, 1);
    assert.equal(summary.thinkingDesktopReference.available, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AI 工作区扫描器通过工作区路径/目录编码/MD5/文件路径精确定位各已录入工程消耗，并跳过未录入工程", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ws-ai-scan-"));
  const ledgerData = path.join(tmpRoot, "ledger-data");
  const psRoot = path.join(tmpRoot, "repo", "ProjectShow");
  const tdRoot = path.join(tmpRoot, "repo", "Thinking Desktop");
  const otherRoot = path.join(tmpRoot, "repo", "UnregisteredRepo");
  fs.mkdirSync(ledgerData, { recursive: true });
  fs.mkdirSync(psRoot, { recursive: true });
  fs.mkdirSync(tdRoot, { recursive: true });
  fs.mkdirSync(otherRoot, { recursive: true });

  const projects = [
    { id: "prj_ps", name: "ProjectShow", rootPath: psRoot, workspaceId: "ws-repo", workspaceName: "repo" },
    { id: "prj_td", name: "Thinking Desktop", rootPath: tdRoot, workspaceId: "ws-repo", workspaceName: "repo" },
  ];

  // 1. DeepSeek Harness：通过编码目录名（含空格路径 Thinking Desktop -> Thinking-Desktop）归因
  const dshSessions = path.join(tmpRoot, "dsh", "sessions");
  const dshTdDir = path.join(dshSessions, encodePathSlug(tdRoot));
  const dshOtherDir = path.join(dshSessions, encodePathSlug(otherRoot));
  fs.mkdirSync(dshTdDir, { recursive: true });
  fs.mkdirSync(dshOtherDir, { recursive: true });
  fs.writeFileSync(
    path.join(dshTdDir, "session-1.jsonl"),
    [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-14T10:00:00+08:00",
        model: "deepseek-chat",
        usage: { input_tokens: 40_000, cache_read_input_tokens: 60_000, output_tokens: 10_000 },
      }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(dshOtherDir, "session-other.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-14T10:05:00+08:00",
      model: "deepseek-chat",
      usage: { input_tokens: 999_999, output_tokens: 1_000 },
    }) + "\n",
  );

  // 2. Kimi Desktop：通过 md5(rootPath) 目录名 + wire.jsonl StatusUpdate 归因到 ProjectShow
  const kimiSessions = path.join(tmpRoot, "kimi", "sessions");
  const psMd5 = crypto.createHash("md5").update(psRoot).digest("hex");
  const kimiPsDir = path.join(kimiSessions, psMd5, "sess-abc");
  fs.mkdirSync(kimiPsDir, { recursive: true });
  fs.writeFileSync(
    path.join(kimiPsDir, "wire.jsonl"),
    JSON.stringify({
      timestamp: Math.floor(new Date("2026-12-14T11:00:00+08:00").getTime() / 1000),
      message: {
        type: "StatusUpdate",
        payload: {
          token_usage: {
            input_other: 20_000,
            input_cache_read: 30_000,
            output: 5_000,
          },
        },
      },
    }) + "\n",
  );

  // 3. Antigravity：通过 transcript.jsonl 中的文件路径 URI 归因到 ProjectShow
  const agBrain = path.join(tmpRoot, "antigravity", "brain", "conv-1");
  fs.mkdirSync(agBrain, { recursive: true });
  fs.writeFileSync(
    path.join(agBrain, "transcript.jsonl"),
    JSON.stringify({
      timestamp: "2026-12-14T12:00:00+08:00",
      model: "gemini-2.5-pro",
      file: `file://${encodeURI(path.join(psRoot, "server/ledger/index.mjs"))}`,
      usageMetadata: { promptTokenCount: 12_000, cachedContentTokenCount: 2_000, candidatesTokenCount: 3_000 },
    }) + "\n",
  );

  // 4. Codex：通过 session_meta.cwd 归因到 Thinking Desktop
  const codexSessions = path.join(tmpRoot, "codex", "sessions", "2026", "12", "14");
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.writeFileSync(
    path.join(codexSessions, "rollout-1.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: tdRoot } }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4" } }),
      JSON.stringify({
        timestamp: "2026-12-14T13:00:00+08:00",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 10_000, cached_input_tokens: 4_000, output_tokens: 2_000 },
          },
        },
      }),
    ].join("\n") + "\n",
  );

  try {
    const ledger = createTokenLedger({
      dataDir: ledgerData,
      getProjects: () => projects,
      enableAutoWorkspaceScan: false,
    });
    ledger.updateConfig({
      currency: "CNY",
      enableLocalLogFusion: true,
      enableWorkspaceAiScan: true,
      localLogPaths: [
        { dir: dshSessions, client: "deepseek-harness" },
        { dir: kimiSessions, client: "kimi-desktop" },
        { dir: path.join(tmpRoot, "antigravity", "brain"), client: "antigravity" },
        { dir: path.join(tmpRoot, "codex", "sessions"), client: "codex" },
      ],
    });

    const summary = ledger.getSummary({ startDate: "2026-12-14", endDate: "2026-12-14" });
    // ProjectShow: Kimi (20k+30k+5k = 55k) + Antigravity (12k+3k = 15k) = 70,000
    // Thinking Desktop: DSH (40k+60k+10k = 110k) + Codex (10k+2k = 12k) = 122,000
    // UnregisteredRepo (1,000,999) 必须被跳过
    assert.equal(summary.totals.totalTokens, 192_000);
    const psRow = summary.byProject.find((p) => p.projectId === "prj_ps");
    const tdRow = summary.byProject.find((p) => p.projectId === "prj_td");
    assert.equal(psRow.totalTokens, 70_000);
    assert.equal(tdRow.totalTokens, 122_000);

    // 单工程视图校验
    const psOnly = ledger.getSummary({ projectId: "prj_ps", startDate: "2026-12-14", endDate: "2026-12-14" });
    assert.equal(psOnly.totals.totalTokens, 70_000);
    assert.ok(psOnly.byClient.some((c) => c.client === "kimi-desktop" && c.totalTokens === 55_000));
    assert.ok(psOnly.byClient.some((c) => c.client === "antigravity" && c.totalTokens === 15_000));

    const tdOnly = ledger.getSummary({ projectId: "prj_td", startDate: "2026-12-14", endDate: "2026-12-14" });
    assert.equal(tdOnly.totals.totalTokens, 122_000);
    assert.ok(tdOnly.byClient.some((c) => c.client === "deepseek-harness" && c.totalTokens === 110_000));
    assert.ok(tdOnly.byClient.some((c) => c.client === "codex" && c.totalTokens === 12_000));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("严防重复计数：Thinking Desktop 覆盖日总览严格等于真实总额（338M），不叠加未匹配通道/估算回填/旧 Antigravity 条目/Kimi 双事件/重复目录", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-th-nodup-"));
  const thData = path.join(tmpRoot, "thinking-data");
  const ledgerData = path.join(tmpRoot, "ledger-data");
  const psRoot = path.join(tmpRoot, "repo", "ProjectShow");
  const tdRoot = path.join(tmpRoot, "repo", "Thinking Desktop");
  const kimiSessions = path.join(tmpRoot, "kimi", "sessions");
  const kimiSessionsLink = path.join(tmpRoot, "kimi-link", "sessions");
  const codexSessions = path.join(tmpRoot, "codex", "sessions");
  const claudeProjects = path.join(tmpRoot, "claude", "projects");
  const agBrain = path.join(tmpRoot, "antigravity", "brain", "conv-dup");

  fs.mkdirSync(thData, { recursive: true });
  fs.mkdirSync(ledgerData, { recursive: true });
  fs.mkdirSync(psRoot, { recursive: true });
  fs.mkdirSync(tdRoot, { recursive: true });
  fs.mkdirSync(codexSessions, { recursive: true });
  fs.mkdirSync(path.join(claudeProjects, encodePathSlug(psRoot)), { recursive: true });
  fs.mkdirSync(agBrain, { recursive: true });
  fs.mkdirSync(path.dirname(kimiSessionsLink), { recursive: true });

  const psMd5 = crypto.createHash("md5").update(psRoot).digest("hex");
  const kimiPsDir = path.join(kimiSessions, psMd5, "sess-1");
  fs.mkdirSync(kimiPsDir, { recursive: true });
  fs.symlinkSync(kimiSessions, kimiSessionsLink);

  // Thinking Desktop 2026-12-14 真实总额：
  // deepseek-harness: 200M + kimi-desktop: 80M + antigravity: 50M + anthropic(别名->claude): 8M = 338,000,000 tok
  // 同时故意包含一条历史遗留的 gemini-desktop(model=gemini-antigravity) 50M，必须被跳过不重复计入
  fs.writeFileSync(
    path.join(thData, "stats-2026-12-14.json"),
    JSON.stringify({
      date: "2026-12-14",
      usage: {
        "deepseek-harness": { input: 50_000_000, cacheRead: 140_000_000, output: 10_000_000, turns: 100, model: "deepseek-flash" },
        "kimi-desktop": { input: 20_000_000, cacheRead: 55_000_000, output: 5_000_000, turns: 40, model: "k3d1-agent" },
        antigravity: { input: 10_000_000, cacheRead: 35_000_000, output: 5_000_000, turns: 20, model: "gemini-antigravity" },
        "gemini-desktop": { input: 10_000_000, cacheRead: 35_000_000, output: 5_000_000, turns: 20, model: "gemini-antigravity" },
        anthropic: { input: 2_000_000, cacheRead: 5_000_000, output: 1_000_000, turns: 1, model: "claude-sonnet-4" },
      },
    }),
  );

  // 1. Kimi wire.jsonl 同时包含 usage.record 与 StatusUpdate（仅取 usage.record，不双倍计入）
  fs.writeFileSync(
    path.join(kimiPsDir, "wire.jsonl"),
    [
      JSON.stringify({
        type: "usage.record",
        timestamp: "2026-12-14T10:00:00+08:00",
        model: "k3d1-agent",
        usage: { inputOther: 10_000_000, inputCacheRead: 25_000_000, output: 5_000_000 },
      }),
      JSON.stringify({
        timestamp: Math.floor(new Date("2026-12-14T10:00:01+08:00").getTime() / 1000),
        message: {
          type: "StatusUpdate",
          payload: { token_usage: { input_other: 10_000_000, input_cache_read: 25_000_000, output: 5_000_000 } },
        },
      }),
    ].join("\n") + "\n",
  );

  // 2. Antigravity transcript.jsonl 同时包含 PLANNER_RESPONSE 与非 planner 回显事件（仅计 PLANNER_RESPONSE）
  fs.writeFileSync(
    path.join(agBrain, "transcript.jsonl"),
    [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        timestamp: "2026-12-14T11:00:00+08:00",
        model: "gemini-antigravity",
        file: `file://${encodeURI(path.join(psRoot, "server/ledger/index.mjs"))}`,
        usageMetadata: { promptTokenCount: 20_000_000, cachedContentTokenCount: 15_000_000, candidatesTokenCount: 5_000_000 },
      }),
      JSON.stringify({
        type: "TELEMETRY_ECHO",
        timestamp: "2026-12-14T11:00:01+08:00",
        model: "gemini-antigravity",
        usageMetadata: { promptTokenCount: 20_000_000, cachedContentTokenCount: 15_000_000, candidatesTokenCount: 5_000_000 },
      }),
    ].join("\n") + "\n",
  );

  // 3. Codex 日志存在但当天 Thinking Desktop stats 中无 codex（不得叠加到 338M 之上）
  fs.writeFileSync(
    path.join(codexSessions, "rollout-dup.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: tdRoot } }),
      JSON.stringify({
        timestamp: "2026-12-14T12:00:00+08:00",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 30_000_000, cached_input_tokens: 0, output_tokens: 5_000_000 } },
        },
      }),
    ].join("\n") + "\n",
  );

  // 4. Claude 日志归属 ProjectShow（4M，占 anthropic 8M 的一半，且 turns=1 拆分给 2 个切片时总 calls 必须仍为 1）
  fs.writeFileSync(
    path.join(claudeProjects, encodePathSlug(psRoot), "session.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-14T13:00:00+08:00",
      cwd: psRoot,
      message: { model: "claude-sonnet-4", usage: { input_tokens: 1_000_000, cache_read_input_tokens: 2_500_000, output_tokens: 500_000 } },
    }) + "\n",
  );

  const projects = [
    { id: "prj_ps", name: "ProjectShow", rootPath: psRoot, workspaceId: "ws-repo", workspaceName: "repo" },
    { id: "prj_td", name: "Thinking Desktop", rootPath: tdRoot, workspaceId: "ws-repo", workspaceName: "repo" },
  ];

  try {
    const ledger = createTokenLedger({ dataDir: ledgerData, getProjects: () => projects, enableAutoWorkspaceScan: false });
    ledger.updateConfig({
      currency: "CNY",
      enableLocalLogFusion: true,
      enableWorkspaceAiScan: true,
      localLogPaths: [
        { dir: thData, client: "thinking-desktop" },
        { dir: kimiSessions, client: "kimi-desktop" },
        { dir: kimiSessionsLink, client: "kimi-desktop" },
        { dir: path.join(tmpRoot, "antigravity", "brain"), client: "antigravity" },
        { dir: codexSessions, client: "codex" },
        { dir: claudeProjects, client: "claude" },
      ],
    });

    // 5. 写入一条同日估算回填记录（client="deepseek", phase="backfill-estimated"），必须被跳过
    ledger.recordUsage({
      ts: "2026-12-14T09:00:00+08:00",
      projectId: "prj_ps",
      client: "deepseek",
      provider: "deepseek",
      model: "deepseek-chat",
      phase: "backfill-estimated",
      inputTokens: 15_000_000,
      outputTokens: 5_000_000,
      totalTokens: 20_000_000,
    });

    const summary = ledger.getSummary({ startDate: "2026-12-14", endDate: "2026-12-14" });
    // 总览严格等于 338,000,000 tok，calls 严格等于 100+40+20+1 = 161（绝不重复计数、不虚增调用次数）
    assert.equal(summary.totals.totalTokens, 338_000_000);
    assert.equal(summary.totals.calls, 161);
    assert.equal(summary.thinkingDesktopReference.totals.totalTokens, 338_000_000);
    assert.equal(summary.thinkingDesktopReference.totals.calls, 161);

    // ProjectShow 精确归因：Kimi 40M (非 80M!) + Antigravity 25M (非 50M!) + Claude 4M = 69,000,000 tok
    const psRow = summary.byProject.find((p) => p.projectId === "prj_ps");
    const unRow = summary.byProject.find((p) => p.projectId === "unassigned");
    assert.equal(psRow.totalTokens, 69_000_000);
    assert.equal(unRow.totalTokens, 338_000_000 - 69_000_000);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Thinking Desktop 实时 /stats/history 接口覆盖同日虚高 stats-*.json（501.42M -> 339.57M）且保留权威费用与更早磁盘历史", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-th-live-api-"));
  const thData = path.join(tmpRoot, "thinking-data");
  const ledgerData = path.join(tmpRoot, "ledger-data");
  const psRoot = path.join(tmpRoot, "repo", "ProjectShow");
  const tdRoot = path.join(tmpRoot, "repo", "Thinking Desktop");
  const dshSessions = path.join(tmpRoot, "dsh", "sessions");
  fs.mkdirSync(thData, { recursive: true });
  fs.mkdirSync(ledgerData, { recursive: true });
  fs.mkdirSync(path.join(dshSessions, encodePathSlug(psRoot)), { recursive: true });
  fs.mkdirSync(tdRoot, { recursive: true });

  // 磁盘 stats-2026-12-14.json 保留了跨天续聊导致的虚高实时值（501.42M）
  fs.writeFileSync(
    path.join(thData, "stats-2026-12-14.json"),
    JSON.stringify({
      date: "2026-12-14",
      usage: {
        "kimi-desktop": { input: 50_000_000, cacheRead: 140_720_000, output: 5_000_000, turns: 1200, model: "k3d1-agent" },
        antigravity: { input: 20_000_000, cacheRead: 65_280_000, output: 5_000_000, turns: 500, model: "gemini-antigravity" },
        "gemini-desktop": { input: 10_000_000, cacheRead: 0, output: 1_280_000, turns: 100, model: "gemini-chat" },
        "deepseek-harness": { input: 50_000_000, cacheRead: 144_140_000, output: 10_000_000, turns: 773, model: "deepseek-flash" },
      },
    }),
  );
  // 更早历史日期（仅存在于磁盘，不在实时窗口内），应平滑回退保留
  fs.writeFileSync(
    path.join(thData, "stats-2026-11-20.json"),
    JSON.stringify({
      date: "2026-11-20",
      usage: {
        "deepseek-harness": { input: 1_000_000, cacheRead: 1_000_000, output: 500_000, turns: 10, model: "deepseek-flash" },
      },
    }),
  );
  // 通道引擎扫描到 ProjectShow 在 2026-12-14 使用 deepseek-harness 100M
  fs.writeFileSync(
    path.join(dshSessions, encodePathSlug(psRoot), "s1.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-14T15:00:00+08:00",
      model: "deepseek-flash",
      usage: { input_tokens: 20_000_000, cache_read_input_tokens: 75_000_000, output_tokens: 5_000_000 },
    }) + "\n",
  );

  // 启动本地 Mock Thinking Desktop HTTP 服务返回精确按日切分结果（339.57M，¥400.99）
  const usdToCny = 6.67;
  const mockPayload = {
    scope: "bound",
    currency: "CNY",
    usdToCny,
    days: [
      {
        date: "2026-12-14",
        totalTokens: 339_570_000,
        estCost: 400.99,
        estCostUsd: 400.99 / usdToCny,
        bySource: {
          "deepseek-harness": {
            input: 50_000_000,
            cacheRead: 144_140_000,
            output: 10_000_000,
            total: 204_140_000,
            turns: 773,
            model: "deepseek-flash",
            estCost: 16.21,
            estCostUsd: 16.21 / usdToCny,
          },
          "kimi-desktop": {
            input: 15_000_000,
            cacheRead: 55_150_000,
            output: 5_000_000,
            total: 75_150_000,
            turns: 400,
            model: "k3d1-agent",
            estCost: 180.0,
            estCostUsd: 180.0 / usdToCny,
          },
          antigravity: {
            input: 10_000_000,
            cacheRead: 30_130_000,
            output: 3_000_000,
            total: 43_130_000,
            turns: 200,
            model: "gemini-antigravity",
            estCost: 104.78,
            estCostUsd: 104.78 / usdToCny,
          },
          "gemini-desktop": {
            input: 15_000_000,
            cacheRead: 0,
            output: 2_150_000,
            total: 17_150_000,
            turns: 120,
            model: "gemini-chat",
            estCost: 100.0,
            estCostUsd: 100.0 / usdToCny,
          },
        },
      },
    ],
  };

  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith("/stats/history")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(mockPayload));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const projects = [
    { id: "prj_ps", name: "ProjectShow", rootPath: psRoot, workspaceId: "ws-repo", workspaceName: "repo" },
    { id: "prj_td", name: "Thinking Desktop", rootPath: tdRoot, workspaceId: "ws-repo", workspaceName: "repo" },
  ];

  try {
    const ledger = createTokenLedger({
      dataDir: ledgerData,
      getProjects: () => projects,
      enableAutoWorkspaceScan: false,
      thinkingDesktopApiUrl: `http://127.0.0.1:${port}`,
    });
    ledger.updateConfig({
      currency: "CNY",
      rates: { USD: 1, CNY: usdToCny, EUR: 0.92, JPY: 152 },
      enableLocalLogFusion: true,
      enableWorkspaceAiScan: true,
      localLogPaths: [
        { dir: thData, client: "thinking-desktop" },
        { dir: dshSessions, client: "deepseek-harness" },
      ],
    });

    const syncRes = await ledger.syncThinkingDesktopLive({ month: "2026-12", force: true });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.recordsCount, 4);

    // 2026-12-14 必须严格等于实时接口的 339.57M 与 ¥400.99，绝不被磁盘 501.42M 污染或重复叠加
    const day14 = ledger.getSummary({ startDate: "2026-12-14", endDate: "2026-12-14" });
    assert.equal(day14.fusionStats.thinkingDesktopSource, "live-api");
    assert.equal(day14.totals.totalTokens, 339_570_000);
    assert.equal(day14.totals.calls, 773 + 400 + 200 + 120);
    assert.ok(Math.abs(day14.totals.cost - 400.99) < 0.02, `expected cost ≈ 400.99, got ${day14.totals.cost}`);
    assert.equal(day14.byProject.find((p) => p.projectId === "prj_ps").totalTokens, 100_000_000);
    assert.equal(day14.byProject.find((p) => p.projectId === "unassigned").totalTokens, 239_570_000);

    // 2026-11-20 仅存在于磁盘，应回退保留 2.5M
    const nov20 = ledger.getSummary({ startDate: "2026-11-20", endDate: "2026-11-20" });
    assert.equal(nov20.totals.totalTokens, 2_500_000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("接口按日覆盖零用量，重启与异常响应保留快照，切换数据源不串账", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-td-cache-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "stats");
  fs.mkdirSync(dir);
  const date = "2026-12-14";
  const empty = "2026-12-05";
  for (const day of [date, empty]) fs.writeFileSync(path.join(dir, `stats-${day}.json`),
    JSON.stringify({ date: day, usage: { codex: { input: 999 } } }));
  let payload = { days: [{ date, totalTokens: 100, bySource: { codex: { input: 50, cacheRead: 40, output: 10 } } },
    { date: empty, bySource: {}, totalTokens: 0 }] };
  const server = http.createServer((_req, res) => res.end(JSON.stringify(payload)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const opts = { dataDir: root, thinkingDesktopApiUrl: `http://127.0.0.1:${server.address().port}` };
  const ledger = createTokenLedger(opts);
  ledger.updateConfig({ enableLocalLogFusion: true, localLogPaths: [{ dir, client: "thinking-desktop" }] });
  ledger.recordUsage({ ts: empty + "T12:00:00+08:00", phase: "backfill-estimated", inputTokens: 300 });
  ledger.recordUsage({ ts: date + "T12:00:00+08:00", projectId: "other", provider: "openai",
    client: "chatgpt-desktop", inputTokens: 50 });
  assert.ok((await ledger.syncThinkingDesktopLive()).ok);
  assert.equal(ledger.getSummary().totals.totalTokens, 100);
  assert.ok(!ledger.getSummary().byProject.some((p) => p.projectId === "other" && p.totalTokens));
  const restarted = createTokenLedger(opts);
  assert.equal(restarted.getSummary().fusionStats.thinkingDesktopSource, "cached-api");
  payload = { days: [{ date, totalTokens: 333, bySource: {} }] };
  assert.equal((await restarted.syncThinkingDesktopLive()).ok, false);
  assert.equal(restarted.getSummary().totals.totalTokens, 100);
  restarted.updateConfig({ localLogPaths: [{ dir: path.join(root, "other"), client: "thinking-desktop" }] });
  assert.equal(restarted.getSummary().fusionStats.thinkingDesktopSource, "none");
});

test("工作区按 Codex 会话读取压缩文件，重放及归档副本不重复计费", async (t) => {
  const { zstdCompressSync } = await import("node:zlib");
  if (!zstdCompressSync) return t.skip("需要支持 zstd 的 Node 生成压缩样本");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-codex-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledger = createTokenLedger({
    dataDir: path.join(root, "data"), getProjects: () => [{ id: "p", rootPath: root, name: "test" }],
    workspaceScanRoots: [{ dir: root, client: "codex" }],
  });
  const msg = (total) => ({ timestamp: "2026-12-02T10:00:00+08:00", type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: { total_tokens: total },
      last_token_usage: { input_tokens: 100, cached_input_tokens: 90, output_tokens: 10, reasoning_output_tokens: 7 } } } });
  const raw = [{ type: "session_meta", payload: { cwd: root } }, msg(110), msg(220), msg(110)]
    .map((o) => JSON.stringify(o)).join("\n");
  fs.writeFileSync(path.join(root, "a.jsonl.zst"), zstdCompressSync(raw));
  assert.equal(ledger.getSummary().totals.totalTokens, 220);
  fs.writeFileSync(path.join(root, "a.jsonl"), raw);
  const { totals } = ledger.getSummary();
  assert.deepEqual([totals.totalTokens, totals.cachedTokens, totals.outputTokens, totals.calls], [220, 180, 20, 2]);
});

test("小额用量拆给多个工程时，每一行输入输出与总量相符，缓存和次数均守恒", async () => {
  const { reconcileThinkingDesktopRecords } = await import("../server/ledger/usage-analyzer.mjs");
  const base = { ts: "2026-12-02T12:00:00+08:00", client: "codex", provider: "openai" };
  const local = ["p1", "p2", "p3", "p4"].map((projectId) => ({ ...base, projectId, totalTokens: 100 }));
  const { records } = reconcileThinkingDesktopRecords([], local, [
    { ...base, inputTokens: 1, cachedTokens: 1, outputTokens: 1, totalTokens: 2, calls: 1 },
  ]);
  for (const r of records) {
    assert.equal(r.totalTokens, r.inputTokens + r.outputTokens);
    assert.ok(r.cachedTokens <= r.inputTokens);
  }
  for (const [k, n] of Object.entries({ calls: 1, inputTokens: 1, cachedTokens: 1, outputTokens: 1, totalTokens: 2 })) {
    assert.equal(records.reduce((sum, r) => sum + r[k], 0), n);
  }
});
