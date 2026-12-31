import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createApp } from "../server/app.mjs";
import { buildModelAffinity } from "../server/orchestrator/model-affinity.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const members = [
  { id: "mem_alpha", name: "Alpha", kind: "cli" },
  { id: "mem_beta", name: "Beta", kind: "api" },
  { id: "mem_empty", name: "Empty", kind: "gui" },
];

function history(id, memberId, {
  projectId = "prj_a",
  status = "done",
  runs = [{ id: `run_${id}`, clientId: memberId }],
  assignee = memberId,
  rework = 0,
  changedFiles = ["server/example.ts"],
  outOfScopeFiles = [],
} = {}) {
  return {
    id,
    projectId,
    title: id,
    status,
    assignee,
    runs,
    reworkHistory: Array.from({ length: rework }, (_, index) => ({ id: `rework_${index}` })),
    evidence: { changedFiles, outOfScopeFiles },
  };
}

function costLedger(costs) {
  const calls = [];
  return {
    calls,
    getTaskCost(taskId, options) {
      calls.push({ taskId, options });
      const value = costs[taskId];
      if (value === undefined) return { reviewCost: { hasUsage: false } };
      return { reviewCost: { hasUsage: true, totalTokens: value, cost: value / 1000 } };
    },
  };
}

test("画像只聚合已完成真实执行，并正确计算返工、越界、语言模块和有效成本", () => {
  const tasks = [
    history("a1", "mem_alpha", { changedFiles: ["server/a.ts", "web/a.js"] }),
    history("a2", "mem_alpha", { rework: 2, changedFiles: ["server/b.ts"], outOfScopeFiles: ["docs/bad.md"] }),
    history("a3", "mem_alpha", { rework: 1, changedFiles: ["web/c.js"] }),
    history("parent", "mem_alpha", { runs: [] }),
    history("running", "mem_alpha", { status: "running" }),
    history("no_executor", null, { assignee: null, runs: [{ id: "run_none" }] }),
    history("other_project", "mem_alpha", { projectId: "prj_b", rework: 5 }),
  ];
  const ledger = costLedger({ a1: 100, a2: undefined, a3: 0 });
  const result = buildModelAffinity({
    projectId: "prj_a",
    tasks,
    members,
    getTaskCost: ledger.getTaskCost,
  });
  const alpha = result.profiles.find((item) => item.memberId === "mem_alpha");

  assert.equal(alpha.sampleCount, 3);
  assert.equal(alpha.sampleEnough, false);
  assert.equal(alpha.score, null);
  assert.match(alpha.label, /样本不足/);
  assert.match(alpha.label, /3\/5/);
  assert.equal(alpha.firstPassRate, 1 / 3);
  assert.equal(alpha.averageRework, 1);
  assert.equal(alpha.outOfScopeRate, 1 / 3);
  assert.equal(alpha.averageTokens, 50);
  assert.equal(alpha.costSampleCount, 2);
  assert.deepEqual(alpha.topLanguages, [
    { name: "TypeScript", count: 2 },
    { name: "JavaScript", count: 2 },
  ]);
  assert.deepEqual(alpha.topModules[0], { name: "server", count: 2 });
  assert.equal(result.profiles.find((item) => item.memberId === "mem_empty").score, null);
  assert.equal(ledger.calls.length, 3);
  assert.ok(ledger.calls.every((call) => call.options.projectId === "prj_a"));
  assert.ok(ledger.calls.every((call) => call.options.runId.startsWith("run_")));
});

