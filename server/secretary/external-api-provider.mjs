// Lite 的外接秘书适配层。仅在进程启动时显式选择，普通 AI 成员不受此开关影响。
import { SecretaryProvider } from "./provider.mjs";
import fs from "node:fs";
import path from "node:path";
import { maskApiKey } from "../core/protocol.mjs";
import {
  MAINSTREAM_PROVIDERS,
  detectProviderFromConfig,
  normalizeThinkingLevel,
  THINKING_LEVELS,
  discoverApiProvider,
  fetchProviderModels,
  sendApiChat,
} from "../orchestrator/adapters/api-client.mjs";
import { probeApiMember } from "../orchestrator/handshake.mjs";

const SECRETARY_VAULT_ID = "__secretary__";

export class ExternalApiProvider extends SecretaryProvider {
  constructor({ dataDir, secretVault }) {
    super("external-api");
    this.vault = secretVault;
    this.keyPath = path.join(dataDir, ".secretary-key");
    if (fs.existsSync(this.keyPath)) {
      const saved = fs.readFileSync(this.keyPath, "utf8").trim();
      if (saved) this.vault.setKey(SECRETARY_VAULT_ID, saved);
    }
  }

  get key() {
    return this.vault.getKey(SECRETARY_VAULT_ID);
  }

  get ready() {
    return this.vault.hasKey(SECRETARY_VAULT_ID);
  }

  metadata() {
    return {
      providers: MAINSTREAM_PROVIDERS,
      thinkingLevels: THINKING_LEVELS,
      hasApiKey: this.ready,
      keyPreview: this.ready ? maskApiKey(this.key) : "",
    };
  }

  // 允许用户在停用状态下清除旧密钥，无需先读取它或启用外接协议。
  static clearKey(dataDir, vault) {
    fs.rmSync(path.join(dataDir, ".secretary-key"), { force: true });
    vault.deleteKey(SECRETARY_VAULT_ID);
  }

  saveKey(apiKey) {
    if (typeof apiKey === "string" && apiKey.trim()) {
      fs.writeFileSync(this.keyPath, apiKey.trim() + "\n", { mode: 0o600 });
      this.vault.setKey(SECRETARY_VAULT_ID, apiKey.trim());
    }
  }

  settings(input, base = { provider: "deepseek" }) {
    const provider = detectProviderFromConfig({
      provider: input.provider ?? base.provider,
      baseUrl: input.baseUrl ?? base.baseUrl,
    });
    const preset = MAINSTREAM_PROVIDERS[provider] || MAINSTREAM_PROVIDERS.custom;
    const rawUrl = String(input.baseUrl ?? base.baseUrl ?? preset.baseUrl).trim().replace(/\/+$/, "");
    const baseUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : preset.baseUrl;
    const rawModel = String(input.model ?? base.model ?? preset.defaultModel).trim();
    const model = rawModel || preset.defaultModel || "deepseek-chat";
    const thinkingLevel = normalizeThinkingLevel(input.thinkingLevel ?? base.thinkingLevel, "none");
    return {
      enabled: typeof input.enabled === "boolean" ? input.enabled : Boolean(base.enabled),
      provider, baseUrl, model, thinkingLevel,
    };
  }

  chat(config, options) {
    const { provider, baseUrl, model } = config;
    return sendApiChat({
      name: "秘书 Agent", provider, baseUrl, model, thinkingLevel: options.thinkingLevel,
      ...(options.thinkingLevel === "none" ? { autoSwitchReasoner: false } : {}),
    }, this.key, options);
  }

  async probeHandshake(config, { timeoutMs = 12_000 } = {}) {
    const apiKey = this.key;
    const res = await probeApiMember(
      {
        name: "秘书 Agent",
        provider: config.provider,
        baseUrl: config.baseUrl,
        model: config.model,
      },
      apiKey,
      { timeoutMs }
    );
    return {
      ok: res.ok,
      status: res.status,
      latencyMs: res.latencyMs,
      detail: res.detail,
      verifiedAt: res.verifiedAt,
      provider: config.provider,
      model: config.model,
    };
  }

  async fetchModels(config, { provider, baseUrl, apiKey: tempKey } = {}) {
    const keyToUse = (typeof tempKey === "string" && tempKey.trim())
      ? tempKey.trim()
      : this.key;
    return fetchProviderModels(
      {
        provider: provider || config.provider,
        baseUrl: baseUrl || config.baseUrl,
      },
      keyToUse
    );
  }

  /** 根据 API Key 自动识别厂商并返回可用模型（使用临时或已存密钥，不持久化任何配置） */
  async discoverProvider({ apiKey: tempKey, provider, baseUrl, timeoutMs } = {}) {
    const keyToUse = (typeof tempKey === "string" && tempKey.trim())
      ? tempKey.trim()
      : this.key;
    if (!keyToUse) {
      return { ok: false, error: "请先填写 API Key（或先保存密钥），再进行自动识别", tried: [] };
    }
    return discoverApiProvider({
      apiKey: keyToUse,
      provider: provider || "",
      baseUrl: baseUrl || "",
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : 4000,
    });
  }

  /** 用当前表单或已存配置做一次真实连接测试，不保存配置 */
  async testConnection(config, {
    provider,
    baseUrl,
    model,
    apiKey: tempKey,
    thinkingLevel,
    timeoutMs,
  } = {}) {
    const keyToUse = (typeof tempKey === "string" && tempKey.trim())
      ? tempKey.trim()
      : this.key;
    const targetProvider = String(provider || config.provider || "deepseek").trim();
    const providerMeta = MAINSTREAM_PROVIDERS[targetProvider] || MAINSTREAM_PROVIDERS.custom;
    const targetBaseUrl = String(baseUrl || config.baseUrl || providerMeta.baseUrl || "").trim();
    const targetModel = String(model || config.model || providerMeta.defaultModel || "").trim();

    if (!keyToUse) {
      return {
        ok: false,
        error: "请先填写 API Key",
        provider: targetProvider,
        baseUrl: targetBaseUrl,
        model: targetModel,
        handshake: {
          ok: false,
          status: "auth_missing",
          latencyMs: 0,
          detail: "尚未提供 API Key",
          capabilities: { canChat: false, canStream: false },
        },
      };
    }

    const handshake = await probeApiMember(
      {
        name: "秘书 Agent",
        provider: targetProvider,
        baseUrl: targetBaseUrl,
        model: targetModel,
        thinkingLevel: thinkingLevel || config.thinkingLevel,
      },
      keyToUse,
      { timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : 12_000 }
    );
    return {
      ok: true,
      provider: targetProvider,
      baseUrl: targetBaseUrl,
      model: targetModel,
      handshake: { ...handshake, provider: targetProvider, model: targetModel },
    };
  }
}
