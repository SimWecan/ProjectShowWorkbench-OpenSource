import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { scanSecretsInText } from "../server/orchestrator/prereview-probe.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = "web/console/main.js";
const isScript = file => /\.[cm]?js$/.test(file);

// Only the reviewed synthetic credential lines in the redaction tests and Swift self-test.
// Each digest covers all matched lines (including duplicates) in that file. Review any
// change to those lines before updating a digest. Never skip a test directory.
const fixtureDigests = new Map([
  ["hosts/mac/InspirationCapture.swift", "7931c1b5c899acc8f4fa29dc"],
  ["test/core-orchestrator.test.mjs", "db8d5f5a97ecf49a0544724a"],
  ["test/delivery-drafts.test.mjs", "a03726f6dc60a13af977d0a7"],
  ["test/dialog-interactions.test.mjs", "d864957dbdf398d5be79550b"],
  ["test/inspiration-capture.test.mjs", "dd8db4b760826f6a9cc5375a"],
  ["test/inspiration-workflow.test.mjs", "26e1227d13a16fe0b2d46336"],
  ["test/m2-live-hook-console.test.mjs", "c42ea24a0abbe094043d7549"],
  ["test/m3-floatbar-host-package.test.mjs", "62a12dfdfa83184692b778e0"],
  ["test/real-handshake-and-e2e.test.mjs", "6b5c644b0b20b82a7f8ac6b1"],
  ["test/review-loop.test.mjs", "e6133348589e6eb00a39fab5"],
  ["test/review-panel.test.mjs", "55b2be9bc285d6ffdab67a03"],
  ["test/secretary-and-ledger.test.mjs", "2e2d1a1f0b5e9e570517744d"],
  ["test/secretary-discovery.test.mjs", "5f267c9402c9e26708a93d92"],
  ["test/secretary-local.test.mjs", "833f3eae358a4abbf992315f"],
  ["test/secretary-memory.test.mjs", "728b4e8f6a82586a06f5c1b2"],
  ["test/secretary-p0.test.mjs", "7433874461a012e8d93d6bde"],
  ["test/secretary-skills.test.mjs", "915ca5132cb11edf583b5e2a"],
  ["test/secretary-trace-lora.test.mjs", "5a78c19d3acb19980cf5bf8c"],
  ["test/task-assign.test.mjs", "1d31df56865cfb168c025cf8"],
  ["test/thrashing-fuse.test.mjs", "87a9684ccd58a167893b83eb"],
  ["test/token-ledger.test.mjs", "c4b1441deb11c4fbf9a3bd05"],
]);

