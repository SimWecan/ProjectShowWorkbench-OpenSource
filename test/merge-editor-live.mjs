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
  git("config", "user.name", "Fixture");
  git("config", "user.email", "test@localhost");
  git("-C", dir, "commit", "-am", "feature");
  fs.writeFileSync(path.join(rootPath, "src/app.js"), original.replace("10;", "30;"));
  git("commit", "-am", "upstream");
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
  await page.getByText(/查看待验收成果 · 列表统计/).click();
  const panel = page.locator("#review-panel-box");
  await panel.locator("#btn-review-merge").click();
  await panel.getByText("在隔离区处理冲突").click();
  const editor = page.locator("dialog.ps-merge-editor");
  await editor.getByText("保存解决结果").waitFor();
  const area = editor.locator("textarea");
  assert.match(await area.inputValue(), /<<<<<<< HEAD/);
  const result = original.replace("10;", "40;");
  await area.fill(result);
  await editor.getByText("保存解决结果").click();
  await editor.getByText("验证候选提交").click();
  await panel.getByText("候选验证通过").waitFor();
  assert.match(fs.readFileSync(path.join(rootPath, "src/app.js"), "utf8"), /30;/);
  const published = page.waitForResponse(r => r.url().endsWith("/merge") && r.ok());
  await panel.locator("#btn-review-merge").click();
  await published;
  assert.equal(fs.readFileSync(path.join(rootPath, "src/app.js"), "utf8"), result);
  assert.deepEqual(errors, []);
  console.log("Merge editor Chrome passed: conflict, resolution, verify, explicit publish");
} finally {
  await browser?.close();
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
