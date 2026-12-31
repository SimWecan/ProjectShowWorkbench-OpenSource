const kw = (s) => new Set(s.split(" "));
const CODE_LANG_MAP = Object.fromEntries([
  [".js", "js", "JavaScript"], [".mjs", "js", "JavaScript (ESM)"], [".cjs", "js", "JavaScript (CJS)"],
  [".jsx", "js", "JSX"], [".ts", "js", "TypeScript"], [".tsx", "js", "TSX"],
  [".json", "json", "JSON"], [".jsonl", "json", "JSONL"],
  [".html", "html", "HTML"], [".htm", "html", "HTML"], [".xml", "html", "XML"], [".svg", "html", "SVG"], [".plist", "html", "Plist XML"],
  [".css", "css", "CSS"], [".scss", "css", "SCSS"], [".swift", "swift", "Swift"], [".py", "py", "Python"],
  [".sh", "sh", "Shell"], [".zsh", "sh", "Zsh"], [".bash", "sh", "Bash"], [".ps1", "sh", "PowerShell"], [".cmd", "sh", "Batch"],
  [".yaml", "yaml", "YAML"], [".yml", "yaml", "YAML"], [".toml", "yaml", "TOML"], [".env", "yaml", "Env"], [".md", "md", "Markdown"],
  [".go", "swift", "Go"], [".rs", "swift", "Rust"], [".java", "swift", "Java"], [".c", "swift", "C"], [".cpp", "swift", "C++"], [".h", "swift", "C Header"],
].map(([k, id, label]) => [k, { id, label }]));

const KW_BY_LANG = {
  js: kw("import export from default as return if else for while do switch case break continue try catch finally throw await yield of in new delete typeof instanceof void"),
  jsDecl: kw("const let var function async class extends static get set true false null undefined this super interface type enum"),
  swift: kw("import return if else guard for while repeat switch case default break continue try catch throw throws defer where in async await as is package go select match use mod pub impl"),
  swiftDecl: kw("func let var struct class enum protocol extension private public internal fileprivate open static override final weak unowned mutating init deinit typealias fn const mut true false nil null self Self super void int bool string"),
  py: kw("import from as return if elif else for while break continue try except finally raise with yield await pass del assert in is not and or"),
  pyDecl: kw("def class async lambda global nonlocal True False None self cls"),
  sh: kw("if then else elif fi for in do done while until case esac return exit break continue export local readonly set unset shift trap function param try catch finally foreach"),
  shDecl: kw("true false echo cd rm cp mv mkdir curl node git"),
};

export function detectCodeLang(ext, name = "") {
  const lowExt = String(ext || "").toLowerCase();
  if (CODE_LANG_MAP[lowExt]) return CODE_LANG_MAP[lowExt];
  const base = String(name || "").toLowerCase();
  if (base === "dockerfile" || base === "makefile" || base === ".gitignore") return { id: "sh", label: "Config" };
  return { id: "plain", label: "Plain Text" };
}

function pushTok(out, cls, text) {
  if (!text) return;
  if (out.length && out[out.length - 1].cls === cls) out[out.length - 1].text += text;
  else out.push({ cls, text });
}

function scanQuoted(line, i, quote) {
  let j = i + 1;
  while (j < line.length) {
    if (line[j] === "\\") { j += 2; continue; }
    if (line[j] === quote) { j += 1; break; }
    j += 1;
  }
  return j;
}

function tryMatch(line, i, re, cls, out) {
  const m = line.slice(i).match(re);
  if (!m) return 0;
  pushTok(out, cls, m[0]);
  return m[0].length;
}

function scanBlockComment(line, i, from, ctx, out) {
  const end = line.indexOf("*/", from);
  if (end === -1) { pushTok(out, "tok-cmt", line.slice(i)); ctx.inBlockComment = true; return line.length; }
  pushTok(out, "tok-cmt", line.slice(i, end + 2));
  ctx.inBlockComment = false;
  return end + 2;
}

