import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import {
  createGuiSessionScheduler,
  createMemberDeliveryLock,
  buildShortTaskAnchor,
  parseShortTaskAnchor,
} from "../server/orchestrator/gui-session-scheduler.mjs";
import {
  formatShortTaskAnchor,
  injectShortAnchorIntoPrompt,
  verifyGuiWindowBinding,
  withGuiMemberInputLock,
  getGuiMemberLockState,
  pushToGuiSessionWindow,
  readLatestFromGuiClientSession,
  getGuiAttemptBinding,
  clearGuiAttemptBinding,
} from "../server/orchestrator/adapters/gui-bridge.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("T101 按 memberId 投递临界区互斥锁：同成员串行开窗注入、完成后立即释放并发推理、不同成员互不阻塞", async () => {
  const lock = createMemberDeliveryLock();
  let inFlightA = 0;
  let maxInFlightA = 0;
  const orderA = [];
  let bothActiveAcrossMembers = false;
  let activeA = false;
  let activeB = false;

  const pA1 = lock.withLock("gui_a", async () => {
    inFlightA += 1;
    maxInFlightA = Math.max(maxInFlightA, inFlightA);
    activeA = true;
    orderA.push("a1_enter");
    assert.equal(lock.isLocked("gui_a"), true);
    await delay(35);
    if (activeB) bothActiveAcrossMembers = true;
    orderA.push("a1_exit");
    activeA = false;
    inFlightA -= 1;
    return "win_1";
  }, { taskId: "t1" });

  const pA2 = lock.withLock("gui_a", async () => {
    inFlightA += 1;
    maxInFlightA = Math.max(maxInFlightA, inFlightA);
    orderA.push("a2_enter");
    await delay(20);
    orderA.push("a2_exit");
    inFlightA -= 1;
    return "win_2";
  }, { taskId: "t2" });

  // 不同成员 gui_b 应在 gui_a 持锁期间立即进入临界区，不互相阻塞
  const pB1 = lock.withLock("gui_b", async () => {
    activeB = true;
    await delay(20);
    if (activeA) bothActiveAcrossMembers = true;
    activeB = false;
    return "win_b1";
  }, { taskId: "tb1" });

  const [r1, r2, rb] = await Promise.all([pA1, pA2, pB1]);
  assert.deepEqual([r1, r2, rb], ["win_1", "win_2", "win_b1"]);
  assert.equal(maxInFlightA, 1, "同一 memberId 的开窗+注入临界区必须严格串行");
  assert.deepEqual(orderA, ["a1_enter", "a1_exit", "a2_enter", "a2_exit"]);
  assert.equal(bothActiveAcrossMembers, true, "不同 memberId 的投递锁必须独立并行");
  assert.equal(lock.isLocked("gui_a"), false, "注入完成后必须立即释放互斥锁");

  // 异常场景下互斥锁也必须立即释放，不死锁后续请求
  await assert.rejects(() => lock.withLock("gui_a", async () => { throw new Error("boom"); }), /boom/);
  assert.equal(lock.isLocked("gui_a"), false);
  const afterErr = await lock.withLock("gui_a", async () => "recovered");
  assert.equal(afterErr, "recovered");
});

test("T101 短任务锚点构造/解析与窗口句柄双校验防串台", () => {
  const shortA = buildShortTaskAnchor({ taskId: "tsk_101", runId: "run_01" });
  assert.equal(shortA, "[PS:#tsk_101-run_01]");
  assert.equal(formatShortTaskAnchor({ taskId: "tsk_101", runId: "run_01" }), shortA);
  assert.deepEqual(parseShortTaskAnchor(`前缀 ${shortA} 正文`), {
    anchor: "[PS:#tsk_101-run_01]",
    taskId: "tsk_101",
    runId: "run_01",
    attemptTag: null,
  });

  const injected = injectShortAnchorIntoPrompt("请实现模块 A", shortA);
  assert.ok(injected.startsWith(`${shortA}\n`));
  assert.equal(injectShortAnchorIntoPrompt(injected, shortA), injected, "短锚点幂等嵌入不重复");

  assert.equal(verifyGuiWindowBinding({
    expectedHandle: "axwin:10:101",
    actualHandle: "axwin:10:101",
    expectedShortAnchor: shortA,
    actualShortAnchor: shortA,
  }).ok, true);

  const badHandle = verifyGuiWindowBinding({
    expectedHandle: "axwin:10:101",
    actualHandle: "axwin:10:202",
    expectedShortAnchor: shortA,
    actualShortAnchor: shortA,
  });
  assert.equal(badHandle.ok, false);
  assert.equal(badHandle.errorCode, "window_handle_mismatch");
  assert.equal(badHandle.crossTalkBlocked, true);

  const badAnchor = verifyGuiWindowBinding({
    expectedHandle: "axwin:10:101",
    actualHandle: "axwin:10:101",
    expectedShortAnchor: shortA,
    actualShortAnchor: "[PS:#tsk_999-run_09]",
  });
  assert.equal(badAnchor.ok, false);
  assert.equal(badAnchor.errorCode, "session_anchor_mismatch");
  assert.equal(badAnchor.crossTalkBlocked, true);

  const detached = verifyGuiWindowBinding({ detached: true });
  assert.equal(detached.ok, false);
  assert.equal(detached.errorCode, "window_detached");
  assert.equal(detached.abortedSafely, true);
});

