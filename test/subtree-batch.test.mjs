import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

import { createApp } from "../server/app.mjs";
import { renderProjectTreeHtml, parseProjectTreeOutput } from "../server/orchestrator/project-tree.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-subtree-repo-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-qb", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@localhost");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/base.js"), "export const base = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "init");
  return dir;
}

async function startTestApp(t, { dataDir, repoDir: _repoDir, commitPolling } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), "ps-subtree-data-"));
  const ownDir = !dataDir;
  const launchTarget = path.join(dir, "Gemini.app");
  fs.mkdirSync(launchTarget, { recursive: true });
  const app = createApp({
    port: 0, host: "127.0.0.1", dataDir: dir, dryRunLaunch: true,
    commitPolling: commitPolling || { intervalMs: 60, stableMs: 120, reminderMs: 30_000 },
  });
  const info = await app.start();
  t.after(async () => {
    try { await app.stop(); } catch {}
    if (ownDir) fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://${info.host}:${info.port}`;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` };
  const req = async (method, url, body, auth = true) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: auth ? headers : { "Content-Type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, body: json };
  };
  const must = async (method, url, body) => {
    const r = await req(method, url, body);
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${url} -> ${r.status}: ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return { app, info, base, headers, dir, launchTarget, req, must };
}

async function getTasks(ctx, projectId) {
  const res = await ctx.must("GET", `/api/projects/${encodeURIComponent(projectId)}/tasks`);
  return res.tasks || res;
}

async function waitFor(fn, { timeoutMs = 45_000, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last, lastErr;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) { lastErr = err; }
    await delay(intervalMs);
  }
  throw new Error(`等待超时: ${label}; last=${JSON.stringify(last)?.slice(0, 500)}`);
}

function writeAndCommit(wt, relFile, content) {
  const abs = path.join(wt, relFile);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  git(wt, "add", relFile);
  git(wt, "commit", "-qm", "feat: " + relFile);
}

function verifyCmd(relFile) {
  return `node -e "process.exit(require('fs').existsSync('${relFile}') ? 0 : 1)"`;
}

test("UI 布局白名单支持 treeCollapsedByProject 持久化、合并更新与类型清洗", async t => {
  const repoDir = makeRepo(t);
  const ctx = await startTestApp(t);
  await ctx.must("POST", "/api/projects", { name: "TreeUI", rootPath: repoDir });
  const saved = await ctx.must("POST", "/api/ui/layout", {
    treeCollapsedByProject: { prj_a: ["t1", "t2", "t1", 42, ""], ["bad proj".repeat(30)]: ["x"] },
    arbitraryBad: "drop-me",
  });
  assert.deepEqual(saved.layout.treeCollapsedByProject.prj_a, ["t1", "t2"]);
  assert.equal(saved.layout.arbitraryBad, undefined);
  // 单工程局部更新不覆盖其他工程
  const saved2 = await ctx.must("POST", "/api/ui/layout", { treeCollapsedByProject: { prj_b: ["t9"] } });
  assert.deepEqual(saved2.layout.treeCollapsedByProject.prj_a, ["t1", "t2"]);
  assert.deepEqual(saved2.layout.treeCollapsedByProject.prj_b, ["t9"]);
});

test("M2 收起大节点顺序批次：严格串行、链式基线继承前棒代码、统一完成AI标注、HTML 回导保留且外部不可伪造", async t => {
  const repoDir = makeRepo(t);
  const ctx = await startTestApp(t);
  const proj = (await ctx.must("POST", "/api/projects", { name: "M2Batch", rootPath: repoDir })).project;
  await ctx.must("POST", "/api/members", { id: "m_seq_gui", name: "Cursor", kind: "gui", launchTarget: ctx.launchTarget });

  const root = (await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
    id: "p_m2", title: "阶段批次 P", status: "ready",
    contract: { goal: "顺序完成 A B C", allowedPaths: ["src/**"] },
  })).task;

  for (const [id, title, extra, file] of [
    ["a_m2", "A 第一棒", { status: "ready" }, "src/a.js"],
    ["b_m2", "B 第二棒", { dependsOn: ["a_m2"] }, "src/b.js"],
    ["c_m2", "C 草稿棒", { dependsOn: ["b_m2"], status: "draft" }, "src/c.js"],
  ]) {
    await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
      id, title, parentId: root.id, ...extra,
      contract: { goal: title, allowedPaths: [file], verifyCommands: [verifyCmd(file)] },
    });
  }
  // 确保 B 初始为 blocked（依赖未 done）
  let beforeTasks = await getTasks(ctx, proj.id);
  assert.equal(beforeTasks.find(x => x.id === "b_m2").status, "blocked");

  // 验收 10：纯 /assign 仅绑定，不建批次不建 worktree
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, { id: "solo_leaf", title: "单叶子", contract: { goal: "solo" } });
  await ctx.must("POST", "/api/tasks/solo_leaf/assign", { memberId: "m_seq_gui" });
  const solo = (await getTasks(ctx, proj.id)).find(x => x.id === "solo_leaf");
  assert.equal(solo.assignee, "m_seq_gui");
  assert.equal(solo.runs.length, 0);
  assert.equal(solo.status, "draft");

  // 鉴权：无 token 请求批次接口返回 401
  const unauth = await ctx.req("POST", "/api/tasks/p_m2/dispatch-subtree", { memberId: "m_seq_gui" }, false);
  assert.equal(unauth.status, 401);

  // 安全：外部 /transition 伪造 batch_policy 无法跳过审批门禁
  const forge = await ctx.req("POST", "/api/tasks/a_m2/transition", { nextStatus: "done", confirmedBy: "batch_policy", batchId: "fake_batch" });
  assert.ok(forge.status === 403 || forge.status === 409, `伪造 batch_policy 必须被拒绝，实际 ${forge.status}`);

  // 预览接口不修改任何状态
  const prev = await ctx.must("POST", "/api/tasks/p_m2/dispatch-subtree/preview", { includeDraft: true });
  assert.equal(prev.preview.ok, true);
  assert.deepEqual(prev.preview.queue.map(q => q.taskId), ["a_m2", "b_m2", "c_m2"]);
  assert.equal((await getTasks(ctx, proj.id)).find(x => x.id === "a_m2").runs.length, 0);

  // 启动 M2 批次
  const started = await ctx.must("POST", "/api/tasks/p_m2/dispatch-subtree", {
    memberId: "m_seq_gui", approvalMode: "batch_auto_verify", includeDraft: true,
  });
  const batchId = started.batch.id;
  assert.equal(started.batch.totalCount, 3);

  // 同 root 重复启动 -> 409 不重复创建
  const dup = await ctx.req("POST", "/api/tasks/p_m2/dispatch-subtree", { memberId: "m_seq_gui" });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "SUBTREE_BATCH_EXISTS");

  // 等 A 派发进入 running
  const aRunning = await waitFor(async () => {
    const a = (await getTasks(ctx, proj.id)).find(x => x.id === "a_m2");
    return a.status === "running" && a.runs.length ? a : null;
  }, { label: "A running" });

  // 严格串行：B、C 此时绝不能并发派出
  const snap1 = await getTasks(ctx, proj.id);
  assert.equal(snap1.find(x => x.id === "b_m2").runs.length, 0, "A 未完成前 B 不得派发");
  assert.equal(snap1.find(x => x.id === "c_m2").runs.length, 0, "A 未完成前 C 不得派发");

  // 模拟 AI 在 A 的隔离 worktree 提交代码（commitMonitor 自动核验 -> 预检 -> M2 done）
  writeAndCommit(aRunning.runs.at(-1).worktreePath, "src/a.js", "export const a = 1;\n");
  await waitFor(async () => {
    const tks = await getTasks(ctx, proj.id);
    const a = tks.find(x => x.id === "a_m2");
    const b = tks.find(x => x.id === "b_m2");
    return a.status === "done" && b.status === "running" ? tks : null;
  }, { label: "A 自动完成AI 并接续派发 B" });

  const afterA = await getTasks(ctx, proj.id);
  const aDone = afterA.find(x => x.id === "a_m2");
  const bRun = afterA.find(x => x.id === "b_m2");
  assert.equal(aDone.completionSource, "ai");
  assert.equal(aDone.completionMeta?.batchId, batchId);
  assert.equal(bRun.runs.length, 1, "B 只被派发了一次");
  // 验收 6：B 的 worktree 能看到 A 的 src/a.js，且 B 的 baseCommit 就是 A 的 headCommit（链式基线），而 main 未被污染
  assert.equal(bRun.runs.at(-1).baseCommit, aDone.evidence.headCommit, "B 的基线必须继承 A 的已核验提交");
  assert.ok(fs.existsSync(path.join(bRun.runs.at(-1).worktreePath, "src/a.js")), "B 工作区必须包含 A 的文件");
  assert.equal(git(repoDir, "branch", "--contains", aDone.evidence.headCommit).includes("main"), false, "A 尚未合入 main 也能链式继承");

  writeAndCommit(bRun.runs.at(-1).worktreePath, "src/b.js", "export const b = 2;\n");
  await waitFor(async () => {
    const tks = await getTasks(ctx, proj.id);
    const b = tks.find(x => x.id === "b_m2");
    const c = tks.find(x => x.id === "c_m2");
    return b.status === "done" && c.status === "running" && c.runs.length ? tks : null;
  }, { label: "B 完成并派发草稿 C（自动转正）" });

  const cRun = (await getTasks(ctx, proj.id)).find(x => x.id === "c_m2");
  assert.ok(fs.existsSync(path.join(cRun.runs.at(-1).worktreePath, "src/a.js")));
  assert.ok(fs.existsSync(path.join(cRun.runs.at(-1).worktreePath, "src/b.js")), "C 工作区包含 A 和 B 的前序改动");
  writeAndCommit(cRun.runs.at(-1).worktreePath, "src/c.js", "export const c = 3;\n");

  const finalBatch = await waitFor(async () => {
    const b = (await ctx.must("GET", "/api/tasks/p_m2/subtree-batch")).batch;
    return b?.status === "completed" ? b : null;
  }, { label: "批次全部完成", timeoutMs: 60_000 });

  assert.equal(finalBatch.completedCount, 3);
  const finalTasks = await getTasks(ctx, proj.id);
  for (const id of ["a_m2", "b_m2", "c_m2"]) {
    const tk = finalTasks.find(x => x.id === id);
    assert.equal(tk.status, "done", id + " 应为 done");
    assert.equal(tk.completionSource, "ai", id + " 应统一标注完成AI");
  }
  assert.notEqual(finalTasks.find(x => x.id === "p_m2").status, "done", "父大节点底层 status 不强行改为 done");

  // HTML 同步与回导验证（验收 4）
  const allProj = await ctx.must("GET", `/api/projects`);
  const projObj = (allProj.projects || []).find(p => p.id === proj.id) || proj;
  const htmlAbs = projObj.treeHtmlPath || path.join(repoDir, projObj.treeHtmlRelPath || "project-tree.html");
  assert.ok(fs.existsSync(htmlAbs), `完成时应同步生成工程树 HTML: ${htmlAbs} (treeHtmlRelPath=${projObj.treeHtmlRelPath})`);
  const htmlText = fs.readFileSync(htmlAbs, "utf8");
  assert.match(htmlText, /完成AI/, "HTML 可视化 pill 显示完成AI");
  const parsed = parseProjectTreeOutput(htmlText);
  assert.equal(parsed.ok, true);
  const aParsed = parsed.tasks.find(x => x.id === "a_m2");
  assert.equal(aParsed.status, "done");
  assert.equal(aParsed.completionSource, "ai", "HTML 内嵌 JSON 与解析均保留 completionSource");

  await ctx.must("POST", `/api/projects/${proj.id}/tree/refresh`, {});
  const afterReload = await getTasks(ctx, proj.id);
  assert.equal(afterReload.find(x => x.id === "a_m2").status, "done");
  assert.equal(afterReload.find(x => x.id === "a_m2").completionSource, "ai", "触发 HTML 回导后完成AI 标注不丢失、status 不变 draft");
});

