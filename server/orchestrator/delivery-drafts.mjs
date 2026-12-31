/**
 * server/orchestrator/delivery-drafts.mjs — P6.7 分组 Commit 草案与当日工程日报
 *
 * 纯证据生成器：不执行 Git、不写文件，只消费审核快照、审计事件与账本摘要。
 */

import { scrubSecrets } from "../core/protocol.mjs";

const MODULE_ORDER = ["orchestrator", "console", "test", "docs", "scripts", "root", "other"];

function cleanText(value, maxLength = 600) {
  return scrubSecrets(String(value ?? "").replace(/[\r\n]+/g, " ").trim()).slice(0, maxLength);
}

function cleanMultiline(value, maxLength = 12000) {
  return scrubSecrets(String(value ?? "").replace(/\r\n?/g, "\n").trim()).slice(0, maxLength);
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function moduleForPath(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.startsWith("server/orchestrator/")) return "orchestrator";
  if (normalized.startsWith("web/console/")) return "console";
  if (normalized.startsWith("test/")) return "test";
  if (normalized.startsWith("docs/")) return "docs";
  if (normalized.startsWith("scripts/")) return "scripts";
  return normalized.includes("/") ? "other" : "root";
}

function typeForDraft(title, module) {
  if (module === "docs") return "docs";
  if (module === "test") return "test";
  if (/修复|缺陷|回归|fix(?:es|ed)?\b|bug\b/i.test(title)) return "fix";
  if (/重构|refactor/i.test(title)) return "refactor";
  return "feat";
}

function verificationEvidence(lastVerify) {
  if (!lastVerify || typeof lastVerify !== "object") {
    return { status: "not_run", label: "未实跑", passedCount: 0, failedCount: 0, totalCount: 0 };
  }
  const passedCount = finiteNumber(lastVerify.passedCount);
  const failedCount = finiteNumber(lastVerify.failedCount);
  const totalCount = finiteNumber(lastVerify.totalCount) || passedCount + failedCount;
  return {
    status: lastVerify.allPassed ? "passed" : "failed",
    label: lastVerify.allPassed
      ? `${passedCount} 通过，${failedCount} 失败`
      : `${passedCount} 通过，${failedCount} 失败`,
    passedCount,
    failedCount,
    totalCount,
  };
}

function approvalForReview(review, auditEvents) {
  return (Array.isArray(auditEvents) ? auditEvents : []).find((event) =>
    event?.type === "task.approved" &&
    event?.taskId === review?.taskId &&
    (!review?.projectId || !event?.projectId || event.projectId === review.projectId)
  ) || null;
}

