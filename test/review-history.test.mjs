import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDoneTaskHistory, getTaskFileDiff } from "../server/orchestrator/review.mjs";
import { collectFileDiff } from "../server/orchestrator/worktree.mjs";

function fixture(t) {
  const rootPath = fs.mkdtempSync(path.join(os.tmpdir(), "ps-git-history-"));
  t.after(() => fs.rmSync(rootPath, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, {
    cwd: rootPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Reviewer");
  git("config", "user.email", "review@example.test");
  const write = (name, text) => fs.writeFileSync(path.join(rootPath, name), text + "\n");
  function commit(subject, files) {
    for (const [name, text] of Object.entries(files)) write(name, text);
    git("add", ".");
    git("commit", "-m", subject);
    return git("rev-parse", "HEAD");
  }
  const base = commit("init", { "shared.js": "start", ".gitignore": "ignored.txt" });
  const project = { rootPath };
  const task = { id: "audit_panel", title: "P4.2 · 审核", status: "done" };
  return {
    git, commit, write, task, rootPath, base,
    history: () => resolveDoneTaskHistory(task, project),
    diff: relPath => getTaskFileDiff({ task, project, relPath }),
  };
}

test("缺失 runs 时按数值选择派工轮次，保留分支全部提交且排除主线并行改动", t => {
  const { git, commit, history, base } = fixture(t);
  git("switch", "-c", "td/audit_panel-r2");
  commit("previous", { "old.js": "old" });
  git("switch", "-c", "td/audit_panel-r10", "main");
  commit("part one", { "a.js": "1" });
  const head = commit("part two", { "b.js": "2" });
  git("switch", "main");
  commit("parallel", { "other.js": "unrelated" });
  git("branch", "td/audit_panel-r11");
  git("branch", "td/audit_panel-r12-extra", "td/audit_panel-r2");
  const found = history();
  assert.equal(found.historySource, "branch");
  assert.equal(found.headCommit, head);
  assert.equal(found.baseCommit, base);
  assert.deepEqual(found.range.changedFiles, ["a.js", "b.js"]);
  assert.equal(found.historyCommits.length, 2);
});

test("无运行记录且分支已清理，按准确的合并标题恢复第一父差异", t => {
  const { task, git, commit, history, diff } = fixture(t);
  task.runs = [];
  git("switch", "-c", "td/audit_panel-r3");
  commit("feature", { "shared.js": "merged" });
  git("switch", "main");
  const parent = commit("parallel", { "parallel.js": "other" });
  git("merge", "--no-ff", "td/audit_panel-r3", "-m", "merge: td/audit_panel-r3 into main");
  const merged = git("rev-parse", "HEAD");
  git("branch", "-d", "td/audit_panel-r3");
  commit("merge: td/audit_panel_extra-r4 into main", { "shared.js": "later" });
  const found = history();
  assert.equal(found.historySource, "merged_commit");
  assert.equal(found.mergedCommit, merged);
  assert.equal(found.baseCommit, parent);
  assert.deepEqual(found.range.changedFiles, ["shared.js"]);
  assert.match(diff("shared.js").diff, /\+merged/);
});

test("快照无 head 时同时核对编号与文件，排除共用提交里的其他任务及后续工作区", t => {
  const { task, git, commit, history, diff, write } = fixture(t);
  git("branch", "td/audit_panel-r1");
  const head = commit("feat: P4.2 and P6.1", { "shared.js": "actual", "另一个文件.js": "added", "other.js": "other" });
  commit("audit_panel unrelated", { "other.js": "again" });
  commit("P4.20 update", { "shared.js": "wrong" });
  write("shared.js", "dirty");
  task.evidence = { changedFiles: ["shared.js", "另一个文件.js"] };
  const found = history();
  assert.equal(found.historySource, "evidence_snapshot");
  assert.equal(found.headCommit, head);
  assert.deepEqual(found.historyCommits[0].files.map(f => f.path).sort(), task.evidence.changedFiles);
  assert.equal(found.range.totalAdded, 2);
  const result = diff("shared.js");
  assert.equal(result.commit, head);
  assert.equal(result.status, "modified");
  assert.match(result.diff, /-start\n\+actual/);
  assert.doesNotMatch(result.diff, /wrong|dirty/);
});

test("缺少任务标识时只接受唯一完整文件组合，歧义快照不得读取当前工作区", t => {
  const { task, commit, history, diff, write } = fixture(t);
  const head = commit("batch", { "shared.js": "first", "unique.js": "file" });
  task.evidence = { changedFiles: ["shared.js", "unique.js"] };
  commit("later", { "shared.js": "second" });
  assert.equal(history().headCommit, head);
  commit("another batch", { "shared.js": "third", "unique.js": "edit" });
  write("shared.js", "private edit");
  assert.equal(history().headCommit, "");
  assert.throws(() => diff("shared.js"), { statusCode: 404 });
});

test("git_log 优先完整 ID，再匹配完整任务编号，不跨越无关提交", t => {
  const { task, commit, history, diff } = fixture(t);
  const numbered = commit("fix P4.2", { "shared.js": "numbered" });
  commit("P4.20", { "shared.js": "different" });
  commit("P4.2.1", { "shared.js": "nested" });
  commit("audit_panel_v2", { "shared.js": "wrong" });
  assert.equal(history().headCommit, numbered);
  commit("fix audit_panel", { "shared.js": "older" });
  const parent = commit("other", { "shared.js": "unrelated" });
  const head = commit("feat: audit_panel", { "shared.js": "chosen" });
  commit("P4.2 docs", { "other.md": "later" });
  const found = history();
  assert.equal(found.historySource, "git_log");
  assert.equal(found.baseCommit, parent);
  assert.equal(found.headCommit, head);
  assert.deepEqual(found.range.changedFiles, ["shared.js"]);
  assert.equal(diff("shared.js").commit, head);
  task.evidence = { changedFiles: ["shared.js"] };
  assert.equal(history().headCommit, head);
});

test("相同编号优先合并提交，不把后续同步记录累加到审核差异里", t => {
  const { git, commit, history } = fixture(t);
  git("switch", "-c", "feature");
  commit("implementation", { "shared.js": "review" });
  git("switch", "main");
  git("merge", "--no-ff", "feature", "-m", "Merge feature P4.2");
  const merged = git("rev-parse", "HEAD");
  commit("sync P4.2", { "tree.html": "new" });
  const found = history();
  assert.equal(found.headCommit, merged);
  assert.deepEqual(found.historyCommits.map(c => c.sha), [merged]);
  assert.deepEqual(found.range.changedFiles, ["shared.js"]);
});

test("只对真实未跟踪文件合成全新增，已跟踪、忽略和无效基线不误报", t => {
  const { rootPath, write, git } = fixture(t);
  write("ignored.txt", "ignored");
  write("new [1].txt", "new");
  for (const name of ["shared.js", "ignored.txt"]) {
    const result = collectFileDiff(rootPath, name);
    assert.notEqual(result.status, "untracked");
    assert.equal(result.diff, "");
    assert.equal(result.added, 0);
  }
  assert.equal(collectFileDiff(rootPath, "shared.js", { baseCommit: "missing" }).diff, "");
  const file = collectFileDiff(rootPath, "new [1].txt");
  assert.equal(file.status, "untracked");
  assert.equal(file.added, 1);
  write("shared.js", "change");
  git("add", "shared.js");
  assert.match(collectFileDiff(rootPath, "shared.js").diff, /-start\n\+change/);
});

test("路径兜底排除明确属于其他任务的提交，缺失快照不能退回整库初始导入", t => {
  const { task, commit, history, diff } = fixture(t);
  const original = commit("implementation", { "feature.js": "code" });
  task.contract = { allowedPaths: ["feature.js"] };
  commit("P4.20", { "feature.js": "unrelated" });
  commit("merge: td/another-r1 into main", { "feature.js": "another", "shared.js": "another" });
  assert.equal(history().headCommit, original);
  task.evidence = { changedFiles: ["shared.js"] };
  assert.equal(history().headCommit, "");
  assert.throws(() => diff("shared.js"), { statusCode: 404 });
});

test("运行记录残缺时 git_log 仍识别完整派工分支名，排除同前缀分支", t => {
  const { task, commit, history } = fixture(t);
  task.runs = [{ id: "r1" }];
  const merged = commit("merge: td/audit_panel-r1 into main", { "shared.js": "feature" });
  commit("merge: td/audit_panel-r1-extra into main", { "shared.js": "other" });
  assert.equal(history().headCommit, merged);
});
