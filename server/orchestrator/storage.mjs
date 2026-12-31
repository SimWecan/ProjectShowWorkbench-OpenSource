/**
 * orchestrator/storage.mjs — 零依赖持久化：events.ndjson WAL + snapshot.json 原子替换
 */

import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";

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

export function createStorage(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const eventsPath = path.join(dataDir, "events.ndjson");
  const snapshotPath = path.join(dataDir, "snapshot.json");

  function appendEvent(event) {
    const record = {
      ts: new Date().toISOString(),
      ...sanitizeValue(event),
    };
    fs.appendFileSync(eventsPath, `${JSON.stringify(record)}\n`, "utf8");
    return record;
  }

  function readEvents(limit = 500) {
    if (!fs.existsSync(eventsPath)) return [];
    const lines = fs
      .readFileSync(eventsPath, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const slice = limit > 0 ? lines.slice(-limit) : lines;
    const out = [];
    for (const line of slice) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // 忽略损坏尾部行，不阻断恢复
      }
    }
    return out;
  }

  function saveSnapshot(snapshot) {
    const clean = sanitizeValue(snapshot);
    const tmpPath = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = JSON.stringify(clean, null, 2);
    JSON.parse(serialized); // 写前校验结构合法
    fs.writeFileSync(tmpPath, `${serialized}\n`, "utf8");
    fs.renameSync(tmpPath, snapshotPath);
  }

  function loadSnapshot() {
    if (!fs.existsSync(snapshotPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
    } catch {
      return null;
    }
  }

  return {
    dataDir,
    eventsPath,
    snapshotPath,
    appendEvent,
    readEvents,
    saveSnapshot,
    loadSnapshot,
  };
}
