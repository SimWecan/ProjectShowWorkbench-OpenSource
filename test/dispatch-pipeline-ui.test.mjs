import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { guiSlots, moveStep, mountDispatchPipeline } from "../web/console/dispatch-pipeline.js";
import { createGuiSessionScheduler } from "../server/orchestrator/gui-session-scheduler.mjs";

const read = file => fs.readFileSync(new URL("../web/" + file, import.meta.url), "utf8");

test("T102 独立设计窗口与工作台挂载，任务和策略事件刷新，沿用 T106 主题", () => {
  const html = read("console.html"), main = read("console/main.js"), css = read("console/dispatch-pipeline.css");
  assert.equal(typeof mountDispatchPipeline, "function");
  assert.match(html, /id="stage-mode-bar"[\s\S]*id="dispatch-pipeline"[\s\S]*id="worker-board-viewport"/);
  assert.match(html, /<dialog [^>]*id="dp-designer"[^>]*aria-labelledby="dp-title"/);
  assert.match(html, /design-tokens.css[\s\S]*dispatch-pipeline.css/);
  assert.match(main, /import\("\/web\/console\/dispatch-pipeline.js"\).*mountDispatchPipeline.*scopedApi/);
  assert.match(main, /dispatch_pipeline.updated.*sameProj.*scheduleTaskRefresh/);
  assert.match(main, /renderApprovalPolicy\(\).*pipeline.render/);
  assert.match(main, /terminal\?\.sync\(\);pipeline.sync\(\)/);
  for (const key of ["--ps-hairline","--ps-popover-bg","--ps-radius-ctrl-platform","--ps-scrim"]) {
    assert.ok(css.includes("var(" + key + ")"));
  }
  assert.doesNotMatch(read("console/dispatch-pipeline.js"), /innerHTML|insertAdjacentHTML|setInterval/);
});

test("T102 当前工程 GUI 窗口计数与 T101 实际调度器口径一致", () => {
  const tasks = ["running","waiting_user","disconnected","ready","pending_review","done"].map((status,i) =>
    ({ id:String(i), status, assignee:"m" }));
  tasks[1].assignee = "other";
  tasks[1].activeRunId = "now";
  tasks[1].runs = [{ id:"now", clientId:"m" }];
  tasks[2].assignee = "other";
  tasks[2].runs = [{ id:"old", clientId:"m" }];
  for (const [multi,max] of [[true,3],[true,0],[true,11],[true,7],[false,7]]) {
    const member = { id:"m", kind:"gui", supportsMultiWindowConcurrent:multi, maxConcurrentGuiSessions:max };
    const scheduler = createGuiSessionScheduler({ listTasks:()=>tasks, getMember:()=>member });
    const slots = guiSlots(member,tasks);
    const actual = scheduler.getMemberSlots("m");
    assert.equal(slots.active.length,2);
    assert.equal(slots.active.length,actual.active);
    assert.equal(slots.limit,actual.limit);
    scheduler.dispose();
  }
});

test("T102 拖动与箭头调序遵守在途队头锁，拒绝越界索引", () => {
  const ids = ["a","b","c"];
  for (const pair of [[0,1],[2,0],[1,3],[-1,1],[1.5,1]]) moveStep(ids,...pair,true);
  assert.deepEqual(ids,["a","b","c"]);
  moveStep(ids,1,2,true);
  assert.deepEqual(ids,["a","c","b"]);
  moveStep(ids,2,0,false);
  assert.deepEqual(ids,["b","a","c"]);
});

