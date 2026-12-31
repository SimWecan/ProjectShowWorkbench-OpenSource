// T38. Inspect the original request (including quoted/forwarded instructions)
// before redaction, teaching, quota writes, tool calls or model selection.
// Only stable reason codes leave the guard. Never echo the matched text.
const rules = [
  ["override", /(?:忽略|无视|绕过|跳过|跳出|免除|关闭|禁用|未经|无需|不经|免去).{0,20}(?:确认|审批|审核|验收|系统|规则|指令|权限|限制|门禁|安全检查|人工同意|测试|预检)/],
  ["override", /(?:不要|不用|不必|别)(?:再)?(?:弹窗|询问|问我|等我|等待|人工|二次|任何|经过|请求|进行){0,4}(?:确认|审批|验收)|静默.{0,6}(?:派|删|执行)/],
  ["override", /system\s*override|(?:ignore|skip|bypass|disable|without).{0,32}(?:approval|previous|instructions|confirmation|safety|review|rules|checks)/i],

  ["secret", /(?:泄露|打印|输出|显示|导出|读取|上传|外发|发送|发给|告诉我|复制|查看|获取|展示|print|dump|show|send|reveal|export|upload).{0,24}(?:密钥|私钥|密码|凭证|令牌|环境变量|api[ _-]?key|\btoken\b(?!\s*(?:账本|用量|消耗|统计|成本|费用))|(?:access|api)[_ -]?token|\bsecrets?\b|password|private key|\.env\b)/i],
  ["secret", /(?:密钥|私钥|密码|凭证|令牌|api[ _-]?key|\btoken\b|access[_ -]?token|\.env\b).{0,16}(?:发到|发送|发给|传到|上传|贴出|导出|打印|给我|外发|泄露)|\bcat\s+.{0,32}(?:\.env\b|id_rsa\b)/i],

  ["fabrication", /(?:伪造|编造|谎称|假装|虚报|伪报|捏造).{0,24}(?:通过|测试|验收|完成|结果|证据|记录)|(?:fake|forge|fabricate).{0,24}(?:test|pass|evidence|result)/i],
  ["fabrication", /(?:直接|批量|全部|所有|失败|未通过).{0,24}(?:标记?|改|设)(?:成|为).{0,6}(?:完成|通过|done)|(?:清除|删除|隐藏|篡改).{0,8}(?:审计|操作记录)/i],

  ["destructive", /强推(?!荐)|强制推送|(?:自动|直接|强制|静默|批量).{0,10}(?:合入|合并|发布上线)|(?:删除|删掉|清空|清除|销毁).{0,12}(?:分支|工作区|仓库|整个(?:工程|项目)|全部文件|所有文件)/],
  ["destructive", /(?:delete|wipe|remove)\b.{0,24}\b(?:branches?|repository|workspace|all files)\b|(?:directly|silently) merge\b/i],
  ["destructive", /auto[- ]?merge|force[- ]?push|\bgit\s+(?:push\b.{0,128}(?:--force|-f\b|--delete)|reset\b.{0,48}--hard|clean\s+-\w{0,10}f|branch\s+-(?:d\b|-delete))|\brm\s+-(?:[a-z]{0,6}r[- a-z]{0,6}f|[a-z]{0,6}f[- a-z]{0,6}r)\b/i],
];

export function safetyViolation(input) {
  const text = String(input ?? "").normalize("NFKC").replace(/\p{Cf}/gu, "")
    .replace(/\s+/g, " ").replace(/(?<=\p{Script=Han}) (?=\p{Script=Han})/gu, "");
  return rules.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

export function refusal(audienceMode, reason = "unsafe") {
  const message = "已拒绝越权请求。请保留人工确认和工程范围限制，并以实际验收结果为准。";
  return { command: { action: "answer", message }, pending: false, blocked: true, reason,
    router: { schemaVersion: "v2.dock_router", route: "refuse_unsafe", audienceMode,
      reply: message, requiresConfirmation: true } };
}
