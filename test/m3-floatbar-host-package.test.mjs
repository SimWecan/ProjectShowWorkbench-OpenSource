import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { buildCliChatInvocation } from "../server/orchestrator/adapters/cli-chat.mjs";
import { cleanGuiReplyText, evaluateGuiReplyCompletion } from "../server/orchestrator/adapters/gui-bridge.mjs";
import {
  assertPathInsideWorkspace,
  buildWorkspacePrompt,
  detectProjectTreeIntent,
  parseProjectTreeOutput,
} from "../server/orchestrator/project-tree.mjs";
import { buildReleaseBundle } from "../scripts/package-release.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;

async function apiFetch(baseUrl, token, method, pathname, body = null) {
  const headers = { "x-ps-token": token };
  if (body !== null) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json();
  return { status: resp.status, data };
}

test("M3: /floatbar 托管鉴权、UI 布局白名单持久化与真实多分支冲突雷达 (git merge-tree)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m3-"));
  const repoDir = path.join(tmpRoot, "repo");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "shared.mjs"), "export const mode = 'init';\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "TestBot"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const health = await apiFetch(baseUrl, info.token, "GET", "/health");
    assert.equal(health.data.version, packageVersion);
    // 1. /floatbar 返回页面并种下 HttpOnly SameSite=Strict Cookie
    const fb = await fetch(`${baseUrl}/floatbar`);
    assert.equal(fb.status, 200);
    const setCookie = fb.headers.get("set-cookie") || "";
    assert.match(setCookie, /ps_token=/);
    assert.match(setCookie, /SameSite=Strict/);
    const jsResp = await fetch(`${baseUrl}/web/floatbar/main.js`);
    assert.equal(jsResp.status, 200);

    // 2. /api/ui/layout 白名单校验（忽略非法注入字段并持久化合法开关）
    const layRes = await apiFetch(baseUrl, info.token, "POST", "/api/ui/layout", {
      floatbarMode: "dot",
      panels: { files: false, evilInject: "<script>" },
      arbitraryField: "should_drop",
    });
    assert.equal(layRes.status, 200);
    assert.equal(layRes.data.layout.floatbarMode, "dot");
    assert.equal(layRes.data.layout.panels.files, false);
    assert.equal(layRes.data.layout.panels.evilInject, undefined);
    assert.equal(layRes.data.layout.arbitraryField, undefined);

    // 3. 真实多分支冲突雷达：两个并行任务在各自 worktree 修改 shared.mjs 同一行
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "RadarRepo",
      rootPath: repoDir,
    });
    const projectId = proj.data.project.id;

    await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      id: "tsk_a",
      title: "任务 A",
      status: "ready",
      contract: { allowedPaths: ["shared.mjs"] },
    });
    await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      id: "tsk_b",
      title: "任务 B",
      status: "ready",
      contract: { allowedPaths: ["shared.mjs"] },
    });

    const dA = await apiFetch(baseUrl, info.token, "POST", "/api/tasks/tsk_a/dispatch", { clientId: "Codex" });
    const dB = await apiFetch(baseUrl, info.token, "POST", "/api/tasks/tsk_b/dispatch", { clientId: "Claude" });

    fs.writeFileSync(path.join(dA.data.run.worktreePath, "shared.mjs"), "export const mode = 'from_A';\n");
    execFileSync("git", ["add", "."], { cwd: dA.data.run.worktreePath });
    execFileSync("git", ["commit", "-m", "feat: set A"], { cwd: dA.data.run.worktreePath });

    fs.writeFileSync(path.join(dB.data.run.worktreePath, "shared.mjs"), "export const mode = 'from_B';\n");
    execFileSync("git", ["add", "."], { cwd: dB.data.run.worktreePath });
    execFileSync("git", ["commit", "-m", "feat: set B"], { cwd: dB.data.run.worktreePath });

    const radar = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/radar`);
    assert.equal(radar.status, 200);
    assert.equal(radar.data.activeBranchCount, 2);
    const pairAB = radar.data.pairs.find((p) => p.taskA === "tsk_a" && p.taskB === "tsk_b");
    assert.ok(pairAB);
    assert.equal(pairAB.hasConflict, true);
    assert.ok(pairAB.conflictFiles.includes("shared.mjs"));
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("M3: 跨平台发行包构建校验（生成 SHA256SUMS + version.json 且不含 data/ 与 .token）", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "ps-rel-"));
  try {
    const res = buildReleaseBundle({ outDir: tmpOut });
    assert.equal(res.versionMeta.version, packageVersion);
    assert.equal(res.versionMeta.signed, false);
    assert.ok(res.files.length >= 20);
    assert.equal(fs.existsSync(path.join(res.stageDir, "version.json")), true);
    assert.equal(fs.existsSync(path.join(res.stageDir, "SHA256SUMS.txt")), true);

    const relPaths = res.files.map((f) => f.path);
    assert.equal(relPaths.some((p) => p.startsWith("data/") || p.includes(".token")), false);
    assert.equal(relPaths.includes("hosts/mac/ProjectShowHost.swift"), true);
    assert.equal(relPaths.includes("hosts/win/ProjectShowHost.ps1"), true);
    assert.equal(relPaths.includes("web/floatbar.html"), true);
    assert.equal(relPaths.includes("web/themes.css"), true);
    assert.equal(relPaths.includes("web/appearance.js"), true);
    assert.equal(relPaths.includes("web/appearance-controller.js"), true);
    assert.equal(relPaths.includes("web/console/appearance-settings.js"), true);
    assert.equal(relPaths.includes("web/console/appearance-preview.js"), true);
    assert.equal(relPaths.includes("web/console/secretary-memory.js"), true);
    assert.equal(relPaths.includes("server/secretary/memory.mjs"), true);
    assert.ok(relPaths.includes("server/core/version.mjs"));
    assert.ok(relPaths.includes("server/secretary/external-api-provider.mjs"));
    assert.ok(relPaths.includes("server/secretary/skill-packs.mjs"));
    assert.equal(relPaths.includes("design/appearance-preview.html"), false);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("M3: CLI 非交互对话适配器参数构造（agy / codex / dsh）严格区分 discuss 与 develop 模式", t => {
  // Keep the embedded space in an existing executable path, even on clean CI runners.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m3-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = relative => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return file;
  };
  const agyDiscuss = buildCliChatInvocation(
    { name: "Antigravity", cliCommand: cli("Gemini.app/Contents/Helpers/agy") },
    { prompt: "你好", mode: "discuss" }
  );
  assert.equal(agyDiscuss.ok, true);
  assert.equal(agyDiscuss.adapter, "agy");
  assert.ok(agyDiscuss.args.includes("-p"));
  assert.ok(agyDiscuss.args.includes("plan"));

  const codexDiscuss = buildCliChatInvocation(
    { name: "Codex", cliCommand: cli("ChatGPT.app/Contents/Resources/codex-cli/bin/codex") },
    { prompt: "检查代码", mode: "discuss", cwd: "/tmp", outputFile: "/tmp/out.txt" }
  );
  assert.equal(codexDiscuss.ok, true);
  assert.equal(codexDiscuss.adapter, "codex");
  assert.ok(codexDiscuss.args.includes("exec"));
  assert.ok(codexDiscuss.args.includes("read-only"));
  assert.ok(codexDiscuss.args.includes("-o"));

  const dshDev = buildCliChatInvocation(
    { name: "DeepSeek-Harness", cliCommand: cli("DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh") },
    { prompt: "列出目录", mode: "develop" }
  );
  assert.equal(dshDev.ok, true);
  assert.equal(dshDev.adapter, "dsh");
  assert.ok(dshDev.args.includes("headless"));
});

test("M3: GUI 回复抓取净化（剥离 DeepSeek/Kimi/Gemini 时间戳、用时、tok/s、缓存命中与免责声明，仅保留纯回复）", () => {
  const dshRaw = [
    "16:57",
    "已完成",
    "已完成，用时",
    "1",
    "秒",
    "你好！有什么可以帮你的吗？",
    "16:57",
    "116 tok/s",
    "缓存命中 95%",
  ].join("\n");
  assert.equal(cleanGuiReplyText(dshRaw, { prompt: "你好" }), "你好！有什么可以帮你的吗？");

  const kimiRaw = [
    "建议优先采用玻璃拟态多维展窗。",
    "15:42",
    "K3.1 Pro",
    "进阶",
    "内容由AI生成，请仔细甄别",
  ].join("\n");
  assert.equal(cleanGuiReplyText(kimiRaw), "建议优先采用玻璃拟态多维展窗。");

  // 简短数字回复不被误杀
  assert.equal(cleanGuiReplyText("1", { prompt: "1+0=?" }), "1");

  // 纯噪声与状态文案清洗后应返回空字符串，不再回退为原噪声
  assert.equal(cleanGuiReplyText("16:57\n已完成，用时\n1\n秒\n116 tok/s\nCopy"), "");
});

test("M3: 后台算法 evaluateGuiReplyCompletion 判定 GUI 返回内容是否为任务结束后的有效正文 + 前端无再次推送与刷新联动契约", () => {
  // 1. 纯噪声 / 进行中思考态 -> 抑制返回
  const noiseOnly = evaluateGuiReplyCompletion("16:57\n思考中...\n116 tok/s", { prompt: "确认工程进度" });
  assert.equal(noiseOnly.isTaskCompleted, false);
  assert.equal(noiseOnly.isMeaningful, false);

  const thinkingOnly = evaluateGuiReplyCompletion("正在联网搜索最新文档...", { prompt: "帮我查一下" });
  assert.equal(thinkingOnly.isTaskCompleted, false);
  assert.equal(thinkingOnly.isInProgress, true);
  assert.equal(thinkingOnly.reason, "transient_progress_only");

  // 2. 仅回显用户原指令 -> 抑制返回
  const echoOnly = evaluateGuiReplyCompletion("确认工程进度", {
    prompt: "【工作区边界约束】当前工程：ProjectShow\n用户指令：确认工程进度",
  });
  assert.equal(echoOnly.isTaskCompleted, false);
  assert.equal(echoOnly.reason, "prompt_echo_only");

  // 3. 流式未完成 / 未闭合代码围栏 / 未闭合 JSON -> 抑制返回
  const streaming = evaluateGuiReplyCompletion("这是已经生成的一部分回答。", { streamingActive: true });
  assert.equal(streaming.isTaskCompleted, false);
  assert.equal(streaming.reason, "streaming_active");

  const openFence = evaluateGuiReplyCompletion("示例代码如下：\n```js\nconst a = 1;", { delivery: "ax_replied" });
  assert.equal(openFence.isTaskCompleted, false);
  assert.equal(openFence.reason, "unclosed_code_fence");

  const openJson = evaluateGuiReplyCompletion('{"mode":"replace","tasks":[{"id":"t1"', { delivery: "ax_replied" });
  assert.equal(openJson.isTaskCompleted, false);
  assert.equal(openJson.reason, "unclosed_json_structure");

  // 4. 任务结束后的有效正文 -> 通过并返回净化后正文
  const completed = evaluateGuiReplyCompletion(
    "16:57\n已完成，用时 2 秒\n当前 M1–M4 全部 16 个节点均已完成，工作区有 6 个未提交改动。\n116 tok/s\nCopy",
    { prompt: "确认工程进度", delivery: "ax_replied", stableMs: 2400 }
  );
  assert.equal(completed.isTaskCompleted, true);
  assert.equal(completed.isMeaningful, true);
  assert.equal(completed.reason, "completed_reply");
  assert.equal(completed.cleanedText, "当前 M1–M4 全部 16 个节点均已完成，工作区有 6 个未提交改动。");
  assert.ok(completed.confidence >= 0.9);

  // 5. 有效短答复（如 "好的" / "1"）在非流式状态下应放行
  assert.equal(evaluateGuiReplyCompletion("好的", { prompt: "收到请回复好的", delivery: "ax_replied" }).isTaskCompleted, true);
  assert.equal(evaluateGuiReplyCompletion("1", { prompt: "1+0=?", delivery: "ax_replied" }).isTaskCompleted, true);

  // 6. 前端交互契约：刷新按钮同步刷新 GUI 桥接状态，且已返回内容窗口不再出现「再次无切窗推送」
  const mainJs = fs.readFileSync(path.join(REPO_ROOT, "web", "console", "main.js"), "utf8");
  assert.ok(!mainJs.includes("再次无切窗推送"), "已返回内容的 GUI 气泡不应再出现「再次无切窗推送」");
  assert.match(mainJs, /btn-handshake-all[\s\S]{0,600}refreshGuiBridgeStatus\(\)/);
  assert.match(mainJs, /if \(guiBridgeGranted\)/);
});

