/**
 * orchestrator/adapters/gui-bridge.mjs — 独立桌面 GUI 客户端无切窗双向桥接器（零依赖）
 *
 * 工程原则：
 * 1. macOS 优先通过同包编译的原生 Swift AXUIElement 桥（ProjectShowHost --ax-chat / --ax-read / --ax-check）
 *    直接在后台写入目标 GUI 对话框、触发发送并轮询回传真实 AI 回复——全程不切换前台软件，不依赖 System Events 自动化；
 * 2. 若目标应用无辅助功能权限或非 macOS 平台，绝不伪造成功：诚实说明权限状态（含重编译后需重新开关勾选的提示）；
 * 3. 所有传输内容经 scrubSecrets() 脱敏，全部通过 stdin JSON / 参数数组传递，零 shell 拼接。
 */

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scrubSecrets } from "../../core/protocol.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(path.dirname(path.dirname(__dirname)));
const MAC_HOST_BIN = path.join(REPO_ROOT, "dist", "ProjectShow.app", "Contents", "MacOS", "ProjectShowHost");

function execFileAsync(bin, args, options = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: options.timeoutMs || 8000, ...options }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: String(stdout || "").trim(),
        stderr: String(stderr || "").trim(),
        error: err ? scrubSecrets(err.message) : "",
      });
    });
  });
}

export const GUI_IDLE_MS = 100_000;
export const GUI_TOTAL_MS = 30 * 60_000;

// The initial AX send has its own 90 s budget. The quiet period starts once
// polling starts, while the hard deadline includes time spent sending.
export async function waitWithGuiActivity(poll, {
  signal, sample, isCurrent, startedAt = performance.now(),
  idleMs = GUI_IDLE_MS, totalMs = GUI_TOTAL_MS, sampleMs = 2500,
}) {
  signal.throwIfAborted();
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);
  const hardEnd = startedAt + Math.min(totalMs, GUI_TOTAL_MS);
  let deadline = Math.min(hardEnd, performance.now() + idleMs);
  let timer, tick, expired = false;
  function expire() {
    expired = true;
    stop.abort();
  }
  function arm() {
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(0, Math.ceil(deadline - performance.now())));
    timer.unref?.();
  }
  async function check() {
    if (!isCurrent()) return stop.abort();
    let active = false;
    try { active = await sample(combined); } catch { /* no evidence */ }
    if (combined.aborted) return;
    if (!isCurrent()) return stop.abort();
    const now = performance.now();
    if (now >= deadline) return expire();
    if (active) {
      deadline = Math.min(hardEnd, now + idleMs);
      arm();
    }
    tick = setTimeout(check, sampleMs);
    tick.unref?.();
  }

  try {
    if (deadline <= performance.now()) return null;
    if (!isCurrent()) throw new DOMException("Stale GUI attempt", "AbortError");
    arm();
    // A stalled reader must not hold the delivery open past either deadline.
    const interrupted = new Promise((_, reject) => {
      combined.addEventListener("abort", () => reject(combined.reason), { once: true });
    });
    void check();
    const result = await Promise.race([interrupted, poll(combined)]);
    signal.throwIfAborted();
    if (expired || performance.now() >= deadline) return null;
    combined.throwIfAborted();
    return result;
  } catch (err) {
    if (expired && !signal.aborted) return null;
    throw err;
  } finally {
    clearTimeout(timer);
    clearTimeout(tick);
    stop.abort();
  }
}

function runAxHelperJson(flag, payload = null, { timeoutMs = 55_000, signal: externalSignal = null } = {}) {
  return new Promise((resolve) => {
    if (externalSignal?.aborted) return resolve({ ok: false, aborted: true, error: "已停止" });
    if (!fs.existsSync(MAC_HOST_BIN)) {
      resolve({ ok: false, error: `未找到原生 macOS AX 桥接可执行体: ${MAC_HOST_BIN}` });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(MAC_HOST_BIN, [flag], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      resolve({ ok: false, error: scrubSecrets(`无法拉起原生 AX 桥: ${err?.message || err}`) });
      return;
    }

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    let killTimer;
    const terminate = result => {
      if (settled) return;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 1500);
      killTimer.unref();
      finish(result);
    };
    const timer = setTimeout(() => terminate({
      ok: false, timedOut: true, error: "无切窗 GUI 桥接超时",
    }), timeoutMs);
    const onAbort = () => terminate({ ok: false, aborted: true, error: "已停止" });
    if (externalSignal) {
      if (externalSignal.aborted) onAbort();
      else externalSignal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdin.on("error", err => terminate({ ok: false, error: scrubSecrets(err.message) }));
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => finish({ ok: false, error: scrubSecrets(err.message) }));
    child.on("close", () => {
      clearTimeout(killTimer);
      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          finish(JSON.parse(trimmed));
          return;
        } catch {}
      }
      finish({ ok: false, error: scrubSecrets(stderr.trim() || "原生 AX 桥接未返回有效 JSON") });
    });

    if (payload !== null) {
      child.stdin.end(JSON.stringify(payload));
    } else {
      child.stdin.end();
    }
  });
}

/** 解析本机独立桌面 GUI 应用路径、名称与 Bundle ID */
export function inspectGuiApp(target) {
  const raw = String(target || "").trim();
  if (!raw) {
    return { exists: false, appPath: "", appName: "", bundleId: "", isUrlScheme: false };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return { exists: true, appPath: raw, appName: raw.split("://")[0], bundleId: "", isUrlScheme: true };
  }

  let appPath = "";
  if (path.isAbsolute(raw) && fs.existsSync(raw)) {
    appPath = raw;
  } else if (process.platform === "darwin") {
    const candidates = [
      `/Applications/${raw}.app`,
      `/Applications/${raw}`,
      `/System/Applications/${raw}.app`,
      path.join(process.env.HOME || "", "Applications", `${raw}.app`),
    ];
    appPath = candidates.find((p) => p && fs.existsSync(p)) || "";
  } else if (fs.existsSync(raw)) {
    appPath = path.resolve(raw);
  }

  if (!appPath) {
    return { exists: false, appPath: "", appName: raw, bundleId: "", isUrlScheme: false };
  }

  let appName = path.basename(appPath).replace(/\.app$/i, "");
  let bundleId = "";
  if (process.platform === "darwin" && appPath.endsWith(".app")) {
    const plist = path.join(appPath, "Contents", "Info.plist");
    if (fs.existsSync(plist)) {
      try {
        bundleId = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", plist], {
          encoding: "utf8",
          timeout: 1500,
        }).trim();
      } catch {}
      try {
        const display = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleName", plist], {
          encoding: "utf8",
          timeout: 1500,
        }).trim();
        if (display) appName = display;
      } catch {}
    }
  }

  return { exists: true, appPath, appName, bundleId, isUrlScheme: false };
}

/** 检测独立桌面 GUI 应用当前是否已在运行 */
export async function checkGuiAppRunning(info) {
  if (!info?.exists || info.isUrlScheme) return false;
  if (process.platform === "darwin") {
    if (info.bundleId) {
      const r = await execFileAsync(
        "osascript",
        [
          "-l",
          "JavaScript",
          "-e",
          `ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationsWithBundleIdentifier(${JSON.stringify(info.bundleId)}).count > 0;`,
        ],
        { timeoutMs: 2500 }
      );
      if (r.ok) return r.stdout.trim() === "true";
    }
    const pg = await execFileAsync("pgrep", ["-f", info.appPath], { timeoutMs: 1500 });
    return pg.ok && Boolean(pg.stdout);
  }
  return false;
}

/** 真实探测原生 ProjectShowHost 的 macOS 辅助功能 (Accessibility) 授权状态 */
export async function probeGuiBridgePermission() {
  if (process.platform === "darwin") {
    if (fs.existsSync(MAC_HOST_BIN)) {
      const ax = await runAxHelperJson("--ax-check", null, { timeoutMs: 4000 });
      const granted = Boolean(ax.ok && ax.trusted);
      return {
        platform: "darwin",
        granted,
        nativeAxBridge: true,
        detail: granted
          ? "已获得 macOS 辅助功能授权（原生 AXUIElement 通道就绪，支持无切窗静默推送并自动捕获 GUI 回复）"
          : "macOS 辅助功能尚未对当前 ProjectShow 二进制生效（若之前已勾选但刚刚重编译，请在系统设置→辅助功能中将 ProjectShow 开关关闭再打开一次）",
      };
    }
    const r = await execFileAsync(
      "osascript",
      ["-l", "JavaScript", "-e", 'ObjC.import("ApplicationServices"); $.AXIsProcessTrusted();'],
      { timeoutMs: 2500 }
    );
    const granted = r.ok && r.stdout.trim() === "true";
    return {
      platform: "darwin",
      granted,
      nativeAxBridge: false,
      detail: granted ? "已获得辅助功能授权" : "尚未授予 macOS 辅助功能权限",
    };
  }
  if (process.platform === "win32") {
    return {
      platform: "win32",
      granted: true,
      nativeAxBridge: false,
      detail: "Windows 桌面会话支持通过剪贴板与 AppActivate/SendKeys 推送对话",
    };
  }
  return {
    platform: process.platform,
    granted: false,
    nativeAxBridge: false,
    detail: "当前平台仅支持剪贴板交接模式",
  };
}

