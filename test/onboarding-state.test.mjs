import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import {
  ONBOARDING_TOUR_VERSION,
  ONBOARDING_TOUR_STATUSES,
  ONBOARDING_TOUR_STEPS,
  sanitizeOnboardingTour,
} from "../server/orchestrator/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(prefix = "ps-onboard-repo-") {
  const dir = makeTempDir(prefix);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# Onboarding Demo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function request(base, token, method, route, body) {
  const headers = {};
  if (token) headers["x-ps-token"] = token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${base}${route}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

test("T95 sanitizeOnboardingTour：状态机流转、步骤归一化、防注入清洗与重置语义", () => {
  assert.equal(ONBOARDING_TOUR_VERSION, 1);
  assert.deepEqual(ONBOARDING_TOUR_STATUSES, ["pending", "in_progress", "completed", "skipped"]);
  assert.deepEqual(ONBOARDING_TOUR_STEPS, [
    "import_project",
    "configure_channels",
    "seed_tree_import",
    "dispatch_agent",
  ]);

  const init = sanitizeOnboardingTour(null);
  assert.deepEqual(init, {
    version: 1,
    status: "pending",
    currentStep: "import_project",
    completedSteps: [],
    skippedAt: null,
    completedAt: null,
    updatedAt: null,
  });

  // 畸形字段、非法状态/步骤与原型键应被安全忽略
  const cleaned = sanitizeOnboardingTour(
    {
      status: "hacked",
      currentStep: "unknown_step",
      completedSteps: ["dispatch_agent", "bogus", "import_project", "dispatch_agent"],
      skippedAt: "not-a-date",
      version: 999,
      __proto__: { polluted: true },
    },
    init,
    { stampUpdatedAt: true, nowIso: "2026-12-26T10:00:00.000Z" }
  );
  assert.equal(cleaned.status, "pending");
  assert.equal(cleaned.currentStep, "import_project");
  assert.deepEqual(cleaned.completedSteps, ["import_project", "dispatch_agent"]);
  assert.equal(cleaned.version, 1);
  assert.equal(cleaned.skippedAt, null);
  assert.equal(cleaned.updatedAt, "2026-12-26T10:00:00.000Z");

  // 跳过自动写入 skippedAt；重新进入 in_progress 自动清除 skippedAt 并支持数字步骤索引
  const skipped = sanitizeOnboardingTour(
    { status: "skipped" },
    cleaned,
    { stampUpdatedAt: true, nowIso: "2026-12-26T10:05:00.000Z" }
  );
  assert.equal(skipped.status, "skipped");
  assert.equal(skipped.skippedAt, "2026-12-26T10:05:00.000Z");

  const resumed = sanitizeOnboardingTour(
    { status: "in_progress", currentStep: 2, markStepCompleted: "configure_channels" },
    skipped,
    { stampUpdatedAt: true, nowIso: "2026-12-26T10:06:00.000Z" }
  );
  assert.equal(resumed.status, "in_progress");
  assert.equal(resumed.currentStep, "seed_tree_import");
  assert.equal(resumed.skippedAt, null);
  assert.deepEqual(resumed.completedSteps, ["import_project", "configure_channels", "dispatch_agent"]);

  // 补齐最后一步时自动归档为 completed 并写入 completedAt
  const autoDone = sanitizeOnboardingTour(
    { markStepCompleted: "seed_tree_import" },
    resumed,
    { stampUpdatedAt: true, nowIso: "2026-12-26T10:07:00.000Z" }
  );
  assert.equal(autoDone.status, "completed");
  assert.equal(autoDone.completedAt, "2026-12-26T10:07:00.000Z");
  assert.deepEqual(autoDone.completedSteps, [...ONBOARDING_TOUR_STEPS]);

  // reset: true 彻底清零进度与时间戳，支持恢复 pending 或直接重开 in_progress
  const reset = sanitizeOnboardingTour(
    { reset: true, status: "in_progress" },
    autoDone,
    { stampUpdatedAt: true, nowIso: "2026-12-26T10:08:00.000Z" }
  );
  assert.equal(reset.status, "in_progress");
  assert.equal(reset.currentStep, "import_project");
  assert.deepEqual(reset.completedSteps, []);
  assert.equal(reset.skippedAt, null);
  assert.equal(reset.completedAt, null);
  assert.equal(reset.updatedAt, "2026-12-26T10:08:00.000Z");
});

