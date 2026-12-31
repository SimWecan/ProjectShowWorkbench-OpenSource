import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import {
  buildDebugKeySpec,
  createVscodeBridge,
  parseLaunchJson,
  resolveWorkspaceFile,
} from "../server/ide/vscode-bridge.mjs";
import { registerApiRoutes } from "../server/routes/api.mjs";
import { createProjectVscodeControls } from "../web/console/secretary-cards.js";

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fixture(t) {
  const root = tempDir("ps-vscode-project-");
  const worktree = path.join(root, "worktree");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(worktree, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ main: "src/app.js" }), "utf8");
  fs.writeFileSync(path.join(root, "src/app.js"), "console.log('project-root');\n", "utf8");
  fs.writeFileSync(path.join(worktree, "src/app.js"), "console.log('task-wt');\n", "utf8");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const project = { id: "prj_vscode", name: "VS Code 大工程", rootPath: root };
  const orchestrator = {
    getProject(id) { return id === project.id ? project : null; },
    verifyTaskScope() {
      throw new Error("大工程级 VS Code 调试不应耦合单任务 verifyTaskScope");
    },
  };
  return { root, worktree, project, orchestrator };
}

function countingProbe(result = { available: true, cliPath: "/mock/code", version: "1.100.0" }) {
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return result;
  };
  fn.count = () => calls;
  return fn;
}

test("VS Code JSONC 读取、大工程路径门禁与 F5 参数安全", (t) => {
  const root = tempDir("ps-vscode-path-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/a.js"), "const url = 'https://example.test/a//b';\n");

  const parsed = parseLaunchJson(`{
    // 普通注释
    "version": "0.2.0",
    "configurations": [{
      "name": "https://example.test/a//b", /* 行内注释 */
      "program": "\${workspaceFolder}/src/a.js",
    },],
  }`);
  assert.equal(parsed.configurations[0].name, "https://example.test/a//b");
  assert.equal(parsed.configurations[0].program, "${workspaceFolder}/src/a.js");
  assert.throws(() => parseLaunchJson("[]"), /顶层必须为对象/);

  assert.equal(resolveWorkspaceFile(root, "src/a.js").relPath, "src/a.js");
  assert.throws(() => resolveWorkspaceFile(root, "../outside"), /越出/);
  assert.throws(() => resolveWorkspaceFile(root, path.resolve(root, "src/a.js")), /相对路径/);
  assert.throws(() => resolveWorkspaceFile(root, "src/missing.js"), /不存在/);

  const mac = buildDebugKeySpec("darwin");
  assert.equal(mac.bin, "osascript");
  assert.match(mac.args[1], /key code 96/);
  assert.equal(buildDebugKeySpec("win32").args.includes("-Command"), true);
  assert.equal(buildDebugKeySpec("linux"), null);
});

