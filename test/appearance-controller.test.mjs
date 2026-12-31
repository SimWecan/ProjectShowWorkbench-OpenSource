import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { createAppearanceController } from "../web/appearance-controller.js";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE,
} from "../web/appearance.js";

function fakeRoot() {
  return {
    dataset: {},
    style: { colorScheme: "", setProperty() {} },
    removeAttribute(name) { if (name === "data-theme") delete this.dataset.theme; },
  };
}
function fakeStorage(initial) {
  const values = new Map();
  if (initial !== null) values.set(APPEARANCE_STORAGE_KEY, initial);
  return {
    values,
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

test("本地新值不被较晚 GET 覆盖，更新防抖且只 POST appearance", async () => {
  const stored = JSON.stringify({ colors: { accent: "#112233" } });
  let resolveGet;
  const requests = [];
  const controller = createAppearanceController({
    root: fakeRoot(),
    storage: fakeStorage(stored),
    debounceMs: 5,
    fetchImpl(url, options) {
      requests.push({ url, options });
      if (!options) return new Promise((resolve) => { resolveGet = resolve; });
      return Promise.resolve({ ok: true });
    },
  });
  controller.update({ radii: { controls: 0 } });
  controller.update({ radii: { controls: 2 } });
  resolveGet({ ok: true, json: async () => ({ layout: { appearance: { colors: { accent: "#FFFFFF" } } } }) });
  await controller.ready;
  await controller.flush();
  assert.equal(controller.current.colors.accent, "#112233");
  assert.equal(controller.current.radii.controls, 2);
  const posts = requests.filter((item) => item.options?.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(posts[0].options.body)), ["appearance"]);
});

test("最新同步失败提供本机反馈，旧请求不得覆盖状态", async () => {
  const states = [];
  const pending = [];
  const controller = createAppearanceController({
    root: fakeRoot(), storage: fakeStorage(null), debounceMs: 0,
    onStatus: (message) => states.push(message),
    fetchImpl(url, options) {
      if (!options) return Promise.resolve({ ok: true, json: async () => ({ layout: {} }) });
      return new Promise((_resolve, reject) => pending.push(reject));
    },
  });
  await controller.ready;
  controller.update({ colors: { accent: "#111111" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.update({ colors: { accent: "#222222" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  pending[1](new Error("offline"));
  await new Promise((resolve) => setImmediate(resolve));
  pending[0](new Error("old offline"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(states.at(-1), "外观已更新（仅在本机生效）");
});

test("reset 恢复完整默认值，SSE 应用只存储不 POST", async () => {
  const posts = [];
  const storage = fakeStorage(null);
  const controller = createAppearanceController({
    root: fakeRoot(), storage, debounceMs: 50,
    fetchImpl(url, options) {
      if (options?.method === "POST") posts.push(options);
      return Promise.resolve({ ok: true, json: async () => ({ layout: {} }) });
    },
  });
  await controller.ready;
  controller.update({ colors: { accent: "#010203" } });
  controller.applyRemote({ colors: { accent: "#A1B2C3" } });
  assert.equal(controller.current.colors.accent, "#A1B2C3");
  assert.equal(posts.length, 0);
  controller.reset();
  assert.deepEqual(controller.current, DEFAULT_APPEARANCE);
  assert.equal(JSON.parse(storage.values.get(APPEARANCE_STORAGE_KEY)).colors.accent, DEFAULT_APPEARANCE.colors.accent);
});

test("控制器模块经公开路由提供且带 JavaScript Content-Type", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-appearance-controller-route-"));
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/web/appearance-controller.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /javascript/);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
