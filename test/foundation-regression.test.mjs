import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../server/app.mjs";
import { createStorage } from "../server/orchestrator/storage.mjs";
import { createSqliteStorage } from "../server/orchestrator/sqlite-storage.mjs";
import { assertDispatch, assertEvent, assertRun, assertTask, assertWarRoomMessage } from "../server/core/contracts.mjs";
import { consoleIssues, consoleSizes } from "../scripts/ci-check.mjs";

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-foundation-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const count = 50_000;
const mib = 1024 * 1024;
const round = n => Math.round(n * 100) / 100;

for (const [label, open] of [["SQLite", createSqliteStorage], ["SQLite + NDJSON", createStorage]]) {
  test(`T60 ${label} writes 50k events, reopens and pages every ID in order`, t => {
    const dir = temp(t);
    const startRSS = process.memoryUsage.rss();
    let peak = startRSS;
    const sample = () => { peak = Math.max(peak, process.memoryUsage.rss()); };
    const store = open(dir);
    const start = performance.now();
    try {
      for (let i = 0; i < count; i++) {
        store.appendEvent({ type: "work.progress", projectId: "p", taskId: "task-" + i % 50,
          runId: "run_01", payload: { i, message: "progress".repeat(16) } });
        if ((i + 1) % 500 === 0) {
          sample();
          store.flush();
        }
      }
      assert.equal(store.pendingCount, 0);
    } finally { store.close(); }
    const duration = performance.now() - start;
    const reopened = open(dir);
    try {
      sample();
      const timings = [];
      let cursor = null, seen = 0;
      do {
        const before = performance.now();
        const result = reopened.queryEvents({ cursor, projectId: "p", limit: 250 });
        timings.push(performance.now() - before);
        for (const row of result.items) assert.equal(row.payload.i, seen++);
        cursor = result.nextCursor;
        sample();
      } while (cursor !== null);
      assert.equal(seen, count);
      const last = reopened.queryEvents({ order: "desc", taskId: "task-49", limit: 1 });
      assert.equal(assertEvent(last.items[0]).payload.i, count - 1);
      timings.sort((a, b) => a - b);
      const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
      const growth = (peak - startRSS) / mib;
      t.diagnostic(JSON.stringify({ label, count, writesPerSecond: Math.round(count * 1000 / duration),
        writeMs: round(duration), pages: timings.length, p95Ms: round(p95), peakRssMiB: round(peak / mib),
        rssGrowthMiB: round(growth) }));
      assert.ok(growth < 256, "RSS growth must remain below 256 MiB");
      assert.ok(p95 < 250, "250-row query p95 exceeded 250 ms");
    } finally { reopened.close(); }
  });
}

test("T57 appending after an unterminated valid or damaged legacy line does not corrupt restart", t => {
  const root = temp(t);
  for (const [suffix, expected] of [['{"type":"valid"}', ["valid", "new"]], ['{"type":', ["new"]]]) {
    const dir = fs.mkdtempSync(path.join(root, "tail-"));
    const file = path.join(dir, "events.ndjson");
    fs.writeFileSync(file, suffix);
    const store = createStorage(dir);
    try { store.appendEvent({ type: "new" }); } finally { store.close(); }
    assert.equal(fs.readFileSync(file + ".legacy", "utf8"), suffix);
    const again = createStorage(dir);
    try { assert.deepEqual(again.readEvents(0).map(e => e.type), expected); } finally { again.close(); }
  }
});

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=T60", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8" }).trim();
}

