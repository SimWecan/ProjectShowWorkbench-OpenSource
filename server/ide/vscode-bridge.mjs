/**
 * 可选的本机 VS Code 桥接。
 * 默认不绑定任何工程；所有 CLI 调用均使用可执行文件 + 参数数组，不经过 shell。
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BINDING_REL_PATH = ".vscode/projectshow.json";
const LAUNCH_REL_PATH = ".vscode/launch.json";
const DETECTION_TTL_MS = 5 * 60_000;

function httpError(message, statusCode = 400, code = "VSCODE_BRIDGE_ERROR") {
  return Object.assign(new Error(message), { statusCode, code });
}

function execAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf8", windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

export async function detectVscodeCli({ platform = process.platform, env = process.env } = {}) {
  const candidates = [
    String(env.PROJECTSHOW_VSCODE_CLI || "").trim(),
    platform === "win32" ? "code.cmd" : "code",
    ...(platform === "darwin"
      ? ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"]
      : []),
  ].filter(Boolean);

  for (const cliPath of [...new Set(candidates)]) {
    try {
      const { stdout } = await execAsync(cliPath, ["--version"], { timeout: 2_000, maxBuffer: 64 * 1024 });
      return {
        available: true,
        cliPath,
        version: String(stdout).split(/\r?\n/, 1)[0].trim() || "unknown",
      };
    } catch {}
  }
  return {
    available: false,
    cliPath: null,
    version: null,
    reason: "未检测到 VS Code code CLI，可在 VS Code 中安装 Shell Command 后重试。",
  };
}

/** 读取 VS Code 常用的 JSONC（注释与尾逗号），不接受非对象配置。 */
export function parseLaunchJson(source) {
  const input = String(source || "");
  let withoutComments = "";
  let inString = false;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (lineComment) {
      if (ch === "\n" || ch === "\r") {
        lineComment = false;
        withoutComments += ch;
      }
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        i += 1;
      } else if (ch === "\n" || ch === "\r") {
        withoutComments += ch;
      }
      continue;
    }
    if (inString) {
      withoutComments += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
    } else if (ch === "/" && next === "/") {
      lineComment = true;
      i += 1;
    } else if (ch === "/" && next === "*") {
      blockComment = true;
      i += 1;
    } else {
      withoutComments += ch;
    }
  }

  let clean = "";
  inString = false;
  escaped = false;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i];
    if (inString) {
      clean += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (/\s/.test(withoutComments[j] || "")) j += 1;
      if (withoutComments[j] === "}" || withoutComments[j] === "]") continue;
    }
    clean += ch;
  }

  try {
    const parsed = JSON.parse(clean);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("launch.json 顶层必须为对象");
    }
    if (parsed.configurations !== undefined && !Array.isArray(parsed.configurations)) {
      throw new Error("launch.json configurations 必须为数组");
    }
    return parsed;
  } catch (error) {
    throw httpError(`无法解析 .vscode/launch.json：${error.message}`, 400, "VSCODE_LAUNCH_INVALID");
  }
}

/** 将用户相对路径限制在实际工程或任务 Worktree 内。 */
export function resolveWorkspaceFile(workDir, relPath, { allowMissing = false } = {}) {
  const rawRoot = String(workDir || "").trim();
  const root = rawRoot ? path.resolve(rawRoot) : "";
  const rel = String(relPath || "").trim();
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw httpError("VS Code 目标工作目录不存在", 400, "VSCODE_WORKDIR_INVALID");
  }
  if (!rel || rel.includes("\0") || path.isAbsolute(rel)) {
    throw httpError("文件路径必须是工作区内的相对路径", 400, "VSCODE_PATH_INVALID");
  }
  const absolute = path.resolve(root, rel);
  const relative = path.relative(root, absolute);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw httpError("文件路径越出当前工作区", 403, "VSCODE_PATH_OUTSIDE");
  }
  if (!allowMissing && (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile())) {
    throw httpError(`目标文件不存在：${rel}`, 404, "VSCODE_FILE_NOT_FOUND");
  }
  return { absolute, relPath: relative.split(path.sep).join("/") };
}

