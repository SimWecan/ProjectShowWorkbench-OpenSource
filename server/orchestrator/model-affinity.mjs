/**
 * model-affinity.mjs — 从真实任务档案聚合执行者战绩，并生成可解释的派单参考。
 * 推荐只提供排序与事实依据，不执行任务分配或派工。
 */

export const MINIMUM_AFFINITY_SAMPLES = 5;

const LANGUAGE_BY_EXTENSION = new Map(Object.entries({
  js: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  jsx: "JavaScript",
  ts: "TypeScript",
  mts: "TypeScript",
  cts: "TypeScript",
  tsx: "TypeScript",
  py: "Python",
  rb: "Ruby",
  go: "Go",
  rs: "Rust",
  java: "Java",
  kt: "Kotlin",
  swift: "Swift",
  cpp: "C++",
  cc: "C++",
  cxx: "C++",
  c: "C",
  h: "C/C++",
  hpp: "C++",
  cs: "C#",
  php: "PHP",
  html: "HTML",
  htm: "HTML",
  css: "CSS",
  scss: "SCSS",
  vue: "Vue",
  svelte: "Svelte",
  sql: "SQL",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  md: "Markdown",
}));

function cleanPath(value) {
  return String(value || "").trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function languageOf(filePath) {
  const match = cleanPath(filePath).match(/\.([A-Za-z0-9]+)$/);
  return match ? LANGUAGE_BY_EXTENSION.get(match[1].toLowerCase()) || null : null;
}

function moduleOf(filePath) {
  const parts = cleanPath(filePath).split("/").filter(Boolean);
  if (!parts.length) return null;
  const first = parts[0];
  if (first.includes("*") || first === ".") return "根目录";
  if (parts.length === 1 || /\.[A-Za-z0-9]+$/.test(first)) return "根目录";
  return first;
}

function addCount(map, name) {
  if (!name) return;
  map.set(name, (map.get(name) || 0) + 1);
}

function topCounts(map, limit = 3) {
  return [...map.entries()]
    .map(([name, count], index) => ({ name, count, index }))
    .sort((a, b) => b.count - a.count || a.index - b.index)
    .slice(0, limit)
    .map(({ name, count }) => ({ name, count }));
}

function resolveMember(task, membersById, membersByName) {
  const run = task.runs.at(-1);
  const references = [run?.clientId, task.assigneeRef?.id, task.assignee];
  for (const reference of references) {
    const key = String(reference || "").trim().replace(/^@/, "");
    if (!key) continue;
    const member = membersById.get(key) || membersByName.get(key.toLowerCase());
    if (member) return member;
  }
  return null;
}

function targetFeatures(task) {
  if (!task) return { languages: new Set(), modules: new Set() };
  const paths = [
    ...(Array.isArray(task.evidence?.changedFiles) ? task.evidence.changedFiles : []),
    ...(Array.isArray(task.contract?.allowedPaths) ? task.contract.allowedPaths : []),
    ...(Array.isArray(task.contract?.contextFiles) ? task.contract.contextFiles : []),
  ];
  const languages = new Set(paths.map(languageOf).filter(Boolean));
  const modules = new Set(paths.map(moduleOf).filter(Boolean));
  return { languages, modules };
}

function roundedScore(value) {
  return Math.round(value * 10) / 10;
}

function percent(value) {
  return `${Math.round(value * 1000) / 10}%`;
}

function buildReasons(profile, matchedLanguages, matchedModules, hasTargetFeatures) {
  const reasons = [
    `一次通过 ${percent(profile.firstPassRate)}（${profile.firstPassCount}/${profile.sampleCount}）`,
    `平均返工 ${Math.round(profile.averageRework * 10) / 10} 次，任务越界率 ${percent(profile.outOfScopeRate)}`,
  ];
  if (matchedLanguages.length || matchedModules.length) {
    reasons.push(`匹配 ${[...matchedLanguages, ...matchedModules].join("、")}`);
  } else if (hasTargetFeatures) {
    reasons.push("历史变更未匹配本任务的语言或模块");
  } else {
    reasons.push("本任务暂无路径特征，语言与模块匹配按中性计");
  }
  if (profile.averageTokens === null) reasons.push("暂无有效 Token 成本样本");
  else reasons.push(`平均 ${Math.round(profile.averageTokens)} tokens/任务（${profile.costSampleCount} 条成本样本）`);
  return reasons;
}

function compareRecommendations(a, b) {
  if (a.sampleEnough !== b.sampleEnough) return a.sampleEnough ? -1 : 1;
  if (a.score !== b.score) {
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  }
  const aTokens = a.averageTokens ?? Number.POSITIVE_INFINITY;
  const bTokens = b.averageTokens ?? Number.POSITIVE_INFINITY;
  if (aTokens !== bTokens) return aTokens - bTokens;
  return b.sampleCount - a.sampleCount || a.memberName.localeCompare(b.memberName, "zh-CN");
}

export function buildModelAffinity({
  projectId,
  taskId = "",
  tasks = [],
  members = [],
  getTaskCost = () => null,
  minimumSamples = MINIMUM_AFFINITY_SAMPLES,
} = {}) {
  const executableMembers = members.filter((member) => member?.id && member.kind !== "mcp");
  const membersById = new Map(executableMembers.map((member) => [member.id, member]));
  const membersByName = new Map(executableMembers.map((member) => [String(member.name).toLowerCase(), member]));
  const target = tasks.find((task) => task.id === taskId && task.projectId === projectId) || null;
  const features = targetFeatures(target);
  const histories = new Map(executableMembers.map((member) => [member.id, []]));

  for (const task of tasks) {
    if (task.projectId !== projectId || task.id === taskId || task.status !== "done") continue;
    if (!Array.isArray(task.runs) || !task.runs.length) continue;
    const member = resolveMember(task, membersById, membersByName);
    if (!member) continue;
    histories.get(member.id).push(task);
  }

  const profiles = executableMembers.map((member) => {
    const records = histories.get(member.id);
    const sampleCount = records.length;
    const languageCounts = new Map();
    const moduleCounts = new Map();
    let firstPassCount = 0;
    let reworkTotal = 0;
    let outOfScopeCount = 0;
    let tokenTotal = 0;
    let costSampleCount = 0;

    for (const task of records) {
      const reworkCount = Array.isArray(task.reworkHistory) ? task.reworkHistory.length : 0;
      if (reworkCount === 0) firstPassCount += 1;
      reworkTotal += reworkCount;
      if (Array.isArray(task.evidence?.outOfScopeFiles) && task.evidence.outOfScopeFiles.length) outOfScopeCount += 1;
      for (const filePath of Array.isArray(task.evidence?.changedFiles) ? task.evidence.changedFiles : []) {
        addCount(languageCounts, languageOf(filePath));
        addCount(moduleCounts, moduleOf(filePath));
      }
      let reviewCost = null;
      try {
        reviewCost = getTaskCost(task.id, { projectId, runId: task.runs.at(-1)?.id })?.reviewCost || null;
      } catch {
        reviewCost = null;
      }
      if (reviewCost?.hasUsage) {
        const tokens = Number(reviewCost.totalTokens);
        if (Number.isFinite(tokens) && tokens >= 0) {
          tokenTotal += tokens;
          costSampleCount += 1;
        }
      }
    }

    const firstPassRate = sampleCount ? firstPassCount / sampleCount : 0;
    const averageRework = sampleCount ? reworkTotal / sampleCount : 0;
    const outOfScopeRate = sampleCount ? outOfScopeCount / sampleCount : 0;
    const languages = new Set(languageCounts.keys());
    const modules = new Set(moduleCounts.keys());
    const matchedLanguages = [...features.languages].filter((name) => languages.has(name));
    const matchedModules = [...features.modules].filter((name) => modules.has(name));
    const dimensions = Number(features.languages.size > 0) + Number(features.modules.size > 0);
    const fit = dimensions
      ? ((features.languages.size ? matchedLanguages.length / features.languages.size : 0)
        + (features.modules.size ? matchedModules.length / features.modules.size : 0)) / dimensions
      : 0.5;
    const sampleEnough = sampleCount >= minimumSamples;
    const score = sampleEnough
      ? roundedScore(100 * (0.4 * firstPassRate + 0.2 * (1 - outOfScopeRate) + 0.15 / (1 + averageRework) + 0.25 * fit))
      : null;
    const profile = {
      memberId: member.id,
      memberName: member.name,
      sampleCount,
      sampleEnough,
      score,
      firstPassCount,
      firstPassRate,
      averageRework,
      outOfScopeRate,
      averageTokens: costSampleCount ? tokenTotal / costSampleCount : null,
      costSampleCount,
      topLanguages: topCounts(languageCounts),
      topModules: topCounts(moduleCounts),
      matchedLanguages,
      matchedModules,
      label: sampleEnough ? `可比较 · ${score} 分 · N=${sampleCount}` : `样本不足 · N=${sampleCount}/${minimumSamples}`,
      reasons: [],
    };
    profile.reasons = buildReasons(profile, matchedLanguages, matchedModules, dimensions > 0);
    return profile;
  });

  const recommendations = [...profiles].sort(compareRecommendations).map((profile, index) => ({
    ...profile,
    label: profile.sampleEnough && index === 0
      ? `推荐 · ${profile.score} 分 · N=${profile.sampleCount}`
      : profile.label,
  }));

  return {
    projectId,
    taskId: taskId || null,
    minimumSamples,
    profiles,
    recommendations,
  };
}
