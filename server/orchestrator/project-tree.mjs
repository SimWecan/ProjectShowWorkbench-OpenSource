/**
 * orchestrator/project-tree.mjs — 工作区边界约束 + 「工程树」关键字解析、AI 进度树生成/修改与 HTML 辅助渲染
 *
 * 工程纪律：
 * 1. 所有文件读取、HTML 辅助文件读写必须严格校验位于选中工程目录 (project.rootPath) 之内，禁止越界；
 * 2. 支持从 AI 回复或工程目录内 HTML 文件中解析工程树（<script id="projectshow-tree"> / JSON / HTML 列表 / Markdown 大纲）；
 * 3. 自动生成可独立阅读且可回导的 `<project.rootPath>/project-tree.html`。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scrubSecrets } from "../core/protocol.mjs";
import { VALID_STATUSES } from "./state-machine.mjs";

// 自包含的后代有效叶子汇总（与 web/console/subtree-plan.js 同口径，避免 server/ 独立拷贝部署时依赖前端目录）
function computeSubtreeLeafStats(tasks, rootId, byParent) {
  const out = [];
  const walk = (pid) => {
    for (const child of byParent.get(pid) || []) {
      if ((byParent.get(child.id) || []).length) walk(child.id);
      else if (child.status !== "cancelled") out.push(child);
    }
  };
  walk(rootId);
  const done = out.filter(x => x.status === "done");
  return { done: done.length, total: out.length, aiDone: done.filter(x => x.completionSource === "ai").length };
}

/** 任务方向枚举（与 model-knowledge.mjs 8 维能力对齐） */
export const TASK_DIRECTIONS = Object.freeze([
  "planning",
  "coding",
  "refactor",
  "debugging",
  "review",
  "research",
  "ui_design",
  "writing",
]);

/**
 * 规范化外部模型写入的任务难度分（仅接受 0.1~1.0；缺省或非法一律返回 null，绝不自行估算）
 */
export function normalizeTaskDifficulty(value) {
  if (typeof value !== "number" && !(typeof value === "string" && /^(?:\d+\.?\d*|\.\d+)$/.test(value.trim()))) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0.1 || n > 1.0) return null;
  return Math.round(n * 100) / 100;
}

// An explicit null on the current node takes precedence over stale contract data.
export function taskScoring(task = {}) {
  const raw = Object.hasOwn(task, "difficulty") ? task.difficulty
    : Object.hasOwn(task, "taskDifficulty") ? task.taskDifficulty : task.contract?.difficulty;
  const taskDifficulty = task.difficultySource && task.difficultySource !== "external_tree"
    ? null : normalizeTaskDifficulty(raw);
  const taskDirection = normalizeTaskDirection(Object.hasOwn(task, "direction")
    ? task.direction : task.taskDirection ?? task.contract?.direction);
  const fallbackApplied = taskDifficulty === null;
  return { taskDifficulty, taskDirection, fallbackApplied,
    difficultySource: fallbackApplied ? "absent" : "external_tree",
    scoringMode: fallbackApplied ? "weight_only_no_difficulty" : "difficulty_and_direction" };
}

/** 规范化外部模型写入的任务方向（缺省或非法返回 null） */
export function normalizeTaskDirection(value) {
  const s = String(value || "").trim().toLowerCase();
  return TASK_DIRECTIONS.includes(s) ? s : null;
}

/** 严格校验目标路径必须位于工程文件夹内部（防止路径穿越与符号链接逃逸） */
export function assertPathInsideWorkspace(projectRoot, candidatePath) {
  if (!projectRoot) {
    throw Object.assign(new Error("当前未选择工程文件夹"), { statusCode: 400 });
  }
  const realRoot = fs.realpathSync(path.resolve(projectRoot));
  const resolved = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(realRoot, String(candidatePath || ""));

  const lexRel = path.relative(realRoot, resolved);
  if (lexRel.startsWith("..") || path.isAbsolute(lexRel)) {
    throw Object.assign(new Error(`工作区边界拦截：路径越出当前工程目录 (${candidatePath})`), { statusCode: 403 });
  }

  if (fs.existsSync(resolved)) {
    const realTarget = fs.realpathSync(resolved);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw Object.assign(new Error(`工作区边界拦截：符号链接越出当前工程目录 (${candidatePath})`), { statusCode: 403 });
    }
    return { realRoot, targetPath: realTarget, relPath: realRel || "." };
  }

  // 目标文件尚未创建时校验其父目录真实路径
  const parentDir = path.dirname(resolved);
  if (fs.existsSync(parentDir)) {
    const realParent = fs.realpathSync(parentDir);
    const parentRel = path.relative(realRoot, realParent);
    if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
      throw Object.assign(new Error(`工作区边界拦截：父目录越出当前工程目录 (${candidatePath})`), { statusCode: 403 });
    }
  }
  return { realRoot, targetPath: resolved, relPath: lexRel };
}

