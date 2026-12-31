// Optional browser regression with playwright-core and CHROME_PATH.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-stats-"));
const app = createSecretaryApp({ dataDir: path.join(tmp, "data"), port: 0, dryRunLaunch: true });
let browser;
try {
  for (const id of ["a", "b"]) {
    const rootPath = path.join(tmp, id);
    fs.mkdirSync(path.join(rootPath, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", rootPath]);
    fs.writeFileSync(path.join(rootPath, "src/file.js"), id === "a" ? "alpha\n" : "beta\nbeta\n");
    app.orchestrator.registerProject({ id, rootPath, name: "Twin" });
  }
  app.orchestrator.updateUiLayout({ workspaceProfileOnboarded: true, onboardingTour: { status: "skipped" } });
  const { port } = await app.start();
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const context = await browser.newContext({ viewport: { width: 1440, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [], independent = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => {
    if (/\/projects\/[^/]+\/(changes|code-stats)$/.test(r.url())) independent.push(r.url());
  });
  await page.goto("http://127.0.0.1:" + port + "/console");
  const select = id => page.selectOption("#project-select", id);
  const check = n => page.locator('[data-action="open-code-stats"]').filter({ hasText: "代码统计 " + n }).waitFor();
  await select("a");
  await check(1);
  await page.click('[data-action="open-code-stats"]');
  const total = page.locator(".code-stats-kpi-value").first();
  assert.equal(await total.textContent(), "1");
  const source = path.join(tmp, "a/src/file.js");
  fs.appendFileSync(source, "alpha\nalpha\n");
  await total.filter({ hasText: "3" }).waitFor();
  await page.keyboard.press("Escape");
  await page.click('[data-action="open-workspace-changes"]');
  await page.locator(".changes-diff").filter({ hasText: "alpha" }).waitFor();
  fs.writeFileSync(source, "updated\n");
  await page.locator(".changes-diff").filter({ hasText: "updated" }).waitFor();
  await page.keyboard.press("Escape");
  await select("b");
  await check(2);
  await page.click('[data-action="open-workspace-changes"]');
  await page.locator(".changes-diff").filter({ hasText: "beta" }).waitFor();
  assert.doesNotMatch(await page.locator(".changes-diff").innerText(), /alpha|updated/);
  await page.keyboard.press("Escape");
  await select("a");
  await check(1);
  // Two tabs share localStorage but own independent selections and SSE streams.
  const other = await context.newPage();
  other.setDefaultTimeout(10000);
  other.on("pageerror", e => errors.push(e.message));
  await other.goto(page.url());
  await other.selectOption("#project-select", "b");
  const checkB = n => other.locator('[data-action="open-code-stats"]').filter({ hasText: "代码统计 " + n }).waitFor();
  await checkB(2);
  await page.evaluate(() => {
    const select = document.getElementById("project-select");
    for (const id of ["b", "a", "b", "a"]) {
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  await check(1);
  await page.locator('[data-workspace-report="a"] [data-workspace-view="code_stats"]').click();
  await total.filter({ hasText: "1" }).waitFor();
  await other.locator('[data-workspace-report="b"] [data-workspace-view="workspace_changes"]').click();
  await other.locator(".changes-diff").filter({ hasText: "beta" }).waitFor();
  await Promise.all([page.waitForSelector("#sse-badge.live"), other.waitForSelector("#sse-badge.live")]);
  app.server.closeAllConnections();
  await Promise.all([page.waitForSelector("#sse-badge:not(.live)"), other.waitForSelector("#sse-badge:not(.live)")]);
  fs.writeFileSync(source, "changed\n".repeat(4));
  fs.writeFileSync(path.join(tmp, "b/src/file.js"), "second\n".repeat(6));
  await Promise.all([check(4), checkB(6)]);
  await total.filter({ hasText: "4" }).waitFor();
  await other.locator(".changes-diff").filter({ hasText: "second" }).waitFor();
  assert.doesNotMatch(await other.locator(".changes-diff").innerText(), /changed/);
  assert.equal(await page.inputValue("#project-select"), "a");
  assert.equal(await other.inputValue("#project-select"), "b");
  await other.reload();
  await checkB(6);
  await check(4);
  assert.deepEqual(errors, []);
  assert.deepEqual(independent, []);
  console.log("P7.4–P7.6 Chrome passed: rapid switches, two windows, SSE reconnect, live dialogs and reload");
} finally {
  await browser?.close();
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
