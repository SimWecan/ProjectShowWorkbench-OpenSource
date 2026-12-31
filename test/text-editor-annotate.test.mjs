import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  computeTextStats,
  renderMarkdownSafe,
  findMatches,
  replaceMatches,
  buildLineConflictDiff,
  selectionToLineRange,
  aggregateOpenAnnotationCounts,
  createFileEditor,
} from "../web/console/file-editor.js";
import { createFileBrowser } from "../web/console/file-browser.js";

function createMockDom(html) {
  function makeEl(tag = "div") {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      children: [],
      style: {},
      dataset: {},
      value: "",
      _tc: "",
      get textContent() { return this._tc; },
      set textContent(v) { this._tc = String(v ?? ""); if (this._tc === "") this.children = []; },
      innerHTML: "",
      title: "",
      scrollTop: 0,
      selectionStart: 0,
      selectionEnd: 0,
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c);
          else classes.delete(c);
          return on;
        },
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      append(...nodes) { this.children.push(...nodes); },
      appendChild(n) { this.children.push(n); return n; },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        const list = listeners.get(type) || [];
        let last;
        for (const fn of list) last = fn({ target: el, preventDefault() {}, stopPropagation() {}, ...event });
        return last;
      },
      click(event) { return this.dispatch("click", event); },
      focus() {},
      setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
    };
    return el;
  }

  const byIdMap = new Map([...html.matchAll(/\sid="([\w-]+)"/g)].map((m) => [m[1], makeEl()]));
  const doc = {
    getElementById: (id) => byIdMap.get(id) || null,
    createElement: (tag) => makeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    createDocumentFragment: () => makeEl("fragment"),
    querySelectorAll: () => [],
  };
  const win = makeEl("window");
  win.getSelection = () => ({ toString: () => "" });
  return { doc, win, byIdMap, makeEl };
}

test("T30 纯函数：字数统计、XSS 安全 Markdown 渲染、查找替换、并发 Diff 与选区批注计数", () => {
  const stats = computeTextStats("你好世界 Hello world\n第二行 code_1");
  assert.equal(stats.lines, 2);
  assert.equal(stats.cjk, 7);
  assert.equal(stats.words, 10);
  assert.equal(stats.readingMin, 1);
  assert.equal(computeTextStats("").words, 0);

  const rendered = renderMarkdownSafe(
    "# 标题\n\n> 引用 **加粗** *斜体* `code`\n- 列表一\n- [官网](https://example.com) [恶意](javascript:alert(1))\n```\n<script>alert(1)</script>\n```"
  );
  assert.ok(rendered.includes("<h1>标题</h1>"));
  assert.ok(rendered.includes("<strong>加粗</strong>"));
  assert.ok(rendered.includes("<em>斜体</em>"));
  assert.ok(rendered.includes("<code>code</code>"));
  assert.ok(rendered.includes('href="https://example.com"'));
  assert.ok(!rendered.includes("javascript:alert"), "不得渲染 javascript: 链接");
  assert.ok(!rendered.includes("<script>"), "必须转义 script 标签防 XSS");

  const matches = findMatches("Foo bar foo BAZ", "foo");
  assert.deepEqual(matches, [{ start: 0, end: 3 }, { start: 8, end: 11 }]);
  const repOne = replaceMatches("Foo bar foo", "foo", "qux", { index: 1 });
  assert.equal(repOne.text, "Foo bar qux");
  assert.equal(repOne.count, 1);
  const repAll = replaceMatches("Foo bar foo", "foo", "qux", { all: true });
  assert.equal(repAll.text, "qux bar qux");
  assert.equal(repAll.count, 2);

  const diff = buildLineConflictDiff("line1\nlocal2\nline3", "line1\nremote2\nline3");
  assert.deepEqual(diff, [
    { kind: "eq", line: 1, text: "line1" },
    { kind: "local", line: 2, text: "local2" },
    { kind: "remote", line: 2, text: "remote2" },
    { kind: "eq", line: 3, text: "line3" },
  ]);

  const sel = selectionToLineRange("第一行\n第二行关键词\n第三行", 4, 10);
  assert.equal(sel.lineStart, 2);
  assert.equal(sel.lineEnd, 2);
  assert.equal(sel.quote, "第二行关键词");

  const counts = aggregateOpenAnnotationCounts([
    { relPath: "a.md", status: "open" },
    { relPath: "a.md", status: "open" },
    { relPath: "a.md", status: "resolved" },
    { relPath: "b.js", status: "open" },
  ]);
  assert.equal(counts.get("a.md"), 2);
  assert.equal(counts.get("b.js"), 1);
});

