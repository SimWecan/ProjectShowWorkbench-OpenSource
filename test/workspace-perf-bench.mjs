// node --expose-gc test/workspace-perf-bench.mjs
// A cold application cache is measured here, not a cold OS disk cache.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createCodeStatsCache, collectProjectCodeStats } from "../server/orchestrator/code-stats.mjs";

const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-perf-bench-"));
const cache = createCodeStatsCache();
const rows = [];
function measure(phase) {
  global.gc?.();
  const before = process.memoryUsage();
  const start = performance.now();
  const result = cache.collect({ id: "benchmark", rootPath }, { strict: true });
  const ms = performance.now() - start;
  const rss = process.memoryUsage.rss();
  global.gc?.();
  const heap = process.memoryUsage().heapUsed;
  rows.push({ phase, ms, rss: rss / 1048576, heapDelta: (heap - before.heapUsed) / 1048576, reads: result.cache.readFiles });
  return result;
}
function stable({ cache, capturedAt, durationMs, ...stats }) { return stats; }
function median(values) {
  return Number(values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(3));
}
try {
  const source = "export function increment(value) { return value + 1; }\n".repeat(250);
  for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(rootPath, i + ".js"), source);
  for (let round = 0; round < 7; round++) {
    cache.clear();
    const cold = measure("cold");
    assert.equal(cold.cache.readFiles, 1000);
    fs.appendFileSync(path.join(rootPath, round + ".js"), "// edit\n");
    const incremental = measure("incremental");
    assert.equal(incremental.cache.readFiles, 1);
    assert.equal(incremental.codeLines, cold.codeLines + 1);
    assert.deepEqual(stable(incremental), stable(collectProjectCodeStats(rootPath, { strict: true })));
  }
  console.table(["cold", "incremental"].map(phase => {
    const metrics = rows.filter(r => r.phase === phase);
    const value = name => median(metrics.map(r => r[name]));
    return { phase, samples: metrics.length, medianMs: value("ms"), filesRead: value("reads"),
      processRssMiB: value("rss"), heapChangeMiB: global.gc ? value("heapDelta") : "use --expose-gc" };
  }));
} finally {
  cache.clear();
  fs.rmSync(rootPath, { recursive: true, force: true });
}
