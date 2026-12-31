export const byId = id => document.getElementById(id);
export const onClick = (el, fn, opts) => el?.addEventListener("click", fn, opts);

export function node(tag, cls, text, doc = document) {
  const el = doc.createElement(tag);
  if (tag === "button") el.type = "button";
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

export function button(label, action, cls = "btn btn-xs") {
  const el = node("button", cls, label);
  el.addEventListener("click", action);
  return el;
}

export function showDialog(dialog) {
  dialog.addEventListener("keydown", e => e.stopPropagation());
  dialog.addEventListener("click", e => {
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
  });
  document.body.append(dialog);
  dialog.showModal();
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function fmtClock(iso, withSeconds = false) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], withSeconds
    ? { hour: "2-digit", minute: "2-digit", second: "2-digit" }
    : { hour: "2-digit", minute: "2-digit" });
}

export function fmtTokens(n, { million = false, lower = false } = {}) {
  const num = Number(n) || 0;
  if (million && num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}${lower ? "k" : "K"}`;
  return String(Math.round(num));
}

export function fmtMoney(amount, symbol = "¥", currency = "CNY") {
  const num = Number(amount) || 0;
  if (String(currency || "CNY").toUpperCase() === "JPY") return `${symbol}${Math.round(num).toLocaleString("en-US")}`;
  if (num > 0 && num < 0.01) return `${symbol}${num.toFixed(4)}`;
  return `${symbol}${num.toFixed(2)}`;
}

export function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}
