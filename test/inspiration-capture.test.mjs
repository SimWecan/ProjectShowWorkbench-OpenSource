/**
 * test/inspiration-capture.test.mjs — P6.6 后台灵感静默捕获专项验收
 *
 * 覆盖：配置/指纹去重/敏感跳过与脱敏、本机模型异步归类与离线/超时降级、
 *      捕获/任务草稿/忽略 REST 鉴权与行为、前端捕获开关契约、macOS 宿主桥接契约。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApp } from "../server/app.mjs";
import {
  DEFAULT_CAPTURE_CONFIG,
  buildRuleBasedClassification,
  captureFingerprint,
  createInspirationStore,
  detectCaptureSensitivity,
} from "../server/orchestrator/inspirations.mjs";
import { classifyInspirationWithLocalModel } from "../server/secretary/inspiration-classifier.mjs";
import {
  formatInspirationClassification,
  formatInspirationSource,
} from "../web/console/inspirations.js";

async function apiFetch(baseUrl, token, method, pathname, body = null) {
  const headers = { "x-ps-token": token };
  if (body !== null) headers["Content-Type"] = "application/json";
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

test("P6.6 捕获安全检测、指纹归一化与规则归类", () => {
  const secretOnly = detectCaptureSensitivity("sk-test-1234567890abcdef");
  assert.equal(secretOnly.sensitive, true);
  assert.equal(secretOnly.secretOnly, true);

  const mixed = detectCaptureSensitivity("请实现登录接口并检查 sk-test-1234567890abcdef 这个测试密钥，保留其余说明。");
  assert.equal(mixed.sensitive, true);
  assert.equal(mixed.secretOnly, false);
  assert.match(mixed.redacted, /\[已脱敏\]/);
  assert.ok(!mixed.redacted.includes("sk-test-1234567890abcdef"));

  const normal = detectCaptureSensitivity("给全局热键增加一个页面开关，并记住原始想法");
  assert.equal(normal.sensitive, false);
  assert.equal(normal.secretOnly, false);

  // 剪贴板常见差异：首尾空白、CRLF、重复空格、零宽字符不得造成重复入库
  const fp1 = captureFingerprint("  同一段\t灵感\r\n");
  const fp2 = captureFingerprint("同一段 灵感");
  const fp3 = captureFingerprint("同一段\u200b 灵感");
  assert.equal(fp1, fp2);
  assert.equal(fp2, fp3);

  const rule = buildRuleBasedClassification(
    {
      title: "",
      rawContent: "为 ProjectShow 增加全局热键和剪贴板灵感捕获，并补充自动化测试。",
      tags: ["手写"],
    },
    {
      projects: [{ id: "prj_sample", name: "ProjectShow" }],
      stages: [{ projectId: "prj_sample", id: "phase_v2_6", title: "阶段 6 · V2.1 智能编排增强、主动防护与工程自驱" }],
    }
  );
  assert.ok(rule.title.includes("全局热键"));
  assert.ok(rule.tags.includes("手写"));
  assert.ok(rule.tags.includes("交互"));
  assert.ok(rule.tags.includes("灵感"));
  assert.ok(rule.tags.includes("测试"));
  assert.equal(rule.projectId, "prj_sample");
  assert.equal(rule.stageId, "");
});

test("P6.6 灵感存储：后台开关、剪贴板默认关闭、去重、脱敏、异步归类与离线降级", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-insp-capture-store-"));
  const events = [];
  const store = createInspirationStore({
    dataDir,
    onEvent: (ev, payload) => events.push({ ev, payload }),
  });
  const context = {
    projects: [{ id: "prj_sample", name: "ProjectShow" }],
    stages: [{ projectId: "prj_sample", id: "phase_v2_6", title: "阶段 6 · V2.1 智能编排增强、主动防护与工程自驱" }],
  };
  try {
    assert.deepEqual(store.getCaptureConfig(), { ...DEFAULT_CAPTURE_CONFIG });

    // 剪贴板监听默认关闭，自动来源被安全策略拦截
    const clipboardBlocked = await store.capture(
      { source: "clipboard", content: "剪贴板默认关闭时的内容" },
      { context, waitForClassification: true }
    );
    assert.equal(clipboardBlocked.skipped, true);
    assert.equal(clipboardBlocked.reason, "clipboard_capture_disabled");
    assert.equal(clipboardBlocked.item, null);

    // 配置校验与持久化
    assert.throws(
      () => store.updateCaptureConfig({ enabled: "yes" }),
      (err) => err?.statusCode === 400
    );
    const configured = store.updateCaptureConfig({ clipboardEnabled: true, dedupeWindowMs: 60_000 });
    assert.equal(configured.changed, true);
    assert.equal(configured.config.clipboardEnabled, true);

    // 本机模型成功归类
    const content = "为 ProjectShow 增加全局热键和剪贴板灵感捕获，并补充自动化测试。";
    const success = await store.capture(
      { source: "clipboard", content },
      {
        context,
        waitForClassification: true,
        classify: async (payload) => {
          assert.equal(payload.projects.length, 1);
          assert.equal(payload.source, "clipboard");
          return {
            ok: true,
            engine: "local_slm",
            model: "projectshow-qwen3",
            latencyMs: 88,
            title: "全局热键灵感捕获",
            tags: ["热键", "灵感"],
            projectId: "prj_sample",
            stage: "阶段 6",
            woke: true,
          };
        },
      }
    );
    assert.equal(success.skipped, false);
    assert.equal(success.deduped, false);
    const item = success.item;
    assert.equal(item.source, "clipboard");
    assert.equal(item.capture.redacted, false);
    assert.equal(item.classification.status, "ready");
    assert.equal(item.classification.engine, "local_slm");
    assert.equal(item.classification.projectId, "prj_sample");
    assert.equal(item.classification.stage, "阶段 6 · V2.1 智能编排增强、主动防护与工程自驱");
    assert.equal(item.classification.stageId, "phase_v2_6");
    assert.equal(item.classification.woke, true);
    assert.equal(item.title, "全局热键灵感捕获");
    assert.ok(item.tags.includes("热键"));
    assert.ok(item.tags.includes("交互"));

    // 同内容再次从热键/剪贴板重复写入：指纹命中，不新增
    const duplicate = await store.capture({ source: "hotkey", content }, { context });
    assert.equal(duplicate.deduped, true);
    assert.equal(duplicate.item.id, item.id);
    assert.equal(store.list().items.length, 1);

    // 纯密钥直接跳过，不落盘
    const secretOnly = await store.capture(
      { source: "manual", content: "password=hunter2hunter2" },
      { context }
    );
    assert.equal(secretOnly.skipped, true);
    assert.equal(secretOnly.reason, "sensitive_content");

    // 混合文本保留说明并脱敏；本机模型离线时零报错降级规则归类
    const mixed = await store.capture(
      { source: "clipboard", content: "请为 ProjectShow 增加登录接口并检查 sk-test-1234567890abcdef 这个测试密钥，保留说明。" },
      {
        context,
        waitForClassification: true,
        classify: async () => ({ ok: false, reason: "local_model_offline" }),
      }
    );
    assert.equal(mixed.skipped, false);
    assert.equal(mixed.item.capture.redacted, true);
    assert.ok(!mixed.item.rawContent.includes("sk-test-1234567890abcdef"));
    assert.match(mixed.item.rawContent, /\[已脱敏\]/);
    assert.equal(mixed.item.classification.status, "fallback");
    assert.equal(mixed.item.classification.engine, "local_rules");
    assert.equal(mixed.item.classification.reason, "local_model_offline");
    assert.ok(mixed.item.rawContent.includes("保留说明"));

    // 分类器抛错也必须兜底，不向调用方抛异常
    const failed = await store.capture(
      { source: "manual", content: "分类器异常时仍应保存正文并完成规则归类" },
      {
        context,
        waitForClassification: true,
        classify: async () => { throw new Error("classifier exploded"); },
      }
    );
    assert.equal(failed.item.classification.status, "fallback");
    assert.equal(failed.item.classification.reason, "classifier_error");

    // 后台捕获总开关暂停：自动来源不写入，手动捕获仍可用
    store.updateCaptureConfig({ enabled: false });
    const paused = await store.capture({ source: "hotkey", content: "暂停状态下不应入库" }, { context });
    assert.equal(paused.skipped, true);
    assert.equal(paused.reason, "background_capture_paused");
    const manual = await store.capture(
      { source: "manual", content: "暂停状态下手动记录仍然可用" },
      { context, waitForClassification: true }
    );
    assert.equal(manual.skipped, false);
    assert.equal(manual.item.classification.status, "fallback");

    // 重载后配置和已捕获数据持久化
    const reloaded = createInspirationStore({ dataDir });
    assert.equal(reloaded.getCaptureConfig().enabled, false);
    assert.equal(reloaded.getCaptureConfig().clipboardEnabled, true);
    assert.equal(reloaded.list().items.length, 4);
    assert.ok(events.some((e) => e.ev === "inspiration.updated" && e.payload.action === "captured"));
    assert.ok(events.some((e) => e.ev === "inspiration.updated" && e.payload.action === "classified"));
    assert.ok(events.some((e) => e.ev === "inspiration.updated" && e.payload.action === "capture_config"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P6.6 快速捕获默认立即返回 pending，后台归类完成后增量更新", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-insp-capture-async-"));
  const store = createInspirationStore({ dataDir });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  try {
    store.updateCaptureConfig({ clipboardEnabled: true });
    const captured = await store.capture(
      { source: "clipboard", content: "异步静默归类验收：给 ProjectShow 灵感收件箱增加标签建议。" },
      {
        classify: async () => {
          markStarted();
          await gate;
          return {
            ok: true,
            engine: "local_slm",
            model: "projectshow-qwen3",
            latencyMs: 5,
            title: "异步归类标题",
            tags: ["异步标签"],
            projectId: "",
            stage: "",
          };
        },
      }
    );
    assert.equal(captured.item.classification.status, "pending");
    assert.equal(store.get(captured.item.id).classification.status, "pending");
    await started;
    assert.equal(store.get(captured.item.id).classification.status, "pending");
    release();
    for (let i = 0; i < 100 && store.get(captured.item.id).classification.status === "pending"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const updated = store.get(captured.item.id);
    assert.equal(updated.classification.status, "ready");
    assert.equal(updated.title, "异步归类标题");
    assert.ok(updated.tags.includes("异步标签"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P6.6 本机归类器：休眠态唤醒成功，离线/超时/外接模式零报错降级", async () => {
  const input = {
    source: "clipboard",
    content: "为 ProjectShow 增加灵感快速捕获",
    projects: [{ id: "prj_a", name: "ProjectShow" }],
    stages: [{ projectId: "prj_a", id: "phase_v2_6", title: "阶段 6 · V2.1 智能编排增强" }],
  };
  const base = {
    kind: "local",
    ready: true,
    status: async () => ({ ok: true, status: "sleeping" }),
    chat: async () => ({
      ok: true,
      model: "projectshow-qwen3",
      latencyMs: 12,
      reply: JSON.stringify({
        title: "灵感捕获",
        tags: ["灵感", "交互"],
        projectId: "prj_a",
        stage: "阶段 6",
      }),
      local: { woke: true },
    }),
  };

  const success = await classifyInspirationWithLocalModel({ provider: base, config: {}, input });
  assert.equal(success.ok, true);
  assert.equal(success.engine, "local_slm");
  assert.equal(success.title, "灵感捕获");
  assert.deepEqual(success.tags, ["灵感", "交互"]);
  assert.equal(success.projectId, "prj_a");
  assert.equal(success.stageId, "phase_v2_6");
  assert.equal(success.woke, true);

  const notInstalled = await classifyInspirationWithLocalModel({
    provider: { ...base, ready: false },
    config: {},
    input,
  });
  assert.equal(notInstalled.ok, false);
  assert.equal(notInstalled.reason, "local_model_not_installed");

  const offline = await classifyInspirationWithLocalModel({
    provider: { ...base, status: async () => ({ ok: false, status: "offline" }) },
    config: {},
    input,
  });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, "local_model_offline");

  const timedOut = await classifyInspirationWithLocalModel({
    provider: { ...base, chat: async () => new Promise(() => {}) },
    config: {},
    input,
    timeoutMs: 30,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, "local_model_timeout");

  const external = await classifyInspirationWithLocalModel({
    provider: { kind: "external-api", ready: true },
    config: {},
    input,
  });
  assert.equal(external.ok, false);
  assert.equal(external.reason, "local_model_not_active");
});

test("P6.6 HTTP：捕获鉴权、配置开关、指纹去重、规则降级、任务草稿与忽略归档", async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-insp-capture-repo-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-insp-capture-http-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  const info = await app.start();
  const base = `http://${info.host}:${info.port}`;
  const token = info.token;
  try {
    const project = await apiFetch(base, token, "POST", "/api/projects", {
      name: "InspCaptureProj",
      rootPath: repoDir,
    });
    const projectId = project.data.project.id;

    // 捕获与配置接口均沿用现有主令牌鉴权
    const unauthCapture = await fetch(`${base}/api/inspirations/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "manual", content: "未授权捕获" }),
    });
    assert.equal(unauthCapture.status, 401);
    const unauthConfig = await fetch(`${base}/api/inspirations/capture/config`);
    assert.equal(unauthConfig.status, 401);

    const cfg = await apiFetch(base, token, "GET", "/api/inspirations/capture/config");
    assert.equal(cfg.data.config.clipboardEnabled, false);
    assert.equal(cfg.data.config.enabled, true);

    const blocked = await apiFetch(base, token, "POST", "/api/inspirations/capture", {
      source: "clipboard",
      content: "剪贴板监听关闭时不应写入",
    });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.data.skipped, true);
    assert.equal(blocked.data.reason, "clipboard_capture_disabled");

    const patched = await apiFetch(base, token, "PATCH", "/api/inspirations/capture/config", {
      clipboardEnabled: true,
      silent: false,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.config.clipboardEnabled, true);
    assert.equal(patched.data.config.silent, false);

    const content = "为 InspCaptureProj 增加灵感快速捕获、剪贴板监听和本机小模型离线降级测试";
    const captured = await apiFetch(base, token, "POST", "/api/inspirations/capture", {
      source: "clipboard",
      content,
      waitForClassification: true,
    });
    assert.equal(captured.status, 201);
    assert.equal(captured.data.skipped, false);
    assert.equal(captured.data.item.source, "clipboard");
    assert.equal(captured.data.item.capture.redacted, false);
    assert.equal(captured.data.item.classification.status, "fallback");
    assert.equal(captured.data.item.classification.engine, "local_rules");
    assert.equal(captured.data.item.classification.reason, "local_model_not_installed");
    assert.equal(captured.data.item.classification.projectId, projectId);
    assert.ok(captured.data.item.tags.includes("灵感"));
    assert.equal(captured.data.pendingCount, 1);
    const capturedId = captured.data.item.id;

    // 再次快速捕获同内容：命中指纹，不新增灵感
    const duplicate = await apiFetch(base, token, "POST", "/api/inspirations/capture", {
      source: "clipboard",
      content,
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.data.deduped, true);
    assert.equal(duplicate.data.item.id, capturedId);

    const list = await apiFetch(base, token, "GET", "/api/inspirations");
    assert.equal(list.data.captureConfig.clipboardEnabled, true);
    assert.equal(list.data.items.length, 1);

    // 密钥模式直接跳过；混合文本脱敏后保留正文
    const secretSkip = await apiFetch(base, token, "POST", "/api/inspirations/capture", {
      source: "manual",
      content: "sk-test-1234567890abcdef",
    });
    assert.equal(secretSkip.status, 200);
    assert.equal(secretSkip.data.skipped, true);
    const redacted = await apiFetch(base, token, "POST", "/api/inspirations/capture", {
      source: "manual",
      content: "请保留这段说明，测试密钥是 sk-test-1234567890abcdef，接口继续完善。",
      waitForClassification: true,
    });
    assert.equal(redacted.status, 201);
    assert.equal(redacted.data.item.capture.redacted, true);
    assert.ok(!redacted.data.item.rawContent.includes("sk-test-1234567890abcdef"));

    // 一键转为任务草稿：创建 draft 任务并把灵感归入已处理
    const draft = await apiFetch(base, token, "POST", `/api/inspirations/${capturedId}/task-draft`, {
      projectId,
    });
    assert.equal(draft.status, 201);
    assert.equal(draft.data.task.status, "draft");
    assert.equal(draft.data.item.status, "dispatched");
    assert.equal(draft.data.item.dispatchedTo.targetType, "task_draft");
    assert.equal(draft.data.pendingCount, 1);
    const tasks = await apiFetch(base, token, "GET", `/api/projects/${projectId}/tasks`);
    assert.ok(tasks.data.tasks.some((t) => t.id === draft.data.task.id));

    // 忽略：归档并移出待完善列表
    const ignored = await apiFetch(base, token, "POST", `/api/inspirations/${redacted.data.item.id}/ignore`, {});
    assert.equal(ignored.status, 200);
    assert.equal(ignored.data.item.status, "archived");
    assert.equal(ignored.data.pendingCount, 0);
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P6.6 前端灵感面板与 macOS 宿主捕获桥接契约", () => {
  assert.equal(formatInspirationSource("hotkey"), "热键");
  assert.equal(formatInspirationSource("clipboard"), "剪贴板");
  assert.equal(formatInspirationSource("manual"), "手动");
  assert.equal(formatInspirationSource("unknown"), "");
  assert.match(formatInspirationClassification({ status: "pending" }), /归类中/);
  assert.match(formatInspirationClassification({ status: "ready", engine: "local_slm", latencyMs: 12 }), /本机模型归类/);
  assert.match(formatInspirationClassification({ status: "fallback" }), /规则归类.*降级/);

  const ui = fs.readFileSync(new URL("../web/console/inspirations.js", import.meta.url), "utf8");
  for (const token of [
    "btn-insp-capture-toggle",
    "btn-insp-clipboard-toggle",
    "btn-insp-quick-draft",
    "btn-insp-ignore",
    "/api/inspirations/capture/config",
    "/api/inspirations/capture",
    "/task-draft",
    "/ignore",
    "后台捕获：已开启",
    "后台捕获：已暂停",
    "剪贴板监听",
    "转为任务草稿",
    "建议工程",
    "建议阶段",
    "自动标签",
  ]) {
    assert.ok(ui.includes(token), `inspirations.js missing ${token}`);
  }

  const host = fs.readFileSync(new URL("../hosts/mac/InspirationCapture.swift", import.meta.url), "utf8");
  for (const token of [
    "RegisterEventHotKey",
    "NSPasteboard",
    "ConcealedType",
    "api/inspirations/capture",
    "api/inspirations/capture/config",
    "data/.token",
    "containsSensitiveContent",
    "selectedText",
    "source: \"hotkey\"",
    "source: \"clipboard\"",
  ]) {
    assert.ok(host.includes(token), `InspirationCapture.swift missing ${token}`);
  }
  const hostMain = fs.readFileSync(new URL("../hosts/mac/ProjectShowHost.swift", import.meta.url), "utf8");
  assert.ok(hostMain.includes("InspirationCaptureBridge"));
  assert.ok(hostMain.includes("inspiration_capture_refresh"));
  assert.ok(hostMain.includes("--capture-selftest"));
  const build = fs.readFileSync(new URL("../hosts/mac/build.sh", import.meta.url), "utf8");
  assert.ok(build.includes("InspirationCapture.swift"));
  assert.ok(build.includes("-framework Carbon"));
  assert.ok(build.includes("--capture-selftest"));
});
