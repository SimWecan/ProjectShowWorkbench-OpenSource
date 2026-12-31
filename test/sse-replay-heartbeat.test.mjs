import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as tick } from "node:timers/promises";
import { createStreamHub } from "../server/core/stream-hub.mjs";
import { createApp } from "../server/app.mjs";
import { createSseClient } from "../web/console/sse-client.js";

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-sse-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function parse(frame) {
  const lines = frame.split("\n");
  const field = key => lines.find(line => line.startsWith(key + ": ")).slice(key.length + 2);
  const id = Number(field("id"));
  assert.ok(Number.isSafeInteger(id) && id > 0);
  return { id, name: field("event"), data: JSON.parse(field("data")) };
}

function attach(hub, cursor, block = false) {
  const frames = [];
  const req = Object.assign(new EventEmitter(), { url: "/stream", headers: {} });
  if (cursor != null) req.headers["last-event-id"] = String(cursor);
  const res = Object.assign(new EventEmitter(), {
    writeHead(status) { assert.equal(status, 200); },
    write(data) { frames.push(parse(data)); return !(block && frames.length === 1); },
    end() { this.emit("close"); },
  });
  hub.attach(req, res, { client: frames.length });
  return { frames, res };
}

test("15 second heartbeat has a SQLite ID and carries current dispatch and progress", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const getProgress = () => ({ activeDispatches: [{ dispatchId: "attempt" }], progress: { done: 1, total: 3 } });
  const hub = createStreamHub({ getProgress });
  t.after(() => hub.closeAll());
  const { frames, res } = attach(hub);
  t.mock.timers.tick(14999);
  assert.equal(frames.length, 1);
  t.mock.timers.tick(1);
  const beat = frames.at(-1);
  assert.equal(beat.name, "heartbeat");
  assert.ok(beat.id > frames[0].id && Date.parse(beat.data.ts));
  assert.deepEqual(beat.data.activeDispatches, getProgress().activeDispatches);
  assert.deepEqual(beat.data.progress, getProgress().progress);
  res.end();
  assert.equal(hub.size(), 0);
  t.mock.timers.tick(15000);
  assert.equal(frames.length, 2);
});

test("backpressure, multi-page replay and writes during catch-up preserve exact order", async t => {
  const hub = createStreamHub();
  t.after(() => hub.closeAll());
  const start = attach(hub);
  const cursor = start.frames[0].id;
  start.res.end();
  for (let i = 0; i < 150; i++) hub.broadcast("task.updated", { i });
  const slow = attach(hub, cursor, true);
  const fast = attach(hub);
  hub.broadcast("task.updated", { i: 150 });
  assert.equal(slow.frames.length, 1);
  assert.deepEqual(fast.frames.map(r => r.name), ["hello", "task.updated"]);
  slow.res.emit("drain");
  for (let i = 0; i < 8; i++) await tick();
  const received = slow.frames.filter(f => f.name === "task.updated");
  assert.deepEqual(received.map(f => f.data.i), Array.from({ length: 151 }, (_, i) => i));
  assert.equal(slow.frames.filter(f => f.name === "hello").length, 1);
  assert.ok(slow.frames.every((f, i, a) => i === 0 || f.id > a[i - 1].id));
  const resumed = attach(hub, received[148].id);
  assert.deepEqual(resumed.frames.slice(0, -1), received.slice(149));
  assert.equal(resumed.frames.at(-1).name, "hello");
});

test("SQLite persists offline broadcasts across restarts and excludes credentials and private hello data", t => {
  const dbPath = path.join(temp(t), "events.sqlite");
  const first = createStreamHub({ dbPath });
  const start = attach(first);
  const cursor = start.frames[0].id;
  start.res.end();
  const port = { port: 8808, previousPort: 8807, signature: "signed-value" };
  const portId = first.broadcast("server.port_changed", port);
  const value = "sk-" + "x".repeat(32);
  first.broadcast("chat.message", { content: value, nested: { apiKey: value } });
  first.closeAll();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare("SELECT id, data FROM sse_events ORDER BY id").all();
  db.close();
  assert.equal(rows[0].data, "null");
  assert.equal(rows[1].id, portId);
  assert.equal(JSON.stringify(rows).includes(value), false);
  const second = createStreamHub({ dbPath });
  t.after(() => second.closeAll());
  const { frames } = attach(second, cursor);
  assert.deepEqual(frames[0], { id: portId, name: "server.port_changed", data: port });
  assert.deepEqual(frames[1].data.nested, {});
  assert.equal(frames[1].data.content, "[REDACTED]");
  assert.ok(frames[2].id > rows.at(-1).id);
});

