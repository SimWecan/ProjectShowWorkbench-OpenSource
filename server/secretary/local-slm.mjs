import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { scrubSecrets } from "../core/protocol.mjs";
import { LocalMetrics, readCompletion, readModelRss } from "./local-metrics.mjs";
import { SecretaryProvider } from "./provider.mjs";
import { conforms } from "./plan-schema.mjs";
import {
  CONTEXT_LIMIT_TOKENS,
  DEFAULT_INPUT_BUDGET_TOKENS,
  DEGRADED_INPUT_BUDGET_TOKENS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  buildProtectedCompactContext,
  compressFor4KBudget,
  computeOutputBudget,
} from "./context-budget.mjs";
import {
  LocalRuntimeGuard,
  DEFAULT_RSS_HARD_LIMIT_BYTES,
  DEFAULT_RSS_SOFT_LIMIT_BYTES,
  DEFAULT_TTFT_TARGET_MS,
} from "./runtime-guard.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MODEL = "projectshow-qwen3";
const INPUT = DEFAULT_INPUT_BUDGET_TOKENS;
const CONTEXT = CONTEXT_LIMIT_TOKENS;
const DEFAULT_IDLE_SECONDS = 1800; // 30min 低强度常驻窗口，避免频繁冷启动卡顿
const DEFAULT_STANDBY_AFTER_MS = 20_000; // 推理结束后 20s 无新请求自动切入「低强度待命」
const DEFAULT_KEEPALIVE_INTERVAL_MS = 240_000; // 4min 降频保活心跳（极轻单 token 探测，不占推理槽位）
const DEFAULT_RSS_LIMIT_BYTES = DEFAULT_RSS_HARD_LIMIT_BYTES; // 2GB 硬护栏，超限立即暂停保活释放内存
const failure = message => Object.assign(new Error(message), { statusCode: 503 });

export {
  CONTEXT_LIMIT_TOKENS,
  DEFAULT_INPUT_BUDGET_TOKENS,
  DEGRADED_INPUT_BUDGET_TOKENS,
  buildProtectedCompactContext,
};

// Tokenize the final chat template, then pass those exact IDs to /completion.
// Never slice a rendered prompt: this would drop role delimiters and the request.
export async function fitLocalInput(options, encode) {
  return compressFor4KBudget(options, encode);
}

