// Opt in with node test/secretary-skills-live.mjs. Only the installed runtime is shared.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSecretaryApp } from "./secretary-app-fixture.mjs";
import { SKILL_PACKS } from "../server/secretary/skill-packs.mjs";
import { conforms } from "../server/secretary/plan-schema.mjs";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-packs-live-"));
fs.symlinkSync(fileURLToPath(new URL("../data/local-slm", import.meta.url)), path.join(dataDir, "local-slm"), "dir");
const app = createSecretaryApp({ port: 0, dataDir, dryRunLaunch: true });
try {
  const { port, token } = await app.start();
  const { orchestrator: o } = app;
  o.registerProject({ id: "ps", name: "ProjectShow", rootPath: dataDir });
  const task = o.createTask("ps", { id: "check", title: "五项自检" });
  const status = task.status;
  o.tokenLedger.recordUsage({ taskId: task.id, projectId: "ps", inputTokens: 54321, model: "gpt-4o" });
  const inputs = [
    { diff: "--- a/src/math.js\n+++ b/src/math.js\n@@ -1 +1 @@\n-export const add=(a,b)=>a+b;\n+export const add=(a,b)=>a-b;",
      allowedPaths: ["src/math.js"] },
    { verifyCommands: ["node --test test/math.test.js"],
      failure: "test/math.test.js: add(2,3) expected 5, actual -1. src/math.js: export const add=(a,b)=>a-b;" },
    {}, {}, { version: "1.0.0", artifacts: ["ProjectShow.zip"] },
  ];
  const outputs = [];
  for (const [i, pack] of SKILL_PACKS.entries()) {
    const message = "/skill " + pack.title + (Object.keys(inputs[i]).length ? " " + JSON.stringify(inputs[i]) : "");
    const r = await fetch("http://127.0.0.1:" + port + "/api/secretary/turn", {
      method: "POST", headers: { "x-ps-token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "ps", selectedTaskId: task.id, message, delegationRequested: true }),
    });
    const body = await r.json();
    console.log(pack.title, r.status, body.error || body.plan?.skillResult, body.local?.inputTokens, body.local?.latencyMs);
    assert.equal(r.status, 200, body.error);
    assert.equal(body.plan.skillId, pack.id);
    assert.equal(body.plan.delegationMode, "suggest");
    assert.deepEqual(body.plan.steps, []);
    assert.ok(body.local.inputTokens <= 2500 && !body.local.clipped);
    assert.ok(conforms(body.plan.skillResult, pack.outputSchema));
    outputs.push(body.plan.skillResult);
  }
  assert.ok(outputs[0].findings.length);
  const review = [outputs[0].summary, ...outputs[0].findings].join(" ");
  assert.match(review, /减法|相减|a\s*-\s*b|\+\s*(?:到|改为|变为|变成|→)\s*-/);
  assert.doesNotMatch(review, /(?:移除|删除)了?(?:add|函数)/i);
  assert.deepEqual(outputs[0].outOfScope, []);
  assert.equal(outputs[1].verified, false);
  assert.match(outputs[1].fix, /a\s*\+\s*b|相加|加法/);
  assert.equal(outputs[2].proposedStatus, status);
  assert.equal(outputs[3].deltaTokens, 54321);
  assert.match(outputs[3].anomalies.join(" "), /50000/);
  assert.deepEqual(outputs[4].checksums, []);
  assert.ok(outputs[4].blockers.length);
  assert.equal(o.listProjectTasks("ps").tasks.find(t => t.id === task.id).status, status);
  const records = o.tokenLedger.readAllRecords().filter(r => r.phase === "skill");
  assert.deepEqual(records.map(r => r.skillId), SKILL_PACKS.map(p => p.id));
  assert.ok(records.every(r => r.taskId === task.id && r.costUsd === 0 && r.totalTokens === 0));
  console.log("5/5", o.tokenLedger.getTaskCost(task.id).reviewCost.localSecretary);
} finally {
  await app.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