/** 打开 macOS 辅助功能系统设置面板 */
export async function openAccessibilitySettings({ dryRun = false } = {}) {
  if (dryRun) return { ok: true, dryRun: true };
  if (process.platform === "darwin") {
    const r = await execFileAsync("open", [
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    ]);
    return { ok: r.ok, detail: r.ok ? "已打开系统设置 → 辅助功能" : r.error };
  }
  return { ok: false, detail: "仅 macOS 需要手动开启辅助功能权限" };
}

/** 写入图片到操作系统剪贴板（支持 macOS PNG/JPEG 与 Windows，失败时返回可优雅降级状态） */
export function writeImageClipboard(
  imagePath,
  { dryRun = false, platform = process.platform, runner = spawnSync } = {}
) {
  const raw = String(imagePath || "").trim();
  if (!raw) return { ok: false, degraded: true, error: "缺少图片路径" };
  const absPath = path.resolve(raw);
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    return { ok: false, degraded: true, error: `图片文件不存在: ${raw}` };
  }
  const ext = path.extname(absPath).toLowerCase();
  const mimeMap = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
  const mime = mimeMap[ext];
  if (!mime) {
    return { ok: false, degraded: true, error: `剪贴板不支持的图片格式: ${ext || "未知"}` };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, degraded: false, staged: "image_clipboard", imagePath: absPath, mime };
  }
  if (platform === "darwin") {
    const asType = ext === ".jpg" || ext === ".jpeg" ? "JPEG picture" : "«class PNGf»";
    const script = `on run argv\nset the clipboard to (read (POSIX file (item 1 of argv)) as ${asType})\nend run`;
    const r = runner("osascript", ["-e", script, "--", absPath], { encoding: "utf8", timeout: 3000 });
    if (r?.status === 0) return { ok: true, degraded: false, staged: "image_clipboard", imagePath: absPath, mime };
    return { ok: false, degraded: true, error: scrubSecrets(r?.stderr || r?.error?.message || "写入 macOS 图片剪贴板失败") };
  }
  if (platform === "win32") {
    const ps = "Add-Type -AssemblyName System.Windows.Forms; $img=[System.Drawing.Image]::FromFile($env:PS_CLIP_IMG); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose()";
    const r = runner("powershell", ["-NoProfile", "-STA", "-Command", ps], {
      encoding: "utf8",
      timeout: 3500,
      env: { ...process.env, PS_CLIP_IMG: absPath },
    });
    if (r?.status === 0) return { ok: true, degraded: false, staged: "image_clipboard", imagePath: absPath, mime };
    return { ok: false, degraded: true, error: scrubSecrets(r?.stderr || r?.error?.message || "写入 Windows 图片剪贴板失败") };
  }
  return { ok: false, degraded: true, error: `当前平台 (${platform}) 暂不支持系统图片剪贴板，已降级为路径引用` };
}

function collectGuiImagePaths({ imagePaths = [], handoffBundle = null, cwd = "" } = {}) {
  const out = [];
  const push = (p) => {
    const clean = String(p || "").trim();
    if (!clean) return;
    const resolved = cwd && !path.isAbsolute(clean) ? path.resolve(cwd, clean) : clean;
    if (!out.includes(resolved)) out.push(resolved);
  };
  for (const p of Array.isArray(imagePaths) ? imagePaths : []) push(p?.path || p?.relPath || p);
  if (handoffBundle?.visualArtifacts) {
    const vis = handoffBundle.visualArtifacts;
    push(vis.annotatedImage?.relPath || vis.annotatedImage?.path);
    push(vis.maskImage?.relPath || vis.maskImage?.path);
    push(vis.originalImage?.relPath || vis.originalImage?.path);
  }
  return out;
}

/** 写入操作系统剪贴板 */
export function writeSystemClipboard(text) {
  const safeText = scrubSecrets(String(text || ""));
  if (process.platform === "darwin") {
    const r = spawnSync("pbcopy", [], { input: safeText, encoding: "utf8", timeout: 2500 });
    return { ok: r.status === 0, error: r.stderr || (r.error ? String(r.error.message) : "") };
  }
  if (process.platform === "win32") {
    const r = spawnSync("clip", [], { input: safeText, encoding: "utf8", timeout: 2500 });
    return { ok: r.status === 0, error: r.stderr || (r.error ? String(r.error.message) : "") };
  }
  return { ok: false, error: `不支持的剪贴板平台: ${process.platform}` };
}

/** 读取操作系统剪贴板 */
export function readSystemClipboard() {
  if (process.platform === "darwin") {
    const r = spawnSync("pbpaste", [], { encoding: "utf8", timeout: 2500 });
    if (r.status !== 0) return { ok: false, text: "", error: r.stderr || "读取剪贴板失败" };
    return { ok: true, text: scrubSecrets(r.stdout || "") };
  }
  if (process.platform === "win32") {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (r.status !== 0) return { ok: false, text: "", error: r.stderr || "读取剪贴板失败" };
    return { ok: true, text: scrubSecrets(r.stdout || "") };
  }
  return { ok: false, text: "", error: `不支持的剪贴板平台: ${process.platform}` };
}

const EXACT_CHROME_LINES = new Set([
  "已完成",
  "已思考",
  "思考完成",
  "已停止",
  "思考中",
  "思考中...",
  "思考中…",
  "正在思考",
  "正在思考...",
  "正在思考…",
  "深度思考",
  "深度思考中",
  "深度思考中...",
  "深度思考中…",
  "正在生成",
  "正在生成...",
  "正在生成…",
  "正在搜索",
  "正在搜索...",
  "正在搜索…",
  "联网搜索中",
  "正在分析",
  "正在分析...",
  "正在分析…",
  "加载中",
  "加载中...",
  "加载中…",
  "处理中",
  "处理中...",
  "处理中…",
  "请稍候",
  "请稍候...",
  "请稍候…",
  "Agent working",
  "Thinking",
  "Thinking...",
  "Thinking…",
  "Generating",
  "Generating...",
  "Generating…",
  "Searching",
  "Searching...",
  "Searching…",
  "Analyzing",
  "Analyzing...",
  "Analyzing…",
  "Working",
  "Working...",
  "Working…",
  "Loading",
  "Loading...",
  "Loading…",
  "内容由AI生成，请仔细甄别",
  "内容由 AI 生成，请仔细甄别",
  "内容由AI生成，仅供参考",
  "ChatGPT can make mistakes. Check important info.",
  "Copy",
  "Copy code",
  "复制",
  "复制代码",
  "重新生成",
  "分享",
  "朗读",
  "赞",
  "踩",
  "Good response",
  "Bad response",
  "Undo to this point",
  "At mention code block",
  "You said",
  "Agent said",
  "ChatGPT said:",
  "进阶",
  "极致",
  "长思考",
]);

// AX exposes window chrome together with conversation text. Queue banners
// can be stable for minutes while no message has reached the agent yet.
const QUEUED_LINE = /^(?:message queued\b|sends after background work finishes\b|消息已(?:排队|加入队列)|后台工作结束后发送|正在重新连接|reconnecting\b)/i;
const MODEL_LABEL = /^(K\d+(?:\.\d+)?(?:\s+(?:Pro|Mini|Flash))?|DeepSeek-[A-Za-z0-9.-]+|GPT-[A-Za-z0-9.-]+(?:\s+Astra)?|Gemini\s+[0-9.]+(?:\s+Pro|\s+Flash)?)$/i;

