#!/usr/bin/env node
/**
 * scripts/sync-projectshow-ledger.mjs
 * 从 ProjectShow 本地运行时数据（data/events.ndjson、data/chat-history.json、data/snapshot.json）
 * 统计历史真实 AI 交互与派工交付的 Token 消耗，并通过 Token Ledger 幂等写入 data/ledger/ledger-YYYY-MM-DD.json。
 *
 * 说明：
 * - 仅纳入真实送达 AI 并产生推理的事件（排除仅剪贴板预填 activated_clipboard_ready 及失败的 CLI 尝试）。
 * - 若历史记录缺少原始 API usage，则按响应正文长度或耗时给出保守估算，并在 phase 字段显式标记 "backfill-estimated"。
 * - 每条记录携带确定性 requestId，重复运行自动去重，绝不双计。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTokenLedger } from "../server/ledger/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const dataDir = path.join(repoRoot, "data");
const dryRun = process.argv.includes("--dry-run");

function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function estimateTokensFromText(text = "") {
  const s = String(text || "").trim();
  if (!s) return 0;
  // 中英混排保守估算：中文约 1.5 字/tok，英文约 4 字符/tok，综合取 chars / 2.2
  return Math.max(1, Math.ceil(s.length / 2.2));
}

function resolveMemberSpec(memberName = "") {
  const name = String(memberName || "").toLowerCase();
  if (name.includes("deepseek")) {
    return { provider: "deepseek", model: "deepseek-chat", client: "deepseek", memberName: "DeepSeek-Harness" };
  }
  if (name.includes("gemini")) {
    return { provider: "gemini", model: "gemini-2.5-pro", client: "gemini", memberName: "Gemini" };
  }
  if (name.includes("kimi")) {
    return { provider: "kimi", model: "kimi-k2-0905-preview", client: "kimi", memberName: "Kimi" };
  }
  if (name.includes("codex")) {
    return { provider: "openai", model: "gpt-5.4", client: "codex", memberName: "Codex" };
  }
  if (name.includes("chatgpt")) {
    return { provider: "openai", model: "gpt-5.4", client: "openai", memberName: "ChatGPT" };
  }
  return { provider: "custom", model: "unknown", client: "gui", memberName: memberName || "AI" };
}

/**
 * 基于真实事件类型与响应耗时估算保守 Token（用于 M5 账本上线前的历史 GUI/Worktree 交互回填）
 */
function estimateTokensFromEvent(ev) {
  const latencySec = Math.max(1, Math.round((Number(ev.latencyMs) || 8000) / 1000));
  if (ev.type === "task.delivered") {
    // 任务级隔离 Worktree 派工交付（包含任务契约上下文 + 工程代码修改回复）
    return {
      inputTokens: 4200,
      outputTokens: Math.min(3600, Math.max(1200, latencySec * 28)),
    };
  }
  const delivery = String(ev.delivery || "");
  if (delivery === "ax_replied" || delivery === "ax_replied_partial") {
    return {
      inputTokens: Math.min(2800, 650 + latencySec * 22),
      outputTokens: Math.min(1800, 320 + latencySec * 18),
    };
  }
  // ax_sent_pending_reply / ax_pending_completion
  return {
    inputTokens: Math.min(2200, 580 + latencySec * 15),
    outputTokens: Math.min(1200, 240 + latencySec * 10),
  };
}

