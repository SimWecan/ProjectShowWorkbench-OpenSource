import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createApp } from "../server/app.mjs";
import {
  computeWordDiff,
  computeCreativeTextDiff,
} from "../server/orchestrator/review.mjs";
import {
  computeWordDiffSegments,
  clampSwipeRatio,
  buildCreativeDecisionPayload,
  createReviewPanel,
} from "../web/console/review-panel.js";

const TINY_PNG_1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const TINY_PNG_2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function runGit(cwd, args) {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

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

function writeAnnotations(projDir, relPath, items) {
  const hash = crypto.createHash("sha256").update(relPath).digest("hex").slice(0, 16);
  const slug = relPath.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-48);
  const filePath = path.join(projDir, ".projectshow", "annotations", `${slug}-${hash}.json`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, relPath, items }, null, 2));
  return filePath;
}

test("T34 纯函数：段落/词级增删高亮对比、卷帘比例钳制与发布决策载荷", () => {
  const segs = computeWordDiff("夜色很静，风吹过窗口。", "夜色很深，冷风吹过窗口。");
  assert.ok(segs.some((s) => s.kind === "del" && s.text.includes("静")));
  assert.ok(segs.some((s) => s.kind === "add" && s.text.includes("深")));
  assert.ok(segs.some((s) => s.kind === "add" && s.text.includes("冷")));

  const docDiff = computeCreativeTextDiff("第一段不变。\n\n第二段旧词。", "第一段不变。\n\n第二段新词。\n\n新增第三段。");
  assert.equal(docDiff.paragraphs.length, 3);
  assert.equal(docDiff.paragraphs[0].status, "unchanged");
  assert.equal(docDiff.paragraphs[1].status, "modified");
  assert.equal(docDiff.paragraphs[2].status, "added");
  assert.ok(docDiff.addedWords > 0);
  assert.ok(docDiff.deletedWords > 0);

  const feSegs = computeWordDiffSegments("Hello old world", "Hello brave new world");
  assert.ok(feSegs.some((s) => s.kind === "del" && s.text.includes("old")));
  assert.ok(feSegs.some((s) => s.kind === "add" && s.text.includes("brave")));

  assert.equal(clampSwipeRatio(-10), 0);
  assert.equal(clampSwipeRatio(120), 100);
  assert.equal(clampSwipeRatio(63.4), 63);

  const payload = buildCreativeDecisionPayload({
    creativeApplyMode: "save_as_new_version",
    resolvedAnnotationIds: ["ann_1", "ann_1", "ann_2"],
    basePayload: { confirmedBy: "user" },
  });
  assert.equal(payload.confirmedBy, "user");
  assert.equal(payload.creativeApplyMode, "save_as_new_version");
  assert.deepEqual(payload.resolvedAnnotationIds, ["ann_1", "ann_2"]);
});

