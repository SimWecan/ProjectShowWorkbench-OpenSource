import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createTokenLedger } from "../server/ledger/index.mjs";
import { computeRecordCostUsd, resolveCustomPricingForDate } from "../server/ledger/pricing.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("computeRecordCostUsd 与 resolveCustomPricingForDate 按记录日期应用分段单价", () => {
  const customPricing = { "k3d2-flash": { input: 2, output: 8, cacheRead: 0.04 } };
  const schedule = [
    { effectiveFrom: "1970-01-01", customPricing: { "k3d1-agent": { input: 13, output: 68, cacheRead: 1.3 }, "k3d2-flash": { input: 13, output: 68, cacheRead: 1.3 } } },
    { effectiveFrom: "2026-12-25", customPricing },
  ];
  assert.equal(resolveCustomPricingForDate(customPricing, schedule, "2026-12-24")["k3d1-agent"].input, 13);
  assert.equal(resolveCustomPricingForDate(customPricing, schedule, "2026-12-25")["k3d2-flash"].input, 2);

  const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cachedTokens: 0 };
  // 记录 model 为 k3d1-agent，但在 12-25 计划快照中未单独列出 k3d1-agent 时回退到默认兜底价；
  // 若快照中保留 k3d1-agent 映射则精确命中。这里分别验证两种命中。
  const schedWithModel = [
    schedule[0],
    { effectiveFrom: "2026-12-25", customPricing: { ...customPricing, "k3d1-agent": { input: 2, output: 8, cacheRead: 0.04 } } },
  ];
  const before = computeRecordCostUsd(usage, "k3d1-agent", { customPricing, pricingSchedule: schedWithModel, date: "2026-12-24" });
  const after = computeRecordCostUsd(usage, "k3d1-agent", { customPricing, pricingSchedule: schedWithModel, date: "2026-12-25" });
  assert.ok(Math.abs(before - (13 + 6.8)) < 1e-8, `before=${before}`);
  assert.ok(Math.abs(after - (2 + 0.8)) < 1e-8, `after=${after}`);
});

test("createTokenLedger 指定 pricingEffectiveFrom 只重算该日及之后，历史日期保持原费用", () => {
  const dir = makeTempDir("ps-pricing-sched-");
  try {
    const ledger = createTokenLedger({ dataDir: dir, enableAutoWorkspaceScan: false, thinkingDesktopApiUrl: "" });
    const baseCustom = { "k3d1-agent": { input: 13, output: 68, cacheRead: 1.3 } };
    ledger.updateConfig({ currency: "USD", rates: { USD: 1, CNY: 6.67 }, customPricing: baseCustom });

    const recBefore = ledger.recordUsage({
      ts: "2026-12-24T10:00:00+08:00", client: "kimi-desktop", model: "k3d1-agent",
      inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, totalTokens: 1_100_000, requestId: "req-before",
    });
    const recAfter = ledger.recordUsage({
      ts: "2026-12-25T10:00:00+08:00", client: "kimi-desktop", model: "k3d2-flash",
      inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, totalTokens: 1_100_000, requestId: "req-after",
    });
    assert.ok(Math.abs(recBefore.costUsd - 19.8) < 1e-6);

    // 12-25 起切换到 k3.2flash 新价（k3d2-flash 用新价，同时更新 customPricing）
    ledger.updateConfig({
      customPricing: {
        "k3d1-agent": { input: 13, output: 68, cacheRead: 1.3 },
        "k3d2-flash": { input: 2, output: 8, cacheRead: 0.04 },
      },
      pricingEffectiveFrom: "2026-12-25",
    });

    const all = ledger.readAllRecords();
    const r0 = all.find((r) => r.requestId === "req-before");
    const r1 = all.find((r) => r.requestId === "req-after");
    assert.ok(Math.abs(r0.costUsd - recBefore.costUsd) < 1e-6, "12-24 持久化 costUsd 不应改变");
    assert.ok(Math.abs(r1.costUsd - 2.8) < 1e-6, `12-25 costUsd 应为 2.8，实际 ${r1.costUsd}`);

    // 汇总重算同样遵循分段价格（不把所有日期套新价）
    const summary = ledger.getSummary({ startDate: "2026-12-24", endDate: "2026-12-25", includeLocalLogs: false });
    assert.ok(Math.abs(summary.totals.costUsd - (recBefore.costUsd + 2.8)) < 1e-5, `汇总 costUsd=${summary.totals.costUsd}`);

    const cfg = ledger.getConfig();
    assert.ok(Array.isArray(cfg.pricingSchedule) && cfg.pricingSchedule.length === 2);

    // 无 pricingEffectiveFrom 的旧式更新仍重算全部历史（向后兼容）
    ledger.updateConfig({
      customPricing: { "k3d1-agent": { input: 1, output: 1, cacheRead: 0.1 }, "k3d2-flash": { input: 1, output: 1, cacheRead: 0.1 } },
    });
    const all2 = ledger.readAllRecords();
    assert.ok(all2.every((r) => Math.abs(r.costUsd - 1.1) < 1e-6));
    assert.deepEqual(ledger.getConfig().pricingSchedule, []);

    assert.throws(() => ledger.updateConfig({ customPricing: baseCustom, pricingEffectiveFrom: "2026-13-40" }), /YYYY-MM-DD/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