test("VS Code 探测已摘出：默认读取状态零子进程探测，大工程绑定/打开/调试仅作用于工程根目录", async (t) => {
  const { root, worktree, orchestrator } = fixture(t);
  const calls = [];
  const events = [];
  const probe = countingProbe();
  const bridge = createVscodeBridge({
    orchestrator,
    streamHub: { broadcast: (name, payload) => events.push({ name, payload }) },
    probe,
    spawnSpec: async (spec) => { calls.push(spec); return { pid: 1234 }; },
    platform: "darwin",
  });

  // 默认 status 不自动探测 code CLI，确保不拖慢派工或渲染响应
  const initial = await bridge.status("prj_vscode");
  assert.equal(initial.scope, "project");
  assert.equal(initial.enabled, false);
  assert.equal(initial.probed, false);
  assert.equal(initial.available, null);
  assert.equal(probe.count(), 0);

  // 未启用绑定时拒绝打开/调试
  await assert.rejects(() => bridge.openProject("prj_vscode", {}), (error) => error.code === "VSCODE_NOT_ENABLED");
  assert.equal(calls.length, 0);

  // 独立按需探测接口才会执行 probe
  const probed = await bridge.probeProject("prj_vscode");
  assert.equal(probed.probed, true);
  assert.equal(probed.available, true);
  assert.equal(probed.version, "1.100.0");

  // 绑定大工程并持久化至 root/.vscode/projectshow.json
  const enabled = await bridge.setEnabled("prj_vscode", true);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.available, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".vscode/projectshow.json"), "utf8")).enabled, true);

  // 重启后读取绑定状态依然零探测
  const restartedProbe = countingProbe();
  const restarted = createVscodeBridge({ orchestrator, probe: restartedProbe });
  const restoredStatus = await restarted.status("prj_vscode");
  assert.equal(restoredStatus.enabled, true);
  assert.equal(restoredStatus.probed, false);
  assert.equal(restartedProbe.count(), 0);

  // 大工程打开整个工程根目录及可选相对文件（绝不越界，绝不指向子任务 worktree）
  const openedWhole = await bridge.openProject("prj_vscode", {});
  assert.equal(openedWhole.scope, "project");
  assert.equal(openedWhole.action, "open_workspace");
  assert.equal(calls.at(-1).args[0], path.resolve(root));

  const openedFile = await bridge.openProject("prj_vscode", { path: "src/app.js", line: 7, column: 3 });
  assert.equal(openedFile.action, "goto");
  assert.equal(calls.at(-1).args[1], `${path.join(path.resolve(root), "src/app.js")}:7:3`);
  await assert.rejects(() => bridge.openProject("prj_vscode", { path: "../secret" }), /越出/);

  // 干跑不写入大工程 launch.json
  const dryRun = await bridge.debugProject("prj_vscode", { dryRun: true });
  assert.equal(dryRun.scope, "project");
  assert.equal(dryRun.launch.wouldCreate, true);
  assert.equal(fs.existsSync(path.join(root, ".vscode/launch.json")), false);

  // 正式大工程调试：在 project.rootPath 生成 launch.json，绝不写入子任务 worktree，也不发射 task.updated
  const debugged = await bridge.debugProject("prj_vscode", {});
  assert.equal(fs.existsSync(path.join(root, ".vscode/launch.json")), true);
  assert.equal(fs.existsSync(path.join(worktree, ".vscode/launch.json")), false);
  const launch = JSON.parse(fs.readFileSync(path.join(root, ".vscode/launch.json"), "utf8"));
  assert.equal(launch.configurations[0].program, "${workspaceFolder}/src/app.js");
  assert.equal(debugged.launch.created, true);
  assert.equal(debugged.debugTriggered, true);
  assert.ok(events.some((event) => event.name === "ide.vscode" && event.payload.scope === "project" && event.payload.action === "debug"));
  assert.equal(events.some((event) => event.name === "task.updated"), false);

  // 单任务级接口全部明确拒绝（410 VSCODE_PROJECT_SCOPE_ONLY）
  for (const fn of [() => bridge.taskStatus("t1"), () => bridge.open("t1"), () => bridge.diff("t1"), () => bridge.debug("t1")]) {
    await assert.rejects(fn, (error) => error.statusCode === 410 && error.code === "VSCODE_PROJECT_SCOPE_ONLY");
  }

  await bridge.setEnabled("prj_vscode", false);
  await assert.rejects(() => bridge.debugProject("prj_vscode", {}), (error) => error.code === "VSCODE_NOT_ENABLED");
});

test("无 CLI 时不能绑定，干跑不执行本机命令", async (t) => {
  const { orchestrator } = fixture(t);
  let spawns = 0;
  const bridge = createVscodeBridge({
    orchestrator,
    probe: async () => ({ available: false, reason: "missing" }),
    spawnSpec: async () => { spawns += 1; },
  });
  await assert.rejects(() => bridge.setEnabled("prj_vscode", true), (error) => {
    return error.statusCode === 503 && error.code === "VSCODE_CLI_NOT_FOUND";
  });
  assert.equal(spawns, 0);
});

