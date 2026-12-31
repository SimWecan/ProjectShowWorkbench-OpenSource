import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import {
  LOOP_PULSE_STATES,
  buildLoopPulseDescriptor,
} from "../web/console/flow-lines.js";
import {
  REWORK_QUICK_TAGS,
  buildReworkPayload,
  formatMergeErrorDetail,
} from "../web/console/review-panel.js";

function initTempGitRepo(prefix = "ps-review-loop-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/index.js"), "export const val = 'base';\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("P4.3 pure helpers validate rework payload, format conflict/scope merge errors, and build forward/reverse SVG pulses", () => {
  assert.ok(REWORK_QUICK_TAGS.length >= 4);

  const empty = buildReworkPayload({ tags: [], reason: "   " });
  assert.equal(empty.ok, false);
  assert.ok(empty.error.length > 0);

  const valid = buildReworkPayload({
    tags: ["测试未通过", "测试未通过", "补充边界校验"],
    reason: "  修复边界空值处理  ",
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.tags, ["测试未通过", "补充边界校验"]);
  assert.equal(valid.reason, "修复边界空值处理");

  const conflictInfo = formatMergeErrorDetail({
    message: "合并冲突已中止",
    details: {
      code: "MERGE_CONFLICT",
      conflict: true,
      conflictFiles: ["src/index.js"],
      suggestion: "请解决冲突后重试",
    },
  });
  assert.equal(conflictInfo.kind, "conflict");
  assert.deepEqual(conflictInfo.files, ["src/index.js"]);
  assert.equal(conflictInfo.prefillTag, "合并冲突");

  const scopeInfo = formatMergeErrorDetail({
    message: "Scope Guard 拦截",
    details: {
      code: "SCOPE_BLOCKED",
      outOfScopeFiles: ["docs/bad.md"],
    },
  });
  assert.equal(scopeInfo.kind, "scope");
  assert.deepEqual(scopeInfo.files, ["docs/bad.md"]);
  assert.equal(scopeInfo.prefillTag, "越界修改");

  // 正向合入完成脉冲：中栏 -> 右栏
  const fwd = buildLoopPulseDescriptor({
    taskId: "t1",
    mode: LOOP_PULSE_STATES.MERGE_COMPLETE,
    centerPoint: { x: 420, y: 180 },
    rightPoint: { x: 760, y: 120 },
    reducedMotion: false,
  });
  assert.equal(fwd.kind, "center_to_right");
  assert.equal(fwd.state, "merge_complete");
  assert.equal(fwd.direction, "forward");
  assert.equal(fwd.animated, true);
  assert.equal(fwd.x1, 420);
  assert.equal(fwd.x2, 760);

  // 逆向打回返工脉冲：右栏 -> 中栏，且支持 prefers-reduced-motion 降级标记
  const rev = buildLoopPulseDescriptor({
    taskId: "t1",
    mode: LOOP_PULSE_STATES.REWORK_RETURN,
    centerPoint: { x: 420, y: 180 },
    rightPoint: { x: 760, y: 120 },
    reducedMotion: true,
  });
  assert.equal(rev.kind, "right_to_center");
  assert.equal(rev.state, "rework_return");
  assert.equal(rev.direction, "reverse");
  assert.equal(rev.animated, false);
  assert.equal(rev.x1, 760);
  assert.equal(rev.x2, 420);
});

