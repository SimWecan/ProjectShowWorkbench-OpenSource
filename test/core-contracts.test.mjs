import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ContractError, contractFields, assertRun, assertTask, assertDispatch, assertEvent, assertWarRoomMessage,
} from "../server/core/contracts.mjs";
import { contractIssues, secretIssues } from "../scripts/ci-check.mjs";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import { VALID_STATUSES } from "../server/orchestrator/state-machine.mjs";

const ts = "2026-12-24T10:00:00.000Z";
const run = {
  id: "run_01", attempt: 1, clientId: "local", sandboxMode: "git_worktree",
  branch: "td/task-r1", worktreePath: "work/task-r1", baseCommit: "a".repeat(40),
  pid: null, logPath: null, checkpoints: ["refs/heads/checkpoint"], startedAt: ts,
};
const task = {
  id: "task", projectId: "project", title: "Review changes", kind: "code", status: "running",
  parentId: null, dependsOn: [], direction: "review", difficulty: null,
  activeRunId: run.id, runs: [run], createdAt: ts, updatedAt: ts,
  contract: { goal: "", nonGoals: [], allowedPaths: ["server/**"], forbiddenPaths: [],
    contextFiles: [], verifyCommands: ["npm test"], verificationPolicy: "layered" },
};
const dispatch = { projectId: task.projectId, taskId: task.id, runId: run.id, clientId: run.clientId };
const message = {
  id: "msg1", projectId: null, taskId: null, runId: null, sender: "Planner",
  role: "assistant", mode: "discuss", text: "Ready", ok: true, createdAt: ts,
};

function rejected(check, value, field, reason) {
  assert.throws(() => check(value), err => {
    assert.ok(err instanceof ContractError);
    assert.equal(err.contract, check.name.slice(6));
    assert.equal(err.field, field);
    assert.equal(err.reason, reason);
    assert.match(err.code, /^CONTRACT_[A-Z_]+$/);
    assert.equal(err.statusCode, 400);
    return true;
  });
}

test("contract assertions are read-only and reject malformed roots without coercion", () => {
  for (const [check, example] of [
    [assertRun, run], [assertTask, task], [assertEvent, { type: "project.registered", ts }],
    [assertDispatch, dispatch], [assertWarRoomMessage, message],
  ]) {
    const copy = Object.freeze(structuredClone(example));
    assert.equal(check(copy), copy);
    assert.deepEqual(copy, example);
    for (const value of [null, undefined, "{}", false, [], new Date(), Object.create(example)]) {
      rejected(check, value, "root", "TYPE");
    }
  }
  const accessor = Object.defineProperty({ ...task }, "title", {
    enumerable: true, get() { throw new Error("should not execute"); },
  });
  rejected(assertTask, accessor, "title", "TYPE");
});