function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, filePath);
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch {}
  }
}

function readBinding(project) {
  const filePath = path.join(project.rootPath, BINDING_REL_PATH);
  if (!fs.existsSync(filePath)) return { enabled: false, updatedAt: null };
  try {
    const value = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return { enabled: value.enabled === true, updatedAt: value.updatedAt || null };
  } catch {
    return { enabled: false, updatedAt: null, warning: "绑定配置无效，已按未启用处理。" };
  }
}

function launchSummary(launch) {
  return {
    path: LAUNCH_REL_PATH,
    exists: Boolean(launch.exists),
    created: Boolean(launch.created),
    wouldCreate: Boolean(launch.wouldCreate),
    configurations: (launch.config?.configurations || []).map((item) => ({
      name: String(item?.name || "未命名配置"),
      type: String(item?.type || ""),
      request: String(item?.request || ""),
    })),
  };
}

function readLaunch(workDir) {
  const target = resolveWorkspaceFile(workDir, LAUNCH_REL_PATH, { allowMissing: true });
  if (!fs.existsSync(target.absolute)) return { exists: false, config: null };
  if (fs.statSync(target.absolute).size > 1024 * 1024) {
    throw httpError("launch.json 超过 1 MiB 读取限制", 413, "VSCODE_LAUNCH_TOO_LARGE");
  }
  return { exists: true, config: parseLaunchJson(fs.readFileSync(target.absolute, "utf8")) };
}

function defaultLaunchConfig(workDir, { program = "", name = "" } = {}) {
  let selectedProgram = String(program || "").trim();
  if (!selectedProgram) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(workDir, "package.json"), "utf8"));
      selectedProgram = String(pkg.main || "").trim();
    } catch {}
  }
  if (!selectedProgram) {
    selectedProgram = fs.existsSync(path.join(workDir, "server/index.mjs"))
      ? "server/index.mjs"
      : "index.js";
  }
  const target = resolveWorkspaceFile(workDir, selectedProgram, { allowMissing: true });
  const configName = String(name || "").trim().slice(0, 80) || "ProjectShow · 调试当前工程";
  return {
    version: "0.2.0",
    configurations: [{
      type: "node",
      request: "launch",
      name: configName,
      program: `\${workspaceFolder}/${target.relPath}`,
      cwd: "${workspaceFolder}",
      console: "integratedTerminal",
      skipFiles: ["<node_internals>/**"],
    }],
  };
}

function ensureLaunch(workDir, options = {}, { write = true } = {}) {
  const existing = readLaunch(workDir);
  if (existing.exists) return { ...existing, created: false };
  const config = defaultLaunchConfig(workDir, options);
  if (!write) return { exists: false, created: false, wouldCreate: true, config };
  atomicWriteJson(path.join(workDir, LAUNCH_REL_PATH), config);
  return { exists: true, created: true, config };
}

export function buildDebugKeySpec(platform = process.platform) {
  if (platform === "darwin") {
    return {
      bin: "osascript",
      args: ["-e", 'tell application "Visual Studio Code" to activate\ndelay 1\ntell application "System Events" to key code 96'],
      action: "start_debug_f5",
    };
  }
  if (platform === "win32") {
    return {
      bin: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", "$w=New-Object -ComObject wscript.shell; $w.AppActivate('Visual Studio Code'); Start-Sleep -Milliseconds 800; $w.SendKeys('{F5}')"],
      action: "start_debug_f5",
    };
  }
  return null;
}

async function defaultSpawnSpec(spec) {
  let pid = null;
  await new Promise((resolve, reject) => {
    const child = spawn(spec.bin, spec.args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => {
      pid = child.pid || null;
      child.unref();
      resolve();
    });
  });
  return { pid };
}

