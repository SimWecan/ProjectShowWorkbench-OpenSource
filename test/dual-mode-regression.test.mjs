import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { audienceForTechnicalDepth } from "../server/secretary/relative-value.mjs";
import { rankRelativeValue } from "../server/secretary/relative-value.mjs";
import { createModelKnowledgeStore } from "../server/secretary/model-knowledge.mjs";
import { buildModelAffinity } from "../server/orchestrator/model-affinity.mjs";
import { buildDeterministicChannelRecovery } from "../server/secretary/index.mjs";

const PNG_1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const PNG_2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const PNG_1_DATA_URL = `data:image/png;base64,${PNG_1.toString("base64")}`;
const PNG_2_DATA_URL = `data:image/png;base64,${PNG_2.toString("base64")}`;

async function apiReq(base, token, method, route, body) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: {
      "x-ps-token": token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}

function collectTreePaths(nodes = [], out = []) {
  for (const node of nodes || []) {
    if (node.path) out.push(node.path);
    if (Array.isArray(node.children)) collectTreePaths(node.children, out);
  }
  return out;
}

function makeDoneTask(id, projectId, member, changedFiles = ["server/core.mjs"]) {
  return {
    id,
    projectId,
    title: `Historical ${id}`,
    status: "done",
    assignee: member.name,
    assigneeRef: { id: member.id, name: member.name },
    runs: [{ id: `run_${id}`, clientId: member.id, status: "done" }],
    reworkHistory: [],
    evidence: { changedFiles, outOfScopeFiles: [] },
    contract: { allowedPaths: changedFiles, contextFiles: [] },
  };
}

