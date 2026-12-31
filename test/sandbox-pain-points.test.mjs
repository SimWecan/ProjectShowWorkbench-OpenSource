import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=SandboxRegTest", "-c", "user.email=reg@example.invalid", ...args],
    { cwd, encoding: "utf8" }
  ).trim();
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-pp-fix-"));
  const repo = path.join(dir, "repo");
  const creatorDir = path.join(dir, "creator");
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.mkdirSync(creatorDir, { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "math.mjs"), "export const sum = (a, b) => a - b;\n", "utf8");
  fs.writeFileSync(
    path.join(repo, "test", "math.test.mjs"),
    'import assert from "node:assert/strict";\nimport { sum } from "../src/math.mjs";\nassert.equal(sum(2, 3), 5);\n',
    "utf8"
  );
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\n", "utf8");
  fs.writeFileSync(path.join(creatorDir, "draft.md"), "# 第一章\n旧文稿段落。\n", "utf8");
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "ProjectShow Test");
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, repo, creatorDir, dataDir, baseCommit: git(repo, "rev-parse", "HEAD") };
}

async function req(base, token, method, route, body, extraHeaders = {}) {
  const resp = await fetch(`${base}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await resp.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: resp.status, ok: resp.ok, data };
}

test("PP-01 外部 AI 自描述端点 (/api/ai-tools/*)、分级鉴权、幂等键与 runtime.json 运行时公告", async (t) => {
  const { repo, dataDir } = makeFixture(t);
  const app = createApp({ dataDir, port: 0, host: "127.0.0.1", dryRunLaunch: true });
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;
  const runtimeFile = path.join(dataDir, "runtime.json");

  try {
    // 1. runtime.json 原子落盘且 /health + /api/runtime/endpoint 一致
    assert.equal(fs.existsSync(runtimeFile), true);
    const rtDisk = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
    assert.equal(rtDisk.activePort, info.port);
    assert.equal(rtDisk.pid, process.pid);

    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.activePort, info.port);

    const endpoint = await req(base, info.token, "GET", "/api/runtime/endpoint");
    assert.equal(endpoint.status, 200);
    assert.equal(endpoint.data.activePort, info.port);
    assert.equal(endpoint.data.url, `http://127.0.0.1:${info.port}`);

    // 2. manifest & guide
    const manifest = await req(base, info.token, "GET", "/api/ai-tools/manifest");
    assert.equal(manifest.status, 200);
    assert.equal(manifest.data.count, manifest.data.tools.length);
    assert.equal(manifest.data.tools.filter(t => !t.name.includes(".")).length, 8);
    assert.ok(manifest.data.tools.some(t => t.name === "projects.register"));
    assert.ok(manifest.data.tools.some((x) => x.name === "register_project"));

    const guideMd = await req(base, info.token, "GET", "/api/ai-tools/guide?format=markdown");
    assert.equal(guideMd.status, 200);
    assert.match(String(guideMd.data), /ProjectShow 外部 AI 自配置指南/);

    // 3. scope 拦截：read 作用域不可调用 write 工具
    const scopeBlocked = await req(
      base,
      info.token,
      "POST",
      "/api/ai-tools/call",
      { tool: "register_project", args: { name: "Blocked", rootPath: repo } },
      { "x-ps-ai-scope": "read" }
    );
    assert.equal(scopeBlocked.status, 403);
    assert.equal(scopeBlocked.data.code, "AI_SCOPE_INSUFFICIENT");

    // 4. dryRun + idempotency + register_project
    const dry = await req(base, info.token, "POST", "/api/ai-tools/call", {
      tool: "register_project",
      args: { name: "Demo", rootPath: repo },
      dryRun: true,
    });
    assert.equal(dry.status, 200);
    assert.equal(dry.data.dryRun, true);

    const call1 = await req(
      base,
      info.token,
      "POST",
      "/api/ai-tools/call",
      { tool: "register_project", args: { name: "Demo", rootPath: repo } },
      { "x-idempotency-key": "reg-001" }
    );
    assert.equal(call1.status, 200);
    assert.equal(call1.data.result.project.name, "Demo");

    const call2 = await req(
      base,
      info.token,
      "POST",
      "/api/ai-tools/call",
      { tool: "register_project", args: { name: "Demo", rootPath: repo } },
      { "x-idempotency-key": "reg-001" }
    );
    assert.equal(call2.status, 200);
    assert.equal(call2.data.idempotentReplay, true);

    // 5. sensitive 确认门禁：切换 direct_trust 未确认 403，带 confirm: true 放行
    const noConfirm = await req(base, info.token, "POST", "/api/ai-tools/call", {
      tool: "set_approval_policy",
      args: { approvalPolicy: "direct_trust" },
    });
    assert.equal(noConfirm.status, 403);
    assert.equal(noConfirm.data.code, "CONFIRMATION_REQUIRED");

    const withConfirm = await req(base, info.token, "POST", "/api/ai-tools/call", {
      tool: "set_approval_policy",
      args: { approvalPolicy: "direct_trust" },
      confirm: true,
    });
    assert.equal(withConfirm.status, 200);
    assert.equal(withConfirm.data.result.approvalPolicy, "direct_trust");
  } finally {
    await app.stop();
  }
  assert.equal(fs.existsSync(runtimeFile), false, "stop() 应自动清理本进程写入的 runtime.json");
});

