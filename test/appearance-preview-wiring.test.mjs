import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const settings = fs.readFileSync(new URL("../web/console/appearance-settings.js", import.meta.url), "utf8");
const main = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
const preview = fs.readFileSync(new URL("../web/console/appearance-preview.js", import.meta.url), "utf8");

test("颜色、字号、圆角只在合法实际变化后报告，恢复默认始终报告", () => {
  assert.match(settings, /onUserChange\s*=\s*\(\)\s*=>\s*\{\}/);
  assert.match(settings, /function updateAppearanceField\(group,\s*key,\s*value\)/);
  assert.match(settings, /controller\.current\[group\]\[key\]\s*===\s*value/);
  assert.match(settings, /onUserChange\(controller\.current\)/);
  assert.match(settings, /updateAppearanceField\("colors",\s*key,\s*value\)/);
  assert.match(settings, /updateAppearanceField\("fontSizes",\s*key,\s*value\)/);
  assert.match(settings, /updateAppearanceField\("radii",\s*key,\s*value\)/);
  assert.match(settings, /controller\.reset\(\);[\s\S]{0,180}onStatus\("已恢复默认外观。"\);[\s\S]{0,80}onUserChange\(controller\.current\)/);
});

test("主动修改渲染并展开，控制器 onChange 只刷新已经打开的预览", () => {
  assert.match(main, /import\("\/web\/console\/appearance-preview\.js"\)/);
  assert.match(main, /let appearancePreview\s*=\s*null/);
  assert.match(main, /onUserChange:\s*\(current\)\s*=>\s*\{[^}]*appearancePreview\?\.render\(current\);[^}]*appearancePreview\?\.show\(\{ autoHideMs: 1000 \}\);/s);
  assert.match(main, /onChange:\s*\(current\)\s*=>\s*\{[^}]*appearanceSettings\?\.renderContrast\(\);[^}]*if \(appearancePreview\?\.isOpen\(\)\)\s*appearancePreview\.render\(current\);/s);
  assert.equal((main.match(/appearancePreview\?\.show\(/g) || []).length, 1);
});

test("关闭设置不恢复预览焦点，Escape 顺序为客户端、预览、设置", () => {
  assert.match(main, /function closeSettingsModal\(\)\s*\{[^}]*appearancePreview\?\.hide\(\{\s*restoreFocus:\s*false\s*\}\);[^}]*settingsReturnFocus\?\.focus\(\)/s);
  const member = main.indexOf('if (e.key === "Escape" && modal?.classList.contains("open"))');
  const previewEscape = main.indexOf('if (e.key === "Escape" && appearancePreview?.isOpen())');
  const settingsEscape = main.indexOf('if (e.key === "Escape" && settingsModal?.classList.contains("open"))');
  assert.ok(member >= 0 && previewEscape > member && settingsEscape > previewEscape);
  assert.match(main, /appearancePreview\?\.hide\(\);\s*return;/);
});

test("位置与开关不进入外观模型、布局 API 或存储", () => {
  assert.doesNotMatch(preview, /localStorage|sessionStorage|\/api\/ui\/layout|\bfetch\s*\(/);
  assert.doesNotMatch(settings, /previewPosition|previewOpen/);
});
