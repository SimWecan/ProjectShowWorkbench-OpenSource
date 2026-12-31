import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildCommandEnv, executeTaskVerifyCommands } from "../server/orchestrator/review.mjs";

test("buildCommandEnv appends execPath dir and standard POSIX tool paths without duplicates", () => {
  const env = buildCommandEnv(
    { PATH: "/usr/bin:/bin", CUSTOM_FLAG: "1" },
    { platform: "darwin", execPath: "/opt/homebrew/bin/node" }
  );
  const parts = env.PATH.split(":");
  assert.equal(env.CUSTOM_FLAG, "1");
  assert.deepEqual(parts.slice(0, 2), ["/usr/bin", "/bin"]);
  assert.ok(parts.includes("/opt/homebrew/bin"));
  assert.ok(parts.includes("/usr/local/bin"));
  assert.equal(new Set(parts).size, parts.length);
});

test("buildCommandEnv keeps Windows PATH untouched", () => {
  const env = buildCommandEnv(
    { PATH: "C:\\Windows\\System32" },
    { platform: "win32", execPath: "C:\\Program Files\\nodejs\\node.exe" }
  );
  assert.equal(env.PATH, "C:\\Windows\\System32");
});

test("executeTaskVerifyCommands locates node even under minimal GUI PATH", async (t) => {
  if (process.platform === "win32") return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-verify-path-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const prevPath = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  t.after(() => {
    process.env.PATH = prevPath;
  });

  const result = await executeTaskVerifyCommands({
    task: {
      id: "t_path_test",
      contract: { verifyCommands: ["node -v"] },
      runs: [],
    },
    project: { id: "p_path_test", rootPath: dir },
  });

  assert.equal(result.allPassed, true);
  assert.equal(result.results[0].exitCode, 0);
  assert.match(result.results[0].stdout, /^v\d+\.\d+\.\d+/);
});
