import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createApp } from "../server/app.mjs";
import {
  loadExtAiEnabled,
  saveExtAiEnabled,
  buildExtAiPrompt,
  probeExtAiStatus,
  mountExtAiConfig,
} from "../web/console/ai-config-panel.js";
import { detectCodeLang, tokenizeLineByLang } from "../web/console/syntax-highlight.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpJson(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method,
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: "close",
          ...(payload !== null
            ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = text;
          }
          resolve({ status: res.statusCode, text, data });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function createMockDom() {
  const byIdMap = new Map();
  class MockEl {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.dataset = {};
      this.attrs = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this._id = "";
    }
    get id() {
      return this._id;
    }
    set id(val) {
      this._id = val;
      if (val) byIdMap.set(val, this);
    }
    get firstChild() {
      return this.children[0] || null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentNode = this;
        this.children.push(n);
      }
    }
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.get(k);
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    click() {
      for (const fn of this.listeners.get("click") || []) fn();
    }
  }

  const doc = {
    createElement: (tag) => new MockEl(tag),
    getElementById: (id) => byIdMap.get(id) || null,
  };
  const topbar = doc.createElement("div");
  const openSettingsBtn = doc.createElement("button");
  openSettingsBtn.id = "btn-open-settings";
  topbar.append(openSettingsBtn);

  const clientsPane = doc.createElement("div");
  clientsPane.id = "settings-pane-clients";
  const existingSection = doc.createElement("div");
  clientsPane.append(existingSection);

  return { doc, topbar, clientsPane };
}

test("T27-1: 控制台与设置页「让外部 AI 配置」面板状态探测、引导词一键复制与本地工具开关", async () => {
  const storeMap = new Map();
  const storage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
  };

  assert.equal(loadExtAiEnabled(storage), true);
  assert.equal(saveExtAiEnabled(false, storage), false);
  assert.equal(loadExtAiEnabled(storage), false);
  assert.equal(saveExtAiEnabled(true, storage), true);

  const prompt = buildExtAiPrompt({ origin: "http://127.0.0.1:7902", enabled: true, tools: 15 });
  assert.match(prompt, /127\.0\.0\.1:7902/);
  assert.match(prompt, /AI_SETUP\.md/);
  assert.match(prompt, /data\/runtime\.json/);
  assert.match(prompt, /data\/\.token/);
  assert.match(prompt, /\/api\/ai-tools\/manifest/);

  // probeExtAiStatus：优先 /api/ai-tools/manifest，降级 /health，离线返回 ready=false
  const stManifest = await probeExtAiStatus(async (u) =>
    u === "/api/ai-tools/manifest" ? { ok: true, json: async () => ({ count: 15 }) } : { ok: false }
  );
  assert.deepEqual(stManifest, { ready: true, mode: "manifest", tools: 15 });

  const stHealth = await probeExtAiStatus(async (u) =>
    u === "/health" ? { ok: true, json: async () => ({ ok: true }) } : { ok: false }
  );
  assert.deepEqual(stHealth, { ready: true, mode: "health", tools: 0 });

  const stOffline = await probeExtAiStatus(async () => {
    throw new Error("offline");
  });
  assert.equal(stOffline.ready, false);

  // DOM 挂载与交互：顶栏入口、设置页卡片、开关切换、一键复制引导词
  const { doc } = createMockDom();
  let openedClients = 0;
  let copiedText = "";
  const statusMsgs = [];
  const panel = mountExtAiConfig({
    openClients: () => {
      openedClients += 1;
    },
    setStatus: (m) => statusMsgs.push(m),
    fetchFn: async (u) =>
      u === "/api/ai-tools/manifest" ? { ok: true, json: async () => ({ count: 15 }) } : { ok: false },
    storage,
    clipboard: {
      writeText: async (t) => {
        copiedText = t;
      },
    },
    doc,
  });
  await panel.refresh();

  const topBtn = doc.getElementById("btn-ext-ai-cfg");
  const card = doc.getElementById("ext-ai-card");
  const badge = doc.getElementById("ext-ai-status");
  const toggleBtn = doc.getElementById("ext-ai-toggle");
  const copyBtn = doc.getElementById("btn-copy-ext-ai");
  assert.ok(topBtn && card && badge && toggleBtn && copyBtn);
  assert.equal(badge.textContent, "已就绪 · 15");
  assert.equal(toggleBtn.getAttribute("aria-checked"), "true");

  topBtn.click();
  assert.equal(openedClients, 1);

  toggleBtn.click();
  assert.equal(loadExtAiEnabled(storage), false);
  assert.equal(toggleBtn.getAttribute("aria-checked"), "false");
  assert.equal(badge.textContent, "已暂停");

  toggleBtn.click();
  assert.equal(loadExtAiEnabled(storage), true);
  assert.equal(badge.textContent, "已就绪 · 15");

  await panel.copyPrompt();
  assert.match(copiedText, /AI_SETUP\.md/);
  assert.ok(statusMsgs.some((m) => m.includes("已复制")));

  // 确认 console 入口与样式接线，及 syntax-highlight 重构后词法输出保持准确
  const mainJs = fs.readFileSync(path.join(REPO_ROOT, "web/console/main.js"), "utf8");
  const css = fs.readFileSync(path.join(REPO_ROOT, "web/console/ui-polish.css"), "utf8");
  assert.match(mainJs, /\/web\/console\/ai-config-panel\.js/);
  assert.match(css, /\.ext-ai-card/);

  assert.equal(detectCodeLang(".mjs").id, "js");
  const jsToks = tokenizeLineByLang("const x = /* hi */ 42;", "js", {});
  assert.ok(jsToks.some((t) => t.cls === "tok-cmt" && t.text === "/* hi */"));
  assert.ok(jsToks.some((t) => t.cls === "tok-num" && t.text === "42"));
});

