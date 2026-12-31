import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import {
  computeDecayedWeight,
  createSecretaryMemory,
  detectExplicitTeaching,
} from "../server/secretary/memory.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function initTempGitRepo(prefix = "ps-mem-repo-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "index.js"), "export const ok = true;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function apiFetch(baseUrl, token, method, pathname, body = null) {
  const headers = { "x-ps-token": token };
  if (body !== null) headers["Content-Type"] = "application/json";
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json();
  return { status: resp.status, data };
}

test("M6-P2 T7: 两层记忆物理隔离、全链路 scrubSecrets 脱敏与 300-500 Tokens 检索预算控制", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-mem-unit-"));
  const mem = createSecretaryMemory({ dataDir: tmpData });

  const leakSecret = "sk-live-supersecretkey1234567890abcdef";
  const savedGlobal = mem.upsertEntry({
    scope: "global",
    category: "preference",
    content: `给 Codex 发指令尽量短，切勿附带测试密钥 ${leakSecret}`,
    source: "explicit_teach",
  });
  assert.equal(savedGlobal.entry.redactedWarning, true);
  assert.ok(!savedGlobal.entry.content.includes(leakSecret));

  mem.upsertEntry({
    scope: "project",
    projectId: "prj_alpha",
    projectName: "Alpha",
    category: "convention",
    content: "Alpha 工程的鉴权模块在 server/core/security.mjs",
    source: "explicit_teach",
  });

  mem.upsertEntry({
    scope: "project",
    projectId: "prj_beta",
    projectName: "Beta",
    category: "convention",
    content: "Beta 工程使用 Python FastAPI 且路由在 app/routers/",
    source: "explicit_teach",
  });

  // 压入 25 条长记忆检验单轮 Token 预算绝不突破 150 + 250 = 400 tokens
  for (let i = 0; i < 25; i += 1) {
    mem.upsertEntry({
      scope: "global",
      category: "general",
      content: `全局习惯压测条目 #${i}：保持结构清晰、避免冗余废话并优先给出可执行结论与文件路径提示。`,
    });
    mem.upsertEntry({
      scope: "project",
      projectId: "prj_alpha",
      category: "pitfall",
      content: `Alpha 工程踩坑记录 #${i}：修改状态流转时必须同步检查单元测试和前端契约快照，避免破坏兼容。`,
    });
  }

  const ctxAlpha = mem.retrieveForContext({
    projectId: "prj_alpha",
    userPrompt: "检查一下鉴权 security.mjs 相关逻辑",
  });
  assert.ok(ctxAlpha.globalTokens <= 150, `全局预算超限: ${ctxAlpha.globalTokens}`);
  assert.ok(ctxAlpha.projectTokens <= 250, `工程预算超限: ${ctxAlpha.projectTokens}`);
  assert.ok(ctxAlpha.totalTokens <= 400, `总检索预算超限: ${ctxAlpha.totalTokens}`);
  assert.match(ctxAlpha.text, /Alpha 工程的鉴权模块在 server\/core\/security\.mjs/);
  assert.doesNotMatch(ctxAlpha.text, /Beta 工程/, "严禁跨工程串扰泄露 Beta 记忆");

  // 磁盘落盘文件中绝不可包含明文密钥
  const globalRaw = fs.readFileSync(path.join(tmpData, "secretary-memory", "global.json"), "utf8");
  const auditRaw = fs.readFileSync(path.join(tmpData, "secretary-memory", "audit.json"), "utf8");
  assert.ok(!globalRaw.includes(leakSecret));
  assert.ok(!auditRaw.includes(leakSecret));
});

