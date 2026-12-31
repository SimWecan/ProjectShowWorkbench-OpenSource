/**
 * orchestrator/router.mjs — 动态 @ 命令词法解析、默认总规划路由与权限双模隔离
 */

import { detectProjectTreeIntent } from "./project-tree.mjs";

const SYSTEM_COMMANDS = [
  { command: "@智能助手", action: "secretary_delegate", label: "放权智能助手（本机离线模型）规划、分派多 AI 并提纯汇报" },
  { command: "@秘书", action: "secretary_delegate", label: "兼容别名：放权智能助手规划与分派多 AI" },
  { command: "@灵感", action: "open_inspiration", label: "打开灵感记录界面，由智能助手整理并一键生成新任务树" },
  { command: "@新功能", action: "create_feature_draft", label: "创建草稿任务节点" },
  { command: "@任务树", action: "project_tree", label: "让 AI 生成/修改任务树（HTML 格式自动同步）" },
  { command: "@工程树", action: "project_tree", label: "让 AI 生成/修改工程进度树（HTML 格式自动同步）" },
  { command: "@打开终端", action: "open_terminal", label: "打开工程或任务 worktree 终端" },
  { command: "@查看差异", action: "view_diff", label: "查看当前任务变更差异" },
  { command: "@交叉复审", action: "cross_review", label: "发起只读交叉复审" },
  { command: "@创建检查点", action: "create_checkpoint", label: "保存工作区轻量检查点" },
];

export function createCommandRouter({ memberRegistry, defaultPlannerName = "Kimi" } = {}) {
  function autocomplete(prefix = "") {
    const q = String(prefix || "").replace(/^@/, "").toLowerCase();
    const members = memberRegistry.list().filter((m) => !m.hiddenCard);

    const localClients = members
      .filter((m) => m.kind !== "api" && (!q || m.name.toLowerCase().includes(q)))
      .map((m) => ({
        insert: `@${m.name} `,
        id: m.id,
        name: m.name,
        kind: m.kind,
        tier: m.tier,
        handshakeStatus: m.handshake?.status || "unverified",
      }));

    const apiMembers = members
      .filter((m) => m.kind === "api" && (!q || m.name.toLowerCase().includes(q)))
      .map((m) => ({
        insert: `@${m.name} `,
        id: m.id,
        name: m.name,
        kind: "api",
        tier: m.tier,
        model: m.model,
        handshakeStatus: m.handshake?.status || "unverified",
      }));

    const commands = SYSTEM_COMMANDS.filter((c) => !q || c.command.toLowerCase().includes(q));
    return { localClients, apiMembers, commands };
  }

  function resolveDefaultPlanner() {
    const all = memberRegistry.list();
    return (
      all.find((m) => m.role === "planner") ||
      memberRegistry.findByName(defaultPlannerName) ||
      all.find((m) => m.kind !== "mcp") ||
      null
    );
  }

  function parse(rawMessage, { mode = "discuss", selectedTaskId = null } = {}) {
    const text = String(rawMessage || "").trim();
    const safeMode = mode === "develop" ? "develop" : "discuss"; // 默认只讨论，禁止静默改码
    const fileRefs = [...text.matchAll(/#([a-zA-Z0-9._/\-]+)/g)].map((m) => m[1]);
    const treeIntent = detectProjectTreeIntent(text);

    // 1. 匹配系统命令（兼容中英文标点分隔）
    for (const sys of SYSTEM_COMMANDS) {
      if (text === sys.command || new RegExp(`^${sys.command}[\\s,，:：;；]`).test(text)) {
        const body = text.slice(sys.command.length).replace(/^[\s,，:：;；]+/, "").trim();
        // @工程树 交由默认总规划 AI 带着工程树意图执行
        if (sys.action === "project_tree") {
          const planner = resolveDefaultPlanner();
          return {
            routeType: "default_planner",
            memberId: planner?.id || null,
            memberName: planner?.name || null,
            memberKind: planner?.kind || "unknown",
            body: body || "帮我根据当前工程目录生成工程树",
            fileRefs,
            mode: safeMode,
            allowWrite: safeMode === "develop",
            selectedTaskId,
            treeIntent: treeIntent || { keyword: "工程树", action: "generate", wantsHtml: true },
          };
        }
        return {
          routeType: "system_command",
          action: sys.action,
          command: sys.command,
          body,
          fileRefs,
          mode: safeMode,
          selectedTaskId,
          treeIntent,
        };
      }
    }

    // 2. 匹配动态 @ 成员（兼容 "@DeepSeek-Harness，帮我生成工程树" 等中文逗号/冒号紧贴写法）
    const atMatch = text.match(/^@([^\s,，:：;；!！?？]+)(?:[\s,，:：;；]+([\s\S]*))?$/);
    if (atMatch) {
      const target = memberRegistry.findByName(atMatch[1]);
      if (target) {
        return {
          routeType: "member",
          explicitAt: true,
          memberId: target.id,
          memberName: target.name,
          memberKind: target.kind,
          body: (atMatch[2] || "").trim(),
          fileRefs,
          mode: safeMode,
          allowWrite: safeMode === "develop",
          selectedTaskId,
          treeIntent,
        };
      }
    }

    // 3. 未指定 @ 时默认发送给总规划 AI（无成员时不硬编码回退 Kimi）
    const planner = resolveDefaultPlanner();

    return {
      routeType: "default_planner",
      memberId: planner?.id || null,
      memberName: planner?.name || null,
      memberKind: planner?.kind || "unknown",
      body: text,
      fileRefs,
      mode: safeMode,
      allowWrite: safeMode === "develop",
      selectedTaskId,
      treeIntent,
    };
  }

  return {
    autocomplete,
    parse,
  };
}
