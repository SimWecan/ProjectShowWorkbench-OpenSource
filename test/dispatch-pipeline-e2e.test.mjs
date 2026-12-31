import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createOrchestrator } from "../server/orchestrator/index.mjs";
import {
  clearGuiAttemptBinding, getGuiAttemptBinding, getGuiMemberLockState,
  pushToGuiSessionWindow, readLatestFromGuiClientSession,
} from "../server/orchestrator/adapters/gui-bridge.mjs";
import { guiSlots } from "../web/console/dispatch-pipeline.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding:"utf8" }).trim();
const project = "offline";

async function until(check, description) {
  const deadline = performance.now() + 45_000;
  while (!check()) {
    if (performance.now() > deadline) assert.fail("超时：" + description);
    await delay(40);
  }
}

// 仅模拟原生窗口。真正的 GUI 投递锁、锚点校验、Git 监测、验证器和合并事务均参与。
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-lanes-"));
  const root = path.join(dir, "repo"), dataDir = path.join(dir, "data");
  fs.mkdirSync(root);
  git(root, "init", "-qb", "main");
  git(root, "config", "user.name", "Offline pipeline");
  git(root, "config", "user.email", "test@example.invalid");
  fs.writeFileSync(path.join(root, "conflict.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("禁止外部调用"); });
  const windows = new Map(), sends = [], events = [];
  let writing = 0, peak = 0;
  async function bridgeRunner(flag, input) {
    const anchor = input.sessionAnchor;
    if (flag === "--session-chat") {
      peak = Math.max(peak, ++writing);
      await delay(15);
      const windowHandle = "mock-" + (windows.size + 1);
      windows.set(anchor, { windowHandle, prompt:input.prompt, reads:[] });
      writing--;
      return { ok:true, windowHandle, anchorText:anchor, windowMode:input.windowMode,
        windowTitle:windowHandle, delivery:"ax_sent_pending_reply" };
    }
    assert.equal(flag, "--session-read");
    const win = windows.get(anchor);
    win.reads.push(input.windowHandle);
    return { ok:true, windowHandle:win.windowHandle, anchorText:anchor, text:"", streamingActive:true };
  }
  function open() {
    return createOrchestrator({
      dataDir, dryRunLaunch:true,
      guiPolling:{ interval:90, sampleMs:500, idleMs:90_000, totalMs:120_000 },
      commitPolling:{ intervalMs:90, stableMs:160 },
      sendGuiSessionTask(member, options) {
        sends.push({ at:Date.now(), anchor:options.sessionAnchor, mode:options.windowMode });
        return pushToGuiSessionWindow(member, { ...options, dryRun:false, bridgeRunner });
      },
      readGuiSessionTask(member, options) {
        return readLatestFromGuiClientSession(member, { ...options, dryRun:false, bridgeRunner });
      },
      onEvent(type, data) {
        if (type.startsWith("task.")) events.push({ type, id:data.taskId, status:data.status });
      },
    });
  }
  let o = open();
  t.after(() => {
    o.dispose();
    for (const { anchor } of sends) clearGuiAttemptBinding(anchor);
    fs.rmSync(dir, {recursive:true,force:true});
    assert.equal(network.mock.callCount(), 0);
  });
  o.registerProject({ id:project, name:"离线测试", rootPath:root, defaultBranch:"main" });
  const member = o.upsertMember({ kind:"gui", brand:"other", name:"Offline GUI", launchTarget:"Mock",
    supportsMultiWindowConcurrent:true, maxConcurrentGuiSessions:3 });
  const tasks = () => o.listProjectTasks(project).tasks;
  const task = id => tasks().find(t => t.id === id);
  const run = id => task(id).runs.at(-1);
  const lane = id => o.dispatchPipeline.list(project).find(l => l.id === id);
  function create(...ids) {
    ids.forEach((id, i) => {
      const command = id === "fail" ? 'node -e "process.exit(7)"'
        : 'node -e "require(\'node:assert\').equal(require(\'node:fs\').readFileSync(\'' +
          id + '.txt\',\'utf8\').trim(),\'' + id + '\')"';
      o.createTask(project, { id, title:id, status:i ? "blocked" : "ready",
        dependsOn:i ? [ids[i-1]] : [], contract:{ allowedPaths:[id + ".txt"], verifyCommands:[command] } });
    });
    return o.dispatchPipeline.create(project, { name:ids[0], memberId:member.id, taskIds:ids }).id;
  }
  function commit(id) {
    const cwd = run(id).worktreePath;
    fs.writeFileSync(path.join(cwd, id + ".txt"), id + "\n");
    git(cwd, "add", "--", id + ".txt");
    git(cwd, "commit", "-qm", "deliver " + id);
    return git(cwd, "rev-parse", "HEAD");
  }
  return {
    get o() { return o; }, root, member, task, tasks, run, lane, create, commit, events, windows, sends,
    peak:()=>peak, restart() { o.dispose(); o = open(); },
    start:id=>o.dispatchPipeline.start(project,id),
    async delivered(...ids) {
      await until(()=>ids.every(id=>run(id)?.delivery?.guiSession?.anchorText), "独立窗口绑定 " + ids);
    },
    async finished(...ids) {
      await until(()=>ids.every(id=>task(id).status === "done"), "完成合入 " + ids);
      for (const id of ids) {
        assert.equal(task(id).evidence.mergeTransaction.verified, true);
        assert.equal(git(root, "show", "main:" + id + ".txt"), id);
      }
    },
  };
}

test("T103 同毫秒三泳道投递同一 GUI，输入互斥、三窗并行、错窗拦截，手动合入只接力对应泳道", async t => {
  const f = fixture(t);
  const ids = ["alpha","beta","gamma"], lanes = ids.map(id=>f.create(id,id + "Next"));
  const tick = Date.now();
  // 冻结请求时间，不冻结 Promise、真实 I/O 或锁的释放。
  const clock = t.mock.method(Date, "now", () => tick);
  try {
    for (const id of lanes) assert.equal(f.start(id).status, "running");
    assert.deepEqual(f.sends.map(s=>s.at), [tick,tick,tick]);
    assert.equal(getGuiMemberLockState(f.member.id).pending, 3);
  } finally { clock.mock.restore(); }
  await f.delivered(...ids);
  assert.equal(f.peak(),1);
  assert.equal(f.windows.size,3);
  assert.ok(f.sends.every(s=>s.mode === "new"));
  assert.equal(new Set(ids.map(id=>f.run(id).worktreePath)).size,3);
  const { active, limit } = guiSlots(f.member, f.tasks());
  assert.deepEqual([active.length,limit],[3,3]);
  await until(()=>[...f.windows.values()].every(w=>w.reads.length), "全部窗口收到独立回读");
  for (const id of ids) {
    const anchor = f.run(id).delivery.guiSession.anchorText;
    const win = f.windows.get(anchor);
    assert.ok(anchor.startsWith("PS-RUN:" + id + ":"));
    assert.ok(win.prompt.includes(f.run(id).worktreePath));
    assert.equal(getGuiAttemptBinding(anchor).windowHandle, win.windowHandle);
    assert.ok(win.reads.every(handle=>handle === win.windowHandle));
  }
  const wrong = await readLatestFromGuiClientSession(f.member,{
    sessionAnchor:f.sends[0].anchor,
    bridgeRunner:async()=>({ ok:true, windowHandle:f.windows.get(f.sends[1].anchor).windowHandle,
      anchorText:f.sends[1].anchor, text:"另一任务的完成报告" }),
  });
  assert.equal(wrong.crossTalkBlocked,true);
  assert.equal(wrong.abortedSafely,true);
  assert.equal(f.o.getApprovalPolicy(),"require_approval");
  const base = git(f.root,"rev-parse","main");
  f.commit("beta");
  await until(()=>f.task("beta").precheck?.status === "passed","手动审核前预检");
  assert.equal(f.task("beta").status,"pending_review");
  assert.equal(git(f.root,"rev-parse","main"),base);
  assert.equal(f.run("betaNext"),undefined);
  await assert.rejects(f.o.directTrustCompleteTask("beta"),{statusCode:403});
  const merged = await f.o.mergeTask("beta",{confirmedBy:"user"});
  await f.delivered("betaNext");
  assert.equal(f.run("betaNext").baseCommit,merged.mergedCommit);
  assert.equal(f.task("betaNext").runs.length,1);
  assert.deepEqual(lanes.map(id=>f.lane(id).activeTaskId),["alpha","betaNext","gamma"]);
  assert.equal(f.sends.length,4);
});

test("T103 执行中切到直接信任，两个真实提交通过验收和预检后按工程串行发布", async t => {
  const f = fixture(t), ids = ["first","second"];
  const lanes = ids.map(id=>f.create(id,id + "Next"));
  lanes.forEach(f.start);
  await f.delivered(...ids);
  f.o.setApprovalPolicy("direct_trust");
  const heads = ids.map(f.commit);
  await f.finished(...ids);
  await f.delivered("firstNext","secondNext");
  const published = f.events.filter(e=>e.type === "task.merged").map(e=>e.id);
  assert.deepEqual([...published].sort(),ids);
  assert.deepEqual(f.events.filter(e=>["task.merge_prepared","task.merged"].includes(e.type)).map(e=>e.id),
    published.flatMap(id=>[id,id]));
  for (const [i,id] of ids.entries()) {
    const ev = f.task(id).evidence;
    assert.equal(ev.approvedBy,"direct_trust");
    assert.equal(ev.headCommit,heads[i]);
    assert.equal(f.run(id + "Next").baseCommit,ev.mergedCommit);
    assert.equal(f.lane(lanes[i]).activeTaskId,id + "Next");
    const stages = ["task.delivery","task.verify_commands","task.prereview_probe","task.merge_prepared","task.merge_verified","task.merged"];
    assert.deepEqual(f.events.filter(e=>e.id === id && stages.includes(e.type)).map(e=>e.type), stages);
  }
  const tip = git(f.root,"rev-parse","main");
  assert.equal(tip,f.task(published[1]).evidence.mergedCommit);
  assert.equal(git(f.root,"rev-parse",tip+"^1"),f.task(published[0]).evidence.mergedCommit);
});

test("T103 测试失败和真实合并冲突分别熔断，第三条泳道仍合并并续派", async t => {
  const f = fixture(t);
  f.o.setApprovalPolicy("direct_trust");
  const ids = ["fail","conflict","good"];
  const [bad,conflict,good] = ids.map(id=>f.create(id,id+"Next"));
  [bad,conflict,good].forEach(f.start);
  await f.delivered(...ids);
  fs.writeFileSync(path.join(f.root,"conflict.txt"),"concurrent edit\n");
  git(f.root,"commit","-qam","concurrent edit on main");
  const heads = ids.map(f.commit);
  await until(()=>f.lane(bad).status === "paused" && f.lane(conflict).status === "paused" &&
    f.task("conflict").evidence?.directTrustBlocked, "失败与冲突各自保留审批现场");
  await f.finished("good");
  await f.delivered("goodNext");
  assert.equal(f.lane(bad).reason,"DIRECT_TRUST_VERIFY_FAILED");
  assert.equal(f.task("fail").status,"pending_review");
  assert.equal(f.task("fail").evidence.verifyRun.allPassed,false);
  assert.equal(f.lane(conflict).reason,"merge_conflict");
  assert.equal(f.task("conflict").status,"merge_conflict");
  assert.equal(f.task("conflict").evidence.directTrustBlocked.code,"CONTENT_CONFLICT");
  assert.equal(git(f.root,"show","main:conflict.txt"),"concurrent edit");
  assert.equal(fs.existsSync(path.join(f.root,"fail.txt")),false);
  for (const [i,id] of ["fail","conflict"].entries()) {
    assert.equal(git(f.run(id).worktreePath,"rev-parse","HEAD"),heads[i]);
    assert.equal(f.run(id+"Next"),undefined);
    assert.equal(f.lane([bad,conflict][i]).activeTaskId,id);
  }
  assert.equal(f.lane(good).activeTaskId,"goodNext");
  assert.deepEqual(f.events.filter(e=>e.type === "task.merged").map(e=>e.id),["good"]);
});

test("T103 在途验收撤回信任，重启后暂停项不重发、不抢合，显式恢复后只接力一次", async t => {
  const f = fixture(t);
  const lane = f.create("gate","after");
  f.o.setApprovalPolicy("direct_trust");
  f.start(lane);
  await f.delivered("gate");
  const base = git(f.root,"rev-parse","main");
  const head = f.commit("gate");
  const pending = f.o.directTrustCompleteTask("gate");
  assert.equal(f.task("gate").status,"pending_review");
  f.o.setApprovalPolicy("require_approval");
  await assert.rejects(pending,{ statusCode:409 });
  assert.equal(f.lane(lane).status,"paused");
  assert.equal(git(f.root,"rev-parse","main"),base);
  const before = f.lane(lane);
  f.o.setApprovalPolicy("direct_trust");
  f.restart();
  assert.equal(f.o.getApprovalPolicy(),"direct_trust");
  assert.deepEqual(f.lane(lane),before);
  assert.equal(f.run("after"),undefined);
  await assert.rejects(f.o.directTrustCompleteTask("gate"),/暂停/);
  assert.equal(f.task("gate").evidence.headCommit,head);
  assert.equal(git(f.root,"rev-parse","main"),base);
  assert.equal(f.sends.length,1);
  f.o.dispatchPipeline.resume(project,lane);
  await f.finished("gate");
  await f.delivered("after");
  assert.equal(f.sends.length,2);
  assert.equal(f.task("gate").runs.length,1);
  assert.equal(f.task("after").runs.length,1);
  assert.equal(f.run("after").baseCommit,f.task("gate").evidence.mergedCommit);
});

test("T103 执行中重启重新挂接 Git 监测，未提交改动不送审，不重复开窗", async t => {
  const f = fixture(t);
  const lane = f.create("persist","tail");
  f.start(lane);
  await f.delivered("persist");
  const { worktreePath,branch } = f.run("persist");
  const attempt = f.task("persist").supervision.attemptId;
  fs.writeFileSync(path.join(worktreePath,"persist.txt"),"work in progress\n");
  f.restart();
  await until(()=>f.task("persist").supervision.git?.state === "dirty","恢复后监测工作区");
  assert.equal(f.task("persist").status,"running");
  assert.equal(f.task("persist").supervision.attemptId,attempt);
  assert.equal(f.run("persist").branch,branch);
  assert.equal(f.lane(lane).activeTaskId,"persist");
  assert.equal(f.task("persist").runs.length,1);
  assert.equal(f.run("tail"),undefined);
  const head = f.commit("persist");
  await until(()=>f.task("persist").precheck?.status === "passed","重启后核验新提交");
  assert.equal(f.task("persist").evidence.headCommit,head);
  assert.equal(f.task("persist").status,"pending_review");
  assert.equal(f.sends.length,1);
  f.o.setApprovalPolicy("direct_trust");
  await f.finished("persist");
  await f.delivered("tail");
  assert.equal(f.sends.length,2);
  assert.equal(f.lane(lane).activeTaskId,"tail");
});
