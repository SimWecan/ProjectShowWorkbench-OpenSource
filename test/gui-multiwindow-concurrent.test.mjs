import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { createApp } from "../server/app.mjs";
import { deriveTaskPill } from "../web/console/tree-collapse.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

const MOCK_BRIDGE_SOURCE = `#!NODE_BIN
import fs from "node:fs";
const statePath = process.env.MOCK_SESSION_STATE;
const flag = process.argv[2];
let raw = "";
process.stdin.on("data", d => { raw += d.toString("utf8"); });
process.stdin.on("end", async () => {
  const input = raw ? JSON.parse(raw) : {};
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const load = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const save = s => { const tmp = statePath + ".tmp." + process.pid; fs.writeFileSync(tmp, JSON.stringify(s)); fs.renameSync(tmp, statePath); };
  const out = obj => { process.stdout.write(JSON.stringify(obj)); process.exit(0); };

  if (flag === "--session-chat") {
    let s = load();
    s.activeChat = (s.activeChat || 0) + 1;
    s.maxConcurrentChat = Math.max(s.maxConcurrentChat || 0, s.activeChat);
    s.chatCalls = s.chatCalls || [];
    s.chatCalls.push({ mode: input.windowMode, anchor: input.sessionAnchor, autoSend: input.autoSend, prompt: input.prompt });
    save(s);
    await sleep(180);
    s = load();

    if (input.windowMode === "anchor") {
      const m = s.windows.filter(w => !w.closed && w.texts.some(t => t.includes(input.sessionAnchor)));
      s.activeChat -= 1;
      if (m.length === 0) { save(s); out({ ok: false, delivery: "window_not_found", errorCode: "window_not_found", error: "window not found" }); }
      if (m.length > 1) { save(s); out({ ok: false, delivery: "window_ambiguous", errorCode: "window_ambiguous", error: "ambiguous" }); }
      m[0].texts.push(input.prompt);
      save(s);
      out({ ok: true, delivery: "ax_sent_pending_reply", windowTitle: m[0].title, windowMode: "anchor", anchorText: input.sessionAnchor, pid: 4242 });
    }

    if (input.windowMode === "primary") {
      let w = s.windows.find(w => !w.closed);
      if (!w) { s.nextWinId = (s.nextWinId || 0) + 1; w = { id: "w" + s.nextWinId, title: "Main " + s.nextWinId, texts: [], input: "" }; s.windows.push(w); }
      w.texts.push(input.prompt);
      s.activeChat -= 1;
      save(s);
      out({ ok: true, delivery: "ax_sent_pending_reply", windowTitle: w.title, windowMode: "primary", anchorText: input.sessionAnchor, pid: 4242 });
    }

    if (s.failNewWindow) {
      s.activeChat -= 1;
      save(s);
      out({ ok: false, delivery: "new_window_failed", errorCode: "new_window_failed", supportsMultiWindowConcurrent: false, error: "未能为任务新建独立会话窗口，未向现有窗口写入" });
    }
    s.nextWinId = (s.nextWinId || 0) + 1;
    const w = { id: "w" + s.nextWinId, title: "Session " + s.nextWinId, texts: [input.prompt], input: "" };
    s.windows.push(w);
    s.activeChat -= 1;
    save(s);
    out({ ok: true, delivery: "ax_sent_pending_reply", windowTitle: w.title, windowMode: "new", anchorText: input.sessionAnchor, pid: 4242 });
  }

  if (flag === "--session-read") {
    const s = load();
    const m = s.windows.filter(w => !w.closed && w.texts.some(t => t.includes(input.sessionAnchor)));
    if (m.length === 0) out({ ok: false, errorCode: "window_not_found", windowLost: true, error: "no window for anchor" });
    if (m.length > 1) out({ ok: false, errorCode: "window_ambiguous", error: "ambiguous" });
    const texts = m[0].texts;
    let idx = -1;
    for (let i = texts.length - 1; i >= 0; i--) if (texts[i].includes(input.sessionAnchor)) { idx = i; break; }
    const after = idx >= 0 ? texts.slice(idx + 1) : texts;
    out({ ok: true, text: after.join("\\n"), streamingActive: Boolean(m[0].streaming), blockCount: after.length, windowTitle: m[0].title, anchorText: input.sessionAnchor });
  }

  out({ ok: false, error: "unknown flag " + flag });
});
`;

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-gui-mw-repo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-qb", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@localhost");
  fs.writeFileSync(path.join(dir, "README.md"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

async function setupEnv(t, { maxConcurrentGuiSessions = 3, queueWhenFull = true, supportsMultiWindowConcurrent = true, failNewWindow = false } = {}) {
  const repoDir = makeTempRepo(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-gui-mw-data-"));
  const launchTarget = path.join(dataDir, "Gemini.app");
  fs.mkdirSync(launchTarget);
  const mockBin = path.join(dataDir, "mock-session-bridge.mjs");
  const statePath = path.join(dataDir, "mock-state.json");
  fs.writeFileSync(mockBin, MOCK_BRIDGE_SOURCE.replace("NODE_BIN", process.execPath), "utf8");
  fs.chmodSync(mockBin, 0o755);
  fs.writeFileSync(statePath, JSON.stringify({ windows: [], nextWinId: 0, activeChat: 0, maxConcurrentChat: 0, chatCalls: [], failNewWindow }), "utf8");

  const prevBin = process.env.PROJECTSHOW_AX_SESSION_BRIDGE_BIN;
  const prevState = process.env.MOCK_SESSION_STATE;
  const prevLock = process.env.PROJECTSHOW_AX_SESSION_LOCK_PATH;
  process.env.PROJECTSHOW_AX_SESSION_BRIDGE_BIN = mockBin;
  process.env.MOCK_SESSION_STATE = statePath;
  process.env.PROJECTSHOW_AX_SESSION_LOCK_PATH = path.join(dataDir, "input.lock");

  const app = createApp({
    port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: false,
    guiPolling: { interval: 110, sampleMs: 200, idleMs: 12_000, totalMs: 25_000 },
    commitPolling: { intervalMs: 150, stableMs: 200, reminderMs: 30_000 },
  });
  const info = await app.start();
  t.after(async () => {
    try { await app.stop(); } catch {}
    if (prevBin === undefined) delete process.env.PROJECTSHOW_AX_SESSION_BRIDGE_BIN; else process.env.PROJECTSHOW_AX_SESSION_BRIDGE_BIN = prevBin;
    if (prevState === undefined) delete process.env.MOCK_SESSION_STATE; else process.env.MOCK_SESSION_STATE = prevState;
    if (prevLock === undefined) delete process.env.PROJECTSHOW_AX_SESSION_LOCK_PATH; else process.env.PROJECTSHOW_AX_SESSION_LOCK_PATH = prevLock;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const base = `http://${info.host}:${info.port}`;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${info.token}`, "x-ps-token": info.token };
  const req = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, body: json };
  };
  const must = async (method, url, body) => {
    const r = await req(method, url, body);
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${url} -> ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body;
  };

  const proj = (await must("POST", "/api/projects", { name: "MW", rootPath: repoDir })).project;
  const member = (await must("POST", "/api/members", {
    id: "mem_gw1", name: "GeminiMW", kind: "gui", brand: "gemini", launchTarget,
    maxConcurrentGuiSessions, queueWhenFull, supportsMultiWindowConcurrent,
  })).member;

  const getTasks = async () => (await must("GET", `/api/projects/${proj.id}/tasks`)).tasks;
  const getTask = async id => (await getTasks()).find(x => x.id === id);
  const readState = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
  const writeState = fn => {
    const s = readState();
    fn(s);
    const tmp = `${statePath}.test.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(s), "utf8");
    fs.renameSync(tmp, statePath);
  };
  const appendReplyByAnchor = (anchor, lines) => {
    writeState(s => {
      const w = s.windows.find(w => !w.closed && w.texts.some(t => t.includes(anchor)));
      assert.ok(w, `找到锚点 ${anchor} 对应窗口`);
      w.texts.push(...lines);
    });
  };
  const waitFor = async (fn, label, timeoutMs = 20_000) => {
    const end = Date.now() + timeoutMs;
    let last;
    while (Date.now() < end) {
      last = await fn();
      if (last) return last;
      await delay(80);
    }
    throw new Error(`等待超时: ${label}; last=${JSON.stringify(last)?.slice(0, 400)}`);
  };
  const createReadyTask = async (id, title) => (await must("POST", `/api/projects/${proj.id}/tasks`, {
    id, title, status: "ready", kind: "doc", contract: { goal: `${title} 目标`, allowedPaths: ["*.md"] },
  })).task;

  return { repoDir, dataDir, proj, member, req, must, getTasks, getTask, readState, writeState, appendReplyByAnchor, waitFor, createReadyTask, app };
}

test("同 GUI 两任务并发：不 409、各自独立新窗口与 worktree、全局输入锁互斥、窗口乱序与无关窗口下不串读", { timeout: 60_000 }, async t => {
  const ctx = await setupEnv(t, { maxConcurrentGuiSessions: 3 });
  await ctx.createReadyTask("mw_a", "任务甲阿尔法");
  await ctx.createReadyTask("mw_b", "任务乙贝塔");

  const [ra, rb] = await Promise.all([
    ctx.req("POST", "/api/tasks/mw_a/assign-and-dispatch", { memberId: ctx.member.id }),
    ctx.req("POST", "/api/tasks/mw_b/assign-and-dispatch", { memberId: ctx.member.id }),
  ]);
  assert.equal(ra.status, 202, `A 派工响应 ${JSON.stringify(ra.body)}`);
  assert.equal(rb.status, 202, `B 派工响应 ${JSON.stringify(rb.body)}`);
  assert.ok(!ra.body.queued && !rb.body.queued, "并发上限 3 内两任务都立即派发不排队");

  const ta = await ctx.waitFor(async () => { const x = await ctx.getTask("mw_a"); return x?.runs?.[0]?.delivery?.guiSession?.anchorText ? x : null; }, "A 绑定会话锚点");
  const tb = await ctx.waitFor(async () => { const x = await ctx.getTask("mw_b"); return x?.runs?.[0]?.delivery?.guiSession?.anchorText ? x : null; }, "B 绑定会话锚点");
  assert.equal(ta.status, "running");
  assert.equal(tb.status, "running", "A 未进入终态时 B 同时处于 running（真正并发）");

  const anchorA = ta.runs[0].delivery.guiSession.anchorText;
  const anchorB = tb.runs[0].delivery.guiSession.anchorText;
  assert.notEqual(anchorA, anchorB);
  assert.equal(ta.supervision.guiSession?.anchorText, anchorA, "task.supervision.guiSession 同步持久化");
  assert.notEqual(ta.runs[0].worktreePath, tb.runs[0].worktreePath);
  assert.ok(fs.existsSync(ta.runs[0].worktreePath) && fs.existsSync(tb.runs[0].worktreePath));
  assert.notEqual(ta.runs[0].branch, tb.runs[0].branch);

  let st = ctx.readState();
  assert.equal(st.maxConcurrentChat, 1, "Node guiInputMutex 保证两次建窗+注入临界区严格串行（无重叠）");
  const newCalls = st.chatCalls.filter(c => c.mode === "new");
  assert.equal(newCalls.length, 2, "两次 windowMode=new 新建窗口");
  assert.ok(newCalls.every(c => c.autoSend === true));
  const winA = st.windows.find(w => w.texts.some(s => s.includes(anchorA)));
  const winB = st.windows.find(w => w.texts.some(s => s.includes(anchorB)));
  assert.ok(winA && winB && winA.id !== winB.id, "A、B 写入两个不同新窗口，不含 anchorA 的窗口不是 A 的窗口");
  assert.ok(!winB.texts.some(s => s.includes(anchorA)) || winB.id === winA.id, "B 窗口未串入 A 锚点");

  // 模拟用户调整窗口顺序（B 排到前面）、新增无关窗口、加入干扰文本
  ctx.writeState(s => {
    const decoy = { id: "decoy", title: "用户闲聊窗口", texts: ["REPLY_DECOY 不应被任何任务读取。"], input: "" };
    s.windows = [winB, decoy, winA];
  });

  // 两个窗口同时生成，各自回复内容完全不同
  ctx.appendReplyByAnchor(anchorA, ["处理结果汇报：甲任务已完成实现与自检。", "REPLY_ALPHA_ONLY 只属于任务甲。"]);
  ctx.appendReplyByAnchor(anchorB, ["处理结果汇报：乙任务已完成实现与自检。", "REPLY_BETA_ONLY 只属于任务乙。"]);

  await ctx.waitFor(async () => (await ctx.getTask("mw_a"))?.status === "pending_review", "A 回传进入待验收");
  await ctx.waitFor(async () => (await ctx.getTask("mw_b"))?.status === "pending_review", "B 回传进入待验收");

  const msgsA = (await ctx.must("GET", `/api/messages?projectId=${ctx.proj.id}&taskId=mw_a`)).messages;
  const msgsB = (await ctx.must("GET", `/api/messages?projectId=${ctx.proj.id}&taskId=mw_b`)).messages;
  const textA = msgsA.filter(m => m.role === "assistant").map(m => m.text || "").join("\n");
  const textB = msgsB.filter(m => m.role === "assistant").map(m => m.text || "").join("\n");
  assert.match(textA, /REPLY_ALPHA_ONLY/, "A 回传了 A 窗口的回复");
  assert.doesNotMatch(textA, /REPLY_BETA_ONLY|REPLY_DECOY/, "A 未串到 B 或无关窗口的回复");
  assert.match(textB, /REPLY_BETA_ONLY/, "B 回传了 B 窗口的回复");
  assert.doesNotMatch(textB, /REPLY_ALPHA_ONLY|REPLY_DECOY/, "B 未串到 A 或无关窗口的回复");

  // 父节点聚合契约顺带核验（普通完成不标完成AI，全完成分组展示已完成）
  const groupTasks = [
    { id: "g", parentId: null, status: "ready" },
    { id: "c1", parentId: "g", status: "done" },
    { id: "c2", parentId: "g", status: "done" },
  ];
  const gp = deriveTaskPill(groupTasks, groupTasks[0], "就绪");
  assert.equal(gp.text, "已完成");
  assert.equal(gp.isComplete, true);
});

test("目标窗口被关闭丢失时不判死刑、不污染其他窗口，其他任务回传不受影响且 worktree 监控保留", { timeout: 60_000 }, async t => {
  const ctx = await setupEnv(t, { maxConcurrentGuiSessions: 3 });
  await ctx.createReadyTask("mw_c", "任务丙丢失窗口");
  await ctx.createReadyTask("mw_d", "任务丁存活窗口");
  await ctx.must("POST", "/api/tasks/mw_c/assign-and-dispatch", { memberId: ctx.member.id });
  await ctx.must("POST", "/api/tasks/mw_d/assign-and-dispatch", { memberId: ctx.member.id });

  const tc = await ctx.waitFor(async () => { const x = await ctx.getTask("mw_c"); return x?.runs?.[0]?.delivery?.guiSession?.anchorText ? x : null; }, "C 锚点");
  const td = await ctx.waitFor(async () => { const x = await ctx.getTask("mw_d"); return x?.runs?.[0]?.delivery?.guiSession?.anchorText ? x : null; }, "D 锚点");
  const anchorC = tc.runs[0].delivery.guiSession.anchorText;
  const anchorD = td.runs[0].delivery.guiSession.anchorText;

  // 用户手动关闭 C 的窗口
  ctx.writeState(s => {
    const w = s.windows.find(w => w.texts.some(x => x.includes(anchorC)));
    if (w) w.closed = true;
  });
  await delay(700); // 经历多轮 --session-read window_not_found

  const tcAfter = await ctx.getTask("mw_c");
  assert.equal(tcAfter.status, "running", "窗口丢失不直接判 failed，保留任务继续监控 worktree");
  assert.equal(tcAfter.runs[0].delivery.guiSession.anchorText, anchorC, "丢失后绑定记录保留供诊断");

  // 在 D 窗口发送回复 -> D 正常完成并进入 pending_review，C 的内容绝不写入 D
  ctx.appendReplyByAnchor(anchorD, ["处理结果汇报：丁任务正常完成。", "REPLY_DELTA_ONLY 丁窗口独立回传。"]);
  await ctx.waitFor(async () => (await ctx.getTask("mw_d"))?.status === "pending_review", "D 不受 C 窗口丢失影响");

  const st = ctx.readState();
  const winD = st.windows.find(w => w.texts.some(x => x.includes(anchorD)));
  const winDText = winD.texts.join("\n");
  assert.ok(!winDText.includes(anchorC), "C 的锚点/prompt 从未写入 D 窗口");
  assert.ok(!winDText.includes("任务丙丢失窗口"), "C 的任务内容未串入 D 窗口");
  const msgsD = (await ctx.must("GET", `/api/messages?projectId=${ctx.proj.id}&taskId=mw_d`)).messages;
  assert.ok(msgsD.some(m => m.role === "assistant" && (m.text || "").includes("REPLY_DELTA_ONLY")));

  await ctx.must("POST", "/api/tasks/mw_c/stop", {});
  assert.equal((await ctx.getTask("mw_c")).status, "ready");
});

test("并发上限排队：位置文案、持久化队列、移出队列保留 ready 与绑定、优先下一位、外部不可伪造内部令牌、完成/停止释放自动补位", { timeout: 60_000 }, async t => {
  const ctx = await setupEnv(t, { maxConcurrentGuiSessions: 2 });
  for (const [id, name] of [["q_a", "A"], ["q_b", "B"], ["q_c", "C"], ["q_d", "D"], ["q_e", "E"]]) {
    await ctx.createReadyTask(id, `排队测试任务${name}`);
  }
  await ctx.must("POST", "/api/tasks/q_a/assign-and-dispatch", { memberId: ctx.member.id });
  await ctx.must("POST", "/api/tasks/q_b/assign-and-dispatch", { memberId: ctx.member.id });
  await ctx.waitFor(async () => (await ctx.getTask("q_a"))?.status === "running" && (await ctx.getTask("q_b"))?.status === "running", "A B 均在运行");

  const rc = await ctx.req("POST", "/api/tasks/q_c/assign-and-dispatch", { memberId: ctx.member.id });
  assert.equal(rc.status, 202);
  assert.equal(rc.body.queued, true);
  assert.equal(rc.body.position, 1);
  const tc = await ctx.getTask("q_c");
  assert.equal(tc.status, "ready", "排队任务保持 ready");
  assert.equal(tc.assignee, ctx.member.id, "排队任务已绑定成员");
  assert.equal((tc.runs || []).length, 0, "排队期间不创建 worktree/run");

  const rd = await ctx.must("POST", "/api/tasks/q_d/assign-and-dispatch", { memberId: ctx.member.id });
  assert.equal(rd.queued, true);
  assert.equal(rd.position, 2);

  // 外部伪造 guiQueueToken 字段无法绕过排队
  const rf = await ctx.must("POST", "/api/tasks/q_e/assign-and-dispatch", { memberId: ctx.member.id, guiQueueToken: true });
  assert.equal(rf.queued, true, "外部 JSON 无法伪造内部 Symbol 令牌跳过容量排队");
  const q0 = (await ctx.must("GET", `/api/projects/${ctx.proj.id}/gui-session-queue`)).queue;
  assert.deepEqual(q0.map(q => [q.taskId, q.position]), [["q_c", 1], ["q_d", 2], ["q_e", 3]]);

  // 移出 q_c 再重新入队（回到队尾），再将 q_d 取消，验证取消保留 ready/assignee
  await ctx.must("POST", "/api/tasks/q_c/gui-queue/cancel", {});
  assert.ok(!(await ctx.must("GET", `/api/projects/${ctx.proj.id}/gui-session-queue`)).queue.some(q => q.taskId === "q_c"));
  assert.equal((await ctx.getTask("q_c")).status, "ready");
  assert.equal((await ctx.getTask("q_c")).assignee, ctx.member.id);

  await ctx.must("POST", "/api/tasks/q_c/assign-and-dispatch", { memberId: ctx.member.id });
  // 当前队列 [q_d(1), q_e(2), q_c(3)]；优先下一位 q_c -> 队首
  const pri = await ctx.must("POST", "/api/tasks/q_c/gui-queue/prioritize", {});
  assert.equal(pri.ok, true);
  const q1 = (await ctx.must("GET", `/api/projects/${ctx.proj.id}/gui-session-queue`)).queue;
  assert.deepEqual(q1.map(q => [q.taskId, q.position]), [["q_c", 1], ["q_d", 2], ["q_e", 3]]);

  // 清理 q_e 队列项，只留 q_c、q_d 观察顺序
  await ctx.must("POST", "/api/tasks/q_e/gui-queue/cancel", {});

  // 停止 q_a（释放 1 个槽位）-> q_c 自动补位建 worktree 并进入 running，q_d 仍在队列第 1 位
  await ctx.must("POST", "/api/tasks/q_a/stop", {});
  await ctx.waitFor(async () => (await ctx.getTask("q_c"))?.status === "running", "q_c 停止释放槽位后自动补位");
  const tcAfter = await ctx.getTask("q_c");
  assert.equal(tcAfter.runs.length, 1, "补位后才创建 worktree/run");
  assert.ok(fs.existsSync(tcAfter.runs[0].worktreePath));
  const qMid = (await ctx.must("GET", `/api/projects/${ctx.proj.id}/gui-session-queue`)).queue;
  assert.deepEqual(qMid.map(q => q.taskId), ["q_d"], "q_c 自动移出队列，q_d 仍排队");

  // q_b 窗口回传完成进入 pending_review（释放槽位）-> q_d 自动补位
  // A slot is reserved before the asynchronous bridge finishes binding the window.
  const anchorB = await ctx.waitFor(
    async () => (await ctx.getTask("q_b"))?.runs?.[0]?.delivery?.guiSession?.anchorText,
    "q_b 绑定窗口后才模拟回传",
  );
  ctx.appendReplyByAnchor(anchorB, ["处理结果汇报：B 任务正常交付。", "Q_B_REPLY_DONE。"]);
  await ctx.waitFor(async () => (await ctx.getTask("q_b"))?.status === "pending_review", "q_b 进入待验收释放槽位");
  await ctx.waitFor(async () => (await ctx.getTask("q_d"))?.status === "running", "q_d 在 pending_review 释放槽位后自动补位");
  assert.equal((await ctx.must("GET", `/api/projects/${ctx.proj.id}/gui-session-queue`)).queue.length, 0);

  // 验证快照持久化包含队列结构（再入队一项并检查磁盘 snapshot）
  await ctx.createReadyTask("q_snap", "快照队列持久化任务");
  await ctx.must("POST", "/api/tasks/q_c/stop", {});
  await ctx.must("POST", "/api/tasks/q_d/stop", {});
  await ctx.must("POST", "/api/tasks/q_b/stop", {});
  await ctx.must("POST", "/api/tasks/q_c/assign-and-dispatch", { memberId: ctx.member.id });
  await ctx.must("POST", "/api/tasks/q_d/assign-and-dispatch", { memberId: ctx.member.id });
  // 当前 q_c/q_d 占 2 槽，q_snap 入队
  await ctx.must("POST", "/api/tasks/q_snap/assign-and-dispatch", { memberId: ctx.member.id });
  const snap = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, "snapshot.json"), "utf8"));
  assert.ok(Array.isArray(snap.guiSessionQueue) && snap.guiSessionQueue.some(q => q.taskId === "q_snap"), "guiSessionQueue 持久化进 snapshot.json");

  await ctx.must("POST", "/api/tasks/q_snap/gui-queue/cancel", {});
  for (const id of ["q_c", "q_d"]) await ctx.must("POST", `/api/tasks/${id}/stop`, {});
});