for (const profile of ["developer", "creator"]) {
  test(`T55–T58 ${profile} validates persisted contracts, manual approval and sandbox isolation`, t => {
    const dir = temp(t);
    const root = path.join(dir, "project");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "note.md"), "base");
    const code = profile === "developer";
    if (code) {
      git(root, "init", "-qb", "main");
      git(root, "add", "note.md");
      git(root, "commit", "-qm", "base");
    }
    const app = createApp({ dataDir: path.join(dir, "data"), port: 0, dryRunLaunch: true });
    t.after(() => app.stop());
    const o = app.orchestrator;
    o.registerProject({ id: "p", name: "sample", rootPath: root, workspaceProfile: profile });
    assert.equal(o.getEffectiveWorkspaceProfile("p").profile, profile);
    o.setApprovalPolicy("direct_trust");
    const task = o.createTask("p", { id: "t", status: "ready", title: "edit", kind: code ? "code" : "creative",
      contract: { allowedPaths: ["note.md"] } });
    const { run, message } = o.dispatchWorktreeRun("t", { clientId: "local" });
    assertRun(run);
    const [entry] = run.dispatches;
    assert.throws(() => assertRun({ ...run, mode: "unknown" }), { code: "CONTRACT_RUN_MODE_ENUM" });
    assert.throws(() => assertRun({ ...run, dispatches: [{ ...entry, runId: "other" }] }),
      { field: "dispatches[0].runId", reason: "REFERENCE" });
    assert.throws(() => assertDispatch({ ...entry, status: "running" }), { code: "CONTRACT_DISPATCH_STATUS_ENUM" });
    assert.throws(() => assertDispatch({ ...entry, channel: "cli" }), { code: "CONTRACT_DISPATCH_MEMBER_ID_REQUIRED" });
    const { status, ...partial } = entry;
    assert.equal(status, "active");
    assert.throws(() => assertDispatch(partial), { code: "CONTRACT_DISPATCH_STATUS_REQUIRED" });
    assertWarRoomMessage(message);
    assert.equal(run.sandboxMode, code ? "git_worktree" : "creative_sandbox");
    fs.writeFileSync(path.join(run.worktreePath, "note.md"), "draft");
    if (code) git(run.worktreePath, "commit", "-qam", "delivery");
    o.resubmitTaskForReview("t");
    assert.equal(task.status, "pending_review");
    assert.throws(() => o.approveTaskCompletion("t", { approvedBy: "direct_trust" }), /用户/);
    assert.ok(task.supervision.requestId, "resubmission requires a review card even under direct trust");
    const review = task.supervision.requestId;
    assert.equal(o.resolveInteractionAndSync(review, { action: "approve", decidedBy: "direct_trust" }).statusCode, 403);
    assert.equal(task.status, "pending_review");
    assert.equal(o.resolveInteractionAndSync(review, { action: "approve", decidedBy: "user" }).ok, true);
    assert.equal(task.status, "done");
    assert.equal(fs.readFileSync(path.join(root, "note.md"), "utf8"), "base");
    const snapshot = o.storage.loadSnapshot();
    const saved = assertTask(snapshot.tasks[0]);
    // Run IDs are task-local. A snapshot Run usually omits its owner's IDs.
    for (const key of ["taskId", "projectId"]) {
      const wrong = structuredClone(saved);
      wrong.runs[0].dispatches[0][key] = "unrelated";
      assert.throws(() => assertTask(wrong), { field: "runs[0].dispatches[0]." + key, reason: "REFERENCE" });
    }
    assertRun(o.storage.queryRuns({ taskId: "t" }).items[0]);
    const history = o.storage.queryDispatches({ taskId: "t" }).items;
    assert.deepEqual(history.map(d => d.status), ["queued", "active", "settled"]);
    for (const d of history) assertDispatch(d);
    for (const event of o.storage.readEvents(0)) assertEvent(event);
  });
}

