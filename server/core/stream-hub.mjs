import { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "./redaction.mjs";

const PAGE_SIZE = 64;

function resumeId(req) {
  // Native EventSource sends a header on retry. The URL is a fallback for a
  // new EventSource after a page reload, and may contain an older cursor.
  const raw = req.headers["last-event-id"] ?? new URL(req.url, "http://localhost").searchParams.get("lastEventId");
  if (raw == null || raw === "") return null;
  if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw Object.assign(new Error("Invalid Last-Event-ID"), { statusCode: 400 });
  }
  return Number(raw);
}

function serialize(payload) {
  return JSON.stringify(payload ?? null, (key, value) => {
    if (/^(api_?key|secret|password|access_?token|authorization|cookie|token)$/i.test(key)) return undefined;
    return typeof value === "string" ? redactSensitiveText(value) : value;
  });
}

function frame(name, id, data) {
  return `event: ${name}\nid: ${id}\ndata: ${data}\n\n`;
}

// UI events and audit records have different payloads and replay permissions.
// Keep a separate sequence in the same SQLite file. Commit before fan-out,
// including while the console is disconnected.
export function createStreamHub({ dbPath = ":memory:", heartbeatMs = 15_000, getProgress = () => ({}) } = {}) {
  const clients = new Set();
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS sse_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      data TEXT NOT NULL CHECK(json_valid(data))
    ) STRICT;`);
  const insert = db.prepare("INSERT INTO sse_events(name, data) VALUES (?, ?)");
  const page = db.prepare(`SELECT id, name, data FROM sse_events
    WHERE id > ? AND id <= ? AND name != 'hello' ORDER BY id LIMIT ?`);
  let head = db.prepare("SELECT coalesce(max(id), 0) AS id FROM sse_events").get().id;
  let closed = false;

  function remove(client) {
    clients.delete(client);
    client.res.off("drain", client.drain);
    clearImmediate(client.next);
  }

  function write(client, id, data) {
    const { res } = client;
    if (res.destroyed || res.writableEnded) {
      remove(client);
      return false;
    }
    client.cursor = id;
    if (res.write(data) !== false) return true;
    client.blocked = true;
    res.once("drain", client.drain);
    return false;
  }

  // A slow connection keeps one cursor, not a growing in-memory event queue.
  // Replay up to the hello boundary first, then deliver any intervening writes.
  function pump(client) {
    if (!clients.has(client) || client.blocked || client.next) return;
    try {
      const end = client.hello ? client.hello.id - 1 : head;
      if (client.cursor < end) {
        const rows = page.all(client.cursor, end, PAGE_SIZE);
        for (const row of rows) {
          // A reconnect gets the current endpoint in hello. Never redirect it to a retired listener.
          if (client.hello && row.name === "runtime.port_migrated") {
            client.cursor = row.id;
            continue;
          }
          if (!write(client, row.id, frame(row.name, row.id, row.data))) return;
        }
        if (rows.length < PAGE_SIZE) client.cursor = end;
      }
      if (client.cursor === end && client.hello) {
        const hello = client.hello;
        client.hello = null;
        if (!write(client, hello.id, hello.frame)) return;
      }
      if (client.cursor < head) {
        client.next = setImmediate(() => { client.next = null; pump(client); });
      }
    } catch {
      remove(client);
      client.res.destroy();
    }
  }

  function attach(req, res, helloPayload) {
    const since = resumeId(req);
    const snapshot = serialize(helloPayload);
    // Hello is connection-specific. Reserve its ID but never replay another
    // client's snapshot. On database replacement, restart with a fresh hello.
    const cursor = since == null || since > head ? head : since;
    head = insert.run("hello", "null").lastInsertRowid;
    const client = { res, cursor, hello: { id: head, frame: frame("hello", head, snapshot) } };
    client.drain = () => { client.blocked = false; pump(client); };
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    clients.add(client);
    res.once("close", () => remove(client));
    req.once("close", () => remove(client));
    pump(client);
  }

  function broadcast(name, payload) {
    if (closed) return;
    if (!/^[\w.-]+$/.test(name) || name === "hello") throw new TypeError("Invalid SSE event name");
    head = insert.run(name, serialize(payload)).lastInsertRowid;
    for (const client of clients) pump(client);
    return head;
  }

  const timer = setInterval(() => {
    if (clients.size) broadcast("heartbeat", { ts: new Date().toISOString(), ...getProgress() });
  }, heartbeatMs);
  timer.unref?.();

  function closeAll() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const client of clients) {
      remove(client);
      client.res.end();
    }
    db.close();
  }

  return { attach, broadcast, closeAll, size: () => clients.size, get cursor() { return head; } };
}
