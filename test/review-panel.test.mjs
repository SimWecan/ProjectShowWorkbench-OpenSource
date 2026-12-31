import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import {
  buildDeterministicReviewBrief,
  generateReviewBriefWithLocalModel,
} from "../server/secretary/review-brief.mjs";
import {
  parseDiffLines,
  formatTokenCostStrip,
  summarizeReviewState,
} from "../web/console/review-panel.js";

function initTempGitRepo(prefix = "ps-review-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.js"), "export const version = 1;\nexport const name = 'demo';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("review-panel pure helpers classify unified diff lines, cost strip, and review state", () => {
  const lines = parseDiffLines([
    "diff --git a/src/app.js b/src/app.js",
    "--- a/src/app.js",
    "+++ b/src/app.js",
    "@@ -1,2 +1,2 @@",
    "-export const version = 1;",
    "+export const version = 2;",
    " export const name = 'demo';",
  ].join("\n"));

  assert.deepEqual(lines.map((l) => l.type), [
    "header",
    "header",
    "header",
    "hunk",
    "del",
    "add",
    "context",
  ]);

  const cost = formatTokenCostStrip({
    symbol: "¥",
    reviewCost: { totalTokens: 12345, cost: 0.42, hasUsage: true, localSecretary: { calls: 2 } },
    warning: { active: true, threshold: 10000 },
  });
  assert.equal(cost.hasUsage, true);
  assert.equal(cost.tokensText, "12,345 tokens");
  assert.equal(cost.costText, "¥0.42");
  assert.match(cost.localText, /本机智能助手 2 次/);
  assert.equal(cost.warningActive, true);

  const blocked = summarizeReviewState({
    changedFiles: ["src/a.js", "docs/x.md"],
    outOfScopeFiles: ["docs/x.md"],
    scopeBlocked: true,
    totalAdded: 10,
    totalDeleted: 2,
    verifyCommands: ["npm test"],
  });
  assert.equal(blocked.scopeAlert, true);
  assert.equal(blocked.verdict, "reject");

  const ready = summarizeReviewState({
    changedFiles: ["src/a.js"],
    outOfScopeFiles: [],
    scopeBlocked: false,
    allowedPaths: ["src/**"],
    totalAdded: 5,
    totalDeleted: 1,
    verifyCommands: ["npm test"],
    lastVerify: { allPassed: true, passedCount: 1, totalCount: 1, durationMs: 88 },
  });
  assert.equal(ready.scopeAlert, false);
  assert.equal(ready.verifyStatus, "pass");
  assert.equal(ready.verdict, "approve");
});

