import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";

async function request(base, token, method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

test("T29 未脱敏编辑读取、乐观锁原子写盘、.projectshow/revisions 快照与回滚", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t29-data-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t29-proj-"));
  const outsideFile = path.join(os.tmpdir(), `ps-t29-outside-${Date.now()}.txt`);
  fs.writeFileSync(outsideFile, "outside secret");

  // 构造动态测试凭据字符串，验证预览脱敏而编辑读取保留原文（避免源码静态扫描误报）
  const dummySecret = ["sk", "proj", "1234567890abcdef1234567890"].join("-");
  const initialContent = `# 草稿配置\nTOKEN=${dummySecret}\n正文第一段\n`;
  fs.mkdirSync(path.join(projDir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "docs", "draft.md"), initialContent, "utf8");
  fs.writeFileSync(path.join(projDir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  fs.symlinkSync(outsideFile, path.join(projDir, "escape-link.txt"));

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    const reg = await request(base, info.token, "POST", "/api/projects", {
      name: "T29Proj",
      rootPath: projDir,
    });
    assert.equal(reg.status, 201);
    const pid = reg.data.project.id;

    // 1. 普通预览仍脱敏，编辑读取返回完整未脱敏原文 + mtimeMs + sha256
    const preview = await request(base, info.token, "GET", `/api/projects/${pid}/file?path=docs/draft.md`);
    assert.equal(preview.status, 200);
    assert.ok(!preview.data.file.content.includes(dummySecret), "预览接口应保持密钥脱敏");

    const editRead = await request(base, info.token, "GET", `/api/projects/${pid}/file/edit?path=docs/draft.md`);
    assert.equal(editRead.status, 200);
    assert.equal(editRead.data.file.content, initialContent);
    assert.equal(editRead.data.file.unscrubbed, true);
    assert.equal(editRead.data.file.editable, true);
    assert.equal(typeof editRead.data.file.mtimeMs, "number");
    assert.match(editRead.data.file.sha256, /^[0-9a-f]{64}$/);

    // 兼容 ?mode=edit 查询形式
    const editViaQuery = await request(base, info.token, "GET", `/api/projects/${pid}/file?path=docs/draft.md&mode=edit`);
    assert.equal(editViaQuery.status, 200);
    assert.equal(editViaQuery.data.file.sha256, editRead.data.file.sha256);

    // 2. 越界路径、符号链接逃逸、受保护目录与二进制文件均被拒绝
    assert.equal((await request(base, info.token, "GET", `/api/projects/${pid}/file/edit?path=../etc/passwd`)).status, 403);
    assert.equal((await request(base, info.token, "GET", `/api/projects/${pid}/file/edit?path=escape-link.txt`)).status, 403);
    assert.equal((await request(base, info.token, "GET", `/api/projects/${pid}/file/edit?path=bin.dat`)).status, 415);
    assert.equal(
      (await request(base, info.token, "PUT", `/api/projects/${pid}/file`, {
        path: ".projectshow/revisions/evil.txt",
        content: "x",
        expectedSha256: "0".repeat(64),
      })).status,
      403
    );

    // 3. 缺少乐观锁参数返回 428
    const missingLock = await request(base, info.token, "PUT", `/api/projects/${pid}/file`, {
      path: "docs/draft.md",
      content: "no lock",
    });
    assert.equal(missingLock.status, 428);

    // 4. 携带正确 mtimeMs + sha256 原子写盘，自动生成 .projectshow/revisions 快照
    const v2Content = `# 草稿配置 v2\nTOKEN=${dummySecret}\n正文已修订\n`;
    const saved = await request(base, info.token, "PUT", `/api/projects/${pid}/file`, {
      path: "docs/draft.md",
      content: v2Content,
      expectedMtimeMs: editRead.data.file.mtimeMs,
      expectedSha256: editRead.data.file.sha256,
      note: "第一次修改",
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.changed, true);
    assert.ok(saved.data.snapshot?.id);
    assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.md"), "utf8"), v2Content);

    // 5. 使用过期 sha256 / mtimeMs 写入返回 409 FILE_CONFLICT 且不破坏磁盘文件
    const conflict = await request(base, info.token, "PUT", `/api/projects/${pid}/file`, {
      path: "docs/draft.md",
      content: "stale overwrite attempt",
      expectedMtimeMs: editRead.data.file.mtimeMs,
      expectedSha256: editRead.data.file.sha256,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, "FILE_CONFLICT");
    assert.equal(conflict.data.actualSha256, saved.data.file.sha256);
    assert.equal(conflict.data.currentContent, v2Content);
    assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.md"), "utf8"), v2Content);

    // 6. 读取 .projectshow/revisions 列表与快照内容，并恢复到初始版本
    const revList = await request(base, info.token, "GET", `/api/projects/${pid}/file/revisions?path=docs/draft.md`);
    assert.equal(revList.status, 200);
    assert.equal(revList.data.revisions.length, 1);
    const revId = revList.data.revisions[0].id;

    const revDetail = await request(base, info.token, "GET", `/api/projects/${pid}/file/revisions/${revId}?path=docs/draft.md`);
    assert.equal(revDetail.status, 200);
    assert.equal(revDetail.data.revision.content, initialContent);

    const restored = await request(base, info.token, "POST", `/api/projects/${pid}/file/revisions/${revId}/restore`, {
      path: "docs/draft.md",
      expectedMtimeMs: saved.data.file.mtimeMs,
      expectedSha256: saved.data.file.sha256,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.data.restoredFrom, revId);
    assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.md"), "utf8"), initialContent);

    // 恢复前又生成了一条 before_restore 快照
    const revListAfter = await request(base, info.token, "GET", `/api/projects/${pid}/file/revisions?path=docs/draft.md`);
    assert.equal(revListAfter.data.revisions.length, 2);
    assert.equal(revListAfter.data.revisions[0].reason, "before_restore");

    // 7. 文件树默认忽略 .projectshow 目录
    const tree = await request(base, info.token, "GET", `/api/projects/${pid}/files`);
    assert.equal(tree.status, 200);
    assert.ok(!tree.data.nodes.some((n) => n.name === ".projectshow"));
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test("T29 另存为新版本与批注 sidecar CRUD", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t29-ann-data-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t29-ann-proj-"));
  fs.mkdirSync(path.join(projDir, "chapters"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "chapters", "ch1.md"), "第一章 原稿\n", "utf8");

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    const reg = await request(base, info.token, "POST", "/api/projects", {
      name: "StoryBook",
      rootPath: projDir,
    });
    const pid = reg.data.project.id;

    // 另存为新版本：自动生成 ch1.v2.md，再次另存自动生成 ch1.v3.md
    const saveV2 = await request(base, info.token, "POST", `/api/projects/${pid}/file/save-as`, {
      path: "chapters/ch1.md",
      content: "第一章 第二稿\n",
      note: "节奏精简版",
    });
    assert.equal(saveV2.status, 201);
    assert.equal(saveV2.data.file.relPath, "chapters/ch1.v2.md");
    assert.equal(fs.readFileSync(path.join(projDir, "chapters", "ch1.v2.md"), "utf8"), "第一章 第二稿\n");

    const saveV3 = await request(base, info.token, "POST", `/api/projects/${pid}/file/save-as`, {
      path: "chapters/ch1.md",
    });
    assert.equal(saveV3.status, 201);
    assert.equal(saveV3.data.file.relPath, "chapters/ch1.v3.md");
    assert.equal(fs.readFileSync(path.join(projDir, "chapters", "ch1.v3.md"), "utf8"), "第一章 原稿\n");

    // 显式 targetPath 已存在时返回 409 FILE_EXISTS，不静默覆盖
    const dupTarget = await request(base, info.token, "POST", `/api/projects/${pid}/file/save-as`, {
      path: "chapters/ch1.md",
      targetPath: "chapters/ch1.v2.md",
      content: "should not overwrite",
    });
    assert.equal(dupTarget.status, 409);
    assert.equal(dupTarget.data.code, "FILE_EXISTS");

    // 批注 sidecar CRUD：创建 → 查询 → 更新解决 → 筛选 → 删除
    const badAnn = await request(base, info.token, "POST", `/api/projects/${pid}/annotations`, {
      path: "chapters/ch1.md",
      body: "   ",
    });
    assert.equal(badAnn.status, 400);

    const created1 = await request(base, info.token, "POST", `/api/projects/${pid}/annotations`, {
      path: "chapters/ch1.md",
      quote: "第一章 原稿",
      anchor: { lineStart: 1, lineEnd: 1, section: "开篇" },
      body: "建议补充环境描写",
      kind: "todo",
      tags: ["节奏", "细节"],
    });
    assert.equal(created1.status, 201);
    const annId = created1.data.annotation.id;
    assert.equal(created1.data.annotation.status, "open");
    assert.ok(created1.data.sidecarPath.startsWith(".projectshow/annotations/"));

    const created2 = await request(base, info.token, "POST", `/api/projects/${pid}/annotations`, {
      path: "chapters/ch1.v2.md",
      body: "第二稿结尾更好",
      kind: "comment",
    });
    assert.equal(created2.status, 201);

    // 按文件查询与跨工程全量查询
    const byFile = await request(base, info.token, "GET", `/api/projects/${pid}/annotations?path=chapters/ch1.md`);
    assert.equal(byFile.status, 200);
    assert.equal(byFile.data.items.length, 1);
    assert.equal(byFile.data.openCount, 1);

    const allAnns = await request(base, info.token, "GET", `/api/projects/${pid}/annotations`);
    assert.equal(allAnns.data.total, 2);

    // 更新状态为 resolved
    const updated = await request(base, info.token, "PATCH", `/api/projects/${pid}/annotations/${annId}`, {
      body: "已补充环境描写",
      status: "resolved",
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.annotation.status, "resolved");
    assert.ok(updated.data.annotation.resolvedAt);

    const openOnly = await request(base, info.token, "GET", `/api/projects/${pid}/annotations?status=open`);
    assert.equal(openOnly.data.items.length, 1);
    assert.equal(openOnly.data.items[0].relPath, "chapters/ch1.v2.md");

    // 删除批注
    const deleted = await request(base, info.token, "DELETE", `/api/projects/${pid}/annotations/${annId}`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.deletedId, annId);

    const afterDel = await request(base, info.token, "GET", `/api/projects/${pid}/annotations?path=chapters/ch1.md`);
    assert.equal(afterDel.data.items.length, 0);
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("T29 无 .git 创作模式轻量运行沙箱：派工隔离、Scope Guard、冲突保护与安全回写", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t29-sandbox-data-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t29-sandbox-proj-"));
  // 确认该目录不含 .git
  assert.equal(fs.existsSync(path.join(projDir, ".git")), false);
  fs.mkdirSync(path.join(projDir, "story"), { recursive: true });
  fs.writeFileSync(path.join(projDir, "story", "ch1.md"), "第一行\n旧结尾\n", "utf8");
  fs.writeFileSync(path.join(projDir, "story", "obsolete.md"), "待删除草稿\n", "utf8");
  fs.writeFileSync(path.join(projDir, "notes.md"), "作者私密大纲\n", "utf8");

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    const reg = await request(base, info.token, "POST", "/api/projects", {
      name: "NonGitNovel",
      rootPath: projDir,
    });
    assert.equal(reg.status, 201);
    const pid = reg.data.project.id;

    // 1. 创建任务并派工，自动降级为无 .git 创作沙箱
    const taskRes = await request(base, info.token, "POST", `/api/projects/${pid}/tasks`, {
      id: "creative_ch1",
      title: "润色第一章并新增第二章",
      contract: {
        goal: "润色第一章并新增第二章",
        allowedPaths: ["story/**"],
        forbiddenPaths: ["notes.md"],
      },
    });
    assert.equal(taskRes.status, 201);
    const tid = taskRes.data.task.id;
    const readyRes = await request(base, info.token, "POST", `/api/tasks/${tid}/transition`, {
      nextStatus: "ready",
    });
    assert.equal(readyRes.status, 200);

    const dispatched = await request(base, info.token, "POST", `/api/tasks/${tid}/dispatch`, {
      clientId: "writer",
    });
    assert.equal(dispatched.status, 200);
    const run = dispatched.data.run;
    assert.equal(run.sandboxMode, "creative_sandbox");
    assert.ok(fs.existsSync(run.worktreePath));
    assert.ok(run.checkpoints.length >= 1);

    // 2. 在沙箱中修改允许文件、新增文件、删除文件，并故意触碰越界文件
    fs.writeFileSync(path.join(run.worktreePath, "story", "ch1.md"), "第一行\n全新高潮结尾\n", "utf8");
    fs.writeFileSync(path.join(run.worktreePath, "story", "ch2.md"), "第二章开篇\n", "utf8");
    fs.unlinkSync(path.join(run.worktreePath, "story", "obsolete.md"));
    fs.writeFileSync(path.join(run.worktreePath, "notes.md"), "越界篡改\n", "utf8");

    // 确认主目录完全未受沙箱修改影响
    assert.equal(fs.readFileSync(path.join(projDir, "story", "ch1.md"), "utf8"), "第一行\n旧结尾\n");

    // 3. Scope Guard 拦截越界文件
    const scopeBlocked = await request(base, info.token, "POST", `/api/tasks/${tid}/verify`, {});
    assert.equal(scopeBlocked.status, 200);
    assert.equal(scopeBlocked.data.scope.scopeBlocked, true);
    assert.ok(scopeBlocked.data.scope.outOfScopeFiles.includes("notes.md"));
    assert.ok(scopeBlocked.data.scope.forbiddenHits.includes("notes.md"));

    // 4. 清理越界改动后再次校验通过，检查点与单文件 Diff 正常工作
    fs.writeFileSync(path.join(run.worktreePath, "notes.md"), "作者私密大纲\n", "utf8");
    const scopeOk = await request(base, info.token, "POST", `/api/tasks/${tid}/verify`, {});
    assert.equal(scopeOk.status, 200);
    assert.equal(scopeOk.data.scope.scopeBlocked, false);
    assert.deepEqual(scopeOk.data.scope.changedFiles, ["story/ch1.md", "story/ch2.md", "story/obsolete.md"]);

    const cp = await request(base, info.token, "POST", `/api/tasks/${tid}/checkpoint`, {});
    assert.equal(cp.status, 201);
    assert.ok(cp.data.checkpoint.ref.startsWith("creative-cp/"));

    const diffRes = await request(base, info.token, "GET", `/api/tasks/${tid}/diff?path=story/ch1.md`);
    assert.equal(diffRes.status, 200);
    const diffText = typeof diffRes.data.diff === "string" ? diffRes.data.diff : diffRes.data.diff?.diff || "";
    assert.ok(diffText.includes("-旧结尾"));
    assert.ok(diffText.includes("+全新高潮结尾"));

    // 5. 送审后：若主目录在运行期间被外部改动，合入触发 409 CONTENT_CONFLICT 保护不覆盖
    await request(base, info.token, "POST", `/api/tasks/${tid}/transition`, { nextStatus: "pending_review" });
    fs.writeFileSync(path.join(projDir, "story", "ch1.md"), "第一行\n用户手动改动的新结尾\n", "utf8");
    const conflictMerge = await request(base, info.token, "POST", `/api/tasks/${tid}/merge`, {
      confirmedBy: "user",
    });
    assert.equal(conflictMerge.status, 409);
    assert.equal(conflictMerge.data.code, "CONTENT_CONFLICT");
    assert.deepEqual(conflictMerge.data.conflictFiles, ["story/ch1.md"]);
    assert.equal(fs.readFileSync(path.join(projDir, "story", "ch1.md"), "utf8"), "第一行\n用户手动改动的新结尾\n");

    // 6. 恢复主目录基线后再确认合入：写前自动存 revisions 快照，原子回写主目录并置任务为 done
    fs.writeFileSync(path.join(projDir, "story", "ch1.md"), "第一行\n旧结尾\n", "utf8");
    const merged = await request(base, info.token, "POST", `/api/tasks/${tid}/merge`, {
      confirmedBy: "user",
    });
    assert.equal(merged.status, 200);
    assert.equal(merged.data.ok, true);
    assert.equal(merged.data.task.status, "done");
    assert.equal(fs.readFileSync(path.join(projDir, "story", "ch1.md"), "utf8"), "第一行\n全新高潮结尾\n");
    assert.equal(fs.readFileSync(path.join(projDir, "story", "ch2.md"), "utf8"), "第二章开篇\n");
    assert.equal(fs.existsSync(path.join(projDir, "story", "obsolete.md")), false);

    // 确认合入前已为被覆写的 story/ch1.md 在 .projectshow/revisions 留下备份快照
    const revAfterMerge = await request(base, info.token, "GET", `/api/projects/${pid}/file/revisions?path=story/ch1.md`);
    assert.equal(revAfterMerge.status, 200);
    assert.ok(revAfterMerge.data.revisions.some((r) => r.reason === "before_sandbox_apply"));
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});