test("queueWhenFull=false 超上限返回 409 GUI_SESSION_LIMIT；成员并发配置非法值返回 400；非 GUI 成员不写入 GUI 字段", { timeout: 60_000 }, async t => {
  const ctx = await setupEnv(t, { maxConcurrentGuiSessions: 1, queueWhenFull: false });
  await ctx.createReadyTask("nq_1", "不排队任务1");
  await ctx.createReadyTask("nq_2", "不排队任务2");
  await ctx.must("POST", "/api/tasks/nq_1/assign-and-dispatch", { memberId: ctx.member.id });
  await ctx.waitFor(async () => (await ctx.getTask("nq_1"))?.status === "running", "nq_1 running");

  const r = await ctx.req("POST", "/api/tasks/nq_2/assign-and-dispatch", { memberId: ctx.member.id });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "GUI_SESSION_LIMIT");
  assert.match(r.body.error || "", /并发会话已达上限/);
  assert.equal((await ctx.getTask("nq_2")).status, "ready", "拒绝派工后任务未被置为 running");

  for (const bad of [0, 11, 1.5, "3"]) {
    const m = await ctx.req("PATCH", `/api/members/${ctx.member.id}`, { maxConcurrentGuiSessions: bad });
    assert.equal(m.status, 400, `非法 maxConcurrentGuiSessions=${bad} 应返回 400`);
  }
  assert.equal((await ctx.req("PATCH", `/api/members/${ctx.member.id}`, { queueWhenFull: "true" })).status, 400);
  assert.equal((await ctx.req("PATCH", `/api/members/${ctx.member.id}`, { supportsMultiWindowConcurrent: 1 })).status, 400);

  // 改回 queueWhenFull=true 后超限不再 409 而是排队
  await ctx.must("PATCH", `/api/members/${ctx.member.id}`, { queueWhenFull: true });
  const okQ = await ctx.must("POST", "/api/tasks/nq_2/assign-and-dispatch", { memberId: ctx.member.id });
  assert.equal(okQ.queued, true);
  await ctx.must("POST", "/api/tasks/nq_2/gui-queue/cancel", {});

  const apiM = await ctx.must("POST", "/api/members", { name: "PureApi", kind: "api", baseUrl: "https://example.com/v1", model: "m" });
  assert.ok(!Object.hasOwn(apiM.member, "maxConcurrentGuiSessions"), "非 GUI 成员不附带 GUI 会话字段");
  assert.ok(!Object.hasOwn(apiM.member, "queueWhenFull"));
  await ctx.must("POST", "/api/tasks/nq_1/stop", {});
});

