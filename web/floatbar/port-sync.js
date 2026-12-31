/**
 * web/floatbar/port-sync.js — 控制台与悬浮条共享的动态端口热迁移、SSE 重连与轻量提示模块
 *
 * 纪律：
 * - 仅接受本机回环地址（127.0.0.1 / localhost / ::1 / [::1]），拒绝任何非回环切源；
 * - 按 migrationEpoch 单调递增去重，忽略过期或乱序迁移广播；
 * - 跨端口迁移时保留路径、查询与 hash（如 #tasks / #inbox），并在新源上呈现一次性轻量提示。
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MIGRATION_QUERY_KEY = "ps_port_migrated";

export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function normalizeHostForUrl(host) {
  const clean = String(host || "").trim().toLowerCase();
  return clean === "::1" ? "[::1]" : clean;
}

export function parsePortMigratedEvent(payload, currentOrigin = "") {
  if (!payload || typeof payload !== "object") {
    return { ok: false, reason: "invalid_payload" };
  }

  let fallbackHost = "127.0.0.1";
  let currentPort = null;
  if (currentOrigin) {
    try {
      const cur = new URL(currentOrigin);
      if (isLoopbackHost(cur.hostname)) fallbackHost = cur.hostname;
      if (cur.port) currentPort = Number(cur.port);
    } catch {}
  }

  let host = typeof payload.host === "string" && payload.host.trim() ? payload.host.trim() : fallbackHost;
  let activePort = Number(payload.activePort ?? payload.port);

  if (typeof payload.url === "string" && payload.url.trim()) {
    try {
      const parsed = new URL(payload.url.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, reason: "invalid_protocol" };
      }
      if (!isLoopbackHost(parsed.hostname)) {
        return { ok: false, reason: "non_loopback_host" };
      }
      host = parsed.hostname;
      if (!Number.isInteger(activePort) || activePort <= 0) {
        activePort = Number(parsed.port);
      }
    } catch {
      return { ok: false, reason: "invalid_url" };
    }
  }

  if (!isLoopbackHost(host)) {
    return { ok: false, reason: "non_loopback_host" };
  }
  if (!Number.isInteger(activePort) || activePort < 1 || activePort > 65535) {
    return { ok: false, reason: "invalid_port" };
  }

  const epochRaw = payload.migrationEpoch;
  const migrationEpoch = epochRaw === undefined || epochRaw === null ? 0 : Number(epochRaw);
  if (!Number.isInteger(migrationEpoch) || migrationEpoch < 0) {
    return { ok: false, reason: "invalid_epoch" };
  }

  const prevRaw = Number(payload.previousPort);
  const previousPort = Number.isInteger(prevRaw) && prevRaw > 0 ? prevRaw : currentPort;
  const prefRaw = Number(payload.preferredPort);
  const preferredPort = Number.isInteger(prefRaw) && prefRaw >= 0 ? prefRaw : null;
  const origin = `http://${normalizeHostForUrl(host)}:${activePort}`;

  let normalizedCurrent = "";
  if (currentOrigin) {
    try {
      normalizedCurrent = new URL(currentOrigin).origin;
    } catch {
      normalizedCurrent = currentOrigin;
    }
  }

  return {
    ok: true,
    origin,
    host: normalizeHostForUrl(host),
    activePort,
    previousPort,
    preferredPort,
    fallbackReason: payload.fallbackReason ? String(payload.fallbackReason) : null,
    migrationEpoch,
    pid: Number.isInteger(Number(payload.pid)) ? Number(payload.pid) : null,
    sameOrigin: Boolean(normalizedCurrent && normalizedCurrent === origin),
  };
}

export function buildMigratedPageUrl(currentHref, targetOrigin, meta = {}) {
  const cur = new URL(currentHref);
  const target = new URL(targetOrigin);
  if (!isLoopbackHost(target.hostname)) {
    throw new Error(`Refusing non-loopback target origin: ${targetOrigin}`);
  }
  const next = new URL(`${target.origin}${cur.pathname}${cur.search}${cur.hash}`);
  const prev = Number.isInteger(meta.previousPort) ? meta.previousPort : "";
  const active = Number.isInteger(meta.activePort) ? meta.activePort : target.port;
  next.searchParams.set(MIGRATION_QUERY_KEY, `${prev}-${active}`);
  return next.toString();
}

export function consumePortMigrationNotice(win = globalThis.window) {
  if (!win?.location?.href) return null;
  try {
    const url = new URL(win.location.href);
    const raw = url.searchParams.get(MIGRATION_QUERY_KEY);
    if (!raw) return null;
    url.searchParams.delete(MIGRATION_QUERY_KEY);
    win.history?.replaceState?.(null, "", `${url.pathname}${url.search}${url.hash}`);
    const [prevStr, nextStr] = raw.split("-");
    const previousPort = Number(prevStr) || null;
    const activePort = Number(nextStr) || Number(url.port) || null;
    const message = previousPort && activePort
      ? `本地服务已自动切源（${previousPort} → ${activePort}），SSE 已重连。`
      : activePort
        ? `本地服务已切源至端口 ${activePort}，SSE 已重连。`
        : "本地服务已完成端口切换，SSE 已重连。";
    return { previousPort, activePort, message };
  } catch {
    return null;
  }
}

export function createRuntimePortSync({
  getOrigin = () => globalThis.location?.origin || "",
  getHref = () => globalThis.location?.href || "",
  navigate = (url) => globalThis.location?.replace?.(url),
  notifyHost = () => false,
  onNotice = () => {},
  onBeforeSwitch = () => {},
  onReconnectSse = () => {},
  fetchImpl = (...args) => globalThis.fetch?.(...args),
  switchDelayMs = 120,
} = {}) {
  let lastEpoch = -1;
  let switching = false;
  let switchTimer = null;
  let probing = false;

  function observeEndpoint(endpoint) {
    const parsed = parsePortMigratedEvent(endpoint, getOrigin());
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (parsed.migrationEpoch > lastEpoch) {
      lastEpoch = parsed.migrationEpoch;
    }
    if (!parsed.sameOrigin) {
      return handleMigrationEvent(endpoint);
    }
    return { ok: true, action: "synced", parsed };
  }

  function handleMigrationEvent(rawPayload) {
    const parsed = parsePortMigratedEvent(rawPayload, getOrigin());
    if (!parsed.ok) return { ok: false, ignored: true, reason: parsed.reason };
    if (parsed.migrationEpoch < lastEpoch) {
      return { ok: false, ignored: true, reason: "stale_epoch" };
    }
    if (switching && !parsed.sameOrigin) {
      return { ok: true, ignored: true, reason: "switch_in_progress", parsed };
    }

    lastEpoch = parsed.migrationEpoch;
    const msg = parsed.sameOrigin
      ? `本地服务端口 (${parsed.activePort}) 状态已更新，正在重连 SSE…`
      : parsed.previousPort
        ? `本地服务端口已迁移（${parsed.previousPort} → ${parsed.activePort}），正在无感切源并重连…`
        : `本地服务端口已迁移至 ${parsed.activePort}，正在无感切源并重连…`;

    try {
      onNotice(msg, parsed);
    } catch {}

    try {
      notifyHost({
        action: "runtime_port_migrated",
        url: parsed.origin,
        activePort: parsed.activePort,
        previousPort: parsed.previousPort,
        preferredPort: parsed.preferredPort,
        fallbackReason: parsed.fallbackReason,
        migrationEpoch: parsed.migrationEpoch,
      });
    } catch {}

    if (parsed.sameOrigin) {
      try {
        onReconnectSse(parsed);
      } catch {}
      return { ok: true, action: "reconnect_sse", parsed, message: msg };
    }

    switching = true;
    try {
      onBeforeSwitch(parsed);
    } catch {}

    const nextUrl = buildMigratedPageUrl(getHref(), parsed.origin, parsed);
    const go = () => {
      switchTimer = null;
      navigate(nextUrl);
    };
    if (switchDelayMs > 0) {
      clearTimeout(switchTimer);
      switchTimer = setTimeout(go, switchDelayMs);
    } else {
      go();
    }
    return { ok: true, action: "switch_origin", nextUrl, parsed, message: msg };
  }

  async function notifyStreamError() {
    if (switching || probing) return { ok: false, skipped: true };
    probing = true;
    try {
      try {
        notifyHost({ action: "runtime_port_rediscover" });
      } catch {}
      if (typeof fetchImpl !== "function") return { ok: false, skipped: true };
      const resp = await fetchImpl("/api/runtime/endpoint", { cache: "no-store" });
      if (!resp?.ok) return { ok: false, status: resp?.status || 0 };
      const data = await resp.json();
      if (data && (data.activePort || data.port)) {
        return observeEndpoint(data);
      }
      return { ok: true, action: "unchanged" };
    } catch {
      return { ok: false, reason: "probe_failed" };
    } finally {
      probing = false;
    }
  }

  function dispose() {
    clearTimeout(switchTimer);
    switchTimer = null;
    switching = false;
  }

  return {
    observeEndpoint,
    handleMigrationEvent,
    notifyStreamError,
    dispose,
    getLastEpoch: () => lastEpoch,
  };
}
