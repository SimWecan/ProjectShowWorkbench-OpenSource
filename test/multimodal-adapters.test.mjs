import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  encodeImageToDataUrl,
  estimateImageTokens,
  normalizeApiUsage,
  sendApiChat,
} from "../server/orchestrator/adapters/api-client.mjs";
import {
  buildCliChatInvocation,
  sendCliChat,
} from "../server/orchestrator/adapters/cli-chat.mjs";
import {
  writeImageClipboard,
  pushToGuiClient,
} from "../server/orchestrator/adapters/gui-bridge.mjs";
import { TOOLS, handleToolCall } from "../mcp-tools/mcp-server.mjs";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, "base64");

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try { json = JSON.parse(bodyStr); } catch {}
      handler(req, res, json);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test("T33 API 通道：多模态 base64 image_url 消息块、无 usage 视觉 Token 估算入账与文本降级重试", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t33-api-"));
  const imgPath = path.join(dir, "annotated.png");
  const maskPath = path.join(dir, "mask.png");
  fs.writeFileSync(imgPath, TINY_PNG_BUF);
  fs.writeFileSync(maskPath, TINY_PNG_BUF);

  const enc = encodeImageToDataUrl({ path: imgPath, detail: "high" });
  assert.equal(enc.mime, "image/png");
  assert.ok(enc.dataUrl.startsWith("data:image/png;base64,"));
  assert.ok(estimateImageTokens(enc) >= 425);

  const approx = normalizeApiUsage(null, { promptText: "看图修改", replyText: "好的", imageCount: 2, imageTokens: 850 });
  assert.equal(approx.approximate, true);
  assert.equal(approx.multimodal, true);
  assert.equal(approx.imageCount, 2);
  assert.ok(approx.inputTokens >= 850);

  const received = [];
  let rejectVisionOnce = false;
  const { server, baseUrl } = await startMockServer((req, res, body) => {
    received.push({ url: req.url, body });
    if (rejectVisionOnce && Array.isArray(body?.messages?.at(-1)?.content)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "image_url content must be a string" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl_mm_1",
      model: "gpt-4o",
      choices: [{ message: { content: "已根据标注图和 Mask 完成建议" } }],
      // 故意不返回 usage，验证多模态估算入账
    }));
  });

  try {
    const ledgerRecords = [];
    const fakeLedger = { record: (entry) => ledgerRecords.push(entry) };

    // 1. OpenAI 兼容端点发送多模态 base64 image_url 并记入账本
    const res = await sendApiChat(
      { id: "m_gpt", name: "ChatGPT", provider: "chatgpt", baseUrl: `${baseUrl}/v1`, model: "gpt-4o" },
      "dummy-local-key",
      {
        messages: [{ role: "user", content: "按标注优化封面" }],
        handoffBundle: {
          projectRoot: dir,
          visualArtifacts: {
            annotatedImage: { relPath: "annotated.png" },
            maskImage: { relPath: "mask.png" },
          },
        },
        tokenLedger: fakeLedger,
        ledgerContext: { projectId: "prj_mm" },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.multimodal, true);
    assert.equal(res.imageCount, 2);
    const sentContent = received[0].body.messages[0].content;
    assert.ok(Array.isArray(sentContent));
    assert.equal(sentContent[0].type, "text");
    assert.equal(sentContent[1].type, "image_url");
    assert.equal(sentContent[1].image_url.url, `data:image/png;base64,${TINY_PNG_B64}`);
    assert.equal(sentContent[2].type, "image_url");

    // 账本成功记录多模态视觉 Token 估算
    assert.equal(ledgerRecords.length, 1);
    assert.equal(ledgerRecords[0].projectId, "prj_mm");
    assert.equal(ledgerRecords[0].metadata.multimodal, true);
    assert.equal(ledgerRecords[0].metadata.imageCount, 2);
    assert.ok(ledgerRecords[0].inputTokens >= 850);

    // 2. 纯文本上游拒绝 image_url 时自动优雅降级重试
    rejectVisionOnce = true;
    const degraded = await sendApiChat(
      { id: "m_txt", name: "TextOnly", provider: "custom", baseUrl: `${baseUrl}/v1`, model: "text-only" },
      "dummy-local-key",
      {
        messages: [{ role: "user", content: "请处理图片" }],
        images: [{ path: imgPath, label: "annotated" }],
      }
    );
    assert.equal(degraded.ok, true);
    assert.equal(degraded.multimodalDegraded, true);
    assert.equal(typeof received.at(-1).body.messages[0].content, "string");
    assert.ok(received.at(-1).body.messages[0].content.includes("annotated.png"));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T33 CLI 通道：注入交接包路径与环境变量（无 shell 拼接）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t33-cli-"));
  const bundle = {
    id: "hb_cli_01",
    bundleRelPath: ".projectshow/handoffs/hb_cli_01.json",
    source: { relPath: "docs/ch1.md" },
    visualArtifacts: {
      annotatedImage: { relPath: "art/ch1.annotated.png" },
      maskImage: { relPath: "art/ch1.mask.png" },
    },
  };

  try {
    const spec = buildCliChatInvocation(
      { name: "Codex", cliCommand: "codex" },
      { prompt: "请按交接包修订", cwd: dir, handoffBundle: bundle }
    );
    assert.equal(spec.ok, true);
    assert.equal(spec.injectedPaths.length, 4);
    assert.ok(spec.args.at(-1).includes("hb_cli_01.json"));
    assert.ok(spec.args.at(-1).includes("ch1.mask.png"));

    // 实跑托管子进程验证提示词与 PROJECTSHOW_HANDOFF_PATH 环境变量真实注入
    const res = await sendCliChat(
      {
        name: "CustomEcho",
        cliCommand: process.execPath,
        cliChatArgs: [
          "-e",
          "console.log(JSON.stringify({ envPath: process.env.PROJECTSHOW_HANDOFF_PATH, envId: process.env.PROJECTSHOW_HANDOFF_ID, argHandoff: process.argv[1], hasPromptPath: process.argv[2].includes('hb_cli_01.json') }))",
          "{handoffPath}",
          "{prompt}",
        ],
      },
      { prompt: "执行图文修订", cwd: dir, handoffBundle: bundle }
    );
    assert.equal(res.ok, true);
    assert.equal(res.handoffInjected, true);
    const out = JSON.parse(res.reply);
    assert.equal(out.envId, "hb_cli_01");
    assert.ok(out.envPath.endsWith(".projectshow/handoffs/hb_cli_01.json"));
    assert.equal(out.argHandoff, out.envPath);
    assert.equal(out.hasPromptPath, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T33 GUI 通道：图片剪贴板粘贴写入与失败优雅降级", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t33-gui-"));
  const img1 = path.join(dir, "annotated.png");
  const img2 = path.join(dir, "mask.png");
  fs.writeFileSync(img1, TINY_PNG_BUF);
  fs.writeFileSync(img2, TINY_PNG_BUF);

  try {
    // 1. macOS 图片剪贴板写入使用参数数组（防注入）
    const darwinCalls = [];
    const okMac = writeImageClipboard(img1, {
      platform: "darwin",
      runner: (cmd, args) => { darwinCalls.push({ cmd, args }); return { status: 0, stderr: "" }; },
    });
    assert.equal(okMac.ok, true);
    assert.equal(darwinCalls[0].cmd, "osascript");
    assert.equal(darwinCalls[0].args.at(-1), img1);

    // 2. 不支持平台优雅降级
    const unsup = writeImageClipboard(img1, { platform: "linux" });
    assert.equal(unsup.ok, false);
    assert.equal(unsup.degraded, true);

    // 3. pushToGuiClient dryRun 成功写入主图剪贴板并在正文附加其余图片路径
    const member = { name: "Cursor", launchTarget: "cursor://chat" };
    const pushed = await pushToGuiClient(member, {
      prompt: "按标注图修改界面",
      dryRun: true,
      imagePaths: [img1, img2],
    });
    assert.equal(pushed.ok, true);
    assert.equal(pushed.imageClipboard.ok, true);
    assert.equal(pushed.imageClipboard.primaryImage, img1);
    assert.deepEqual(pushed.imageClipboard.additionalImages, [img2]);
    assert.ok(pushed.readyPrompt.includes(img2));

    // 4. 图片剪贴板写入失败时优雅降级为路径引用，不阻断文本发送
    const degradedPush = await pushToGuiClient(member, {
      prompt: "按标注图修改界面",
      dryRun: true,
      imagePaths: [img1, img2],
      clipboardRunner: () => ({ status: 1, stderr: "clipboard busy" }),
    });
    assert.equal(degradedPush.ok, true);
    assert.equal(degradedPush.imageClipboard.ok, false);
    assert.equal(degradedPush.imageClipboard.degraded, true);
    assert.ok(degradedPush.readyPrompt.includes("优雅降级为路径引用"));
    assert.ok(degradedPush.readyPrompt.includes(img1));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("T33 MCP 通道：只读交接包与批注读取工具契约与真实 stdio JSON-RPC 握手", async () => {
  const toolNames = TOOLS.map((t) => t.name);
  for (const name of ["td_list_handoffs", "td_read_handoff", "td_read_annotations"]) {
    assert.ok(toolNames.includes(name), `MCP TOOLS 缺少只读工具 ${name}`);
  }

  // 验证 3 个新工具严格使用只读 GET 路由
  const calls = [];
  const mockApi = async (method, apiPath) => {
    calls.push({ method, apiPath });
    return { status: 200, data: { ok: true, method, apiPath } };
  };
  await handleToolCall("td_list_handoffs", { projectId: "prj_1", path: "docs/a.md" }, { apiCaller: mockApi });
  await handleToolCall("td_read_handoff", { projectId: "prj_1", bundleId: "hb_001" }, { apiCaller: mockApi });
  await handleToolCall("td_read_annotations", { projectId: "prj_1", path: "docs/a.md", status: "open" }, { apiCaller: mockApi });
  assert.deepEqual(calls, [
    { method: "GET", apiPath: "/api/projects/prj_1/handoffs?path=docs%2Fa.md" },
    { method: "GET", apiPath: "/api/projects/prj_1/handoffs/hb_001" },
    { method: "GET", apiPath: "/api/projects/prj_1/annotations?path=docs%2Fa.md&status=open" },
  ]);

  // 真实拉起 mcp-tools/mcp-server.mjs 验证 stdio JSON-RPC initialize + tools/list
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, "mcp-tools/mcp-server.mjs")], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const replies = [];
    const done = new Promise((resolve) => {
      let buf = "";
      proc.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() || "";
        for (const l of lines) {
          if (!l.trim()) continue;
          replies.push(JSON.parse(l));
          if (replies.length >= 2) resolve();
        }
      });
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    await done;
    const listedNames = replies[1].result.tools.map((t) => t.name);
    assert.ok(listedNames.includes("td_list_handoffs"));
    assert.ok(listedNames.includes("td_read_handoff"));
    assert.ok(listedNames.includes("td_read_annotations"));
  } finally {
    proc.kill("SIGTERM");
  }
});