test("T30 编辑器完整交互：编辑切换、Markdown 分屏、查找替换、⌘S 保存与并发冲突对比", async (t) => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const { doc, win, byIdMap } = createMockDom(html);
  globalThis.document = doc;
  globalThis.window = win;
  t.after(() => { delete globalThis.document; delete globalThis.window; });

  const calls = [];
  const statuses = [];
  let conflictNext = false;
  const editor = createFileEditor({
    getProjectId: () => "prj_1",
    setStatus: (m) => statuses.push(m),
    async api(method, url, body) {
      calls.push({ method, url, body });
      if (method === "GET" && url.includes("file/edit")) {
        return {
          file: {
            relPath: "docs/story.md",
            content: "# 第一章\n旧词 出现 旧词\n",
            mtimeMs: 1000,
            sha256: "sha_v1",
          },
        };
      }
      if (method === "PUT" && url.endsWith("/file")) {
        if (conflictNext) {
          const err = new Error("文件已被外部修改");
          err.statusCode = 409;
          err.details = {
            code: "FILE_CONFLICT",
            actualMtimeMs: 2000,
            actualSha256: "sha_disk",
            currentContent: "# 第一章\n磁盘他人修改\n",
          };
          throw err;
        }
        return { file: { relPath: body.path, mtimeMs: 1500, sha256: "sha_v2" } };
      }
      if (method === "POST" && url.endsWith("/file/save-as")) {
        return { file: { relPath: "docs/story.v2.md", mtimeMs: 2500, sha256: "sha_v3" } };
      }
      return { items: [] };
    },
  });

  await editor.openEdit("docs/story.md");
  // 自动开启 Markdown 分屏并生成行号与统计
  assert.ok(byIdMap.get("fe-stage").classList.contains("is-split"));
  assert.ok(byIdMap.get("fe-md-preview").innerHTML.includes("<h1>第一章</h1>"));
  assert.equal(byIdMap.get("fe-gutter").textContent, "1\n2\n3");
  assert.match(byIdMap.get("fe-stats").textContent, /3行/);

  // 查找替换全部并检测未保存标记
  byIdMap.get("fe-find-input").value = "旧词";
  byIdMap.get("fe-find-input").dispatch("input");
  assert.equal(byIdMap.get("fe-find-count").textContent, "1/2");
  byIdMap.get("fe-replace-input").value = "新词";
  byIdMap.get("fe-replace-all").click();
  assert.equal(byIdMap.get("fe-textarea").value, "# 第一章\n新词 出现 新词\n");
  assert.equal(byIdMap.get("fe-dirty").textContent, "●未保存");

  // ⌘S 保存携带乐观锁参数并清除未保存状态
  await byIdMap.get("fe-textarea").dispatch("keydown", { metaKey: true, key: "s" });
  const putCall = calls.find((c) => c.method === "PUT");
  assert.equal(putCall.body.expectedMtimeMs, 1000);
  assert.equal(putCall.body.expectedSha256, "sha_v1");
  assert.equal(byIdMap.get("fe-dirty").textContent, "");

  // 模拟并发冲突：显示冲突对比 Diff，支持另存新版本解除冲突
  conflictNext = true;
  byIdMap.get("fe-textarea").value = "# 第一章\n本地草稿\n";
  await editor.save();
  assert.equal(byIdMap.get("fe-conflict").classList.contains("hidden"), false);
  const diffTexts = byIdMap.get("fe-conflict-diff").children.map((n) => n.textContent);
  assert.ok(diffTexts.some((l) => l.includes("-本地") && l.includes("本地草稿")));
  assert.ok(diffTexts.some((l) => l.includes("+磁盘") && l.includes("磁盘他人修改")));

  await byIdMap.get("fe-conflict-saveas").click();
  assert.equal(byIdMap.get("fe-conflict").classList.contains("hidden"), true);
  assert.equal(editor.getCurrentDoc().relPath, "docs/story.v2.md");
});

