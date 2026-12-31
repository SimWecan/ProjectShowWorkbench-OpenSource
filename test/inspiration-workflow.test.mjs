import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  isInspirationTrigger,
  createInspirationStore,
  buildTaskTreeNodesFromInspiration,
} from "../server/orchestrator/inspirations.mjs";
import { createApp } from "../server/app.mjs";
import {
  isInspirationTriggerText,
  filterInspirations,
  formatInspirationStatus,
} from "../web/console/inspirations.js";

function initTempGitRepo(prefix = "ps-insp-repo-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# Inspiration Repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("P3.4 inspiration trigger detection matches dialog keywords cleanly without false positives", () => {
  for (const fn of [isInspirationTrigger, isInspirationTriggerText]) {
    assert.deepEqual(fn("灵感"), { matched: true, seedText: "" });
    assert.deepEqual(fn("@灵感"), { matched: true, seedText: "" });
    assert.deepEqual(fn("/灵感"), { matched: true, seedText: "" });
    assert.deepEqual(fn("@智能助手 灵感"), { matched: true, seedText: "" });
    assert.deepEqual(fn("灵感：增加快捷键面板与导出功能"), { matched: true, seedText: "增加快捷键面板与导出功能" });
    assert.deepEqual(fn("记录灵感 语音速记"), { matched: true, seedText: "语音速记" });
    assert.deepEqual(fn("帮我重构一下灵感模块的样式"), { matched: false, seedText: "" });
    assert.deepEqual(fn(""), { matched: false, seedText: "" });
  }
});