test("M1 逐审接续、人工验收后标完成AI、停止当前项自动暂停批次与级联跳过确认", async t => {
  const repoDir = makeRepo(t);
  const ctx = await startTestApp(t);
  const proj = (await ctx.must("POST", "/api/projects", { name: "M1Batch", rootPath: repoDir })).project;
  await ctx.must("POST", "/api/members", { id: "m_m1_gui", name: "Gemini", kind: "gui", launchTarget: ctx.launchTarget });

  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, { id: "p_m1", title: "M1 大节点", status: "ready" });
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
    id: "d_m1", title: "D 第一棒", parentId: "p_m1", status: "ready",
    contract: { goal: "D", allowedPaths: ["src/d.js"], verifyCommands: [verifyCmd("src/d.js")] },
  });
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
    id: "e_m1", title: "E 依赖D", parentId: "p_m1", dependsOn: ["d_m1"],
    contract: { goal: "E", allowedPaths: ["src/e.js"], verifyCommands: [verifyCmd("src/e.js")] },
  });
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
    id: "f_m1", title: "F 依赖E", parentId: "p_m1", dependsOn: ["e_m1"],
    contract: { goal: "F", allowedPaths: ["src/f.js"], verifyCommands: [verifyCmd("src/f.js")] },
  });

  const st = await ctx.must("POST", "/api/tasks/p_m1/dispatch-subtree", { memberId: "m_m1_gui", approvalMode: "manual_review" });
  const batchId = st.batch.id;

  const dRunning = await waitFor(async () => {
    const d = (await getTasks(ctx, proj.id)).find(x => x.id === "d_m1");
    return d.status === "running" && d.runs.length ? d : null;
  }, { label: "M1 D running" });
  writeAndCommit(dRunning.runs.at(-1).worktreePath, "src/d.js", "export const d = 1;\n");

  await waitFor(async () => {
    const tks = await getTasks(ctx, proj.id);
    const d = tks.find(x => x.id === "d_m1");
    return d.status === "pending_review" ? tks : null;
  }, { label: "D 进入待验收" });

  // 等待确认 B（E）没有被自动派发
  await delay(600);
  const mid = await getTasks(ctx, proj.id);
  assert.equal(mid.find(x => x.id === "e_m1").runs.length, 0, "M1 下人工未验收前绝不派发下一棒");
  assert.equal(mid.find(x => x.id === "f_m1").runs.length, 0);
  assert.equal(mid.find(x => x.id === "e_m1").status, "blocked");
  const bMid = (await ctx.must("GET", "/api/tasks/p_m1/subtree-batch")).batch;
  assert.equal(bMid.status, "active");
  assert.match(bMid.waitingSummary, /等待人工验收/);

  // 用户审批 D 通过 -> D 标完成AI 且 E 自动解锁派发
  await ctx.must("POST", "/api/tasks/d_m1/approve", {});
  await waitFor(async () => {
    const tks = await getTasks(ctx, proj.id);
    const e = tks.find(x => x.id === "e_m1");
    return e.status === "running" && e.runs.length ? tks : null;
  }, { label: "审批 D 后 E 自动派发" });
  assert.equal((await getTasks(ctx, proj.id)).find(x => x.id === "d_m1").completionSource, "ai");

  // 停止当前在跑的 E -> 批次自动暂停（不自动跳过 E）
  await ctx.must("POST", "/api/tasks/e_m1/stop", { reason: "user_stopped" });
  const bPaused = await waitFor(async () => {
    const t = (await ctx.must("GET", "/api/tasks/p_m1/subtree-batch")).batch;
    return t?.status === "paused" ? t : null;
  }, { label: "停止 E 后批次自动 paused" });
  assert.equal(bPaused.status, "paused");
  assert.match(bPaused.pauseReason, /暂停/);

  // 直接测 skip API 级联确认逻辑（对当前未完成项 E）
  const noConfirm = await ctx.req("POST", `/api/subtree-batches/${batchId}/skip`, {});
  assert.equal(noConfirm.status, 409);
  assert.equal(noConfirm.body.code, "CASCADE_SKIP_CONFIRM_REQUIRED");
  assert.ok(noConfirm.body.affectedTaskIds?.includes("f_m1"));

  await ctx.must("POST", `/api/subtree-batches/${batchId}/skip`, { confirm: true });
  await waitFor(async () => {
    const b = (await ctx.must("GET", "/api/tasks/p_m1/subtree-batch")).batch;
    return b?.status === "completed" ? b : null;
  }, { label: "E 与 F 级联跳过后批次完成队列" });
  const fAfter = (await getTasks(ctx, proj.id)).find(x => x.id === "f_m1");
  assert.equal(fAfter.runs.length, 0, "依赖被跳过项的后续任务绝不带未满足依赖运行");
});

