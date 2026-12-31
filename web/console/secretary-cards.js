import { node, button, byId } from "./dom.js";
const onClick = (el, fn) => el.addEventListener("click", fn);

/** 大工程级 VS Code 按需探测与调试控件（仅面向整个工程根目录，绝不挂载到单个子任务卡，避免拖慢派工响应）。 */
export function createProjectVscodeControls({ project: proj, api, setStatus: s = () => {} }) {
const w = node("section", "task-vscode vscode-project-controls"), h = node("div", "sec-card-head"), d = node("span", "vscode-task-status"), meta = node("div", "sec-card-meta"), r = node("div", "actions-row"), i = encodeURIComponent(proj.id), u = (a = "") => `/api/projects/${i}/vscode${a && `/${a}`}`, B = {}, badge = node("span", "sec-badge");
let c = null, busy = false, q = 0;
w.dataset.vscodeProjectId = proj.id;
badge.textContent = "大工程 VS Code 调试";
d.textContent = "读取大工程配置…";
meta.textContent = `工程目录：${proj.rootPath || proj.name || proj.id}（仅支持整个大工程调试，不会在派工或单任务卡片自动探测）`;
h.append(badge, d);
for (const [a, l] of [["probe", "探测 VS Code"], ["binding", "绑定大工程 VS Code"], ["open", "打开整个工程"], ["debug", "生成大工程配置并调试"]]) {
const x = B[a] = node("button", "btn btn-xs");
x.type = "button";
x.dataset.ideAction = a;
x.textContent = l;
r.append(x);
}
w.append(h, meta, r);
function render() {
const e = c?.enabled === true, p = c?.probed === true, a = c?.available === true;
B.probe.disabled = busy || !c;
B.binding.textContent = e ? "解除大工程绑定" : "绑定大工程 VS Code";
B.binding.classList.toggle("btn-primary", !e);
B.binding.disabled = busy || !c;
for (const k of ["open", "debug"]) B[k].disabled = busy || !e || (p && !a);
B.debug.textContent = c?.launch?.exists ? "启动大工程调试" : "生成大工程配置并调试";
if (c) {
const cliText = !p ? "未探测 CLI（点击左侧按钮按需探测）" : (a ? `已检测 code CLI${c.version ? ` (${c.version})` : ""}` : "未检测到 code CLI");
d.textContent = `${e ? "已绑定" : "未绑定"} · ${cliText}${c.launch?.error ? " · launch.json 需修正" : ""}`;
}
}
async function refresh() {
const own = ++q;
try {
const result = await api("GET", u());
if (own !== q) return;
c = result;
render();
} catch (error) {
if (own !== q) return;
c = { enabled: false, probed: false, available: null };
d.textContent = `VS Code 状态读取失败：${error.message}`;
render();
}
}
async function run(operation, message) {
if (busy) return;
busy = true;
render();
try {
const result = await operation();
if (result && typeof result === "object" && "enabled" in result) c = { ...c, ...result };
else await refresh();
s(message(result));
} catch (error) {
s(`VS Code 操作失败：${error.message}`);
await refresh();
} finally {
busy = false;
render();
}
}
onClick(B.probe, () => run(() => api("POST", u("probe"), {}), (r) => r.available ? `已检测到本机 VS Code CLI（${r.version || r.cliPath}）。` : (r.reason || "未检测到本机 VS Code CLI。")));
onClick(B.binding, () => run(() => api("POST", u(), { enabled: !c?.enabled }), (r) => r.enabled ? "已绑定当前大工程到本机 VS Code。" : "已解除当前大工程 VS Code 绑定。"));
onClick(B.open, () => run(() => api("POST", u("open"), {}), (r) => `已请求 VS Code 打开大工程 ${r.rootPath || proj.name}。`));
onClick(B.debug, () => run(() => api("POST", u("debug"), {}), (r) => r.manualHint || (r.launch?.created ? "已为整个大工程生成 launch.json 并请求启动调试。" : "已请求启动大工程 VS Code 调试。")));
render();
refresh();
return w;
}