test("T36-1 双模式全局切换、单工程覆写、文件树噪音过滤与重启持久化回归", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-mode-data-"));
  const devDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-mode-dev-"));
  const creatorDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-mode-creator-"));

  // 创作者目录无 .git，混放文稿图片与常见开发噪音文件
  fs.mkdirSync(path.join(creatorDir, "story"), { recursive: true });
  fs.mkdirSync(path.join(creatorDir, "art"), { recursive: true });
  fs.writeFileSync(path.join(creatorDir, "story", "ch1.md"), "# 第一章\n海风吹过港口。\n", "utf8");
  fs.writeFileSync(path.join(creatorDir, "art", "poster.png"), PNG_1);
  fs.writeFileSync(path.join(creatorDir, "tsconfig.json"), "{}\n", "utf8");
  fs.writeFileSync(path.join(creatorDir, "package-lock.json"), "{}\n", "utf8");
  fs.writeFileSync(path.join(creatorDir, ".gitignore"), "node_modules/\n", "utf8");

  fs.writeFileSync(path.join(devDir, "index.js"), "export const ok = true;\n", "utf8");
  fs.writeFileSync(path.join(devDir, "tsconfig.json"), "{}\n", "utf8");

  let app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  let info = await app.start();
  t.after(async () => {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(devDir, { recursive: true, force: true });
    fs.rmSync(creatorDir, { recursive: true, force: true });
  });

  const base = () => `http://127.0.0.1:${info.port}`;
  const devProj = (await apiReq(base(), info.token, "POST", "/api/projects", { name: "DevRepo", rootPath: devDir })).data.project;
  const creatorProj = (await apiReq(base(), info.token, "POST", "/api/projects", { name: "CreatorStudio", rootPath: creatorDir })).data.project;

  // 1. 切换全局模式为 creator，并确认同步智能助手默认语气为 vibe
  const switchCreator = await apiReq(base(), info.token, "POST", "/api/ui/layout", { workspaceProfile: "creator" });
  assert.equal(switchCreator.status, 200);
  assert.equal(switchCreator.data.layout.workspaceProfile, "creator");
  assert.equal(switchCreator.data.layout.workspaceProfileOnboarded, true);
  assert.equal(audienceForTechnicalDepth(app.orchestrator.secretary.memory.getBehaviorProfile().technicalDepth), "vibe");

  // 创作者模式下文件树自动隐藏 tsconfig.json / package-lock.json / .gitignore
  const creatorTree = await apiReq(base(), info.token, "GET", `/api/projects/${creatorProj.id}/files`);
  const creatorPaths = collectTreePaths(creatorTree.data.nodes);
  assert.ok(creatorPaths.includes("story/ch1.md"));
  assert.ok(creatorPaths.includes("art/poster.png"));
  assert.ok(!creatorPaths.includes("tsconfig.json"));
  assert.ok(!creatorPaths.includes("package-lock.json"));
  assert.ok(!creatorPaths.includes(".gitignore"));

  // 2. 单工程覆写：DevRepo 单独固定为 developer，CreatorStudio 保持继承全局 creator
  const ovDev = await apiReq(base(), info.token, "PATCH", `/api/projects/${devProj.id}/profile`, { workspaceProfile: "developer" });
  assert.equal(ovDev.status, 200);
  const devProfile = await apiReq(base(), info.token, "GET", `/api/projects/${devProj.id}/profile`);
  assert.equal(devProfile.data.profile, "developer");
  assert.equal(devProfile.data.source, "project");
  assert.equal(devProfile.data.assistantDefaultTone, "pro_dev");

  const devTree = await apiReq(base(), info.token, "GET", `/api/projects/${devProj.id}/files`);
  const devPaths = collectTreePaths(devTree.data.nodes);
  assert.ok(devPaths.includes("index.js"));
  assert.ok(devPaths.includes("tsconfig.json"), "单工程覆写为 developer 后应展示开发配置文件");

  // 3. 将 CreatorStudio 显式覆写为 creator，全局切回 developer，重启后两者均完整持久化
  await apiReq(base(), info.token, "PATCH", `/api/projects/${creatorProj.id}/profile`, { workspaceProfile: "creator" });
  await apiReq(base(), info.token, "PATCH", `/api/projects/${devProj.id}/profile`, { workspaceProfile: null });
  await apiReq(base(), info.token, "POST", "/api/ui/layout", { workspaceProfile: "developer" });
  assert.equal(audienceForTechnicalDepth(app.orchestrator.secretary.memory.getBehaviorProfile().technicalDepth), "pro_dev");

  await app.stop();
  app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  info = await app.start();

  const layoutAfter = await apiReq(base(), info.token, "GET", "/api/ui/layout");
  assert.equal(layoutAfter.data.layout.workspaceProfile, "developer");
  assert.equal(layoutAfter.data.layout.workspaceProfileOnboarded, true);

  const creatorProfileAfter = await apiReq(base(), info.token, "GET", `/api/projects/${creatorProj.id}/profile`);
  assert.equal(creatorProfileAfter.data.profile, "creator");
  assert.equal(creatorProfileAfter.data.source, "project");

  const devProfileAfter = await apiReq(base(), info.token, "GET", `/api/projects/${devProj.id}/profile`);
  assert.equal(devProfileAfter.data.profile, "developer");
  assert.equal(devProfileAfter.data.source, "global");
});

