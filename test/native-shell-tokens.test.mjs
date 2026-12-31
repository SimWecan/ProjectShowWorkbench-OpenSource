import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  detectNativePlatform,
  applyNativePlatform,
  formatPlatformShortcut,
} from "../web/console/ui-polish.js";
import { secretIssues } from "../scripts/ci-check.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("T106 design-tokens.css 统一语义 Token、独立浅/深层级与 macOS/Win11 双平台变量", () => {
  const tokens = read("web/console/design-tokens.css");
  const html = read("web/console.html");

  assert.deepEqual(secretIssues("web/console/design-tokens.css", tokens), []);
  assert.ok(html.includes('/web/console/design-tokens.css'), "console.html 必须引入 design-tokens.css");
  // design-tokens.css 须在 console.html 内联 <style> 之后、ui-polish.css 之前加载
  assert.ok(
    html.indexOf("</style>") < html.indexOf('/web/console/design-tokens.css') &&
    html.indexOf('/web/console/design-tokens.css') < html.indexOf('/web/console/ui-polish.css')
  );

  // L1 规范语义与未定义变量桥接
  for (const token of [
    "--ps-font-sans:",
    "--ps-font-mono:",
    "--font-mono:",
    "--sidebar: var(--bg-sidebar);",
    "--running: var(--status-running);",
    "--success: var(--status-success);",
    "--waiting: var(--status-waiting);",
    "--error: var(--status-error);",
    "--z-modal:",
  ]) {
    assert.ok(tokens.includes(token), `design-tokens.css 缺少规范 Token ${token}`);
  }

  // L2 独立浅/深色层级（不简单反相）
  assert.match(tokens, /:root\[data-color-scheme="dark"\]/);
  assert.match(tokens, /:root\[data-color-scheme="light"\]/);

  // L3-A macOS 原生规范（毛玻璃 blur + saturate、0.5px 微阴影、13px 紧凑与 kbd）
  assert.match(tokens, /:root\[data-platform="macos"\]/);
  assert.match(tokens, /:root\[data-platform="macos"\]\[data-color-scheme="light"\]/);
  assert.match(tokens, /:root\[data-platform="macos"\]\[data-color-scheme="dark"\]/);
  assert.match(tokens, /blur\(20px\)\s+saturate\(180%\)/);
  assert.match(tokens, /0\.5px/);
  assert.match(tokens, /"SF Pro Text"/);
  assert.match(tokens, /\.ps-kbd\s*\{/);

  // L3-B Win11 Fluent 2 原生规范（4px/8px 圆角、1px 描边、Segoe UI Variable 与 WinUI 3 官方动效）
  assert.match(tokens, /:root\[data-platform="win11"\]/);
  assert.match(tokens, /:root\[data-platform="win11"\]\[data-color-scheme="light"\]/);
  assert.match(tokens, /:root\[data-platform="win11"\]\[data-color-scheme="dark"\]/);
  assert.match(tokens, /"Segoe UI Variable Text"/);
  assert.match(tokens, /--ps-radius-ctrl-platform:\s*4px;/);
  assert.match(tokens, /--ps-radius-surf-platform:\s*8px;/);
  assert.match(tokens, /--ps-dur-fast:\s*83ms;/);
  assert.match(tokens, /--ps-dur-normal:\s*167ms;/);
  assert.match(tokens, /--ps-dur-panel:\s*250ms;/);
  assert.match(tokens, /cubic-bezier\(0,\s*0,\s*0,\s*1\)/);
});

