import test from "node:test";
import assert from "node:assert/strict";
import { fixture, read, git, put } from "./merge-fixture.mjs";
import { buildDeterministicMergeConflictPlan } from "../server/secretary/merge-conflict-assistant.mjs";
import { createMergeTools } from "../server/orchestrator/merge-tools.mjs";

test("T19 four tools only, resolve real conflicts with hash, verify without publication", async t => {
  const { root, head, publish, manager, spec } = fixture(t, { conflict: true });
  const before = head();
  await assert.rejects(publish(), { code: "CONTENT_CONFLICT" });
  const tools = createMergeTools(() => spec, manager);
  assert.deepEqual(tools.list().map(x => x.name), ["merge.prepare","merge.conflicts","merge.resolve","merge.verify"]);
  const { transactionId, conflictFiles } = await tools.call("merge.prepare", { taskId: "t" });
  assert.deepEqual(conflictFiles, ["file"]);
  const args = { taskId: "t", transactionId };
  const { expectedHash, content } = await tools.call("merge.conflicts", { ...args, path: "file" });
  assert.match(content, /<<<<<<< HEAD/);
  for (const path of ["/file", "../file", "file/../file", ".git/config", "other", "added", "C:\\file"]) {
    await assert.rejects(tools.call("merge.conflicts", { ...args, path }), { code: "UNSAFE_RESOLUTION" });
  }
  for (const name of ["merge.publish", "checkout", "stash", "update-ref", "shell"]) {
    await assert.rejects(tools.call(name, args), { statusCode: 400 });
  }
  for (const field of ["confirmedBy", "command", "taskBranch", "status", "cwd", "protect"]) {
    await assert.rejects(tools.call("merge.verify", { ...args, [field]: "x" }), { statusCode: 400 });
  }
  await assert.rejects(tools.call("merge.verify", args), { code: "CONTENT_CONFLICT" });
  const patch = { ...args, path: "file", expectedHash, content: "combined\n" };
  await assert.rejects(tools.call("merge.resolve", { ...patch, expectedHash: "stale" }), { code: "STALE_CONFLICT" });
  for (const value of [content, ["sk","samplevalue123456789"].join("-"), "密".repeat(30000)]) {
    await assert.rejects(tools.call("merge.resolve", { ...patch, content: value }), { code: "UNSAFE_RESOLUTION" });
  }
  await tools.call("merge.resolve", patch);
  await assert.rejects(tools.call("merge.resolve", patch), { code: "UNSAFE_RESOLUTION" });
  assert.ok((await tools.call("merge.verify", args)).verified);
  assert.equal(head(), before);
  assert.equal(read(root, "file"), "from target\n");
  await publish({transactionId});
  assert.equal(read(root, "file"), "combined\n");
});

test("T19 conflict authorization is scoped to task and allowed paths", async t => {
  const { spec, manager } = fixture(t, { conflict: true });
  spec.contract.forbiddenPaths = ["file"];
  const tools = createMergeTools(taskId => ({ ...spec, taskId }), manager);
  const { transactionId } = await tools.call("merge.prepare", { taskId: "t" });
  await assert.rejects(tools.call("merge.conflicts", { taskId: "other", transactionId }), { code: "TRANSACTION_EXPIRED" });
  await assert.rejects(tools.call("merge.conflicts", { taskId: "t", transactionId, path: "file" }), { code: "UNSAFE_RESOLUTION" });
});

test("T39 真实隔离事务将需脱敏的冲突标记为手工处理，分诊不泄露冲突内容", async t => {
  const { root, publish, head } = fixture(t, { conflict: true });
  put(root, "file", "owner@example.invalid\n");
  git(root, "commit", "-qam", "private content");
  const before = head();
  await assert.rejects(publish(), err => {
    assert.equal(err.code, "CONTENT_CONFLICT");
    assert.equal(err.details.redacted, true);
    const plan = buildDeterministicMergeConflictPlan({ conflictDetails: err.details });
    assert.equal(plan.strategy, "manual_review_required");
    assert.ok(plan.toolPlan.every(step => step.tool === "merge.conflicts"));
    assert.doesNotMatch(JSON.stringify([err.details, plan]), /owner@example/);
    return true;
  });
  assert.equal(head(), before);
});
