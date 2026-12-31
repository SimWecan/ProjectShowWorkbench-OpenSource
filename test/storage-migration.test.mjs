import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createStorage } from "../server/orchestrator/storage.mjs";

const ts = "2026-01-02T03:04:05.000Z";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-storage-migration-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeLegacy(dir, events, snapshot) {
  fs.writeFileSync(path.join(dir, "events.ndjson"), `${events.map(event => JSON.stringify(event)).join("\n")}\n`);
  fs.writeFileSync(path.join(dir, "snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`);
}

function tableCount(dbPath, table) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count;
  } finally {
    db.close();
  }
}

test("首次启动迁移事件与快照，保留原文件和只读归档", t => {
  const dir = fixture(t);
  const events = [
    { ts, type: "task.created", taskId: "t", n: 1 },
    { ts, type: "task.dispatched", taskId: "t", runId: "run_01", n: 2 },
  ];
  const snapshot = { version: 1, savedAt: ts, projects: [{ id: "p" }], tasks: [{ id: "t" }] };
  writeLegacy(dir, events, snapshot);
  fs.appendFileSync(path.join(dir, "events.ndjson"), "{corrupt-tail");
  const originalEvents = fs.readFileSync(path.join(dir, "events.ndjson"));
  const originalSnapshot = fs.readFileSync(path.join(dir, "snapshot.json"));

  const store = createStorage(dir);
  t.after(() => store.close());
  assert.equal(store.dbPath, path.join(dir, "projectshow.sqlite"));
  assert.deepEqual(store.readEvents(0), events);
  assert.deepEqual(store.loadSnapshot(), snapshot);
  assert.deepEqual(store.archivePaths, {
    events: path.join(dir, "events.ndjson.legacy"),
    snapshot: path.join(dir, "snapshot.json.legacy"),
  });
  for (const archived of Object.values(store.archivePaths)) {
    assert.equal(fs.statSync(archived).mode & 0o777, 0o444);
  }
  assert.deepEqual(fs.readFileSync(store.archivePaths.events), originalEvents);
  assert.deepEqual(fs.readFileSync(store.archivePaths.snapshot), originalSnapshot);
  assert.deepEqual(fs.readFileSync(path.join(dir, "events.ndjson")), originalEvents);
  assert.deepEqual(fs.readFileSync(path.join(dir, "snapshot.json")), originalSnapshot);
  assert.equal(tableCount(store.dbPath, "events"), 2);
  assert.equal(tableCount(store.dbPath, "snapshots"), 1);
});

test("迁移后重复启动不重复入账，新事件和快照继续写入 SQLite", t => {
  const dir = fixture(t);
  writeLegacy(dir, [{ ts, type: "legacy", n: 1 }], { version: 1, savedAt: ts, tasks: [] });
  const stores = [];
  t.after(() => {
    for (const store of stores.reverse()) store.close();
  });

  const first = createStorage(dir);
  stores.push(first);
  first.close();
  const second = createStorage(dir);
  stores.push(second);
  second.appendEvent({ ts, type: "new", n: 2 });
  second.saveSnapshot({ version: 1, savedAt: "2026-01-02T03:05:05.000Z", tasks: [{ id: "new" }] });
  second.flush();
  assert.equal(tableCount(second.dbPath, "events"), 2);
  assert.equal(tableCount(second.dbPath, "snapshots"), 2);
  assert.deepEqual(second.readEvents(0).map(event => event.n), [1, 2]);
  assert.deepEqual(second.loadSnapshot().tasks, [{ id: "new" }]);
  second.close();

  const third = createStorage(dir);
  stores.push(third);
  assert.equal(tableCount(third.dbPath, "events"), 2);
  assert.equal(tableCount(third.dbPath, "snapshots"), 2);
});

