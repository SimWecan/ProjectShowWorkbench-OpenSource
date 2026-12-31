import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

// RSS is for the managed llama-server only. A missing/stale PID is not a zero reading.
export async function readModelRss(dir) {
  let pid;
  try { pid = fs.readFileSync(path.join(dir, "server.pid"), "utf8").trim(); } catch { return null; }
  if (!/^[1-9]\d*$/.test(pid) || process.platform === "win32") return null;
  try {
    return await new Promise(resolve => {
      execFile("/bin/ps", ["-p", pid, "-o", "rss=,comm="], { timeout: 500 }, (err, output) => {
        const match = !err && output.trim().match(/^(\d+)\s+(?:.*\/)?llama-server$/);
        resolve(match ? Number(match[1]) * 1024 : null);
      });
    });
  } catch {
    // RSS 只是遥测；ps 不可用或沙箱拒绝子进程时不能把「本地模型在线」误报为离线
    return null;
  }
}

export function decodeRate(timings, count = timings?.predicted_n) {
  // The first token has no decode interval. llama-server can report 1e6 t/s for it.
  if (count != null && count < 2) return null;
  const rate = timings?.predicted_per_second;
  if (Number.isFinite(rate) && rate > 0) return rate;
  const ms = timings?.predicted_ms;
  if (!Number.isSafeInteger(count) || count <= 0 || !Number.isFinite(ms) || ms <= 0) return null;
  const calculated = count * 1000 / ms;
  return Number.isFinite(calculated) ? calculated : null;
}

// Reassemble the private response, even when a UTF-8 codepoint or an event spans chunks.
// Only timing fields and counters are ever passed to the monitor.
export async function readCompletion(response, progress) {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) return response.json();
  const decoder = new TextDecoder();
  let pending = "", content = "";
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      const event = JSON.parse(raw);
      if (event.error) throw Error("模型生成失败");
      content += event.content || "";
      if (event.stop === true) return { ...event, content };
      progress(event.tokens_predicted, decodeRate(event.timings, event.tokens_predicted));
    }
  }
  throw Error("模型返回不完整");
}

// One llama-server slot may have other requests waiting. Prefer the request
// actually producing tokens, and keep only the last finished sample in memory.
export class LocalMetrics {
  #active = new Set();
  #last = null;
  #lastFinishedAt = 0;
  #sequence = 0;
  constructor(dir, notify, readRss = readModelRss) {
    this.dir = dir;
    this.notify = notify;
    this.readRss = readRss;
  }

  isBusy() {
    return this.#active.size > 0;
  }

  lastFinishedAt() {
    return this.#lastFinishedAt;
  }

  snapshot() {
    const active = [...this.#active];
    const sample = active.find(item => item.outputTokens > 0) || active[0] || this.#last;
    return { sampledAt: Date.now(), costUsd: 0, inference: sample ? { ...sample } : null };
  }

  begin(start, { onFirstToken } = {}) {
    const sample = { id: ++this.#sequence, phase: "preparing", inputTokens: null, outputTokens: null,
      tokensPerSecond: null, latencyMs: 0, ttftMs: null, peakRssBytes: null, rssBytes: null };
    this.#active.add(sample);
    let lastSent = -Infinity, timer, pending, genStart = null, firstTokenNotified = false;
    const publish = (force = false) => {
      const now = performance.now();
      sample.latencyMs = Math.round(now - start);
      if (!force && now - lastSent < 200) return;
      lastSent = now;
      this.notify?.(this.snapshot());
    };
    const measure = () => {
      pending ??= this.readRss(this.dir).then(bytes => {
        sample.rssBytes = bytes;
        if (bytes > 0) sample.peakRssBytes = Math.max(sample.peakRssBytes || 0, bytes);
        publish();
      }).finally(() => { pending = null; });
      return pending;
    };
    publish(true);
    return {
      generating(inputTokens) {
        genStart = performance.now();
        Object.assign(sample, { phase: "generating", inputTokens });
        publish(true);
        measure();
        timer = setInterval(measure, 500);
        timer.unref();
      },
      progress(outputTokens, tokensPerSecond) {
        if (!Number.isSafeInteger(outputTokens) || outputTokens < 1) return;
        let firstToken = false;
        if (sample.ttftMs === null) {
          const base = genStart ?? start;
          sample.ttftMs = Math.max(0, Math.round(performance.now() - base));
          firstToken = true;
          if (!firstTokenNotified) {
            firstTokenNotified = true;
            onFirstToken?.(sample.ttftMs);
          }
        }
        const firstRate = !sample.tokensPerSecond && tokensPerSecond != null;
        Object.assign(sample, { outputTokens, tokensPerSecond });
        publish(firstToken || firstRate);
      },
      finish: async (phase, result) => {
        const now = performance.now();
        const latencyMs = Math.round(now - start);
        clearInterval(timer);
        if (timer) await measure();
        sample.latencyMs = latencyMs;
        sample.phase = phase;
        if (result) {
          sample.tokensPerSecond = decodeRate(result.timings, result.tokens_predicted) ?? sample.tokensPerSecond;
          sample.outputTokens = result.tokens_predicted ?? sample.outputTokens;
          if (sample.ttftMs === null) {
            const promptMs = Number(result.timings?.prompt_ms);
            if (Number.isFinite(promptMs) && promptMs >= 0) {
              sample.ttftMs = Math.round(promptMs);
            } else if (phase === "completed" && genStart !== null) {
              sample.ttftMs = Math.max(0, Math.round(now - genStart));
            }
          }
        }
        this.#active.delete(sample);
        this.#last = sample;
        this.#lastFinishedAt = Date.now();
        this.notify?.(this.snapshot());
        return sample;
      },
    };
  }
}
