// Optional regression: NODE_PATH must contain playwright-core, CHROME_PATH selects Chrome.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createApp } from "../server/app.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-floatbar-"));
const app = createApp({ port: Number(process.env.TEST_PORT || 0), dataDir: path.join(tmp, "data"), dryRunLaunch: true });
const o = app.orchestrator;
let browser;
try {
  for (const id of ["b", "a"]) {
    const rootPath = path.join(tmp, id);
    fs.mkdirSync(rootPath);
    o.registerProject({ id, name: "Demo-" + id, rootPath });
    o.createTask(id, { id: "item-" + id, title: "Verify-" + id, status: "ready" });
  }
  const { port } = await app.start();
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage({ viewport: { width: 600, height: 340 } });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem("ps-active-project-v1", "a");
    window.framesReceived = [];
    window.EventSource = class extends EventSource {
      constructor(url) {
        super(url);
        for (const name of ["hello", "task.updated", "interaction.created"]) {
          this.addEventListener(name, () => window.framesReceived.push(name));
        }
      }
    };
  });
  await page.goto("http://127.0.0.1:" + port + "/floatbar");
  await page.mouse.move(599, 339);
  await page.waitForFunction(() => window.framesReceived.includes("hello") &&
    document.getElementById("fb-project").textContent === "Demo-a");
  const popup = page.locator("#fb-progress-popup");
  const overview = page.locator("#fb-task-overview");
  const close = async () => {
    await page.keyboard.press("Escape");
    await popup.waitFor({ state: "hidden" });
    await overview.waitFor({ state: "hidden" });
  };
  const step = async (status, tone) => {
    await close();
    o.transitionTask("item-a", status);
    await popup.waitFor();
    assert.equal(await popup.getAttribute("data-tone"), tone, status);
    assert.match(await popup.textContent(), /Verify-a/);
  };
  o.transitionTask("item-b", "running");
  await page.waitForFunction(() => window.framesReceived.includes("task.updated"));
  assert.ok(await popup.isHidden());
  await step("running", "running");
  const start = Date.now();
  await popup.waitFor({ state: "hidden" });
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 3000 && elapsed <= 5000, String(elapsed));
  const count = await page.evaluate(() => window.framesReceived.length);
  o.updateTask("item-a", { title: "Verify-a update" });
  await page.waitForFunction(n => window.framesReceived.length > n, count);
  assert.ok(await popup.isHidden(), "same state must not replay");
  for (const [status, tone] of [["waiting_user", "waiting"], ["failed", "error"]]) {
    for (let i = 0; i < 2; i++) {
      await step(status, tone);
      await step("running", "running");
    }
  }
  console.log("SSE deduplication, repeated waits and failures, timer", elapsed, "ms");
  await step("pending_review", "review");
  await step("verify_failed", "error");
  await close();
  for (const edge of ["left", "right"]) {
    await page.setViewportSize({ width: 400, height: 336 });
    await page.evaluate(edge => window.__psSetDockEdge(edge), edge);
    await page.mouse.move(200, 332);
    o.interactionBroker.createRequest({ projectId: "a", taskId: "item-a", title: "Check " + edge });
    await popup.waitFor();
    for (const id of ["fb-open-console", "fb-to-dot", "fb-progress-open", "fb-progress-close"]) {
      const visible = await page.locator("#" + id).evaluate(el => {
        const r = el.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth &&
          el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
      assert.ok(visible, edge + " " + id);
    }
    if (edge === "left") {
      // Delay the child console's first project lookup. Closing it mid-load
      // must not orphan the floatbar or lose the next interaction.
      let started;
      const loading = new Promise(resolve => { started = resolve; });
      await page.context().route("**/api/projects", async route => {
        if (route.request().frame().page() === page) return route.continue();
        started();
        await route.request().frame().page().waitForEvent("close");
      });
      const next = page.waitForEvent("popup");
      await page.click("#fb-progress-open");
      const consolePage = await next;
      await consolePage.waitForURL("**/console#inbox");
      await Promise.race([loading, consolePage.waitForTimeout(3500).then(() => { throw Error("missing project lookup"); })]);
      assert.equal(await page.evaluate(() => localStorage.getItem("ps-active-project-v1")), "a");
      await consolePage.close();
      await page.context().unroute("**/api/projects");
    } else await page.click("#fb-progress-close");
    await close();
  }
  console.log("Both dock edges, hit testing and navigation passed");
  await page.setViewportSize({ width: 600, height: 340 });
  await page.evaluate(() => window.__psSetDockEdge("top"));
  for (const surface of ["#float-bar", "#fb-dot"]) {
    if (surface === "#fb-dot") await page.click("#fb-to-dot");
    for (const hover of [false, true]) {
      await page.mouse.move(598, 330);
      await close();
      if (hover) {
        await page.hover(surface);
        await overview.waitFor();
      }
      await page.click(surface, { button: "right" });
      await page.mouse.move(598, 330);
      await page.waitForTimeout(450);
      assert.ok(await overview.isVisible(), surface + " right click after hover=" + hover);
      assert.match(await overview.innerText(), /Verify-a/);
      assert.doesNotMatch(await overview.innerText(), /Verify-b/);
      if (hover) await page.click("#fb-overview-close");
      else await page.click(surface, { button: "right" });
      await overview.waitFor({ state: "hidden" });
    }
  }
  assert.deepEqual(errors, []);
  console.log("Bar + dot, immediate and post-hover context clicks, pin and close passed");
} finally {
  await browser?.close();
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
