/**
 * server/secretary/pre-router.mjs — L0 0ms 确定性预路由与按工程隔离的会话粘性 (sessionState)
 */

import { safetyViolation } from "./safety-guard.mjs";
import { readQuestion, workspaceQueryKind } from "./workspace-assistant.mjs";
import { isSkillCommand } from "./skill-runner.mjs";

const EXPLICIT_SECRETARY_RE = /^@(?:智能助手|助手|秘书|secretary|管家)(?:$|[\s,，:：;；!！?？])([\s\S]*)$/i;
const SHORT_FOLLOWUP_RE = /^(?:继续|按刚才说的|照上面|顺便|再帮我|然后|改成|换成|跑一下|测一下|修复它|应用吧)/;

const PANEL_NAMES = new Map([
  ["账本", "ledger"], ["token账本", "ledger"], ["账单", "ledger"],
  ["任务树", "tree"], ["工程树", "tree"], ["审批中心", "approvals"], ["审核中心", "approvals"],
  ["灵感", "inspiration"], ["灵感窗口", "inspiration"], ["【灵感】", "inspiration"],
]);

// Only the command dock has a client-side panel navigator. All other
// recognized reads are answered from server-owned state in either channel.
export function directRead(message, commandDock = false) {
  const text = readQuestion(message);
  if (!text) return null;
  if (commandDock) {
    const name = text.replace(/^(?:打开|进入|跳到|切换到)/, "").toLowerCase();
    const panel = PANEL_NAMES.get(name);
    if (panel) return { kind: "panel", panel, name };
  }
  if (/^(?:当前|选中)?任务(?:的)?(?:状态|进度|详情|目标)(?:是什么|如何|怎么样)?$/.test(text)) return { kind: "task" };
  if (/^(?:当前)?(?:工程|项目|任务树)(?:的)?(?:进度|完成情况)(?:如何|怎么样|是多少)?$/.test(text)) return { kind: "progress" };
  if (/^(?:当前)?(?:成员|团队|AI)(?:列表|清单|状态|额度|配额|额度情况|额度状态)$|^有哪些成员$/i.test(text)) return { kind: "members" };
  if (/^(?:重置|清除|解除|取消|恢复|复原|重设|设置|把|将|修改|更新|调低|调高|reset|clear)/i.test(text)) return null;
  const question = /[?？]$/.test(message.trim()) ? text.replace(/(额度|配额)(耗尽|紧张|充裕|用完|恢复)了?$/, "$1$2吗") : text;
  const quota = question.match(/^@?([\p{L}\p{N}_.-]+?)(?:的)?(?:额度|配额)(?:情况|状态|如何|怎么样|还剩多少|是否(?:耗尽|紧张|充裕)|(?:耗尽|紧张|充裕|用完|恢复)了?吗)?$/u);
  if (quota) return { kind: "members", member: quota[1] };
  if (workspaceQueryKind(message)) return { kind: "workspace" };
  return null;
}

