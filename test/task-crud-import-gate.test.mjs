/**
 * test/task-crud-import-gate.test.mjs — P4.4 任务 REST 增删改与导入门禁专项验收
 *
 * 覆盖：
 * - PATCH /api/tasks/:id 编辑元数据/契约/父子/依赖，校验工程归属、DAG 环、父子环；
 * - 状态只能走状态机/审批路由，任务编辑不能绕过完成门禁；
 * - DELETE /api/tasks/:id 默认保护子任务/被依赖/执行中任务，显式 cascade/force 才放行；
 * - HTML 预览/导入会降级新 done 任务为 pending_review，已有 done 任务保持完成；
 * - 门禁后的任务仍能通过审批路由正常完成。
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApp } from "../server/app.mjs";

async function apiFetch(baseUrl, token, method, pathname, body = null) {
  const headers = {};
  if (token) headers["x-ps-token"] = token;
  if (body !== null) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  return { status: resp.status, data: await resp.json() };
}

function makeRepo(tmpRoot) {
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  return repoDir;
}

function htmlTree(tasks) {
  return `<!DOCTYPE html><html><body><script id="projectshow-tree" type="application/json">${JSON.stringify({ tasks })}</script></body></html>`;
}

test("P4.4 REST 编辑：元数据/契约/依赖可改，状态与非法图结构被拒绝", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p44-edit-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "EditRepo",
      rootPath: repoDir,
    });
    assert.equal(proj.status, 201);
    const projectId = proj.data.project.id;
    const create = (body) =>
      apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, body);

    for (const body of [
      { id: "p", title: "父阶段", status: "ready" },
      { id: "c1", title: "子任务一", parentId: "p", status: "ready" },
      { id: "c2", title: "子任务二", parentId: "p", status: "ready" },
      { id: "cyc1", title: "依赖甲", status: "ready" },
      { id: "cyc2", title: "依赖乙", status: "ready" },
    ]) {
      const res = await create(body);
      assert.equal(res.status, 201);
    }

    // 1. 合法编辑：标题、目标、契约、父子与依赖均可更新
    const edited = await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/c1", {
      id: "c1",
      projectId,
      title: "子任务一（已编辑）",
      parentId: "p",
      dependsOn: [],
      goal: "新的验收目标",
      contract: {
        nonGoals: ["不引入新依赖"],
        allowedPaths: ["src/**"],
        forbiddenPaths: ["dist/**"],
        contextFiles: ["src/core.mjs"],
        verifyCommands: ["npm test"],
      },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.ok, true);
    assert.equal(edited.data.changed, true);
    assert.equal(edited.data.task.title, "子任务一（已编辑）");
    assert.equal(edited.data.task.parentId, "p");
    assert.equal(edited.data.task.contract.goal, "新的验收目标");
    assert.deepEqual(edited.data.task.contract.allowedPaths, ["src/**"]);
    assert.deepEqual(edited.data.task.contract.forbiddenPaths, ["dist/**"]);
    assert.deepEqual(edited.data.task.contract.verifyCommands, ["npm test"]);

    // 2. 不存在 / 空标题 / 自引用父节点
    assert.equal((await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/not_exist", { title: "x" })).status, 404);
    assert.equal((await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/c1", { title: "   " })).status, 400);
    assert.equal((await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/c1", { parentId: "c1" })).status, 400);

    // 3. 状态必须走状态机/审批路由，编辑接口禁止直接置 done
    const statusJump = await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/c1", { status: "done" });
    assert.equal(statusJump.status, 400);
    assert.match(statusJump.data.error, /状态.*transition|状态路由/);
    const afterJump = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    assert.equal(afterJump.data.tasks.find((t) => t.id === "c1").status, "ready");

    // 4. 依赖环被拒绝，合法依赖保留
    const dep1 = await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/cyc1", { dependsOn: ["cyc2"] });
    assert.equal(dep1.status, 200);
    const depCycle = await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/cyc2", { dependsOn: ["cyc1"] });
    assert.equal(depCycle.status, 400);
    assert.match(depCycle.data.error, /循环依赖/);

    // 5. 父子环被拒绝
    await create({ id: "gc", title: "孙任务", parentId: "c1", status: "ready" });
    const parentCycle = await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/c1", { parentId: "gc" });
    assert.equal(parentCycle.status, 400);
    assert.match(parentCycle.data.error, /父子关系循环/);

    // 6. 不能引用其它工程的任务作为父/依赖
    const otherProj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "OtherRepo",
      rootPath: makeRepo(path.join(tmpRoot, "other")),
    });
    const otherTask = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${otherProj.data.project.id}/tasks`, {
      id: "other_task",
      title: "另一个工程的任务",
      status: "ready",
    });
    assert.equal(otherTask.status, 201);
    const crossDep = await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/c1", { dependsOn: ["other_task"] });
    assert.equal(crossDep.status, 400);
    const crossParent = await apiFetch(baseUrl, info.token, "PATCH", "/api/tasks/c1", { parentId: "other_task" });
    assert.equal(crossParent.status, 400);

    // 7. 编辑结果已持久化
    const listed = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    const persisted = listed.data.tasks.find((t) => t.id === "c1");
    assert.equal(persisted.title, "子任务一（已编辑）");
    assert.deepEqual(persisted.dependsOn, []);
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("P4.4 REST 删除：子任务/被依赖/执行中默认拒绝，cascade+force 可安全清理", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p44-delete-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "DeleteRepo",
      rootPath: repoDir,
    });
    const projectId = proj.data.project.id;
    const create = (body) =>
      apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, body);
    for (const body of [
      { id: "del_root", title: "删除根", status: "ready" },
      { id: "del_c1", title: "子一", parentId: "del_root", status: "ready" },
      { id: "del_c2", title: "子二", parentId: "del_root", status: "ready" },
      { id: "del_dep", title: "依赖子一的任务", status: "blocked", dependsOn: ["del_c1"] },
      { id: "del_active", title: "执行中任务", status: "running" },
    ]) {
      assert.equal((await create(body)).status, 201);
    }

    // 1. 有子节点且未 cascade：拒绝
    const childBlocked = await apiFetch(baseUrl, info.token, "DELETE", "/api/tasks/del_root");
    assert.equal(childBlocked.status, 409);
    assert.match(childBlocked.data.error, /子任务.*cascade=true/);

    // 2. 未被依赖的叶子可以单独删除（cascade/force 默认不需要）
    //    但 del_c1 被 del_dep 依赖，先验证被依赖拒绝
    const depBlocked = await apiFetch(baseUrl, info.token, "DELETE", "/api/tasks/del_c1");
    assert.equal(depBlocked.status, 409);
    assert.match(depBlocked.data.error, /force=true/);

    // 3. 执行中的任务默认拒绝
    const activeBlocked = await apiFetch(baseUrl, info.token, "DELETE", "/api/tasks/del_active");
    assert.equal(activeBlocked.status, 409);
    assert.match(activeBlocked.data.error, /正在执行/);

    // 4. force=true 删除被依赖任务：移除其它任务的对它的依赖，并解锁满足依赖的任务
    const forced = await apiFetch(baseUrl, info.token, "DELETE", "/api/tasks/del_c1?force=true");
    assert.equal(forced.status, 200);
    assert.deepEqual(forced.data.deletedIds, ["del_c1"]);
    assert.equal(forced.data.strippedDependencies.length, 1);
    assert.equal(forced.data.strippedDependencies[0].taskId, "del_dep");
    assert.deepEqual(forced.data.unlocked, ["del_dep"]);
    const depAfter = forced.data.tasks.find((t) => t.id === "del_dep");
    assert.deepEqual(depAfter.dependsOn, []);
    assert.equal(depAfter.status, "ready");

    // 5. cascade=true 删除根节点及其全部子节点；被清理任务的依赖也被移除
    const cascaded = await apiFetch(baseUrl, info.token, "DELETE", "/api/tasks/del_root?cascade=true&force=true");
    assert.equal(cascaded.status, 200);
    assert.deepEqual(new Set(cascaded.data.deletedIds), new Set(["del_root", "del_c2"]));
    const remainingIds = cascaded.data.tasks.map((t) => t.id);
    assert.ok(remainingIds.includes("del_dep"));
    assert.ok(remainingIds.includes("del_active"));
    assert.ok(!remainingIds.includes("del_root"));
    assert.ok(!remainingIds.includes("del_c2"));

    // 6. 未授权写请求被拒绝
    const unauth = await apiFetch(baseUrl, "", "PATCH", "/api/tasks/del_dep", { title: "未授权" });
    assert.equal(unauth.status, 401);
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("P4.4 导入门禁：新 done 任务降级为 pending_review，已有 done 保留，审批后仍可完成", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p44-gate-"));
  const repoDir = makeRepo(tmpRoot);
  const dataDir = path.join(tmpRoot, "data");
  const repoRoot = path.resolve(repoDir);
  fs.writeFileSync(
    path.join(repoDir, "tree.html"),
    htmlTree([
      { id: "gate_a", parentId: null, title: "声称已完成 A", status: "done" },
      { id: "gate_b", parentId: null, title: "待办 B", status: "ready" },
    ]),
    "utf8"
  );

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;
  try {
    const proj = await apiFetch(baseUrl, info.token, "POST", "/api/projects", {
      name: "GateRepo",
      rootPath: repoRoot,
    });
    const projectId = proj.data.project.id;

    // 1. 预览阶段即按同一门禁展示：不会让用户误以为可以直接完成
    const preview = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/preview-html`, {
      htmlPath: "tree.html",
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.gate.downgradedCount, 1);
    assert.equal(preview.data.gate.downgraded[0].id, "gate_a");
    assert.equal(preview.data.tasks.find((t) => t.id === "gate_a").status, "pending_review");
    assert.equal(preview.data.tasks.find((t) => t.id === "gate_b").status, "ready");

    // 预览不得写入任务树
    const before = await apiFetch(baseUrl, info.token, "GET", `/api/projects/${projectId}/tasks`);
    assert.equal(before.data.tasks.length, 0);

    // 2. 导入：done -> pending_review，并返回门禁降级明细
    const imported = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "tree.html",
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.data.gate.enforced, true);
    assert.equal(imported.data.gate.downgradedCount, 1);
    assert.equal(imported.data.gate.downgraded[0].id, "gate_a");
    assert.equal(imported.data.tasks.find((t) => t.id === "gate_a").status, "pending_review");
    assert.equal(imported.data.tasks.find((t) => t.id === "gate_b").status, "ready");

    // 3. 再次导入同一个 done 文件：仍不能把未审批任务变成 done
    const reimported = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "tree.html",
    });
    assert.equal(reimported.status, 200);
    assert.equal(reimported.data.gate.downgradedCount, 1);
    assert.equal(reimported.data.tasks.find((t) => t.id === "gate_a").status, "pending_review");

    // 4. 通过正式审批门禁后，任务才可进入 done
    const approved = await apiFetch(baseUrl, info.token, "POST", "/api/tasks/gate_a/approve", {
      summary: "人工验收通过",
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.data.task.status, "done");

    // 5. 后续导入同时包含「已审批完成」和「新增声称完成」：前者保留 done，后者继续被拦
    fs.writeFileSync(
      path.join(repoDir, "tree2.html"),
      htmlTree([
        { id: "gate_a", parentId: null, title: "声称已完成 A", status: "done" },
        { id: "gate_c", parentId: null, title: "新增声称已完成 C", status: "done" },
      ]),
      "utf8"
    );
    const next = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "tree2.html",
    });
    assert.equal(next.status, 200);
    assert.equal(next.data.gate.downgradedCount, 1);
    assert.equal(next.data.gate.downgraded[0].id, "gate_c");
    assert.equal(next.data.tasks.find((t) => t.id === "gate_a").status, "done");
    assert.equal(next.data.tasks.find((t) => t.id === "gate_c").status, "pending_review");

    // 6. 由普通 REST 创建的历史 done 任务不因门禁被无端回退（门禁只拦新的未验收完成）
    const legacy = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tasks`, {
      id: "legacy_done",
      title: "历史已完成任务",
      status: "done",
    });
    assert.equal(legacy.status, 201);
    fs.writeFileSync(
      path.join(repoDir, "tree3.html"),
      htmlTree([{ id: "legacy_done", parentId: null, title: "历史已完成任务", status: "done" }]),
      "utf8"
    );
    const legacyImport = await apiFetch(baseUrl, info.token, "POST", `/api/projects/${projectId}/tree/import-html`, {
      htmlPath: "tree3.html",
    });
    assert.equal(legacyImport.status, 200);
    assert.equal(legacyImport.data.gate.downgradedCount, 0);
    assert.equal(legacyImport.data.tasks.find((t) => t.id === "legacy_done").status, "done");
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 每项使用独立数据目录，始终经 HTTP 检查状态以及拒绝后的原始数据。
async function isolatedProjects(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p44-"));
  const app = createApp({ port: 0, dataDir: path.join(root, "data"), dryRunLaunch: true });
  t.after(async () => {
    await app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const info = await app.start();
  const api = (method, route, body) =>
    apiFetch(`http://127.0.0.1:${info.port}`, info.token, method, route, body);
  async function project(name) {
    const rootPath = makeRepo(path.join(root, name));
    const res = await api("POST", "/api/projects", { name, rootPath });
    assert.equal(res.status, 201);
    const id = res.data.project.id;
    const base = `/api/projects/${id}`;
    return {
      id,
      add: task => api("POST", base + "/tasks", task),
      list: async () => {
        const result = await api("GET", base + "/tasks");
        assert.equal(result.status, 200);
        return result.data.tasks;
      },
      write(name, tasks) {
        fs.writeFileSync(path.join(rootPath, name), htmlTree(tasks));
      },
      preview: (htmlPath, mode = "replace") => api("POST", base + "/tree/preview-html", { htmlPath, mode }),
      load: (htmlPath, mode = "replace") => api("POST", base + "/tree/import-html", { htmlPath, mode }),
      refresh: () => api("POST", base + "/tree/refresh", { force: true }),
    };
  }
  return { api, a: await project("A"), b: await project("B"), orchestrator: app.orchestrator };
}

test("P4.4 REST 和 HTML 拒绝跨工程 ID 冲突，不覆盖任一工程", async t => {
  const { a, b } = await isolatedProjects(t);
  assert.equal((await a.add({ id: "a", title: "原任务" })).status, 201);
  assert.equal((await b.add({ id: "b", title: "保留" })).status, 201);
  const before = [await a.list(), await b.list()];
  const other = { id: "a", title: "另一工程任务" };
  assert.equal((await b.add(other)).status, 409);
  assert.equal((await b.add({ ...other, id: "c", projectId: a.id })).status, 400);
  b.write("cross.html", [{ id: "first", title: "也不应写入" }, other]);
  for (const mode of ["replace", "merge"]) {
    assert.equal((await b.preview("cross.html", mode)).status, 409);
    assert.equal((await b.load("cross.html", mode)).status, 409);
  }
  assert.deepEqual([await a.list(), await b.list()], before);
});

test("P4.4 已审批任务与同名新 ID 独立，预览与落库的待审明细一致", async t => {
  const { a, api } = await isolatedProjects(t);
  const old = { id: "old", title: "核对报表", status: "pending_review" };
  await a.add(old);
  assert.equal((await api("POST", "/api/tasks/old/approve", {})).status, 200);
  const original = await a.list();
  a.write("same.html", [
    { ...old, status: "done" },
    { ...old, id: "new", status: "done", goal: "下月报表" },
    { id: "child", title: "统计", parentId: "new", dependsOn: ["new"] },
  ]);
  const preview = await a.preview("same.html");
  assert.deepEqual(await a.list(), original);
  const imported = await a.load("same.html");
  for (const result of [preview, imported, await a.refresh()]) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.data.tasks.map(x => [x.id, x.status]),
      [["old", "done"], ["new", "pending_review"], ["child", "draft"]]);
    assert.deepEqual(result.data.gate.downgraded.map(x => x.id), ["new"]);
  }
  assert.equal(imported.data.tasks[1].evidence, null);
  assert.equal(imported.data.tasks[2].parentId, "new");
  assert.deepEqual(imported.data.tasks[2].dependsOn, ["new"]);
});

test("P4.4 拒绝父子环、依赖环、重复 ID、缺失引用，原树和已绑定文件保持可用", async t => {
  const { a } = await isolatedProjects(t);
  a.write("good.html", [{ id: "base", title: "前置" },
    { id: "next", title: "后续", dependsOn: ["base"], status: "blocked" }]);
  assert.equal((await a.load("good.html")).status, 200);
  const original = await a.list();
  const x = { id: "x", title: "甲" }, y = { id: "y", title: "乙" };
  for (const nodes of [
    [{ ...x, parentId: "y" }, { ...y, parentId: "x" }],
    [{ ...x, dependsOn: ["y"] }, { ...y, dependsOn: ["x"] }],
    [{ ...x, dependsOn: ["x"] }], [{ ...x, parentId: "x" }],
    [{ ...x, dependsOn: ["missing"] }], [{ ...x, parentId: "missing" }],
    [x, { ...y, id: "x" }], [x, { ...y, title: "" }],
  ]) {
    a.write("bad.html", nodes);
    for (const mode of ["merge", "replace"]) {
      assert.equal((await a.preview("bad.html", mode)).status, 400);
      assert.equal((await a.load("bad.html", mode)).status, 400);
      assert.deepEqual(await a.list(), original);
    }
  }
  const refresh = await a.refresh();
  assert.equal(refresh.status, 200);
  assert.equal(refresh.data.htmlRelPath, "good.html");
  assert.deepEqual(refresh.data.tasks[1].dependsOn, ["base"]);
  assert.equal(refresh.data.tasks[1].status, "blocked");
});

test("P4.4 合并可引用已有任务，预览解锁不污染原树，写文件失败不提交", async t => {
  const { a, orchestrator } = await isolatedProjects(t);
  await a.add({ id: "root", title: "阶段", status: "blocked" });
  const before = await a.list();
  const extra = { id: "extra", title: "补充", parentId: "root", dependsOn: ["root"] };
  a.write("add.html", [extra]);
  const preview = await a.preview("add.html", "merge");
  assert.equal(preview.status, 200);
  assert.equal(preview.data.tasks[0].status, "ready");
  assert.deepEqual(await a.list(), before);
  assert.throws(() => orchestrator.applyProjectTree(a.id, {
    mode: "merge", tasks: [extra], htmlFilename: "missing-dir/tree.html",
  }), /ENOENT|不存在/);
  assert.deepEqual(await a.list(), before);
  const imported = await a.load("add.html", "merge");
  assert.equal(imported.status, 200);
  assert.equal(imported.data.tasks[1].parentId, "root");
  assert.deepEqual(imported.data.tasks[1].dependsOn, ["root"]);
  assert.deepEqual(imported.data.progress, preview.data.progress);
});

test("P4.4 替换导入与强制级联删除均保护运行中子任务", async t => {
  const { a, api } = await isolatedProjects(t);
  const parent = { id: "root", title: "阶段" };
  const child = { id: "child", parentId: parent.id, title: "执行中", status: "running" };
  await a.add(parent);
  await a.add(child);
  const before = await a.list();
  assert.equal((await api("DELETE", "/api/tasks/root?force=true&cascade=true")).status, 409);
  for (const tree of [[parent], [parent, { ...child, status: "draft" }]]) {
    a.write("replace.html", tree);
    assert.equal((await a.preview("replace.html")).status, 409);
    assert.equal((await a.load("replace.html")).status, 409);
    assert.deepEqual(await a.list(), before);
  }
});

test("P4.4 无 ID 的任务在同一工程重复导入稳定，跨工程互不覆盖", async t => {
  const { a, b } = await isolatedProjects(t);
  const tree = [{ title: "第一步" }, { title: "第二步", parentId: "tsk_ai_1", dependsOn: ["tsk_ai_1"] }];
  const ids = [];
  for (const project of [a, b]) {
    project.write("auto.html", tree);
    const preview = await project.preview("auto.html");
    const result = await project.load("auto.html");
    assert.equal(result.status, 200);
    const [first, second] = result.data.tasks;
    assert.equal(preview.data.tasks[0].id, first.id);
    assert.equal(second.parentId, first.id);
    assert.deepEqual(second.dependsOn, [first.id]);
    assert.equal((await project.refresh()).data.tasks[0].id, first.id);
    ids.push(first.id);
  }
  assert.notEqual(ids[0], ids[1]);
  assert.equal((await a.list()).length, 2);
});

test("P4.4 新建任务拒绝非法状态和契约，失败的编辑与删除不影响重启后的快照", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-p44-restart-"));
  const options = { port: 0, dataDir: path.join(root, "data"), dryRunLaunch: true };
  let app = createApp(options);
  t.after(async () => {
    await app.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let info = await app.start();
  const api = (method, route, body) => apiFetch("http://127.0.0.1:" + info.port, info.token, method, route, body);
  const project = await api("POST", "/api/projects", { rootPath: makeRepo(root) });
  const tasksPath = "/api/projects/" + project.data.project.id + "/tasks";
  for (const body of [
    { id: "__root__" }, { status: "unknown" }, { title: "  " },
    { contract: { allowedPaths: "src" } }, { dependsOn: "other" },
  ]) assert.equal((await api("POST", tasksPath, body)).status, 400);
  for (const id of ["keep", "child", "remove"]) {
    const body = { id, title: id, parentId: id === "child" ? "keep" : null };
    assert.equal((await api("POST", tasksPath, body)).status, 201);
  }
  assert.equal((await api("PATCH", "/api/tasks/keep", { title: "修改后" })).data.changed, true);
  assert.equal((await api("PATCH", "/api/tasks/keep", { title: "修改后" })).data.changed, false);
  assert.equal((await api("PATCH", "/api/tasks/keep", { title: "拒绝", parentId: "child" })).status, 400);
  assert.equal((await api("DELETE", "/api/tasks/keep")).status, 409);
  assert.equal((await api("DELETE", "/api/tasks/remove")).status, 200);
  await app.stop();
  app = createApp(options);
  info = await app.start();
  const list = await api("GET", tasksPath);
  assert.deepEqual(list.data.tasks.map(t => [t.id, t.title]), [["keep", "修改后"], ["child", "child"]]);
});

test("替换工程树时列表与预览顺序一致，保留原任务引用且不影响其他工程", async t => {
  const { a, b, orchestrator } = await isolatedProjects(t);
  const group = { id: "phase", title: "阶段" };
  const one = { id: "one", parentId: group.id, title: "第一项" };
  const two = { id: "two", parentId: group.id, title: "第二项" };
  for (const task of [group, two, one]) assert.equal((await a.add(task)).status, 201);
  await b.add({ id: "other", title: "另一工程" });
  const other = await b.list();
  const original = orchestrator.listProjectTasks(a.id).tasks[1];
  const order = [{ id: "new", title: "新增阶段" }, group, one, two];
  const ids = tasks => tasks.map(task => task.id);
  a.write("order.html", order);
  assert.deepEqual(ids((await a.preview("order.html")).data.tasks), ids(order));
  assert.deepEqual(ids(await a.list()), ["phase", "two", "one"]);
  assert.equal((await a.load("order.html")).status, 200);
  assert.deepEqual(ids(await a.list()), ids(order));
  assert.equal((await a.refresh()).status, 200);
  assert.deepEqual(ids(await a.list()), ids(order));
  assert.equal(orchestrator.listProjectTasks(a.id).tasks[3], original);
  assert.deepEqual(await b.list(), other);
});