test("不支持多窗口的客户端：新建窗口失败绝不写主窗口、任务 failed 保留 worktree 与 readyPrompt；成员串行模式自动依次执行", { timeout: 60_000 }, async t => {
  const ctx = await setupEnv(t, { maxConcurrentGuiSessions: 3, failNewWindow: true });
  // 预先放一个用户现有窗口（无任务锚点）
  ctx.writeState(s => { s.windows.push({ id: "user_main", title: "用户原有主窗口", texts: ["用户原有内容，不可被覆盖。"], input: "" }); });

  await ctx.createReadyTask("nw_fail", "新窗口失败任务");
  const r = await ctx.req("POST", "/api/tasks/nw_fail/assign-and-dispatch", { memberId: ctx.member.id });
  assert.equal(r.status, 202);
  const failedTask = await ctx.waitFor(async () => { const x = await ctx.getTask("nw_fail"); return x?.status === "failed" ? x : null; }, "new_window_failed 后进入 failed");
  assert.equal(failedTask.runs[0].delivery.errorCode, "new_window_failed");
  assert.match(failedTask.runs[0].delivery.error || "", /未向现有窗口写入/);
  assert.ok(failedTask.runs[0].delivery.readyPrompt?.includes("nw_fail"), "readyPrompt 保留供手动重试");
  assert.ok(fs.existsSync(failedTask.runs[0].worktreePath), "失败后 worktree 完整保留");

  const st = ctx.readState();
  assert.equal(st.windows.filter(w => !w.closed).length, 1, "未新建出窗口，也没有向主窗口写入");
  assert.equal(st.windows[0].texts.length, 1, "用户原有主窗口内容保持原样未追加");

  // 切到「不支持多窗口并发」串行模式并允许 mock 新建窗口（实际串行模式走 primary 独占窗口）
  ctx.writeState(s => { s.failNewWindow = false; });
  await ctx.must("PATCH", `/api/members/${ctx.member.id}`, { supportsMultiWindowConcurrent: false, maxConcurrentGuiSessions: 3 });
  await ctx.createReadyTask("nw_s1", "串行模式第一棒");
  await ctx.createReadyTask("nw_s2", "串行模式第二棒");

  const [s1, s2] = await Promise.all([
    ctx.must("POST", "/api/tasks/nw_s1/assign-and-dispatch", { memberId: ctx.member.id }),
    ctx.must("POST", "/api/tasks/nw_s2/assign-and-dispatch", { memberId: ctx.member.id }),
  ]);
  const runningIds = [s1, s2].filter(x => !x.queued).map(x => x.task.id);
  const queuedIds = [s1, s2].filter(x => x.queued).map(x => x.task.id);
  assert.equal(runningIds.length, 1, "串行模式有效并发上限恒为 1：只有一个任务立即运行");
  assert.equal(queuedIds.length, 1, "第二个任务自动串行排队而非报错或并发写同一窗口");

  const runFirstId = runningIds[0];
  const nextFirst = await ctx.waitFor(async () => {
    const t = await ctx.getTask(runFirstId);
    return t?.runs?.[0]?.delivery?.guiSession?.windowMode === "primary" ? t : null;
  }, "串行模式绑定 primary 窗口");

  const secondId = queuedIds[0];
  assert.equal((await ctx.getTask(secondId)).status, "ready");
  // 第一棒完成后第二棒自动接续（第一棒窗口里的第二棒此时仍未写入）
  ctx.writeState(s => {
    // 在 primary 窗口追加第一棒回复
    const anchor = nextFirst.runs[0].delivery.guiSession.anchorText;
    const w = s.windows.find(w => w.texts.some(x => x.includes(anchor)));
    w.texts.push("处理结果汇报：串行第一棒已完成。", "SERIAL_ONE_DONE。");
  });
  await ctx.waitFor(async () => (await ctx.getTask(runFirstId))?.status === "pending_review", "第一棒进入待验收");
  await ctx.waitFor(async () => {
    const t = await ctx.getTask(secondId);
    return t?.status === "running" && t?.runs?.[0]?.delivery?.guiSession ? t : null;
  }, "第二棒自动串行接续并绑定会话");
  const t2 = await ctx.getTask(secondId);
  assert.equal(t2.runs[0].delivery.guiSession.windowMode, "primary");
  assert.notEqual(t2.runs[0].worktreePath, nextFirst.runs[0].worktreePath, "串行两棒仍各自独立 worktree");

  await ctx.must("POST", `/api/tasks/${secondId}/stop`, {});
});