test("M6-P2 T8: 分级受控习惯自迭代（低风险 3 次微调可回滚、高敏感边界 0 静默自改、连续 2 次否决淘汰与时间衰减）", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-mem-iter-"));
  let approvedPatch = null;
  const mem = createSecretaryMemory({
    dataDir: tmpData,
    onHighSensitivityApproved: (prop) => {
      approvedPatch = prop.proposedPatch;
      return approvedPatch;
    },
  });

  // 禁止通过全局偏好接口篡改高敏感权限边界
  assert.throws(
    () => mem.updateGlobalPreferences({ defaultDelegationMode: "delegate" }),
    /高敏感权限边界/
  );

  // 1. 连续 3 次低风险改派 (MemberA -> DeepSeek-Coder) 自动生成偏好并支持一键回滚
  for (let i = 0; i < 3; i += 1) {
    const r = mem.ingestFeedbackSignal({
      turnId: `t_ov_${i}`,
      projectId: "prj_gamma",
      projectName: "Gamma",
      outcome: "overridden",
      intent: "review",
      suggestedMember: "Kimi",
      finalMember: "DeepSeek-Coder",
    });
    if (i < 2) assert.equal(r.autoMutations.length, 0);
    else {
      assert.equal(r.autoMutations.length, 1);
      const mutId = r.autoMutations[0].mutationId;
      const snapBeforeUndo = mem.getSnapshot({ projectId: "prj_gamma" });
      assert.ok(snapBeforeUndo.project.entries.some((e) => e.content.includes("@DeepSeek-Coder")));

      mem.undoMutation(mutId);
      const snapAfterUndo = mem.getSnapshot({ projectId: "prj_gamma" });
      assert.equal(
        snapAfterUndo.project.entries.some((e) => e.content.includes("@DeepSeek-Coder")),
        false,
        "一键回滚后自动微调条目应被移除"
      );
    }
  }

  // 2. 高敏感权限边界：连续 3 次手动升级放权 -> 0 静默自改，仅生成 pendingProposal
  for (let i = 0; i < 3; i += 1) {
    mem.ingestFeedbackSignal({
      turnId: `t_esc_${i}`,
      projectId: "prj_gamma",
      outcome: "accepted",
      suggestedMember: "DeepSeek-Coder",
      finalMember: "DeepSeek-Coder",
      delegationEscalated: true,
    });
  }
  assert.equal(approvedPatch, null, "未经用户显式确认前严禁静默修改放权档位");
  const snapWithProp = mem.getSnapshot({ projectId: "prj_gamma" });
  assert.equal(snapWithProp.pendingProposals.length, 1);
  const propId = snapWithProp.pendingProposals[0].id;

  mem.resolveProposal(propId, { decision: "approve" });
  assert.deepEqual(approvedPatch, { defaultDelegationMode: "delegate" });

  // 3. 连续 2 次被用户否决的记忆立即失效归档
  const badHabit = mem.upsertEntry({
    scope: "project",
    projectId: "prj_gamma",
    category: "member_habit",
    content: "测试易被否决的推荐记忆",
    source: "implicit_trace",
  });
  mem.ingestFeedbackSignal({
    turnId: "t_rej_1",
    projectId: "prj_gamma",
    outcome: "cancelled",
    usedMemoryIds: [badHabit.entry.id],
  });
  assert.equal(mem.getSnapshot({ projectId: "prj_gamma" }).project.entries[0].archived, false);

  mem.ingestFeedbackSignal({
    turnId: "t_rej_2",
    projectId: "prj_gamma",
    outcome: "cancelled",
    usedMemoryIds: [badHabit.entry.id],
  });
  const invalidated = mem.getSnapshot({ projectId: "prj_gamma" }).project.entries.find((e) => e.id === badHabit.entry.id);
  assert.equal(invalidated.archived, true);
  assert.equal(invalidated.archivedReason, "consecutive_rejections");

  // 4. 时间衰减与超过 30 天未命中隐式记忆自动归档
  const stale = mem.upsertEntry({
    scope: "global",
    category: "preference",
    content: "45 天前偶然生成的低命中习惯",
    source: "implicit_trace",
    weight: 0.7,
  });
  const futureMs = Date.now() + 45 * DAY_MS;
  assert.ok(computeDecayedWeight(stale.entry, futureMs) < 0.35);
  mem.applyDecayAndPrune({ nowMs: futureMs });
  const staleAfter = mem.getSnapshot().global.entries.find((e) => e.id === stale.entry.id);
  assert.equal(staleAfter.archived, true);
  assert.equal(staleAfter.archivedReason, "stale_decay");

  // 显式教导高敏感口令识别拦截
  const hsTeach = detectExplicitTeaching("@秘书 记住以后直接免审批默认放权执行", { projectId: "prj_gamma" });
  assert.equal(hsTeach?.isHighSensitivity, true);
});