test("T56–T59 SIGKILL immediately after dispatch preserves history and emits lost exactly once", async t => {
  const dir = temp(t);
  const dataDir = path.join(dir, "data");
  const root = path.join(dir, "project");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "note.md"), "base");
  // No graceful shutdown or read that would flush pending SQLite writes.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { createApp } from "./server/app.mjs";
    const o = createApp({ port: 0, dataDir: process.argv[1], dryRunLaunch: true }).orchestrator;
    o.registerProject({ id: "p", name: "sample", rootPath: process.argv[2] });
    const task = o.createTask("p", { id: "t", kind: "creative", title: "edit", status: "ready" });
    o.dispatchWorktreeRun("t", { clientId: "local" });
    fs.writeSync(1, task.supervision.attemptId);
    process.kill(process.pid, "SIGKILL");
  `, dataDir, root], { encoding: "utf8", timeout: 30000 });
  assert.ifError(child.error);
  // Windows terminates the process with an exit code instead of a POSIX signal.
  if (process.platform === "win32") assert.ok(child.status > 0, child.stderr);
  else assert.equal(child.signal, "SIGKILL", child.stderr);
  const attemptId = child.stdout.trim();
  assert.ok(attemptId);
  for (const expected of [1, 0]) {
    const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
    try {
      const o = app.orchestrator;
      const lost = o.reconciliationReport.filter(e => e.action === "dispatch_lost");
      assert.deepEqual(lost.map(e => e.attemptId), expected ? [attemptId] : []);
      assert.deepEqual(o.streamProgress().activeDispatches, []);
      const history = o.storage.queryDispatches({ attemptId }).items;
      assert.deepEqual(history.map(d => d.status), ["queued", "active", "lost"]);
      for (const d of history) assertDispatch(d);
      const run = assertRun(o.storage.queryRuns({ taskId: "t" }).items[0]);
      assert.equal(run.dispatches[0].status, "lost");
      const db = new DatabaseSync(o.storage.dbPath, { readOnly: true });
      try {
        const rows = db.prepare("SELECT data FROM sse_events WHERE name = 'dispatch.lost'").all();
        assert.deepEqual(rows.map(r => JSON.parse(r.data).dispatchId), [attemptId]);
      } finally { db.close(); }
    } finally { await app.stop(); }
  }
});

test("T59 HTTP reconnect mid-replay survives restart with every SQLite update exactly once", async t => {
  const dataDir = temp(t);
  const open = () => createApp({ port: 0, dataDir, dryRunLaunch: true });
  let app = open();
  t.after(() => app.stop());
  let info = await app.start();
  const received = [];
  let cursor = 0;
  async function consume(until, duringReplay) {
    const headers = { "x-ps-token": info.token };
    if (cursor) headers["Last-Event-ID"] = String(cursor);
    const response = await fetch("http://127.0.0.1:" + info.port + "/stream?lastEventId=0",
      { headers, signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      duringReplay?.();
      let pending = "";
      for (;;) {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        const frames = (pending + value).split("\n\n");
        pending = frames.pop();
        for (const frame of frames) {
          const fields = Object.fromEntries(frame.split("\n").map(line => {
            const i = line.indexOf(": ");
            return [line.slice(0, i), line.slice(i + 2)];
          }));
          const id = Number(fields.id);
          assert.ok(id > cursor);
          cursor = id;
          if (fields.event === "ui.layout") received.push({ id, mode: JSON.parse(fields.data).floatbarMode });
          if (until(fields.event)) return;
        }
      }
    } finally { await reader.cancel(); }
  }
  function publish(n) {
    for (let i = 0; i < n; i++) app.orchestrator.updateUiLayout({ floatbarMode: i % 2 ? "bar" : "dot" });
  }
  await consume(name => name === "hello");
  publish(1024);
  await consume(() => received.length === 137);
  await app.stop();
  app = open();
  info = await app.start();
  await consume(() => received.length === 1056, () => publish(32));
  const db = new DatabaseSync(app.orchestrator.storage.dbPath, { readOnly: true });
  try {
    const logs = db.prepare("SELECT id, data FROM sse_events WHERE name = 'ui.layout' ORDER BY id").all();
    assert.equal(logs.length, 1056);
    assert.deepEqual(received, logs.map(row => ({ id: row.id, mode: JSON.parse(row.data).floatbarMode })));
  } finally { db.close(); }
});

test("T60 console imports, DOM references and JavaScript budgets use the CI rules", t => {
  const sources = new Map();
  for (const file of fs.readdirSync("web", { recursive: true })) {
    if (!/\.(m?js|css|html)$/.test(file)) continue;
    sources.set("web/" + file.replaceAll(path.sep, "/"), fs.readFileSync(path.join("web", file), "utf8"));
  }
  assert.deepEqual(consoleIssues(sources), []);
  for (const [label, size, limit] of consoleSizes(sources)) {
    t.diagnostic(label + " bytes " + size + "/" + limit);
    assert.ok(size > 0 && size <= limit, label);
  }
});