function main() {
  const snapshot = readJsonSafe(path.join(dataDir, "snapshot.json"), {});
  const projects = Array.isArray(snapshot?.projects) ? snapshot.projects : [];
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const members = Array.isArray(snapshot.members) ? snapshot.members : [];
  const memberNames = new Map(members.map(m => [m.id, m.name || m.brand]));
  const selectedId = process.env.PROJECTSHOW_PROJECT_ID;
  const projectShow = selectedId
    ? projects.find(p => p.id === selectedId)
    : projects.find(p => /projectshow/i.test(p.name || ""));

  if (!projectShow) {
    console.error("未在 data/snapshot.json 中找到 ProjectShow 工程。");
    process.exit(1);
  }

  const ledger = createTokenLedger({
    dataDir,
    getProjects: () => projects,
    getTasks: () => tasks,
  });

  const candidates = [];

  // 1. 解析 data/events.ndjson 中所有真实送达 AI 的成功交互事件
  const evPath = path.join(dataDir, "events.ndjson");
  if (fs.existsSync(evPath)) {
    const lines = fs.readFileSync(evPath, "utf8").split(/\r?\n/).filter(Boolean);
    for (let i = 0; i < lines.length; i += 1) {
      let ev;
      try {
        ev = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (!ev || ev.ok !== true) continue;
      const isGuiOrCli =
        ["command.gui_push", "member.gui_push", "command.cli_fallback_gui", "command.cli_chat"].includes(ev.type) &&
        ev.delivery !== "activated_clipboard_ready";
      const isTaskDelivered = ev.type === "task.delivered";
      if (!isGuiOrCli && !isTaskDelivered) continue;

      let memberId = ev.memberId || "";
      let memberName = ev.memberName || "";
      let worktreePath = "";
      let taskId = ev.taskId || "";
      let runId = ev.runId || "";

      if (isTaskDelivered && taskId) {
        const task = tasks.find((t) => t.id === taskId);
        const run = task?.runs?.find((r) => r.id === runId) || task?.runs?.[task.runs.length - 1];
        if (run) {
          worktreePath = run.worktreePath || "";
          if (!memberId) memberId = run.clientId || "";
        }
      }

      const spec = resolveMemberSpec(memberName || memberNames.get(memberId));
      const est = estimateTokensFromEvent(ev);
      candidates.push({
        ts: ev.ts,
        requestId: `ps-backfill-ev-${ev.ts}-${ev.type}-${memberId || taskId || i}`,
        source: "main",
        channel: isTaskDelivered ? "gui_bridge" : "gui",
        client: spec.client,
        provider: spec.provider,
        model: spec.model,
        memberId,
        memberName: spec.memberName,
        projectId: projectShow.id,
        projectName: projectShow.name,
        cwd: worktreePath || projectShow.rootPath,
        worktreePath,
        taskId,
        runId,
        phase: "backfill-estimated",
        inputTokens: est.inputTokens,
        outputTokens: est.outputTokens,
        totalTokens: est.inputTokens + est.outputTokens,
      });
    }
  }

  // 2. 解析 data/chat-history.json 中有正文的独立助手回传（未与 task.delivered 重叠的记录）
  const chat = readJsonSafe(path.join(dataDir, "chat-history.json"), {});
  const msgs = chat?.buckets?.[projectShow.id] || [];
  for (const m of msgs) {
    if (!m || m.role !== "assistant" || !m.ok) continue;
    // 跳过已由 task.delivered 统计的 run_01 空文本占位记录
    if (m.taskId && m.runId && !(m.text || "").trim()) continue;
    const replyTok = estimateTokensFromText(m.text);
    if (replyTok <= 0) continue;
    const spec = resolveMemberSpec(m.sender || memberNames.get(m.memberId));
    const inputTokens = Math.max(320, replyTok * 2);
    candidates.push({
      ts: m.createdAt,
      requestId: `ps-backfill-chat-${m.id}`,
      source: "main",
      channel: m.channel || "gui_bridge",
      client: spec.client,
      provider: spec.provider,
      model: spec.model,
      memberId: m.memberId || "",
      memberName: spec.memberName,
      projectId: projectShow.id,
      projectName: projectShow.name,
      cwd: projectShow.rootPath,
      taskId: m.taskId || "",
      runId: m.runId || "",
      phase: "backfill-estimated",
      inputTokens,
      outputTokens: replyTok,
      totalTokens: inputTokens + replyTok,
    });
  }

  let inserted = 0;
  let deduped = 0;
  if (!dryRun) {
    for (const entry of candidates) {
      const res = ledger.recordUsage(entry);
      if (res.deduped) deduped += 1;
      else inserted += 1;
    }
  }

  const summary = ledger.getSummary({ projectId: projectShow.id });
  console.log(
    JSON.stringify(
      {
        dryRun,
        project: { id: projectShow.id, name: projectShow.name },
        candidates: candidates.length,
        inserted,
        deduped,
        dailyFiles: summary.dailyFiles,
        totals: summary.totals,
        byDay: summary.byDay,
        byClient: summary.byClient,
        byModel: summary.byModel,
      },
      null,
      2
    )
  );
}

main();
