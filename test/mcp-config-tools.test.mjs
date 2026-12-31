import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/app.mjs";
import {
  findExecutableOnPath,
  getLocalClientCatalog,
  detectLocalClients,
  discoverLocalClientsSummary,
} from "../server/platform/client-detector.mjs";
import { TOOLS, handleToolCall } from "../mcp-tools/mcp-server.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function parseToolOutput(res) {
  assert.ok(Array.isArray(res?.content) && res.content.length > 0);
  return JSON.parse(res.content[0].text);
}

test("T25-1: server/platform/client-detector.mjs 跨平台探测本地客户端且严格区分 GUI 与 CLI", () => {
  // 安全 PATH 查找：拒绝含 shell 元字符的命令名
  assert.equal(findExecutableOnPath("codex;rm -rf /", { env: { PATH: "/usr/bin" }, existsSync: () => true }), "");
  assert.equal(findExecutableOnPath("../bin/codex", { env: { PATH: "/usr/bin" }, existsSync: () => true }), "");

  const macFiles = new Set([
    "/Applications/Gemini.app",
    "/Applications/Gemini.app/Contents/Helpers/agy",
    "/Applications/ChatGPT.app",
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
    "/opt/homebrew/bin/claude",
  ]);
  const existsMac = (p) => macFiles.has(p);

  const macDetected = detectLocalClients({
    platform: "darwin",
    homeDir: "/Users/demo",
    env: { PATH: "/opt/homebrew/bin:/usr/bin" },
    existsSync: existsMac,
  });

  const names = macDetected.map((c) => c.name);
  assert.ok(names.includes("Antigravity"));
  assert.ok(names.includes("Gemini"));
  assert.ok(names.includes("Codex"));
  assert.ok(names.includes("ChatGPT"));
  assert.ok(names.includes("Claude-Code"));
  assert.equal(names.includes("Kimi"), false);

  const agy = macDetected.find((c) => c.name === "Antigravity");
  const gemini = macDetected.find((c) => c.name === "Gemini");
  assert.equal(agy.kind, "cli");
  assert.equal(agy.cliCommand, "/Applications/Gemini.app/Contents/Helpers/agy");
  assert.equal(gemini.kind, "gui");
  assert.equal(gemini.launchTarget, "/Applications/Gemini.app");

  // 按 kind 过滤 + includeMissing 汇总
  const cliOnly = discoverLocalClientsSummary({
    platform: "darwin",
    homeDir: "/Users/demo",
    env: { PATH: "/opt/homebrew/bin" },
    existsSync: existsMac,
    kinds: ["cli"],
    includeMissing: true,
  });
  assert.equal(cliOnly.ok, true);
  assert.ok(cliOnly.clients.every((c) => c.kind === "cli"));
  assert.equal(cliOnly.detectedCount, 3);
  assert.ok(cliOnly.totalCandidates >= 4);

  // Windows 路径与 PATHEXT 探测
  const winFiles = new Set([
    "C:\\Tools\\codex.exe",
    "C:\\Users\\demo\\AppData\\Local\\Programs\\cursor\\Cursor.exe",
  ]);
  const winCatalog = getLocalClientCatalog({
    platform: "win32",
    homeDir: "C:\\Users\\demo",
    env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
  });
  assert.ok(winCatalog.length >= 4);
  const winDetected = detectLocalClients({
    platform: "win32",
    homeDir: "C:\\Users\\demo",
    env: {
      PATH: "C:\\Tools",
      PATHEXT: ".EXE;.CMD",
      LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
    },
    existsSync: (p) => winFiles.has(p),
  });
  assert.deepEqual(
    winDetected.map((c) => c.name).sort(),
    ["Codex", "Cursor"]
  );
});

