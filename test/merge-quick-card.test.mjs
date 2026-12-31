import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { fixture, git, put, read } from "./merge-fixture.mjs";
import { createApp } from "../server/app.mjs";
import { createMergeCardController } from "../web/console/merge-card-action.js";
import { createInboxPanel } from "../web/console/inbox-panel.js";

const sq = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";

// Count only executions inside merge-transaction candidate worktrees (ps-merge-*/candidate),
// so background precheck runs in task worktrees never pollute the counter.
function makeVerifyCounter(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-verify-counter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const counterFile = path.join(dir, "count.txt");
  const scriptFile = path.join(dir, "bump.mjs");
  fs.writeFileSync(scriptFile, [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const cwd = process.cwd();',
    'if (path.basename(cwd) === "candidate" && path.basename(path.dirname(cwd)).startsWith("ps-merge-")) {',
    '  fs.appendFileSync(process.argv[2], "x");',
    '}',
  ].join("\n"));
  return {
    verifyCommands: [`node ${sq(scriptFile)} ${sq(counterFile)}`],
    count: () => (fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf8").length : 0),
  };
}

test("小卡片合并不传 transactionId 时自动复用同任务已验证事务，不重跑验证测试", async t => {
  const vc = makeVerifyCounter(t);
  const f = fixture(t, { verifyCommands: vc.verifyCommands });
  const p = await f.invoke("prepare", {});
  const v = await f.invoke("verify", { transactionId: p.transactionId });
  assert.equal(v.verified, true);
  assert.equal(vc.count(), 1);

  const m = await f.publish({});
  assert.equal(m.ok, true);
  assert.equal(m.commit, v.candidateCommit);
  assert.equal(m.candidateCommit, v.candidateCommit);
  assert.equal(read(f.root, "added"), "created");
  assert.equal(vc.count(), 1, "已验证且 heads/契约未变时不得重跑测试");
  assert.equal(f.audit.filter(a => a.stage === "blocked").length, 0);
});

test("已验证事务的源/目标分支基线变化时自动放弃复用并重新验证合入，不抛伪失败也不强合旧候选", async t => {
  for (const advance of ["target", "source"]) {
    const vc = makeVerifyCounter(t);
    const f = fixture(t, { verifyCommands: vc.verifyCommands });
    const p = await f.invoke("prepare", {});
    await f.invoke("verify", { transactionId: p.transactionId });
    assert.equal(vc.count(), 1);

    if (advance === "target") {
      put(f.root, "other", "advanced target\n");
      git(f.root, "add", "other");
      git(f.root, "commit", "-qm", "advance target");
    } else {
      git(f.sourceDir, "commit", "--allow-empty", "-qm", "advance source");
    }
    const oldSource = git(f.root, "rev-parse", "td/test~1").trim();
    const newTarget = f.head();

    const m = await f.publish({});
    assert.equal(m.ok, true, advance + " 前进后应自动重新验证并合入");
    assert.equal(vc.count(), 2, advance + " 变化后必须对新候选重跑一次验证");
    assert.notEqual(m.commit, oldSource);
    assert.equal(git(f.root, "merge-base", newTarget, m.commit), newTarget, "合入结果必须包含最新目标分支提交");
    if (advance === "source") {
      const srcHead = git(f.root, "rev-parse", "td/test");
      assert.equal(git(f.root, "merge-base", srcHead, m.commit), srcHead, "合入结果必须包含最新任务分支提交");
    }
    assert.equal(f.audit.filter(a => a.stage === "blocked").length, 0, "内部放弃过期候选不应记为阻断失败");
  }
});

test("reuseVerified: false 强制重新验证，覆盖大面板「重新试合」语义", async t => {
  const vc = makeVerifyCounter(t);
  const f = fixture(t, { verifyCommands: vc.verifyCommands });
  const p = await f.invoke("prepare", {});
  await f.invoke("verify", { transactionId: p.transactionId });
  assert.equal(vc.count(), 1);
  const m = await f.publish({ reuseVerified: false });
  assert.equal(m.ok, true);
  assert.equal(vc.count(), 2);
});

test("HTTP E2E：小卡片 /merge 复用已验证事务秒级合入，reuseVerified:false 与缺省未验证时仍完整验证", async t => {
  const vc = makeVerifyCounter(t);
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quick-merge-repo-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-quick-merge-data-"));
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const gitCmd = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  gitCmd(repoDir, "init", "-b", "main");
  gitCmd(repoDir, "config", "user.email", "test@projectshow.local");
  gitCmd(repoDir, "config", "user.name", "ProjectShow Test");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src/index.js"), "export const val = 'base';\n");
  gitCmd(repoDir, "add", ".");
  gitCmd(repoDir, "commit", "-m", "init");

  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });
  const info = await app.start();
  t.after(() => app.stop());
  const base = `http://${info.host}:${info.port}`;
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${info.token}` };
  const post = async (url, body) => {
    const res = await fetch(`${base}${url}`, { method: "POST", headers, body: JSON.stringify(body) });
    const json = await res.json();
    assert.ok(res.status === 200 || res.status === 201, `${url} failed (${res.status}): ${JSON.stringify(json)}`);
    return json;
  };

  const { project } = await post("/api/projects", { name: "QuickMerge", rootPath: repoDir });
  await post("/api/members", { id: "m_quick_gui", name: "Cursor", kind: "gui", launchTarget: "Cursor" });

  const createPendingTask = async (title, file) => {
    const { task } = await post(`/api/projects/${project.id}/tasks`, {
      title,
      contract: { goal: title, allowedPaths: ["src/**"], verifyCommands: vc.verifyCommands },
    });
    await post(`/api/tasks/${task.id}/assign`, { memberId: "m_quick_gui" });
    await post(`/api/tasks/${task.id}/transition`, { nextStatus: "ready" });
    const disp = await post(`/api/tasks/${task.id}/dispatch`, {});
    const wt = disp.run.worktreePath;
    fs.writeFileSync(path.join(wt, file), `export const v = ${JSON.stringify(title)};\n`);
    gitCmd(wt, "add", ".");
    gitCmd(wt, "commit", "-m", "feature " + title);
    await post(`/api/tasks/${task.id}/transition`, { nextStatus: "pending_review" });
    return task;
  };

  // 1. 已通过 merge.verify 验证的任务：小卡片不带 transactionId 点 /merge 直接复用候选提交
  const t1 = await createPendingTask("任务一", "src/one.js");
  const prep1 = await post("/api/secretary/merge-tools/merge.prepare", { taskId: t1.id });
  const ver1 = await post("/api/secretary/merge-tools/merge.verify", { taskId: t1.id, transactionId: prep1.transactionId });
  assert.equal(ver1.verified, true);
  assert.equal(vc.count(), 1);

  const m1 = await post(`/api/tasks/${t1.id}/merge`, { confirmedBy: "user" });
  assert.equal(m1.ok, true);
  assert.equal(m1.mergedCommit, ver1.candidateCommit);
  assert.equal(m1.task.status, "done");
  assert.equal(vc.count(), 1, "HTTP /merge 不得因为没带 transactionId 而重跑验证");

  // 2. reuseVerified:false 透传到 mergeManager，强制重新验证
  const t2 = await createPendingTask("任务二", "src/two.js");
  const prep2 = await post("/api/secretary/merge-tools/merge.prepare", { taskId: t2.id });
  await post("/api/secretary/merge-tools/merge.verify", { taskId: t2.id, transactionId: prep2.transactionId });
  assert.equal(vc.count(), 2);
  const m2 = await post(`/api/tasks/${t2.id}/merge`, { confirmedBy: "user", reuseVerified: false });
  assert.equal(m2.ok, true);
  assert.equal(vc.count(), 3, "reuseVerified:false 必须重跑一次验证");

  // 3. 没有任何已验证事务时：小卡片直接合并仍然先验证再合入，且合入后再次调用走 alreadyMerged 不重复改树
  const t3 = await createPendingTask("任务三", "src/three.js");
  const m3 = await post(`/api/tasks/${t3.id}/merge`, { confirmedBy: "user" });
  assert.equal(m3.ok, true);
  assert.equal(m3.task.status, "done");
  assert.equal(vc.count(), 4, "未验证任务首次合并必须真实运行一次验证");

  const reviewSrc = fs.readFileSync(new URL("../web/console/review-panel.js", import.meta.url), "utf8");
  const submitMatch = reviewSrc.match(/function submitMerge\(options = \{\}\) \{[\s\S]*?\n  \}/);
  assert.ok(submitMatch && /reuseVerified:\s*false/.test(submitMatch[0]), "大面板 fresh 重试合并必须传 reuseVerified: false");

  const mainSrc = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const inboxSrc = fs.readFileSync(new URL("../web/console/inbox-panel.js", import.meta.url), "utf8");
  assert.match(mainSrc, /import\("\/web\/console\/merge-card-action\.js"\)/);
  assert.match(mainSrc, /import\("\/web\/console\/inbox-panel\.js"\)/);
  assert.match(mainSrc, /createInboxPanel\(/);
  assert.match(mainSrc, /function renderInbox\(\)\s*\{\s*inboxPanel\?\.renderInbox\(\);\s*\}/);
  assert.match(mainSrc, /task\.merge_prepared/);
  assert.match(mainSrc, /task\.merge_verified/);
  const inboxMatch = inboxSrc.match(/function renderInbox\(\)[\s\S]*?\n  return \{/);
  assert.ok(inboxMatch);
  assert.doesNotMatch(inboxMatch[0], /api\("POST",[^\n]*\/merge/, "renderInbox 内小卡片合并必须统一走 mergeCardController");
  assert.match(inboxMatch[0], /mergeBtnFor\(reqTask \|\| \{ id: req\.taskId \}/);
});

function makeFakeButton() {
  return {
    textContent: "✅ 确认合并 → 完成",
    disabled: false,
    isConnected: true,
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    removeAttribute(k) { delete this.attrs[k]; },
  };
}

test("小卡片合并控制器：点击立即进入禁用进度态、防连点、跨重绘标签、SSE 阶段进度与成功回调", async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const calls = [], statuses = [], merged = [];
  const controller = createMergeCardController({
    api: async (method, url, body) => {
      calls.push({ method, url, body });
      await gate;
      return { ok: true, task: { id: "t1", title: "T1" } };
    },
    onStatus: (msg) => statuses.push(msg),
    onMerged: async ({ taskId, result }) => { merged.push({ taskId, result }); },
  });

  const btn = makeFakeButton();
  const first = controller.merge({ id: "t1" }, { button: btn });
  assert.equal(controller.isBusy("t1"), true);
  assert.equal(btn.disabled, true);
  assert.equal(btn.attrs["aria-busy"], "true");
  assert.match(btn.textContent, /正在/);
  assert.match(statuses.at(-1), /正在/);

  const second = await controller.merge({ id: "t1" }, { button: makeFakeButton() });
  assert.equal(second.skipped, true);
  assert.equal(calls.length, 1, "连点只能发出一次 /merge 请求");
  assert.equal(calls[0].url, "/api/tasks/t1/merge");

  controller.handleStage("prepared", { taskId: "t1" });
  assert.match(controller.busyLabel("t1"), /验证/);
  assert.match(statuses.at(-1), /验证/);
  controller.handleStage("verified", { taskId: "t1" });
  assert.match(controller.busyLabel("t1"), /合入/);

  // 模拟任务未验证时进度态在重绘后仍由 busyLabel 给出
  assert.match(btn.textContent, /正在/);

  release();
  const r1 = await first;
  assert.equal(r1.ok, true);
  assert.equal(merged.length, 1);
  assert.equal(controller.isBusy("t1"), false);
  assert.equal(btn.disabled, false);
  assert.equal(btn.attrs["aria-busy"], undefined);
  assert.equal(btn.textContent, "✅ 确认合并 → 完成");
  assert.equal(controller.getError("t1"), null);

  // 未验证任务按钮初始文案为「正在验证并合并…」，已验证任务为「正在快捷合入…」
  let release2;
  const gate2 = new Promise(r => { release2 = r; });
  const controller2 = createMergeCardController({
    api: async () => { await gate2; return { ok: true }; },
  });
  const bFast = makeFakeButton();
  const fastP = controller2.merge({ id: "t2", evidence: { mergeTransaction: { verified: true, transactionId: "tx-1" } } }, { button: bFast });
  assert.match(bFast.textContent, /快捷合入/);
  release2();
  await fastP;
  assert.equal(controller2.isBusy("t2"), false);
});

test("小卡片合并控制器：复用 evidence 中已验证 transactionId，过期自动重验一次，业务失败就地记录不重试", async () => {
  // 1. 携带 verified transactionId，TRANSACTION_EXPIRED 时自动以 reuseVerified:false 重试一次
  const bodies = [];
  const controller = createMergeCardController({
    api: async (_method, _url, body) => {
      bodies.push({ ...body });
      if (bodies.length === 1) {
        throw Object.assign(new Error("合并事务已过期"), { statusCode: 409, details: { code: "TRANSACTION_EXPIRED" } });
      }
      return { ok: true };
    },
    onMerged: async () => { throw new Error("refresh network hiccup"); },
  });
  const r = await controller.merge({ id: "t9", evidence: { mergeTransaction: { verified: true, transactionId: "tx-old" } } }, { button: makeFakeButton() });
  assert.equal(r.ok, true, "合并已成功时即使 onMerged 刷新异常也不得误报为合并失败");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].transactionId, "tx-old");
  assert.equal(bodies[1].transactionId, undefined);
  assert.equal(bodies[1].reuseVerified, false);
  assert.equal(controller.getError("t9"), null);
  assert.equal(controller.isBusy("t9"), false);

  // 2. MERGE_VERIFY_FAILED 等业务失败：不重试、记录就地错误供卡片渲染、按钮恢复可用
  const failCalls = [];
  const statuses = [];
  const c2 = createMergeCardController({
    api: async (_m, _u, body) => {
      failCalls.push(body);
      throw Object.assign(new Error("候选合并验证未通过"), {
        statusCode: 409,
        details: { code: "MERGE_VERIFY_FAILED", suggestion: "请查看失败测试详情后重新送审" },
      });
    },
    onStatus: (m) => statuses.push(m),
  });
  const btn = makeFakeButton();
  const rf = await c2.merge({ id: "t10" }, { button: btn });
  assert.equal(rf.ok, false);
  assert.equal(failCalls.length, 1);
  assert.equal(failCalls[0].transactionId, undefined);
  const errInfo = c2.getError("t10");
  assert.ok(errInfo && errInfo.text.includes("候选合并验证未通过") && errInfo.text.includes("请查看失败测试详情后重新送审"));
  assert.match(statuses.at(-1), /候选合并验证未通过/);
  assert.equal(c2.isBusy("t10"), false);
  assert.equal(btn.disabled, false);
  assert.equal(btn.textContent, "✅ 确认合并 → 完成");
});

test("inbox-panel 模块运行时：权限策略同步、空态/徽标计数渲染与查看改动按钮委托", async () => {
  const mkEl = (tag = "div") => {
    const el = {
      tagName: tag.toUpperCase(), className: "", textContent: "", title: "", style: {},
      dataset: {}, attrs: {}, children: [], listeners: new Map(), isConnected: true,
      classList: {
        set: new Set(),
        toggle(k, force) { const on = force === undefined ? !this.set.has(k) : Boolean(force); on ? this.set.add(k) : this.set.delete(k); },
      },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener(ev, fn) { (this.listeners.get(ev) || this.listeners.set(ev, []).get(ev)).push(fn); },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = [...nodes]; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      get childElementCount() { return this.children.length; },
    };
    return el;
  };
  const els = {
    "approval-policy-bar": mkEl("div"),
    "inbox-policy-summary": mkEl("div"),
    "btn-approval-policy-pop": mkEl("button"),
    "inbox-box": mkEl("div"),
    "inbox-badge": mkEl("span"),
  };
  const reqBtn = mkEl("button"); reqBtn.dataset.approvalPolicy = "require_approval";
  const dirBtn = mkEl("button"); dirBtn.dataset.approvalPolicy = "direct_trust";
  const prevDoc = globalThis.document;
  globalThis.document = {
    activeElement: null,
    getElementById: (id) => els[id] || null,
    createElement: (tag) => mkEl(tag),
    querySelectorAll: (sel) => (sel === "[data-approval-policy]" ? [reqBtn, dirBtn] : []),
  };
  try {
    const state = {
      approvalPolicy: "require_approval",
      currentProjectId: "p1",
      tasks: [{ id: "t1", title: "待验收任务", status: "pending_review", runs: [] }],
      interactions: [],
      approvalFocusTaskId: "",
      telemetry: null,
    };
    const openedChanges = [];
    const statuses = [];
    let refreshed = 0;
    const panel = createInboxPanel({
      state,
      api: async (_m, url, body) => {
        if (url === "/api/approval-policy") return { approvalPolicy: body.approvalPolicy, autoApprovedCount: 1 };
        return { ok: true };
      },
      scopedApi: async () => ({ ok: true }),
      setStatus: (msg) => statuses.push(msg),
      mergeCardController: createMergeCardController({ api: async () => ({ ok: true }) }),
      workbenchReady: Promise.resolve(),
      getReviewPanel: () => ({ openChanges: (id) => openedChanges.push(id), clear() {}, getTaskId: () => "", setTask() {} }),
      getFlowLines: () => ({ scheduleRender() {} }),
      needsCommit: () => false,
      taskLabel: (t) => t.status,
      assigneeDisplayName: () => "未分配",
      openTaskReviewFromBoard: () => {},
      handleTaskMergeSuccess: async () => {},
      refreshInteractions: async () => { refreshed++; },
      refreshProjectData: async () => { refreshed++; },
    });

    panel.renderInbox();
    assert.equal(els["inbox-badge"].textContent, "1");
    assert.equal(els["inbox-badge"].classList.set.has("show"), true);
    assert.equal(reqBtn.attrs["aria-checked"], "true");
    assert.equal(dirBtn.attrs["aria-checked"], "false");
    assert.equal(els["btn-approval-policy-pop"].dataset.policy, "require_approval");

    // 触发切换到直接信任模式
    await dirBtn.listeners.get("click")[0]();
    assert.equal(state.approvalPolicy, "direct_trust");
    assert.equal(dirBtn.attrs["aria-checked"], "true");
    assert.equal(els["btn-approval-policy-pop"].dataset.policy, "direct_trust");
    assert.equal(refreshed, 2);
    assert.match(statuses.at(-1), /直接信任/);

    // 点击 changesButton 委托至 reviewPanel.openChanges
    const cBtn = panel.changesButton("t1");
    assert.equal(cBtn.dataset.changesTask, "t1");
    await cBtn.listeners.get("click")[0]();
    assert.deepEqual(openedChanges, ["t1"]);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
