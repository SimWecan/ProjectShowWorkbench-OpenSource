import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";

async function api(base, token, method, pathname, body) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

function expectStatus(response, status) {
  assert.equal(response.status, status, JSON.stringify(response.data));
  return response.data;
}

async function startRuntime(dataDir) {
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  return { app, dataDir, info, base: `http://127.0.0.1:${info.port}` };
}

function makeRepo(root) {
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# member disable fixture\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "TestBot"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: repoDir });
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });
  return repoDir;
}

function memberFrom(data, id) {
  return data.members.find((member) => member.id === id);
}

function taskFrom(orchestrator, projectId, taskId) {
  return orchestrator.listProjectTasks(projectId).tasks.find((task) => task.id === taskId);
}

function assertDisabled409(response) {
  assert.equal(response.status, 409, JSON.stringify(response.data));
  assert.match(response.data.error, /已停用/);
  assert.match(response.data.error, /恢复启用/);
}

test("T46 enabled 经真实 HTTP 校验并持久化，旧记录默认启用且重启保留停用/恢复状态", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-member-enabled-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "snapshot.json"), JSON.stringify({
    version: 1,
    projects: [],
    tasks: [],
    members: [{ id: "mem_legacy", name: "Legacy", kind: "cli", cliCommand: "/bin/echo" }],
    dedupedEventKeys: [],
  }));

  let runtime = await startRuntime(dataDir);
  t.after(async () => {
    if (runtime) await runtime.app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const legacyList = expectStatus(await api(runtime.base, runtime.info.token, "GET", "/api/members"), 200);
  assert.equal(memberFrom(legacyList, "mem_legacy").enabled, true);

  const disabled = expectStatus(await api(runtime.base, runtime.info.token, "POST", "/api/members", {
    id: "mem_disabled",
    name: "Disabled",
    kind: "cli",
    cliCommand: "/bin/echo",
    enabled: false,
  }), 201);
  assert.equal(disabled.member.enabled, false);
  const defaultEnabled = expectStatus(await api(runtime.base, runtime.info.token, "POST", "/api/members", {
    id: "mem_default",
    name: "DefaultEnabled",
    kind: "cli",
  }), 201);
  assert.equal(defaultEnabled.member.enabled, true);

  const patched = expectStatus(await api(runtime.base, runtime.info.token, "PATCH", "/api/members/mem_disabled", {
    role: "reviewer",
  }), 200);
  assert.equal(patched.member.enabled, false, "PATCH 缺省 enabled 时必须保留停用状态");
  assert.equal(patched.member.role, "reviewer");

  const beforeInvalid = expectStatus(await api(runtime.base, runtime.info.token, "GET", "/api/members"), 200);
  for (const enabled of ["false", 0, 1, null, {}, []]) {
    const rejected = await api(runtime.base, runtime.info.token, "PATCH", "/api/members/mem_disabled", { enabled });
    assert.equal(rejected.status, 400, JSON.stringify(rejected.data));
    assert.match(rejected.data.error, /enabled 必须为布尔值/);
  }
  const invalidPost = await api(runtime.base, runtime.info.token, "POST", "/api/members", {
    name: "InvalidEnabled",
    kind: "cli",
    enabled: "true",
  });
  assert.equal(invalidPost.status, 400);
  assert.match(invalidPost.data.error, /enabled 必须为布尔值/);
  const afterInvalid = expectStatus(await api(runtime.base, runtime.info.token, "GET", "/api/members"), 200);
  assert.deepEqual(afterInvalid.members, beforeInvalid.members, "非法 enabled 不得改变成员或新增记录");

  let disk = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8"));
  assert.equal(disk.members.find(member => member.id === "mem_disabled").enabled, false);
  assert.equal(disk.members.find(member => member.id === "mem_legacy").enabled, true,
    "旧记录后续正常写盘时应持久化默认启用状态");

  await runtime.app.stop();
  runtime = null;
  runtime = await startRuntime(dataDir);
  const restarted = expectStatus(await api(runtime.base, runtime.info.token, "GET", "/api/members"), 200);
  assert.equal(memberFrom(restarted, "mem_disabled").enabled, false);
  assert.equal(memberFrom(restarted, "mem_legacy").enabled, true);

  const restored = expectStatus(await api(runtime.base, runtime.info.token, "PATCH", "/api/members/mem_disabled", {
    enabled: true,
  }), 200);
  assert.equal(restored.member.enabled, true);
  disk = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8"));
  assert.equal(disk.members.find(member => member.id === "mem_disabled").enabled, true);
});

