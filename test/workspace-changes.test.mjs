import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { createApp } from "../server/app.mjs";
import {
  buildProjectChangesSnapshot,
  getProjectFileDiff,
} from "../server/orchestrator/review.mjs";

function initTempGitRepo(prefix = "ps-ws-changes-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@projectshow.local"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ProjectShow Test"], { cwd: dir, stdio: "ignore" });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.js"), "export const a = 1;\nexport const b = 2;\n", "utf8");
  fs.writeFileSync(path.join(dir, "src/old.js"), "export const legacy = true;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

test("buildProjectChangesSnapshot and getProjectFileDiff handle modified, untracked, deleted, clean, and non-git workspaces", (t) => {
  const repoDir = initTempGitRepo();
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ws-nongit-"));
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  });

  const project = { id: "proj-1", name: "DemoProj", rootPath: repoDir, defaultBranch: "main" };

  // Clean repo
  const cleanSnap = buildProjectChangesSnapshot({ project });
  assert.equal(cleanSnap.projectId, "proj-1");
  assert.equal(cleanSnap.title, "DemoProj");
  assert.equal(cleanSnap.branch, "main");
  assert.equal(cleanSnap.isGitRepo, true);
  assert.deepEqual(cleanSnap.changedFiles, []);
  assert.deepEqual(cleanSnap.fileStats, []);
  assert.equal(cleanSnap.totalAdded, 0);
  assert.equal(cleanSnap.totalDeleted, 0);

  // Create modified + untracked + deleted changes
  fs.writeFileSync(path.join(repoDir, "src/app.js"), "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src/added.js"), "export const created = true;\n", "utf8");
  fs.rmSync(path.join(repoDir, "src/old.js"));

  const dirtySnap = buildProjectChangesSnapshot({ project });
  assert.deepEqual(dirtySnap.changedFiles, ["src/added.js", "src/app.js", "src/old.js"]);
  assert.equal(dirtySnap.fileStats.length, 3);
  assert.ok(dirtySnap.totalAdded >= 3);
  assert.ok(dirtySnap.totalDeleted >= 2);

  const modDiff = getProjectFileDiff({ project, relPath: "src/app.js" });
  assert.equal(modDiff.path, "src/app.js");
  assert.match(modDiff.diff, /-export const a = 1;/);
  assert.match(modDiff.diff, /\+export const a = 10;/);

  const addDiff = getProjectFileDiff({ project, relPath: "src/added.js" });
  assert.equal(addDiff.status, "untracked");
  assert.match(addDiff.diff, /\+export const created = true;/);

  const delDiff = getProjectFileDiff({ project, relPath: "src/old.js" });
  assert.match(delDiff.diff, /-export const legacy = true;/);

  // Path traversal rejected
  assert.throws(() => getProjectFileDiff({ project, relPath: "../outside.txt" }), { statusCode: 400 });

  // Non-git directory
  const nonGitProject = { id: "proj-2", name: "PlainDir", rootPath: nonGitDir };
  const nonGitSnap = buildProjectChangesSnapshot({ project: nonGitProject });
  assert.equal(nonGitSnap.isGitRepo, false);
  assert.deepEqual(nonGitSnap.fileStats, []);
  assert.throws(() => getProjectFileDiff({ project: nonGitProject, relPath: "any.txt" }), { statusCode: 400 });
});

test("HTTP E2E GET /api/projects/:id/changes and /api/projects/:id/diff", async () => {
  const repoDir = initTempGitRepo("ps-ws-http-");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-ws-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  try {
    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    const pJson = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "WorkspaceDiffProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    // Auth gate
    const unauth = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/changes`);
    assert.equal(unauth.status, 401);

    // Dirty workspace
    fs.writeFileSync(path.join(repoDir, "src/app.js"), "export const a = 99;\nexport const b = 2;\n", "utf8");

    const changesRes = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/changes`, {
      headers: authHeaders,
    });
    assert.equal(changesRes.status, 200);
    const changesBody = await changesRes.json();
    assert.equal(changesBody.ok, true);
    assert.equal(changesBody.changes.projectId, projectId);
    assert.equal(changesBody.changes.isGitRepo, true);
    assert.deepEqual(changesBody.changes.changedFiles, ["src/app.js"]);

    const diffRes = await fetch(
      `${base}/api/projects/${encodeURIComponent(projectId)}/diff?path=${encodeURIComponent("src/app.js")}`,
      { headers: authHeaders }
    );
    assert.equal(diffRes.status, 200);
    const diffBody = await diffRes.json();
    assert.equal(diffBody.ok, true);
    assert.equal(diffBody.diff.path, "src/app.js");
    assert.match(diffBody.diff.diff, /-export const a = 1;/);
    assert.match(diffBody.diff.diff, /\+export const a = 99;/);

    // Unknown project -> 404
    const missing = await fetch(`${base}/api/projects/non-existent-id/changes`, {
      headers: authHeaders,
    });
    assert.equal(missing.status, 404);

    // Path traversal -> 400
    const badPath = await fetch(
      `${base}/api/projects/${encodeURIComponent(projectId)}/diff?path=${encodeURIComponent("../etc/passwd")}`,
      { headers: authHeaders }
    );
    assert.equal(badPath.status, 400);
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("frontend telemetry change-count button shares the review-changes modal with history view", () => {
  const boardJs = fs.readFileSync(new URL("../web/console/worker-board.js", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const panelJs = fs.readFileSync(new URL("../web/console/review-panel.js", import.meta.url), "utf8");
  const changesJs = fs.readFileSync(new URL("../web/console/review-changes.js", import.meta.url), "utf8");

  assert.match(boardJs, /<button type="button" class="tel-pill tel-pill-btn[\s\S]*?data-action="open-workspace-changes"[^>]*aria-haspopup="dialog"/);
  assert.match(boardJs, /ev\.target\.closest\('\[data-action="open-workspace-changes"\]'\)/);
  assert.match(boardJs, /onOpenWorkspaceChanges\?\.\(\)/);
  assert.match(mainJs, /onOpenWorkspaceChanges:\s*\(\)\s*=>\s*\{[\s\S]*reviewPanel\?\.openProjectChanges\(state\.currentProjectId\)/);
  assert.match(panelJs, /openProjectChanges:\s*changes\.openProject/);

  // Shared single <dialog class="file-modal review-changes"> in openModal used by both open() and openProject()
  const dialogMatches = changesJs.match(/node\("dialog",\s*"file-modal review-changes"\)/g) || [];
  assert.equal(dialogMatches.length, 1, "open() and openProject() must share one dialog implementation");
  assert.match(changesJs, /function open\([\s\S]*openModal\(/);
  assert.match(changesJs, /function openProject\([\s\S]*openModal\(/);
  assert.match(changesJs, /return\s*\{\s*open,\s*openProject,\s*close\s*\}/);
});
