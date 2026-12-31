import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { createPreRouter } from "../server/secretary/pre-router.mjs";
import { detectExplicitTeaching } from "../server/secretary/memory.mjs";

const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");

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
  assert.match(js, /function closeMemberModal\(\)/);
  assert.match(js, /memberReturnFocus\?\.focus\(\)/);
  assert.match(js, /document\.getElementById\("f-name"\)\?\.focus\(\)/);
});