const TRANSIENT_PROGRESS_LINE_RE =
  /^(?:(?:正在|已开始|继续)?(?:思考|深度思考|分析|搜索|联网搜索|读取|查找|检索|执行|运行|调用工具|工具调用|生成|撰写|处理|加载|准备|等待|连接|推理|规划|编译|测试)(?:[^\n]{0,24}?)(?:中)?(?:\.{2,3}|…)?|(?:thinking|searching|analyzing|reading|generating|working|running|executing|loading|preparing|waiting|calling\s+tool|agent\s+working|reasoning|planning)(?:\s+[^\n]{0,32})?(?:\.{2,3}|…)?|(?:thought|worked|searched)\s+for\s+\d+(?:\.\d+)?\s*[smhd]?)$/i;

const MEANINGFUL_SHORT_REPLIES = new Set([
  "ok",
  "yes",
  "no",
  "done",
  "pass",
  "fail",
  "true",
  "false",
  "好的",
  "收到",
  "完成",
  "是",
  "否",
  "行",
  "可以",
  "明白",
  "通过",
]);

function normalizeForSimilarity(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function bigramDiceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const counts = new Map();
  for (let i = 0; i < a.length - 1; i += 1) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const bg = b.slice(i, i + 2);
    const c = counts.get(bg) || 0;
    if (c > 0) {
      overlap += 1;
      counts.set(bg, c - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

function hasUnbalancedJsonDelimiters(text) {
  const s = String(text || "").trim();
  if (!s || (s[0] !== "{" && s[0] !== "[") || s.length < 16) return false;
  let depthCurly = 0;
  let depthSquare = 0;
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depthCurly += 1;
    } else if (ch === "}") {
      depthCurly -= 1;
    } else if (ch === "[") {
      depthSquare += 1;
    } else if (ch === "]") {
      depthSquare -= 1;
    }
  }
  return inStr || depthCurly !== 0 || depthSquare !== 0;
}

/** 清洗独立桌面 GUI 窗口抓取到的非对话正文噪声（时间戳、耗时头、tok/s、缓存命中、免责声明与纯装饰符号等） */
export function cleanGuiReplyText(rawText, { prompt = "" } = {}) {
  const original = scrubSecrets(String(rawText || "")).trim();
  if (!original) return "";

  const promptTrim = String(prompt || "").trim();
  const promptLines = new Set(
    promptTrim
      ? promptTrim
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length >= 4)
      : []
  );
  const rawLines = original.split(/\r?\n/).map((l) => l.trim());
  const kept = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (!line) continue;

    // 1. 跳过重复回显的用户原消息或工作区边界提示行
    if (promptTrim && (line === promptTrim || promptLines.has(line))) continue;

    // 2. 跳过多行耗时头：如 "已完成，用时" / "1" / "秒" 或 "已思考，用时" / "2.3" / "s"
    if (/^(已完成|已思考|思考完成|耗时|用时)[，,:\s]*(用时|耗时)?$/.test(line)) {
      const next1 = rawLines[i + 1] || "";
      const next2 = rawLines[i + 2] || "";
      if (/^\d+(?:\.\d+)?$/.test(next1) && /^(秒|分钟|分|毫秒|s|ms|m|sec|secs)$/i.test(next2)) {
        i += 2;
        continue;
      }
      if (/^\d+(?:\.\d+)?\s*(秒|分钟|毫秒|s|ms|m)$/i.test(next1)) {
        i += 1;
        continue;
      }
      continue;
    }

    // 3. 跳过单行耗时/思考状态：如 "已完成，用时 1 秒" / "Worked for 3m" / "Thought for 5s"
    if (/^(已完成|已思考|思考完成)[，,\s]*(用时|耗时)?\s*\d+(?:\.\d+)?\s*(秒|分钟|毫秒|s|ms|m)$/i.test(line)) continue;
    if (/^(Worked|Thought|Searched)\s+for\s+\d+(?:\.\d+)?\s*[smhd]$/i.test(line)) continue;

    // 4. 跳过独立时间戳 / 相对时间：如 "16:57" / "16:57:24" / "12m ago" / "刚刚"
    if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(line)) continue;
    if (/^\d+\s*[smhd]\s*ago$/i.test(line)) continue;

    // 5. 跳过底部性能统计：如 "116 tok/s" / "缓存命中 95%" / "128 tokens"
    if (/^\d+(?:\.\d+)?\s*tok(?:ens?)?\/s$/i.test(line)) continue;
    if (/^\d+\s*tokens?$/i.test(line)) continue;
    if (/^缓存命中\s*\d+(?:\.\d+)?%$/.test(line)) continue;
    if (/^cache\s+hit\s*\d+(?:\.\d+)?%$/i.test(line)) continue;

    // 6. 跳过纯装饰符、省略号、分隔符
    if (/^[·•….\-_=|~*+/\s]+$/.test(line)) continue;

    // 7. 跳过已知客户端按钮、进行中状态与免责声明行
    if (EXACT_CHROME_LINES.has(line) || /^Conversation: /i.test(line)) continue;

    kept.push(line);
  }

  // 8. 清理尾部独立模型标签（如 Kimi 尾部 "K3.1 Pro" / "K2.5"）
  while (kept.length && MODEL_LABEL.test(kept[kept.length - 1])) {
    kept.pop();
  }

  // 不再回退为 original，避免把纯噪声/状态文案当成正文返回给软件
  return kept.join("\n").trim();
}

/**
 * 后台算法：判断 GUI 窗口抓取到的内容是否是“任务结束后的有效返回内容”
 *
 * 判定维度：
 * 1. 净化后非空（过滤时间戳、耗时、tok/s、按钮、免责声明等 UI 噪声）；
 * 2. 非用户原指令回显（精确匹配 / 子串包含 / Bigram Dice 相似度 >= 0.85）；
 * 3. 非进行中/瞬态状态（streamingActive、partial/pending 投递态、纯思考/搜索/工具调用状态行、尾部进行中提示）；
 * 4. 结构完整性（未闭合 Markdown 代码围栏 ```、未闭合 JSON 括号）；
 * 5. 语义有效度（过滤纯符号/无意义残片，保留有效短回复与完整正文）。
 */
