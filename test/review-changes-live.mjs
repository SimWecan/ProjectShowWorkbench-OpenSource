// Run with NODE_PATH pointing at playwright-core and CHROME_PATH at a system browser.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "review-changes-"));
const rootPath = path.join(tmp, "demo");
const app = createSecretaryApp({ dataDir: path.join(tmp, "data"), port: 0, dryRunLaunch: true });
let browser;
try {
  fs.mkdirSync(path.join(rootPath, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: rootPath, stdio: "ignore" });
  git("init", "-b", "main");
  const original = [
    "export function total(items) {", "  return items.length;", "}", "",
    "export function label(count) {", "  return String(count);", "}", "",
    "export function current(items) {", "  return items.at(-1);", "}", "",
    "export const maxItems = 10;", "",
  ].join("\n");
  fs.writeFileSync(path.join(rootPath, "src/app.js"), original);
  fs.writeFileSync(path.join(rootPath, "src/old.txt"), "removed\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "base");
  const o = app.orchestrator;
  o.registerProject({ id: "demo", rootPath, name: "Demo" });
  o.createTask("demo", { id: "change", title: "列表统计与分页", status: "ready", contract: { allowedPaths: ["src/**"] } });
  const dir = o.dispatchWorktreeRun("change").run.worktreePath;
  fs.writeFileSync(path.join(dir, "src/app.js"), original.replace("items.length", "items.filter(item => item.active).length").replace("10;", "20;"));
  fs.unlinkSync(path.join(dir, "src/old.txt"));
  fs.writeFileSync(path.join(dir, "src/audit.bin"), Buffer.from([0, 2, 3]));
  fs.writeFileSync(path.join(dir, "src/new file.js"), "<img src=x>\n" + "line\n".repeat(900));
  o.transitionTask("change", "pending_review");

  const { port } = await app.start();
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.setDefaultTimeout(6500);
  const errors = [], writes = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("request", req => {
    if (req.method() !== "GET" && /\/api\/(tasks|interactions)\//.test(req.url())) writes.push(req.url());
  });
  await page.goto("http://127.0.0.1:" + port + "/console");
  const dialog = page.locator("dialog.review-changes");
  const file = name => dialog.locator(".changes-file").filter({ hasText: name });
  await page.locator('#inbox-box [data-changes-task="change"]').click();
  await dialog.locator(".changes-line.is-add").first().waitFor();
  assert.equal(await dialog.locator(".changes-line.is-hunk").count(), 2);
  assert.equal(await dialog.locator(".changes-file").count(), 4);
  assert.match(await dialog.innerText(), /maxItems = 20/);
  await file("audit.bin").click();
  await dialog.getByText(/二进制文件/).waitFor();
  await file("new file.js").click();
  await dialog.locator(".changes-more").click();
  assert.equal(await dialog.locator(".changes-line.is-add").count(), 901);
  assert.equal(await dialog.locator("img").count(), 0);

  // Force the earlier response to arrive after the next selection.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/diff?path=src%2Fapp.js", async route => {
    const response = await route.fetch();
    await gate;
    await route.fulfill({ response });
  }, { times: 1 });
  const delayed = page.waitForResponse(r => r.url().endsWith("diff?path=src%2Fapp.js"));
  await file("app.js").click();
  await file("old.txt").click();
  await dialog.getByText("removed", { exact: true }).waitFor();
  release();
  await (await delayed).finished();
  await page.setViewportSize({ width: 420, height: 700 });
  await page.waitForFunction(() => {
    const list = document.querySelector(".changes-files").getBoundingClientRect();
    const selected = document.querySelector(".changes-file[aria-current]").getBoundingClientRect();
    return selected.top >= list.top - 1 && selected.bottom <= list.bottom + 1;
  });
  assert.equal(await dialog.evaluate(el => el.scrollWidth === el.clientWidth), true);
  assert.equal(await dialog.locator(".is-del .changes-source").innerText(), "removed");
  assert.equal(await dialog.locator(".changes-path").innerText(), "src/old.txt");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.getByText(/查看待验收成果 · 列表统计/).click();
  const panel = page.locator("#review-panel-box");
  const row = panel.locator('[data-review-file="src/old.txt"]');
  await row.click();
  await dialog.getByText("removed", { exact: true }).waitFor();
  assert.equal(await dialog.locator(".changes-path").innerText(), "src/old.txt");
  assert.equal(await panel.locator(".review-diff-viewer, .changes-diff, dialog").count(), 0);
  assert.ok(await dialog.evaluate(el => el.parentElement === document.body && el.matches(".file-modal:modal")));
  assert.equal(await dialog.evaluate(el => getComputedStyle(el).resize), "both");
  await dialog.evaluate(el => { el.style.width = "590px"; });
  assert.equal(await dialog.locator(".changes-body").evaluate(el => getComputedStyle(el).flexDirection), "column");
  await dialog.getByText("放大").click();
  assert.ok((await dialog.boundingBox()).width > 1000);
  await dialog.getByText("还原").click();
  assert.equal((await dialog.boundingBox()).width, 590);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.ok(await row.evaluate(el => document.activeElement === el));
  await row.click();
  await dialog.waitFor();
  await dialog.getByText("removed", { exact: true }).waitFor();
  fs.copyFileSync(path.join(rootPath, "src/old.txt"), path.join(dir, "src/old.txt"));
  await dialog.getByText("刷新", { exact: true }).click();
  await dialog.getByText(/该文件已不在改动清单中/).waitFor();
  assert.equal(await dialog.locator(".changes-line").count(), 0);
  await page.mouse.click(5, 5);
  await dialog.waitFor({ state: "detached" });
  await page.locator('#review-panel-box [data-changes-task="change"]').click();
  await dialog.getByText("自动换行").click();
  await dialog.getByText("放大").click();
  await dialog.getByText("还原").click();
  await dialog.getByText("关闭", { exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
  await panel.locator("#btn-review-gen-brief").click();
  const draft = panel.getByText("带入返工草稿");
  await draft.click();
  const reason = panel.locator("#review-rework-reason");
  assert.ok((await reason.inputValue()).includes("验证"));
  await reason.fill("请保留我的补充意见");
  await draft.click();
  assert.equal(await reason.inputValue(), "请保留我的补充意见");
  assert.deepEqual(writes.map(url => url.split("/").pop()), ["review-brief"]);
  assert.deepEqual(errors, []);
  console.log("Review changes and editable rework draft browser checks passed");
} finally {
  await browser?.close();
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
