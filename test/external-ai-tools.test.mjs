import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.mjs";
import { AI_TOOL_TIERS, sanitizeAiToolData } from "../server/core/external-ai-tools.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method,
        agent: false,
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: "close",
          ...(payload !== null
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = text;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, data });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("T24-1: /api/ai-tools/manifest、/api/ai-tools/guide 与 /health 自描述端点及鉴权边界", async () => {
  const dataDir = makeTempDir("ps-t24-manifest-");
  const app = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true });

  try {
    const { port, token } = await app.start();

    // 1. /health 公开暴露 aiTools 发现路径（不含凭据）
    const health = await httpRequest(port, "GET", "/health");
    assert.equal(health.status, 200);
    assert.equal(health.data.aiTools.manifest, "/api/ai-tools/manifest");
    assert.equal(health.data.aiTools.guide, "/api/ai-tools/guide");
    assert.equal(health.data.aiTools.call, "/api/ai-tools/call");

    // 2. 所有 /api/ai-tools/* 端点必须经本机令牌鉴权
    for (const [m, p] of [
      ["GET", "/api/ai-tools/manifest"],
      ["GET", "/api/ai-tools/guide"],
      ["POST", "/api/ai-tools/call"],
    ]) {
      const unauth = await httpRequest(port, m, p, m === "POST" ? { body: { tool: "system.health" } } : {});
      assert.equal(unauth.status, 401);
    }

    const auth = { "x-ps-token": token };

    // 3. manifest 完整自描述与分级筛选
    const manifest = await httpRequest(port, "GET", "/api/ai-tools/manifest", { headers: auth });
    assert.equal(manifest.status, 200);
    assert.equal(manifest.data.ok, true);
    assert.equal(manifest.data.auth.loopbackOnly, true);
    assert.deepEqual(Object.keys(manifest.data.auth.tiers).sort(), ["read", "sensitive", "write"]);
    assert.ok(manifest.data.tools.length >= 12);

    const sensitiveOnly = await httpRequest(port, "GET", "/api/ai-tools/manifest?tier=sensitive", { headers: auth });
    assert.equal(sensitiveOnly.status, 200);
    assert.ok(sensitiveOnly.data.tools.length >= 3);
    assert.ok(sensitiveOnly.data.tools.every((t) => t.tier === "sensitive" && t.requiresConfirm === true));

    const badTier = await httpRequest(port, "GET", "/api/ai-tools/manifest?tier=root", { headers: auth });
    assert.equal(badTier.status, 400);

    // 4. guide 支持默认 JSON 与 ?format=markdown
    const guideJson = await httpRequest(port, "GET", "/api/ai-tools/guide", { headers: auth });
    assert.equal(guideJson.status, 200);
    assert.equal(guideJson.data.ok, true);
    assert.equal(guideJson.data.redactionPolicy.neverEchoPlaintextSecrets, true);
    assert.ok(Array.isArray(guideJson.data.quickstartExamples) && guideJson.data.quickstartExamples.length >= 3);

    const guideMd = await httpRequest(port, "GET", "/api/ai-tools/guide?format=markdown", { headers: auth });
    assert.equal(guideMd.status, 200);
    assert.match(guideMd.headers["content-type"], /text\/markdown/);
    assert.match(guideMd.text, /ProjectShow External AI Configuration Tools Guide/);
    assert.match(guideMd.text, /x-ps-confirm: confirm/);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("T24-2: 只读/写入/敏感三级鉴权、携带密钥自动升级敏感级与 dryRun 预演", async () => {
  const dataDir = makeTempDir("ps-t24-tiers-");
  const projDir = makeTempDir("ps-t24-proj-");
  const app = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true });

  try {
    const { port, token } = await app.start();
    const auth = { "x-ps-token": token };

    // 1. read 作用域：允许 read，拦截 write 与 sensitive
    const readOk = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-ps-ai-scope": "read" },
      body: { tool: "system.health", args: {} },
    });
    assert.equal(readOk.status, 200);
    assert.equal(readOk.data.effectiveTier, "read");

    const readBlocksWrite = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-ps-ai-scope": "read" },
      body: { tool: "projects.register", args: { rootPath: projDir, name: "BlockedProj" } },
    });
    assert.equal(readBlocksWrite.status, 403);
    assert.equal(readBlocksWrite.data.code, "SCOPE_INSUFFICIENT");

    // 2. write 作用域：允许普通 write，拦截 sensitive 与携带 apiKey 自动升级的 write
    const writeOk = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-ps-ai-scope": "write" },
      body: {
        tool: "members.upsert",
        args: { name: "TierTestBot", kind: "api", provider: "deepseek", model: "deepseek-chat" },
      },
    });
    assert.equal(writeOk.status, 200);
    assert.equal(writeOk.data.effectiveTier, "write");
    assert.equal(writeOk.data.escalated, false);

    const syntheticSecret = ["sk", "t24demo", "9876543210abcdef"].join("-");

    const writeBlocksEscalated = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-ps-ai-scope": "write", "x-ps-confirm": "confirm" },
      body: {
        tool: "members.upsert",
        args: { name: "TierTestBot", kind: "api", apiKey: syntheticSecret },
      },
    });
    assert.equal(writeBlocksEscalated.status, 403);
    assert.equal(writeBlocksEscalated.data.code, "SCOPE_INSUFFICIENT");
    assert.equal(writeBlocksEscalated.text.includes(syntheticSecret), false);

    // 3. 敏感操作（含自动升级）未显式确认必须拦截 403 SENSITIVE_CONFIRMATION_REQUIRED
    const unconfirmedSensitive = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "approval_policy.set", args: { policy: "direct_trust" } },
    });
    assert.equal(unconfirmedSensitive.status, 403);
    assert.equal(unconfirmedSensitive.data.code, "SENSITIVE_CONFIRMATION_REQUIRED");

    const unconfirmedEscalated = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "members.upsert", args: { name: "TierTestBot", kind: "api", apiKey: syntheticSecret } },
    });
    assert.equal(unconfirmedEscalated.status, 403);
    assert.equal(unconfirmedEscalated.data.code, "SENSITIVE_CONFIRMATION_REQUIRED");
    assert.equal(unconfirmedEscalated.data.details.escalated, true);
    assert.equal(unconfirmedEscalated.text.includes(syntheticSecret), false);

    // 4. dryRun 预演：通过确认校验但不落真实改动，且对参数做脱敏预览
    const dryRes = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-ps-confirm": "confirm" },
      body: {
        tool: "members.set_api_key",
        dryRun: true,
        args: { name: "TierTestBot", apiKey: syntheticSecret },
      },
    });
    assert.equal(dryRes.status, 200);
    assert.equal(dryRes.data.dryRun, true);
    assert.equal(dryRes.data.effectiveTier, "sensitive");
    assert.equal(dryRes.text.includes(syntheticSecret), false);
    assert.match(dryRes.data.sanitizedArgs.apiKey, /\*\*\*\*/);
    assert.equal(app.orchestrator.memberRegistry.findByName("TierTestBot").hasSecret, false);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("T24-3: 配置动作幂等执行（显式 idempotencyKey 回放与冲突 409 + 自然幂等）与全链路密钥脱敏", async () => {
  const dataDir = makeTempDir("ps-t24-idemp-");
  const projDir = makeTempDir("ps-t24-repo-");
  const app = createApp({ host: "127.0.0.1", port: 0, dataDir, dryRunLaunch: true });

  try {
    const { port, token } = await app.start();
    const auth = { "x-ps-token": token };

    // 1. 显式 idempotencyKey：首次执行，重放返回 idempotentReplay=true，参数不同返回 409
    const reg1 = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-idempotency-key": "reg-proj-001" },
      body: { tool: "projects.register", args: { rootPath: projDir, name: "IdemRepo" } },
    });
    assert.equal(reg1.status, 200);
    assert.equal(reg1.data.idempotentReplay, false);
    assert.equal(reg1.data.result.deduplicated, false);

    const regReplay = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-idempotency-key": "reg-proj-001" },
      body: { tool: "projects.register", args: { rootPath: projDir, name: "IdemRepo" } },
    });
    assert.equal(regReplay.status, 200);
    assert.equal(regReplay.data.idempotentReplay, true);
    assert.equal(regReplay.data.result.project.id, reg1.data.result.project.id);

    const regConflict = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-idempotency-key": "reg-proj-001" },
      body: { tool: "projects.register", args: { rootPath: projDir, name: "DifferentName" } },
    });
    assert.equal(regConflict.status, 409);
    assert.equal(regConflict.data.code, "IDEMPOTENCY_KEY_CONFLICT");

    // 2. 自然幂等：同一路径无 idempotencyKey 再次登记不重复创建；同一成员名重复 upsert 原位更新
    const regNatural = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "projects.register", args: { rootPath: projDir, name: "IdemRepo" } },
    });
    assert.equal(regNatural.status, 200);
    assert.equal(regNatural.data.result.deduplicated, true);
    assert.equal(regNatural.data.result.changed, false);

    const mem1 = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: {
        tool: "members.upsert",
        args: { name: "ExternalAPI", kind: "api", provider: "deepseek", model: "deepseek-chat" },
      },
    });
    assert.equal(mem1.status, 200);
    assert.equal(mem1.data.result.created, true);

    const mem2 = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: {
        tool: "members.upsert",
        args: { name: "ExternalAPI", kind: "api", provider: "deepseek", model: "deepseek-reasoner" },
      },
    });
    assert.equal(mem2.status, 200);
    assert.equal(mem2.data.result.updated, true);
    assert.equal(mem2.data.result.member.id, mem1.data.result.member.id);
    assert.equal(mem2.data.result.member.model, "deepseek-reasoner");

    // 3. 敏感级写入 API Key：明文绝不出逃到响应体、成员列表、审计日志或磁盘快照
    const memberSecret = ["sk", "live", "membersecret9988776655"].join("-");
    const setKeyRes = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: { ...auth, "x-ps-confirm": "confirm" },
      body: {
        tool: "members.set_api_key",
        idempotencyKey: "set-key-001",
        args: { name: "ExternalAPI", apiKey: memberSecret },
      },
    });
    assert.equal(setKeyRes.status, 200);
    assert.equal(setKeyRes.data.result.hasSecret, true);
    assert.match(setKeyRes.data.result.keyPreview, /\*\*\*\*/);
    assert.equal(setKeyRes.text.includes(memberSecret), false);

    // 校验成员列表与审计日志与落盘文件均不含明文密钥
    const listRes = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "members.list", args: { kind: "api" } },
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.text.includes(memberSecret), false);

    const eventsRaw = fs.readFileSync(path.join(dataDir, "events.ndjson"), "utf8");
    const snapshotRaw = fs.readFileSync(path.join(dataDir, "snapshot.json"), "utf8");
    assert.equal(eventsRaw.includes(memberSecret), false);
    assert.equal(snapshotRaw.includes(memberSecret), false);

    // 4. 审批策略与删除成员自然幂等
    const pol1 = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "approval_policy.set", confirm: true, args: { policy: "direct_trust" } },
    });
    assert.equal(pol1.status, 200);
    assert.equal(pol1.data.result.changed, true);

    const pol2 = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "approval_policy.set", confirm: true, args: { policy: "direct_trust" } },
    });
    assert.equal(pol2.status, 200);
    assert.equal(pol2.data.result.changed, false);

    const del1 = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "members.delete", confirm: true, args: { name: "ExternalAPI" } },
    });
    assert.equal(del1.status, 200);
    assert.equal(del1.data.result.deleted, true);

    const del2 = await httpRequest(port, "POST", "/api/ai-tools/call", {
      headers: auth,
      body: { tool: "members.delete", confirm: true, args: { name: "ExternalAPI" } },
    });
    assert.equal(del2.status, 200);
    assert.equal(del2.data.result.deleted, false);
    assert.equal(del2.data.result.alreadyAbsent, true);

    // 5. sanitizeAiToolData 递归脱敏单测
    const leaked = sanitizeAiToolData({
      nested: {
        apiKey: memberSecret,
        note: `Authorization Bearer ${memberSecret}`,
        localAuth: ["ps", "abcdef1234567890"].join("_"),
      },
    });
    assert.equal(leaked.nested.apiKey, "[REDACTED]");
    assert.equal(leaked.nested.note.includes(memberSecret), false);
    assert.equal(leaked.nested.localAuth, "[REDACTED]");
    assert.equal(AI_TOOL_TIERS.sensitive.requiresConfirm, true);
  } finally {
    await app.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});
