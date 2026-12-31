import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getMcpClientTargets,
  buildProjectShowMcpEntry,
  upsertTomlMcpServer,
  removeTomlMcpServer,
  registerMcpClients,
  unregisterMcpClients,
} from "../scripts/register-mcp-clients.mjs";
import { buildReleaseSet } from "../scripts/package-release.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("T26-1: register-mcp-clients.mjs 幂等原子注册 Claude/Cursor/Codex/Gemini CLI，保留已有配置且不写明文密钥", () => {
  const fakeHome = makeTempDir("ps-t26-home-");
  const fakeRepo = makeTempDir("ps-t26-repo-");
  const fakeData = path.join(fakeRepo, "data");

  try {
    // 预置 4 个主流客户端的已有配置（刻意不建 Claude Desktop 以验证跳过未安装客户端）
    fs.writeFileSync(
      path.join(fakeHome, ".claude.json"),
      JSON.stringify({ theme: "dark", mcpServers: { existing_tool: { command: "echo", args: ["hi"] } } }, null, 2),
      "utf8"
    );
    fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { context7: { command: "npx", args: ["-y", "ctx"] } } }, null, 2),
      "utf8"
    );
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".codex", "config.toml"),
      [
        'model = "gpt-5.4"',
        "",
        "[mcp_servers.github]",
        'command = "gh-mcp"',
        'args = ["serve"]',
        "",
      ].join("\n"),
      "utf8"
    );
    fs.mkdirSync(path.join(fakeHome, ".gemini"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".gemini", "settings.json"),
      JSON.stringify({ selectedAuthType: "oauth", mcpServers: { docs: { command: "docs-mcp", args: [] } } }, null, 2),
      "utf8"
    );

    // 0. dry-run 不写入磁盘
    const dry = registerMcpClients({
      homeDir: fakeHome,
      platform: "darwin",
      repoRoot: fakeRepo,
      dataDir: fakeData,
      nodeBin: "/opt/homebrew/bin/node",
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.registeredCount, 4);
    assert.equal(JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8")).mcpServers.projectshow, undefined);

    // 1. 首次真实注册
    const first = registerMcpClients({
      homeDir: fakeHome,
      platform: "darwin",
      repoRoot: fakeRepo,
      dataDir: fakeData,
      nodeBin: "/opt/homebrew/bin/node",
    });
    assert.equal(first.ok, true);
    assert.equal(first.registeredCount, 4);
    assert.equal(first.changedCount, 4);

    const byId = Object.fromEntries(first.results.map((r) => [r.id, r]));
    assert.equal(byId.claude_code.status, "registered");
    assert.equal(byId.cursor.status, "registered");
    assert.equal(byId.codex.status, "registered");
    assert.equal(byId.gemini_cli.status, "registered");
    assert.equal(byId.claude_desktop.status, "skipped_not_installed");

    // 校验 JSON 客户端完整保留已有字段与其它 MCP Server，且绝不含明文 Token
    const claudeDoc = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
    assert.equal(claudeDoc.theme, "dark");
    assert.deepEqual(claudeDoc.mcpServers.existing_tool, { command: "echo", args: ["hi"] });
    assert.equal(claudeDoc.mcpServers.projectshow.command, "/opt/homebrew/bin/node");
    assert.equal(claudeDoc.mcpServers.projectshow.args[0], path.join(fakeRepo, "mcp-tools", "mcp-server.mjs"));
    assert.equal(claudeDoc.mcpServers.projectshow.env.PROJECTSHOW_DATA_DIR, fakeData);
    assert.equal(claudeDoc.mcpServers.projectshow.env.PROJECTSHOW_TOKEN, undefined);
    assert.equal(fs.existsSync(path.join(fakeHome, ".claude.json.projectshow.bak")), true);

    const cursorDoc = JSON.parse(fs.readFileSync(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"));
    assert.ok(cursorDoc.mcpServers.context7);
    assert.ok(cursorDoc.mcpServers.projectshow);

    const geminiDoc = JSON.parse(fs.readFileSync(path.join(fakeHome, ".gemini", "settings.json"), "utf8"));
    assert.equal(geminiDoc.selectedAuthType, "oauth");
    assert.ok(geminiDoc.mcpServers.docs);
    assert.ok(geminiDoc.mcpServers.projectshow);

    // 校验 Codex TOML 保留原模型和 github MCP，并新增 [mcp_servers.projectshow]
    const codexToml = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /model = "gpt-5\.4"/);
    assert.match(codexToml, /\[mcp_servers\.github\]/);
    assert.match(codexToml, /\[mcp_servers\.projectshow\]/);
    assert.match(codexToml, /PROJECTSHOW_DATA_DIR/);

    // 2. 二次重复运行严格幂等（unchanged, changedCount=0）
    const second = registerMcpClients({
      homeDir: fakeHome,
      platform: "darwin",
      repoRoot: fakeRepo,
      dataDir: fakeData,
      nodeBin: "/opt/homebrew/bin/node",
    });
    assert.equal(second.ok, true);
    assert.equal(second.registeredCount, 4);
    assert.equal(second.changedCount, 0);
    for (const id of ["claude_code", "cursor", "codex", "gemini_cli"]) {
      assert.equal(second.results.find((r) => r.id === id).status, "unchanged");
    }

    // 3. 路径变更时原位更新（status: "updated"），不重复追加 TOML 区块
    const newRepo = path.join(fakeRepo, "moved");
    const updated = registerMcpClients({
      homeDir: fakeHome,
      platform: "darwin",
      repoRoot: newRepo,
      dataDir: path.join(newRepo, "data"),
      nodeBin: "/opt/homebrew/bin/node",
    });
    assert.equal(updated.changedCount, 4);
    assert.equal(updated.results.find((r) => r.id === "codex").status, "updated");
    const codexAfterUpdate = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.equal((codexAfterUpdate.match(/\[mcp_servers\.projectshow\]/g) || []).length, 1);
    assert.ok(codexAfterUpdate.includes(path.join(newRepo, "mcp-tools", "mcp-server.mjs")));

    // 4. 损坏 JSON 保护：不覆盖用户损坏配置
    fs.writeFileSync(path.join(fakeHome, ".cursor", "mcp.json"), "{ broken json", "utf8");
    const corruptRes = registerMcpClients({
      homeDir: fakeHome,
      platform: "darwin",
      repoRoot: fakeRepo,
      clients: ["cursor"],
    });
    assert.equal(corruptRes.results[0].status, "skipped_invalid_json");
    assert.equal(fs.readFileSync(path.join(fakeHome, ".cursor", "mcp.json"), "utf8"), "{ broken json");

    // 5. 安全反注册：仅移除 projectshow，保留其它服务
    const unreg = unregisterMcpClients({
      homeDir: fakeHome,
      platform: "darwin",
      clients: ["claude_code", "codex", "gemini_cli"],
    });
    assert.equal(unreg.ok, true);
    assert.equal(unreg.removedCount, 3);
    const claudeAfterRemove = JSON.parse(fs.readFileSync(path.join(fakeHome, ".claude.json"), "utf8"));
    assert.equal(claudeAfterRemove.mcpServers.projectshow, undefined);
    assert.ok(claudeAfterRemove.mcpServers.existing_tool);
    const codexAfterRemove = fs.readFileSync(path.join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.equal(codexAfterRemove.includes("[mcp_servers.projectshow]"), false);
    assert.match(codexAfterRemove, /\[mcp_servers\.github\]/);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(fakeRepo, { recursive: true, force: true });
  }
});

test("T26-2: TOML 区块原地替换/移除与跨平台客户端目标路径", () => {
  const entry = buildProjectShowMcpEntry({
    repoRoot: "/opt/projectshow",
    dataDir: "/opt/projectshow/data",
    nodeBin: "/usr/local/bin/node",
  });
  const base = '[mcp_servers.a]\ncommand = "a"\n\n[mcp_servers.projectshow]\ncommand = "old"\n\n[mcp_servers.b]\ncommand = "b"\n';
  const replaced = upsertTomlMcpServer(base, entry);
  assert.match(replaced, /\[mcp_servers\.a\]/);
  assert.match(replaced, /\[mcp_servers\.b\]/);
  assert.equal((replaced.match(/\[mcp_servers\.projectshow\]/g) || []).length, 1);
  assert.match(replaced, /\/usr\/local\/bin\/node/);

  const removed = removeTomlMcpServer(replaced);
  assert.equal(removed.changed, true);
  assert.equal(removed.content.includes("[mcp_servers.projectshow]"), false);
  assert.match(removed.content, /\[mcp_servers\.a\]/);
  assert.match(removed.content, /\[mcp_servers\.b\]/);

  const winTargets = getMcpClientTargets({
    homeDir: "C:\\Users\\demo",
    platform: "win32",
    env: { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" },
  });
  const winClaudeDesktop = winTargets.find((t) => t.id === "claude_desktop");
  assert.equal(winClaudeDesktop.configPath, "C:\\Users\\demo\\AppData\\Roaming\\Claude\\claude_desktop_config.json");
});

test("T26-3: 发行包双轨（full/lite）包含 AI_SETUP.md、register-mcp-clients.mjs 与首次启动自动注册启动器", () => {
  const outDir = makeTempDir("ps-t26-release-");
  try {
    const releaseSet = buildReleaseSet({ outDir, includeModel: false });
    for (const rel of [releaseSet.full, releaseSet.lite]) {
      const paths = rel.files.map((f) => f.path);
      assert.equal(paths.includes("AI_SETUP.md"), true);
      assert.ok(paths.includes("LICENSE"));
      assert.equal(fs.readFileSync(path.join(rel.stageDir, "LICENSE"), "utf8"), fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8"));
      assert.equal(paths.includes("scripts/register-mcp-clients.mjs"), true);
      assert.equal(paths.includes("scripts/configure-local-clients.mjs"), true);
      assert.equal(paths.includes("start.mjs"), true);
      assert.equal(rel.versionMeta.features.zeroConfigBootstrap, true);
      assert.equal(rel.versionMeta.features.aiSetupGuide, "AI_SETUP.md");

      const launcherSrc = fs.readFileSync(path.join(rel.stageDir, "start.mjs"), "utf8");
      assert.match(launcherSrc, /runFirstLaunchBootstrap/);
      assert.match(launcherSrc, /register-mcp-clients\.mjs/);
      assert.match(launcherSrc, /PROJECTSHOW_SKIP_MCP_REGISTER/);
      assert.match(launcherSrc, /\.mcp-registered\.json/);

      const check = spawnSync(process.execPath, ["--check", path.join(rel.stageDir, "start.mjs")], {
        encoding: "utf8",
      });
      assert.equal(check.status, 0, check.stderr);

      const stagePkg = JSON.parse(fs.readFileSync(path.join(rel.stageDir, "package.json"), "utf8"));
      assert.equal(stagePkg.scripts["register:mcp"], "node scripts/register-mcp-clients.mjs");
      assert.match(stagePkg.scripts.bootstrap, /register-mcp-clients\.mjs/);
    }

    const aiSetup = fs.readFileSync(path.join(REPO_ROOT, "AI_SETUP.md"), "utf8");
    for (const token of [
      "npm run register:mcp",
      "npm run bootstrap",
      "data/runtime.json",
      "data/.token",
      "/api/ai-tools/manifest",
      "/api/ai-tools/guide",
      "/api/ai-tools/call",
      "x-ps-confirm: confirm",
      "mcp-tools/mcp-server.mjs",
      "[mcp_servers.projectshow]",
    ]) {
      assert.ok(aiSetup.includes(token), `AI_SETUP.md missing ${token}`);
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.scripts["register:mcp"], "node scripts/register-mcp-clients.mjs");
    assert.match(pkg.scripts.bootstrap, /register-mcp-clients\.mjs/);

    const buildSh = fs.readFileSync(path.join(REPO_ROOT, "hosts/mac/build.sh"), "utf8");
    assert.match(buildSh, /AI_SETUP\.md/);
    assert.match(buildSh, /register-mcp-clients\.mjs/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});