test("PP-02 疯狂模式原生 CLI Worker 执行、MCP 不支持即时止损与 GET /api/crazy/sessions/:id/diff", async (t) => {
  const { repo, dataDir, baseCommit } = makeFixture(t);
  const app = createApp({ dataDir, port: 0, host: "127.0.0.1", dryRunLaunch: true });
  const info = await app.start();
  t.after(() => app.stop().catch(() => {}));
  const base = `http://127.0.0.1:${info.port}`;

  const pid = (await req(base, info.token, "POST", "/api/projects", { name: "CrazyCliRepo", rootPath: repo })).data.project.id;
  // 配置一个用本机 node 模拟的自定义 CLI Worker（在绑定的隔离 Worktree cwd 中修复 src/math.mjs）
  const cliMem = (await req(base, info.token, "POST", "/api/members", {
    name: "LocalNodeCli",
    kind: "cli",
    cliCommand: process.execPath,
    cliChatArgs: [
      "-e",
      "const fs = require('node:fs'); fs.writeFileSync('src/math.mjs', 'export const sum = (a, b) => a + b;\\n'); console.log('CLI fixed sum');",
    ],
  })).data.member;
  const mcpMem = (await req(base, info.token, "POST", "/api/members", {
    name: "McpOnly",
    kind: "mcp",
    mcpTransport: "stdio",
  })).data.member;

  // 1. CLI Worker 真实跑通默认执行器（无需注入 custom roleExecutor）并产出沙箱分支 Diff
  const cliRun = await req(base, info.token, "POST", `/api/projects/${pid}/crazy/sessions`, {
    goal: "修复 src/math.mjs 加法",
    roles: { chair: cliMem.id, worker: cliMem.id, critic: cliMem.id, chronicler: cliMem.id },
    allowedPaths: ["src/math.mjs"],
    verifyCommands: [`${process.execPath} test/math.test.mjs`],
    guardrails: { maxRounds: 2, maxTokens: 20_000 },
    awaitCompletion: true,
  });
  assert.equal(cliRun.status, 200);
  const session = cliRun.data.session;
  assert.equal(session.status, "completed");
  assert.equal(session.mergedCommits.length, 1);
  assert.equal(git(repo, "rev-parse", "main"), baseCommit, "main 保持基线不变");

  const diffRes = await req(base, info.token, "GET", `/api/crazy/sessions/${session.id}/diff?path=src/math.mjs`);
  assert.equal(diffRes.status, 200);
  assert.deepEqual(diffRes.data.changedFiles, ["src/math.mjs"]);
  assert.ok(diffRes.data.fileStats.length === 1);
  assert.match(diffRes.data.fileDiff.diff, /a \+ b/);

  // 2. MCP 通道在默认执行器下应首轮立即以 CRAZY_CHANNEL_UNSUPPORTED 止损，不白烧所有轮次
  const mcpRun = await req(base, info.token, "POST", `/api/projects/${pid}/crazy/sessions`, {
    goal: "测试 MCP 即时止损",
    roles: { chair: cliMem.id, worker: mcpMem.id, critic: cliMem.id, chronicler: cliMem.id },
    guardrails: { maxRounds: 5, maxTokens: 20_000 },
    awaitCompletion: true,
  });
  assert.equal(mcpRun.status, 200);
  assert.equal(mcpRun.data.session.status, "halted");
  assert.equal(mcpRun.data.session.haltCode, "CRAZY_CHANNEL_UNSUPPORTED");
  assert.equal(mcpRun.data.session.currentRound, 1);
});

