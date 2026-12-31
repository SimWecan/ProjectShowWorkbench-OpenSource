import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createWorkspaceTelemetry } from "../server/orchestrator/telemetry.mjs";
import { buildLinkDescriptors, currentCollisions, collisionArc } from "../web/console/flow-lines.js";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-collision-"));
  const root = path.join(dir, "root");
  const project = { id: "p", name: "test", rootPath: root };
  const tasks = [], events = [];
  const telemetry = createWorkspaceTelemetry({
    getProject: () => project, listProjectTasks: () => ({ tasks }),
    getTask: id => tasks.find(task => task.id === id),
    onTelemetry: snap => events.push(snap), debounceMs: 35,
  });
  t.after(() => {
    telemetry.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "user.name", "Test");
  const write = (cwd, file, content = "edit") => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  };
  write(root, "src/shared.js", "initial");
  write(root, "src/旧 名.js", "old");
  write(root, ".gitignore", "*.ignored\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  const baseCommit = git(root, "rev-parse", "HEAD");
  function add(id, status = "running") {
    const worktreePath = path.join(dir, id);
    git(root, "worktree", "add", "-b", id, worktreePath);
    tasks.push({ id, title: id, projectId: "p", status, activeRunId: "run_01",
      runs: [{ id: "run_01", worktreePath, baseCommit }], contract: { allowedPaths: ["src/**"] } });
    return worktreePath;
  }
  const snap = () => telemetry.getProjectTelemetry("p");
  return { root, tasks, events, add, write, snap, telemetry };
}

test("P6.1 同文件按任务对聚合，包含提交、暂存、删除、改名和未跟踪文件，独立于越界与审批", t => {
  const { add, write, snap, tasks, telemetry } = setup(t);
  const a = add("a"), b = add("b", "pending_review"), c = add("c", "waiting_user");
  write(a, "src/shared.js", "alpha");
  git(a, "mv", "src/旧 名.js", "src/新 名.js");
  git(a, "commit", "-am", "rename");
  write(b, "src/旧 名.js");
  git(b, "add", "src/旧 名.js");
  fs.unlinkSync(path.join(b, "src/shared.js"));
  write(c, "src/shared.js", "gamma");
  for (const d of [a, b]) {
    write(d, "src/new/共同.js");
    write(d, "src/new/skip.ignored");
  }
  write(c, "src/new/other.js");
  write(c, "outside.txt");
  const result = snap();
  assert.deepEqual(result.collisions.map(p => [p.taskId, p.peerTaskId, p.files]), [
    ["a", "b", ["src/new/共同.js", "src/shared.js", "src/旧 名.js"]],
    ["a", "c", ["src/shared.js"]],
    ["b", "c", ["src/shared.js"]],
  ]);
  assert.equal(result.summary.collisionCount, 3);
  assert.equal(result.summary.alertCount, 1);
  assert.equal(result.summary.reviewCount, 1);
  assert.equal(result.tasks.a.health, "working");
  assert.equal(result.tasks.b.health, "review");
  assert.equal(result.tasks.c.scopeBlocked, true);
  assert.equal(currentCollisions(result, tasks).length, 3);
  tasks[1].activeRunId = "new";
  assert.equal(currentCollisions(result, tasks).length, 1);
  assert.equal(telemetry.refreshTaskTelemetry("a").projectTelemetry.summary.collisionCount, 1);
  tasks[2].status = "done";
  assert.deepEqual(snap().collisions, []);
});

test("P6.1 排除工程根目录、同一工作区、已停派与历史运行，同名文件按完整路径区分", t => {
  const { root, add, write, snap, tasks } = setup(t);
  const a = add("one"), b = add("two");
  write(root, "src/shared.js");
  write(a, "src/shared.js");
  write(b, "other/shared.js");
  write(a, "src/nested/a.js");
  write(b, "src/nested/b.js");
  const copy = (id, worktreePath) => ({ ...tasks[0], id, runs: [{ ...tasks[0].runs[0], worktreePath }] });
  const alias = path.join(path.dirname(root), "alias");
  fs.symlinkSync(a, alias, "dir");
  tasks.push(copy("alias", alias), copy("root", root), { ...copy("noRun", b), activeRunId: null });
  assert.equal(snap().summary.collisionCount, 0);
  write(b, "src/shared.js");
  for (const status of ["ready", "draft", "done", "cancelled", "failed"]) {
    tasks[1].status = status;
    assert.deepEqual(snap().collisions, []);
  }
  tasks[1].status = "running";
  tasks[1].projectId = "other";
  assert.deepEqual(snap().collisions, []);
});

test("P6.1 嵌套文件的实时预警随改动恢复而清除，无需主动刷新", async t => {
  const { add, write, snap, events } = setup(t);
  const a = add("left"), b = add("right");
  write(a, "src/shared.js");
  assert.deepEqual(snap().collisions, []);
  async function expectUpdate(count) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (events.at(-1)?.summary.collisionCount === count) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.fail(`未收到 ${count} 组同文件预警的遥测更新`);
  }
  write(b, "src/shared.js", "other");
  await expectUpdate(1);
  assert.deepEqual(events.at(-1).collisions[0].files, ["src/shared.js"]);
  write(b, "src/shared.js", "initial");
  await expectUpdate(0);
});

test("P6.1 红弧仅连接两张存在的卡，支持审批并存、滚动钳制及隐藏同侧离屏弧", () => {
  const tasks = [{ id: "a", status: "running" }, { id: "b", status: "pending_review" }];
  const plans = ids => buildLinkDescriptors({ tasks, visibleCardIds: new Set(ids),
    collisions: [{ taskId: "a", peerTaskId: "b" }], reviewTargetTaskId: "b" });
  assert.deepEqual(plans(["a", "b"]).map(l => l.kind),
    ["left_to_center", "left_to_center", "center_to_right", "collision"]);
  assert.equal(plans(["b"]).some(l => l.kind === "collision"), false);
  const viewport = { top: 80, bottom: 400, height: 320, right: 640 };
  const anchor = top => ({ top, left: 595, height: 10, width: 10 });
  const arc = collisionArc(anchor(0), anchor(260), viewport);
  assert.equal(arc.y1, 89);
  assert.equal(arc.y2, 265);
  assert.ok(arc.clampedStart && !arc.clampedEnd);
  assert.ok(arc.controlX > arc.x1 && arc.x1 + 0.75 * (arc.controlX - arc.x1) < viewport.right);
  assert.equal(collisionArc(anchor(410), anchor(600), viewport), null);
});
