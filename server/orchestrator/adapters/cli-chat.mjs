/**
 * orchestrator/adapters/cli-chat.mjs — L3 本地 CLI 客户端真实非交互对话调用器（零依赖、参数数组防注入）
 * 支持真实本机已安装的 agy (Antigravity)、codex (Codex)、dsh (DeepSeek-Harness)、claude、gemini CLI
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { scrubSecrets } from "../../core/protocol.mjs";

const MAX_CAPTURE_BYTES = 256 * 1024;
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function stripAnsi(text) {
  return String(text || "").replace(ANSI_RE, "");
}

function cleanStderrNoise(stderr) {
  return stripAnsi(stderr)
    .split(/\r?\n/)
    .filter((line) => !line.includes("codesign_util.cc") && !line.includes("could not create PATH aliases"))
    .join("\n")
    .trim();
}

export function resolveCliExecutable(cliCommand) {
  const raw = String(cliCommand || "").trim();
  if (!raw) return { executable: "", baseArgs: [] };
  if (path.isAbsolute(raw) && fs.existsSync(raw)) {
    return { executable: raw, baseArgs: [] };
  }
  const parts = raw.split(/\s+/).filter(Boolean);
  return { executable: parts[0] || "", baseArgs: parts.slice(1) };
}

export function detectCliAdapter(member, executable) {
  const base = path.basename(executable || "").toLowerCase().replace(/\.(exe|cmd|bat)$/i, "");
  if (["agy", "codex", "dsh", "claude", "gemini"].includes(base)) return base;
  if (Array.isArray(member?.cliChatArgs) && member.cliChatArgs.length > 0) return "custom";
  return "unknown";
}

export function collectCliHandoffPaths({ handoffBundle = null, handoffPath = "", attachments = [], cwd = "" } = {}) {
  const paths = [];
  const push = (p) => {
    const clean = String(p || "").trim();
    if (!clean || clean.includes("\0")) return;
    const resolved = cwd && !path.isAbsolute(clean) ? path.resolve(cwd, clean) : clean;
    if (!paths.includes(resolved)) paths.push(resolved);
  };
  if (handoffPath) push(handoffPath);
  if (handoffBundle && typeof handoffBundle === "object") {
    push(handoffBundle.bundleRelPath || handoffBundle.bundlePath);
    push(handoffBundle.promptRelPath);
    push(handoffBundle.source?.relPath);
    push(handoffBundle.visualArtifacts?.originalImage?.relPath);
    push(handoffBundle.visualArtifacts?.annotatedImage?.relPath);
    push(handoffBundle.visualArtifacts?.maskImage?.relPath);
    for (const att of handoffBundle.attachments || []) push(att?.relPath || att);
  }
  for (const att of Array.isArray(attachments) ? attachments : []) push(att?.relPath || att?.path || att);
  return paths;
}

export function injectHandoffPathsIntoPrompt(prompt, { handoffBundle = null, handoffPath = "", attachments = [], cwd = "" } = {}) {
  const basePrompt = String(prompt || "");
  const paths = collectCliHandoffPaths({ handoffBundle, handoffPath, attachments, cwd });
  if (!paths.length) return { prompt: basePrompt, injectedPaths: [], primaryHandoffPath: "" };
  const primary = paths[0];
  const block = [
    "[ProjectShow 多模态交接包路径（只读参考，请先读取再执行）]",
    ...paths.map((p, idx) => `${idx === 0 ? "- 主交接包" : "- 附件"}: ${p}`),
  ].join("\n");
  return {
    prompt: basePrompt ? `${basePrompt}\n\n${block}` : block,
    injectedPaths: paths,
    primaryHandoffPath: primary,
  };
}

export function buildCliChatInvocation(
  member,
  { prompt, mode = "discuss", cwd = "", outputFile = "", handoffBundle = null, handoffPath = "", attachments = [] } = {}
) {
  const { executable, baseArgs } = resolveCliExecutable(member?.cliCommand);
  if (!executable) {
    return { ok: false, error: `成员 @${member?.name || "CLI"} 未配置可执行命令路径` };
  }

  const injected = injectHandoffPathsIntoPrompt(prompt, { handoffBundle, handoffPath, attachments, cwd });
  const finalPrompt = injected.prompt;
  const adapter = detectCliAdapter(member, executable);
  const safeMode = mode === "develop" ? "develop" : "discuss";

  if (Array.isArray(member?.cliChatArgs) && member.cliChatArgs.length > 0) {
    const args = member.cliChatArgs.map((arg) =>
      String(arg)
        .replaceAll("{prompt}", finalPrompt)
        .replaceAll("{handoffPath}", injected.primaryHandoffPath || "")
    );
    return {
      ok: true,
      adapter: "custom",
      executable,
      args: [...baseArgs, ...args],
      readsOutputFile: false,
      injectedPaths: injected.injectedPaths,
      primaryHandoffPath: injected.primaryHandoffPath,
    };
  }

  switch (adapter) {
    case "agy": {
      // Antigravity (Gemini.app/Contents/Helpers/agy): 官方 -p 非交互模式 + --add-dir 锁定当前工程目录
      const args = [
        ...baseArgs,
        "-p",
        finalPrompt,
        "--output-format",
        "text",
        "--mode",
        safeMode === "develop" ? "auto" : "plan",
        "--print-timeout",
        "90s",
      ];
      if (cwd) args.push("--add-dir", cwd);
      return { ok: true, adapter: "agy", executable, args, readsOutputFile: false, injectedPaths: injected.injectedPaths, primaryHandoffPath: injected.primaryHandoffPath };
    }
    case "codex": {
      // OpenAI Codex CLI: 官方 codex exec + -o 输出最终回复文件，discuss 模式强制 read-only 沙箱
      const args = [
        ...baseArgs,
        "exec",
        "--color",
        "never",
        "--skip-git-repo-check",
        "--sandbox",
        safeMode === "develop" ? "workspace-write" : "read-only",
      ];
      if (cwd) args.push("-C", cwd);
      if (outputFile) args.push("-o", outputFile);
      args.push(finalPrompt);
      return { ok: true, adapter: "codex", executable, args, readsOutputFile: Boolean(outputFile), injectedPaths: injected.injectedPaths, primaryHandoffPath: injected.primaryHandoffPath };
    }
    case "dsh": {
      // DeepSeek Harness CLI: 官方 --profile headless 单次任务模式
      const args = [
        ...baseArgs,
        "--profile",
        "headless",
        "--approval-policy",
        "never",
        finalPrompt,
      ];
      return { ok: true, adapter: "dsh", executable, args, readsOutputFile: false, injectedPaths: injected.injectedPaths, primaryHandoffPath: injected.primaryHandoffPath };
    }
    case "claude": {
      const args = [...baseArgs, "-p", finalPrompt, "--output-format", "text"];
      return { ok: true, adapter: "claude", executable, args, readsOutputFile: false, injectedPaths: injected.injectedPaths, primaryHandoffPath: injected.primaryHandoffPath };
    }
    case "gemini": {
      const args = [...baseArgs, "-p", finalPrompt];
      return { ok: true, adapter: "gemini", executable, args, readsOutputFile: false, injectedPaths: injected.injectedPaths, primaryHandoffPath: injected.primaryHandoffPath };
    }
    default:
      return {
        ok: false,
        adapter: "unknown",
        error: `CLI「${path.basename(executable)}」未内置非交互对话适配器（内置支持 agy / codex / dsh / claude / gemini，或为成员配置 cliChatArgs）`,
      };
  }
}

export async function sendCliChat(
  member,
  {
    prompt,
    systemPrompt = "",
    mode = "discuss",
    cwd = "",
    timeoutMs = 90_000,
    signal: externalSignal = null,
    handoffBundle = null,
    handoffPath = "",
    attachments = [],
  } = {}
) {
  const started = Date.now();
  const safeCwd = cwd && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory() ? cwd : process.cwd();
  const fullPrompt = systemPrompt
    ? `${scrubSecrets(systemPrompt)}\n\n用户消息：\n${scrubSecrets(prompt)}`
    : scrubSecrets(prompt);

  const tmpOutFile = path.join(os.tmpdir(), `ps-cli-reply-${crypto.randomBytes(6).toString("hex")}.txt`);
  const spec = buildCliChatInvocation(member, {
    prompt: fullPrompt,
    mode,
    cwd: safeCwd,
    outputFile: tmpOutFile,
    handoffBundle,
    handoffPath,
    attachments,
  });

  if (!spec.ok) {
    return { ok: false, adapter: spec.adapter || "unknown", latencyMs: Date.now() - started, error: spec.error };
  }

  const basePath = process.env.PATH || "/usr/bin:/bin";
  const mergedPath = ["/opt/homebrew/bin", "/usr/local/bin", ...basePath.split(":")]
    .filter((v, i, arr) => v && arr.indexOf(v) === i)
    .join(":");

  const env = {
    ...process.env,
    PATH: mergedPath,
    NO_COLOR: "1",
    TERM: "dumb",
    ...(spec.primaryHandoffPath ? { PROJECTSHOW_HANDOFF_PATH: spec.primaryHandoffPath } : {}),
    ...(handoffBundle?.id ? { PROJECTSHOW_HANDOFF_ID: String(handoffBundle.id) } : {}),
  };

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const cleanup = () => {
      try {
        if (fs.existsSync(tmpOutFile)) fs.unlinkSync(tmpOutFile);
      } catch {}
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    let child;
    try {
      child = spawn(spec.executable, spec.args, {
        cwd: safeCwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        // 独立进程组：停止/超时时可连同 shell 派生的孙进程一起结束，避免 sleep 类子进程拖住 close
        detached: process.platform !== "win32",
      });
    } catch (err) {
      finish({
        ok: false,
        adapter: spec.adapter,
        latencyMs: Date.now() - started,
        error: scrubSecrets(`无法拉起 CLI 进程: ${err?.message || err}`),
      });
      return;
    }

    const killTree = (sig) => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try { child.kill(sig); } catch {}
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      setTimeout(() => {
        killTree("SIGKILL");
      }, 2000).unref();
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killTree("SIGTERM");
      setTimeout(() => {
        killTree("SIGKILL");
      }, 1500).unref();
    };
    if (externalSignal) {
      if (externalSignal.aborted) onAbort();
      else externalSignal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      finish({
        ok: false,
        adapter: spec.adapter,
        latencyMs: Date.now() - started,
        error: scrubSecrets(`CLI 执行失败: ${err?.message || err}`),
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      try { externalSignal?.removeEventListener?.("abort", onAbort); } catch {}
      const latencyMs = Date.now() - started;

      if (aborted) {
        finish({
          ok: false,
          aborted: true,
          adapter: spec.adapter,
          latencyMs,
          error: "已停止",
        });
        return;
      }

      if (timedOut) {
        finish({
          ok: false,
          adapter: spec.adapter,
          latencyMs,
          timedOut: true,
          error: `CLI (${spec.adapter}) 响应超时（>${Math.round(timeoutMs / 1000)}s），请检查登录状态或网络后重试`,
        });
        return;
      }

      let replyText = "";
      if (spec.readsOutputFile && fs.existsSync(tmpOutFile)) {
        try {
          replyText = fs.readFileSync(tmpOutFile, "utf8").trim();
        } catch {}
      }
      if (!replyText) {
        replyText = stripAnsi(stdout).trim();
      }

      const errClean = cleanStderrNoise(stderr);

      if (code === 0 && replyText) {
        finish({
          ok: true,
          adapter: spec.adapter,
          latencyMs,
          exitCode: 0,
          reply: scrubSecrets(replyText),
          ...(spec.injectedPaths?.length ? { handoffInjected: true, injectedPaths: spec.injectedPaths } : {}),
        });
        return;
      }

      if (code === 0 && !replyText) {
        finish({
          ok: false,
          adapter: spec.adapter,
          latencyMs,
          exitCode: 0,
          error: scrubSecrets(errClean || `CLI (${spec.adapter}) 正常退出但未输出正文内容`),
        });
        return;
      }

      const detail = errClean || replyText || `退出码 ${code}`;
      let hint = "";
      if (spec.adapter === "dsh" && /MISSING_CREDENTIAL|ACCOUNT_SIGN_IN_REQUIRED/i.test(detail)) {
        hint =
          "\n提示：dsh 无头模式需要配置 DEEPSEEK_API_KEY（在 DeepSeek Harness 的 Models 页面保存或导出环境变量），" +
          "若你平时使用桌面端账号登录，可直接点击下方「推送至桌面 GUI 窗口」将对话发送到 DeepSeek Harness 应用。";
      }
      finish({
        ok: false,
        adapter: spec.adapter,
        latencyMs,
        exitCode: code,
        error: scrubSecrets(`CLI (${spec.adapter}) 返回错误 (exit ${code}): ${detail.slice(0, 600)}${hint}`),
      });
    });
  });
}
