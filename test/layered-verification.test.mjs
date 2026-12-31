import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import { buildLayeredVerificationPlan } from "../server/orchestrator/verification-policy.mjs";
import { createMergeTransactions } from "../server/orchestrator/merge-transaction.mjs";

// 本文件会嵌套启动 node --test；不能让其继承父运行器的 child 标记而跳过真实测试。
delete process.env.NODE_TEST_CONTEXT;

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const put = (root, file, text) => {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, "utf8");
};

function writeNodeProject(root, { failB = false } = {}) {
  put(root, "package.json", JSON.stringify({ scripts: { test: "node --test test/*.test.mjs" } }, null, 2));
  put(root, "src/a.mjs", "export const a = () => 'a';\n");
  put(root, "src/b.mjs", "export const b = () => 'b';\n");
  put(root, "test/a.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { a } from "../src/a.mjs";',
    'test("a", () => assert.equal(a(), "a"));',
    "",
  ].join("\n"));
  put(root, "test/b.test.mjs", [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { b } from "../src/b.mjs";',
    failB ? 'test("b", () => assert.fail("unrelated full-suite failure"));' : 'test("b", () => assert.equal(b(), "b"));',
    "",
  ].join("\n"));
}

function nodeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-layered-policy-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeNodeProject(root);
  return root;
}