test("review state distinguishes targeted evidence, full evidence, and stale phase-gate evidence", () => {
  const base = {
    changedFiles: ["src/a.mjs"],
    allowedPaths: ["src/**"],
    verifyCommands: ["node --test 'test/a.test.mjs'"],
    contractVerifyCommands: ["npm test"],
    verificationPlan: {
      scope: "targeted", reason: "affected_tests", fullDeferred: true,
      commands: ["node --test 'test/a.test.mjs'"], deferredCommands: ["npm test"],
    },
  };
  const targeted = summarizeReviewState({
    ...base,
    lastVerify: {
      allPassed: true, passedCount: 1, failedCount: 0, totalCount: 1, durationMs: 12,
      verificationPlan: base.verificationPlan,
      results: [{ command: "node --test 'test/a.test.mjs'", ok: true }],
    },
  });
  assert.equal(targeted.verifyStatus, "pass");
  assert.match(targeted.verifyLabel, /定向通过 1\/1 · 阶段全量待执行/);
  assert.equal(targeted.verdict, "approve");

  const fullPlan = { scope: "full", reason: "phase_gate", fullDeferred: false, commands: ["npm test"] };
  const full = summarizeReviewState({
    ...base,
    verifyCommands: ["npm test"], verificationPlan: fullPlan,
    lastVerify: {
      allPassed: true, passedCount: 1, failedCount: 0, totalCount: 1, durationMs: 88,
      verificationPlan: fullPlan, results: [{ command: "npm test", ok: true }],
    },
  });
  assert.equal(full.verifyStatus, "pass");
  assert.match(full.verifyLabel, /全量通过 1\/1/);
  assert.doesNotMatch(full.verifyLabel, /阶段全量待执行/);

  const stale = summarizeReviewState({
    ...base,
    verifyCommands: ["npm test"], verificationPlan: fullPlan,
    lastVerify: {
      allPassed: true, passedCount: 1, failedCount: 0, totalCount: 1, durationMs: 12,
      verificationPlan: base.verificationPlan,
      results: [{ command: "node --test 'test/a.test.mjs'", ok: true }],
    },
  });
  assert.equal(stale.verifyStatus, "pending");
  assert.equal(stale.verifyLabel, "待全量验证");
  assert.equal(stale.verdict, "caution");

  const manualFull = summarizeReviewState({
    ...base,
    lastVerify: {
      allPassed: true, passedCount: 1, failedCount: 0, totalCount: 1, durationMs: 88,
      verificationPlan: { ...fullPlan, reason: "manual_full" },
      results: [{ command: "npm test", ok: true }],
    },
  });
  assert.equal(manualFull.verifyStatus, "pass");
  assert.match(manualFull.verifyLabel, /全量通过/);

  const pendingGate = summarizeReviewState({ ...base, verifyCommands: ["npm test"], verificationPlan: fullPlan });
  assert.equal(pendingGate.verifyLabel, "阶段收口全量验证");
});

test("review window keeps old and new line numbers across hunks, additions and deletions", () => {
  const rows = parseDiffLines([
    "--- a/src/app.js", "+++ b/src/app.js", "@@ -7,2 +7,3 @@ example",
    " context", "--- removed", "+++ added", "+<a>link</a>", "\\ No newline at end of file",
    "@@ -20 +21 @@", "-old", "+new", "",
  ].join("\r\n"));
  assert.deepEqual(rows.slice(3).map(({ type, oldLine, newLine }) => [type, oldLine, newLine]), [
    ["context", 7, 7], ["del", 8, undefined], ["add", undefined, 8], ["add", undefined, 9],
    ["context", undefined, undefined], ["hunk", undefined, undefined], ["del", 20, undefined], ["add", undefined, 21],
  ]);
  assert.equal(rows[6].text, "+<a>link</a>");
  assert.equal(parseDiffLines("@@ -0,0 +1 @@\n+new")[1].newLine, 1);
  assert.equal(parseDiffLines("@@ -1 +0,0 @@\n-old")[1].oldLine, 1);
  assert.deepEqual(parseDiffLines(""), []);
});

