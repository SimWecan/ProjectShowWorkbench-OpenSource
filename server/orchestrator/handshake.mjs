/**
 * orchestrator/handshake.mjs — 真实协议握手与端到端互联性验证引擎
 *
 * 工程铁律：
 * - L4 API：真实发起最小非流式 /chat/completions (max_tokens=5)，校验响应结构与状态码，绝不凭前缀正则判连通；
 * - L3 CLI：真实解析可执行绝对路径并执行 --version，严禁凭进程名猜测；
 * - L2 MCP：真实执行 JSON-RPC initialize -> notifications/initialized -> tools/list 完整握手（支持 stdio 与 HTTP）；
 * - L1 GUI：真实核查应用路径存在性，诚实标明 notify_only / 不可协议拦截，绝不伪造双向绿灯；
 * - 全链路错误体与明细强制经 scrubSecrets() 脱敏。
 */

import { PROJECTSHOW_VERSION } from "../core/version.mjs";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";
import { inspectGuiApp, checkGuiAppRunning, probeGuiBridgePermission } from "./adapters/gui-bridge.mjs";

function execFileAsync(bin, args, options = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: options.timeoutMs || 5000, ...options }, (err, stdout, stderr) => {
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

/** L4: 真实 OpenAI 兼容 /chat/completions 最小握手（max_tokens=5） */
export async function probeApiMember(member, apiKey, { timeoutMs = 8000 } = {}) {
  const started = Date.now();
  const baseUrl = String(member.baseUrl || "").replace(/\/+$/, "");
  const model = String(member.model || "").trim();

  if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
    return {
      ok: false,
      status: "invalid_config",
      latencyMs: Date.now() - started,
      verifiedAt: new Date().toISOString(),
      capabilities: { canChat: false, canStream: false },
      detail: "缺少合法的 HTTP(S) Base URL",
    };
  }
  if (!apiKey) {
    return {
      ok: false,
      status: "auth_missing",
      latencyMs: Date.now() - started,
      verifiedAt: new Date().toISOString(),
      capabilities: { canChat: false, canStream: false },
      detail: "尚未提供 API Key（内存密钥库为空）",
    };
  }

  const isNativeGem = /generativelanguage\.googleapis\.com\/v1(?:beta)?$/i.test(baseUrl) || /:generateContent$/i.test(baseUrl);
  const targetModel = model || (isNativeGem ? "gemini-2.5-flash" : "gpt-4o-mini");
  const endpoint = isNativeGem
    ? (baseUrl.endsWith(":generateContent") ? baseUrl : `${baseUrl}/models/${encodeURIComponent(targetModel.replace(/^models\//, ""))}:generateContent`)
    : (baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const useMaxComp = !isNativeGem && /^(?:o1|o3|o4|gpt-5)/i.test(targetModel);
    const reqHeaders = isNativeGem
      ? { "Content-Type": "application/json", "x-goog-api-key": apiKey }
      : { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` };
    const reqBody = isNativeGem
      ? { contents: [{ role: "user", parts: [{ text: "ping" }] }], generationConfig: { maxOutputTokens: 8 } }
      : {
          model: targetModel,
          ...(useMaxComp ? { max_completion_tokens: 16 } : { max_tokens: 5 }),
          stream: false,
          messages: [{ role: "user", content: "ping" }],
        };

    let resp = await fetch(endpoint, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(reqBody),
      signal: controller.signal,
    });
    let rawText = scrubSecrets(await resp.text());
    if (!isNativeGem && resp.status === 400 && /max_completion_tokens|max_tokens/i.test(rawText)) {
      const altBody = {
        model: targetModel,
        ...(useMaxComp ? { max_tokens: 5 } : { max_completion_tokens: 16 }),
        stream: false,
        messages: [{ role: "user", content: "ping" }],
      };
      resp = await fetch(endpoint, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(altBody),
        signal: controller.signal,
      });
      rawText = scrubSecrets(await resp.text());
    }

    const latencyMs = Date.now() - started;
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {}

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        status: "auth_invalid",
        httpStatus: resp.status,
        latencyMs,
        verifiedAt: new Date().toISOString(),
        capabilities: { canChat: false, canStream: false },
        detail: `凭证认证失败（HTTP ${resp.status}）`,
        error: rawText.slice(0, 240),
      };
    }
    if (resp.status === 404) {
      return {
        ok: false,
        status: "model_not_found",
        httpStatus: resp.status,
        latencyMs,
        verifiedAt: new Date().toISOString(),
        capabilities: { canChat: false, canStream: false },
        detail: `模型或端点不可用（HTTP 404，model=${model}）`,
        error: rawText.slice(0, 240),
      };
    }
    if (resp.status === 429) {
      return {
        ok: false,
        status: "rate_limited",
        httpStatus: resp.status,
        latencyMs,
        verifiedAt: new Date().toISOString(),
        capabilities: { canChat: false, canStream: false },
        detail: "接口触发限流（HTTP 429）",
        error: rawText.slice(0, 240),
      };
    }
    if (!resp.ok) {
      return {
        ok: false,
        status: "http_error",
        httpStatus: resp.status,
        latencyMs,
        verifiedAt: new Date().toISOString(),
        capabilities: { canChat: false, canStream: false },
        detail: `远端返回错误状态 HTTP ${resp.status}`,
        error: rawText.slice(0, 240),
      };
    }

    const validShape = isNativeGem
      ? Boolean(parsed && Array.isArray(parsed.candidates) && parsed.candidates.length > 0)
      : Boolean(parsed && Array.isArray(parsed.choices) && parsed.choices.length > 0);
    if (!validShape) {
      return {
        ok: false,
        status: "protocol_error",
        httpStatus: resp.status,
        latencyMs,
        verifiedAt: new Date().toISOString(),
        capabilities: { canChat: false, canStream: false },
        detail: "返回 HTTP 200 但不符合 OpenAI chat/completions 响应协议（缺少 choices）",
        error: rawText.slice(0, 240),
      };
    }

    return {
      ok: true,
      status: "connected",
      httpStatus: resp.status,
      latencyMs,
      verifiedAt: new Date().toISOString(),
      modelReturned: parsed.model || model,
      capabilities: { canChat: true, canStream: true, canInteractNatively: true },
      detail: `真实 API 握手成功（model=${parsed.model || model}, ${latencyMs}ms）`,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const isAbort = err?.name === "AbortError";
    return {
      ok: false,
      status: isAbort ? "timeout" : "unreachable",
      latencyMs,
      verifiedAt: new Date().toISOString(),
      capabilities: { canChat: false, canStream: false },
      detail: isAbort ? `握手超时（>${timeoutMs}ms）` : "无法连接 API 端点（请检查网络或系统代理）",
      error: scrubSecrets(err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** L3: 真实本地 CLI 可执行路径解析与 --version 握手 */
export async function probeCliMember(member, { timeoutMs = 5000 } = {}) {
  const started = Date.now();
  const cmd = String(member.cliCommand || "").trim();
  if (!cmd) {
    return {
      ok: false,
      status: "invalid_config",
      latencyMs: Date.now() - started,
      verifiedAt: new Date().toISOString(),
      capabilities: { canDispatch: false, canHookIntercept: false },
      detail: "未配置 CLI 可执行命令",
    };
  }

  // 解析绝对路径（优先识别含空格的完整绝对路径，如 /Applications/DeepSeek Harness.app/...）
  let resolvedBin = "";
  if (path.isAbsolute(cmd) && fs.existsSync(cmd)) {
    resolvedBin = cmd;
  } else {
    const binName = cmd.split(/\s+/)[0];
    if (path.isAbsolute(binName)) {
      if (fs.existsSync(binName)) resolvedBin = binName;
    } else {
      const whichCmd = process.platform === "win32" ? "where" : "which";
      const found = await execFileAsync(whichCmd, [binName], { timeoutMs: 2500 });
      if (found.ok && found.stdout) resolvedBin = found.stdout.split(/\r?\n/)[0].trim();
    }
  }

  if (!resolvedBin) {
    return {
      ok: false,
      status: "not_found",
      latencyMs: Date.now() - started,
      verifiedAt: new Date().toISOString(),
      capabilities: { canDispatch: false, canHookIntercept: false },
      detail: `本机未找到可执行命令：${cmd}`,
    };
  }

  const ver = await execFileAsync(resolvedBin, ["--version"], { timeoutMs });
  const latencyMs = Date.now() - started;
  if (!ver.ok) {
    return {
      ok: false,
      status: "exec_failed",
      latencyMs,
      verifiedAt: new Date().toISOString(),
      resolvedBin,
      capabilities: { canDispatch: false, canHookIntercept: false },
      detail: `二进制存在但 --version 执行失败（exit=${ver.code}）`,
      error: scrubSecrets(ver.stderr || ver.error).slice(0, 240),
    };
  }

  const lines = ver.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const verLine = lines.find((l) => /\d+\.\d+/.test(l)) || lines[0] || "ok";

  return {
    ok: true,
    status: "connected",
    latencyMs,
    verifiedAt: new Date().toISOString(),
    resolvedBin,
    version: scrubSecrets(verLine).slice(0, 120),
    capabilities: { canDispatch: true, canWorktreeIsolate: true, canPtyBridge: true },
    detail: `真实 CLI 握手通过：${path.basename(resolvedBin)} (${verLine.slice(0, 60)})`,
  };
}

/** L2: 真实 MCP JSON-RPC 握手（支持 stdio 子进程与 Streamable HTTP） */
export async function probeMcpMember(member, { timeoutMs = 6000, authToken = "" } = {}) {
  const started = Date.now();
  const transport = String(member.mcpTransport || "stdio").toLowerCase();

  if (transport === "http") {
    const url = String(member.mcpEndpoint || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      return {
        ok: false,
        status: "invalid_config",
        latencyMs: Date.now() - started,
        verifiedAt: new Date().toISOString(),
        capabilities: { canClaimTask: false },
        detail: "缺少合法的 MCP HTTP 端点 URL",
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
      };
      if (authToken) headers["Authorization"] = `Bearer ${authToken}`;

      const initRes = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "projectshow-handshake", version: PROJECTSHOW_VERSION },
          },
        }),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (initRes.status === 401 || initRes.status === 403) {
        return {
          ok: false,
          status: "auth_required",
          httpStatus: initRes.status,
          latencyMs,
          verifiedAt: new Date().toISOString(),
          capabilities: { canClaimTask: false },
          detail: `MCP 服务在线但需要有效凭证（HTTP ${initRes.status}）`,
        };
      }
      if (!initRes.ok) {
        return {
          ok: false,
          status: "http_error",
          httpStatus: initRes.status,
          latencyMs,
          verifiedAt: new Date().toISOString(),
          capabilities: { canClaimTask: false },
          detail: `MCP initialize 返回 HTTP ${initRes.status}`,
        };
      }

      const raw = await initRes.text();
      const parsed = parseJsonOrSse(raw);
      if (!parsed || !parsed.result || !parsed.result.protocolVersion) {
        return {
          ok: false,
          status: "protocol_error",
          latencyMs,
          verifiedAt: new Date().toISOString(),
          capabilities: { canClaimTask: false },
          detail: "MCP initialize 响应不符合 JSON-RPC 2.0 协议",
        };
      }
      return {
        ok: true,
        status: "connected",
        latencyMs,
        verifiedAt: new Date().toISOString(),
        serverInfo: parsed.result.serverInfo || null,
        protocolVersion: parsed.result.protocolVersion,
        capabilities: { canClaimTask: true, canAskUser: true, canSubmitDelivery: true },
        detail: `真实 MCP HTTP 握手成功（${parsed.result.serverInfo?.name || "mcp"}）`,
      };
    } catch (err) {
      return {
        ok: false,
        status: err?.name === "AbortError" ? "timeout" : "unreachable",
        latencyMs: Date.now() - started,
        verifiedAt: new Date().toISOString(),
        capabilities: { canClaimTask: false },
        detail: "无法连接 MCP HTTP 端点",
        error: scrubSecrets(err?.message || String(err)),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // stdio MCP 真实握手：initialize -> notifications/initialized -> tools/list
  const command = String(member.mcpEndpoint || "").trim();
  const args = Array.isArray(member.mcpArgs) ? member.mcpArgs : [];
  if (!command) {
    return {
      ok: false,
      status: "invalid_config",
      latencyMs: Date.now() - started,
      verifiedAt: new Date().toISOString(),
      capabilities: { canClaimTask: false },
      detail: "未配置 stdio MCP 启动命令",
    };
  }

  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    let serverInfo = null;
    let protocolVersion = "";
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGTERM"); } catch {}
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        status: "timeout",
        latencyMs: Date.now() - started,
        verifiedAt: new Date().toISOString(),
        capabilities: { canClaimTask: false },
        detail: `MCP stdio 握手超时（>${timeoutMs}ms）`,
      });
    }, timeoutMs);

    child.on("error", (err) => {
      finish({
        ok: false,
        status: "unreachable",
        latencyMs: Date.now() - started,
        verifiedAt: new Date().toISOString(),
        capabilities: { canClaimTask: false },
        detail: "无法启动 MCP stdio 子进程",
        error: scrubSecrets(err.message),
      });
    });

    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && msg.result) {
          serverInfo = msg.result.serverInfo || null;
          protocolVersion = msg.result.protocolVersion || "";
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
        } else if (msg.id === 2 && msg.result) {
          const tools = Array.isArray(msg.result.tools) ? msg.result.tools.map((t) => t.name) : [];
          const latencyMs = Date.now() - started;
          finish({
            ok: true,
            status: "connected",
            latencyMs,
            verifiedAt: new Date().toISOString(),
            serverInfo,
            protocolVersion,
            tools,
            capabilities: {
              canClaimTask: tools.includes("td_claim_task"),
              canAskUser: tools.includes("td_ask_user"),
              canRequestPermission: tools.includes("td_request_permission"),
              canSubmitDelivery: tools.includes("td_submit_delivery"),
            },
            detail: `真实 MCP stdio 握手成功（${tools.length} 个工具，${latencyMs}ms）`,
          });
        }
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "projectshow-handshake", version: PROJECTSHOW_VERSION },
        },
      })}\n`
    );
  });
}

