import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SWIFT_SRC = path.join(ROOT, "hosts/mac/AxSessionBridge.swift");

test("AxSessionBridge 长对话 DOM 遍历上限覆盖底部输入区，发送确认不依赖既有流式状态", () => {
  const swift = fs.readFileSync(SWIFT_SRC, "utf8");

  const chatInputBlock = swift.match(/private func findChatInput\(in root: AXUIElement\)[\s\S]*?\n\}/)?.[0] || "";
  assert.ok(chatInputBlock, "findChatInput 存在");
  assert.match(chatInputBlock, /nodes > 30000/, "findChatInput 遍历上限 30000（覆盖长对话尾部输入框，实测节点序号 4817 处不被截断）");
  assert.doesNotMatch(chatInputBlock, /nodes > 4500/, "不再使用 4500 旧上限");

  const sendBtnBlock = swift.match(/private func findSendButton\(in root: AXUIElement\)[\s\S]*?\n\}/)?.[0] || "";
  assert.match(sendBtnBlock, /nodes > 30000/, "findSendButton 同步放宽至 30000，避免输入框找到但发送按钮在 4500 之后找不到");

  const streamBlock = swift.match(/private func isStreamingActive\(in root: AXUIElement\)[\s\S]*?\n\}/)?.[0] || "";
  assert.match(streamBlock, /nodes > 30000/, "isStreamingActive 覆盖底部生成状态区域");

  const extractBlock = swift.match(/private func extractWebTexts\(in root: AXUIElement\)[\s\S]*?\n\}/)?.[0] || "";
  assert.match(extractBlock, /nodes > 40000/, "extractWebTexts 不截断长对话末尾最新回复");

  const confirmBlock = swift.match(/private func promptConfirmedSent\([\s\S]*?\n\}/)?.[0] || "";
  assert.ok(confirmBlock);
  assert.doesNotMatch(confirmBlock, /return isStreamingActive/, "既有流式状态不得单独作为已发送证据");
  assert.match(confirmBlock, /countPromptOccurrences\(inTexts: texts, prompt: prompt\) > beforeCount/);

  assert.match(swift, /"--session-probe"/, "提供只读 --session-probe 诊断子命令");
});

test("AxSessionBridge.swift 实机编译并通过 --selftest（含双校验门禁）", { timeout: 90_000 }, async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 编译原生桥");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-session-bridge-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "ax-session-bridge");
  execFileSync("swiftc", ["-O", "-swift-version", "5", "-parse-as-library", SWIFT_SRC, "-o", bin], { timeout: 60_000, stdio: "pipe" });
  execFileSync("codesign", ["--force", "--sign", "-", bin], { timeout: 15_000, stdio: "pipe" });
  const out = execFileSync(bin, ["--selftest"], { timeout: 15_000, encoding: "utf8" });
  assert.ok(out === "" || out.length >= 0, "--selftest 退出码 0");
});
