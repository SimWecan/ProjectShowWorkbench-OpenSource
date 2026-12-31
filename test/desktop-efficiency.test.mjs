import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import { createTerminalSession, terminalTarget, needsConfirmation } from "../server/terminal/session.mjs";
import { LocalSlmProvider } from "../server/secretary/local-slm.mjs";

function fixture(t, provider) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-term-")));
  const rootPath = path.join(tmp, "demo project");
  fs.mkdirSync(rootPath);
  const dataDir = path.join(tmp, "data");
  const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true }, provider);
  const o = app.orchestrator;
  o.registerProject({ id: "demo", name: "demo", rootPath });
  t.after(async () => {
    await app.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { app, o, rootPath, tmp };
}

test("T11 桌面热键读取同一份持久化配置，修改热键不改变剪贴板监听开关", async t => {
  const { app, o } = fixture(t);
  const { port, token } = await app.start();
  const url = "http://127.0.0.1:" + port + "/api/inspirations/capture/config";
  const headers = { "x-ps-token": token, "Content-Type": "application/json" };
  const before = o.inspirationStore.getCaptureConfig();
  const hotkey = "command+shift+option+7";
  const result = await fetch(url, { method: "PATCH", headers, body: JSON.stringify({ hotkey }) });
  assert.equal(result.status, 200);
  assert.deepEqual((await (await fetch(url, { headers })).json()).config, { ...before, hotkey });
  const read = file => fs.readFileSync(new URL("../hosts/" + file, import.meta.url), "utf8");
  const win = read("win/ProjectShowHost.ps1"), mac = read("mac/ProjectShowHost.swift");
  for (const ref of ["RegisterHotKey(", "UnregisterHotKey(", "0x0312", "Show-InspirationNote", "Clipboard]::GetText()", "api/inspirations/capture/config", "ExcludeClipboardContentFromMonitorProcessing"]) assert.ok(win.includes(ref), ref);
  assert.match(mac, /window\.__psQuickNote\(draft\)/);
  assert.match(mac, /url\.host == config\.baseUrl\.host/);
});

test("T13 认证与来源校验、登记目录、真实 Git Worktree 复跑、系统终端启动参数", async t => {
  const { app, o, rootPath } = fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: rootPath, stdio: "ignore" });
  git("init", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "base");
  o.createTask("demo", { id: "job", title: "test", status: "ready", contract: { verifyCommands: ["git branch --show-current"] } });
  const run = o.dispatchWorktreeRun("job").run;
  const { port, token } = await app.start();
  const origin = "http://127.0.0.1:" + port;
  const target = { projectId: "demo", taskId: "job", runId: run.id };
  async function post(body, status = 200, action = "run", headers = {}) {
    const res = await fetch(origin + "/api/terminal/" + action, {
      method: "POST", body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-ps-token": token, ...headers },
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  }
  await post(target, 401, "run", { "x-ps-token": "" });
  await post(target, 403, "run", { origin: "https://invalid.example" });
  await post({ ...target, targetDir: rootPath }, 400, "open");
  await post({ ...target, cwd: rootPath }, 400);
  await post({ ...target, taskId: "wrong" }, 403);
  await post({ ...target, runId: "wrong" }, 409);
  await post({ ...target, verifyIndex: 0, command: "pwd" }, 400);
  await post({ ...target, verifyIndex: 0, expectedCommand: "stale" }, 409);
  const result = await post({ ...target, verifyIndex: 0 });
  assert.equal(result.cwd, run.worktreePath);
  assert.equal(result.output.trim(), run.branch);
  const opened = await post(target, 200, "open");
  assert.equal(opened.executed, false);
  assert.ok(opened.spec.args.includes(run.worktreePath));
  assert.equal((await post({ projectId: "demo", command: "git branch --show-current" })).output.trim(), "main");
});

test("T13 危险操作需要单次确认，绑定命令及目录，失败只使用脱敏证据", async t => {
  const { o, rootPath, tmp } = fixture(t, "external-api");
  fs.mkdirSync(path.join(tmp, "second"));
  o.registerProject({ id: "second", rootPath: path.join(tmp, "second") });
  const shell = createTerminalSession(o);
  const req = { projectId: "demo", command: "echo safe > new.txt" };
  for (const cmd of ["git status; echo 1", "ls\npwd", "npm test", "echo $(pwd)", "dir | more"]) assert.ok(needsConfirmation(cmd));
  const first = await shell.run(req);
  assert.ok(first.confirm);
  const file = path.join(rootPath, "new.txt");
  assert.ok(!fs.existsSync(file));
  await assert.rejects(shell.run({ ...req, confirmation: first.confirmation, projectId: "second" }), /失效/);
  const { confirmation } = await shell.run(req);
  await assert.rejects(shell.run({ ...req, confirmation, command: "echo changed" }), /失效/);
  const approved = { ...req, confirmation: (await shell.run(req)).confirmation };
  assert.equal((await shell.run(approved)).code, 0);
  assert.equal(fs.readFileSync(file, "utf8").trim(), "safe");
  await assert.rejects(shell.run(approved), /失效/);
  const fail = { projectId: "demo", command: "echo ENOENT password=" + "x".repeat(24) + " && exit 2" };
  const error = await shell.run({ ...fail, confirmation: (await shell.run(fail)).confirmation });
  assert.equal(error.code, 2);
  assert.doesNotMatch(error.command + error.output, /xxxx/);
  const diagnosis = { projectId: "demo", diagnostic: error.diagnostic, error: "EACCES" };
  const feedback = await shell.diagnose(diagnosis);
  assert.equal(feedback.engine, "local_rules");
  assert.match(feedback.message, /路径/);
  await assert.rejects(shell.diagnose(diagnosis), /失效/);
});

test("T13 模型诊断只接受文字建议，复用本地推理且不触发任务操作", async t => {
  t.mock.getter(LocalSlmProvider.prototype, "ready", () => true);
  const chat = t.mock.method(LocalSlmProvider.prototype, "chat", async (_, options) => {
    assert.ok(options.structuredInput);
    assert.equal(options.schema.additionalProperties, false);
    assert.deepEqual(Object.keys(options.schema.properties), ["message"]);
    assert.doesNotMatch(options.messages[0].content, /xxxx/);
    return { ok: true, reply: JSON.stringify({ message: "检查文件位置" }) };
  });
  const { o } = fixture(t);
  const shell = createTerminalSession(o);
  const input = { projectId: "demo", command: "echo password=" + "x".repeat(24) + " && exit 2" };
  const { diagnostic } = await shell.run({ ...input, confirmation: (await shell.run(input)).confirmation });
  assert.equal(chat.mock.callCount(), 0);
  assert.deepEqual(await shell.diagnose({ projectId: "demo", diagnostic }), { engine: "local_slm", message: "检查文件位置" });
  assert.equal(chat.mock.callCount(), 1);
  assert.deepEqual(o.listProjectTasks("demo").tasks, []);
});

test("T13 目录被替换时拒绝执行，输出限长，可超时及主动终止", async t => {
  const { o, rootPath, tmp } = fixture(t);
  const projectId = "demo";
  async function execute(command, timeoutMs, signal) {
    const shell = createTerminalSession(o, { timeoutMs });
    const input = { projectId, command };
    return shell.run({ ...input, confirmation: (await shell.run(input)).confirmation }, signal);
  }
  const result = await execute('node -e "console.log(String(7).repeat(70000))"', 10000);
  assert.equal(result.output.length, 65536);
  assert.equal(result.truncated, true);
  const slow = 'node -e "setTimeout(()=>{}, 9000)"';
  assert.equal((await execute(slow, 150)).reason, "命令超时");
  assert.equal((await execute(slow, 10000, AbortSignal.timeout(150))).reason, "已停止");
  fs.renameSync(rootPath, path.join(tmp, "old"));
  fs.symlinkSync(path.join(tmp, "old"), rootPath, "junction");
  assert.throws(() => terminalTarget(o, { projectId }), /失效/);
});