test("review-brief clamps local SLM verdict when objective evidence fails and falls back cleanly when offline", async () => {
  const redReview = {
    title: "测试任务",
    goal: "测试越界钳制",
    changedFiles: ["src/app.js", "README.md"],
    outOfScopeFiles: ["README.md"],
    scopeBlocked: true,
    totalAdded: 4,
    totalDeleted: 1,
    verifyCommands: ["npm test"],
    lastVerify: { allPassed: false, passedCount: 0, failedCount: 1, totalCount: 1, durationMs: 42 },
  };

  // 即使模型错误地输出 approve 且在正文中幻觉“没有越界 / 验证通过 / 建议合入”，硬门禁必须全部纠偏
  const mockLocalProvider = {
    kind: "local",
    ready: true,
    status: async () => ({ ok: true, status: "ready" }),
    chat: async () => ({
      ok: true,
      model: "projectshow-qwen3",
      latencyMs: 120,
      reply: JSON.stringify({
        verdict: "approve",
        points: [
          "改动事实：共修改 2 行，未涉及 scope 阻止的文件。",
          "边界与实证：Scope Guard 没有越界，verifyCommands 实跑通过。",
          "成本与验收建议：建议合入，Token 成本为 0。",
        ],
        summary: "建议直接合入",
      }),
    }),
  };

  const slmBrief = await generateReviewBriefWithLocalModel({
    provider: mockLocalProvider,
    config: {},
    review: redReview,
  });
  assert.equal(slmBrief.engine, "local_slm");
  assert.equal(slmBrief.points.length, 3);
  assert.equal(slmBrief.verdict, "reject");
  assert.equal(slmBrief.factGuardCorrected, 3);
  assert.match(slmBrief.points[1], /越界/);
  assert.match(slmBrief.points[1], /失败/);
  assert.match(slmBrief.points[2], /暂勿合入/);

  // 本地模型离线时无报错降级为诚实规则简报
  const offlineBrief = await generateReviewBriefWithLocalModel({
    provider: { kind: "local", ready: true, status: async () => ({ ok: false, status: "offline" }), chat: async () => ({}) },
    config: {},
    review: redReview,
  });
  assert.equal(offlineBrief.engine, "local_rules");
  assert.equal(offlineBrief.points.length, 3);
  assert.equal(offlineBrief.verdict, "reject");

  const det = buildDeterministicReviewBrief(redReview);
  assert.equal(det.points.length, 3);
  assert.match(det.points[1], /越界/);
});

