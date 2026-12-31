import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { clampPreviewPosition } from "../web/console/appearance-preview.js";

const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
const source = fs.readFileSync(new URL("../web/console/appearance-preview.js", import.meta.url), "utf8");

test("拖动和 resize 共用四边 12px 收敛，宽屏右侧与窄屏尺寸均可计算", () => {
  assert.deepEqual(clampPreviewPosition({
    x: 2000, y: -50, width: 320, height: 460,
    viewportWidth: 1600, viewportHeight: 1000,
  }), { x: 1268, y: 12 });
  assert.deepEqual(clampPreviewPosition({
    x: -100, y: 900, width: 320, height: 460,
    viewportWidth: 1600, viewportHeight: 1000,
  }), { x: 12, y: 528 });
  assert.deepEqual(clampPreviewPosition({
    x: 999, y: 999, width: 320, height: 460,
    viewportWidth: 360, viewportHeight: 640,
  }), { x: 28, y: 168 });
});

test("浮窗为非模态可访问对话框，样例完整且没有重复 ID", () => {
  assert.match(html, /id="appearance-preview"[^>]*role="dialog"[^>]*aria-modal="false"[^>]*aria-labelledby="appearance-preview-title"[^>]*hidden/);
  assert.match(html, /id="appearance-preview-root"/);
  assert.match(html, /data-preview-close[^>]*aria-label="关闭外观预览"/);
  for (const sample of ["sidebar", "task", "chat", "code", "controls", "floatbar"]) {
    assert.match(html, new RegExp(`data-ap-sample="${sample}"`));
  }
  for (const status of ["成功", "运行", "等待", "错误"]) assert.ok(html.includes(status));
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test("尺寸、层级、独立滚动、窄屏与减少动态效果符合规格", () => {
  assert.match(html, /\.appearance-preview\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*65;[^}]*width:\s*min\(320px,\s*calc\(100vw - 24px\)\);[^}]*max-height:\s*min\(460px,\s*calc\(100vh - 24px\)\);/s);
  assert.match(html, /\.appearance-preview\[hidden\]\s*\{\s*display:\s*none;/);
  assert.match(html, /\.ap-body\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/s);
  assert.match(html, /@media\s*\(max-width:\s*560px\)\s*\{[\s\S]*?\.appearance-preview\s*\{[^}]*max-height:\s*42vh;/);
  assert.match(html, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(html, /#member-modal\s*\{\s*z-index:\s*70;/);
});

test("样例使用语义变量，锐角可生效而状态点保持圆形", () => {
  for (const variable of ["--chat-bg", "--chat-text", "--task-bg", "--task-text", "--code-bg", "--code-text", "--floatbar-bg", "--floatbar-text", "--font-tasks", "--font-chat", "--font-code", "--font-floatbar", "--radius-control", "--radius-surface"]) {
    assert.ok(html.includes(`var(${variable}`), variable);
  }
  assert.match(html, /\.ap-status-dot\s*\{[^}]*border-radius:\s*50%;/s);
  assert.match(html, /data-appearance-preview-input[^>]*readonly[^>]*tabindex="-1"/);
});

test("预览模块复用共享模型且无独立网络、存储或真实命令副作用", () => {
  assert.match(source, /applyAppearance\(root,\s*sanitizeAppearance\(appearance\)\)/);
  assert.match(source, /setPointerCapture\(event\.pointerId\)/);
  assert.match(source, /releasePointerCapture/);
  assert.match(source, /addEventListener\("resize"/);
  assert.doesNotMatch(source, /\bfetch\s*\(|localStorage|sessionStorage|XMLHttpRequest|sendBeacon|\/api\/command|\/api\/ui\/layout/);
  assert.doesNotMatch(html, /data-ap-sample="code"[^>]*onclick/);
});
