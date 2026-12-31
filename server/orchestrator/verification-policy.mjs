import fs from "node:fs";
import path from "node:path";

export const VERIFICATION_SCOPES = Object.freeze({
  TARGETED: "targeted",
  FULL: "full",
});

const COMMAND_TYPES = Object.freeze({ TARGETED: "targeted_test", FULL: "full_test", GENERAL: "general" });
const SHARED_TEST_INPUT = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|\.nvmrc|\.node-version|tsconfig(?:\.[^/]+)?\.json)$/i;
const MAX_IMPORT_FILE_BYTES = 2 * 1024 * 1024;

/** 仅依据契约命令文本分类；分类只影响验证范围和时间预算。 */
export function classifyVerifyCommand(command) {
  const text = String(command || "").trim();
  if (!text) return COMMAND_TYPES.GENERAL;
  const segments = text.split(/&&|\|\||;/).map(part => part.trim()).filter(Boolean);
  if (!segments.length) return COMMAND_TYPES.GENERAL;
  if (segments.some(part => /^(?:npm|npm\.cmd)\s+(?:test|run\s+test)$/i.test(part))) {
    return COMMAND_TYPES.FULL;
  }
  const nodeTests = segments.map(part => /^(?:node|node\.exe)\s+--test(?:\s+(.*))?$/i.exec(part));
  if (nodeTests.every(Boolean)) {
    if (nodeTests.some(match => !match[1]?.trim() || /[*?[\]]/.test(match[1]))) return COMMAND_TYPES.FULL;
    return COMMAND_TYPES.TARGETED;
  }
  return COMMAND_TYPES.GENERAL;
}

function normalizedCommands(commands) {
  return [...new Set((Array.isArray(commands) ? commands : [])
    .map(command => String(command || "").trim()).filter(Boolean))];
}

function fullPlan(commands, reason) {
  return {
    scope: VERIFICATION_SCOPES.FULL,
    reason,
    commands: normalizedCommands(commands),
    fullDeferred: false,
    affectedTests: [],
    generatedTests: [],
    deferredCommands: [],
  };
}

function inside(root, relative) {
  const abs = path.resolve(root, relative);
  return abs.startsWith(path.resolve(root) + path.sep) ? abs : null;
}

function readNodeTestScript(workDir, command) {
  const text = String(command || "").trim();
  if (/^(?:node|node\.exe)\s+--test(?:\s|$)/i.test(text)) return text;
  if (!/^(?:npm|npm\.cmd)\s+(?:test|run\s+test)$/i.test(text)) return null;
  try {
    const manifest = inside(workDir, "package.json");
    const pkg = manifest && JSON.parse(fs.readFileSync(manifest, "utf8"));
    return typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : null;
  } catch {
    return null;
  }
}

function listNodeTests(workDir, command) {
  const script = readNodeTestScript(workDir, command);
  const match = script && /^(?:node|node\.exe)\s+--test(?:\s+(.*))?$/i.exec(script);
  const pattern = match?.[1]?.trim() || "";
  // 只对单层、无 shell 组合的 glob 做安全缩减，其余脚本保留全量执行。
  if (!pattern || /\s|&&|\|\||;/.test(pattern) || !pattern.includes("*")) return null;
  const slash = pattern.lastIndexOf("/");
  if (slash <= 0) return null;
  const directory = pattern.slice(0, slash);
  const basename = pattern.slice(slash + 1);
  if (!basename.includes("*") || basename.includes("/")) return null;
  const dir = inside(workDir, directory);
  if (!dir) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  const escaped = basename.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]");
  const re = new RegExp(`^${escaped}$`);
  const tests = entries.filter(entry => entry.isFile() && re.test(entry.name))
    .map(entry => `${directory.replaceAll("\\", "/")}/${entry.name}`).sort();
  return tests.length ? tests : null;
}

function resolveImport(workDir, fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  if (!base.startsWith(path.resolve(workDir) + path.sep)) return null;
  const candidates = path.extname(base)
    ? [base]
    : [base + ".mjs", base + ".js", base + ".cjs", path.join(base, "index.mjs"), path.join(base, "index.js")];
  for (const candidate of candidates) {
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isFile() && stat.size <= MAX_IMPORT_FILE_BYTES) return candidate;
    } catch {}
  }
  return null;
}

