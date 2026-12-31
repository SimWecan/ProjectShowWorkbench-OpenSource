#!/usr/bin/env node
/**
 * scripts/package-release.mjs — ProjectShow 双轨发行包构建器
 *
 * 发行纪律：
 * - 显式白名单打包，绝不包含普通 data/、.token、密钥、.git 或中间产物；
 * - 内置模型版可选装入 data/local-slm 下的模型快照，只复制模型与 llama.cpp runtime，
 *   不复制 .api-key、日志或其他运行数据；
 * - 每个轨道生成 version.json、manifest.json 与 SHA256SUMS.txt；
 * - 未配置代码签名时如实标注 signed: false。
 *
 * 轨道：
 * - full: Full 本地模型版。默认使用本地秘书；包含本地模型安装、启动、验证与
 *   LoRA 数据集/训练脚本。提供模型快照时会把模型装入发行包。
 * - lite: Lite 轻量化版。不含本地模型快照、本地模型工具链与 LoRA 工具；
 *   生成的启动器默认以 PROJECTSHOW_SECRETARY_PROVIDER=external-api 启动。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(__dirname);
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, "dist", "release");
const DEFAULT_MODEL_DIR = path.join(REPO_ROOT, "data", "local-slm");
const MODEL_FILENAME = "Qwen3-1.7B-Q4_K_M.gguf";
const FORBIDDEN_SEGMENTS = new Set(["data", ".git", "node_modules", ".td-worktrees", ".DS_Store"]);

const COMMON_INCLUDE_PATHS = [
  "package.json",
  "README.md",
  "LICENSE",
  "AI_SETUP.md",
  "index.html",
  "ai-task-command-center.html",
  "ai-task-command-center-design.html",
  "ai-task-command-center-extensions.html",
  "server",
  "mcp-tools",
  "web",
  "hosts",
  "design/brand",
  "docs/release-v270101.md",
  "docs/local-slm.md",
  "scripts/register-mcp-clients.mjs",
  "scripts/configure-local-clients.mjs",
];

const FULL_MODEL_TOOLING_PATHS = [
  "scripts/install-local-slm.sh",
  "scripts/start-local-slm.sh",
  "scripts/verify-local-slm.mjs",
  "scripts/export-lora-dataset.mjs",
  "slm-training/schemas/v2-contracts.json",
  "scripts/train-local-lora.sh",
  "scripts/slm-memory.c",
];

export const RELEASE_EDITIONS = Object.freeze({
  full: Object.freeze({
    id: "full",
    label: "Full 本地模型版",
    stageSuffix: "",
    defaultSecretaryProvider: "local",
    localModelTooling: true,
    includePaths: Object.freeze([...COMMON_INCLUDE_PATHS, ...FULL_MODEL_TOOLING_PATHS]),
  }),
  lite: Object.freeze({
    id: "lite",
    label: "Lite 轻量化版",
    stageSuffix: "-lite",
    defaultSecretaryProvider: "external-api",
    localModelTooling: false,
    includePaths: Object.freeze([...COMMON_INCLUDE_PATHS]),
  }),
});

function sha256File(absPath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absPath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function collectFiles(absPath, relPrefix = "", out = []) {
  if (!fs.existsSync(absPath)) return out;
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(absPath).sort()) {
      if (FORBIDDEN_SEGMENTS.has(name) || name === ".token" || name.endsWith(".log")) continue;
      const nextAbs = path.join(absPath, name);
      const nextRel = relPrefix ? `${relPrefix}/${name}` : name;
      collectFiles(nextAbs, nextRel, out);
    }
  } else if (stat.isFile()) {
    out.push({ absPath, relPath: relPrefix });
  }
  return out;
}

function collectStageFiles(rootDir) {
  const out = [];
  function walk(absDir, relDir = "") {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absPath = path.join(absDir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(absPath, relPath);
      else if (entry.isFile()) out.push({ absPath, relPath });
      else if (entry.isSymbolicLink()) {
        const target = fs.statSync(absPath);
        if (target.isFile()) out.push({ absPath, relPath });
      }
    }
  }
  walk(rootDir);
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

/** Inspect the local model snapshot that may be embedded in the full edition. */
export function describeLocalModel({ modelDir = DEFAULT_MODEL_DIR } = {}) {
  const dir = path.resolve(modelDir);
  const modelPath = path.join(dir, MODEL_FILENAME);
  const runtimeDir = path.join(dir, "runtime");
  const runtimeBin = path.join(runtimeDir, process.platform === "win32" ? "llama-server.exe" : "llama-server");
  return {
    dir,
    modelPath,
    runtimeDir,
    runtimeBin,
    available: fs.existsSync(modelPath) && fs.existsSync(runtimeBin),
  };
}

