import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { scrubSecrets } from "../core/protocol.mjs";
import { LocalMetrics, readCompletion, readModelRss } from "./local-metrics.mjs";
import { SecretaryProvider } from "./provider.mjs";
import { conforms } from "./plan-schema.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MODEL = "projectshow-qwen3";
const INPUT = 2500;
const CONTEXT = 4096;
const DEFAULT_IDLE_SECONDS = 1800; // 30min 低强度常驻窗口，避免频繁冷启动卡顿
const DEFAULT_STANDBY_AFTER_MS = 20_000; // 推理结束后 20s 无新请求自动切入「低强度待命」
const DEFAULT_KEEPALIVE_INTERVAL_MS = 240_000; // 4min 降频保活心跳（极轻单 token 探测，不占推理槽位）
const DEFAULT_RSS_LIMIT_BYTES = 2_000_000_000; // 2GB 硬护栏，超限立即暂停保活释放内存
const safeText = value => value.replaceAll("<|", "< |").replaceAll("</data_context>", "＜/data_context＞");
const failure = message => Object.assign(new Error(message), { statusCode: 503 });

// Tokenize the final chat template, then pass those exact IDs to /completion.
// Never slice a rendered prompt: this would drop role delimiters and the request.
export async function fitLocalInput({ systemPrompt, localInput, messages, structuredInput }, encode) {
  if (structuredInput) {
    // A partial diff or JSON document cannot serve as evidence.
    const tokens = await encode([{ role: "system", content: systemPrompt }, ...messages]);
    if (tokens.length > INPUT) throw failure("技能输入超过 2500 token，请缩小证据范围");
    return { tokens, clipped: false };
  }
  const { request, context, memory } = localInput ?? {
    request: messages.at(-1).content, context: {}, memory: "",
  };
  const compact = {
    delegationMode: context.delegationMode, workMode: context.workMode,
    tokenLedger: context.tokenLedger,
    project: context.project?.name, selectedTaskId: context.selectedTaskId,
    availableMembers: context.availableMembers?.map(m => m.name),
    activeTaskTreeBranch: context.activeTaskTreeBranch?.slice(0, 1),
  };
  const system = systemPrompt + "\n不要逐字复述输入或重复句子。只使用已列出的成员。无需派工时用 directAnswer 回答，suggestedMember 为空，steps 为空。仅支持 ui.focus_panel，非导航请求 uiActions 为空。";
  const render = async (snapshot, notes, text) => {
    const data = scrubSecrets(JSON.stringify(snapshot));
    const content = "<data_context>\n" + safeText(data + "\n" + notes) +
      "\n</data_context>\n用户请求：" + safeText(text);
    return encode([{ role: "system", content: system }, { role: "user", content }]);
  };
  const chars = Array.from(request);
  const shortened = n => chars.slice(0, Math.ceil(n / 2)).join("") +
    "\n[中间内容已裁剪]\n" + chars.slice(chars.length - Math.floor(n / 2)).join("");
  // Limit oversized material before asking the tokenizer to process it.
  const initial = chars.length > 12000 ? shortened(12000) : request;
  const full = JSON.stringify(context).length < 32000;
  if (full) {
    const tokens = await render(context, memory, initial);
    if (tokens.length <= INPUT) return { tokens, clipped: initial !== request };
  }
  const reduced = await render(compact, "", initial);
  if (reduced.length <= INPUT) return { tokens: reduced, clipped: true };
  let low = 0, high = Math.min(chars.length, 12000), best;
  while (low <= high) {
    const n = Math.floor((low + high) / 2);
    const tokens = await render(compact, "", shortened(n));
    if (tokens.length <= INPUT) { best = tokens; low = n + 1; }
    else high = n - 1;
  }
  if (!best || low <= 1) throw failure("本地秘书必要上下文超出输入预算");
  return { tokens: best, clipped: true, requestClipped: true };
}

