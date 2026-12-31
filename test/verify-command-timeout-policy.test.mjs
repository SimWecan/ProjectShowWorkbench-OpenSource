import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  VERIFY_COMMAND_TYPES,
  VERIFY_TIMEOUT_POLICY,
  classifyVerifyCommand,
  executeTaskVerifyCommands,
  resolveVerifyCommandTimeout,
} from "../server/orchestrator/review.mjs";

const NODE = process.execPath;

function fixture(t, commands) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-verify-timeout-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const task = {
    id: "tsk_verify_timeout",
    projectId: "prj_verify_timeout",
    contract: { verifyCommands: commands },
    runs: [{ id: "run_verify_timeout", worktreePath: dir }],
    activeRunId: "run_verify_timeout",
  };
  return { dir, task, project: { id: task.projectId, rootPath: dir } };
}

function successfulHistory(command, durationMs) {
  return {
    allPassed: true,
    aborted: false,
    partial: false,
    results: [{ command, ok: true, timedOut: false, aborted: false, durationMs }],
  };
}

test("T17 分类定向单测、全量测试和普通命令，并分别钳制默认超时与硬上限", () => {
  const { TARGETED_TEST, FULL_TEST, GENERAL } = VERIFY_COMMAND_TYPES;
  assert.equal(classifyVerifyCommand("node --test test/example.test.mjs"), TARGETED_TEST);
  assert.equal(classifyVerifyCommand("node --test test/a.test.mjs test/b.test.mjs"), TARGETED_TEST);
  assert.equal(classifyVerifyCommand("node --test"), FULL_TEST);
  assert.equal(classifyVerifyCommand("node --test test/*.test.mjs"), FULL_TEST);
  assert.equal(classifyVerifyCommand("npm test"), FULL_TEST);
  assert.equal(classifyVerifyCommand("npm run test"), FULL_TEST);
  assert.equal(classifyVerifyCommand("node --test test/a.test.mjs && npm test"), FULL_TEST);
  assert.equal(classifyVerifyCommand("npm run lint"), GENERAL);
  assert.equal(classifyVerifyCommand(""), GENERAL);

  for (const [command, type] of [
    ["node --test test/example.test.mjs", TARGETED_TEST],
    ["npm test", FULL_TEST],
    ["npm run lint", GENERAL],
  ]) {
    const policy = VERIFY_TIMEOUT_POLICY[type];
    assert.equal(resolveVerifyCommandTimeout(command), policy.defaultTimeoutMs);
    assert.equal(resolveVerifyCommandTimeout(command, { timeoutMs: 1 }), 1000);
    assert.equal(resolveVerifyCommandTimeout(command, { timeoutMs: 999999999 }), policy.maxTimeoutMs);
  }
  assert.ok(VERIFY_TIMEOUT_POLICY[FULL_TEST].defaultTimeoutMs > VERIFY_TIMEOUT_POLICY[TARGETED_TEST].defaultTimeoutMs);
  assert.ok(VERIFY_TIMEOUT_POLICY[FULL_TEST].maxTimeoutMs > VERIFY_TIMEOUT_POLICY[TARGETED_TEST].maxTimeoutMs);
});

test("T17 全量测试只采纳同命令成功历史耗时，自适应延长但不突破硬上限", () => {
  const command = "npm test";
  const policy = VERIFY_TIMEOUT_POLICY[VERIFY_COMMAND_TYPES.FULL_TEST];
  const task = { evidence: { verifyRun: successfulHistory(command, 240000) } };
  assert.equal(resolveVerifyCommandTimeout(command, { task }), 365000);
  assert.equal(
    resolveVerifyCommandTimeout(command, { task, timeoutMs: 120000 }),
    120000,
    "显式超时必须优先于历史自适应",
  );

  for (const unreliable of [
    { ...successfulHistory(command, 800000), allPassed: false },
    { ...successfulHistory(command, 800000), aborted: true },
    { ...successfulHistory(command, 800000), partial: true },
    successfulHistory("npm run other-test", 800000),
    {
      allPassed: true,
      results: [{ command, ok: false, timedOut: true, aborted: false, durationMs: 800000 }],
    },
    { allPassed: true, results: [{ command, ok: true, durationMs: Number.NaN }] },
  ]) {
    assert.equal(resolveVerifyCommandTimeout(command, { task: { evidence: { verifyRun: unreliable } } }), policy.defaultTimeoutMs);
  }

  const precheckTask = {
    precheck: { checks: { verify: successfulHistory(command, 400000) } },
  };
  assert.equal(resolveVerifyCommandTimeout(command, { task: precheckTask }), 605000);
  assert.equal(
    resolveVerifyCommandTimeout(command, { task: { evidence: { verifyRun: successfulHistory(command, 3600000) } } }),
    policy.maxTimeoutMs,
  );
});

test("T17 只执行契约内命令，结果记录分类、实际 timeoutMs 和策略来源", async (t) => {
  const allowed = `"${NODE}" -e "require('node:fs').writeFileSync('contract-allowed.txt','ok')"`;
  const { dir, task, project } = fixture(t, [allowed]);
  const result = await executeTaskVerifyCommands({
    task,
    project,
    command: `"${NODE}" -e "require('node:fs').writeFileSync('contract-forbidden.txt','bad')"`,
  });
  assert.equal(result.allPassed, true);
  assert.equal(fs.existsSync(path.join(dir, "contract-allowed.txt")), true);
  assert.equal(fs.existsSync(path.join(dir, "contract-forbidden.txt")), false);
  assert.equal(result.results[0].commandType, VERIFY_COMMAND_TYPES.GENERAL);
  assert.equal(result.results[0].timeoutMs, VERIFY_TIMEOUT_POLICY.general.defaultTimeoutMs);
  assert.equal(result.results[0].defaultTimeoutMs, VERIFY_TIMEOUT_POLICY.general.defaultTimeoutMs);
  assert.equal(result.results[0].maxTimeoutMs, VERIFY_TIMEOUT_POLICY.general.maxTimeoutMs);
  assert.equal(result.results[0].timeoutSource, "default");
});