test("M3: 工作区目录边界约束 + 「工程树」关键字解析与 HTML 辅助回导", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tree-"));
  const projDir = path.join(tmpRoot, "demo-proj");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(path.join(projDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "src", "app.mjs"), "export const ok = true;\n");

  // 1. 工作区越界路径被严格拦截
  assert.throws(() => assertPathInsideWorkspace(projDir, "../outside.html"), /越出当前工程目录/);
  assert.throws(() => assertPathInsideWorkspace(projDir, "/etc/passwd"), /越出当前工程目录/);
  assert.equal(assertPathInsideWorkspace(projDir, "project-tree.html").relPath, "project-tree.html");

  // 2. 关键字检测（生成 / 修改）与多格式解析（HTML script / JSON / Outline）
  assert.equal(detectProjectTreeIntent("@DeepSeek-Harness，帮我生成工程树").action, "generate");
  assert.equal(detectProjectTreeIntent("@Kimi 帮我修改工程树，增加压测").action, "modify");
  const outline = parseProjectTreeOutput("1. 后端模块\n  - 路由与鉴权\n  - 数据持久化");
  assert.equal(outline.ok, true);
  assert.equal(outline.tasks.length, 3);
  assert.equal(outline.tasks[1].parentId, outline.tasks[0].id);

  // 3. 端到端：带中文逗号 "@TreeBot，帮我生成工程树" -> CLI 返回 JSON -> 自动落库工程进度树 + 生成工程内 project-tree.html -> HTML 回导
  const mockCli = path.join(tmpRoot, "agy");
  const treeReply = JSON.stringify({
    mode: "replace",
    summary: "核心架构与验收两阶段",
    tasks: [
      { id: "tsk_arch", parentId: null, title: "核心架构", status: "ready", allowedPaths: ["src/**"], goal: "完成主干" },
      { id: "tsk_verify", parentId: "tsk_arch", title: "自动化测试", status: "draft", goal: "覆盖单测" },
    ],
  });
  fs.writeFileSync(
    mockCli,
    `#!${process.execPath}\nconsole.log(${JSON.stringify("```json\n" + treeReply + "\n```")});\n`,
    { mode: 0o755 }
  );

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const pRes = await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "DemoProj", rootPath: projDir });
    const projectId = pRes.data.project.id;
    await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "TreeBot",
      kind: "cli",
      cliCommand: mockCli,
    });

    // 越界 # 引用应被拒绝 (403)
    const escRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId,
      message: "@TreeBot 读取 #../../etc/passwd",
    });
    assert.equal(escRes.status, 403);

    // 中文逗号触发「工程树」自动生成任务树 + 工程内 project-tree.html
    const genRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId,
      message: "@TreeBot，帮我生成工程树",
    });
    assert.equal(genRes.status, 200);
    assert.equal(genRes.data.projectTree.applied, true);
    assert.equal(genRes.data.projectTree.taskCount, 2);

    const htmlFile = path.join(projDir, "project-tree.html");
    assert.equal(fs.existsSync(htmlFile), true);
    const htmlContent = fs.readFileSync(htmlFile, "utf8");
    assert.match(htmlContent, /id="projectshow-tree"/);
    assert.doesNotMatch(htmlContent, /[ \t]+$/gm);
    assert.match(htmlContent, /核心架构/);

    // 预览端点与 HTML 回导端点（并拒绝越界 HTML 路径）
    const badImport = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "../outside.html",
    });
    assert.equal(badImport.status, 403);

    const reImport = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "project-tree.html",
    });
    assert.equal(reImport.status, 200);
    assert.equal(reImport.data.taskCount, 2);

    // 4. 文件树点击预览接口：合法文件返回正文与行数，越界路径返回 403
    const fileOk = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/file?path=src/app.mjs`);
    assert.equal(fileOk.status, 200);
    assert.equal(fileOk.data.file.kind, "text");
    assert.match(fileOk.data.file.content, /export const ok = true/);

    const fileEsc = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/file?path=../../etc/passwd`);
    assert.equal(fileEsc.status, 403);
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("M3: /api/command/send 真实执行 L3 CLI 成员并返回回复 + L1 GUI 诚实交接 + /api/messages 持久记录", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-m3-chat-"));
  const dataDir = path.join(tmpRoot, "data");
  const launchTarget = path.join(tmpRoot, "Gemini.app");
  fs.mkdirSync(launchTarget);
  const mockBin = path.join(tmpRoot, "agy");
  fs.writeFileSync(
    mockBin,
    `#!${process.execPath}\nconst idx = process.argv.indexOf("-p");\nconsole.log("REAL_CLI_REPLY:" + (idx >= 0 ? process.argv[idx + 1] : ""));\n`,
    { mode: 0o755 }
  );

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    // 注册一个真实可执行 L3 CLI（模拟 agy）与一个 L1 GUI（Gemini）
    await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "Antigravity-Test",
      kind: "cli",
      role: "planner",
      cliCommand: mockBin,
    });
    await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "Gemini-GUI",
      kind: "gui",
      launchTarget,
    });

    // 1. 发送给 L3 CLI -> 获得真实子进程 stdout 回复
    const cliRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      message: "@Antigravity-Test 验证真实回传",
      mode: "discuss",
    });
    assert.equal(cliRes.status, 200);
    assert.equal(cliRes.data.ok, true);
    assert.equal(cliRes.data.chat.adapter, "agy");
    assert.match(cliRes.data.chat.reply, /REAL_CLI_REPLY:[\s\S]*验证真实回传/);

    // 2. 不加 @ 时自动路由给默认规划 CLI（Antigravity-Test）同样真实回复
    const defRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      message: "默认规划消息测试",
      mode: "discuss",
    });
    assert.equal(defRes.status, 200);
    assert.equal(defRes.data.ok, true);
    assert.match(defRes.data.chat.reply, /默认规划消息测试/);

    // 3. 发送给 L1 GUI -> 无切窗静默推送并捕获回复（dryRun 验证）
    const guiRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      message: "@Gemini-GUI 帮我看看架构",
      mode: "discuss",
      guiAutoSend: true,
    });
    assert.equal(guiRes.status, 200);
    assert.equal(guiRes.data.chat.channel, "gui_bridge");
    assert.equal(guiRes.data.chat.delivery, "ax_replied");
    assert.equal(guiRes.data.chat.silent, true);
    assert.match(guiRes.data.chat.readyPrompt, /帮我看看架构/);

    // 3b. 直接调用 /api/members/:id/gui-push (仅填入模式) + /api/members/:id/gui-read + /api/gui/status
    const membersRes = await apiFetch(baseUrl, info.token, "GET", "/api/members");
    const guiMember = membersRes.data.members.find((m) => m.name === "Gemini-GUI");
    const pushPaste = await apiFetch(baseUrl, info.token, "POST", `/api/members/${guiMember.id}/gui-push`, {
      prompt: "测试无切窗仅填入 GUI 输入框",
      autoSend: false,
    });
    assert.equal(pushPaste.status, 200);
    assert.equal(pushPaste.data.delivery, "ax_pasted_only");

    const readGui = await apiFetch(baseUrl, info.token, "POST", `/api/members/${guiMember.id}/gui-read`, {});
    assert.equal(readGui.status, 200);
    assert.equal(readGui.data.ok, true);
    assert.equal(readGui.data.message.delivery, "ax_read");

    const guiStatus = await apiFetch(baseUrl, info.token, "GET", "/api/gui/status");
    assert.equal(guiStatus.status, 200);
    assert.equal(typeof guiStatus.data.permission.granted, "boolean");

    const imported = await apiFetch(baseUrl, info.token, "POST", "/api/messages/import-clipboard", {
      memberId: guiMember.id,
      text: "这是从 Gemini GUI 回传的回复内容",
    });
    assert.equal(imported.status, 201);
    assert.equal(imported.data.message.channel, "gui_reply_import");

    // 4. /api/messages 返回完整对话流
    const hist = await apiFetch(baseUrl, info.token, "GET", "/api/messages");
    assert.equal(hist.status, 200);
    assert.ok(hist.data.messages.length >= 8);
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("本机 HTML 文件浏览导入 + 审批权限双模式（需要审批 / 直接信任）与工程树 ✅ 自动完成同步", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-approval-test-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const repoDir = path.join(tmpRoot, "demo-proj");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // 在当前用户 $HOME 内放一个工程外部的临时 HTML 文件用于测试“打开本机文件浏览并导入 HTML”
  // 注意：合并验证候选工作区位于系统临时目录（不在 $HOME 内），此时必须回落到 os.homedir()
  const homeRoot = fs.realpathSync(os.homedir());
  const repoReal = fs.realpathSync(REPO_ROOT);
  const pickBase = repoReal === homeRoot || repoReal.startsWith(homeRoot + path.sep) ? repoReal : homeRoot;
  const homePickDir = fs.mkdtempSync(path.join(pickBase, ".ps-html-import-test-"));
  // 在任何写入和 listen 之前注册，启动失败或 stop 抛错也能清理。
  t.after(() => fs.rmSync(homePickDir, { recursive: true, force: true }));
  const externalHtml = path.join(homePickDir, "plan-roadmap.html");
  const externalTxt = path.join(homePickDir, "not-html.txt");
  fs.writeFileSync(
    externalHtml,
    `<!DOCTYPE html><html><body>
      <ul>
        <li data-task-id="phase_1" data-status="ready">阶段一：核心链路</li>
        <li data-task-id="task_1a" data-parent-id="phase_1" data-status="ready">实现审批中心双模式</li>
        <li data-task-id="task_1b" data-parent-id="phase_1" data-status="ready">联调工程树完成标记</li>
      </ul>
    </body></html>`,
    "utf8"
  );
  fs.writeFileSync(externalTxt, "plain text", "utf8");

  // 启动一个本地真实 mock OpenAI API 用于验证 AI 完成任务 -> 审批 -> 工程树 ✅ 完整闭环
  const mockApi = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "已完成当前节点代码实现与自测验证。" } }],
          usage: { total_tokens: 42 },
        })
      );
    });
  });
  await new Promise((resolve) => mockApi.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mockApi.close(resolve)));
  const mockApiPort = mockApi.address().port;

  const app = createApp({ dataDir, port: 0, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    // 1. 登记工程 & 校验 HTML 文件浏览接口 /api/fs/files
    const projRes = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "ApprovalDemo",
      rootPath: repoDir,
    });
    assert.equal(projRes.status, 201);
    const projectId = projRes.data.project.id;

    const fsList = await apiFetch(
      baseUrl,
      info.token,
      "GET",
      `/api/fs/files?path=${encodeURIComponent(homePickDir)}`
    );
    assert.equal(fsList.status, 200);
    assert.ok(fsList.data.files.some((f) => f.name === "plan-roadmap.html"));
    assert.ok(!fsList.data.files.some((f) => f.name === "not-html.txt"));

    // 2. 选择非 HTML 文件或越出 $HOME 必须被拒绝 (403)
    const badExt = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: externalTxt,
      allowHomeAbsolute: true,
    });
    assert.equal(badExt.status, 403);

    const outsideHome = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "/etc/hosts",
      allowHomeAbsolute: true,
    });
    assert.equal(outsideHome.status, 403);

    // 2.5 先预览 HTML 任务树：解析出 3 个节点且绝不提前污染当前工程任务列表
    const prev = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/preview-html`, {
      htmlPath: externalHtml,
      allowHomeAbsolute: true,
    });
    assert.equal(prev.status, 200);
    assert.equal(prev.data.ok, true);
    assert.equal(prev.data.taskCount, 3);
    assert.equal(prev.data.fileName, "plan-roadmap.html");
    const tasksBeforeImport = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    assert.equal(tasksBeforeImport.data.tasks.length, 0);

    // 3. 确认导入合法 $HOME 内的 HTML 文件，成功解析 3 个节点并回写工程目录 project-tree.html
    const imp = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: externalHtml,
      allowHomeAbsolute: true,
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.data.taskCount, 3);
    assert.ok(fs.existsSync(path.join(repoDir, "project-tree.html")));

    // 4. 注册 L4 API 成员（指向本地 mockApi）
    const memRes = await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "TestBot",
      kind: "api",
      baseUrl: `http://127.0.0.1:${mockApiPort}/v1`,
      model: "test-model",
      apiKey: "sk-test-local-1234",
    });
    assert.equal(memRes.status, 201);

    // 5. 默认“需要审批 (require_approval)”模式：AI 完成后进入 pending_review 并生成审批单，未提前变 done
    const pol0 = await apiFetch(baseUrl, info.token, "GET", "/api/approval-policy");
    assert.equal(pol0.data.approvalPolicy, "require_approval");

    const run1 = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId,
      selectedTaskId: "task_1a",
      message: "@TestBot 完成任务 task_1a",
      mode: "develop",
    });
    assert.equal(run1.status, 200);
    assert.equal(run1.data.taskDelivery.policy, "require_approval");
    assert.equal(run1.data.taskDelivery.completed, false);
    assert.ok(run1.data.taskDelivery.requestId);

    const tasksBeforeApprove = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    assert.equal(tasksBeforeApprove.data.tasks.find((t) => t.id === "task_1a").status, "pending_review");

    // 6. 用户点击审批通过 -> task_1a 立即变为 done，且 project-tree.html 同步渲染 ✅
    const approved = await apiFetch(
      baseUrl,
      info.token,
      "POST",
      `/api/interactions/${run1.data.taskDelivery.requestId}/resolve`,
      { action: "approve" }
    );
    assert.equal(approved.status, 200);
    assert.equal(approved.data.taskCompletion.ok, true);
    assert.equal(approved.data.taskCompletion.task.status, "done");
    const htmlAfter1 = fs.readFileSync(path.join(repoDir, "project-tree.html"), "utf8");
    assert.ok(htmlAfter1.includes("task-check done") && htmlAfter1.includes("已完成"));

    // 7. 切换为“直接信任 (direct_trust)”模式
    const pol1 = await apiFetch(baseUrl, info.token, "POST", "/api/approval-policy", {
      approvalPolicy: "direct_trust",
    });
    assert.equal(pol1.status, 200);
    assert.equal(pol1.data.approvalPolicy, "direct_trust");

    // 7a. Hook/MCP 阻塞权限请求在直接信任模式下秒级自动放行，不阻塞等待
    const autoWait = await apiFetch(baseUrl, info.token, "POST", "/api/interactions/wait", {
      kind: "permission",
      clientId: "TestBot",
      title: "执行测试命令",
      command: "npm test",
      timeoutMs: 3000,
    });
    assert.equal(autoWait.status, 200);
    assert.equal(autoWait.data.ok, true);
    assert.equal(autoWait.data.autoApproved, true);
    assert.equal(autoWait.data.decision.decidedBy, "direct_trust");

    // 7b. 即使直接信任，成果与父节点也各自需要人工终审。
    const run2 = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId,
      selectedTaskId: "task_1b",
      message: "@TestBot 完成任务 task_1b",
      mode: "develop",
    });
    assert.equal(run2.status, 200);
    assert.equal(run2.data.taskDelivery.policy, "require_approval");
    assert.equal(run2.data.taskDelivery.completed, false);
    const second = await apiFetch(baseUrl, info.token, "POST",
      `/api/interactions/${run2.data.taskDelivery.requestId}/resolve`, { action: "approve" });
    assert.equal(second.data.taskCompletion.task.status, "done");
    assert.deepEqual(second.data.taskCompletion.autoCompletedParents, []);

    const tasksFinal = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    assert.equal(tasksFinal.data.tasks.find((t) => t.id === "task_1b").status, "done");
    assert.notEqual(tasksFinal.data.tasks.find((t) => t.id === "phase_1").status, "done");
    assert.equal(tasksFinal.data.progress.doneLeaves, 2);
    assert.equal(tasksFinal.data.progress.validLeaves, 2);

    // 8. 校验左侧快捷操作栏最小化修复（移除内联 display:grid，使用 .foot-grid 与 !important）
    const consoleHtml = fs.readFileSync(path.join(REPO_ROOT, "web", "console.html"), "utf8");
    assert.ok(consoleHtml.includes(".sidebar-foot.minimized .foot-body { display: none !important; }"));
    assert.ok(consoleHtml.includes('<div class="foot-body foot-grid">'));
  } finally {
    await app.stop();
  }
});

