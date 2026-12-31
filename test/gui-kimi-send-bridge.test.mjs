/**
 * test/gui-kimi-send-bridge.test.mjs — GUI Kimi 派工“只粘贴未发送”缺陷回归测试
 *
 * 实证背景（Kimi 桌面端 3.2.35 / Electron 43）：
 * 1. 空白 composer（AXTextArea.composer-editor）带 `is-empty` class 时，kAXValue 返回占位符文本
 *    「输入 “/” 快速使用技能，“@” 添加上下文」而非空串，AXPlaceholderValue 为空，desc 同为占位符；
 * 2. 后台直接写 kAXValue 会把 prompt 拼到占位符后面且 `is-empty` 仍在、发送按钮仍 enabled=false，
 *    旧逻辑因 `collectInnerText` 非空误判 injected=true，跳过 micro-focus 真实粘贴，最终 sendMethod="none"
 *    却返回 ok:true / delivery:"ax_sent"（或 ax_sent_pending_reply）；
 * 3. 流式中按钮 desc="停止"、title=""，旧 isStreamingActive 拼出 " 停止" 后 == "停止" 失败，误判未在生成；
 * 4. Kimi 回复尾部模型/模式标签为 `K3.2 Flash` / `进阶` / `极致`，旧 MODEL_LABEL 不含 Flash 导致尾标残留，
 *    也会挡住代码任务末尾的 PS-DONE-<uuid> 回执标记。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { cleanGuiReplyText, evaluateGuiReplyCompletion } from "../server/orchestrator/adapters/gui-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(__dirname);
const AX_SWIFT = path.join(REPO_ROOT, "hosts/mac/AxGuiBridge.swift");

test("Kimi 3.2.35 回复尾部 Flash 模型标签与模式标签清洗后不残留", () => {
  const prompt = "请只回复两个字：收到";
  const raw1 = `${prompt}\n00:33\n收到\n00:33\nK3.2 Flash\n进阶\n内容由AI生成，请仔细甄别`;
  assert.equal(cleanGuiReplyText(raw1, { prompt }), "收到");

  const raw2 = `${prompt}\n收到\nK3.2 Flash\n极致\n内容由AI生成，请仔细甄别`;
  assert.equal(cleanGuiReplyText(raw2, { prompt }), "收到");

  const receipt = evaluateGuiReplyCompletion(raw1, { prompt, delivery: "ax_replied" });
  assert.equal(receipt.isTaskCompleted, true);
  assert.equal(receipt.cleanedText, "收到");
});

test("代码任务 PS-DONE 回执标记不被 Kimi 底部模型/模式标签顶掉", () => {
  const marker = "PS-DONE-12345678-abcd";
  const raw = `已完成修改并提交 commit abc123，测试全部通过。\n${marker}\nK3.2 Flash\n极致\n内容由AI生成，请仔细甄别`;
  const cleaned = cleanGuiReplyText(raw, { prompt: "任务" });
  const lines = cleaned.split("\n").filter(Boolean);
  assert.equal(lines.at(-1), marker, `marker 应为最后一行，实际：${cleaned}`);
});

test("Swift AX 桥纯逻辑自检：占位符/假写入/停止标签/发送门禁（编译当前源码执行）", {
  timeout: 120_000,
  skip: process.platform !== "darwin" && "AxGuiBridge requires macOS AppKit",
}, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ax-bridge-test-"));
  try {
    const mainSwift = path.join(tmp, "selftest_main.swift");
    const bin = path.join(tmp, "ax-selftest");
    fs.writeFileSync(mainSwift, `
import Foundation

@main
struct AxBridgeSelfTestMain {
    static func main() {
        let placeholder = "输入 “/” 快速使用技能，“@” 添加上下文"
        let prompt = "【ProjectShow 派工】任务「测试任务」（tsk_1）\\n目标：验证自动发送"

        // 1. 停止按钮标签：title 为空时不得因前导空格漏判
        assert(isStopButtonLabel(title: "", desc: "停止") == true, "空 title + desc=停止 必须判定为生成中")
        assert(isStopButtonLabel(title: "", desc: "stop") == true, "空 title + desc=stop 必须判定为生成中")
        assert(isStopButtonLabel(title: "", desc: "停止生成") == true, "停止生成 必须判定为生成中")
        assert(isStopButtonLabel(title: "", desc: "发送") == false, "发送 不能判定为停止")
        assert(isStopButtonLabel(title: "复制", desc: "") == false, "复制 不能判定为停止")

        // 2. Kimi 空白输入框：kAXValue 返回占位符，必须判为空
        assert(composerSnapshotIsEmpty(value: placeholder, placeholderAttr: "", desc: placeholder, classes: "composer-editor is-empty") == true,
               "带 is-empty 且有占位符 value 的输入框必须视为空")
        assert(composerSnapshotIsEmpty(value: placeholder, placeholderAttr: placeholder, desc: "", classes: "composer-editor") == true,
               "value 等于 AXPlaceholderValue 必须视为空")
        assert(composerSnapshotIsEmpty(value: "", placeholderAttr: "", desc: "", classes: "composer-editor") == true,
               "空字符串必须视为空")
        assert(composerSnapshotIsEmpty(value: prompt, placeholderAttr: "", desc: placeholder, classes: "composer-editor") == false,
               "已真实填入 prompt 后不得视为空")

        // 3. Kimi 假后台写入：is-empty 仍在且 value 混入占位符，必须判为未注入
        let fakeBgValue = placeholder + "\\n" + prompt
        assert(composerContainsPrompt(value: fakeBgValue, placeholderAttr: "", desc: placeholder, classes: "composer-editor is-empty", prompt: prompt) == false,
               "is-empty 仍在的假写入不得判为已注入")
        assert(composerContainsPrompt(value: prompt, placeholderAttr: "", desc: placeholder, classes: "composer-editor", prompt: prompt) == true,
               "真实粘贴后 is-empty 消失且含 prompt 必须判为已注入")

        // 4. 发送门禁：未确认消息离开输入框时绝不返回 ax_sent / ax_sent_pending_reply / ok:true
        let failGate = axSendGateResult(autoSend: true, promptSentConfirmed: false, waitForReply: false)
        assert(failGate?.ok == false, "未确认发出时必须 ok=false，不能谎报 ax_sent")
        assert(failGate?.delivery != "ax_sent" && failGate?.delivery != "ax_sent_pending_reply", "未确认发出不得返回已发送投递态")

        let sentNowait = axSendGateResult(autoSend: true, promptSentConfirmed: true, waitForReply: false)
        assert(sentNowait?.ok == true && sentNowait?.delivery == "ax_sent", "确认发出且不等回复时返回 ax_sent")

        let waitGate = axSendGateResult(autoSend: true, promptSentConfirmed: true, waitForReply: true)
        assert(waitGate == nil, "确认发出且需要等回复时应进入回复轮询而非提前返回")

        let pasteGate = axSendGateResult(autoSend: false, promptSentConfirmed: false, waitForReply: false)
        assert(pasteGate?.ok == true && pasteGate?.delivery == "ax_pasted_only", "显式 autoSend=false 才允许返回 ax_pasted_only")

        assert(runAxBridgeSelfTest() == true, "内置 runAxBridgeSelfTest 必须通过")
        print("AX_BRIDGE_SELFTEST_OK")
    }
}
`);
    execFileSync("swiftc", [
      "-O",
      "-module-cache-path", path.join(tmp, "swift-cache"),
      AX_SWIFT,
      mainSwift,
      "-o", bin,
    ], { stdio: "pipe", timeout: 90_000 });
    const out = execFileSync(bin, { encoding: "utf8", timeout: 15_000 });
    assert.ok(out.includes("AX_BRIDGE_SELFTEST_OK"), `自检输出异常：${out}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AX 桥与派工适配器发送安全契约（源码级不变量）", () => {
  const swift = fs.readFileSync(AX_SWIFT, "utf8");
  const hostMain = fs.readFileSync(path.join(REPO_ROOT, "hosts/mac/ProjectShowHost.swift"), "utf8");
  const build = fs.readFileSync(path.join(REPO_ROOT, "hosts/mac/build.sh"), "utf8");
  const bridgeJs = fs.readFileSync(path.join(REPO_ROOT, "server/orchestrator/adapters/gui-bridge.mjs"), "utf8");

  assert.ok(hostMain.includes('"--ax-selftest"'), "ProjectShowHost 必须注册 --ax-selftest 子命令");
  assert.ok(build.includes("--ax-selftest"), "macOS 构建脚本应执行 --ax-selftest");
  assert.ok(swift.includes("promptSentConfirmed"), "runAxChat 必须基于 promptSentConfirmed 核验真实发出");
  assert.ok(swift.includes("composerContainsPrompt"), "runAxChat 必须使用排除占位符的 composerContainsPrompt 校验");
  assert.ok(bridgeJs.includes("Flash"), "MODEL_LABEL 需支持 Flash 型号后缀");
});