test("T95 老用户升级零强制打扰：已有 ui-state 或历史工程时默认不自动弹出，但支持随时重置重开", async (t) => {
  // 场景 A：升级前已有 ui-state.json（workspaceProfileOnboarded: true 但无 onboardingTour）
  const legacyUiDir = makeTempDir("ps-onboard-legacy-ui-");
  t.after(() => fs.rmSync(legacyUiDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(legacyUiDir, "ui-state.json"),
    JSON.stringify({ workspaceProfile: "developer", workspaceProfileOnboarded: true }, null, 2),
    "utf8"
  );

  let app = createApp({ port: 0, host: "127.0.0.1", dataDir: legacyUiDir, dryRunLaunch: true });
  let info = await app.start();
  try {
    const base = `http://${info.host}:${info.port}`;
    const s0 = await request(base, info.token, "GET", "/api/onboarding/status");
    assert.equal(s0.status, 200);
    assert.equal(s0.data.onboarding.isLegacyUser, true);
    assert.equal(s0.data.onboarding.shouldAutoOpen, false, "老用户升级不得强制弹出新手引导");
    assert.equal(s0.data.onboarding.tour.status, "pending");

    // 老用户在设置中手动重开或重置，应立即允许展示并持久化
    const reopened = await request(base, info.token, "POST", "/api/ui/layout", {
      onboardingTour: { reset: true, status: "in_progress", currentStep: "configure_channels" },
    });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.data.layout.onboardingTour.status, "in_progress");
    assert.equal(reopened.data.layout.onboardingTour.currentStep, "configure_channels");
    assert.equal(reopened.data.onboarding.shouldAutoOpen, true);
    assert.equal(reopened.data.onboarding.isLegacyUser, false);
  } finally {
    await app.stop();
  }

  // 场景 B：升级前仅有历史 snapshot.json（已有已登记工程但无 ui-state.json）
  const legacyProjDataDir = makeTempDir("ps-onboard-legacy-proj-data-");
  const legacyRepo = initTempGitRepo("ps-onboard-legacy-repo-");
  t.after(() => {
    fs.rmSync(legacyProjDataDir, { recursive: true, force: true });
    fs.rmSync(legacyRepo, { recursive: true, force: true });
  });
  fs.writeFileSync(
    path.join(legacyProjDataDir, "snapshot.json"),
    JSON.stringify({
      version: 1,
      savedAt: "2026-12-20T00:00:00.000Z",
      projects: [{ id: "prj_old", name: "OldProj", rootPath: fs.realpathSync(legacyRepo), defaultBranch: "main" }],
      tasks: [],
      members: [],
      dedupedEventKeys: [],
    }),
    "utf8"
  );
  app = createApp({ port: 0, host: "127.0.0.1", dataDir: legacyProjDataDir, dryRunLaunch: true });
  info = await app.start();
  try {
    const s = await request(`http://${info.host}:${info.port}`, info.token, "GET", "/api/onboarding/status");
    assert.equal(s.status, 200);
    assert.equal(s.data.onboarding.isLegacyUser, true);
    assert.equal(s.data.onboarding.shouldAutoOpen, false);
    assert.equal(s.data.onboarding.live.hasProject, true);
    assert.equal(s.data.onboarding.steps[0].liveDone, true);
  } finally {
    await app.stop();
  }
});