/** 识别「工程树 / 任务树」关键字意图（生成 / 修改） */
export function detectProjectTreeIntent(rawMessage) {
  const text = String(rawMessage || "").trim();
  if (!text) return null;
  const kwMatch = text.match(/(工程进度树|项目任务树|工程任务树|工程树|任务树|进度树)/);
  if (!kwMatch) {
    return null;
  }
  const isRegenerate = /(重新生成|重建|重做|全量生成|从头生成|覆盖生成)/.test(text);
  const isModify = !isRegenerate && /(修改|更新|调整|重构|补充|新增|删除|拆分|合并|优化|迭代|同步|刷新)/.test(text);
  const wantsHtml = /(html|网页|文档|可视化)/i.test(text);
  return {
    keyword: kwMatch[1],
    action: isModify ? "modify" : "generate",
    wantsHtml: wantsHtml || true,
  };
}

/** 将文件树压缩为精简可读清单供 AI 生成工程树参考 */
export function summarizeFileTree(nodes = [], maxLines = 45) {
  const lines = [];
  function walk(list, depth = 0) {
    for (const n of list || []) {
      if (lines.length >= maxLines) return;
      const indent = "  ".repeat(depth);
      if (n.type === "dir") {
        lines.push(`${indent}- ${n.name}/`);
        walk(n.children || [], depth + 1);
      } else {
        lines.push(`${indent}- ${n.path}`);
      }
    }
  }
  walk(nodes, 0);
  return lines.join("\n");
}

