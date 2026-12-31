// Optional browser regression: node test/workbench-details-live.mjs
// Resolve playwright-core locally or via NODE_PATH. Set CHROME_PATH for a system Chrome.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-workbench-"));
const app = createSecretaryApp({ dataDir, port: 0, dryRunLaunch: true });
let browser;
try {
  const o = app.orchestrator;
  for (const id of ["first", "second"]) {
    const rootPath = path.join(dataDir, id);
    fs.mkdirSync(rootPath);
    o.registerProject({ id, name: id, rootPath });
    o.createTask(id, { id: id + "-task", title: id, goal: "检查布局" });
  }
  o.updateUiLayout({ workspaceProfileOnboarded: true, onboardingTour: { dismissed: true } });
  const { port } = await app.start();
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [], writes = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("request", req => {
    if (req.method() !== "GET" && req.url().includes("/api/tasks/")) writes.push(req.url());
  });
  page.setDefaultTimeout(6000);
  await page.goto("http://127.0.0.1:" + port + "/console");
  await page.waitForSelector(".task-row");
  await page.selectOption("#project-select", "first");
  const row = page.locator('.task-row[data-task-id="first-task"]');
  const board = page.locator("#worker-board-viewport");
  const details = page.locator(".task-details");
  const expectEmpty = async () => assert.equal(await page.locator("#worker-board > *").count(), 0);

  await row.click();
  await expectEmpty();
  async function drag(action) {
    const a = await row.boundingBox(), b = await board.boundingBox();
    await page.mouse.move(a.x + 36, a.y + a.height / 2);
    await page.mouse.down();
    if (action !== "short") await page.waitForSelector(".task-row.is-longpressing");
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 5 });
    if (action !== "short") await page.waitForSelector("#worker-board-viewport.is-drop-target");
    if (action === "escape") await page.keyboard.press("Escape");
    if (action === "cancel") await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointercancel")));
    await page.mouse.up();
    assert.equal(await page.locator(".drag-ghost, .is-drop-target").count(), 0);
  }

  for (const action of ["short", "escape", "cancel"]) {
    await drag(action);
    await expectEmpty();
  }
  await drag("open");
  assert.match(await details.innerText(), /检查布局/);
  await page.click(".detail-toggle");
  await expectEmpty();

  // WKWebView may deliver mouseup without pointerup, then mouse events only.
  for (const mode of ["normal", "missing-up", "mouse-only"]) {
    await page.evaluate(mode => {
      window.gestureTest?.abort();
      window.gestureTest = new AbortController();
      const events = mode === "normal" ? [] : mode === "missing-up" ? ["pointerup"] :
        ["pointerdown", "pointermove", "pointerup"];
      for (const type of events) {
        window.addEventListener(type, e => e.stopImmediatePropagation(),
          { capture: true, signal: window.gestureTest.signal });
      }
    }, mode);
    await page.focus("#project-select");
    await row.click({ delay: 580 });
    await page.waitForSelector(".task-ai-popover");
    assert.equal(await page.locator(".task-ai-popover").count(), 1, mode);
    await page.keyboard.press("Escape");
    await expectEmpty();
    await drag("open");
    await details.waitFor();
    await page.click(".detail-toggle");
    await expectEmpty();

    const origin = await row.elementHandle();
    await row.dblclick();
    assert.ok(await origin.evaluate(el => el.isConnected), mode);
    await page.waitForSelector(".drag-ghost");
    assert.equal(await page.locator(".drag-ghost").count(), 1, mode);
    await board.hover();
    await page.waitForSelector("#worker-board-viewport.is-drop-target");
    await page.mouse.down();
    await page.mouse.up();
    await details.waitFor();
    assert.equal(await page.locator(".drag-ghost, .is-drop-target").count(), 0, mode);
    await page.click(".detail-toggle");
    await row.dblclick();
    await page.waitForSelector(".drag-ghost");
    await page.keyboard.press("Escape");
    await expectEmpty();
    assert.equal(await page.locator(".drag-ghost, .is-drop-target, .is-longpressing").count(), 0, mode);
  }
  await page.evaluate(() => window.gestureTest.abort());

  await row.press("Enter");
  await details.waitFor();
  await page.keyboard.press("Enter");
  await expectEmpty();
  await row.click({ button: "right" });
  await page.getByText("查看详情", { exact: true }).click();
  await details.waitFor();
  await page.focus(".exec-select");
  const telemetry = page.waitForResponse(res => res.url().includes("/telemetry"));
  await page.evaluate(() => document.querySelector('[data-action="refresh-telemetry"]').click());
  await telemetry;
  await page.waitForFunction(() => document.querySelector(".tel-pill.branch"));
  assert.equal(await page.evaluate(() => document.activeElement.className), "exec-select");

  await page.selectOption("#project-select", "second");
  await page.waitForSelector('.task-row[data-task-id="second-task"]');
  await expectEmpty();
  assert.ok(await page.isVisible("#pane-right-inbox"));
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
  console.log("P3.3 browser checks passed");
} finally {
  await browser?.close();
  await app.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
