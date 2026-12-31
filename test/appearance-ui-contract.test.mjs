import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("设置控件由共享字段生成且提供实时状态区", () => {
  const source = fs.readFileSync(new URL("../web/console/appearance-settings.js", import.meta.url), "utf8");
  assert.match(source, /COLOR_GROUPS/);
  assert.match(source, /type="color"/);
  assert.match(source, /data-appearance-color/);
  assert.match(source, /data-appearance-hex/);
  assert.match(source, /controller\.update\(\{ colors:/);
  assert.match(source, /controller\.update\(\{ fontSizes:/);
  assert.match(source, /controller\.update\(\{ radii:/);
  assert.match(source, /btn-reset-appearance/);
});

test("控制台与悬浮条不再包含五主题白名单和旧存储键写入", () => {
  for (const file of ["../web/console.html", "../web/console/main.js", "../web/floatbar.html", "../web/floatbar/main.js", "../web/themes.css"]) {
    const source = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /TERRAFIN_THEMES|FLOAT_THEMES|data-theme-pick|ps-terrafin-theme/);
  }
});

test("底部区域由侧栏与页面颜色派生，不保留写死深色", () => {
  const consoleHtml = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  assert.match(consoleHtml, /\.sidebar-foot\s*\{[^}]*background:\s*color-mix\(in srgb,\s*var\(--bg-sidebar\),\s*var\(--bg\)\s*45%\)/s);
  assert.doesNotMatch(consoleHtml, /\.sidebar-foot\s*\{[^}]*rgba\(8,\s*13,\s*20,\s*\.45\)/s);
});

test("语义字号、分区颜色和两级圆角接入真实选择器", () => {
  const consoleHtml = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const floatHtml = fs.readFileSync(new URL("../web/floatbar.html", import.meta.url), "utf8");
  assert.match(consoleHtml, /\.task-title\s*\{[^}]*font-size:\s*var\(--font-tasks\)/s);
  assert.match(consoleHtml, /\.chat-bubble\s*\{[^}]*font-size:\s*var\(--font-chat\)/s);
  assert.match(consoleHtml, /\.code-table\s*\{[^}]*font-size:\s*var\(--font-code\)/s);
  assert.match(consoleHtml, /\.btn\s*\{[^}]*border-radius:\s*var\(--radius-control\)/s);
  assert.match(floatHtml, /font:\s*var\(--font-floatbar\)/);
  assert.match(floatHtml, /color:\s*var\(--floatbar-text\)/);
  assert.match(floatHtml, /border-radius:\s*var\(--radius-surface\)/);
});
