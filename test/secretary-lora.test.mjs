import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { LocalSlmProvider } from "../server/secretary/local-slm.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lora-"));
  const dir = path.join(root, "data/local-slm");
  fs.mkdirSync(path.join(dir, "runtime"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".api-key"), "fixture");
  fs.writeFileSync(path.join(dir, "Qwen3-1.7B-Q4_K_M.gguf"), "GGUFbase");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { dir, root };
}

test("T9 launcher keeps 4K single-slot settings and accepts just one local GGUF", {
  skip: process.platform === "win32",
}, t => {
  const { root, dir } = fixture(t);
  const name = "适配器 v2.gguf";
  fs.writeFileSync(path.join(dir, name), "GGUFfixture");
  fs.writeFileSync(path.join(dir, "wrong.gguf"), "bad");
  fs.writeFileSync(path.join(root, "outside.gguf"), "GGUFoutside");
  fs.symlinkSync(path.join(root, "outside.gguf"), path.join(dir, "link.gguf"));
  fs.writeFileSync(path.join(dir, "runtime/llama-server"), '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  fs.mkdirSync(path.join(root, "scripts"));
  fs.copyFileSync("scripts/start-local-slm.sh", path.join(root, "scripts/start-local-slm.sh"));
  const run = (value, ...args) => spawnSync("bash", ["scripts/start-local-slm.sh", ...args], {
    env: { HOME: root, PATH: "/usr/bin:/bin", PROJECTSHOW_SLM_LORA: value }, cwd: root, encoding: "utf8",
  });
  const result = run(name);
  assert.equal(result.status, 0, result.stderr);
  const args = result.stdout.trim().split("\n");
  for (const [flag, value] of [["--ctx-size", "4096"], ["--parallel", "1"], ["--host", "127.0.0.1"],
    ["--lora", fs.realpathSync(path.join(dir, name))]]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
  assert.equal(args.filter(x => x === "--lora").length, 1);
  assert.ok(args.includes("--offline"));
  assert.doesNotMatch(run("").stdout, /--lora/);
  assert.doesNotMatch(run(name, "--base").stdout, /--lora/);
  for (const bad of ["link.gguf", "../../outside.gguf", "wrong.gguf", "missing.gguf", "a,b.gguf",
    "Qwen3-1.7B-Q4_K_M.gguf", "--help"]) {
    assert.equal(run(bad).status, 2);
  }
  fs.writeFileSync(path.join(dir, ".lora-base"), "base\n");
  assert.doesNotMatch(run(name).stdout, /--lora/);
  assert.match(run("", "--lora", name).stdout, /--lora/);
});

function mockServer(t) {
  const { dir, root } = fixture(t);
  const provider = new LocalSlmProvider({ dataDir: path.join(root, "data"), loraPath: "candidate.gguf",
    keepaliveEnabled: false, readRss: async () => 1000 });
  t.after(() => provider.dispose());
  const state = { dir, provider, writes: [], scale: 1, routes: [] };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, "127.0.0.1");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, "Bearer fixture");
    state.routes.push(pathname);
    if (pathname === "/props") return Response.json({
      model_alias: "projectshow-qwen3", total_slots: 1, is_sleeping: !!state.sleeping,
      default_generation_settings: { n_ctx: state.context || 4096 },
    });
    if (pathname === "/apply-template") return Response.json({ prompt: "test" });
    if (pathname === "/completion") {
      state.generationScale = state.scale;
      return Response.json({ content: "{}", tokens_predicted: 2 });
    }
    if (pathname === "/tokenize") {
      state.sleeping = false;
      return Response.json({ tokens: [1] });
    }
    if (pathname === "/health") return Response.json({ status: state.unhealthy && state.scale ? "error" : "ok" });
    assert.equal(pathname, "/lora-adapters");
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      state.writes.push(body);
      assert.equal(body.length, 1);
      assert.equal(body[0].id, 0);
      if (!state.ignore) state.scale = body[0].scale;
      return Response.json({ success: true });
    }
    return Response.json(state.rows || [{ id: 0, scale: state.scale, path: "/private/candidate.gguf" }]);
  });
  return state;
}

test("T9 rollback is persistent, verified and reversible without reporting private paths", async t => {
  const m = mockServer(t);
  const marker = path.join(m.dir, ".lora-base");
  assert.equal((await m.provider.setLoraEnabled(false)).mode, "base");
  assert.ok(fs.existsSync(marker));
  assert.deepEqual((await m.provider.status()).lora, { mode: "base", degraded: false });
  assert.equal((await m.provider.setLoraEnabled(true)).mode, "lora");
  assert.deepEqual(m.writes, [[{ id: 0, scale: 0 }], [{ id: 0, scale: 1 }]]);
  assert.equal(fs.existsSync(marker), false);
  assert.doesNotMatch(JSON.stringify(await m.provider.status()), /candidate|private|fixture/);
});