/** 构造统一的工作区边界约束 + HTML 任务树互联协议提示词（所有 CLI / API / GUI 通道共用） */
export function buildWorkspacePrompt({
  project = null,
  selectedTask = null,
  activeWorktree = "",
  mode = "discuss",
  fileRefs = [],
  treeIntent = null,
  existingTasks = [],
  fileTreeNodes = [],
  userBody = "",
} = {}) {
  const parts = [];

  if (project) {
    const workScope = activeWorktree || project.rootPath;
    parts.push(
      `【工作区边界约束】当前工程：${project.name}，唯一允许的工作目录：${workScope}。` +
      `你必须仅在该工程文件夹内部开展阅读、分析与工作，严禁访问、引用或修改此目录以外的任何路径。`
    );
  }

  parts.push(
    mode === "develop"
      ? "【模式：开发模式】可在上述工程目录的允许范围内执行改动并简洁汇报结果。"
      : "【模式：仅讨论/只读】请直接回答用户问题，严禁修改代码或写入工程外文件。"
  );

  // 统一说明任务树的 HTML 导入形式与已记住的 HTML 文件地址，增强软件端与 AI 端互联
  const boundRelPath = project?.treeHtmlRelPath || "project-tree.html";
  const boundAbsPath = project
    ? (project.treeHtmlPath || path.join(project.rootPath, boundRelPath))
    : "";
  const hasBoundTreeHtml = Boolean(project?.treeHtmlPath);

  if (project && (hasBoundTreeHtml || existingTasks?.length || treeIntent)) {
    const htmlStatusLine = hasBoundTreeHtml
      ? `客户端已导入并记住当前任务树 HTML 地址：${boundAbsPath}（工程内路径：${boundRelPath}）。`
      : `默认任务树 HTML 地址：${boundAbsPath}（工程内路径：${boundRelPath}）。`;
    const editHint = mode === "develop"
      ? `若需要修改或更新任务树，请直接编辑并保存该 HTML 文件（同步更新其中的 <script type="application/json" id="projectshow-tree">...</script> 与页面节点），保存后 ProjectShow 客户端会自动检测并刷新任务树。`
      : `当前为只读模式，请勿直接写磁盘；如需调整任务树，请在回复中输出标准 JSON 或 <script type="application/json" id="projectshow-tree">...</script>，由 ProjectShow 客户端写入该 HTML 并刷新。`;
    parts.push(
      `【任务树互联协议（HTML 导入格式）】ProjectShow 客户端采用 HTML 文件形式导入与同步任务树（包含可读 HTML 节点与内嵌 <script type="application/json" id="projectshow-tree">...</script> 数据块）。${htmlStatusLine}${editHint}`
    );
  }

  if (selectedTask) {
    parts.push(
      `当前选中任务：${selectedTask.title} (${selectedTask.id}，状态：${selectedTask.status}，目标：${selectedTask.contract?.goal || "无"})`
    );
  }
  if (fileRefs?.length) {
    parts.push(`引用文件：${fileRefs.join(", ")}`);
  }

  if (treeIntent) {
    const treeActionLabel = treeIntent.action === "modify" ? "修改/更新现有任务树" : "生成/重建任务树";
    const modeDefault = treeIntent.action === "modify" ? "merge" : "replace";
    const writeDirective = mode === "develop"
      ? `请优先直接修改/写入任务树 HTML 文件（${boundAbsPath}），确保文件包含完整可视化 HTML 与内嵌 <script type="application/json" id="projectshow-tree">...</script>；同时也可在回复中附带精简 JSON 便于即时同步。`
      : `请在回复中提供标准 <script type="application/json" id="projectshow-tree">...</script> 或 \`\`\`json ... \`\`\` 数据块，ProjectShow 将自动解析并生成/更新 ${boundRelPath} 后刷新客户端任务树。`;
    parts.push(
      `\n【关键字触发：${treeIntent.keyword || "任务树"}（${treeActionLabel}）】\n` +
      `请严格基于当前工程目录内的真实文件与进度，产出可被 ProjectShow 客户端以 HTML 形式导入/刷新的任务树。\n` +
      `${writeDirective}\n` +
      `标准结构如下：\n` +
      `\`\`\`json\n` +
      `{\n` +
      `  "mode": "${modeDefault}",\n` +
      `  "summary": "一句简短说明",\n` +
      `  "tasks": [\n` +
      `    {\n` +
      `      "id": "tsk_1",\n` +
      `      "parentId": null,\n` +
      `      "title": "阶段或任务名",\n` +
      `      "status": "ready",\n` +
      `      "dependsOn": [],\n` +
      `      "goal": "具体目标",\n` +
      `      "difficulty": 0.65,\n` +
      `      "direction": "coding",\n` +
      `      "allowedPaths": ["server/**"],\n` +
      `      "verifyCommands": ["npm test"]\n` +
      `    }\n` +
      `  ]\n` +
      `}\n` +
      `\`\`\`\n` +
      `要求：parentId 可引用前序父任务 id 构建层级；status 仅用 draft/ready/blocked/running/pending_review，done 必须经用户验收（直接写入 done 会在导入时被降级为 pending_review）；allowedPaths 必须为当前工程内的相对路径；每个叶子任务请由你（外部模型）写入 difficulty（任务复杂度/难度分，0.1~1.0 两位小数：0.1~0.3 轻量样板、0.4~0.6 常规开发、0.7~1.0 高难架构/跨模块/复杂排错）与 direction（任务方向，枚举：planning/coding/refactor/debugging/review/research/ui_design/writing），父级阶段节点可留空（null）。任务难度仅由外部模型在设计任务树时写入，ProjectShow 内嵌助手不会自行估算。`
    );

    if (fileTreeNodes?.length) {
      const summary = summarizeFileTree(fileTreeNodes, 35);
      if (summary) parts.push(`当前工程真实目录概览：\n${summary}`);
    }
    if (existingTasks?.length) {
      const compactTasks = existingTasks.map((t) => ({
        id: t.id,
        parentId: t.parentId || null,
        title: t.title,
        status: t.status,
        difficulty: normalizeTaskDifficulty(t.difficulty),
        direction: normalizeTaskDirection(t.direction),
        dependsOn: t.dependsOn || [],
        goal: t.contract?.goal || "",
      }));
      parts.push(`当前已有工程进度树（供修改参考）：\n${JSON.stringify(compactTasks)}`);
    }
  }

  return {
    systemPrompt: parts.join("\n"),
    fullPrompt: `${parts.join("\n")}\n\n用户指令：${scrubSecrets(String(userBody || "").trim())}`,
  };
}

function normalizeParsedTask(raw, index) {
  const title = String(raw?.title || raw?.name || "").trim();
  if (!title) return null;
  // 显式 ID 必须和 parentId、dependsOn 采用相同规则，截断或替换可能误认已审批任务。
  const id = String(raw?.id ?? `tsk_ai_${index + 1}`).trim();
  const statusRaw = String(raw?.status || "draft").trim().toLowerCase();
  const status = VALID_STATUSES.has(statusRaw) ? statusRaw : "draft";
  const list = key => {
    const values = raw[key] ?? raw.contract?.[key];
    return Array.isArray(values) ? values.map(v => String(v ?? "").trim()).filter(Boolean) : [];
  };
  const allowedPaths = list("allowedPaths").filter(p =>
    !path.isAbsolute(p) && !p.startsWith("..") && !p.includes("/../"));
  const dependsOn = (Array.isArray(raw?.dependsOn) ? raw.dependsOn : [])
    .map((d) => String(d || "").trim())
    .filter(Boolean);

  const { taskDifficulty: difficulty, taskDirection: direction } = taskScoring(raw);
  const verificationPolicy = (raw?.verificationPolicy ?? raw?.contract?.verificationPolicy) === "always_full"
    ? "always_full"
    : "layered";

  const completionSource = raw?.completionSource === "ai" || raw?.completionSource === "human" ? raw.completionSource : undefined;
  const completionMeta = raw?.completionMeta && typeof raw.completionMeta === "object" && !Array.isArray(raw.completionMeta)
    ? raw.completionMeta : undefined;
  return {
    id,
    parentId: raw?.parentId ? String(raw.parentId).trim() : null,
    title: title.slice(0, 64),
    status,
    ...(completionSource ? { completionSource } : {}),
    ...(completionMeta ? { completionMeta } : {}),
    difficulty,
    direction,
    dependsOn,
    contract: {
      goal: String(raw?.goal || raw?.contract?.goal || title).trim().slice(0, 300),
      nonGoals: list("nonGoals"),
      allowedPaths,
      forbiddenPaths: list("forbiddenPaths"),
      contextFiles: list("contextFiles"),
      verifyCommands: list("verifyCommands"),
      verificationPolicy,
    },
  };
}