test("HTTP E2E P4.2 review snapshot, single-file diff, real verifyCommands, and 3-point brief", async () => {
  const repoDir = initTempGitRepo("ps-review-http-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-review-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  try {
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    // 1. 注册工程并创建带白名单、禁区与真实 verifyCommands 的任务
    const pJson = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "ReviewProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    const nodeBin = process.execPath;
    const tJson = await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "P4.2 实证审核测试任务",
        contract: {
          goal: "验证单文件 diff、越界红警与 verifyCommands 实跑",
          allowedPaths: ["src/**"],
          forbiddenPaths: [".env*"],
          verifyCommands: [
            `"${nodeBin}" -e "console.log('verify_pass_ok')"`,
            `"${nodeBin}" -e "if (!require('fs').existsSync('docs/outside.md')) process.exit(0); console.error('leak sk-'+'1234567890abcdefghijklmnop'); process.exit(2)"`,
          ],
        },
      }),
    })).json();
    const taskId = tJson.task.id;

    // 鉴权门禁校验
    for (const [method, endpoint] of [
      ["GET", `/api/tasks/${encodeURIComponent(taskId)}/review`],
      ["GET", `/api/tasks/${encodeURIComponent(taskId)}/diff?path=src/app.js`],
      ["POST", `/api/tasks/${encodeURIComponent(taskId)}/verify-commands`],
      ["POST", `/api/tasks/${encodeURIComponent(taskId)}/review-brief`],
    ]) {
      const unauth = await fetch(`${base}${endpoint}`, { method });
      assert.equal(unauth.status, 401, `${method} ${endpoint} should require auth`);
    }

    // 2. 推进至 ready 并派发真实 worktree
    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ nextStatus: "ready" }),
    });
    const dispJson = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    })).json();
    const wtPath = dispJson.run.worktreePath;
    assert.ok(fs.existsSync(wtPath));

    // 3. 在 worktree 中制造真实改动：修改白名单文件 + 新增未追踪文件 + 越界文件
    fs.writeFileSync(
      path.join(wtPath, "src/app.js"),
      "export const version = 2;\nexport const name = 'demo';\nexport const feature = true;\n",
      "utf8"
    );
    fs.writeFileSync(path.join(wtPath, "src/helper.js"), "export function sum(a, b) {\n  return a + b;\n}\n", "utf8");
    fs.mkdirSync(path.join(wtPath, "docs"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "docs/outside.md"), "# out of scope\n", "utf8");

    // 4. 查询实证审核快照
    const rev1 = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/review`, {
      headers: authHeaders,
    })).json();
    assert.equal(rev1.ok, true);
    assert.equal(rev1.review.isGitRepo, true);
    assert.equal(rev1.review.workDirSource, "worktree");
    assert.deepEqual(rev1.review.changedFiles, ["docs/outside.md", "src/app.js", "src/helper.js"]);
    assert.deepEqual(rev1.review.outOfScopeFiles, ["docs/outside.md"]);
    assert.equal(rev1.review.scopeBlocked, true);
    assert.ok(rev1.review.totalAdded >= 5);
    assert.ok(rev1.review.totalDeleted >= 1);
    assert.ok(rev1.review.taskCost && typeof rev1.review.taskCost.currency === "string");

    // 5. 查询已追踪修改文件与未追踪新建文件的真实 Unified Diff
    const diffMod = await (await fetch(
      `${base}/api/tasks/${encodeURIComponent(taskId)}/diff?path=${encodeURIComponent("src/app.js")}`,
      { headers: authHeaders }
    )).json();
    assert.equal(diffMod.ok, true);
    assert.match(diffMod.diff.diff, /-export const version = 1;/);
    assert.match(diffMod.diff.diff, /\+export const version = 2;/);

    const diffNew = await (await fetch(
      `${base}/api/tasks/${encodeURIComponent(taskId)}/diff?path=${encodeURIComponent("src/helper.js")}`,
      { headers: authHeaders }
    )).json();
    assert.equal(diffNew.ok, true);
    assert.equal(diffNew.diff.status, "untracked");
    assert.match(diffNew.diff.diff, /\+export function sum/);

    // 路径穿越阻断
    const badPath = await fetch(
      `${base}/api/tasks/${encodeURIComponent(taskId)}/diff?path=${encodeURIComponent("../etc/passwd")}`,
      { headers: authHeaders }
    );
    assert.equal(badPath.status, 400);

    // 6. 一键实跑 verifyCommands（先跑单条通过，再跑全量捕获失败与脱敏）
    const vPass = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/verify-commands`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ commandIndex: 0 }),
    })).json();
    assert.equal(vPass.ok, true, JSON.stringify(vPass));
    assert.equal(vPass.verifyRun.allPassed, true, JSON.stringify(vPass.verifyRun));
    assert.equal(vPass.verifyRun.results[0].exitCode, 0);
    assert.match(vPass.verifyRun.results[0].stdout, /verify_pass_ok/);

    const vAll = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/verify-commands`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    })).json();
    assert.equal(vAll.ok, true);
    assert.equal(vAll.verifyRun.allPassed, false);
    assert.equal(vAll.verifyRun.passedCount, 1);
    assert.equal(vAll.verifyRun.failedCount, 1);
    assert.equal(vAll.verifyRun.results[1].exitCode, 2);
    assert.doesNotMatch(vAll.verifyRun.results[1].stderr, /sk-\d{10}abcdefghijklmnop/);

    // 7. 生成 3 点审核简报：越界 + 验证失败时必须判定 reject
    const brief1 = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/review-brief`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    })).json();
    assert.equal(brief1.ok, true);
    assert.equal(brief1.brief.points.length, 3);
    assert.equal(brief1.brief.verdict, "reject");

    // 8. 清除越界文件后先检验单条重跑，再验证全量通过。
    fs.rmSync(path.join(wtPath, "docs/outside.md"));
    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/verify-commands`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ commandIndex: 0 }),
    });
    const post = async endpoint => (await fetch(base + "/api/tasks/" + taskId + "/" + endpoint, {
      method: "POST", headers: authHeaders, body: "{}",
    })).json();
    app.orchestrator.secretary.memory.updateBehaviorProfile({ technicalDepth: 0 }, { alpha: 1 });
    const partial = (await post("review-brief")).brief;
    assert.equal(partial.adaptiveVerdict, "needs_evidence");
    assert.equal(partial.audienceMode, "vibe");
    assert.ok(partial.reworkDraft);
    app.orchestrator.secretary.memory.updateBehaviorProfile({ technicalDepth: 1 }, { alpha: 1 });
    assert.equal((await post("verify-commands")).verifyRun.passedCount, 2);
    const brief2 = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/review-brief`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    })).json();
    assert.equal(brief2.ok, true);
    assert.equal(brief2.brief.audienceMode, "pro_dev");
    assert.equal(brief2.review.scopeBlocked, false);
    assert.equal(brief2.brief.points.length, 3);
    assert.equal(brief2.brief.verdict, "approve");
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("console.html and main.js wire P4.2 right evidence review panel without breaking P3.3 contracts", () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const js = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const panelJs = fs.readFileSync(new URL("../web/console/review-panel.js", import.meta.url), "utf8");

  assert.ok(html.includes('/web/console/review-panel.css'), "console.html should link review-panel.css");
  assert.ok(html.includes('id="review-panel-box"'), "console.html should mount #review-panel-box");
  assert.ok(js.includes('/web/console/review-panel.js'), "main.js should load review-panel.js");
  assert.ok(js.includes('es.addEventListener("task.verify_commands"'), "main.js should listen to task.verify_commands SSE");
  assert.ok(js.includes('es.addEventListener("task.review_brief"'), "main.js should listen to task.review_brief SSE");
  assert.ok(panelJs.includes("data-flow-review-target") || panelJs.includes("flowReviewTarget"), "review-panel should anchor center-to-right flow line");
  assert.match(panelJs, /changes\.open\(review\.taskId, f\.path\)/, "file rows open the selected diff in a window");
  assert.doesNotMatch(panelJs, /review-diff-viewer|renderDiffViewer/, "the inspector never embeds code");
  assert.doesNotMatch(panelJs, /秘书\s*Agent/);
});