export function evaluateGuiReplyCompletion(
  rawText,
  { prompt = "", delivery = null, streamingActive = false, stableMs = null } = {}
) {
  const cleanedText = cleanGuiReplyText(rawText, { prompt });

  if (cleanedText.split("\n").some(line => QUEUED_LINE.test(line))) {
    return { isTaskCompleted: false, isMeaningful: false, isInProgress: true,
      reason: "queued_or_reconnecting", confidence: 0, cleanedText: "" };
  }

  // 1. 净化后为空
  if (!cleanedText) {
    const rawTrim = String(rawText || "").trim();
    const rawLooksTransient = Boolean(rawTrim) && rawTrim
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .some((l) => TRANSIENT_PROGRESS_LINE_RE.test(l) || EXACT_CHROME_LINES.has(l));
    return {
      isTaskCompleted: false,
      isMeaningful: false,
      isInProgress: Boolean(streamingActive || rawLooksTransient || delivery === "ax_sent_pending_reply" || delivery === "ax_replied_partial"),
      reason: rawLooksTransient ? "transient_progress_only" : "empty_after_clean",
      confidence: 0,
      cleanedText: "",
    };
  }

  // 2. 投递态/流式态明确仍在运行
  if (delivery === "ax_sent_pending_reply" || delivery === "ax_pasted_only") {
    return {
      isTaskCompleted: false,
      isMeaningful: false,
      isInProgress: delivery === "ax_sent_pending_reply",
      reason: delivery === "ax_pasted_only" ? "pasted_only" : "pending_reply",
      confidence: 0,
      cleanedText: "",
    };
  }

  // 3. 检测是否仅回显了用户原指令（含工作区包装后的「用户指令：」段落）
  const cleanedNorm = normalizeForSimilarity(cleanedText);
  const promptCandidates = [String(prompt || "").trim()];
  const userCmdMatch = String(prompt || "").match(/用户指令[：:]\s*([\s\S]+)$/);
  if (userCmdMatch?.[1]) promptCandidates.push(userCmdMatch[1].trim());
  for (const cand of promptCandidates) {
    const pNorm = normalizeForSimilarity(cand);
    if (!pNorm || !cleanedNorm) continue;
    const isExactOrSub = cleanedNorm === pNorm || (cleanedNorm.length >= 4 && pNorm.includes(cleanedNorm));
    const isNearEcho =
      cleanedNorm.length >= 6 &&
      cleanedNorm.length <= pNorm.length * 1.15 &&
      bigramDiceSimilarity(cleanedNorm, pNorm) >= 0.85;
    if (isExactOrSub || isNearEcho) {
      return {
        isTaskCompleted: false,
        isMeaningful: false,
        isInProgress: false,
        reason: "prompt_echo_only",
        confidence: 0.05,
        cleanedText: "",
      };
    }
  }

  // 4. 检测纯进行中状态行或尾部进行中状态提示
  const lines = cleanedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 0 && lines.every((l) => TRANSIENT_PROGRESS_LINE_RE.test(l))) {
    return {
      isTaskCompleted: false,
      isMeaningful: false,
      isInProgress: true,
      reason: "transient_progress_only",
      confidence: 0.1,
      cleanedText: "",
    };
  }
  const lastLine = lines[lines.length - 1] || "";
  if (TRANSIENT_PROGRESS_LINE_RE.test(lastLine)) {
    return {
      isTaskCompleted: false,
      isMeaningful: true,
      isInProgress: true,
      reason: "trailing_progress_indicator",
      confidence: 0.25,
      cleanedText,
    };
  }

  // 5. 流式输出中或 partial 截断态
  if (streamingActive || delivery === "ax_replied_partial") {
    return {
      isTaskCompleted: false,
      isMeaningful: true,
      isInProgress: true,
      reason: streamingActive ? "streaming_active" : "streaming_partial",
      confidence: 0.3,
      cleanedText,
    };
  }

  // 6. 结构完整性校验：未闭合的代码围栏或未闭合 JSON
  const fenceMatches = cleanedText.match(/^```/gm) || [];
  if (fenceMatches.length % 2 === 1) {
    return {
      isTaskCompleted: false,
      isMeaningful: true,
      isInProgress: true,
      reason: "unclosed_code_fence",
      confidence: 0.35,
      cleanedText,
    };
  }
  if (hasUnbalancedJsonDelimiters(cleanedText)) {
    return {
      isTaskCompleted: false,
      isMeaningful: true,
      isInProgress: true,
      reason: "unclosed_json_structure",
      confidence: 0.35,
      cleanedText,
    };
  }

  // 7. 低信息量/无意义短碎片过滤（允许明确数字或有效短答复）
  const isPureNumericAnswer = /^\d+(?:\.\d+)?$/.test(cleanedText);
  const isKnownShortReply = MEANINGFUL_SHORT_REPLIES.has(cleanedText.toLowerCase());
  const infoChars = cleanedText.replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!isPureNumericAnswer && !isKnownShortReply && infoChars.length < 2) {
    return {
      isTaskCompleted: false,
      isMeaningful: false,
      isInProgress: false,
      reason: "low_information_noise",
      confidence: 0.1,
      cleanedText: "",
    };
  }

  // 8. 综合置信度评估
  let confidence = 0.78;
  if (cleanedText.length >= 12) confidence += 0.08;
  if (/[。！？.!?"'”’)`\]\}]$/.test(cleanedText)) confidence += 0.06;
  if (typeof stableMs === "number" && stableMs >= 1800) confidence += 0.06;
  confidence = Math.min(0.98, Number(confidence.toFixed(2)));

  return {
    isTaskCompleted: true,
    isMeaningful: true,
    isInProgress: false,
    reason: "completed_reply",
    confidence,
    cleanedText,
  };
}

/**
 * 无切窗后台读取指定桌面 GUI 窗口中的最新对话文本（经任务结束有效内容判定过滤）
 */
export async function readLatestFromGuiClient(member, { maxBlocks = 20, prompt = "", dryRun = false, signal } = {}) {
  const started = Date.now();
  const info = inspectGuiApp(member?.launchTarget || member?.name);
  if (!info.exists) {
    return { ok: false, error: `未在本机找到桌面应用：${member?.launchTarget || member?.name}` };
  }
  if (dryRun) {
    const dryText = `[dryRun] 已无切窗读取 ${member.name} (${info.bundleId || info.appName}) 的最新对话文本`;
    return {
      ok: true,
      dryRun: true,
      silent: true,
      suppressed: false,
      text: dryText,
      completionCheck: evaluateGuiReplyCompletion(dryText, { prompt, delivery: "ax_read" }),
      latencyMs: Date.now() - started,
    };
  }
  if (process.platform !== "darwin") {
    return { ok: false, error: "当前仅 macOS 支持无切窗后台读取 GUI 文本，请使用剪贴板回传。" };
  }
  const ax = await runAxHelperJson(
    "--ax-read",
    { bundleId: info.bundleId, appPath: info.appPath, maxBlocks },
    { timeoutMs: 12_000, signal }
  );
  if (!ax.ok) {
    return {
      ok: false,
      needsAccessibility: Boolean(ax.needsAccessibility),
      error: scrubSecrets(ax.error || "读取桌面 GUI 对话失败"),
      latencyMs: Date.now() - started,
    };
  }
  const completionCheck = evaluateGuiReplyCompletion(ax.text || "", {
    prompt,
    delivery: "ax_read",
    streamingActive: Boolean(ax.streamingActive),
  });
  return {
    ok: true,
    silent: true,
    suppressed: !completionCheck.isTaskCompleted,
    text: completionCheck.isTaskCompleted ? completionCheck.cleanedText : "",
    completionCheck,
    blockCount: ax.blockCount || 0,
    latencyMs: ax.latencyMs || (Date.now() - started),
  };
}

/**
 * 无切窗建立桌面 GUI 连接，静默推送对话并捕获真实 AI 回复回传到本软件
 * 后台通过 evaluateGuiReplyCompletion() 自行判断是否为任务结束后的有效正文，绝不向软件返回无意义内容。
 */
