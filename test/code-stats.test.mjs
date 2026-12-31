import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApp } from "../server/app.mjs";
import { collectProjectCodeStats, detectLanguage } from "../server/orchestrator/code-stats.mjs";

test("detectLanguage recognizes common extensions and special filenames", () => {
  assert.equal(detectLanguage("src/index.mjs"), "JavaScript");
  assert.equal(detectLanguage("app/main.tsx"), "TypeScript");
  assert.equal(detectLanguage("scripts/train.py"), "Python");
  assert.equal(detectLanguage("hosts/mac/ProjectShowHost.swift"), "Swift");
  assert.equal(detectLanguage("Dockerfile"), "Dockerfile");
  assert.equal(detectLanguage("Makefile"), "Makefile");
  assert.equal(detectLanguage("CMakeLists.txt"), "CMake");
  assert.equal(detectLanguage("README.unknownext"), null);
});

test("collectProjectCodeStats counts lines by language and excludes node_modules, lockfiles, and binaries", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-code-stats-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".superpowers/brainstorm"), { recursive: true });

  // JavaScript: 4 total lines (3 code, 1 blank)
  fs.writeFileSync(path.join(dir, "src/app.js"), "const a = 1;\n\nconst b = 2;\nexport { a, b };\n", "utf8");
  // Python: 2 total lines (2 code, 0 blank)
  fs.writeFileSync(path.join(dir, "src/helper.py"), "def run():\n    return 42\n", "utf8");
  // Swift: 3 total lines (2 code, 1 blank)
  fs.writeFileSync(path.join(dir, "src/Host.swift"), "import Foundation\n\nprint(\"ok\")\n", "utf8");
  // Ignored directory & lockfile & binary
  fs.writeFileSync(path.join(dir, "node_modules/pkg/index.js"), "export const ignored = 1;\n".repeat(100), "utf8");
  fs.writeFileSync(path.join(dir, "dist/bundle.js"), "console.log('ignored');\n".repeat(50), "utf8");
  fs.writeFileSync(path.join(dir, ".superpowers/brainstorm/mock.html"), "<div>ignored</div>\n".repeat(30), "utf8");
  fs.writeFileSync(path.join(dir, "package-lock.json"), "{\n  \"lock\": true\n}\n", "utf8");
  fs.writeFileSync(path.join(dir, "src/icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  const stats = collectProjectCodeStats(dir);
  assert.equal(stats.totalFiles, 3);
  assert.equal(stats.totalLines, 9);
  assert.equal(stats.codeLines, 7);
  assert.equal(stats.blankLines, 2);
  assert.equal(stats.languageCount, 3);
  assert.deepEqual(
    stats.languages.map((l) => [l.language, l.files, l.totalLines, l.codeLines]),
    [
      ["JavaScript", 1, 4, 3],
      ["Swift", 1, 3, 2],
      ["Python", 1, 2, 2],
    ]
  );
  assert.equal(stats.truncated, false);
});

test("HTTP E2E GET /api/projects/:id/code-stats requires auth and returns language breakdown", async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-code-stats-repo-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-code-stats-data-"));
  const app = createApp({ port: 0, host: "127.0.0.1", dataDir, dryRunLaunch: true });

  try {
    fs.writeFileSync(path.join(repoDir, "main.ts"), "export const x: number = 1;\nexport const y: number = 2;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "style.css"), "body {\n  margin: 0;\n}\n", "utf8");

    const info = await app.start();
    const base = `http://${info.host}:${info.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${info.token}`,
    };

    const pJson = await (await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "StatsProj", rootPath: repoDir }),
    })).json();
    const projectId = pJson.project.id;

    // Auth gate
    const unauth = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/code-stats`);
    assert.equal(unauth.status, 401);

    // Valid response
    const res = await fetch(`${base}/api/projects/${encodeURIComponent(projectId)}/code-stats`, {
      headers: authHeaders,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.stats.projectId, projectId);
    assert.equal(body.stats.totalFiles, 2);
    assert.equal(body.stats.totalLines, 5);
    assert.equal(body.stats.languageCount, 2);
    assert.deepEqual(
      body.stats.languages.map((l) => l.language),
      ["CSS", "TypeScript"]
    );

    // Unknown project -> 404
    const missing = await fetch(`${base}/api/projects/unknown-proj/code-stats`, {
      headers: authHeaders,
    });
    assert.equal(missing.status, 404);
  } finally {
    await app.stop();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("frontend telemetry bar wires one-click code-stats button to modal", () => {
  const boardJs = fs.readFileSync(new URL("../web/console/worker-board.js", import.meta.url), "utf8");
  const mainJs = fs.readFileSync(new URL("../web/console/main.js", import.meta.url), "utf8");
  const statsJs = fs.readFileSync(new URL("../web/console/code-stats.js", import.meta.url), "utf8");

  assert.match(boardJs, /data-action="open-code-stats"/);
  assert.match(boardJs, /onOpenCodeStats\?\.\(\)/);
  assert.match(mainJs, /import\("\/web\/console\/code-stats\.js"\)/);
  assert.match(mainJs, /onOpenCodeStats:\s*\(\)\s*=>\s*\{[\s\S]*codeStatsModal\?\.open\(state\.currentProjectId\)/);
  assert.match(statsJs, /\/api\/projects\/[\s\S]*\/code-stats/);
});
