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
            `"${nodeBin}" -e "console.error('leak sk-1234567890abcdefghijklmnop'); process.exit(2)"`,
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
    assert.doesNotMatch(vAll.verifyRun.results[1].stderr, /sk-1234567890abcdefghijklmnop/);

    // 7. 生成 3 点审核简报：越界 + 验证失败时必须判定 reject
    const brief1 = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/review-brief`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    })).json();
    assert.equal(brief1.ok, true);
    assert.equal(brief1.brief.points.length, 3);
    assert.equal(brief1.brief.verdict, "reject");

    // 8. 清除越界文件并跑通过验证命令，再次生成简报应升级为 approve
    fs.rmSync(path.join(wtPath, "docs/outside.md"));
    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/verify-commands`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ commandIndex: 0 }),
    });
    const brief2 = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/review-brief`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    })).json();
    assert.equal(brief2.ok, true);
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
