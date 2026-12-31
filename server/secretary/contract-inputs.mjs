/**
 * V4 input SSOT. The JSON schema and manifest are offline exports of this module.
 * A packaged server needs neither the training tree nor a schema compiler.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { redactSensitiveText } from "../core/redaction.mjs";
import { TASK_DIRECTIONS } from "../orchestrator/project-tree.mjs";
import { VALID_STATUSES } from "../orchestrator/state-machine.mjs";
import { THINKING_LEVELS, UTILITY_DIMENSIONS } from "./behavior-model.mjs";
import { PROMPT_DIGEST } from "./contract-prompts.mjs";
import { QUOTA_STATUSES } from "./model-knowledge.mjs";
import { audienceForTechnicalDepth } from "./relative-value.mjs";
import { FAULT_CATEGORIES } from "./thrashing-fuse.mjs";

export const CONTRACT_INPUT_VERSION = "v4.0";

const ref = name => ({ $ref: "#/$defs/" + name });
const object = (properties, required = [], aliases = {}, extra = {}) => ({
  type: "object", additionalProperties: false, properties, required,
  ...(Object.keys(aliases).length && { "x-aliases": aliases }), ...extra,
});
const list = items => ({ type: "array", items });
const oneOf = values => ({ type: "string", enum: [...values] });
const nullable = schema => ({ ...schema, type: [schema.type, "null"],
  ...(schema.enum && { enum: [...schema.enum, null] }) });
const range = (maximum, minimum = 0) => ({ type: "number", minimum, maximum });
const fields = (names, schema) => Object.fromEntries(names.map(name => [name, schema]));
const string = { type: "string" };
const text = { ...string, pattern: "\\S" };
const bool = { type: "boolean" };
const count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const ratio = range(1);
const percent = range(100);
const score = range(10);
const difficulty = nullable({ ...range(1, 0.1), multipleOf: 0.01 });
const direction = oneOf(TASK_DIRECTIONS);
const channel = oneOf(["api", "cli", "gui"]);
const audience = { technicalDepth: ratio, audienceMode: oneOf(["vibe", "hybrid", "pro_dev"]) };
const flags = { redacted: bool, truncated: bool, binary: bool };
const caps = [...TASK_DIRECTIONS, "architecture", "testing"];
const weights = object(fields(UTILITY_DIMENSIONS, ratio), [], {}, { minProperties: 1 });
const memberStatus = oneOf(["active", "disabled", "newly_added", "rate_limited", "removed",
  "online", "offline", "failed", "error", "unverified", "ready", "busy", "idle", "unknown", "connected"]);
const quotaStatus = oneOf([...QUOTA_STATUSES, "normal"]);
const checkStatus = oneOf(["idle", "pending", "running", "passed", "failed", "skipped", "cancelled"]);

const member = object({
  memberId: text, name: text, channel, thinkingLevel: oneOf(THINKING_LEVELS),
  status: memberStatus, availability: memberStatus, enabled: bool, online: bool, busy: bool,
  newlyAdded: bool, rateLimited: bool, hiddenCard: bool, supportsHighThinking: bool,
  handshake: object({ status: memberStatus, ok: bool }),
  billing: oneOf(["pay_per_token", "subscription_ample", "subscription_capped"]),
  taskType: direction, capabilities: object(fields(caps, score), [], { ui: "ui_design" }),
  speed: score, priceIndex: score, costIndex: ratio, cost: ratio, affinityScore: percent, weight: ratio,
  quotaAbundance: percent, quotaRemainPct: percent, quotaStatus,
  quotaFeedback: object({ status: quotaStatus, baseQuotaAbundance: percent, recoverAt: nullable(text) }),
  daysToExpiry: { type: "number", minimum: 0 }, daysToReset: { type: "number", minimum: 0 },
  maxConcurrentTasks: { ...count, maximum: 10 }, queueLoad: count,
}, ["memberId"], {
  id: "memberId", kind: "channel", thinking: "thinkingLevel",
  ...Object.fromEntries([...caps, "ui"].map(key => [key, "capabilities." + (key === "ui" ? "ui_design" : key)])),
  quota: { to: "quotaRemainPct", convert: "ratioToPercent" },
  remainingQuotaRatio: { to: "quotaRemainPct", convert: "ratioToPercent" },
});
const task = object({
  id: text, title: text, status: oneOf(VALID_STATUSES), goal: string, constraint: text,
  direction: nullable(direction), difficulty, difficultySource: oneOf(["external_tree", "absent"]),
  type: text, previousMemberId: nullable(text), hasUnmergedBranch: bool,
  branchHasCommit: bool, commitHash: nullable(text),
}, ["id"], { taskId: "id", taskDifficulty: "difficulty", taskDirection: "direction" });
const contextTask = nullable(object({
  id: text, title: text, status: oneOf(VALID_STATUSES), goal: string, constraint: text,
}, [], { taskId: "id" }, { minProperties: 1, "x-stringField": "title" }));
const verification = nullable(object({
  runId: text, status: checkStatus, totalCount: count, passedCount: count, failedCount: count,
  durationMs: count, allPassed: bool, aborted: bool, partial: bool,
  results: list(object({ command: text, ok: bool, exitCode: nullable({ type: "integer" }),
    durationMs: count, timedOut: bool }, ["command"])),
}));
const precheck = nullable(object({
  status: checkStatus,
  checks: object({
    secrets: object({ count, status: checkStatus }),
    scope: object({ status: checkStatus, scopeBlocked: bool, outOfScopeFiles: list(text), forbiddenHits: list(text) }),
    verify: ref("verification"),
  }),
}));
const conflictDetails = object({
  transactionId: nullable(text), ...flags, targetWorktreeNote: string, snippetNote: string,
  conflictExcerpt: string,
  conflictFiles: list(object({ path: text, ...flags }, ["path"], {}, { "x-stringField": "path" })),
}, ["conflictFiles"], { files: "conflictFiles", conflicts: "conflictFiles" });

const pool = { members: list(ref("member")), ...audience, W_user: ref("weights"), now: count };
const profile = { "x-project": { profile: ["technicalDepth", "W_user"] } };
const contracts = {
  "v2.dispatch_compare": object({
    ...pool, task: text, taskType: direction, complexity: nullable(range(1, 0.1)),
  }, ["task", "members"], {}, profile),

  "v2.dock_router": object({
    ...audience, request: text, project: text, projectId: text, branch: text, dirtyFiles: count,
    readyTasks: list(text), task: contextTask, members: list(ref("member")),
  }, ["request"], { input: "request", userRequest: "request", projectName: "project" }),

  "v2.handoff_digest": object({
    sourceChannel: channel, targetChannel: channel, rawUpstream: text, goal: string, task: text,
    state: text, decision: text, constraints: list(text), files: list(text),
    verifyCommands: list(text), verificationExpectation: text,
  }, ["sourceChannel", "targetChannel", "rawUpstream"], {
    rawDiscussion: "rawUpstream", upstreamSummary: "rawUpstream", restrictions: "constraints",
    verify: { to: "verifyCommands", convert: "singleCommand" },
    // V3 user-supplied acceptance criterion. The benchmark's expected answer is never an input.
    expected: { to: "verificationExpectation", sources: ["v3", "train", "validation"],
      requires: ["verify", "upstreamSummary"] },
  }),

  "v2.channel_recovery": object({
    ...audience, failedMember: { ...ref("member"), "x-stringField": "memberId" }, members: list(ref("member")),
    faultCategory: oneOf(FAULT_CATEGORIES), error: text, constraint: text, task: contextTask,
    fuse: nullable(object({ file: text, returns: count, tokens: count })),
    code: text, statusCode: count, httpStatus: count, timedOut: bool, delivery: text,
    needsAccessibility: bool, now: count,
  }, ["failedMember"], { availableAlternatives: "members", fault: "faultCategory", failedMemberId: "failedMember" },
  { anyOf: [{ required: ["error"] }, { required: ["faultCategory"] }] }),

  "v2.review_adaptive": object({
    ...audience, title: text, goal: string, runId: text, changedFiles: list(text),
    diffStats: object({ files: count, added: count, removed: count }), topFiles: list(text), cost: string,
    verifyCommands: list(text), verifyCommandsCount: count, lastVerify: ref("verification"),
    verifyOutput: nullable(string), precheck: ref("precheck"), scopeBlocked: bool,
    scopeGuard: { ...string, pattern: "^(?:pass|fail(?:\\([0-9]+ outOfScope\\))?)$" },
    secretScan: { ...string, pattern: "^(?:pass|running|idle|fail(?:\\([0-9]+ redacted\\))?)$" },
    outOfScopeFiles: list(text), forbiddenHits: list(text),
  }, ["changedFiles"], { task: "title", precheckStatus: "precheck.status", autoprobe: "precheck",
    totalAdded: "diffStats.added", totalDeleted: "diffStats.removed", changedCount: "diffStats.files" }),

  "v2.pool_rebalance": object({
    ...pool, triggerEvent: oneOf(["member_removed", "member_added", "quota_expiring",
      "quota_scarce", "composite_rebalance", "unmerged_branch_backlog"]),
    addedMembers: list(text), removedMembers: list(text), pendingTasks: list(ref("task")),
  }, ["triggerEvent", "members", "pendingTasks"], { event: "triggerEvent", tasks: "pendingTasks" }, profile),

  "v2.node_dispatch_recommend": object({
    ...pool, task: ref("task"), taskType: direction,
  }, ["task", "members"], {
    taskId: "task.id", id: "task.id", taskDifficulty: "task.difficulty", difficulty: "task.difficulty",
    taskDirection: "task.direction", direction: "task.direction", difficultySource: "task.difficultySource",
  }, profile),

  "v2.merge_conflict_resolve": object({
    ...audience, task: ref("task"), conflictDetails: ref("conflictDetails"), members: list(ref("member")),
  }, ["task", "conflictDetails"], { taskId: "task.id", transactionId: "conflictDetails.transactionId",
    conflictFiles: "conflictDetails.conflictFiles", conflictExcerpt: "conflictDetails.conflictExcerpt" }),
};

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export const CONTRACT_INPUT_SCHEMA = freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  version: CONTRACT_INPUT_VERSION,
  normalization: {
    sources: ["auto", "production", "v3", "train", "validation", "blind", "eval", "canonical"],
    aliases: "equal-after-conversion-before-redaction-or-reject", canonical: "no-aliases",
    maxDepth: 32, missing: "omit", null: "only-if-declared", empty: "preserve-if-valid",
    ratioToPercent: { minimum: 0, maximum: 1, decimalShift: 2 },
    audience: { vibeBelow: 0.34, proDevFrom: 0.67, missingDepth: "omit-derived-mode" },
    difficultySource: { external_tree: "numeric-only", absent: "null-or-missing" },
    review: "keep-raw-and-compact-evidence-reject-contradictions-v1",
    redaction: "core-and-inline-credentials-v1", serialization: "utf8-json-sorted-keys-preserve-arrays",
  },
  $defs: { member, task, weights, precheck, verification, conflictDetails },
  contracts,
});

const policy = CONTRACT_INPUT_SCHEMA.normalization;
const own = Object.hasOwn;
function fail(code, path) {
  // No values or caller-controlled field names in errors.
  throw Object.assign(new TypeError(code + " at " + path), { code, path });
}

export function getContractInputSchema(name) {
  if (typeof name !== "string" || !own(contracts, name)) fail("UNKNOWN_CONTRACT", "$");
  const { $schema, $defs } = CONTRACT_INPUT_SCHEMA;
  return { $schema, $defs, ...contracts[name] };
}

function canonicalJson(data) {
  return JSON.stringify(data, (_, value) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
}

export function computeInputDigest(schema = CONTRACT_INPUT_SCHEMA, version = schema.version) {
  return createHash("sha256").update(canonicalJson({ ...schema, version })).digest("hex");
}
export const INPUT_DIGEST = computeInputDigest();

export function buildContractInputManifest() {
  return {
    version: CONTRACT_INPUT_VERSION, digest: INPUT_DIGEST, promptDigest: PROMPT_DIGEST,
    contracts: Object.keys(contracts), schema: "slm-training/schemas/v4-inputs.json",
  };
}

export function verifyInputDigest(candidate) {
  const actualDigest = typeof candidate === "string" ? candidate : candidate?.digest;
  const mismatches = [];
  if (actualDigest !== INPUT_DIGEST) mismatches.push("digest_mismatch");
  if (typeof candidate !== "string" && !isDeepStrictEqual(candidate, buildContractInputManifest())) {
    mismatches.push("manifest_mismatch");
  }
  return { ok: !mismatches.length, expectedDigest: INPUT_DIGEST, actualDigest, mismatches };
}

// Only JSON data. Copy before renaming so even a rejected request leaves the caller untouched.
function copyJson(value, ancestors = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value === 0 ? 0 : value;
  if (!value || typeof value !== "object" || ancestors.has(value) || ancestors.size >= policy.maxDepth) fail("INVALID_JSON", "$");
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) fail("INVALID_JSON", "$");
  const result = array ? [] : {};
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) fail("INVALID_JSON", "$");
  ancestors.add(value);
  for (const key of keys) {
    if (key === "length" && array) continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key) ||
        !descriptor.enumerable || !own(descriptor, "value") || (array && key !== String(result.length))) {
      fail("INVALID_JSON", "$");
    }
    result[key] = copyJson(descriptor.value, ancestors);
  }
  ancestors.delete(value);
  return result;
}

function convert(value, operation, path) {
  if (operation === "singleCommand") return [value];
  if (operation === "ratioToPercent") {
    const { minimum, maximum, decimalShift } = policy.ratioToPercent;
    if (!Number.isFinite(value) || value < minimum || value > maximum) fail("INVALID_RATIO", path);
    // Shift the decimal point, so e.g. 0.29 and 29 agree without rounding other inputs.
    const [mantissa, exponent = 0] = String(value).split("e");
    return Number(mantissa + "e" + (Number(exponent) + decimalShift));
  }
  fail("INVALID_MAPPING", path);
}

function expandAliases(schema, value, path, source) {
  const duplicates = [];
  function put(target, data) {
    const keys = target.split(".");
    const field = keys.pop();
    let parent = value;
    for (const key of keys) {
      if (!own(parent, key)) parent[key] = {};
      parent = parent[key];
      if (!parent || typeof parent !== "object" || Array.isArray(parent)) fail("INPUT_CONFLICT", path + "." + target);
    }
    if (own(parent, field)) duplicates.push([target, data]);
    else parent[field] = data;
  }
  for (const [key, allowed] of Object.entries(schema["x-project"] || {})) {
    if (!own(value, key)) continue;
    if (source === "canonical") fail("FORBIDDEN_SOURCE", path);
    const group = value[key];
    if (!group || typeof group !== "object" || Array.isArray(group) || !Object.keys(group).length) {
      fail("INVALID_TYPE", path + "." + key);
    }
    for (const [name, item] of Object.entries(group)) {
      if (!allowed.includes(name)) fail("UNEXPECTED_FIELD", path + "." + key);
      put(name, item);
    }
    delete value[key];
  }
  const mappings = schema["x-aliases"] || {};
  const supplied = Object.keys(mappings).filter(k => own(value, k));
  if (source === "canonical" && supplied.length) fail("FORBIDDEN_SOURCE", path);
  for (const key of supplied) {
    const rule = mappings[key];
    if ((rule.sources && !rule.sources.includes(source)) || rule.requires?.some(k => !supplied.includes(k))) {
      fail("FORBIDDEN_SOURCE", path + "." + key);
    }
    const data = rule.convert ? convert(value[key], rule.convert, path + "." + key) : value[key];
    put(rule.to || rule, data);
    delete value[key];
  }
  return duplicates;
}

function resolve(schema) {
  return schema.$ref ? CONTRACT_INPUT_SCHEMA.$defs[schema.$ref.split("/").at(-1)] : schema;
}

// Interpret only the schema vocabulary emitted above. Validate aliases before redaction:
// two distinct secrets must never compare equal merely because both will be masked.
function parse(schema, value, path, source) {
  if (source !== "canonical" && schema["x-stringField"] && typeof value === "string") value = { [schema["x-stringField"]]: value };
  schema = resolve(schema);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (value === null && Array.isArray(schema.type) && schema.type.includes("null")) return null;
  if (type === "array") {
    if (!Array.isArray(value)) fail("INVALID_TYPE", path);
    return value.map((v, i) => parse(schema.items, v, path + "[" + i + "]", source));
  }
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("INVALID_TYPE", path);
    const duplicates = expandAliases(schema, value, path, source);
    const output = {};
    for (const key of Object.keys(value).sort()) {
      if (!own(schema.properties, key)) fail("UNEXPECTED_FIELD", path);
      output[key] = parse(schema.properties[key], value[key], path + "." + key, source);
    }
    for (const name of schema.required) if (!own(output, name)) fail("MISSING_FIELD", path + "." + name);
    if (Object.keys(output).length < (schema.minProperties ?? 0) ||
        (schema.anyOf && !schema.anyOf.some(option => option.required.every(k => own(output, k))))) {
      fail("MISSING_FIELD", path);
    }
    for (const [target, other] of duplicates) {
      let child = schema, actual = output;
      for (const name of target.split(".")) {
        child = resolve(child).properties[name];
        actual = actual[name];
      }
      if (!isDeepStrictEqual(actual, parse(child, other, path + "." + target, source))) {
        fail("INPUT_CONFLICT", path + "." + target);
      }
    }
    return output;
  }
  if (type === "integer" ? !Number.isSafeInteger(value) : typeof value !== type) fail("INVALID_TYPE", path);
  if (schema.enum && !schema.enum.includes(value)) fail("INVALID_ENUM", path);
  if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) fail("INVALID_TEXT", path);
  if (typeof value === "number" && (value < schema.minimum || value > schema.maximum ||
      (schema.multipleOf && Math.round(value / schema.multipleOf) / (1 / schema.multipleOf) !== value))) {
    fail("OUT_OF_RANGE", path);
  }
  return value;
}

function hasFailure(run) {
  return run?.status === "failed" || run?.allPassed === false || run?.failedCount > 0 ||
    run?.results?.some(r => r.ok === false || r.exitCode > 0);
}

function checkReview(input) {
  const { scopeGuard, secretScan, scopeBlocked, precheck, verifyOutput, lastVerify } = input;
  const { scope, secrets, verify } = precheck?.checks || {};
  if (scopeGuard === "pass" && (scopeBlocked || scope?.scopeBlocked || scope?.status === "failed" ||
      [scope, input].some(v => v?.forbiddenHits?.length || v?.outOfScopeFiles?.length))) {
    fail("INPUT_CONFLICT", "$.scopeGuard");
  }
  if ((secretScan === "pass" && (secrets?.count > 0 || secrets?.status === "failed")) ||
      (secretScan?.startsWith("fail") && secrets?.status === "passed") ||
      (secretScan?.startsWith("fail(") && secrets?.count != null && parseInt(secretScan.slice(5), 10) !== secrets.count)) {
    fail("INPUT_CONFLICT", "$.secretScan");
  }
  if (input.verifyCommands && own(input, "verifyCommandsCount") &&
      input.verifyCommands.length !== input.verifyCommandsCount) fail("INPUT_CONFLICT", "$.verifyCommandsCount");
  if (input.diffStats?.files < input.changedFiles.length) fail("INPUT_CONFLICT", "$.diffStats.files");
  for (const [path, run] of [["$.lastVerify", lastVerify], ["$.precheck.checks.verify", verify]]) {
    if (!run) continue;
    if (run.passedCount > run.totalCount || run.failedCount > run.totalCount ||
        run.passedCount + run.failedCount > run.totalCount || run.results?.length > run.totalCount ||
        run.results?.some(r => r.ok && r.exitCode != null && r.exitCode !== 0) ||
        (run.allPassed && (hasFailure(run) || run.passedCount < run.totalCount))) fail("INPUT_CONFLICT", path);
  }
  // A stale, partial or aborted run is still evidence. Do not turn its local pass into a global pass.
  if (/^(passed\b|precheck_verify_passed$)/i.test(verifyOutput ?? "")) {
    const run = verifyOutput === "precheck_verify_passed" ? verify : lastVerify;
    const counts = /^passed (\d+)\/(\d+)\b/.exec(verifyOutput);
    if (run && (run.aborted || run.partial || hasFailure(run) || run.passedCount < run.totalCount ||
        (counts && ((own(run, "passedCount") && run.passedCount !== Number(counts[1])) ||
          (own(run, "totalCount") && run.totalCount !== Number(counts[2])))) ||
        (input.runId && run.runId && input.runId !== run.runId))) fail("INPUT_CONFLICT", "$.verifyOutput");
  }
  if ((/^failed\b/i.test(verifyOutput ?? "") && lastVerify?.allPassed) ||
      (verifyOutput === "precheck_verify_failed" && verify?.status === "passed")) {
    fail("INPUT_CONFLICT", "$.verifyOutput");
  }
}

function checkFacts(name, input) {
  if (own(input, "technicalDepth")) {
    const derived = audienceForTechnicalDepth(input.technicalDepth);
    if (input.audienceMode && input.audienceMode !== derived) fail("INPUT_CONFLICT", "$.audienceMode");
    input.audienceMode = derived;
  }
  function checkDifficulty(task, path) {
    if ((task.difficultySource === "absent" && task.difficulty != null) ||
        (task.difficultySource === "external_tree" && task.difficulty == null)) {
      fail("INPUT_CONFLICT", path + ".difficultySource");
    }
  }
  if (input.task && typeof input.task === "object") checkDifficulty(input.task, "$.task");
  input.pendingTasks?.forEach((t, i) => checkDifficulty(t, "$.pendingTasks[" + i + "]"));
  if (name === "v2.review_adaptive") checkReview(input);
  if (input.addedMembers && input.removedMembers) {
    const removed = new Set(input.removedMembers);
    if (input.addedMembers.some(id => removed.has(id))) fail("INPUT_CONFLICT", "$.addedMembers");
  }
}

function redact(value) {
  if (typeof value === "string") {
    const safe = value
      .replace(/\bhttps?:\/\/[^/\s@]+:[^/\s@]+@/gi, "[REDACTED]@")
      .replace(/(?:\/(?:Users|home|private\/var)\/|[A-Za-z]:[\\/]Users[\\/])[^\s"']+/g, "[REDACTED_PATH]")
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
      .replace(/\b(?:ps_[a-f0-9]{32,}|tf_[A-Za-z0-9_-]{10,})\b/gi, "[REDACTED]")
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED]")
      .replace(/\b(?:authorization|cookie|set-cookie)\s*:\s*[^\r\n]+/gi, "[REDACTED]")
      .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, "[REDACTED]")
      .replace(/\b(?:api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|password|passwd|pwd|secret|client[_-]?secret)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s"',;&]+)/gi, "[REDACTED]");
    return redactSensitiveText(safe);
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, redact(value[key])]));
  }
  return value;
}

/** Source is caller metadata, never taken from the payload. No inference of permission or verdict. */
export function normalizeContractInput(name, input, { source = "auto" } = {}) {
  if (!policy.sources.includes(source)) fail("INVALID_SOURCE", "$");
  const parsed = parse(getContractInputSchema(name), copyJson(input), "$", source);
  checkFacts(name, parsed);
  const result = redact(parsed);
  if (result.conflictDetails) {
    const before = parsed.conflictDetails, after = result.conflictDetails;
    after.conflictFiles.forEach((entry, i) => {
      if (entry.path !== before.conflictFiles[i].path) entry.redacted = true;
    });
    if (after.conflictExcerpt !== before.conflictExcerpt) after.redacted = true;
  }
  for (const [field, id] of [["members", "memberId"], ["pendingTasks", "id"]]) {
    const items = result[field];
    if (items && new Set(items.map(item => item[id])).size !== items.length) fail("DUPLICATE_ID", "$." + field);
  }
  return result;
}

export function serializeContractInput(name, input, options) {
  return canonicalJson(normalizeContractInput(name, input, options));
}