export function secretIssues(file, source) {
  // The pre-review scanner expects unquoted keys. Normalize JSON/YAML keys as well.
  const normalized = source.replace(/["']([\w-]+)["']([ \t]*:)/g, "$1$2");
  const lines = normalized.split(/\r?\n/);
  const findings = scanSecretsInText(normalized).filter(hit => {
    if (hit.kind !== "generic_secret_assignment" || !isScript(file)) return true;
    // Exclude JS expressions like apiKey: config.apiKey, keep literal assignments.
    const tail = lines[hit.line - 1].slice(hit.column - 1);
    return /^[\w-]+\s*[:=]\s*["'\x60]/.test(tail);
  });
  // Also cover short field names used in configuration files.
  const literal = /\b(?:[\w-]+[_-])?(?:secret|token|private[_-]?key)\s*[:=]\s*["'\x60][\w./+=~-]{12,}["'\x60]/i;
  const env = /^\s*(?:export\s+)?(?:[\w-]+[_-])?(?:secret|token|private[_-]?key)\s*[:=]\s*[\w./+=~-]{12,}\s*(?:#.*)?$/i;
  for (const [index, line] of lines.entries()) {
    if (literal.test(line) || (!isScript(file) && env.test(line))) {
      findings.push({ line: index + 1, kind: "literal_credential" });
    }
  }
  if (fixtureDigests.has(file)) {
    const raw = source.split(/\r?\n/);
    const matches = findings.map(hit => raw[hit.line - 1].trim()).sort();
    const digest = createHash("sha256").update(matches.join("\n")).digest("hex").slice(0, 24);
    if (fixtureDigests.get(file) === digest) return [];
  }
  return findings.map(hit => file + ":" + hit.line + " possible " + hit.kind);
}

export function consoleIssues(sources) {
  const issues = [];
  const html = (sources.get("web/console.html") || "").replace(/<!--[\s\S]*?-->/g, "");
  const ids = new Set();
  for (const [, id] of html.matchAll(/\sid\s*=\s*["']([\w-]+)["']/g)) {
    if (ids.has(id)) issues.push("Duplicate DOM id #" + id);
    ids.add(id);
  }
  const visited = new Set();
  function visit(file) {
    if (visited.has(file)) return;
    visited.add(file);
    const js = sources.get(file);
    if (js === undefined) {
      issues.push("Missing console resource " + file);
      return;
    }
    if (!isScript(file)) return;
    for (const [, id] of js.matchAll(/(?:<[\w-]+\s[^<>]*?\bid\s*=|\.id\s*=)\s*["']([\w-]+)["']/g)) ids.add(id);
    for (const [, spec] of js.matchAll(/\b(?:import\s*(?:\(\s*)?|from\s*)["']((?:\.{1,2}\/|\/web\/)[^"']+)["']/g)) {
      visit(path.posix.resolve("/", path.posix.dirname(file), spec).slice(1));
    }
  }
  for (const [, url] of html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)=["'](\/web\/[^"']+)["']/g)) {
    visit(url.slice(1));
  }
  if (!visited.has(entry)) issues.push("Missing console entry script");
  for (const [file, js] of sources) {
    if (!file.startsWith("web/console/") || !isScript(file)) continue;
    if (!visited.has(file)) issues.push("Unreachable console module " + file);
    const refs = /(?:\b(?:getElementById|byId)\s*\(\s*["'\x60]|\bquerySelector(?:All)?\s*\(\s*["'\x60]#)([\w-]+)(?=["'\x60 .:\[>])/g;
    for (const [, id] of js.matchAll(refs)) {
      if (!ids.has(id)) issues.push(file + " references missing DOM #" + id);
    }
  }
  return issues;
}

// Raw + gzip budgets are deterministic across cold/warm CI runs. Also limit the
// aggregate so moving code out of main cannot silently inflate the entire console.
export function consoleSizes(sources) {
  const main = Buffer.from(sources.get(entry) || "");
  let total = 0, largestModule = 0;
  for (const [file, js] of sources) {
    if (!file.startsWith("web/console/") || !isScript(file)) continue;
    const size = Buffer.byteLength(js);
    total += size;
    if (file !== entry) largestModule = Math.max(largestModule, size);
  }
  return [
    ["main.js", main.length, 200 * 1024],
    ["main.js gzip", gzipSync(main).length, 50 * 1024],
    ["largest module", largestModule, 72 * 1024],
    ["console JS", total, 525 * 1024],
  ];
}

function check() {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  const issues = [], scripts = [], web = new Map();
  for (const file of files) {
    const absolute = path.join(root, file);
    if (!fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) continue;
    const data = fs.readFileSync(absolute);
    if (isScript(file)) scripts.push(file);
    if (data.includes(0) && !isScript(file)) continue;
    const source = data.toString("utf8");
    issues.push(...secretIssues(file, source));
    if (file.startsWith("web/")) web.set(file, source);
  }
  issues.push(...consoleIssues(web));
  for (const [label, size, limit] of consoleSizes(web)) {
    console.log(label + " bytes " + size + "/" + limit);
    if (size > limit) issues.push(label + " exceeds size budget");
  }
  for (const file of scripts) {
    // Never echo source excerpts from a potentially sensitive file.
    const result = spawnSync(process.execPath, ["--check", path.join(root, file)], { cwd: root });
    if (result.status !== 0) issues.push(file + " failed node --check");
  }
  console.log("Checked " + scripts.length + " scripts and " + files.length + " repository paths");
  if (issues.length) {
    for (const issue of issues) console.error(issue);
    return 1;
  }
  if (process.argv.includes("--static")) return 0;
  const npm = process.env.npm_execpath;
  const result = spawnSync(npm ? process.execPath : "npm", npm ? [npm, "test"] : ["test"],
    { cwd: root, stdio: "inherit" });
  return result.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = check();
}
