/**
 * core/stream-hub.mjs — 轻量 SSE 广播中心（不加通配 CORS，仅回环使用）
 */

export function createStreamHub({ heartbeatMs = 25_000 } = {}) {
  const clients = new Set();

  const timer = setInterval(() => {
    for (const res of clients) {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      try {
        res.write(": heartbeat\n\n");
      } catch {
        clients.delete(res);
      }
    }
  }, heartbeatMs);
  timer.unref?.();

  function attach(req, res, helloPayload) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`event: hello\ndata: ${JSON.stringify(helloPayload)}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
  }

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) {
      if (res.writableEnded || res.destroyed) {
        clients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        clients.delete(res);
      }
    }
  }

  function closeAll() {
    clearInterval(timer);
    for (const res of clients) {
      try { res.end(); } catch {}
    }
    clients.clear();
  }

  return {
    attach,
    broadcast,
    closeAll,
    size: () => clients.size,
  };
}