test("T27-2: 端到端全链路验收——外部 AI 自动注册工程、探测并添加成员、真实协议握手与 MCP 连通", async () => {
  const dataDir = makeTempDir("ps-t27-e2e-data-");
  const projDir = makeTempDir("ps-t27-e2e-proj-");
  fs.writeFileSync(path.join(projDir, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["init", "-b", "main"], { cwd: projDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "TestBot"], { cwd: projDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: projDir, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: projDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: projDir, stdio: "ignore" });

  const app = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true });

  try {
    const { port, token } = await app.start();
    const auth = { "x-ps-token": token };

    // 1. 健康检查与自描述端点探测（兼容 T24 合入前后）
    const health = await httpJson(port, "GET", "/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.pid, process.pid);

    const manifestProbe = await httpJson(port, "GET", "/api/ai-tools/manifest", { headers: auth });
    const hasAiToolsApi = manifestProbe.status === 200 && manifestProbe.data?.ok === true;
    if (hasAiToolsApi) {
      const guide = await httpJson(port, "GET", "/api/ai-tools/guide", { headers: auth });
      assert.equal(guide.status, 200);
      assert.equal(guide.data.ok, true);
    }

    // 2. 外部 AI 幂等注册本机工程
    const reg1 = await httpJson(port, "POST", "/api/projects", {
      headers: auth,
      body: { name: "E2EExternalRepo", rootPath: projDir, defaultBranch: "main" },
    });
    assert.equal(reg1.status, 201);
    assert.equal(reg1.data.ok, true);
    assert.equal(reg1.data.deduplicated, false);

    const reg2 = await httpJson(port, "POST", "/api/projects", {
      headers: auth,
      body: { name: "E2EExternalRepo", rootPath: projDir, defaultBranch: "main" },
    });
    assert.equal(reg2.status, 200);
    assert.equal(reg2.data.deduplicated, true);
    assert.equal(reg2.data.project.id, reg1.data.project.id);

    const listProj = await httpJson(port, "GET", "/api/projects", { headers: auth });
    assert.equal(listProj.status, 200);
    const registeredProj = listProj.data.projects.find((p) => p.id === reg1.data.project.id);
    assert.ok(registeredProj);
    assert.equal(registeredProj.available, true);

    // 3. 本地客户端探测（合入 T25 后联动验证 client-detector）+ 外部 AI 添加 CLI 与 API 成员
    const detectorPath = path.join(REPO_ROOT, "server/platform/client-detector.mjs");
    if (fs.existsSync(detectorPath)) {
      const { discoverLocalClientsSummary } = await import(pathToFileURL(detectorPath).href);
      const summary = discoverLocalClientsSummary({ includeMissing: true });
      assert.equal(summary.ok, true);
      assert.ok(summary.totalCandidates >= 3);
    }

    const cliAdd = await httpJson(port, "POST", "/api/members", {
      headers: auth,
      body: {
        name: "ExternalNodeCLI",
        kind: "cli",
        tier: "L3 CLI",
        role: "executor",
        cliCommand: process.execPath,
      },
    });
    assert.equal(cliAdd.status, 201);
    const cliMemberId = cliAdd.data.member.id;

    // 幂等更新成员角色
    const cliPatch = await httpJson(port, "PATCH", `/api/members/${encodeURIComponent(cliMemberId)}`, {
      headers: auth,
      body: { name: "ExternalNodeCLI", kind: "cli", cliCommand: process.execPath, role: "planner" },
    });
    assert.equal(cliPatch.status, 200);
    assert.equal(cliPatch.data.member.role, "planner");

    // 添加 API 成员并校验明文密钥绝不泄露到响应体、快照或审计日志
    const syntheticKey = ["sk", "e2e", "verifykey9988776655"].join("-");
    const apiAdd = await httpJson(port, "POST", "/api/members", {
      headers: auth,
      body: {
        name: "ExternalApiBot",
        kind: "api",
        provider: "deepseek",
        model: "deepseek-chat",
        baseUrl: "http://127.0.0.1:1",
        apiKey: syntheticKey,
      },
    });
    assert.equal(apiAdd.status, 201);
    assert.equal(apiAdd.data.member.hasSecret, true);
    assert.match(apiAdd.data.member.keyPreview, /\*\*\*\*/);
    assert.equal(apiAdd.text.includes(syntheticKey), false);

    const snapshotRaw = fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8");
    const eventsRaw = fs.readFileSync(path.join(dataDir, "events.ndjson"), "utf8");
    assert.equal(snapshotRaw.includes(syntheticKey), false);
    assert.equal(eventsRaw.includes(syntheticKey), false);

    // 4. 真实协议握手校验（单成员 + 全量诊断）
    const hsSingle = await httpJson(port, "POST", `/api/members/${encodeURIComponent(cliMemberId)}/handshake`, {
      headers: auth,
      body: { timeoutMs: 3000 },
    });
    assert.equal(hsSingle.status, 200);
    assert.equal(hsSingle.data.ok, true);
    assert.equal(hsSingle.data.handshake.ok, true);
    assert.equal(typeof hsSingle.data.handshake.latencyMs, "number");

    const hsAll = await httpJson(port, "POST", "/api/diagnostics/handshake", {
      headers: auth,
      body: { timeoutMs: 1500 },
    });
    assert.equal(hsAll.status, 200);
    assert.equal(hsAll.data.ok, true);
    assert.equal(hsAll.data.results[cliMemberId].ok, true);

    // 5. MCP Stdio Server 真实子进程 JSON-RPC 2.0 握手验证
    const mcpRes = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(REPO_ROOT, "mcp-tools/mcp-server.mjs")], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PROJECTSHOW_URL: `http://127.0.0.1:${port}`,
          PROJECTSHOW_TOKEN: token,
          PROJECTSHOW_DATA_DIR: dataDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let buf = "";
      const byId = new Map();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("MCP handshake timeout"));
      }, 6000);
      child.stdout.on("data", (c) => {
        buf += c.toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id !== undefined) byId.set(msg.id, msg);
          if (byId.has(1) && byId.has(2)) {
            clearTimeout(timer);
            child.kill("SIGTERM");
            resolve({ init: byId.get(1), list: byId.get(2) });
          }
        }
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    });
    assert.equal(mcpRes.init.result.serverInfo.name, "projectshow-mcp");
    assert.ok(Array.isArray(mcpRes.list.result.tools) && mcpRes.list.result.tools.length >= 5);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});
