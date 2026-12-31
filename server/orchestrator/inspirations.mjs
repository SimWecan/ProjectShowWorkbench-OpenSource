/**
 * server/orchestrator/inspirations.mjs — P3.4 灵感记录、内嵌 Agent 结构化整理、未完提醒与任务树孵化引擎（零依赖）
 *
 * 能力闭环：
 * 1. 全本地 0600 原子落盘（data/inspirations.json），全链路经 scrubSecrets() 脱敏；
 * 2. 维护 pendingCount（未落地、需继续完善的灵感数），实时驱动客户端顶部提醒按钮角标；
 * 3. 支持一键交由内嵌智能助手 Agent 整理（优先调用本机离线小模型，离线时诚实降级为本地规则提炼）；
 * 4. 支持一键派发至「本地智能助手」直接生成/合并标准工程进度树节点并写回 HTML，或派发至已连接的外部 AI 生成新任务树。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";

const VALID_STATUSES = new Set(["draft", "organized", "dispatched", "archived"]);

export const CAPTURE_SOURCES = Object.freeze(["hotkey", "clipboard", "manual"]);
const CAPTURE_SOURCE_SET = new Set(CAPTURE_SOURCES);

export const DEFAULT_CAPTURE_CONFIG = Object.freeze({
  enabled: true,
  clipboardEnabled: false,
  silent: true,
  hotkey: "option+command+i",
  dedupeWindowMs: 5 * 60 * 1000,
});

const MAX_CAPTURE_CHARS = 4000;
const MAX_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

const CAPTURE_SECRET_PATTERNS = [
  {
    name: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi,
  },
  { name: "openai_key", pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{12,}\b/g },
  { name: "google_key", pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { name: "github_token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g },
  { name: "aws_key", pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "json_web_token", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: "bearer_token", pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi },
  { name: "terraform_token", pattern: /\btf_[A-Za-z0-9_-]{12,}\b/g },
  {
    name: "credential_assignment",
    pattern: /(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|pwd|密码)\s*[:=：]\s*["']?[^\s"',;，。]{6,}/gi,
  },
];

const RULE_TAG_PATTERNS = [
  ["界面", /界面|前端|按钮|弹窗|面板|样式|主题|CSS|UI/i],
  ["交互", /交互|快捷键|热键|剪贴板|拖拽|手势|动效|动画/i],
  ["本地模型", /本地模型|小模型|llama|LLM|智能助手|推理|上下文|本地推理/i],
  ["账本", /账本|费用|成本|单价|消耗|预算|Token\s*(?:账本|用量|消耗|统计|计费)/i],
  ["任务树", /任务树|进度|阶段|节点|派工|审核|验收|孵化/i],
  ["后端", /后端|接口|路由|API|服务|存储|数据库|持久化|SSE|编排/i],
  ["测试", /测试|回归|验收|E2E|单测|npm test/i],
  ["性能", /性能|速度|延迟|内存|RSS|吞吐|缓存|低功耗/i],
  ["灵感", /灵感|闪念|捕获|记录想法/i],
  ["文档", /文档|README|说明|教程/i],
  ["打包", /打包|安装|发布|构建|签名/i],
];

export function normalizeCaptureConfig(input = {}, base = DEFAULT_CAPTURE_CONFIG) {
  const patch = input && typeof input === "object" ? input : {};
  const pickBoolean = (key) => (typeof patch[key] === "boolean" ? patch[key] : base[key]);
  let dedupeWindowMs = base.dedupeWindowMs;
  if (patch.dedupeWindowMs !== undefined) {
    const n = Number(patch.dedupeWindowMs);
    if (Number.isFinite(n)) dedupeWindowMs = Math.min(MAX_DEDUPE_WINDOW_MS, Math.max(0, Math.round(n)));
  }
  let hotkey = base.hotkey;
  if (typeof patch.hotkey === "string") {
    hotkey = scrubSecrets(patch.hotkey.trim()).slice(0, 64);
  }
  return {
    enabled: pickBoolean("enabled"),
    clipboardEnabled: pickBoolean("clipboardEnabled"),
    silent: pickBoolean("silent"),
    hotkey,
    dedupeWindowMs,
  };
}

function validateCaptureConfigPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw Object.assign(new Error("捕获配置更新必须为 JSON 对象"), { statusCode: 400 });
  }
  for (const key of ["enabled", "clipboardEnabled", "silent"]) {
    if (patch[key] !== undefined && typeof patch[key] !== "boolean") {
      throw Object.assign(new Error(`捕获配置 ${key} 必须为布尔值`), { statusCode: 400 });
    }
  }
  if (patch.hotkey !== undefined) {
    if (typeof patch.hotkey !== "string") {
      throw Object.assign(new Error("捕获配置 hotkey 必须为字符串"), { statusCode: 400 });
    }
    if (patch.hotkey.trim().length > 64) {
      throw Object.assign(new Error("捕获配置 hotkey 过长"), { statusCode: 400 });
    }
  }
  if (patch.dedupeWindowMs !== undefined) {
    const n = Number(patch.dedupeWindowMs);
    if (!Number.isFinite(n) || n < 0 || n > MAX_DEDUPE_WINDOW_MS) {
      throw Object.assign(new Error("dedupeWindowMs 必须为 0 到 24 小时之间的毫秒数"), { statusCode: 400 });
    }
  }
}

/**
 * 检测并脱敏敏感内容。纯密钥/密码片段会返回 secretOnly，调用方可直接跳过入库；
 * 混合文本则保留非敏感部分并以 [已脱敏] 替换敏感片段。
 */