// 无第三方解析器时仍须避开注释和测试夹具字符串中的“示例导入”。
// 保留可执行代码的位置和字符串边界；模板插值中的代码继续扫描。
function executableJavaScript(source) {
  // matchAll 与 slice 使用 UTF-16 下标，不能用码点展开（emoji 会让后续位置漂移）。
  const masked = source.split("");
  const strings = new Map();
  const blank = (from, to) => {
    for (let i = from; i < Math.min(to, source.length); i++) {
      if (masked[i] !== "\n" && masked[i] !== "\r") masked[i] = " ";
    }
  };
  function template(start) {
    let cursor = start + 1, i = cursor;
    while (i < source.length) {
      if (source[i] === "\\") { i += 2; continue; }
      if (source[i] === "`") { blank(cursor, i); return i + 1; }
      if (source[i] === "$" && source[i + 1] === "{") {
        blank(cursor, i + 2);
        const end = code(i + 2, true);
        blank(end, end + 1);
        cursor = i = Math.min(end + 1, source.length);
        continue;
      }
      i++;
    }
    blank(start + 1);
    return source.length;
  }
  function code(start, inTemplate = false) {
    let braces = 0, i = start;
    while (i < source.length) {
      const char = source[i], next = source[i + 1];
      if (char === "/" && next === "/") {
        let end = i + 2;
        while (end < source.length && source[end] !== "\n") end++;
        blank(i, end); i = end; continue;
      }
      if (char === "/" && next === "*") {
        const close = source.indexOf("*/", i + 2);
        const end = close < 0 ? source.length : close + 2;
        blank(i, end); i = end; continue;
      }
      if (char === "\"" || char === "'") {
        let end = i + 1;
        while (end < source.length) {
          if (source[end] === "\\") { end += 2; continue; }
          if (source[end] === char) break;
          end++;
        }
        if (end < source.length) strings.set(i, { end: end + 1, value: source.slice(i + 1, end) });
        blank(i + 1, end);
        i = Math.min(end + 1, source.length);
        continue;
      }
      if (char === "`") { i = template(i); continue; }
      if (char === "{") braces++;
      if (char === "}" && inTemplate) {
        if (!braces) return i;
        braces--;
      }
      i++;
    }
    return source.length;
  }
  code(0);
  return { masked: masked.join(""), strings };
}