function extractJsonFromText(text) {
  const src = String(text || "");

  // 1. 优先匹配 HTML 中标准嵌入块 <script ... id="projectshow-tree"> 或 <script type="application/json">
  const scriptRegex = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
  let sm;
  while ((sm = scriptRegex.exec(src)) !== null) {
    const attrs = sm[1] || "";
    const isTreeScript = /id=["']projectshow-(?:task-)?tree["']/i.test(attrs)
      || /type=["']application\/json["']/i.test(attrs);
    if (!isTreeScript) continue;
    try {
      const parsed = JSON.parse(sm[2].trim());
      if (parsed && Array.isArray(parsed.tasks) && parsed.tasks.length > 0) {
        return { source: "html_script", payload: parsed };
      }
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0]?.title) {
        return { source: "html_script", payload: { tasks: parsed } };
      }
    } catch {}
  }

  // 2. 匹配 Markdown fenced JSON 代码块
  const fencedMatches = [...src.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const m of fencedMatches) {
    const candidate = m[1].trim();
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && Array.isArray(parsed.tasks) && parsed.tasks.length > 0) {
        return { source: "fenced_json", payload: parsed };
      }
      if (Array.isArray(parsed) && parsed.length > 0 && parsed[0]?.title) {
        return { source: "fenced_json", payload: { tasks: parsed } };
      }
    } catch {}
  }

  // 3. 尝试提取裸 JSON 对象（包含 "tasks": [ ... ]）
  const tasksKeyIdx = src.indexOf('"tasks"');
  if (tasksKeyIdx !== -1) {
    const braceStart = src.lastIndexOf("{", tasksKeyIdx);
    const braceEnd = src.lastIndexOf("}");
    if (braceStart !== -1 && braceEnd > braceStart) {
      try {
        const parsed = JSON.parse(src.slice(braceStart, braceEnd + 1));
        if (parsed && Array.isArray(parsed.tasks) && parsed.tasks.length > 0) {
          return { source: "inline_json", payload: parsed };
        }
      } catch {}
    }
  }

  return null;
}