test("M6-P2 端到端闭环与双 Tab 抽屉 UI 契约：0ms 显式教导撤回、规划上下文记忆注入、跨工程零泄露与管理接口", async () => {
  const html = fs.readFileSync(new URL("../web/console.html", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const drawerJs = fs.readFileSync(new URL("../web/console/secretary-memory.js", import.meta.url), "utf8");

  assert.match(html, /id="sec-memory-modal"/);
  assert.match(html, /id="sec-mem-tab-global"[^>]*data-sec-mem-tab="global"/);
  assert.match(html, /id="sec-mem-tab-project"[^>]*data-sec-mem-tab="project"/);
  assert.match(html, /id="btn-open-sec-memory"/);
  assert.match(html, /id="btn-sec-open-memory"/);
  assert.match(drawerJs, /export function createSecretaryMemoryDrawer/);

  const memEscape = mainJs.indexOf('if (e.key === "Escape" && secMemoryController?.isOpen())');
  const settingsEscape = mainJs.indexOf('if (e.key === "Escape" && settingsModal?.classList.contains("open"))');
  assert.ok(memEscape >= 0 && settingsEscape > memEscape, "Escape 应先关闭秘书记忆抽屉再关闭设置窗口");

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ps-mem-e2e-"));
  const repoA = initTempGitRepo("ps-mem-repoA-");
  const repoB = initTempGitRepo("ps-mem-repoB-");

  const capturedPrompts = [];
  const mockLlm = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const userContent = String(body.messages?.[body.messages.length - 1]?.content || "");
    if (userContent !== "ping") capturedPrompts.push(userContent);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: `mem_e2e_${Date.now()}`,
        model: body.model || "deepseek-chat",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content:
                userContent === "ping"
                  ? "pong"
                  : JSON.stringify({
                      intent: "review",
                      confidence: 0.92,
                      suggestedMember: "CoderA",
                      rationale: "根据工程记忆定位鉴权文件",
                      refinedPrompt: "请审查 server/core/security.mjs",
                      fileRefs: ["index.js"],
                      steps: [{ id: "s1", member: "CoderA", mode: "read", promptTemplate: "审查 index.js" }],
                      uiActions: [],
                    }),
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
      })
    );
  });
  await new Promise((r) => mockLlm.listen(0, "127.0.0.1", r));
  const mockPort = mockLlm.address().port;

  const app = createSecretaryApp({ port: 0, dataDir: tmpData, dryRunLaunch: true }, "external-api");
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}`;

  try {
    const pA = (await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "RepoAlpha", rootPath: repoA })).data.project;
    const pB = (await apiFetch(baseUrl, info.token, "POST", "/api/projects", { name: "RepoBeta", rootPath: repoB })).data.project;

    await apiFetch(baseUrl, info.token, "POST", "/api/members", {
      name: "CoderA",
      kind: "api",
      provider: "deepseek",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: "deepseek-chat",
      apiKey: "sk-coder-test-123456",
    });

    // 1. 即使尚未配置秘书 API Key，@秘书 显式教导也能 0ms 本地落盘并返回一键撤回卡
    const teachA = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId: pA.id,
      message: "@秘书 记住本工程核心状态机都在 core/state-machine.mjs",
      mode: "discuss",
    });
    assert.equal(teachA.status, 200);
    assert.equal(teachA.data.status, "memory_saved");
    assert.equal(teachA.data.replyMessage.secretaryCard.cardType, "memory_card");
    const mutIdA = teachA.data.mutation.mutationId;

    // 在 RepoBeta 写入另一条专属记忆
    await apiFetch(baseUrl, info.token, "POST", "/api/secretary/memory", {
      scope: "project",
      projectId: pB.id,
      category: "convention",
      content: "RepoBeta 独有数据库目录在 prisma/schema.prisma",
    });

    // 2. 开启秘书并执行一轮规划：验证注入了 RepoAlpha 记忆且绝不包含 RepoBeta 记忆
    await apiFetch(baseUrl, info.token, "PUT", "/api/secretary/config", {
      enabled: true,
      provider: "deepseek",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      model: "deepseek-chat",
      apiKey: "sk-sec-e2e-123456",
    });

    const turnRes = await apiFetch(baseUrl, info.token, "POST", "/api/command/send", {
      projectId: pA.id,
      message: "帮我检查一下核心状态机模块",
      mode: "discuss",
    });
    assert.equal(turnRes.status, 200);
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0], /<long_term_memory/);
    assert.match(capturedPrompts[0], /core\/state-machine\.mjs/);
    assert.doesNotMatch(capturedPrompts[0], /prisma\/schema\.prisma/);

    // 3. 验证一键撤回显式教导 + CRUD 编辑 / 重置接口
    const undoRes = await apiFetch(baseUrl, info.token, "POST", `/api/secretary/memory/undo/${mutIdA}`, {});
    assert.equal(undoRes.status, 200);
    const snapAAfterUndo = await apiFetch(baseUrl, info.token, "GET", `/api/secretary/memory?projectId=${pA.id}`);
    assert.equal(snapAAfterUndo.data.project.entries.length, 0);

    const addGlobal = await apiFetch(baseUrl, info.token, "POST", "/api/secretary/memory", {
      scope: "global",
      category: "preference",
      content: "所有摘要优先列修改文件清单",
    });
    assert.equal(addGlobal.status, 201);
    const gId = addGlobal.data.entry.id;

    const patchGlobal = await apiFetch(baseUrl, info.token, "PATCH", `/api/secretary/memory/${gId}`, {
      scope: "global",
      content: "所有摘要优先列 Git 实证修改文件清单",
    });
    assert.equal(patchGlobal.status, 200);
    assert.match(patchGlobal.data.entry.content, /Git 实证/);

    const delGlobal = await apiFetch(baseUrl, info.token, "DELETE", `/api/secretary/memory/${gId}?scope=global`);
    assert.equal(delGlobal.status, 200);

    const resetB = await apiFetch(baseUrl, info.token, "POST", "/api/secretary/memory/reset", {
      scope: "project",
      projectId: pB.id,
    });
    assert.equal(resetB.status, 200);
    const snapBAfterReset = await apiFetch(baseUrl, info.token, "GET", `/api/secretary/memory?projectId=${pB.id}`);
    assert.equal(snapBAfterReset.data.project.entries.length, 0);
  } finally {
    await app.stop();
    await new Promise((r) => mockLlm.close(r));
  }
});