function localImports(workDir, file) {
  let source;
  try { source = fs.readFileSync(file, "utf8"); } catch { return null; }
  const { masked, strings } = executableJavaScript(source);
  const specs = new Set();
  let complete = true;
  for (const match of masked.matchAll(/\b(?:import|require)\s*\(\s*/g)) {
    const literal = strings.get(match.index + match[0].length);
    // 非字面量动态依赖及字符串拼接无法证明影响范围，保守回退全量。
    if (!literal || !/^\s*\)/.test(masked.slice(literal.end))) {
      complete = false;
      continue;
    }
    if (/^\.{1,2}\//.test(literal.value)) specs.add(literal.value);
  }
  for (const re of [/\bfrom\s*(?=["'])/g, /^\s*import\s*(?=["'])/gm]) {
    for (const match of masked.matchAll(re)) {
      const literal = strings.get(match.index + match[0].length);
      if (literal && /^\.{1,2}\//.test(literal.value)) specs.add(literal.value);
    }
  }
  const resolved = [];
  for (const spec of specs) {
    const dependency = resolveImport(workDir, file, spec);
    // 保留同文件中其他已知依赖，供调用方标记“已覆盖但分析不完整”。
    if (!dependency) complete = false;
    else resolved.push(dependency);
  }
  return { dependencies: resolved, complete };
}

function buildReverseTestGraph(workDir, testFiles) {
  const reverse = new Map();
  const dependencyCache = new Map();
  const root = path.resolve(workDir);
  const depsOf = file => {
    if (!dependencyCache.has(file)) dependencyCache.set(file, localImports(root, file));
    return dependencyCache.get(file);
  };
  for (const relative of testFiles) {
    const abs = inside(root, relative);
    if (!abs) continue;
    const seen = new Set();
    let complete = true;
    const visit = file => {
      if (seen.has(file)) return;
      seen.add(file);
      const result = depsOf(file);
      if (!result) { complete = false; return; }
      if (!result.complete) complete = false;
      for (const dependency of result.dependencies) visit(dependency);
    };
    visit(abs);
    // 只有覆盖当前改动文件的测试需要完整的可达依赖图；无关测试
    // 自己的动态加载不能否决其他完全可静态分析的测试分支。
    for (const file of seen) {
      const rel = path.relative(root, file).replaceAll("\\", "/");
      if (!reverse.has(rel)) reverse.set(rel, { tests: new Set(), complete: true });
      const coverage = reverse.get(rel);
      coverage.tests.add(relative);
      coverage.complete &&= complete;
    }
  }
  return reverse;
}

function selectAffectedTests(workDir, command, changedFiles) {
  const testFiles = listNodeTests(workDir, command);
  if (!testFiles) return { ok: false, reason: "unsupported_full_test_script" };
  if (!Array.isArray(changedFiles) || !changedFiles.length) return { ok: false, reason: "missing_changed_files" };
  if (changedFiles.some(file => SHARED_TEST_INPUT.test(String(file).replaceAll("\\", "/")))) {
    return { ok: false, reason: "shared_test_configuration" };
  }
  const reverse = buildReverseTestGraph(workDir, testFiles);
  const affected = new Set();
  for (const raw of changedFiles) {
    const file = String(raw || "").replaceAll("\\", "/").replace(/^\.\//, "");
    const coverage = reverse.get(file);
    if (!coverage?.tests.size) return { ok: false, reason: "changed_file_not_covered" };
    if (!coverage.complete) return { ok: false, reason: "incomplete_import_graph" };
    for (const test of coverage.tests) affected.add(test);
  }
  if (!affected.size) return { ok: false, reason: "no_affected_tests" };
  if (affected.size === testFiles.length) return { ok: false, reason: "all_tests_affected" };
  return { ok: true, tests: [...affected].sort(), totalCount: testFiles.length };
}

function explicitTestFiles(commands) {
  const files = new Set();
  for (const command of commands) {
    if (classifyVerifyCommand(command) !== COMMAND_TYPES.TARGETED) continue;
    const match = /^(?:node|node\.exe)\s+--test\s+(.+)$/i.exec(command.trim());
    for (const token of match?.[1]?.split(/\s+/) || []) {
      const file = token.replace(/^['"]|['"]$/g, "").replaceAll("\\", "/");
      if (/^[^\s*?[\]]+\.test\.mjs$/.test(file)) files.add(file);
    }
  }
  return files;
}

function shellQuote(value, platform = process.platform) {
  const text = String(value);
  if (platform === "win32") return `"${text.replaceAll('"', '""')}"`;
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}

/**
 * 叶任务只缩减可证明覆盖改动的 Node 测试；任何不确定性都回退原始全量命令。
 * requireFull 用于阶段收口、高风险契约或用户显式全量验证。
 */
export function buildLayeredVerificationPlan({
  workDir,
  commands,
  changedFiles = [],
  requireFull = false,
  fullReason = "required",
} = {}) {
  const original = normalizedCommands(commands);
  if (requireFull) return fullPlan(original, fullReason);
  const fullCommands = original.filter(command => classifyVerifyCommand(command) === COMMAND_TYPES.FULL);
  if (!fullCommands.length) {
    return {
      scope: VERIFICATION_SCOPES.TARGETED,
      reason: original.length ? "contract_without_full_test" : "no_commands",
      commands: original,
      fullDeferred: false,
      affectedTests: [],
      generatedTests: [],
      deferredCommands: [],
    };
  }

  const affected = new Set();
  for (const command of fullCommands) {
    const selection = selectAffectedTests(workDir, command, changedFiles);
    if (!selection.ok) return fullPlan(original, selection.reason);
    for (const test of selection.tests) affected.add(test);
  }

  const retained = original.filter(command => classifyVerifyCommand(command) !== COMMAND_TYPES.FULL);
  const alreadyExplicit = explicitTestFiles(retained);
  const generatedTests = [...affected].filter(test => !alreadyExplicit.has(test)).sort();
  const generated = generatedTests.length
    ? `node --test ${generatedTests.map(test => shellQuote(test)).join(" ")}`
    : "";
  const planned = normalizedCommands([...retained, ...(generated ? [generated] : [])]);
  if (!planned.length) return fullPlan(original, "empty_targeted_plan");
  return {
    scope: VERIFICATION_SCOPES.TARGETED,
    reason: "affected_tests",
    commands: planned,
    fullDeferred: true,
    affectedTests: [...affected].sort(),
    generatedTests,
    deferredCommands: fullCommands,
  };
}
