import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "../core/redaction.mjs";

// A run ID (e.g. run_01) is local to its task. Use insertion order for
// pagination even when records arrive late or share a timestamp.
const schema = `
  CREATE TABLE IF NOT EXISTS runs (
    seq INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (project_id, task_id, run_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS runs_project_seq ON runs(project_id, seq);
  CREATE INDEX IF NOT EXISTS runs_task_seq ON runs(task_id, seq);

  CREATE TABLE IF NOT EXISTS dispatches (
    seq INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT NOT NULL,
    attempt_id TEXT, payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS dispatches_project_seq ON dispatches(project_id, seq);
  CREATE INDEX IF NOT EXISTS dispatches_task_run_seq ON dispatches(task_id, run_id, seq);
  CREATE INDEX IF NOT EXISTS dispatches_attempt_seq ON dispatches(attempt_id, seq);

  CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY, type TEXT NOT NULL, ts TEXT NOT NULL,
    project_id TEXT, task_id TEXT, run_id TEXT, attempt_id TEXT,
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS events_project_seq ON events(project_id, seq);
  CREATE INDEX IF NOT EXISTS events_task_seq ON events(task_id, seq);
  CREATE INDEX IF NOT EXISTS events_run_seq ON events(task_id, run_id, seq);
  CREATE INDEX IF NOT EXISTS events_type_seq ON events(type, seq);

  CREATE TABLE IF NOT EXISTS snapshots (
    seq INTEGER PRIMARY KEY, project_id TEXT, saved_at TEXT NOT NULL,
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS snapshots_project_seq ON snapshots(project_id, seq);

  CREATE TABLE IF NOT EXISTS war_room_messages (
    seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
    project_id TEXT, task_id TEXT, run_id TEXT,
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS messages_project_seq ON war_room_messages(project_id, seq);
  CREATE INDEX IF NOT EXISTS messages_task_seq ON war_room_messages(task_id, seq);
  CREATE INDEX IF NOT EXISTS messages_run_seq ON war_room_messages(task_id, run_id, seq);
`;

// Only these column names enter SQL. Values, including all filters, are bound.
const scope = { projectId: "project_id", taskId: "task_id", runId: "run_id" };
const delivery = { ...scope, attemptId: "attempt_id" };
const tables = {
  runs: {
    columns: { projectId: "project_id", taskId: "task_id", id: "run_id" },
    required: ["projectId", "taskId", "id"],
    conflict: "ON CONFLICT(project_id, task_id, run_id) DO UPDATE SET payload = excluded.payload",
  },
  dispatches: { columns: delivery, required: Object.keys(scope) },
  events: { columns: { ...delivery, type: "type", ts: "ts" }, required: ["type", "ts"] },
  snapshots: { columns: { projectId: "project_id", savedAt: "saved_at" }, required: ["savedAt"] },
  war_room_messages: {
    columns: { ...scope, id: "id", createdAt: "created_at" },
    required: ["id", "createdAt"],
    conflict: "ON CONFLICT(id) DO NOTHING",
  },
};

function integer(name, value, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in [${min}, ${max}]`);
  }
}

function checkText(key, value) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new TypeError(`Invalid ${key}`);
  }
}

function encode(record, timeKey) {
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(record)) || typeof record.toJSON === "function") {
    throw new TypeError("Expected a record");
  }
  if (timeKey && record[timeKey] === undefined) record = { ...record, [timeKey]: new Date().toISOString() };
  return JSON.stringify(record, (key, value) => {
    if (/^(api_?key|secret|access_?token|password)$/i.test(key)) return undefined;
    return typeof value === "string" ? redactSensitiveText(value) : value;
  });
}

function initialize(db, busyTimeoutMs) {
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;`);
  const settings = Object.freeze({
    journalMode: db.prepare("PRAGMA journal_mode").get().journal_mode,
    synchronous: db.prepare("PRAGMA synchronous").get().synchronous,
    busyTimeoutMs: db.prepare("PRAGMA busy_timeout").get().timeout,
  });
  if (settings.journalMode !== "wal" || settings.synchronous !== 1 || settings.busyTimeoutMs !== busyTimeoutMs) {
    throw new Error("SQLite failed to apply storage settings");
  }
  db.exec("BEGIN IMMEDIATE;" + schema + "COMMIT;");
  const inserts = {};
  for (const [name, table] of Object.entries(tables)) {
    const columns = [...Object.values(table.columns), "payload"];
    inserts[name] = db.prepare(`INSERT INTO ${name} (${columns.join(", ")})
      VALUES (${columns.map(() => "?").join(", ")}) ${table.conflict ?? ""}`);
  }
  return { settings, inserts };
}

/**
 * A write returns a detached, redacted record. flush() or close() is the
 * synchronous durability boundary. Pages see committed rows only. Reuse
 * nextCursor with the same filters/order until null. projectId: null selects
 * the global bucket. Legacy snapshot and event reads flush before reading.
 *
 * Pass { ...run, projectId, taskId } to upsertRun. Dispatches and events
 * retain each occurrence. Messages are immutable and deduplicated by id.
 */