export async function pushToGuiClient(
  member,
  {
    prompt,
    autoSend = true,
    waitForReply = true,
    dryRun = false,
    timeoutMs = 50_000,
    signal = null,
    imagePaths = [],
    handoffBundle = null,
    cwd = "",
    clipboardRunner = null,
  } = {}
) {
  const started = Date.now();
  let safePrompt = scrubSecrets(String(prompt || "").trim());
  if (!safePrompt) {
    return { ok: false, error: "推送内容不能为空", latencyMs: Date.now() - started };
  }

  const info = inspectGuiApp(member?.launchTarget || member?.name);
  if (!info.exists) {
    return {
      ok: false,
      error: `未在本机找到目标桌面 GUI 应用：${member?.launchTarget || member?.name}`,
      latencyMs: Date.now() - started,
    };
  }

  // 多模态图片剪贴板粘贴预处理：优先将主图片写入系统图片剪贴板，失败时优雅降级为路径引用
  const allImages = collectGuiImagePaths({ imagePaths, handoffBundle, cwd: cwd || handoffBundle?.projectRoot || "" });
  let imageClipboard = null;
  if (allImages.length) {
    const primaryImage = allImages[0];
    const additionalImages = allImages.slice(1);
    const clipRes = writeImageClipboard(primaryImage, {
      dryRun: Boolean(dryRun && !clipboardRunner),
      runner: clipboardRunner || spawnSync,
    });
    if (clipRes.ok) {
      imageClipboard = {
        attempted: true,
        ok: true,
        degraded: false,
        primaryImage,
        additionalImages,
        mime: clipRes.mime,
      };
      if (additionalImages.length) {
        safePrompt = `${safePrompt}\n\n[其余视觉附件路径：${additionalImages.join(" , ")}]`;
      }
    } else {
      imageClipboard = {
        attempted: true,
        ok: false,
        degraded: true,
        primaryImage,
        additionalImages,
        reason: clipRes.error || "图片剪贴板暂不可用",
        fallbackPaths: allImages,
      };
      safePrompt = `${safePrompt}\n\n[图片剪贴板粘贴已优雅降级为路径引用：${allImages.join(" , ")}]`;
    }
  }

  if (dryRun) {
    const dryReply = autoSend
      ? `[无切窗 GUI 实测回传] 已在后台推送至 ${member.name} (${info.bundleId || info.appName}) 并收到回复。`
      : `已在后台静默写入 ${member.name} (${info.bundleId || info.appName}) 对话输入框（未切窗）。`;
    return {
      ok: true,
      dryRun: true,
      silent: true,
      suppressed: false,
      channel: "gui_bridge",
      delivery: autoSend ? "ax_replied" : "ax_pasted_only",
      autoSend: Boolean(autoSend),
      appName: info.appName || member.name,
      bundleId: info.bundleId,
      appPath: info.appPath,
      needsAccessibility: false,
      readyPrompt: safePrompt,
      ...(imageClipboard ? { imageClipboard } : {}),
      latencyMs: Date.now() - started,
      reply: dryReply,
      completionCheck: autoSend
        ? evaluateGuiReplyCompletion(dryReply, { prompt: safePrompt, delivery: "ax_replied", stableMs: 2200 })
        : null,
    };
  }

  // macOS 主通道：原生 Swift AXUIElement 无切窗双向桥接（绝不切走前台窗口，绝不依赖 System Events 自动化）
  if (process.platform === "darwin" && !info.isUrlScheme && fs.existsSync(MAC_HOST_BIN)) {
    const ax = await runAxHelperJson(
      "--ax-chat",
      {
        bundleId: info.bundleId,
        appPath: info.appPath,
        prompt: safePrompt,
        autoSend: Boolean(autoSend),
        waitForReply: Boolean(autoSend && waitForReply),
        // 预留至少 12s 给真实粘贴与多手段核验发送阶段，避免 Node 硬超时先于 Swift 返回而误杀桥进程
        replyTimeoutMs: Math.max(10_000, timeoutMs - 12_000),
      },
      { timeoutMs, signal }
    );

    const latencyMs = ax.latencyMs || (Date.now() - started);

    if (ax.ok) {
      if (ax.delivery === "ax_pasted_only") {
        return {
          ok: true,
          silent: true,
          suppressed: false,
          channel: "gui_bridge",
          delivery: "ax_pasted_only",
          autoSend: false,
          appName: info.appName || member.name,
          bundleId: info.bundleId,
          appPath: info.appPath,
          needsAccessibility: false,
          readyPrompt: safePrompt,
          latencyMs,
          reply: `已在后台静默将对话写入 ${member.name} 输入框（未切换前台窗口，${latencyMs}ms）。`,
        };
      }

      const completionCheck = evaluateGuiReplyCompletion(ax.reply || "", {
        prompt: safePrompt,
        delivery: ax.delivery || "ax_sent_pending_reply",
        streamingActive: Boolean(ax.streamingActive),
        stableMs: typeof ax.stableMs === "number" ? ax.stableMs : null,
      });

      if (completionCheck.isTaskCompleted) {
        return {
          ok: true,
          silent: true,
          suppressed: false,
          channel: "gui_bridge",
          delivery: "ax_replied",
          sendMethod: ax.sendMethod || null,
          autoSend: true,
          appName: info.appName || member.name,
          bundleId: info.bundleId,
          appPath: info.appPath,
          needsAccessibility: false,
          readyPrompt: safePrompt,
          latencyMs,
          reply: completionCheck.cleanedText,
          completionCheck,
        };
      }

      // 后台判定尚未结束或返回内容无意义：抑制返回，不向软件推送无意义/中间态消息
      return {
        ok: true,
        silent: true,
        suppressed: true,
        channel: "gui_bridge",
        delivery: "ax_pending_completion",
        sendMethod: ax.sendMethod || null,
        autoSend: Boolean(autoSend),
        appName: info.appName || member.name,
        bundleId: info.bundleId,
        appPath: info.appPath,
        needsAccessibility: false,
        readyPrompt: safePrompt,
        latencyMs,
        reply: "",
        completionCheck,
      };
    }

    // 诚实报告未生效原因（绝不强行切走用户的当前窗口！）
    writeSystemClipboard(safePrompt);
    return {
      ok: false,
      silent: true,
      suppressed: false,
      channel: "gui_bridge",
      timedOut: ax.timedOut === true,
      delivery: ax.needsAccessibility ? "needs_accessibility" : "ax_failed",
      appName: info.appName || member.name,
      bundleId: info.bundleId,
      appPath: info.appPath,
      needsAccessibility: Boolean(ax.needsAccessibility),
      readyPrompt: safePrompt,
      latencyMs,
      error: scrubSecrets(ax.error || "无切窗 GUI 桥接执行失败"),
    };
  }

  // 非 macOS 或 URL Scheme 回退：写入剪贴板并诚实提示
  writeSystemClipboard(safePrompt);
  return {
    ok: true,
    silent: true,
    suppressed: false,
    channel: "gui_bridge",
    delivery: "clipboard_staged",
    appName: info.appName || member.name,
    bundleId: info.bundleId,
    appPath: info.appPath,
    needsAccessibility: false,
    readyPrompt: safePrompt,
    latencyMs: Date.now() - started,
    reply: `当前目标 (${member.name}) 暂不支持无切窗 AX 双向读写，已将对话写入剪贴板，可按需切窗粘贴。`,
  };
}

// ============================================================================
// 多窗口会话桥（独立二进制 dist/ax-session-bridge，不改主 App 签名）
// 按 memberId 隔离的「开窗+注入 Prompt」临界区互斥锁 + 独立窗口句柄/短任务锚点双绑定：
// 同 memberId 的开窗与注入严格串行、注入完成立即释放以支持多窗口并发推理；不同 memberId 互不阻塞。
// ============================================================================

const AX_SESSION_BRIDGE_BIN = path.join(REPO_ROOT, "dist", "ax-session-bridge");
const AX_SESSION_BRIDGE_SRC = path.join(REPO_ROOT, "hosts", "mac", "AxSessionBridge.swift");
const guiMemberInputChains = new Map();
const guiMemberLockMeta = new Map();
const guiAttemptBindings = new Map();
let sessionBridgeBuildAttempted = false;

function normalizeMemberLockKey(memberId) {
  return String(memberId || "").trim() || "__global__";
}

function sanitizeShortAnchorToken(raw, fallback = "x") {
  const s = String(raw || "").trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || fallback;
}

/** 构造短任务锚点（默认 [PS:#taskId-runId]），用于窗口与会话内容双校验防串台 */
export function formatShortTaskAnchor({ taskId, runId = "r1", attemptId = "", includeAttempt = false } = {}) {
  const tid = sanitizeShortAnchorToken(taskId, "task");
  const rid = sanitizeShortAnchorToken(runId, "r1");
  if (includeAttempt && attemptId) {
    const aid = sanitizeShortAnchorToken(attemptId, "").slice(0, 8);
    if (aid) return `[PS:#${tid}-${rid}:${aid}]`;
  }
  return `[PS:#${tid}-${rid}]`;
}

/** 将短任务锚点幂等嵌入 Prompt 头部（已包含时不重复追加） */
export function injectShortAnchorIntoPrompt(prompt, shortAnchor) {
  const text = String(prompt || "");
  const anchor = String(shortAnchor || "").trim();
  if (!anchor || text.includes(anchor)) return text;
  return `${anchor}\n${text}`;
}

/** 回读与续发双校验：同时校验 windowHandle 与短任务锚点/会话锚点，防跨窗口串台 */
export function verifyGuiWindowBinding({
  expectedHandle = "",
  actualHandle = "",
  expectedAnchor = "",
  expectedShortAnchor = "",
  actualAnchor = "",
  actualShortAnchor = "",
  text = "",
  detached = false,
} = {}) {
  if (detached) {
    return {
      ok: false,
      detached: true,
      windowDetached: true,
      abortedSafely: true,
      errorCode: "window_detached",
      error: "绑定窗口已意外关闭（window_detached），已安全中止且未访问其他窗口",
    };
  }
  const expH = String(expectedHandle || "").trim();
  const actH = String(actualHandle || "").trim();
  if (expH && actH && expH !== actH) {
    return {
      ok: false,
      crossTalkBlocked: true,
      mismatch: "window_handle",
      errorCode: "window_handle_mismatch",
      expectedHandle: expH,
      actualHandle: actH,
      error: `窗口句柄校验失败（期望 ${expH}，实际 ${actH}），已阻断串台`,
    };
  }
  const expectedAnchors = [String(expectedAnchor || "").trim(), String(expectedShortAnchor || "").trim()].filter(Boolean);
  const actualAnchors = [String(actualAnchor || "").trim(), String(actualShortAnchor || "").trim()].filter(Boolean);
  if (expectedAnchors.length && actualAnchors.length) {
    const matched = expectedAnchors.some(ea => actualAnchors.some(aa => aa === ea || aa.includes(ea) || ea.includes(aa)));
    if (!matched) {
      return {
        ok: false,
        crossTalkBlocked: true,
        mismatch: "session_anchor",
        errorCode: "session_anchor_mismatch",
        expectedAnchors,
        actualAnchors,
        error: `任务锚点校验失败（期望 ${expectedAnchors.join(" / ")}，实际 ${actualAnchors.join(" / ")}），已阻断串台`,
      };
    }
  }
  if (expectedAnchors.length && !actualAnchors.length && text) {
    const raw = String(text);
    const inText = expectedAnchors.some(ea => raw.includes(ea));
    if (!inText && expH && !actH) {
      return {
        ok: false,
        crossTalkBlocked: true,
        mismatch: "session_anchor",
        errorCode: "session_anchor_mismatch",
        expectedAnchors,
        error: "回读内容缺少任务锚点且无窗口句柄证据，已阻断潜在串台",
      };
    }
  }
  return { ok: true, dualVerified: Boolean(expH ? actH === expH : true) };
}

