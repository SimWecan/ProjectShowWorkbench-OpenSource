import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, git, put, read } from "./merge-fixture.mjs";
import { dryRunMergeRadar } from "../server/orchestrator/worktree.mjs";
import { formatMergeErrorDetail } from "../web/console/review-panel.js";

test("T19 detached candidate, two parents, contract + npm test, human fast forward only", async t => {
  const { root, spec, sourceDir, invoke, publish, head } = fixture(t, { verifyCommands: ["node -v"] });
  spec.contract.allowedPaths.push("package.json");
  put(sourceDir, "package.json", JSON.stringify({ scripts: { test: "node -v" } }));
  git(sourceDir, "add", ".");
  git(sourceDir, "commit", "-qm", "tests");
  put(root, "other", "local edit");
  const base = head();
  const { transactionId } = await invoke("prepare");
  const check = await invoke("verify", { transactionId });
  assert.equal(check.tests.length, 2);
  assert.equal(head(), base);
  assert.equal(git(root, "show", "-s", "--format=%P", check.candidateCommit), base + " " + check.sourceHead);
  await assert.rejects(invoke("publish", { transactionId }), { code: "USER_APPROVAL_REQUIRED" });
  await publish({ transactionId });
  assert.equal(head(), check.candidateCommit);
  assert.equal(read(root, "other"), "local edit");
  await assert.rejects(publish({ transactionId }), { code: "TRANSACTION_EXPIRED" });
});

for (const [file, code] of [["file","TARGET_WORKTREE_DIRTY"], ["added","UNTRACKED_OVERWRITE"]]) {
  test("T19 preserve " + code + " until explicit protection", async t => {
    const { root, publish, head } = fixture(t);
    put(root, file, "manual");
    const base = head();
    let transactionId;
    await assert.rejects(publish(), e => {
      transactionId = e.details.transactionId;
      assert.equal(e.code, code);
      assert.deepEqual(e.details.paths, [file]);
      assert.equal(e.details.conflict, false);
      return true;
    });
    assert.equal(head(), base);
    assert.equal(read(root, file), "manual");
    assert.equal(git(root, "stash", "list"), "");
    const result = await publish({ transactionId, protect: true });
    assert.equal(result.commit, head());
    assert.equal(git(root, "rev-parse", "stash"), result.warning.stash);
    assert.equal(git(root, "show", file === "file" ? "stash:file" : "stash^3:added"), "manual");
  });
}

test("T19 leave existing Git operations and locks untouched, reclaim dead service lock", async t => {
  const { root, publish, head } = fixture(t);
  const base = head();
  for (const [name, code] of [["index.lock","GIT_INDEX_LOCKED"], ["MERGE_HEAD","MERGE_ALREADY_IN_PROGRESS"]]) {
    put(root, ".git/" + name, base);
    await assert.rejects(publish(), { code });
    assert.equal(read(root, ".git/" + name), base);
    fs.unlinkSync(path.join(root, ".git", name));
  }
  assert.equal(dryRunMergeRadar(root, "missing-branch", "main").hasConflict, false);
  put(root, ".git/projectshow-merge.lock", JSON.stringify({ pid: 9999999, id: "crash" }));
  assert.equal((await publish()).ok, true);
});

test("T19 repository mutex spans async tests, not just preparation", async t => {
  const { invoke, publish } = fixture(t, { verifyCommands: ['node -e "setTimeout(()=>{},150)"'] });
  const first = publish();
  await assert.rejects(invoke("prepare"), { code: "MERGE_BUSY" });
  assert.ok((await first).ok);
});

for (const branch of ["target", "source"]) test("T19 stale " + branch, async t => {
  const { root, sourceDir, invoke, publish, head } = fixture(t);
  const { transactionId } = await invoke("prepare");
  await invoke("verify", { transactionId });
  git(branch === "source" ? sourceDir : root, "commit", "-qm", "race", "--allow-empty");
  const base = head();
  await assert.rejects(publish({ transactionId }), { code: "STALE_" + branch.toUpperCase() + "_HEAD" });
  assert.equal(head(), base);
});

test("T19 TTL invalidates transaction before publication", async t => {
  const { invoke, publish } = fixture(t, { ttlMs: 750 });
  const { transactionId } = await invoke("prepare");
  await delay(800);
  await assert.rejects(publish({ transactionId }), { code: "TRANSACTION_EXPIRED" });
});

test("T19 failed verification records redacted diagnostics, does not publish", async t => {
  const secret = ["sk", "samplevalue123456789"].join("-");
  const { head, publish, audit } = fixture(t, { verifyCommands: ["node -e \"console.error('" + secret + "');process.exit(1)\""] });
  const base = head();
  await assert.rejects(publish(), { code: "MERGE_VERIFY_FAILED" });
  assert.equal(head(), base);
  assert.equal(audit.at(-1).details.tests[0].exitCode, 1);
  assert.ok(!JSON.stringify(audit).includes(secret));
});

test("T19 blocks scope and secret findings before executing tests", async t => {
  const { spec, publish, head, audit } = fixture(t, { addition: ["sk", "samplevalue123456789"].join("-") });
  const base = head();
  spec.contract.allowedPaths = ["added"];
  await assert.rejects(publish(), { code: "SCOPE_BLOCKED" });
  spec.contract.allowedPaths.push("file");
  await assert.rejects(publish(), { code: "MERGE_VERIFY_FAILED" });
  assert.equal(audit.at(-1).details.check, "secrets");
  assert.equal(head(), base);
});

test("T19 UI differentiates conflicts, local files, locks and test failures", () => {
  for (const [code, kind] of [["CONTENT_CONFLICT","conflict"], ["TARGET_WORKTREE_DIRTY","dirty"],
    ["UNTRACKED_OVERWRITE","dirty"], ["GIT_INDEX_LOCKED","locked"], ["MERGE_VERIFY_FAILED","verify"]]) {
    assert.equal(formatMergeErrorDetail({ details: { code } }).kind, kind);
  }
});

test("T19 rechecks local tracked changes and ignored files appearing after verification", async t => {
  const { root, head, invoke, publish } = fixture(t);
  const base = head();
  const { transactionId } = await invoke("prepare");
  await invoke("verify", { transactionId });
  put(root, "file", "editor");
  await assert.rejects(publish({ transactionId }), { code: "TARGET_WORKTREE_DIRTY" });
  put(root, ".git/info/exclude", "added\n");
  put(root, "added", "untracked and ignored");
  await assert.rejects(publish({ transactionId, protect: true }), { code: "UNTRACKED_OVERWRITE" });
  assert.equal(read(root, "file"), "editor");
  assert.equal(read(root, "added"), "untracked and ignored");
  assert.equal(head(), base);
});

test("T19 restart cannot publish stale transaction or use a changed verification tree", async t => {
  const { invoke, head, manager, publish, spec } = fixture(t);
  const base = head();
  const { transactionId } = await invoke("prepare");
  manager.dispose();
  await assert.rejects(publish({ transactionId }), { code: "TRANSACTION_EXPIRED" });
  spec.contract.verifyCommands = ["node -e \"require('fs').appendFileSync('file','changed')\""];
  await assert.rejects(publish(), { code: "MERGE_VERIFY_FAILED" });
  assert.equal(head(), base);
});