function tokenizeCodeStyleLine(line, langId, ctx) {
  const out = [];
  let i = 0, step = 0;
  const len = line.length;
  const kwSet = KW_BY_LANG[langId] || KW_BY_LANG.js;
  const declSet = KW_BY_LANG[`${langId}Decl`] || KW_BY_LANG.jsDecl;
  const hashComment = langId === "py" || langId === "sh" || langId === "yaml";

  while (i < len) {
    if (ctx.inBlockComment) { i = scanBlockComment(line, i, i, ctx, out); continue; }
    const ch = line[i], next = line[i + 1] || "";
    if ((!hashComment && ch === "/" && next === "/") || (hashComment && ch === "#")) { pushTok(out, "tok-cmt", line.slice(i)); break; }
    if (!hashComment && ch === "/" && next === "*") { i = scanBlockComment(line, i, i + 2, ctx, out); continue; }
    if (ch === '"' || ch === "'" || (langId === "js" && ch === "`")) {
      const j = scanQuoted(line, i, ch);
      pushTok(out, "tok-str", line.slice(i, j));
      i = j;
      continue;
    }
    if (langId === "sh" && ch === "$" && (step = tryMatch(line, i, /^\$(?:\{[A-Za-z0-9_.:-]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?*!$])/, "tok-var", out))) { i += step; continue; }
    if ((langId === "swift" || langId === "py") && ch === "@" && (step = tryMatch(line, i, /^@[A-Za-z_][A-Za-z0-9_]*/, "tok-kw", out))) { i += step; continue; }
    if (langId === "sh" && ch === "-" && (i === 0 || /\s/.test(line[i - 1])) && (step = tryMatch(line, i, /^--?[A-Za-z0-9][A-Za-z0-9_-]*/, "tok-prop", out))) { i += step; continue; }
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1])) && (step = tryMatch(line, i, /^(?:0x[0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9]+)?n?)/, "tok-num", out))) { i += step; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      const word = line.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/)[0];
      const afterIdx = i + word.length, prevCh = i > 0 ? line[i - 1] : "";
      let nextNonSpace = afterIdx;
      while (nextNonSpace < len && line[nextNonSpace] === " ") nextNonSpace += 1;
      let cls = "";
      if (kwSet.has(word)) cls = "tok-kw";
      else if (declSet.has(word)) cls = "tok-ctrl";
      else if (line[nextNonSpace] === "(") cls = "tok-fn";
      else if (prevCh === ".") cls = "tok-prop";
      else if (langId === "js" && line[nextNonSpace] === ":" && (i === 0 || /[\s,{]/.test(prevCh))) cls = "tok-prop";
      else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) cls = "tok-type";
      pushTok(out, cls, word);
      i = afterIdx;
      continue;
    }
    pushTok(out, /[{}()[\].,:;?!=<>+\-*/%&|^~]/.test(ch) ? "tok-op" : "", ch);
    i += 1;
  }
  return out;
}

function tokenizeJsonLine(line) {
  const out = [];
  let i = 0, step = 0;
  const len = line.length;
  while (i < len) {
    const ch = line[i];
    if (ch === '"') {
      const j = scanQuoted(line, i, '"');
      let k = j;
      while (k < len && line[k] === " ") k += 1;
      pushTok(out, line[k] === ":" ? "tok-prop" : "tok-str", line.slice(i, j));
      i = j;
      continue;
    }
    if (/[-0-9]/.test(ch) && (step = tryMatch(line, i, /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/, "tok-num", out))) { i += step; continue; }
    if ((step = tryMatch(line, i, /^(?:true|false|null)\b/, "tok-ctrl", out))) { i += step; continue; }
    pushTok(out, /[{}[\]:,]/.test(ch) ? "tok-op" : "", ch);
    i += 1;
  }
  return out;
}

