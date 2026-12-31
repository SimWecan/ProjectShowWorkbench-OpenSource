import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import {
  formatPinBadge,
  applyZoomPan,
  rotateDimensions,
  computeCropBox,
  buildNormalizedExportMetadata,
  renderVectorShapes,
  renderBinaryMask,
  createImageAnnotator,
} from "../web/console/image-annotator.js";

// 合法的 1x1 PNG 二进制（测试用最小真实 PNG）
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, "base64");
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_B64}`;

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

function createMockCtx() {
  const ops = [];
  const rec = (name) => (...args) => ops.push([name, ...args]);
  return {
    ops,
    save: rec("save"), restore: rec("restore"), clearRect: rec("clearRect"),
    strokeRect: rec("strokeRect"), fillRect: rec("fillRect"), beginPath: rec("beginPath"),
    closePath: rec("closePath"), moveTo: rec("moveTo"), lineTo: rec("lineTo"),
    ellipse: rec("ellipse"), arc: rec("arc"), stroke: rec("stroke"), fill: rec("fill"),
    fillText: rec("fillText"), translate: rec("translate"), rotate: rec("rotate"),
    drawImage: rec("drawImage"), setLineDash: rec("setLineDash"),
  };
}

test("T31 纯函数：缩放平移、裁剪旋转、序号图钉①②③、归一化坐标与二值 Mask 绘制", () => {
  assert.equal(formatPinBadge(1), "①");
  assert.equal(formatPinBadge(3), "③");
  assert.equal(formatPinBadge(20), "⑳");
  assert.equal(formatPinBadge(25), "(25)");

  assert.deepEqual(applyZoomPan({ scale: 1, panX: 0, panY: 0 }, { deltaScale: 0.5, dx: 20, dy: -15 }), {
    scale: 1.5, panX: 20, panY: -15,
  });
  assert.equal(applyZoomPan({ scale: 0.3, panX: 0, panY: 0 }, { deltaScale: -1 }).scale, 0.25);
  assert.equal(applyZoomPan({ scale: 5.8, panX: 0, panY: 0 }, { deltaScale: 1 }).scale, 6);

  assert.deepEqual(rotateDimensions(800, 600, 90), { width: 600, height: 800, rotation: 90 });
  assert.deepEqual(rotateDimensions(800, 600, 180), { width: 800, height: 600, rotation: 180 });
  assert.deepEqual(computeCropBox({ x: 400, y: 300, w: -200, h: -150 }, 800, 600), {
    x: 0.25, y: 0.25, w: 0.25, h: 0.25,
  });

  const meta = buildNormalizedExportMetadata({
    sourceRelPath: "assets/hero.png",
    width: 1000,
    height: 500,
    transform: { rotation: 90, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } },
    shapes: [
      { id: "r1", type: "rect", x: 100, y: 50, w: 200, h: 100, color: "#ef4444", strokeWidth: 4 },
      { id: "e1", type: "ellipse", x: 300, y: 100, w: 100, h: 100, color: "#3b82f6", strokeWidth: 3 },
      { id: "a1", type: "arrow", x1: 0, y1: 0, x2: 500, y2: 250, color: "#22c55e", strokeWidth: 4 },
      { id: "b1", type: "brush", points: [[100, 100], [200, 200]], color: "#eab308", strokeWidth: 5 },
      { id: "p1", type: "pin", number: 1, x: 500, y: 250, comment: "提亮左上角光线", color: "#ef4444" },
    ],
    maskStrokes: [{ radius: 20, points: [[100, 100], [300, 200]] }],
  });
  assert.equal(meta.shapes[0].x, 0.1);
  assert.equal(meta.shapes[0].w, 0.2);
  assert.equal(meta.pins.length, 1);
  assert.equal(meta.pins[0].badge, "①");
  assert.equal(meta.pins[0].x, 0.5);
  assert.equal(meta.pins[0].y, 0.5);
  assert.equal(meta.pins[0].comment, "提亮左上角光线");
  assert.equal(meta.maskStrokes[0].radius, 0.02);

  // 验证矢量图形与二值 Mask 绘制指令
  const vecCtx = createMockCtx();
  renderVectorShapes(vecCtx, [
    { type: "rect", x: 10, y: 10, w: 50, h: 40 },
    { type: "ellipse", x: 10, y: 10, w: 50, h: 40 },
    { type: "arrow", x1: 0, y1: 0, x2: 30, y2: 30 },
    { type: "brush", points: [[0, 0], [10, 10]] },
    { type: "pin", number: 2, x: 20, y: 20 },
  ]);
  assert.ok(vecCtx.ops.some((o) => o[0] === "strokeRect"));
  assert.ok(vecCtx.ops.some((o) => o[0] === "ellipse"));
  assert.ok(vecCtx.ops.some((o) => o[0] === "fillText" && o[1] === "2"));

  const maskCtx = createMockCtx();
  renderBinaryMask(maskCtx, [{ radius: 12, points: [[10, 10], [40, 40]] }], 200, 100);
  assert.ok(maskCtx.ops.some((o) => o[0] === "fillRect" && o[3] === 200 && o[4] === 100));
  assert.ok(maskCtx.ops.some((o) => o[0] === "stroke"));
});

test("T31 Canvas 批注控制器交互与 DOM 契约", async (t) => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  for (const id of [
    "fp-toggle-img-annot", "ia-pane", "ia-canvas", "ia-tool-pan", "ia-tool-rect",
    "ia-tool-ellipse", "ia-tool-arrow", "ia-tool-brush", "ia-tool-pin", "ia-tool-crop",
    "ia-tool-mask", "ia-rotate", "ia-crop-apply", "ia-export", "ia-pin-list",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `console.html 缺少元素 #${id}`);
  }

  function makeEl(tag = "div") {
    const classes = new Set();
    const listeners = new Map();
    const ctx = createMockCtx();
    return {
      tagName: tag.toUpperCase(),
      children: [],
      style: {},
      dataset: {},
      value: "#ef4444",
      _tc: "",
      get textContent() { return this._tc; },
      set textContent(v) { this._tc = String(v ?? ""); if (this._tc === "") this.children = []; },
      width: 400,
      height: 200,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, f) => (f ? classes.add(c) : classes.delete(c)),
      },
      append(...ns) { this.children.push(...ns); },
      appendChild(n) { this.children.push(n); return n; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatch(type, ev = {}) { return listeners.get(type)?.({ target: this, preventDefault() {}, ...ev }); },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }),
      getContext: () => ctx,
      toDataURL: () => TINY_PNG_DATA_URL,
    };
  }
  const map = new Map([...html.matchAll(/\sid="([\w-]+)"/g)].map((m) => [m[1], makeEl()]));
  map.get("ia-size").value = "6";
  globalThis.document = { getElementById: (id) => map.get(id) || null, createElement: (t) => makeEl(t) };
  globalThis.Image = class {
    constructor() { this.naturalWidth = 400; this.naturalHeight = 200; }
    set src(v) { this._src = v; this.onload?.(); }
  };
  t.after(() => { delete globalThis.document; delete globalThis.Image; });

  const posted = [];
  const annotator = createImageAnnotator({
    getProjectId: () => "prj_img",
    setStatus() {},
    async api(method, url, body) {
      posted.push({ method, url, body });
      return {
        ok: true,
        artifacts: {
          annotatedPath: "art/hero.annotated.png",
          maskPath: "art/hero.mask.png",
          metadataPath: "art/hero.annotations.json",
        },
      };
    },
  });

  annotator.open("art/hero.png", "/api/projects/prj_img/file/raw?path=art/hero.png");
  // 添加序号图钉 ① 并填写意见
  annotator.setTool("pin");
  map.get("ia-viewport").dispatch("pointerdown", { clientX: 200, clientY: 100 });
  const pinInput = map.get("ia-pin-list").children[0].children[1];
  pinInput.value = "去除背景路人";
  pinInput.dispatch("input");

  // 涂抹局部重绘二值 Mask
  annotator.setTool("mask");
  map.get("ia-viewport").dispatch("pointerdown", { clientX: 40, clientY: 40 });
  map.get("ia-viewport").dispatch("pointermove", { clientX: 80, clientY: 80 });
  map.get("ia-viewport").dispatch("pointerup");

  // 旋转 90° 后导出
  map.get("ia-rotate").dispatch("click");
  await annotator.exportArtifacts();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].method, "POST");
  assert.equal(posted[0].body.sourcePath, "art/hero.png");
  assert.equal(posted[0].body.transform.rotation, 90);
  assert.equal(posted[0].body.pins[0].badge, "①");
  assert.equal(posted[0].body.pins[0].comment, "去除背景路人");
  assert.equal(posted[0].body.annotatedDataUrl, TINY_PNG_DATA_URL);
  assert.equal(posted[0].body.maskDataUrl, TINY_PNG_DATA_URL);
});