test("T36-2 文件未脱敏编辑乐观锁并发冲突、另存新版、历史快照恢复与路径/符号链接越界拦截", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-edit-data-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-edit-proj-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-edit-outside-"));

  fs.mkdirSync(path.join(projDir, "docs"), { recursive: true });
  const initialText = "# 章节草稿\n初始段落内容。\n";
  fs.writeFileSync(path.join(projDir, "docs", "draft.md"), initialText, "utf8");
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "OUTSIDE_SECRET_DATA\n", "utf8");
  // 在工程内构造指向工程外的符号链接，验证逃逸拦截
  fs.symlinkSync(path.join(outsideDir, "secret.txt"), path.join(projDir, "docs", "escape-link.txt"));

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${info.port}`;
  const pid = (await apiReq(base, info.token, "POST", "/api/projects", { name: "EditGuard", rootPath: projDir })).data.project.id;

  // 1. 读取编辑令牌（mtimeMs + sha256）
  const read1 = await apiReq(base, info.token, "GET", `/api/projects/${pid}/file/edit?path=${encodeURIComponent("docs/draft.md")}`);
  assert.equal(read1.status, 200);
  assert.equal(read1.data.file.content, initialText);
  assert.equal(typeof read1.data.file.mtimeMs, "number");
  assert.match(read1.data.file.sha256, /^[a-f0-9]{64}$/);

  // 2. 携带有效乐观锁保存，自动写入 .projectshow/revisions 历史快照
  const v2Text = "# 章节草稿\n第二次编辑后的正文。\n";
  const save1 = await apiReq(base, info.token, "PUT", `/api/projects/${pid}/file`, {
    path: "docs/draft.md",
    content: v2Text,
    expectedMtimeMs: read1.data.file.mtimeMs,
    expectedSha256: read1.data.file.sha256,
    note: "首次保存",
  });
  assert.equal(save1.status, 200);
  assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.md"), "utf8"), v2Text);

  // 3. 乐观锁冲突：复用过期令牌再次写入必须返回 409 且不覆盖文件
  const staleConflict = await apiReq(base, info.token, "PUT", `/api/projects/${pid}/file`, {
    path: "docs/draft.md",
    content: "应被并发冲突拦截的陈旧覆写",
    expectedMtimeMs: read1.data.file.mtimeMs,
    expectedSha256: read1.data.file.sha256,
  });
  assert.equal(staleConflict.status, 409);
  assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.md"), "utf8"), v2Text);

  // 4. 另存新版本（原文件不动，且拒绝静默覆盖已有目标）
  const saveAs = await apiReq(base, info.token, "POST", `/api/projects/${pid}/file/save-as`, {
    path: "docs/draft.md",
    targetPath: "docs/draft.v2.md",
    content: "# 章节草稿 v2\n分支试验版本。\n",
  });
  assert.equal(saveAs.status, 201);
  assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.md"), "utf8"), v2Text);
  assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.v2.md"), "utf8"), "# 章节草稿 v2\n分支试验版本。\n");

  const dupSaveAs = await apiReq(base, info.token, "POST", `/api/projects/${pid}/file/save-as`, {
    path: "docs/draft.md",
    targetPath: "docs/draft.v2.md",
    content: "不应静默覆盖",
  });
  assert.equal(dupSaveAs.status, 409);

  // 5. 历史快照列表与恢复回滚
  const revs = await apiReq(base, info.token, "GET", `/api/projects/${pid}/file/revisions?path=${encodeURIComponent("docs/draft.md")}`);
  assert.equal(revs.status, 200);
  assert.ok(revs.data.revisions.length >= 1);
  const revId = revs.data.revisions[0].id;
  const restored = await apiReq(base, info.token, "POST", `/api/projects/${pid}/file/revisions/${encodeURIComponent(revId)}/restore`, {
    path: "docs/draft.md",
    expectedMtimeMs: save1.data.file.mtimeMs,
    expectedSha256: save1.data.file.sha256,
  });
  assert.equal(restored.status, 200);
  assert.equal(fs.readFileSync(path.join(projDir, "docs", "draft.md"), "utf8"), initialText);

  // 6. 路径穿越、绝对路径越界、符号链接逃逸全部拦截
  const illegalPaths = [
    "../outside.txt",
    "docs/../../outside.txt",
    path.join(outsideDir, "secret.txt"),
    "docs/escape-link.txt",
  ];
  for (const badPath of illegalPaths) {
    const rEdit = await apiReq(base, info.token, "GET", `/api/projects/${pid}/file/edit?path=${encodeURIComponent(badPath)}`);
    assert.ok([400, 403].includes(rEdit.status), `GET /file/edit 应拦截越界路径 ${badPath}，实际 ${rEdit.status}`);
    const rPut = await apiReq(base, info.token, "PUT", `/api/projects/${pid}/file`, {
      path: badPath,
      content: "pwned",
      expectedMtimeMs: 1,
      expectedSha256: "0".repeat(64),
    });
    assert.ok([400, 403].includes(rPut.status), `PUT /file 应拦截越界路径 ${badPath}，实际 ${rPut.status}`);
    const rAnn = await apiReq(base, info.token, "POST", `/api/projects/${pid}/annotations`, { path: badPath, body: "bad" });
    assert.ok([400, 403].includes(rAnn.status), `POST /annotations 应拦截越界路径 ${badPath}，实际 ${rAnn.status}`);
    const rHandoff = await apiReq(base, info.token, "POST", `/api/projects/${pid}/handoff`, { sourcePath: badPath, instruction: "escape" });
    assert.ok([400, 403].includes(rHandoff.status), `POST /handoff 应拦截越界路径 ${badPath}，实际 ${rHandoff.status}`);
  }
  assert.equal(fs.readFileSync(path.join(outsideDir, "secret.txt"), "utf8"), "OUTSIDE_SECRET_DATA\n");
});

test("T36-3 文本批注 CRUD、图片矢量标注/Mask 导出（原图留底）与多模态交接包孵化任务全链路", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-handoff-data-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-handoff-proj-"));
  fs.mkdirSync(path.join(projDir, "story"), { recursive: true });
  fs.mkdirSync(path.join(projDir, "art"), { recursive: true });
  const fakeKey = ["sk", "live", "9876543210abcdef9876543210"].join("-");
  fs.writeFileSync(path.join(projDir, "story", "script.md"), `# 分镜脚本\nKEY=${fakeKey}\n旧旁白：天色渐暗。\n`, "utf8");
  fs.writeFileSync(path.join(projDir, "art", "scene.png"), PNG_1);

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${info.port}`;
  const pid = (await apiReq(base, info.token, "POST", "/api/projects", { name: "MultiModalLab", rootPath: projDir })).data.project.id;

  // 1. 文本批注 CRUD
  const annOpen = await apiReq(base, info.token, "POST", `/api/projects/${pid}/annotations`, {
    path: "story/script.md",
    kind: "todo",
    quote: "旧旁白：天色渐暗。",
    anchor: { lineStart: 3, lineEnd: 3 },
    body: "改成更有悬疑感的暴雨前兆",
    tags: ["润色", "节奏"],
  });
  assert.equal(annOpen.status, 201);
  const annDone = await apiReq(base, info.token, "POST", `/api/projects/${pid}/annotations`, {
    path: "story/script.md",
    kind: "comment",
    body: "已核对字数",
  });
  assert.equal(annDone.status, 201);
  const patched = await apiReq(base, info.token, "PATCH", `/api/projects/${pid}/annotations/${annDone.data.annotation.id}`, {
    path: "story/script.md",
    status: "resolved",
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.data.annotation.status, "resolved");

  // 2. 图片 Canvas 批注合成图、二值 Mask 与图钉坐标导出，原图严格留底
  const imgArt = await apiReq(base, info.token, "POST", `/api/projects/${pid}/image/artifacts`, {
    sourcePath: "art/scene.png",
    annotatedDataUrl: PNG_2_DATA_URL,
    maskDataUrl: PNG_1_DATA_URL,
    pins: [
      { number: 1, badge: "①", x: 0.25, y: 0.4, comment: "左上方增加乌云层" },
      { number: 2, badge: "②", x: 0.75, y: 0.65, comment: "右侧灯塔加暖色光晕" },
    ],
    transform: { rotation: 0, crop: null },
  });
  assert.equal(imgArt.status, 201);
  assert.deepEqual(fs.readFileSync(path.join(projDir, "art", "scene.png")), PNG_1, "原图必须留底不被覆盖");
  assert.ok(imgArt.data.artifacts.annotatedPath);
  assert.ok(imgArt.data.artifacts.maskPath);
  assert.ok(fs.existsSync(path.join(projDir, imgArt.data.artifacts.annotatedPath)));
  assert.ok(fs.existsSync(path.join(projDir, imgArt.data.artifacts.maskPath)));

  const listImgArt = await apiReq(base, info.token, "GET", `/api/projects/${pid}/image/artifacts?path=${encodeURIComponent("art/scene.png")}`);
  assert.equal(listImgArt.status, 200);
  assert.ok(listImgArt.data.exports.length >= 1);

  // 3. 构建多模态交接包并孵化图文任务
  const handoff = await apiReq(base, info.token, "POST", `/api/projects/${pid}/handoff`, {
    sourcePath: "story/script.md",
    instruction: "根据文本批注与画面图钉重绘分镜并修订旁白",
    editedContent: `# 分镜脚本\nKEY=${fakeKey}\n新旁白：铅灰色云层压低，远处灯塔亮起微光。\n`,
    originalImagePath: "art/scene.png",
    annotatedImagePath: imgArt.data.artifacts.annotatedPath,
    maskImagePath: imgArt.data.artifacts.maskPath,
    pins: [
      { number: 1, badge: "①", x: 0.25, y: 0.4, comment: "左上方增加乌云层" },
      { number: 2, badge: "②", x: 0.75, y: 0.65, comment: "右侧灯塔加暖色光晕" },
    ],
    action: "create_task",
    taskTitle: "修订分镜旁白与雨夜画面",
  });
  assert.equal(handoff.status, 201);
  const bundle = handoff.data.bundle;
  assert.equal(bundle.version, "projectshow.handoff.v1");
  assert.equal(bundle.modality, "multimodal");
  assert.equal(bundle.textDiff.hasDiff, true);
  assert.ok(bundle.textDiff.diff.includes("旧旁白"));
  assert.ok(bundle.textDiff.diff.includes("新旁白"));
  assert.equal(bundle.textAnnotations.length, 1, "交接包默认仅带入未处理批注");
  assert.equal(bundle.textAnnotations[0].id, annOpen.data.annotation.id);
  assert.equal(bundle.visualArtifacts.originalImage.relPath, "art/scene.png");
  assert.equal(bundle.visualArtifacts.annotatedImage.relPath, imgArt.data.artifacts.annotatedPath);
  assert.equal(bundle.visualArtifacts.maskImage.relPath, imgArt.data.artifacts.maskPath);
  assert.equal(bundle.visualArtifacts.pins.length, 2);
  // 脱敏检查：敏感凭据不得出现在交接包或提示词中
  assert.ok(!bundle.prompt.includes(fakeKey));
  assert.ok(!bundle.textDiff.diff.includes(fakeKey));
  assert.ok(handoff.data.task?.id, "应成功孵化图文任务");

  // 交接包查询接口可复现读取
  const gotBundle = await apiReq(base, info.token, "GET", `/api/projects/${pid}/handoffs/${encodeURIComponent(bundle.id)}`);
  assert.equal(gotBundle.status, 200);
  assert.equal(gotBundle.data.bundle.id, bundle.id);
});