function tokenizeCssLine(line, ctx) {
  const out = [];
  let i = 0, step = 0;
  const len = line.length;
  while (i < len) {
    if (ctx.inBlockComment) { i = scanBlockComment(line, i, i, ctx, out); continue; }
    const ch = line[i];
    if (ch === "/" && line[i + 1] === "*") { i = scanBlockComment(line, i, i + 2, ctx, out); continue; }
    if (ch === '"' || ch === "'") { const j = scanQuoted(line, i, ch); pushTok(out, "tok-str", line.slice(i, j)); i = j; continue; }
    if (ch === "@" && (step = tryMatch(line, i, /^@[A-Za-z-]+/, "tok-kw", out))) { i += step; continue; }
    if (ch === "-" && line[i + 1] === "-" && (step = tryMatch(line, i, /^--[A-Za-z0-9_-]+/, "tok-var", out))) { i += step; continue; }
    if (ch === "#" && (step = tryMatch(line, i, /^#[0-9a-fA-F]{3,8}\b/, "tok-num", out))) { i += step; continue; }
    if ((/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(line[i + 1] || ""))) && (step = tryMatch(line, i, /^(?:\d*\.\d+|\d+)(?:px|rem|em|vh|vw|%|ms|s|deg|fr)?/, "tok-num", out))) { i += step; continue; }
    if (/[A-Za-z_]/.test(ch)) {
      const w = line.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/)[0], after = i + w.length;
      pushTok(out, line[after] === ":" ? "tok-prop" : line[after] === "(" ? "tok-fn" : "tok-type", w);
      i = after;
      continue;
    }
    pushTok(out, /[{}():;,>~+!.]/.test(ch) ? "tok-op" : "", ch);
    i += 1;
  }
  return out;
}

function tokenizeHtmlLine(line, ctx) {
  // Support embedded <style> and <script> blocks inside HTML files
  if (ctx.embedMode === "css") {
    if (/<\/style\s*>/i.test(line)) {
      ctx.embedMode = null;
      ctx.inBlockComment = false;
    } else {
      return tokenizeCssLine(line, ctx);
    }
  } else if (ctx.embedMode === "js") {
    if (/<\/script\s*>/i.test(line)) {
      ctx.embedMode = null;
      ctx.inBlockComment = false;
    } else {
      return tokenizeCodeStyleLine(line, "js", ctx);
    }
  } else if (ctx.embedMode === "json") {
    if (/<\/script\s*>/i.test(line)) {
      ctx.embedMode = null;
    } else {
      return tokenizeJsonLine(line);
    }
  }

  const out = [];
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (ctx.inHtmlComment) {
      const end = line.indexOf("-->", i);
      if (end === -1) { pushTok(out, "tok-cmt", line.slice(i)); return out; }
      pushTok(out, "tok-cmt", line.slice(i, end + 3));
      ctx.inHtmlComment = false;
      i = end + 3;
      continue;
    }
    if (line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end === -1) { pushTok(out, "tok-cmt", line.slice(i)); ctx.inHtmlComment = true; break; }
      pushTok(out, "tok-cmt", line.slice(i, end + 3));
      i = end + 3;
      continue;
    }
    if (line[i] === "<") {
      const closeIdx = line.indexOf(">", i + 1);
      const tagSlice = closeIdx === -1 ? line.slice(i) : line.slice(i, closeIdx + 1);
      const lowerTag = tagSlice.toLowerCase();
      if (lowerTag.startsWith("<!doctype")) {
        pushTok(out, "tok-kw", tagSlice);
      } else {
        // Tokenize inside tag: < / tagName attr="val" >
        const headM = tagSlice.match(/^(<\/?)([A-Za-z][A-Za-z0-9:_-]*)/);
        let ti = 0;
        if (headM) {
          pushTok(out, "tok-op", headM[1]);
          pushTok(out, "tok-tag", headM[2]);
          ti = headM[0].length;
        }
        while (ti < tagSlice.length) {
          const tc = tagSlice[ti];
          if (tc === '"' || tc === "'") {
            let tj = ti + 1;
            while (tj < tagSlice.length && tagSlice[tj] !== tc) tj += 1;
            pushTok(out, "tok-str", tagSlice.slice(ti, Math.min(tj + 1, tagSlice.length)));
            ti = tj + 1;
            continue;
          }
          if (/[A-Za-z_:]/.test(tc)) {
            const am = tagSlice.slice(ti).match(/^[A-Za-z_:][A-Za-z0-9:._-]*/);
            pushTok(out, "tok-prop", am[0]);
            ti += am[0].length;
            continue;
          }
          if (/[=/<>]/.test(tc)) { pushTok(out, "tok-op", tc); ti += 1; continue; }
          pushTok(out, "", tc);
          ti += 1;
        }
        // Detect start of embedded <style> or <script> when not closed on same line
        if (/^<style\b/i.test(tagSlice) && !/<\/style>/i.test(line.slice(i))) {
          ctx.embedMode = "css";
        } else if (/^<script\b/i.test(tagSlice) && !/\bsrc=/i.test(tagSlice) && !/<\/script>/i.test(line.slice(i))) {
          ctx.embedMode = /application\/json/i.test(tagSlice) ? "json" : "js";
        }
      }
      i = closeIdx === -1 ? len : closeIdx + 1;
      continue;
    }
    const nextLt = line.indexOf("<", i);
    const textChunk = nextLt === -1 ? line.slice(i) : line.slice(i, nextLt);
    pushTok(out, "", textChunk);
    i = nextLt === -1 ? len : nextLt;
  }
  return out;
}

