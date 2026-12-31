/**
 * server/orchestrator/code-stats.mjs — 工程代码总行数与编程语言统计
 *
 * 职责：
 * - 安全遍历工程目录（防符号链接越界，跳过构建产物、依赖目录、锁文件与二进制文件）
 * - 按编程语言聚合文件数、总行数、非空行、空行、字节数与占比
 */

import fs from "node:fs";
import path from "node:path";

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  ".td-worktrees",
  ".superpowers",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  "coverage",
  ".idea",
  ".vscode",
  ".gradle",
  "Pods",
  "DerivedData",
  ".swiftpm",
  ".turbo",
  ".parcel-cache",
]);

const DEFAULT_IGNORE_FILES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock",
  "Pipfile.lock",
  "Gemfile.lock",
  "go.sum",
  "composer.lock",
  "Podfile.lock",
]);

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".bmp", ".tiff", ".psd",
  ".mp3", ".wav", ".ogg", ".flac", ".aac", ".m4a",
  ".mp4", ".mov", ".avi", ".mkv", ".webm",
  ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
  ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".war",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".exe", ".dll", ".so", ".dylib", ".a", ".o", ".obj", ".class", ".pyc", ".pyo", ".wasm",
  ".sqlite", ".sqlite3", ".db", ".gguf", ".bin", ".dat", ".dmg", ".pkg", ".app",
]);

const EXT_LANGUAGE_MAP = {
  ".js": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".jsx": "JavaScript",
  ".ts": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".tsx": "TypeScript",
  ".py": "Python",
  ".pyw": "Python",
  ".pyi": "Python",
  ".swift": "Swift",
  ".go": "Go",
  ".rs": "Rust",
  ".java": "Java",
  ".kt": "Kotlin",
  ".kts": "Kotlin",
  ".c": "C",
  ".h": "C/C++ Header",
  ".cpp": "C++",
  ".cc": "C++",
  ".cxx": "C++",
  ".hpp": "C++",
  ".hh": "C++",
  ".hxx": "C++",
  ".cs": "C#",
  ".m": "Objective-C",
  ".mm": "Objective-C++",
  ".rb": "Ruby",
  ".php": "PHP",
  ".sh": "Shell",
  ".bash": "Shell",
  ".zsh": "Shell",
  ".fish": "Shell",
  ".ps1": "PowerShell",
  ".bat": "Batch",
  ".cmd": "Batch",
  ".html": "HTML",
  ".htm": "HTML",
  ".css": "CSS",
  ".scss": "SCSS",
  ".sass": "Sass",
  ".less": "Less",
  ".vue": "Vue",
  ".svelte": "Svelte",
  ".sql": "SQL",
  ".json": "JSON",
  ".jsonc": "JSON",
  ".yml": "YAML",
  ".yaml": "YAML",
  ".toml": "TOML",
  ".xml": "XML",
  ".plist": "XML",
  ".svg": "SVG",
  ".md": "Markdown",
  ".mdx": "Markdown",
  ".dart": "Dart",
  ".scala": "Scala",
  ".lua": "Lua",
  ".pl": "Perl",
  ".pm": "Perl",
  ".r": "R",
  ".ex": "Elixir",
  ".exs": "Elixir",
  ".erl": "Erlang",
  ".hs": "Haskell",
  ".zig": "Zig",
  ".proto": "Protobuf",
  ".graphql": "GraphQL",
  ".gql": "GraphQL",
  ".ini": "INI",
  ".cfg": "INI",
  ".conf": "Config",
  ".env": "Env",
  ".dockerfile": "Dockerfile",
  ".cmake": "CMake",
  ".gradle": "Groovy",
  ".groovy": "Groovy",
  ".tf": "Terraform",
};

const BASENAME_LANGUAGE_MAP = {
  dockerfile: "Dockerfile",
  makefile: "Makefile",
  gnumakefile: "Makefile",
  "cmakelists.txt": "CMake",
  gemfile: "Ruby",
  rakefile: "Ruby",
  podfile: "Ruby",
  jenkinsfile: "Groovy",
  vagrantfile: "Ruby",
  ".bashrc": "Shell",
  ".zshrc": "Shell",
  ".profile": "Shell",
};

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;

// Darwin's O_NOFOLLOW_ANY checks every component at open time. Node does
// not always export this <sys/fcntl.h> flag. Probe a symlinked parent before
// using it, and keep the portable per-file realpath check everywhere else.
function guardedReadOptions() {
  if (process.platform !== "darwin") return null;
  const flag = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW_ANY ?? 0x20000000);
  try {
    fs.closeSync(fs.openSync("/tmp/.", flag));
  } catch (error) {
    if (error.code === "ELOOP") return { flag };
  }
  return null;
}
const guardedRead = guardedReadOptions();

