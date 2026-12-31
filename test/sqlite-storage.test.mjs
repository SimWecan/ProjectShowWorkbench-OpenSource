import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createSqliteStorage } from "../server/orchestrator/sqlite-storage.mjs";

const scope = { projectId: "p", taskId: "t", runId: "run_01" };
const ts = "2026-01-01T00:00:00.000Z";
const names = ["dispatches", "events", "runs", "snapshots", "war_room_messages"];

function fixture(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-sqlite-"));
  const store = createSqliteStorage(dir, options);
  const peer = new DatabaseSync(store.dbPath);
  t.after(() => {
    peer.close();
    try { store.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  return { store, peer, dir };
}

function writeAll(store) {
  store.upsertRun({ projectId: "p", taskId: "t", id: "run_01", attempt: 1 });
  store.appendDispatch({ ...scope, clientId: "local" });
  store.appendEvent({ ...scope, type: "task.dispatched", ts });
  store.saveSnapshot({ version: 1, tasks: [{ id: "t" }] });
  store.appendWarRoomMessage({ ...scope, id: "m", text: "hello" });
}

function counts(db) {
  return names.map(name => db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n);
}

test("file-backed WAL, NORMAL, busy timeout, five strict tables and cursor indexes", t => {
  const { store, peer } = fixture(t, { busyTimeoutMs: 1234 });
  assert.deepEqual(store.settings, { journalMode: "wal", synchronous: 1, busyTimeoutMs: 1234 });
  assert.equal(peer.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  const tables = peer.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
  assert.deepEqual(tables.map(t => t.name), names);
  for (const name of names) {
    assert.equal(peer.prepare("SELECT strict FROM pragma_table_list WHERE name = ?").get(name).strict, 1);
    const plan = peer.prepare(`EXPLAIN QUERY PLAN SELECT payload FROM ${name}
      WHERE project_id IS ? AND seq > ? ORDER BY seq LIMIT ?`).get("p", 1, 10);
    assert.match(plan.detail, /USING INDEX .*project_seq/);
  }
});

test("150 ms batch is anchored at the first write and visible atomically to a WAL reader", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, peer } = fixture(t);
  assert.equal(store.flushIntervalMs, 150);
  store.appendEvent({ type: "start" });
  t.mock.timers.tick(149);
  writeAll(store);
  assert.equal(store.pendingCount, 6);
  assert.deepEqual(store.queryEvents().items, []);
  peer.exec("BEGIN");
  assert.deepEqual(counts(peer), [0, 0, 0, 0, 0]);
  t.mock.timers.tick(1);
  assert.equal(store.pendingCount, 0);
  assert.deepEqual(counts(peer), [0, 0, 0, 0, 0]);
  peer.exec("COMMIT");
  assert.deepEqual(counts(peer), [1, 2, 1, 1, 1]);
  assert.equal(store.flush(), 0);
  store.appendEvent({ type: "later" });
  t.mock.timers.tick(150);
  assert.equal(store.queryEvents().items.length, 3);
});

test("a failure in the last table rolls back the whole timer batch and permits exact retry", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors = [];
  const { store, peer } = fixture(t, { flushIntervalMs: 100, onError: error => errors.push(error) });
  peer.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON war_room_messages
             BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  writeAll(store);
  t.mock.timers.tick(100);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /injected failure/);
  assert.equal(errors[0], store.lastError);
  assert.equal(store.pendingCount, 5);
  assert.deepEqual(counts(peer), [0, 0, 0, 0, 0]);
  assert.throws(() => store.appendEvent({ type: "next" }), /injected failure/);
  peer.exec("DROP TRIGGER fail_write");
  assert.equal(store.flush(), 5);
  assert.equal(store.lastError, null);
  assert.equal(store.flush(), 0);
  assert.deepEqual(counts(peer), [1, 1, 1, 1, 1]);
});

test("busy writer leaves close retryable and the pending queue intact", t => {
  const { store, peer } = fixture(t, { busyTimeoutMs: 10 });
  peer.exec("BEGIN IMMEDIATE");
  store.appendEvent({ type: "test" });
  assert.throws(() => store.close(), /locked|busy/i);
  assert.equal(store.pendingCount, 1);
  assert.deepEqual(store.queryEvents().items, []);
  peer.exec("ROLLBACK");
  store.close();
  store.close();
  assert.equal(counts(peer)[1], 1);
  assert.throws(() => store.appendEvent({ type: "later" }), /closed/);
  assert.throws(() => store.queryRuns(), /closed/);
  assert.throws(() => store.flush(), /closed/);
});

test("close drains all tables and reopening preserves rows and snapshot history", t => {
  const { store, dir } = fixture(t, { flushIntervalMs: 200 });
  assert.equal(store.loadSnapshot(), null);
  writeAll(store);
  store.saveSnapshot({ version: 2 });
  store.saveSnapshot({ projectId: "p", version: 3 });
  store.close();
  const reopened = createSqliteStorage(dir);
  try {
    assert.equal(reopened.queryRuns().items[0].id, scope.runId);
    assert.equal(reopened.queryDispatches().items[0].clientId, "local");
    assert.equal(reopened.queryWarRoomMessages().items[0].text, "hello");
    assert.equal(reopened.queryEvents().items[0].ts, ts);
    assert.equal(reopened.loadSnapshot().version, 2);
    assert.equal(reopened.loadSnapshot("p").version, 3);
    assert.deepEqual(reopened.querySnapshots().items.map(s => s.version), [1, 2, 3]);
    reopened.appendEvent({ type: "second" });
    assert.deepEqual(reopened.readEvents(1).map(e => e.type), ["second"]);
    assert.deepEqual(reopened.readEvents(0).map(e => e.type), ["task.dispatched", "second"]);
  } finally {
    reopened.close();
  }
});