function tokenizeYamlLine(line) {
  const out = [];
  if (/^\s*#/.test(line)) { pushTok(out, "tok-cmt", line); return out; }
  const kv = line.match(/^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*[:=]\s*)(.*)$/);
  if (!kv) return tokenizeCodeStyleLine(line, "sh", {});
  pushTok(out, "tok-op", kv[1]);
  pushTok(out, "tok-prop", kv[2]);
  pushTok(out, "tok-op", kv[3]);
  const rest = kv[4];
  if (/^(?:true|false|null|~)$/i.test(rest.trim())) pushTok(out, "tok-ctrl", rest);
  else if (/^-?\d+(?:\.\d+)?$/.test(rest.trim())) pushTok(out, "tok-num", rest);
  else if (/^["']/.test(rest.trim())) pushTok(out, "tok-str", rest);
  else pushTok(out, "", rest);
  return out;
}

function tokenizeMarkdownLine(line) {
  const out = [];
  if (/^\s*#{1,6}\s/.test(line)) { pushTok(out, "tok-md-h", line); return out; }
  if (/^\s*```/.test(line)) { pushTok(out, "tok-kw", line); return out; }
  if (/^\s*>/.test(line)) { pushTok(out, "tok-cmt", line); return out; }
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end !== -1) {
        pushTok(out, "tok-str", line.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }
    if (line.startsWith("**", i)) {
      const end = line.indexOf("**", i + 2);
      if (end !== -1) {
        pushTok(out, "tok-kw", line.slice(i, end + 2));
        i = end + 2;
        continue;
      }
    }
    pushTok(out, "", line[i]);
    i += 1;
  }
  return out;
}

export function tokenizeLineByLang(line, langId, ctx) {
  if (!line) return [];
  if (langId === "json") return tokenizeJsonLine(line);
  if (langId === "html") return tokenizeHtmlLine(line, ctx);
  if (langId === "css") return tokenizeCssLine(line, ctx);
  if (langId === "yaml") return tokenizeYamlLine(line);
  if (langId === "md") return tokenizeMarkdownLine(line);
  if (langId === "plain") return [{ cls: "", text: line }];
  return tokenizeCodeStyleLine(line, langId, ctx);
}
