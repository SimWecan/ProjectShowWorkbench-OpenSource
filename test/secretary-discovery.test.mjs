import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import {
  detectProviderFromApiKey,
  discoverApiProvider,
  probeProviderOrder,
} from "../server/orchestrator/adapters/api-client.mjs";

async function startMock({ modelsOk = true, pingStatus = 200, models = ["gpt-test-chat", "text-embedding-3-small"] } = {}) {
  const state = { modelsHits: 0, chatHits: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      state.modelsHits += 1;
      if (!modelsOk) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model" })) }));
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/chat/completions")) {
      state.chatHits += 1;
      if (pingStatus !== 200) {
        res.writeHead(pingStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl_discovery_test",
        model: "gpt-test-chat",
        choices: [{ index: 0, message: { role: "assistant", content: "pong" } }],
      }));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("从 API Key 强特征识别厂商，并给自动探测排序", () => {
  assert.equal(detectProviderFromApiKey("AIzaSyA1234567890abcdefghijk"), "gemini");
  assert.equal(detectProviderFromApiKey("sk-proj-1234567890abcdefghij"), "chatgpt");
  assert.equal(detectProviderFromApiKey("sk-ant-1234567890abcdefghij"), "");
  assert.equal(detectProviderFromApiKey("sk-or-v1-1234567890abcdefghij"), "custom");
  assert.equal(detectProviderFromApiKey("sk-1234567890abcdefghij"), "");

  const generic = probeProviderOrder({ apiKey: "sk-1234567890abcdefghij", provider: "kimi" });
  assert.equal(generic[0], "kimi");
  assert.ok(generic.includes("deepseek") && generic.includes("chatgpt"));
  assert.deepEqual(probeProviderOrder({ apiKey: "AIzaSyA1234567890abcdefghijk" }), ["gemini"]);
  assert.deepEqual(probeProviderOrder({ apiKey: "sk-proj-1234567890abcdefghij" }), ["chatgpt"]);
});

test("auto discovery probes candidates in order, stops at first success, and filters non-chat models", async () => {
  const bad = await startMock({ modelsOk: false });
  const good = await startMock({ modelsOk: true });
  try {
    const result = await discoverApiProvider({
      apiKey: "sk-test-discovery-secret-123456",
      candidates: [
        { provider: "deepseek", baseUrl: `${bad.base}/v1` },
        { provider: "chatgpt", baseUrl: `${good.base}/v1` },
        { provider: "kimi", baseUrl: `${good.base}/v1` },
      ],
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider, "chatgpt");
    assert.equal(result.baseUrl, `${good.base}/v1`);
    assert.equal(result.tried.length, 2, "命中后不应再探测后续厂商");
    assert.equal(result.tried[0].ok, false);
    assert.equal(result.tried[1].ok, true);
    assert.ok(result.models.some((m) => m.id === "gpt-test-chat"));
    assert.ok(!result.models.some((m) => m.id === "text-embedding-3-small"), "非对话模型应被过滤");
    assert.ok(result.models.some((m) => m.id === "gpt-5.4"), "内置推荐模型应保留在候选列表");
    assert.equal(result.remoteCount, 1);
    assert.equal(result.totalRemoteCount, 2);
    assert.ok(result.recommendedModel);
    assert.ok(!JSON.stringify(result).includes("sk-test-discovery-secret-123456"), "响应绝不可回显 API Key");
  } finally {
    await bad.close();
    await good.close();
  }
});

test("custom base URL uses the explicit endpoint and reports failure honestly", async () => {
  const good = await startMock({ modelsOk: true });
  const bad = await startMock({ modelsOk: false });
  try {
    const custom = await discoverApiProvider({
      apiKey: "sk-custom-secret-123456",
      provider: "custom",
      baseUrl: `${good.base}/v1`,
      timeoutMs: 3000,
    });
    assert.equal(custom.ok, true);
    assert.equal(custom.provider, "custom");
    assert.equal(custom.baseUrl, `${good.base}/v1`);

    const failed = await discoverApiProvider({
      apiKey: "sk-custom-secret-123456",
      candidates: [{ provider: "deepseek", baseUrl: `${bad.base}/v1` }],
      timeoutMs: 3000,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.tried.length, 1);
    assert.match(failed.error, /未能识别/);

    const noKey = await discoverApiProvider({ candidates: [{ provider: "deepseek", baseUrl: `${bad.base}/v1` }] });
    assert.equal(noKey.ok, false);

    const anthropic = await discoverApiProvider({
      apiKey: "sk-ant-api03-1234567890abcdef",
      candidates: [{ provider: "deepseek", baseUrl: `${bad.base}/v1` }],
    });
    assert.equal(anthropic.ok, false);
    assert.deepEqual(anthropic.tried, [], "明确属于未支持厂商的 Key 不应再发往其它厂商探测");
  } finally {
    await good.close();
    await bad.close();
  }
});

test("secretary discover/test routes work without persisting the API key or config", async () => {
  const good = await startMock({ modelsOk: true });
  const failPing = await startMock({ modelsOk: true, pingStatus: 404 });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-discovery-"));
  const app = createSecretaryApp({ port: 0, dataDir, dryRunLaunch: true }, "external-api");
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;
  const api = async (method, pathname, body = null) => {
    const headers = { "x-ps-token": info.token };
    if (body !== null) headers["Content-Type"] = "application/json";
    const resp = await fetch(`${base}${pathname}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    return { status: resp.status, data: await resp.json() };
  };
  try {
    const discover = await api("POST", "/api/secretary/discover", {
      apiKey: "sk-route-secret-123456",
      provider: "chatgpt",
      baseUrl: `${good.base}/v1`,
    });
    assert.equal(discover.status, 200);
    assert.equal(discover.data.ok, true);
    assert.equal(discover.data.provider, "chatgpt");

    const cfgAfterDiscover = await api("GET", "/api/secretary/config");
    assert.equal(cfgAfterDiscover.data.config.hasApiKey, false, "自动识别不得持久化 API Key");
    assert.notEqual(cfgAfterDiscover.data.config.provider, "chatgpt", "自动识别不得覆盖已存厂商");

    const testOk = await api("POST", "/api/secretary/test", {
      provider: "chatgpt",
      baseUrl: `${good.base}/v1`,
      model: "gpt-test-chat",
      apiKey: "sk-route-secret-123456",
    });
    assert.equal(testOk.status, 200);
    assert.equal(testOk.data.handshake.ok, true);
    assert.equal(testOk.data.model, "gpt-test-chat");

    const cfgAfterTest = await api("GET", "/api/secretary/config");
    assert.equal(cfgAfterTest.data.config.hasApiKey, false, "连接测试不得持久化 API Key");

    const testFail = await api("POST", "/api/secretary/test", {
      provider: "chatgpt",
      baseUrl: `${failPing.base}/v1`,
      model: "missing-model",
      apiKey: "sk-route-secret-123456",
    });
    assert.equal(testFail.status, 200);
    assert.equal(testFail.data.handshake.ok, false);
    assert.equal(testFail.data.handshake.status, "model_not_found");

    const noKey = await api("POST", "/api/secretary/test", {
      provider: "chatgpt",
      baseUrl: `${good.base}/v1`,
      model: "gpt-test-chat",
    });
    assert.equal(noKey.status, 200);
    assert.equal(noKey.data.handshake.ok, false);
    assert.equal(noKey.data.handshake.status, "auth_missing");

    assert.ok(!JSON.stringify({ discover, testOk, testFail }).includes("sk-route-secret-123456"));
  } finally {
    await app.stop();
    await good.close();
    await failPing.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("secretary settings UI wires auto-detect, model selection and connection test", () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const main = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  assert.match(html, /id="btn-sec-detect"/);
  assert.match(html, /id="btn-sec-test"/);
  assert.match(html, /id="sec-apikey"[^>]*placeholder="[^"]*自动识别/);
  assert.match(main, /\/api\/secretary\/discover/);
  assert.match(main, /\/api\/secretary\/test/);
  assert.match(main, /function detectSecretaryProvider\(/);
  assert.match(main, /function testSecretaryConnection\(/);
  assert.match(main, /addEventListener\("paste"/);
  const presetHandler = main.indexOf('document.getElementById("sec-model-preset")?.addEventListener("change"');
  assert.ok(presetHandler >= 0);
  assert.ok(main.slice(presetHandler, presetHandler + 420).includes("testSecretaryConnection()"));
});
