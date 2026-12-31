import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { audienceForTechnicalDepth } from "../server/secretary/relative-value.mjs";
import {
  normalizeWorkspaceProfile,
  resolveEffectiveProfile,
  applyWorkspaceProfileDom,
} from "../web/console/workspace.js";

async function request(base, token, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

function collectNames(nodes = [], out = []) {
  for (const node of nodes || []) {
    out.push(node.path || node.name);
    if (Array.isArray(node.children)) collectNames(node.children, out);
  }
  return out;
}

test("ui-state 持久化 workspaceProfile 与首次引导标记，并同步智能助手默认语气", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dual-mode-ui-"));
  let app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  let info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    let res = await request(base, info.token, "GET", "/api/ui/layout");
    assert.equal(res.status, 200);
    assert.equal(res.data.layout.workspaceProfile, "developer");
    assert.equal(res.data.layout.workspaceProfileOnboarded, false);

    // 验证 SSE hello 携带 uiLayout（前端依赖它触发首次引导与同步工作模式）
    const ctrl = new AbortController();
    const sseRes = await fetch(`${base}/stream`, {
      headers: { "x-ps-token": info.token },
      signal: ctrl.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    while (!sseBuf.includes("data: ") || !sseBuf.slice(sseBuf.indexOf("data: ")).includes("\n\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }
    ctrl.abort();
    const helloDataLine = sseBuf.split("\n").find((line) => line.startsWith("data: "));
    assert.ok(helloDataLine, "SSE hello 应包含 data 字段");
    const hello = JSON.parse(helloDataLine.slice(6));
    assert.equal(hello.uiLayout.workspaceProfile, "developer");
    assert.equal(hello.uiLayout.workspaceProfileOnboarded, false);

    // 切换为创作者模式并验证智能助手默认语气切换为 vibe（白话协作）
    res = await request(base, info.token, "POST", "/api/ui/layout", {
      workspaceProfile: "creator",
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.layout.workspaceProfile, "creator");
    assert.equal(res.data.layout.workspaceProfileOnboarded, true);
    const creatorDepth = app.orchestrator.secretary.memory.getBehaviorProfile().technicalDepth;
    assert.equal(audienceForTechnicalDepth(creatorDepth), "vibe");

    // 非法模式值应被忽略，不覆盖已保存模式
    res = await request(base, info.token, "POST", "/api/ui/layout", {
      workspaceProfile: "invalid_mode",
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.layout.workspaceProfile, "creator");

    // 重启后仍保留创作者模式与已引导状态
    await app.stop();
    app = createApp({ port: 0, dataDir, dryRunLaunch: true });
    info = await app.start();
    res = await request(`http://127.0.0.1:${info.port}`, info.token, "GET", "/api/ui/layout");
    assert.equal(res.data.layout.workspaceProfile, "creator");
    assert.equal(res.data.layout.workspaceProfileOnboarded, true);

    // 切回开发者模式，验证智能助手默认语气切回 pro_dev
    res = await request(`http://127.0.0.1:${info.port}`, info.token, "POST", "/api/ui/layout", {
      workspaceProfile: "developer",
    });
    assert.equal(res.data.layout.workspaceProfile, "developer");
    const devDepth = app.orchestrator.secretary.memory.getBehaviorProfile().technicalDepth;
    assert.equal(audienceForTechnicalDepth(devDepth), "pro_dev");
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("单工程 workspaceProfile 覆写与创作者模式文件树噪音过滤", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dual-mode-proj-"));
  const projADir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dual-mode-a-"));
  const projBDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-dual-mode-b-"));
  // 在工程 A 中创建混合文稿与开发噪音文件
  fs.writeFileSync(path.join(projADir, "notes.md"), "# 创作大纲\n");
  fs.mkdirSync(path.join(projADir, "story"), { recursive: true });
  fs.writeFileSync(path.join(projADir, "story", "chapter1.md"), "第一章\n");
  fs.writeFileSync(path.join(projADir, "outline.html"), "<html></html>");
  fs.writeFileSync(path.join(projADir, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(projADir, ".env.example"), "API_URL=http://localhost\n");
  fs.writeFileSync(path.join(projADir, "package-lock.json"), "{}\n");
  fs.writeFileSync(path.join(projADir, "tsconfig.json"), "{}\n");
  fs.writeFileSync(path.join(projADir, "Makefile"), "all:\n");
  fs.writeFileSync(path.join(projADir, "bundle.js.map"), "{}\n");
  fs.writeFileSync(path.join(projBDir, "README.md"), "# Dev Repo\n");

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    const regA = await request(base, info.token, "POST", "/api/projects", {
      name: "Novel",
      rootPath: projADir,
      workspaceProfile: "creator",
    });
    const regB = await request(base, info.token, "POST", "/api/projects", {
      name: "Backend",
      rootPath: projBDir,
    });
    assert.equal(regA.status, 201);
    assert.equal(regB.status, 201);
    const idA = regA.data.project.id;
    const idB = regB.data.project.id;

    // 工程列表返回显式 workspaceProfile 与生效 effectiveWorkspaceProfile
    const listRes = await request(base, info.token, "GET", "/api/projects");
    const itemA = listRes.data.projects.find((p) => p.id === idA);
    const itemB = listRes.data.projects.find((p) => p.id === idB);
    assert.equal(itemA.workspaceProfile, "creator");
    assert.equal(itemA.effectiveWorkspaceProfile, "creator");
    assert.equal(itemB.workspaceProfile, null);
    assert.equal(itemB.effectiveWorkspaceProfile, "developer");

    // GET /api/projects/:id/profile 区分 project 覆写与 global 继承
    const profA = await request(base, info.token, "GET", `/api/projects/${idA}/profile`);
    assert.equal(profA.data.profile, "creator");
    assert.equal(profA.data.source, "project");
    assert.equal(profA.data.assistantDefaultTone, "vibe");

    const profB = await request(base, info.token, "GET", `/api/projects/${idB}/profile`);
    assert.equal(profB.data.profile, "developer");
    assert.equal(profB.data.source, "global");
    assert.equal(profB.data.assistantDefaultTone, "pro_dev");

    // 创作者模式下文件树隐藏构建/锁文件/隐藏工程配置噪音，保留文稿素材
    const creatorFiles = await request(base, info.token, "GET", `/api/projects/${idA}/files`);
    assert.equal(creatorFiles.status, 200);
    assert.equal(creatorFiles.data.workspaceProfile, "creator");
    assert.equal(creatorFiles.data.filteredForCreator, true);
    const creatorPaths = collectNames(creatorFiles.data.nodes);
    assert.ok(creatorPaths.includes("notes.md"));
    assert.ok(creatorPaths.includes("story/chapter1.md"));
    assert.ok(creatorPaths.includes("outline.html"));
    for (const hidden of [".gitignore", ".env.example", "package-lock.json", "tsconfig.json", "Makefile", "bundle.js.map"]) {
      assert.ok(!creatorPaths.includes(hidden), `创作者模式不应展示开发噪音文件: ${hidden}`);
    }

    // includeAll=1 或切换至 developer 后可看到完整开发文件
    const allFiles = await request(base, info.token, "GET", `/api/projects/${idA}/files?includeAll=1`);
    assert.equal(allFiles.data.filteredForCreator, false);
    const allPaths = collectNames(allFiles.data.nodes);
    assert.ok(allPaths.includes("package-lock.json"));
    assert.ok(allPaths.includes("tsconfig.json"));
    assert.ok(allPaths.includes("Makefile"));

    // PATCH 单工程覆写：非法值报 400，合法值立即生效，inherit 清空覆写回退全局
    const badPatch = await request(base, info.token, "PATCH", `/api/projects/${idB}/profile`, {
      workspaceProfile: "unknown",
    });
    assert.equal(badPatch.status, 400);

    const patchCreator = await request(base, info.token, "PATCH", `/api/projects/${idB}/profile`, {
      workspaceProfile: "creator",
    });
    assert.equal(patchCreator.status, 200);
    assert.equal(patchCreator.data.profile, "creator");
    assert.equal(patchCreator.data.source, "project");
    assert.equal(patchCreator.data.project.workspaceProfile, "creator");

    const patchInherit = await request(base, info.token, "PATCH", `/api/projects/${idB}/profile`, {
      workspaceProfile: "inherit",
    });
    assert.equal(patchInherit.status, 200);
    assert.equal(patchInherit.data.profile, "developer");
    assert.equal(patchInherit.data.source, "global");
    assert.equal(patchInherit.data.project.workspaceProfile, null);
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projADir, { recursive: true, force: true });
    fs.rmSync(projBDir, { recursive: true, force: true });
  }
});

test("前端双模式 DOM 文案适配与控制台引导/设置契约", () => {
  assert.equal(normalizeWorkspaceProfile("creator"), "creator");
  assert.equal(normalizeWorkspaceProfile("developer"), "developer");
  assert.equal(normalizeWorkspaceProfile("weird"), "developer");
  assert.equal(resolveEffectiveProfile("developer", { workspaceProfile: "creator" }), "creator");
  assert.equal(resolveEffectiveProfile("creator", { workspaceProfile: null }), "creator");

  const nodes = [
    { dataset: { devLabel: "模式：开发者", creatorLabel: "模式：创作者" }, textContent: "模式：开发者" },
    { dataset: { devLabel: "任务树", creatorLabel: "创作清单" }, textContent: "任务树" },
    { dataset: { devLabel: "文件树", creatorLabel: "素材与文稿" }, textContent: "文件树" },
  ];
  const mockDoc = {
    body: { dataset: {} },
    querySelectorAll: () => nodes,
  };

  assert.equal(applyWorkspaceProfileDom("creator", mockDoc), "creator");
  assert.equal(mockDoc.body.dataset.workspaceProfile, "creator");
  assert.deepEqual(nodes.map((n) => n.textContent), ["模式：创作者", "创作清单", "素材与文稿"]);

  assert.equal(applyWorkspaceProfileDom("developer", mockDoc), "developer");
  assert.equal(mockDoc.body.dataset.workspaceProfile, "developer");
  assert.deepEqual(nodes.map((n) => n.textContent), ["模式：开发者", "任务树", "文件树"]);

  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  for (const token of [
    'id="profile-onboard-modal"',
    'id="btn-onboard-developer"',
    'id="btn-onboard-creator"',
    'id="settings-workspace-profile"',
    'id="settings-project-profile"',
    'id="btn-workspace-profile"',
    'id="btn-reopen-profile-guide"',
    'body[data-workspace-profile="creator"] #btn-terminal',
    'body[data-workspace-profile="creator"] .git-tag',
    'data-creator-label="素材与文稿"',
    'data-creator-label="创作清单"',
  ]) {
    assert.ok(html.includes(token), `console.html 应包含双模式契约片段: ${token}`);
  }
});