test("样本达到 5 条后按目标语言和模块排序，并返回可核验的推荐依据", () => {
  const tasks = [];
  for (let index = 0; index < 5; index += 1) {
    tasks.push(history(`alpha_${index}`, "mem_alpha", { changedFiles: ["server/a.ts"] }));
    tasks.push(history(`beta_${index}`, "mem_beta", { rework: 1, changedFiles: ["docs/a.py"] }));
  }
  tasks.push({
    id: "target",
    projectId: "prj_a",
    title: "目标",
    status: "ready",
    contract: { allowedPaths: ["server/**/*.ts"] },
  });
  const ledger = costLedger(Object.fromEntries(tasks.filter((task) => task.status === "done").map((task) => [task.id, 100])));
  const result = buildModelAffinity({
    projectId: "prj_a",
    taskId: "target",
    tasks,
    members,
    getTaskCost: ledger.getTaskCost,
  });

  assert.equal(result.minimumSamples, 5);
  assert.equal(result.taskId, "target");
  assert.equal(result.recommendations[0].memberId, "mem_alpha");
  assert.ok(result.recommendations[0].score > result.recommendations[1].score);
  assert.deepEqual(result.recommendations[0].matchedLanguages, ["TypeScript"]);
  assert.deepEqual(result.recommendations[0].matchedModules, ["server"]);
  assert.match(result.recommendations[0].label, /推荐/);
  assert.ok(result.recommendations[0].reasons.some((reason) => /一次通过 100%/.test(reason)));
  assert.ok(result.recommendations[0].reasons.some((reason) => /TypeScript/.test(reason) && /server/.test(reason)));
  assert.ok(result.recommendations.every((item) => item.score !== null || item.memberId === "mem_empty"));
});

test("T46 停用成员保留历史亲和度证据但退出主备推荐，恢复后重新计分", () => {
  const target = {
    id: "target_disable",
    projectId: "prj_a",
    title: "停用推荐目标",
    status: "ready",
    difficulty: 0.8,
    direction: "coding",
    contract: { allowedPaths: ["server/target.ts"] },
  };
  const tasks = [history("alpha_history", "mem_alpha"), target];
  const disabledMembers = members.map(member => member.id === "mem_alpha" ? { ...member, enabled: false } : member);
  const disabled = buildModelAffinity({ projectId: "prj_a", taskId: target.id, tasks, members: disabledMembers });
  const profile = disabled.recommendations.find(item => item.memberId === "mem_alpha");

  assert.equal(profile.enabled, false);
  assert.equal(profile.sampleCount, 1);
  assert.equal(profile.firstPassRate, 1);
  assert.deepEqual(profile.topLanguages, [{ name: "TypeScript", count: 1 }]);
  assert.equal(profile.canRecommend, false);
  assert.equal(profile.score, null);
  assert.match(profile.label, /已停用/);
  assert.doesNotMatch(profile.label, /^推荐/);
  assert.match(profile.reasons[0], /仅保留历史战绩/);
  assert.ok(profile.reasons.every(reason => !/综合匹配/.test(reason)));
  assert.notEqual(disabled.nodeDispatch.recommended.memberId, "mem_alpha");
  assert.notEqual(disabled.nodeDispatch.alternative.memberId, "mem_alpha");

  const restored = buildModelAffinity({ projectId: "prj_a", taskId: target.id, tasks, members });
  const restoredProfile = restored.recommendations.find(item => item.memberId === "mem_alpha");
  assert.equal(restoredProfile.enabled, true);
  assert.equal(restoredProfile.canRecommend, true);
  assert.equal(typeof restoredProfile.score, "number");
  assert.equal(restoredProfile.sampleCount, profile.sampleCount);
});

test("没有路径特征时匹配分保持中性，成本缺失不会被当成零成本优势", () => {
  const tasks = [];
  for (let index = 0; index < 5; index += 1) {
    tasks.push(history(`alpha_${index}`, "mem_alpha"));
    tasks.push(history(`beta_${index}`, "mem_beta"));
  }
  tasks.push({ id: "target", projectId: "prj_a", title: "无路径目标", status: "ready" });
  const costs = Object.fromEntries(tasks.filter((task) => task.id.startsWith("beta_")).map((task) => [task.id, 500]));
  const result = buildModelAffinity({
    projectId: "prj_a",
    taskId: "target",
    tasks,
    members: members.slice(0, 2),
    getTaskCost: costLedger(costs).getTaskCost,
  });

  assert.equal(result.recommendations[0].memberId, "mem_beta");
  assert.equal(result.recommendations[0].averageTokens, 500);
  assert.equal(result.recommendations[1].averageTokens, null);
  assert.equal(result.recommendations[1].costSampleCount, 0);
  assert.equal(result.recommendations[0].score, result.recommendations[1].score);
  assert.ok(result.recommendations.every((item) => !item.matchedLanguages.length && !item.matchedModules.length));
});