test("T36-4 无 .git 创作者模式审批归档闭环：沙箱运行、图文对比、批注核销、另存新版与备份旧版覆盖正稿", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-cr-data-"));
  const studioDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-cr-nogit-"));
  assert.equal(fs.existsSync(path.join(studioDir, ".git")), false, "测试前提：纯非 Git 创作文件夹");

  fs.mkdirSync(path.join(studioDir, "story"), { recursive: true });
  fs.mkdirSync(path.join(studioDir, "art"), { recursive: true });
  const origDoc = "序章第一段。\n\n旧版收尾描写。\n";
  fs.writeFileSync(path.join(studioDir, "story", "ep1.md"), origDoc, "utf8");
  fs.writeFileSync(path.join(studioDir, "art", "banner.png"), PNG_1);

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(studioDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${info.port}`;
  const pid = (await apiReq(base, info.token, "POST", "/api/projects", { name: "NoGitNovel", rootPath: studioDir })).data.project.id;
  await apiReq(base, info.token, "PATCH", `/api/projects/${pid}/profile`, { workspaceProfile: "creator" });

  // 预先添加两条文稿批注供审核逐条核销
  const a1 = (await apiReq(base, info.token, "POST", `/api/projects/${pid}/annotations`, {
    path: "story/ep1.md", kind: "todo", anchor: { lineStart: 3 }, body: "增强结尾画面感",
  })).data.annotation;
  const a2 = (await apiReq(base, info.token, "POST", `/api/projects/${pid}/annotations`, {
    path: "story/ep1.md", kind: "comment", anchor: { lineStart: 1 }, body: "保持开篇抒情基调",
  })).data.annotation;

  // --- 路径 A：无 .git 创作沙箱执行 → 审批另存新版（save_as_new_version）并核销 a1 ---
  const t1 = (await apiReq(base, info.token, "POST", `/api/projects/${pid}/tasks`, {
    id: "tsk_nogit_v2",
    title: "润色序章并重绘横幅",
    kind: "creative",
    contract: {
      goal: "润色序章文稿与横幅图",
      allowedPaths: ["story/**", "art/**"],
      contextFiles: ["story/ep1.md", "art/banner.png"],
    },
  })).data.task;
  await apiReq(base, info.token, "POST", `/api/tasks/${t1.id}/transition`, { nextStatus: "ready" });
  const d1 = await apiReq(base, info.token, "POST", `/api/tasks/${t1.id}/dispatch`, { clientId: "writer" });
  assert.equal(d1.status, 200);
  const sandbox1 = d1.data.run.worktreePath;
  assert.ok(sandbox1 && sandbox1 !== studioDir, "创作者模式应创建独立非 Git 隔离沙箱");

  const revisedV2 = "序章第一段。\n\n暮色映亮海面，新版收尾描写。\n";
  fs.writeFileSync(path.join(sandbox1, "story", "ep1.md"), revisedV2, "utf8");
  fs.writeFileSync(path.join(sandbox1, "art", "banner.png"), PNG_2);
  const v1 = await apiReq(base, info.token, "POST", `/api/tasks/${t1.id}/verify`, {});
  assert.equal(v1.status, 200);
  assert.equal(v1.data.scope.scopeBlocked, false);
  await apiReq(base, info.token, "POST", `/api/tasks/${t1.id}/transition`, { nextStatus: "pending_review" });

  const rev1 = await apiReq(base, info.token, "GET", `/api/tasks/${t1.id}/review`);
  assert.equal(rev1.status, 200);
  const cr1 = rev1.data.review.creativeReview;
  assert.ok(cr1, "无 Git 创作任务审核应返回 creativeReview");
  assert.equal(cr1.documents[0].relPath, "story/ep1.md");
  assert.ok(cr1.documents[0].paragraphs.some((p) => p.status === "modified"));
  assert.equal(cr1.images[0].relPath, "art/banner.png");
  assert.notEqual(cr1.images[0].beforeSrc, cr1.images[0].afterSrc);
  assert.equal(cr1.annotations.length, 2);

  const m1 = await apiReq(base, info.token, "POST", `/api/tasks/${t1.id}/merge`, {
    confirmedBy: "user",
    creativeApplyMode: "save_as_new_version",
    resolvedAnnotationIds: [a1.id],
  });
  assert.equal(m1.status, 200);
  assert.equal(m1.data.task.status, "done");
  assert.equal(m1.data.creativePublish.mode, "save_as_new_version");
  // 原稿不动，v2 归档成功
  assert.equal(fs.readFileSync(path.join(studioDir, "story", "ep1.md"), "utf8"), origDoc);
  assert.equal(fs.readFileSync(path.join(studioDir, "story", "ep1.v2.md"), "utf8"), revisedV2);
  assert.deepEqual(fs.readFileSync(path.join(studioDir, "art", "banner.v2.png")), PNG_2);

  const annsAfter1 = (await apiReq(base, info.token, "GET", `/api/projects/${pid}/annotations?path=${encodeURIComponent("story/ep1.md")}`)).data.items;
  assert.equal(annsAfter1.find((x) => x.id === a1.id).status, "resolved");
  assert.equal(annsAfter1.find((x) => x.id === a2.id).status, "open");

  // --- 路径 B：审批自动备份旧版并覆盖正稿（overwrite_with_backup）并核销 a2 ---
  const t2 = (await apiReq(base, info.token, "POST", `/api/projects/${pid}/tasks`, {
    id: "tsk_nogit_final",
    title: "定稿覆盖序章正稿",
    kind: "creative",
    contract: { goal: "定稿覆盖正稿", allowedPaths: ["story/**"] },
  })).data.task;
  await apiReq(base, info.token, "POST", `/api/tasks/${t2.id}/transition`, { nextStatus: "ready" });
  const d2 = await apiReq(base, info.token, "POST", `/api/tasks/${t2.id}/dispatch`, { clientId: "writer" });
  const finalDoc = "序章第一段。\n\n终稿定版结尾。\n";
  fs.writeFileSync(path.join(d2.data.run.worktreePath, "story", "ep1.md"), finalDoc, "utf8");
  const v2 = await apiReq(base, info.token, "POST", `/api/tasks/${t2.id}/verify`, {});
  assert.equal(v2.status, 200);
  assert.equal(v2.data.scope.scopeBlocked, false);
  await apiReq(base, info.token, "POST", `/api/tasks/${t2.id}/transition`, { nextStatus: "pending_review" });

  const m2 = await apiReq(base, info.token, "POST", `/api/tasks/${t2.id}/merge`, {
    confirmedBy: "user",
    creativeApplyMode: "overwrite_with_backup",
    resolvedAnnotationIds: [a2.id],
  });
  assert.equal(m2.status, 200);
  assert.equal(m2.data.task.status, "done");
  assert.equal(m2.data.creativePublish.mode, "overwrite_with_backup");
  assert.ok(m2.data.creativePublish.backups.length >= 1);
  assert.equal(m2.data.creativePublish.backups[0].reason, "before_creative_approve");
  assert.equal(fs.readFileSync(path.join(studioDir, "story", "ep1.md"), "utf8"), finalDoc);

  // 旧版快照可查，且 a2 已核销
  const revs = (await apiReq(base, info.token, "GET", `/api/projects/${pid}/file/revisions?path=${encodeURIComponent("story/ep1.md")}`)).data.revisions;
  assert.ok(revs.length >= 1, "覆盖正稿前必须留存旧版备份快照");
  const annsAfter2 = (await apiReq(base, info.token, "GET", `/api/projects/${pid}/annotations?path=${encodeURIComponent("story/ep1.md")}`)).data.items;
  assert.equal(annsAfter2.find((x) => x.id === a2.id).status, "resolved");
});

test("T36-5 人工额度反馈（耗尽/紧张/充裕）驱动内嵌模型降权避让与到期自动恢复（零第三方网络探测）", async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-quota-data-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-quota-repo-"));
  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  t.after(async () => {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${info.port}`;
  const mCodex = (await apiReq(base, info.token, "POST", "/api/members", { name: "Codex", kind: "api", brand: "openai", model: "gpt-5" })).data.member;
  const mGemini = (await apiReq(base, info.token, "POST", "/api/members", { name: "Gemini", kind: "api", brand: "gemini", model: "gemini-2.5-pro" })).data.member;
  const proj = (await apiReq(base, info.token, "POST", "/api/projects", { name: "QuotaRouting", rootPath: repoDir })).data.project;
  const task = (await apiReq(base, info.token, "POST", `/api/projects/${proj.id}/tasks`, {
    title: "路由与调度回归",
    difficulty: 0.55,
    direction: "coding",
  })).data.task;

  // 1. 通过成员卡片接口标记 Codex 额度耗尽（带恢复时间）→ 模型契合度立即避让 Codex，推荐 Gemini
  const setExhausted = await apiReq(base, info.token, "PUT", `/api/members/${mCodex.id}/quota`, {
    status: "exhausted",
    recoverInMinutes: 60,
    note: "窗口额度打满",
    source: "card",
  });
  assert.equal(setExhausted.status, 200);
  assert.equal(setExhausted.data.member.quotaStatus, "exhausted");
  assert.equal(setExhausted.data.member.quotaAbundance, 0);

  const aff1 = (await apiReq(base, info.token, "GET", `/api/projects/${proj.id}/model-affinity?taskId=${task.id}`)).data;
  assert.equal(aff1.recommendations[0].memberId, mGemini.id);
  const pCodex1 = aff1.profiles.find((p) => p.memberId === mCodex.id);
  assert.equal(pCodex1.quotaAvoided, true);
  assert.equal(pCodex1.canRecommend, false);

  // 2. 通过智能助手离线对话标记 Gemini 紧张，并将 Codex 设为充裕 → 推荐立即切回 Codex
  const chatTight = await apiReq(base, info.token, "POST", "/api/secretary/turn", {
    projectId: proj.id,
    selectedTaskId: task.id,
    message: "@Gemini 额度紧张，30分钟后恢复",
    liveUiContext: { commandDock: true },
  });
  assert.equal(chatTight.status, 200);
  assert.equal(chatTight.data.modelUsed, false);
  assert.equal(chatTight.data.quotaFeedback.status, "tight");

  const chatAmple = await apiReq(base, info.token, "POST", "/api/secretary/turn", {
    projectId: proj.id,
    selectedTaskId: task.id,
    message: "把 @Codex 额度设为充裕",
    liveUiContext: { commandDock: true },
  });
  assert.equal(chatAmple.status, 200);
  assert.equal(chatAmple.data.quotaFeedback.status, "ample");

  const aff2 = (await apiReq(base, info.token, "GET", `/api/projects/${proj.id}/model-affinity?taskId=${task.id}`)).data;
  assert.equal(aff2.recommendations[0].memberId, mCodex.id);
  assert.equal(aff2.profiles.find((p) => p.memberId === mCodex.id).quotaAdjustment, 6);
  assert.equal(aff2.profiles.find((p) => p.memberId === mGemini.id).quotaAdjustment, -15);

  // 3. 零第三方网络探测守卫下验证：到期前降权避让、到期后自动恢复（affinity + relative-value + recovery）
  const isoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t36-quota-clock-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("forbidden third-party quota probe");
  };
  try {
    let clock = Date.parse("2026-12-22T12:00:00.000Z");
    const store = createModelKnowledgeStore({ dataDir: isoDir, now: () => clock });
    const baseA = {
      id: "m_a", name: "Codex", kind: "cli", brand: "openai", online: true,
      createdAt: "2026-12-20T00:00:00.000Z", capabilities: { coding: 9.5, debugging: 9 }, quotaAbundance: 75,
    };
    const baseB = {
      id: "m_b", name: "Gemini", kind: "api", brand: "gemini", online: true,
      createdAt: "2026-12-20T00:00:00.000Z", capabilities: { coding: 7.5, debugging: 7.5 }, quotaAbundance: 75,
    };
    const targetTask = {
      id: "tsk_rt", projectId: "p_rt", title: "Routing target", status: "ready", runs: [],
      evidence: { changedFiles: ["server/core.mjs"] }, contract: { allowedPaths: ["server/core.mjs"], contextFiles: [] },
    };
    const historyTasks = [
      targetTask,
      ...Array.from({ length: 5 }, (_, i) => makeDoneTask(`ha_${i}`, "p_rt", baseA)),
      ...Array.from({ length: 5 }, (_, i) => makeDoneTask(`hb_${i}`, "p_rt", baseB)),
    ];

    store.setQuotaFeedback(baseA, { status: "exhausted", recoverInMinutes: 60, source: "card" });
    const beforeExpiry = [store.decorate(baseA), store.decorate(baseB)];

    // 到期前（+30 分钟）：Codex 被三处路由模块同时降权避让，优先选 Gemini
    const midClock = clock + 30 * 60_000;
    const affBefore = buildModelAffinity({ projectId: "p_rt", taskId: targetTask.id, tasks: historyTasks, members: beforeExpiry, now: midClock });
    assert.equal(affBefore.recommendations[0].memberId, "m_b");
    assert.equal(affBefore.profiles.find((p) => p.memberId === "m_a").quotaAvoided, true);

    const rvBefore = rankRelativeValue({
      members: beforeExpiry,
      taskType: "coding",
      complexity: 0.4,
      W_user: { quality: 0.25, cost: 0.2, quota: 0.45, speed: 0.05, habit: 0.05 },
    });
    assert.equal(rvBefore[0].memberId, "m_b");

    const recBefore = buildDeterministicChannelRecovery({
      faultCategory: "timeout",
      failedMember: { id: "m_other", name: "Claude", kind: "api", brand: "claude" },
      members: beforeExpiry,
      now: midClock,
    });
    assert.equal(recBefore.options[0].targetMemberId, "m_b");

    // 到达恢复时间后（+61 分钟）：store、affinity、relative-value、recovery 全部自动复原
    clock += 61 * 60_000;
    const afterExpiry = [store.decorate(baseA), store.decorate(baseB)];
    assert.equal(afterExpiry[0].quotaStatus, undefined);
    assert.equal(afterExpiry[0].quotaAbundance, 75);
    assert.equal(store.getQuotaFeedback("m_a"), null);

    const affAfter = buildModelAffinity({ projectId: "p_rt", taskId: targetTask.id, tasks: historyTasks, members: afterExpiry, now: clock });
    assert.equal(affAfter.profiles.find((p) => p.memberId === "m_a").quotaStatus, "normal");
    assert.equal(affAfter.profiles.find((p) => p.memberId === "m_a").quotaAvoided, false);
    assert.equal(affAfter.profiles.find((p) => p.memberId === "m_a").canRecommend, true);

    const rvAfter = rankRelativeValue({
      members: afterExpiry,
      taskType: "coding",
      complexity: 0.4,
      W_user: { quality: 0.25, cost: 0.2, quota: 0.45, speed: 0.05, habit: 0.05 },
    });
    assert.equal(rvAfter[0].memberId, "m_a");

    const recAfter = buildDeterministicChannelRecovery({
      faultCategory: "timeout",
      failedMember: { id: "m_other", name: "Claude", kind: "api", brand: "claude" },
      members: afterExpiry,
      now: clock,
    });
    assert.equal(recAfter.options[0].targetMemberId, "m_a");
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(isoDir, { recursive: true, force: true });
  }
});
