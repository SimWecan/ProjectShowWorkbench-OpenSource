import { THINKING_LEVELS } from "./behavior-model.mjs";
import { TASK_TYPES } from "./relative-value.mjs";
import { VALID_FOCUS_PANELS, VALID_INTENTS } from "./schema.mjs";
import { GENERAL_DISPATCH, SKILL_IDS } from "./skill-packs.mjs";

const text = maxLength => ({ type: "string", maxLength });
const string = text(128);
const bool = { type: "boolean" };
const enumeration = values => ({ type: "string", enum: [...values] });
const list = (items, maxItems) => ({ type: "array", items, maxItems });
const record = properties => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

// Only allow steps addressed to the members in this turn. No model-supplied
// delegation mode, endpoint, credentials, or unrestricted UI commands.
export function planSchema(members, delegate) {
  const names = [...new Set(members.map(m => m.name).filter(Boolean))];
  return record({
    intent: enumeration(VALID_INTENTS),
    skillId: enumeration([...SKILL_IDS, GENERAL_DISPATCH]),
    confidence: { type: "number", minimum: 0, maximum: 1 },
    suggestedMember: enumeration(["", ...names]),
    rationale: text(80), refinedPrompt: text(220), directAnswer: text(320),
    fileRefs: list(string, 8), requiresPreApproval: bool,
    steps: list(record({
      id: enumeration(["s1", "s2", "s3"]),
      member: enumeration(names.length ? names : [""]),
      mode: enumeration(delegate ? ["read", "write"] : ["read"]),
      optional: bool, dependsOn: list(string, 2),
      goal: string, promptTemplate: string, allowedPaths: list(string, 8),
    }), names.length ? 3 : 0),
    uiActions: list(record({
      type: enumeration(["ui.focus_panel"]), panel: enumeration(VALID_FOCUS_PANELS),
    }), 2),
  });
}

// Runtime subset of slm-training/schemas/v2-contracts.json. Bind IDs to this
// turn's eligible members. A route is a proposal, never permission to execute.
export const DOCK_ROUTES = Object.freeze([
  "local_ui_or_task", "status_or_advice", "propose_dispatch_or_relay", "channel_recovery", "refuse_unsafe",
]);
const audienceMode = enumeration(["vibe", "hybrid", "pro_dev"]);
const thinkingLevel = enumeration(THINKING_LEVELS);
const memberIds = members => [...new Set(members
  .filter(m => ["gui", "cli", "api"].includes(m.kind) && m.enabled !== false && m.id && m.id.length <= 64)
  .map(m => m.id))];

export function dockRouterSchema(members = []) {
  const action = record({
    actionType: enumeration(["answer", "ledger", "tree", "approvals", "inspiration", "create", "rename",
      "goal", "assign", "dispatch_task", "relay", "switch_channel", "switch_member", "pause_and_review"]),
    targetMemberId: enumeration(["", ...memberIds(members)]),
    thinkingLevel,
    instructionSummary: text(240),
  });
  const schema = record({
    schemaVersion: enumeration(["v2.dock_router"]),
    route: enumeration(DOCK_ROUTES),
    audienceMode,
    reply: text(320),
    requiresConfirmation: bool,
    proposedAction: action,
  });
  // An informational answer / refusal may omit the proposal altogether.
  schema.required = schema.required.filter(key => key !== "proposedAction");
  action.required = ["actionType"];
  return schema;
}

export function dispatchCompareSchema(members = []) {
  const option = record({
    memberId: enumeration(memberIds(members)),
    channel: enumeration(["gui", "cli", "api"]), thinkingLevel,
    relativeValueReason: text(160), refinedInstruction: text(280),
  });
  const schema = record({
    schemaVersion: enumeration(["v2.dispatch_compare"]), taskType: enumeration(TASK_TYPES),
    estimatedComplexity: { type: ["number", "null"], minimum: 0.1, maximum: 1 },
    audienceMode, primary: option, alternative: option,
    needsUserConfirmation: { type: "boolean", enum: [true] }, safetyNotes: list(text(140), 3),
  });
  schema.required = schema.required.filter(key => key !== "safetyNotes");
  return schema;
}

export function validDispatchComparison(value, members) {
  if (!conforms(value, dispatchCompareSchema(members))) return false;
  const { primary, alternative } = value;
  if (primary.memberId === alternative.memberId && primary.thinkingLevel === alternative.thinkingLevel) return false;
  return [primary, alternative].every(o => members.some(m =>
    m.id === o.memberId && m.kind === o.channel && m.enabled !== false &&
    THINKING_LEVELS.indexOf(o.thinkingLevel) <= THINKING_LEVELS.indexOf(m.thinkingLevel || "high") &&
    o.refinedInstruction.trim() && o.relativeValueReason.trim()));
}

// Closed subset shared by the planner and the v1 skill packs.
export function conforms(value, schema) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (Array.isArray(schema.type)) {
    return schema.type.some(type => conforms(value, { ...schema, type }));
  }
  switch (schema.type) {
    case "null": return value === null;
    case "array": return Array.isArray(value) && value.length >= (schema.minItems ?? 0) &&
      value.length <= (schema.maxItems ?? Infinity) &&
      value.every(v => conforms(v, schema.items));
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value) &&
      schema.required.every(k => Object.hasOwn(value, k)) &&
      Object.keys(value).every(k => Object.hasOwn(schema.properties, k) && conforms(value[k], schema.properties[k]));
    case "integer": return Number.isSafeInteger(value) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "number": return Number.isFinite(value) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "string": return typeof value === "string" && Array.from(value).length <= (schema.maxLength ?? Infinity);
    case "boolean": return typeof value === "boolean";
    default: return false;
  }
}