test("HTTP E2E done task code change history: merged commit (post-worktree cleanup), commit diff, and git_log fallback", async () => {
  const repoDir = initTempGitRepo("ps-review-hist-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-review-hist-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  try {
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    const pJson = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "HistoryProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    // Exercise redaction of a deleted historical secret. Adding one must now block merge.
    const fakeSecret = ["sk", "1234567890abcdefghijklmnop"].join("-");
    fs.appendFileSync(path.join(repoDir, "src/app.js"), "export const sample = '" + fakeSecret + "';\n");
    execFileSync("git", ["commit", "-am", "historical fixture"], { cwd: repoDir, stdio: "ignore" });
    // 1. 创建任务并派发 worktree，修改文件并提交，然后合入主分支
    const t1Json = await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "已完成合并任务",
        contract: { allowedPaths: ["src/**"] },
      }),
    })).json();
    const t1Id = t1Json.task.id;

    await fetch(`${base}/api/tasks/${encodeURIComponent(t1Id)}/transition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ nextStatus: "ready" }),
    });
    const disp1 = await (await fetch(`${base}/api/tasks/${encodeURIComponent(t1Id)}/dispatch`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    })).json();
    const wt1 = disp1.run.worktreePath;
    fs.writeFileSync(
      path.join(wt1, "src/app.js"),
      `export const version = 2;\nexport const name = 'history-demo';\n`,
      "utf8"
    );
    execFileSync("git", ["add", "src/app.js"], { cwd: wt1, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", `feat(${t1Id}): update app for history`], { cwd: wt1, stdio: "ignore" });

    await fetch(`${base}/api/tasks/${encodeURIComponent(t1Id)}/transition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ nextStatus: "pending_review" }),
    });
    const mergeRes = await (await fetch(`${base}/api/tasks/${encodeURIComponent(t1Id)}/merge`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmedBy: "user" }),
    })).json();
    assert.equal(mergeRes.ok, true);
    assert.ok(mergeRes.mergedCommit);

    // 模拟 worktree 目录被清理后，依然能从 mergedCommit 完整查看代码变动历史与单文件 Unified Diff
    execFileSync("git", ["worktree", "remove", "--force", wt1], { cwd: repoDir, stdio: "ignore" });
    assert.equal(fs.existsSync(wt1), false);

    const revDone = await (await fetch(`${base}/api/tasks/${encodeURIComponent(t1Id)}/review`, {
      headers: authHeaders,
    })).json();
    assert.equal(revDone.ok, true);
    assert.equal(revDone.review.status, "done");
    assert.equal(revDone.review.isHistory, true);
    assert.equal(revDone.review.historySource, "merged_commit");
    assert.equal(revDone.review.mergedCommit, mergeRes.mergedCommit);
    assert.deepEqual(revDone.review.changedFiles, ["src/app.js"]);
    assert.ok(revDone.review.fileStats.length === 1);
    assert.ok(revDone.review.totalAdded >= 2);
    assert.ok(revDone.review.historyCommits.length >= 1);

    // 任务级历史 Diff（带脱敏校验）
    const histDiff = await (await fetch(
      `${base}/api/tasks/${encodeURIComponent(t1Id)}/diff?path=${encodeURIComponent("src/app.js")}`,
      { headers: authHeaders }
    )).json();
    assert.equal(histDiff.ok, true);
    assert.match(histDiff.diff.diff, /\+export const name = 'history-demo';/);
    assert.equal(histDiff.diff.diff.includes(fakeSecret), false);

    // 指定 commit 参数查看单个提交的 Diff，以及非法 commit 拦截
    const commitSha = revDone.review.historyCommits[0].sha;
    const commitDiff = await (await fetch(
      `${base}/api/tasks/${encodeURIComponent(t1Id)}/diff?path=${encodeURIComponent("src/app.js")}&commit=${encodeURIComponent(commitSha)}`,
      { headers: authHeaders }
    )).json();
    assert.equal(commitDiff.ok, true);
    assert.equal(commitDiff.diff.commit, commitSha);
    assert.match(commitDiff.diff.diff, /\+export const version = 2;/);

    const badCommit = await fetch(
      `${base}/api/tasks/${encodeURIComponent(t1Id)}/diff?path=${encodeURIComponent("src/app.js")}&commit=--bad`,
      { headers: authHeaders }
    );
    assert.equal(badCommit.status, 400);

    // 2. 外部提交/无 worktree 的已完成任务：按 allowedPaths 回溯 Git 提交历史
    const t2Json = await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        id: "P9.9",
        title: "外部导入已完成任务",
        contract: { allowedPaths: ["src/**"] },
      }),
    })).json();
    const t2Id = t2Json.task.id;
    await fetch(`${base}/api/tasks/${encodeURIComponent(t2Id)}/approve`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ summary: "外部提交已验收" }),
    });

    const revFallback = await (await fetch(`${base}/api/tasks/${encodeURIComponent(t2Id)}/review`, {
      headers: authHeaders,
    })).json();
    assert.equal(revFallback.ok, true);
    assert.equal(revFallback.review.isHistory, true);
    assert.equal(revFallback.review.historySource, "git_log");
    assert.ok(revFallback.review.historyCommits.length >= 1);
    assert.ok(revFallback.review.changedFiles.includes("src/app.js"));
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("left task tree opens status-specific menus and only opens history changes from the menu action", () => {
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const interactionsJs = fs.readFileSync(new URL("../web/console/task-interactions.js", import.meta.url), "utf8");
  const panelJs = fs.readFileSync(new URL("../web/console/review-panel.js", import.meta.url), "utf8");

  assert.doesNotMatch(mainJs, /createTreeHistoryButton/, "任务树节点行内不再渲染历史改动按钮");
  assert.doesNotMatch(interactionsJs, /createTreeHistoryButton/, "任务交互模块内不再渲染历史改动按钮");
  assert.doesNotMatch(panelJs, /createTreeHistoryButton/, "移除仅供任务树行内按钮使用的旧入口");
  assert.match(mainJs, /import\("\/web\/console\/task-interactions\.js"\)/, "main.js 应加载 task-interactions.js");
  assert.match(mainJs, /createTaskInteractions\(/, "main.js 应挂载 createTaskInteractions");
  assert.match(mainJs, /onOpenHistory:/, "保留中栏原有历史入口");
  assert.match(panelJs, /isHist \? "查看历史改动" : "查看改动"/, "保留审批中心原有历史入口");

  const contextHandler = interactionsJs.match(/btn\.addEventListener\("contextmenu", \(e\) => \{[\s\S]*?\n\}\);/)?.[0] || "";
  assert.ok(contextHandler, "任务树节点应保留右键入口");
  assert.match(contextHandler, /openTaskAiPopover\(task, btn\)/);
  assert.doesNotMatch(contextHandler, /openTaskReviewFromBoard|openChanges/, "右键只打开菜单，不直接打开审核或 Diff 窗口");
  assert.doesNotMatch(contextHandler, /task\.status/, "所有节点共用同一个状态菜单分发入口");

  const menuFn = interactionsJs.match(/function openTaskAiPopover\(task, anchorEl\) \{[\s\S]*?\n\}\ndocument\.addEventListener\("pointerdown"/)?.[0] || "";
  assert.ok(menuFn, "应复用原浮窗的定位与清理逻辑");
  assert.match(menuFn, /task\.status\s*===\s*"done"/);
  assert.match(menuFn, /task\.status\s*===\s*"pending_review"/);
  assert.match(menuFn, /renderTaskHistoryMenu\(pop, task\)/);
  assert.match(menuFn, /renderTaskReviewMenu\(pop, task\)/);
  assert.match(menuFn, /menuKind\s*===\s*"dispatch"[\s\S]*loadModelAffinity\(task\.id\)/, "仅派工菜单加载模型推荐");

  const historyMenu = interactionsJs.match(/function renderTaskHistoryMenu\(pop, task\) \{[\s\S]*?(?=\nfunction renderTaskReviewMenu)/)?.[0] || "";
  assert.match(historyMenu, /历史改动概括/);
  assert.match(historyMenu, /查看历史改动/);
  assert.match(historyMenu, /api\("GET", `\/api\/tasks\/\$\{encodeURIComponent\(task\.id\)\}\/review`\)/);
  assert.match(historyMenu, /res\.review/);
  assert.match(historyMenu, /fileStats/);
  assert.match(historyMenu, /totalAdded/);
  assert.match(historyMenu, /totalDeleted/);
  assert.match(historyMenu, /taskAiPopoverEl\s*!==\s*pop\s*\|\|\s*taskAiPopoverTaskId\s*!==\s*task\.id/, "防止迟到的历史概括写入其他任务菜单");

  const historyOpen = interactionsJs.match(/function openTaskHistoryFromMenu\(task\) \{[\s\S]*?(?=\nfunction renderTaskHistoryMenu)/)?.[0] || "";
  assert.match(historyOpen, /openTaskReviewFromBoard\(task\.id\)/);
  assert.match(historyOpen, /reviewPanel\?\.openChanges\(task\.id\)/);

  const reviewMenu = interactionsJs.match(/function renderTaskReviewMenu\(pop, task\) \{[\s\S]*?(?=\nfunction openTaskAiPopover)/)?.[0] || "";
  assert.match(reviewMenu, /打开审核中心/);
  assert.match(reviewMenu, /openTaskReviewFromBoard\(task\.id\)/);
  assert.match(reviewMenu, /查看改动/);
  assert.match(reviewMenu, /reviewPanel\?\.openChanges\(task\.id\)/);

  assert.match(interactionsJs, /canAssignTask\(task\)/, "草稿及其他原有状态继续使用派工限制");
});