export function openProjectVscodeDialog({ project, api, setStatus = () => {}, showDialog }) {
const d = node("dialog", "submit-preview");
d.setAttribute("aria-label", "大工程 VS Code 调试");
d.onclose = () => d.remove();
const head = node("div", "sec-card-head");
head.append(node("strong", null, `VS Code 调试 · ${project.name || project.id}`), button("关闭", () => d.close(), "btn btn-xs"));
d.append(head, createProjectVscodeControls({ project, api, setStatus }));
showDialog(d);
return d;
}

export function createSecretaryCardRenderer({
state, api, setStatus, openSettingsModal, refreshSecretaryConfig, refreshMemoryBadge, openMemoryDrawer,
executeSecretaryUiAction, openFilePreview, upsertChatMessage, refreshProjectData, refreshInteractions,
openTaskReview, openMergeConflictEditor,
}) {
return function renderSecretaryCard(card, msg) {
const wrap = node("div", "sec-card");
const turn = (body, action = "confirm") => api("POST", `/api/secretary/turn/${encodeURIComponent(card.turnId)}/${action}`, body);

if (card.cardType === "merge_conflict_card" && card.proposal) {
  const proposal = card.proposal;
  const taskId = proposal.taskId || msg?.taskId || state.selectedTaskId || "";
  let txId = proposal.transactionId || null;
  const isManualOnly =
    proposal.strategy === "manual_review_required" ||
    proposal.conflictSeverity === "blocked_by_redaction_or_size";

  const severityMeta = {
    low: ["warn", "合并冲突 · 低"],
    medium: ["warn", "合并冲突 · 中"],
    high: ["err", "合并冲突 · 高"],
    blocked_by_redaction_or_size: ["err", "合并冲突 · 脱敏/超长拦截"],
  }[proposal.conflictSeverity] || ["warn", "合并冲突"];

  const recMember = proposal.recommendedMemberId
    ? state.members.find((m) => m.id === proposal.recommendedMemberId || m.name === proposal.recommendedMemberId)
    : null;
  const recMemberName = recMember?.name || proposal.recommendedMemberId || "";

  const strategyLabel =
    proposal.strategy === "local_tool_resolve"
      ? "隔离工具解决"
      : proposal.strategy === "delegate_member_rebase"
        ? `推荐 @${recMemberName || "成员"} 变基`
        : "仅人工核对";

  wrap.dataset.cardType = "merge_conflict_card";
  wrap.dataset.taskId = taskId;
  wrap.dataset.strategy = proposal.strategy || "";

  const head = node("div", "sec-card-head");
  const sevBadge = node("span", `sec-badge ${severityMeta[0]}`, severityMeta[1]);
  const stratBadge = node("span", "sec-badge", strategyLabel);
  const redlineBadge = node("span", "sec-badge warn", "严禁自动合入 · 需人工确认");
  head.append(sevBadge, stratBadge, redlineBadge);
  wrap.append(head);

  if (proposal.summary) {
    wrap.append(node("div", "sec-prompt-box", proposal.summary));
  }

  if (Array.isArray(proposal.conflictFiles) && proposal.conflictFiles.length) {
    const filesRow = node("div", "sec-files");
    filesRow.append(node("span", null, `冲突文件 (${proposal.conflictFiles.length})：`));
    proposal.conflictFiles.forEach((f) => {
      const blocked = f.action === "manual_only";
      const chip = node("button", `sec-file-chip${blocked ? " is-blocked" : ""}`, f.path);
      chip.type = "button";
      chip.title = `${f.action} · ${f.reason || ""}`;
      if (!String(f.path || "").startsWith("(")) {
        onClick(chip, () => openFilePreview?.(f.path));
      } else {
        chip.disabled = true;
      }
      filesRow.append(chip);
    });
    wrap.append(filesRow);
  }

  if (Array.isArray(proposal.toolPlan) && proposal.toolPlan.length) {
    const stepsBox = node("div", "sec-mc-steps");
    proposal.toolPlan.forEach((step, idx) => {
      const row = node("div", "sec-mc-step");
      const toolTag = node("code", "sec-mc-tool", step.tool);
      const desc = node(
        "span",
        null,
        `${idx + 1}. ${step.targetPath ? `${step.targetPath} — ` : ""}${step.purpose || ""}`
      );
      row.append(toolTag, desc);
      stepsBox.append(row);
    });
    wrap.append(stepsBox);
  }

  if (Array.isArray(proposal.safetyNotes) && proposal.safetyNotes.length) {
    const notes = node("div", "sec-mc-notes", proposal.safetyNotes.map((n) => `🛡 ${n}`).join("\n"));
    wrap.append(notes);
  }

  const outputPre = node("pre", "sec-raw-pre sec-mc-output");
  outputPre.hidden = true;

  const actions = node("div", "actions-row");
  const showOutput = (text) => {
    outputPre.hidden = false;
    outputPre.textContent = text;
  };
  const setButtonsDisabled = (flag) => {
    for (const child of actions.children) {
      if (child.tagName === "BUTTON") child.disabled = flag;
    }
  };
  const callMergeTool = (name, args) => api("POST", `/api/secretary/merge-tools/${encodeURIComponent(name)}`, args);

  const ensureTx = async () => {
    if (txId) return txId;
    const prep = await callMergeTool("merge.prepare", { taskId });
    txId = prep.transactionId || txId;
    return txId;
  };

  const runToolAction = async (label, fn) => {
    if (!taskId) {
      setStatus("缺少关联任务 ID，无法调用隔离合并工具。");
      return;
    }
    setButtonsDisabled(true);
    setStatus(`正在执行 ${label}…`);
    try {
      await fn();
    } catch (err) {
      showOutput(`[${label} 失败] ${err.message}`);
      setStatus(`${label} 失败：${err.message}`);
    } finally {
      setButtonsDisabled(false);
    }
  };

  if (!txId) {
    const btnPrepare = node("button", "btn btn-xs", "准备隔离事务 (merge.prepare)");
    btnPrepare.type = "button";
    btnPrepare.dataset.mergeTool = "merge.prepare";
    onClick(btnPrepare, () => runToolAction("merge.prepare", async () => {
      const res = await callMergeTool("merge.prepare", { taskId });
      txId = res.transactionId || txId;
      const files = Array.isArray(res.conflictFiles) ? res.conflictFiles : [];
      showOutput(
        `[merge.prepare] 事务 ${txId || "已创建"}\n冲突文件 (${files.length})：${files.join(", ") || "无"}`
      );
      setStatus(`已创建隔离合并事务 ${txId || ""}（未改动主分支）。`);
    }));
    actions.append(btnPrepare);
  }

  const btnConflicts = node("button", "btn btn-xs btn-primary", "检查冲突详情 (merge.conflicts)");
  btnConflicts.type = "button";
  btnConflicts.dataset.mergeTool = "merge.conflicts";
  onClick(btnConflicts, () => runToolAction("merge.conflicts", async () => {
    const id = await ensureTx();
    let res;
    try {
      res = await callMergeTool("merge.conflicts", { taskId, transactionId: id });
    } catch (err) {
      if (err.details?.code !== "TRANSACTION_EXPIRED") throw err;
      txId = null;
      const freshId = await ensureTx();
      res = await callMergeTool("merge.conflicts", { taskId, transactionId: freshId });
    }
    const files = Array.isArray(res.conflictFiles) ? res.conflictFiles : [];
    const lines = [
      `[merge.conflicts] 事务 ${res.transactionId || txId || "-"}`,
      `剩余冲突文件 (${files.length})：${files.join(", ") || "0 个（可校验候选提交）"}`,
    ];
    if (res.redacted) lines.push("⚠ 检测到脱敏占位，严禁自动 merge.resolve。");
    if (res.truncated) lines.push("⚠ 文件超长被截断，需人工核对。");
    showOutput(lines.join("\n"));
    setStatus(`冲突详情已拉取：剩余 ${files.length} 个冲突文件。`);
  }));
  actions.append(btnConflicts);

  if (!isManualOnly) {
    const btnEditor = node("button", "btn btn-xs btn-primary", "打开隔离区编辑器处理冲突");
    btnEditor.type = "button";
    btnEditor.dataset.mergeAction = "open_editor";
    onClick(btnEditor, async () => {
      if (typeof openMergeConflictEditor === "function") {
        await openMergeConflictEditor(taskId);
      } else if (typeof openTaskReview === "function") {
        await openTaskReview(taskId);
      }
    });
    actions.append(btnEditor);

    const btnVerify = node("button", "btn btn-xs", "校验候选提交 (merge.verify)");
    btnVerify.type = "button";
    btnVerify.dataset.mergeTool = "merge.verify";
    onClick(btnVerify, () => runToolAction("merge.verify", async () => {
      const id = await ensureTx();
      const verified = await callMergeTool("merge.verify", { taskId, transactionId: id });
      const commitShort = String(verified.candidateCommit || "").slice(0, 10) || "已生成";
      showOutput(
        `[merge.verify] 候选提交校验通过（${commitShort}）\n🛡 仍需你前往右侧审批中心显式点击「✅ 确认合并 → 完成」，系统不会自动合入主分支。`
      );
      await refreshProjectData?.();
      setStatus(`候选提交 ${commitShort} 验证通过，请在右侧审批中心显式确认合并。`);
    }));
    actions.append(btnVerify);
  }

  if (proposal.strategy === "delegate_member_rebase" && recMemberName) {
    const btnDelegate = node("button", "btn btn-xs btn-warn", `转交 @${recMemberName} 变基`);
    btnDelegate.type = "button";
    btnDelegate.dataset.mergeAction = "delegate_rebase";
    onClick(btnDelegate, () => {
      const paths = (proposal.conflictFiles || []).map((f) => f.path).filter((p) => p && !p.startsWith("(")).join("、");
      executeSecretaryUiAction?.({
        type: "ui.prefill_composer",
        text: `@${recMemberName} 请在隔离工作区处理任务「${taskId}」的合并冲突（${paths || "见冲突清单"}），解决后重跑验证，仅提交隔离分支，交由用户确认合入。`,
      });
      setStatus(`已将变基建议填入指令框，确认后发送给 @${recMemberName}。`);
    });
    actions.append(btnDelegate);
  }

  const btnRetriage = node("button", "btn btn-xs", "重新分诊");
  btnRetriage.type = "button";
  btnRetriage.dataset.mergeAction = "retriage";
  onClick(btnRetriage, () => runToolAction("重新分诊", async () => {
    const res = await api("POST", "/api/secretary/merge-conflict-triage", {
      taskId,
      projectId: state.currentProjectId || null,
      transactionId: txId,
      conflicts: (proposal.conflictFiles || []).map((f) => f.path).filter((p) => p && !p.startsWith("(")),
      trigger: "card_retriage",
    });
    const nextSummary = res?.proposal?.summary || "已重新生成合并冲突处置建议。";
    showOutput(`[重新分诊] 策略：${res?.proposal?.strategy || "-"}\n${nextSummary}`);
    setStatus("已刷新合并冲突分诊提案。");
  }));
  actions.append(btnRetriage);

  if (typeof openTaskReview === "function" && taskId) {
    const btnReview = node("button", "btn btn-xs", "前往审批中心");
    btnReview.type = "button";
    btnReview.dataset.mergeAction = "open_review";
    onClick(btnReview, () => openTaskReview(taskId));
    actions.append(btnReview);
  }

  wrap.append(actions, outputPre);
  return wrap;
}

if (card.cardType === "channel_recovery_card") {
  const row = node("div", "actions-row");
  wrap.append(card.recovery.rootCauseSummary, row);
  card.recovery.options.forEach((o, optionIndex) => {
    const b = button(o.label, async () => {
      for (const child of row.children) child.disabled = true;
      try {
        const res = await turn({ optionIndex });
        row.textContent = res.dispatched ? "已换道" : "已暂停";
      } catch (e) { row.textContent = e.message; }
    });
    b.title = o.reason;
    row.append(b);
  });
  return wrap;
}

if (card.cardType === "setup_card") {
const row = node("div", "actions-row");
const btn = node("button", "btn btn-xs btn-primary", "打开设置 → 智能助手");
onClick(btn, () => openSettingsModal("secretary"));
row.append(btn);
wrap.append(row);
return wrap;
}

if (card.cardType === "memory_card") {
const head = node("div", "sec-card-head");
const badge = node("span");
const isProp = card.subType === "high_sensitivity_proposal";
badge.className = `sec-badge ${isProp ? "warn" : "ok"}`;
badge.textContent = isProp ? "高敏感权限边界 · 0 静默自改" : "显式教导 · 已即时写入本地记忆";
head.append(badge);
wrap.append(head);

const actions = node("div", "actions-row");
if (isProp && card.proposal?.id) {
const okBtn = node("button", "btn btn-xs btn-primary", "确认采纳");
onClick(okBtn, async () => {
  okBtn.disabled = true;
  try {
    await api("POST", `/api/secretary/memory/proposals/${encodeURIComponent(card.proposal.id)}/resolve`, {
      decision: "approve",
    });
    await refreshSecretaryConfig();
    refreshMemoryBadge();
    setStatus("已批准高敏感权限边界提议。");
  } catch (err) {
    okBtn.disabled = false;
    setStatus(`处理提议失败：${err.message}`);
  }
});
const noBtn = node("button", "btn btn-xs", "拒绝");
onClick(noBtn, async () => {
  noBtn.disabled = true;
  try {
    await api("POST", `/api/secretary/memory/proposals/${encodeURIComponent(card.proposal.id)}/resolve`, {
      decision: "reject",
    });
    refreshMemoryBadge();
    setStatus("已拒绝该提议，保持原安全边界。");
  } catch (err) {
    noBtn.disabled = false;
    setStatus(`拒绝失败：${err.message}`);
  }
});
actions.append(okBtn, noBtn);
} else if (card.mutationId) {
const undoBtn = node("button", "btn btn-xs", "撤回此记忆");
onClick(undoBtn, async () => {
  undoBtn.disabled = true;
  try {
    await api("POST", `/api/secretary/memory/undo/${encodeURIComponent(card.mutationId)}`, {});
    refreshMemoryBadge();
    undoBtn.textContent = "已撤回";
    setStatus("已撤回刚刚写入的智能助手记忆。");
  } catch (err) {
    undoBtn.disabled = false;
    setStatus(`撤回失败：${err.message}`);
  }
});
actions.append(undoBtn);
}

const openDrawerBtn = node("button", "btn btn-xs", "管理记忆与习惯 →");
onClick(openDrawerBtn, () => {
const targetTab = card.entry?.scope === "global" ? "global" : "project";
openMemoryDrawer(targetTab);
});
actions.append(openDrawerBtn);
wrap.append(actions);
return wrap;
}

if (card.cardType === "guide_card" && card.plan?.uiActions?.length) {
const row = node("div", "actions-row");
card.plan.uiActions.forEach((act) => {
const b = node("button", "btn btn-xs btn-primary");
b.textContent = act.type === "ui.focus_panel"
  ? `定位面板：${act.panel}`
  : (act.type === "ui.prefill_composer" ? "填入指令框" : `切换模式：${act.mode}`);
onClick(b, () => executeSecretaryUiAction(act));
row.append(b);
});
wrap.append(row);
return wrap;
}

if (card.cardType === "suggestion_card" && card.plan) {
const plan = card.plan;
const head = node("div", "sec-card-head");
const badge = node("span", "sec-badge warn", "建议档 · 待你确认（未私自派工）");

const targetWrap = node("label");
targetWrap.style.display = "inline-flex";
targetWrap.style.alignItems = "center";
targetWrap.style.gap = "5px";
const targetLbl = node("span", null, "派发目标");
const targetSel = node("select", "pill-select");
const usableMembers = state.members.filter((m) => m.kind !== "mcp" && !m.hiddenCard);
if (!usableMembers.length && plan.suggestedMember) {
const opt = node("option");
opt.value = plan.suggestedMember;
opt.textContent = `@${plan.suggestedMember}`;
targetSel.append(opt);
} else {
usableMembers.forEach((m) => {
  const opt = node("option");
  opt.value = m.name;
  opt.textContent = `@${m.name} (${m.tier || m.kind})`;
  if (plan.suggestedMember && m.name.toLowerCase() === plan.suggestedMember.toLowerCase()) {
    opt.selected = true;
  }
  targetSel.append(opt);
});
}
targetWrap.append(targetLbl, targetSel);
head.append(badge, targetWrap);
wrap.append(head);

if (plan.fileRefs?.length) {
const filesRow = node("div", "sec-files");
const fTitle = node("span", null, "关联文件：");
filesRow.append(fTitle);
plan.fileRefs.forEach((ref) => {
  const chip = node("button", "sec-file-chip", `#${ref}`);
  onClick(chip, () => openFilePreview(ref));
  filesRow.append(chip);
});
wrap.append(filesRow);
}

const promptBox = node("div", "sec-prompt-box", plan.refinedPrompt || "");
wrap.append(promptBox);

const actions = node("div", "actions-row");
const runConfirm = async (btn, opts = {}) => {
const chosen = targetSel.value || plan.suggestedMember || "";
btn.disabled = true;
try {
  setStatus(`正在派给 @${chosen}…`);
  const res = await turn({
    targetMember: chosen,
    ...opts,
  });
  if (res.replyMessage) upsertChatMessage(res.replyMessage);
  await Promise.all([refreshProjectData(), refreshInteractions()]);
  setStatus(`@${chosen} 结果：${res.digest?.verdictLabel || "已回传"}`);
} catch (err) {
  btn.disabled = false;
  setStatus(`确认派发失败：${err.message}`);
}
};

const btnRead = node("button", "btn btn-xs btn-primary", "确认派发 (只读快答)");
onClick(btnRead, () => runConfirm(btnRead));

const btnWrite = node("button", "btn btn-xs", "隔离 Worktree 派发 (写入核验)");
onClick(btnWrite, () => runConfirm(btnWrite, { modeOverride: "write" }));

const btnEdit = node("button", "btn btn-xs", "填入输入框微调");
onClick(btnEdit, () => {
const chosen = targetSel.value || plan.suggestedMember || "";
const outcome = chosen && plan.suggestedMember && chosen.toLowerCase() !== plan.suggestedMember.toLowerCase()
  ? "overridden"
  : "edited";
api("POST", "/api/secretary/feedback", {
  turnId: card.turnId,
  projectId: state.currentProjectId || null,
  outcome,
  intent: plan.intent || "general",
  suggestedMember: plan.suggestedMember || "",
  finalMember: chosen,
}).catch(() => {});
executeSecretaryUiAction({
  type: "ui.prefill_composer",
  text: `${chosen ? `@${chosen} ` : ""}${plan.refinedPrompt || ""}`,
});
});

actions.append(btnRead, btnWrite, btnEdit);
wrap.append(actions);
return wrap;
}

if (card.cardType === "plan_card" && card.plan) {
const plan = card.plan;
const head = node("div", "sec-card-head");
const badge = node("span", "sec-badge warn", `放权计划待批准 · 共 ${plan.steps?.length || 0} 步`);
head.append(badge);
wrap.append(head);

const list = node("div", "sec-prompt-box");
list.textContent = (plan.steps || [])
.map((s, idx) => `${idx + 1}. [${s.mode === "write" ? "隔离写入" : "只读分析"}] @${s.member}：${s.promptTemplate}`)
.join("\n");
wrap.append(list);

const actions = node("div", "actions-row");
const approveAll = node("button", "btn btn-xs btn-primary", "批准执行全部步骤");
onClick(approveAll, async () => {
approveAll.disabled = true;
try {
  setStatus("正在执行全部步骤…");
  const res = await turn({});
  if (res.replyMessage) upsertChatMessage(res.replyMessage);
  await Promise.all([refreshProjectData(), refreshInteractions()]);
  setStatus(`计划执行完成：${res.digest?.verdictLabel || "已汇总"}`);
} catch (err) {
  approveAll.disabled = false;
  setStatus(`执行计划失败：${err.message}`);
}
});

const hasReadStep = (plan.steps || []).some((s) => s.mode === "read");
if (hasReadStep) {
const readOnlyBtn = node("button", "btn btn-xs", "仅跑只读步骤");
onClick(readOnlyBtn, async () => {
  readOnlyBtn.disabled = true;
  try {
    const res = await turn({ onlyReadSteps: true });
    if (res.replyMessage) upsertChatMessage(res.replyMessage);
    setStatus("只读步骤已完成。");
  } catch (err) {
    readOnlyBtn.disabled = false;
    setStatus(`只读执行失败：${err.message}`);
  }
});
actions.append(readOnlyBtn);
}

const cancelBtn = node("button", "btn btn-xs", "取消计划");
onClick(cancelBtn, async () => {
try {
  await turn({}, "cancel");
  setStatus("计划已取消。");
} catch (err) {
  setStatus(`取消失败：${err.message}`);
}
});

actions.prepend(approveAll);
actions.append(cancelBtn);
wrap.append(actions);
return wrap;
}

if (card.cardType === "digest_card" && card.digest) {
const dg = card.digest;
const head = node("div", "sec-card-head");
const badge = node("span");
const cls = dg.verdict === "verified_complete"
? "ok"
: (dg.verdict === "unsubstantiated_claim" ? "err" : "warn");
badge.className = `sec-badge ${cls}`;
badge.textContent = `真实性判定：${dg.verdictLabel || dg.verdict}`;
head.append(badge);
wrap.append(head);

if (dg.changes?.length) {
const filesRow = node("div", "sec-files");
const lbl = node("span", null, `Git 实证变更 (${dg.changes.length})：`);
filesRow.append(lbl);
dg.changes.slice(0, 12).forEach((ch) => {
  const chip = node("button", "sec-file-chip", ch.path);
  onClick(chip, () => openFilePreview(ch.path));
  filesRow.append(chip);
});
wrap.append(filesRow);
}

const targetTaskId = msg.taskId || state.selectedTaskId;
if (dg.canMarkTaskDone && targetTaskId) {
const actions = node("div", "actions-row");
const markBtn = node("button", "btn btn-xs btn-primary", "✅ 实证通过 · 同步任务节点为已完成");
onClick(markBtn, async () => {
  try {
    await api("POST", `/api/tasks/${encodeURIComponent(targetTaskId)}/approve`, {
      summary: dg.summary || "",
    });
    await refreshProjectData();
    setStatus("已根据 Git 实证完成任务。");
  } catch (err) {
    setStatus(`同步任务完成失败：${err.message}`);
  }
});
actions.append(markBtn);
wrap.append(actions);
} else if (dg.verdict === "unsubstantiated_claim") {
const guardNote = node("div");
guardNote.style.fontSize = "11px";
guardNote.style.color = "var(--status-error)";
guardNote.textContent = "🛡 任务树真实性守门已激活：未检测到真实 Git 代码改动，已禁止直接勾选完成。";
wrap.append(guardNote);
}

if (dg.steps?.length) {
const details = node("details", "sec-raw-details");
const sum = node("summary", null, `查看下游 AI 原始回复明细（${dg.steps.length} 步）`);
const pre = node("pre", "sec-raw-pre");
pre.textContent = dg.steps
  .map((s) => `【@${s.member} · ${s.mode === "write" ? "隔离写入" : "只读"}】\n${s.cleanedReply || s.error || "（无输出）"}`)
  .join("\n\n");
details.append(sum, pre);
wrap.append(details);
}
return wrap;
}

return wrap;
};
}