async function defaultGitShow({ workDir, baseCommit, relPath }) {
  const { stdout } = await execAsync("git", ["show", `${baseCommit}:${relPath}`], {
    cwd: workDir,
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

export function createVscodeBridge({
  orchestrator,
  streamHub,
  dryRunLaunch = false,
  platform = process.platform,
  env = process.env,
  probe,
  spawnSpec = defaultSpawnSpec,
  gitShow = defaultGitShow,
} = {}) {
  if (!orchestrator) throw new Error("createVscodeBridge requires orchestrator");
  let detectionCache = null;

  function cachedDetection() {
    if (detectionCache && Date.now() - detectionCache.at < DETECTION_TTL_MS) {
      return { probed: true, ...detectionCache.value };
    }
    return {
      probed: false,
      available: null,
      cliPath: null,
      version: null,
      reason: "尚未探测本机 VS Code CLI（已摘出自动探测以保障派工响应，可点击「探测 VS Code」按需检查）。",
    };
  }

  async function detect(refresh = false) {
    if (!refresh && detectionCache && Date.now() - detectionCache.at < DETECTION_TTL_MS) {
      return { probed: true, ...detectionCache.value };
    }
    const value = await (probe ? probe() : detectVscodeCli({ platform, env }));
    detectionCache = { at: Date.now(), value };
    return { probed: true, ...value };
  }

  function requireProject(projectId) {
    const project = orchestrator.getProject(projectId);
    if (!project?.rootPath) throw httpError(`工程不存在：${projectId}`, 404, "PROJECT_NOT_FOUND");
    return project;
  }

  function readProjectLaunchSummary(rootPath) {
    try {
      return launchSummary(readLaunch(rootPath));
    } catch (error) {
      return { path: LAUNCH_REL_PATH, exists: true, error: error.message, configurations: [] };
    }
  }

  /** 读取大工程级 VS Code 状态；默认不触发 CLI 子进程探测，仅在显式 probeCli/refresh 时按需探测。 */
  async function status(projectId, { probeCli = false, refresh = false } = {}) {
    const project = requireProject(projectId);
    const binding = readBinding(project);
    const detected = (probeCli || refresh) ? await detect(refresh) : cachedDetection();
    const launch = readProjectLaunchSummary(project.rootPath);
    return {
      ide: "vscode",
      scope: "project",
      projectId: project.id,
      projectName: project.name || project.id,
      rootPath: path.resolve(project.rootPath),
      enabled: binding.enabled,
      binding,
      launch,
      ...detected,
    };
  }

  /** 独立的按需探测入口：仅由用户显式触发，绝不挂载在任务卡或派工路径上。 */
  async function probeProject(projectId) {
    return status(projectId, { probeCli: true, refresh: true });
  }

  async function setEnabled(projectId, enabled) {
    if (typeof enabled !== "boolean") {
      throw httpError("enabled 必须为布尔值", 400, "VSCODE_ENABLED_INVALID");
    }
    const project = requireProject(projectId);
    if (enabled) {
      const detected = await detect(true);
      if (!detected.available) {
        throw httpError(detected.reason || "未检测到 VS Code code CLI", 503, "VSCODE_CLI_NOT_FOUND");
      }
    }
    const binding = { enabled, updatedAt: new Date().toISOString() };
    atomicWriteJson(path.join(project.rootPath, BINDING_REL_PATH), binding);
    streamHub?.broadcast("ide.vscode", { projectId: project.id, scope: "project", action: "binding", enabled });
    return status(projectId, { probeCli: enabled, refresh: false });
  }

  async function requireProjectEnabled(projectId, refresh = false) {
    const project = requireProject(projectId);
    const rootPath = path.resolve(project.rootPath);
    if (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) {
      throw httpError("工程根目录不存在", 400, "VSCODE_WORKDIR_INVALID");
    }
    const current = await status(project.id, { probeCli: true, refresh });
    if (!current.enabled) {
      throw httpError("当前大工程尚未启用 VS Code 绑定", 409, "VSCODE_NOT_ENABLED");
    }
    if (!current.available) {
      throw httpError(current.reason || "未检测到 VS Code code CLI", 503, "VSCODE_CLI_NOT_FOUND");
    }
    return { project, workDir: rootPath, status: current };
  }

  async function runActions(actions, dryRun) {
    if (dryRun) return [];
    const launched = [];
    for (const spec of actions) launched.push(await spawnSpec(spec));
    return launched;
  }

  function broadcastProject(project, action, extra = {}) {
    streamHub?.broadcast("ide.vscode", {
      projectId: project.id,
      scope: "project",
      action,
      ...extra,
    });
  }

  async function openProject(projectId, body = {}) {
    const target = await requireProjectEnabled(projectId);
    const actions = [{ bin: target.status.cliPath, args: [target.workDir], action: "open_workspace" }];
    let openedFile = null;
    const line = Number.isInteger(body.line) && body.line > 0 ? Math.min(body.line, 1_000_000) : 1;
    const column = Number.isInteger(body.column) && body.column > 0 ? Math.min(body.column, 10_000) : 1;
    if (typeof body.path === "string" && body.path.trim()) {
      openedFile = resolveWorkspaceFile(target.workDir, body.path);
      actions.push({ bin: target.status.cliPath, args: ["--goto", `${openedFile.absolute}:${line}:${column}`], action: "goto" });
    }
    const dryRun = Boolean(dryRunLaunch || body.dryRun);
    await runActions(actions, dryRun);
    broadcastProject(target.project, openedFile ? "goto" : "open_workspace", openedFile ? { path: openedFile.relPath } : {});
    return {
      scope: "project",
      projectId: target.project.id,
      rootPath: target.workDir,
      action: openedFile ? "goto" : "open_workspace",
      path: openedFile?.relPath || null,
      line: openedFile ? line : null,
      column: openedFile ? column : null,
      dryRun,
      executed: !dryRun,
      actions,
    };
  }

  async function debugProject(projectId, body = {}) {
    const target = await requireProjectEnabled(projectId);
    const dryRun = Boolean(dryRunLaunch || body.dryRun);
    const launch = ensureLaunch(target.workDir, {
      program: body.program,
      name: body.name || `ProjectShow · 调试 ${target.project.name || target.project.id}`,
    }, { write: !dryRun });
    const launchPath = path.join(target.workDir, LAUNCH_REL_PATH);
    const actions = [
      { bin: target.status.cliPath, args: [target.workDir], action: "open_workspace" },
      { bin: target.status.cliPath, args: ["--goto", `${launchPath}:1:1`], action: "open_launch" },
    ];
    const keySpec = buildDebugKeySpec(platform);
    if (keySpec) actions.push(keySpec);
    await runActions(actions, dryRun);
    broadcastProject(target.project, "debug", { created: launch.created, path: LAUNCH_REL_PATH });
    return {
      scope: "project",
      projectId: target.project.id,
      rootPath: target.workDir,
      action: "debug",
      launch: launchSummary(launch),
      dryRun,
      executed: !dryRun,
      debugTriggered: !dryRun && Boolean(keySpec),
      manualHint: dryRun
        ? "干跑完成：未写入大工程配置、未唤起 VS Code。"
        : (keySpec ? "已为整个大工程请求 VS Code 启动调试；macOS 可能要求辅助功能权限。" : "已打开大工程 launch.json，请在 VS Code 中按 F5 启动调试。"),
      actions,
    };
  }

  function rejectTaskScoped() {
    throw httpError(
      "VS Code 调试场景仅限整个大工程，不支持单个子任务工作区；请改用大工程级 /api/projects/:id/vscode* 入口。",
      410,
      "VSCODE_PROJECT_SCOPE_ONLY"
    );
  }

  return {
    status,
    probeProject,
    setEnabled,
    openProject,
    debugProject,
    taskStatus: async () => rejectTaskScoped(),
    open: async () => rejectTaskScoped(),
    diff: async () => rejectTaskScoped(),
    debug: async () => rejectTaskScoped(),
  };
}
