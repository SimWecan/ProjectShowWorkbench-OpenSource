/**
 * server/routes/ledger.mjs — 多工作区 / 工程 Token 账本 REST API 路由
 */

import { sendJson, readJsonBody } from "../core/http.mjs";

export function registerLedgerRoutes(router, ctx) {
  const { orchestrator } = ctx;

  // Read-only snapshots. Task boundaries come from persisted runs, never from the caller.
  function scope(url) {
    return { projectId: url.searchParams.get("projectId") || "", runId: url.searchParams.get("runId") || "" };
  }

  router.get("/api/secretary/ledger", async (_req, res, _params, url) => {
    const data = await orchestrator.tokenLedger.getSecretarySnapshot({
      ...scope(url), taskId: url.searchParams.get("taskId") || "", fresh: url.searchParams.get("fresh") === "1",
    });
    sendJson(res, 200, { ok: true, ...data });
  });

  router.get("/api/ledger/tasks/:id", async (_req, res, params, url) => {
    sendJson(res, 200, { ok: true, ...orchestrator.tokenLedger.getTaskCost(params.id, scope(url)) });
  });

  router.get("/api/ledger/tasks/:id/review-cost", async (_req, res, params, url) => {
    const { taskId, projectId, runId, currency, symbol, reviewCost, warning } =
      orchestrator.tokenLedger.getTaskCost(params.id, scope(url));
    sendJson(res, 200, { ok: true, taskId, projectId, runId, currency, symbol, reviewCost, warning });
  });

  // 多维度账本汇总（工作区 → 工程 → Worktree → 客户端 + 月度热力日历）
  router.get("/api/ledger/summary", async (_req, res, _params, url) => {
    const projectId = url.searchParams.get("projectId") || "";
    const workspaceId = url.searchParams.get("workspaceId") || "";
    const client = url.searchParams.get("client") || "";
    const month = url.searchParams.get("month") || "";
    const startDate = url.searchParams.get("startDate") || "";
    const endDate = url.searchParams.get("endDate") || "";
    const includeLocalParam = url.searchParams.get("includeLocalLogs");
    const includeLocalLogs =
      includeLocalParam === null ? null : includeLocalParam === "1" || includeLocalParam === "true";

    let refreshing = false;
    if (includeLocalLogs !== false && typeof orchestrator.tokenLedger.refreshForRead === "function") {
      const targetMonth = month || (startDate ? startDate.slice(0, 7) : "");
      refreshing = await orchestrator.tokenLedger.refreshForRead({ month: targetMonth });
    }

    const summary = orchestrator.tokenLedger.getSummary({
      projectId,
      workspaceId,
      client,
      month,
      startDate,
      endDate,
      includeLocalLogs,
    });
    sendJson(res, 200, { ok: true, refreshing, ...summary });
  });

  // 独立跨月热力日历查询接口
  router.get("/api/ledger/calendar", async (_req, res, _params, url) => {
    const month = url.searchParams.get("month") || "";
    const projectId = url.searchParams.get("projectId") || "";
    const workspaceId = url.searchParams.get("workspaceId") || "";
    const client = url.searchParams.get("client") || "";
    const includeLocalParam = url.searchParams.get("includeLocalLogs");
    const includeLocalLogs =
      includeLocalParam === null ? null : includeLocalParam === "1" || includeLocalParam === "true";

    if (includeLocalLogs !== false && typeof orchestrator.tokenLedger.refreshForRead === "function") {
      await orchestrator.tokenLedger.refreshForRead({ month });
    }

    const cal = orchestrator.tokenLedger.getCalendar({
      month,
      projectId,
      workspaceId,
      client,
      includeLocalLogs,
    });
    sendJson(res, 200, { ok: true, ...cal });
  });

  // 账本币种、汇率、自定义单价与本地日志扫描路径配置
  router.get("/api/ledger/config", async (_req, res) => {
    sendJson(res, 200, { ok: true, config: orchestrator.tokenLedger.getConfig() });
  });

  router.put("/api/ledger/config", async (req, res) => {
    const body = await readJsonBody(req);
    const config = orchestrator.tokenLedger.updateConfig(body);
    sendJson(res, 200, { ok: true, config });
  });

  // 手动触发本地 CLI 日志扫描与双源融合统计
  router.post("/api/ledger/scan-local", async (req, res) => {
    const body = await readJsonBody(req);
    if (typeof orchestrator.tokenLedger.refreshForRead === "function") {
      await orchestrator.tokenLedger.refreshForRead({ fresh: Boolean(body.force) });
    }
    const scanRes = orchestrator.tokenLedger.scanLocalLogs({
      logPaths: Array.isArray(body.logPaths) ? body.logPaths : null,
      force: Boolean(body.force),
    });
    sendJson(res, 200, {
      ok: true,
      filesScanned: scanRes.filesScanned,
      recordsFound: scanRes.records.length,
    });
  });

  // 按当前单价表重新计算并回写所有已落盘账单记录
  router.post("/api/ledger/recalculate", async (_req, res) => {
    const result = orchestrator.tokenLedger.recalculate();
    sendJson(res, 200, result);
  });

  // 清空账本记录
  router.delete("/api/ledger/records", async (_req, res) => {
    sendJson(res, 200, orchestrator.tokenLedger.clearRecords());
  });
}