test("task-local run IDs do not collide, retries are distinct, replayed messages deduplicate", t => {
  const { store } = fixture(t);
  const run = { id: scope.runId, taskId: "t", projectId: "p" };
  store.upsertRun(run);
  store.upsertRun({ ...run, taskId: "other" });
  store.upsertRun({ ...run, projectId: "other" });
  store.upsertRun({ ...run, stoppedAt: ts });
  for (const attemptId of ["first", "second"]) {
    store.appendDispatch({ ...scope, attemptId, channel: "gui", memberId: "m" });
    store.appendWarRoomMessage({ id: "global", projectId: null, text: attemptId });
  }
  store.appendWarRoomMessage({ id: "scoped", ...scope, text: "local" });
  store.flush();
  assert.equal(store.queryRuns().items.length, 3);
  assert.deepEqual(store.queryRuns({ projectId: "p", taskId: "t" }).items, [{ ...run, stoppedAt: ts }]);
  assert.deepEqual(store.queryDispatches(scope).items.map(d => d.attemptId), ["first", "second"]);
  assert.equal(store.queryDispatches({ attemptId: "first" }).items.length, 1);
  assert.deepEqual(store.queryWarRoomMessages({ projectId: null }).items.map(m => m.text), ["first"]);
  assert.equal(store.queryWarRoomMessages(scope).items[0].id, "scoped");
});

test("keyset pagination handles tied timestamps, filters, new rows and reverse order", t => {
  const { store } = fixture(t);
  const add = n => store.appendEvent({ ...scope, type: n % 2 ? "odd" : "even", n, ts });
  for (let i = 1; i <= 9; i++) add(i);
  store.appendEvent({ ...scope, projectId: "other", type: "odd", ts });
  store.flush();
  for (const order of ["asc", "desc"]) {
    const seen = [];
    let cursor = null;
    do {
      const page = store.queryEvents({ ...scope, type: "odd", cursor, limit: 2, order });
      assert.ok(page.items.length <= 2);
      seen.push(...page.items.map(e => e.n));
      cursor = page.nextCursor;
      if (seen.length === 2) {
        add(order === "asc" ? 11 : 13);
        store.flush();
      }
    } while (cursor !== null);
    assert.deepEqual(seen, order === "asc" ? [1, 3, 5, 7, 9, 11] : [11, 9, 7, 5, 3, 1]);
  }
  assert.deepEqual(store.queryEvents({ cursor: 1000 }), { items: [], nextCursor: null });
  assert.deepEqual(store.queryEvents({ type: "odd' OR 1=1 --" }).items, []);
});

test("a burst spans multiple bounded pages without losing any table's records", t => {
  const { store } = fixture(t);
  for (let n = 0; n < 205; n++) {
    store.appendEvent({ type: "record", n });
    store.upsertRun({ ...scope, id: "r" + n, n });
    store.appendDispatch({ ...scope, n });
    store.saveSnapshot({ n });
    store.appendWarRoomMessage({ id: "m" + n, n });
  }
  assert.equal(store.flush(), 1025);
  for (const query of [store.queryRuns, store.queryEvents, store.queryDispatches,
    store.querySnapshots, store.queryWarRoomMessages]) {
    const first = query();
    const second = query({ cursor: first.nextCursor });
    const last = query({ cursor: second.nextCursor });
    assert.equal(last.nextCursor, null);
    assert.deepEqual([...first.items, ...second.items, ...last.items].map(x => x.n),
      Array.from({ length: 205 }, (_, n) => n));
  }
});

test("queued data is detached and secrets are removed before SQLite binding", t => {
  const { store, peer } = fixture(t);
  const sensitive = "sk-" + "z".repeat(22);
  const event = { type: "log", nested: [{ apiKey: sensitive, secret: sensitive, message: sensitive }] };
  const result = store.appendEvent(event);
  assert.deepEqual(result.nested, [{ message: "[REDACTED]" }]);
  result.nested[0].message = "after";
  event.nested[0].message = "modified";
  store.saveSnapshot({ events: [event] });
  store.flush();
  assert.equal(store.queryEvents().items[0].nested[0].message, "[REDACTED]");
  for (const table of ["events", "snapshots"]) {
    assert.equal(peer.prepare(`SELECT payload FROM ${table}`).get().payload.includes(sensitive), false);
  }
});

test("invalid intervals, rows, cursor values and SQL fragments are rejected before use", t => {
  const { store, dir } = fixture(t);
  for (const flushIntervalMs of [99, 201, 120.5]) {
    assert.throws(() => createSqliteStorage(dir, { flushIntervalMs }), RangeError);
  }
  assert.throws(() => createSqliteStorage(dir, { busyTimeoutMs: "1; DROP TABLE runs" }), RangeError);
  for (const options of [{ cursor: -1 }, { cursor: 1.5 }, { cursor: "0" }, { limit: 0 },
    { limit: 501 }, { order: "desc; SELECT 1" }, { constructor: 1 }, { ["type OR 1"]: "x" }]) {
    assert.throws(() => store.queryEvents(options));
  }
  assert.throws(() => store.appendEvent({ type: " " }), /type/);
  assert.throws(() => store.upsertRun({ id: "run_01" }), /projectId/);
  assert.throws(() => store.appendDispatch({ ...scope, runId: null }), /runId/);
  assert.throws(() => store.appendWarRoomMessage({ text: "missing ID" }), /id/);
  assert.throws(() => store.saveSnapshot(null), /record/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => store.saveSnapshot(cyclic), TypeError);
  assert.equal(store.pendingCount, 0);
});
