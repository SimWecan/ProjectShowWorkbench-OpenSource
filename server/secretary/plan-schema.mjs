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

// Closed subset shared by the planner and the v1 skill packs.
export function conforms(value, schema) {
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "array": return Array.isArray(value) && value.length >= (schema.minItems ?? 0) &&
      value.length <= (schema.maxItems ?? Infinity) &&
      value.every(v => conforms(v, schema.items));
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === schema.required.length &&
      schema.required.every(k => Object.hasOwn(value, k) && conforms(value[k], schema.properties[k]));
    case "integer": return Number.isSafeInteger(value) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "number": return Number.isFinite(value) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "string": return typeof value === "string" && Array.from(value).length <= (schema.maxLength ?? Infinity);
    case "boolean": return typeof value === "boolean";
    default: return false;
  }
}