test("任务树互联闭环：HTML 导入记住地址、嵌套列表解析、AI 提示词声明 HTML 协议与修改后刷新任务树", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tree-sync-"));
  const repoDir = path.join(tmpRoot, "demo-proj");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // 1. 关键字意图识别覆盖「任务树」「重新生成」「@任务树」
  assert.equal(detectProjectTreeIntent("根据目前工程进度重新生成projectshow任务树")?.action, "generate");
  assert.equal(detectProjectTreeIntent("@Kimi 修改任务树，新增回归测试")?.action, "modify");
  assert.equal(detectProjectTreeIntent("@任务树 更新完成状态")?.action, "modify");

  // 2. 嵌套 HTML <ul><li> 解析不截断父子层级
  const nestedHtml = `<!DOCTYPE html><html><body>
    <ul>
      <li data-task-id="m1" data-status="done">M1 阶段
        <ul>
          <li data-task-id="m1_a" data-status="done">子任务 A</li>
          <li data-task-id="m1_b" data-status="ready">子任务 B</li>
        </ul>
      </li>
    </ul>
  </body></html>`;
  const parsedNested = parseProjectTreeOutput(nestedHtml);
  assert.equal(parsedNested.ok, true);
  assert.equal(parsedNested.tasks.length, 3);
  assert.equal(parsedNested.tasks.find((t) => t.id === "m1_a")?.parentId, "m1");
  assert.equal(parsedNested.tasks.find((t) => t.id === "m1_b")?.parentId, "m1");

  // 3. 完整编排内核闭环（无需监听端口，兼容沙盒）
  const refreshedEvents = [];
  const orch = createOrchestrator({
    dataDir,
    dryRunLaunch: true,
    onEvent: (name, payload) => {
      if (name === "project.tree_refreshed") refreshedEvents.push(payload);
    },
  });
  try {
    const project = orch.registerProject({ name: "SyncDemo", rootPath: repoDir });
    const customRel = "docs/custom-tree.html";
    const customAbs = path.join(repoDir, customRel);
    fs.mkdirSync(path.dirname(customAbs), { recursive: true });
    fs.writeFileSync(customAbs, nestedHtml, "utf8");
    const customRealAbs = fs.realpathSync(customAbs);

    // 3a. 导入 HTML 后记住任务树 HTML 地址
    const imported = orch.importProjectTreeFromHtml(project.id, { htmlPath: customRel });
    assert.equal(imported.ok, true);
    assert.equal(imported.taskCount, 3);
    assert.equal(imported.htmlRelPath, customRel);

    const listed = orch.listProjectTasks(project.id);
    assert.equal(listed.treeHtml.relPath, customRel);
    assert.equal(listed.treeHtml.path, customRealAbs);
    assert.equal(listed.treeHtml.exists, true);

    // 3b. 软件端分配任务给 AI 端时，Prompt 明确说明 HTML 导入协议与已记住的任务树 HTML 地址
    const freshProject = orch.getProject(project.id);
    const normalPrompt = buildWorkspacePrompt({
      project: freshProject,
      mode: "develop",
      prompt: "请继续推进子任务 B",
    });
    assert.match(normalPrompt.fullPrompt, /任务树互联协议（HTML 导入格式）/);
    assert.ok(normalPrompt.fullPrompt.includes(customRealAbs));
    assert.ok(normalPrompt.fullPrompt.includes(customRel));

    const modifyPrompt = buildWorkspacePrompt({
      project: freshProject,
      mode: "develop",
      prompt: "帮我修改任务树，新增联调节点",
      treeIntent: { action: "modify", mode: "merge" },
    });
    assert.match(modifyPrompt.fullPrompt, /客户端已导入并记住当前任务树 HTML 地址/);
    assert.match(modifyPrompt.fullPrompt, /关键字触发：任务树（修改\/更新现有任务树）/);
    assert.ok(modifyPrompt.fullPrompt.includes(customRealAbs));

    // 3c. 模拟 AI 端直接修改已记住的 HTML 文件，客户端点击「刷新任务树」立即重载并推送 SSE 事件

    const updatedHtml = `<!DOCTYPE html><html><body>
      <script id="projectshow-tree" type="application/json">${JSON.stringify({
        tasks: [
          { id: "m1", parentId: null, title: "M1 阶段", status: "done" },
          { id: "m1_a", parentId: "m1", title: "子任务 A", status: "done" },
          { id: "m1_b", parentId: "m1", title: "子任务 B", status: "done" },
          { id: "m1_c", parentId: "m1", title: "AI 新增联调节点", status: "ready" },
        ],
      })}</script>
    </body></html>`;
    fs.writeFileSync(customAbs, updatedHtml, "utf8");
    const futureTime = new Date(Date.now() + 2500);
    fs.utimesSync(customAbs, futureTime, futureTime);

    const refreshed = orch.refreshProjectTreeFromBoundHtml(project.id, { force: true, trigger: "manual_test" });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.refreshed, true);
    assert.equal(refreshed.taskCount, 4);
    assert.equal(refreshed.htmlRelPath, customRel);
    assert.ok(refreshed.tasks.some((t) => t.id === "m1_c" && t.title === "AI 新增联调节点"));
    assert.equal(refreshedEvents.length, 1);
    assert.equal(refreshedEvents[0].taskCount, 4);

    // 3d. 校验前端契约：移除左下刷新任务树按钮、全局刷新绑定到顶栏刷新按钮、齿轮设置按钮与设置窗口（客户端/快捷键/审批权限）
    const consoleHtml = fs.readFileSync(path.join(REPO_ROOT, "web", "console.html"), "utf8");
    const mainJs = fs.readFileSync(path.join(REPO_ROOT, "web", "console", "main.js"), "utf8");
    assert.ok(consoleHtml.includes('id="tree-html-binding"'));
    assert.ok(!consoleHtml.includes('id="btn-refresh-tree-html"'), "应移除左下角独立「刷新任务树」按钮");
    assert.ok(!consoleHtml.includes('id="btn-add-member"'), "顶栏「＋ 客户端」应改为齿轮设置按钮");
    assert.ok(consoleHtml.includes('id="btn-open-settings"'));
    assert.ok(consoleHtml.includes('id="settings-modal"'));
    assert.ok(consoleHtml.includes('id="settings-clients-list"'));
    assert.ok(consoleHtml.includes('id="settings-shortcuts-list"'));
    // 审批权限切换条已挪至设置窗口内，不再位于右侧审批中心面板内
    const inboxIdx = consoleHtml.indexOf('id="pane-right-inbox"');
    const settingsIdx = consoleHtml.indexOf('id="settings-modal"');
    const policyIdx = consoleHtml.indexOf('id="approval-policy-bar"');
    assert.ok(inboxIdx > 0 && settingsIdx > inboxIdx && policyIdx > settingsIdx, "审批权限设置应位于设置窗口内");
    assert.ok(mainJs.includes("project.tree_refreshed"));
    assert.ok(mainJs.includes("/tree/refresh"));
    assert.ok(mainJs.includes("DEFAULT_SHORTCUTS"));
    assert.match(mainJs, /runGlobalRefresh[\s\S]{0,600}refreshBoundTaskTree/);
  } finally {
    orch.dispose();
  }

  // 4. 历史工程（snapshot 中无 treeHtmlPath）只要磁盘已有更新的 project-tree.html，重启后自动绑定并同步最新任务树
  const legacyDir = path.join(tmpRoot, "legacy-proj");
  const legacyDataDir = path.join(tmpRoot, "legacy-data");
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(legacyDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(legacyDataDir, "snapshot.json"),
    JSON.stringify({
      version: 1,
      savedAt: "2026-12-01T00:00:00.000Z",
      projects: [{ id: "prj_legacy", name: "LegacyProj", rootPath: fs.realpathSync(legacyDir), defaultBranch: "main" }],
      tasks: [{ id: "old_1", projectId: "prj_legacy", parentId: null, title: "旧任务", status: "done", dependsOn: [], contract: { goal: "" }, runs: [] }],
      members: [],
      dedupedEventKeys: [],
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(legacyDir, "project-tree.html"),
    `<!DOCTYPE html><html><body><script id="projectshow-tree" type="application/json">${JSON.stringify({
      tasks: [
        { id: "new_1", parentId: null, title: "新阶段", status: "done" },
        { id: "new_2", parentId: "new_1", title: "新子任务", status: "ready" },
      ],
    })}</script></body></html>`,
    "utf8"
  );
  const legacyOrch = createOrchestrator({ dataDir: legacyDataDir, dryRunLaunch: true });
  try {
    const listedLegacy = legacyOrch.listProjectTasks("prj_legacy");
    assert.equal(listedLegacy.tasks.length, 2);
    assert.ok(listedLegacy.tasks.some((t) => t.id === "new_2" && t.title === "新子任务"));
    assert.equal(listedLegacy.treeHtml.relPath, "project-tree.html");
    assert.equal(listedLegacy.treeHtml.exists, true);
  } finally {
    legacyOrch.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("任务树自动发现与绑定联动：非默认文件名自动发现、预览已绑定 HTML、无文件 allowUnbound 友好返回与前端按钮联动", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-tree-discover-"));
  const projWithCustomTree = path.join(tmpRoot, "proj-custom");
  const projNoTree = path.join(tmpRoot, "proj-empty");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(projWithCustomTree, { recursive: true });
  fs.mkdirSync(projNoTree, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // 写入较旧的默认 project-tree.html 与较新的 projectshow-progress-tree.html
  const oldTreeFile = path.join(projWithCustomTree, "project-tree.html");
  const newerTreeFile = path.join(projWithCustomTree, "projectshow-progress-tree.html");
  fs.writeFileSync(
    oldTreeFile,
    `<!DOCTYPE html><html><body><script id="projectshow-tree" type="application/json">${JSON.stringify({
      tasks: [{ id: "old_node", parentId: null, title: "旧节点", status: "done" }],
    })}</script></body></html>`,
    "utf8"
  );
  const olderTime = new Date(Date.now() - 10_000);
  fs.utimesSync(oldTreeFile, olderTime, olderTime);

  fs.writeFileSync(
    newerTreeFile,
    `<!DOCTYPE html><html><body><script id="projectshow-tree" type="application/json">${JSON.stringify({
      tasks: [
        { id: "m5_root", parentId: null, title: "M5 Token 账本", status: "ready" },
        { id: "m5_child", parentId: "m5_root", title: "工作区多维统计", status: "draft" },
      ],
    })}</script></body></html>`,
    "utf8"
  );
  const newerTime = new Date(Date.now() + 2_000);
  fs.utimesSync(newerTreeFile, newerTime, newerTime);

  const orch = createOrchestrator({ dataDir, dryRunLaunch: true });
  try {
    // 1. 未显式绑定时，刷新应自动发现更新的 projectshow-progress-tree.html 并绑定持久化
    const p1 = orch.registerProject({ name: "CustomTreeProj", rootPath: projWithCustomTree });
    const ref1 = orch.refreshProjectTreeFromBoundHtml(p1.id, { force: true, allowUnbound: true, trigger: "global_refresh" });
    assert.equal(ref1.ok, true);
    assert.equal(ref1.refreshed, true);
    assert.equal(ref1.unbound, false);
    assert.equal(ref1.htmlRelPath, "projectshow-progress-tree.html");
    assert.equal(ref1.taskCount, 2);
    assert.ok(ref1.tasks.some((t) => t.id === "m5_child"));

    const listed1 = orch.listProjectTasks(p1.id);
    assert.equal(listed1.treeHtml.bound, true);
    assert.equal(listed1.treeHtml.relPath, "projectshow-progress-tree.html");

    // 2. 预览 HTML 不传 htmlPath 时，默认预览已绑定的任务树 HTML
    const prev1 = orch.previewProjectTreeFromHtml(p1.id, {});
    assert.equal(prev1.ok, true);
    assert.equal(prev1.fileName, "projectshow-progress-tree.html");
    assert.equal(prev1.taskCount, 2);

    // 3. 工程内没有任何任务树 HTML 时：allowUnbound: true 返回友好未绑定态；默认 allowUnbound: false 仍报 404
    const p2 = orch.registerProject({ name: "EmptyTreeProj", rootPath: projNoTree });
    const refEmptyAllowed = orch.refreshProjectTreeFromBoundHtml(p2.id, { force: true, allowUnbound: true });
    assert.equal(refEmptyAllowed.ok, true);
    assert.equal(refEmptyAllowed.refreshed, false);
    assert.equal(refEmptyAllowed.unbound, true);
    assert.equal(refEmptyAllowed.treeHtml.bound, false);

    assert.throws(
      () => orch.refreshProjectTreeFromBoundHtml(p2.id, { force: true }),
      (err) => err?.statusCode === 404
    );

    // 4. 前端契约：刷新、绑定状态栏、导入 HTML、预览 HTML 四者联动
    const mainJs = fs.readFileSync(path.join(REPO_ROOT, "web", "console", "main.js"), "utf8");
    assert.ok(mainJs.includes("previewBoundOrPickedHtml"));
    assert.ok(mainJs.includes("allowUnbound: true"));
    assert.ok(mainJs.includes("treeRes?.unbound"));
    assert.match(mainJs, /tree-html-path-label[\s\S]{0,400}openSystemHtmlPicker\("import"\)/);
  } finally {
    orch.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
