import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { scanSecretsInText } from "../server/orchestrator/prereview-probe.mjs";
import * as contracts from "../server/core/contracts.mjs";
import { VALID_STATUSES } from "../server/orchestrator/state-machine.mjs";
import { TASK_DIRECTIONS } from "../server/orchestrator/project-tree.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = "web/console/main.js";
const isScript = file => /\.[cm]?js$/.test(file);

// Only reviewed synthetic credential lines in tests and the Swift self-test.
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
    ["main.js gzip", gzipSync(main).length, 60 * 1024],
    ["largest module", largestModule, 72 * 1024],
    ["terminal drawer", Buffer.byteLength(sources.get("web/console/terminal-drawer.js") || ""), 8 * 1024],
    ["console JS", total, 680 * 1024],
  ];
}

// T108: Lightweight anti-AI-slop & native-desktop CSS hygiene gate across web/console/*.css.
export function uiStyleIssues(sources) {
  const issues = [];
  const stripComments = css => String(css || "").replace(/\/\*[\s\S]*?\*\//g, "");
  const bannedNeon = /rgba\(\s*110\s*,\s*231\s*,\s*192\b|#(?:6ee7c0|ff8e99|ffa3ad|ffd27d|22ca76|fa5164|4a9eff|e06c75|6bbf8a|d2a659|d9534f|6ea8fe)\b/i;
  const legacyVars = /var\(\s*--(?:running|sidebar|error|success|waiting|mint|status-danger)\b/;
  const slopFonts = /\bfont-family\s*:[^;]*\b(?:Inter|Poppins|Montserrat|Roboto|Space Grotesk)\b/i;

  for (const [file, raw] of sources) {
    if (!file.startsWith("web/console/") || !file.endsWith(".css")) continue;
    const css = stripComments(raw);
    if (/\btransition\s*:\s*all\b/i.test(css)) issues.push(file + " uses banned transition: all");
    if (/\bscale\(\s*0\s*\)/i.test(css)) issues.push(file + " uses banned scale(0) entrance");
    if (/\bscroll-behavior\s*:\s*smooth\b/i.test(css)) issues.push(file + " uses banned scroll-behavior: smooth");
    if (/\*\s*,\s*\*::before\s*,\s*\*::after\s*\{[^}]*(?:transition|animation)\s*:\s*none\s*!important/i.test(css)) {
      issues.push(file + " uses banned wildcard reduced-motion kill");
    }
    if (/\b(?:-webkit-)?background-clip\s*:\s*text\b/i.test(css)) issues.push(file + " uses banned AI-slop gradient text");
    if (slopFonts.test(css)) issues.push(file + " uses banned web font in desktop chrome");
    if (legacyVars.test(css)) issues.push(file + " references legacy undefined CSS variable");
    if (bannedNeon.test(css)) issues.push(file + " contains banned hardcoded neon/dark color literal");
    if (file === "web/console/design-tokens.css") {
      const nonLinkPtr = css.replace(/a\[href\]\s*\{[^}]*\}/g, "");
      if (/\bcursor\s*:\s*pointer\b/i.test(nonLinkPtr)) issues.push(file + " uses cursor: pointer outside a[href]");
      for (const req of [
        ':root[data-platform="macos"]',
        ':root[data-platform="win11"]',
        ':root[data-color-scheme="dark"]',
        ':root[data-color-scheme="light"]',
      ]) {
        if (!css.includes(req)) issues.push(file + " missing platform/scheme selector " + req);
      }
    } else if (/\bcursor\s*:\s*pointer\b/i.test(css)) {
      issues.push(file + " uses non-link cursor: pointer");
    }
    if (file === "web/console/onboarding-tour.css") {
      const spot = css.match(/\.ps-onboard-spotlight\s*\{([\s\S]*?)\}/)?.[1] || "";
      if (/\btransition\s*:[^;]*\b(?:top|left|width|height)\b/i.test(spot)) {
        issues.push(file + " animates layout properties on .ps-onboard-spotlight");
      }
    }
    if ((/@keyframes\b/.test(css) || /\btransition\s*:/.test(css)) && !/@media\s*\(prefers-reduced-motion\s*:\s*reduce\)/.test(css)) {
      issues.push(file + " missing @media (prefers-reduced-motion: reduce) fallback");
    }
  }

  const html = sources.get("web/console.html");
  if (typeof html === "string") {
    if (/\b(?:TERRAFIN_THEMES|data-theme-pick|ps-terrafin-theme)\b/.test(html)) {
      issues.push("web/console.html reintroduces removed legacy theme whitelist");
    }
    if (!html.includes("/web/console/design-tokens.css")) {
      issues.push("web/console.html missing /web/console/design-tokens.css");
    } else if (html.includes("/web/console/ui-polish.css") &&
      html.indexOf("/web/console/design-tokens.css") > html.indexOf("/web/console/ui-polish.css")) {
      issues.push("web/console.html must load design-tokens.css before ui-polish.css");
    }
    if (!/<nav\b/i.test(html)) issues.push("web/console.html missing semantic <nav> landmark");
  }
  return issues;
}

// Compare the public JSDoc with the field descriptions used by the assertions.
// Only examine JSDoc blocks, never evaluate source supplied to this check.
export function contractIssues(source) {
  const issues = [];
  const docs = new Map();
  for (const [block] of source.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    const name = block.match(/@typedef\s+\{object\}\s+(\w+)/)?.[1];
    if (!name) continue;
    if (docs.has(name)) issues.push("Duplicate contract " + name);
    const properties = new Map();
    for (const [, type, key] of block.matchAll(/@property\s+\{([^}]+)\}\s+(\[?\w+\]?)/g)) {
      if (properties.has(key)) issues.push("Duplicate property in " + name);
      properties.set(key, type);
    }
    docs.set(name, properties);
  }
  for (const name of ["Run", "Task", "Dispatch", "Event", "WarRoomMessage"]) {
    if (typeof contracts["assert" + name] !== "function" || !Object.hasOwn(contracts.contractFields, name)) {
      issues.push("Missing assertion for " + name);
    }
  }
  for (const [name, fields] of Object.entries(contracts.contractFields)) {
    const properties = docs.get(name);
    if (!properties) {
      issues.push("Missing @typedef for " + name);
      continue;
    }
    for (const [key, type] of Object.entries(fields)) {
      if (properties.get(key) !== type) issues.push("Contract mismatch " + name + "." + key);
      properties.delete(key);
    }
    if (properties.size) issues.push("Unvalidated properties in " + name);
  }
  const union = values => [...values].map(value => "'" + value + "'").join("|");
  const task = contracts.contractFields.Task;
  if (task?.status !== union(VALID_STATUSES)) issues.push("Task.status differs from the state machine");
  if (task?.["[direction]"] !== union(TASK_DIRECTIONS) + "|null") issues.push("Task.direction differs from the project tree");
  return issues;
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
  issues.push(...contractIssues(fs.readFileSync(path.join(root, "server/core/contracts.mjs"), "utf8")));
  issues.push(...consoleIssues(web));
  issues.push(...uiStyleIssues(web));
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