test("T9 sleeping probes are passive and unhealthy LoRA falls back on explicit wake", async t => {
  const m = mockServer(t);
  m.sleeping = m.unhealthy = true;
  assert.equal((await m.provider.status()).sleeping, true);
  assert.deepEqual(m.routes, ["/props"]);
  const result = await m.provider.probeHandshake();
  assert.equal(result.ok, true);
  assert.deepEqual(result.lora, { mode: "base", degraded: true });
  assert.equal(m.scale, 0);
  assert.equal((await m.provider.status()).lora.degraded, true);
  assert.deepEqual(m.writes, [[{ id: 0, scale: 0 }]]);
});

test("T9 the first inference after sleep checks health before generating", async t => {
  const m = mockServer(t);
  m.sleeping = m.unhealthy = true;
  const result = await m.provider.chat({}, {
    systemPrompt: "test", messages: [{ role: "user", content: "hello" }],
    schema: { type: "object", properties: {}, required: [] },
  });
  assert.equal(result.ok, true);
  assert.equal(m.generationScale, 0);
  assert.equal(m.routes.filter(x => x === "/completion").length, 1);
});

test("T9 failed enable restores scale zero and never reports unverified success", async t => {
  const m = mockServer(t);
  m.scale = 0;
  m.unhealthy = true;
  await assert.rejects(m.provider.setLoraEnabled(true), /健康检查/);
  assert.equal(m.scale, 0);
  assert.deepEqual(m.writes, [[{ id: 0, scale: 1 }], [{ id: 0, scale: 0 }]]);
  m.ignore = true;
  m.scale = 1;
  await assert.rejects(m.provider.setLoraEnabled(false), /核验失败/);
});

test("T9 wrong context, missing or ambiguous adapters fail closed before mutation", async t => {
  const m = mockServer(t);
  m.context = 8192;
  await assert.rejects(m.provider.setLoraEnabled(false), /4096/);
  m.context = 4096;
  m.rows = [];
  await assert.rejects(m.provider.setLoraEnabled(true), /未加载/);
  m.rows = [{ id: 0, scale: 1 }, { id: 1, scale: 0 }];
  await assert.rejects(m.provider.setLoraEnabled(false), /单适配器/);
  assert.deepEqual(m.writes, []);
});

test("T9 managed startup retries base once, shares concurrent launches and persists failure", {
  skip: process.platform === "win32",
}, async t => {
  const { root, dir } = fixture(t);
  fs.cpSync("server", path.join(root, "server"), { recursive: true });
  fs.mkdirSync(path.join(root, "scripts"));
  fs.copyFileSync("scripts/start-local-slm.sh", path.join(root, "scripts/start-local-slm.sh"));
  fs.writeFileSync(path.join(dir, "bad.gguf"), "GGUFbad");
  // The failed adapter process exits before readiness. The base stand-in lives
  // only while its temporary directory exists and never binds a port.
  fs.writeFileSync(path.join(dir, "runtime/llama-server"), [
    "#!/bin/bash",
    'if [[ " $* " == *" --lora "* ]]; then echo lora >> starts; exit 1; fi',
    "echo base >> starts",
    "for i in {1..100}; do [[ -f starts ]] || exit; sleep .05; done",
  ].join("\n"), { mode: 0o700 });
  const starts = path.join(dir, "starts");
  const { LocalSlmProvider: Provider } = await import(pathToFileURL(path.join(root, "server/secretary/local-slm.mjs")));
  const provider = new Provider({ dataDir: path.join(root, "data"), loraPath: "bad.gguf", keepaliveEnabled: false });
  t.after(() => provider.dispose());
  assert.ok(provider.managed);
  t.mock.method(globalThis, "fetch", async url => {
    if (!fs.existsSync(starts) || !fs.readFileSync(starts, "utf8").includes("base")) {
      throw new Error("offline", { cause: { code: "ECONNREFUSED" } });
    }
    switch (new URL(url).pathname) {
      case "/props": return Response.json({ model_alias: "projectshow-qwen3", is_sleeping: false,
        total_slots: 1, default_generation_settings: { n_ctx: 4096 } });
      case "/health": return Response.json({ status: "ok" });
      case "/lora-adapters": return Response.json([]);
      default: assert.fail("unexpected endpoint");
    }
  });
  const results = await Promise.all([provider.probeHandshake(), provider.probeHandshake()]);
  for (const result of results) {
    assert.ok(result.ok);
    assert.deepEqual(result.lora, { mode: "base", degraded: true });
  }
  assert.equal(fs.readFileSync(starts, "utf8"), "lora\nbase\n");
  assert.equal(fs.readFileSync(path.join(dir, ".lora-base"), "utf8").trim(), "fallback");
});
