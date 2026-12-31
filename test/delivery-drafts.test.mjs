import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import {
  buildCommitDrafts,
  buildDailyDigest,
  normalizeDigestDate,
} from "../server/orchestrator/delivery-drafts.mjs";

function initTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-delivery-drafts-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# Draft test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function makeReview(overrides = {}) {
  return {
    taskId: "task-commit",
    projectId: "project-a",
    title: "P6.7 一键分组交付草案",
    status: "pending_review",
    workDir: "/Users/alice/private/ProjectShow-worktree",
    fileStats: [
      { path: "server/orchestrator/delivery-drafts.mjs", added: 120, deleted: 2 },
      { path: "web/console/review-panel.js", added: 80, deleted: 3 },
      { path: "test/delivery-drafts.test.mjs", added: 90, deleted: 0 },
    ],
    changedFiles: [
      "server/orchestrator/delivery-drafts.mjs",
      "web/console/review-panel.js",
      "test/delivery-drafts.test.mjs",
    ],
    outOfScopeFiles: [],
    scopeBlocked: false,
    totalAdded: 290,
    totalDeleted: 5,
    verifyCommands: ["npm test"],
    lastVerify: { allPassed: true, passedCount: 212, failedCount: 0, totalCount: 212 },
    taskCost: {
      reviewCost: { totalTokens: 1234, cost: 0.25, hasUsage: true },
      symbol: "¥",
    },
    reworkCount: 0,
    ...overrides,
  };
}

test("P6.7 commit drafts group real files by module and use Conventional Commit types", () => {
  const drafts = buildCommitDrafts({ review: makeReview(), auditEvents: [] });
  assert.deepEqual(drafts.map((d) => d.module), ["orchestrator", "console", "test"]);
  assert.deepEqual(drafts.map((d) => d.type), ["feat", "feat", "test"]);
  assert.match(drafts[0].message, /^feat\(orchestrator\): /);
  assert.match(drafts[0].message, /\+120 \/ -2/);
  assert.match(drafts[0].message, /server\/orchestrator\/delivery-drafts\.mjs/);
  assert.match(drafts[0].message, /212 通过，0 失败/);
  assert.match(drafts[0].message, /未找到审批通过审计/);
  assert.equal(drafts[0].files.length, 1);
  assert.equal(drafts[0].evidence.totalAdded, 120);

  const fixDrafts = buildCommitDrafts({
    review: makeReview({ title: "修复审核草案证据口径" }),
    auditEvents: [{ type: "task.approved", taskId: "task-commit", approvedBy: "user" }],
  });
  assert.equal(fixDrafts[0].type, "fix");
  assert.match(fixDrafts[0].message, /审批通过：user/);

  const docs = buildCommitDrafts({
    review: makeReview({
      title: "更新交付说明",
      fileStats: [{ path: "docs/delivery.md", added: 8, deleted: 1 }],
    }),
    auditEvents: [],
  });
  assert.equal(docs.length, 1);
  assert.equal(docs[0].type, "docs");
  assert.equal(docs[0].module, "docs");
});

test("P6.7 commit evidence never upgrades missing or failed verification and flags scope risks", () => {
  const missing = buildCommitDrafts({
    review: makeReview({ lastVerify: null }),
    auditEvents: [],
  });
  assert.match(missing[0].message, /验证：未实跑/);
  assert.doesNotMatch(missing[0].message, /测试通过|验证通过/);

  const failed = buildCommitDrafts({
    review: makeReview({
      lastVerify: { allPassed: false, passedCount: 4, failedCount: 2, totalCount: 6 },
      outOfScopeFiles: ["web/console/review-panel.js"],
      scopeBlocked: true,
    }),
    auditEvents: [],
  });
  assert.match(failed[0].message, /4 通过，2 失败/);
  assert.match(failed[1].message, /提交前必须处理越界文件/);
  assert.match(failed[1].message, /web\/console\/review-panel\.js/);

  assert.deepEqual(buildCommitDrafts({ review: makeReview({ fileStats: [] }), auditEvents: [] }), []);
});

test("P6.7 generated commit drafts scrub credentials and omit local work directories", () => {
  const secret = "sk-1234567890abcdefghijklmnop";
  const drafts = buildCommitDrafts({
    review: makeReview({ title: `修复凭据 ${secret} 与 /Users/alice/private 工作目录` }),
    auditEvents: [{ type: "task.approved", taskId: "task-commit", approvedBy: "user" }],
  });
  const serialized = JSON.stringify(drafts);
  assert.doesNotMatch(serialized, new RegExp(secret));
  assert.doesNotMatch(serialized, /ProjectShow-worktree|\/Users\/alice\/private\/ProjectShow-worktree/);
  assert.match(serialized, /\[REDACTED\]/);
});