test("T25-2: MCP Server 暴露 8 项配置工具并与真实后端完成项目/成员/握手/策略全闭环", async () => {
  const toolNames = TOOLS.map((t) => t.name);
  for (const required of [
    "td_claim_task",
    "td_task_context",
    "td_request_permission",
    "td_ask_user",
    "td_submit_delivery",
    "get_status",
    "discover_local_clients",
    "list_projects",
    "register_project",
    "list_members",
    "upsert_member",
    "handshake_member",
    "set_approval_policy",
  ]) {
    assert.ok(toolNames.includes(required), `missing MCP tool: ${required}`);
  }

  const dataDir = makeTempDir("ps-t25-data-");
  const projDir = makeTempDir("ps-t25-proj-");
  const app = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true });

  try {
    const { port, token } = await app.start();
    const callOpts = {
      dataDir,
      explicitUrl: `http://127.0.0.1:${port}`,
      explicitToken: token,
      detectorOptions: {
        platform: "darwin",
        homeDir: "/Users/demo",
        env: { PATH: "/opt/homebrew/bin" },
        existsSync: (p) => p === "/Applications/Gemini.app" || p === "/Applications/Gemini.app/Contents/Helpers/agy",
      },
    };

    // 1. get_status
    const statusRes = await handleToolCall("get_status", {}, callOpts);
    assert.equal(statusRes.isError, undefined);
    const statusData = parseToolOutput(statusRes);
    assert.equal(statusData.ok, true);
    assert.equal(statusData.health.service, "projectshow-command-center");
    assert.equal(statusData.approvalPolicy, "require_approval");

    // 2. register_project（含幂等去重）+ list_projects
    const reg1 = parseToolOutput(
      await handleToolCall("register_project", { rootPath: projDir, name: "McpConfigRepo" }, callOpts)
    );
    assert.equal(reg1.ok, true);
    assert.equal(reg1.deduplicated, false);

    const reg2 = parseToolOutput(
      await handleToolCall("register_project", { rootPath: projDir, name: "McpConfigRepo" }, callOpts)
    );
    assert.equal(reg2.ok, true);
    assert.equal(reg2.deduplicated, true);
    assert.equal(reg2.project.id, reg1.project.id);

    const listProj = parseToolOutput(await handleToolCall("list_projects", {}, callOpts));
    assert.equal(listProj.ok, true);
    assert.ok(listProj.projects.some((p) => p.id === reg1.project.id));

    // 3. upsert_member（创建 + 同名幂等更新 + 带 apiKey 需 confirm 且脱敏）+ list_members
    const createCli = parseToolOutput(
      await handleToolCall(
        "upsert_member",
        { name: "NodeProbeCLI", kind: "cli", cliCommand: process.execPath, role: "executor" },
        callOpts
      )
    );
    assert.equal(createCli.ok, true);
    assert.equal(createCli.created, true);

    const updateCli = parseToolOutput(
      await handleToolCall(
        "upsert_member",
        { name: "NodeProbeCLI", kind: "cli", cliCommand: process.execPath, role: "reviewer" },
        callOpts
      )
    );
    assert.equal(updateCli.ok, true);
    assert.equal(updateCli.updated, true);
    assert.equal(updateCli.member.id, createCli.member.id);
    assert.equal(updateCli.member.role, "reviewer");

    const apiKey = ["sk", "mcp", "configsecret12345678"].join("-");
    const unconfirmedKey = await handleToolCall(
      "upsert_member",
      { name: "ApiBot", kind: "api", provider: "deepseek", model: "deepseek-chat", apiKey },
      callOpts
    );
    assert.equal(unconfirmedKey.isError, true);
    assert.equal(parseToolOutput(unconfirmedKey).code, "SENSITIVE_CONFIRMATION_REQUIRED");
    assert.equal(unconfirmedKey.content[0].text.includes(apiKey), false);

    const confirmedKey = await handleToolCall(
      "upsert_member",
      { name: "ApiBot", kind: "api", provider: "deepseek", model: "deepseek-chat", apiKey, confirm: true },
      callOpts
    );
    assert.equal(confirmedKey.isError, undefined);
    assert.equal(confirmedKey.content[0].text.includes(apiKey), false);
    const confirmedBody = parseToolOutput(confirmedKey);
    assert.equal(confirmedBody.member.hasSecret, true);

    const listApiOnly = parseToolOutput(await handleToolCall("list_members", { kind: "api" }, callOpts));
    assert.equal(listApiOnly.ok, true);
    assert.ok(listApiOnly.members.some((m) => m.name === "ApiBot"));
    assert.ok(listApiOnly.members.every((m) => m.kind === "api"));

    // 4. discover_local_clients + checkConfigured
    await handleToolCall("upsert_member", { name: "Gemini", kind: "gui", launchTarget: "/Applications/Gemini.app" }, callOpts);
    const discovered = parseToolOutput(
      await handleToolCall("discover_local_clients", { checkConfigured: true }, callOpts)
    );
    assert.equal(discovered.ok, true);
    assert.equal(discovered.detectedCount, 2);
    assert.equal(discovered.clients.find((c) => c.name === "Gemini").configured, true);
    assert.equal(discovered.clients.find((c) => c.name === "Antigravity").configured, false);

    // 5. handshake_member（单成员按 name 真实 CLI 握手 + all=true）
    const hsSingle = parseToolOutput(
      await handleToolCall("handshake_member", { name: "NodeProbeCLI", timeoutMs: 3000 }, callOpts)
    );
    assert.equal(hsSingle.ok, true);
    assert.equal(hsSingle.name, "NodeProbeCLI");
    assert.equal(hsSingle.handshake.ok, true);

    const hsAll = parseToolOutput(await handleToolCall("handshake_member", { all: true, timeoutMs: 2000 }, callOpts));
    assert.equal(hsAll.ok, true);
    assert.ok(hsAll.results && typeof hsAll.results === "object");

    // 6. set_approval_policy（direct_trust 需 confirm=true，require_approval 直接生效）
    const denyTrust = await handleToolCall("set_approval_policy", { policy: "direct_trust" }, callOpts);
    assert.equal(denyTrust.isError, true);
    assert.equal(parseToolOutput(denyTrust).code, "SENSITIVE_CONFIRMATION_REQUIRED");

    const allowTrust = parseToolOutput(
      await handleToolCall("set_approval_policy", { policy: "direct_trust", confirm: true }, callOpts)
    );
    assert.equal(allowTrust.ok, true);
    assert.equal(allowTrust.approvalPolicy, "direct_trust");

    const restorePolicy = parseToolOutput(
      await handleToolCall("set_approval_policy", { policy: "require_approval" }, callOpts)
    );
    assert.equal(restorePolicy.ok, true);
    assert.equal(restorePolicy.approvalPolicy, "require_approval");
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("T25-3: 真实 stdio MCP 子进程 JSON-RPC 2.0 握手暴露完整配置工具并自动发现 runtime.json", async () => {
  const dataDir = makeTempDir("ps-t25-stdio-");
  const app = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true });

  try {
    const { port } = await app.start();
    fs.writeFileSync(
      path.join(dataDir, "runtime.json"),
      JSON.stringify({ host: "127.0.0.1", activePort: port, pid: process.pid }),
      "utf8"
    );

    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "mcp-tools/mcp-server.mjs")], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PROJECTSHOW_URL: "",
          PROJECTSHOW_TOKEN: "",
          PROJECTSHOW_DATA_DIR: dataDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      let buf = "";
      let stderr = "";
      const byId = new Map();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`MCP stdio timeout: ${stderr}`));
      }, 6000);

      child.stderr.on("data", (c) => {
        stderr += c.toString("utf8");
      });
      child.stdout.on("data", (c) => {
        buf += c.toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id !== undefined) byId.set(msg.id, msg);
          if (byId.has(1) && byId.has(2) && byId.has(3)) {
            clearTimeout(timer);
            child.kill("SIGTERM");
            resolve({ init: byId.get(1), list: byId.get(2), status: byId.get(3) });
          }
        }
      });

      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_status", arguments: {} },
        })}\n`
      );
    });

    assert.equal(result.init.result.serverInfo.name, "projectshow-mcp");
    const listedNames = result.list.result.tools.map((t) => t.name);
    assert.ok(listedNames.includes("get_status"));
    assert.ok(listedNames.includes("discover_local_clients"));
    assert.ok(listedNames.includes("upsert_member"));
    assert.ok(listedNames.includes("set_approval_policy"));

    const statusPayload = JSON.parse(result.status.result.content[0].text);
    assert.equal(statusPayload.ok, true);
    assert.equal(statusPayload.baseUrl, `http://127.0.0.1:${port}`);
    assert.equal(statusPayload.health.pid, process.pid);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