test("新增 GUI 成员默认串行依次执行：成员默认字段、部分更新保留、显式 true 才可开启多窗口", { timeout: 60_000 }, async t => {
  const ctx = await setupEnv(t);
  // 不传 supportsMultiWindowConcurrent 创建新 GUI 成员，即使 maxConcurrentGuiSessions=4 也默认串行
  const created = (await ctx.must("POST", "/api/members", {
    id: "mem_new_default", name: "NewGuiDefault", kind: "gui", brand: "gemini",
    launchTarget: ctx.member.launchTarget, maxConcurrentGuiSessions: 4,
  })).member;
  assert.equal(created.supportsMultiWindowConcurrent, false, "新增 GUI 成员默认 supportsMultiWindowConcurrent=false");
  assert.equal(created.queueWhenFull, true, "默认开启超限自动排队");

  // 部分更新其它字段时保留串行默认
  const patched = (await ctx.must("PATCH", "/api/members/mem_new_default", { maxConcurrentGuiSessions: 5 })).member;
  assert.equal(patched.supportsMultiWindowConcurrent, false);
  assert.equal(patched.queueWhenFull, true);

  await ctx.createReadyTask("def_a", "默认串行成员任务甲");
  await ctx.createReadyTask("def_b", "默认串行成员任务乙");
  const [ra, rb] = await Promise.all([
    ctx.must("POST", "/api/tasks/def_a/assign-and-dispatch", { memberId: "mem_new_default" }),
    ctx.must("POST", "/api/tasks/def_b/assign-and-dispatch", { memberId: "mem_new_default" }),
  ]);
  assert.notEqual(Boolean(ra.queued), Boolean(rb.queued), "maxConcurrentGuiSessions=5 也有效并发=1：一个立即跑、一个自动排队");
  const firstId = ra.queued ? "def_b" : "def_a";
  const secondId = ra.queued ? "def_a" : "def_b";

  const first = await ctx.waitFor(async () => {
    const t = await ctx.getTask(firstId);
    return t?.runs?.[0]?.delivery?.guiSession?.windowMode === "primary" ? t : null;
  }, "默认串行第一棒绑定 primary 独占窗口");
  assert.equal((await ctx.getTask(secondId)).status, "ready");
  assert.equal((await ctx.getTask(secondId)).runs.length, 0, "默认排队的任务尚未建 worktree");

  ctx.appendReplyByAnchor(first.runs[0].delivery.guiSession.anchorText, ["处理结果汇报：默认串行第一棒完成。", "DEF_FIRST_DONE。"]);
  await ctx.waitFor(async () => {
    const t = await ctx.getTask(secondId);
    return t?.status === "running" && t?.runs?.[0]?.delivery?.guiSession?.windowMode === "primary" ? t : null;
  }, "第一棒释放槽位后第二棒自动串行补位");

  // 显式设置 supportsMultiWindowConcurrent=true 后才开启多窗口并发上限
  const optIn = (await ctx.must("PATCH", "/api/members/mem_new_default", { supportsMultiWindowConcurrent: true })).member;
  assert.equal(optIn.supportsMultiWindowConcurrent, true);

  await ctx.must("POST", `/api/tasks/${secondId}/stop`, {});
});
