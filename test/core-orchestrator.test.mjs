import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { scrubSecrets, maskApiKey, matchGlob } from "../server/core/protocol.mjs";
import { validateTaskGraph, computeTreeProgress, unlockSatisfiedTasks } from "../server/orchestrator/graph.mjs";
import { createStateMachine } from "../server/orchestrator/state-machine.mjs";
import { createSecretVault } from "../server/orchestrator/secret-vault.mjs";
import { createMemberRegistry } from "../server/orchestrator/members.mjs";
import { createCommandRouter } from "../server/orchestrator/router.mjs";
import { scanProjectFileTree, listHomeDirectories } from "../server/orchestrator/file-tree.mjs";
import { collectDiffAndScope, getHeadCommit } from "../server/orchestrator/worktree.mjs";
import { buildClientLaunchSpec, buildTerminalSpawnSpec } from "../server/platform/index.mjs";
import { createApp } from "../server/app.mjs";

test("protocol: scrubSecrets 擦除 API Key / Bearer Token 且 matchGlob 准确匹配路径", () => {
  const dirty = "Authorization: Bearer tf_secretToken1234567890 key=sk-proj-abcdef1234567890";
  const clean = scrubSecrets(dirty);
  assert.ok(!clean.includes("tf_secretToken1234567890"));
  assert.ok(!clean.includes("sk-proj-abcdef1234567890"));
  assert.equal(maskApiKey("sk-1234567890abcd"), "sk-****abcd");
  assert.equal(matchGlob("src/auth/rbac.mjs", "src/auth/**"), true);
  assert.equal(matchGlob("package.json", "src/auth/**"), false);
});

test("graph: 检测循环依赖并按真实叶任务汇总进度（排除 cancelled）", () => {
  const cyclic = [
    { id: "a", dependsOn: ["b"], status: "blocked" },
    { id: "b", dependsOn: ["a"], status: "blocked" },
  ];
  const bad = validateTaskGraph(cyclic);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes("循环依赖")));

  const valid = [
    { id: "grp", parentId: null, status: "ready", dependsOn: [] },
    { id: "t1", parentId: "grp", status: "done", dependsOn: [] },
    { id: "t2", parentId: "grp", status: "blocked", dependsOn: ["t1"] },
    { id: "t3", parentId: "grp", status: "cancelled", dependsOn: [] },
  ];
  assert.equal(validateTaskGraph(valid).ok, true);
  const progress = computeTreeProgress(valid);
  assert.equal(progress.doneLeaves, 1);
  assert.equal(progress.validLeaves, 2); // t3 已取消不计入总数
  assert.deepEqual(progress.byParent.grp, { done: 1, total: 2 });

  const unlocked = unlockSatisfiedTasks(valid);
  assert.deepEqual(unlocked, ["t2"]);
  assert.equal(valid[2].status, "ready");
});

