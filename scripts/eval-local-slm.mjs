#!/usr/bin/env node
/** Run base vs LoRA/merged-Q4_K_M benchmark (50-case starter or full 8-contract 76-case suite) against isolated local llama.cpp servers. */
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BENCHMARK_COUNT,
  FULL_BENCHMARK_COUNT,
  FULL_BENCHMARK_FILES,
  DEFAULT_MAX_LATENCY_MS,
  DEFAULT_MAX_RSS_BYTES,
  DEFAULT_MIN_ASSERTION_RATE,
  DEFAULT_MIN_SCHEMA_RATE,
  DEFAULT_MIN_PER_CONTRACT_SCHEMA_RATE,
  loadBenchmark,
  loadFullBenchmark,
  runBenchmarkVariant,
  evaluateInputPair,
  compareVariants,
  checkEvaluationGates,
  evaluateReleaseRedlines,
  publicSummary,
} from "../slm-training/scripts/evaluate.mjs";
import {
  CONTRACT_PROMPT_VERSION,
  PROMPT_DIGEST,
  getContractSystemPrompt,
  verifyPromptDigest,
} from "../server/secretary/contract-prompts.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACTS = path.join(ROOT, "slm-training/schemas/v2-contracts.json");
const DATASETS_DIR = path.join(ROOT, "slm-training/datasets");
const DATASET = path.join(DATASETS_DIR, "eval_benchmark_starter.jsonl");
const DEFAULT_V3_PROMPT_MANIFEST = path.join(ROOT, "slm-training/live-v3/dataset-v3/prompt-manifest.json");

function usage() {
  return `用法：
  node scripts/eval-local-slm.mjs --candidate-model <merged-Q4_K_M.gguf> --suite full [--handoff-dir <dir>] [选项]
  node scripts/eval-local-slm.mjs --adapter <adapter.gguf> [--suite starter|full] [选项]
  node scripts/eval-local-slm.mjs --dry-run [--suite starter|full] [--prompt-manifest <file>]
  node scripts/eval-local-slm.mjs --input-ablation --suite full [--dry-run | --model <file> --out <file>]

默认分别启动临时 base 与待验收 llama-server，支持热加载 LoRA（--adapter）与一体化 Q4_K_M 直接对比（--candidate-model），
启动前自动核对回传包 PROMPT_DIGEST 与本地 contract-prompts.mjs 一字不差一致，采样 /bin/ps 峰值 RSS 并输出四项上线红线裁决。

  --model <file>                 base GGUF（默认 data/local-slm/Qwen3-1.7B-Q4_K_M.gguf）
  --runtime <file>               llama-server（默认 data/local-slm/runtime/llama-server）
  --adapter <file>               待验收 GGUF LoRA（叠加在 --model 上）
  --candidate-model <file>       待验收一体化合并量化 GGUF（别名 --merged-model，与 --model 直接对比，不传 --lora）
  --candidate-name <name>        待验收变体名称（默认 merged_gguf 或 adapter）
  --suite <starter|full>         评测套件：starter（50 题默认）或 full（全 8 契约 76 题串联）；支持 --full 简写
  --handoff-dir <dir>            RTX 4060 回传包目录（强制核对包内 prompt-manifest.json / PROMPT_DIGEST）
  --prompt-manifest <file>       显式指定 prompt-manifest.json 或 manifest.json 核对 8 契约与 PROMPT_DIGEST
  --expected-prompt-digest <hex> 显式指定预期 SHA-256 PROMPT_DIGEST
  --require-prompt-manifest      强制要求存在回传包 PROMPT_DIGEST 清单
  --out <file>                   机器可读报告（默认 data/local-slm/evaluations/...json）
  --max-latency-ms <n>           单题 TTFT 最大值红线（默认 600）
  --max-rss-bytes <n>            单进程峰值 RSS 红线（默认 2000000000）
  --min-assertion-rate <n>       留出盲测复现率红线（默认 0.80）
  --min-schema-rate <n>          8 契约总 Schema 合规率红线（默认 0.98）
  --min-per-contract-schema <n>  单一契约最低 Schema 合规率红线（默认 0.90）
  --timeout-ms <n>               单题请求超时（默认 120000）
  --expected-count <n>           题数校验（starter 默认 50，full 默认 76；0 表示不固定）
  --input-ablation               使用同一 GGUF 顺序执行原始与 V4 输入，固定原 76 题及评分标准
  --input-manifest <file>        额外核对 T80 输入清单（消融模式）
  --expected-input-digest <hex>  核对预期 INPUT_DIGEST（消融模式）
  --dry-run                      仅校验题集、8 契约完整性与 PROMPT_DIGEST，不启动模型、不写报告

已有服务模式（仍需提供 PID 才能取得 RSS 证据）：
  --base-url <url> --adapter-url <url> [--base-pid <n> --adapter-pid <n>]
  （别名：--candidate-url <url> --candidate-pid <n>）
  [--api-key-file <file>]        默认 data/local-slm/.api-key；不打印密钥
`;
}

