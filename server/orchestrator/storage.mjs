/**
 * orchestrator/storage.mjs — SQLite 主存储与旧 NDJSON / JSON 同步镜像、迁移兼容层
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";

const require = createRequire(import.meta.url);

function sqliteModules() {
  try {
    const { DatabaseSync } = require("node:sqlite");
    const { createSqliteStorage } = require("./sqlite-storage.mjs");
    return { DatabaseSync, createSqliteStorage };
  } catch (error) {
    if (error?.code === "ERR_UNKNOWN_BUILTIN_MODULE" || error?.code === "ERR_REQUIRE_ESM") {
      throw Object.assign(new Error(
        `ProjectShow 的 SQLite 存储需要 Node.js 22.13+ 或 >=23.4.0；当前为 ${process.version}。请升级 Node.js，旧 NDJSON 文件不会被改写或丢弃。`,
      ), { code: "SQLITE_UNAVAILABLE", cause: error });
    }
    throw error;
  }
}

function sanitizeValue(val) {
  if (typeof val === "string") return scrubSecrets(val);
  if (Array.isArray(val)) return val.map(sanitizeValue);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === "apiKey" || k === "api_key" || k === "secret") continue;
      out[k] = sanitizeValue(v);
    }
    return out;
  }
  return val;
}

function optionalText(value) {
  return typeof value === "string" && value.trim() ? value : null;
}

function digest(raw) {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function archiveSource(source, archive) {
  if (!fs.existsSync(source)) return;
  if (!fs.existsSync(archive)) fs.copyFileSync(source, archive, fs.constants.COPYFILE_EXCL);
  // The archive freezes the first migrated bytes. Active legacy paths remain
  // writable compatibility mirrors; all reads and new primary writes use SQLite.
  fs.chmodSync(archive, 0o444);
}

function createLegacyCompatibility({ DatabaseSync, dbPath, eventsPath, snapshotPath, archivePaths }) {
  const db = new DatabaseSync(dbPath);
  let closed = false;
  const ensureOpen = () => {
    if (closed) throw new Error("Legacy storage compatibility is closed");
  };
  const transaction = work => {
    db.exec("BEGIN IMMEDIATE");
    try {
      work();
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction !== false) db.exec("ROLLBACK");
      throw error;
    }
  };

  try {
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS legacy_ndjson_migrations (
        source TEXT PRIMARY KEY,
        migrated_at TEXT NOT NULL,
        event_lines INTEGER NOT NULL DEFAULT 0,
        content_sha256 TEXT
      ) STRICT;`);
  } catch (error) {
    db.close();
    throw error;
  }

  const getState = db.prepare("SELECT event_lines, content_sha256 FROM legacy_ndjson_migrations WHERE source = ?");
  const saveState = db.prepare(`INSERT INTO legacy_ndjson_migrations
    (source, migrated_at, event_lines, content_sha256) VALUES (?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET migrated_at = excluded.migrated_at,
      event_lines = excluded.event_lines, content_sha256 = excluded.content_sha256`);
  const insertEvent = db.prepare(`INSERT INTO events
    (type, ts, project_id, task_id, run_id, attempt_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertSnapshot = db.prepare("INSERT INTO snapshots (project_id, saved_at, payload) VALUES (?, ?, CAST(? AS TEXT))");

  function writeEvent(record, fallbackTime) {
    insertEvent.run(
      optionalText(record?.type) || "legacy.event",
      optionalText(record?.ts) || fallbackTime,
      optionalText(record?.projectId), optionalText(record?.taskId),
      optionalText(record?.runId), optionalText(record?.attemptId), JSON.stringify(record),
    );
  }

  function writeSnapshot(snapshot, fallbackTime, payload = JSON.stringify(snapshot)) {
    insertSnapshot.run(optionalText(snapshot?.projectId), optionalText(snapshot?.savedAt) || fallbackTime, payload);
  }

  let needsSeparator = false;
  function migrateEvents() {
    if (!fs.existsSync(eventsPath)) return;
    const raw = fs.readFileSync(eventsPath, "utf8");
    needsSeparator = raw.length > 0 && !raw.endsWith("\n");
    const lines = raw.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const processed = getState.get("events")?.event_lines ?? 0;
    if (processed > lines.length) {
      throw Object.assign(new Error("旧 events.ndjson 行数少于已迁移进度，拒绝重复导入"), { code: "LEGACY_HISTORY_TRUNCATED" });
    }
    if (processed === lines.length) return;
    const fallbackTime = fs.statSync(eventsPath).mtime.toISOString();
    transaction(() => {
      for (const line of lines.slice(processed)) {
        if (!line.trim()) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        writeEvent(sanitizeValue(record), fallbackTime);
      }
      saveState.run("events", new Date().toISOString(), lines.length, null);
    });
  }

  function migrateSnapshot() {
    if (!fs.existsSync(snapshotPath)) return;
    const raw = fs.readFileSync(snapshotPath, "utf8");
    const sha256 = digest(raw);
    if (getState.get("snapshot")?.content_sha256 === sha256) return;
    let snapshot = null;
    try { snapshot = JSON.parse(raw); } catch { /* 与旧 loadSnapshot 一样忽略损坏快照 */ }
    transaction(() => {
      if (snapshot !== null) writeSnapshot(sanitizeValue(snapshot), fs.statSync(snapshotPath).mtime.toISOString());
      saveState.run("snapshot", new Date().toISOString(), 0, sha256);
    });
  }

  try {
    migrateEvents();
    migrateSnapshot();
    archiveSource(eventsPath, archivePaths.events);
    archiveSource(snapshotPath, archivePaths.snapshot);
  } catch (error) {
    db.close();
    closed = true;
    throw error;
  }

  function appendEvent(event) {
    ensureOpen();
    const record = { ts: new Date().toISOString(), ...sanitizeValue(event) };
    const serialized = JSON.stringify(record);
    JSON.parse(serialized);
    // File first preserves the old recovery property: if the process stops
    // before the SQLite commit, the unprocessed suffix is imported on restart.
    // An unterminated tail already counted by migration occupies its own line.
    fs.appendFileSync(eventsPath, (needsSeparator ? "\n" : "") + `${serialized}\n`, "utf8");
    needsSeparator = false;
    transaction(() => {
      writeEvent(record, record.ts);
      saveState.run("events", new Date().toISOString(), (getState.get("events")?.event_lines ?? 0) + 1, null);
    });
    return record;
  }

  // Tasks are mutated in place, sometimes without a timestamp change. Only
  // reuse a previously redacted JSON fragment on exact content equality.
  const cleanTasks = new WeakMap();
  function encodeTask(task) {
    if (!task || typeof task !== "object") return JSON.stringify(sanitizeValue(task)) ?? "null";
    const previous = cleanTasks.get(task);
    if (previous && JSON.stringify(task) === previous) return previous;
    const json = JSON.stringify(sanitizeValue(task)) ?? "null";
    cleanTasks.set(task, json);
    return json;
  }

  // Keep at most 8 MiB of UTF-8 payloads, in contiguous groups. The
  // synchronous save checks every redacted fragment in order before reuse.
  const groupSize = 64, groups = [];
  function groupBytes(index, fragments) {
    const cached = groups[index];
    if (cached && cached.fragments.length === fragments.length &&
        fragments.every((text, i) => text === cached.fragments[i])) return cached.bytes;
    const bytes = Buffer.from((index ? "," : "") + fragments.join(","));
    if (index < 64) groups[index] = bytes.length <= 128 * 1024 ? { fragments, bytes } : null;
    return bytes;
  }

  // While Git is writing a cold checkout, use short event-loop slices to
  // redact previously unseen tasks. No I/O here. encodeTask still compares
  // exact content at save time, including edits during checkout.
  let preparing, savedLargeSnapshot = false;
  function prepareTaskSnapshot(tasks) {
    if (closed || preparing || tasks.size < 100 || savedLargeSnapshot) return;
    const iterator = tasks.values();
    let fragments = [], index = 0;
    function step() {
      preparing = undefined;
      const until = performance.now() + 2;
      try {
        do {
          const { value, done } = iterator.next();
          if (done) {
            if (fragments.length) groupBytes(index, fragments);
            return;
          }
          const text = encodeTask(value);
          if (index < 64 && fragments.push(text) === groupSize) {
            groupBytes(index++, fragments);
            fragments = [];
          }
        } while (performance.now() < until);
      } catch { return; } // Any serialization failure belongs to the real save.
      preparing = setImmediate(step);
    }
    preparing = setImmediate(step);
  }

  function stopTaskSnapshotPreparation() {
    clearImmediate(preparing);
    preparing = undefined;
  }

  function saveSnapshot(snapshot) {
    stopTaskSnapshotPreparation();
    ensureOpen();
    const tmpPath = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
    const list = snapshot?.tasks;
    const split = Array.isArray(list) && list.length >= 100;
    const clean = sanitizeValue(split ? { ...snapshot, tasks: undefined } : snapshot);
    const serialized = JSON.stringify(clean);
    let raw;
    if (typeof serialized !== "string") throw new TypeError("Invalid snapshot");
    if (split) {
      // Keep the same complete JSON document in both stores, including order
      // within the task array and any fields added by future orchestrators.
      const fields = serialized.slice(1, -1);
      const parts = [Buffer.from(`{${fields}${fields ? "," : ""}"tasks":[`)];
      for (let start = 0; start < list.length; start += groupSize) {
        const fragments = [];
        const end = Math.min(start + groupSize, list.length);
        for (let i = start; i < end; i++) fragments.push(encodeTask(list[i]));
        parts.push(groupBytes(start / groupSize, fragments));
      }
      groups.length = Math.min(groups.length, parts.length - 1);
      parts.push(Buffer.from("]}\n"));
      raw = Buffer.concat(parts);
    } else {
      groups.length = 0;
      raw = Buffer.from(serialized + "\n");
    }
    // Mirror, migration digest and SQLite must all use the same bytes.
    fs.writeFileSync(tmpPath, raw);
    fs.renameSync(tmpPath, snapshotPath);
    transaction(() => {
      writeSnapshot(clean, new Date().toISOString(), raw.subarray(0, -1));
      saveState.run("snapshot", new Date().toISOString(), 0, digest(raw));
    });
    if (split) savedLargeSnapshot = true;
  }

  function close() {
    if (closed) return;
    stopTaskSnapshotPreparation();
    groups.length = 0;
    db.close();
    closed = true;
  }

  return { appendEvent, saveSnapshot, prepareTaskSnapshot, stopTaskSnapshotPreparation, close };
}