test("T95 HTTP E2E：鉴权门禁、4 步只读实况推导全链路、跳过与重启持久化", async (t) => {
  const dataDir = makeTempDir("ps-onboard-e2e-data-");
  const repoDir = initTempGitRepo("ps-onboard-e2e-repo-");
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  let app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  let info = await app.start();
  try {
    const base = `http://${info.host}:${info.port}`;

    // 1. 未鉴权访问必须返回 401
    const unauth = await request(base, "", "GET", "/api/onboarding/status");
    assert.equal(unauth.status, 401);

    // 2. 全新用户初始态：shouldAutoOpen=true，4 步全部未完成
    const st0 = await request(base, info.token, "GET", "/api/onboarding/status");
    assert.equal(st0.status, 200);
    assert.equal(st0.data.ok, true);
    assert.equal(st0.data.onboarding.isLegacyUser, false);
    assert.equal(st0.data.onboarding.shouldAutoOpen, true);
    assert.equal(st0.data.onboarding.recommendedStep, "import_project");
    assert.equal(st0.data.onboarding.progress.doneCount, 0);
    assert.equal(st0.data.onboarding.progress.totalSteps, 4);
    assert.equal(st0.data.onboarding.progress.percent, 0);
    assert.deepEqual(st0.data.onboarding.steps.map((s) => s.liveDone), [false, false, false, false]);

    // 3. 新用户在 T28 双模式弹窗选择开发者模式后，仍应保持 shouldAutoOpen=true 以便平滑进入新手引导
    const modeRes = await request(base, info.token, "POST", "/api/ui/layout", {
      workspaceProfile: "developer",
      workspaceProfileOnboarded: true,
    });
    assert.equal(modeRes.status, 200);
    assert.equal(modeRes.data.layout.workspaceProfileOnboarded, true);
    assert.equal(modeRes.data.onboarding.shouldAutoOpen, true, "全新用户完成双模式选择后仍应进入新手引导");

    // 4. 启动引导（in_progress）并完成第 1 步：导入首个本机工程
    await request(base, info.token, "POST", "/api/ui/layout", {
      onboardingTour: { status: "in_progress", currentStep: "import_project" },
    });
    const projRes = await request(base, info.token, "POST", "/api/projects", {
      name: "StarterProj",
      rootPath: repoDir,
    });
    assert.equal(projRes.status, 201);
    const projectId = projRes.data.project.id;

    const st1 = await request(base, info.token, "GET", `/api/onboarding/status?projectId=${encodeURIComponent(projectId)}`);
    assert.equal(st1.data.onboarding.live.hasProject, true);
    assert.equal(st1.data.onboarding.live.projectCount, 1);
    assert.equal(st1.data.onboarding.steps[0].liveDone, true);
    assert.equal(st1.data.onboarding.steps[1].liveDone, false);
    assert.equal(st1.data.onboarding.recommendedStep, "configure_channels");
    assert.equal(st1.data.onboarding.progress.percent, 25);

    // 5. 第 2 步：仅添加 MCP 或停用成员不计入 GUI/CLI/API 达成；添加启用 GUI 成员后达成
    await request(base, info.token, "POST", "/api/members", {
      id: "m_mcp_only",
      name: "LocalMCP",
      kind: "mcp",
      mcpEndpoint: "http://127.0.0.1:9999/mcp",
    });
    const st2Before = await request(base, info.token, "GET", `/api/onboarding/status?projectId=${encodeURIComponent(projectId)}`);
    assert.equal(st2Before.data.onboarding.live.hasChannelMember, false);

    await request(base, info.token, "POST", "/api/members", {
      id: "m_gui_starter",
      name: "Gemini",
      kind: "gui",
      launchTarget: "Gemini",
    });
    const st2After = await request(base, info.token, "GET", `/api/onboarding/status?projectId=${encodeURIComponent(projectId)}`);
    assert.equal(st2After.data.onboarding.live.hasChannelMember, true);
    assert.equal(st2After.data.onboarding.live.configuredChannels.gui, 1);
    assert.equal(st2After.data.onboarding.steps[1].liveDone, true);
    assert.equal(st2After.data.onboarding.recommendedStep, "seed_tree_import");
    assert.equal(st2After.data.onboarding.progress.percent, 50);

    // 6. 第 3 步：仅创建种子节点尚无任务树 HTML 时 hasSeedTask=true 但 step3.liveDone=false；导入 HTML 任务树后达成
    const seedRes = await request(base, info.token, "POST", `/api/projects/${encodeURIComponent(projectId)}/tasks`, {
      title: "首个规划种子任务",
      contract: { goal: "生成并导入工程任务树", allowedPaths: ["README.md"] },
    });
    assert.equal(seedRes.status, 201);
    const st3Half = await request(base, info.token, "GET", `/api/onboarding/status?projectId=${encodeURIComponent(projectId)}`);
    assert.equal(st3Half.data.onboarding.live.hasSeedTask, true);
    assert.equal(st3Half.data.onboarding.live.hasTreeHtml, false);
    assert.equal(st3Half.data.onboarding.steps[2].liveDone, false);

    const treeFile = path.join(repoDir, "project-tree.html");
    fs.writeFileSync(
      treeFile,
      `<!DOCTYPE html><html><body><script id="projectshow-tree" type="application/json">${JSON.stringify({
        tasks: [
          { id: "t_first", parentId: null, title: "首个可派发任务", status: "ready", contract: { goal: "测试派工", allowedPaths: ["README.md"] } },
        ],
      })}</script></body></html>`,
      "utf8"
    );
    const impRes = await request(base, info.token, "POST", `/api/projects/${encodeURIComponent(projectId)}/tree/import-html`, {
      htmlPath: "project-tree.html",
    });
    assert.equal(impRes.status, 200);

    const st3Done = await request(base, info.token, "GET", `/api/onboarding/status?projectId=${encodeURIComponent(projectId)}`);
    assert.equal(st3Done.data.onboarding.live.hasSeedTask, true);
    assert.equal(st3Done.data.onboarding.live.hasTreeHtml, true);
    assert.equal(st3Done.data.onboarding.live.treeHtmlRelPath, "project-tree.html");
    assert.equal(st3Done.data.onboarding.steps[2].liveDone, true);
    assert.equal(st3Done.data.onboarding.recommendedStep, "dispatch_agent");
    assert.equal(st3Done.data.onboarding.progress.percent, 75);

    // 7. 第 4 步：将任务树节点绑定并派发给 Agent 角色 -> 全部 4 步实况达成
    await request(base, info.token, "POST", "/api/tasks/t_first/assign", { memberId: "m_gui_starter" });
    const dispRes = await request(base, info.token, "POST", "/api/tasks/t_first/dispatch", { clientId: "m_gui_starter" });
    assert.equal(dispRes.status, 200);

    const st4Done = await request(base, info.token, "GET", `/api/onboarding/status?projectId=${encodeURIComponent(projectId)}`);
    assert.equal(st4Done.data.onboarding.live.hasDispatchedTask, true);
    assert.equal(st4Done.data.onboarding.live.dispatchedTaskCount, 1);
    assert.equal(st4Done.data.onboarding.steps[3].liveDone, true);
    assert.equal(st4Done.data.onboarding.allStepsDone, true);
    assert.equal(st4Done.data.onboarding.progress.percent, 100);

    // 传入不存在的 projectId 不得串漏已有工程的任务数据
    const stMissing = await request(base, info.token, "GET", "/api/onboarding/status?projectId=prj_nonexistent");
    assert.equal(stMissing.status, 200);
    assert.equal(stMissing.data.onboarding.projectFound, false);
    assert.equal(stMissing.data.onboarding.live.hasSeedTask, false);
    assert.equal(stMissing.data.onboarding.live.hasDispatchedTask, false);

    // 8. 跳过引导持久化 + 重启保留 + 支持随时重置重开
    const skipRes = await request(base, info.token, "POST", "/api/ui/layout", {
      projectId,
      onboardingTour: { status: "skipped", currentStep: "dispatch_agent" },
    });
    assert.equal(skipRes.status, 200);
    assert.equal(skipRes.data.layout.onboardingTour.status, "skipped");
    assert.ok(skipRes.data.layout.onboardingTour.skippedAt);
    assert.equal(skipRes.data.onboarding.shouldAutoOpen, false);

    await app.stop();
    app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
    info = await app.start();
    const afterRestart = await request(`http://${info.host}:${info.port}`, info.token, "GET", "/api/onboarding/status");
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.data.onboarding.tour.status, "skipped");
    assert.ok(afterRestart.data.onboarding.tour.skippedAt);
    assert.equal(afterRestart.data.onboarding.shouldAutoOpen, false);

    // 重置引导进度后允许重新弹出
    const resetRes = await request(`http://${info.host}:${info.port}`, info.token, "POST", "/api/ui/layout", {
      onboardingTour: { reset: true },
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.layout.onboardingTour.status, "pending");
    assert.equal(resetRes.data.layout.onboardingTour.skippedAt, null);
    assert.deepEqual(resetRes.data.layout.onboardingTour.completedSteps, []);
    assert.equal(resetRes.data.onboarding.shouldAutoOpen, true);
  } finally {
    await app.stop().catch(() => {});
  }
});
