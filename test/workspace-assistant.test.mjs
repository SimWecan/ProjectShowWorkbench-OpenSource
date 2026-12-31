import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answerWorkspaceQuery, workspaceQueryKind } from "../server/secretary/workspace-assistant.mjs";
import { formatWorkspaceReport } from "../web/console/command-dock.js";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

const capturedAt = "2026-12-19T12:00:00.000Z";
const summary = {
  projectId: "a", name: "Alpha", rootPath: "/private/alpha", isGitRepo: true, branch: "main",
  changedCount: 2, changedFiles: ["src/a.js", "src/b.js"], totalAdded: 8, totalDeleted: 3,
  codeLines: 120, totalLines: 150,
};

function fakeTools(t, comparison = null) {
  const calls = [];
  const tools = { call(name, args) {
    calls.push({ name, args });
    if (name === "workspace.list") return {
      total: 3, capturedAt,
      projects: [
        { projectId: "a", name: "Alpha", rootPath: "/private/alpha", available: true, branch: "main" },
        { projectId: "b", name: "Beta", rootPath: "/private/beta", available: false, branch: null },
      ],
    };
    if (name === "workspace.inspect") return { summary, verification: { digest: "abc", capturedAt } };
    if (name === "workspace.memory_read") return { projectId: "a", comparison, live: summary, liveError: null };
    throw Error(name);
  } };
  return { tools, calls };
}

test("P7.5 自然语言只路由只读工作区问题，回答与工具数字一致且不泄露目录", t => {
  assert.equal(workspaceQueryKind("工程清单"), "list");
  assert.equal(workspaceQueryKind("当前工程有什么改动"), "changes");
  assert.equal(workspaceQueryKind("较上次有什么变化"), "delta");
  assert.equal(workspaceQueryKind("当前工程概况"), "summary");
  assert.equal(workspaceQueryKind("新建任务「检查当前工程」"), null);
  assert.equal(workspaceQueryKind("派工检查当前工程"), null);
  const { tools, calls } = fakeTools(t);
  const listed = answerWorkspaceQuery({ message: "有哪些工程", projectId: null, tools });
  assert.equal(listed.report.total, 3);
  assert.match(listed.message, /Alpha/);
  assert.doesNotMatch(JSON.stringify(listed), /private/);
  const current = answerWorkspaceQuery({ message: "当前工程概况", projectId: "a", tools });
  assert.match(current.message, /共登记 3 个工程/);
  assert.match(current.message, /改动文件 2 个（\+8 \/ -3）/);
  assert.match(current.message, /有效代码 120 行，总行数 150/);
  assert.equal(current.report.summary, summary);
  const changes = answerWorkspaceQuery({ message: "当前改动有哪些", projectId: "a", tools });
  assert.match(changes.message, /src\/a\.js/);
  assert.match(changes.message, /\+8 \/ -3 行/);
  assert.deepEqual(calls.map(call => call.name), ["workspace.list", "workspace.inspect", "workspace.list", "workspace.inspect"]);
});

test("P7.5 较上次变化使用已核验对比，无基线时不估算", t => {
  let answer = answerWorkspaceQuery({ message: "较上次有什么变化", projectId: "a", tools: fakeTools(t).tools });
  assert.match(answer.message, /尚无上次已核验快照/);
  assert.equal(answer.report.comparison, null);
  const comparison = {
    changed: true, branchChanged: true,
    previous: { branch: "main", changedCount: 2 }, current: { branch: "feature", changedCount: 3 },
    deltas: { changedCount: 1, totalAdded: 4, totalDeleted: -2, codeLines: 10, totalLines: 12 },
    changedFiles: { added: ["src/new.js"], removed: [] }, currentVerifiedAt: capturedAt,
  };
  answer = answerWorkspaceQuery({ message: "比上次变化了多少", projectId: "a", tools: fakeTools(t, comparison).tools });
  assert.match(answer.message, /main → feature/);
  assert.match(answer.message, /改动文件数：2 → 3（\+1）/);
  assert.match(answer.message, /有效代码 \+10 行，总行数 \+12/);
  assert.equal(answer.report.comparison, comparison);
  answer = answerWorkspaceQuery({ message: "当前工程概况", projectId: null, tools: fakeTools(t).tools });
  assert.match(answer.message, /请先选择工程/);
});

test("P7.5 模型未安装时仍返回真实结构化结果，普通指令不绕过门禁", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-workspace-assistant-"));
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "index.js"), "one\n");
  const app = createSecretaryApp({ dataDir: dir, port: 0, dryRunLaunch: true });
  t.after(async () => { await app.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  let modelCalls = 0;
  t.mock.method(globalThis, "fetch", async () => { modelCalls++; throw Error("model must not wake"); });
  const o = app.orchestrator;
  o.registerProject({ id: "a", name: "Alpha", rootPath: root });
  const send = (message, extra = {}) => o.secretary.runTurn({
    projectId: "a", message, liveUiContext: { commandDock: true }, ...extra,
  });
  const current = await send("当前工程概况");
  assert.equal(current.modelUsed, false);
  assert.equal(current.pending, false);
  assert.equal(current.workspaceReport.summary.codeLines, 1);
  assert.match(current.command.message, /Alpha/);
  const listed = await send("工程清单", { projectId: null });
  assert.equal(listed.workspaceReport.total, 1);
  o.watchProjectTelemetry("a", { selected: true });
  fs.writeFileSync(path.join(root, "index.js"), "one\ntwo\n");
  const delta = await send("较上次有什么变化");
  assert.equal(delta.workspaceReport.comparison.deltas.codeLines, 1);
  assert.match(delta.command.message, /有效代码 \+1 行/);
  assert.equal((await send("打开账本")).command.action, "ledger");
  await assert.rejects(send("分析上月支出"), /本地模型尚未就绪/);
  assert.equal(modelCalls, 0);
});

test("P7.5 右栏主动汇报只接受当前工程，并提供两个独立弹窗入口", () => {
  const telemetry = { projectId: "a", sample: { summary, stats: { projectId: "a", capturedAt } } };
  const text = formatWorkspaceReport(telemetry, [{ id: "a" }, { id: "b" }], "a");
  assert.match(text, /共登记 2 个工程/);
  assert.match(text, /有效代码 120 行/);
  assert.equal(formatWorkspaceReport(telemetry, [{ id: "a" }], "b"), "");
  assert.equal(formatWorkspaceReport({ projectId: "a", sample: { summary, stats: { projectId: "old", capturedAt } } }, [], "a"), "");
  const dock = fs.readFileSync(path.join(process.cwd(), "web/console/command-dock.js"), "utf8");
  const main = fs.readFileSync(path.join(process.cwd(), "web/console/main.js"), "utf8");
  assert.match(dock, /available = Boolean\(localReady \|\| project\)/);
  assert.match(dock, /if \(token !== generation\)/);
  assert.match(dock, /navigate\(action, \{ projectId \}\)/);
  assert.ok(main.includes('action === "workspace_changes" && payload?.projectId === state.currentProjectId'));
  assert.ok(main.includes('action === "code_stats" && payload?.projectId === state.currentProjectId'));
});