test("T17 真实 npm test 使用全量默认预算，下一轮采纳可靠历史耗时", async (t) => {
  const { task, project } = fixture(t, ["npm test"]);
  fs.writeFileSync(path.join(project.rootPath, "package.json"), JSON.stringify({
    name: "ps-verify-timeout-fixture",
    private: true,
    scripts: { test: `${NODE} -e "console.log('full_test_ok')"` },
  }), "utf8");

  const first = await executeTaskVerifyCommands({ task, project });
  assert.equal(first.allPassed, true, JSON.stringify(first));
  assert.equal(first.results[0].commandType, VERIFY_COMMAND_TYPES.FULL_TEST);
  assert.equal(first.results[0].timeoutMs, VERIFY_TIMEOUT_POLICY.full_test.defaultTimeoutMs);
  assert.equal(first.results[0].timeoutSource, "default");
  assert.match(first.results[0].stdout, /full_test_ok/);

  task.evidence = {
    verifyRun: {
      ...first,
      results: [{ ...first.results[0], durationMs: 240000 }],
    },
  };
  const adapted = await executeTaskVerifyCommands({ task, project });
  assert.equal(adapted.allPassed, true, JSON.stringify(adapted));
  assert.equal(adapted.results[0].timeoutMs, 365000);
  assert.equal(adapted.results[0].timeoutSource, "history");
  assert.equal(adapted.results[0].historyDurationMs, 240000);
});

test("T17 超时只终止对应进程树，保留脱敏输出且不影响并行验收", async (t) => {
  const { dir, task, project } = fixture(t, []);
  const lateMarker = path.join(dir, "timed-out-child-survived.txt");
  const controlMarker = path.join(dir, "control-finished.txt");
  const secret = ["sk", "1234567890abcdefghijklmnop"].join("-");
  fs.writeFileSync(path.join(dir, "timeout-fixture.cjs"), `
    const { spawn } = require("node:child_process");
    const marker = ${JSON.stringify(lateMarker)};
    const childSource = 'setTimeout(() => require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "late"), 1600)';
    spawn(process.execPath, ["-e", childSource], { stdio: "ignore" });
    console.log(${JSON.stringify(secret)});
    setTimeout(() => {}, 5000);
  `);
  fs.writeFileSync(path.join(dir, "control-fixture.cjs"), `
    setTimeout(() => {
      require("node:fs").writeFileSync(${JSON.stringify(controlMarker)}, "ok");
    }, 1100);
  `);
  task.contract.verifyCommands = [`"${NODE}" timeout-fixture.cjs`];
  const control = fixture(t, [`"${NODE}" control-fixture.cjs`]);
  fs.copyFileSync(path.join(dir, "control-fixture.cjs"), path.join(control.dir, "control-fixture.cjs"));

  const controllers = [new AbortController(), new AbortController()];
  t.after(() => controllers.forEach(controller => controller.abort()));
  const [timedOut, controlResult] = await Promise.all([
    executeTaskVerifyCommands({ task, project, timeoutMs: 1000, signal: controllers[0].signal }),
    executeTaskVerifyCommands({ task: control.task, project: control.project, timeoutMs: 5000, signal: controllers[1].signal }),
  ]);
  await new Promise(resolve => setTimeout(resolve, 800));

  assert.equal(timedOut.results[0].timedOut, true);
  assert.equal(timedOut.results[0].exitCode, 124);
  assert.equal(timedOut.results[0].timeoutMs, 1000);
  assert.equal(timedOut.results[0].timeoutSource, "override");
  assert.ok(timedOut.results[0].stdout.includes("REDACTED"));
  assert.ok(!JSON.stringify(timedOut).includes(secret));
  assert.equal(fs.existsSync(lateMarker), false, "超时命令的子进程必须一并终止");
  assert.equal(controlResult.allPassed, true);
  assert.equal(controlResult.results[0].timedOut, false);
  assert.equal(fs.existsSync(controlMarker), true, "另一验收进程树不得被误杀");
});

test("T17 用户主动中止保留分类与实际超时，不继续执行后续命令", async (t) => {
  const { dir, task, project } = fixture(t, [
    `"${NODE}" -e "setTimeout(() => {}, 5000)"`,
    `"${NODE}" -e "require('node:fs').writeFileSync('after-abort.txt','bad')"`,
  ]);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const pending = executeTaskVerifyCommands({ task, project, timeoutMs: 5000, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  const result = await pending;
  assert.equal(result.aborted, true);
  assert.equal(result.allPassed, false);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].aborted, true);
  assert.equal(result.results[0].timedOut, false);
  assert.equal(result.results[0].timeoutMs, 5000);
  assert.equal(result.results[0].commandType, VERIFY_COMMAND_TYPES.GENERAL);
  assert.equal(fs.existsSync(path.join(dir, "after-abort.txt")), false);
});