/** 按真实改动文件所属模块生成可编辑、可复制的 Conventional Commit 草案。 */
export function buildCommitDrafts({ review, auditEvents = [] } = {}) {
  if (!review || typeof review !== "object") return [];
  const stats = Array.isArray(review.fileStats) ? review.fileStats : [];
  const groups = new Map();
  for (const stat of stats) {
    const filePath = cleanText(stat?.path, 300);
    if (!filePath) continue;
    const module = moduleForPath(filePath);
    if (!groups.has(module)) groups.set(module, []);
    groups.get(module).push({
      path: filePath,
      added: finiteNumber(stat?.added),
      deleted: finiteNumber(stat?.deleted),
      outOfScope: Array.isArray(review.outOfScopeFiles) && review.outOfScopeFiles.includes(stat?.path),
      forbidden: Array.isArray(review.forbiddenHits) && review.forbiddenHits.includes(stat?.path),
    });
  }

  const approval = approvalForReview(review, auditEvents);
  const verify = verificationEvidence(review.lastVerify);
  const title = cleanText(review.title || review.taskId || "更新任务交付", 100)
    .replace(/^P\d+(?:\.\d+)?\s*[·:：-]?\s*/i, "") || "更新任务交付";
  const outOfScopeFiles = (Array.isArray(review.outOfScopeFiles) ? review.outOfScopeFiles : [])
    .map((file) => cleanText(file, 300));

  return [...groups.entries()]
    .sort(([a], [b]) => {
      const ai = MODULE_ORDER.indexOf(a);
      const bi = MODULE_ORDER.indexOf(b);
      return (ai < 0 ? MODULE_ORDER.length : ai) - (bi < 0 ? MODULE_ORDER.length : bi) || a.localeCompare(b);
    })
    .map(([module, files]) => {
      const type = typeForDraft(title, module);
      const subject = `${type}(${module}): ${title}`.slice(0, 120);
      const added = files.reduce((sum, file) => sum + file.added, 0);
      const deleted = files.reduce((sum, file) => sum + file.deleted, 0);
      const scopedFiles = files.filter((file) => file.outOfScope || file.forbidden);
      const cost = review.taskCost?.reviewCost;
      const hasCost = Boolean(cost?.hasUsage);
      const costLabel = hasCost
        ? `${finiteNumber(cost.totalTokens).toLocaleString("en-US")} tokens，${review.taskCost?.symbol || ""}${finiteNumber(cost.cost)}`
        : "无任务账本记录";
      const lines = [
        subject,
        "",
        `改动证据：${files.length} 个文件，+${added} / -${deleted}。`,
        ...files.map((file) => `- ${file.path}（+${file.added} / -${file.deleted}）`),
        `验证：${verify.label}${verify.status !== "not_run" ? `（共 ${verify.totalCount} 项）` : ""}。`,
        `Scope：${review.scopeBlocked || outOfScopeFiles.length ? "存在越界风险，提交前必须处理越界文件" : "未发现越界文件"}。`,
        ...((review.scopeBlocked || outOfScopeFiles.length)
          ? (scopedFiles.length ? scopedFiles : outOfScopeFiles.map((path) => ({ path }))).map((file) => `- 越界：${file.path}`)
          : []),
        approval
          ? `审批通过：${cleanText(approval.approvedBy || "user", 80)}。`
          : "审批：未找到审批通过审计，不得视为已审批。",
        `任务成本：${costLabel}。`,
        "说明：以上为草案，未执行 Git 暂存或提交。",
      ];
      return {
        module,
        type,
        subject: cleanText(subject, 120),
        message: cleanMultiline(lines.join("\n"), 12000),
        files: files.map((file) => file.path),
        evidence: {
          totalAdded: added,
          totalDeleted: deleted,
          verification: verify,
          scopeBlocked: Boolean(review.scopeBlocked || outOfScopeFiles.length),
          outOfScopeFiles: files.filter((file) => file.outOfScope || file.forbidden).map((file) => file.path),
          approved: Boolean(approval),
          approvedBy: approval ? cleanText(approval.approvedBy || "user", 80) : null,
          hasCost,
        },
      };
    });
}