test("Run validates the worktree, checkpoint array, attempt and GUI timeout delivery", () => {
  assertRun({ ...run, delivery: { channel: "gui_bridge", attemptId: "try-1", timedOut: true, awaitingCommit: true } });
  assertRun({ ...run, sandboxMode: "creative_sandbox", baseCommit: "0".repeat(64), startedAt: "2026-02-28T08:00:00Z" });
  for (const attempt of [0, -1, 1.2, "1", Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    rejected(assertRun, { ...run, attempt }, "attempt", "RANGE");
  }
  rejected(assertRun, { ...run, pid: 0 }, "pid", "RANGE");
  rejected(assertRun, { ...run, sandboxMode: "live" }, "sandboxMode", "ENUM");
  rejected(assertRun, { ...run, baseCommit: "short" }, "baseCommit", "FORMAT");
  rejected(assertRun, { ...run, checkpoints: new Array(1) }, "checkpoints[0]", "REQUIRED");
  rejected(assertRun, { ...run, stoppedAt: "2025-01-01T00:00:00Z" }, "stoppedAt", "ORDER");
  rejected(assertRun, { ...run, startedAt: "2026-02-29T00:00:00Z" }, "startedAt", "TIMESTAMP");
  rejected(assertRun, { ...run, delivery: { attemptId: "a", channel: "cli", ok: 1 } }, "delivery.ok", "TYPE");
});

test("Task matches all workflow statuses, nullable difficulty, imported contracts and references", () => {
  for (const status of VALID_STATUSES) assertTask({ ...task, status });
  for (const difficulty of [null, 0.1, 1]) assertTask({ ...task, difficulty });
  const imported = structuredClone(task);
  delete imported.contract.verificationPolicy;
  assertTask({ ...imported, kind: "report", activeRunId: null, runs: [] });
  for (const difficulty of [0, 1.01, "0.5", NaN]) rejected(assertTask, { ...task, difficulty }, "difficulty", "RANGE");
  for (const id of ["", "..", "__proto__", "a/b", "bad\nid"]) rejected(assertTask, { ...task, id }, "id", "ID");
  rejected(assertTask, { ...task, status: "shipped" }, "status", "ENUM");
  rejected(assertTask, { ...task, direction: "unknown" }, "direction", "ENUM");
  rejected(assertTask, { ...task, parentId: task.id }, "parentId", "SELF");
  rejected(assertTask, { ...task, dependsOn: [task.id] }, "dependsOn[0]", "SELF");
  rejected(assertTask, { ...task, dependsOn: ["a", "a"] }, "dependsOn[1]", "DUPLICATE");
  rejected(assertTask, { ...task, activeRunId: "other" }, "activeRunId", "REFERENCE");
  rejected(assertTask, { ...task, runs: [run, run] }, "runs[1].id", "DUPLICATE");
  rejected(assertTask, { ...task, runs: [{ ...run, projectId: "other" }] }, "runs[0].projectId", "REFERENCE");
  rejected(assertTask, { ...task, contract: { ...task.contract, verifyCommands: [""] } }, "contract.verifyCommands[0]", "TEXT");
});

test("error codes are stable across array positions and omit caller-provided data", () => {
  const bad = { ...run, attempt: "untrusted-input" };
  for (const runs of [[bad], [run, bad]]) {
    assert.throws(() => assertTask({ ...task, runs }), error => {
      assert.equal(error.code, "CONTRACT_TASK_RUNS_ATTEMPT_RANGE");
      assert.equal(error.field, "runs[" + (runs.length - 1) + "].attempt");
      assert.ok(!String(error.stack).includes(bad.attempt));
      assert.ok(!JSON.stringify(error).includes(bad.attempt));
      return true;
    });
  }
});

test("Dispatch separates worktree creation from subsequent delivery attempts", () => {
  const delivery = { projectId: "p", taskId: "t", runId: "r", memberId: "m", channel: "cli", attemptId: "a" };
  assertDispatch(dispatch);
  assertDispatch(delivery);
  assertEvent({ type: "task.delivery_started", ts, ...delivery });
  const { attemptId, ...incomplete } = delivery;
  rejected(assertDispatch, incomplete, "attemptId", "REQUIRED");
  rejected(assertDispatch, { ...delivery, channel: "mcp" }, "channel", "ENUM");
  rejected(assertDispatch, { ...dispatch, runId: null }, "runId", "ID");
  rejected(assertEvent, { type: "task.dispatched", ts, ...delivery }, "clientId", "REQUIRED");
  rejected(assertEvent, { type: "task.delivery_started", ts, ...dispatch }, "memberId", "REQUIRED");
});

test("Event accepts journal extensions and validates transition fields without demanding a project", () => {
  const transition = { type: "task.transition", ts, taskId: "t", from: "running", to: "pending_review" };
  assertEvent({ ...transition, unlocked: [] });
  assertEvent({ type: "extension.custom", ts, payload: { size: 12 }, seq: 42 });
  rejected(assertEvent, { ...transition, from: "active" }, "from", "ENUM");
  rejected(assertEvent, { ...transition, seq: -1 }, "seq", "RANGE");
  rejected(assertEvent, { ts, type: "bad\nevent" }, "type", "FORMAT");
  rejected(assertEvent, { type: "task.created" }, "ts", "REQUIRED");
  rejected(assertEvent, { type: "custom", ts, payload: [] }, "payload", "TYPE");
  rejected(assertEvent, { type: "task.created", ts, taskId: "t", projectId: "p", status: "mystery" }, "status", "ENUM");
  const cycle = {};
  cycle.loop = cycle;
  for (const payload of [cycle, { values: [NaN] }, { count: 1n }, { data: undefined }]) {
    rejected(assertEvent, { type: "custom", ts, payload }, "payload", "TYPE");
  }
});

test("WarRoomMessage handles global conversations and task-scoped messages", () => {
  assertWarRoomMessage(message);
  assertWarRoomMessage({ ...message, ...dispatch, latencyMs: 0, memberKind: "gui", mode: "develop" });
  rejected(assertWarRoomMessage, { ...message, runId: "r" }, "taskId", "REFERENCE");
  rejected(assertWarRoomMessage, { ...message, role: "admin" }, "role", "ENUM");
  rejected(assertWarRoomMessage, { ...message, mode: "run" }, "mode", "ENUM");
  rejected(assertWarRoomMessage, { ...message, text: "  " }, "text", "TEXT");
  rejected(assertWarRoomMessage, { ...message, latencyMs: Infinity }, "latencyMs", "RANGE");
});

test("real creative sandbox writes conform across task, run, dispatch, WAL and chat", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-contract-"));
  const dataDir = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "chapter.md"), "Draft");
  const orch = createOrchestrator({ dataDir });
  t.after(() => {
    orch.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const project = orch.registerProject({ name: "Contract test", rootPath: workspace });
  const draft = orch.createTask(project.id, { kind: "creative", title: "Edit", status: "ready" });
  assertTask(draft);
  const result = orch.dispatchWorktreeRun(draft.id, { clientId: "local" });
  assert.equal(assertRun(result.run).sandboxMode, "creative_sandbox");
  assertTask(result.task);
  assertWarRoomMessage(result.message);
  const history = fs.readFileSync(path.join(dataDir, "events.ndjson"), "utf8").trim().split("\n").map(JSON.parse);
  for (const event of history) assertEvent(event);
  const logged = assertDispatch(history.find(e => e.type === "task.dispatched"));
  assert.equal(logged.runId, result.task.activeRunId);
  assert.equal(logged.taskId, result.message.taskId);
  const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8"));
  assertTask(snapshot.tasks[0]);
});