test("T46 停用成员执行返工重派时在写入返工证据前拒绝", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-member-disable-rework-"));
  const app = createApp({ port: 0, dataDir: path.join(root, "data"), dryRunLaunch: true });
  t.after(() => {
    orchestrator.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const orchestrator = app.orchestrator;
  orchestrator.registerProject({ id: "prj_rework", name: "Rework", rootPath: root });
  const member = orchestrator.upsertMember({ id: "mem_rework", name: "ReworkMember", kind: "cli" });
  const task = orchestrator.createTask("prj_rework", {
    id: "tsk_rework",
    title: "待返工任务",
    status: "pending_review",
    assignee: member.id,
  });
  task.activeRunId = "run_rework";
  task.runs = [{ id: "run_rework", clientId: member.id, worktreePath: root }];
  task.evidence = { summary: "原验收证据", changedFiles: ["server/original.mjs"], commitVerified: true };
  orchestrator.upsertMember({ ...member, enabled: false }, member.id);
  const before = structuredClone(task);

  assert.throws(
    () => orchestrator.rejectTaskRework(task.id, { reason: "需要修正", redeliver: true }),
    error => error.statusCode === 409 && /已停用/.test(error.message)
  );
  assert.deepEqual(task, before);
});

test("T46 停用后推荐、历史画像、成员池及真实派工全链路一致禁派，重启和恢复保留旧证据", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-member-disable-dispatch-"));
  const repoDir = makeRepo(root);
  const dataDir = path.join(root, "data");
  let runtime = await startRuntime(dataDir);
  t.after(async () => {
    if (runtime) await runtime.app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const project = expectStatus(await api(runtime.base, runtime.info.token, "POST", "/api/projects", {
    id: "prj_disable",
    name: "DisableDispatch",
    rootPath: repoDir,
  }), 201).project;
  assert.equal(project.id, "prj_disable");

  const members = {};
  for (const name of ["Alpha", "Beta", "Gamma"]) {
    const data = expectStatus(await api(runtime.base, runtime.info.token, "POST", "/api/members", {
      id: `mem_${name.toLowerCase()}`,
      name,
      kind: "cli",
      cliCommand: "/bin/echo",
    }), 201);
    members[name] = data.member;
    assert.equal(data.member.enabled, true);
  }

  expectStatus(await api(runtime.base, runtime.info.token, "POST", "/api/projects/prj_disable/tasks", {
    id: "tsk_legacy",
    title: "已完成历史任务",
    status: "done",
    assignee: members.Alpha.id,
  }), 201);
  const legacy = taskFrom(runtime.app.orchestrator, "prj_disable", "tsk_legacy");
  legacy.runs = [{ id: "run_legacy", clientId: members.Alpha.id, branch: "legacy", startedAt: "2026-01-01T00:00:00.000Z" }];
  legacy.reworkHistory = [];
  legacy.evidence = {
    summary: "历史成果保持原样",
    changedFiles: ["server/legacy.mjs"],
    outOfScopeFiles: [],
    commitVerified: true,
    headCommit: "legacy-head",
  };
  const legacyRuns = structuredClone(legacy.runs);
  const legacyEvidence = structuredClone(legacy.evidence);
  // 通过正常成员更新触发完整快照，模拟历史任务来自既有档案而非本次新建。
  expectStatus(await api(runtime.base, runtime.info.token, "PATCH", `/api/members/${members.Gamma.id}`, {
    role: "reviewer",
  }), 200);

  expectStatus(await api(runtime.base, runtime.info.token, "POST", "/api/projects/prj_disable/tasks", {
    id: "tsk_target",
    title: "停用禁派目标",
    status: "ready",
    assignee: members.Alpha.id,
    difficulty: 0.8,
    direction: "coding",
    contract: { goal: "验证停用与恢复", allowedPaths: ["server/target.mjs"] },
  }), 201);
  const originalTarget = structuredClone(taskFrom(runtime.app.orchestrator, "prj_disable", "tsk_target"));

  const affinity = async () => expectStatus(await api(runtime.base, runtime.info.token, "GET",
    "/api/projects/prj_disable/model-affinity?taskId=tsk_target"), 200);
  const pool = async () => expectStatus(await api(runtime.base, runtime.info.token, "POST",
    "/api/projects/prj_disable/pool-rebalance", { taskIds: ["tsk_target"], triggerEvent: "composite_rebalance" }), 200);
  const assertTargetUnchanged = () => assert.deepEqual(
    taskFrom(runtime.app.orchestrator, "prj_disable", "tsk_target"), originalTarget
  );
  const assertLegacyUnchanged = () => {
    const current = taskFrom(runtime.app.orchestrator, "prj_disable", "tsk_legacy");
    assert.equal(current.status, "done");
    assert.equal(current.assignee, members.Alpha.id);
    assert.deepEqual(current.runs, legacyRuns);
    assert.deepEqual(current.evidence, legacyEvidence);
    assert.deepEqual(current.reworkHistory, []);
  };

  const baseline = await affinity();
  assert.ok(baseline.nodeDispatch);
  assert.equal(baseline.profiles.find(profile => profile.memberId === members.Alpha.id).sampleCount, 1);

  expectStatus(await api(runtime.base, runtime.info.token, "PATCH", `/api/members/${members.Alpha.id}`, {
    enabled: false,
  }), 200);
  const disabledAffinity = await affinity();
  for (const key of ["recommended", "alternative"]) {
    assert.notEqual(disabledAffinity.nodeDispatch[key].memberId, members.Alpha.id);
  }
  const disabledProfile = disabledAffinity.recommendations.find(profile => profile.memberId === members.Alpha.id);
  assert.equal(disabledProfile.enabled, false);
  assert.equal(disabledProfile.canRecommend, false);
  assert.equal(disabledProfile.score, null);
  assert.equal(disabledProfile.sampleCount, 1);
  assert.equal(disabledProfile.firstPassRate, 1);
  assert.deepEqual(disabledProfile.topLanguages, [{ name: "JavaScript", count: 1 }]);
  assert.match(disabledProfile.label, /已停用/);
  assert.match(disabledProfile.reasons[0], /仅保留历史战绩/);

  const disabledPool = await pool();
  assert.ok(disabledPool.plan);
  assert.equal(disabledPool.plan.weightOverrides.find(row => row.memberId === members.Alpha.id).effectiveWeight, 0);
  assert.ok(disabledPool.plan.reassignments.every(row => row.newMemberId !== members.Alpha.id));

  assertDisabled409(await api(runtime.base, runtime.info.token, "POST", "/api/tasks/tsk_target/assign", {
    memberId: members.Alpha.id,
  }));
  assertDisabled409(await api(runtime.base, runtime.info.token, "POST", "/api/tasks/tsk_target/assign-and-dispatch", {
    memberId: members.Alpha.id,
  }));
  assertDisabled409(await api(runtime.base, runtime.info.token, "POST", "/api/tasks/tsk_target/dispatch", {
    clientId: members.Alpha.id,
  }));
  assertDisabled409(await api(runtime.base, runtime.info.token, "POST", "/api/tasks/claim", {
    clientId: members.Alpha.id,
    projectId: "prj_disable",
  }));
  await assert.rejects(
    runtime.app.orchestrator.handoffTaskToMember("tsk_target", { targetMemberRef: members.Alpha.id }),
    error => error.statusCode === 409 && /已停用/.test(error.message)
  );
  assertTargetUnchanged();
  assertLegacyUnchanged();
  assert.equal(fs.existsSync(path.join(repoDir, ".td-worktrees")), false, "禁派不得留下 Worktree 副作用");

  await runtime.app.stop();
  runtime = null;
  runtime = await startRuntime(dataDir);
  const restartedMembers = expectStatus(await api(runtime.base, runtime.info.token, "GET", "/api/members"), 200);
  assert.equal(memberFrom(restartedMembers, members.Alpha.id).enabled, false);
  const restartedAffinity = await affinity();
  assert.equal(restartedAffinity.recommendations.find(profile => profile.memberId === members.Alpha.id).canRecommend, false);
  assert.notEqual(restartedAffinity.nodeDispatch.recommended.memberId, members.Alpha.id);
  assertDisabled409(await api(runtime.base, runtime.info.token, "POST", "/api/tasks/tsk_target/dispatch", {}));
  assertTargetUnchanged();
  assertLegacyUnchanged();
  assert.equal(fs.existsSync(path.join(repoDir, ".td-worktrees")), false);

  for (const name of ["Beta", "Gamma"]) {
    expectStatus(await api(runtime.base, runtime.info.token, "PATCH", `/api/members/${members[name].id}`, {
      enabled: false,
    }), 200);
  }
  const allDisabledAffinity = await affinity();
  assert.equal(allDisabledAffinity.nodeDispatch, null);
  assert.ok(allDisabledAffinity.recommendations.every(profile => !profile.canRecommend && profile.score === null));
  const allDisabledPool = await pool();
  assert.equal(allDisabledPool.plan, null);
  assert.equal(allDisabledPool.reason, "no_available_members");
  assertDisabled409(await api(runtime.base, runtime.info.token, "POST", "/api/tasks/tsk_target/assign-and-dispatch", {
    memberId: members.Beta.id,
  }));
  assertTargetUnchanged();
  assertLegacyUnchanged();

  for (const name of ["Alpha", "Beta"]) {
    const restored = expectStatus(await api(runtime.base, runtime.info.token, "PATCH", `/api/members/${members[name].id}`, {
      enabled: true,
    }), 200);
    assert.equal(restored.member.enabled, true);
  }
  const restoredAffinity = await affinity();
  assert.ok(restoredAffinity.nodeDispatch);
  assert.notEqual(restoredAffinity.nodeDispatch.recommended.memberId, members.Gamma.id);
  assert.notEqual(restoredAffinity.nodeDispatch.alternative.memberId, members.Gamma.id);
  const restoredProfile = restoredAffinity.recommendations.find(profile => profile.memberId === members.Alpha.id);
  assert.equal(restoredProfile.enabled, true);
  assert.equal(restoredProfile.canRecommend, true);
  assert.equal(typeof restoredProfile.score, "number");
  assert.equal(restoredProfile.sampleCount, 1);
  const restoredPool = await pool();
  assert.ok(restoredPool.plan);
  assert.ok(restoredPool.plan.weightOverrides.find(row => row.memberId === members.Alpha.id).effectiveWeight > 0);
  assert.equal(restoredPool.plan.weightOverrides.find(row => row.memberId === members.Gamma.id).effectiveWeight, 0);

  const dispatched = expectStatus(await api(runtime.base, runtime.info.token, "POST", "/api/tasks/tsk_target/dispatch", {
    clientId: members.Alpha.id,
  }), 200);
  assert.equal(dispatched.run.clientId, members.Alpha.id);
  assert.equal(dispatched.task.assignee, members.Alpha.id);
  assert.equal(dispatched.task.status, "running");
  assert.equal(dispatched.task.runs.length, 1);
  assert.ok(fs.existsSync(dispatched.run.worktreePath), "恢复后应真实创建隔离 Worktree");
  assert.match(dispatched.run.branch, /^td\/tsk_target-r1/);
  assertLegacyUnchanged();

  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8"));
  assert.equal(disk.members.find(member => member.id === members.Alpha.id).enabled, true);
  assert.equal(disk.members.find(member => member.id === members.Beta.id).enabled, true);
  assert.equal(disk.members.find(member => member.id === members.Gamma.id).enabled, false);
  assert.deepEqual(disk.tasks.find(task => task.id === "tsk_legacy").evidence, legacyEvidence);
});
