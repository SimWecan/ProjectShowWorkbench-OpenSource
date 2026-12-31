// v1 契约由本地秘书和 Lite 共用。模板仅描述建议步骤，不能授予写入或发布权限。
function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function schema(fields) {
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(fields),
    properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [
      key, type === "strings" ? { type: "array", items: { type: "string" } } : { type },
    ])),
  };
}

function pack(id, title, trigger, steps, stopOn, input, output) {
  return {
    id, version: 1, title, trigger, stopOn,
    steps: steps.map((goal, i) => ({ id: `s${i + 1}`, goal, dependsOn: i ? [`s${i}`] : [] })),
    inputSchema: schema({ taskId: "string", ...input }),
    outputSchema: schema({ summary: "string", evidence: "strings", ...output }),
  };
}

export const SKILL_PACKS = freeze([
  pack("skill.cross_review", "代码评审", "检查代码改动与风险",
    ["核对变更范围", "审查差异", "汇总风险"], "缺少真实差异时不作通过判断",
    { diff: "string", allowedPaths: "strings" }, { findings: "strings", outOfScope: "strings" }),
  pack("skill.bug_triage_relay", "测试修复", "定位并修复失败测试",
    ["复现失败", "提出最小修复", "复跑验证"], "未复跑成功时不得宣称已修复",
    { verifyCommands: "strings", failure: "string" }, { fix: "string", verified: "boolean" }),
  pack("skill.repo_guide_and_tree", "进度同步", "根据验收证据同步任务树",
    ["核对任务状态", "生成进度建议"], "没有验收证据时不得标记完成",
    { status: "string", checks: "strings" }, { proposedStatus: "string", blockers: "strings" }),
  pack("skill.ledger_reconcile", "账本核对", "核对分区用量与任务增量",
    ["核对归因", "比较增量"], "缺少基线时不得推算费用",
    { partition: "string", baseline: "integer", current: "integer" },
    { deltaTokens: "integer", anomalies: "strings" }),
  pack("skill.release_package", "发布打包", "检查版本与构建产物",
    ["检查版本和回归结果", "核对清单与校验和"], "测试失败或未获批准时不得发布",
    { version: "string", artifacts: "strings" }, { checksums: "strings", blockers: "strings" }),
]);

export const SKILL_IDS = Object.freeze(SKILL_PACKS.map(({ id }) => id));
export const GENERAL_DISPATCH = "skill.general_dispatch";

export function normalizeSkillId(id, intent) {
  if (SKILL_IDS.includes(id) || id === GENERAL_DISPATCH) return id;
  switch (intent) {
    case "diagnose": return "skill.bug_triage_relay";
    case "review": return "skill.cross_review";
    case "organize":
    case "ui_nav": return "skill.repo_guide_and_tree";
    default: return GENERAL_DISPATCH;
  }
}
