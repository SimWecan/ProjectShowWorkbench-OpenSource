// EventSource owns transient reconnects (Last-Event-ID). Only a newly
// constructed connection needs the saved per-tab cursor in the URL.
export function createSseClient({ badge, onReconnect = () => {}, onProgress, Source = EventSource, storage } = {}) {
  const key = "projectshow.stream.lastEventId";
  let cursor = 0;
  try {
    storage ??= window.sessionStorage;
    const saved = Number(storage.getItem(key));
    if (Number.isSafeInteger(saved) && saved > 0) cursor = saved;
  } catch { /* A private browser session can still use native retries. */ }

  const source = new Source(cursor ? "/stream?lastEventId=" + cursor : "/stream");
  const listeners = new Map();
  let connected = cursor > 0;
  function addEventListener(name, listener) {
    if (!listeners.has(name)) {
      listeners.set(name, new Set());
      source.addEventListener(name, event => {
        const id = Number(event.lastEventId);
        if (Number.isSafeInteger(id) && id > 0) {
          // A fresh hello can reset the sequence after a database replacement.
          if (name !== "hello" && id <= cursor) return;
          cursor = id;
          try { storage?.setItem(key, String(id)); } catch {}
        }
        for (const handle of listeners.get(name)) handle(event);
      });
    }
    listeners.get(name).add(listener);
  }

  function receiveProgress(event) {
    const data = JSON.parse(event.data);
    if (!data.progress || !Array.isArray(data.activeDispatches)) return;
    badge.title = `活跃派工 ${data.activeDispatches.length} · 已完成 ${data.progress.done}/${data.progress.total} · 待验收 ${data.progress.pendingReview}`;
    onProgress?.(data);
  }

  addEventListener("hello", event => {
    badge.textContent = "SSE 实时已连通";
    badge.classList.add("live");
    receiveProgress(event);
    if (connected) onReconnect();
    connected = true;
  });
  addEventListener("heartbeat", receiveProgress);
  addEventListener("dispatch.lost", onReconnect);
  source.onerror = () => {
    badge.textContent = "SSE 重连中…";
    badge.classList.remove("live");
  };
  // A late SSE notification can already be included in the applied HTTP list.
  return { coveredBy: id => cursor > 0 && Number.isSafeInteger(id) && id >= cursor,
    addEventListener, close: () => source.close() };
}