export function createSqliteStorage(dataDir, {
  flushIntervalMs = 150, busyTimeoutMs = 5000, onError = error => process.emitWarning(error),
} = {}) {
  integer("flushIntervalMs", flushIntervalMs, 100, 200);
  integer("busyTimeoutMs", busyTimeoutMs, 1, 60_000);
  if (typeof onError !== "function") throw new TypeError("Expected onError callback");
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "projectshow.sqlite");
  const db = new DatabaseSync(dbPath);
  let state;
  try {
    state = initialize(db, busyTimeoutMs);
  } catch (error) {
    db.close();
    throw error;
  }

  const pending = [];
  let timer = null;
  let closed = false;
  let lastError = null;

  function ensureOpen() {
    if (closed) throw new Error("SQLite storage is closed");
  }

  function flush() {
    ensureOpen();
    clearTimeout(timer);
    timer = null;
    const count = pending.length;
    if (!count) return 0;
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const { statement, args } of pending) statement.run(...args);
        db.exec("COMMIT");
      } catch (error) {
        // Some SQLite errors already ended the transaction.
        if (db.isTransaction !== false) db.exec("ROLLBACK");
        throw error;
      }
    } catch (error) {
      // Retain the entire batch. Stop accepting new writes until the caller
      // fixes the problem and retries flush() or close().
      lastError = error;
      throw error;
    }
    pending.length = 0;
    lastError = null;
    return count;
  }

  function enqueue(name, record, timeKey) {
    ensureOpen();
    if (lastError) throw lastError;
    const table = tables[name];
    const payload = encode(record, timeKey);
    const clean = JSON.parse(payload);
    const args = Object.keys(table.columns).map(key => {
      const value = clean[key];
      if (value != null || table.required.includes(key)) checkText(key, value);
      return value ?? null;
    });
    pending.push({ statement: state.inserts[name], args: [...args, payload] });
    // Anchor the deadline to the first write, even under a continuous stream.
    // Keep this timer referenced so a normal process exit drains the last batch.
    timer ??= setTimeout(() => {
      try { flush(); } catch (error) { onError(error); }
    }, flushIntervalMs);
    return clean;
  }

  function page(name, { cursor = null, limit = 100, order = "asc", ...filters } = {}) {
    ensureOpen();
    integer("limit", limit, 1, 500);
    if (cursor !== null) integer("cursor", cursor, 0, Number.MAX_SAFE_INTEGER);
    if (order !== "asc" && order !== "desc") throw new TypeError("Invalid page order");
    const where = [];
    const params = [];
    const { columns } = tables[name];
    for (const [key, value] of Object.entries(filters)) {
      if (!Object.hasOwn(columns, key)) throw new TypeError(`Unknown filter ${key}`);
      if (value !== null) checkText(key, value);
      where.push(`${columns[key]} IS ?`);
      params.push(value);
    }
    if (cursor !== null) {
      where.push(order === "asc" ? "seq > ?" : "seq < ?");
      params.push(cursor);
    }
    const clause = where.length ? "WHERE " + where.join(" AND ") : "";
    const rows = db.prepare(`SELECT seq, payload FROM ${name} ${clause}
      ORDER BY seq ${order} LIMIT ?`).all(...params, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    return {
      items: rows.map(row => JSON.parse(row.payload)),
      nextCursor: more ? rows.at(-1).seq : null,
    };
  }

  function readEvents(limit = 500) {
    integer("limit", limit, 0, Number.MAX_SAFE_INTEGER);
    flush();
    return db.prepare("SELECT payload FROM events ORDER BY seq DESC LIMIT ?")
      .all(limit || -1).reverse().map(row => JSON.parse(row.payload));
  }

  function loadSnapshot(projectId = null) {
    flush();
    return page("snapshots", { projectId, order: "desc", limit: 1 }).items[0] ?? null;
  }

  function close() {
    if (closed) return;
    flush();
    db.close();
    closed = true;
  }

  return {
    dataDir, dbPath, settings: state.settings, flushIntervalMs, flush, close, readEvents, loadSnapshot,
    get pendingCount() { return pending.length; },
    get lastError() { return lastError; },
    upsertRun: run => enqueue("runs", run),
    appendDispatch: dispatch => enqueue("dispatches", dispatch),
    appendEvent: event => enqueue("events", event, "ts"),
    saveSnapshot: snapshot => enqueue("snapshots", snapshot, "savedAt"),
    appendWarRoomMessage: message => enqueue("war_room_messages", message, "createdAt"),
    queryRuns: options => page("runs", options),
    queryDispatches: options => page("dispatches", options),
    queryEvents: options => page("events", options),
    querySnapshots: options => page("snapshots", options),
    queryWarRoomMessages: options => page("war_room_messages", options),
  };
}
