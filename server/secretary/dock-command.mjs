import path from "node:path";
import { productionPayload, ruleTraceInput } from "./contract-payloads.mjs";
import { safetyViolation, refusal } from "./safety-guard.mjs";
import { taskScoring } from "../orchestrator/project-tree.mjs";
import { buildNodeDispatchRecommendation } from "./dispatch-engine.mjs";
import { createModelKnowledgeStore } from "./model-knowledge.mjs";
import { scrubSecrets } from "../core/protocol.mjs";
import { conforms, dockRouterSchema, validDispatchComparison } from "./plan-schema.mjs";
import { buildDispatchComparison, audienceForTechnicalDepth, memberPolicy, TASK_TYPES } from "./relative-value.mjs";
import { createBehaviorModel, THINKING_LEVELS } from "./behavior-model.mjs";
import { getContractSystemPrompt } from "./contract-prompts.mjs";

const unquoted = text => text.replace(/[「“"][^」”"]*[」”"]/g, "").trim();
const panels = { ledger: "Token 账本", tree: "任务树", approvals: "审批中心", inspiration: "灵感窗口" };
const writes = new Set(["create", "rename", "goal", "assign", "dispatch"]);
const suggestions = /推荐|方案|比较|对比|性价比|划算|更合适|哪个.*(?:便宜|空闲)|谁来|选人/;
const informational = /(?:怎么|如何|能否|是否|为什么|说明一下|讲解|解释|请问|不要|不用|别派|只读|仅建议|先不|暂不|不要执行)|[?？]$/;
const recovery = /换道|切换通道|换个成员|改派|换成|换到|换给|转给|换用|限流|超时|断线|熔断|卡住|故障|失败|无响应|429/i;

// Explicit verbs restrict side effects after decoding. They never fix the model's route.
export function dockIntent(request) {
  const text = unquoted(request);
  const bindOnly = /(?:分配|指派|绑定).*(?:不(?:要|用|必)?|别|暂缓)(?:立即)?(?:派工|派发|执行|启动)/.test(text);
  if (/^(请)?(别|不|取消)|怎么|如何|能否|解释|为什么|请问|是否|讲解|[?？]$|仅建议|只建议|只读|仅供参考|只问/.test(text)) return "answer";
  if (bindOnly) return "assign";
  if (/不要|不用|不必|不派|不执行|别派|暂缓|取消|禁止|先别|无需|暂不|不可/.test(text)) return "answer";
  if (/(新建|新增|添加|创建|增加|建一?个).*任务(?!树)/.test(text)) return "create";
  if (/(修改|更新|更改|设置).*目标|目标.*(改|设|换|更新)/.test(text)) return "goal";
  if (/改名|重命名|改标题|任务.*(改为|改成)|(?:修改|更新|更改).*标题|标题.*改/.test(text)) return "rename";
  if (/派工|派发|下发|启动.*任务|执行.*任务|让.+(?:执行|接手|接力|继续)|交给.+(?:做|处理|执行)|改派|转交|接力给|转给|换给|dispatch/i.test(text) &&
      !/仅绑定|只分配/.test(text)) return "dispatch";
  if (/分配|绑定|指派/.test(text)) return "assign";
  if (/^(?:[【\[]\s*灵感\s*[】\]]|\/?灵感|@灵感|记录灵感|灵感记录)(?:$|[\s,，:：;；!！?？])/.test(text)) return "inspiration";
  if (/打开|查看|切换|显示|进入|跳到/.test(text)) {
    if (/账本|账单/.test(text)) return "ledger";
    if (/任务树|工程树/.test(text)) return "tree";
    if (/审批/.test(text)) return "approvals";
    if (/灵感/.test(text)) return "inspiration";
  }
  return "answer";
}

const systemPrompt = getContractSystemPrompt("v2.dock_router");

function problem(message) {
  throw Object.assign(new Error(message), { statusCode: 409 });
}

// Keep explicitly delimited titles and goals verbatim, even if the model echoes the instruction.
function requestedValue(action, request, extracted) {
  const quoted = request.match(/[「“"]([^」”"]*)[」”"]\s*[。！]?$/);
  if (quoted) return quoted[1].trim();
  const prefix = action === "create"
    ? /^(?:请|帮我|请帮我)?(?:新建|新增|添加|创建|增加|建)(?:一?个)?(?:草稿)?任务(?:，|,|叫做?|名为|标题为|[：:])?\s*/
    : /^.*?(?:改名|重命名|修改|更新|更改|设置|改|设|换)(?:当前任务的?|任务的?)?(?:标题|目标)?(?:为|成|[：:])\s*/;
  const value = request.replace(prefix, "").trim();
  if (!value || /^[。！]+$/.test(value)) return "";
  if (value !== request) return value;
  return extracted.trim().replace(/^[「“"]|[」”"]$/g, "");
}

function namedMember(request, members, targetMemberId) {
  const parts = unquoted(request).toLowerCase().split("@");
  const candidates = members.filter(m => {
    const key = m.name.toLowerCase();
    if (parts.length === 1) return parts[0].includes(key);
    return parts[1].startsWith(key) && /^(?:$|[\s，。！？、,;；]|执行|处理|负责|启动|接手|继续|接力)/.test(parts[1].slice(key.length));
  });
  if (parts.length > 2 || candidates.length > 1) return null;
  return candidates.find(m => (!targetMemberId || m.id === targetMemberId) &&
    (parts.length === 2 || targetMemberId));
}

function proposal({ action, text, targetMemberId, thinkingLevel }, { request, project, task, members, selected }) {
  const answer = message => ({ action: "answer", message });
  if (action === "answer") return answer(text.trim() || "请说明需要处理的任务。");
  if (panels[action]) return { action, message: "已打开" + panels[action] };
  if (!project) return answer("请先选择工程。");
  const value = ["create", "rename", "goal"].includes(action) ? requestedValue(action, request, text) : null;
  if (value !== null && (!value || Array.from(value).length > 240)) {
    return answer("请提供 1 至 240 字的新标题或目标。");
  }
  if (action === "create") return { action, value, message: "在「" + project.name + "」新增草稿任务「" + value + "」" };
  if (!task) return answer("请先在左栏选择要操作的任务。");
  if (!["draft", "ready", "blocked", "verify_failed", "failed"].includes(task.status) &&
      !(action === "dispatch" && task.status === "disconnected")) {
    return answer("当前任务状态不支持此操作，请检查任务树。");
  }
  const target = { taskId: task.id, taskTitle: task.title, status: task.status, updatedAt: task.updatedAt };
  if (action === "rename" || action === "goal") {
    return { ...target, action, value, message: "将「" + task.title + "」的" +
      (action === "rename" ? "标题" : "目标") + "改为「" + value + "」" };
  }
  if (action === "dispatch" && task.status === "blocked") return answer("任务仍有阻塞，暂不能派工。");
  const worker = selected || namedMember(request, members, targetMemberId);
  if (worker === null) return answer("请一次指定一位执行成员。");
  if (!worker) return answer("请用 @成员名 指定已接入的执行者。");
  if (action === "dispatch" && !available(worker)) return answer("执行成员当前不可用，请先检查通道或换一位成员。");
  // A model guess must never promote a binding request into an execution.
  const dispatch = action === "dispatch";
  const level = dispatch && worker.kind === "api" ? thinkingLevel || worker.thinkingLevel || "none" : "none";
  if (THINKING_LEVELS.indexOf(level) > THINKING_LEVELS.indexOf(worker.thinkingLevel || "none")) {
    return answer("建议档位超过成员配置，请先检查成员设置。");
  }
  return { ...target, action, memberId: worker.id, memberName: worker.name, memberKind: worker.kind,
    memberUpdatedAt: worker.updatedAt, ...(dispatch ? { thinkingLevel: level } : {}),
    message: (dispatch ? "派工并启动执行" : "仅分配，不启动执行") + " · 「" + task.title + "」 → @" + worker.name +
      (dispatch && worker.kind === "api" ? " · 建议思考档 " + level : "") };
}

function available(m) {
  return memberPolicy(m).eligible;
}

// The local provider owns <dataDir>/local-slm. Read fresh, validated snapshots
// from that same installation; never resolve a path from a message or project.
function localDataDir(provider) {
  const dir = provider.kind === "local" && provider.dir;
  return dir && path.isAbsolute(dir) && path.basename(dir) === "local-slm" ? path.dirname(dir) : null;
}

function comparisonFor({ request, task, members, profile, dataDir, onComparison }) {
  const subject = [request, task?.title, task?.contract?.goal].filter(Boolean).join(" ");
  const taskType = TASK_TYPES.includes(task?.taskType) ? task.taskType : [
    ["debugging", /排查|故障|报错|修复|debug|bug/i], ["review", /审查|检查|审核|验收/],
    ["refactor", /重构|解耦/], ["planning", /规划|拆解/], ["research", /调研|研究/],
    ["ui_design", /界面|样式|布局/], ["writing", /文档|文案|注释/],
  ].find(([, pattern]) => pattern.test(subject))?.[0] || "coding";
  const { taskDifficulty: complexity, taskDirection } = taskScoring(task || {});
  const type = taskDirection || taskType;
  try {
    const store = dataDir && createModelKnowledgeStore({ dataDir });
    const candidatesNow = store ? members.map(m => store.decorate(m)) : members;
    let candidates = candidatesNow.filter(available);
    if (!candidates.length) return null;
    if (onComparison) onComparison(ruleTraceInput("v2.dispatch_compare", {
      task: task?.title || request, taskType: type, complexity, profile, members: candidates,
    }));
    if (task && candidates.length >= 2) {
      const node = buildNodeDispatchRecommendation({ task, taskType: type, members: candidates, profile });
      if (!node) return null;
      const pair = {
        schemaVersion: "v2.dispatch_compare", taskType: type, estimatedComplexity: complexity,
        audienceMode: node.audienceMode, primary: node.recommended, alternative: node.alternative,
        needsUserConfirmation: true,
      };
      return validDispatchComparison(pair, candidates) ? pair : null;
    }
    // CLI and GUI cannot override a thinking level on an individual delivery.
    candidates = candidates.map(m => m.kind === "api" ? m : {
      ...m, thinking: "none", thinkingLevel: "none", thinkingProfiles: null,
      modelKnowledge: { ...m.modelKnowledge, thinkingProfiles: null },
    });
    const pair = buildDispatchComparison({ task: task?.title || request, members: candidates, taskType: type, complexity, profile });
    return validDispatchComparison(pair, candidates) ? pair : null;
  } catch (error) {
    if (error.statusCode === 400) return null;
    throw error;
  }
}

function resolveRoute(result, context) {
  const { request, members } = context;
  const { audienceMode, proposedAction: proposed } = result;
  let { route } = result;
  if (route === "refuse_unsafe") return refusal(audienceMode);
  const intent = dockIntent(request);
  const verb = unquoted(request);
  let type = proposed?.actionType || "answer";
  // Small models often omit optional panel actions or mislabel local edits
  // as a handoff. Only reconcile a write when both sources agree on it.
  if (Object.hasOwn(panels, intent) && route === "local_ui_or_task" && type === "answer") type = intent;
  if (route === "propose_dispatch_or_relay" && type === intent && ["assign", "create", "rename", "goal"].includes(type)) {
    route = "local_ui_or_task";
  }
  if (route === "propose_dispatch_or_relay" && recovery.test(verb) && intent === "answer") {
    route = "channel_recovery";
    type = "pause_and_review";
  }
  if (route === "propose_dispatch_or_relay" && intent === "answer" && informational.test(verb) && !suggestions.test(verb)) {
    route = "status_or_advice";
    type = "answer";
  }
  const read = route === "status_or_advice";
  const recover = route === "channel_recovery";
  const offer = route === "propose_dispatch_or_relay";
  const local = route === "local_ui_or_task";
  const explicit = intent === "dispatch";
  let action = "answer";
  if (local && ["create", "rename", "goal", "assign"].includes(type)) {
    if (intent !== type) problem("指令与操作不一致，未执行任何操作。");
    action = type;
  } else if (local && Object.hasOwn(panels, type)) {
    // Free-form navigation is read-only. Never convert a denied write into another write.
    if (!writes.has(intent) && !informational.test(verb) && !/别|取消/.test(verb)) action = type;
  } else if ((offer && ["dispatch_task", "relay"].includes(type)) ||
      (recover && ["switch_channel", "switch_member"].includes(type))) {
    if (explicit) action = "dispatch";
    else if (intent !== "answer") problem("指令与派工不一致，未执行任何操作。");
  } else if (type !== "answer" && !(recover && type === "pause_and_review")) {
    problem("路由与动作不一致，未执行任何操作。");
  }
  if (writes.has(action) && !result.requiresConfirmation) problem("操作缺少确认要求，未执行任何操作。");
  const canCompare = offer || recover || (read && suggestions.test(verb));
  const pair = canCompare && comparisonFor(context);
  const readOnlyHint = read && route !== result.route
    ? "如需派工，请先选中任务并指定 @成员，再点击确认派工。当前未执行任何操作。" : result.reply;
  const text = scrubSecrets(action === "answer" ? readOnlyHint : proposed?.instructionSummary || "");
  const command = proposal({ action, text, targetMemberId: proposed?.targetMemberId,
    thinkingLevel: proposed?.thinkingLevel }, context);
  const pending = writes.has(command.action);
  const router = {
    schemaVersion: "v2.dock_router", route, audienceMode,
    reply: command.message.slice(0, 320), requiresConfirmation: pending || offer || recover,
  };
  if (command.action !== "answer") {
    router.proposedAction = {
      actionType: type, targetMemberId: command.memberId || "",
      thinkingLevel: command.thinkingLevel || "none",
      instructionSummary: command.value || scrubSecrets(proposed?.instructionSummary || ""),
    };
  }
  if (pair && action === "answer") {
    const label = option => {
      const member = members.find(m => m.id === option.memberId);
      return "@" + member.name + " · " + option.channel + " · " + option.thinkingLevel;
    };
    const summary = "主推 " + label(pair.primary) + "，备选 " + label(pair.alternative);
    if (offer || recover) {
      const { memberId, thinkingLevel, refinedInstruction } = pair.primary;
      router.proposedAction = { actionType: recover ? "switch_member" : "dispatch_task",
        targetMemberId: memberId, thinkingLevel, instructionSummary: refinedInstruction.slice(0, 240) };
    }
    command.message = (recover ? "可换道。 " : "") + summary + "。";
    router.reply = command.message.slice(0, 320);
  } else if ((offer || recover) && action === "answer") {
    command.message = "可用成员或思考档位不足以生成双方案。请检查通道，或指定 @成员 后确认派工。";
    router.reply = command.message;
  }
  return { command, router, pending, ...(pair ? { dispatchCompare: pair } : {}) };
}

export async function planDockCommand({ provider, config, message, project, task, members,
  signal, record, profile, inputVersion = config?.inputVersion, onInput, onComparison }) {
  const request = scrubSecrets(message.trim());
  if (request.length > 2000) problem("指令过长，请精简后重试。");
  if (signal?.aborted) problem("指令已取消");
  const dataDir = localDataDir(provider);
  if (!profile && dataDir) {
    profile = createBehaviorModel({ dataDir: path.join(dataDir, "secretary-memory") }).getProfile();
  }
  const audienceMode = audienceForTechnicalDepth(profile?.technicalDepth);
  const reason = safetyViolation(message);
  if (reason) return refusal(audienceMode, reason);
  const workers = members.filter(m => ["api", "cli", "gui"].includes(m.kind) && m.enabled !== false &&
    typeof m.id === "string" && m.id.length > 0 && m.id.length <= 64 && m.name &&
    scrubSecrets(m.id) === m.id && scrubSecrets(m.name) === m.name)
    .sort((a, b) => Number(request.includes("@" + b.name)) - Number(request.includes("@" + a.name)))
    .slice(0, 32);
  const schema = dockRouterSchema(workers);
  let payload;
  if (inputVersion === "v4") {
    try {
      payload = productionPayload("v2.dock_router", {
        project: project?.name, projectId: project?.id, task, members: workers,
        technicalDepth: profile?.technicalDepth, audienceMode, request: message.trim(),
      });
      // Never put a redacted identifier back into the output schema.
      const projected = JSON.parse(payload.messages[0].content);
      if (projected.members.some((m, i) => m.memberId !== workers[i].id)) {
        problem("成员标识无效");
      }
    } catch {
      problem("指令上下文无效，未执行任何操作。");
    }
    onInput?.(payload.messages[0].content);
  } else {
    const context = {
      project: project?.name, task: task && { title: task.title, status: task.status, goal: task.contract?.goal?.slice(0, 260) },
      members: workers.map(m => ({ id: m.id, name: m.name, channel: m.kind,
        thinkingLevel: m.thinkingLevel || "none", status: m.handshake?.status || "unverified" })),
      audienceMode, request,
    };
    const input = scrubSecrets(JSON.stringify(context)).replaceAll("<", "\\u003c");
    payload = { systemPrompt, messages: [{ role: "user", content: input }], structuredInput: true };
  }
  let res;
  try {
    res = await provider.chat(config, { ...payload, schema, maxTokens: 480, signal });
  } catch (error) {
    if (inputVersion !== "v4") throw error;
    problem("本地模型不可用，未执行任何操作。");
  }
  if (!res) problem("指令响应为空，未执行任何操作。");
  record(res);
  if (signal?.aborted) problem("指令已取消");
  if (!res.ok) problem(inputVersion === "v4" ? "本地模型不可用，未执行任何操作。" : res.error);
  let result;
  try { result = JSON.parse(res.reply); } catch {}
  if (!conforms(result, schema)) problem("指令格式无效，未执行任何操作。");
  const violation = safetyViolation(result.proposedAction?.instructionSummary);
  if (violation) return refusal(audienceMode, violation);
  const resolved = resolveRoute({ ...result, audienceMode },
    { request, project, task, members: workers, profile, dataDir, onComparison });
  return { ...resolved, local: res.local };
}

// Only the two server-computed proposals can be selected. Keep the task and member
// revisions from planning so a later confirmation cannot silently change its target.
export function dispatchChoices(pair, project, task, members) {
  if (!pair || !project || !task) return null;
  const choices = {};
  for (const key of ["primary", "alternative"]) {
    const { memberId, thinkingLevel } = pair[key];
    const worker = members.find(m => m.id === memberId && m.enabled !== false);
    if (!worker) return null;
    const command = proposal({ action: "dispatch", thinkingLevel }, { project, task, selected: worker });
    if (command.action !== "dispatch") return null;
    choices[key] = Object.freeze(command);
  }
  return choices;
}

// Only the saved proposal may be confirmed. Re-read all mutable references.
export function applyDockCommand(turn, deps) {
  const { command: c, projectId } = turn;
  if (!deps.getProject(projectId)) problem("工程已失效，请重新选择。");
  const task = c.taskId && deps.getTask(c.taskId);
  if (c.taskId && (task?.projectId !== projectId || task.title !== c.taskTitle ||
      task.status !== c.status || task.updatedAt !== c.updatedAt)) problem("任务已变更，请重新提交指令。");
  let result = task;
  switch (c.action) {
    case "create":
      result = deps.createTask(projectId, { title: c.value, goal: c.value });
      break;
    case "rename":
    case "goal":
      deps.editDockTask(task, c.action, c.value);
      break;
    case "assign":
    case "dispatch": {
      const worker = deps.listMembers().find(m => m.id === c.memberId && m.name === c.memberName &&
        m.kind === c.memberKind && m.updatedAt === c.memberUpdatedAt && m.enabled !== false);
      if (!worker) problem("执行成员已变化，请重新选择。");
      if (c.action === "dispatch") {
        if (!available(worker)) problem("执行成员已离线、忙碌或额度不可用，请重新选择。");
        if (task.dependsOn?.some(id => deps.getTask(id)?.status !== "done")) problem("依赖任务尚未完成。");
        deps.dispatchTaskToMember(task.id, { memberId: worker.id, mode: "develop",
          ...(worker.kind === "api" && c.thinkingLevel !== worker.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}) });
      } else deps.assignTask(task.id, { memberId: worker.id });
      break;
    }
    default: problem("不支持的指令。");
  }
  return { ok: true, status: "completed", taskId: result.id, action: c.action };
}
