/** One backend per engine. Only process configuration can opt into Lite. */
export class SecretaryProvider {
  constructor(kind) {
    this.kind = kind;
  }

  get ready() { throw new Error("Provider must report readiness"); }
  settings(_input, _base) { throw new Error("Provider must resolve settings"); }
  metadata() { return { hasApiKey: false, keyPreview: "", providers: {}, thinkingLevels: [] }; }
  async probeHandshake(_config, _options) { throw new Error("Provider must implement probeHandshake"); }

  /** Returns { ok, reply, usage, latencyMs } or { ok: false, error, aborted }. */
  async chat(_config, _options) { throw new Error("Provider must implement chat"); }
}