/** 按 memberId 隔离的临界区串行互斥锁（仅锁住「开窗+注入 Prompt」，完成后立即释放） */
export function withGuiMemberInputLock(memberId, fn) {
  const key = normalizeMemberLockKey(memberId);
  let meta = guiMemberLockMeta.get(key);
  if (!meta) {
    meta = { locked: false, pending: 0, maxConcurrent: 0, inFlight: 0 };
    guiMemberLockMeta.set(key, meta);
  }
  meta.pending += 1;
  const prev = guiMemberInputChains.get(key) || Promise.resolve();
  const run = prev.then(
    () => execute(),
    () => execute()
  );
  async function execute() {
    meta.locked = true;
    meta.inFlight += 1;
    if (meta.inFlight > meta.maxConcurrent) meta.maxConcurrent = meta.inFlight;
    try {
      return await fn();
    } finally {
      meta.inFlight -= 1;
      meta.locked = meta.inFlight > 0;
      meta.pending = Math.max(0, meta.pending - 1);
    }
  }
  const tail = run.then(
    () => { if (guiMemberInputChains.get(key) === tail) guiMemberInputChains.delete(key); },
    () => { if (guiMemberInputChains.get(key) === tail) guiMemberInputChains.delete(key); }
  );
  guiMemberInputChains.set(key, tail);
  return run;
}

export function getGuiMemberLockState(memberId) {
  const meta = guiMemberLockMeta.get(normalizeMemberLockKey(memberId));
  return meta ? { ...meta } : { locked: false, pending: 0, maxConcurrent: 0, inFlight: 0 };
}

/** 全局/按成员输入互斥锁（兼容既有 withGuiInputLock(fn) 调用，亦支持传入 { memberId }） */
export function withGuiInputLock(fn, { memberId = "" } = {}) {
  return withGuiMemberInputLock(memberId || "__global__", fn);
}

function attemptBindingKey({ attemptId = "", taskId = "", runId = "", sessionAnchor = "" } = {}) {
  if (attemptId) return `att:${attemptId}`;
  if (taskId) return `task:${taskId}:${runId || "r1"}`;
  if (sessionAnchor) return `anc:${sessionAnchor}`;
  return "";
}

export function getGuiAttemptBinding(query) {
  if (typeof query === "string") {
    const direct = guiAttemptBindings.get(query) || guiAttemptBindings.get(`att:${query}`);
    if (direct) return { ...direct };
    for (const b of guiAttemptBindings.values()) {
      if (b.sessionAnchor === query || b.shortAnchor === query || b.windowHandle === query || b.taskId === query) return { ...b };
    }
    return null;
  }
  const key = attemptBindingKey(query || {});
  if (key && guiAttemptBindings.has(key)) return { ...guiAttemptBindings.get(key) };
  if (query?.sessionAnchor) {
    for (const b of guiAttemptBindings.values()) {
      if (b.sessionAnchor === query.sessionAnchor || (query.shortAnchor && b.shortAnchor === query.shortAnchor)) return { ...b };
    }
  }
  return null;
}

export function listGuiAttemptBindings(memberId = "") {
  const mid = String(memberId || "").trim();
  return [...guiAttemptBindings.values()]
    .filter(b => !mid || b.memberId === mid)
    .map(b => ({ ...b }));
}

export function clearGuiAttemptBinding(query) {
  if (!query) {
    guiAttemptBindings.clear();
    return;
  }
  if (typeof query === "string") {
    guiAttemptBindings.delete(query);
    guiAttemptBindings.delete(`att:${query}`);
    for (const [k, b] of guiAttemptBindings.entries()) {
      if (b.taskId === query || b.sessionAnchor === query || b.windowHandle === query) guiAttemptBindings.delete(k);
    }
    return;
  }
  const key = attemptBindingKey(query);
  if (key) guiAttemptBindings.delete(key);
}

function defaultMemberLockPath(memberLockKey) {
  const digest = crypto.createHash("sha256").update(String(memberLockKey || "default")).digest("hex").slice(0, 12);
  return `/tmp/projectshow-ax-session-${digest}.lock`;
}

function resolveSessionBridgeBin() {
  const envBin = String(process.env.PROJECTSHOW_AX_SESSION_BRIDGE_BIN || "").trim();
  if (envBin) {
    return { bin: envBin, ready: fs.existsSync(envBin) && fs.statSync(envBin).isFile(), fromEnv: true };
  }
  if (fs.existsSync(AX_SESSION_BRIDGE_BIN)) {
    return { bin: AX_SESSION_BRIDGE_BIN, ready: true, fromEnv: false };
  }
  if (process.platform === "darwin" && !sessionBridgeBuildAttempted && fs.existsSync(AX_SESSION_BRIDGE_SRC)) {
    sessionBridgeBuildAttempted = true;
    const tmpBin = `${AX_SESSION_BRIDGE_BIN}.build.${process.pid}.${Date.now()}`;
    try {
      execFileSync("swiftc", ["-O", "-swift-version", "5", "-parse-as-library", AX_SESSION_BRIDGE_SRC, "-o", tmpBin], {
        timeout: 90_000, stdio: "pipe",
      });
      execFileSync("codesign", ["--force", "--sign", "-", tmpBin], { timeout: 15_000, stdio: "pipe" });
      fs.chmodSync(tmpBin, 0o755);
      fs.renameSync(tmpBin, AX_SESSION_BRIDGE_BIN);
    } catch {
      try { fs.rmSync(tmpBin, { force: true }); } catch {}
    }
    if (fs.existsSync(AX_SESSION_BRIDGE_BIN)) return { bin: AX_SESSION_BRIDGE_BIN, ready: true, fromEnv: false };
  }
  return { bin: AX_SESSION_BRIDGE_BIN, ready: false, fromEnv: false };
}

function runSessionBridgeJson(flag, payload, { bin, timeoutMs = 60_000, signal: externalSignal = null } = {}) {
  return new Promise((resolve) => {
    if (externalSignal?.aborted) return resolve({ ok: false, aborted: true, error: "已停止" });
    if (!bin || !fs.existsSync(bin)) {
      resolve({ ok: false, errorCode: "session_bridge_missing", error: `未找到独立会话桥可执行文件: ${bin || AX_SESSION_BRIDGE_BIN}` });
      return;
    }
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(bin, [flag], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      resolve({ ok: false, error: scrubSecrets(`无法拉起独立会话桥: ${err?.message || err}`) });
      return;
    }

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
      resolve(res);
    };

    let killTimer;
    const terminate = result => {
      if (settled) return;
      try { child.kill("SIGTERM"); } catch {}
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 1500);
      killTimer.unref?.();
      finish(result);
    };

    const timer = setTimeout(() => terminate({ ok: false, timedOut: true, errorCode: "bridge_timeout", error: "独立会话桥调用超时" }), timeoutMs);
    timer.unref?.();
    const onAbort = () => terminate({ ok: false, aborted: true, error: "已停止" });
    if (externalSignal) {
      if (externalSignal.aborted) onAbort();
      else externalSignal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdin.on("error", err => terminate({ ok: false, error: scrubSecrets(err.message) }));
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => finish({ ok: false, error: scrubSecrets(err.message) }));
    child.on("close", () => {
      if (killTimer) clearTimeout(killTimer);
      const trimmed = stdout.trim();
      if (trimmed) {
        try { finish(JSON.parse(trimmed)); return; } catch {}
        const lines = trimmed.split(/\r?\n/).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try { finish(JSON.parse(lines[i])); return; } catch {}
        }
      }
      finish({ ok: false, error: scrubSecrets(stderr.trim() || "独立会话桥未返回有效 JSON") });
    });

    child.stdin.end(JSON.stringify(payload || {}));
  });
}

