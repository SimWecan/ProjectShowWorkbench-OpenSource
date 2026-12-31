import { node } from "./dom.js";
const K = "ps_ext_ai_tools";
export const loadExtAiEnabled = (s = localStorage) => s?.getItem?.(K) !== "0";
export const saveExtAiEnabled = (v, s = localStorage) => (s?.setItem?.(K, v ? "1" : "0"), !!v);
export const buildExtAiPrompt = ({ origin = globalThis.location?.origin || "http://127.0.0.1:7899", enabled = true, tools = 0 } = {}) =>
  `配置本地 ProjectShow(${origin})：读 AI_SETUP.md、data/runtime.json 与 data/.token，调用 MCP(get_status/discover_local_clients/register_project/upsert_member/handshake_member) 或 /api/ai-tools/manifest|guide|call（本地工具:${enabled ? "开" : "关"},工具:${tools}），自动登记工程、添加成员并握手。`;
export async function probeExtAiStatus(f = fetch) {
  for (const [u, m] of [["/api/ai-tools/manifest", "manifest"], ["/health", "health"]]) {
    try { const r = await f(u); if (r.ok) { const d = await r.json(); return { ready: m === "manifest" || !!d.ok, mode: m, tools: d.count ?? d.tools?.length ?? 0 }; } } catch {}
  }
  return { ready: false, mode: "offline", tools: 0 };
}
export function mountExtAiConfig({ openClients = () => {}, setStatus = () => {}, fetchFn = fetch, storage = globalThis.localStorage, clipboard = globalThis.navigator?.clipboard, doc = globalThis.document } = {}) {
  if (!doc) return null;
  let on = loadExtAiEnabled(storage), st = { ready: false, mode: "offline", tools: 0 };
  const el = (t, c, x, id) => { const e = node(t, c, x, doc); if (id) e.id = id; return e; };
  const top = el("button", "btn btn-ghost btn-xs ext-ai-top-btn", "AI 配置", "btn-ext-ai-cfg");
  const ob = doc.getElementById("btn-open-settings");
  ob?.parentNode?.insertBefore(top, ob);
  const card = el("div", "settings-section ext-ai-card", null, "ext-ai-card");
  const head = el("div", "settings-section-head ext-ai-head");
  const bd = el("span", "ext-ai-badge", "检测中…", "ext-ai-status");
  head.append(el("span", "settings-section-title", "让外部 AI 配置"), bd);
  const act = el("div", "ext-ai-actions");
  const tg = el("button", "btn btn-xs ext-ai-toggle", "", "ext-ai-toggle");
  const cp = el("button", "btn btn-xs btn-primary", "复制引导词", "btn-copy-ext-ai");
  const rf = el("button", "btn btn-xs", "刷新", "btn-refresh-ext-ai");
  tg.setAttribute("role", "switch");
  act.append(tg, cp, rf);
  card.append(head, act);
  const pane = doc.getElementById("settings-pane-clients");
  pane?.insertBefore(card, pane.firstChild);
  const sync = () => {
    const t = !on ? "已暂停" : !st.ready ? "离线" : st.tools ? `已就绪 · ${st.tools}` : "已就绪";
    const s = !on ? "off" : st.ready ? "on" : "err";
    bd.textContent = t; bd.dataset.state = top.dataset.state = s;
    top.title = `外部 AI 配置：${t}`;
    tg.textContent = `本地工具：${on ? "开" : "关"}`;
    tg.setAttribute("aria-checked", String(on));
  };
  const refresh = async () => ((st = await probeExtAiStatus(fetchFn)), sync(), st);
  const copyPrompt = async () => { const t = buildExtAiPrompt({ enabled: on, tools: st.tools }); try { await clipboard?.writeText?.(t); } catch {} setStatus("已复制外部 AI 配置引导词。"); return t; };
  const toggle = () => ((on = saveExtAiEnabled(!on, storage)), sync(), setStatus(`外部 AI 本地工具已${on ? "开启" : "暂停"}。`), on);
  top.addEventListener("click", () => { openClients(); refresh(); });
  tg.addEventListener("click", toggle); cp.addEventListener("click", copyPrompt); rf.addEventListener("click", refresh);
  sync(); refresh();
  return { refresh, copyPrompt, toggle, getState: () => ({ enabled: on, ...st }) };
}
