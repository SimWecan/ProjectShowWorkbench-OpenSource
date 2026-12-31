#!/usr/bin/env node
import path from "node:path";
import { createApp } from "./app.mjs";
import { DEFAULT_HOST, DEFAULT_PORT } from "./core/port-guard.mjs";

const cliArgs = process.argv.slice(2);
function cliValue(name) {
  const inline = cliArgs.find((arg) => arg.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = cliArgs.indexOf(`--${name}`);
  return index >= 0 ? cliArgs[index + 1] : undefined;
}

const host = cliValue("host") || process.env.PROJECTSHOW_HOST || DEFAULT_HOST;
const rawPort = cliValue("port") ?? process.env.PROJECTSHOW_PORT;
const port = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : DEFAULT_PORT;
const rawDataDir = String(process.env.PROJECTSHOW_DATA_DIR || "").trim();
const dataDir = rawDataDir ? path.resolve(rawDataDir) : undefined;
const dryRunLaunch = ["1", "true", "yes"].includes(String(process.env.PROJECTSHOW_DRY_RUN || "").trim().toLowerCase());
const rawWatchMs = process.env.PROJECTSHOW_PORT_WATCH_MS;
const watchIntervalMs = rawWatchMs !== undefined && rawWatchMs !== "" ? Number(rawWatchMs) : undefined;
const rawDrainMs = process.env.PROJECTSHOW_PORT_DRAIN_MS;
const drainTimeoutMs = rawDrainMs !== undefined && rawDrainMs !== "" ? Number(rawDrainMs) : undefined;
const rawWatchFlag = process.env.PROJECTSHOW_PORT_WATCH;
const watchPortConflicts =
  rawWatchFlag !== undefined && rawWatchFlag !== ""
    ? !["0", "false", "no"].includes(String(rawWatchFlag).trim().toLowerCase())
    : undefined;

const app = createApp({
  host,
  port,
  ...(dataDir ? { dataDir } : {}),
  dryRunLaunch,
  ...(watchPortConflicts !== undefined ? { watchPortConflicts } : {}),
  ...(Number.isFinite(watchIntervalMs) && watchIntervalMs > 0 ? { watchIntervalMs } : {}),
  ...(Number.isFinite(drainTimeoutMs) && drainTimeoutMs > 0 ? { drainTimeoutMs } : {}),
  onPortMigrated: (ev) => {
    console.log(
      `[ProjectShow] port conflict (${ev.reason}) -> migrated http://${ev.host}:${ev.previousPort} -> ${ev.url}`
    );
  },
});

const info = await app.start();
console.log(
  `[ProjectShow] listening on http://${info.host}:${info.port} (loopback only, dataDir=${info.dataDir}${info.avoided ? `, preferredPort=${info.preferredPort}` : ""}${info.dryRunLaunch ? ", dryRun=true" : ""})`
);

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    try {
      await app.stop();
    } finally {
      process.exit(0);
    }
  });
}