test("T34 HTTP E2E：创作者审核快照、批注核销、另存新版与备份旧版覆盖正稿", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t34-data-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t34-repo-"));
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Test"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);
  fs.mkdirSync(path.join(repoDir, "story"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "art"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "story", "ch1.md"), "开篇第一段。\n\n旧版结尾句子。\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "art", "cover.png"), TINY_PNG_1);
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "init creative repo"]);

  const annFile = writeAnnotations(repoDir, "story/ch1.md", [
    { id: "ann_1", relPath: "story/ch1.md", kind: "todo", status: "open", anchor: { lineStart: 3 }, body: "结尾更紧凑", tags: ["润色"] },
    { id: "ann_2", relPath: "story/ch1.md", kind: "comment", status: "open", anchor: { lineStart: 1 }, body: "保留开篇氛围", tags: [] },
  ]);

  const app = createApp({ port: 0, dataDir, dryRunLaunch: true });
  const info = await app.start();
  try {
    const base = `http://127.0.0.1:${info.port}`;
    const reg = await request(base, info.token, "POST", "/api/projects", {
      name: "CreativeBook",
      rootPath: repoDir,
    });
    const pid = reg.data.project.id;

    // --- 场景 1：另存新版（保留原稿不动） + 核销 ann_1 ---
    const t1 = await request(base, info.token, "POST", `/api/projects/${pid}/tasks`, {
      id: "tsk_cr_v2",
      title: "润色第一章与封面",
      kind: "creative",
      contract: { goal: "润色文稿与封面", allowedPaths: ["story/**", "art/**"] },
    });
    await request(base, info.token, "POST", `/api/tasks/${t1.data.task.id}/transition`, { nextStatus: "ready" });
    const d1 = await request(base, info.token, "POST", `/api/tasks/${t1.data.task.id}/dispatch`, { clientId: "writer" });
    const wt1 = d1.data.run.worktreePath;
    fs.writeFileSync(path.join(wt1, "story", "ch1.md"), "开篇第一段。\n\n全新高潮结尾句子。\n", "utf8");
    fs.writeFileSync(path.join(wt1, "art", "cover.png"), TINY_PNG_2);
    runGit(wt1, ["add", "."]);
    runGit(wt1, ["commit", "-m", "revise ch1 and cover"]);
    await request(base, info.token, "POST", `/api/tasks/${t1.data.task.id}/transition`, { nextStatus: "pending_review" });

    // 审核接口返回 creativeReview（文稿词级对比 + 图片前后对比 + 未处理批注）
    const rev = await request(base, info.token, "GET", `/api/tasks/${t1.data.task.id}/review`);
    assert.equal(rev.status, 200);
    const cr = rev.data.review.creativeReview;
    assert.ok(cr, "应返回 creativeReview 字段");
    assert.equal(cr.documents[0].relPath, "story/ch1.md");
    assert.ok(cr.documents[0].paragraphs.some((p) => p.status === "modified"));
    assert.equal(cr.images[0].relPath, "art/cover.png");
    assert.ok(cr.images[0].beforeSrc.startsWith("data:image/png;base64,"));
    assert.ok(cr.images[0].afterSrc.startsWith("data:image/png;base64,"));
    assert.notEqual(cr.images[0].beforeSrc, cr.images[0].afterSrc);
    assert.equal(cr.annotations.length, 2);

    // 审批通过：选择 save_as_new_version 并核销 ann_1
    const m1 = await request(base, info.token, "POST", `/api/tasks/${t1.data.task.id}/merge`, {
      confirmedBy: "user",
      creativeApplyMode: "save_as_new_version",
      resolvedAnnotationIds: ["ann_1"],
    });
    assert.equal(m1.status, 200);
    assert.equal(m1.data.task.status, "done");
    assert.equal(m1.data.creativePublish.mode, "save_as_new_version");
    // 原稿保持不变，新版本已落盘
    assert.equal(fs.readFileSync(path.join(repoDir, "story", "ch1.md"), "utf8"), "开篇第一段。\n\n旧版结尾句子。\n");
    assert.equal(fs.readFileSync(path.join(repoDir, "story", "ch1.v2.md"), "utf8"), "开篇第一段。\n\n全新高潮结尾句子。\n");
    assert.deepEqual(fs.readFileSync(path.join(repoDir, "art", "cover.v2.png")), TINY_PNG_2);
    // ann_1 已核销，ann_2 仍为 open
    const annsAfter1 = JSON.parse(fs.readFileSync(annFile, "utf8")).items;
    assert.equal(annsAfter1.find((a) => a.id === "ann_1").status, "resolved");
    assert.equal(annsAfter1.find((a) => a.id === "ann_2").status, "open");

    // 清理未跟踪 v2 文件以保证下一轮 Git 合并干净
    fs.unlinkSync(path.join(repoDir, "story", "ch1.v2.md"));
    fs.unlinkSync(path.join(repoDir, "art", "cover.v2.png"));

    // --- 场景 2：自动备份旧版并覆盖正稿（overwrite_with_backup） + 核销 ann_2 ---
    const t2 = await request(base, info.token, "POST", `/api/projects/${pid}/tasks`, {
      id: "tsk_cr_ovw",
      title: "覆盖正稿第一章",
      kind: "creative",
      contract: { goal: "覆盖正稿", allowedPaths: ["story/**"] },
    });
    await request(base, info.token, "POST", `/api/tasks/${t2.data.task.id}/transition`, { nextStatus: "ready" });
    const d2 = await request(base, info.token, "POST", `/api/tasks/${t2.data.task.id}/dispatch`, { clientId: "writer" });
    const wt2 = d2.data.run.worktreePath;
    fs.writeFileSync(path.join(wt2, "story", "ch1.md"), "开篇第一段。\n\n终稿定版结尾。\n", "utf8");
    runGit(wt2, ["add", "."]);
    runGit(wt2, ["commit", "-m", "final ch1"]);
    await request(base, info.token, "POST", `/api/tasks/${t2.data.task.id}/transition`, { nextStatus: "pending_review" });

    const m2 = await request(base, info.token, "POST", `/api/tasks/${t2.data.task.id}/merge`, {
      confirmedBy: "user",
      creativeApplyMode: "overwrite_with_backup",
      resolvedAnnotationIds: ["ann_2"],
    });
    assert.equal(m2.status, 200);
    assert.equal(m2.data.task.status, "done");
    assert.equal(m2.data.creativePublish.backups.length, 1);
    assert.equal(m2.data.creativePublish.backups[0].reason, "before_creative_approve");
    assert.equal(fs.readFileSync(path.join(repoDir, "story", "ch1.md"), "utf8"), "开篇第一段。\n\n终稿定版结尾。\n");
    const annsAfter2 = JSON.parse(fs.readFileSync(annFile, "utf8")).items;
    assert.equal(annsAfter2.find((a) => a.id === "ann_2").status, "resolved");
  } finally {
    await app.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("T34 前端审批中心 DOM：文稿词级高亮、图片拖拽卷帘、批注勾选与发布方式提交", async (t) => {
  const css = fs.readFileSync(new URL("../web/console/review-panel.css", import.meta.url), "utf8");
  for (const sel of [".review-creative-box", ".rc-ins", ".rc-del", ".rc-swipe-overlay", ".rc-swipe-range", ".rc-ann-item"]) {
    assert.ok(css.includes(sel), `review-panel.css 缺少样式 ${sel}`);
  }

  function makeEl(tag = "div") {
    const listeners = new Map(), attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(), className: "", children: [], style: {}, dataset: {}, value: "", checked: false, textContent: "",
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      append(...ns) { this.children.push(...ns); },
      appendChild(n) { this.children.push(n); return n; },
      replaceChildren(...ns) { this.children = [...ns]; },
      addEventListener(type, fn) { listeners.set(type, fn); },
      dispatch(type, ev = {}) { return listeners.get(type)?.({ target: el, preventDefault() {}, stopPropagation() {}, ...ev }); },
      findAll(pred, out = []) {
        if (pred(el)) out.push(el);
        for (const c of el.children) if (c && typeof c.findAll === "function") c.findAll(pred, out);
        return out;
      },
    };
    return el;
  }
  const container = makeEl("div");
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    getElementById: () => null,
    body: makeEl("body"),
  };
  globalThis.window = { confirm: () => true, alert: () => {} };
  t.after(() => { delete globalThis.document; delete globalThis.window; });

  const calls = [];
  const panel = createReviewPanel({
    containerEl: container,
    async api(method, url, body) {
      calls.push({ method, url, body });
      if (method === "GET") {
        return {
          review: {
            taskId: "tsk_cr_ui",
            title: "文稿与配图审核",
            status: "pending_review",
            branch: "td/tsk_cr_ui-r1",
            runId: "run_01",
            isGitRepo: true,
            changedFiles: ["story/ch1.md", "art/cover.png"],
            fileStats: [],
            creativeReview: {
              documents: [{
                relPath: "story/ch1.md",
                changedParagraphs: 1,
                addedWords: 2,
                deletedWords: 1,
                paragraphs: [{ index: 1, status: "modified", segments: [{ kind: "eq", text: "开篇" }, { kind: "del", text: "旧" }, { kind: "add", text: "崭新" }] }],
              }],
              images: [{ relPath: "art/cover.png", beforeSrc: "data:image/png;base64,a", afterSrc: "data:image/png;base64,b" }],
              annotations: [{ id: "ann_ui_1", relPath: "story/ch1.md", lineStart: 1, tags: ["润色"], body: "换更有力的形容词" }],
            },
          },
        };
      }
      return { ok: true, mergedCommit: "abc1234" };
    },
  });

  await panel.setTask("tsk_cr_ui");

  // 1. 验证文稿词级增删高亮标签渲染
  assert.equal(container.findAll((e) => e.tagName === "INS" && e.className === "rc-ins").length, 1);
  assert.equal(container.findAll((e) => e.tagName === "DEL" && e.className === "rc-del").length, 1);

  // 2. 验证图片卷帘滑块拖拽实时更新 clipPath 与分割线位置
  const range = container.findAll((e) => e.className === "rc-swipe-range")[0];
  const overlay = container.findAll((e) => e.className === "rc-swipe-overlay")[0];
  const handle = container.findAll((e) => e.className === "rc-swipe-handle")[0];
  assert.ok(range && overlay && handle);
  range.value = "72";
  range.dispatch("input");
  assert.equal(overlay.style.clipPath, "inset(0 28% 0 0)");
  assert.equal(handle.style.left, "72%");

  // 3. 勾选批注并选择「保留原稿并另存新版」，点击合并确认携带正确参数
  const cb = container.findAll((e) => e.dataset?.annCheckId === "ann_ui_1")[0];
  cb.checked = true;
  cb.dispatch("change");

  const newVerBtn = container.findAll((e) => e.id === "btn-review-mode-newver")[0];
  newVerBtn.dispatch("click");

  const mergeBtn = container.findAll((e) => e.id === "btn-review-merge")[0];
  await mergeBtn.dispatch("click");

  const postMerge = calls.find((c) => c.method === "POST" && c.url.endsWith("/merge"));
  assert.ok(postMerge);
  assert.equal(postMerge.body.creativeApplyMode, "save_as_new_version");
  assert.deepEqual(postMerge.body.resolvedAnnotationIds, ["ann_ui_1"]);
});