test("P6.7 daily digest follows local calendar dates and isolates projects", () => {
  const tasks = [
    {
      id: "done-real",
      projectId: "project-a",
      title: "完成真实交付",
      status: "done",
      updatedAt: "2026-12-17T09:30:00+08:00",
      runs: [{ id: "run-1" }],
      evidence: {
        verifyRun: { allPassed: true, passedCount: 8, failedCount: 0, totalCount: 8 },
        outOfScopeFiles: [],
      },
    },
    {
      id: "done-parent",
      projectId: "project-a",
      title: "自动完成父节点",
      status: "done",
      updatedAt: "2026-12-17T10:00:00+08:00",
      runs: [],
    },
    {
      id: "follow-up",
      projectId: "project-a",
      title: "修复回归问题",
      status: "running",
      updatedAt: "2026-12-17T11:00:00+08:00",
      runs: [{ id: "run-2" }],
      reworkHistory: [{ round: 1 }, { round: 2 }],
      evidence: {
        verifyRun: { allPassed: false, passedCount: 3, failedCount: 2, totalCount: 5 },
        outOfScopeFiles: ["docs/outside.md"],
      },
    },
    {
      id: "other-day",
      projectId: "project-a",
      title: "昨日任务",
      status: "done",
      updatedAt: "2026-12-16T23:59:59+08:00",
      runs: [{ id: "run-old" }],
    },
    {
      id: "other-project",
      projectId: "project-b",
      title: "其他工程任务",
      status: "running",
      updatedAt: "2026-12-17T12:00:00+08:00",
      runs: [{ id: "run-other" }],
    },
  ];
  const digest = buildDailyDigest({
    project: { id: "project-a", name: "ProjectShow" },
    tasks,
    auditEvents: [{ type: "task.approved", projectId: "project-a", taskId: "done-real", ts: "2026-12-17T09:35:00+08:00" }],
    ledgerSummary: { totals: { calls: 3, totalTokens: 4567, cost: 1.25 }, currency: "CNY", symbol: "¥" },
    date: "2026-12-17",
  });

  assert.equal(digest.date, "2026-12-17");
  assert.equal(digest.summary.completed, 1);
  assert.equal(digest.summary.followUp, 1);
  assert.equal(digest.summary.reworks, 2);
  assert.equal(digest.summary.verifyPassed, 11);
  assert.equal(digest.summary.verifyFailed, 2);
  assert.equal(digest.summary.scopeRiskTasks, 1);
  assert.equal(digest.summary.approvals, 1);
  assert.match(digest.markdown, /真实完成任务：1/);
  assert.match(digest.markdown, /完成真实交付/);
  assert.match(digest.markdown, /自动完成父节点/);
  assert.match(digest.markdown, /待跟进任务：1/);
  assert.match(digest.markdown, /返工 2 轮/);
  assert.match(digest.markdown, /11 通过，2 失败/);
  assert.match(digest.markdown, /越界风险任务：1/);
  assert.match(digest.markdown, /4,567 tokens/);
  assert.doesNotMatch(digest.markdown, /昨日任务|其他工程任务/);
});

test("P6.7 daily digest distinguishes no ledger rows from genuine zero-cost usage", () => {
  const base = {
    project: { id: "project-a", name: "ProjectShow" },
    tasks: [],
    auditEvents: [],
    date: "2026-12-17",
  };
  const missing = buildDailyDigest({ ...base, ledgerSummary: null });
  assert.equal(missing.summary.hasLedger, false);
  assert.match(missing.markdown, /当日暂无账本记录/);

  const zero = buildDailyDigest({
    ...base,
    ledgerSummary: { totals: { calls: 2, totalTokens: 0, cost: 0 }, symbol: "¥" },
  });
  assert.equal(zero.summary.hasLedger, true);
  assert.match(zero.markdown, /2 次调用/);
  assert.match(zero.markdown, /0 tokens/);
  assert.match(zero.markdown, /¥0/);
  assert.doesNotMatch(zero.markdown, /暂无账本记录/);
});

test("P6.7 digest dates are validated as real local calendar dates", () => {
  assert.equal(normalizeDigestDate("2026-12-17"), "2026-12-17");
  for (const value of ["2026-02-29", "2026-13-01", "2026-1-01", "not-a-date", ""]) {
    assert.throws(() => normalizeDigestDate(value), (err) => err?.statusCode === 400);
  }
  assert.match(normalizeDigestDate(), /^\d{4}-\d{2}-\d{2}$/);
});

test("HTTP E2E P6.7 delivery drafts are authenticated, read-only, and validate task/date", async () => {
  const repoDir = initTempGitRepo();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-delivery-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  try {
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` };
    const projectResponse = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "DeliveryProj", rootPath: repoDir }),
    });
    const { project } = await projectResponse.json();
    const taskResponse = await fetch(`${base}/api/projects/${project.id}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "P6.7 草案接口", contract: { goal: "只读生成草案", allowedPaths: ["docs/**"] } }),
    });
    const { task } = await taskResponse.json();

    const unauth = await fetch(`${base}/api/tasks/${task.id}/delivery-drafts`);
    assert.equal(unauth.status, 401);
    const missing = await fetch(`${base}/api/tasks/not-found/delivery-drafts`, { headers });
    assert.equal(missing.status, 404);
    for (const date of ["2026-02-29", "2026-13-01", "bad"]) {
      const invalid = await fetch(`${base}/api/tasks/${task.id}/delivery-drafts?date=${date}`, { headers });
      assert.equal(invalid.status, 400);
    }

    const response = await fetch(`${base}/api/tasks/${task.id}/delivery-drafts?date=2026-12-17`, { headers });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.commitDrafts, []);
    assert.equal(payload.dailyDigest.date, "2026-12-17");
    assert.ok(payload.generatedAt);
    assert.doesNotMatch(JSON.stringify(payload), new RegExp(repoDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P6.7 review panel exposes editable copy-only drafts without Git write hooks", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const source = fs.readFileSync(path.join(root, "web/console/review-panel.js"), "utf8");
  const styles = fs.readFileSync(path.join(root, "web/console/review-panel.css"), "utf8");
  assert.match(source, /btn-review-delivery-drafts/);
  assert.match(source, /delivery-drafts/);
  assert.match(source, /textarea/);
  assert.match(source, /navigator\.clipboard\.writeText/);
  assert.match(source, /手动复制/);
  assert.match(source, /draftSeq/);
  assert.doesNotMatch(source, /api\(["'](?:POST|PUT|PATCH|DELETE)["'],\s*`[^`]*(?:commit|stage)/i);
  assert.doesNotMatch(source, /git\s+(?:add|commit)/i);
  assert.match(styles, /review-delivery-drafts/);
  assert.match(styles, /review-draft-textarea/);
});