test("新事件与快照同步可见，并继续维护旧文件镜像", t => {
  const dir = fixture(t);
  const stores = [];
  t.after(() => {
    for (const store of stores.reverse()) store.close();
  });
  const first = createStorage(dir);
  stores.push(first);
  const event = first.appendEvent({ type: "sync", n: 1 });
  const snapshot = { version: 1, savedAt: ts, tasks: [{ id: "sync" }] };
  first.saveSnapshot(snapshot);

  const second = createStorage(dir);
  stores.push(second);
  assert.deepEqual(second.readEvents(1), [event]);
  assert.deepEqual(second.loadSnapshot(), snapshot);
  assert.deepEqual(fs.readFileSync(path.join(dir, "events.ndjson"), "utf8").trim().split("\n").map(JSON.parse), [event]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "snapshot.json"), "utf8")), snapshot);
});

test("空审计事件保留旧宽容语义并进入 SQLite 与 NDJSON", t => {
  const dir = fixture(t);
  const store = createStorage(dir);
  t.after(() => store.close());
  const event = store.appendEvent();
  assert.equal(typeof event.ts, "string");
  assert.deepEqual(store.readEvents(1), [event]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "events.ndjson"), "utf8")), event);
});

test("readEvents 以 seq/limit 返回稳定游标页，数字参数保留最近事件兼容语义", t => {
  const dir = fixture(t);
  const store = createStorage(dir);
  t.after(() => store.close());
  for (let n = 1; n <= 9; n++) store.appendEvent({ ts, type: n % 2 ? "odd" : "even", n });
  store.flush();

  const first = store.readEvents({ seq: null, limit: 4 });
  assert.deepEqual(first.items.map(event => event.n), [1, 2, 3, 4]);
  assert.ok(Number.isSafeInteger(first.nextCursor));
  const second = store.readEvents({ seq: first.nextCursor, limit: 4 });
  assert.deepEqual(second.items.map(event => event.n), [5, 6, 7, 8]);
  assert.ok(Number.isSafeInteger(second.nextCursor));
  const last = store.readEvents({ seq: second.nextCursor, limit: 4 });
  assert.deepEqual(last.items.map(event => event.n), [9]);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(store.readEvents({ type: "odd", limit: 5 }).items.map(event => event.n), [1, 3, 5, 7, 9]);
  assert.deepEqual(store.readEvents(3).map(event => event.n), [7, 8, 9]);
  assert.throws(() => store.readEvents({ seq: -1, limit: 4 }), RangeError);
  assert.throws(() => store.readEvents({ limit: 501 }), RangeError);
});

test("Node 禁用 SQLite 时在写入前给出明确升级提示", t => {
  const dir = fixture(t);
  const moduleUrl = pathToFileURL(path.join(process.cwd(), "server/orchestrator/storage.mjs")).href;
  const script = `
    import { createStorage } from ${JSON.stringify(moduleUrl)};
    try {
      const store = createStorage(process.argv[1]);
      store.close?.();
      console.error("expected SQLite availability failure");
      process.exit(2);
    } catch (error) {
      if (error.code === "SQLITE_UNAVAILABLE" && /Node\\.js 22\\.13\\+/.test(error.message) && /升级|upgrade/i.test(error.message)) {
        process.exit(0);
      }
      console.error(error.stack || error.message);
      process.exit(1);
    }
  `;
  const result = spawnSync(process.execPath, ["--no-experimental-sqlite", "--input-type=module", "-e", script, dir], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.existsSync(path.join(dir, "projectshow.sqlite")), false);
});

