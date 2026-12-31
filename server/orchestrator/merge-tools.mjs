// Deliberately separate from read-only workspace tools. No branch, cwd, command,
// approval, state transition or publication capability is exposed to the model.
const inputs = {
  "merge.prepare": ["taskId"],
  "merge.conflicts": ["taskId", "transactionId", "path"],
  "merge.resolve": ["taskId", "transactionId", "path", "expectedHash", "content"],
  "merge.verify": ["taskId", "transactionId"],
};

export function createMergeTools(specFor, manager) {
  const list = () => Object.entries(inputs).map(([name, keys]) => ({
    name, inputSchema: { type: "object", additionalProperties: false,
      properties: Object.fromEntries(keys.map(k => [k, { type: "string", maxLength: k === "content" ? 65536 : 512 }])),
      required: keys.filter(k => k !== "path" || name === "merge.resolve") },
  }));
  async function call(name, args) {
    const schema = list().find(t => t.name === name)?.inputSchema;
    if (!schema || !args || Object.getPrototypeOf(args) !== Object.prototype ||
        schema.required.some(k => !Object.hasOwn(args, k)) ||
        Object.entries(args).some(([k, v]) => !Object.hasOwn(schema.properties, k) ||
          typeof v !== "string" || (!v && k !== "content") || v.length > schema.properties[k].maxLength)) {
      throw Object.assign(new Error("合并工具或参数不合法"), { statusCode: 400 });
    }
    const spec = specFor(args.taskId);
    return manager.execute(spec, name.slice(6), { ...args });
  }
  return Object.freeze({ list, call });
}