test("state-machine: 拒绝 running -> done 跳步、执行 Scope Guard 门禁与事件幂等去重", () => {
  const sm = createStateMachine();
  const task = { id: "t1", kind: "code", status: "running", activeRunId: "run_01" };

  // 1. 禁止 running -> done
  const jump = sm.transition(task, "done", { confirmedBy: "user", evidence: { changedFiles: ["a.js"] } });
  assert.equal(jump.ok, false);
  assert.match(jump.error, /禁止 running 直接跳至 done/);

  // 2. 正常进入 pending_review 且同事件幂等去重
  const r1 = sm.transition(task, "pending_review", { runId: "run_01", eventId: "ev_100" });
  assert.equal(r1.ok, true);
  assert.equal(r1.deduped, false);
  const rDup = sm.transition(task, "pending_review", { runId: "run_01", eventId: "ev_100" });
  assert.equal(rDup.ok, true);
  assert.equal(rDup.deduped, true);

  // 3. 越界修改被 Scope Guard 拦截
  const blocked = sm.transition(task, "done", {
    confirmedBy: "user",
    evidence: { changedFiles: ["package.json"], outOfScopeFiles: ["package.json"] },
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Scope Guard 拦截/);

  // 4. 清理越界后由用户确认放行
  const done = sm.transition(task, "done", {
    confirmedBy: "user",
    evidence: { changedFiles: ["src/auth/rbac.mjs"], outOfScopeFiles: [] },
  });
  assert.equal(done.ok, true);
  assert.equal(task.status, "done");
});

test("members & router: API Key 命名加入 @ 成员且写盘强制剥离明文密钥", () => {
  const vault = createSecretVault();
  const registry = createMemberRegistry({ secretVault: vault });

  const saved = registry.upsert({
    name: "DeepSeek R1",
    kind: "api",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-reasoner",
    apiKey: "sk-live-supersecret998877",
  });

  assert.equal(saved.name, "DeepSeek-R1");
  assert.equal(saved.atHandle, "@DeepSeek-R1");
  assert.equal(saved.keyPreview, "sk-****8877");
  assert.equal(saved.apiKey, undefined);

  // 磁盘导出不含明文密钥也不含在线缓存
  const forDisk = registry.exportForDisk();
  assert.equal(JSON.stringify(forDisk).includes("supersecret998877"), false);
  assert.equal(forDisk[0].handshake, undefined);

  // @ 自动补全与定向解析立即包含该成员，且默认只讨论禁止写码
  const router = createCommandRouter({ memberRegistry: registry });
  const ac = router.autocomplete("deep");
  assert.equal(ac.apiMembers.length, 1);
  assert.equal(ac.apiMembers[0].insert, "@DeepSeek-R1 ");

  const parsed = router.parse("@DeepSeek-R1 审查 #src/auth/rbac.mjs");
  assert.equal(parsed.routeType, "member");
  assert.equal(parsed.memberName, "DeepSeek-R1");
  assert.equal(parsed.allowWrite, false);
  assert.deepEqual(parsed.fileRefs, ["src/auth/rbac.mjs"]);
});

test("file-tree & platform: 拒绝路径穿越并构造无 shell 注入的跳转与终端参数", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ft-"));
  fs.mkdirSync(path.join(tmpDir, "src/auth"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "src/auth/rbac.mjs"), "export {};\n");
  fs.writeFileSync(path.join(tmpDir, "package.json"), "{}\n");

  const tree = scanProjectFileTree(tmpDir, {
    allowedPaths: ["src/auth/**"],
    outOfScopeFiles: ["package.json"],
  });
  const pkg = tree.nodes.find((n) => n.name === "package.json");
  assert.equal(pkg.outOfScope, true);
  assert.equal(pkg.inScope, false);

  assert.throws(() => scanProjectFileTree(tmpDir, { subpath: "../../etc" }), /超出当前工程根目录边界/);

  // 验证文件夹浏览器（仅列目录、标注 .git、拒绝超出主目录边界）
  fs.mkdirSync(path.join(tmpDir, "demo-git-repo/.git"), { recursive: true });
  const listing = listHomeDirectories(tmpDir, { rootOverride: tmpDir });
  const gitEntry = listing.dirs.find((d) => d.name === "demo-git-repo");
  assert.ok(gitEntry);
  assert.equal(gitEntry.isGit, true);
  assert.throws(() => listHomeDirectories("/etc", { rootOverride: tmpDir }), /仅允许在当前用户主目录内浏览/);

  const term = buildTerminalSpawnSpec(tmpDir, { platform: "darwin" });
  assert.equal(term.bin, "open");
  assert.deepEqual(term.args, ["-a", "Terminal", path.resolve(tmpDir)]);

  const apiLaunch = buildClientLaunchSpec({ name: "DeepSeek-R1", kind: "api" });
  assert.deepEqual(apiLaunch, { action: "focus_chat", prefill: "@DeepSeek-R1 " });

  assert.throws(
    () => buildClientLaunchSpec({ name: "Evil", kind: "gui", launchTarget: "file:///etc/passwd" }),
    /拒绝非白名单跳转协议/
  );
  assert.throws(
    () => buildClientLaunchSpec({ name: "Inject", kind: "gui", launchTarget: "Cursor; rm -rf /" }),
    /非法控制字符/
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("worktree: collectDiffAndScope 保留 porcelain 前导空格（不截断首字母）并准确拦截越界改动", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-wt-scope-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "app.js"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Init\n", "utf8");
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "TestBot"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@local"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });
    const baseCommit = getHeadCommit(tmpDir);

    // 1. 仅未暂存修改范围内文件（git status 首行为 " M src/app.js"），不得被 trim 截断成 "rc/app.js"
    fs.writeFileSync(path.join(tmpDir, "src", "app.js"), "export const v = 2;\n", "utf8");
    const inScope = collectDiffAndScope(tmpDir, { baseCommit, allowedPaths: ["src/**"] });
    assert.deepEqual(inScope.changedFiles, ["src/app.js"]);
    assert.deepEqual(inScope.outOfScopeFiles, []);
    assert.equal(inScope.scopeBlocked, false);

    // 2. 增加未暂存越界修改（" M README.md"），不得被截断成 "EADME.md"，必须准确拦截
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Out of scope\n", "utf8");
    const outScope = collectDiffAndScope(tmpDir, { baseCommit, allowedPaths: ["src/**"] });
    assert.deepEqual(outScope.changedFiles, ["README.md", "src/app.js"]);
    assert.deepEqual(outScope.outOfScopeFiles, ["README.md"]);
    assert.equal(outScope.scopeBlocked, true);

    // 3. 回退越界修改并新增未跟踪范围内文件（"?? src/new.js"）
    execFileSync("git", ["checkout", "--", "README.md"], { cwd: tmpDir, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "src", "new.js"), "export const n = 1;\n", "utf8");
    const untrackedInScope = collectDiffAndScope(tmpDir, { baseCommit, allowedPaths: ["src/**"] });
    assert.deepEqual(untrackedInScope.changedFiles, ["src/app.js", "src/new.js"]);
    assert.deepEqual(untrackedInScope.outOfScopeFiles, []);
    assert.equal(untrackedInScope.scopeBlocked, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("orchestrator: 同路径工程注册按 realpath 去重（含符号链接与重复路径）", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-proj-dedup-"));
  const repoDir = path.join(tmpRoot, "real-repo");
  const linkDir = path.join(tmpRoot, "link-repo");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.symlinkSync(repoDir, linkDir);

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  const postProject = async (body) => {
    const resp = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "x-ps-token": info.token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: resp.status, data: await resp.json() };
  };

  try {
    const first = await postProject({ name: "DedupRepo", rootPath: repoDir });
    assert.equal(first.status, 201);
    assert.equal(first.data.deduplicated, false);
    const projId = first.data.project.id;

    // 重复注册同一目录（带尾斜杠/相对段）返回 200 且复用同一 projectId
    const second = await postProject({ name: "OtherName", rootPath: `${repoDir}/./` });
    assert.equal(second.status, 200);
    assert.equal(second.data.deduplicated, true);
    assert.equal(second.data.project.id, projId);

    // 通过符号链接注册同一物理目录同样去重
    const third = await postProject({ name: "LinkName", rootPath: linkDir });
    assert.equal(third.status, 200);
    assert.equal(third.data.deduplicated, true);
    assert.equal(third.data.project.id, projId);

    const listResp = await fetch(`${baseUrl}/api/projects`, { headers: { "x-ps-token": info.token } });
    const listData = await listResp.json();
    assert.equal(listData.projects.length, 1);
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("orchestrator: 空消息前置 400 校验、冷启动友好引导与按工程分桶聊天记录隔离", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p2-chat-"));
  const repoA = path.join(tmpRoot, "repo-a");
  const repoB = path.join(tmpRoot, "repo-b");
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  const req = async (method, pathname, body = null) => {
    const headers = { "x-ps-token": info.token };
    if (body !== null) headers["Content-Type"] = "application/json";
    const resp = await fetch(`${baseUrl}${pathname}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    return { status: resp.status, data: await resp.json() };
  };

  try {
    // 1. 纯空白消息前置 400 拦截，且不产生任何空用户气泡
    const blankRes = await req("POST", "/api/command/send", { message: "   \n\t  " });
    assert.equal(blankRes.status, 400);
    const msgsAfterBlank = await req("GET", "/api/messages");
    assert.equal(msgsAfterBlank.data.messages.length, 0);

    // 2. 冷启动 0 成员时返回 400 友好引导，不硬编码 Kimi 报 502
    const coldRes = await req("POST", "/api/command/send", { message: "你好，帮我看看项目" });
    assert.equal(coldRes.status, 400);
    assert.equal(coldRes.data.coldStart, true);
    assert.equal(coldRes.data.parsed.memberName, null);
    assert.match(coldRes.data.error, /尚未配置任何 AI 成员/);
    assert.equal(coldRes.data.error.includes("Kimi"), false);

    // 3. 按工程分桶持久化：工程 B 连续写入 130 条消息不得挤掉工程 A 的任务气泡
    const projA = (await req("POST", "/api/projects", { name: "ProjA", rootPath: repoA })).data.project;
    const projB = (await req("POST", "/api/projects", { name: "ProjB", rootPath: repoB })).data.project;

    const featA = await req("POST", "/api/command/send", {
      projectId: projA.id,
      message: "@新功能 工程A核心任务",
    });
    assert.equal(featA.status, 200);
    const taskAId = featA.data.actionResult.createdTask.id;

    // 往工程 B 灌入 65 轮系统命令（130 条消息 > 旧全局 100 上限）
    for (let i = 0; i < 65; i += 1) {
      await req("POST", "/api/command/send", {
        projectId: projB.id,
        message: `@新功能 工程B批量任务-${i}`,
      });
    }

    const bindingA = await req("GET", `/api/tasks/${taskAId}/binding`);
    assert.equal(bindingA.status, 200);
    assert.ok(bindingA.data.messages.some((m) => m.taskId === taskAId), "工程 A 任务关联气泡不得被工程 B 挤掉");

    const msgsA = await req("GET", `/api/messages?projectId=${encodeURIComponent(projA.id)}`);
    assert.ok(msgsA.data.messages.some((m) => m.taskId === taskAId));

    // 清空工程 B 聊天记录不影响工程 A
    await req("DELETE", `/api/messages?projectId=${encodeURIComponent(projB.id)}`);
    const msgsAAfterClearB = await req("GET", `/api/messages?projectId=${encodeURIComponent(projA.id)}`);
    assert.ok(msgsAAfterClearB.data.messages.some((m) => m.taskId === taskAId));
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
