import { computeRecordCostUsd, convertUsdToCurrency, getCurrencySymbol } from "./pricing.mjs";
import { isRuntimeRecord, mergeAndDeduplicateRecords, resolveAttributionByPath, summarizeRuntime } from "./usage-analyzer.mjs";

export const DEFAULT_TASK_WARNING = 50_000;
export const FUSE_WINDOW_MS = 5 * 60_000;

// A retry may retain the run and worktree. Only exact, deduplicated usage from
// this dispatch can stop it. The lifetime budget warning remains independent.
function fuseUsage(task, run, current, threshold, now) {
  const attempt = task.supervision;
  if (!attempt?.attemptId || !run || attempt.runId !== run.id || task.activeRunId !== run.id) return null;
  const since = Math.max(now - FUSE_WINDOW_MS, Date.parse(attempt.startedAt), Date.parse(run.startedAt));
  if (!Number.isFinite(since)) return null;
  let tokens = 0;
  for (const row of current) {
    const ts = Date.parse(row.ts);
    if (!Number.isFinite(ts) || ts < since || ts > now || row.isLocalZeroCost || row.isSecretary ||
        row.estimated || row.isEstimated || (row.attemptId && row.attemptId !== attempt.attemptId)) continue;
    if (row.worktreePath && row.worktreePath !== run.worktreePath) continue;
    if (!row.runId && row.worktreePath !== run.worktreePath) continue;
    const value = Number(row.totalTokens);
    if (Number.isSafeInteger(value) && value > 0) tokens += value;
  }
  return { attemptId: attempt.attemptId, tokens, threshold, windowMs: FUSE_WINDOW_MS };
}

function totals(rows, config) {
  let totalTokens = 0, costUsd = 0;
  for (const row of rows) {
    totalTokens += Number(row.totalTokens) || 0;
    costUsd += computeRecordCostUsd(row, row.model, {
      isLocalZeroCost: row.isLocalZeroCost,
      customPricing: config.customPricing,
      pricingSchedule: config.pricingSchedule || [],
      ts: row.ts,
    });
  }
  return { calls: rows.length, totalTokens, costUsd: Number(costUsd.toFixed(8)),
    cost: convertUsdToCurrency(costUsd, config.currency, config.rates) };
}

// Use the persistent run boundary so a restart or a delayed log import does not
// reset the baseline. Never apportion an entire project's usage to its active task.
export function taskCost({ task, runId, projects, tasks, records, cliRecords = [], config, addedId, now = Date.now() }) {
  const runs = task.runs || [];
  const run = runId ? runs.find(r => r.id === runId)
    : runs.find(r => r.id === task.activeRunId) || runs.at(-1);
  if (runId && !run) throw Object.assign(new Error("该任务没有这次运行"), { statusCode: 404 });
  const selected = runs.indexOf(run);
  const next = run && runs[selected + 1];
  const startedAt = run?.startedAt || task.createdAt || null;
  const local = [];
  function collect(rows, before, current) {
    for (const row of rows) {
      if (!row || row.isReference || row.phase === "backfill-estimated" || row.origin?.startsWith("thinking-desktop-")) continue;
      if (row.projectId && row.projectId !== "unassigned" && row.projectId !== task.projectId) continue;
      if (row.taskId && row.taskId !== task.id) continue;
      const attr = !row.taskId && resolveAttributionByPath(row.cwd || row.worktreePath, projects, tasks);
      if (!row.taskId && (attr.taskId !== task.id || attr.projectId !== task.projectId)) continue;
      const ts = Date.parse(row.ts);
      const worktree = row.worktreePath || attr?.worktreePath;
      const matches = worktree && !row.runId ? runs.filter(r => r.worktreePath === worktree) : [];
      // Retries may reuse a directory. In that case the timestamp selects the run.
      const attributedRun = row.runId || (matches.length === 1 ? matches[0].id : "");
      const index = attributedRun ? runs.findIndex(r => r.id === attributedRun) : -1;
      if (run && attributedRun && attributedRun !== run.id) {
        if (index >= 0 && index < selected && !isRuntimeRecord(row)) before.push(row);
        continue;
      }
      if (!run || !attributedRun) {
        if (!Number.isFinite(ts) || (next && ts >= Date.parse(next.startedAt))) continue;
        if (startedAt && ts < Date.parse(startedAt)) {
          if (!isRuntimeRecord(row)) before.push(row);
          continue;
        }
      }
      if (isRuntimeRecord(row)) local.push(row);
      else current.push(row);
    }
  }
  // Identical fingerprints in another project or attempt are independent usage.
  const priorNative = [], currentNative = [], priorCli = [], currentCli = [];
  collect(records, priorNative, currentNative);
  collect(cliRecords, priorCli, currentCli);
  const baseline = totals(mergeAndDeduplicateRecords(priorNative, priorCli).records, config);
  const current = mergeAndDeduplicateRecords(currentNative, currentCli).records;
  const delta = totals(current, config);
  const threshold = config.taskTokenWarning;
  const active = threshold > 0 && delta.totalTokens >= threshold;
  const added = addedId && current.find(row => row.id === addedId);
  return {
    taskId: task.id, projectId: task.projectId, runId: run?.id ?? null, startedAt,
    currency: config.currency, symbol: getCurrencySymbol(config.currency),
    source: "attributed-usage", baseline, delta,
    fuseUsage: fuseUsage(task, run, current, threshold, now),
    warning: { active, threshold, ...(addedId ? { crossed: active && Boolean(added) && delta.totalTokens - added.totalTokens < threshold } : {}) },
    reviewCost: { ...delta, estimated: true, hasUsage: current.length > 0,
      localSecretary: summarizeRuntime(local) },
  };
}