test("重启恢复顺序批次：在途 running 项不新建 run、不重发提示词", async t => {
  const repoDir = makeRepo(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-subtree-restart-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const ctx1 = await startTestApp(t, { dataDir });
  // 阻止 t.after 重复 stop 报错由内部 catch 兜底
  const proj = (await ctx1.must("POST", "/api/projects", { name: "RestartBatch", rootPath: repoDir })).project;
  await ctx1.must("POST", "/api/members", { id: "m_rs_gui", name: "Gemini", kind: "gui", launchTarget: ctx1.launchTarget });
  await ctx1.must("POST", `/api/projects/${proj.id}/tasks`, { id: "p_rs", title: "重启阶段", status: "ready" });
  for (const id of ["r1_rs", "r2_rs"]) {
    await ctx1.must("POST", `/api/projects/${proj.id}/tasks`, {
      id, title: id, parentId: "p_rs", status: id === "r1_rs" ? "ready" : undefined,
      dependsOn: id === "r2_rs" ? ["r1_rs"] : [],
      contract: { goal: id, allowedPaths: ["src/**"], verifyCommands: [verifyCmd("src/base.js")] },
    });
  }
  await ctx1.must("POST", "/api/tasks/p_rs/dispatch-subtree", { memberId: "m_rs_gui", approvalMode: "batch_auto_verify" });
  await waitFor(async () => {
    const r1 = (await getTasks(ctx1, proj.id)).find(x => x.id === "r1_rs");
    return r1.status === "running" && r1.runs.length === 1 ? r1 : null;
  }, { label: "重启前第 1 项 running" });
  await delay(500); // 让首棒异步投递 settle，避免重启对账判 lost

  const r1Before = (await getTasks(ctx1, proj.id)).find(x => x.id === "r1_rs");
  const runsBefore = r1Before.runs.length;
  await ctx1.app.stop();

  const ctx2 = await startTestApp(t, { dataDir });
  await delay(1200); // 等待启动恢复与首轮批次对账
  const r1After = (await getTasks(ctx2, proj.id)).find(x => x.id === "r1_rs");
  assert.equal(r1After.runs.length, runsBefore, "重启后绝不能为在途任务新建第二个 run");
  const batchAfter = (await ctx2.must("GET", "/api/tasks/p_rs/subtree-batch")).batch;
  assert.notEqual(batchAfter.status, "completed");
  await ctx2.must("POST", `/api/subtree-batches/${batchAfter.id}/stop`, {});
});

test("HTML 进度树模板：原生离线展开/收起、全完成顶层默认收起、纯视图脚本不碰 JSON 与 data-status", () => {
  const tasks = [
    { id: "p1", parentId: null, title: "全完成阶段", status: "ready", contract: { goal: "", allowedPaths: [] } },
    { id: "a1", parentId: "p1", title: "子任务A", status: "done", completionSource: "ai", contract: { goal: "A", allowedPaths: ["src/a.js"] } },
    { id: "a2", parentId: "p1", title: "子任务B", status: "done", contract: { goal: "B", allowedPaths: [] } },
    { id: "p2", parentId: null, title: "进行中阶段", status: "ready", contract: { goal: "", allowedPaths: [] } },
    { id: "b1", parentId: "p2", title: "待做任务", status: "ready", contract: { goal: "b", allowedPaths: [] } },
  ];
  const html = renderProjectTreeHtml({ project: { id: "prj_t", name: "TreeDemo" }, tasks, progress: { doneLeaves: 2, validLeaves: 3 } });

  assert.match(html, /class="tree-toggle\b/);
  assert.match(html, /data-tree-toggle="p1"/);
  assert.match(html, /完成AI/);
  // 全 done 的顶层阶段 p1 默认收起，未全 done 的 p2 默认展开
  const p1Block = html.match(/data-task-id="p1"[\s\S]*?data-task-id="a1"/)?.[0] || "";
  const p2Block = html.match(/data-task-id="p2"[\s\S]*?data-task-id="b1"/)?.[0] || "";
  assert.match(p1Block, /is-collapsed/, "全完成顶层阶段默认收起子 ul");
  assert.doesNotMatch(p2Block, /is-collapsed/, "进行中顶层阶段默认展开子 ul");
  // 不改写数据属性，离线脚本能切换 is-collapsed 且写入 localStorage 而非磁盘
  assert.match(html, /data-status="done"/);
  assert.doesNotMatch(html, /"status"\s*:\s*"完成/);

  // 阶段 21/22 场景：子节点全部人工完成（无 completionSource=ai）时，父节点底层 status 仍为 ready，
  // 但 HTML pill 与绿勾聚合显示「已完成」，绝不裸显英文 ready
  const humanTasks = [
    { id: "pH", parentId: null, title: "阶段 21", status: "ready", contract: { goal: "", allowedPaths: [] } },
    { id: "h1", parentId: "pH", title: "子1", status: "done", contract: { goal: "", allowedPaths: [] } },
    { id: "h2", parentId: "pH", title: "子2", status: "done", contract: { goal: "", allowedPaths: [] } },
  ];
  const humanHtml = renderProjectTreeHtml({ project: { id: "prj_t", name: "TreeDemo" }, tasks: humanTasks, progress: { doneLeaves: 2, validLeaves: 2 } });
  const pHNode = humanHtml.match(/data-task-id="pH"[\s\S]*?<div class="node-head">[\s\S]*?<\/div>/)?.[0] || "";
  assert.ok(pHNode, "渲染出 pH 节点头");
  assert.match(pHNode, /data-status="ready"/, "底层 data-status 保持真实枚举 ready");
  assert.match(pHNode, /class="pill[^"]*"[^>]*>已完成<\/span>/, "pill 显示中文已完成而非 ready");
  assert.match(pHNode, /task-check done/, "全完成分组显示完成绿勾");
  assert.doesNotMatch(pHNode, /完成AI/, "普通完成不误标完成AI");
  const humanParsed = parseProjectTreeOutput(humanHtml);
  assert.equal(humanParsed.tasks.find(x => x.id === "pH").status, "ready", "回导解析父节点 status 仍为 ready");

  const parsed = parseProjectTreeOutput(html);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.tasks.find(x => x.id === "a1").status, "done");
  assert.equal(parsed.tasks.find(x => x.id === "a1").completionSource, "ai");
});

test("跨子树外部依赖：批次不越过未完成外部依赖抢跑，外部依赖 done 后自动继续；幂等键与终止语义", async t => {
  const repoDir = makeRepo(t);
  const ctx = await startTestApp(t);
  const proj = (await ctx.must("POST", "/api/projects", { name: "ExtDep", rootPath: repoDir })).project;
  await ctx.must("POST", "/api/members", { id: "m_ext_gui", name: "KimiTest", kind: "gui", launchTarget: ctx.launchTarget });

  // 外部前置任务 ext_out（不在大节点子树内）
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
    id: "ext_out", title: "外部前置任务", status: "ready", kind: "report",
    contract: { goal: "外部前置" },
  });
  // 大节点 P -> A 无依赖, B 依赖外部 ext_out
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, { id: "p_ext", title: "外部依赖阶段", status: "ready" });
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
    id: "a_ext", title: "子任务A", parentId: "p_ext", status: "ready",
    contract: { goal: "A", allowedPaths: ["src/a_ext.js"], verifyCommands: [verifyCmd("src/a_ext.js")] },
  });
  await ctx.must("POST", `/api/projects/${proj.id}/tasks`, {
    id: "b_ext", title: "子任务B需外部前置", parentId: "p_ext", dependsOn: ["ext_out"],
    contract: { goal: "B", allowedPaths: ["src/b_ext.js"], verifyCommands: [verifyCmd("src/b_ext.js")] },
  });
  assert.equal((await getTasks(ctx, proj.id)).find(x => x.id === "b_ext").status, "blocked");

  // 幂等键重复提交返回同一批次
  const s1 = await ctx.must("POST", "/api/tasks/p_ext/dispatch-subtree", {
    memberId: "m_ext_gui", approvalMode: "batch_auto_verify", idempotencyKey: "idem-001",
  });
  const s2 = await ctx.must("POST", "/api/tasks/p_ext/dispatch-subtree", {
    memberId: "m_ext_gui", approvalMode: "batch_auto_verify", idempotencyKey: "idem-001",
  });
  assert.equal(s1.batch.id, s2.batch.id);
  const batchId = s1.batch.id;

  const aRun = await waitFor(async () => {
    const a = (await getTasks(ctx, proj.id)).find(x => x.id === "a_ext");
    return a.status === "running" ? a : null;
  }, { label: "A 先行 running" });
  writeAndCommit(aRun.runs.at(-1).worktreePath, "src/a_ext.js", "export const x = 1;\n");

  // A 完成后游标停在 B（B 因外部依赖 ext_out 未完成进入 waiting_dep），绝不越过 B 乱序，也不派发 B
  const bWait = await waitFor(async () => {
    const b = (await ctx.must("GET", "/api/tasks/p_ext/subtree-batch")).batch;
    return b?.queue?.find(q => q.taskId === "b_ext")?.state === "waiting_dep" ? b : null;
  }, { label: "B 等待外部依赖 ext_out" });
  assert.match(bWait.waitingSummary, /外部|前置/);
  assert.equal((await getTasks(ctx, proj.id)).find(x => x.id === "b_ext").runs.length, 0);

  // 外部任务 ext_out 通过合法流程变 done：ready -> running -> pending_review -> /approve（kind=report 非代码）
  await ctx.must("POST", "/api/tasks/ext_out/transition", { nextStatus: "running" });
  await ctx.must("POST", "/api/tasks/ext_out/transition", { nextStatus: "pending_review" });
  await ctx.must("POST", "/api/tasks/ext_out/approve", {});

  // 外部依赖变 done 后 B 自动解锁并派发，且 B 的 worktree 链式包含 A 的文件
  const bRun = await waitFor(async () => {
    const b = (await getTasks(ctx, proj.id)).find(x => x.id === "b_ext");
    return b.status === "running" && b.runs.length ? b : null;
  }, { label: "外部依赖完成后 B 自动派发" });
  assert.equal(bRun.runs.length, 1);
  assert.ok(fs.existsSync(path.join(bRun.runs.at(-1).worktreePath, "src/a_ext.js")), "B 链式包含 A 的改动");
  assert.equal((await getTasks(ctx, proj.id)).find(x => x.id === "a_ext").completionSource, "ai");

  // 终止批次（默认不杀当前在跑项），已完成 A 的完成AI 标注保留
  const stopped = await ctx.must("POST", `/api/subtree-batches/${batchId}/stop`, {});
  assert.equal(stopped.batch.status, "cancelled");
  const afterStop = await getTasks(ctx, proj.id);
  assert.equal(afterStop.find(x => x.id === "a_ext").status, "done");
  assert.equal(afterStop.find(x => x.id === "a_ext").completionSource, "ai");
  await ctx.must("POST", "/api/tasks/b_ext/stop", { reason: "test_cleanup" });
});