async function connect(url, token, since, query = "") {
  const headers = { "x-ps-token": token };
  if (since != null) headers["Last-Event-ID"] = String(since);
  const response = await fetch(url + "/stream" + query, { headers, signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  async function next() {
    while (!pending.includes("\n\n")) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      pending += value;
    }
    const split = pending.indexOf("\n\n");
    const event = parse(pending.slice(0, split));
    pending = pending.slice(split + 2);
    return event;
  }
  return { next, close: () => reader.cancel() };
}

test("authenticated SSE replays offline updates and dispatch.lost after a real app restart", async t => {
  const dir = temp(t);
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "note.md"), "base");
  const open = () => createApp({ port: 0, dataDir: path.join(dir, "data"), dryRunLaunch: true });
  let app = open();
  t.after(async () => { await app.stop(); });
  const info = await app.start();
  const base = "http://127.0.0.1:" + info.port;
  assert.equal((await fetch(base + "/stream?lastEventId=0")).status, 401);
  for (const invalid of ["-1", "1.5", "9007199254740992", "1 OR 1"]) {
    const invalidRes = await fetch(base + "/stream", { headers: { "x-ps-token": info.token, "Last-Event-ID": invalid } });
    assert.equal(invalidRes.status, 400);
  }
  const initial = await connect(base, info.token);
  const hello = await initial.next();
  assert.equal(hello.name, "hello");
  await initial.close();
  const o = app.orchestrator;
  o.registerProject({ id: "p", name: "Project", rootPath: root });
  const task = o.createTask("p", { id: "t", kind: "creative", title: "write", status: "ready" });
  const resumed = await connect(base, info.token, null, "?lastEventId=" + hello.id);
  const registered = await resumed.next();
  assert.equal(registered.name, "project.registered");
  await resumed.close();
  const retry = await connect(base, info.token, registered.id, "?lastEventId=0");
  assert.equal((await retry.next()).name, "task.created");
  assert.equal((await retry.next()).name, "hello");
  await retry.close();
  o.dispatchWorktreeRun("t", { clientId: "local" });
  const dispatchId = task.supervision.attemptId;
  const live = await connect(base, info.token);
  const before = await live.next();
  assert.equal(before.data.activeDispatches[0].dispatchId, dispatchId);
  assert.equal(before.data.progress.running, 1);
  await live.close();
  await app.stop();
  app = open();
  const restarted = await app.start();
  const after = await connect("http://127.0.0.1:" + restarted.port, restarted.token, before.id);
  const events = [];
  do { events.push(await after.next()); } while (events.at(-1).name !== "hello");
  await after.close();
  assert.deepEqual(events.filter(e => e.name === "dispatch.lost").map(e => e.data.dispatchId), [dispatchId]);
  assert.deepEqual(events.at(-1).data.activeDispatches, []);
  assert.ok(events.every(e => e.id > before.id));
});

test("browser persists a tab cursor, deduplicates retries and refreshes on heartbeat and lost dispatch", () => {
  const saved = new Map();
  const storage = { getItem: k => saved.get(k), setItem: (k, v) => saved.set(k, v) };
  let connection;
  class Source extends EventEmitter {
    constructor(url) { super(); this.url = url; connection = this; }
    close() { this.closed = true; }
    addEventListener(name, fn) { this.on(name, fn); }
    send(name, id, data = {}) { this.emit(name, { lastEventId: String(id), data: JSON.stringify(data) }); }
  }
  let calls = 0, refreshes = 0;
  const badge = { classList: { add() {}, remove() {} } };
  const open = () => createSseClient({ Source, badge, storage, onReconnect: () => refreshes++ });
  const client = open();
  assert.equal(connection.url, "/stream");
  assert.equal(client.coveredBy(2), false);
  client.addEventListener("task.updated", () => calls++);
  connection.send("hello", 1);
  connection.send("task.updated", 2);
  connection.send("task.updated", 2);
  assert.equal(calls, 1);
  assert.equal(client.coveredBy(1), false);
  assert.equal(client.coveredBy(2), true);
  assert.equal(client.coveredBy(undefined), false);
  connection.send("heartbeat", 3, { activeDispatches: [], progress: { done: 1, total: 2, pendingReview: 1 } });
  assert.match(badge.title, /1\/2/);
  assert.equal(client.coveredBy(2), false);
  connection.send("dispatch.lost", 4);
  connection.onerror();
  connection.send("hello", 5);
  assert.equal(refreshes, 2);
  client.close();
  assert.ok(connection.closed);
  open().close();
  assert.equal(connection.url, "/stream?lastEventId=5");
});

test("live port migrations do not redirect reconnecting clients to retired endpoints", t => {
  const hub = createStreamHub();
  t.after(() => hub.closeAll());
  const live = attach(hub);
  const cursor = live.frames[0].id;
  hub.broadcast("runtime.port_migrated", { activePort: 8101 });
  hub.broadcast("task.updated", { id: "a" });
  const resumed = attach(hub, cursor);
  hub.broadcast("runtime.port_migrated", { activePort: 8102 });
  assert.deepEqual(live.frames.map(f => f.name), ["hello", "runtime.port_migrated", "task.updated", "runtime.port_migrated"]);
  assert.deepEqual(resumed.frames.map(f => f.name), ["task.updated", "hello", "runtime.port_migrated"]);
  assert.equal(resumed.frames.at(-1).data.activePort, 8102);
});