test("HTTP E2E P4.3 rework loop preserves worktree & changes, scrubs secrets, updates prompt, and completes merge loop", async () => {
  const repoDir = initTempGitRepo("ps-loop-e2e-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-loop-data-"));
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
      body: JSON.stringify({ name: "LoopProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    // 注册一个 dry-run GUI 成员作为绑定执行者
    const mRes = await fetch(`${base}/api/members`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ id: "m_loop_gui", name: "Cursor", kind: "gui", launchTarget: "Cursor" }),
    });
    assert.equal(mRes.status, 201);

    const tJson = await (await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "P4.3 闭环测试任务",
        contract: {
          goal: "测试打回返工与合入完成闭环",
          allowedPaths: ["src/**"],
        },
      }),
    })).json();
    const taskId = tJson.task.id;

    // 鉴权门禁
    const unauth = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/reject`, { method: "POST" });
    assert.equal(unauth.status, 401);

    // 绑定执行者、派工并创建真实 worktree
    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/assign`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ memberId: "m_loop_gui" }),
    });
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
    const runId = dispJson.run.id;

    // 在隔离 worktree 中提交改动 + 额外写入越界文件以测试合入越界结构化拦截
    fs.writeFileSync(path.join(wtPath, "src/index.js"), "export const val = 'v2';\n", "utf8");
    execFileSync("git", ["add", "src/index.js"], { cwd: wtPath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: update index"], { cwd: wtPath, stdio: "ignore" });
    fs.mkdirSync(path.join(wtPath, "docs"), { recursive: true });
    fs.writeFileSync(path.join(wtPath, "docs/oob.md"), "out of bounds\n", "utf8");

    // 送审进入 pending_review
    const trReview = await (await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ nextStatus: "pending_review" }),
    })).json();
    assert.equal(trReview.ok, true);

    // 1. 尝试合并应返回 409 且携带结构化 SCOPE_BLOCKED + outOfScopeFiles + suggestion
    const blockedRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmedBy: "user" }),
    });
    assert.equal(blockedRes.status, 409);
    const blockedJson = await blockedRes.json();
    assert.equal(blockedJson.code, "SCOPE_BLOCKED");
    assert.deepEqual(blockedJson.outOfScopeFiles, ["docs/oob.md"]);
    assert.ok(blockedJson.suggestion);

    // 2. 空返工意见应返回 400
    const badReject = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/reject`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ tags: [], reason: "   " }),
    });
    assert.equal(badReject.status, 400);

    // 3. 提交结构化打回返工（含敏感字符串验证脱敏，redeliver: false 以确定性验证同步回退状态）
    const rejRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/reject`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        tags: ["越界修改", "补充边界校验"],
        reason: "请清理 docs/oob.md，勿泄露 sk-1234567890abcdefghijklmnop",
        redeliver: false,
      }),
    });
    assert.equal(rejRes.status, 200);
    const rejJson = await rejRes.json();
    assert.equal(rejJson.ok, true);
    assert.equal(rejJson.task.status, "running");
    assert.equal(rejJson.runId, runId);
    assert.equal(rejJson.preservedWorktree, true);
    assert.equal(rejJson.rework.round, 1);
    assert.deepEqual(rejJson.rework.tags, ["越界修改", "补充边界校验"]);
    assert.doesNotMatch(rejJson.rework.reason, /sk-1234567890abcdefghijklmnop/);

    // 确认原 worktree 与历史改动文件完整保留
    assert.ok(fs.existsSync(path.join(wtPath, "src/index.js")));
    assert.match(fs.readFileSync(path.join(wtPath, "src/index.js"), "utf8"), /v2/);

    // 确认派工提示词包含结构化返工意见
    const prompt = app.orchestrator.buildTaskDispatchPrompt(rejJson.task, pJson.project, dispJson.run);
    assert.match(prompt, /打回返工意见（第 1 轮）/);
    assert.match(prompt, /越界修改/);

    // 确认审计事件已记录 task.rejected_rework
    const evJson = await (await fetch(`${base}/api/events?limit=20`, { headers: authHeaders })).json();
    assert.ok(evJson.events.some((e) => e.type === "task.rejected_rework" && e.taskId === taskId));

    // 4. 清理越界文件、重新送审并确认合并 → ✅ 完成
    fs.rmSync(path.join(wtPath, "docs/oob.md"));
    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ nextStatus: "pending_review" }),
    });
    const mergeOkRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmedBy: "user" }),
    });
    assert.equal(mergeOkRes.status, 200);
    const mergeOk = await mergeOkRes.json();
    assert.equal(mergeOk.ok, true);
    assert.equal(mergeOk.task.status, "done");
    assert.ok(mergeOk.mergedCommit);
    assert.equal(mergeOk.progress.doneLeaves, 1);
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("HTTP E2E P4.3 merge conflict returns structured conflictFiles and transitions task to merge_conflict", async () => {
  const repoDir = initTempGitRepo("ps-loop-conflict-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-loop-conflict-data-"));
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
      body: JSON.stringify({ name: "ConflictProj", rootPath: repoDir }),
    })).json();
    const tJson = await (await fetch(`${base}/api/projects/${encodeURIComponent(pJson.project.id)}/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        title: "合并冲突测试任务",
        contract: { goal: "测试合并冲突透出", allowedPaths: ["src/**"] },
      }),
    })).json();
    const taskId = tJson.task.id;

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

    // 制造真实 Git 冲突：main 和任务分支修改同一行
    fs.writeFileSync(path.join(wtPath, "src/index.js"), "export const val = 'task-branch';\n", "utf8");
    execFileSync("git", ["add", "src/index.js"], { cwd: wtPath, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "task branch edit"], { cwd: wtPath, stdio: "ignore" });

    fs.writeFileSync(path.join(repoDir, "src/index.js"), "export const val = 'main-branch';\n", "utf8");
    execFileSync("git", ["add", "src/index.js"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "main branch edit"], { cwd: repoDir, stdio: "ignore" });

    await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/transition`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ nextStatus: "pending_review" }),
    });

    const mergeRes = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ confirmedBy: "user" }),
    });
    assert.equal(mergeRes.status, 409);
    const mergeErr = await mergeRes.json();
    assert.equal(mergeErr.code, "CONTENT_CONFLICT");
    assert.equal(mergeErr.conflict, true);
    assert.deepEqual(mergeErr.conflictFiles, ["src/index.js"]);
    assert.ok(mergeErr.suggestion);
    assert.equal(mergeErr.conflictProposal.conflictSeverity, "low");
    assert.equal(mergeErr.conflictProposal.conflictFiles[0].path, "src/index.js");
    const retriage = await (await fetch(base + "/api/secretary/merge-conflict-triage", {
      method: "POST", headers: authHeaders,
      body: JSON.stringify({ taskId, transactionId: mergeErr.transactionId, conflictFiles: mergeErr.conflictFiles }),
    })).json();
    assert.equal(retriage.engine, "local_rules");
    assert.deepEqual(retriage.proposal, mergeErr.conflictProposal);
    assert.deepEqual(retriage.proposal, retriage.plan);

    // 冲突状态下也支持直接打回返工并退回 running
    const rejFromConflict = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/reject`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ tags: ["合并冲突"], reason: "请基于最新 main 解决 src/index.js 冲突", redeliver: false }),
    });
    assert.equal(rejFromConflict.status, 200);
    const rejJson = await rejFromConflict.json();
    assert.equal(rejJson.task.status, "running");
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("P4.3 UI contract wires forward/reverse SVG pulse classes, prefers-reduced-motion fallback, and preserves P3.3 separation", () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const reviewCss = fs.readFileSync(new URL("../web/console/review-panel.css", import.meta.url), "utf8");
  const reviewJs = fs.readFileSync(new URL("../web/console/review-panel.js", import.meta.url), "utf8");
  const flowJs = fs.readFileSync(new URL("../web/console/flow-lines.js", import.meta.url), "utf8");
  const boardJs = fs.readFileSync(new URL("../web/console/worker-board.js", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");

  // SVG 正向完成脉冲 & 逆向返工脉冲类 + reduced-motion 降级
  assert.match(html, /\.flow-state-merge_complete/);
  assert.match(html, /\.flow-state-rework_return/);
  assert.match(html, /@keyframes\s+psFlowMergeFade/);
  assert.match(html, /@keyframes\s+psFlowDashReverse/);
  assert.match(html, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*flow-state-merge_complete/);

  assert.match(reviewCss, /\.worker-card\.is-exiting-complete/);
  assert.match(reviewCss, /\.worker-card\.is-rework-pulse/);
  assert.match(reviewCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*is-exiting-complete[\s\S]*is-rework-pulse/);

  // 模块接线：右栏审核区合入/打回 -> main.js -> flowLines.triggerLoopPulse + workerBoard exit/highlight
  assert.match(reviewJs, /\/reject/);
  assert.match(reviewJs, /\/merge/);
  assert.match(reviewJs, /onMergeApproved/);
  assert.match(reviewJs, /onReworkDispatched/);
  assert.match(flowJs, /triggerLoopPulse/);
  assert.match(boardJs, /triggerCardExit/);
  assert.match(boardJs, /highlightReworkCard/);
  assert.match(mainJs, /es\.addEventListener\("task\.merged"/);
  assert.match(mainJs, /es\.addEventListener\("task\.rejected_rework"/);

  // P3.3 严守：中栏 worker-board.js 不得包含审批通过/合并/打回按钮
  assert.doesNotMatch(boardJs, /btn-review-merge|btn-review-approve|btn-review-rework|\/api\/tasks\/.*\/(merge|approve|reject)/);
});
