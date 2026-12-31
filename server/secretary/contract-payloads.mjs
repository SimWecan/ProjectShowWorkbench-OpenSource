/**
 * V4 is opt-in at engine construction, never via a message or HTTP patch.
 * Project internal snapshots here. Untrusted JSON (including trace input) goes
 * directly through buildContractPayload so unknown keys cannot be filtered away.
 */
import { CONTRACT_INPUT_SCHEMA, INPUT_DIGEST, normalizeContractInput, serializeContractInput } from "./contract-inputs.mjs";
import { getContractSystemPrompt, PROMPT_DIGEST } from "./contract-prompts.mjs";
import { sanitizeTraceValue } from "./trace.mjs";

export const V4_METADATA = Object.freeze({ inputVersion: "v4", inputDigest: INPUT_DIGEST, promptDigest: PROMPT_DIGEST });

const pick = (value, keys) => Object.fromEntries(keys.filter(k => Object.hasOwn(value, k) && value[k] !== undefined)
  .map(k => [k, value[k]]));
const keysOf = schema => [...Object.keys(schema.properties), ...Object.keys(schema["x-aliases"] || {})];
const defs = CONTRACT_INPUT_SCHEMA.$defs;
const memberKeys = keysOf(defs.member);

function memberFacts(m) {
  const card = m.modelKnowledge || {};
  const result = { ...pick(card, ["priceIndex", "quotaAbundance", "speed", "capabilities"]), ...pick(m, memberKeys) };
  if (result.handshake) {
    result.handshake = pick(result.handshake, ["status", "ok"]);
    const health = result.handshake;
    if (health.status && !defs.member.properties.handshake.properties.status.enum.includes(health.status)) {
      // Protocol-specific errors such as auth_missing and exec_failed are not online states.
      health.status = "failed";
    }
  }
  if (result.quotaFeedback) {
    result.quotaFeedback = pick(result.quotaFeedback, ["status", "recoverAt", "baseQuotaAbundance"]);
    // An unbound subscription has no base estimate.
    if (result.quotaFeedback.baseQuotaAbundance === null) delete result.quotaFeedback.baseQuotaAbundance;
  }
  return result;
}

function taskFacts(task) {
  const facts = pick(task, keysOf(defs.task));
  // Current-node null overrides an obsolete embedded contract. Never estimate missing difficulty.
  for (const key of ["difficulty", "direction", "goal"]) {
    const alias = { difficulty: "taskDifficulty", direction: "taskDirection" }[key];
    if (!(key in facts) && !(alias && alias in facts) && task.contract?.[key] !== undefined) {
      facts[key] = task.contract[key];
    }
  }
  return facts;
}

function verification(run) {
  if (!run) return run;
  const out = pick(run, keysOf(defs.verification));
  if (out.runId === null) delete out.runId;
  if (out.status === "skipped" && out.allPassed === null) delete out.allPassed;
  if (out.results) out.results = out.results.map(r => pick(r, keysOf(defs.verification.properties.results.items)));
  return out;
}

function reviewFacts(review) {
  const facts = pick(review, keysOf(CONTRACT_INPUT_SCHEMA.contracts["v2.review_adaptive"]));
  // The production task can be a full entity. Only its title is an input alias.
  if (facts.task && typeof facts.task === "object") {
    if (facts.task.title !== undefined) facts.task = facts.task.title;
    else delete facts.task;
  }
  if (facts.runId === null) delete facts.runId;
  if (!facts.topFiles && Array.isArray(review.fileStats)) {
    facts.topFiles = review.fileStats.slice(0, 6).map(f => {
      const counts = Number.isFinite(f.added) && Number.isFinite(f.deleted) ? " (+" + f.added + "/-" + f.deleted + ")" : "";
      return (f.outOfScope ? "越界 " : "") + f.path + counts;
    });
  }
  if (facts.lastVerify) facts.lastVerify = verification(facts.lastVerify);
  for (const key of ["precheck", "autoprobe"]) {
    if (!facts[key]) continue;
    const pre = pick(facts[key], ["status", "checks"]);
    if (pre.checks) {
      const checks = pick(pre.checks, ["verify", "scope", "secrets"]);
      // Idle prechecks contain null placeholders, not successful scope or secret checks.
      if (checks.scope === null) delete checks.scope;
      if (checks.secrets === null) delete checks.secrets;
      if (checks.verify) checks.verify = verification(checks.verify);
      if (checks.scope) checks.scope = pick(checks.scope, ["scopeBlocked", "outOfScopeFiles", "forbiddenHits", "status"]);
      if (checks.secrets) {
        const secrets = pick(checks.secrets, ["status", "count"]);
        if (checks.secrets.findings?.length) secrets.count = Math.max(secrets.count ?? 0, checks.secrets.findings.length);
        checks.secrets = secrets;
      }
      pre.checks = checks;
    }
    facts[key] = pre;
  }
  return facts;
}