export function detectCaptureSensitivity(rawText) {
  const raw = String(rawText ?? "");
  let redacted = raw;
  const reasons = new Set();
  for (const { name, pattern } of CAPTURE_SECRET_PATTERNS) {
    const testRe = new RegExp(pattern.source, pattern.flags);
    if (!testRe.test(raw)) continue;
    reasons.add(name);
    const replaceRe = new RegExp(pattern.source, pattern.flags);
    redacted = redacted.replace(replaceRe, "[已脱敏]");
  }
  const afterScrub = scrubSecrets(redacted);
  if (afterScrub !== redacted) {
    reasons.add("known_secret_pattern");
    redacted = afterScrub;
  }
  const remainder = redacted
    .replace(/\[已脱敏\]/g, "")
    .replace(/\[REDACTED\]/g, "")
    .replace(/[\s\p{P}\p{S}]/gu, "");
  return {
    sensitive: reasons.size > 0,
    reasons: [...reasons],
    redacted,
    secretOnly: reasons.size > 0 && remainder.length < 12,
  };
}

export function captureFingerprint(rawText) {
  const normalized = String(rawText ?? "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

function normalizeCaptureContext(context = {}) {
  const projects = (Array.isArray(context.projects) ? context.projects : [])
    .filter((p) => p && (p.id || p.name))
    .map((p) => ({ id: String(p.id || "").slice(0, 80), name: scrubSecrets(String(p.name || "")).slice(0, 80) }));
  const stages = (Array.isArray(context.stages) ? context.stages : [])
    .filter((s) => s && s.projectId && (s.id || s.title))
    .map((s) => ({
      projectId: String(s.projectId).slice(0, 80),
      id: String(s.id || "").slice(0, 80),
      title: scrubSecrets(String(s.title || "")).slice(0, 100),
    }));
  return { projects, stages };
}

function stageCoreTitle(title) {
  return String(title || "")
    .replace(/^阶段\s*[0-9一二三四五六七八九十]+\s*[·:：\-–—]\s*/, "")
    .trim();
}

function resolveStageSuggestion(suggested, projectId, stages) {
  const value = String(suggested || "").trim();
  if (!value) return null;
  const pool = stages.filter((s) => !projectId || s.projectId === projectId);
  const lower = value.toLowerCase();
  return (
    pool.find((s) => s.id === value || s.title === value) ||
    pool.find((s) => {
      const core = stageCoreTitle(s.title);
      return (s.title && s.title.toLowerCase().includes(lower)) || (core && core.toLowerCase().includes(lower));
    }) ||
    null
  );
}

/** 规则归类：无需任何模型即可提取标题、标签、工程/阶段建议 */
export function buildRuleBasedClassification(input = {}, context = {}) {
  const raw = scrubSecrets(String(input.rawContent ?? input.content ?? "").trim());
  const title = deriveTitle(input.title, raw);
  const { projects, stages } = normalizeCaptureContext(context);
  const combined = `${title}\n${raw}`;
  const lowerText = combined.toLowerCase();

  let project = null;
  if (input.projectId) {
    project = projects.find((p) => p.id === input.projectId) || {
      id: String(input.projectId),
      name: String(input.projectName || ""),
    };
  }
  if (!project) {
    const matches = projects
      .filter((p) => p.name && lowerText.includes(p.name.toLowerCase()))
      .sort((a, b) => b.name.length - a.name.length);
    project = matches[0] || null;
  }

  let stage = null;
  const stagePool = (project ? stages.filter((s) => s.projectId === project.id) : stages)
    .slice()
    .sort((a, b) => stageCoreTitle(b.title).length - stageCoreTitle(a.title).length);
  for (const candidate of stagePool) {
    const core = stageCoreTitle(candidate.title);
    if (core.length >= 2 && lowerText.includes(core.toLowerCase())) {
      stage = candidate;
      break;
    }
  }
  if (!stage) {
    const phaseTokens = combined.match(/阶段\s*[0-9一二三四五六七八九十]+|P\d+(?:\.\d+)?/gi) || [];
    for (const token of phaseTokens) {
      const hit = stagePool.find((s) =>
        s.title.toLowerCase().includes(token.toLowerCase()) || s.id.toLowerCase().includes(token.toLowerCase())
      );
      if (hit) {
        stage = hit;
        break;
      }
    }
  }

  const tags = sanitizeTags(input.tags);
  for (const [tag, pattern] of RULE_TAG_PATTERNS) {
    if (tags.length >= 8) break;
    if (pattern.test(combined) && !tags.some((t) => t.toLowerCase() === tag.toLowerCase())) {
      tags.push(tag);
    }
  }

  return {
    title,
    tags,
    projectId: project?.id || "",
    projectName: project?.name || "",
    stage: stage?.title || "",
    stageId: stage?.id || "",
    engine: "local_rules",
  };
}

const INSPIRATION_TRIGGER_RE =
  /^(?:(?:@(?:智能助手|助手|秘书|secretary|管家)\s+)?(?:\/?灵感|@灵感|记录灵感|灵感记录))(?:$|[\s,，:：;；!！?？]+([\s\S]*))$/i;

export function isInspirationTrigger(rawMessage = "") {
  const text = String(rawMessage || "").trim();
  if (!text) return { matched: false, seedText: "" };
  const m = text.match(INSPIRATION_TRIGGER_RE);
  if (!m) return { matched: false, seedText: "" };
  return { matched: true, seedText: String(m[1] || "").trim() };
}

function sanitizeTags(tags) {
  const list = Array.isArray(tags)
    ? tags
    : String(tags || "")
        .split(/[,，、\s]+/)
        .filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const clean = scrubSecrets(String(raw || "").trim()).replace(/^#/, "").slice(0, 28);
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

function inferAllowedPaths(text = "") {
  const found = new Set();
  for (const m of String(text || "").matchAll(/\b((?:server|web|scripts|docs|test|hosts|mcp-tools)\/[a-zA-Z0-9._/*-]+)/g)) {
    found.add(m[1]);
  }
  if (/(?:前端|界面|弹窗|按钮|卡片|连线|工作台|样式|UI|HTML|CSS)/i.test(text)) {
    found.add("web/console/**");
    found.add("web/console.html");
  }
  if (/(?:后端|接口|路由|API|服务|存储|编排|状态机|SSE|模型|Agent)/i.test(text)) {
    found.add("server/**");
  }
  if (/(?:测试|验收|回归|单测)/i.test(text)) {
    found.add("test/**");
  }
  if (/(?:脚本|打包|构建|发布|文档|README)/i.test(text)) {
    found.add("scripts/**");
    found.add("docs/**");
  }
  if (found.size === 0) {
    found.add("server/**");
    found.add("web/console/**");
    found.add("test/**");
  }
  return [...found].slice(0, 8);
}

function deriveTitle(title, rawContent) {
  const explicit = scrubSecrets(String(title || "").trim()).replace(/\s+/g, " ");
  if (explicit) return explicit.slice(0, 64);
  const firstLine = scrubSecrets(String(rawContent || "").trim())
    .split(/\r?\n|[。！？；;]/)[0]
    .replace(/^[-*•\d.)、\s]+/, "")
    .trim();
  return (firstLine || "未命名灵感").slice(0, 48);
}

export function buildDeterministicOrganization(item, { members = [] } = {}) {
  const raw = scrubSecrets(String(item?.rawContent || "").trim());
  const title = deriveTitle(item?.title, raw);
  const allowedPaths = inferAllowedPaths(`${title}\n${raw}`);

  // 拆分为 2-5 个可落地的子步骤
  const clauses = raw
    .split(/\r?\n+|[；;]+|(?<=。)\s*/)
    .map((s) => s.replace(/^[-*•\d.)、\s]+/, "").trim())
    .filter((s) => s.length >= 4);

  let steps = [];
  if (clauses.length >= 2) {
    steps = clauses.slice(0, 5).map((clause, idx) => {
      const stepTitle = clause.length > 34 ? `${clause.slice(0, 32)}…` : clause;
      return {
        title: `步骤 ${idx + 1} · ${stepTitle}`,
        goal: clause,
        allowedPaths: inferAllowedPaths(clause),
      };
    });
  } else {
    const core = clauses[0] || raw || title;
    steps = [
      {
        title: `后端数据模型与接口实现 · ${title.slice(0, 22)}`,
        goal: `围绕「${title}」设计并实现后端持久化、核心编排与 REST/SSE 接口：${core}`,
        allowedPaths: allowedPaths.filter((p) => p.startsWith("server/")).length
          ? allowedPaths.filter((p) => p.startsWith("server/"))
          : ["server/**"],
      },
      {
        title: `前端交互界面与状态联动 · ${title.slice(0, 22)}`,
        goal: `落地「${title}」对应的控制台界面交互、快捷入口与实时反馈`,
        allowedPaths: allowedPaths.filter((p) => p.startsWith("web/")).length
          ? allowedPaths.filter((p) => p.startsWith("web/"))
          : ["web/console.html", "web/console/**"],
      },
      {
        title: `自动化测试与闭环验收 · ${title.slice(0, 22)}`,
        goal: `补充「${title}」的单元测试与端到端回归测试，确保全部测试通过`,
        allowedPaths: ["test/**"],
      },
    ];
  }

  const usableMembers = (members || []).filter((m) => m && m.kind !== "mcp");
  const suggestedMember = usableMembers[0]?.name || "";

  return {
    title,
    summary: `围绕「${title}」共拆解为 ${steps.length} 个可执行任务步骤，覆盖范围：${allowedPaths.slice(0, 3).join(", ")}。`,
    goal: raw.slice(0, 280) || title,
    suggestedMember,
    allowedPaths,
    steps,
    engine: "local_rules",
    latencyMs: 1,
    updatedAt: new Date().toISOString(),
  };
}

export function buildTaskTreeNodesFromInspiration(item) {
  const shortId = String(item.id || crypto.randomBytes(3).toString("hex"))
    .replace(/^insp_/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 12);
  const org = item.organized || buildDeterministicOrganization(item);
  const phaseId = `insp_phase_${shortId}`;
  const phaseTitle = `灵感孵化 · ${org.title || item.title}`;

  const nodes = [
    {
      id: phaseId,
      parentId: null,
      title: phaseTitle,
      status: "ready",
      dependsOn: [],
      goal: org.goal || item.rawContent || phaseTitle,
      allowedPaths: org.allowedPaths?.length ? org.allowedPaths : ["server/**", "web/console/**", "test/**"],
      verifyCommands: ["npm test"],
    },
  ];

  const steps = Array.isArray(org.steps) && org.steps.length ? org.steps : [
    { title: org.title || item.title, goal: org.goal || item.rawContent, allowedPaths: org.allowedPaths },
  ];

  let prevId = null;
  steps.forEach((step, idx) => {
    const id = `insp_task_${shortId}_${idx + 1}`;
    nodes.push({
      id,
      parentId: phaseId,
      title: String(step.title || `子任务 ${idx + 1}`).slice(0, 80),
      status: idx === 0 ? "ready" : "draft",
      dependsOn: prevId ? [prevId] : [],
      goal: String(step.goal || step.title || item.rawContent).slice(0, 400),
      allowedPaths: Array.isArray(step.allowedPaths) && step.allowedPaths.length
        ? step.allowedPaths
        : (org.allowedPaths || ["server/**", "web/console/**"]),
      verifyCommands: ["npm test"],
    });
    prevId = id;
  });

  return nodes;
}

export function createInspirationStore({ dataDir, onEvent } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = path.join(dataDir, "inspirations.json");

  let items = [];
  let captureConfig = normalizeCaptureConfig();
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(parsed?.items)) items = parsed.items;
      if (parsed?.captureConfig) captureConfig = normalizeCaptureConfig(parsed.captureConfig);
    } catch {}
  }

  function save() {
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      captureConfig,
      items,
    };
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, `${scrubSecrets(JSON.stringify(payload, null, 2))}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  function countPending(projectId = "") {
    return items.filter((it) => {
      if (projectId && it.projectId && it.projectId !== projectId) return false;
      return it.needsFollowup !== false && it.status !== "dispatched" && it.status !== "archived";
    }).length;
  }

  function emitUpdate(action, item = null) {
    onEvent?.("inspiration.updated", {
      action,
      inspiration: item,
      pendingCount: countPending(),
      totalCount: items.length,
      captureConfig,
    });
  }

  function list({ projectId = "", includeArchived = false } = {}) {
    const filtered = items
      .filter((it) => {
        if (!includeArchived && it.status === "archived") return false;
        if (projectId && it.projectId && it.projectId !== projectId) return false;
        return true;
      })
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    return {
      items: filtered,
      pendingCount: countPending(projectId),
      allPendingCount: countPending(),
      totalCount: items.length,
      captureConfig: getCaptureConfig(),
    };
  }

  function getCaptureConfig() {
    return { ...captureConfig };
  }

  function updateCaptureConfig(patch = {}) {
    validateCaptureConfigPatch(patch);
    const next = normalizeCaptureConfig(patch, captureConfig);
    const changed = JSON.stringify(next) !== JSON.stringify(captureConfig);
    captureConfig = next;
    if (changed) {
      save();
      emitUpdate("capture_config", null);
      onEvent?.("inspiration.capture_config", getCaptureConfig());
    }
    return { config: getCaptureConfig(), changed };
  }

  function get(id) {
    return items.find((it) => it.id === id) || null;
  }

  function create({
    projectId = null,
    projectName = "",
    title = "",
    rawContent = "",
    content = "",
    text = "",
    rawText = "",
    tags = [],
    needsFollowup = true,
  } = {}) {
    const cleanContent = scrubSecrets(String(rawContent || content || text || rawText || "").trim()).slice(0, 4000);
    if (!cleanContent) {
      throw Object.assign(new Error("灵感内容不能为空（请传 rawContent 或 content 字段）"), { statusCode: 400 });
    }
    const now = new Date().toISOString();
    const item = {
      id: `insp_${crypto.randomBytes(4).toString("hex")}`,
      projectId: projectId || null,
      projectName: scrubSecrets(String(projectName || "")).slice(0, 80),
      title: deriveTitle(title, cleanContent),
      rawContent: cleanContent,
      tags: sanitizeTags(tags),
      status: "draft",
      needsFollowup: needsFollowup !== false,
      organized: null,
      dispatchedTo: null,
      createdAt: now,
      updatedAt: now,
    };
    items.unshift(item);
    save();
    emitUpdate("created", item);
    return { item, pendingCount: countPending() };
  }

  let classificationChain = Promise.resolve();

  function enqueueCaptureClassification(itemId, options = {}) {
    const run = classificationChain.then(() => classifyCapturedItem(itemId, options));
    classificationChain = run.catch(() => {});
    return run.catch(() => null);
  }

  async function classifyCapturedItem(itemId, { classify = null, context = {}, titleLocked = false, initialUpdatedAt = "" } = {}) {
    let item = get(itemId);
    if (!item) return null;
    if (item.status === "archived" || item.status === "dispatched") return null;

    let result = {
      ok: false,
      reason: typeof classify === "function" ? "local_model_unavailable" : "local_classifier_unavailable",
    };
    if (typeof classify === "function") {
      try {
        const response = await classify({
          content: item.rawContent,
          source: item.source || "manual",
          title: item.title,
          projectId: item.projectId || item.classification?.projectId || "",
          projects: context.projects || [],
          stages: context.stages || [],
        });
        if (response && typeof response === "object") result = response;
        else result = { ok: false, reason: "invalid_classifier_result" };
      } catch (err) {
        result = {
          ok: false,
          reason: "classifier_error",
          error: scrubSecrets(String(err?.message || "")).slice(0, 200),
        };
      }
    }

    item = get(itemId);
    if (!item) return null;
    if (item.status === "archived" || item.status === "dispatched") return null;

    const userEdited = Boolean(initialUpdatedAt && item.updatedAt && item.updatedAt !== initialUpdatedAt);
    const prior = item.classification || {};
    const now = new Date().toISOString();

    if (result?.ok) {
      const projects = Array.isArray(context.projects) ? context.projects : [];
      const stages = Array.isArray(context.stages) ? context.stages : [];
      const matchedProject = result.projectId
        ? projects.find((p) => p.id === result.projectId) || null
        : null;
      const projectId = matchedProject?.id || prior.projectId || "";
      const projectName = matchedProject?.name || prior.projectName || "";
      const stage = resolveStageSuggestion(result.stage || result.stageId, projectId, stages);
      const nextTitle = cleanCaptureTitle(result.title) || prior.title || item.title;
      const modelTags = Array.isArray(result.tags) ? result.tags : [];
      const nextTags = sanitizeTags([...modelTags, ...(prior.tags || [])]);

      if (!titleLocked && !userEdited && cleanCaptureTitle(result.title)) {
        item.title = nextTitle;
      }
      if (!userEdited) {
        item.tags = sanitizeTags([...modelTags, ...(item.tags || [])]);
      }
      item.classification = {
        ...prior,
        status: "ready",
        engine: "local_slm",
        fallback: false,
        model: result.model || "projectshow-qwen3",
        latencyMs: Number.isFinite(result.latencyMs) ? result.latencyMs : null,
        title: nextTitle,
        tags: nextTags,
        projectId,
        projectName,
        stage: stage?.title || result.stage || prior.stage || "",
        stageId: stage?.id || result.stageId || prior.stageId || "",
        woke: Boolean(result.woke),
        updatedAt: now,
      };
    } else {
      item.classification = {
        ...prior,
        status: "fallback",
        engine: "local_rules",
        fallback: true,
        reason: result?.reason || "local_model_unavailable",
        ...(result?.error ? { error: scrubSecrets(String(result.error)).slice(0, 200) } : {}),
        updatedAt: now,
      };
    }

    item.updatedAt = now;
    save();
    emitUpdate(result?.ok ? "classified" : "capture_fallback", item);
    return { ok: true, item, classification: item.classification };
  }

  function cleanCaptureTitle(value) {
    return scrubSecrets(String(value ?? "").trim()).replace(/\s+/g, " ").slice(0, 64);
  }

  /**
   * 后台快速捕获：立即创建（或按指纹去重），随后串行在后台用本机小模型归类；
   * 模型离线/超时由规则归类兜底，始终保留已脱敏的灵感正文。
   */
  async function capture(input = {}, { classify = null, context = {}, waitForClassification = false } = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw Object.assign(new Error("灵感捕获载荷必须为 JSON 对象"), { statusCode: 400 });
    }
    const source = String(input.source ?? "manual").trim().toLowerCase();
    if (!CAPTURE_SOURCE_SET.has(source)) {
      throw Object.assign(new Error(`不支持的灵感来源: ${source || "（空）"}`), { statusCode: 400 });
    }
    const config = getCaptureConfig();
    if (source !== "manual") {
      if (!config.enabled) {
        return {
          ok: true,
          skipped: true,
          deduped: false,
          reason: "background_capture_paused",
          source,
          item: null,
          pendingCount: countPending(),
        };
      }
      if (source === "clipboard" && !config.clipboardEnabled) {
        return {
          ok: true,
          skipped: true,
          deduped: false,
          reason: "clipboard_capture_disabled",
          source,
          item: null,
          pendingCount: countPending(),
        };
      }
    }

    const rawInput = String(input.content ?? input.rawContent ?? input.text ?? "").slice(0, MAX_CAPTURE_CHARS);
    if (!rawInput.trim()) {
      throw Object.assign(new Error("灵感内容不能为空"), { statusCode: 400 });
    }
    const sensitivity = detectCaptureSensitivity(rawInput);
    if (sensitivity.secretOnly) {
      return {
        ok: true,
        skipped: true,
        deduped: false,
        reason: "sensitive_content",
        source,
        sensitive: true,
        item: null,
        pendingCount: countPending(),
      };
    }
    const clean = sensitivity.redacted.trim().slice(0, MAX_CAPTURE_CHARS);
    if (!clean) {
      return {
        ok: true,
        skipped: true,
        deduped: false,
        reason: "sensitive_content",
        source,
        sensitive: true,
        item: null,
        pendingCount: countPending(),
      };
    }

    const fingerprint = captureFingerprint(clean);
    const dedupeWindowMs = Number(config.dedupeWindowMs) || 0;
    if (dedupeWindowMs > 0) {
      const nowMs = Date.now();
      const duplicate = items.find((it) => {
        if (!it?.capture?.fingerprint || it.capture.fingerprint !== fingerprint) return false;
        if (it.status === "archived") return false;
        const at = Date.parse(it.capture.capturedAt || it.createdAt || "");
        return Number.isFinite(at) && nowMs - at <= dedupeWindowMs;
      });
      if (duplicate) {
        return {
          ok: true,
          skipped: false,
          deduped: true,
          source,
          item: duplicate,
          classification: duplicate.classification || null,
          pendingCount: countPending(),
        };
      }
    }

    const ctx = normalizeCaptureContext(context);
    const explicitTitle = String(input.title ?? "").trim();
    const explicitProject = input.projectId ? ctx.projects.find((p) => p.id === input.projectId) || null : null;
    const rule = buildRuleBasedClassification(
      {
        title: explicitTitle,
        rawContent: clean,
        tags: input.tags,
        projectId: input.projectId || "",
        projectName: input.projectName || explicitProject?.name || "",
      },
      ctx
    );
    const now = new Date().toISOString();
    const item = {
      id: `insp_${crypto.randomBytes(4).toString("hex")}`,
      projectId: input.projectId || null,
      projectName: scrubSecrets(String(input.projectName || explicitProject?.name || "")).slice(0, 80),
      title: rule.title,
      rawContent: clean,
      tags: sanitizeTags([...sanitizeTags(input.tags), ...rule.tags]),
      status: "draft",
      needsFollowup: true,
      organized: null,
      dispatchedTo: null,
      source,
      capture: {
        fingerprint,
        capturedAt: now,
        redacted: Boolean(sensitivity.sensitive),
        dedupeWindowMs,
      },
      classification: {
        status: "pending",
        engine: "local_rules",
        fallback: false,
        title: rule.title,
        tags: rule.tags,
        projectId: rule.projectId,
        projectName: rule.projectName,
        stage: rule.stage,
        stageId: rule.stageId,
        updatedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    };
    items.unshift(item);
    save();
    emitUpdate("captured", item);

    const classificationPromise = enqueueCaptureClassification(item.id, {
      classify,
      context: ctx,
      titleLocked: Boolean(explicitTitle),
      initialUpdatedAt: now,
    });
    if (waitForClassification) await classificationPromise;
    return {
      ok: true,
      skipped: false,
      deduped: false,
      source,
      item,
      classification: item.classification,
      pendingCount: countPending(),
    };
  }

  function update(id, patch = {}) {
    const item = get(id);
    if (!item) throw Object.assign(new Error(`灵感不存在: ${id}`), { statusCode: 404 });

    if (typeof patch.rawContent === "string") {
      const clean = scrubSecrets(patch.rawContent.trim()).slice(0, 4000);
      if (!clean) throw Object.assign(new Error("灵感内容不能为空"), { statusCode: 400 });
      item.rawContent = clean;
    }
    if (typeof patch.title === "string") {
      item.title = deriveTitle(patch.title, item.rawContent);
    }
    if (patch.tags !== undefined) {
      item.tags = sanitizeTags(patch.tags);
    }
    if (typeof patch.needsFollowup === "boolean") {
      item.needsFollowup = patch.needsFollowup;
    }
    if (typeof patch.status === "string" && VALID_STATUSES.has(patch.status)) {
      item.status = patch.status;
      if (patch.status === "archived" || patch.status === "dispatched") {
        item.needsFollowup = false;
      }
    }
    if (patch.projectId !== undefined) {
      item.projectId = patch.projectId || null;
    }
    if (typeof patch.projectName === "string") {
      item.projectName = scrubSecrets(patch.projectName).slice(0, 80);
    }
    if (patch.organized && typeof patch.organized === "object") {
      item.organized = {
        ...item.organized,
        ...patch.organized,
        updatedAt: new Date().toISOString(),
      };
    }
    item.updatedAt = new Date().toISOString();
    save();
    emitUpdate("updated", item);
    return { item, pendingCount: countPending() };
  }

  function remove(id) {
    const idx = items.findIndex((it) => it.id === id);
    if (idx === -1) throw Object.assign(new Error(`灵感不存在: ${id}`), { statusCode: 404 });
    const [removed] = items.splice(idx, 1);
    save();
    emitUpdate("deleted", removed);
    return { ok: true, deletedId: id, pendingCount: countPending() };
  }

  async function organize(id, { secretary = null, project = null, members = [], useLocalModel = true } = {}) {
    const item = get(id);
    if (!item) throw Object.assign(new Error(`灵感不存在: ${id}`), { statusCode: 404 });

    const started = Date.now();
    const baseline = buildDeterministicOrganization(item, { members, project });
    let organized = baseline;

    // 当本机智能助手已就绪且允许调用时，优先使用真实本地离线模型提炼摘要与成员推荐
    const secCfg = secretary?.getConfig?.() || null;
    const canTryLocal =
      useLocalModel &&
      secretary &&
      typeof secretary.runTurn === "function" &&
      secCfg?.enabled &&
      (secCfg.externalApiEnabled ? secCfg.hasApiKey : secCfg.local?.installed);

    if (canTryLocal) {
      try {
        const prompt = [
          "请用一句精炼的话概括以下产品/工程灵感的核心目标，并给出实现思路摘要（无需派工，直接回答）：",
          `标题：${item.title}`,
          `内容：${item.rawContent.slice(0, 900)}`,
        ].join("\n");
        const turnRes = await secretary.runTurn({
          projectId: item.projectId || project?.id || null,
          message: prompt,
          mode: "discuss",
          delegationRequested: false,
          signal: AbortSignal.timeout(12_000),
        });
        const answer = String(turnRes?.plan?.directAnswer || turnRes?.plan?.rationale || "").trim();
        if (turnRes?.ok && answer) {
          organized = {
            ...baseline,
            summary: scrubSecrets(answer).slice(0, 320),
            suggestedMember: turnRes.plan?.suggestedMember || baseline.suggestedMember,
            engine: secCfg.provider === "local" ? "local_slm" : `secretary_${secCfg.provider}`,
            model: secCfg.model || "projectshow-qwen3",
            latencyMs: turnRes.latencyMs || (Date.now() - started),
            updatedAt: new Date().toISOString(),
          };
        }
      } catch {
        // 本地模型休眠超时或未启动时诚实保留本地规则整理结果，绝不阻塞灵感孵化
      }
    }

    item.organized = organized;
    if (item.status === "draft") item.status = "organized";
    item.needsFollowup = true; // 整理后保留提醒，方便用户继续完善或一键转任务树
    item.updatedAt = new Date().toISOString();
    save();
    emitUpdate("organized", item);
    return { item, organized, pendingCount: countPending() };
  }

  async function dispatchToTaskTree(
    id,
    {
      target = "local_assistant", // "local_assistant" | "member"
      memberId = "",
      mode = "merge", // "merge" | "replace"
      projectId = "",
      orchestrator,
    } = {}
  ) {
    const item = get(id);
    if (!item) throw Object.assign(new Error(`灵感不存在: ${id}`), { statusCode: 404 });
    const targetProjectId = projectId || item.projectId || "";
    const project = targetProjectId ? orchestrator.getProject(targetProjectId) : null;
    if (!project) {
      throw Object.assign(new Error("请先选择一个本机工程，再将灵感生成任务树节点"), { statusCode: 400 });
    }

    if (!item.organized) {
      item.organized = buildDeterministicOrganization(item, {
        members: orchestrator.memberRegistry.list(),
        project,
      });
    }

    if (target === "member") {
      const member = orchestrator.memberRegistry.get(memberId) || orchestrator.memberRegistry.findByName(memberId);
      if (!member) {
        throw Object.assign(new Error(`目标 AI 成员不存在: ${memberId || "（空）"}`), { statusCode: 404 });
      }
      if (member.kind === "mcp") {
        throw Object.assign(new Error(`@${member.name} 为 L2 MCP 通道，不支持生成任务树`), { statusCode: 400 });
      }
      const stepsText = (item.organized.steps || [])
        .map((s, i) => `${i + 1}. ${s.title}：${s.goal}`)
        .join("\n");
      const cmdPrompt = [
        `@${member.name} 请根据以下已整理的灵感，为当前工程生成新的工程进度树节点（请输出标准 projectshow-tree JSON 数据块，并为每个可执行叶任务一并写入 difficulty [0.1~1.0 复杂度分] 与 direction [planning/coding/refactor/debugging/review/research/ui_design/writing]）：`,
        `灵感标题：${item.title}`,
        `原始想法：${item.rawContent}`,
        stepsText ? `参考拆解步骤：\n${stepsText}` : "",
      ].filter(Boolean).join("\n");

      const execRes = await orchestrator.executeCommand({
        projectId: project.id,
        message: cmdPrompt,
        mode: "develop",
      });
      const treeApplied = Boolean(execRes?.projectTree?.applied);
      if (!treeApplied && !execRes?.ok) {
        return {
          ok: false,
          item,
          error: execRes?.error || execRes?.chat?.error || `未能从 @${member.name} 获取有效任务树输出`,
          execRes,
          pendingCount: countPending(),
        };
      }
      item.projectId = project.id;
      item.projectName = project.name;
      item.status = "dispatched";
      item.needsFollowup = false;
      item.dispatchedTo = {
        targetType: "member",
        memberId: member.id,
        memberName: member.name,
        generatedTaskIds: (execRes?.projectTree?.tasks || []).map((t) => t.id),
        htmlRelPath: execRes?.projectTree?.htmlRelPath || null,
        treeApplied,
        dispatchedAt: new Date().toISOString(),
      };
      item.updatedAt = new Date().toISOString();
      save();
      emitUpdate("dispatched", item);
      return { ok: true, item, treeApplied, execRes, pendingCount: countPending() };
    }

    // 默认路径：本地智能助手直接将整理后的灵感孵化为标准任务树节点并同步写回 HTML
    const nodes = buildTaskTreeNodesFromInspiration(item);
    const applied = orchestrator.applyProjectTree(project.id, {
      tasks: nodes,
      mode: mode === "replace" ? "replace" : "merge",
      summary: `由灵感「${item.title}」孵化生成 ${nodes.length} 个工程进度树节点`,
      generatedBy: "灵感孵化 · 智能助手",
    });

    item.projectId = project.id;
    item.projectName = project.name;
    item.status = "dispatched";
    item.needsFollowup = false;
    item.dispatchedTo = {
      targetType: "local_assistant",
      memberId: null,
      memberName: "智能助手（本机模型）",
      generatedTaskIds: nodes.map((n) => n.id),
      htmlRelPath: applied?.htmlRelPath || null,
      treeApplied: true,
      dispatchedAt: new Date().toISOString(),
    };
    item.updatedAt = new Date().toISOString();
    save();
    emitUpdate("dispatched", item);
    return {
      ok: true,
      item,
      applied,
      generatedCount: nodes.length,
      pendingCount: countPending(),
    };
  }

  /** 一键将灵感转为当前/指定工程下的单个草稿任务（不改变任务树结构，不触发派发/审批） */
  async function createTaskDraft(id, { projectId = "", orchestrator } = {}) {
    const item = get(id);
    if (!item) throw Object.assign(new Error(`灵感不存在: ${id}`), { statusCode: 404 });
    if (item.status === "dispatched" || item.status === "archived") {
      throw Object.assign(new Error("该灵感已转为任务或已归档，不能重复转为任务草稿"), { statusCode: 409 });
    }
    if (!orchestrator || typeof orchestrator.getProject !== "function" || typeof orchestrator.createTask !== "function") {
      throw Object.assign(new Error("任务草稿服务暂不可用"), { statusCode: 503 });
    }
    const targetProjectId = String(projectId || item.projectId || item.classification?.projectId || "").trim();
    const project = targetProjectId ? orchestrator.getProject(targetProjectId) : null;
    if (!project) {
      throw Object.assign(new Error("请先在顶栏选择或为灵感指定归属工程，再转为任务草稿"), { statusCode: 400 });
    }

    const goal = String(item.organized?.goal || item.rawContent || item.title).slice(0, 400);
    const allowedPaths = Array.isArray(item.organized?.allowedPaths) && item.organized.allowedPaths.length
      ? item.organized.allowedPaths
      : inferAllowedPaths(`${item.title}\n${item.rawContent}`);
    const task = orchestrator.createTask(project.id, {
      title: String(item.title || item.classification?.title || "未命名灵感").slice(0, 80),
      kind: "code",
      status: "draft",
      contract: {
        goal,
        nonGoals: [],
        allowedPaths,
        forbiddenPaths: [],
        contextFiles: [],
        verifyCommands: ["npm test"],
      },
    });

    const now = new Date().toISOString();
    item.projectId = project.id;
    item.projectName = project.name;
    item.status = "dispatched";
    item.needsFollowup = false;
    item.dispatchedTo = {
      targetType: "task_draft",
      memberId: null,
      memberName: "任务草稿",
      generatedTaskIds: [task.id],
      htmlRelPath: null,
      treeApplied: false,
      dispatchedAt: now,
    };
    item.updatedAt = now;
    save();
    emitUpdate("dispatched", item);
    return {
      ok: true,
      item,
      task,
      generatedCount: 1,
      pendingCount: countPending(),
    };
  }

  return {
    list,
    get,
    create,
    capture,
    update,
    remove,
    organize,
    dispatchToTaskTree,
    createTaskDraft,
    getCaptureConfig,
    updateCaptureConfig,
    countPending,
  };
}