export function detectLanguage(filePath) {
  const base = path.basename(String(filePath || "")).toLowerCase();
  if (!base) return null;
  if (BASENAME_LANGUAGE_MAP[base]) return BASENAME_LANGUAGE_MAP[base];
  const ext = path.extname(base);
  if (ext && EXT_LANGUAGE_MAP[ext]) return EXT_LANGUAGE_MAP[ext];
  return null;
}

function isBinaryBuffer(buf) {
  return (buf.length > 8192 ? buf.subarray(0, 8192) : buf).includes(0);
}

function countTextLines(text) {
  if (!text) return { totalLines: 0, codeLines: 0, blankLines: 0 };
  // Count without allocating an array and a string for every line. Only
  // whitespace-prefixed lines need a full trim (including CRLF and Unicode).
  let totalLines = 0, blankLines = 0;
  for (let start = 0; start < text.length;) {
    const next = text.indexOf("\n", start);
    const end = next < 0 ? text.length : next;
    totalLines++;
    if (start === end || (/\s/.test(text[start]) && !text.slice(start, end).trim())) blankLines++;
    start = end + 1;
  }
  return { totalLines, codeLines: totalLines - blankLines, blankLines };
}

// The uncached public collector remains the reference for verification and tests.
export function collectProjectCodeStats(projectRoot, options) {
  return scan(projectRoot, options).next().value;
}

// Keep only counters, never source buffers. A new map per scan handles deletion,
// extension changes, moves and missed watch events without subtracting stale totals.
export function createCodeStatsCache({ maxProjects = 4, maxEntries = 32_000,
  recalibrateMs = 300_000, now = Date.now } = {}) {
  const projects = new Map(), pending = new Map();
  function invalidate(projectId, file) {
    pending.delete(projectId);
    if (!file) return projects.delete(projectId);
    projects.get(projectId)?.files.delete(file);
  }
  function* collectSteps(project, { revision, forceFull = false, ...options } = {}, ticket) {
    const old = projects.get(project.id);
    const time = now();
    const key = JSON.stringify([project.rootPath, options.excludeDir, options.maxFiles, options.maxFileBytes]);
    const reuse = !forceFull && old?.key === key && (revision === undefined || old.revision === revision)
      && time >= old.calibrated && time - old.calibrated < recalibrateMs;
    const frame = { previous: reuse ? old.files : null, files: new Map(), hits: 0 };
    // On any failed scan drop this project only. Never publish a partial cache.
    if (!ticket) projects.delete(project.id);
    const result = yield* scan(project.rootPath, options, frame, ticket);
    if (ticket && pending.get(project.id) !== ticket) return null;
    projects.delete(project.id);
    if (!result.truncated && !frame.failed && frame.files.size <= maxEntries && maxProjects > 0) {
      projects.set(project.id, { key, revision: revision ?? old?.revision, files: frame.files,
        calibrated: reuse ? old.calibrated : time });
      let entries = 0;
      for (const entry of projects.values()) entries += entry.files.size;
      while (projects.size > maxProjects || entries > maxEntries) {
        const first = projects.keys().next().value;
        entries -= projects.get(first).files.size;
        projects.delete(first);
      }
    }
    return { ...result, cache: { mode: reuse ? "incremental" : "full",
      reusedFiles: frame.hits, readFiles: frame.files.size - frame.hits } };
  }
  function collect(project, options) {
    pending.delete(project.id);
    return collectSteps(project, options).next().value;
  }

  // Cooperate only on interactive switches. Invalidation, a newer scan or
  // shutdown abandons this candidate without publishing a partial file map.
  async function prepare(project, options, pause) {
    const id = project.id, ticket = {};
    pending.set(id, ticket);
    try {
      const steps = collectSteps(project, options, ticket);
      while (pending.get(id) === ticket) {
        const step = steps.next();
        if (step.done) return step.value;
        await pause();
      }
      return null;
    } finally {
      if (pending.get(id) === ticket) pending.delete(id);
    }
  }
  return { collect, prepare, invalidate, clear() { pending.clear(); projects.clear(); } };
}