// Only use on server-owned objects, never on an entire benchmark or an assistant response.
export function projectProductionInput(contract, snapshot) {
  if (contract === "v2.review_adaptive") return reviewFacts(snapshot);
  const schema = CONTRACT_INPUT_SCHEMA.contracts[contract];
  const facts = pick(snapshot, keysOf(schema));
  if (schema["x-project"] && snapshot.profile) {
    const profile = pick(snapshot.profile, schema["x-project"].profile);
    if (Object.keys(profile).length) facts.profile = profile;
  }
  for (const key of ["members", "availableAlternatives"]) {
    if (facts[key]) facts[key] = facts[key].filter(m => m.kind !== "mcp").map(memberFacts);
  }
  if (facts.failedMember && typeof facts.failedMember === "object") facts.failedMember = memberFacts(facts.failedMember);
  if (facts.fuse) facts.fuse = pick(facts.fuse, ["file", "returns", "tokens"]);
  if (facts.task && typeof facts.task === "object" && !Array.isArray(facts.task)) {
    const task = taskFacts(facts.task);
    if (contract === "v2.dispatch_compare" || contract === "v2.handoff_digest") facts.task = task.title;
    else if (contract === "v2.dock_router" || contract === "v2.channel_recovery") {
      facts.task = pick(task, ["id", "title", "goal", "status", "constraint"]);
    } else facts.task = task;
  }
  for (const key of ["pendingTasks", "tasks"]) {
    if (facts[key]) facts[key] = facts[key].map(taskFacts);
  }
  if (facts.conflictDetails) {
    const details = pick(facts.conflictDetails, keysOf(defs.conflictDetails));
    for (const key of ["conflictFiles", "files", "conflicts"]) {
      if (details[key]) details[key] = details[key].map(f => typeof f === "string" ? f :
        pick(f, ["path", "binary", "truncated", "redacted"]));
    }
    facts.conflictDetails = details;
  }
  return facts;
}

// Truncate complete scalar values only after redaction. No arbitrary JSON slicing or
// secondary provider compression: an over-budget request must use the caller's safe fallback.
function limitFacts(contract, value) {
  const clip = (s, n) => s.slice(0, n).toWellFormed();
  if (contract === "v2.dock_router") {
    if (value.request.length > 2000) throw new RangeError("Dock request too long");
    if (value.task?.goal) value.task.goal = clip(value.task.goal, 260);
    if (value.members) value.members = value.members.slice(0, 32);
  } else if (contract === "v2.handoff_digest") {
    value.rawUpstream = clip(value.rawUpstream, 2000);
    if (value.goal) value.goal = clip(value.goal, 180);
    for (const [key, count, length] of [["constraints", 5, 140], ["files", 8, 80], ["verifyCommands", 4, 120]]) {
      if (value[key]) value[key] = value[key].slice(0, count).map(s => clip(s, length));
    }
  } else if (contract === "v2.review_adaptive") {
    if (value.title) value.title = clip(value.title, 80);
    if (value.goal) value.goal = clip(value.goal, 140);
    if (value.changedFiles.length > 8) {
      value.diffStats = { files: value.changedFiles.length, ...value.diffStats };
    }
    value.changedFiles = value.changedFiles.slice(0, 8).map(p => clip(p, 64));
    if (value.topFiles) value.topFiles = value.topFiles.slice(0, 6).map(p => clip(p, 96));
  }
}

/** Shared provider options for production, training export and evaluation. */
export function buildContractPayload(contract, facts, { source = "production" } = {}) {
  const input = sanitizeTraceValue(normalizeContractInput(contract, facts, { source }));
  limitFacts(contract, input);
  const content = serializeContractInput(contract, input, { source: "canonical" });
  return { systemPrompt: getContractSystemPrompt(contract), messages: [{ role: "user", content }],
    structuredInput: true, allowStructuredCompression: false };
}

export function productionPayload(contract, snapshot) {
  return buildContractPayload(contract, projectProductionInput(contract, snapshot));
}

// Trace storage limits instruction to 6000 characters. Omit an invalid/oversize
// projection instead of recording a partial document or disrupting a rule decision.
export function ruleTraceInput(contract, snapshot) {
  try {
    const content = productionPayload(contract, snapshot).messages[0].content;
    return content.length <= 6000 ? content : null;
  } catch {
    return null;
  }
}