/** 严格校验 YYYY-MM-DD，并按运行环境的本机时区解释日报日期。 */
export function normalizeDigestDate(value) {
  if (value === undefined || value === null) {
    const now = new Date();
    return [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
    ].join("-");
  }
  const text = String(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) {
    throw Object.assign(new Error("date 必须为真实的 YYYY-MM-DD 日历日期"), { statusCode: 400 });
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(year, month - 1, day);
  if (parsed.getFullYear() !== year || parsed.getMonth() !== month - 1 || parsed.getDate() !== day) {
    throw Object.assign(new Error("date 必须为真实的 YYYY-MM-DD 日历日期"), { statusCode: 400 });
  }
  return text;
}

function timestampOnLocalDate(value, date) {
  if (!value) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  const local = [
    parsed.getFullYear(),
    String(parsed.getMonth() + 1).padStart(2, "0"),
    String(parsed.getDate()).padStart(2, "0"),
  ].join("-");
  return local === date;
}

function taskActivityDate(task) {
  return task?.evidence?.verifiedAt || task?.updatedAt || task?.createdAt || null;
}

/** 生成按本机日期与工程隔离的当日工程日报；自动完成父节点单独披露，不冒充真实执行。 */
export function buildDailyDigest({ project, tasks = [], auditEvents = [], ledgerSummary = null, date } = {}) {
  const digestDate = normalizeDigestDate(date);
  const projectId = project?.id || "";
  const projectTasks = (Array.isArray(tasks) ? tasks : []).filter((task) =>
    task && (!projectId || task.projectId === projectId) && timestampOnLocalDate(taskActivityDate(task), digestDate)
  );
  const realCompleted = projectTasks.filter((task) => task.status === "done" && Array.isArray(task.runs) && task.runs.length > 0);
  const autoParents = projectTasks.filter((task) => task.status === "done" && (!Array.isArray(task.runs) || task.runs.length === 0));
  const followUp = projectTasks.filter((task) => !["done", "cancelled"].includes(task.status));
  const verifiedTasks = projectTasks.filter((task) => task?.evidence?.verifyRun);
  const verifyPassed = verifiedTasks.reduce((sum, task) => sum + finiteNumber(task.evidence.verifyRun.passedCount), 0);
  const verifyFailed = verifiedTasks.reduce((sum, task) => sum + finiteNumber(task.evidence.verifyRun.failedCount), 0);
  const reworks = projectTasks.reduce((sum, task) => sum + (Array.isArray(task.reworkHistory) ? task.reworkHistory.length : 0), 0);
  const scopeRiskTasks = projectTasks.filter((task) => (task.evidence?.outOfScopeFiles || []).length > 0);
  const approvals = (Array.isArray(auditEvents) ? auditEvents : []).filter((event) =>
    event?.type === "task.approved" &&
    (!projectId || event.projectId === projectId) &&
    timestampOnLocalDate(event.ts, digestDate)
  );
  const totals = ledgerSummary?.totals || {};
  const hasLedger = finiteNumber(totals.calls) > 0;
  const totalTokens = finiteNumber(totals.totalTokens);
  const cost = finiteNumber(totals.cost);
  const symbol = ledgerSummary?.symbol || (ledgerSummary?.currency === "CNY" ? "¥" : (ledgerSummary?.currency || ""));
  const ledgerLabel = hasLedger
    ? `${finiteNumber(totals.calls)} 次调用，${totalTokens.toLocaleString("en-US")} tokens，${symbol}${cost}`
    : "当日暂无账本记录";
  const lines = [
    `# ${cleanText(project?.name || "未命名工程", 120)} · ${digestDate} 工程日报`,
    "",
    "## 当日概览",
    `- 真实完成任务：${realCompleted.length}（仅统计有执行记录的节点）。`,
    `- 待跟进任务：${followUp.length}。`,
    `- 返工：${reworks} 轮；审批通过审计：${approvals.length} 条。`,
    `- 验证证据：${verifyPassed} 通过，${verifyFailed} 失败；未实跑任务不计入通过数。`,
    `- 越界风险任务：${scopeRiskTasks.length}。`,
    `- 当日 Token：${ledgerLabel}。`,
    "",
    "## 真实完成",
    ...(realCompleted.length
      ? realCompleted.map((task) => {
        const verify = task.evidence?.verifyRun;
        const verification = verify
          ? `${finiteNumber(verify.passedCount)} 通过，${finiteNumber(verify.failedCount)} 失败`
          : "未实跑";
        return `- ${cleanText(task.title || task.id, 200)}：${verification}。`;
      })
      : ["- 当日暂无带执行记录的完成任务。"]),
    ...(autoParents.length
      ? ["", "## 自动完成父节点（不计入真实完成数）", ...autoParents.map((task) => `- ${cleanText(task.title || task.id, 200)}`)]
      : []),
    "",
    "## 待跟进与风险",
    ...(followUp.length
      ? followUp.map((task) => {
        const reworkCount = Array.isArray(task.reworkHistory) ? task.reworkHistory.length : 0;
        const oos = task.evidence?.outOfScopeFiles || [];
        return `- ${cleanText(task.title || task.id, 200)}：状态 ${cleanText(task.status, 40)}${reworkCount ? `，返工 ${reworkCount} 轮` : ""}${oos.length ? `，越界文件 ${oos.map((file) => cleanText(file, 300)).join("、")}` : ""}。`;
      })
      : ["- 当日暂无状态更新中的待跟进任务。"]),
    "",
    "> 本日报由真实任务、验证、审批与账本证据生成；未执行 Git 暂存或提交。",
  ];

  return {
    date: digestDate,
    projectId,
    projectName: cleanText(project?.name || "未命名工程", 120),
    summary: {
      completed: realCompleted.length,
      autoCompletedParents: autoParents.length,
      followUp: followUp.length,
      reworks,
      approvals: approvals.length,
      verifyPassed,
      verifyFailed,
      scopeRiskTasks: scopeRiskTasks.length,
      hasLedger,
      calls: hasLedger ? finiteNumber(totals.calls) : 0,
      totalTokens: hasLedger ? totalTokens : 0,
      cost: hasLedger ? cost : 0,
      currency: ledgerSummary?.currency || "",
    },
    markdown: scrubSecrets(lines.join("\n")),
  };
}
