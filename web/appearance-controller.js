import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  sanitizeAppearance,
  applyAppearance,
} from "./appearance.js";

export function createAppearanceController({
  root = document.documentElement,
  storage = localStorage,
  fetchImpl = fetch,
  onChange = () => {},
  onStatus = () => {},
  debounceMs = 250,
}) {
  let current = sanitizeAppearance();
  let hasNewerLocalValue = false;
  let timer = null;
  let requestSequence = 0;

  function store() {
    try { storage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(current)); } catch {}
  }
  function apply(value) {
    current = applyAppearance(root, value);
    store();
    onChange(current);
  }
  async function flush() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const sequence = ++requestSequence;
    const snapshot = sanitizeAppearance(current);
    try {
      const response = await fetchImpl("/api/ui/layout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appearance: snapshot }),
      });
      if (!response.ok) throw new Error("appearance sync failed");
      if (sequence === requestSequence) onStatus("");
    } catch {
      if (sequence === requestSequence) onStatus("外观已更新（仅在本机生效）");
    }
  }
  function schedule() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { void flush(); }, debounceMs);
  }
  function update(patch) {
    hasNewerLocalValue = true;
    apply(sanitizeAppearance(patch, current));
    schedule();
  }
  function applyRemote(value) {
    if (!value || typeof value !== "object") return;
    hasNewerLocalValue = true;
    apply(sanitizeAppearance(value, current));
  }
  function reset() {
    update(sanitizeAppearance(DEFAULT_APPEARANCE));
  }
  async function load() {
    try {
      const raw = storage.getItem(APPEARANCE_STORAGE_KEY);
      if (raw !== null) {
        hasNewerLocalValue = true;
        current = sanitizeAppearance(JSON.parse(raw));
      }
    } catch {}
    apply(current);
    try { storage.removeItem("ps-terrafin-theme"); } catch {}
    try {
      const response = await fetchImpl("/api/ui/layout");
      if (!response.ok) return;
      const data = await response.json();
      if (!hasNewerLocalValue && data?.layout?.appearance) apply(data.layout.appearance);
    } catch {}
  }

  const ready = load();
  return { ready, update, reset, flush, applyRemote, get current() { return sanitizeAppearance(current); } };
}