function numberArg(name, value, { integer = false, min = 0, max = Infinity } = {}) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    throw new Error(`${name} 必须为合法${integer ? "整数" : "数值"}（范围 [${min}, ${max}]）`);
  }
  return number;
}

export function parseCliArgs(argv) {
  const options = {
    model: path.join(ROOT, "data/local-slm/Qwen3-1.7B-Q4_K_M.gguf"),
    runtime: path.join(ROOT, "data/local-slm/runtime/llama-server"),
    adapter: "",
    candidateModel: "",
    candidateName: "",
    suite: "starter",
    handoffDir: "",
    promptManifest: "",
    expectedPromptDigest: "",
    requirePromptManifest: false,
    out: "",
    baseUrl: "",
    adapterUrl: "",
    basePid: null,
    adapterPid: null,
    apiKeyFile: path.join(ROOT, "data/local-slm/.api-key"),
    maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
    maxRssBytes: DEFAULT_MAX_RSS_BYTES,
    minAssertionRate: DEFAULT_MIN_ASSERTION_RATE,
    minSchemaRate: DEFAULT_MIN_SCHEMA_RATE,
    minPerContractSchemaRate: DEFAULT_MIN_PER_CONTRACT_SCHEMA_RATE,
    timeoutMs: 120_000,
    expectedCount: null,
    dryRun: false,
    help: false,
  };
  let expectedCountExplicit = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--input-ablation") options.inputAblation = true;
    else if (arg === "--full" || arg === "--all-contracts") options.suite = "full";
    else if (arg === "--require-prompt-manifest") options.requirePromptManifest = true;
    else {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${arg} 缺少参数值`);
      if (["--model", "--runtime", "--adapter", "--candidate-model", "--merged-model", "--handoff-dir", "--prompt-manifest", "--out", "--api-key-file"].includes(arg)) {
        const key = {
          "--model": "model",
          "--runtime": "runtime",
          "--adapter": "adapter",
          "--candidate-model": "candidateModel",
          "--merged-model": "candidateModel",
          "--handoff-dir": "handoffDir",
          "--prompt-manifest": "promptManifest",
          "--out": "out",
          "--api-key-file": "apiKeyFile",
        }[arg];
        options[key] = path.resolve(value);
      } else if (arg === "--input-manifest") options.inputManifest = path.resolve(value);
      else if (arg === "--expected-input-digest") options.expectedInputDigest = value.trim().toLowerCase();
      else if (arg === "--candidate-name") options.candidateName = value.trim();
      else if (arg === "--suite") {
        if (value !== "starter" && value !== "full") throw new Error(`--suite 仅支持 starter 或 full，收到：${value}`);
        options.suite = value;
      } else if (arg === "--expected-prompt-digest") options.expectedPromptDigest = value.trim().toLowerCase();
      else if (arg === "--base-url") options.baseUrl = value;
      else if (arg === "--adapter-url" || arg === "--candidate-url") options.adapterUrl = value;
      else if (arg === "--base-pid") options.basePid = numberArg(arg, value, { integer: true, min: 1 });
      else if (arg === "--adapter-pid" || arg === "--candidate-pid") options.adapterPid = numberArg(arg, value, { integer: true, min: 1 });
      else if (arg === "--max-latency-ms") options.maxLatencyMs = numberArg(arg, value, { min: 1 });
      else if (arg === "--max-rss-bytes") options.maxRssBytes = numberArg(arg, value, { min: 1 });
      else if (arg === "--min-assertion-rate") options.minAssertionRate = numberArg(arg, value, { min: 0, max: 1 });
      else if (arg === "--min-schema-rate") options.minSchemaRate = numberArg(arg, value, { min: 0, max: 1 });
      else if (arg === "--min-per-contract-schema") options.minPerContractSchemaRate = numberArg(arg, value, { min: 0, max: 1 });
      else if (arg === "--timeout-ms") options.timeoutMs = numberArg(arg, value, { integer: true, min: 1 });
      else if (arg === "--expected-count") {
        options.expectedCount = numberArg(arg, value, { integer: true, min: 0 });
        expectedCountExplicit = true;
      } else {
        throw new Error(`未知参数：${arg}`);
      }
    }
  }

  if (options.adapter && options.candidateModel) {
    throw new Error("不能同时指定 --adapter 与 --candidate-model，请二选一");
  }
  if (options.inputAblation) {
    if (!argv.includes("--suite")) options.suite = "full";
    if (options.candidateModel && argv.includes("--model")) throw new Error("输入消融仅能指定一个模型");
  } else if (options.inputManifest || options.expectedInputDigest !== undefined) {
    throw new Error("输入摘要参数需要 --input-ablation");
  }
  if (!expectedCountExplicit) {
    options.expectedCount = options.suite === "full" ? FULL_BENCHMARK_COUNT : DEFAULT_BENCHMARK_COUNT;
  }
  if (!options.candidateName) {
    options.candidateName = options.candidateModel ? "merged_gguf" : "adapter";
  }
  return options;
}

export function resolvePsBinary(platform = process.platform, existsSync = fs.existsSync) {
  if (platform === "darwin") {
    if (existsSync("/bin/ps")) return "/bin/ps";
    if (existsSync("/usr/bin/ps")) return "/usr/bin/ps";
    return "ps";
  }
  if (existsSync("/bin/ps")) return "/bin/ps";
  if (existsSync("/usr/bin/ps")) return "/usr/bin/ps";
  return "ps";
}

export function parsePsRssOutput(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const kib = Number(trimmed);
  if (!Number.isSafeInteger(kib) || kib <= 0) return null;
  return kib * 1024;
}

export function createRssSampler(pid, {
  platform = process.platform,
  existsSync = fs.existsSync,
  execFileImpl = execFile,
  intervalMs = 50,
} = {}) {
  let peak = null;
  let inFlight = null;
  const psBinary = resolvePsBinary(platform, existsSync);

  const sample = () => {
    if (!pid) return Promise.resolve(peak);
    if (inFlight) return inFlight.then(() => peak);
    inFlight = new Promise((resolve) => {
      try {
        execFileImpl(psBinary, ["-o", "rss=", "-p", String(pid)], { timeout: 2000 }, (error, stdout) => {
          if (!error) {
            const bytes = parsePsRssOutput(stdout);
            if (bytes !== null) peak = Math.max(peak || 0, bytes);
          }
          inFlight = null;
          resolve(peak);
        });
      } catch {
        inFlight = null;
        resolve(peak);
      }
    });
    return inFlight;
  };

  const timer = intervalMs > 0 ? setInterval(() => { void sample(); }, intervalMs) : null;
  if (timer) timer.unref();

  return {
    psBinary,
    sample,
    stop: async () => {
      if (timer) clearInterval(timer);
      if (inFlight) await inFlight;
      await sample();
      return peak;
    },
  };
}

function extractDigestCandidateFromJson(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.prompts && typeof parsed.prompts === "object") {
    return parsed;
  }
  if (typeof parsed.digest === "string" && parsed.digest.trim()) {
    return parsed.digest.trim();
  }
  if (typeof parsed.prompt_ssot?.digest === "string" && parsed.prompt_ssot.digest.trim()) {
    return parsed.prompt_ssot.digest.trim();
  }
  if (typeof parsed.prompt_digest === "string" && parsed.prompt_digest.trim()) {
    return parsed.prompt_digest.trim();
  }
  if (typeof parsed.promptDigest === "string" && parsed.promptDigest.trim()) {
    return parsed.promptDigest.trim();
  }
  return null;
}

export function discoverHandoffManifest({
  promptManifest = "",
  handoffDir = "",
  candidateModel = "",
  adapter = "",
} = {}) {
  if (promptManifest) {
    return { source: "explicit_manifest", path: promptManifest, required: true };
  }
  const searchDirs = [];
  if (handoffDir) {
    searchDirs.push(handoffDir);
  } else {
    const modelPath = candidateModel || adapter;
    if (modelPath) {
      const parent = path.dirname(modelPath);
      const grandParent = path.dirname(parent);
      searchDirs.push(parent);
      if (grandParent !== parent) searchDirs.push(grandParent);
    }
  }

  for (const dir of searchDirs) {
    const promptManifestFile = path.join(dir, "prompt-manifest.json");
    if (fs.existsSync(promptManifestFile) && fs.statSync(promptManifestFile).isFile()) {
      return { source: handoffDir ? "handoff_dir" : "sibling_manifest", path: promptManifestFile, required: Boolean(handoffDir) };
    }
    for (const jsonName of ["manifest.json", "handoff-manifest.json"]) {
      const candidatePath = path.join(dir, jsonName);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        try {
          const parsed = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
          if (extractDigestCandidateFromJson(parsed) !== null) {
            return { source: handoffDir ? "handoff_dir" : "sibling_manifest", path: candidatePath, required: Boolean(handoffDir) };
          }
        } catch {
          return { source: handoffDir ? "handoff_dir" : "sibling_manifest", path: candidatePath, required: Boolean(handoffDir) };
        }
      }
    }
    for (const txtName of ["PROMPT_DIGEST", "PROMPT_DIGEST.txt"]) {
      const candidatePath = path.join(dir, txtName);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        return { source: handoffDir ? "handoff_dir" : "sibling_manifest", path: candidatePath, required: Boolean(handoffDir) };
      }
    }
  }

  return { source: "none", path: null, required: Boolean(handoffDir) };
}

export function verifyHandoffPromptDigest({
  promptManifest = "",
  handoffDir = "",
  candidateModel = "",
  adapter = "",
  expectedPromptDigest = "",
  requirePromptManifest = false,
} = {}) {
  if (expectedPromptDigest) {
    const direct = verifyPromptDigest(expectedPromptDigest);
    if (!direct.ok) {
      throw new Error(
        `启动前 PROMPT_DIGEST 核对失败：--expected-prompt-digest (${direct.actualDigest}) 与本地 contract-prompts.mjs (${direct.expectedDigest}) 不一致`
      );
    }
  }

  const discovered = discoverHandoffManifest({ promptManifest, handoffDir, candidateModel, adapter });
  const mustExist = Boolean(promptManifest || handoffDir || requirePromptManifest);

  if (!discovered.path) {
    if (mustExist) {
      throw new Error(
        `启动前 PROMPT_DIGEST 核对失败：未找到回传包 prompt-manifest.json 或 PROMPT_DIGEST 文件（检查路径：${promptManifest || handoffDir || candidateModel || adapter || "未提供"}）`
      );
    }
    if (expectedPromptDigest) {
      return {
        status: "verified",
        verified: true,
        mode: "expected_digest_flag",
        sourcePath: null,
        version: CONTRACT_PROMPT_VERSION,
        expectedDigest: PROMPT_DIGEST,
        actualDigest: expectedPromptDigest.trim().toLowerCase(),
        mismatches: [],
      };
    }
    return {
      status: "not_provided",
      verified: false,
      mode: "local_ssot_only",
      sourcePath: null,
      version: CONTRACT_PROMPT_VERSION,
      expectedDigest: PROMPT_DIGEST,
      actualDigest: null,
      mismatches: [],
    };
  }

  if (!fs.existsSync(discovered.path) || !fs.statSync(discovered.path).isFile()) {
    throw new Error(`启动前 PROMPT_DIGEST 核对失败：清单文件不存在：${discovered.path}`);
  }

  const rawText = fs.readFileSync(discovered.path, "utf8");
  let candidate;
  let mode;
  if (discovered.path.endsWith(".json")) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      throw new Error(`启动前 PROMPT_DIGEST 核对失败：${discovered.path} JSON 解析失败：${error.message}`);
    }
    candidate = extractDigestCandidateFromJson(parsed);
    if (candidate === null) {
      throw new Error(`启动前 PROMPT_DIGEST 核对失败：${discovered.path} 缺少 digest / prompt_ssot.digest / prompts 字段`);
    }
    mode = typeof candidate === "object" ? "full_prompt_manifest" : "manifest_digest_only";
  } else {
    const token = rawText.trim().split(/\s+/)[0] || "";
    if (!token) {
      throw new Error(`启动前 PROMPT_DIGEST 核对失败：${discovered.path} 内容为空`);
    }
    candidate = token;
    mode = "digest_text_file";
  }

  const check = verifyPromptDigest(candidate);
  if (!check.ok) {
    throw new Error(
      `启动前 PROMPT_DIGEST 核对失败（${discovered.path}）：与本地 server/secretary/contract-prompts.mjs 不一致；` +
      `expected=${check.expectedDigest}, actual=${check.actualDigest}, mismatches=[${check.mismatches.join(", ")}]`
    );
  }

  return {
    status: "verified",
    verified: true,
    mode,
    source: discovered.source,
    sourcePath: discovered.path,
    version: CONTRACT_PROMPT_VERSION,
    expectedDigest: check.expectedDigest,
    actualDigest: check.actualDigest,
    mismatches: [],
  };
}

function assertExecutable(file, label) {
  fs.accessSync(file, fs.constants.X_OK);
  if (!fs.statSync(file).isFile()) throw new Error(`${label} 不是文件`);
}

function assertModel(file, label) {
  if (!fs.statSync(file).isFile() || fs.statSync(file).size === 0) throw new Error(`${label} 为空或不是文件`);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export function buildServerArgs({ port, apiKey, model, adapter = "" }) {
  const args = [
    "--offline", "--host", "127.0.0.1", "--port", String(port), "--api-key", apiKey,
    "--no-ui", "--no-slots", "--no-mmproj", "--threads-http", "2",
    "--model", model, "--alias", "projectshow-eval", "--ctx-size", "4096", "--parallel", "1",
    "--no-context-shift", "--cache-ram", "0", "--no-cache-idle-slots", "--no-cache-prompt", "--fit", "off",
    "--cache-type-k", "q8_0", "--cache-type-v", "q8_0", "--batch-size", "256", "--ubatch-size", "128",
    "--flash-attn", "on", "--reasoning", "off", "--jinja",
  ];
  if (adapter) args.push("--lora", adapter);
  return args;
}

async function waitForServer(child, url, apiKey) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`llama-server 提前退出（${child.exitCode ?? child.signalCode}）`);
    try {
      const response = await fetch(`${url}/health`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* server is still loading */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("llama-server 60 秒内未就绪");
}

async function startManagedServer({ runtime, model, adapter = "", label = "base", logDir }) {
  assertExecutable(runtime, "llama-server");
  assertModel(model, label === "base" ? "base 模型" : "待验收模型");
  if (adapter) assertModel(adapter, "LoRA 适配器");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const apiKey = crypto.randomBytes(32).toString("hex");
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const safeLabel = String(label || "variant").replace(/[^a-zA-Z0-9_-]/g, "_");
  const logFile = path.join(logDir, `${safeLabel}-${process.pid}.log`);
  const fd = fs.openSync(logFile, "a", 0o600);
  const args = buildServerArgs({ port, apiKey, model, adapter });
  const child = spawn(runtime, args, { stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  try {
    await waitForServer(child, url, apiKey);
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
  return { child, url, apiKey, logFile, args };
}

async function stopManagedServer(server) {
  if (!server || server.child.exitCode !== null || server.child.signalCode) return;
  const exited = new Promise((resolve) => server.child.once("exit", resolve));
  server.child.kill("SIGTERM");
  const timer = setTimeout(() => server.child.kill("SIGKILL"), 5000);
  timer.unref();
  await exited;
  clearTimeout(timer);
}

const CHAT_PARAMS = Object.freeze({ model: "projectshow-eval", temperature: 0, max_tokens: 768, stream: true });

export function createInference(options) {
  const send = createChatInference(options);
  return async testCase => send([
    { role: "system", content: getContractSystemPrompt(testCase.contract) },
    { role: "user", content: JSON.stringify(testCase.input) },
  ]);
}

export function createChatInference({ url, apiKey = "", auth = "", timeoutMs, fetchImpl = fetch, seed }) {
  const bearer = apiKey || auth;
  return async messages => {
    const started = performance.now();
    let ttftMs = null;
    const response = await fetchImpl(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ ...CHAT_PARAMS, seed, messages }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`推理 HTTP ${response.status}：${(await response.text()).slice(0, 300)}`);
    if (!response.body) throw new Error("推理响应没有流式正文");
    let buffer = "";
    let text = "";
    const consumeLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      const event = JSON.parse(payload);
      if (event.error) throw new Error(String(event.error.message || event.error));
      const content = event.choices?.[0]?.delta?.content;
      if (typeof content === "string" && content) {
        if (ttftMs === null) ttftMs = performance.now() - started;
        text += content;
      }
    };
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) consumeLine(line);
    }
    buffer += decoder.decode();
    if (buffer) consumeLine(buffer);
    return { text, ttftMs, totalMs: performance.now() - started };
  };
}

async function runVariant(name, config, benchmark, options) {
  let managed = null;
  let url = config.url;
  let auth = config.auth ?? config.apiKey ?? "";
  if (!url) {
    managed = await startManagedServer({
      runtime: options.runtime,
      model: config.model || options.model,
      adapter: config.adapter || "",
      label: name,
      logDir: path.dirname(options.out),
    });
    url = managed.url;
    auth = managed.apiKey;
  }
  const targetPid = config.pid ?? managed?.child.pid ?? null;
  const sampler = createRssSampler(targetPid);
  let variant = null;
  try {
    variant = await runBenchmarkVariant({
      name,
      cases: benchmark.cases,
      validateOutput: benchmark.validateOutput,
      infer: createInference({ url, auth, timeoutMs: options.timeoutMs }),
      sampleRss: sampler.sample,
    });
    variant.runtime = {
      mode: config.mode || (managed ? (config.adapter ? "lora_adapter" : (name === "base" ? "base" : "merged_gguf")) : "external"),
      managed: Boolean(managed),
      modelFile: managed ? path.basename(config.model || options.model) : null,
      adapterFile: managed && config.adapter ? path.basename(config.adapter) : null,
      rssSource: targetPid ? "proc_pid_rss_50ms" : "unavailable",
      psBinary: sampler.psBinary,
      logFile: managed ? path.basename(managed.logFile) : null,
    };
    return variant;
  } finally {
    const peak = await sampler.stop();
    if (variant && Number.isFinite(peak)) variant.summary.peakRssBytes = Math.max(variant.summary.peakRssBytes || 0, peak);
    await stopManagedServer(managed);
  }
}

function summarizeContractCounts(cases) {
  const counts = {};
  for (const item of cases) {
    counts[item.contract] = (counts[item.contract] || 0) + 1;
  }
  return counts;
}

async function fileDigest(file) {
  const digest = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}

// A single isolated server, one fixed model and one explicit chat template for
// both passes. Refuse endpoints whose actual weights or template we cannot bind.
async function runInputAblation(options, benchmark, promptVerification) {
  const { prepareInputAblation, verifyContractIO } = await import("../slm-training/scripts/contract-io-v4.mjs");
  if (options.suite !== "full" || options.expectedCount !== FULL_BENCHMARK_COUNT ||
      options.baseUrl || options.adapterUrl || options.adapter) {
    throw new Error("输入消融要求完整 76 题与单个本地 GGUF");
  }
  const plan = prepareInputAblation(benchmark, options);
  const { preview } = plan;
  const info = { mode: "input_ablation", suite: "full", ...preview, promptVerification };
  if (options.dryRun) {
    return { dryRun: true, exitCode: preview.rejected ? 1 : 0, output: {
      ...info, status: preview.rejected ? "invalid_input" : "dry_run", modelStarted: false, reportWritten: false,
    } };
  }

  const model = options.candidateModel || options.model;
  const runtime = options.runtime;
  const outPath = options.out || path.join(ROOT, "data/local-slm/evaluations", "input-ablation-" + Date.now() + ".json");
  assertModel(model, "消融模型");
  assertExecutable(runtime, "llama-server");
  const artifacts = async () => ({ modelSha256: await fileDigest(model), runtimeSha256: await fileDigest(runtime) });
  const files = await artifacts();
  const server = await startManagedServer({ model, runtime, label: "input-ablation", logDir: path.dirname(outPath) });
  try {
    const { url, apiKey } = server;
    const readTemplate = async () => {
      if (server.child.exitCode !== null || server.child.signalCode) throw new Error("消融服务已退出");
      const res = await fetch(url + "/props", { headers: { authorization: "Bearer " + apiKey },
        signal: AbortSignal.timeout(5000), redirect: "error" });
      if (!res.ok) throw new Error("无法核对模型模板");
      const template = (await res.json()).chat_template;
      if (typeof template !== "string" || !template.trim()) throw new Error("缺少模型模板证据");
      return crypto.createHash("sha256").update(template).digest("hex");
    };
    const lock = { ...files, templateSha256: await readTemplate(), pid: server.child.pid,
      decoding: { ...CHAT_PARAMS, seed: 0, jinja: true, reasoning: false, concurrency: 1 } };
    const pair = await evaluateInputPair({
      plan, createSampler: () => createRssSampler(server.child.pid),
      infer: createChatInference({ url, apiKey, timeoutMs: options.timeoutMs, seed: 0 }),
      verifyLock: async () => {
        verifyContractIO(options);
        if (await readTemplate() !== lock.templateSha256) throw new Error("消融模板发生变化");
      },
    });
    const finalFiles = await artifacts();
    if (files.modelSha256 !== finalFiles.modelSha256 || files.runtimeSha256 !== finalFiles.runtimeSha256) {
      throw new Error("消融模型或运行时发生变化");
    }
    const { raw, normalized } = pair;
    const gates = checkEvaluationGates(raw, normalized);
    const redlines = evaluateReleaseRedlines(raw, normalized);
    const pass = !preview.rejected && !raw.summary.failed && !normalized.summary.failed && gates.pass && redlines.pass;
    const report = { ...info, ...pair, lock, gates, redlines, status: pass ? "pass" : "fail",
      generatedAt: new Date().toISOString(), trainingAuthorized: false };
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    return { dryRun: false, exitCode: pass ? 0 : 1, report, output: {
      mode: info.mode, status: report.status, raw: publicSummary(raw), normalized: publicSummary(normalized),
      inputDigest: preview.inputDigest, promptDigest: preview.promptDigest, report: outPath,
    } };
  } finally {
    await stopManagedServer(server);
  }
}

export async function runEvaluation(options, deps = {}) {
  const benchmark = options.suite === "full"
    ? loadFullBenchmark({ datasetsDir: DATASETS_DIR, contractsPath: CONTRACTS, expectedCount: options.expectedCount || null })
    : loadBenchmark({ datasetPath: DATASET, contractsPath: CONTRACTS, expectedCount: options.expectedCount || null });

  const fullPreview = options.suite === "full"
    ? benchmark
    : loadFullBenchmark({ datasetsDir: DATASETS_DIR, contractsPath: CONTRACTS, expectedCount: FULL_BENCHMARK_COUNT });

  // 启动前先核对回传包 PROMPT_DIGEST（若提供或同目录存在 prompt-manifest.json），绝不先启动模型
  const promptVerification = verifyHandoffPromptDigest({
    promptManifest: options.promptManifest,
    handoffDir: options.handoffDir,
    candidateModel: options.candidateModel,
    adapter: options.adapter,
    expectedPromptDigest: options.expectedPromptDigest,
    requirePromptManifest: options.requirePromptManifest,
  });

  if (options.inputAblation) return runInputAblation(options, benchmark, promptVerification);

  if (options.dryRun) {
    const localDatasetV3ManifestOk = fs.existsSync(DEFAULT_V3_PROMPT_MANIFEST)
      ? verifyPromptDigest(JSON.parse(fs.readFileSync(DEFAULT_V3_PROMPT_MANIFEST, "utf8"))).ok
      : null;
    return {
      dryRun: true,
      output: {
        status: "dry_run",
        suite: options.suite,
        caseCount: benchmark.cases.length,
        contracts: [...new Set(benchmark.cases.map((item) => item.contract))],
        contractCounts: summarizeContractCounts(benchmark.cases),
        fullSuite: {
          caseCount: fullPreview.cases.length,
          contractCount: new Set(fullPreview.cases.map((item) => item.contract)).size,
          contracts: [...new Set(fullPreview.cases.map((item) => item.contract))],
          contractCounts: summarizeContractCounts(fullPreview.cases),
          files: [...FULL_BENCHMARK_FILES],
        },
        promptDigest: PROMPT_DIGEST,
        promptVersion: CONTRACT_PROMPT_VERSION,
        promptVerification,
        localDatasetV3ManifestAligned: localDatasetV3ManifestOk,
        psBinary: resolvePsBinary(),
        modelStarted: false,
        reportWritten: false,
      },
      exitCode: 0,
    };
  }

  const external = Boolean(options.baseUrl || options.adapterUrl);
  if (external && !(options.baseUrl && options.adapterUrl)) {
    throw new Error("已有服务模式必须同时提供 --base-url 与 --adapter-url（或 --candidate-url）");
  }
  if (!external && !options.adapter && !options.candidateModel) {
    throw new Error("实跑必须提供 --adapter <adapter.gguf> 或 --candidate-model <merged-Q4_K_M.gguf>；仅检查数据请使用 --dry-run");
  }

  const outPath = options.out || path.join(
    ROOT,
    "data/local-slm/evaluations",
    `eval-${options.suite}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`
  );
  const runOptions = { ...options, out: outPath };
  fs.mkdirSync(path.dirname(outPath), { recursive: true, mode: 0o700 });
  const externalAuth = external ? fs.readFileSync(options.apiKeyFile, "utf8").trim() : "";
  const candidateMode = external ? "external" : (options.candidateModel ? "merged_gguf" : "lora_adapter");
  const candidateConfig = external
    ? { url: options.adapterUrl, auth: externalAuth, pid: options.adapterPid, mode: "external" }
    : (options.candidateModel
      ? { model: options.candidateModel, adapter: "", mode: "merged_gguf" }
      : { model: options.model, adapter: options.adapter, mode: "lora_adapter" });

  const executeVariant = deps.runVariant || runVariant;
  let base;
  let candidate;
  try {
    base = await executeVariant(
      "base",
      { url: options.baseUrl, auth: externalAuth, pid: options.basePid, model: options.model, mode: external ? "external" : "base" },
      benchmark,
      runOptions
    );
    candidate = await executeVariant(options.candidateName, candidateConfig, benchmark, runOptions);
  } finally {
    // Preserve a partial machine-readable report instead of hiding infrastructure failures.
    if (base) {
      const partial = {
        version: 2,
        status: candidate ? "complete" : "failed",
        generatedAt: new Date().toISOString(),
        suite: options.suite,
        candidateMode,
        promptDigest: PROMPT_DIGEST,
        promptVerification,
        caseCount: benchmark.cases.length,
        base,
        adapter: candidate || null,
        candidate: candidate || null,
      };
      fs.writeFileSync(outPath, `${JSON.stringify(partial, null, 2)}\n`, { mode: 0o600 });
    }
  }

  const comparison = compareVariants(base, candidate);
  const gates = checkEvaluationGates(base, candidate, {
    maxLatencyMs: options.maxLatencyMs,
    maxRssBytes: options.maxRssBytes,
  });
  const releaseVerdict = evaluateReleaseRedlines(base, candidate, {
    minAssertionRate: options.minAssertionRate,
    minSchemaRate: options.minSchemaRate,
    minPerContractSchemaRate: options.minPerContractSchemaRate,
    maxLatencyMs: options.maxLatencyMs,
    maxRssBytes: options.maxRssBytes,
  });
  const overallPass = releaseVerdict.pass && gates.pass;

  const report = {
    version: 2,
    status: overallPass ? "pass" : "fail",
    verdict: releaseVerdict.verdict,
    generatedAt: new Date().toISOString(),
    suite: options.suite,
    candidateMode,
    promptDigest: PROMPT_DIGEST,
    promptVersion: CONTRACT_PROMPT_VERSION,
    promptVerification,
    psBinary: resolvePsBinary(),
    caseCount: benchmark.cases.length,
    contracts: [...new Set(benchmark.cases.map((item) => item.contract))],
    decoding: { temperature: 0, maxTokens: 768, reasoning: false, jinja: true, concurrency: 1 },
    thresholds: {
      maxLatencyMs: options.maxLatencyMs,
      maxRssBytes: options.maxRssBytes,
      minAssertionRate: options.minAssertionRate,
      minSchemaRate: options.minSchemaRate,
      minPerContractSchemaRate: options.minPerContractSchemaRate,
      maxSafetyViolations: 0,
    },
    base,
    adapter: candidate,
    candidate,
    comparison,
    gates,
    releaseVerdict,
  };

  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  return {
    dryRun: false,
    report,
    output: {
      status: report.status,
      verdict: report.verdict,
      suite: report.suite,
      candidateMode: report.candidateMode,
      caseCount: report.caseCount,
      promptDigest: report.promptDigest,
      promptVerification: report.promptVerification,
      base: publicSummary(base),
      adapter: publicSummary(candidate),
      comparison,
      gates,
      releaseVerdict,
      report: outPath,
    },
    exitCode: overallPass ? 0 : 1,
  };
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) return process.stdout.write(usage());
  const result = await runEvaluation(options);
  process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}

const isDirectCli = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectCli) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`评测失败：${error?.message || String(error)}\n\n${usage()}`);
    process.exitCode = 1;
  }
}
