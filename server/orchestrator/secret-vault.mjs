/**
 * orchestrator/secret-vault.mjs — API Key 内存/系统凭据隔离保管（绝不写入 JSON 配置或日志）
 */

import { maskApiKey } from "../core/protocol.mjs";

export function createSecretVault() {
  const memoryKeys = new Map(); // memberId -> rawApiKey（仅驻留进程内存，不落明文磁盘）

  function setKey(memberId, rawKey) {
    const clean = String(rawKey || "").trim();
    if (!clean) {
      memoryKeys.delete(memberId);
      return { hasSecret: false, keyPreview: "" };
    }
    memoryKeys.set(memberId, clean);
    return { hasSecret: true, keyPreview: maskApiKey(clean) };
  }

  function getKey(memberId) {
    return memoryKeys.get(memberId) || "";
  }

  function deleteKey(memberId) {
    memoryKeys.delete(memberId);
  }

  function hasKey(memberId) {
    return memoryKeys.has(memberId);
  }

  /** 写盘前强制剥离明文密钥字段 */
  function stripSecretsForDisk(member) {
    const copy = { ...member };
    delete copy.apiKey;
    delete copy.api_key;
    delete copy.secret;
    return copy;
  }

  return {
    setKey,
    getKey,
    deleteKey,
    hasKey,
    stripSecretsForDisk,
  };
}
