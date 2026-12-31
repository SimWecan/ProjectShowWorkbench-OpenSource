/**
 * server/routes/ai-tools.mjs — 外部 AI 自发现与分级配置 HTTP 端点
 *
 * - GET  /api/ai-tools/manifest
 * - GET  /api/ai-tools/guide (?format=markdown)
 * - POST /api/ai-tools/call
 */

import { readJsonBody, sendJson } from "../core/http.mjs";
import { scrubSecrets } from "../core/protocol.mjs";
import { createExternalAiTools, createExternalAiToolRegistry, sanitizeAiToolData } from "../core/external-ai-tools.mjs";

export function registerAiToolRoutes(router, { orchestrator, getRuntimeInfo } = {}) {
  const engine = createExternalAiTools({ orchestrator, getRuntimeInfo });

  const registry = createExternalAiToolRegistry({ orchestrator });
  function manifest(url) {
    const tier = url.searchParams.get("tier")?.trim().toLowerCase();
    const tool = url.searchParams.get("tool")?.trim();
    const namespaced = registry.getManifest({ tier, tool });
    const base = engine.getManifest();
    const legacy = base.tools.filter(t => (!tier || t.level === tier) && (!tool || t.name === tool))
      .map(t => ({ ...t, tier: t.level, requiresConfirm: t.level === "sensitive" }));
    const tools = [...legacy, ...namespaced.tools.map(t => ({ ...t, level: t.tier }))];
    return { ...base, ...namespaced, tools, count: tools.length };
  }

  router.get("/api/ai-tools/manifest", async (_req, res, _params, url) => {
    sendJson(res, 200, manifest(url));
  });

  router.get("/api/ai-tools/guide", async (_req, res, _params, url) => {
    const format = url.searchParams.get("format")?.toLowerCase();
    const base = engine.getGuide();
    const extended = registry.getGuide();
    const guide = { ...extended, ...manifest(url), markdown: base.markdown + "\n\n" + extended.markdown };
    if (["markdown", "md", "text"].includes(format)) {
      const buf = Buffer.from(guide.markdown, "utf8");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": buf.length,
      });
      res.end(buf);
      return;
    }
    sendJson(res, 200, guide);
  });

  router.post("/api/ai-tools/call", async (req, res) => {
    try {
      const body = await readJsonBody(req);
      const scope = req.headers["x-ps-ai-scope"] || body.scope || "full";
      const confirmHeader = String(req.headers["x-ps-confirm"] || "").trim().toLowerCase();
      const confirmed = body.confirm === true || confirmHeader === "confirm" || confirmHeader === "true";
      const idempotencyKey = String(req.headers["x-idempotency-key"] || body.idempotencyKey || "").trim();
      const tool = String(body.tool || body.name || "").trim();
      const params = {
        tool,
        args: body.args ?? body.arguments ?? body.params ?? {},
        scope,
        confirmed,
        dryRun: body.dryRun === true,
        idempotencyKey,
      };
      const result = tool.includes(".")
        ? await registry.callTool({ ...params, confirm: confirmed, caller: req.headers["x-ps-caller"] || "external-ai" })
        : await engine.callTool(params);
      sendJson(res, 200, result);
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { ok: false, code: err?.code || "AI_TOOL_ERROR", error: scrubSecrets(err?.message || "外部 AI 工具调用失败"), details: sanitizeAiToolData(err?.details) });
    }
  });
}