test("T101 gui-bridge 端到端多窗口并行推理、回读/续发双校验与窗口意外关闭标记 window_detached", async () => {
  clearGuiAttemptBinding();
  const member = { id: "mem_gui_1", name: "Antigravity", kind: "gui", launchTarget: "/Applications/Antigravity.app" };

  // 内存态模拟多窗口 GUI 客户端
  let nextWinId = 100;
  let chatInFlight = 0;
  let maxChatInFlight = 0;
  let readInFlight = 0;
  let maxReadInFlight = 0;
  const windows = new Map();

  const mockRunner = async (flag, payload) => {
    if (flag === "--session-chat") {
      chatInFlight += 1;
      maxChatInFlight = Math.max(maxChatInFlight, chatInFlight);
      await delay(25);
      try {
        if (payload.windowMode === "new") {
          const handle = `axwin:900:${++nextWinId}`;
          windows.set(handle, {
            handle,
            title: `Chat ${handle}`,
            closed: false,
            anchorText: payload.sessionAnchor,
            shortAnchor: payload.shortAnchor || "",
            texts: [payload.prompt],
          });
          return {
            ok: true,
            delivery: "ax_sent_pending_reply",
            windowMode: "new",
            windowHandle: handle,
            windowTitle: `Chat ${handle}`,
            anchorText: payload.sessionAnchor,
            shortAnchor: payload.shortAnchor || "",
            dualVerified: true,
          };
        }
        if (payload.windowMode === "anchor") {
          const w = windows.get(payload.windowHandle);
          if (!w || w.closed) {
            return {
              ok: false,
              delivery: "window_detached",
              errorCode: "window_detached",
              windowDetached: true,
              windowLost: true,
              abortedSafely: true,
              error: "绑定窗口已关闭",
            };
          }
          if (payload.shortAnchor && w.shortAnchor !== payload.shortAnchor) {
            return {
              ok: false,
              errorCode: "session_anchor_mismatch",
              crossTalkBlocked: true,
              error: "目标窗口内会话已切换，锚点不匹配",
            };
          }
          w.texts.push(payload.prompt);
          return {
            ok: true,
            delivery: "ax_sent_pending_reply",
            windowMode: "anchor",
            windowHandle: w.handle,
            windowTitle: w.title,
            anchorText: w.anchorText,
            shortAnchor: w.shortAnchor,
            dualVerified: true,
          };
        }
      } finally {
        chatInFlight -= 1;
      }
    }
    if (flag === "--session-read") {
      readInFlight += 1;
      maxReadInFlight = Math.max(maxReadInFlight, readInFlight);
      await delay(25);
      try {
        const w = windows.get(payload.windowHandle);
        if (!w || w.closed) {
          return {
            ok: false,
            errorCode: "window_detached",
            windowDetached: true,
            windowLost: true,
            abortedSafely: true,
            error: "绑定窗口已意外关闭",
          };
        }
        return {
          ok: true,
          windowHandle: w.handle,
          windowTitle: w.title,
          anchorText: w.anchorText,
          shortAnchor: w.shortAnchor,
          dualVerified: true,
          text: w.texts.slice(1).join("\n"),
          streamingActive: false,
          blockCount: Math.max(0, w.texts.length - 1),
        };
      } finally {
        readInFlight -= 1;
      }
    }
    throw new Error(`Unexpected flag: ${flag}`);
  };

  // 1. 同 memberId 两任务并发派工：开窗+注入严格串行，拿到独立窗口句柄与短锚点
  const [s1, s2] = await Promise.all([
    pushToGuiSessionWindow(member, {
      prompt: "任务一正文",
      windowMode: "new",
      memberId: member.id,
      taskId: "tsk_a",
      runId: "run_01",
      attemptId: "att_a1",
      pipelineId: "pipe_1",
      sessionAnchor: "PS-RUN:tsk_a:run_01:aaaa",
      bridgeRunner: mockRunner,
    }),
    pushToGuiSessionWindow(member, {
      prompt: "任务二正文",
      windowMode: "new",
      memberId: member.id,
      taskId: "tsk_b",
      runId: "run_01",
      attemptId: "att_b1",
      pipelineId: "pipe_2",
      sessionAnchor: "PS-RUN:tsk_b:run_01:bbbb",
      bridgeRunner: mockRunner,
    }),
  ]);

  assert.equal(s1.ok, true);
  assert.equal(s2.ok, true);
  assert.equal(maxChatInFlight, 1, "同 memberId 开窗+注入临界区严格互斥");
  assert.equal(getGuiMemberLockState(member.id).locked, false, "注入完成后锁立刻释放");
  assert.notEqual(s1.windowHandle, s2.windowHandle, "两次 attempt 绑定不同独立窗口句柄");
  assert.equal(s1.shortAnchor, "[PS:#tsk_a-run_01]");
  assert.equal(s2.shortAnchor, "[PS:#tsk_b-run_01]");
  assert.ok(s1.readyPrompt.includes("[PS:#tsk_a-run_01]"));
  assert.ok(s2.readyPrompt.includes("[PS:#tsk_b-run_01]"));

  // 2. 两窗口推理并回读：锁外真正并发，互不串台
  windows.get(s1.windowHandle).texts.push("任务一实现完成，验收通过。");
  windows.get(s2.windowHandle).texts.push("任务二实现完成，验收通过。");

  const [r1, r2] = await Promise.all([
    readLatestFromGuiClientSession(member, {
      attemptId: "att_a1",
      taskId: "tsk_a",
      runId: "run_01",
      sessionAnchor: s1.sessionAnchor,
      shortAnchor: s1.shortAnchor,
      windowHandle: s1.windowHandle,
      prompt: s1.readyPrompt,
      bridgeRunner: mockRunner,
    }),
    readLatestFromGuiClientSession(member, {
      attemptId: "att_b1",
      taskId: "tsk_b",
      runId: "run_01",
      sessionAnchor: s2.sessionAnchor,
      shortAnchor: s2.shortAnchor,
      windowHandle: s2.windowHandle,
      prompt: s2.readyPrompt,
      bridgeRunner: mockRunner,
    }),
  ]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(maxReadInFlight, 2, "多窗口推理与回读在锁外真正并发执行");
  assert.match(r1.text, /任务一实现完成/);
  assert.match(r2.text, /任务二实现完成/);

  // 3. 模拟伪造跨窗口句柄回读：JS 侧双校验兜底拦截串台
  const spoofedRead = await readLatestFromGuiClientSession(member, {
    attemptId: "att_a1",
    taskId: "tsk_a",
    runId: "run_01",
    sessionAnchor: s1.sessionAnchor,
    shortAnchor: s1.shortAnchor,
    windowHandle: s1.windowHandle,
    bridgeRunner: async () => ({
      ok: true,
      windowHandle: s2.windowHandle, // 错误窗口句柄
      anchorText: s1.sessionAnchor,
      shortAnchor: s1.shortAnchor,
      text: "串台内容",
    }),
  });
  assert.equal(spoofedRead.ok, false);
  assert.equal(spoofedRead.errorCode, "window_handle_mismatch");
  assert.equal(spoofedRead.crossTalkBlocked, true);

  // 4. 窗口 1 意外关闭：回读与续发均标记 window_detached 安全中止，且不干扰窗口 2
  windows.get(s1.windowHandle).closed = true;

  const detachedRead = await readLatestFromGuiClientSession(member, {
    attemptId: "att_a1",
    taskId: "tsk_a",
    runId: "run_01",
    sessionAnchor: s1.sessionAnchor,
    shortAnchor: s1.shortAnchor,
    windowHandle: s1.windowHandle,
    bridgeRunner: mockRunner,
  });
  assert.equal(detachedRead.ok, false);
  assert.equal(detachedRead.errorCode, "window_detached");
  assert.equal(detachedRead.windowDetached, true);
  assert.equal(detachedRead.abortedSafely, true);
  assert.equal(getGuiAttemptBinding("att_a1")?.status, "window_detached");

  const detachedFollowup = await pushToGuiSessionWindow(member, {
    prompt: "续发补充指令",
    windowMode: "anchor",
    memberId: member.id,
    taskId: "tsk_a",
    runId: "run_01",
    attemptId: "att_a1",
    sessionAnchor: s1.sessionAnchor,
    shortAnchor: s1.shortAnchor,
    windowHandle: s1.windowHandle,
    bridgeRunner: mockRunner,
  });
  assert.equal(detachedFollowup.ok, false);
  assert.equal(detachedFollowup.errorCode, "window_detached");
  assert.equal(detachedFollowup.abortedSafely, true);

  // 窗口 2 续发与回读依然完好无损
  const okFollowup2 = await pushToGuiSessionWindow(member, {
    prompt: "窗口 2 续发指令",
    windowMode: "anchor",
    memberId: member.id,
    taskId: "tsk_b",
    runId: "run_01",
    attemptId: "att_b1",
    sessionAnchor: s2.sessionAnchor,
    shortAnchor: s2.shortAnchor,
    windowHandle: s2.windowHandle,
    bridgeRunner: mockRunner,
  });
  assert.equal(okFollowup2.ok, true);
  assert.equal(okFollowup2.windowHandle, s2.windowHandle);

  // 顺带验证 withGuiMemberInputLock 不同成员互不阻塞
  let m1Running = false;
  let overlapped = false;
  await Promise.all([
    withGuiMemberInputLock("mem_x", async () => { m1Running = true; await delay(25); m1Running = false; }),
    withGuiMemberInputLock("mem_y", async () => { await delay(5); if (m1Running) overlapped = true; }),
  ]);
  assert.equal(overlapped, true);
  clearGuiAttemptBinding();
});

test("T101 调度器窗口双绑定防冲突、window_detached 标记与扩展槽位查询（返回 taskId / pipelineId）", () => {
  const events = [];
  const tasks = new Map([
    ["t1", { id: "t1", projectId: "p1", title: "前端卡片", status: "running", assignee: "g1", activeRunId: "run_01", pipelineId: "pipe_alpha", runs: [{ id: "run_01", clientId: "g1" }] }],
    ["t2", { id: "t2", projectId: "p1", title: "后端接口", status: "running", assignee: "g1", activeRunId: "run_02", batchId: "pipe_beta", runs: [{ id: "run_02", clientId: "g1" }] }],
    ["t3", { id: "t3", projectId: "p1", title: "等待补位", status: "ready", assignee: "g1", pipelineId: "pipe_gamma" }],
  ]);
  const members = new Map([
    ["g1", { id: "g1", name: "Antigravity", kind: "gui", maxConcurrentGuiSessions: 3, supportsMultiWindowConcurrent: true }],
  ]);
  const scheduler = createGuiSessionScheduler({
    getTask: id => tasks.get(id) || null,
    listTasks: () => [...tasks.values()],
    getMember: id => members.get(id) || null,
    dispatchQueued: () => {},
    onEvent: (type, payload) => events.push({ type, payload }),
  });

  // 绑定 t1 与 t2 独立窗口句柄
  const b1 = scheduler.bindWindowSession({
    memberId: "g1", taskId: "t1", runId: "run_01", attemptId: "att_1",
    pipelineId: "pipe_alpha", windowHandle: "axwin:1:11", windowTitle: "Win 11",
    sessionAnchor: "PS-RUN:t1:run_01:1111",
  });
  assert.equal(b1.ok, true);
  assert.equal(b1.binding.shortAnchor, "[PS:#t1-run_01]");

  // 同句柄强行绑定给不同任务 t2 -> 拒绝 window_handle_conflict
  const conflict = scheduler.bindWindowSession({
    memberId: "g1", taskId: "t2", runId: "run_02", attemptId: "att_2",
    windowHandle: "axwin:1:11", sessionAnchor: "PS-RUN:t2:run_02:2222",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, "window_handle_conflict");
  assert.equal(conflict.conflictTaskId, "t1");

  const b2 = scheduler.bindWindowSession({
    memberId: "g1", taskId: "t2", runId: "run_02", attemptId: "att_2",
    windowHandle: "axwin:1:22", windowTitle: "Win 22",
    sessionAnchor: "PS-RUN:t2:run_02:2222",
  });
  assert.equal(b2.ok, true);
  assert.equal(b2.binding.pipelineId, "pipe_beta");

  // 扩展槽位查询：返回各活跃窗口绑定的 taskId / pipelineId / windowHandle / shortAnchor
  const memberSlots = scheduler.getMemberSlots("g1");
  assert.equal(memberSlots.active, 2);
  assert.equal(memberSlots.limit, 3);
  assert.equal(memberSlots.available, 1);
  assert.equal(memberSlots.slots.length, 2);
  assert.deepEqual(
    memberSlots.slots.map(s => ({ taskId: s.taskId, pipelineId: s.pipelineId, windowHandle: s.windowHandle, shortAnchor: s.shortAnchor, bindingStatus: s.bindingStatus })),
    [
      { taskId: "t1", pipelineId: "pipe_alpha", windowHandle: "axwin:1:11", shortAnchor: "[PS:#t1-run_01]", bindingStatus: "active" },
      { taskId: "t2", pipelineId: "pipe_beta", windowHandle: "axwin:1:22", shortAnchor: "[PS:#t2-run_02]", bindingStatus: "active" },
    ]
  );

  // checkCapacity 也附带 activeSlots 摘要
  const cap = scheduler.checkCapacity("t3", "g1");
  assert.equal(cap.ok, true);
  assert.equal(cap.activeSlots.length, 2);
  assert.equal(cap.activeSlots[0].pipelineId, "pipe_alpha");
  assert.equal(cap.activeSlots[1].windowHandle, "axwin:1:22");

  // 双校验拦截句柄/锚点错配
  assert.equal(scheduler.verifyWindowBinding({ taskId: "t1", attemptId: "att_1", windowHandle: "axwin:1:11", shortAnchor: "[PS:#t1-run_01]" }).ok, true);
  assert.equal(scheduler.verifyWindowBinding({ taskId: "t1", attemptId: "att_1", windowHandle: "axwin:1:22", shortAnchor: "[PS:#t1-run_01]" }).errorCode, "window_handle_mismatch");
  assert.equal(scheduler.verifyWindowBinding({ taskId: "t1", attemptId: "att_1", windowHandle: "axwin:1:11", shortAnchor: "[PS:#t2-run_02]" }).errorCode, "session_anchor_mismatch");

  // 标记 t1 窗口意外关闭 -> window_detached，校验返回 window_detached，且不影响 t2
  const det = scheduler.markWindowDetached({ taskId: "t1", attemptId: "att_1", reason: "user_closed_window" });
  assert.equal(det.ok, true);
  assert.equal(det.status, "window_detached");
  assert.equal(scheduler.verifyWindowBinding({ taskId: "t1", attemptId: "att_1" }).errorCode, "window_detached");
  assert.equal(scheduler.verifyWindowBinding({ taskId: "t2", attemptId: "att_2", windowHandle: "axwin:1:22", shortAnchor: "[PS:#t2-run_02]" }).ok, true);
  assert.ok(events.some(e => e.type === "gui.session_window_detached" && e.payload.taskId === "t1"));

  // t1 进入 pending_review 后自动释放窗口绑定与槽位
  tasks.get("t1").status = "pending_review";
  scheduler.notifyTaskTransition("t1", "pending_review");
  assert.equal(scheduler.getWindowBinding({ taskId: "t1", attemptId: "att_1" }), null);
  assert.equal(scheduler.listActiveSlots("g1").length, 1);
  assert.equal(scheduler.listActiveSlots("g1")[0].taskId, "t2");
});

test("T101 hosts/mac/AxSessionBridge.swift 原生窗口句柄提取、双校验与 window_detached 契约", () => {
  const swift = fs.readFileSync(path.join(ROOT, "hosts/mac/AxSessionBridge.swift"), "utf8");
  assert.match(swift, /func\s+windowHandleForElement\(/);
  assert.match(swift, /func\s+findWindowByHandle\(/);
  assert.match(swift, /func\s+verifyDualWindowBinding\(/);
  assert.match(swift, /func\s+classifyMissingWindowError\(/);
  assert.match(swift, /"window_detached"/);
  assert.match(swift, /"window_handle_mismatch"/);
  assert.match(swift, /"session_anchor_mismatch"/);
  assert.match(swift, /"windowHandle":\s*handle/);
  assert.match(swift, /"shortAnchor":\s*shortAnchor/);
});