function copyBundledModel(stageDir, modelDir) {
  const info = describeLocalModel({ modelDir });
  if (!info.available) {
    throw new Error(`找不到可打包的本地模型快照：需要 ${info.modelPath} 与 ${info.runtimeBin}`);
  }

  const target = path.join(stageDir, "data", "local-slm");
  if (!fs.existsSync(path.join(target, "runtime"))) {
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(info.modelPath, path.join(target, MODEL_FILENAME));
    fs.cpSync(info.runtimeDir, path.join(target, "runtime"), {
      recursive: true,
      dereference: true,
      filter: (src) => {
        const name = path.basename(src);
        return name !== ".DS_Store" && name !== ".api-key" && name !== "server.pid" && !name.endsWith(".log");
      },
    });
  }

  const copiedRuntimeBin = path.join(target, "runtime", path.basename(info.runtimeBin));
  try {
    fs.chmodSync(copiedRuntimeBin, fs.statSync(info.runtimeBin).mode);
  } catch {}
  return path.join("data", "local-slm", MODEL_FILENAME);
}

function assertSafePayload(relPaths, { modelBundled }) {
  for (const rel of relPaths) {
    const segments = rel.split("/");
    if (segments.includes(".git") || segments.includes("node_modules") || segments.includes(".td-worktrees")) {
      throw new Error(`发行包命中禁止目录: ${rel}`);
    }
    if (rel === ".token" || rel.endsWith("/.token") || rel === ".api-key" || rel.endsWith("/.api-key") || rel.endsWith(".log") || rel.endsWith("server.pid")) {
      throw new Error(`发行包命中禁止的凭证/运行文件: ${rel}`);
    }
    if (rel.startsWith("data/") && (!modelBundled || !rel.startsWith("data/local-slm/"))) {
      throw new Error(`发行包出现未授权的 data/ 文件: ${rel}`);
    }
  }
}

function editionFeatures(edition, modelBundled) {
  return {
    localSecretary: modelBundled ? "bundled" : (edition === "full" ? "installable" : "unavailable"),
    localModelTooling: edition === "full",
    externalApiSecretary: edition === "lite" ? "default" : "opt-in",
    nativeHosts: true,
    mcp: true,
    zeroConfigBootstrap: true,
    aiSetupGuide: "AI_SETUP.md",
  };
}

function writeLauncher(stageDir) {
  const text = [
    "#!/usr/bin/env node",
    "/**",
    " * ProjectShow edition launcher (generated by scripts/package-release.mjs).",
    " * Reads this release's version.json so the same launcher serves both tracks,",
    " * and idempotently registers ProjectShow MCP to installed external AI clients on first launch.",
    " */",
    "import fs from \"node:fs\";",
    "import path from \"node:path\";",
    "import { spawn } from \"node:child_process\";",
    "import { fileURLToPath, pathToFileURL } from \"node:url\";",
    "",
    "const root = path.dirname(fileURLToPath(import.meta.url));",
    "const dataDir = path.resolve(process.env.PROJECTSHOW_DATA_DIR || path.join(root, \"data\"));",
    "let meta = {};",
    "try { meta = JSON.parse(fs.readFileSync(path.join(root, \"version.json\"), \"utf8\")); } catch {}",
    "",
    "async function runFirstLaunchBootstrap() {",
    "  if (process.env.PROJECTSHOW_SKIP_MCP_REGISTER === \"1\") return;",
    "  const markerPath = path.join(dataDir, \".mcp-registered.json\");",
    "  if (fs.existsSync(markerPath)) return;",
    "  const registrarPath = path.join(root, \"scripts\", \"register-mcp-clients.mjs\");",
    "  if (!fs.existsSync(registrarPath)) return;",
    "  try {",
    "    const { registerMcpClients } = await import(pathToFileURL(registrarPath).href);",
    "    const summary = registerMcpClients({ repoRoot: root, dataDir });",
    "    fs.mkdirSync(dataDir, { recursive: true });",
    "    fs.writeFileSync(markerPath, `${JSON.stringify({ registeredAt: new Date().toISOString(), registeredCount: summary.registeredCount, changedCount: summary.changedCount }, null, 2)}\\n`, \"utf8\");",
    "  } catch {",
    "    // 首次自动注册失败不阻断主服务启动",
    "  }",
    "}",
    "",
    "await runFirstLaunchBootstrap();",
    "const provider = process.env.PROJECTSHOW_SECRETARY_PROVIDER || meta.defaultSecretaryProvider || \"local\";",
    "const child = spawn(process.execPath, [path.join(root, \"server/index.mjs\")], {",
    "  cwd: root,",
    "  env: { ...process.env, PROJECTSHOW_SECRETARY_PROVIDER: provider, PROJECTSHOW_DATA_DIR: dataDir },",
    "  stdio: \"inherit\",",
    "});",
    "for (const signal of [\"SIGINT\", \"SIGTERM\"]) {",
    "  process.on(signal, () => { try { child.kill(signal); } catch {} });",
    "}",
    "child.once(\"error\", (error) => { console.error(error.message); process.exitCode = 1; });",
    "child.once(\"exit\", (code, signal) => {",
    "  if (code !== null) process.exit(code);",
    "  process.exitCode = signal ? 1 : 0;",
    "});",
    "",
  ].join("\n");
  const target = path.join(stageDir, "start.mjs");
  fs.writeFileSync(target, text, "utf8");
  try { fs.chmodSync(target, 0o755); } catch {}
}

