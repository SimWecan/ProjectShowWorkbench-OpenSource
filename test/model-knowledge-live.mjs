// Optional browser regression. Set NODE_PATH to playwright-core's parent and CHROME_PATH to Chrome.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createApp } from "../server/app.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-knowledge-browser-"));
const app = createApp({ port: 0, dataDir: path.join(rootPath, "data"), dryRunLaunch: true });
let browser;
try {
  app.orchestrator.registerProject({ id: "demo", name: "Demo", rootPath });
  for (const id of ["one", "two"]) app.orchestrator.createTask("demo", { id, title: id, status: "ready" });
  const { port, token } = await app.start();
  const base = "http://127.0.0.1:" + port;
  const headers = { "x-ps-token": token, "content-type": "application/json" };
  const imported = await fetch(base + "/api/secretary/model-knowledge/import", {
    method: "POST", headers, body: JSON.stringify({ subscriptionPlans: [
      { id: "trial", name: "测试订阅", brand: "custom", billing: "subscription_capped", priceIndex: 2, quotaAbundance: 83 },
    ] }),
  });
  assert.equal(imported.status, 200);
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto(base + "/console");
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="clients"]');
  await page.click("#btn-settings-add-member");
  await page.fill("#f-name", "TestGUI");
  await page.selectOption("#f-kind", "gui");
  await page.selectOption("#f-brand", "custom");
  await page.click("#btn-save-member");
  await page.locator("#btn-save-member").waitFor({ state: "hidden" });
  const dialog = page.locator("#plan-view");
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  if (await page.isVisible("#btn-close-settings")) await page.click("#btn-close-settings");
  const card = page.locator("#inbox-box .inbox-card").filter({ hasText: "TestGUI" });
  const response = page.waitForResponse(r => r.url().endsWith("/resolve"));
  await card.getByRole("button", { name: /测试订阅/ }).click();
  assert.equal((await response).status(), 200);
  await card.waitFor({ state: "detached" });
  const result = await (await fetch(base + "/api/members", { headers })).json();
  const saved = result.members.find(m => m.name === "TestGUI");
  assert.equal(saved.subscriptionPlanId, "trial");
  assert.equal(saved.priceIndex, 2);
  assert.equal(saved.quotaAbundance, 83);
  // Explicit subscription from the dialog, without leaving settings.
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="clients"]');
  await page.click("#btn-settings-add-member");
  await page.fill("#f-name", "SecondGUI");
  await page.selectOption("#f-kind", "gui");
  await page.selectOption("#f-brand", "custom");
  await page.click("#btn-save-member");
  await dialog.getByRole("button", { name: /测试订阅/ }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.click("#btn-close-settings");
  const updated = await (await fetch(base + "/api/members", { headers })).json();
  assert.equal(updated.members.find(m => m.name === "SecondGUI").subscriptionPlanId, "trial");

  await page.click("#open-profile");
  await page.locator("#profile-view").waitFor();
  await page.fill("#view-depth", "0.84");
  await page.click("#save-depth");
  await page.locator("#profile-view").waitFor({ state: "hidden" });
  await page.click("#open-profile");
  await page.locator("#profile-view").waitFor();
  assert.equal(await page.inputValue("#view-depth"), "0.84");
  await page.keyboard.press("Escape");
  const writes = [];
  await page.route("**/api/secretary/turn**", route => {
    const url = route.request().url().split("/").pop();
    writes.push(url);
    const command = { action: "answer", message: "方案对比" };
    const option = { memberId: saved.id, channel: "api", relativeValueReason: "质量 8 / 10，个人相对性价比 80 / 100" };
    if (url === "turn") return route.fulfill({ json: { command, turnId: "a", canSelect: true,
      dispatchCompare: { primary: { ...option, thinkingLevel: "high" }, alternative: { ...option, thinkingLevel: "low" } } } });
    if (url === "select") {
      assert.equal(route.request().postDataJSON().choice, "alternative");
      return route.fulfill({ json: { turnId: "a", command: { action: "dispatch", message: "确认低档位" } } });
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.click('.task-row[data-task-id="one"]');
  await page.fill("#mini-input", "比较方案");
  await page.click("#mini-send");
  await page.locator(".dispatch-choice").filter({ hasText: "low" }).click();
  await page.getByText("确认派工", { exact: true }).waitFor();
  assert.deepEqual(writes, ["turn", "select"]);
  const cancel = page.waitForRequest(r => r.url().endsWith("/cancel"));
  await page.click('.task-row[data-task-id="two"]');
  await cancel;
  await page.locator(".mini-confirm").waitFor({ state: "detached" });
  assert.deepEqual(writes, ["turn", "select", "cancel"]);
  assert.deepEqual(errors, []);
  console.log("T1/T5 Chrome passed: subscriptions, profile, comparison, cancellation");
} finally {
  await browser?.close();
  await app.stop();
  fs.rmSync(rootPath, { recursive: true, force: true });
}
