// Optional UI regression using a temporary project and a mocked clipboard.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-drawer-")));
const app = createSecretaryApp({ dataDir: path.join(tmp, "data"), port: 0, dryRunLaunch: true });
let browser;
try {
  const o = app.orchestrator;
  for (const id of ["a", "b"]) {
    const rootPath = path.join(tmp, id);
    fs.mkdirSync(rootPath);
    const git = (...args) => execFileSync("git", args, { cwd: rootPath, stdio: "ignore" });
    git("init", "-b", "main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "base");
    o.registerProject({ id, rootPath, name: id });
  }
  o.createTask("a", { id: "job", title: "UI", status: "ready", contract: { verifyCommands: ["git branch --show-current"] } });
  const run = o.dispatchWorktreeRun("job").run;
  const { port } = await app.start();
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { readText: async () => "来自测试剪贴板" },
  }));
  await page.goto("http://127.0.0.1:" + port + "/console");
  await page.click("#btn-open-settings");
  await page.click('[data-settings-tab="shortcuts"]');
  await page.locator(".shortcut-key-btn").last().click();
  await page.keyboard.press("Control+Shift+7");
  const persisted = () => page.waitForFunction(() =>
    JSON.parse(localStorage.getItem("ps-shortcuts-v1"))?.openInspiration === "Mod+Shift+7");
  await persisted();
  assert.equal(o.inspirationStore.getCaptureConfig().hotkey, "command+shift+7");
  await page.evaluate(() => localStorage.removeItem("ps-shortcuts-v1"));
  await page.reload();
  await persisted();
  await page.keyboard.press("Control+Shift+7");
  const draft = page.locator("#insp-content");
  await draft.waitFor();
  await page.waitForFunction(() => document.querySelector("#insp-content").value === "来自测试剪贴板");
  await draft.fill("不覆盖");
  await page.evaluate(() => window.__psQuickNote("新内容"));
  assert.equal(await draft.inputValue(), "不覆盖");
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.__psQuickNote("password=" + "x".repeat(30)));
  await draft.waitFor();
  assert.equal(await draft.inputValue(), "");
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.__psQuickNote("来自宿主"));
  assert.equal(await draft.inputValue(), "来自宿主");
  await page.keyboard.press("Escape");
  await page.selectOption("#project-select", "a");
  await page.waitForFunction(() => document.getElementById("project-select").value === "a");
  await page.click("#btn-terminal");
  await page.locator('#term-target option[value="job"]').waitFor({ state: "attached" });
  await page.selectOption("#term-target", "job");
  assert.equal(await page.textContent("#term-path"), run.worktreePath);
  const logged = hasText => page.locator("#term-log").filter({ hasText }).waitFor();
  await page.click("#term-replay");
  await logged(run.branch);
  await page.click("#term-open");
  await logged("已检查启动参数");
  const enter = async cmd => {
    await page.fill("#term-command", cmd);
    await page.press("#term-command", "Enter");
    await page.locator("#term-preview").filter({ hasText: cmd }).waitFor();
  };
  await enter("echo pending > proof.txt");
  const proof = path.join(run.worktreePath, "proof.txt");
  assert.ok(!fs.existsSync(proof));
  await page.click("#term-cancel");
  assert.ok(!fs.existsSync(proof));
  await enter("echo test > proof.txt");
  await page.click("#term-confirm");
  await logged("echo test");
  assert.equal(fs.readFileSync(proof, "utf8").trim(), "test");
  await enter("echo ENOENT && exit 2");
  await page.click("#term-confirm");
  await logged("退出码 2");
  await page.click("#term-diagnose");
  await logged("本机规则");
  await page.click("#term-close");
  await page.click("#btn-terminal");
  await logged("本机规则");
  await enter("echo stale > proof.txt");
  await page.selectOption("#project-select", "b");
  await page.locator("#terminal-drawer").waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.getElementById("project-select").value === "b");
  await page.click("#btn-terminal");
  await page.locator("#term-path").filter({ hasText: path.join(tmp, "b") }).waitFor();
  assert.equal(await page.textContent("#term-log"), "");
  assert.ok(await page.isHidden("#term-warning"));
  assert.equal(fs.readFileSync(proof, "utf8").trim(), "test");
  assert.deepEqual(errors, []);
  console.log("T11 + T13 Chrome passed: persisted shortcut, draft, Worktree, replay, confirmation, diagnosis, switch");
} finally {
  await browser?.close();
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
