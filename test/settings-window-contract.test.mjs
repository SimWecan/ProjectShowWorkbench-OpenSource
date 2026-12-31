import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { createPreRouter } from "../server/secretary/pre-router.mjs";
import { detectExplicitTeaching } from "../server/secretary/memory.mjs";
import { formatShortcutLabel, eventToShortcutCombo, quotaTip, QUOTA_LBL } from "../web/console/member-and-shortcuts.js";

const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
const memberShortcutsJs = fs.readFileSync(new URL("../web/console/member-and-shortcuts.js", import.meta.url), "utf8");

test("设置和客户端窗口采用固定计算尺寸与独立滚动区", () => {
  assert.match(html, /\.settings-modal\s*\{[^}]*width:\s*min\(760px,\s*94vw\);[^}]*height:\s*min\(720px,\s*88vh\);/s);
  assert.match(html, /\.member-modal\s*\{[^}]*width:\s*min\(640px,\s*94vw\);[^}]*height:\s*min\(560px,\s*88vh\);/s);
  assert.match(html, /\.settings-body\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/s);
  assert.match(html, /\.member-modal\s*>\s*\.grid2\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/s);
  assert.match(html, /@media\s*\(max-width:\s*560px\)/);
});

test("左侧导航包含六个页面（含智能助手与 Token 单价）且没有五主题弹层", () => {
  const tabs = [...html.matchAll(/data-settings-tab="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(tabs, ["appearance", "secretary", "ledger", "clients", "shortcuts", "permissions"]);
  assert.doesNotMatch(html, /theme-popover|data-theme-pick|btn-theme-swatch/);
  assert.match(html, /data-settings-tab="secretary"[^>]*>智能助手<\/button>/);
  assert.doesNotMatch(html, />秘书 Agent</);
  assert.match(html, /id="appearance-controls"/);
  assert.match(html, /id="appearance-contrast"[^>]*role="status"/);
  assert.match(html, /id="settings-pane-secretary"/);
  assert.match(html, /id="sec-local-section"/);
  assert.match(html, /id="sec-local-status-pill"/);
  assert.match(html, /id="btn-sec-local-refresh"/);
  assert.match(html, /id="btn-sec-local-wake"/);
  assert.match(html, /id="btn-sec-save-local"/);
  assert.match(html, /id="settings-pane-ledger"/);
  assert.match(js, /\/api\/secretary\/local\/status/);
  assert.match(js, /\/api\/secretary\/local\/wake/);
});

test("@智能助手 别名与显式记忆教导保持 0ms 识别且兼容 @秘书", () => {
  const preRouter = createPreRouter();
  const res = preRouter.evaluate("@智能助手 帮我梳理下一步任务", {
    secretaryEnabled: true,
    secretaryReady: true,
  });
  assert.equal(res.route, "secretary_l1");
  assert.equal(res.explicitDelegate, true);
  assert.equal(res.cleanPrompt, "帮我梳理下一步任务");

  const teach = detectExplicitTeaching("@智能助手 记住本工程测试入口在 test/", { projectId: "prj_1" });
  assert.ok(teach);
  assert.equal(teach.scope, "project");
  assert.match(teach.content, /test\//);
});

test("客户端弹窗高于设置且 Escape 分支先于设置", () => {
  assert.match(html, /#member-modal\s*\{\s*z-index:\s*70;/);
  const memberEscape = js.indexOf('if (e.key === "Escape" && modal?.classList.contains("open"))');
  const settingsEscape = js.indexOf('if (e.key === "Escape" && settingsModal?.classList.contains("open"))');
  assert.ok(memberEscape >= 0 && settingsEscape > memberEscape);
  assert.match(js, /import\("\/web\/console\/member-and-shortcuts\.js"\)/);
  assert.match(js, /createMemberAndShortcuts\(/);
  assert.match(js, /function closeMemberModal\(\)/);
  assert.match(memberShortcutsJs, /function closeMemberModal\(\)/);
  assert.match(memberShortcutsJs, /memberReturnFocus\?\.focus\(\)/);
  assert.match(memberShortcutsJs, /document\.getElementById\("f-name"\)\?\.focus\(\)/);
});

test("member-and-shortcuts 纯函数：快捷键格式化、组合键解析与额度提示", () => {
  assert.equal(formatShortcutLabel("Mod+Shift+I", true), "⌘⇧I");
  assert.equal(formatShortcutLabel("Mod+Alt+Comma", false), "Ctrl+Alt+,");
  assert.equal(formatShortcutLabel(""), "未设置");
  assert.equal(eventToShortcutCombo({ metaKey: true, shiftKey: true, code: "KeyI", key: "I" }), "Mod+Shift+I");
  assert.equal(eventToShortcutCombo({ ctrlKey: true, code: "Comma", key: "," }), "Mod+Comma");
  assert.equal(eventToShortcutCombo({ metaKey: true, key: "Meta" }), null);
  assert.equal(eventToShortcutCombo({ key: "a" }), null);
  assert.equal(QUOTA_LBL.tight, "紧张");
  assert.match(quotaTip({}), /点击录入实时额度/);
  assert.match(quotaTip({ quotaFeedback: { status: "tight", label: "紧张" } }), /实时额度：紧张/);
});

test("T99 设置窗口整合新手引导重开/分步重温/重置入口，并保留既有双模式引导按钮", () => {
  const onboardingJs = fs.readFileSync(new URL("../web/console/onboarding-tour.js", import.meta.url), "utf8");
  const onboardingCss = fs.readFileSync(new URL("../web/console/onboarding-tour.css", import.meta.url), "utf8");

  // 保留既有 T28 双模式引导入口
  assert.match(html, /id="btn-reopen-profile-guide"/);

  // 新增设置页新手引导卡片与 4 步分步重温入口
  assert.match(html, /id="settings-onboarding-section"/);
  assert.match(html, /id="settings-onboarding-status"/);
  assert.match(html, /id="btn-onboarding-reopen-all"[^>]*>重新开启新手引导（完整 4 步）<\/button>/);
  assert.match(html, /id="btn-onboarding-reset"[^>]*>重置引导进度<\/button>/);
  for (const stepId of ["import_project", "configure_channels", "seed_tree_import", "dispatch_agent"]) {
    assert.ok(html.includes(`data-onboard-revisit="${stepId}"`), `设置页缺少分步重温按钮 ${stepId}`);
  }

  // main.js 与 onboarding-tour.js 接线
  assert.match(js, /onboardingTour\?\.bindSettings\(closeSettingsModal\)/);
  assert.match(js, /onboardingTour\?\.refreshStatus\(\)/);
  assert.match(onboardingJs, /function bindSettings\(/);
  assert.match(onboardingJs, /async function resetProgress\(/);
  assert.match(onboardingJs, /function syncSettingsUi\(/);
  assert.ok(onboardingCss.includes(".ps-onboard-settings-badge"));
  assert.ok(onboardingCss.includes(".ps-onboard-revisit-grid"));
});