test("T30 选区带标签批注与文件树未处理批注角标联动", async (t) => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("../web/console/ui-polish.css", import.meta.url), "utf8");
  assert.ok(css.includes(".ft-ann-badge"));
  assert.ok(css.includes(".fe-stage.is-split"));
  assert.ok(css.includes(".fe-conflict-diff"));

  const { doc, win, byIdMap } = createMockDom(html);
  globalThis.document = doc;
  globalThis.window = win;
  t.after(() => { delete globalThis.document; delete globalThis.window; });

  const annotations = [
    { id: "ann_1", relPath: "docs/a.md", body: "首段再精炼", quote: "首段", anchor: { lineStart: 1, lineEnd: 1 }, kind: "todo", tags: ["润色"], status: "open" },
  ];
  const state = {
    currentProjectId: "prj_ann",
    minimized: {},
    panels: {},
    openDirs: new Set(),
    fileNodes: [{ name: "a.md", path: "docs/a.md", type: "file" }, { name: "b.md", path: "docs/b.md", type: "file" }],
  };

  const browser = createFileBrowser({
    state,
    setStatus() {},
    applyPanels() {},
    focusChatInput() {},
    formatBytes: String,
    async api(method, url, body) {
      if (method === "GET" && url.includes("/file?path=")) {
        return { file: { name: "a.md", relPath: "docs/a.md", ext: ".md", kind: "text", content: "首段内容\n第二段" } };
      }
      if (method === "GET" && url.includes("/annotations")) {
        const items = url.includes("status=open") ? annotations.filter((a) => a.status !== "resolved") : annotations;
        return { items };
      }
      if (method === "POST" && url.endsWith("/annotations")) {
        const item = { id: `ann_${annotations.length + 1}`, relPath: body.path, ...body, status: "open" };
        annotations.unshift(item);
        return { ok: true, annotation: item };
      }
      if (method === "PATCH" && url.includes("/annotations/")) {
        const id = url.split("/").pop();
        const found = annotations.find((a) => a.id === id);
        if (found) found.status = body.status;
        return { ok: true, annotation: found };
      }
      return { ok: true };
    },
  });

  // 刷新文件树批注角标：docs/a.md 显示 1 条未处理角标，docs/b.md 无角标
  browser.renderFiles();
  await browser.refreshAnnotationBadges(true);
  const rows = byIdMap.get("file-tree-box").children;
  const badgeA = rows[0].children.find((c) => c.className === "ft-ann-badge");
  const badgeB = rows[1].children.find((c) => c.className === "ft-ann-badge");
  assert.equal(badgeA?.textContent, "1");
  assert.equal(badgeB, undefined);

  // 打开文件并切换到批注模式，利用标签预设添加带标签批注后角标变为 2
  await browser.openFilePreview("docs/a.md");
  await byIdMap.get("fp-tab-annotate").click();
  assert.equal(byIdMap.get("fp-ann-count").textContent, "1");
  byIdMap.get("fe-tag-presets").click({ target: { dataset: { annTag: "核实" } } });
  assert.equal(byIdMap.get("fe-ann-tags").value, "核实");
  byIdMap.get("fe-ann-body").value = "请核实历史年份";
  await byIdMap.get("fe-ann-submit").click();
  assert.equal(byIdMap.get("fp-ann-count").textContent, "2");

  const updatedBadgeA = byIdMap.get("file-tree-box").children[0].children.find((c) => c.className === "ft-ann-badge");
  assert.equal(updatedBadgeA?.textContent, "2");
});
