/**
 * test/prereview-autoprobe.test.mjs — P6.3 送审瞬间后台静默预检验收
 *
 * 覆盖：密钥模式识别与脱敏、Diff 新增行/未追踪文件扫描、越界路径、
 *      verifyCommands 成功/失败/超时、重复触发去重与退出待验收中止、
 *      review-brief 客观证据钳制、真实 HTTP 接线与持久化。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import {
  PREREVIEW_EVENT,
  createPrereviewProbe,
  scanSecretsInText,
  scanWorktreeForSecrets,
} from "../server/orchestrator/prereview-probe.mjs";
import {
  buildDeterministicReviewBrief,
  computeEvidenceVerdict,
  generateReviewBriefWithLocalModel,
} from "../server/secretary/review-brief.mjs";
import { executeTaskVerifyCommands } from "../server/orchestrator/review.mjs";

const NODE = process.execPath;

function initRepo(prefix = "ps-p63-unit-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.js"), "export const version = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "base"], { cwd: dir, stdio: "ignore" });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { dir, baseCommit };
}

function makeTask({ id = "tsk_p63", dir, baseCommit, verifyCommands = [], allowedPaths = ["src/**"], forbiddenPaths = [], status = "pending_review" } = {}) {
  return {
    id,
    projectId: "prj_p63",
    title: "P6.3 预检测试任务",
    status,
    contract: {
      goal: "验证送审预检",
      allowedPaths,
      forbiddenPaths,
      verifyCommands,
    },
    runs: [{ id: "run_01", worktreePath: dir, baseCommit, branch: "td/p63-test" }],
    activeRunId: "run_01",
  };
}

function makeHarness({ dir, baseCommit, verifyCommands = [], allowedPaths = ["src/**"], forbiddenPaths = [], executeVerifyCommands, verifyTimeoutMs } = {}) {
  const task = makeTask({ dir, baseCommit, verifyCommands, allowedPaths, forbiddenPaths });
  const project = { id: task.projectId, name: "P6.3 Test", rootPath: dir };
  const events = [];
  const probe = createPrereviewProbe({
    getTask: (id) => (id === task.id ? task : null),
    getProject: (id) => (id === project.id ? project : null),
    ...(executeVerifyCommands ? { executeVerifyCommands } : {}),
    onPersist: () => {},
    onEvent: (name, payload) => events.push({ name, payload }),
    autoStartDelayMs: 0,
    ...(verifyTimeoutMs ? { verifyTimeoutMs } : {}),
  });
  return { task, project, probe, events };
}

async function waitForValue(fn, { timeoutMs = 5000, intervalMs = 20, message = "等待超时" } = {}) {
  const started = Date.now();
  while (Date.now() - started <= timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(message);
}

function buildFakeSecrets() {
  // 在运行时拼接，避免测试源码自身成为下一轮预检的“明文密钥样例”。
  const openai = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
  const anthropic = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
  const deepseek = ["sk", "1234567890abcdef1234567890abcdef"].join("-");
  const aws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const github = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
  const bearer = ["abc", "defghijklmnopqrstuvwxyz123456"].join("");
  const jwt = [
    "eyJhbGciOiJIUzI1NiJ9",
    "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
    "abcdefghijklmnopqrstuvwxyz123456",
  ].join(".");
  const dbUrl = ["postgres", "://", "app", ":", "supersecretpass", "@db.example.com:5432/prod"].join("");
  const password = ["hunter2", "hunter2"].join("");
  const pem = ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ");
  return { openai, anthropic, deepseek, aws, github, bearer, jwt, dbUrl, password, pem };
}

test("P6.3 密钥模式识别与脱敏打码（无明文泄露）", () => {
  const secrets = buildFakeSecrets();
  const lines = [
    ["OPENAI_API_KEY", secrets.openai].join("="),
    ["ANTHROPIC_API_KEY", secrets.anthropic].join("="),
    ["DEEPSEEK_API_KEY", secrets.deepseek].join("="),
    ["aws_access_key_id", secrets.aws].join("="),
    ["token", secrets.github].join("="),
    ["Authorization:", "Bearer", secrets.bearer].join(" "),
    ["session", secrets.jwt].join("="),
    ["DATABASE_URL", secrets.dbUrl].join("="),
    ["password", secrets.password].join("="),
    secrets.pem,
  ];
  const findings = scanSecretsInText(lines.join("\n"), { path: "fixture.js" });
  const kinds = new Set(findings.map((item) => item.kind));
  for (const kind of [
    "openai_like_token",
    "aws_access_key",
    "github_token",
    "pem_private_key",
    "bearer_token",
    "jwt",
    "database_url_with_password",
    "generic_secret_assignment",
  ]) {
    assert.ok(kinds.has(kind), `缺少密钥类型 ${kind}`);
  }
  assert.ok(findings.filter((item) => item.kind === "openai_like_token").length >= 3);
  assert.ok(findings.every((item) => item.path === "fixture.js" && item.file === "fixture.js"));
  assert.ok(findings.every((item) => Number.isInteger(item.line) && item.line >= 1));

  const serialized = JSON.stringify(findings);
  for (const raw of Object.values(secrets)) {
    assert.ok(!serialized.includes(raw), "finding 中不得出现明文密钥");
  }
  assert.ok(findings.every((item) => item.redacted && (item.redacted.includes("***") || item.redacted.includes("REDACTED"))));
});

test("P6.3 只扫描 Diff 新增行与未追踪文件，并精确定位路径行号", () => {
  const { dir, baseCommit } = initRepo("ps-p63-diff-");
  const secrets = buildFakeSecrets();
  const oldSecret = ["sk", "proj", "oldoldoldoldoldoldoldoldold"].join("-");
  const addedSecret = ["sk", "proj", "newnewnewnewnewnewnewnewnew"].join("-");
  const untrackedSecret = ["ghp", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
  try {
    fs.writeFileSync(
      path.join(dir, "src/app.js"),
      `${["LEGACY_API_KEY", oldSecret].join("=")}\nexport const version = 1;\n`,
      "utf8"
    );
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "legacy secret kept unchanged"], { cwd: dir, stdio: "ignore" });
    const modifiedBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    fs.appendFileSync(path.join(dir, "src/app.js"), `${["OPENAI_API_KEY", addedSecret].join("=")}\n`, "utf8");
    fs.writeFileSync(
      path.join(dir, "src/untracked.js"),
      `${["token", untrackedSecret].join("=")}\n`,
      "utf8"
    );

    const scan = scanWorktreeForSecrets({ workDir: dir, baseCommit: modifiedBase });
    assert.equal(scan.ok, true);
    assert.ok(scan.findings.some((item) => item.path === "src/app.js" && item.line === 3 && item.kind === "openai_like_token"));
    assert.ok(scan.findings.some((item) => item.path === "src/untracked.js" && item.line === 1 && item.kind === "github_token"));
    assert.ok(!scan.findings.some((item) => item.path === "src/app.js" && item.line === 1), "未改动旧行不应命中");
    assert.ok(scan.scannedFiles.includes("src/app.js"));
    assert.ok(scan.scannedFiles.includes("src/untracked.js"));
    const serialized = JSON.stringify(scan);
    for (const raw of [oldSecret, addedSecret, untrackedSecret, ...Object.values(secrets)]) {
      assert.ok(!serialized.includes(raw), "扫描报告不得含明文");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(baseCommit);
});

test("P6.3 越界与禁区清单、verifyCommands 成功/失败/超时", async () => {
  const successRepo = initRepo("ps-p63-verify-");
  try {
    fs.writeFileSync(path.join(successRepo.dir, "src/app.js"), "export const version = 2;\n", "utf8");
    const passHarness = makeHarness({
      dir: successRepo.dir,
      baseCommit: successRepo.baseCommit,
      verifyCommands: [`"${NODE}" -e "console.log('precheck_verify_ok')"`],
    });
    passHarness.probe.trigger(passHarness.task.id, { source: "manual" });
    await passHarness.probe.whenDone(passHarness.task.id);
    const passReport = passHarness.task.precheck;
    assert.equal(passReport.status, "passed");
    assert.equal(passReport.checks.verify.status, "passed");
    assert.equal(passReport.checks.verify.allPassed, true);
    assert.equal(passReport.checks.verify.results[0].stdout.includes("precheck_verify_ok"), true);
    assert.equal(passReport.checks.scope.status, "passed");
    assert.equal(passReport.checks.secrets.status, "passed");
    assert.deepEqual(passReport.checks.scope.outOfScopeFiles, []);
    assert.equal(passHarness.events.length, 1);
    assert.equal(passHarness.events[0].name, PREREVIEW_EVENT);
    assert.equal(passHarness.events[0].payload.precheck.status, "passed");

    // 失败：真实命令退出码非 0
    const failHarness = makeHarness({
      dir: successRepo.dir,
      baseCommit: successRepo.baseCommit,
      verifyCommands: [`"${NODE}" -e "process.exit(2)"`],
    });
    failHarness.probe.trigger(failHarness.task.id, { source: "manual" });
    await failHarness.probe.whenDone(failHarness.task.id);
    assert.equal(failHarness.task.precheck.status, "failed");
    assert.equal(failHarness.task.precheck.checks.verify.status, "failed");
    assert.equal(failHarness.task.precheck.checks.verify.allPassed, false);

    // 超时：复用 review.mjs 的保护，timeoutMs 下限 1000ms
    const timeoutHarness = makeHarness({
      dir: successRepo.dir,
      baseCommit: successRepo.baseCommit,
      verifyCommands: [`"${NODE}" -e "setTimeout(() => {}, 2500)"`],
      verifyTimeoutMs: 1000,
    });
    const started = Date.now();
    timeoutHarness.probe.trigger(timeoutHarness.task.id, { source: "manual" });
    await timeoutHarness.probe.whenDone(timeoutHarness.task.id);
    assert.equal(timeoutHarness.task.precheck.status, "failed");
    assert.equal(timeoutHarness.task.precheck.checks.verify.status, "failed");
    assert.equal(timeoutHarness.task.precheck.checks.verify.results[0].timedOut, true);
    assert.ok(Date.now() - started >= 900);
  } finally {
    fs.rmSync(successRepo.dir, { recursive: true, force: true });
  }

  const scopeRepo = initRepo("ps-p63-scope-");
  try {
    fs.mkdirSync(path.join(scopeRepo.dir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(scopeRepo.dir, "src/secret"), { recursive: true });
    fs.writeFileSync(path.join(scopeRepo.dir, "docs/out.md"), "out of scope\n", "utf8");
    fs.writeFileSync(path.join(scopeRepo.dir, "src/secret/key.txt"), "benign\n", "utf8");
    const scopeHarness = makeHarness({
      dir: scopeRepo.dir,
      baseCommit: scopeRepo.baseCommit,
      allowedPaths: ["src/**"],
      forbiddenPaths: ["src/secret/**"],
    });
    scopeHarness.probe.trigger(scopeHarness.task.id, { source: "manual" });
    await scopeHarness.probe.whenDone(scopeHarness.task.id);
    const scopeReport = scopeHarness.task.precheck;
    assert.equal(scopeReport.checks.scope.status, "failed");
    assert.deepEqual(scopeReport.checks.scope.outOfScopeFiles, ["docs/out.md", "src/secret/key.txt"]);
    assert.deepEqual(scopeReport.checks.scope.forbiddenHits, ["src/secret/key.txt"]);
    assert.equal(scopeReport.checks.verify.status, "skipped");
    assert.equal(scopeReport.status, "failed");
  } finally {
    fs.rmSync(scopeRepo.dir, { recursive: true, force: true });
  }
});

test("P6.3 预检发现密钥时，SSE/快照/持久化均不包含明文", async () => {
  const { dir, baseCommit } = initRepo("ps-p63-secrets-");
  const secret = ["sk", "proj", "reportleakprevention0123456789"].join("-");
  const outputSecret = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  const outputCommand = `"${NODE}" -e "console.log('${outputSecret}')"`;
  try {
    fs.writeFileSync(path.join(dir, "src/leak.js"), `${["OPENAI_API_KEY", secret].join("=")}\n`, "utf8");
    const harness = makeHarness({ dir, baseCommit, verifyCommands: [outputCommand] });
    harness.probe.trigger(harness.task.id, { source: "manual" });
    await harness.probe.whenDone(harness.task.id);
    assert.equal(harness.task.precheck.status, "failed");
    assert.equal(harness.task.precheck.checks.verify.status, "passed");
    assert.ok(harness.task.precheck.checks.verify.results[0].stdout.includes("REDACTED"));
    assert.equal(harness.task.precheck.checks.scope.status, "passed");
    assert.equal(harness.task.precheck.checks.secrets.status, "failed");
    assert.ok(harness.task.precheck.checks.secrets.findings.some((item) => item.path === "src/leak.js"));
    const serialized = JSON.stringify({ precheck: harness.task.precheck, events: harness.events });
    assert.ok(!serialized.includes(secret), "SSE/快照中不得出现明文密钥");
    assert.ok(!serialized.includes(outputSecret), "命令输出/命令文本中不得出现明文密钥");
    assert.equal(harness.events.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P6.3 同一任务同一 HEAD 预检去重，退出 pending_review 中止旧预检", async () => {
  const { dir, baseCommit } = initRepo("ps-p63-abort-");
  let calls = 0;
  let capturedSignal = null;
  const fakeExecute = ({ signal }) => {
    calls += 1;
    capturedSignal = signal;
    return new Promise((resolve, reject) => {
      const aborted = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal?.aborted) aborted();
      else signal?.addEventListener("abort", aborted, { once: true });
    });
  };
  try {
    const harness = makeHarness({ dir, baseCommit, verifyCommands: ["fake"], executeVerifyCommands: fakeExecute });
    const first = harness.probe.trigger(harness.task.id, { source: "manual" });
    const second = harness.probe.trigger(harness.task.id, { source: "manual" });
    assert.equal(first.started, true);
    assert.equal(second.started, false);
    assert.equal(second.deduped, true);
    await waitForValue(() => calls === 1, { message: "verify 应只启动一次" });
    assert.equal(calls, 1);
    assert.equal(harness.task.precheck.status, "running");

    harness.task.status = "running";
    harness.probe.onTransition(harness.task, "pending_review", "running");
    assert.equal(capturedSignal.aborted, true);
    assert.equal(harness.task.precheck.status, "idle");
    assert.equal(harness.probe.isRunning(harness.task.id), false);
    await harness.probe.whenDone(harness.task.id);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P6.3 AbortController 中止真实 verifyCommands 子进程", async () => {
  const { dir, baseCommit } = initRepo("ps-p63-real-abort-");
  try {
    const task = makeTask({
      dir,
      baseCommit,
      verifyCommands: [`"${NODE}" -e "setTimeout(() => {}, 5000)"`],
    });
    const project = { id: task.projectId, rootPath: dir };
    const controller = new AbortController();
    const started = Date.now();
    const pending = executeTaskVerifyCommands({ task, project, timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const result = await pending;
    assert.equal(result.aborted, true);
    assert.equal(result.allPassed, false);
    assert.ok(Date.now() - started < 3000, "中止应快速结束验证子进程");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P6.3 审核结论：密钥/越界/验证失败强制 reject，预检进行中至少 caution", async () => {
  const review = {
    title: "P6.3 clamp",
    goal: "验证客观证据钳制",
    changedFiles: ["src/app.js"],
    totalAdded: 1,
    totalDeleted: 0,
    allowedPaths: ["src/**"],
    outOfScopeFiles: [],
    scopeBlocked: false,
    verifyCommands: ["npm test"],
    lastVerify: { allPassed: true, passedCount: 1, failedCount: 0, totalCount: 1, durationMs: 20 },
    precheck: {
      status: "failed",
      checks: {
        verify: { status: "passed", allPassed: true },
        scope: { status: "passed", scopeBlocked: false, outOfScopeFiles: [], forbiddenHits: [] },
        secrets: {
          status: "failed",
          count: 1,
          findings: [{ path: "src/app.js", line: 1, kind: "openai_like_token", redacted: "sk-***REDACTED***" }],
        },
      },
    },
  };
  assert.equal(computeEvidenceVerdict(review), "reject");
  const det = buildDeterministicReviewBrief(review);
  assert.equal(det.verdict, "reject");
  assert.match(det.points[1], /密钥/);
  assert.match(det.points[1], /命中|疑似/);
  assert.match(det.points[2], /暂勿合入/);

  // 即便本机模型乐观输出 approve，也必须被密钥证据钳制为 reject
  const optimisticProvider = {
    kind: "local",
    ready: true,
    status: async () => ({ ok: true, status: "ready" }),
    chat: async () => ({
      ok: true,
      model: "projectshow-qwen3",
      latencyMs: 10,
      reply: JSON.stringify({
        verdict: "approve",
        points: [
          "改动事实：共变更 1 个文件（+1 / -0），涉及 src/app.js。",
          "边界与预检：Scope Guard 通过；密钥扫描未发现密钥；后台预检通过。",
          "验收建议与成本：实证完整，可确认合入主分支。",
        ],
        summary: "建议合入",
      }),
    }),
  };
  const clamped = await generateReviewBriefWithLocalModel({ provider: optimisticProvider, config: {}, review });
  assert.equal(clamped.verdict, "reject");
  assert.ok(clamped.factGuardCorrected >= 1);
  assert.match(clamped.points[1], /密钥/);

  // 预检还在进行中：不能给出 approve，至少 caution
  const runningReview = {
    ...review,
    precheck: {
      status: "running",
      checks: {
        verify: { status: "pending" },
        scope: { status: "pending" },
        secrets: { status: "pending" },
      },
    },
  };
  assert.equal(computeEvidenceVerdict(runningReview), "caution");

  // 后台预检越界或验证失败同样不能因 lastVerify 通过而乐观
  for (const checks of [
    { verify: { status: "passed", allPassed: true }, scope: { status: "failed", outOfScopeFiles: ["docs/out.md"] }, secrets: { status: "passed", findings: [] } },
    { verify: { status: "failed", allPassed: false }, scope: { status: "passed", outOfScopeFiles: [] }, secrets: { status: "passed", findings: [] } },
  ]) {
    const evidence = { ...review, precheck: { status: "failed", checks } };
    assert.equal(computeEvidenceVerdict(evidence), "reject");
  }
});

test("P6.3 HTTP：待验收自动预检、手动重触发、审核快照与持久化", async () => {
  const { dir, baseCommit } = initRepo("ps-p63-http-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p63-http-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  let appInfo;
  try {
    appInfo = await app.start();
    const base = `http://${appInfo.host}:${appInfo.port}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${appInfo.token}` };
    const project = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "PrecheckProj", rootPath: dir }),
    })).json();
    const projectId = project.project.id;
    const created = await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "P6.3 自动预检 HTTP 测试",
        contract: {
          goal: "验证送审瞬间预检、手动重触发与审核快照",
          allowedPaths: ["src/**"],
          verifyCommands: [`"${NODE}" -e "console.log('precheck_http_ok')"`],
        },
      }),
    })).json();
    const taskId = created.task.id;

    for (const [method, endpoint] of [
      ["GET", `/api/tasks/${encodeURIComponent(taskId)}/precheck`],
      ["POST", `/api/tasks/${encodeURIComponent(taskId)}/precheck`],
    ]) {
      const unauth = await fetch(`${base}${endpoint}`, { method });
      assert.equal(unauth.status, 401);
    }
    const idle = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/precheck`, { headers })).json();
    assert.equal(idle.precheck.status, "idle");

    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nextStatus: "ready" }),
    });
    const dispatched = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/dispatch`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })).json();
    const wtPath = dispatched.run.worktreePath;
    fs.writeFileSync(path.join(wtPath, "src/app.js"), "export const version = 9;\n", "utf8");

    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: "POST",
      headers,
      body: JSON.stringify({ nextStatus: "pending_review" }),
    });
    const terminal = await waitForValue(async () => {
      const json = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/precheck`, { headers })).json();
      return ["passed", "failed"].includes(json.precheck?.status) ? json : null;
    }, { timeoutMs: 8000, message: "待验收后应自动完成预检" });
    assert.equal(terminal.precheck.status, "passed", JSON.stringify(terminal.precheck));
    assert.equal(terminal.precheck.checks.verify.status, "passed");
    assert.equal(terminal.precheck.checks.scope.status, "passed");
    assert.equal(terminal.precheck.checks.secrets.status, "passed");

    const review = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/review`, { headers })).json();
    assert.equal(review.ok, true);
    assert.equal(review.review.precheck.status, "passed");
    assert.equal(review.review.autoprobe.status, "passed");

    // 已落盘的 snapshot 必须包含任务预检结果
    const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8"));
    const stored = snapshot.tasks.find((task) => task.id === taskId);
    assert.equal(stored.precheck.status, "passed");

    // 手动重触发：POST 不等待验证命令完成，但随后可再次读到终态
    const triggered = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/precheck`, { method: "POST", headers })).json();
    assert.equal(triggered.ok, true);
    assert.ok(triggered.precheck);
    const terminalAgain = await waitForValue(async () => {
      const json = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/precheck`, { headers })).json();
      return ["passed", "failed"].includes(json.precheck?.status) ? json : null;
    }, { timeoutMs: 8000, message: "手动重触发预检应到达终态" });
    assert.equal(terminalAgain.precheck.status, "passed");
    assert.ok(baseCommit);
  } finally {
    await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