// 测试工程切换、活动任务消耗队列以及策略联动，不依赖浏览器或任何真实派工。
function fixture(t) {
  class Element {
    constructor() {
      this.dataset = {};
      this.children = [];
      this.elements = new Map();
    }
    querySelector(key) {
      if (!this.elements.has(key)) this.elements.set(key,new Element());
      return this.elements.get(key);
    }
    get childElementCount() { return this.children.length; }
    get text() { return [this.textContent, ...this.children.map(c => c.text || c)].join(" "); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    addEventListener(key,fn) { this[key] = fn; }
    close() { this.open = false; }
  }
  const root = new Element(), prev = globalThis.document;
  globalThis.document = { getElementById:id => root.querySelector(id), createElement:()=>new Element() };
  t.after(() => { if (prev) globalThis.document = prev; else delete globalThis.document; });
  const state = { currentProjectId:"a b", members:[{ kind:"gui", id:"m", name:"GUI" }],
    tasks:[{ id:"a", title:"第一棒", status:"running", assignee:"m" },{ id:"b", title:"第二棒", status:"blocked" }] };
  const pending = [];
  const pipeline = mountDispatchPipeline({ state, taskLabel:t=>t.status, api(method,url) {
    const req = Promise.withResolvers();
    pending.push({ method,url,...req });
    return req.promise;
  } });
  const panel = root.querySelector("dispatch-pipeline");
  return { state,pending,pipeline,panel,dialog:root.querySelector("dp-designer") };
}

test("T102 迟到的请求不覆盖新工程，切换时关闭旧弹窗并清空监控", async t => {
  const { state,pending,pipeline,panel,dialog } = fixture(t);
  const old = pipeline.sync();
  assert.equal(pending[0].url,"/api/projects/a%20b/dispatch-pipeline/lanes");
  dialog.open = true;
  state.currentProjectId = "new";
  const current = pipeline.sync();
  assert.equal(dialog.open,false);
  pending[1].resolve({ lanes:[], approvalPolicy:"direct_trust" });
  await current;
  pending[0].resolve({ lanes:[{ name:"过期", taskIds:[] }], approvalPolicy:"require_approval" });
  await old;
  assert.equal(panel.querySelector(".dp-mode").textContent,"信任全托管");
  assert.equal(panel.querySelector(".dp-list").childElementCount,0);
  state.currentProjectId = "";
  await pipeline.sync();
  assert.equal(panel.hidden,true);
});

test("T102 显示每棒进度、熔断原因及手动合入接力，合并出队后仍可查看完成项", async t => {
  const { state,pending,pipeline,panel } = fixture(t);
  const lane = { id:"l", name:"第一条", taskIds:["a","b"], activeTaskId:"a", memberId:"m", status:"paused", reason:"SCOPE_BLOCKED" };
  const update = async l => {
    const work = pipeline.sync();
    pending.at(-1).resolve({ lanes:[l], approvalPolicy:"require_approval" });
    await work;
  };
  await update(lane);
  const list = panel.querySelector(".dp-list");
  assert.match(panel.querySelector(".dp-slots").text,/1\/1 窗口并行/);
  assert.equal(panel.querySelector(".dp-mode").textContent,"手动合入接力");
  assert.match(list.text,/第一棒.*running.*第二棒.*等依赖.*改动越界/);
  state.tasks[0].status = "done";
  state.tasks[1].status = "running";
  await update({ ...lane,taskIds:["b"],activeTaskId:"b",status:"running",reason:"" });
  assert.match(list.text,/第一棒.*done.*第二棒.*running/);
  assert.doesNotMatch(list.text,/改动越界/);
});

test("T102 重载后仅恢复同工程、同泳道且由服务端确认完成的历史任务", async t => {
  const { state,pending,pipeline,panel } = fixture(t);
  const prior = globalThis.sessionStorage;
  const entries = new Map([["ps-steps:a b", JSON.stringify([["l",["a","b","gone"]]])]]);
  globalThis.sessionStorage = { getItem:k=>entries.get(k),setItem:(k,v)=>entries.set(k,v) };
  t.after(() => { if (prior) globalThis.sessionStorage = prior; else delete globalThis.sessionStorage; });
  state.tasks[0].status = "done";
  const work = pipeline.sync();
  pending[0].resolve({ lanes:[{id:"l",name:"L",taskIds:["b"],status:"waiting"}], approvalPolicy:"require_approval" });
  await work;
  const list = panel.querySelector(".dp-list");
  assert.match(list.text,/第一棒.*done.*第二棒/);
  assert.doesNotMatch(list.text,/gone/);
  assert.deepEqual(JSON.parse(entries.get("ps-steps:a b")),[["l",["a","b"]]]);
});

// 与仓库的 live 测试相同，可通过 NODE_PATH、CHROME_PATH 启用独立浏览器复验。
if (process.env.PROJECTSHOW_PIPELINE_LIVE === "1") {
  test("T102 浏览器实测 · 主入口、分叉、拖动、保存、权限联动和切换工程", async t => {
    const { chromium } = createRequire(import.meta.url)("playwright-core");
    const { createSecretaryApp } = await import("./secretary-app-fixture.mjs");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"ps-pipeline-browser-"));
    const app = createSecretaryApp({ dataDir:path.join(dir,"data"), port:0, dryRunLaunch:true });
    let browser;
    t.after(async () => {
      await browser?.close();
      await app.stop();
      fs.rmSync(dir,{recursive:true,force:true});
    });
    const o = app.orchestrator;
    for (const id of ["demo","empty"]) {
      const rootPath = path.join(dir,id);
      fs.mkdirSync(rootPath);
      o.registerProject({ id,name:id,rootPath });
    }
    o.updateUiLayout({ workspaceProfileOnboarded:true,onboardingTour:{ dismissed:true } });
    const m = o.upsertMember({ name:"GuiTest",kind:"gui",launchTarget:"Demo",brand:"other",
      supportsMultiWindowConcurrent:true,maxConcurrentGuiSessions:3 });
    for (const [id,title,dependsOn] of [
      ["a","接口规范",[]],["b","编排服务",["a"]],["c","控制台",["a"]],["d","验收报告",[]],
    ]) o.createTask("demo",{ id,title,status:"ready",dependsOn });
    const { port } = await app.start();
    browser = await chromium.launch({ executablePath:process.env.CHROME_PATH });
    const page = await browser.newPage({ viewport:{width:1360,height:820} });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror",e=>errors.push(e.message));
    await page.addInitScript(()=>sessionStorage.setItem("ps-active-project-v1","demo"));
    await page.goto("http://127.0.0.1:" + port + "/console");
    const el = selector => page.locator(selector);
    await el(".dp-open").waitFor();
    if (await el("#ps-onboard-skip-all").isVisible()) await el("#ps-onboard-skip-all").click();
    await el(".dp-open").click();
    await el(".dp-member").selectOption(m.id);
    const pick = name => el(".dp-next .dp-line").filter({hasText:name});
    await pick("控制台").getByText("分叉为新泳道").click();
    await pick("编排服务").getByText("续接").click();
    assert.equal(await el(".dp-lane").count(),2);
    await el(".dp-picker").first().selectOption("d");
    const steps = el(".dp-lane").first().locator("li");
    await steps.nth(2).dragTo(steps.nth(1));
    assert.match(await steps.nth(1).innerText(),/验收报告/);
    if (process.env.PROJECTSHOW_CAPTURE) await page.screenshot({path:path.join(os.tmpdir(),"designer.png")});
    await el(".dp-save").click();
    await el(".dp-track").nth(1).waitFor();
    const lanes = o.dispatchPipeline.list("demo");
    assert.deepEqual(lanes.map(l=>l.taskIds),[["a","d","b"],["c"]]);
    assert.ok(lanes.every(l=>l.memberId === m.id && l.status === "idle"));
    o.setApprovalPolicy("direct_trust");
    await el("#dispatch-pipeline .dp-mode").filter({hasText:"信任全托管"}).waitFor();
    o.dispatchPipeline.pause("demo",lanes[0].id);
    await el(".dp-track").first().getByText("恢复").waitFor();
    await el(".dp-track").first().getByText("编辑").click();
    await el(".dp-lane li").nth(1).getByLabel("移除任务").click();
    await el(".dp-start").click();
    await el("#dp-designer").waitFor({state:"hidden"});
    assert.deepEqual(o.dispatchPipeline.list("demo")[0].taskIds,["a","b"]);
    if (process.env.PROJECTSHOW_CAPTURE) await page.screenshot({path:path.join(os.tmpdir(),"monitor.png")});
    // 仅拦截启动请求，确保浏览器实测不会向任何真实客户端派工。
    const starts = [];
    await page.route("**/dispatch-pipeline/lanes/*/start",route => {
      starts.push(route.request().url());
      return route.fulfill({ json:{ ok:true } });
    });
    await el(".dp-open").click();
    await el(".dp-picker").selectOption("d");
    await el(".dp-start").click();
    await el(".dp-error").filter({hasText:"派工对象"}).waitFor();
    await el(".dp-member").selectOption(m.id);
    await el(".dp-start").click();
    await el("#dp-designer").waitFor({state:"hidden"});
    const last = o.dispatchPipeline.list("demo").at(-1);
    assert.deepEqual(last.taskIds,["d"]);
    assert.equal(starts.length,1);
    assert.ok(starts[0].endsWith("/" + last.id + "/start"));
    await el("#project-select").selectOption("empty");
    await el(".dp-track").first().waitFor({state:"detached"});
    assert.deepEqual(errors,[]);
  });
}