// Use the original approval request so stale subscriptions cannot bind a new member.
export function assistantDialogs(api, state, status) {
  const profile = byId("profile-view"), plans = byId("plan-view"), depth = byId("view-depth");
  const save = byId("save-depth"), stats = byId("profile-stats");
  for (const dialog of [profile, plans]) dialog.onkeydown = e => e.stopPropagation();
  depth.oninput = () => {
    const n = depth.valueAsNumber;
    byId("view-mode").textContent = (n < .34 ? "Vibe · 进度" : n < .67 ? "均衡" : "Pro · 实证") + " · " + Math.round(n*100) + "%";
  };
  byId("open-profile").onclick = async e => {
    e.stopPropagation();
    try {
      const { behaviorProfile: p } = await api("GET", "/api/secretary/memory");
      depth.value = p.technicalDepth;
      depth.oninput();
      const w = p.W_user, percent = n => Math.round(n * 100) + "%";
      const usage = Object.entries(p.invocationIntensity).sort((a,b) => b[1]-a[1]).slice(0,3)
        .map(([id,n]) => (state.members.find(m => m.id === id)?.name || id) + " " + percent(n));
      stats.textContent = [
        p.coldStart ? "尚无反馈，使用默认权重" : "已学习 " + p.sampleCount + " 次反馈",
        "质量 " + percent(w.quality) + " · 费用 " + percent(w.cost) + " · 额度 " + percent(w.quota),
        "速度 " + percent(w.speed) + " · 习惯 " + percent(w.habit),
        "常用成员强度  " + (usage.join(" · ") || "暂无记录"),
      ].join("\n");
      profile.showModal();
    } catch (err) { status(err.message); }
  };
  save.onclick = async () => {
    save.disabled = true;
    try {
      await api("PUT", "/api/secretary/memory/technical-depth", { technicalDepth: depth.valueAsNumber });
      profile.close();
      status("视角已保存，下次生成时生效");
    } catch (err) { stats.textContent = err.message; }
    finally { save.disabled = false; }
  };
  return function show(prompt) {
    if (!prompt) return;
    byId("plan-title").textContent = "@" + prompt.clientId + " · 选择订阅";
    const box = byId("plan-options");
    box.replaceChildren(...prompt.options.map(selectedOption => button(selectedOption, async () => {
      for (const b of box.children) b.disabled = true;
      try {
        const res = await api("POST", "/api/interactions/" + encodeURIComponent(prompt.requestId) + "/resolve",
          { action: "choose", selectedOption });
        if (res.subscriptionPrompt) return show(res.subscriptionPrompt);
        plans.close();
      } catch (err) { plans.close(); status(err.message); }
    })));
    if (!plans.open) plans.showModal();
  };
}

export function comparisonCard(data, members, select) {
  const box = node("div", "mini-compare");
  if (data.dispatchCompare.audienceMode === "pro_dev") box.append(data.dispatchCompare.primary.refinedInstruction);
  for (const key of ["primary", "alternative"]) {
    const option = data.dispatchCompare[key];
    const name = members.find(m => m.id === option.memberId)?.name || option.memberId;
    const label = "@" + name + (option.channel === "api" ? " · API · " + option.thinkingLevel : " · " + option.channel);
    const b = button(label + "\n" + option.relativeValueReason, () => select(key), "btn dispatch-choice");
    b.disabled = !data.canSelect;
    box.append(b);
  }
  box.append(data.canSelect ? "选定方案后仍需确认派工" : "当前仅供比较");
  return box;
}