async function apiFetch(base, token, method, pathname, body = null) {
  const response = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...(token ? { "x-ps-token": token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, data: await response.json() };
}

test("HTTP 画像接口要求鉴权，校验工程归属，并保留零历史成员", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ps-model-affinity-"));
  const app = createApp({ port: 0, dataDir: path.join(tmpRoot, "data"), dryRunLaunch: true });
  const info = await app.start();
  const base = `http://127.0.0.1:${info.port}`;
  try {
    const otherRoot = path.join(tmpRoot, "other");
    fs.mkdirSync(otherRoot);
    const projectA = await apiFetch(base, info.token, "POST", "/api/projects", { name: "A", rootPath: tmpRoot });
    const projectB = await apiFetch(base, info.token, "POST", "/api/projects", { name: "B", rootPath: otherRoot });
    const projectId = projectA.data.project.id;
    const otherProjectId = projectB.data.project.id;
    const member = await apiFetch(base, info.token, "POST", "/api/members", { name: "NoHistory", kind: "cli", cliCommand: "/bin/echo" });
    const target = await apiFetch(base, info.token, "POST", `/api/projects/${projectId}/tasks`, { title: "推荐目标" });
    const other = await apiFetch(base, info.token, "POST", `/api/projects/${otherProjectId}/tasks`, { title: "其他工程任务" });
    const endpoint = `/api/projects/${projectId}/model-affinity?taskId=${encodeURIComponent(target.data.task.id)}`;

    assert.equal((await apiFetch(base, "", "GET", endpoint)).status, 401);
    const response = await apiFetch(base, info.token, "GET", endpoint);
    assert.equal(response.status, 200);
    assert.equal(response.data.ok, true);
    assert.equal(response.data.projectId, projectId);
    assert.equal(response.data.taskId, target.data.task.id);
    const profile = response.data.recommendations.find((item) => item.memberId === member.data.member.id);
    assert.equal(profile.sampleCount, 0);
    assert.equal(profile.score, null);
    assert.match(profile.label, /样本不足/);

    const crossProject = await apiFetch(base, info.token, "GET", `/api/projects/${projectId}/model-affinity?taskId=${other.data.task.id}`);
    assert.equal(crossProject.status, 404);
    assert.equal((await apiFetch(base, info.token, "GET", `/api/projects/${projectId}/model-affinity?taskId=missing`)).status, 404);
    assert.equal((await apiFetch(base, info.token, "GET", "/api/projects/missing/model-affinity")).status, 404);
  } finally {
    await app.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("前端隐藏推荐分数与样本数，仅用氛围光效提示推荐对象且不自动改派", () => {
  const js = fs.readFileSync(path.join(ROOT, "web", "console", "main.js"), "utf8");
  const interactionsJs = fs.readFileSync(path.join(ROOT, "web", "console", "task-interactions.js"), "utf8");
  const html = fs.readFileSync(path.join(ROOT, "web", "console.html"), "utf8");

  assert.match(js, /modelAffinity/);
  assert.match(js, /function loadModelAffinity/);
  assert.match(js, /function renderModelAffinity/);
  assert.match(js, /model-affinity\?taskId=/);
  assert.match(js, /import\("\/web\/console\/task-interactions\.js"\)/);
  assert.match(js, /createTaskInteractions\([\s\S]*loadModelAffinity/);
  assert.match(interactionsJs, /startTaskDrag[\s\S]*loadModelAffinity\(task\.id\)/);
  assert.match(interactionsJs, /openTaskAiPopover[\s\S]*loadModelAffinity\(task\.id\)/);
  assert.match(js, /affinityRequest/);
  assert.match(js, /\.client-tile\[data-member-id\], \.task-ai-badge\[data-member-id\]/);
  const renderer = js.match(/function renderModelAffinity\([\s\S]*?\n  \}/)?.[0] || "";
  assert.ok(renderer, "应存在独立画像渲染函数");
  assert.match(renderer, /const isRecommended = Boolean\(recommendation\?\.label\.startsWith\("推荐"\)\)/);
  assert.match(renderer, /classList\.toggle\("is-recommended", isRecommended\)/);
  assert.doesNotMatch(renderer, /textContent\s*=\s*(?:profile\.)?(?:label|recommendation\.label)/);
  assert.doesNotMatch(js, /client-affinity|task-ai-affinity/);
  assert.doesNotMatch(interactionsJs, /client-affinity|task-ai-affinity/);
  assert.doesNotMatch(html, /\.client-affinity|\.task-ai-affinity/);
  assert.match(html, /\.client-tile\.is-recommended,\s*\.task-ai-badge\.is-recommended\s*\{[^}]*box-shadow:[^}]*var\(--accent-soft\)/);

  const loader = js.match(/async function loadModelAffinity\([\s\S]*?\n  \}/)?.[0] || "";
  assert.ok(loader, "应存在独立画像加载函数");
  assert.doesNotMatch(loader, /\/assign|\/dispatch|assignTaskToMember/);
});

test("hiddenCard + canonicalMemberId folds companion scores to canonical member without removing backend channels", async () => {
  const { createMemberRegistry } = await import("../server/orchestrator/members.mjs");
  const { createCommandRouter } = await import("../server/orchestrator/router.mjs");
  const vault = { stripSecretsForDisk: (m) => ({ ...m }), hasKey: () => false, setKey: () => ({ keyPreview: "" }), deleteKey: () => {} };
  const members = [
    { id: "mem_agy", name: "Antigravity", kind: "cli", cliCommand: "/Applications/Gemini.app/Contents/Helpers/agy", launchTarget: "/Applications/Gemini.app", hiddenCard: true, canonicalMemberId: "mem_gem" },
    { id: "mem_gem", name: "Gemini", kind: "gui", launchTarget: "/Applications/Gemini.app" },
    { id: "mem_codex", name: "Codex", kind: "cli", cliCommand: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", launchTarget: "/Applications/ChatGPT.app", hiddenCard: true, canonicalMemberId: "mem_gpt" },
    { id: "mem_gpt", name: "ChatGPT", kind: "gui", launchTarget: "/Applications/ChatGPT.app" },
  ];
  const registry = createMemberRegistry({ secretVault: vault, initialMembers: members });
  const router = createCommandRouter({ memberRegistry: registry });

  // 后端通道保留，但 @ 自动补全隐藏 Codex / Antigravity
  assert.ok(registry.get("mem_codex")?.cliCommand.includes("codex"));
  assert.ok(registry.get("mem_agy")?.cliCommand.includes("agy"));
  const ac = router.autocomplete("");
  const names = ac.localClients.map((c) => c.name);
  assert.deepEqual(names, ["Gemini", "ChatGPT"]);

  // 历史战绩与赋分自动归入 ChatGPT 和 Gemini
  const tasks = [
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `t_c_${i}`, projectId: "p1", status: "done", assignee: "mem_codex",
      runs: [{ id: `r_${i}`, clientId: "mem_codex" }], reworkHistory: [], evidence: { changedFiles: ["server/a.mjs"], outOfScopeFiles: [] },
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `t_a_${i}`, projectId: "p1", status: "done", assignee: "mem_agy",
      runs: [{ id: `ra_${i}`, clientId: "mem_agy" }], reworkHistory: [], evidence: { changedFiles: ["web/b.js"], outOfScopeFiles: [] },
    })),
  ];
  const affinity = buildModelAffinity({ projectId: "p1", tasks, members: registry.list() });
  assert.deepEqual(affinity.profiles.map((p) => p.memberName).sort(), ["ChatGPT", "Gemini"]);
  assert.equal(affinity.profiles.find((p) => p.memberId === "mem_gpt").sampleCount, 5);
  assert.equal(affinity.profiles.find((p) => p.memberId === "mem_gem").sampleCount, 5);
  assert.ok(affinity.profiles.find((p) => p.memberId === "mem_gpt").score > 0);
});