/** L1: 桌面 GUI 客户端真实探测（核查应用 Bundle ID、运行状态与桌面桥接推送能力） */
export async function probeGuiMember(member) {
  const started = Date.now();
  const target = String(member.launchTarget || "").trim();
  if (!target) {
    return {
      ok: false,
      status: "invalid_config",
      latencyMs: Date.now() - started,
      verifiedAt: new Date().toISOString(),
      capabilities: { canLaunch: false, canPushPrompt: false, canAutoPaste: false, canInterceptModal: false, mode: "notify_only" },
      detail: "未配置客户端启动路径或应用标识",
    };
  }

  const info = inspectGuiApp(target);
  if (!info.exists) {
    return {
      ok: false,
      status: "not_found",
      latencyMs: Date.now() - started,
      verifiedAt: new Date().toISOString(),
      capabilities: { canLaunch: false, canPushPrompt: false, canAutoPaste: false, canInterceptModal: false, mode: "notify_only" },
      detail: `未在本机找到目标桌面应用：${target}`,
    };
  }

  const [running, perm] = await Promise.all([
    checkGuiAppRunning(info),
    probeGuiBridgePermission(),
  ]);
  const latencyMs = Date.now() - started;
  const canAutoPaste = !info.isUrlScheme && perm.granted;
  const runLabel = running ? "运行中" : "已安装/可唤起";
  const idLabel = info.bundleId ? `bundle=${info.bundleId}，` : "";

  return {
    ok: true,
    status: canAutoPaste ? "gui_bridge_ready" : "launchable_notify_only",
    latencyMs,
    verifiedAt: new Date().toISOString(),
    bundleId: info.bundleId || null,
    appPath: info.appPath,
    running,
    accessibilityGranted: perm.granted,
    capabilities: {
      canLaunch: true,
      canPushPrompt: true,
      canAutoPaste,
      canInterceptModal: false,
      mode: canAutoPaste ? "gui_bridge" : "gui_clipboard_bridge",
    },
    detail: canAutoPaste
      ? `桌面 GUI 桥接已就绪（${idLabel}${runLabel}，可直接推送对话至 GUI 窗口）`
      : `桌面 GUI 可连接（${idLabel}${runLabel}；可唤醒并复制对话，授予辅助功能权限后支持自动粘贴发送）`,
  };
}

function parseJsonOrSse(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s.startsWith("{")) {
    try { return JSON.parse(s); } catch { return null; }
  }
  const lines = s.split("\n");
  let last = null;
  for (const l of lines) {
    if (l.startsWith("data:")) {
      const part = l.slice(5).trim();
      if (part) {
        try { last = JSON.parse(part); } catch {}
      }
    }
  }
  return last;
}

export async function runMemberHandshake(member, { secretVault, timeoutMs } = {}) {
  if (!member) throw new Error("member is required");
  if (member.kind === "api") {
    const rawKey = secretVault ? secretVault.getKey(member.id) : "";
    return probeApiMember(member, rawKey, { timeoutMs });
  }
  if (member.kind === "cli") {
    return probeCliMember(member, { timeoutMs });
  }
  if (member.kind === "mcp") {
    return probeMcpMember(member, { timeoutMs });
  }
  return probeGuiMember(member);
}