export function createPreRouter() {
  // projectId -> Array<{ turnId, activeTaskId, lastMember, lastSkillId, summary, at }> (最近 3 轮)
  const projectSessions = new Map();

  function keyFor(projectId) {
    return projectId || "__global__";
  }

  function getRecentSession(projectId) {
    return projectSessions.get(keyFor(projectId)) || [];
  }

  function recordTurnSession(projectId, entry) {
    const k = keyFor(projectId);
    const list = projectSessions.get(k) || [];
    list.push({
      turnId: entry.turnId || null,
      activeTaskId: entry.activeTaskId || null,
      lastMember: entry.lastMember || null,
      lastSkillId: entry.lastSkillId || null,
      summary: String(entry.summary || "").slice(0, 280),
      at: new Date().toISOString(),
    });
    if (list.length > 3) list.splice(0, list.length - 3);
    projectSessions.set(k, list);
  }

  /**
   * L0 确定性预路由：
   * - 高危请求优先拦截，明确的本机查询不进入 L1
   * - @工程树 / @新功能 / @检查点 / @看改动 -> bypass_system (0ms)
   * - @秘书 / @Secretary -> secretary_l1 (explicitDelegate = true)
   * - @具体成员 -> bypass_direct (0ms 直控铁律，绝不改派)
   * - 无 @ 前缀 -> 若秘书已启用且有 Key，进入 secretary_l1（按 delegateFlag 决定 suggest 或 delegate），否则 bypass_disabled
   */
  function evaluate(
    rawMessage,
    {
      parsedCommand,
      projectId = null,
      selectedTaskId = null,
      secretaryEnabled = false,
      secretaryReady = false,
      directBypass = true,
      commandDock = false,
      delegationRequested = false,
      defaultDelegationMode = "suggest",
    } = {}
  ) {
    const text = String(rawMessage || "").trim();
    const recent = getRecentSession(projectId);
    const sticky = recent[recent.length - 1] || null;
    const inheritedTaskId = selectedTaskId || (SHORT_FOLLOWUP_RE.test(text) ? sticky?.activeTaskId : null) || null;

    // A direct target or a request to skip planning cannot skip safety.
    const reason = safetyViolation(text);
    if (reason) return { route: "refuse_unsafe", reason, inheritedTaskId };

    // 1. 显式 @秘书 触发放权托管
    const secMatch = text.match(EXPLICIT_SECRETARY_RE);
    const prompt = secMatch ? secMatch[1].trim() : text;
    if (isSkillCommand(prompt)) {
      return {
        route: "secretary_l1", skillCommand: true, explicitDelegate: false,
        delegationMode: "suggest", cleanPrompt: prompt, inheritedTaskId, recentSession: recent,
      };
    }
    // A plain task-tree progress question can also match the broad tree
    // keyword detector. Never send it to the tree generation planner.
    if (!parsedCommand?.explicitAt || secMatch) {
      const read = directRead(prompt, commandDock);
      if (read) return { route: "local_read", read, cleanPrompt: prompt, inheritedTaskId };
    }

    if (secMatch) {
      return {
        route: "secretary_l1",
        explicitDelegate: true,
        delegationMode: "delegate",
        cleanPrompt: String(secMatch[1] || "").trim() || "请分析当前工程进度并推进下一步",
        inheritedTaskId,
        recentSession: recent,
      };
    }

    // 2. 系统内置命令（@新功能 / @检查点 / @看改动 / @工程树）0ms 直通
    if (parsedCommand?.routeType === "system_command" || parsedCommand?.treeIntent) {
      return {
        route: "bypass_system",
        explicitDelegate: false,
        delegationMode: "direct",
        cleanPrompt: text,
        inheritedTaskId,
        recentSession: recent,
      };
    }

    // 3. 显式 @具体成员：遵循「主权在人」第一铁律，0ms 直通目标成员，绝不改派
    if ((parsedCommand?.explicitAt || parsedCommand?.routeType === "member") && parsedCommand?.memberId && directBypass !== false) {
      return {
        route: "bypass_direct",
        explicitDelegate: false,
        delegationMode: "direct",
        cleanPrompt: text,
        inheritedTaskId,
        recentSession: recent,
      };
    }

    // 4. 秘书未启用或未配置 API Key：无感回退原有路由
    if (!secretaryEnabled || !secretaryReady) {
      return {
        route: "bypass_disabled",
        explicitDelegate: false,
        delegationMode: "direct",
        cleanPrompt: text,
        inheritedTaskId,
        recentSession: recent,
      };
    }

    // 5. 未输入 @，交由秘书 L1 处理（默认建议档，若用户点亮放权开关或默认设为放权则进 delegate）
    const explicitDelegate = Boolean(delegationRequested || defaultDelegationMode === "delegate");
    return {
      route: "secretary_l1",
      explicitDelegate,
      delegationMode: explicitDelegate ? "delegate" : "suggest",
      cleanPrompt: text,
      inheritedTaskId,
      recentSession: recent,
    };
  }

  return {
    evaluate,
    getRecentSession,
    recordTurnSession,
  };
}