test("大快照原地更新、重排和脱敏在 SQLite、镜像和重启后保持一致", t => {
  const dir = fixture(t);
  const store = createStorage(dir);
  t.after(() => store.close());
  const tasks = Array.from({ length: 128 }, (_, n) => ({
    id: String(n), title: "任务 " + n, updatedAt: ts, contract: { paths: ["代码/"] }, runs: [],
  }));
  const snapshot = { savedAt: ts, tasks, guiSessionQueue: [], custom: { keep: true } };
  store.saveSnapshot(snapshot);
  const changed = tasks[7];
  changed.contract.paths.push("新路径");
  changed.runs.push({ delivery: { phase: "monitoring" } });
  const dummy = "x".repeat(24);
  changed.contract.note = "Bearer " + dummy;
  changed.contract.apiKey = dummy;
  tasks.splice(42, 1);
  tasks.reverse();
  snapshot.guiSessionQueue.push({ taskId: changed.id });
  store.saveSnapshot(snapshot);
  changed.runs[0].delivery.phase = "awaiting_reply";
  delete changed.title;
  store.saveSnapshot(snapshot);
  const raw = fs.readFileSync(store.snapshotPath, "utf8");
  assert.ok(!raw.includes(dummy));
  const expected = structuredClone(snapshot);
  const edited = expected.tasks.find(task => task.id === "7");
  delete edited.contract.apiKey;
  edited.contract.note = "[REDACTED]";
  assert.deepEqual(JSON.parse(raw), expected);
  assert.deepEqual(store.loadSnapshot(), expected);
  assert.equal(changed.contract.apiKey, dummy);
  const count = tableCount(store.dbPath, "snapshots");
  assert.equal(count, 3);
  changed.contract.self = changed;
  assert.throws(() => store.saveSnapshot(snapshot), TypeError);
  assert.equal(fs.readFileSync(store.snapshotPath, "utf8"), raw);
  store.close();
  const reopened = createStorage(dir);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.loadSnapshot(), expected);
  assert.equal(tableCount(reopened.dbPath, "snapshots"), count);
});

test("冷检出期间仅在内存预处理，落盘重新核对修改、顺序与脱敏", async t => {
  const store = createStorage(fixture(t));
  t.after(() => store.close());
  const list = Array.from({ length: 160 }, (_, id) => ({ id, title: "old", contract: {} }));
  const tasks = new Map(list.map(task => [task.id, task]));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  store.prepareTaskSnapshot(tasks);
  store.stopTaskSnapshotPreparation();
  await tick();
  store.prepareTaskSnapshot(tasks);
  await tick();
  assert.equal(tableCount(store.dbPath, "snapshots"), 0);
  assert.equal(fs.existsSync(store.snapshotPath), false);
  const secret = "x".repeat(24);
  list[0].title = "changed";
  list[0].contract = { note: "Bearer " + secret, apiKey: secret };
  tasks.delete(7);
  tasks.delete(0);
  tasks.set(0, list[0]);
  store.saveSnapshot({ tasks: [...tasks.values()] });
  const disk = fs.readFileSync(store.snapshotPath, "utf8");
  assert.ok(!disk.includes(secret));
  const saved = store.loadSnapshot();
  assert.deepEqual(saved, JSON.parse(disk));
  assert.deepEqual(saved.tasks.map(task => task.id), [...tasks.keys()]);
  assert.deepEqual(saved.tasks.at(-1), { id: 0, title: "changed", contract: { note: "[REDACTED]" } });
  assert.equal(tableCount(store.dbPath, "snapshots"), 1);
});

test("长树分组编码保持镜像逐字节一致，支持跨组换序、超大任务及缩短后增长", async t => {
  const store = createStorage(fixture(t));
  t.after(() => store.close());
  const tasks = Array.from({ length: 4101 }, (_, id) => ({
    id, title: "🚀任务 " + id, contract: { text: "说明\n\t\"路径\"" },
  }));
  const snapshot = { version: 1, tasks };
  const check = () => {
    store.saveSnapshot(snapshot);
    assert.equal(fs.readFileSync(store.snapshotPath, "utf8"), JSON.stringify(snapshot) + "\n");
    assert.deepEqual(store.loadSnapshot(), snapshot);
  };
  store.prepareTaskSnapshot(new Map(tasks.map(task => [task.id, task])));
  await new Promise(resolve => setImmediate(resolve));
  check();
  [tasks[63], tasks[64]] = [tasks[64], tasks[63]];
  tasks[4096].contract.text = "缓存上限之外";
  tasks[128].title = "大".repeat(50000);
  check();
  const rest = tasks.splice(99);
  check();
  tasks.push(...rest.reverse());
  check();
  tasks.splice(128);
  check();
});
