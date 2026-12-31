/**
 * model-affinity.mjs — 从真实任务档案聚合执行者战绩，并生成可解释的派单参考。
 * 推荐只提供排序与事实依据，不执行任务分配或派工。
 * 规则：仅当外部模型在任务树中显式写入 difficulty 时启用难度与方向联合加权；
 * 若未写入（null），严格回退为不含难度赋分的原始权重推荐，绝不自行估算难度。
 */

import { taskScoring } from "./project-tree.mjs";
import { scoreDispatchMember, formatNodeDispatch } from "../secretary/dispatch-engine.mjs";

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

function resolveMember(task, membersById, membersByName, canonicalById = null) {
  const run = task.runs.at(-1);
  const references = [run?.clientId, task.assigneeRef?.id, task.assignee];
  for (const reference of references) {
    const key = String(reference || "").trim().replace(/^@/, "");
    if (!key) continue;
    const member = membersById.get(key) || membersByName.get(key.toLowerCase());
    if (member) return canonicalById?.get(member.id) || member;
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

function formatQuotaRecoverAt(iso) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildReasons(profile, matchedLanguages, matchedModules, hasTargetFeatures, difficultyMeta = null, quotaMeta = null) {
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
  if (difficultyMeta) {
    const dirPart = difficultyMeta.taskDirection ? ` / 方向 ${difficultyMeta.taskDirection}` : "";
    reasons.push(`外部任务树难度 ${difficultyMeta.taskDifficulty}${dirPart}，能力与成本综合匹配 ${roundedScore(difficultyMeta.fitUnit * 100)} 分`);
  }
  if (quotaMeta?.active) {
    const until = quotaMeta.recoverAt ? `（预计 ${formatQuotaRecoverAt(quotaMeta.recoverAt)} 自动复原）` : "";
    if (quotaMeta.status === "ample") reasons.push(`人工反馈实时额度充裕，已优先加权调度${until}`);
    else if (quotaMeta.status === "tight") reasons.push(`人工反馈实时额度紧张，已降权避让${until}`);
    else if (quotaMeta.status === "exhausted") reasons.push(`人工反馈实时额度已耗尽，已自动避让${until}`);
  }
  return reasons;
}

function compareRecommendations(a, b) {
  const aReady = a.canRecommend ?? a.sampleEnough;
  const bReady = b.canRecommend ?? b.sampleEnough;
  if (aReady !== bReady) return aReady ? -1 : 1;
  const aAvoid = Boolean(a.quotaAvoided);
  const bAvoid = Boolean(b.quotaAvoided);
  if (aAvoid !== bAvoid) return aAvoid ? 1 : -1;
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
  now = Date.now(),
  profile: behavior,
} = {}) {
  const executableMembers = members.filter((member) => member?.id && member.kind !== "mcp")
    .sort((a, b) => a.id.localeCompare(b.id));
  const membersById = new Map(executableMembers.map((member) => [member.id, member]));
  const membersByName = new Map(executableMembers.map((member) => [String(member.name).toLowerCase(), member]));
  const canonicalById = new Map();
  const companionKnowledgeById = new Map();
  for (const member of executableMembers) {
    let target = member;
    const seen = new Set([member.id]);
    while (target.canonicalMemberId && membersById.has(target.canonicalMemberId) && !seen.has(target.canonicalMemberId)) {
      seen.add(target.canonicalMemberId);
      target = membersById.get(target.canonicalMemberId);
    }
    canonicalById.set(member.id, target);
    if (target.id !== member.id && member.modelKnowledge && !target.modelKnowledge && !companionKnowledgeById.has(target.id)) {
      companionKnowledgeById.set(target.id, member.modelKnowledge);
    }
  }
  const visibleMembers = executableMembers.filter((member) => !member.hiddenCard);
  const target = tasks.find((task) => task.id === taskId && task.projectId === projectId) || null;
  const features = targetFeatures(target);
  const scoring = taskScoring(target || {});
  const { taskDifficulty, taskDirection, difficultySource, scoringMode } = scoring;
  const options = new Map();
  const histories = new Map(visibleMembers.map((member) => [member.id, []]));

  for (const task of tasks) {
    if (task.projectId !== projectId || task.id === taskId || task.status !== "done") continue;
    if (!Array.isArray(task.runs) || !task.runs.length) continue;
    const member = resolveMember(task, membersById, membersByName, canonicalById);
    if (!member || !histories.has(member.id)) continue;
    histories.get(member.id).push(task);
  }

  const profiles = visibleMembers.map((member) => {
    const scoringMember = !member.modelKnowledge && companionKnowledgeById.has(member.id)
      ? { ...member, modelKnowledge: companionKnowledgeById.get(member.id) }
      : member;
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
    const baseUnitScore = 0.4 * firstPassRate + 0.2 * (1 - outOfScopeRate) + 0.15 / (1 + averageRework) + 0.25 * fit;

    const ranked = scoreDispatchMember({
      ...scoringMember, ...(sampleEnough ? { affinityScore: 100 * baseUnitScore } : {}),
    }, { ...scoring, profile: behavior, now });
    const { quota: quotaMeta, eligible } = ranked.policy;
    const quotaStatus = quotaMeta.status;
    const quotaAdjustment = ranked.adjustment;
    const quotaAvoided = ranked.policy.remaining === 0;
    const hasEvidence = sampleEnough || !scoring.fallbackApplied || Number.isFinite(member.weight);
    const disabled = member.enabled === false;
    const canRecommend = !disabled && eligible && hasEvidence;
    const score = !disabled && hasEvidence ? roundedScore(ranked.score) : null;
    const difficultyDirectionFit = disabled || ranked.fit === null ? null : roundedScore(ranked.fit * 100);
    const difficultyMeta = disabled || ranked.fit === null ? null : { taskDifficulty, taskDirection, fitUnit: ranked.fit };
    if (!disabled && eligible) options.set(member.id, ranked);

    const label = disabled
      ? `已停用 · 历史样本 N=${sampleCount}`
      : quotaAvoided
      ? `额度耗尽避让 · ${score === null ? `N=${sampleCount}/${minimumSamples}` : `${score} 分`}`
      : sampleEnough
        ? `可比较 · ${score} 分 · N=${sampleCount}`
        : difficultySource === "external_tree"
          ? `难度先验 · ${score} 分 · N=${sampleCount}/${minimumSamples}`
          : `样本不足 · N=${sampleCount}/${minimumSamples}`;

    const profile = {
      memberId: member.id,
      memberName: member.name,
      enabled: !disabled,
      sampleCount,
      sampleEnough,
      canRecommend,
      score,
      scoringMode,
      difficultyDirectionFit,
      quotaStatus,
      quotaAdjustment,
      quotaAvoided,
      ...(quotaMeta.active ? {
        quotaFeedback: {
          status: quotaMeta.status,
          label: quotaMeta.label,
          recoverAt: quotaMeta.recoverAt,
          note: quotaMeta.note,
          source: quotaMeta.source,
        },
      } : {}),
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
      label,
      reasons: [],
    };
    profile.reasons = buildReasons(profile, matchedLanguages, matchedModules, dimensions > 0, difficultyMeta, quotaMeta);
    if (disabled) profile.reasons.unshift("仅保留历史战绩，不参与主备推荐或派工");
    return profile;
  });

  const recommendations = [...profiles].sort(compareRecommendations).map((profile, index) => {
    if (index === 0 && profile.canRecommend) {
      const recLabel = difficultySource === "external_tree"
        ? (profile.sampleEnough
          ? `推荐 · ${profile.score} 分 · 难度 ${taskDifficulty}${taskDirection ? `/${taskDirection}` : ""} · N=${profile.sampleCount}`
          : `推荐 · ${profile.score} 分 · 难度 ${taskDifficulty}${taskDirection ? `/${taskDirection}` : ""}（先验）`)
        : `推荐 · ${profile.score} 分 · N=${profile.sampleCount}`;
      return { ...profile, label: recLabel };
    }
    return profile;
  });

  // Keep the historical sample threshold on badges. Cold-start alternatives
  // can still be compared using the configured utility weights alone.
  const rankedOptions = recommendations.filter(r => options.has(r.memberId))
    .sort((a, b) => a.canRecommend || b.canRecommend ? Number(b.canRecommend) - Number(a.canRecommend)
      : options.get(b.memberId).score - options.get(a.memberId).score)
    .map(r => options.get(r.memberId));
  return {
    projectId,
    taskId: taskId || null,
    minimumSamples,
    ...scoring,
    nodeDispatch: target ? formatNodeDispatch(target, scoring, rankedOptions, { profile: behavior }) : null,
    profiles,
    recommendations,
  };
}
