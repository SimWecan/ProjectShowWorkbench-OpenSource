import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { DEFAULT_APPEARANCE } from "../web/appearance.js";

async function request(base, token, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "x-ps-token": token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test("布局 API 校验 appearance、原子落盘并在重启后保留", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-appearance-api-"));
  let app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  let info = await app.start();
  try {
    let response = await request(`http://127.0.0.1:${info.port}`, info.token, "POST", "/api/ui/layout", {
      appearance: { colors: { accent: "#a1b2c3" }, fontSizes: { code: 18 }, radii: { controls: 0 } },
      arbitraryField: "drop",
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.layout.appearance.colors.accent, "#A1B2C3");
    assert.equal(response.data.layout.appearance.fontSizes.code, 18);
    assert.equal(response.data.layout.appearance.radii.controls, 0);
    assert.equal(response.data.layout.theme, undefined);
    assert.equal(response.data.layout.arbitraryField, undefined);

    response = await request(`http://127.0.0.1:${info.port}`, info.token, "POST", "/api/ui/layout", {
      appearance: { colors: { accent: "url(javascript:alert(1))" }, fontSizes: { code: 99 }, evil: true },
    });
    assert.equal(response.data.layout.appearance.colors.accent, "#A1B2C3");
    assert.equal(response.data.layout.appearance.fontSizes.code, 18);
    assert.equal(Object.hasOwn(response.data.layout.appearance, "evil"), false);
    await app.stop();

    app = createApp({ port: 0, dataDir, dryRunLaunch: true });
    info = await app.start();
    response = await request(`http://127.0.0.1:${info.port}`, info.token, "GET", "/api/ui/layout");
    assert.equal(response.data.layout.appearance.colors.accent, "#A1B2C3");
    assert.equal(response.data.layout.appearance.fontSizes.code, 18);
    assert.equal(response.data.layout.appearance.colors.background, DEFAULT_APPEARANCE.colors.background);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, "ui-state.json"), "utf8"));
    assert.equal(disk.theme, undefined);
    assert.equal(disk.arbitraryField, undefined);
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("共享模块由精确公开路由提供，旧主题预览不公开", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-appearance-route-"));
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const response = await fetch(`http://127.0.0.1:${info.port}/web/appearance.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /javascript/);
    assert.equal((await fetch(`http://127.0.0.1:${info.port}/web/theme-preview.html`)).status, 404);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
