import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildDeterministicMergeConflictPlan,
  MERGE_TOOL_ALLOWLIST,
} from "../server/secretary/merge-conflict-assistant.mjs";
import { createSecretaryEngine } from "../server/secretary/index.mjs";

test("buildDeterministicMergeConflictPlan handles low-severity single-file conflict with strict non-publish tool plan", () => {
  const plan = buildDeterministicMergeConflictPlan({
    task: { id: "tsk_m1", title: "更新路由鉴权中间件" },
    conflictDetails: {
      transactionId: "mtx_001",
      conflicts: ["server/routes/api.mjs"],
    },
    technicalDepth: 0.9,
  });

  assert.equal(plan.schemaVersion, "v2.merge_conflict_resolve");
  assert.equal(plan.conflictSeverity, "low");
  assert.equal(plan.strategy, "local_tool_resolve");
  assert.equal(plan.autoPublishAllowed, false);
  assert.equal(plan.needsUserConfirmation, true);
  assert.equal(plan.recommendedMemberId, null);
  assert.deepEqual(
    plan.toolPlan.map((s) => s.tool),
    ["merge.conflicts", "merge.resolve", "merge.verify"]
  );
  assert.ok(plan.toolPlan.every((s) => MERGE_TOOL_ALLOWLIST.includes(s.tool)));
});

test("buildDeterministicMergeConflictPlan delegates multi-file high-severity conflict to strongest refactor/debug member", () => {
  const plan = buildDeterministicMergeConflictPlan({
    task: { id: "tsk_m2", title: "重构调度器状态机" },
    conflictDetails: {
      conflicts: [
        "server/orchestrator/index.mjs",
        "server/orchestrator/state-machine.mjs",
        "server/orchestrator/worktree.mjs",
        "server/orchestrator/telemetry.mjs",
      ],
    },
    members: [
      { id: "m_light", name: "Light", kind: "api", online: true, modelKnowledge: { capabilities: { refactor: 6.0, debugging: 6.2, coding: 7.0 } } },
      { id: "m_arch", name: "Architect", kind: "cli", online: true, modelKnowledge: { capabilities: { refactor: 9.6, debugging: 9.2, coding: 9.4 } } },
    ],
    technicalDepth: 0.85,
  });

  assert.equal(plan.conflictSeverity, "high");
  assert.equal(plan.strategy, "delegate_member_rebase");
  assert.equal(plan.recommendedMemberId, "m_arch");
  assert.equal(plan.autoPublishAllowed, false);
  assert.equal(plan.needsUserConfirmation, true);
  assert.equal(plan.toolPlan[0].tool, "merge.prepare");
});

test("buildDeterministicMergeConflictPlan blocks merge.resolve on redacted or truncated conflicts", () => {
  const plan = buildDeterministicMergeConflictPlan({
    task: { id: "tsk_m3", title: "更新密钥读取配置" },
    conflictDetails: {
      transactionId: "mtx_003",
      conflicts: [{ path: "server/core/config.mjs", redacted: true }],
    },
    technicalDepth: 0.2,
  });

  assert.equal(plan.conflictSeverity, "blocked_by_redaction_or_size");
  assert.equal(plan.strategy, "manual_review_required");
  assert.equal(plan.audienceMode, "vibe");
  assert.equal(plan.autoPublishAllowed, false);
  assert.equal(plan.needsUserConfirmation, true);
  assert.equal(plan.toolPlan.some((s) => s.tool === "merge.resolve"), false);
});

test("secretary.proposeMergeConflictResolution emits SSE event and registers awaiting_confirm turn", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-merge-triage-"));
  const emitted = [];
  const sec = createSecretaryEngine({
    dataDir: tmpDir,
    onEvent: (type, payload) => emitted.push({ type, payload }),
    deps: {
      getProject: () => ({ id: "prj_1", name: "Demo", rootPath: tmpDir }),
      getTask: () => ({ id: "tsk_mc", projectId: "prj_1", title: "并发冲突任务", activeRunId: "run_01" }),
      listMembers: () => [],
    },
  });

  try {
    const res = await sec.proposeMergeConflictResolution({
      projectId: "prj_1",
      taskId: "tsk_mc",
      conflictDetails: { transactionId: "mtx_99", conflicts: ["server/a.mjs", "server/b.mjs"] },
    });
    assert.equal(res.ok, true);
    assert.equal(res.plan.schemaVersion, "v2.merge_conflict_resolve");
    assert.equal(res.plan.conflictSeverity, "medium");
    assert.equal(res.plan.autoPublishAllowed, false);
    assert.equal(res.plan.needsUserConfirmation, true);

    const turn = sec.getTurn(res.turnId);
    assert.equal(turn.status, "awaiting_confirm");
    assert.equal(emitted.some((e) => e.type === "secretary.merge_conflict_proposal"), true);
  } finally {
    sec.dispose?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T39 冲突按唯一文件数分级，缺失、异常及展示上限之外的风险均禁止写入", () => {
  const plan = conflictFiles => buildDeterministicMergeConflictPlan({ conflictDetails: { conflictFiles } });
  assert.equal(plan(["a", "a"]).conflictSeverity, "low");
  assert.equal(plan(["a", "b"]).conflictSeverity, "medium");
  const high = plan(["a", "b", "c"]);
  assert.equal(high.conflictSeverity, "high");
  assert.equal(high.strategy, "manual_review_required");
  for (const files of [[], ["../outside"], ["a", { path: "a", binary: true }],
    [{ path: "a", truncated: true }], [...Array.from({ length: 12 }, (_, i) => "f" + i), { path: "b", redacted: true }]]) {
    const result = plan(files);
    assert.equal(result.conflictSeverity, "blocked_by_redaction_or_size");
    assert.ok(result.conflictFiles.every(f => f.action === "manual_only"));
    assert.ok(result.toolPlan.every(step => ["merge.prepare", "merge.conflicts"].includes(step.tool)));
  }
});

test("T39 已安装模型也不调用推理，重新分诊保留事务风险，不允许通用确认执行合并", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-t39-conflict-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dataDir, "local-slm"));
  fs.writeFileSync(path.join(dataDir, "local-slm/.api-key"), "local-fixture-only");
  const upstream = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected model call"); });
  const tx = { transactionId: "mt", conflictFiles: ["a", "b"], redacted: true };
  const task = { id: "t", projectId: "p", evidence: { mergeTransaction: tx } };
  const sec = createSecretaryEngine({ dataDir, deps: { getTask: () => task, listMembers: () => [] } });
  const opts = { taskId: "t", projectId: "p", conflictDetails: { transactionId: "mt", conflicts: ["a"] } };
  const result = await sec.proposeMergeConflictResolution(opts);
  assert.equal(result.engine, "local_rules");
  assert.equal(result.plan.strategy, "manual_review_required");
  assert.equal(result.plan.conflictFiles.length, 2);
  assert.equal(result.plan.autoPublishAllowed, false);
  assert.equal(upstream.mock.callCount(), 0);
  await assert.rejects(sec.confirmTurn(result.turnId), { statusCode: 409 });
  await assert.rejects(sec.proposeMergeConflictResolution({ ...opts, projectId: "other" }), { statusCode: 409 });
  sec.cancelTurn(result.turnId);
  assert.equal(sec.getTurn(result.turnId), null);
});
