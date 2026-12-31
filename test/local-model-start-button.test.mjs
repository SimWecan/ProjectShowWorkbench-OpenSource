/**
 * test/local-model-start-button.test.mjs — 顶栏「启动内嵌模型」按钮的界面契约与状态接线
 *
 * 关注：按钮固定放在智能助手状态栏；离线/休眠时出现，启动中禁用并反馈，就绪后隐藏；
 * 点击复用本机模型的真实唤醒/启动接口（POST /api/secretary/local/wake）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");

test("顶栏提供默认隐藏的「启动内嵌模型」按钮，紧邻智能助手状态", () => {
  assert.match(
    html,
    /<button[^>]*class="btn btn-xs btn-primary hidden"[^>]*id="btn-sec-local-start"[^>]*>启动内嵌模型<\/button>/
  );
  const statusAt = html.indexOf('id="sec-bar-text"');
  const buttonAt = html.indexOf('id="btn-sec-local-start"');
  const monitorToggleAt = html.indexOf('id="slm-toggle"');
  assert.ok(statusAt >= 0 && buttonAt > statusAt && monitorToggleAt > buttonAt, "按钮应位于智能助手状态与性能开关之间");
});

test("启动按钮按本机模式/安装/运行状态显隐，并接线真实的启动唤醒接口", () => {
  assert.match(js, /function renderLocalStartControl\(\)/);
  assert.match(js, /cfg\.providerKind === "local" && !cfg\.externalApiEnabled/);
  assert.match(js, /status\.status === "ready" \|\| status\.status === "standby"/);
  assert.match(js, /btn\.classList\.toggle\("hidden", !\(actionable \|\| \(busy && localMode && installed\)\)\)/);
  assert.match(js, /btn\.textContent = busy \? "启动中…" : "启动内嵌模型"/);
  assert.match(js, /btn\.setAttribute\("aria-busy", busy \? "true" : "false"\)/);
  assert.match(js, /function renderSecretaryBar\(\) \{[\s\S]{0,180}renderLocalStartControl\(\);/);
  assert.match(js, /document\.getElementById\("btn-sec-local-start"\)\?\.addEventListener\("click", \(\) => \{[\s\S]{0,80}wakeLocalSlm\(\{ silent: false \}\);/);
  assert.match(js, /api\("POST", "\/api\/secretary\/local\/wake", \{\}\)/);
  assert.match(js, /state\.localWakeBusy = true;/);
  assert.match(js, /state\.localWakeBusy = false;/);
});