test("PP-03 / PP-04 / PP-06 创作者沙箱审核 Diff、未提交冲突雷达预警、批注/灵感字段别名兼容", async (t) => {
  const { repo, creatorDir, dataDir } = makeFixture(t);
  const app = createApp({ dataDir, port: 0, host: "127.0.0.1", dryRunLaunch: true });
  const info = await app.start();
  t.after(() => app.stop().catch(() => {}));
  const base = `http://127.0.0.1:${info.port}`;

  const devPid = (await req(base, info.token, "POST", "/api/projects", { name: "DevRadar", rootPath: repo })).data.project.id;
  const creatorPid = (await req(base, info.token, "POST", "/api/projects", {
    name: "CreatorReview",
    rootPath: creatorDir,
    workspaceProfile: "creator",
  })).data.project.id;
  const cliMem = (await req(base, info.token, "POST", "/api/members", { name: "Cli", kind: "cli", cliCommand: "codex" })).data.member;

  // PP-03: 创作者非 Git 沙箱改动在 /review 与 /diff 均准确可见
  const ct = (await req(base, info.token, "POST", `/api/projects/${creatorPid}/tasks`, {
    title: "润色第一章",
    status: "ready",
    contract: { goal: "润色 draft.md", allowedPaths: ["draft.md"] },
  })).data.task;
  const cd = await req(base, info.token, "POST", `/api/tasks/${ct.id}/dispatch`, { clientId: cliMem.id });
  const sandboxPath = cd.data.task.runs[0].worktreePath;
  fs.writeFileSync(path.join(sandboxPath, "draft.md"), "# 第一章\n润色后的新文稿段落。\n", "utf8");
  await req(base, info.token, "POST", `/api/tasks/${ct.id}/transition`, { nextStatus: "pending_review" });

  const cRev = await req(base, info.token, "GET", `/api/tasks/${ct.id}/review`);
  assert.equal(cRev.status, 200);
  assert.deepEqual(cRev.data.review.changedFiles, ["draft.md"]);
  assert.equal(cRev.data.review.fileStats.length, 1);

  const cDiff = await req(base, info.token, "GET", `/api/tasks/${ct.id}/diff?path=draft.md`);
  assert.equal(cDiff.status, 200);
  assert.match(cDiff.data.diff.diff, /润色后的新文稿段落/);

  // PP-04: 两个并发任务尚未 commit 时修改同一文件，冲突雷达即时检出 liveOverlaps
  const t1 = (await req(base, info.token, "POST", `/api/projects/${devPid}/tasks`, { title: "A", status: "ready", contract: { goal: "a", allowedPaths: ["src/**"] } })).data.task;
  const t2 = (await req(base, info.token, "POST", `/api/projects/${devPid}/tasks`, { title: "B", status: "ready", contract: { goal: "b", allowedPaths: ["src/**"] } })).data.task;
  const d1 = await req(base, info.token, "POST", `/api/tasks/${t1.id}/dispatch`, { clientId: cliMem.id });
  const d2 = await req(base, info.token, "POST", `/api/tasks/${t2.id}/dispatch`, { clientId: cliMem.id });
  fs.writeFileSync(path.join(d1.data.task.runs[0].worktreePath, "src", "math.mjs"), "export const sum = (a, b) => a + b; // A\n");
  fs.writeFileSync(path.join(d2.data.task.runs[0].worktreePath, "src", "math.mjs"), "export const sum = (a, b) => a + b; // B\n");

  const radar = await req(base, info.token, "GET", `/api/projects/${devPid}/radar`);
  assert.equal(radar.status, 200);
  assert.equal(radar.data.liveOverlaps.length, 1);
  assert.equal(radar.data.liveOverlaps[0].file, "src/math.mjs");
  const abPair = radar.data.pairs.find((p) => p.taskA && p.taskB);
  assert.equal(abPair.hasLiveOverlap, true);
  assert.equal(abPair.hasConflict, true);
  assert.ok(abPair.conflictFiles.includes("src/math.mjs"));

  // PP-06: 批注支持 comment/text 别名，灵感支持 content/rawText 别名
  const ann = await req(base, info.token, "POST", `/api/projects/${devPid}/annotations`, {
    path: "README.md",
    comment: "通过 comment 别名创建的批注",
  });
  assert.equal(ann.status, 201);
  assert.equal(ann.data.annotation.body, "通过 comment 别名创建的批注");

  const insp1 = await req(base, info.token, "POST", "/api/inspirations", {
    projectId: devPid,
    content: "通过 content 别名记录灵感",
  });
  assert.equal(insp1.status, 201);
  assert.equal(insp1.data.item.rawContent, "通过 content 别名记录灵感");

  const insp2 = await req(base, info.token, "POST", "/api/inspirations", {
    projectId: devPid,
    rawText: "通过 rawText 别名记录灵感",
  });
  assert.equal(insp2.status, 201);
  assert.equal(insp2.data.item.rawContent, "通过 rawText 别名记录灵感");
});