test("T31 HTTP E2E：后端保存标注合成图、二值 Mask 与归一化坐标 JSON，原图留底且防越界", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t31-data-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t31-proj-"));
  fs.mkdirSync(path.join(projDir, "assets"), { recursive: true });
  const srcFile = path.join(projDir, "assets", "poster.png");
  fs.writeFileSync(srcFile, TINY_PNG_BUF);
  fs.writeFileSync(path.join(projDir, "assets", "readme.txt"), "not an image");
  const origHash = crypto.createHash("sha256").update(fs.readFileSync(srcFile)).digest("hex");

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    const reg = await request(base, info.token, "POST", "/api/projects", {
      name: "PosterStudio",
      rootPath: projDir,
    });
    const pid = reg.data.project.id;

    // 1. 合法保存合成图 + 二值 Mask + 归一化坐标 JSON
    const saved = await request(base, info.token, "POST", `/api/projects/${pid}/image/artifacts`, {
      sourcePath: "assets/poster.png",
      width: 1000,
      height: 800,
      transform: { rotation: 90, crop: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } },
      shapes: [
        { type: "rect", x: 0.2, y: 0.2, w: 0.3, h: 0.3, color: "#ef4444", strokeWidth: 4 },
        { type: "pin", number: 1, x: 0.5, y: 0.5, comment: "主角衣服换深蓝色", color: "#ef4444" },
      ],
      maskStrokes: [{ radius: 0.03, points: [[0.4, 0.4], [0.6, 0.6]] }],
      annotatedDataUrl: TINY_PNG_DATA_URL,
      maskDataUrl: TINY_PNG_DATA_URL,
    });
    assert.equal(saved.status, 201);
    assert.equal(saved.data.originalPreserved, true);
    const { annotatedPath, maskPath, metadataPath } = saved.data.artifacts;
    assert.ok(annotatedPath && annotatedPath !== "assets/poster.png");
    assert.ok(maskPath && maskPath.endsWith(".mask.png"));
    assert.ok(metadataPath && metadataPath.endsWith(".annotations.json"));

    // 原图严格留底不被修改
    const afterHash = crypto.createHash("sha256").update(fs.readFileSync(srcFile)).digest("hex");
    assert.equal(afterHash, origHash);

    // 校验落盘文件内容
    assert.deepEqual(fs.readFileSync(path.join(projDir, annotatedPath)), TINY_PNG_BUF);
    assert.deepEqual(fs.readFileSync(path.join(projDir, maskPath)), TINY_PNG_BUF);
    const savedMeta = JSON.parse(fs.readFileSync(path.join(projDir, metadataPath), "utf8"));
    assert.equal(savedMeta.coordinateSpace, "normalized_0_1");
    assert.equal(savedMeta.sourceSha256, origHash);
    assert.equal(savedMeta.pins[0].badge, "①");
    assert.equal(savedMeta.pins[0].comment, "主角衣服换深蓝色");
    assert.equal(savedMeta.mask.hasMask, true);

    // 2. 查询历史导出列表
    const listed = await request(base, info.token, "GET", `/api/projects/${pid}/image/artifacts?path=assets/poster.png`);
    assert.equal(listed.status, 200);
    assert.equal(listed.data.exports.length, 1);
    assert.equal(listed.data.exports[0].artifacts.metadataPath, metadataPath);

    // 3. 安全拦截：非图片源 415、伪造二进制头 400、越界导出目录 403、受保护 .git 403
    assert.equal(
      (await request(base, info.token, "POST", `/api/projects/${pid}/image/artifacts`, {
        sourcePath: "assets/readme.txt", annotatedDataUrl: TINY_PNG_DATA_URL,
      })).status,
      415
    );
    assert.equal(
      (await request(base, info.token, "POST", `/api/projects/${pid}/image/artifacts`, {
        sourcePath: "assets/poster.png",
        annotatedDataUrl: `data:image/png;base64,${Buffer.from("not-a-real-png").toString("base64")}`,
      })).status,
      400
    );
    assert.equal(
      (await request(base, info.token, "POST", `/api/projects/${pid}/image/artifacts`, {
        sourcePath: "assets/poster.png", outputDir: "../../escape", annotatedDataUrl: TINY_PNG_DATA_URL,
      })).status,
      403
    );
    assert.equal(
      (await request(base, info.token, "POST", `/api/projects/${pid}/image/artifacts`, {
        sourcePath: "assets/poster.png", outputDir: ".git", annotatedDataUrl: TINY_PNG_DATA_URL,
      })).status,
      403
    );
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});