test("REST 路由仅暴露大工程级 VS Code 探测/绑定/打开/调试，单任务旧路由返回 410 且不触发探测", async (t) => {
  const { orchestrator } = fixture(t);
  const routes = new Map();
  const router = {};
  for (const method of ["get", "post", "put", "patch", "delete"]) {
    router[method] = (route, handler) => routes.set(`${method.toUpperCase()} ${route}`, handler);
  }
  const probe = countingProbe();
  const bridge = createVscodeBridge({
    orchestrator,
    probe,
    spawnSpec: async () => ({}),
    platform: "darwin",
  });
  registerApiRoutes(router, { orchestrator, streamHub: { broadcast() {} }, vscodeBridge: bridge });

  async function invoke(method, route, { id = "prj_vscode", body, query = "" } = {}) {
    const handler = routes.get(`${method} ${route}`);
    assert.equal(typeof handler, "function", `${method} ${route}`);
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    const res = {
      status: 0,
      writableEnded: false,
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(text) { this.body = text; this.writableEnded = true; },
    };
    await handler(req, res, { id }, new URL(`http://localhost/api${query}`));
    return { status: res.status, data: JSON.parse(res.body) };
  }

  // 默认 GET 不探测 CLI
  let result = await invoke("GET", "/api/projects/:id/vscode");
  assert.equal(result.status, 200);
  assert.equal(result.data.probed, false);
  assert.equal(probe.count(), 0);

  // 旧单任务路由一律返回 410 且不触发探测
  for (const [m, r] of [
    ["GET", "/api/tasks/:id/vscode"],
    ["POST", "/api/tasks/:id/vscode/open"],
    ["POST", "/api/tasks/:id/vscode/diff"],
    ["POST", "/api/tasks/:id/vscode/debug"],
  ]) {
    const blocked = await invoke(m, r, { id: "task_any", body: {} });
    assert.equal(blocked.status, 410);
    assert.equal(blocked.data.code, "VSCODE_PROJECT_SCOPE_ONLY");
  }
  assert.equal(probe.count(), 0);

  // 显式按需探测
  result = await invoke("POST", "/api/projects/:id/vscode/probe", { body: {} });
  assert.equal(result.status, 200);
  assert.equal(result.data.probed, true);
  assert.equal(result.data.available, true);
  assert.equal(probe.count(), 1);

  // 未绑定时打开大工程报错 409
  result = await invoke("POST", "/api/projects/:id/vscode/open", { body: {} });
  assert.equal(result.status, 409);
  assert.equal(result.data.code, "VSCODE_NOT_ENABLED");

  // 绑定大工程后可打开与干跑调试
  result = await invoke("POST", "/api/projects/:id/vscode/binding", { body: { enabled: true } });
  assert.equal(result.status, 200);
  assert.equal(result.data.enabled, true);

  result = await invoke("POST", "/api/projects/:id/vscode/open", { body: { path: "src/app.js" } });
  assert.equal(result.status, 200);
  assert.equal(result.data.action, "goto");

  result = await invoke("POST", "/api/projects/:id/vscode/debug", { body: { dryRun: true } });
  assert.equal(result.status, 200);
  assert.equal(result.data.action, "debug");
  assert.equal(result.data.dryRun, true);
});

test("前端契约：任务卡与派工路径彻底移除 VS Code 探测，大工程调试入口按需加载", async (t) => {
  function element() {
    const listeners = new Map();
    const classes = new Set();
    return {
      children: [], dataset: {}, disabled: false, textContent: "", className: "",
      classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(child) { this.children.push(child); },
      addEventListener(type, fn) { listeners.set(type, fn); },
      click() { return listeners.get("click")?.(); },
    };
  }
  const previousDocument = globalThis.document;
  globalThis.document = { createElement: element };
  t.after(() => { globalThis.document = previousDocument; });

  const requests = [];
  const statuses = [];
  const api = async (method, url, body) => {
    requests.push({ method, url, body });
    if (method === "GET") {
      return {
        scope: "project", enabled: true, probed: false, available: null,
        rootPath: "/mock/repo", launch: { exists: false, configurations: [] },
      };
    }
    if (url.endsWith("/probe")) return { scope: "project", enabled: true, probed: true, available: true, version: "1.100.0" };
    if (url.endsWith("/debug")) return { manualHint: "已为整个大工程请求启动调试。", launch: { created: true } };
    return { rootPath: "/mock/repo" };
  };
  const controls = createProjectVscodeControls({
    project: { id: "prj_vscode", name: "大工程", rootPath: "/mock/repo" },
    api,
    setStatus: (message) => statuses.push(message),
  });
  await new Promise((resolve) => setImmediate(resolve));
  // 初始打开仅调用无刷新 GET，不主动探测 CLI
  assert.deepEqual(requests, [{ method: "GET", url: "/api/projects/prj_vscode/vscode", body: undefined }]);
  assert.match(controls.children[0].children[1].textContent, /未探测 CLI/);

  const buttons = new Map(controls.children[2].children.map((item) => [item.dataset.ideAction, item]));
  await buttons.get("probe").click();
  await buttons.get("open").click();
  await buttons.get("debug").click();
  assert.deepEqual(requests.filter((item) => item.method === "POST").map((item) => item.url), [
    "/api/projects/prj_vscode/vscode/probe",
    "/api/projects/prj_vscode/vscode/open",
    "/api/projects/prj_vscode/vscode/debug",
  ]);
  assert.equal(statuses.at(-1), "已为整个大工程请求启动调试。");

  const main = fs.readFileSync(path.join(process.cwd(), "web/console/main.js"), "utf8");
  const html = fs.readFileSync(path.join(process.cwd(), "web/console.html"), "utf8");
  assert.equal(main.includes("createVscodeTaskControls"), false, "单任务卡片与审核卡不得挂载 VS Code 探测控件");
  assert.equal(main.includes('es.addEventListener("ide.vscode"'), false, "ide.vscode 事件不得触发整个任务板重绘");
  assert.match(main, /openProjectVscodeDialog/);
  assert.match(html, /id="btn-project-vscode"/);
});
