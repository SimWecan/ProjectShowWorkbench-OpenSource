import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import {
  buildHandoffBundle,
  listHandoffBundles,
  readHandoffBundle,
} from "../server/orchestrator/handoff-bundle.mjs";
import { createFileBrowser } from "../web/console/file-browser.js";

const TINY_PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

async function request(base, token, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

function writeAnnotationSidecar(projDir, relPath, items) {
  const hash = crypto.createHash("sha256").update(relPath).digest("hex").slice(0, 16);
  const slug = relPath.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48);
  const filePath = path.join(projDir, ".projectshow", "annotations", `${slug}-${hash}.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, relPath, items }, null, 2));
}

test("T32 多模态交接包构建：聚合原文、编辑 Diff、文本批注、原图/标注图/Mask 并严格脱敏", () => {
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t32-unit-"));
  try {
    fs.mkdirSync(path.join(projDir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(projDir, "assets"), { recursive: true });
    const dummySecret = ["sk", "proj", "abcdef1234567890abcdef123456"].join("-");
    fs.writeFileSync(
      path.join(projDir, "docs", "scene.md"),
      `# 场景一\nKEY=${dummySecret}\n旧台词\n`,
      "utf8"
    );
    fs.writeFileSync(path.join(projDir, "assets", "hero.png"), TINY_PNG_BUF);
    fs.writeFileSync(path.join(projDir, "assets", "hero.annotated.png"), TINY_PNG_BUF);
    fs.writeFileSync(path.join(projDir, "assets", "hero.mask.png"), TINY_PNG_BUF);

    writeAnnotationSidecar(projDir, "docs/scene.md", [
      { id: "ann_1", kind: "todo", status: "open", anchor: { lineStart: 3, lineEnd: 3 }, quote: "旧台词", body: "语气更紧张", tags: ["润色"] },
      { id: "ann_2", kind: "comment", status: "resolved", body: "已解决的批注", tags: [] },
    ]);

    const bundle = buildHandoffBundle(projDir, {
      sourcePath: "docs/scene.md",
      instruction: "结合台词修改与画面标注输出新版分镜",
      editedContent: `# 场景一\nKEY=${dummySecret}\n新台词：风暴将至\n`,
      originalImagePath: "assets/hero.png",
      annotatedImagePath: "assets/hero.annotated.png",
      maskImagePath: "assets/hero.mask.png",
      pins: [{ number: 1, badge: "①", x: 0.4, y: 0.6, comment: "加雨滴反光" }],
    });

    assert.equal(bundle.version, "projectshow.handoff.v1");
    assert.equal(bundle.modality, "multimodal");
    assert.equal(bundle.textDiff.hasDiff, true);
    assert.ok(bundle.textDiff.diff.includes("-旧台词"));
    assert.ok(bundle.textDiff.diff.includes("+新台词：风暴将至"));
    assert.equal(bundle.textAnnotations.length, 1, "默认仅包含未处理批注");
    assert.equal(bundle.textAnnotations[0].body, "语气更紧张");
    assert.equal(bundle.visualArtifacts.originalImage.relPath, "assets/hero.png");
    assert.equal(bundle.visualArtifacts.annotatedImage.relPath, "assets/hero.annotated.png");
    assert.equal(bundle.visualArtifacts.maskImage.relPath, "assets/hero.mask.png");
    assert.equal(bundle.visualArtifacts.pins[0].badge, "①");

    // 密钥不得出现在任何外发字段或落盘交接包中
    assert.ok(!bundle.source.excerpt.includes(dummySecret));
    assert.ok(!bundle.textDiff.diff.includes(dummySecret));
    assert.ok(!bundle.prompt.includes(dummySecret));
    assert.ok(fs.existsSync(path.join(projDir, bundle.bundleRelPath)));
    assert.ok(fs.existsSync(path.join(projDir, bundle.promptRelPath)));

    assert.equal(listHandoffBundles(projDir, { sourcePath: "docs/scene.md" }).length, 1);
    assert.equal(readHandoffBundle(projDir, bundle.id).id, bundle.id);

    // 越界路径拦截
    assert.throws(() => buildHandoffBundle(projDir, { sourcePath: "../outside.txt" }), { statusCode: 403 });
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("T32 HTTP E2E：POST /api/projects/:id/handoff 支持自动发现图片产物、孵化图文任务与一键发给 @AI", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t32-data-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t32-proj-"));
  fs.mkdirSync(path.join(projDir, "art"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "art", "cover.png"), TINY_PNG_BUF);
  fs.writeFileSync(path.join(projDir, "art", "cover.annotated.png"), TINY_PNG_BUF);
  fs.writeFileSync(path.join(projDir, "art", "cover.mask.png"), TINY_PNG_BUF);
  // 写入 T31 风格的同目录 .annotations.json 供自动发现
  fs.writeFileSync(
    path.join(projDir, "art", "cover.20261222.annotations.json"),
    JSON.stringify({
      sourceRelPath: "art/cover.png",
      createdAt: "2026-12-22T14:00:00.000Z",
      artifacts: { annotatedPath: "art/cover.annotated.png", maskPath: "art/cover.mask.png" },
      pins: [{ number: 1, badge: "①", x: 0.5, y: 0.5, comment: "替换主标题发光色" }],
      transform: { rotation: 0, crop: null },
    })
  );

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    const reg = await request(base, info.token, "POST", "/api/projects", {
      name: "CoverStudio",
      rootPath: projDir,
    });
    const pid = reg.data.project.id;

    // 注册 dry-run GUI AI 成员
    const mem = await request(base, info.token, "POST", "/api/members", {
      id: "m_designer",
      name: "DesignerAI",
      kind: "gui",
      launchTarget: "Cursor",
    });
    assert.equal(mem.status, 201);

    // 1. action=build 自动发现标注图 + Mask + 图钉
    const built = await request(base, info.token, "POST", `/api/projects/${pid}/handoff`, {
      action: "build",
      sourcePath: "art/cover.png",
      instruction: "按 ① 图钉调整封面光效",
    });
    assert.equal(built.status, 201);
    assert.equal(built.data.bundle.modality, "image");
    assert.equal(built.data.bundle.visualArtifacts.annotatedImage.relPath, "art/cover.annotated.png");
    assert.equal(built.data.bundle.visualArtifacts.maskImage.relPath, "art/cover.mask.png");
    assert.equal(built.data.bundle.visualArtifacts.pins[0].badge, "①");

    // 2. 查询历史列表与单条交接包
    const listRes = await request(base, info.token, "GET", `/api/projects/${pid}/handoffs?path=art/cover.png`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.handoffs.length, 1);
    const getRes = await request(base, info.token, "GET", `/api/projects/${pid}/handoffs/${built.data.bundle.id}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.data.bundle.id, built.data.bundle.id);

    // 3. action=create_task 一键孵化图文任务
    const taskHandoff = await request(base, info.token, "POST", `/api/projects/${pid}/handoff`, {
      action: "create_task",
      sourcePath: "art/cover.png",
      member: "m_designer",
      instruction: "重绘封面主标题区域",
    });
    assert.equal(taskHandoff.status, 201);
    assert.equal(taskHandoff.data.task.kind, "creative");
    assert.equal(taskHandoff.data.task.status, "ready");
    assert.equal(taskHandoff.data.task.assignee, "m_designer");
    assert.ok(taskHandoff.data.task.contract.contextFiles.includes("art/cover.annotated.png"));
    assert.ok(taskHandoff.data.task.contract.contextFiles.includes("art/cover.mask.png"));

    // 4. action=send_ai 一键发给指定 @AI（缺成员报 400，未知成员报 404，合法成员成功派发）
    assert.equal((await request(base, info.token, "POST", `/api/projects/${pid}/handoff`, {
      action: "send_ai", sourcePath: "art/cover.png",
    })).status, 400);
    assert.equal((await request(base, info.token, "POST", `/api/projects/${pid}/handoff`, {
      action: "send_ai", sourcePath: "art/cover.png", member: "ghost_ai",
    })).status, 404);

    const sent = await request(base, info.token, "POST", `/api/projects/${pid}/handoff`, {
      action: "send_ai",
      sourcePath: "art/cover.png",
      member: "m_designer",
      instruction: "按图钉和 Mask 局部重绘",
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.data.action, "send_ai");
    assert.equal(sent.data.member.id, "m_designer");
    assert.ok(sent.data.bundle.prompt.includes("cover.mask.png"));
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("T32 预览窗底部多模态交接快捷条 DOM 契约与一键发送/孵化交互", async (t) => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  for (const id of [
    "fp-handoff-bar", "fp-handoff-member", "fp-handoff-note",
    "fp-handoff-send", "fp-handoff-task", "fp-handoff-copy",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `console.html 缺少元素 #${id}`);
  }

  function makeEl() {
    const classes = new Set(), listeners = new Map();
    return {
      children: [], style: {}, value: "", _tc: "",
      get textContent() { return this._tc; },
      set textContent(v) { this._tc = String(v ?? ""); if (this._tc === "") this.children = []; },
      classList: {
        add: (c) => classes.add(c), remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
      },
      append(...ns) { this.children.push(...ns); },
      appendChild(n) { this.children.push(n); return n; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      click() { return listeners.get("click")?.({ target: this }); },
    };
  }
  const map = new Map([...html.matchAll(/\sid="([\w-]+)"/g)].map((m) => [m[1], makeEl()]));
  globalThis.document = {
    getElementById: (id) => map.get(id) || null,
    createElement: makeEl,
    createTextNode: makeEl,
    createDocumentFragment: makeEl,
  };
  globalThis.window = makeEl();
  t.after(() => { delete globalThis.document; delete globalThis.window; });

  const calls = [], statuses = [];
  const state = {
    currentProjectId: "prj_ui",
    minimized: {},
    panels: {},
    fileNodes: [],
    members: [{ id: "m_claude", name: "Claude" }],
  };
  const browser = createFileBrowser({
    state,
    setStatus: (m) => statuses.push(m),
    applyPanels() {},
    focusChatInput() {},
    formatBytes: String,
    async api(method, url, body) {
      calls.push({ method, url, body });
      if (method === "GET") return { file: { name: "doc.md", relPath: "doc.md", ext: ".md", kind: "text", content: "hello" } };
      return {
        ok: true,
        action: body.action,
        member: { id: "m_claude", name: "Claude" },
        task: { id: "tsk_1", title: "文稿修订 · doc.md" },
        bundle: { id: "hb_test", bundleRelPath: ".projectshow/handoffs/hb_test.json", prompt: "prompt" },
      };
    },
  });

  await browser.openFilePreview("doc.md");
  // 自动填充唯一成员
  assert.equal(map.get("fp-handoff-member").value, "m_claude");

  map.get("fp-handoff-note").value = "润色第二段";
  await map.get("fp-handoff-send").click();
  assert.equal(calls.at(-1).url, "/api/projects/prj_ui/handoff");
  assert.equal(calls.at(-1).body.action, "send_ai");
  assert.equal(calls.at(-1).body.member, "m_claude");
  assert.equal(calls.at(-1).body.instruction, "润色第二段");

  map.get("fp-handoff-note").value = "生成配套配图任务";
  await map.get("fp-handoff-task").click();
  assert.equal(calls.at(-1).body.action, "create_task");
  assert.match(statuses.at(-1), /已孵化图文任务/);

  await map.get("fp-handoff-copy").click();
  assert.equal(calls.at(-1).body.action, "build");
});
