import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const settings = fs.readFileSync(new URL("../web/console/appearance-settings.js", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");

test("字号与圆角由共享元数据同时生成滑块、数字框和 px 单位", () => {
  assert.match(settings, /<input type="range" class="appearance-range" data-appearance-\$\{kind\}-range="\$\{field\.key\}" min="\$\{field\.min\}" max="\$\{field\.max\}" step="\$\{field\.step\}" aria-label="\$\{field\.label\}滑动条">/);
  assert.match(settings, /<input type="number" data-appearance-\$\{kind\}="\$\{field\.key\}" min="\$\{field\.min\}" max="\$\{field\.max\}" step="\$\{field\.step\}" aria-label="\$\{field\.label\}">/);
  assert.match(settings, /<span class="appearance-unit" aria-hidden="true">px<\/span>/);
  assert.ok(settings.includes('"appearance-numeric-row"'));
});

test("滑块和数字框双向同步，非法数字仍走既有回退", () => {
  for (const kind of ["font", "radius"]) {
    assert.ok(settings.includes(`[data-appearance-${kind}="\${key}"]`));
    assert.ok(settings.includes(`[data-appearance-${kind}-range="\${key}"]`));
    assert.ok(settings.includes(`[data-appearance-${kind}-range]`));
    assert.ok(settings.includes(`input.dataset.appearance${kind === "font" ? "Font" : "Radius"}Range`));
  }
  assert.match(settings, /updateAppearanceField\("fontSizes",\s*key,\s*value\)/);
  assert.match(settings, /updateAppearanceField\("radii",\s*key,\s*value\)/);
  assert.match(settings, /Number\.isFinite\(value\)/);
  assert.match(settings, /input\.value\s*!==\s*""/);
  assert.match(settings, /input\.value\s*=\s*controller\.current\.fontSizes\[key\]/);
  assert.match(settings, /input\.value\s*=\s*controller\.current\.radii\[key\]/);
});

test("refresh 同时刷新两类控件且不增加主动预览展开", () => {
  assert.match(settings, /current\.fontSizes\[input\.dataset\.appearanceFontRange\]/);
  assert.match(settings, /current\.radii\[input\.dataset\.appearanceRadiusRange\]/);
  const refreshBody = settings.match(/function refresh\(\)\s*\{([\s\S]*?)\n  \}/)?.[1] || "";
  assert.ok(refreshBody);
  assert.doesNotMatch(refreshBody, /onUserChange/);
});

test("原生滑块具备主题色、可收缩布局、焦点与单位样式", () => {
  assert.match(html, /\.appearance-inputs input\[type="range"\]\s*\{[^}]*min-width:\s*0;[^}]*accent-color:\s*var\(--accent\);/s);
  assert.match(html, /\.appearance-inputs input\[type="range"\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/s);
  assert.match(html, /\.appearance-unit\s*\{[^}]*color:\s*var\(--muted\);/s);
  assert.match(html, /@media\s*\(max-width:\s*560px\)[\s\S]*?\.appearance-inputs input\[type="range"\]/);
  assert.match(html, /@media\s*\(max-width:\s*560px\)[\s\S]*?\.appearance-numeric-row\s*\{[^}]*flex-direction:\s*column;/s);
  assert.match(html, /@media\s*\(max-width:\s*560px\)[\s\S]*?\.appearance-numeric-row \.appearance-inputs\s*\{[^}]*width:\s*100%;/s);
});
