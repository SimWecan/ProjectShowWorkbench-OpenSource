import { byId, node, button } from "./dom.js";

const enc = encodeURIComponent;
const labels = { idle: "待启动", running: "接力中", waiting: "等依赖", paused: "已暂停", completed: "已完成" };
const reasons = {
  SCOPE_BLOCKED: "改动越界", DIRECT_TRUST_VERIFY_FAILED: "验收命令失败",
  DIRECT_TRUST_PRECHECK_FAILED: "预检未通过", PRECHECK_FAILED: "预检未通过",
  merge_conflict: "合并冲突", verify_failed: "核验失败", failed: "执行失败",
  disconnected: "执行端断连", ready: "已停止", cancelled: "已取消",
};

// 仅统计当前工程活跃槽位。
export function guiSlots(member, tasks) {
  const max = member.maxConcurrentGuiSessions;
  const limit = member.supportsMultiWindowConcurrent === true
    ? (Number.isInteger(max) && max >= 1 && max <= 10 ? max : 3) : 1;
  const active = tasks.filter(t => ["running","waiting_user","disconnected"].includes(t.status) &&
    (t.assignee === member.id || t.runs?.find(r => r.id === t.activeRunId)?.clientId === member.id));
  return { active, limit };
}

export function moveStep(ids, from, to, locked) {
  if (![from,to].every(i => Number.isInteger(i) && i >= Number(locked) && i < ids.length)) return;
  ids.splice(to, 0, ...ids.splice(from, 1));
}