export class LocalSlmProvider extends SecretaryProvider {
  #starting;
  #switching = false;
  #lora = { mode: "unknown", degraded: false };
  #metrics;
  #guard;
  #keepaliveTimer = null;
  #lastActivityAt = 0;
  #lastKeepaliveAt = 0;
  #keepalivePings = 0;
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
    rssSoftLimitBytes = Number(process.env.PROJECTSHOW_SLM_RSS_SOFT_LIMIT_BYTES || DEFAULT_RSS_SOFT_LIMIT_BYTES),
    ttftTargetMs = Number(process.env.PROJECTSHOW_SLM_TTFT_TARGET_MS || DEFAULT_TTFT_TARGET_MS),
    ttftAbortMs = Number(process.env.PROJECTSHOW_SLM_TTFT_ABORT_MS || 0),
    degradedInputBudget = Number(process.env.PROJECTSHOW_SLM_DEGRADED_INPUT_BUDGET || DEGRADED_INPUT_BUDGET_TOKENS),
    keepaliveEnabled = process.env.PROJECTSHOW_SLM_KEEPALIVE !== "0",
    kvCacheType = process.env.PROJECTSHOW_SLM_KV_TYPE || "q8_0",
    loraPath = process.env.PROJECTSHOW_SLM_LORA || "",
    readRss = readModelRss,
  }) {
    super("local");
    if (!/^[1-9]\d{0,4}$/.test(String(port)) || Number(port) > 65535) throw Error("Invalid local SLM port");
    this.port = String(port);
    this.url = "http://127.0.0.1:" + port;
    this.dir = path.join(fs.realpathSync(dataDir), "local-slm");
    this.#readRss = readRss;
    this.#metrics = new LocalMetrics(this.dir, onMetrics, readRss);
    this.loraPath = loraPath;
    this.baseMarker = path.join(this.dir, ".lora-base");
    this.keyPath = path.join(this.dir, ".api-key");
    this.idleSeconds = Number.isFinite(idleSeconds) && idleSeconds > 0 ? Math.round(idleSeconds) : DEFAULT_IDLE_SECONDS;
    this.standbyAfterMs = Number.isFinite(standbyAfterMs) && standbyAfterMs >= 0 ? standbyAfterMs : DEFAULT_STANDBY_AFTER_MS;
    this.keepaliveIntervalMs = Number.isFinite(keepaliveIntervalMs) && keepaliveIntervalMs >= 1000
      ? keepaliveIntervalMs
      : DEFAULT_KEEPALIVE_INTERVAL_MS;
    this.rssLimitBytes = Number.isFinite(rssLimitBytes) && rssLimitBytes > 0 ? rssLimitBytes : DEFAULT_RSS_LIMIT_BYTES;
    this.#guard = new LocalRuntimeGuard({
      rssHardLimitBytes: this.rssLimitBytes,
      rssSoftLimitBytes,
      ttftTargetMs,
      ttftAbortMs,
      defaultInputBudget: INPUT,
      degradedInputBudget,
      defaultMaxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    });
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

  runtimeGuardStatus(now = Date.now()) {
    return this.#guard.snapshot(now);
  }

  keepaliveInfo() {
    return {
      mode: this.keepaliveEnabled ? "low_power_resident" : "on_demand",
      active: Boolean(this.#keepaliveTimer),
      intervalSeconds: Math.round(this.keepaliveIntervalMs / 1000),
      standbyAfterSeconds: Math.round(this.standbyAfterMs / 1000),
      rssLimitBytes: this.rssLimitBytes,
      rssGuardTriggered: this.#guard.rssGuardTriggered,
      kvCacheType: this.kvCacheType,
      pings: this.#keepalivePings,
    };
  }

  metadata() {
    const guard = this.#guard.snapshot();
    return {
      ...super.metadata(),
      local: {
        installed: this.ready,
        lora: { ...this.#lora },
        model: MODEL,
        inputLimit: INPUT,
        effectiveInputBudget: guard.effectiveInputBudget,
        context: CONTEXT,
        idleSeconds: this.idleSeconds,
        keepalive: this.keepaliveInfo(),
        guard,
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
    const keepaliveAdmission = this.#guard.beforeKeepalive({ rssBytes, now });
    if (!keepaliveAdmission.allowed) {
      return { ok: false, guarded: true, reason: keepaliveAdmission.reason, rssBytes, rssLimitBytes: this.rssLimitBytes };
    }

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

  // Only the explicitly configured single adapter is supported. Never return
  // server paths, authorization material or raw adapter metadata to the UI.
  async #adapter(signal) {
    const rows = await this.#request("/lora-adapters", null, signal);
    if (!Array.isArray(rows) || rows.length > 1 ||
        (rows.length && (rows[0]?.id !== 0 || !Number.isFinite(rows[0].scale)))) {
      throw failure("本地 LoRA 配置不是受支持的单适配器");
    }
    return rows[0];
  }

  async #health(signal) {
    const health = await this.#request("/health", null, signal);
    if (health?.status !== "ok") throw failure("本地模型健康检查失败");
  }

  async #scale(scale, signal) {
    const result = await this.#request("/lora-adapters", [{ id: 0, scale }], signal);
    if (result?.success !== true || (await this.#adapter(signal))?.scale !== scale) {
      throw failure("LoRA 切换后核验失败");
    }
    await this.#health(signal);
  }

  #preferBase(reason = "base") {
    try { fs.writeFileSync(this.baseMarker, reason + "\n", { flag: "wx", mode: 0o600 }); }
    catch (err) { if (err.code !== "EEXIST") throw err; }
  }

  async setLoraEnabled(enabled) {
    if (typeof enabled !== "boolean") throw failure("需要明确指定 LoRA 开关");
    if (this.#switching || this.#starting || this.#metrics.isBusy()) throw failure("模型忙，请稍后切换");
    if (!fs.existsSync(this.keyPath) || !fs.lstatSync(this.keyPath).isFile()) throw failure("本地模型鉴权配置无效");
    this.#switching = true;
    try {
      const signal = AbortSignal.timeout(15_000);
      const props = await this.#props(signal);
      if (props.sleeping) await this.#request("/tokenize", { content: "." }, signal);
      const adapter = await this.#adapter(signal);
      if (!adapter && enabled) throw failure("未加载适配器，请先使用 --lora 启动");
      if (!enabled) this.#preferBase();
      if (adapter) {
        try {
          await this.#scale(enabled ? 1 : 0, signal);
          if (enabled && fs.existsSync(this.baseMarker)) fs.unlinkSync(this.baseMarker);
        } catch (err) {
          this.#lora = { mode: "unknown", degraded: true };
          if (enabled) {
            this.#preferBase("fallback");
            await this.#scale(0, AbortSignal.timeout(4000));
            this.#lora = { mode: "base", degraded: true };
          }
          throw err;
        }
      } else await this.#health(signal);
      this.#lora = { mode: enabled ? "lora" : "base", degraded: false };
      return { ok: true, ...this.#lora };
    } finally { this.#switching = false; }
  }

  #isFallback() {
    if (!fs.existsSync(this.baseMarker)) return !!this.loraPath;
    const marker = fs.lstatSync(this.baseMarker);
    return marker.isFile() && marker.size < 32 && fs.readFileSync(this.baseMarker, "utf8").trim() === "fallback";
  }

  async #observe(props, signal) {
    if (props.sleeping || (!this.managed && !this.loraPath)) return props;
    const adapter = await this.#adapter(signal);
    const active = !!adapter && adapter.scale !== 0;
    this.#lora = { mode: active ? "lora" : "base",
      degraded: !active && this.#isFallback() };
    return { ...props, lora: { ...this.#lora } };
  }

  // /props is passive. Only a wake or an inference may start the P1.1 runtime.
  async status() {
    try {
      const signal = AbortSignal.timeout(2000);
      const status = await this.#observe(await this.#props(signal), signal);
      const rssBytes = await this.#readRss(this.dir);
      const guard = this.#guard.recordRss(rssBytes);
      if (!status.sleeping && !guard.rssGuardTriggered) this.#ensureKeepaliveLoop();
      return {
        ...status,
        keepalive: this.keepaliveInfo(),
        guard,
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
    if (this.loraPath && !fs.existsSync(this.baseMarker)) {
      try { return await this.#startServer(true, 12_000); }
      catch {
        // Exactly one clean base retry. Do not retry a failed adapter on every
        // subsequent wake, or send the user's request to an external provider.
        this.#preferBase("fallback");
        this.#lora = { mode: "unknown", degraded: true };
        return this.#startServer(false, 15_000);
      }
    }
    return this.#startServer(false, 25_000);
  }

  async #startServer(withLora, timeoutMs) {
    const file = fs.openSync(path.join(this.dir, "server.log"), "a", 0o600);
    const child = spawn("/bin/bash", [path.join(ROOT, "scripts/start-local-slm.sh"), ...(withLora ? [] : ["--base"])], {
      env: {
        ...process.env,
        PROJECTSHOW_SLM_LORA: withLora ? this.loraPath : "",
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
    const closed = new Promise(resolve => child.once("close", resolve));
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      while (!failed && child.exitCode === null && !child.signalCode && !timeout.aborted) {
        await delay(200);
        const props = await this.#props(timeout).catch(() => null);
        if (props && !failed && child.exitCode === null && !child.signalCode) {
          await this.#health(timeout);
          const adapter = await this.#adapter(timeout);
          if (withLora ? adapter?.scale !== 1 : !!adapter) throw failure("模型与预期 LoRA 状态不符");
          this.#lora = { mode: withLora ? "lora" : "base", degraded: !withLora && this.#isFallback() };
          fs.writeFileSync(path.join(this.dir, "server.pid"), child.pid + "\n", { mode: 0o600 });
          return { ...props, lora: { ...this.#lora } };
        }
      }
      throw failure("本地模型启动失败，请检查本机运行日志");
    } catch (err) {
      // Only terminate our own failed child. Wait for the port before retrying.
      if (child.pid && child.exitCode === null && !child.signalCode) {
        child.kill("SIGTERM");
        const kill = setTimeout(() => child.kill("SIGKILL"), 1000);
        await closed;
        clearTimeout(kill);
      }
      throw err;
    }
  }

  async #checkActive(props, signal) {
    const state = await this.#observe(props, signal);
    if (state.sleeping || state.lora.mode !== "lora") return state;
    try { await this.#health(signal); }
    catch {
      signal.throwIfAborted();
      // An explicit wake/inference may recover; passive status never mutates weights.
      this.#preferBase("fallback");
      this.#lora = { mode: "unknown", degraded: true };
      await this.#scale(0, signal);
      this.#lora = { mode: "base", degraded: true };
      return { ...state, lora: { ...this.#lora } };
    }
    return state;
  }

  async #ensure(signal) {
    if (this.#switching) throw failure("正在切换本地 LoRA");
    if (this.#starting) return this.#starting;
    try { return await this.#checkActive(await this.#props(signal), signal); }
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
        status = await this.#checkActive(await this.#props(signal), signal);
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
    const ttftAbortController = new AbortController();
    let ttftTimer = null;
    let ttftAborted = false;
    const clearTtftTimer = () => {
      if (ttftTimer) {
        clearTimeout(ttftTimer);
        ttftTimer = null;
      }
    };
    const monitor = this.#metrics.begin(start, { onFirstToken: clearTtftTimer });
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeout, ttftAbortController.signal])
      : AbortSignal.any([timeout, ttftAbortController.signal]);
    try {
      const preRssBytes = await this.#readRss(this.dir);
      const admission = this.#guard.beforeInference({ rssBytes: preRssBytes });
      if (!admission.allowed) {
        this.stopKeepalive();
        await monitor.finish("failed");
        return {
          ok: false,
          aborted: false,
          guarded: true,
          guardReason: admission.reason,
          fallbackRecommended: true,
          guard: this.#guard.snapshot(),
          error: "本地模型内存超过 2GB 运行时护栏，已暂停推理并建议降级至确定性规则",
        };
      }

      const before = await this.#ensure(signal);
      this.#lastActivityAt = Date.now();
      this.#ensureKeepaliveLoop();

      const effectiveInputBudget = options.inputBudget ?? admission.inputBudget;
      const effectiveMaxOut = Math.min(options.maxTokens ?? admission.maxOutputTokens, admission.maxOutputTokens);
      const { tokens, clipped, requestClipped = false, budget } = await fitLocalInput({
        ...options,
        inputBudget: effectiveInputBudget,
        contextLimit: CONTEXT,
        requestedMaxTokens: effectiveMaxOut,
      }, async messages => {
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
      // Tokenization wakes a sleeping model. Check the resumed weights before
      // spending the first generation slot, even without an explicit handshake.
      if (before.sleeping && (this.managed || this.loraPath)) {
        await this.#checkActive(await this.#props(signal), signal);
      }
      monitor.generating(tokens.length);
      // 仅对热态推理启用可选首字 TTFT 硬超时熔断，防止冷唤醒重载权重误杀
      const effectiveTtftAbortMs = Number(options.ttftAbortMs ?? admission.ttftAbortMs ?? 0);
      if (!before.sleeping && Number.isFinite(effectiveTtftAbortMs) && effectiveTtftAbortMs > 0) {
        ttftTimer = setTimeout(() => {
          ttftAborted = true;
          ttftAbortController.abort(new Error("TTFT_GUARD_TIMEOUT"));
        }, effectiveTtftAbortMs);
        ttftTimer.unref?.();
      }
      const nPredict = computeOutputBudget(tokens.length, {
        contextLimit: CONTEXT,
        requestedMaxTokens: effectiveMaxOut,
      });
      const result = await this.#request("/completion", {
        prompt: tokens, json_schema: options.schema, temperature: 0,
        n_predict: nPredict,
        cache_prompt: false, stream: true, timings_per_token: true,
      }, signal, monitor.progress);
      clearTtftTimer();
      const reply = result.content;
      let value;
      try { value = JSON.parse(reply); } catch {}
      if (result.truncated || !conforms(value, options.schema)) {
        throw failure(options.structuredInput ? "本地模型输出不符合技能契约" : "本地模型输出不符合计划契约");
      }
      const { latencyMs, ttftMs, peakRssBytes, rssBytes: postRssBytes, tokensPerSecond } = await monitor.finish("completed", result);
      const guardSnapshot = this.#guard.recordInference({
        ttftMs,
        woke: before.sleeping,
        rssBytes: peakRssBytes ?? postRssBytes ?? preRssBytes,
      });
      this.#lastActivityAt = Date.now();
      const outputTokens = result.tokens_predicted;
      return {
        ok: true, provider: this.kind, model: MODEL, isLocalZeroCost: true, reply,
        latencyMs,
        usage: { inputTokens: tokens.length, outputTokens, totalTokens: tokens.length + outputTokens },
        local: {
          latencyMs,
          ttftMs,
          peakRssBytes,
          tokensPerSecond,
          inputTokens: tokens.length,
          outputTokens,
          clipped,
          requestClipped,
          woke: before.sleeping,
          budget,
          guard: guardSnapshot,
        },
      };
    } catch (err) {
      clearTtftTimer();
      const sample = await monitor.finish(options.signal?.aborted ? "cancelled" : "failed");
      if (ttftAborted) {
        const guardSnapshot = this.#guard.recordInference({
          ttftMs: sample?.latencyMs ?? null,
          ttftAborted: true,
        });
        return {
          ok: false,
          aborted: false,
          guarded: true,
          guardReason: "ttft_timeout_exceeded",
          fallbackRecommended: true,
          guard: guardSnapshot,
          error: "本地模型首字响应超过 TTFT 护栏，已自动降级",
        };
      }
      return { ok: false, aborted: Boolean(options.signal?.aborted),
        error: timeout.aborted ? "本地模型请求超时" : err.statusCode ? err.message : "本地模型服务不可用" };
    }
  }
}