export class LocalSlmProvider extends SecretaryProvider {
  #starting;
  #metrics;
  #keepaliveTimer = null;
  #lastActivityAt = 0;
  #lastKeepaliveAt = 0;
  #keepalivePings = 0;
  #rssGuardTriggered = false;
  #disposed = false;
  #readRss;
  constructor({
    dataDir,
    onMetrics,
    port = process.env.PROJECTSHOW_SLM_PORT || 17891,
    idleSeconds = Number(process.env.PROJECTSHOW_SLM_IDLE_SECONDS || DEFAULT_IDLE_SECONDS),
    standbyAfterMs = Number(process.env.PROJECTSHOW_SLM_STANDBY_MS || DEFAULT_STANDBY_AFTER_MS),
    keepaliveIntervalMs = Number(process.env.PROJECTSHOW_SLM_KEEPALIVE_MS || DEFAULT_KEEPALIVE_INTERVAL_MS),
    rssLimitBytes = Number(process.env.PROJECTSHOW_SLM_RSS_LIMIT_BYTES || DEFAULT_RSS_LIMIT_BYTES),
    keepaliveEnabled = process.env.PROJECTSHOW_SLM_KEEPALIVE !== "0",
    kvCacheType = process.env.PROJECTSHOW_SLM_KV_TYPE || "q8_0",
    readRss = readModelRss,
  }) {
    super("local");
    if (!/^[1-9]\d{0,4}$/.test(String(port)) || Number(port) > 65535) throw Error("Invalid local SLM port");
    this.port = String(port);
    this.url = "http://127.0.0.1:" + port;
    this.dir = path.join(fs.realpathSync(dataDir), "local-slm");
    this.#readRss = readRss;
    this.#metrics = new LocalMetrics(this.dir, onMetrics, readRss);
    this.keyPath = path.join(this.dir, ".api-key");
    this.idleSeconds = Number.isFinite(idleSeconds) && idleSeconds > 0 ? Math.round(idleSeconds) : DEFAULT_IDLE_SECONDS;
    this.standbyAfterMs = Number.isFinite(standbyAfterMs) && standbyAfterMs >= 0 ? standbyAfterMs : DEFAULT_STANDBY_AFTER_MS;
    this.keepaliveIntervalMs = Number.isFinite(keepaliveIntervalMs) && keepaliveIntervalMs >= 1000
      ? keepaliveIntervalMs
      : DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.rssLimitBytes = Number.isFinite(rssLimitBytes) && rssLimitBytes > 0 ? rssLimitBytes : DEFAULT_RSS_LIMIT_BYTES;
    this.keepaliveEnabled = Boolean(keepaliveEnabled);
    this.kvCacheType = /^(?:f16|q8_0|q4_0)$/.test(String(kvCacheType)) ? String(kvCacheType) : "q8_0";
    this.managed = this.dir === path.join(ROOT, "data/local-slm") &&
      fs.existsSync(path.join(this.dir, "runtime/llama-server")) &&
      fs.existsSync(path.join(this.dir, "Qwen3-1.7B-Q4_K_M.gguf"));
  }

  get ready() { return this.managed || fs.existsSync(this.keyPath); }

  settings(input, base) {
    if (!this.ready) return {};
    const enabled = typeof input.enabled === "boolean" ? input.enabled : (base?.enabled ?? true);
    return { provider: "local", enabled, model: MODEL, baseUrl: "", thinkingLevel: "none" };
  }