/**
 * 在指定 GUI 客户端创建/绑定会话窗口并注入发送（按 memberId 加临界区互斥锁，发完立即释放以支持多窗口并发推理）
 */
export async function pushToGuiSessionWindow(
  member,
  {
    prompt,
    autoSend = true,
    windowMode = "new",
    sessionAnchor = "",
    shortAnchor = "",
    windowHandle = "",
    memberId = "",
    taskId = "",
    runId = "",
    attemptId = "",
    pipelineId = null,
    requireDualCheck = true,
    timeoutMs = 90_000,
    newWindowTimeoutMs = 12_000,
    dryRun = false,
    signal = null,
    bridgeRunner = null,
  } = {}
) {
  const started = Date.now();
  const rawPrompt = scrubSecrets(String(prompt || ""));
  if (!rawPrompt.trim()) return { ok: false, errorCode: "empty_prompt", error: "推送内容不能为空" };

  const effectiveMemberId = String(memberId || member?.id || "").trim();
  const computedShortAnchor = String(shortAnchor || "").trim() ||
    (taskId ? formatShortTaskAnchor({ taskId, runId: runId || "r1" }) : "");
  const anchor = String(sessionAnchor || "").trim() || computedShortAnchor || `PS-RUN:adhoc:${crypto.randomUUID()}`;
  const safePrompt = computedShortAnchor ? injectShortAnchorIntoPrompt(rawPrompt, computedShortAnchor) : rawPrompt;
  const bindingKey = attemptBindingKey({ attemptId, taskId, runId, sessionAnchor: anchor });
  const priorBinding = bindingKey ? guiAttemptBindings.get(bindingKey) || null : null;
  const expectedHandle = String(windowHandle || (windowMode === "anchor" ? priorBinding?.windowHandle : "") || "").trim();

  const info = bridgeRunner
    ? { exists: true, appPath: String(member?.launchTarget || ""), appName: member?.name || "MockGUI", bundleId: member?.bundleId || "mock.gui", isUrlScheme: false }
    : inspectGuiApp(member?.launchTarget || member?.name);
  if (!info.exists || info.isUrlScheme) {
    return {
      ok: false, delivery: "ax_failed", errorCode: "app_not_found",
      error: `未在本机找到支持窗口定位的桌面 GUI 应用：${member?.launchTarget || member?.name}`,
      latencyMs: Date.now() - started,
    };
  }

  const memberLockKey = effectiveMemberId || info.bundleId || info.appPath || member?.name || "__global__";

  if (dryRun) {
    const dryHandle = expectedHandle || `dry:${memberLockKey}:${taskId || anchor}`;
    if (bindingKey) {
      guiAttemptBindings.set(bindingKey, {
        key: bindingKey, memberId: memberLockKey, taskId: taskId || null, runId: runId || null,
        attemptId: attemptId || null, pipelineId, windowHandle: dryHandle, windowTitle: `${info.appName} (dryRun)`,
        sessionAnchor: anchor, shortAnchor: computedShortAnchor || null, status: "active",
        boundAt: new Date().toISOString(),
      });
    }
    return {
      ok: true, dryRun: true, silent: true, suppressed: false, channel: "gui_bridge",
      delivery: autoSend ? "ax_sent_pending_reply" : "ax_pasted_only",
      autoSend: Boolean(autoSend), windowMode, sessionAnchor: anchor, anchorText: anchor,
      shortAnchor: computedShortAnchor || null, windowHandle: dryHandle, dualVerified: true,
      memberId: memberLockKey, taskId: taskId || null, runId: runId || null, attemptId: attemptId || null, pipelineId,
      appName: info.appName || member.name, bundleId: info.bundleId, appPath: info.appPath,
      readyPrompt: safePrompt, latencyMs: Date.now() - started,
    };
  }

  let resolved = { bin: "", ready: true };
  if (!bridgeRunner) {
    resolved = resolveSessionBridgeBin();
    if (!resolved.ready) {
      return {
        ok: false, delivery: "ax_failed", errorCode: "session_bridge_missing",
        readyPrompt: safePrompt, sessionAnchor: anchor, shortAnchor: computedShortAnchor || null,
        error: "未找到独立会话桥 dist/ax-session-bridge（可运行 bash hosts/mac/build-session-bridge.sh 编译），未写入现有窗口",
      };
    }
  }

  const envLockPath = String(process.env.PROJECTSHOW_AX_SESSION_LOCK_PATH || "").trim();
  const lockPath = envLockPath || defaultMemberLockPath(memberLockKey);
  const invoke = bridgeRunner || ((flag, payload, opts) => runSessionBridgeJson(flag, payload, opts));

  const res = await withGuiMemberInputLock(memberLockKey, () => invoke("--session-chat", {
    bundleId: info.bundleId,
    appPath: info.appPath,
    prompt: safePrompt,
    autoSend: Boolean(autoSend),
    windowMode,
    sessionAnchor: anchor,
    ...(computedShortAnchor ? { shortAnchor: computedShortAnchor } : {}),
    ...(expectedHandle ? { windowHandle: expectedHandle } : {}),
    requireDualCheck: Boolean(requireDualCheck),
    newWindowTimeoutMs,
    lockPath,
  }, {
    bin: resolved.bin,
    timeoutMs: Math.max(timeoutMs, newWindowTimeoutMs + 45_000),
    signal,
  }));

  const returnedHandle = String(res.windowHandle || "").trim();
  const isDetachedErr =
    res.errorCode === "window_detached" ||
    Boolean(res.windowDetached) ||
    (Boolean(expectedHandle) && (res.errorCode === "window_not_found" || Boolean(res.windowLost)));

  if (!res.ok) {
    if (isDetachedErr && bindingKey && guiAttemptBindings.has(bindingKey)) {
      const b = guiAttemptBindings.get(bindingKey);
      b.status = "window_detached";
      b.detachedAt = new Date().toISOString();
    }
    const effectiveErrorCode = isDetachedErr
      ? (expectedHandle || res.errorCode === "window_detached" ? "window_detached" : (res.errorCode || "window_not_found"))
      : (res.errorCode || null);
    return {
      ok: false,
      silent: res.silent !== false,
      channel: "gui_bridge",
      delivery: isDetachedErr ? "window_detached" : (res.delivery || "ax_failed"),
      autoSend: Boolean(autoSend),
      windowMode: res.windowMode || windowMode,
      sessionAnchor: res.anchorText || res.sessionAnchor || anchor,
      shortAnchor: res.shortAnchor || computedShortAnchor || null,
      windowHandle: returnedHandle || expectedHandle || null,
      windowTitle: res.windowTitle || "",
      sendMethod: res.sendMethod || null,
      windowCreateMethod: res.windowCreateMethod || null,
      supportsMultiWindowConcurrent: res.supportsMultiWindowConcurrent,
      appName: info.appName || member.name,
      bundleId: info.bundleId,
      appPath: info.appPath,
      needsAccessibility: Boolean(res.needsAccessibility),
      readyPrompt: safePrompt,
      errorCode: effectiveErrorCode,
      ...(isDetachedErr ? { detached: true, windowDetached: true, windowLost: true, abortedSafely: true } : {}),
      ...(res.windowLost ? { windowLost: true } : {}),
      ...(res.crossTalkBlocked ? { crossTalkBlocked: true } : {}),
      timedOut: res.timedOut === true,
      latencyMs: res.latencyMs || (Date.now() - started),
      error: scrubSecrets(res.error || (isDetachedErr ? "目标会话窗口已关闭（window_detached），已安全中止" : "会话窗口派工失败")),
    };
  }

  // 续发态做 JS 侧兜底双校验（句柄与锚点）
  if (requireDualCheck && windowMode === "anchor") {
    const check = verifyGuiWindowBinding({
      expectedHandle,
      actualHandle: returnedHandle,
      expectedAnchor: anchor,
      expectedShortAnchor: computedShortAnchor,
      actualAnchor: res.anchorText || res.sessionAnchor || "",
      actualShortAnchor: res.shortAnchor || "",
    });
    if (!check.ok) {
      return {
        ok: false,
        silent: true,
        channel: "gui_bridge",
        delivery: check.errorCode,
        autoSend: Boolean(autoSend),
        windowMode,
        sessionAnchor: anchor,
        shortAnchor: computedShortAnchor || null,
        windowHandle: returnedHandle || expectedHandle || null,
        errorCode: check.errorCode,
        crossTalkBlocked: Boolean(check.crossTalkBlocked),
        abortedSafely: true,
        readyPrompt: safePrompt,
        latencyMs: res.latencyMs || (Date.now() - started),
        error: check.error,
      };
    }
  }

  const boundHandle = returnedHandle || expectedHandle || null;
  if (bindingKey) {
    guiAttemptBindings.set(bindingKey, {
      key: bindingKey,
      memberId: memberLockKey,
      taskId: taskId || null,
      runId: runId || null,
      attemptId: attemptId || null,
      pipelineId,
      windowHandle: boundHandle,
      windowTitle: res.windowTitle || "",
      sessionAnchor: res.anchorText || res.sessionAnchor || anchor,
      shortAnchor: res.shortAnchor || computedShortAnchor || null,
      status: "active",
      boundAt: new Date().toISOString(),
    });
  }

  return {
    ok: true,
    silent: res.silent !== false,
    channel: "gui_bridge",
    delivery: res.delivery || "ax_sent_pending_reply",
    autoSend: Boolean(autoSend),
    windowMode: res.windowMode || windowMode,
    sessionAnchor: res.anchorText || res.sessionAnchor || anchor,
    shortAnchor: res.shortAnchor || computedShortAnchor || null,
    windowHandle: boundHandle,
    dualVerified: Boolean(res.dualVerified ?? (boundHandle && (computedShortAnchor || anchor))),
    memberId: memberLockKey,
    taskId: taskId || null,
    runId: runId || null,
    attemptId: attemptId || null,
    pipelineId,
    windowTitle: res.windowTitle || "",
    sendMethod: res.sendMethod || null,
    windowCreateMethod: res.windowCreateMethod || null,
    supportsMultiWindowConcurrent: res.supportsMultiWindowConcurrent,
    appName: info.appName || member.name,
    bundleId: info.bundleId,
    appPath: info.appPath,
    needsAccessibility: Boolean(res.needsAccessibility),
    readyPrompt: safePrompt,
    errorCode: null,
    timedOut: false,
    latencyMs: res.latencyMs || (Date.now() - started),
  };
}