async function api(base, token, method, route, body) {
  const response = await fetch(base + route, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json();
  assert.equal(response.ok, true, `${method} ${route}: ${JSON.stringify(data)}`);
  return data;
}

test("layered policy selects only tests affected through the reverse import graph", t => {
  const root = nodeProject(t);
  const plan = buildLayeredVerificationPlan({
    workDir: root,
    commands: ["npm test"],
    changedFiles: ["src/a.mjs"],
  });
  assert.equal(plan.scope, "targeted");
  assert.equal(plan.reason, "affected_tests");
  assert.equal(plan.fullDeferred, true);
  assert.deepEqual(plan.affectedTests, ["test/a.test.mjs"]);
  assert.deepEqual(plan.generatedTests, ["test/a.test.mjs"]);
  assert.deepEqual(plan.deferredCommands, ["npm test"]);
  assert.equal(plan.commands.length, 1);
  assert.match(plan.commands[0], /test\/a\.test\.mjs/);
  assert.doesNotMatch(plan.commands[0], /test\/b\.test\.mjs/);
});

test("layered policy ignores example imports in strings and unrelated dynamic test loads", t => {
  const root = nodeProject(t);
  fs.appendFileSync(path.join(root, "test/a.test.mjs"), [
    'const example = "import \\\"../src/missing.mjs\\\"; require(\\\"../src/gone.mjs\\\")";',
    '// import "../src/also-missing.mjs";',
    'const emoji = "📄";',
    'test("literal dynamic import after emoji", async () => { await import("../src/b.mjs"); });',
    "",
  ].join("\n"));
  fs.appendFileSync(path.join(root, "test/b.test.mjs"),
    'test("isolated dynamic fixture", async specifier => { await import(specifier); });\n');
  const plan = buildLayeredVerificationPlan({ workDir: root, commands: ["npm test"], changedFiles: ["src/a.mjs"] });
  assert.equal(plan.scope, "targeted");
  assert.deepEqual(plan.affectedTests, ["test/a.test.mjs"]);
});

test("layered policy still detects non-literal imports inside template expressions", t => {
  const root = nodeProject(t);
  fs.appendFileSync(path.join(root, "src/a.mjs"),
    'export const render = async specifier => `${await import(specifier)}`;\n');
  const plan = buildLayeredVerificationPlan({ workDir: root, commands: ["npm test"], changedFiles: ["src/a.mjs"] });
  assert.equal(plan.scope, "full");
  assert.equal(plan.reason, "incomplete_import_graph");
});

test("layered policy deduplicates explicit targeted tests and honors required full runs", t => {
  const root = nodeProject(t);
  const targeted = buildLayeredVerificationPlan({
    workDir: root,
    commands: ["node --test test/a.test.mjs", "npm test"],
    changedFiles: ["src/a.mjs"],
  });
  assert.equal(targeted.scope, "targeted");
  assert.deepEqual(targeted.generatedTests, []);
  assert.deepEqual(targeted.commands, ["node --test test/a.test.mjs"]);
  assert.deepEqual(targeted.deferredCommands, ["npm test"]);

  const full = buildLayeredVerificationPlan({
    workDir: root,
    commands: ["node --test test/a.test.mjs", "npm test"],
    changedFiles: ["src/a.mjs"],
    requireFull: true,
    fullReason: "manual_full",
  });
  assert.equal(full.scope, "full");
  assert.equal(full.reason, "manual_full");
  assert.equal(full.fullDeferred, false);
  assert.deepEqual(full.commands, ["node --test test/a.test.mjs", "npm test"]);
});

test("layered policy falls back to full verification whenever impact is not provable", async t => {
  const cases = [
    { name: "shared test configuration", files: ["package.json"], reason: "shared_test_configuration" },
    { name: "uncovered changed file", files: ["docs/note.md"], reason: "changed_file_not_covered" },
    { name: "missing changed files", files: [], reason: "missing_changed_files" },
    { name: "all tests affected", files: ["src/a.mjs", "src/b.mjs"], reason: "all_tests_affected" },
  ];
  for (const item of cases) {
    await t.test(item.name, t => {
      const root = nodeProject(t);
      const plan = buildLayeredVerificationPlan({ workDir: root, commands: ["npm test"], changedFiles: item.files });
      assert.equal(plan.scope, "full");
      assert.equal(plan.reason, item.reason);
      assert.deepEqual(plan.commands, ["npm test"]);
      assert.equal(plan.fullDeferred, false);
    });
  }

  await t.test("unresolved static import", t => {
    const root = nodeProject(t);
    fs.appendFileSync(path.join(root, "test/a.test.mjs"), 'import "../src/missing.mjs";\n');
    const plan = buildLayeredVerificationPlan({ workDir: root, commands: ["npm test"], changedFiles: ["src/a.mjs"] });
    assert.equal(plan.scope, "full");
    assert.equal(plan.reason, "incomplete_import_graph");
  });

  await t.test("non-literal dynamic import", t => {
    const root = nodeProject(t);
    fs.appendFileSync(path.join(root, "src/a.mjs"), "export const lazy = specifier => import(specifier);\n");
    const plan = buildLayeredVerificationPlan({ workDir: root, commands: ["npm test"], changedFiles: ["src/a.mjs"] });
    assert.equal(plan.scope, "full");
    assert.equal(plan.reason, "incomplete_import_graph");
  });

  await t.test("unsupported test script", t => {
    const root = nodeProject(t);
    put(root, "package.json", JSON.stringify({ scripts: { test: "node scripts/custom-runner.mjs" } }));
    const plan = buildLayeredVerificationPlan({ workDir: root, commands: ["npm test"], changedFiles: ["src/a.mjs"] });
    assert.equal(plan.scope, "full");
    assert.equal(plan.reason, "unsupported_full_test_script");
  });
});

test("HTTP verification uses targeted leaf runs, manual full runs, and a full phase gate", async t => {
  const root = nodeProject(t);
  git(root, "init", "-qb", "main");
  git(root, "config", "user.email", "layered@projectshow.local");
  git(root, "config", "user.name", "ProjectShow Layered Test");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  fs.appendFileSync(path.join(root, "src/a.mjs"), "export const extra = true;\n");

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-layered-http-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let info;
  try {
    info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const call = (method, route, body) => api(base, info.token, method, route, body);
    const project = await call("POST", "/api/projects", { name: "Layered", rootPath: root });
    const projectId = project.project.id;
    const create = body => call("POST", `/api/projects/${projectId}/tasks`, body);
    await create({ id: "phase", title: "阶段", status: "ready" });
    const first = await create({
      id: "leaf_a", parentId: "phase", title: "叶任务 A", status: "pending_review",
      contract: { allowedPaths: ["src/**"], verifyCommands: ["npm test"] },
    });
    assert.equal(first.task.status, "pending_review");
    assert.equal(first.task.contract.verificationPolicy, "layered");
    await create({
      id: "leaf_b", parentId: "phase", title: "叶任务 B", status: "ready",
      contract: { allowedPaths: ["src/**"], verifyCommands: ["npm test"] },
    });

    const initial = await call("GET", "/api/tasks/leaf_a/review");
    assert.equal(initial.review.verificationPlan.scope, "targeted");
    assert.deepEqual(initial.review.verificationPlan.affectedTests, ["test/a.test.mjs"]);
    assert.deepEqual(initial.review.contractVerifyCommands, ["npm test"]);

    const targeted = await call("POST", "/api/tasks/leaf_a/verify-commands", {});
    assert.equal(targeted.verifyRun.allPassed, true);
    assert.equal(targeted.verifyRun.verificationPlan.scope, "targeted");
    assert.match(targeted.verifyRun.results[0].command, /test\/a\.test\.mjs/);
    assert.doesNotMatch(targeted.verifyRun.results[0].command, /test\/b\.test\.mjs/);

    const manualFull = await call("POST", "/api/tasks/leaf_a/verify-commands", { full: true });
    assert.equal(manualFull.verifyRun.allPassed, true);
    assert.equal(manualFull.verifyRun.verificationPlan.scope, "full");
    assert.equal(manualFull.verifyRun.verificationPlan.reason, "manual_full");
    assert.deepEqual(manualFull.verifyRun.results.map(result => result.command), ["npm test"]);

    await call("POST", "/api/tasks/leaf_a/approve", { summary: "第一层叶任务完成" });
    const gate = await call("GET", "/api/tasks/leaf_b/review");
    assert.equal(gate.review.verificationPlan.scope, "full");
    assert.equal(gate.review.verificationPlan.reason, "phase_gate");
    assert.deepEqual(gate.review.verifyCommands, ["npm test"]);

    const phase = await call("GET", "/api/tasks/phase/review");
    assert.equal(phase.review.verificationPlan.scope, "full");
    assert.equal(phase.review.verificationPlan.reason, "phase_node");

    await create({
      id: "high_risk", title: "高风险契约", status: "ready",
      contract: { allowedPaths: ["src/**"], verifyCommands: ["npm test"], verificationPolicy: "always_full" },
    });
    const highRisk = await call("GET", "/api/tasks/high_risk/review");
    assert.equal(highRisk.review.verificationPlan.scope, "full");
    assert.equal(highRisk.review.verificationPlan.reason, "contract_always_full");
  } finally {
    await app.stop();
  }
});

function mergeProject(t, { failB = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-layered-merge-"));
  const root = path.join(tmp, "main");
  const sourceDir = path.join(tmp, "task");
  fs.mkdirSync(root);
  writeNodeProject(root, { failB });
  git(root, "init", "-qb", "main");
  git(root, "config", "user.email", "layered@projectshow.local");
  git(root, "config", "user.name", "ProjectShow Layered Test");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "worktree", "add", "-b", "td/layered", sourceDir);
  const manager = createMergeTransactions();
  t.after(() => {
    manager.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const spec = {
    taskId: "layered", runId: "run_layered", root, sourceDir, taskBranch: "td/layered",
    contract: { allowedPaths: ["src/**", "docs/**"], verifyCommands: ["npm test", "npm run test"] },
  };
  return {
    root, sourceDir, spec, manager,
    invoke: (operation, args = {}) => manager.execute(spec, operation, args),
    head: () => git(root, "rev-parse", "HEAD"),
  };
}

test("merge transaction accepts a complete targeted plan even when full commands coalesce", async t => {
  const harness = mergeProject(t);
  fs.appendFileSync(path.join(harness.sourceDir, "src/a.mjs"), "export const merged = true;\n");
  git(harness.sourceDir, "add", ".");
  git(harness.sourceDir, "commit", "-qm", "change a");
  const base = harness.head();
  const { transactionId } = await harness.invoke("prepare");
  const check = await harness.invoke("verify", { transactionId });
  assert.equal(check.verificationPlan.scope, "targeted");
  assert.equal(check.verificationPlan.commands.length, 1);
  assert.equal(check.tests.length, 1);
  assert.equal(check.verified, true);
  assert.equal(harness.head(), base);
  await assert.rejects(harness.invoke("publish", { transactionId }), { code: "USER_APPROVAL_REQUIRED" });
  const published = await harness.invoke("publish", { transactionId, confirmedBy: "user" });
  assert.equal(published.ok, true);
  assert.equal(harness.head(), check.candidateCommit);
});

test("merge transaction keeps full-suite failure blocking when impact analysis falls back", async t => {
  const harness = mergeProject(t, { failB: true });
  harness.spec.contract.verifyCommands = ["npm test"];
  put(harness.sourceDir, "docs/note.md", "full verification required\n");
  git(harness.sourceDir, "add", ".");
  git(harness.sourceDir, "commit", "-qm", "change docs");
  assert.throws(() => execFileSync("npm", ["test"], { cwd: harness.sourceDir, stdio: "pipe" }), "fixture 的全量测试必须真实失败");
  const base = harness.head();
  let failure = null;
  let unexpected = null;
  try {
    unexpected = await harness.invoke("publish", { confirmedBy: "user" });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, `全量失败不得发布，实际结果：${JSON.stringify(unexpected)}`);
  assert.equal(failure.code, "MERGE_VERIFY_FAILED");
  assert.equal(failure.details.verificationPlan.scope, "full");
  assert.equal(failure.details.verificationPlan.reason, "changed_file_not_covered");
  assert.equal(failure.details.tests[0].ok, false);
  assert.equal(harness.head(), base);
});
