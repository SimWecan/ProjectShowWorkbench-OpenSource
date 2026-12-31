import { bindFloatingWindow } from "./ui-polish.js";
export { computeFloatingRect as computeTerminalRect } from "./ui-polish.js";

export const TERMINAL_BOUNDS = { minW: 420, minH: 260, margin: 12 };

export function createTerminalDrawer({ api, state, currentProject }) {
  const byId = id => document.getElementById(id);
  const drawer = byId("terminal-drawer"), button = byId("btn-terminal"), header = drawer.querySelector("header");
  const expandBtn = byId("term-expand"), target = byId("term-target"), verify = byId("term-verify");
  const input = byId("term-command"), log = byId("term-log");
  let request, pending, diagnostic, context, choices = [];

  function setLarge(large) {
    drawer.classList.toggle("large", large);
    expandBtn.setAttribute("aria-pressed", String(large));
    expandBtn.textContent = large ? "⤡" : "⤢";
    expandBtn.title = (large ? "还原" : "扩大 / 还原") + "终端窗口尺寸（双击标题栏也可切换）";
    if (!large && drawer.classList.contains("is-custom") && !drawer.hidden) floating.apply(drawer.getBoundingClientRect());
  }
  const floating = bindFloatingWindow({ win: drawer, head: header, handles: "[data-term-resize]", limits: TERMINAL_BOUNDS,
    onExpand: () => setLarge(!drawer.classList.contains("large")) });

  function print(text) {
    log.textContent = (log.textContent + text + "\n").slice(-96000);
    log.scrollTop = log.scrollHeight;
  }
  function render() {
    const locked = !!(request || pending);
    target.disabled = verify.disabled = input.disabled = byId("term-open").disabled = byId("term-run").disabled = locked;
    byId("term-replay").disabled = locked || !verify.value;
    byId("term-diagnose").disabled = locked || !diagnostic;
    byId("term-stop").hidden = !request;
    byId("term-warning").hidden = !pending;
    byId("term-preview").textContent = pending ? pending.preview : "";
  }
  function clear() {
    request?.abort();
    request = pending = diagnostic = null;
    input.value = log.textContent = "";
    render();
  }
  function select() {
    const choice = choices[target.selectedIndex];
    if (!choice) return;
    const changed = JSON.stringify(context) !== JSON.stringify(choice);
    if (changed) clear();
    const prev = verify.value;
    context = choice;
    byId("term-path").textContent = context.cwd;
    verify.replaceChildren(...context.commands.map((cmd, i) => new Option(cmd, i)));
    if (!context.commands.length) verify.add(new Option("选择含验收命令的任务", ""));
    else if (!changed && prev) verify.value = prev;
    render();
  }
  function sync() {
    if (drawer.hidden) return;
    const project = currentProject();
    if (!project) return reset();
    const { rootPath: cwd, id: projectId } = project;
    choices = [{ label: "工程根目录 · " + project.name, cwd, body: { projectId }, commands: [] }];
    for (const task of state.tasks) {
      const run = task.runs?.find(r => r.id === task.activeRunId && r.worktreePath);
      const commands = task.contract?.verifyCommands || [];
      if (!commands.length && !run) continue;
      choices.push({ label: (run ? "Worktree" : "工程根目录") + " · " + task.title,
        cwd: run?.worktreePath || cwd, commands, body: { projectId, taskId: task.id, runId: run?.id } });
    }
    const preferred = context ? context.body.taskId : state.selectedTaskId;
    target.replaceChildren(...choices.map(c => new Option(c.label, c.body.taskId || "")));
    target.value = choices.some(c => c.body.taskId === preferred) ? preferred || "" : "";
    select();
  }
  async function send(action, body) {
    if (request || pending || !context) return;
    const controller = request = new AbortController();
    if (action !== "open") diagnostic = null;
    render();
    print(({ run: "正在核对命令与目录…", diagnose: "正在本机诊断…", open: "正在打开系统终端…" })[action]);
    try {
      const result = await api("POST", "/api/terminal/" + action, body, controller.signal);
      if (request !== controller) return;
      if (result.confirm) pending = { body: { ...body, confirmation: result.confirmation }, preview: result.cwd + "\n$ " + result.command };
      else if (action === "run") {
        diagnostic = result.diagnostic;
        print("$ " + result.command + "\n" + result.output + (result.truncated ? "\n[输出已截断]" : ""));
        print(result.reason || "退出码 " + result.code);
        input.value = "";
      } else if (action === "diagnose") print((result.engine === "local_slm" ? "本机模型 · " : "本机规则 · ") + result.message);
      else print(result.executed ? "已请求打开系统终端" : "已检查启动参数");
    } catch (error) {
      if (request === controller) print(controller.signal.aborted ? "已停止" : error.message);
    } finally {
      if (request === controller) {
        request = null;
        render();
        if (pending) byId("term-cancel").focus();
        else if (!drawer.hidden && drawer.contains(document.activeElement)) input.focus();
      }
    }
  }
  function toggle() {
    drawer.hidden = !drawer.hidden;
    button.setAttribute("aria-expanded", String(!drawer.hidden));
    if (!drawer.hidden) {
      if (drawer.classList.contains("is-custom") && !drawer.classList.contains("large")) floating.apply(drawer.getBoundingClientRect());
      sync();
      input.focus();
    } else { pending = null; render(); button.focus(); }
  }
  function reset() {
    if (!drawer.hidden) toggle();
    clear();
    context = null;
    choices = [];
    target.replaceChildren();
    verify.replaceChildren();
    byId("term-path").textContent = "";
  }
  expandBtn.onclick = () => setLarge(!drawer.classList.contains("large"));
  target.onchange = select;
  byId("term-form").onsubmit = event => {
    event.preventDefault();
    if (input.value.trim()) send("run", { ...context.body, command: input.value });
  };
  byId("term-replay").onclick = () => send("run", { ...context.body, verifyIndex: verify.selectedIndex, expectedCommand: context.commands[verify.selectedIndex] });
  byId("term-confirm").onclick = () => { const { body } = pending; pending = null; send("run", body); };
  byId("term-cancel").onclick = () => { pending = null; render(); print("已取消"); input.focus(); };
  byId("term-stop").onclick = () => request?.abort();
  byId("term-clear").onclick = () => { log.textContent = ""; };
  byId("term-diagnose").onclick = () => send("diagnose", { ...context.body, diagnostic });
  byId("term-open").onclick = () => send("open", context.body);
  byId("term-close").onclick = toggle;
  drawer.onkeydown = event => {
    if (event.key === "Escape" && !event.isComposing) {
      event.stopPropagation();
      if (pending) byId("term-cancel").click();
      else toggle();
    }
  };
  return { toggle, reset, sync };
}