export function createStorage(dataDir) {
  const { DatabaseSync, createSqliteStorage } = sqliteModules();
  const eventsPath = path.join(dataDir, "events.ndjson");
  const snapshotPath = path.join(dataDir, "snapshot.json");
  const archivePaths = { events: `${eventsPath}.legacy`, snapshot: `${snapshotPath}.legacy` };
  const store = createSqliteStorage(dataDir);
  let legacy;
  try {
    legacy = createLegacyCompatibility({ DatabaseSync, dbPath: store.dbPath, eventsPath, snapshotPath, archivePaths });
  } catch (error) {
    store.close();
    throw error;
  }

  const readLatestEvents = store.readEvents;
  function readEvents(options = 500) {
    if (typeof options === "number") return readLatestEvents(options);
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("readEvents expects a legacy limit or a seq/limit page query");
    }
    const { seq, ...query } = options;
    return store.queryEvents(seq === undefined ? query : { ...query, cursor: seq });
  }

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try { legacy.close(); } finally { store.close(); }
  }

  return Object.assign(store, {
    eventsPath, snapshotPath, archivePaths, readEvents, close,
    appendEvent: legacy.appendEvent,
    prepareTaskSnapshot: legacy.prepareTaskSnapshot,
    stopTaskSnapshotPreparation: legacy.stopTaskSnapshotPreparation,
    saveSnapshot(snapshot) {
      // The synchronous snapshot must not get ahead of the Run/Dispatch batch.
      store.flush();
      legacy.saveSnapshot(snapshot);
    },
  });
}
