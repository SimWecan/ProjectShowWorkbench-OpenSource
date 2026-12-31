import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createMergeTransactions } from "../server/orchestrator/merge-transaction.mjs";

export const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
export const put = (cwd, file, text) => fs.writeFileSync(path.join(cwd, file), text);
export const read = (cwd, file) => fs.readFileSync(path.join(cwd, file), "utf8");
export function fixture(t, { conflict = false, ttlMs, verifyCommands = [], addition = "created" } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-transaction-"));
  const root = path.join(tmp, "main"), sourceDir = path.join(tmp, "task");
  fs.mkdirSync(root);
  git(root, "init", "-qb", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "fixture@localhost");
  put(root, "file", "base\n");
  put(root, "other", "unchanged\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base");
  git(root, "worktree", "add", "-b", "td/test", sourceDir);
  put(sourceDir, "file", "from source\n");
  put(sourceDir, "added", addition);
  git(sourceDir, "add", ".");
  git(sourceDir, "commit", "-qm", "feature");
  if (conflict) {
    put(root, "file", "from target\n");
    git(root, "commit", "-qam", "conflict");
  }
  const audit = [];
  const spec = { taskId: "t", runId: "r1", root, sourceDir, taskBranch: "td/test",
    contract: { allowedPaths: ["file", "added"], verifyCommands } };
  const manager = createMergeTransactions({ ttlMs, audit: (stage, details) => audit.push({stage, details}) });
  t.after(() => { manager.dispose(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const invoke = (name, args) => manager.execute(spec, name, args);
  const publish = (args = {}) => invoke("publish", { confirmedBy: "user", ...args });
  return { root, sourceDir, spec, manager, invoke, publish, audit, head: () => git(root, "rev-parse", "HEAD") };
}