test("P3.4 inspiration store scrubs secrets, tracks reminder pendingCount, organizes, and persists", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-insp-store-"));
  const events = [];
  try {
    const store = createInspirationStore({
      dataDir,
      onEvent: (ev, payload) => events.push({ ev, payload }),
    });
    const secret = "sk-insp-supersecret1234567890abcdef";
    const created = store.create({
      projectId: "prj_demo",
      projectName: "Demo",
      title: "快捷键与状态栏增强",
      rawContent: `在顶栏加一个实时速度显示；新增全局快捷键呼出面板；切勿泄露 ${secret}`,
      tags: "交互, 本地模型",
    });
    assert.equal(created.pendingCount, 1);
    assert.equal(created.item.status, "draft");
    assert.equal(created.item.needsFollowup, true);
    assert.ok(!created.item.rawContent.includes(secret));
    assert.deepEqual(created.item.tags, ["交互", "本地模型"]);

    const diskRaw = fs.readFileSync(path.join(dataDir, "inspirations.json"), "utf8");
    assert.ok(!diskRaw.includes(secret), "inspirations.json must never store plaintext secrets");

    const orgRes = await store.organize(created.item.id, { useLocalModel: false });
    assert.equal(orgRes.item.status, "organized");
    assert.equal(orgRes.item.needsFollowup, true);
    assert.equal(orgRes.pendingCount, 1);
    assert.ok(orgRes.organized.steps.length >= 2);

    const nodes = buildTaskTreeNodesFromInspiration(orgRes.item);
    assert.ok(nodes.length >= 3);
    assert.equal(nodes[0].parentId, null);
    assert.equal(nodes[1].parentId, nodes[0].id);

    // 重新加载验证落盘持久性
    const reloaded = createInspirationStore({ dataDir });
    assert.equal(reloaded.list().items.length, 1);
    assert.equal(reloaded.list().pendingCount, 1);

    const removed = reloaded.remove(created.item.id);
    assert.equal(removed.ok, true);
    assert.equal(removed.pendingCount, 0);
    assert.ok(events.some((e) => e.ev === "inspiration.updated"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P3.4 HTTP E2E full loop: capture -> refine -> organize -> dispatch to local assistant & external AI to generate task tree", async () => {
  const repoDir = initTempGitRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-insp-http-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  // Mock L4 external AI that returns a valid projectshow-tree JSON block
  const mockAiServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const reply = [
        "已根据灵感生成工程进度树：",
        "```json",
        JSON.stringify({
          mode: "merge",
          summary: "外部 AI 孵化灵感任务树",
          tasks: [
            { id: "ext_insp_phase", parentId: null, title: "外部 AI 孵化阶段", status: "ready", goal: "外部 AI 生成阶段" },
            { id: "ext_insp_leaf", parentId: "ext_insp_phase", title: "外部 AI 子任务", status: "ready", goal: "落地子任务" },
          ],
        }),
        "```",
      ].join("\n");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl_insp_mock",
        model: "mock-tree-model",
        choices: [{ index: 0, message: { role: "assistant", content: reply } }],
        usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
      }));
    });
  });

  try {
    await new Promise((r) => mockAiServer.listen(0, "127.0.0.1", r));
    const mockBase = `http://127.0.0.1:${mockAiServer.address().port}/v1`;
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    // 1. 未鉴权访问必须 401
    assert.equal((await fetch(`${base}/api/inspirations`)).status, 401);

    // 2. 注册工程与外部 API 成员
    const pJson = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "InspProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    await fetch(`${base}/api/members`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "m_insp_ai",
        name: "TreeAI",
        kind: "api",
        baseUrl: mockBase,
        model: "mock-tree-model",
        apiKey: "sk-mock-insp-key-12345678",
      }),
    });

    // 3. 记录灵感并验证提醒计数 +1
    const cRes = await fetch(`${base}/api/inspirations`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        projectId,
        title: "灵感提醒与任务树孵化",
        rawContent: "实现灵感快捷键呼出；支持内嵌 Agent 整理步骤；点击按钮生成新任务树",
        tags: ["灵感", "任务树"],
      }),
    });
    assert.equal(cRes.status, 201);
    const cJson = await cRes.json();
    const inspId = cJson.item.id;
    assert.equal(cJson.pendingCount, 1);

    // 4. 完善编辑灵感并触发智能助手整理
    const uRes = await fetch(`${base}/api/inspirations/${encodeURIComponent(inspId)}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ rawContent: "实现灵感快捷键呼出；支持内嵌 Agent 整理步骤；客户端顶部展示提醒角标；一键生成新任务树" }),
    });
    assert.equal(uRes.status, 200);

    const orgRes = await fetch(`${base}/api/inspirations/${encodeURIComponent(inspId)}/organize`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ useLocalModel: false }),
    });
    assert.equal(orgRes.status, 200);
    const orgJson = await orgRes.json();
    assert.equal(orgJson.item.status, "organized");
    assert.equal(orgJson.pendingCount, 1);
    assert.ok(orgJson.organized.steps.length >= 3);

    // 5. 本地智能助手一键生成新任务树并清除待完善提醒
    const dispRes = await fetch(`${base}/api/inspirations/${encodeURIComponent(inspId)}/dispatch-tree`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ target: "local_assistant", mode: "merge", projectId }),
    });
    assert.equal(dispRes.status, 200);
    const dispJson = await dispRes.json();
    assert.equal(dispJson.ok, true);
    assert.equal(dispJson.item.status, "dispatched");
    assert.equal(dispJson.pendingCount, 0);
    assert.ok(dispJson.generatedCount >= 4);

    const tasksJson = await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      headers: { Authorization: `Bearer ${info.token}` },
    })).json();
    assert.ok(tasksJson.tasks.some((t) => t.title.includes("灵感孵化 · 灵感提醒与任务树孵化")));
    assert.ok(fs.existsSync(path.join(repoDir, "project-tree.html")));

    // 6. 验证派发给已连接外部 AI 生成任务树
    const c2Json = await (await fetch(`${base}/api/inspirations`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ projectId, title: "外部 AI 孵化测试", rawContent: "让外部 AI 输出标准任务树" }),
    })).json();
    const extDisp = await fetch(`${base}/api/inspirations/${encodeURIComponent(c2Json.item.id)}/dispatch-tree`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ target: "member", memberId: "m_insp_ai", projectId }),
    });
    assert.equal(extDisp.status, 200);
    const extJson = await extDisp.json();
    assert.equal(extJson.ok, true);
    assert.equal(extJson.treeApplied, true);
    assert.equal(extJson.item.dispatchedTo.memberName, "TreeAI");
  } finally {
    await app.stop();
    await new Promise((r) => mockAiServer.close(r));
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P3.4 frontend inspiration helpers and console UI contracts", () => {
  assert.equal(formatInspirationStatus("organized"), "已整理待派发");
  const sample = [
    { id: "1", status: "draft", needsFollowup: true },
    { id: "2", status: "organized", needsFollowup: true },
    { id: "3", status: "dispatched", needsFollowup: false },
  ];
  assert.deepEqual(filterInspirations(sample, "pending").map((i) => i.id), ["1", "2"]);
  assert.deepEqual(filterInspirations(sample, "dispatched").map((i) => i.id), ["3"]);

  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const main = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");

  for (const token of [
    'id="btn-inspiration-reminder"',
    'id="inspiration-modal"',
    'id="insp-content"',
    'id="btn-insp-organize"',
    'id="btn-insp-dispatch-tree"',
    'id="insp-dispatch-target"',
  ]) {
    assert.ok(html.includes(token), `console.html missing ${token}`);
  }
  assert.ok(main.includes("/web/console/inspirations.js"));
  assert.ok(main.includes('"openInspiration"'));
  assert.ok(main.includes("Mod+Shift+I"));
  assert.ok(main.includes('es.addEventListener("inspiration.updated"'));
  const inspEscape = main.indexOf('if (e.key === "Escape" && inspirationController?.isOpen())');
  const settingsEscape = main.indexOf('if (e.key === "Escape" && settingsModal?.classList.contains("open"))');
  assert.ok(inspEscape >= 0 && settingsEscape > inspEscape);
});