function patchStagePackage(stageDir) {
  const pkgPath = path.join(stageDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.scripts = {
    ...Object.fromEntries(Object.entries(pkg.scripts).filter(([key]) =>
      !/^(?:test|ci|package)(?::|$)/.test(key))),
    start: "node start.mjs",
    "register:mcp": "node scripts/register-mcp-clients.mjs",
    bootstrap: "node scripts/register-mcp-clients.mjs && node scripts/configure-local-clients.mjs",
  };
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
}

function buildMeta({ pkg, edition, config, modelBundled, manifestFiles, builtAt }) {
  const modelRecord = manifestFiles.find((file) => file.path === `data/local-slm/${MODEL_FILENAME}`);
  return {
    name: pkg.name,
    productName: pkg.productName || "Terrafin ProjectshowWorkbench",
    version: pkg.version,
    edition: config.id,
    editionLabel: config.label,
    builtAt,
    signed: false,
    signatureNote: "未签名开发发行包（请以 SHA256SUMS.txt 核验完整性）",
    platforms: ["macos", "windows"],
    defaultSecretaryProvider: config.defaultSecretaryProvider,
    modelBundled: Boolean(modelBundled),
    model: modelRecord
      ? {
          path: modelRecord.path,
          bytes: modelRecord.bytes,
          sha256: modelRecord.sha256,
          runtimePath: "data/local-slm/runtime",
          runtimePlatform: `${process.platform}-${process.arch}`,
        }
      : null,
    features: editionFeatures(edition, Boolean(modelBundled)),
    fileCount: manifestFiles.length,
  };
}

export function buildReleaseBundle({
  outDir = DEFAULT_OUT_DIR,
  edition = "full",
  includeModel = false,
  modelDir = DEFAULT_MODEL_DIR,
} = {}) {
  const config = RELEASE_EDITIONS[edition];
  if (!config) throw new Error(`未知发行轨道: ${edition}（可选 full / lite）`);
  if (edition === "lite" && includeModel === true) {
    throw new Error("Lite 轻量化版不能内置本地模型；请构建 full 轨道或移除 includeModel");
  }
  if (includeModel === true && edition === "full" && !describeLocalModel({ modelDir }).available) {
    throw new Error("已要求内置模型，但找不到本地模型快照：请先运行 scripts/install-local-slm.sh 或传入 --model-dir");
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const stageDir = path.join(outDir, `projectshow-${pkg.version}${config.stageSuffix}`);
  const shouldBundleModel = edition === "full" && (includeModel === true || (includeModel === "auto" && describeLocalModel({ modelDir }).available));

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  for (const item of config.includePaths) {
    for (const file of collectFiles(path.join(REPO_ROOT, item), item)) {
      const dest = path.join(stageDir, file.relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file.absPath, dest);
    }
  }

  if (shouldBundleModel) copyBundledModel(stageDir, modelDir);
  writeLauncher(stageDir);
  patchStagePackage(stageDir);

  const payloadFiles = collectStageFiles(stageDir);
  assertSafePayload(payloadFiles.map((file) => file.relPath), { modelBundled: shouldBundleModel });

  const manifestFiles = payloadFiles.map((file) => {
    const stat = fs.statSync(file.absPath);
    return { path: file.relPath, sha256: sha256File(file.absPath), bytes: stat.size };
  });

  const builtAt = new Date().toISOString();
  const checksumLines = manifestFiles.map((file) => `${file.sha256}  ${file.path}`);
  fs.writeFileSync(path.join(stageDir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, "utf8");

  const versionMeta = buildMeta({ pkg, edition, config, modelBundled: shouldBundleModel, manifestFiles, builtAt });
  fs.writeFileSync(path.join(stageDir, "version.json"), `${JSON.stringify(versionMeta, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    path.join(stageDir, "manifest.json"),
    `${JSON.stringify({
      name: pkg.name,
      productName: pkg.productName || "Terrafin ProjectshowWorkbench",
      version: pkg.version,
      edition: config.id,
      editionLabel: config.label,
      generatedAt: builtAt,
      files: manifestFiles,
    }, null, 2)}\n`,
    "utf8",
  );

  return {
    stageDir,
    edition: config.id,
    editionLabel: config.label,
    versionMeta,
    files: manifestFiles,
    manifestPath: path.join(stageDir, "manifest.json"),
    checksumsPath: path.join(stageDir, "SHA256SUMS.txt"),
  };
}

/**
 * Build both release tracks in one call. `includeModel: "auto"` embeds the local
 * model snapshot into the full edition when it has been installed; it still
 * builds a usable full edition (with install scripts) when the snapshot is absent.
 */
export function buildReleaseSet({
  outDir = DEFAULT_OUT_DIR,
  includeModel = "auto",
  modelDir = DEFAULT_MODEL_DIR,
} = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const modelAvailable = describeLocalModel({ modelDir }).available;
  const bundleFullModel = includeModel === true || (includeModel === "auto" && modelAvailable);
  if (includeModel === true && !modelAvailable) {
    throw new Error("已要求内置模型，但找不到本地模型快照：请先运行 scripts/install-local-slm.sh 或传入 --model-dir");
  }

  const full = buildReleaseBundle({ outDir, edition: "full", includeModel: bundleFullModel, modelDir });
  const lite = buildReleaseBundle({ outDir, edition: "lite", includeModel: false, modelDir });
  const generatedAt = new Date().toISOString();
  const index = {
    name: pkg.name,
    productName: pkg.productName || "Terrafin ProjectshowWorkbench",
    version: pkg.version,
    generatedAt,
    editions: [full, lite].map((release) => ({
      edition: release.edition,
      label: release.editionLabel,
      directory: path.basename(release.stageDir),
      defaultSecretaryProvider: release.versionMeta.defaultSecretaryProvider,
      modelBundled: release.versionMeta.modelBundled,
      fileCount: release.versionMeta.fileCount,
      sha256sumsSha256: sha256File(release.checksumsPath),
    })),
  };
  const indexPath = path.join(outDir, "release-index.json");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
  return { outDir, index, indexPath, releases: [full, lite], full, lite };
}

function printHelp() {
  console.log([
    "Usage: node scripts/package-release.mjs [options]",
    "",
    "Options:",
    "  --edition <full|lite|both>   Track to build (default: both)",
    "  --with-model                 Require and embed the local model snapshot in the full edition",
    "  --no-model                   Do not embed model weights (full edition keeps install scripts)",
    "  --model-dir <path>           Local model snapshot directory (default: data/local-slm)",
    "  --out-dir <path>             Release output directory (default: dist/release)",
    "  -h, --help                   Show this help",
  ].join("\n"));
}

function parseCliArgs(argv) {
  const options = { edition: "both", includeModel: "auto", modelDir: DEFAULT_MODEL_DIR, outDir: DEFAULT_OUT_DIR };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const readValue = () => {
      const value = argv[++i];
      if (!value) throw new Error(`缺少参数值: ${arg}`);
      return value;
    };
    if (arg === "--edition") options.edition = readValue();
    else if (arg.startsWith("--edition=")) options.edition = arg.slice("--edition=".length);
    else if (arg === "--with-model") options.includeModel = true;
    else if (arg === "--no-model") options.includeModel = false;
    else if (arg === "--model-dir") options.modelDir = path.resolve(readValue());
    else if (arg.startsWith("--model-dir=")) options.modelDir = path.resolve(arg.slice("--model-dir=".length));
    else if (arg === "--out-dir") options.outDir = path.resolve(readValue());
    else if (arg.startsWith("--out-dir=")) options.outDir = path.resolve(arg.slice("--out-dir=".length));
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  if (!["full", "lite", "both"].includes(options.edition)) {
    throw new Error("--edition 只能是 full、lite 或 both");
  }
  return options;
}

function logRelease(release) {
  const model = release.versionMeta.modelBundled ? "model-bundled" : "no-model-payload";
  console.log(`[package-release] Built ${release.editionLabel} (${release.versionMeta.version}, ${release.versionMeta.fileCount} files, ${model}, signed=false) -> ${release.stageDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options.help) {
      printHelp();
    } else if (options.edition === "both") {
      const result = buildReleaseSet(options);
      for (const release of result.releases) logRelease(release);
      if (!result.full.versionMeta.modelBundled && options.includeModel === "auto") {
        console.log("[package-release] Local model snapshot was not found; full edition carries local-model install scripts without bundled weights.");
      }
      console.log(`[package-release] Release index -> ${result.indexPath}`);
    } else {
      const release = buildReleaseBundle(options);
      logRelease(release);
      if (!release.versionMeta.modelBundled && options.edition === "full" && options.includeModel === "auto") {
        console.log("[package-release] Local model snapshot was not found; full edition carries local-model install scripts without bundled weights.");
      }
    }
  } catch (error) {
    console.error(`[package-release] ${error.message}`);
    process.exitCode = 1;
  }
}