export function mountDispatchPipeline({ state, api, taskLabel, showTaskDetails, refreshProjectData }) {
  const panel = byId("dispatch-pipeline"), dialog = byId("dp-designer");
  const part = el => s => el.querySelector(".dp-" + s);
  const ui = part(panel), form = part(dialog);
  const canvas = form("canvas"), launch = ui("open");
  const task = id => state.tasks.find(t => t.id === id);
  const members = () => state.members.filter(m => m.enabled !== false && ["gui","api","cli"].includes(m.kind));
  const eligible = t => t && !t.guiQueue && (!t.kind || t.kind === "code") && ["draft","ready","blocked"].includes(t.status);
  const title = id => task(id)?.title || id;
  let pid, base, lanes = [], drafts = [], revision = 0, epoch = 0, busy = false, drag, editing;
  const history = new Map();
  const url = id => base + "/" + enc(id);
  function render() {
    const policy = state.approvalPolicy;
    for (const el of [ui("mode"),form("mode")]) {
      el.dataset.state = policy;
      el.textContent = policy === "direct_trust" ? "信任全托管" : "手动合入接力";
    }
    byId("dp-count").textContent = lanes.length || "";
    const slots = ui("slots");
    slots.replaceChildren();
    for (const member of state.members.filter(m => m.kind === "gui")) {
      const { active, limit } = guiSlots(member, state.tasks);
      if (!slots.childElementCount) slots.append(node("span", "", "当前工程"));
      const el = node("span", "dp-slot", member.name);
      const bar = node("meter");
      bar.max = limit;
      bar.value = active.length;
      el.dataset.full = active.length >= limit;
      el.title = active.map(t => t.title).join(" · ") || "暂无占用";
      el.append(bar, active.length + "/" + limit + " 窗口并行");
      slots.append(el);
    }
    ui("list").replaceChildren(...lanes.map(track));
  }

  function track(lane) {
    const { id, status, activeTaskId, taskIds } = lane;
    const row = node("article", "dp-track"), line = node("div", "dp-line");
    const badge = node("span", "dp-status", labels[status]);
    badge.dataset.state = status;
    const owner = state.members.find(m => m.id === lane.memberId);
    line.append(badge, node("strong", "", lane.name), node("span","dp-owner", owner?.name || "按任务指派"));
    const control = (label, fn) => {
      const b = button(label, fn);
      b.disabled = busy;
      line.append(b);
    };
    if (status !== "completed") {
      const [action,label] = status === "idle" ? ["start","启动"] : status === "paused" ? ["resume","恢复"] : ["pause","暂停"];
      control(label,
        () => submit(() => api("POST", url(id) + "/" + action, {})));
      control("编辑", () => open(lane));
    }
    if (!activeTaskId) control("移除", e => {
      const b = e?.currentTarget;
      if (status !== "completed" && b && !b.dataset.ok) {
        b.dataset.ok = b.textContent = "确认移除";
        b._t = setTimeout(() => { delete b.dataset.ok; b.textContent = "移除"; }, 3500);
        return;
      }
      clearTimeout(b?._t);
      submit(() => api("DELETE", url(id)));
    });
    row.append(line);
    const steps = node("div","dp-steps");
    for (const key of [...(history.get(id) || []), ...taskIds]) {
      const t = task(key), active = key === activeTaskId;
      const step = button("", () => showTaskDetails(key), "dp-step");
      step.dataset.active = active;
      step.dataset.state = t?.status;
      step.disabled = !t;
      step.title = title(key);
      const label = !t ? "已移除" : active || !eligible(t) ? taskLabel(t) : t.status === "blocked" ? "等依赖" : "排队中";
      step.append(node("span","",title(key)), node("small","",label));
      if (steps.childElementCount) steps.append("→");
      steps.append(step);
    }
    if (steps.childElementCount) row.append(steps);
    const reason = task(activeTaskId)?.evidence?.directTrustBlocked?.error || lane.reason;
    if (reason && reason !== "用户暂停") {
      row.append(node("div",status === "waiting" ? "dp-status" : "dp-reason",reasons[reason] || reason));
    }
    return row;
  }

  async function sync() {
    const seq = ++revision;
    if (pid !== state.currentProjectId) {
      epoch++;
      pid = state.currentProjectId;
      base = "/api/projects/" + enc(pid) + "/dispatch-pipeline/lanes";
      if (dialog.open) dialog.close();
      drafts = lanes = [];
      busy = dialog.inert = false;
      canvas.replaceChildren();
      history.clear();
      panel.hidden = !pid;
      launch.disabled = true;
      ui("error").textContent = "";
      render();
    }
    if (!pid) return;
    try {
      const res = await api("GET", base);
      if (seq !== revision) return;
      // 保存本窗口见过的完成项。
      const key = "ps-steps:" + pid;
      let saved = new Map();
      try { saved = new Map(JSON.parse(sessionStorage.getItem(key))); } catch {}
      const snapshot = [];
      for (const { id, taskIds } of res.lanes) {
        const before = lanes.find(l => l.id === id)?.taskIds || saved.get(id);
        const seen = [...(history.get(id) || []), ...(Array.isArray(before) ? before : [])];
        const done = seen.filter(k => !taskIds.includes(k) && task(k)?.status === "done");
        history.set(id, done);
        snapshot.push([id, [...done, ...taskIds]]);
      }
      try { sessionStorage.setItem(key, JSON.stringify(snapshot)); } catch {}
      lanes = res.lanes;
      state.approvalPolicy = res.approvalPolicy;
      launch.disabled = busy;
      ui("error").textContent = "";
      render();
    } catch (e) {
      if (seq === revision) ui("error").replaceChildren("泳道刷新失败 · " + e.message,button("重试",sync));
    }
  }

  const reserved = () => new Set([...lanes.filter(l => !drafts.some(d => d.id === l.id)), ...drafts].flatMap(l => l.taskIds));
  const available = (used = reserved()) => state.tasks.filter(t => eligible(t) && !used.has(t.id));
  function add(head, memberId = "") {
    drafts.push({ name:"泳道 " + (lanes.length + drafts.length + 1), memberId, taskIds:head ? [head] : [], focus:head });
    draw();
    canvas.scrollLeft = canvas.scrollWidth;
  }
  function open(lane) {
    if (busy) return;
    editing = !!lane;
    drafts = [];
    form("error").textContent = "";
    dialog.showModal();
    if (lane) {
      drafts.push({ ...lane, taskIds:[...lane.taskIds], focus:lane.taskIds.at(-1) });
      draw();
    } else add(available().find(t => t.id === state.selectedTaskId)?.id);
    canvas.querySelector(".dp-member").focus();
  }

  function draw() {
    const options = available();
    const scroll = [...canvas.children].map(c => c.scrollTop);
    canvas.replaceChildren();
    for (const d of drafts) {
      const card = byId("dp-lane").content.firstElementChild.cloneNode(true);
      const q = s => card.querySelector(s);
      const name = q("input"), member = q(".dp-member"), picker = q(".dp-picker"), remove = q(".dp-remove");
      name.value = d.name;
      name.oninput = () => d.name = name.value;
      remove.hidden = !!d.id || drafts.length === 1;
      remove.onclick = () => { drafts.splice(drafts.indexOf(d),1); draw(); };
      for (const m of members()) member.add(new Option(m.name,m.id));
      member.value = d.memberId;
      member.onchange = () => { d.memberId = member.value; suggest(d,card); };
      const ids = d.taskIds;
      const hint = ids.length ? "＋ 追加任务" : "选择队头任务";
      picker.setAttribute("aria-label",hint);
      picker.add(new Option(options.length ? hint : "暂无可排任务",""));
      const fill = () => {
        picker.onfocus = picker.onpointerdown = null;
        for (const t of options) picker.add(new Option(t.title,t.id));
      };
      if (options.length > 200) picker.onfocus = picker.onpointerdown = fill;
      else fill();
      picker.onchange = () => {
        if (picker.value) { ids.push(picker.value); d.focus = picker.value; draw(); }
      };
      const lock = !!d.activeTaskId;
      const move = (i,j) => { moveStep(ids,i,j,lock); draw(); };
      ids.forEach((id,i) => {
        const li = node("li","dp-line"), fixed = lock && i === 0;
        const pick = button((i ? i+1 : "队头") + " · " + title(id), () => { d.focus = id; draw(); }, "dp-node");
        pick.title = title(id);
        li.dataset.selected = d.focus === id;
        li.append(pick);
        if (!fixed) {
          li.draggable = true;
          li.ondragstart = e => { drag = { d,i }; e.dataTransfer.setData("text/plain",id); };
          li.ondragend = () => { drag = null; };
          li.ondragleave = () => li.classList.remove("dp-over");
          li.ondragover = e => {
            if (drag?.d === d) { e.preventDefault(); li.classList.add("dp-over"); }
          };
          li.ondrop = e => {
            e.preventDefault();
            if (drag?.d === d) move(drag.i,i);
            drag = null;
          };
          const control = (label,tip,fn,off) => {
            const b = button(label,fn);
            b.title = tip;
            b.setAttribute("aria-label",tip);
            b.disabled = !!off;
            li.append(b);
          };
          control("↑","上移",()=>move(i,i-1),i === Number(lock));
          control("↓","下移",()=>move(i,i+1),i === ids.length-1);
          control("×","移除任务",()=>{ ids.splice(i,1); d.focus = ids.at(-1); draw(); });
        }
        q("ol").append(li);
      });
      canvas.append(card);
      suggest(d,card);
      card.scrollTop = scroll.shift() || 0;
    }
    form("start").textContent = editing ? "保存更改" : "保存并启动";
    form("save").hidden = editing;
  }

  async function suggest(d,card) {
    const box = card.querySelector(".dp-next"), id = d.focus, member = d.memberId;
    box.textContent = "";
    if (!id || !member) return;
    const valid = () => canvas.contains(card) && dialog.open && d.memberId === member && d.focus === id;
    box.textContent = "查询下游…";
    try {
      const { dependents } = await api("GET","/api/tasks/" + enc(id) + "/dependents");
      if (!valid()) return;
      const used = reserved();
      box.replaceChildren(node("strong","","下游 · " + title(id)));
      for (const t of dependents) {
        if (!eligible(t) || !eligible(task(t.id)) || used.has(t.id)) continue;
        const row = node("div","dp-line");
        row.append(node("span","",t.title),
          button("续接",()=>{ d.taskIds.push(t.id); d.focus = t.id; draw(); }),
          button("分叉为新泳道",()=>add(t.id,member)));
        box.append(row);
      }
      if (box.childElementCount === 1) box.append(node("div","","暂无可续接节点"));
    } catch (e) {
      if (valid()) box.replaceChildren(e.message,button("重试",()=>suggest(d,card)));
    }
  }

  function lock(value) {
    busy = launch.disabled = dialog.inert = value;
    render();
  }
  async function submit(write) {
    if (busy) return;
    const token = epoch, current = () => token === epoch;
    lock(true);
    form("error").textContent = "";
    let error;
    try {
      await write(current);
      if (!current()) return;
      if (dialog.open) dialog.close();
    } catch (e) { error = e.message; }
    if (!current()) return;
    lock(false);
    await sync();
    if (!current()) return;
    if (error) (dialog.open ? form : ui)("error").textContent = error;
    else refreshProjectData().catch(e => { if (current()) ui("error").textContent = e.message; });
  }

  function save(start) {
    submit(async current => {
      for (const d of drafts) {
        if (!d.taskIds.length || !members().some(m => m.id === d.memberId))
          throw Error("请为每条泳道指定队头和派工对象");
        for (const [i,id] of d.taskIds.entries()) {
          if (task(id)?.dependsOn?.some(dep => d.taskIds.indexOf(dep) > i))
            throw Error("请将前置任务移到「" + title(id) + "」之前");
        }
      }
      // 全部保存后再启动。
      for (const d of drafts) {
        const { id,name,memberId,taskIds } = d;
        const prev = lanes.find(l => l.id === id);
        const reorder = prev && prev.name === name && prev.memberId === memberId &&
          prev.taskIds.length === taskIds.length && taskIds.every(key => prev.taskIds.includes(key));
        const res = reorder
          ? await api("POST",url(id) + "/reorder",{ taskIds })
          : await api(id ? "PATCH" : "POST",id ? url(id) : base,{ name,memberId,taskIds });
        if (!current()) return;
        d.id = res.lane.id;
      }
      if (start) {
        const results = await Promise.allSettled(drafts.map(d => api("POST",url(d.id) + "/start",{})));
        const failed = results.find(r => r.status === "rejected");
        if (current() && failed) {
          dialog.close();
          throw Error("已保存，部分泳道启动失败 · " + failed.reason.message);
        }
      }
    });
  }

  ui("fold").onclick = e => {
    const el = byId("dp-monitor");
    el.hidden = !el.hidden;
    e.currentTarget.setAttribute("aria-expanded",String(!el.hidden));
  };
  launch.onclick = () => open();
  form("add").onclick = () => add();
  form("save").onclick = () => save(false);
  form("start").onclick = () => save(!editing);
  form("close").onclick = () => dialog.close();
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => { if (busy) e.preventDefault(); };
  return { sync, render };
}