  keepaliveInfo() {
    return {
      mode: this.keepaliveEnabled ? "low_power_resident" : "on_demand",
      active: Boolean(this.#keepaliveTimer),
      intervalSeconds: Math.round(this.keepaliveIntervalMs / 1000),
      standbyAfterSeconds: Math.round(this.standbyAfterMs / 1000),
      rssLimitBytes: this.rssLimitBytes,
      rssGuardTriggered: this.#rssGuardTriggered,
      kvCacheType: this.kvCacheType,
      pings: this.#keepalivePings,
    };
  }

  metadata() {
    return {
      ...super.metadata(),
      local: {
        installed: this.ready,
        model: MODEL,
        inputLimit: INPUT,
        context: CONTEXT,
        idleSeconds: this.idleSeconds,
        keepalive: this.keepaliveInfo(),
      },
    };
  }

  #ensureKeepaliveLoop() {
    if (this.#disposed || !this.keepaliveEnabled || !this.managed || this.#keepaliveTimer) return;
    this.#keepaliveTimer = setInterval(() => {
      this.keepaliveTick().catch(() => {});
    }, this.keepaliveIntervalMs);
    this.#keepaliveTimer.unref?.();
  }

  stopKeepalive() {
    if (this.#keepaliveTimer) {
      clearInterval(this.#keepaliveTimer);
      this.#keepaliveTimer = null;
    }
  }

  dispose() {
    this.#disposed = true;
    this.stopKeepalive();
  }

  #resolveAwakeState(now = Date.now()) {
    if (this.#metrics.isBusy()) {
      return { status: "ready", powerMode: "active" };
    }
    const lastActive = Math.max(this.#lastActivityAt, this.#metrics.lastFinishedAt());
    const idleMs = lastActive > 0 ? Math.max(0, now - lastActive) : Infinity;
    if (this.keepaliveEnabled && idleMs >= this.standbyAfterMs) {
      return { status: "standby", powerMode: "low_power_standby" };
    }
    return { status: "ready", powerMode: "warm_ready" };
  }

  /** 低功耗保活单次心跳：校验 RSS ≤ 2GB 硬护栏，热常驻期发送极轻单 token 保活而不触发推理或膨胀 KV */
  async keepaliveTick({ now = Date.now(), force = false } = {}) {
    if (this.#disposed || !this.keepaliveEnabled || !this.ready) {
      return { ok: false, skipped: "disabled" };
    }
    if (this.#metrics.isBusy()) {
      return { ok: true, skipped: "busy" };
    }
    const rssBytes = await this.#readRss(this.dir);
    if (Number.isFinite(rssBytes) && rssBytes > this.rssLimitBytes) {
      this.#rssGuardTriggered = true;
      return { ok: false, guarded: true, reason: "rss_limit_exceeded", rssBytes, rssLimitBytes: this.rssLimitBytes };
    }
    this.#rssGuardTriggered = false;

    const signal = AbortSignal.timeout(4000);
    const props = await this.#props(signal, now).catch(() => null);
    if (!props) {
      return { ok: false, skipped: "offline" };
    }
    if (props.sleeping) {
      // 已自动进入深度休眠时不强行唤醒，等待用户下一次指令再按需热起
      return { ok: true, skipped: "sleeping", rssBytes };
    }
    const sincePulse = now - Math.max(this.#lastKeepaliveAt, this.#lastActivityAt, this.#metrics.lastFinishedAt());
    if (!force && sincePulse < this.keepaliveIntervalMs) {
      return { ok: true, skipped: "recent_activity", rssBytes };
    }
    await this.#request("/tokenize", { content: "." }, signal);
    this.#lastKeepaliveAt = now;
    this.#keepalivePings += 1;
    return { ok: true, pinged: true, pings: this.#keepalivePings, rssBytes };
  }

  async #request(route, body, signal, progress) {
    const key = fs.readFileSync(this.keyPath, "utf8").trim();
    if (!key) throw failure("本地模型鉴权配置为空");
    const response = await fetch(this.url + route, {
      method: body ? "POST" : "GET", redirect: "error", signal,
      headers: { "content-type": "application/json", authorization: "Bearer " + key },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw failure("本地模型 " + route + " 返回 HTTP " + response.status);
    }
    return progress ? readCompletion(response, progress) : response.json();
  }

  async #props(signal, now = Date.now()) {
    const p = await this.#request("/props", null, signal);
    if (p.model_alias !== MODEL || p.default_generation_settings?.n_ctx !== CONTEXT ||
        p.total_slots !== 1 || typeof p.is_sleeping !== "boolean") {
      throw failure("本地模型标识、4096 上下文或单槽配置不匹配");
    }
    if (p.is_sleeping) {
      return {
        ok: true,
        ...this.metadata().local,
        sleeping: true,
        status: "sleeping",
        powerMode: "deep_sleep",
      };
    }
    const awake = this.#resolveAwakeState(now);
    return {
      ok: true,
      ...this.metadata().local,
      sleeping: false,
      status: awake.status,
      powerMode: awake.powerMode,
    };
  }

  // /props is passive. Only a wake or an inference may start the P1.1 runtime.
  async status() {
    try {
      const status = await this.#props(AbortSignal.timeout(2000));
      const rssBytes = await this.#readRss(this.dir);
      if (Number.isFinite(rssBytes) && rssBytes > this.rssLimitBytes) {
        this.#rssGuardTriggered = true;
      } else if (Number.isFinite(rssBytes)) {
        this.#rssGuardTriggered = false;
      }
      if (!status.sleeping) this.#ensureKeepaliveLoop();
      return {
        ...status,
        keepalive: this.keepaliveInfo(),
        metrics: { ...this.#metrics.snapshot(), rssBytes, rssLimitBytes: this.rssLimitBytes },
      };
    }
    catch (err) {
      return { ok: false, ...this.metadata().local, status: this.ready ? "offline" : "not_installed",
        powerMode: "offline",
        error: err.statusCode ? err.message : "本地模型服务不可用" };
    }
  }

  async #launch() {
    const file = fs.openSync(path.join(this.dir, "server.log"), "a", 0o600);
    const child = spawn("/bin/bash", [path.join(ROOT, "scripts/start-local-slm.sh")], {
      env: {
        ...process.env,
        PROJECTSHOW_SLM_PORT: this.port,
        PROJECTSHOW_SLM_IDLE_SECONDS: String(this.idleSeconds),
        PROJECTSHOW_SLM_KV_TYPE: this.kvCacheType,
      },
      detached: true, stdio: ["ignore", file, file],
    });
    fs.closeSync(file);
    let failed = false;
    child.once("error", () => { failed = true; });
    child.unref();
    const timeout = AbortSignal.timeout(25000);
    try {
      while (!failed && child.exitCode === null && !timeout.aborted) {
        await delay(200);
        const props = await this.#props(timeout).catch(() => null);
        if (props) {
          fs.writeFileSync(path.join(this.dir, "server.pid"), child.pid + "\n", { mode: 0o600 });
          return props;
        }
      }
    } catch (err) {
      child.kill();
      throw err;
    }
    if (child.exitCode === null) child.kill();
    throw failure("本地模型启动失败，请检查本机运行日志");
  }

  async #ensure(signal) {
    try { return await this.#props(signal); }
    catch (err) {
      if (!this.managed || signal.aborted ||
          (err.code !== "ENOENT" && err.cause?.code !== "ECONNREFUSED")) throw err;
      this.#starting ??= this.#launch().finally(() => { this.#starting = null; });
      return this.#starting;
    }
  }

  async probeHandshake() {
    const start = performance.now();
    const signal = AbortSignal.timeout(30000);
    try {
      let status = await this.#ensure(signal);
      if (status.sleeping) {
        await this.#request("/tokenize", { content: "ProjectShow" }, signal);
        this.#lastActivityAt = Date.now();
        status = await this.#props(signal);
      } else {
        this.#lastActivityAt = Date.now();
      }
      this.#ensureKeepaliveLoop();
      return {
        ...status,
        keepalive: this.keepaliveInfo(),
        ok: !status.sleeping,
        latencyMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      return { ok: false, status: "offline", error: err.statusCode ? err.message : "本地模型唤醒失败" };
    }
  }

  async chat(_config, options) {
    const start = performance.now();
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 35000);
    const monitor = this.#metrics.begin(start);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const before = await this.#ensure(signal);
      this.#lastActivityAt = Date.now();
      this.#ensureKeepaliveLoop();
      const { tokens, clipped, requestClipped = false } = await fitLocalInput(options, async messages => {
        const { prompt } = await this.#request("/apply-template", {
          messages, chat_template_kwargs: { enable_thinking: false },
        }, signal);
        if (typeof prompt !== "string") throw failure("本地模型模板无效");
        const { tokens } = await this.#request("/tokenize",
          { content: prompt, parse_special: true, add_special: true }, signal);
        if (!Array.isArray(tokens) || !tokens.length || !tokens.every(Number.isInteger)) {
          throw failure("本地模型分词失败");
        }
        return tokens;
      });
      monitor.generating(tokens.length);
      const result = await this.#request("/completion", {
        prompt: tokens, json_schema: options.schema, temperature: 0,
        n_predict: Math.min(options.maxTokens ?? 1400, CONTEXT - tokens.length),
        cache_prompt: false, stream: true, timings_per_token: true,
      }, signal, monitor.progress);
      const reply = result.content;
      let value;
      try { value = JSON.parse(reply); } catch {}
      if (result.truncated || !conforms(value, options.schema)) {
        throw failure(options.structuredInput ? "本地模型输出不符合技能契约" : "本地模型输出不符合计划契约");
      }
      const { latencyMs, peakRssBytes, tokensPerSecond } = await monitor.finish("completed", result);
      this.#lastActivityAt = Date.now();
      const outputTokens = result.tokens_predicted;
      return {
        ok: true, provider: this.kind, model: MODEL, isLocalZeroCost: true, reply,
        latencyMs,
        usage: { inputTokens: tokens.length, outputTokens, totalTokens: tokens.length + outputTokens },
        local: { latencyMs, peakRssBytes, tokensPerSecond, inputTokens: tokens.length, outputTokens, clipped, requestClipped, woke: before.sleeping },
      };
    } catch (err) {
      await monitor.finish(options.signal?.aborted ? "cancelled" : "failed");
      return { ok: false, aborted: Boolean(options.signal?.aborted),
        error: timeout.aborted ? "本地模型请求超时" : err.statusCode ? err.message : "本地模型服务不可用" };
    }
  }
}
