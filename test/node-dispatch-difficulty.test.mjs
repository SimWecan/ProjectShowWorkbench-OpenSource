import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWorkspacePrompt,
  parseProjectTreeOutput,
  renderProjectTreeHtml,
  normalizeTaskDifficulty,
  normalizeTaskDirection,
} from "../server/orchestrator/project-tree.mjs";
import { buildModelAffinity } from "../server/orchestrator/model-affinity.mjs";
import { buildSecretaryPlanningPrompts } from "../server/secretary/context.mjs";

test("buildWorkspacePrompt embeds external difficulty and direction requirements for tree generation", () => {
  const prompt = buildWorkspacePrompt({
    project: { id: "prj_1", name: "Demo", rootPath: "/tmp/demo" },
    mode: "discuss",
    treeIntent: { keyword: "任务树", action: "generate", wantsHtml: true },
    userBody: "请生成项目任务树",
  });
  assert.match(prompt.systemPrompt, /"difficulty":\s*0\.65/);
  assert.match(prompt.systemPrompt, /"direction":\s*"coding"/);
  assert.match(prompt.systemPrompt, /外部模型/);
  assert.match(prompt.systemPrompt, /内嵌助手不会自行估算/);
});

test("parseProjectTreeOutput and renderProjectTreeHtml preserve external difficulty/direction and keep omitted difficulty null", () => {
  const raw = [
    "```json",
    JSON.stringify({
      mode: "replace",
      summary: "带外部难度的任务树",
      tasks: [
        { id: "tsk_p", parentId: null, title: "核心架构阶段", status: "ready", goal: "统筹" },
        {
          id: "tsk_hard",
          parentId: "tsk_p",
          title: "多分支合并冲突仲裁",
          status: "ready",
          difficulty: 0.88,
          direction: "refactor",
          goal: "重构合并检测",
        },
        {
          id: "tsk_none",
          parentId: "tsk_p",
          title: "历史无难度任务",
          status: "ready",
          goal: "保持无难度回退",
        },
      ],
    }),
    "```",
  ].join("\n");

  const parsed = parseProjectTreeOutput(raw);
  assert.equal(parsed.ok, true);
  const hard = parsed.tasks.find((t) => t.id === "tsk_hard");
  const none = parsed.tasks.find((t) => t.id === "tsk_none");
  assert.equal(hard.difficulty, 0.88);
  assert.equal(hard.direction, "refactor");
  assert.equal(none.difficulty, null);
  assert.equal(none.direction, null);
  assert.equal(normalizeTaskDifficulty(0), null);
  assert.equal(normalizeTaskDifficulty(1.5), null);
  assert.equal(normalizeTaskDirection("unknown_dir"), null);

  const html = renderProjectTreeHtml({
    project: { id: "prj_1", name: "Demo" },
    tasks: parsed.tasks,
  });
  assert.match(html, /data-difficulty="0\.88"/);
  assert.match(html, /data-direction="refactor"/);

  const roundtrip = parseProjectTreeOutput(html);
  assert.equal(roundtrip.ok, true);
  assert.equal(roundtrip.tasks.find((t) => t.id === "tsk_hard").difficulty, 0.88);
  assert.equal(roundtrip.tasks.find((t) => t.id === "tsk_hard").direction, "refactor");
  assert.equal(roundtrip.tasks.find((t) => t.id === "tsk_none").difficulty, null);
});

test("buildModelAffinity routes high vs low external difficulty + direction and strictly falls back when difficulty is absent", () => {
  const members = [
    {
      id: "m_flagship",
      name: "Flagship",
      kind: "cli",
      modelKnowledge: {
        priceIndex: 9,
        quotaAbundance: 30,
        capabilities: { refactor: 9.6, coding: 9.4, writing: 8.8 },
      },
    },
    {
      id: "m_budget",
      name: "Budget",
      kind: "api",
      modelKnowledge: {
        priceIndex: 1.5,
        quotaAbundance: 95,
        capabilities: { refactor: 6.0, coding: 7.2, writing: 8.2 },
      },
    },
  ];

  // 1. High external difficulty + refactor -> Flagship wins even with 0 historical samples
  const highRes = buildModelAffinity({
    projectId: "prj_1",
    taskId: "tsk_high",
    members,
    tasks: [
      { id: "tsk_high", projectId: "prj_1", title: "跨模块内核重构", difficulty: 0.92, direction: "refactor", status: "ready", runs: [] },
    ],
  });
  assert.equal(highRes.difficultySource, "external_tree");
  assert.equal(highRes.scoringMode, "difficulty_and_direction");
  assert.equal(highRes.recommendations[0].memberId, "m_flagship");
  assert.match(highRes.recommendations[0].label, /^推荐/);

  // 2. Low external difficulty + writing -> Budget wins on cost/quota efficiency
  const lowRes = buildModelAffinity({
    projectId: "prj_1",
    taskId: "tsk_low",
    members,
    tasks: [
      { id: "tsk_low", projectId: "prj_1", title: "补充接口注释", difficulty: 0.18, direction: "writing", status: "ready", runs: [] },
    ],
  });
  assert.equal(lowRes.difficultySource, "external_tree");
  assert.equal(lowRes.scoringMode, "difficulty_and_direction");
  assert.equal(lowRes.recommendations[0].memberId, "m_budget");
  assert.match(lowRes.recommendations[0].label, /^推荐/);

  // 3. Absent difficulty -> strict fallback to weight_only_no_difficulty (no prior score invented)
  const absentRes = buildModelAffinity({
    projectId: "prj_1",
    taskId: "tsk_absent",
    members,
    tasks: [
      { id: "tsk_absent", projectId: "prj_1", title: "未写入难度的复杂标题任务", status: "ready", runs: [] },
    ],
  });
  assert.equal(absentRes.difficultySource, "absent");
  assert.equal(absentRes.taskDifficulty, null);
  assert.equal(absentRes.scoringMode, "weight_only_no_difficulty");
  assert.equal(absentRes.recommendations[0].score, null);
  assert.match(absentRes.recommendations[0].label, /^样本不足/);
});

test("buildSecretaryPlanningPrompts passes difficultySource and enforces anti-fabrication rule", () => {
  const { systemPrompt, userContent } = buildSecretaryPlanningPrompts({
    userPrompt: "帮我推荐这个任务的执行成员",
    project: { id: "prj_1", name: "Demo", rootPath: "/tmp/demo" },
    tasks: [
      { id: "tsk_ext", projectId: "prj_1", title: "外部标难任务", status: "ready", difficulty: 0.85, direction: "debugging", runs: [], contract: { goal: "修 bug" } },
      { id: "tsk_no", projectId: "prj_1", title: "无难度任务", status: "ready", runs: [], contract: { goal: "常规改动" } },
    ],
    members: [],
  });
  assert.match(systemPrompt, /严禁自行推断或编造任务难度分/);
  assert.match(userContent, /"difficultySource":"external_tree"/);
  assert.match(userContent, /"difficultySource":"absent"/);
  assert.match(userContent, /"difficulty":0\.85/);
});