/**
 * 只读提取指定会话窗口回复（锁外并发执行；支持窗口句柄 + 短任务锚点双校验，窗口意外关闭时标记 window_detached 安全中止）
 */
export async function readLatestFromGuiClientSession(
  member,
  {
    sessionAnchor = "",
    shortAnchor = "",
    windowHandle = "",
    attemptId = "",
    taskId = "",
    runId = "",
    requireDualCheck = true,
    allowPrimaryFallback = false,
    maxBlocks = 24,
    prompt = "",
    dryRun = false,
    signal = null,
    bridgeRunner = null,
  } = {}
) {
  const started = Date.now();
  const bindingKey = attemptBindingKey({ attemptId, taskId, runId, sessionAnchor });
  const stored = bindingKey ? guiAttemptBindings.get(bindingKey) || null : getGuiAttemptBinding({ sessionAnchor, shortAnchor });
  const anchor = String(sessionAnchor || stored?.sessionAnchor || "").trim();
  const effectiveShortAnchor = String(shortAnchor || stored?.shortAnchor || (taskId ? formatShortTaskAnchor({ taskId, runId: runId || "r1" }) : "")).trim();
  const effectiveHandle = String(windowHandle || stored?.windowHandle || "").trim();

  if (!anchor && !effectiveShortAnchor) {
    return { ok: false, errorCode: "missing_anchor", error: "sessionAnchor 或 shortAnchor 不能为空" };
  }
  const info = bridgeRunner
    ? { exists: true, appPath: String(member?.launchTarget || ""), appName: member?.name || "MockGUI", bundleId: member?.bundleId || "mock.gui", isUrlScheme: false }
    : inspectGuiApp(member?.launchTarget || member?.name);
  if (!info.exists) {
    return { ok: false, errorCode: "app_not_found", error: `未在本机找到桌面应用：${member?.launchTarget || member?.name}` };
  }
  if (dryRun) {
    const dryText = `[dryRun] 已从会话窗口锚点 ${effectiveShortAnchor || anchor} 读取 ${member.name} 的完成回复。`;
    const completionCheck = evaluateGuiReplyCompletion(dryText, { prompt, delivery: "ax_read" });
    return {
      ok: true, dryRun: true, silent: true, suppressed: !completionCheck.isTaskCompleted,
      text: completionCheck.isTaskCompleted ? completionCheck.cleanedText : "",
      completionCheck, blockCount: 1, anchorText: anchor, shortAnchor: effectiveShortAnchor || null,
      windowHandle: effectiveHandle || null, dualVerified: true, latencyMs: Date.now() - started,
    };
  }

  let resolved = { bin: "", ready: true };
  if (!bridgeRunner) {
    resolved = resolveSessionBridgeBin();
    if (!resolved.ready) {
      return { ok: false, errorCode: "session_bridge_missing", error: "未找到独立会话桥 dist/ax-session-bridge" };
    }
  }

  const invoke = bridgeRunner || ((flag, payload, opts) => runSessionBridgeJson(flag, payload, opts));
  const ax = await invoke("--session-read", {
    bundleId: info.bundleId,
    appPath: info.appPath,
    sessionAnchor: anchor,
    ...(effectiveShortAnchor ? { shortAnchor: effectiveShortAnchor } : {}),
    ...(effectiveHandle ? { windowHandle: effectiveHandle } : {}),
    requireDualCheck: Boolean(requireDualCheck),
    maxBlocks,
    allowPrimaryFallback: Boolean(allowPrimaryFallback),
  }, { bin: resolved.bin, timeoutMs: 15_000, signal });

  if (!ax.ok) {
    const isDetached =
      ax.errorCode === "window_detached" ||
      Boolean(ax.windowDetached) ||
      ax.errorCode === "window_not_found" ||
      Boolean(ax.windowLost);
    if (isDetached && stored) {
      stored.status = "window_detached";
      stored.detachedAt = new Date().toISOString();
    }
    const finalErrorCode = isDetached
      ? (effectiveHandle || ax.errorCode === "window_detached" ? "window_detached" : (ax.errorCode || "window_not_found"))
      : (ax.errorCode || null);
    return {
      ok: false,
      windowLost: isDetached,
      ...(isDetached ? { detached: true, windowDetached: true, abortedSafely: true } : {}),
      ...(ax.crossTalkBlocked ? { crossTalkBlocked: true } : {}),
      errorCode: finalErrorCode,
      windowHandle: effectiveHandle || null,
      anchorText: anchor,
      shortAnchor: effectiveShortAnchor || null,
      needsAccessibility: Boolean(ax.needsAccessibility),
      error: scrubSecrets(ax.error || (isDetached ? "绑定窗口已关闭（window_detached），已安全中止回读" : "读取会话窗口文本失败")),
      latencyMs: ax.latencyMs || (Date.now() - started),
    };
  }

  if (requireDualCheck) {
    const check = verifyGuiWindowBinding({
      expectedHandle: effectiveHandle,
      actualHandle: ax.windowHandle || "",
      expectedAnchor: anchor,
      expectedShortAnchor: effectiveShortAnchor,
      actualAnchor: ax.anchorText || "",
      actualShortAnchor: ax.shortAnchor || "",
      text: ax.text || "",
    });
    if (!check.ok) {
      return {
        ok: false,
        crossTalkBlocked: Boolean(check.crossTalkBlocked),
        abortedSafely: true,
        errorCode: check.errorCode,
        windowHandle: ax.windowHandle || effectiveHandle || null,
        anchorText: anchor,
        shortAnchor: effectiveShortAnchor || null,
        error: check.error,
        latencyMs: ax.latencyMs || (Date.now() - started),
      };
    }
  }

  const completionCheck = evaluateGuiReplyCompletion(ax.text || "", {
    prompt,
    delivery: "ax_read",
    streamingActive: Boolean(ax.streamingActive),
  });
  return {
    ok: true,
    silent: true,
    suppressed: !completionCheck.isTaskCompleted,
    text: completionCheck.isTaskCompleted ? completionCheck.cleanedText : "",
    completionCheck,
    blockCount: ax.blockCount || 0,
    windowTitle: ax.windowTitle || "",
    windowHandle: ax.windowHandle || effectiveHandle || null,
    anchorText: anchor,
    shortAnchor: ax.shortAnchor || effectiveShortAnchor || null,
    dualVerified: Boolean(ax.dualVerified ?? true),
    latencyMs: ax.latencyMs || (Date.now() - started),
  };
}
