// Each console window owns its selection. Only the floatbar follows the active window.
export const activeKey = "ps-active-project-v1";
export function savedProject(storage = "sessionStorage") {
  try { return window[storage].getItem(activeKey) || ""; } catch { return ""; }
}
export function publishProject(id) {
  try { window.localStorage.setItem(activeKey, id); } catch {}
}

export const normalizeWorkspaceProfile = (v, f = "developer") => (v === "creator" || v === "developer" ? v : f);
export const resolveEffectiveProfile = (g, p) => normalizeWorkspaceProfile(p?.workspaceProfile, normalizeWorkspaceProfile(g));
export function applyWorkspaceProfileDom(p, d = globalThis.document) {
  const m = normalizeWorkspaceProfile(p), k = m === "creator" ? "creatorLabel" : "devLabel";
  if (!d?.body) return m;
  d.body.dataset.workspaceProfile = m;
  d.querySelectorAll?.("[data-creator-label]").forEach((e) => { if (e.dataset[k]) e.textContent = e.dataset[k]; });
  return m;
}

export function createWorkspace(api, refresh) {
  let controller = new AbortController();
  let lastSample = "", switchSeq = 0, latest;
  const listeners = new Set();
  function observe(dialog, load) {
    listeners.add(load);
    dialog.addEventListener("close", () => listeners.delete(load), { once: true });
    load(latest);
  }
  function begin() {
    controller.abort();
    controller = new AbortController();
    lastSample = "";
    latest = null;
    listeners.clear();
    switchSeq++;
    return controller.signal;
  }
  async function get(url, body) {
    const { signal } = controller;
    try {
      const result = await api(body ? "POST" : "GET", url, body, signal);
      if (!signal.aborted) return result;
    } catch (err) {
      if (!signal.aborted) throw err;
    }
    return null;
  }
  function select(projects, id) {
    const p = id ? projects.find(p => p.id === id) : projects.find(p => p.available !== false);
    if ((id && !p) || p?.available === false) throw Error("工程目录已失效，请重新选择工程");
    if (p) {
      try { window.sessionStorage.setItem(activeKey, p.id); } catch {}
      publishProject(p.id);
    }
    return p;
  }
  function accept(sample, project, streamed = false, seq = switchSeq) {
    // Establish a fresh baseline before consuming queued SSE events from a previous visit.
    if (seq !== switchSeq || (streamed && !lastSample)) return false;
    if (!project || sample?.projectId !== project.id || sample.rootPath !== project.rootPath ||
        !sample.updatedAt || sample.updatedAt <= lastSample) return false;
    const data = sample.sample;
    if (data && (data.stats.projectId !== project.id || data.changes.projectId !== project.id ||
        data.stats.rootPath !== project.rootPath || data.changes.workDir !== project.rootPath ||
        data.stats.capturedAt !== data.changes.capturedAt)) return false;
    lastSample = sample.updatedAt;
    latest = sample;
    for (const load of listeners) load(sample);
    return true;
  }
  return { begin, get, select, accept, observe, refresh, get switchSeq() { return switchSeq; }, get signal() { return controller.signal; } };
}
