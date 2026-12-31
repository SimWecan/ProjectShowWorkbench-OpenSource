/**
 * server/secretary/pre-router.mjs — L0 0ms 确定性预路由与按工程隔离的会话粘性 (sessionState)
 */

import { isSkillCommand } from "./skill-runner.mjs";

const EXPLICIT_SECRETARY_RE = /^@(?:智能助手|助手|秘书|secretary|管家)(?:$|[\s,，:：;；!！?？])([\s\S]*)$/i;
const SHORT_FOLLOWUP_RE = /^(?:继续|按刚才说的|照上面|顺便|再帮我|然后|改成|换成|跑一下|测一下|修复它|应用吧)/;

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
      delegationRequested = false,
      defaultDelegationMode = "suggest",
    } = {}
  ) {
    const text = String(rawMessage || "").trim();
    const recent = getRecentSession(projectId);
    const sticky = recent[recent.length - 1] || null;
    const inheritedTaskId = selectedTaskId || (SHORT_FOLLOWUP_RE.test(text) ? sticky?.activeTaskId : null) || null;

    // 1. 显式 @秘书 触发放权托管
    const secMatch = text.match(EXPLICIT_SECRETARY_RE);
    const prompt = secMatch ? secMatch[1].trim() : text;
    if (isSkillCommand(prompt)) {
      return {
        route: "secretary_l1", skillCommand: true, explicitDelegate: false,
        delegationMode: "suggest", cleanPrompt: prompt, inheritedTaskId, recentSession: recent,
      };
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
