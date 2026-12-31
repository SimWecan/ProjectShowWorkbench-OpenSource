import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createSqliteStorage } from "../server/orchestrator/sqlite-storage.mjs";
import {
  WAR_ROOM_MESSAGE_TYPES,
  WAR_ROOM_CONFLICT_CODE,
  createWarRoomBus,
} from "../server/orchestrator/war-room-bus.mjs";
import { createApp } from "../server/app.mjs";
import { TOOLS, handleToolCall } from "../mcp-tools/mcp-server.mjs";

async function apiReq(base, token, method, route, body, withAuth = true) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...(withAuth ? { "x-ps-token": token } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test("T61-1 核心总线：六类消息真实持久化到 SQLite war_room_messages 表、敏感脱敏与过滤分页", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t61-unit-"));
  const storage = createSqliteStorage(dataDir);
  t.after(() => {
    storage.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const bus = createWarRoomBus({ storage });
  const fakeKey = ["sk", "proj", "abcdef1234567890abcdef123456"].join("-");
  const secretField = ["api", "Key"].join("");

  const posted = [];
  const entries = [
    { type: "proposal", topicId: "auth-flow", projectId: "prj_1", taskId: "tsk_1", sender: "Codex", text: `方案 A：JWT 无状态鉴权（禁止使用 ${fakeKey}）`, payload: { options: ["jwt", "session"], [secretField]: fakeKey } },
    { type: "CHALLENGE", topicId: "auth-flow", projectId: "prj_1", taskId: "tsk_1", sender: "Gemini", text: "质疑：短期吊销需要黑名单", payload: { severity: "medium" } },
    { type: "DECISION", topicId: "auth-flow", projectId: "prj_1", taskId: "tsk_1", sender: "user", answer: "jwt_with_short_ttl", text: "采用短期 JWT + 刷新令牌" },
    { type: "CLAIM", topicId: "auth-flow", projectId: "prj_1", taskId: "tsk_1", runId: "run_01", sender: "Codex", memberId: "mem_codex", text: "认领 server/auth.mjs 实现", payload: { files: ["server/auth.mjs"] } },
    { type: "EVIDENCE", topicId: "auth-flow", projectId: "prj_1", taskId: "tsk_1", runId: "run_01", sender: "Codex", text: "npm test 全部 12 项通过", payload: { exitCode: 0, passed: true } },
    { type: "VERDICT", topicId: "auth-flow", projectId: "prj_1", taskId: "tsk_1", sender: "Gemini", text: "复核证据充分，判定通过", payload: { outcome: "pass" } },
  ];

  for (const item of entries) {
    const res = bus.postMessage(item);
    assert.equal(res.ok, true);
    assert.equal(res.idempotent, false);
    posted.push(res.message);
  }
  assert.deepEqual(posted.map((m) => m.type), [...WAR_ROOM_MESSAGE_TYPES]);

  // 敏感信息已脱敏且 apiKey 键已剔除
  assert.ok(!posted[0].text.includes(fakeKey));
  assert.equal(posted[0].payload.apiKey, undefined);

  // 直接打开底层 SQLite 验证 6 条记录已真实落盘到 war_room_messages 表
  const db = new DatabaseSync(storage.dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, project_id, task_id, run_id, payload FROM war_room_messages ORDER BY seq ASC").all();
    assert.equal(rows.length, 6);
    assert.deepEqual(
      rows.map((r) => JSON.parse(r.payload).type),
      ["PROPOSAL", "CHALLENGE", "DECISION", "CLAIM", "EVIDENCE", "VERDICT"]
    );
    assert.equal(rows[3].run_id, "run_01");
    assert.ok(!rows[0].payload.includes(fakeKey));
  } finally {
    db.close();
  }

  // 查询过滤与议题汇总
  const onlyEvidence = bus.listMessages({ projectId: "prj_1", taskId: "tsk_1", type: "EVIDENCE" });
  assert.equal(onlyEvidence.items.length, 1);
  assert.equal(onlyEvidence.items[0].type, "EVIDENCE");

  // 多页无损游标分页（asc & desc）
  const ascTypes = [];
  let cursor = null;
  let pages = 0;
  do {
    const page = bus.listMessages({ projectId: "prj_1", taskId: "tsk_1", topicId: "auth-flow", limit: 2, cursor, order: "asc" });
    ascTypes.push(...page.items.map((m) => m.type));
    assert.equal(page.total, 6);
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor !== null);
  assert.equal(pages, 3);
  assert.deepEqual(ascTypes, WAR_ROOM_MESSAGE_TYPES);

  const descPage1 = bus.listMessages({ projectId: "prj_1", taskId: "tsk_1", topicId: "auth-flow", limit: 2, order: "desc" });
  assert.deepEqual(descPage1.items.map((m) => m.type), ["VERDICT", "EVIDENCE"]);
  assert.equal(descPage1.nextCursor, 2);
  const descPage2 = bus.listMessages({ projectId: "prj_1", taskId: "tsk_1", topicId: "auth-flow", limit: 2, cursor: descPage1.nextCursor, order: "desc" });
  assert.deepEqual(descPage2.items.map((m) => m.type), ["CLAIM", "DECISION"]);

  const summary = bus.getTopicSummary({ projectId: "prj_1", taskId: "tsk_1", topicId: "auth-flow" });
  assert.equal(summary.decided, true);
  assert.equal(summary.decision.decisionAnswer, "jwt_with_short_ttl");
  assert.equal(summary.messageCount, 6);
  assert.equal(summary.latestVerdict.payload.outcome, "pass");

  // 非法输入拦截
  assert.throws(() => bus.postMessage({ type: "UNKNOWN", topicId: "t", sender: "a", text: "hi" }), { statusCode: 400 });
  assert.throws(() => bus.postMessage({ type: "CLAIM", topicId: "t", runId: "run_1", sender: "a", text: "no taskId" }), { statusCode: 400 });
  assert.throws(() => bus.postMessage({ type: "PROPOSAL", topicId: "", sender: "a", text: "no topic" }), { statusCode: 400 });
});

test("T61-2 决策门防冲突机制：同议题首决生效、重复/冲突返回 answer_conflict、跨作用域隔离与重启持久", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t61-gate-"));
  let storage = createSqliteStorage(dataDir);
  t.after(() => {
    try { storage.close(); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const events = [];
  const audits = [];
  let bus = createWarRoomBus({
    storage,
    onEvent: (type, data) => events.push({ type, data }),
    onAudit: (type, data) => audits.push({ type, data }),
  });

  // 1. 首决生效
  const first = bus.postMessage({
    id: "dec_first_001",
    type: "DECISION",
    topicId: "storage-engine",
    projectId: "prj_a",
    taskId: "tsk_1",
    sender: "Codex",
    answer: "sqlite_wal",
    text: "使用 SQLite WAL 模式持久化",
  });
  assert.equal(first.ok, true);
  assert.equal(first.idempotent, false);
  assert.equal(first.decision.id, "dec_first_001");
  assert.ok(events.some((e) => e.type === "war_room.decision_locked" && e.data.decisionId === "dec_first_001"));

  // 2. 冲突决策（不同答案）→ 首决胜出，返回 answer_conflict (409)，且不写入新记录
  const conflictDiff = bus.postMessage({
    type: "DECISION",
    topicId: "storage-engine",
    projectId: "prj_a",
    taskId: "tsk_1",
    sender: "Gemini",
    answer: "json_flat_file",
    text: "改用纯 JSON 文件",
  });
  assert.equal(conflictDiff.ok, false);
  assert.equal(conflictDiff.conflict, true);
  assert.equal(conflictDiff.code, WAR_ROOM_CONFLICT_CODE);
  assert.equal(conflictDiff.statusCode, 409);
  assert.equal(conflictDiff.sameAnswer, false);
  assert.equal(conflictDiff.existingDecision.id, "dec_first_001");
  assert.equal(conflictDiff.existingDecision.decisionAnswer, "sqlite_wal");
  assert.ok(audits.some((a) => a.type === "war_room.decision_conflict" && a.data.code === "answer_conflict"));

  // 3. 重复决策（相同答案但不同 id）→ 同样返回 answer_conflict（sameAnswer=true），绝不产生双决策
  const conflictDup = bus.postMessage({
    type: "DECISION",
    topicId: "storage-engine",
    projectId: "prj_a",
    taskId: "tsk_1",
    sender: "Kimi",
    answer: "sqlite_wal",
    text: "我也决定用 SQLite WAL",
  });
  assert.equal(conflictDup.ok, false);
  assert.equal(conflictDup.code, "answer_conflict");
  assert.equal(conflictDup.sameAnswer, true);
  assert.equal(conflictDup.existingDecision.id, "dec_first_001");

  // 4. 同 ID 幂等重试 → 成功返回首决
  const retry = bus.postMessage({
    id: "dec_first_001",
    type: "DECISION",
    topicId: "storage-engine",
    projectId: "prj_a",
    taskId: "tsk_1",
    sender: "Codex",
    answer: "sqlite_wal",
    text: "使用 SQLite WAL 模式持久化",
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.idempotent, true);
  assert.equal(retry.decision.id, "dec_first_001");

  // 5. 不同任务或不同工程的同名议题互不干扰
  const otherTask = bus.postMessage({
    type: "DECISION",
    topicId: "storage-engine",
    projectId: "prj_a",
    taskId: "tsk_2",
    sender: "Gemini",
    answer: "in_memory_cache",
    text: "任务 2 使用内存缓存",
  });
  assert.equal(otherTask.ok, true);
  assert.equal(otherTask.decision.decisionAnswer, "in_memory_cache");

  // 6. 模拟重启：关闭 SQLite 并重新创建总线实例，验证首决门禁依然生效
  storage.close();
  storage = createSqliteStorage(dataDir);
  bus = createWarRoomBus({ storage });

  const winnerAfterRestart = bus.getDecision({ projectId: "prj_a", taskId: "tsk_1", topicId: "storage-engine" });
  assert.equal(winnerAfterRestart.id, "dec_first_001");
  assert.equal(winnerAfterRestart.decisionAnswer, "sqlite_wal");

  const conflictAfterRestart = bus.postMessage({
    type: "DECISION",
    topicId: "storage-engine",
    projectId: "prj_a",
    taskId: "tsk_1",
    sender: "Claude",
    answer: "duckdb",
    text: "重启后试图覆盖决策",
  });
  assert.equal(conflictAfterRestart.ok, false);
  assert.equal(conflictAfterRestart.code, "answer_conflict");
  assert.equal(conflictAfterRestart.existingDecision.id, "dec_first_001");

  // 确认该议题在 war_room_messages 中只有 1 条 DECISION
  const allDecisionsForTask1 = bus.listMessages({ projectId: "prj_a", taskId: "tsk_1", topicId: "storage-engine", type: "DECISION" });
  assert.equal(allDecisionsForTask1.items.length, 1);
});

test("T61-3 HTTP API 与 MCP 工具全链路 E2E：鉴权、六类消息、409 answer_conflict、议题聚合与重启恢复", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t61-e2e-data-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t61-e2e-repo-"));
  fs.writeFileSync(path.join(repoDir, "README.md"), "# WarRoom E2E\n", "utf8");

  let app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  let info = await app.start();
  t.after(async () => {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  const base = () => `http://127.0.0.1:${info.port}`;

  // 1. 未鉴权请求必须 401
  const unauth = await apiReq(base(), info.token, "GET", "/api/war-room/messages", undefined, false);
  assert.equal(unauth.status, 401);

  // 注册工程与任务
  const proj = (await apiReq(base(), info.token, "POST", "/api/projects", { name: "WarRoomProj", rootPath: repoDir })).data.project;
  const task = (await apiReq(base(), info.token, "POST", `/api/projects/${proj.id}/tasks`, { title: "协作协议落地" })).data.task;

  // 不存在的工程或任务返回 404
  const badProj = await apiReq(base(), info.token, "POST", "/api/war-room/messages", {
    type: "PROPOSAL", topicId: "t1", projectId: "prj_missing", sender: "Codex", text: "test",
  });
  assert.equal(badProj.status, 404);

  // 2. 通过 HTTP 走完整六类协作消息流 + 决策冲突 409
  const p1 = await apiReq(base(), info.token, "POST", `/api/projects/${proj.id}/war-room/messages`, {
    type: "PROPOSAL",
    topicId: "merge-policy",
    taskId: task.id,
    sender: "Codex",
    text: "建议默认先做 dry-run 合并雷达",
  });
  assert.equal(p1.status, 201);

  const c1 = await apiReq(base(), info.token, "POST", "/api/war-room/messages", {
    type: "CHALLENGE",
    topicId: "merge-policy",
    taskId: task.id, // 省略 projectId 时自动由 task 反推归属工程
    sender: "Gemini",
    replyTo: p1.data.message.id,
    text: "需确认大仓库下的 dry-run 耗时",
  });
  assert.equal(c1.status, 201);
  assert.equal(c1.data.message.projectId, proj.id);

  const d1 = await apiReq(base(), info.token, "POST", "/api/war-room/messages", {
    type: "DECISION",
    topicId: "merge-policy",
    projectId: proj.id,
    taskId: task.id,
    sender: "user",
    answer: "dry_run_with_5s_timeout",
    text: "采用带 5 秒超时的 dry-run 雷达",
  });
  assert.equal(d1.status, 201);

  // 竞争决策返回 HTTP 409 + code=answer_conflict
  const dConflict = await apiReq(base(), info.token, "POST", "/api/war-room/messages", {
    type: "DECISION",
    topicId: "merge-policy",
    projectId: proj.id,
    taskId: task.id,
    sender: "Gemini",
    answer: "skip_dry_run",
    text: "直接跳过 dry-run",
  });
  assert.equal(dConflict.status, 409);
  assert.equal(dConflict.data.ok, false);
  assert.equal(dConflict.data.code, "answer_conflict");
  assert.equal(dConflict.data.existingDecision.id, d1.data.message.id);

  // 3. 验证 MCP 工具已注册，并通过 MCP 工具完成 CLAIM / EVIDENCE / VERDICT 写入、冲突拦截与读取
  const toolNames = TOOLS.map((tool) => tool.name);
  assert.ok(toolNames.includes("td_war_room_post"));
  assert.ok(toolNames.includes("td_war_room_read"));
  assert.ok(toolNames.includes("td_war_room_topic"));

  const mcpOpts = { explicitUrl: base(), explicitToken: info.token };

  const mcpClaim = await handleToolCall("td_war_room_post", {
    type: "CLAIM",
    topicId: "merge-policy",
    projectId: proj.id,
    taskId: task.id,
    sender: "Codex",
    text: "开始实现 5s 超时控制",
  }, mcpOpts);
  assert.notEqual(mcpClaim.isError, true);

  const mcpEvidence = await handleToolCall("td_war_room_post", {
    type: "EVIDENCE",
    topicId: "merge-policy",
    projectId: proj.id,
    taskId: task.id,
    sender: "Codex",
    text: "timeout 单测 100% 通过",
    payload: { passed: true, durationMs: 120 },
  }, mcpOpts);
  assert.notEqual(mcpEvidence.isError, true);

  const mcpVerdict = await handleToolCall("td_war_room_post", {
    type: "VERDICT",
    topicId: "merge-policy",
    projectId: proj.id,
    taskId: task.id,
    sender: "Gemini",
    text: "验收集全部通过",
    payload: { outcome: "pass" },
  }, mcpOpts);
  assert.notEqual(mcpVerdict.isError, true);

  // 通过 MCP 发起冲突决策 → isError=true 且载荷为 answer_conflict
  const mcpConflict = await handleToolCall("td_war_room_post", {
    type: "DECISION",
    topicId: "merge-policy",
    projectId: proj.id,
    taskId: task.id,
    sender: "Kimi",
    answer: "no_timeout",
    text: "取消超时",
  }, mcpOpts);
  assert.equal(mcpConflict.isError, true);
  const mcpConflictBody = JSON.parse(mcpConflict.content[0].text);
  assert.equal(mcpConflictBody.code, "answer_conflict");
  assert.equal(mcpConflictBody.existingDecision.id, d1.data.message.id);

  // 通过 MCP 读取消息与议题摘要
  const mcpRead = await handleToolCall("td_war_room_read", {
    projectId: proj.id,
    taskId: task.id,
    topicId: "merge-policy",
  }, mcpOpts);
  assert.notEqual(mcpRead.isError, true);
  const readData = JSON.parse(mcpRead.content[0].text);
  assert.equal(readData.items.length, 6);

  const mcpTopic = await handleToolCall("td_war_room_topic", {
    projectId: proj.id,
    taskId: task.id,
    topicId: "merge-policy",
  }, mcpOpts);
  assert.notEqual(mcpTopic.isError, true);
  const topicData = JSON.parse(mcpTopic.content[0].text);
  assert.equal(topicData.decided, true);
  assert.equal(topicData.decision.id, d1.data.message.id);
  assert.equal(topicData.latestVerdict.payload.outcome, "pass");

  // 验证 HTTP 议题列表与决策查询接口
  const topicsRes = await apiReq(base(), info.token, "GET", `/api/projects/${proj.id}/war-room/topics?decided=true`);
  assert.equal(topicsRes.status, 200);
  assert.equal(topicsRes.data.topics.length, 1);
  assert.equal(topicsRes.data.topics[0].topicId, "merge-policy");

  const decRes = await apiReq(base(), info.token, "GET", `/api/war-room/decisions?projectId=${proj.id}&taskId=${task.id}&topicId=merge-policy`);
  assert.equal(decRes.status, 200);
  assert.equal(decRes.data.decided, true);
  assert.equal(decRes.data.decision.id, d1.data.message.id);

  // 4. 服务重启后 SQLite 持久化与首决防冲突继续生效
  await app.stop();
  app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  info = await app.start();

  const afterRestartList = await apiReq(base(), info.token, "GET", `/api/war-room/messages?projectId=${proj.id}&taskId=${task.id}&topicId=merge-policy`);
  assert.equal(afterRestartList.status, 200);
  assert.equal(afterRestartList.data.items.length, 6);

  const afterRestartConflict = await apiReq(base(), info.token, "POST", "/api/war-room/messages", {
    type: "DECISION",
    topicId: "merge-policy",
    projectId: proj.id,
    taskId: task.id,
    sender: "Claude",
    answer: "override_after_restart",
    text: "重启后覆盖",
  });
  assert.equal(afterRestartConflict.status, 409);
  assert.equal(afterRestartConflict.data.code, "answer_conflict");
  assert.equal(afterRestartConflict.data.existingDecision.id, d1.data.message.id);
});