function extractFromHtmlList(htmlText) {
  const src = String(htmlText || "");
  if (!/<li[\s>]/i.test(src)) return null;
  const tasks = [];
  const tokenRegex = /<(\/)?li(\b[^>]*)?>/gi;
  const stack = []; // [{ task, contentStart }]
  let idx = 0;
  let m;

  while ((m = tokenRegex.exec(src)) !== null) {
    const isClose = Boolean(m[1]);
    if (!isClose) {
      const attrs = m[2] || "";
      idx += 1;
      const idMatch = attrs.match(/data-task-id=["']([^"']+)["']/i);
      const parentMatch = attrs.match(/data-parent-id=["']([^"']+)["']/i);
      const statusMatch = attrs.match(/data-status=["']([^"']+)["']/i);
      const difficultyMatch = attrs.match(/data-difficulty=["']([^"']+)["']/i);
      const directionMatch = attrs.match(/data-direction=["']([^"']+)["']/i);
      const id = idMatch ? idMatch[1].trim() : `tsk_html_${idx}`;
      const inferredParent = stack.length ? stack[stack.length - 1].task.id : null;
      const task = {
        id,
        generatedId: !idMatch,
        parentId: parentMatch ? (parentMatch[1].trim() || null) : inferredParent,
        title: "",
        status: statusMatch ? statusMatch[1].trim() : "draft",
        difficulty: difficultyMatch ? difficultyMatch[1].trim() : null,
        direction: directionMatch ? directionMatch[1].trim() : null,
        goal: "",
      };
      // 如果父节点尚未截取自身文本，则在遇到首个子 <li> 或 <ul> 前记录截断点
      if (stack.length && stack[stack.length - 1].firstChildIdx === -1) {
        stack[stack.length - 1].firstChildIdx = m.index;
      }
      stack.push({ task, contentStart: tokenRegex.lastIndex, firstChildIdx: -1 });
      tasks.push(task);
    } else if (stack.length) {
      const frame = stack.pop();
      const endIdx = frame.firstChildIdx !== -1 ? frame.firstChildIdx : m.index;
      const rawSlice = src.slice(frame.contentStart, endIdx);
      const ownText = rawSlice
        .replace(/<(?:ul|ol)[\s\S]*$/i, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      frame.task.title = ownText.slice(0, 64);
      frame.task.goal = ownText;
    }
  }

  const valid = tasks.filter((t) => t.title && t.title.length >= 2);
  return valid.length ? { source: "html_list", payload: { tasks: valid } } : null;
}

function extractFromOutline(text) {
  const lines = String(text || "").split(/\r?\n/);
  const tasks = [];
  const stack = []; // [{ indent, id }]

  for (const rawLine of lines) {
    const m = rawLine.match(/^(\s*)(?:[-*•]|(?:\d+(?:\.\d+)*)[.)、]|#{1,4})\s+(.+)$/);
    if (!m) continue;
    const indent = m[1].replace(/\t/g, "  ").length;
    const isHeading = rawLine.trim().startsWith("#");
    const effectiveIndent = isHeading ? 0 : indent + 2;
    let body = m[2].replace(/\*\*/g, "").replace(/`/g, "").trim();
    if (!body || body.length < 2 || /^(说明|备注|要求|总结|提示)[:：]?$/.test(body)) continue;

    // 识别可选状态标记 [done] / [ready] / (进行中)
    let status = "draft";
    if (/\[(done|已完成|✓|x)\]/i.test(body)) {
      status = "done";
      body = body.replace(/\[(done|已完成|✓|x)\]/gi, "").trim();
    } else if (/\[(running|进行中)\]/i.test(body)) {
      status = "running";
      body = body.replace(/\[(running|进行中)\]/gi, "").trim();
    } else if (/\[(ready|就绪)\]/i.test(body)) {
      status = "ready";
      body = body.replace(/\[(ready|就绪)\]/gi, "").trim();
    }

    const splitIdx = body.search(/[:：—–-]\s+/);
    const title = (splitIdx > 1 && splitIdx < 36 ? body.slice(0, splitIdx) : body).trim().slice(0, 60);
    const goal = body.trim();
    if (!title) continue;

    while (stack.length && stack[stack.length - 1].indent >= effectiveIndent) {
      stack.pop();
    }
    const parentId = stack.length ? stack[stack.length - 1].id : null;
    const id = `tsk_tree_${tasks.length + 1}`;
    tasks.push({ id, parentId, title, status, goal });
    stack.push({ indent: effectiveIndent, id });
  }

  return tasks.length ? { source: "markdown_outline", payload: { tasks } } : null;
}

/**
 * 从 AI 回复正文或工程内辅助 HTML 文件中解析出规范化的工程树结构
 */
export function parseProjectTreeOutput(rawText, { projectRoot = "", htmlPath = "", defaultMode = "merge" } = {}) {
  let extracted = null;
  let usedHtmlFile = "";

  // 1. 如指定或检测到工程内 HTML 文件，优先从该文件解析（严格限制在工程目录内）
  if (projectRoot && htmlPath) {
    const checked = assertPathInsideWorkspace(projectRoot, htmlPath);
    if (fs.existsSync(checked.targetPath)) {
      const content = fs.readFileSync(checked.targetPath, "utf8");
      extracted = extractJsonFromText(content) || extractFromHtmlList(content);
      if (extracted) usedHtmlFile = checked.targetPath;
    }
  }

  // 2. 从 AI 回复文本中解析（支持内联 HTML <script id="projectshow-tree">、JSON 代码块、HTML 列表或大纲）
  if (!extracted && rawText) {
    extracted =
      extractJsonFromText(rawText) ||
      extractFromHtmlList(rawText) ||
      extractFromOutline(rawText);
  }

  if (!extracted) {
    return { ok: false, error: "未能从 AI 输出中解析出有效的工程树节点，请确保回复包含 JSON、HTML 或层级任务列表。" };
  }

  const rawTasks = Array.isArray(extracted.payload?.tasks) ? extracted.payload.tasks : [];
  const normalized = rawTasks.map((t, idx) => normalizeParsedTask(t, idx)).filter(Boolean);
  if (!normalized.length) {
    return { ok: false, error: "解析到的工程树节点列表为空。" };
  }

  if (normalized.length !== rawTasks.length) return { ok: false, error: "任务树包含空标题，未导入。" };
  // merge 允许引用原树中的节点，父子及依赖校验统一在组装完整候选树后执行。
  for (const [i, t] of normalized.entries()) {
    const raw = rawTasks[i];
    if (raw.dependsOn !== undefined && !Array.isArray(raw.dependsOn)) {
      return { ok: false, error: `任务 ${t.id} 的 dependsOn 必须为数组` };
    }
    if (raw.id == null || extracted.source === "markdown_outline" ||
        (extracted.source === "html_list" && raw.generatedId)) t.generatedId = true;
  }

  const modeRaw = String(extracted.payload?.mode || defaultMode).toLowerCase();
  const applyMode = modeRaw === "replace" ? "replace" : "merge";

  return {
    ok: true,
    source: extracted.source,
    usedHtmlFile: usedHtmlFile || null,
    mode: applyMode,
    summary: String(extracted.payload?.summary || "").trim(),
    tasks: normalized,
  };
}

function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 生成可独立阅读、并内嵌 projectshow-tree JSON 可随时回导的工程进度树 HTML 文件 */
export function renderProjectTreeHtml({ project, tasks = [], progress = null, summary = "", generatedBy = "ProjectShow" }) {
  const embedded = {
    mode: "replace",
    projectId: project?.id || null,
    projectName: project?.name || "ProjectShow",
    summary: summary || `${project?.name || "当前工程"} 工程进度树`,
    generatedBy,
    updatedAt: new Date().toISOString(),
    tasks: tasks.map((t) => ({
      id: t.id,
      parentId: t.parentId || null,
      title: t.title,
      status: t.status,
      difficulty: normalizeTaskDifficulty(t.difficulty),
      direction: normalizeTaskDirection(t.direction),
      dependsOn: t.dependsOn || [],
      goal: t.contract?.goal || "",
      nonGoals: t.contract?.nonGoals || [],
      forbiddenPaths: t.contract?.forbiddenPaths || [],
      contextFiles: t.contract?.contextFiles || [],
      allowedPaths: t.contract?.allowedPaths || [],
      verifyCommands: t.contract?.verifyCommands || [],
      verificationPolicy: t.contract?.verificationPolicy || "layered",
      ...(t.completionSource === "ai" || t.completionSource === "human" ? { completionSource: t.completionSource } : {}),
      ...(t.completionMeta && typeof t.completionMeta === "object" ? { completionMeta: t.completionMeta } : {}),
    })),
  };

  const byParent = new Map();
  for (const t of tasks) {
    const key = t.parentId || "__root__";
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(t);
  }

  const statusColor = {
    done: "#6ee7c0",
    running: "#baa0ff",
    pending_review: "#72b7ff",
    waiting_user: "#ffd27d",
    verify_failed: "#ff8e99",
    merge_conflict: "#ff8e99",
    failed: "#ff8e99",
    blocked: "#93a7b8",
    ready: "#72b7ff",
    draft: "#93a7b8",
  };

  function renderBranch(parentKey, depth = 0, open = true) {
    const items = byParent.get(parentKey) || [];
    if (!items.length) return "";
    const ulCls = depth === 0 ? "" : ` class="subtree${open ? "" : " is-collapsed"}"`;
    return `<ul${ulCls}>\n${items
      .map((t) => {
        const paths = (t.contract?.allowedPaths || []).map((p) => `<code>${escapeHtml(p)}</code>`).join(" ");
        const deps = (t.dependsOn || []).length ? `<span class="meta">依赖：${escapeHtml(t.dependsOn.join(", "))}</span>` : "";
        const kids = byParent.get(t.id) || [];
        const hasKids = kids.length > 0;
        const leafStats = hasKids ? computeSubtreeLeafStats(tasks, t.id, byParent) : null;
        // 默认开合：顶层全部叶子已完成的阶段默认收起，其余默认展开（纯静态阅读默认值，用户可在页面内切换并本地记忆）
        const childOpen = !(depth === 0 && leafStats && leafStats.total > 0 && leafStats.done === leafStats.total);
        const sub = renderBranch(t.id, depth + 1, childOpen);
        const isDone = t.status === "done";
        const isAiDone = isDone && t.completionSource === "ai";
        const aggregateDone = !isDone && Boolean(leafStats && leafStats.total > 0 && leafStats.done === leafStats.total);
        const aggregateAiDone = aggregateDone && leafStats.aiDone > 0;
        const showComplete = isDone || aggregateDone;
        const statusLabel = showComplete ? (isAiDone || aggregateAiDone ? "完成AI" : "已完成") : t.status;
        const pillColor = showComplete ? "#6ee7c0" : (statusColor[t.status] || "#93a7b8");
        const pillTitle = aggregateDone ? ` title="全部 ${leafStats.done}/${leafStats.total} 个有效子任务已完成${aggregateAiDone ? "（含 AI 完成标注）" : ""}"` : "";
        const toggleHtml = hasKids
          ? `<button type="button" class="tree-toggle${childOpen ? "" : " is-closed"}" data-tree-toggle="${escapeHtml(t.id)}" aria-expanded="${childOpen}" aria-label="${childOpen ? "收起" : "展开"}子任务：${escapeHtml(t.title)}" title="${childOpen ? "收起子任务" : "展开子任务"}"></button>`
          : `<span class="tree-toggle-space" aria-hidden="true"></span>`;
        const checkSvg = showComplete
          ? `<span class="task-check done" aria-hidden="true"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="rgba(130,184,154,.2)" stroke="#82B89A" stroke-width="1.5"/><path d="M5.1 8.15L7.1 10.15L11.05 5.95" fill="none" stroke="#82B89A" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg></span>`
          : `<span class="task-check" aria-hidden="true"><svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></span>`;
        const diffVal = normalizeTaskDifficulty(t.difficulty);
        const dirVal = normalizeTaskDirection(t.direction);
        return `  <li data-task-id="${escapeHtml(t.id)}" data-parent-id="${escapeHtml(t.parentId || "")}" data-status="${escapeHtml(t.status)}" data-difficulty="${diffVal !== null ? escapeHtml(diffVal) : ""}" data-direction="${escapeHtml(dirVal || "")}">
    <div class="node"${showComplete ? ' style="border-color:rgba(130,184,154,.42);"' : ""}>
      <div class="node-head">
        <strong class="node-title">${toggleHtml}${checkSvg}<span>${escapeHtml(t.title)}</span></strong>
        <span class="pill${isAiDone || aggregateAiDone ? " pill-ai-done" : ""}"${pillTitle} style="color:${pillColor};border-color:${pillColor}55;">${escapeHtml(statusLabel)}</span>
      </div>
      ${t.contract?.goal ? `<p class="goal">${escapeHtml(t.contract.goal)}</p>` : ""}
      ${paths || deps ? `<div class="foot">${paths} ${deps}</div>` : ""}
    </div>
${sub}
  </li>`;
      })
      .join("\n")}\n</ul>`;
  }

  const pct = progress?.validLeaves ? Math.round((progress.doneLeaves / progress.validLeaves) * 100) : 0;
  const safeJson = JSON.stringify(embedded, null, 2).replace(/<\/script/gi, "<\\/script");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="dark light">
  <title>${escapeHtml(project?.name || "ProjectShow")} · 工程进度树</title>
  <style>
    :root { --bg:#080d14; --panel:#111a28; --line:rgba(164,194,218,.16); --text:#eef4f8; --muted:#93a7b8; --mint:#6ee7c0; --blue:#72b7ff; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font:14px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; padding:28px 20px 60px; }
    .wrap { max-width:980px; margin:0 auto; }
    header { border:1px solid var(--line); background:var(--panel); border-radius:16px; padding:18px 22px; margin-bottom:20px; }
    h1 { margin:0 0 6px; font-size:20px; }
    .sub { color:var(--muted); font-size:13px; margin:0 0 12px; }
    .bar { height:8px; border-radius:999px; background:rgba(255,255,255,.07); overflow:hidden; }
    .bar > i { display:block; height:100%; width:${pct}%; background:linear-gradient(90deg,var(--mint),var(--blue)); }
    ul { list-style:none; padding-left:22px; margin:10px 0; border-left:1px dashed var(--line); }
    .wrap > ul { padding-left:0; border-left:0; }
    .node { border:1px solid var(--line); background:var(--panel); border-radius:12px; padding:11px 14px; margin:8px 0; }
    .node-head { display:flex; align-items:center; justify-content:space-between; gap:10px; }
    .node-title { display:inline-flex; align-items:center; gap:7px; }
    .task-check { width:16px; height:16px; display:inline-flex; align-items:center; justify-content:center; color:var(--muted); flex:0 0 16px; }
    .task-check svg { width:16px; height:16px; display:block; }
    .pill { font-size:11px; padding:1px 8px; border-radius:999px; border:1px solid var(--line); }
    .pill-ai-done { background:rgba(110,231,192,.14); font-weight:650; }
    ul.is-collapsed { display:none; }
    .tree-toggle { width:14px; height:16px; padding:0; border:0; background:transparent; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; flex:0 0 14px; color:var(--muted); }
    .tree-toggle::before { content:""; width:0; height:0; border-left:5px solid currentColor; border-top:4px solid transparent; border-bottom:4px solid transparent; transform:rotate(90deg); transition:transform .12s; }
    .tree-toggle.is-closed::before { transform:rotate(0deg); }
    .tree-toggle-space { display:inline-block; width:14px; height:16px; flex:0 0 14px; }
    .tree-actions { display:flex; gap:8px; margin-top:10px; }
    .tree-actions button { background:rgba(255,255,255,.05); color:var(--muted); border:1px solid var(--line); border-radius:6px; font-size:12px; padding:2px 10px; cursor:pointer; }
    .tree-actions button:hover { color:var(--text); border-color:var(--mint); }
    .goal { margin:6px 0 0; color:var(--muted); font-size:13px; }
    .foot { margin-top:7px; display:flex; flex-wrap:wrap; gap:6px; align-items:center; font-size:11.5px; color:var(--muted); }
    code { font-family:ui-monospace,Menlo,Consolas,monospace; font-size:11px; background:rgba(114,183,255,.1); padding:1px 6px; border-radius:5px; color:#cfe6ff; }
    .meta { opacity:.85; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>${escapeHtml(project?.name || "ProjectShow")} · 工程进度树</h1>
      <p class="sub">${escapeHtml(embedded.summary)} · 来源：${escapeHtml(generatedBy)} · 真实叶进度：${progress?.doneLeaves ?? 0}/${progress?.validLeaves ?? 0} (${pct}%)</p>
      <div class="bar"><i></i></div>
      <div class="tree-actions"><button type="button" data-tree-bulk="expand">全部展开</button><button type="button" data-tree-bulk="collapse">全部收起</button></div>
    </header>
    ${renderBranch("__root__", 0, true)}
  </div>
  <script type="application/json" id="projectshow-tree">
${safeJson}
  </script>
  <script>
  (function () {
    "use strict";
    // 纯只读视图折叠：只切换子 ul 的 is-collapsed 显隐 class，绝不修改 #projectshow-tree 或 data-status 等数据属性
    var storeKey = "ps-html-tree-collapsed:" + ${JSON.stringify(project?.id || "default")};
    function childrenUl(li) {
      for (var i = 0; i < li.children.length; i++) {
        if (li.children[i].tagName === "UL") return li.children[i];
      }
      return null;
    }
    function setBtnState(btn, collapse) {
      var li = btn.closest("li");
      if (!li) return;
      var ul = childrenUl(li);
      if (ul) ul.classList.toggle("is-collapsed", collapse);
      btn.classList.toggle("is-closed", collapse);
      btn.setAttribute("aria-expanded", String(!collapse));
      btn.title = collapse ? "展开子任务" : "收起子任务";
      btn.setAttribute("aria-label", (collapse ? "展开" : "收起") + "子任务");
    }
    function persistState() {
      try {
        var closed = [];
        document.querySelectorAll(".tree-toggle").forEach(function (b) {
          if (b.getAttribute("aria-expanded") === "false") closed.push(b.getAttribute("data-tree-toggle"));
        });
        localStorage.setItem(storeKey, JSON.stringify(closed));
      } catch (e) {}
    }
    function findBtnById(id) {
      var all = document.querySelectorAll(".tree-toggle");
      for (var i = 0; i < all.length; i++) if (all[i].getAttribute("data-tree-toggle") === id) return all[i];
      return null;
    }
    try {
      var saved = JSON.parse(localStorage.getItem(storeKey) || "null");
      if (Array.isArray(saved)) {
        saved.forEach(function (id) { var b = findBtnById(id); if (b) setBtnState(b, true); });
      }
    } catch (e) {}
    document.addEventListener("click", function (ev) {
      var target = ev.target;
      if (!target || !target.closest) return;
      var toggle = target.closest(".tree-toggle");
      if (toggle) {
        ev.preventDefault();
        ev.stopPropagation();
        setBtnState(toggle, toggle.getAttribute("aria-expanded") !== "false");
        persistState();
        return;
      }
      var bulk = target.closest("[data-tree-bulk]");
      if (bulk) {
        ev.preventDefault();
        var expand = bulk.getAttribute("data-tree-bulk") === "expand";
        document.querySelectorAll(".tree-toggle").forEach(function (b) { setBtnState(b, !expand); });
        persistState();
      }
    });
  })();
  </script>
</body>
</html>
`.replace(/[ \t]+$/gm, "");
}

/** 将可视化工程树 HTML 安全写入当前工程文件夹内的 project-tree.html */
export function writeProjectTreeHtmlFile(project, { tasks, progress, summary, generatedBy, filename = "project-tree.html" }) {
  const checked = assertPathInsideWorkspace(project.rootPath, filename);
  const html = renderProjectTreeHtml({ project, tasks, progress, summary, generatedBy });
  const tmp = `${checked.targetPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, html, "utf8");
  fs.renameSync(tmp, checked.targetPath);
  return { filePath: checked.targetPath, relPath: checked.relPath, bytes: Buffer.byteLength(html, "utf8") };
}
