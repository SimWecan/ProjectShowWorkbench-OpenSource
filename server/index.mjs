#!/usr/bin/env node
import path from "node:path";
import { createApp } from "./app.mjs";

const host = process.env.PROJECTSHOW_HOST || "127.0.0.1";
const rawPort = process.env.PROJECTSHOW_PORT;
const port = rawPort !== undefined && rawPort !== "" ? Number(rawPort) : 7899;
const rawDataDir = String(process.env.PROJECTSHOW_DATA_DIR || "").trim();
const dataDir = rawDataDir ? path.resolve(rawDataDir) : undefined;
const dryRunLaunch = ["1", "true", "yes"].includes(String(process.env.PROJECTSHOW_DRY_RUN || "").trim().toLowerCase());

const app = createApp({
  host,
  port,
  ...(dataDir ? { dataDir } : {}),
  dryRunLaunch,
});

const info = await app.start();
console.log(
  `[ProjectShow] listening on http://${info.host}:${info.port} (loopback only, dataDir=${info.dataDir}${info.dryRunLaunch ? ", dryRun=true" : ""})`
);

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await app.stop();
    process.exit(0);
  });
}
