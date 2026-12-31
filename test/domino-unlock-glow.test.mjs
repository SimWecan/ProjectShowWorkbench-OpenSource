import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import { computeNewlyUnlockedTasks } from "../server/orchestrator/graph.mjs";
import {
  computeLocalDominoUnlocks,
  buildDominoAnimationPlan,
} from "../web/console/domino-glow.js";

function initTempGitRepo(prefix = "ps-domino-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.js"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("computeNewlyUnlockedTasks accurately handles single dep, partial multi-dep, full multi-dep, and ignores running/done/cancelled", () => {
  const baseTasks = [
    { id: "A", title: "上游 A", status: "done", dependsOn: [] },
    { id: "B", title: "上游 B", status: "running", dependsOn: [] },
    { id: "C_blocked", title: "单依赖阻塞", status: "blocked", dependsOn: ["A"] },
    { id: "C_draft", title: "单依赖草稿", status: "draft", dependsOn: ["A"] },
    { id: "C_ready", title: "单依赖就绪", status: "ready", dependsOn: ["A"] },
    { id: "D_multi", title: "多依赖未全满足", status: "draft", dependsOn: ["A", "B"] },
    { id: "E_running", title: "已运行不误触发", status: "running", dependsOn: ["A"] },
    { id: "F_done", title: "已完成不误触发", status: "done", dependsOn: ["A"] },
    { id: "G_cancelled", title: "已取消不误触发", status: "cancelled", dependsOn: ["A"] },
    { id: "H_unrelated", title: "无直接依赖", status: "draft", dependsOn: ["B"] },
  ];

  // 1. A 完成时：仅 C_blocked / C_draft / C_ready 解锁；D_multi 因 B 未完成不解锁；running/done/cancelled 不误触发
  const afterA = computeNewlyUnlockedTasks(baseTasks, "A");
  assert.deepEqual(
    afterA.map((t) => t.id),
    ["C_blocked", "C_draft", "C_ready"]
  );

  // 2. B 仍为 running 时调用 computeNewlyUnlockedTasks(..., "B") 必须返回空
  assert.deepEqual(computeNewlyUnlockedTasks(baseTasks, "B"), []);

  // 3. B 变为 done 时：D_multi（全部依赖 A+B 均已 done）与 H_unrelated 精确解锁；C_* 不含直接依赖 B 不重复触发
  const tasksAfterB = baseTasks.map((t) => (t.id === "B" ? { ...t, status: "done" } : t));
  const afterB = computeNewlyUnlockedTasks(tasksAfterB, "B");
  assert.deepEqual(
    afterB.map((t) => t.id),
    ["D_multi", "H_unrelated"]
  );
});

test("domino-glow pure helpers detect local snapshot unlocks and build reduced-motion-safe staggered plan", () => {
  const prev = [
    { id: "t1", title: "任务 1", status: "pending_review", dependsOn: [] },
    { id: "t2", title: "任务 2", status: "draft", dependsOn: ["t1"] },
    { id: "t3", title: "任务 3", status: "blocked", dependsOn: ["t1"] },
    { id: "t4", title: "任务 4", status: "running", dependsOn: ["t1"] },
  ];
  const next = [
    { id: "t1", title: "任务 1", status: "done", dependsOn: [] },
    { id: "t2", title: "任务 2", status: "draft", dependsOn: ["t1"] },
    { id: "t3", title: "任务 3", status: "ready", dependsOn: ["t1"] },
    { id: "t4", title: "任务 4", status: "running", dependsOn: ["t1"] },
  ];

  const events = computeLocalDominoUnlocks(prev, next);
  assert.equal(events.length, 1);
  assert.equal(events[0].completedTaskId, "t1");
  assert.deepEqual(events[0].unlockedTasks.map((t) => t.id), ["t2", "t3"]);

  const animatedPlan = buildDominoAnimationPlan(events[0].unlockedTasks, {
    staggerMs: 140,
    durationMs: 3200,
    reducedMotion: false,
  });
  assert.deepEqual(
    animatedPlan.map((p) => ({ taskId: p.taskId, delayMs: p.delayMs, animated: p.animated })),
    [
      { taskId: "t2", delayMs: 0, animated: true },
      { taskId: "t3", delayMs: 140, animated: true },
    ]
  );

  const reducedPlan = buildDominoAnimationPlan(events[0].unlockedTasks, {
    staggerMs: 140,
    durationMs: 3200,
    reducedMotion: true,
  });
  assert.deepEqual(
    reducedPlan.map((p) => ({ taskId: p.taskId, delayMs: p.delayMs, animated: p.animated })),
    [
      { taskId: "t2", delayMs: 0, animated: false },
      { taskId: "t3", delayMs: 0, animated: false },
    ]
  );
});

test("HTTP E2E approve and merge broadcast task.domino_unlocked SSE with exact newly unlocked downstream tasks", async () => {
  const repoDir = initTempGitRepo("ps-domino-e2e-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-domino-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  const sseController = new AbortController();
  try {
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    const pJson = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "DominoProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    // 构造 DAG：A(无依赖), B(无依赖), C(依赖 A, blocked), D(依赖 A+B, draft), E(依赖 A, running)
    const create = async (body) => (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify(body),
    })).json();

    await create({ id: "task_a", title: "上游 A", contract: { goal: "A", allowedPaths: ["src/**"] } });
    await create({ id: "task_b", title: "上游 B", contract: { goal: "B", allowedPaths: ["src/**"] } });
    await create({ id: "task_c", title: "下游 C", status: "blocked", dependsOn: ["task_a"], contract: { goal: "C" } });
    await create({ id: "task_d", title: "下游 D", status: "draft", dependsOn: ["task_a", "task_b"], contract: { goal: "D" } });
    await create({ id: "task_e", title: "已运行 E", dependsOn: ["task_a"], contract: { goal: "E" } });

    // 让 E 处于 running，确保不误触发
    await fetch(`${base}/api/tasks/task_e/transition`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ nextStatus: "ready" }),
    });
    await fetch(`${base}/api/tasks/task_e/transition`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ nextStatus: "running" }),
    });

    // 订阅 SSE 事件流收集 task.domino_unlocked
    const dominoEvents = [];
    const sseRes = await fetch(`${base}/stream`, {
      headers: { Authorization: `Bearer ${info.token}` },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = sseBuf.indexOf("\n\n")) !== -1) {
            const chunk = sseBuf.slice(0, idx);
            sseBuf = sseBuf.slice(idx + 2);
            const evLine = chunk.split("\n").find((l) => l.startsWith("event:"));
            const dataLine = chunk.split("\n").find((l) => l.startsWith("data:"));
            if (evLine?.includes("task.domino_unlocked") && dataLine) {
              dominoEvents.push(JSON.parse(dataLine.slice(5).trim()));
            }
          }
        }
      } catch {}
    })();

    // 1. 通过审批完成 task_a -> 仅解锁 task_c（task_d 因 task_b 未完成不解锁，task_e 已运行不解锁）
    const appA = await (await fetch(`${base}/api/tasks/task_a/approve`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ summary: "A 完成" }),
    })).json();
    assert.equal(appA.ok, true);
    assert.deepEqual(appA.dominoUnlocked.map((t) => t.id), ["task_c"]);

    // 2. 派工并通过 merge 完成 task_b -> 精确解锁多依赖节点 task_d
    await fetch(`${base}/api/tasks/task_b/transition`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ nextStatus: "ready" }),
    });
    const dispB = await (await fetch(`${base}/api/tasks/task_b/dispatch`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({}),
    })).json();
    fs.writeFileSync(path.join(dispB.run.worktreePath, "src/app.js"), "export const v = 2;\n", "utf8");
    execFileSync("git", ["add", "src/app.js"], { cwd: dispB.run.worktreePath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: B"], { cwd: dispB.run.worktreePath, stdio: "ignore" });
    await fetch(`${base}/api/tasks/task_b/transition`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ nextStatus: "pending_review" }),
    });
    const mergeB = await (await fetch(`${base}/api/tasks/task_b/merge`, {
      method: "POST", headers: authHeaders, body: JSON.stringify({ confirmedBy: "user" }),
    })).json();
    assert.equal(mergeB.ok, true);
    assert.deepEqual(mergeB.dominoUnlocked.map((t) => t.id), ["task_d"]);

    // 等待 SSE 事件落入
    const deadline = Date.now() + 2000;
    while (dominoEvents.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    sseController.abort();
    await pump;

    assert.equal(dominoEvents.length, 2);
    assert.equal(dominoEvents[0].completedTaskId, "task_a");
    assert.deepEqual(dominoEvents[0].unlockedTasks.map((t) => t.id), ["task_c"]);
    assert.equal(dominoEvents[1].completedTaskId, "task_b");
    assert.deepEqual(dominoEvents[1].unlockedTasks.map((t) => t.id), ["task_d"]);
  } finally {
    sseController.abort();
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P6.4 frontend domino glow CSS, prefers-reduced-motion fallback, command-dock suggestion bar, and minimal main.js hooks", () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../web/console/domino-glow.css", import.meta.url), "utf8");
  const glowJs = fs.readFileSync(new URL("../web/console/domino-glow.js", import.meta.url), "utf8");
  const dockJs = fs.readFileSync(new URL("../web/console/command-dock.js", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");

  assert.ok(html.includes('/web/console/domino-glow.css'), "console.html should link domino-glow.css");
  assert.match(css, /\.task-row\.is-domino-unlocked/);
  assert.match(css, /@keyframes\s+psDominoGlow/);
  assert.match(css, /--domino-delay/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.task-row\.is-domino-unlocked[\s\S]*animation:\s*none\s*!important/);

  assert.match(glowJs, /is-domino-unlocked/);
  assert.match(glowJs, /prefers-reduced-motion:\s*reduce/);
  assert.match(dockJs, /showDominoUnlocks/);
  assert.match(dockJs, /mini-domino/);
  assert.match(dockJs, /assign-and-dispatch/);
  assert.match(dockJs, /一键派发/);
  assert.match(dockJs, /选中查看/);
  assert.match(mainJs, /\/web\/console\/domino-glow\.js/);
  assert.match(mainJs, /es\.addEventListener\("task\.domino_unlocked"/);
});