test("static CI rejects missing, duplicated and drifting JSDoc declarations", () => {
  const src = fs.readFileSync(new URL("../server/core/contracts.mjs", import.meta.url), "utf8");
  assert.deepEqual(contractIssues(src), []);
  assert.ok(Object.isFrozen(contractFields.Task));
  for (const changed of [
    src.replace("@typedef {object} Event", "@typedef {object} Missing"),
    src.replace("@property {number} attempt", "@property {string} attempt"),
    src.replace("@property {string} [taskId]", "@property {string} taskId"),
    src.replace("@property {number|null} [pid]", "@property {number} [pid]"),
    src.replace("@property {string} sender", "@property {string} sender\n * @property {string} sender"),
    src.replace("@property {string} sender", "@property {string} sender\n * @property {string} extra"),
  ]) assert.ok(contractIssues(changed).length > 0);
});

test("CI matches only the reviewed synthetic token, not a changed or additional finding", () => {
  const file = "test/secretary-local.test.mjs";
  const source = fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
  assert.deepEqual(secretIssues(file, source), []);
  const findings = secretIssues("unreviewed.mjs", source);
  assert.equal(findings.length, 1);
  const changed = source.replace(/Bearer /, "Bearer changed");
  assert.ok(secretIssues(file, changed).length > 0);
  const additional = "token = '" + "x".repeat(24) + "'";
  assert.ok(secretIssues(file, source + "\n" + additional).length >= 2);
});