test("T106 Native Feel WebView 卫生：清理平滑滚动、误选文本、粗滚动条与非链接 cursor: pointer", () => {
  const tokens = read("web/console/design-tokens.css");
  const polishCss = read("web/console/ui-polish.css");
  const html = read("web/console.html");

  // 禁止 Chrome 误选，允许内容/代码/输入选区
  assert.match(tokens, /user-select:\s*none;/);
  assert.match(tokens, /user-select:\s*text;/);
  assert.match(tokens, /cursor:\s*default;/);
  assert.match(tokens, /a\[href\]\s*\{\s*cursor:\s*pointer;\s*\}/);
  assert.match(tokens, /scrollbar-gutter:\s*stable;/);

  // ui-polish.css 不再包含程序化 smooth scroll、非链接 cursor: pointer 或全局通配符动画抹杀
  assert.doesNotMatch(polishCss, /scroll-behavior:\s*smooth/);
  assert.doesNotMatch(polishCss, /cursor:\s*pointer/);
  assert.doesNotMatch(polishCss, /\*,\s*\*::before,\s*\*::after\s*\{[^}]*transition:\s*none\s*!important/);

  // 保留 kbd 标识、语义 <nav> 地标、既有双模式切换且不引入旧五主题白名单
  assert.match(html, /class="ps-kbd"/);
  assert.match(html, /<nav class="seg-bar"[^>]*aria-label="工程导航">/);
  assert.match(html, /data-dev-label="开发者"\s+data-creator-label="创作者"/);
  assert.match(html, /id="btn-reopen-profile-guide"/);
  assert.doesNotMatch(html, /theme-popover|data-theme-pick|btn-theme-swatch/);
});

test("T106 ui-polish.js 平台检测与快捷键格式化纯函数", () => {
  assert.equal(detectNativePlatform({ hostPlatform: "macos", platform: "Win32" }), "macos");
  assert.equal(detectNativePlatform({ hostPlatform: "win11", platform: "MacIntel" }), "win11");
  assert.equal(detectNativePlatform({ search: "?platform=win11", platform: "MacIntel" }), "win11");
  assert.equal(detectNativePlatform({ search: "?platform=macos", platform: "Win32" }), "macos");
  assert.equal(detectNativePlatform({ userAgentDataPlatform: "Windows" }), "win11");
  assert.equal(detectNativePlatform({ platform: "MacIntel" }), "macos");
  assert.equal(detectNativePlatform({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }), "win11");

  const fakeRoot = { dataset: {} };
  assert.equal(applyNativePlatform(fakeRoot, { search: "?platform=win11" }), "win11");
  assert.equal(fakeRoot.dataset.platform, "win11");
  assert.equal(applyNativePlatform(fakeRoot, { platform: "MacIntel" }), "macos");
  assert.equal(fakeRoot.dataset.platform, "macos");

  assert.equal(formatPlatformShortcut("Mod+K", "macos"), "⌘K");
  assert.equal(formatPlatformShortcut("Mod+K", "win11"), "Ctrl+K");
  assert.equal(formatPlatformShortcut("Mod+,", "macos"), "⌘,");
  assert.equal(formatPlatformShortcut("Mod+,", "win11"), "Ctrl+,");
});

test("T106 macOS 与 Win11 桌面宿主壳原生对齐契约", () => {
  const mac = read("hosts/mac/ProjectShowHost.swift");
  const win = read("hosts/win/ProjectShowHost.ps1");

  // macOS 宿主：注入 data-platform=macos、NSVisualEffectView 毛玻璃、防白闪背景、窗口几何持久化与 ⌘,/⌘W/⌘M 菜单
  assert.match(mac, /dataset\.platform='macos'/);
  assert.match(mac, /NSVisualEffectView/);
  assert.match(mac, /blendingMode\s*=\s*\.behindWindow/);
  assert.match(mac, /setFrameAutosaveName\("ProjectShowConsoleWindow"\)/);
  assert.match(mac, /wv\.setValue\(false,\s*forKey:\s*"drawsBackground"\)/);
  assert.match(mac, /keyEquivalent:\s*","/) ;
  assert.match(mac, /keyEquivalent:\s*"w"/);
  assert.match(mac, /keyEquivalent:\s*"m"/);

  // Win11 宿主：DWM 暗色/8px 圆角、AppsUseLightTheme 浅深适配、Segoe UI Variable、单实例 Mutex 与 ?platform=win11
  assert.match(win, /DwmSetWindowAttribute/);
  assert.match(win, /DWMWA_USE_IMMERSIVE_DARK_MODE/);
  assert.match(win, /DWMWA_WINDOW_CORNER_PREFERENCE/);
  assert.match(win, /AppsUseLightTheme/);
  assert.match(win, /Segoe UI Variable/);
  assert.match(win, /ProjectShowWinHostSingleInstance/);
  assert.match(win, /\$BaseUrl\/console\?platform=win11/);
});
