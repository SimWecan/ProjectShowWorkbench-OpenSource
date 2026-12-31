/**
 * platform/index.mjs — 跨平台原生桥（安全参数数组终端唤起 + 白名单客户端双击跳转）
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ALLOWED_URL_SCHEMES = new Set(["cursor:", "vscode:", "claude:", "https:", "http:"]);

/** 构造打开工程根目录或任务 worktree 终端的安全 spawn 参数（禁用 shell 拼接） */
export function buildTerminalSpawnSpec(targetDir, { platform = process.platform, terminalApp = "" } = {}) {
  const absDir = path.resolve(targetDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw Object.assign(new Error(`目标目录不存在: ${absDir}`), { statusCode: 400 });
  }
  if (platform === "darwin") {
    const app = terminalApp || "Terminal";
    return { bin: "open", args: ["-a", app, absDir] };
  }
  if (platform === "win32") {
    return { bin: "wt.exe", args: ["-d", absDir] };
  }
  return { bin: "x-terminal-emulator", args: ["--working-directory", absDir] };
}

/** 构造双击客户端快捷图标的安全跳转指令（按白名单校验，防命令注入） */
export function buildClientLaunchSpec(member, { platform = process.platform } = {}) {
  if (!member) throw Object.assign(new Error("member is required"), { statusCode: 400 });
  if (member.kind === "api") {
    return { action: "focus_chat", prefill: `@${member.name} ` };
  }

  const target = String(member.launchTarget || "").trim();
  if (!target) {
    throw Object.assign(new Error(`成员 ${member.name} 未配置双击跳转目标`), { statusCode: 400 });
  }

  // 安全 URL Scheme 白名单
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    const parsed = new URL(target);
    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
      throw Object.assign(new Error(`拒绝非白名单跳转协议: ${parsed.protocol}`), { statusCode: 403 });
    }
    if (platform === "darwin") return { action: "spawn", bin: "open", args: [target] };
    if (platform === "win32") return { action: "spawn", bin: "cmd.exe", args: ["/c", "start", "", target] };
    return { action: "spawn", bin: "xdg-open", args: [target] };
  }

  // 禁止 shell 元字符
  if (/[;&|`$<>]/.test(target)) {
    throw Object.assign(new Error("跳转目标包含非法控制字符"), { statusCode: 400 });
  }

  if (platform === "darwin") {
    return { action: "spawn", bin: "open", args: ["-a", target] };
  }
  if (platform === "win32") {
    return { action: "spawn", bin: "cmd.exe", args: ["/c", "start", "", target] };
  }
  return { action: "spawn", bin: target, args: [] };
}

export function executeLaunchSpec(spec, { dryRun = false } = {}) {
  if (spec.action === "focus_chat" || dryRun) {
    return { ok: true, executed: !dryRun && spec.action === "spawn", spec };
  }
  const child = spawn(spec.bin, spec.args, { detached: true, stdio: "ignore" });
  child.unref();
  return { ok: true, executed: true, pid: child.pid, spec };
}

/**
 * 构造一键精准激活指定 AI 客户端桌面窗口的安全参数数组（P2.2 精准跳窗 API）
 * - macOS: 优先使用 AppleScript `tell application "<App>" to activate` 精准前置已有窗口（URL scheme 回退 open）
 * - 严禁 shell 拼接，严格校验元字符与协议白名单
 */
export function buildFocusWindowSpec(member, { platform = process.platform, workDir = "" } = {}) {
  if (!member) throw Object.assign(new Error("member is required"), { statusCode: 400 });
  if (member.kind === "api") {
    return {
      action: "focus_console",
      mode: "focus_console",
      memberId: member.id,
      memberName: member.name,
      hint: `成员 @${member.name} 为 API 直连通道，直接在 ProjectShow 控制台查看运行态即可。`,
    };
  }

  const rawTarget = String(member.launchTarget || "").trim();
  if (!rawTarget) {
    if (workDir && fs.existsSync(workDir)) {
      const term = buildTerminalSpawnSpec(workDir, { platform });
      return { action: "spawn", ...term, mode: "terminal_fallback" };
    }
    throw Object.assign(new Error(`成员 @${member.name} 尚未配置桌面窗口目标（launchTarget）`), { statusCode: 400 });
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(rawTarget) && !/^[a-z]:[\\/]/i.test(rawTarget)) {
    let parsed;
    try {
      parsed = new URL(rawTarget);
    } catch {
      throw Object.assign(new Error(`非法的 URL 协议目标: ${rawTarget}`), { statusCode: 400 });
    }
    if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
      throw Object.assign(new Error(`拒绝非白名单跳转协议: ${parsed.protocol}`), { statusCode: 403 });
    }
    const base = buildClientLaunchSpec(member, { platform });
    return { ...base, mode: "url_scheme" };
  }

  if (/[;&|`$<>"'\\\r\n]/.test(rawTarget)) {
    throw Object.assign(new Error("窗口激活目标包含非法控制字符"), { statusCode: 400 });
  }

  if (platform === "darwin") {
    return {
      action: "spawn",
      bin: "osascript",
      args: ["-e", `tell application "${rawTarget}" to activate`],
      fallback: { bin: "open", args: ["-a", rawTarget] },
      targetApp: rawTarget,
      mode: "macos_activate",
    };
  }

  if (platform === "win32") {
    return {
      action: "spawn",
      bin: "cmd.exe",
      args: ["/c", "start", "", rawTarget],
      targetApp: rawTarget,
      mode: "win_start",
    };
  }

  return {
    action: "spawn",
    bin: rawTarget,
    args: [],
    targetApp: rawTarget,
    mode: "linux_exec",
  };
}

export function focusClientWindow(member, { dryRun = false, platform = process.platform, workDir = "" } = {}) {
  const spec = buildFocusWindowSpec(member, { platform, workDir });
  const mode = spec.mode || spec.action;
  if (spec.action !== "spawn" || dryRun) {
    return { ok: true, mode, focused: !dryRun && spec.action === "spawn", dryRun: Boolean(dryRun), spec };
  }
  const child = spawn(spec.bin, spec.args, { detached: true, stdio: "ignore" });
  child.unref();
  return { ok: true, mode, focused: true, dryRun: false, pid: child.pid, spec };
}