function* scan(
  projectRoot,
  {
    maxFiles = DEFAULT_MAX_FILES,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    excludeDir = null,
    strict = false,
  } = {},
  frame = null, cooperative = false
) {
  const startedAt = Date.now();
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    throw Object.assign(new Error("工程根目录不存在或不可访问"), { statusCode: 400 });
  }
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  if (!fs.statSync(realRoot).isDirectory()) {
    throw Object.assign(new Error("工程根路径不是目录"), { statusCode: 400 });
  }

  // Match the actual runtime directory, never a folder name shared by other projects.
  const excluded = excludeDir && fs.existsSync(excludeDir) ? fs.realpathSync(excludeDir) : null;
  const byLang = new Map();
  let scannedFiles = 0;
  let totalFiles = 0;
  let totalLines = 0;
  let codeLines = 0;
  let blankLines = 0;
  let totalBytes = 0;
  let skippedFiles = 0;
  let truncated = false;

  // Limit both cheap cache hits and time spent on files that need decoding.
  let visited = 0, sliceEnd = performance.now() + 3;
  function* walk(dirAbs) {
    if (truncated || dirAbs === excluded) return;
    let entries;
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch (error) {
      if (frame) frame.failed = true;
      if (strict) throw error;
      return;
    }

    for (const ent of entries) {
      if (truncated) break;
      if (cooperative && (++visited >= 256 || (visited % 16 === 0 && performance.now() >= sliceEnd))) {
        yield;
        visited = 0;
        sliceEnd = performance.now() + 3;
        if (fs.realpathSync.native(dirAbs) !== dirAbs) throw Error("统计期间目录已变更");
      }
      const name = ent.name;
      if (ent.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(name)) continue;
        const abs = path.join(dirAbs, name);
        try {
          const realEnt = guardedRead ? fs.realpathSync.native(abs) : fs.realpathSync(abs);
          if (realEnt !== realRoot && !realEnt.startsWith(`${realRoot}${path.sep}`)) continue;
        } catch (error) {
          if (frame) frame.failed = true;
          if (strict) throw error;
          continue;
        }
        yield* walk(abs);
        continue;
      }

      if (!ent.isFile()) continue;
      if (DEFAULT_IGNORE_FILES.has(name)) {
        skippedFiles += 1;
        continue;
      }

      const ext = path.extname(name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) {
        skippedFiles += 1;
        continue;
      }

      const lang = detectLanguage(name);
      if (!lang) {
        skippedFiles += 1;
        continue;
      }

      if (scannedFiles >= maxFiles) {
        truncated = true;
        break;
      }
      scannedFiles += 1;

      const abs = path.join(dirAbs, name);
      let stat;
      try {
        // Revalidate identity even when fs.watch is unavailable or dropped events.
        if (!guardedRead) {
          const realEnt = fs.realpathSync.native(abs);
          if (realEnt !== realRoot && !realEnt.startsWith(`${realRoot}${path.sep}`)) {
            skippedFiles += 1;
            continue;
          }
        }
        stat = fs.lstatSync(abs, { bigint: true });
        if (!stat.isFile() || stat.size > maxFileBytes) {
          skippedFiles += 1;
          continue;
        }
      } catch (error) {
        if (frame) frame.failed = true;
        if (strict) throw error;
        skippedFiles += 1;
        continue;
      }

      const previous = frame?.previous?.get(abs);
      let counts;
      if (previous && previous.dev === stat.dev && previous.ino === stat.ino &&
          previous.size === stat.size && previous.mtime === stat.mtimeNs && previous.ctime === stat.ctimeNs) {
        counts = previous.counts;
        frame.hits++;
        frame.files.set(abs, previous);
      } else {
        let buf;
        try {
          buf = fs.readFileSync(abs, guardedRead ?? undefined);
        } catch (error) {
          if (frame) frame.failed = true;
          if (strict) throw error;
          skippedFiles += 1;
          continue;
        }
        counts = isBinaryBuffer(buf) ? null : countTextLines(buf.toString("utf8"));
        frame?.files.set(abs, { dev: stat.dev, ino: stat.ino, size: stat.size,
          mtime: stat.mtimeNs, ctime: stat.ctimeNs, counts });
      }
      if (!counts) {
        skippedFiles += 1;
        continue;
      }

      totalFiles += 1;
      totalLines += counts.totalLines;
      codeLines += counts.codeLines;
      blankLines += counts.blankLines;
      totalBytes += Number(stat.size);

      let rec = byLang.get(lang);
      if (!rec) {
        rec = {
          language: lang,
          files: 0,
          totalLines: 0,
          codeLines: 0,
          blankLines: 0,
          bytes: 0,
        };
        byLang.set(lang, rec);
      }
      rec.files += 1;
      rec.totalLines += counts.totalLines;
      rec.codeLines += counts.codeLines;
      rec.blankLines += counts.blankLines;
      rec.bytes += Number(stat.size);
    }
  }

  yield* walk(realRoot);

  const languages = [...byLang.values()]
    .sort((a, b) => (b.totalLines - a.totalLines) || (b.files - a.files) || a.language.localeCompare(b.language))
    .map((item) => ({
      ...item,
      percent: totalLines > 0 ? Number(((item.totalLines / totalLines) * 100).toFixed(1)) : 0,
    }));

  return {
    rootPath: realRoot,
    totalFiles,
    totalLines,
    codeLines,
    blankLines,
    totalBytes,
    languageCount: languages.length,
    languages,
    skippedFiles,
    truncated,
    durationMs: Date.now() - startedAt,
    capturedAt: new Date().toISOString(),
  };
}
