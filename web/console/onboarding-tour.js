import {node,onClick} from "./dom.js";
import {buildExtAiPrompt} from "./ai-config-panel.js";
export const ONBOARDING_STEPS=Object.freeze([
["import_project","1 工程","导入首个本机工程","点左上角「＋」或下拉框登记目录。","点高亮区或下方按钮导入/切换。",[".project-picker","#btn-add-project","#project-picker-wrap"]],
["configure_channels","2 通道","配置 GUI / CLI / API 通道","扫描客户端、加成员，或复制引导词并握手。","保存或握手通过后自动点亮。",["#panel-launcher","#btn-open-settings"]],
["seed_tree_import","3 任务树","创建首个节点并导入任务树","建种子节点并生成协议提示词，外部产出 HTML 后预览/导入。","导入或刷新 HTML 后自动点亮。",["#panel-left-foot","#btn-quick-gen-tree","#pane-left-tasks"]],
["dispatch_agent","4 派工","将任务派发给 Agent 执行","长按/双击左侧节点拖入中栏绑定 Agent，在中栏点「分配并派工」。","严守人工确认，右栏审批验收。",["#task-tree-box","#worker-board-viewport","#panel-dock"]],
].map(([id,shortLabel,title,desc,hint,selectors])=>({id,shortLabel,title,desc,hint,selectors})));
const P="ps-onboard-",IDS=ONBOARDING_STEPS.map(s=>s.id),KINDS=["gui","cli","api"],enc=encodeURIComponent;
const RUN_ST=new Set(["running","waiting_user","pending_review","verify_failed","merge_conflict","done"]);
const EV_SET=new Set(["project.changed","member.changed","member.deleted","member.handshake","project.tree_refreshed","task.updated","task.assigned","task.dispatched"]);
const cl=(v,lo,hi)=>Math.max(lo,Math.min(hi,v)),isA=Array.isArray,fnOf=f=>typeof f==="function";
export const normalizeStepIndex=s=>typeof s==="number"&&Number.isInteger(s)?cl(s,0,IDS.length-1):Math.max(0,IDS.indexOf(String(s||"").trim()));
export function resolveNextStep(cur,steps=[],{skip=false}={}){
const i=normalizeStepIndex(cur);
if(i<IDS.length-1)return{nextStep:IDS[i+1],finished:false,skippedLast:false};
if(!skip)return{nextStep:cur,finished:true,skippedLast:false};
const p=steps.find(s=>s&&!s.done&&s.id!==cur);
return p&&IDS.includes(p.id)?{nextStep:p.id,finished:false,skippedLast:false}:{nextStep:cur,finished:false,skippedLast:true};
}
export const shouldAutoLaunchTour=(ob,{isProfileModalOpen=false,sessionDismissed=false}={})=>Boolean(ob&&typeof ob==="object"&&!isProfileModalOpen&&!sessionDismissed&&!ob.isLegacyUser&&ob.tour?.status!=="skipped"&&ob.tour?.status!=="completed"&&ob.shouldAutoOpen);
export function computeSpotlightRect(r,vp={width:1280,height:800},pad=6){
if(!r||!(r.width>0&&r.height>0))return null;
const vw=Math.max(1,+vp?.width||1280),vh=Math.max(1,+vp?.height||800),left=cl(Math.round(r.left-pad),2,Math.max(2,vw-12)),top=cl(Math.round(r.top-pad),2,Math.max(2,vh-12));
return{left,top,width:cl(Math.round(r.right+pad),left+8,vw-2)-left,height:cl(Math.round(r.bottom+pad),top+8,vh-2)-top};
}
export function computeCardPosition(spot,sz={width:376,height:270},vp={width:1280,height:800}){
const vw=Math.max(320,+vp?.width||1280),vh=Math.max(240,+vp?.height||800),w=Math.min(+sz?.width||376,vw-16),h=Math.min(+sz?.height||270,vh-64);
const cs=[[vw-w-16,vh-h-44],[16,vh-h-44],[vw-w-16,60],[Math.round((vw-w)/2),vh-h-44]];
const hit=([x,y])=>spot&&!(x+w+8<=spot.left||x-8>=spot.left+spot.width||y+h+8<=spot.top||y-8>=spot.top+spot.height);
const [x,y]=cs.find(c=>!hit(c))||cs[0];
return{left:cl(Math.round(x),8,Math.max(8,vw-w-8)),top:cl(Math.round(y),54,Math.max(54,vh-h-12))};
}
export function summarizeChannelLive(ob,members=[]){
const c=ob?.live?.configuredChannels;
if(c){const gui=+c.gui||0,cli=+c.cli||0,api=+c.api||0;return{gui,cli,api,total:gui+cli+api,handshaked:+ob.live.handshakedCount||0};}
const o={gui:0,cli:0,api:0,total:0,handshaked:0};
for(const m of members||[]){if(!m||m.enabled===false||m.hiddenCard)continue;const k=String(m.kind||"").toLowerCase();if(KINDS.includes(k)){o[k]++;o.total++;if(m.handshake?.ok)o.handshaked++;}}
return o;
}
export function summarizeSeedAndDispatchLive(ob,{tasks=[],treeHtml=null}={}){
const lv=ob?.live||{},ls=isA(tasks)?tasks:[],tc=Math.max(ls.length,+lv.taskCount||0);
return{taskCount:tc,hasSeedTask:Boolean(lv.hasSeedTask??tc>0),hasTreeHtml:Boolean(lv.hasTreeHtml??(treeHtml?.path&&treeHtml?.exists!==false)),assignedCount:lv.assignedTaskCount!=null?+lv.assignedTaskCount||0:ls.filter(t=>t?.assignee).length,dispatchedCount:lv.dispatchedTaskCount!=null?+lv.dispatchedTaskCount||0:ls.filter(t=>t?.runs?.length||t?.activeRunId||(t?.assignee&&RUN_ST.has(t.status))).length};
}
export function pickDispatchGuideTask(tasks=[],sid=""){
const ls=isA(tasks)?tasks.filter(Boolean):[];if(!ls.length)return null;
const open=t=>!["done","cancelled"].includes(t.status),ps=new Set(ls.map(t=>t.parentId).filter(Boolean)),sel=sid?ls.find(t=>t.id===sid):null;
return(sel&&open(sel)&&sel)||ls.find(t=>open(t)&&!ps.has(t.id))||ls.find(open)||sel||ls[0];
}
export function buildSeedTreePrompt({project:p=null,seedTask:s=null,memberName:m="",treeHtml:th=null}={}){
return`${m?`@${m} `:""}请为工程「${p?.name||"当前工程"}」${p?.rootPath?`（${p.rootPath}）`:""}生成任务树 HTML（${th?.relPath||"project-tree.html"}）。\n${s?`种子节点：「${s.title}」（${s.id||"draft"}，目标：${s.contract?.goal||"拆解任务"}）`:"请拆解阶段与可执行任务。"}\n【任务树 HTML 互联协议】请产出可读 HTML 并内嵌 <script type="application/json" id="projectshow-tree">{"tasks":[{"id":"phase_1","parentId":null,"title":"阶段示例","status":"draft","dependsOn":[],"contract":{"goal":"阶段目标"}},{"id":"task_1","parentId":"phase_1","title":"首个任务","status":"draft","dependsOn":[],"contract":{"goal":"验收标准与范围"}}]}</script>，便于 ProjectShow 预览/导入并同步。`;
}
export async function discoverLocalClients(api){
if(!fnOf(api))return{ok:false,clients:[],detectedCount:0,error:"无接口"};
const norm=(l,n,source,ok=true)=>{const clients=l.filter(c=>c&&c.installed!==false);return{ok,clients,detectedCount:Number(n??clients.length),source};};
try{const r=await api("GET","/api/clients/discover"),l=isA(r?.clients)?r.clients:(isA(r?.result?.clients)?r.result.clients:null);if(l)return norm(l,r.detectedCount,"clients_discover");}catch{}
try{const r=await api("POST","/api/ai-tools/call",{tool:"discover_local_clients",args:{includeMissing:false}});return norm(isA(r?.result?.clients)?r.result.clients:[],r?.result?.detectedCount,"ai_tools",r?.ok!==false);}
catch(e){return{ok:false,clients:[],detectedCount:0,error:e?.message||"扫描失败"};}
}
export function createOnboardingTour(o={}){
const api=o.api,doc=o.doc??globalThis.document,win=o.win??globalThis.window,clip=o.clipboard??globalThis.navigator?.clipboard;
if(!doc)return null;
let openState=false,dismissed=false,settingsBound=false,step=IDS[0],ob=null,retFocus=null,raf=0,timer=null,spotEl=null,cardEl=null,ui=null,discovered=null,lastSeed=null,fbText="",fbKind="";
const busy={scan:false,hs:false,seed:false,bind:false};
const q=id=>doc.getElementById?.(id)||null,doneOf=id=>Boolean(ob?.steps?.find(s=>s.id===id)?.done);
const C=k=>P+k,mk=(t,c,x)=>node(t,c,x,doc),st=m=>o.setStatus?.(m),setFb=(t,k="")=>{fbText=t;fbKind=k;if(openState)renderPanel();};
const chip=(t,ok)=>mk("span",C("chip")+(ok?" is-ok":""),t),row=(...ks)=>{const d=mk("div",C("btn-row"));d.append(...ks);return d;};
const bt=(t,fn,ds,pri,dis)=>{const b=mk("button","btn btn-xs"+(pri?" btn-primary":""),t);onClick(b,fn);if(ds)Object.assign(b.dataset,ds);if(dis)b.disabled=true;return b;};
const mkSel=(opts,val,ds,aria,onCh)=>{const s=mk("select",C("select"));Object.assign(s.dataset,ds);s.setAttribute("aria-label",aria);opts.forEach(([v,l])=>{const op=mk("option",null,l);op.value=v;if(v===val)op.selected=true;s.append(op);});s.value=val||opts[0]?.[0]||"";if(onCh)s.addEventListener("change",()=>onCh(s.value));return s;};
const pidOf=()=>o.getProjectId?.()||ob?.projectId||"",arr=k=>(isA(o[k]?.())?o[k]():[]);
const agents=()=>arr("getMembers").filter(m=>m&&m.enabled!==false&&!m.hiddenCard&&KINDS.includes(String(m.kind||"").toLowerCase()));
const seedPrompt=()=>{const ts=arr("getTasks");return buildSeedTreePrompt({project:arr("getProjects").find(x=>x.id===pidOf())||null,seedTask:lastSeed||ts.find(t=>t.id===o.getSelectedTaskId?.())||ts[0]||null,memberName:agents()[0]?.name||"",treeHtml:o.getTreeHtml?.()||null});};
const copyTxt=async(t,m)=>{try{await clip?.writeText?.(t);}catch{}setFb(m,"ok");st(m);return t;};
const apiOr=(cb,m,u,b,...a)=>(o[cb]?o[cb](...a):(fnOf(api)?api(m,u,b):null));
async function runBusy(k,wait,fn,ep){if(busy[k])return null;busy[k]=true;setFb(wait);try{return await fn();}catch(e){setFb(`${ep}：${e?.message||"未知"}`,"err");return null;}finally{busy[k]=false;if(openState)renderPanel();}}
function bindDom(){
if(ui)return Boolean(cardEl);
spotEl=q(C("spotlight"));cardEl=q(C("card"));if(!cardEl)return false;
const stepBtns=[...(cardEl.querySelectorAll?.("[data-onboard-step]")||[])];
stepBtns.forEach(b=>onClick(b,()=>goToStep(b.dataset.onboardStep)));
[["close",dismiss],["prev",prev],["skip-step",skipStep],["next",next],["skip-all",skipAll],["action",()=>o.onStepAction?.(step,{step:ONBOARDING_STEPS[normalizeStepIndex(step)],refreshStatus})]].forEach(([k,fn])=>onClick(q(C(k)),fn));
ui=Object.fromEntries(["kicker","prog","bar-fill","title","state","desc","hint","miss","action","prev","next"].map(k=>[k,q(C(k))]));
ui.stepBtns=stepBtns;
let p=q(C("panel"));if(!p&&doc.createElement){p=mk("div",C("panel"));p.id="ps-onboard-panel";(cardEl.querySelector?.("."+C("body"))||cardEl).append?.(p);}
ui.panel=p;return true;
}
function stepSelectors(def){
if(def.id==="seed_tree_import"){const lv=summarizeSeedAndDispatchLive(ob,{tasks:arr("getTasks"),treeHtml:o.getTreeHtml?.()||null});return lv.hasSeedTask&&!lv.hasTreeHtml?["#btn-import-tree-html","#btn-preview-tree-html",...def.selectors]:def.selectors;}
if(def.id==="dispatch_agent"){const cand=pickDispatchGuideTask(arr("getTasks"),o.getSelectedTaskId?.()||"");if(cand&&o.getDetailTaskId?.()===cand.id)return["#worker-board .detail-card","#worker-board-viewport",...def.selectors];if(cand)return[`.task-row[data-task-id="${String(cand.id).replace(/"/g,'\\"')}"]`,".task-row",...def.selectors];}
return def.selectors;
}
function posOverlays(){
if(!openState||!cardEl)return;
const def=ONBOARDING_STEPS[normalizeStepIndex(step)],vp={width:win?.innerWidth||1280,height:win?.innerHeight||800};
const rect=stepSelectors(def).map(s=>doc.querySelector?.(s)?.getBoundingClientRect?.()).find(r=>r&&r.width>0&&r.height>0)||null,spot=computeSpotlightRect(rect,vp,6);
if(spotEl){spotEl.hidden=!spot;if(spot)Object.assign(spotEl.style,{left:`${spot.left}px`,top:`${spot.top}px`,width:`${spot.width}px`,height:`${spot.height}px`});}
if(ui.miss){ui.miss.hidden=Boolean(spot);if(!spot)ui.miss.textContent="目标已折叠，展开后操作或继续引导。";}
const cr=cardEl.getBoundingClientRect?.(),pos=computeCardPosition(spot,{width:cr?.width||376,height:cr?.height||300},vp);
Object.assign(cardEl.style,{left:`${pos.left}px`,top:`${pos.top}px`});
}
const schedPos=()=>{if(!openState)return;if(!fnOf(win?.requestAnimationFrame))return posOverlays();if(raf)win.cancelAnimationFrame?.(raf);raf=win.requestAnimationFrame(()=>{raf=0;posOverlays();});};
const bindVp=on=>{const m=on?"addEventListener":"removeEventListener";win?.[m]?.("resize",schedPos);win?.[m]?.("scroll",schedPos,true);};
const pickProject=(p="")=>(o.onPickProject?o.onPickProject(p):q("btn-add-project")?.click?.());
const selectProject=async id=>{if(!id)return;if(o.onSelectProject)await o.onSelectProject(id);await notifyEvent("project.changed");};
const openMemberPreset=(k,p=null)=>{if(!KINDS.includes(k))return;o.onOpenMemberPreset?.(k,p);setFb(`已打开 ${k.toUpperCase()} 弹窗，保存后自动点亮。`);};
const scanLocalClients=()=>busy.scan?Promise.resolve(discovered):runBusy("scan","扫描客户端…",async()=>{const r=await discoverLocalClients(api);discovered=r;setFb(!r.ok?`扫描失败：${r.error||"未知"}`:(r.clients.length?`发现 ${r.clients.length} 个客户端，可一键填入。`:"未检出客户端，可添 API 或复制配置词。"),!r.ok?"err":(r.clients.length?"ok":""));return r;},"扫描失败");
const copyExternalAiPrompt=()=>copyTxt(buildExtAiPrompt({origin:win?.location?.origin||"http://127.0.0.1:7899",enabled:true}),"已复制外部 AI 配置引导词。");
const runHandshakeCheck=()=>runBusy("hs","执行握手校验…",async()=>{const r=await apiOr("onRunHandshake","POST","/api/diagnostics/handshake",{}),ls=isA(r?.results)?r.results:[];await refreshStatus();const ch=summarizeChannelLive(ob,arr("getMembers")),tot=ls.length||ch.total,ok=ls.length?ls.filter(x=>x?.ok||x?.handshake?.ok).length:ch.handshaked;setFb(tot?`握手完成：${ok}/${tot} 通道连通。`:"尚未配置通道，请先添加成员。",ok>0?"ok":"err");return r;},"握手失败");
const createSeedTask=()=>{
const pid=pidOf();if(!pid)return setFb("请先在第 1 步导入工程。","err"),Promise.resolve(null);
const pl={title:"首个规划种子任务：梳理目标并生成任务树",kind:"plan",status:"draft",contract:{goal:"基于当前工程产出可导入的任务树 HTML 规划。"}};
return runBusy("seed","创建种子节点…",async()=>{const r=await apiOr("onCreateSeedTask","POST",`/api/projects/${enc(pid)}/tasks`,pl,pl);lastSeed=r?.task||r||null;await refreshStatus();setFb("已创建种子节点！可填入对话窗或复制提示词。","ok");st("已创建首个规划种子节点。");if(openState)posOverlays();return r;},"创建失败");
};
function fillSeedTreePrompt(){const t=seedPrompt();if(o.onFillChatPrompt)o.onFillChatPrompt(t);else{const el=q("cmd-input");if(el){el.value=t;el.focus?.();}}setFb("已填入多 AI 对话窗（未自动发送）。","ok");st("已填入任务树 HTML 协议提示词。");return t;}
const copySeedTreePrompt=()=>copyTxt(seedPrompt(),"已复制任务树 HTML 协议提示词。");
const previewTreeHtml=()=>{o.onPreviewTreeHtml?o.onPreviewTreeHtml():q("btn-preview-tree-html")?.click?.();setFb("已打开 HTML 任务树预览。");};
const importTreeHtml=()=>{o.onImportTreeHtml?o.onImportTreeHtml():q("btn-import-tree-html")?.click?.();setFb("请选择 HTML 任务树导入。");};
async function refreshTreeHtml(){
const pid=pidOf();if(!pid)return setFb("请先选择工程。","err"),null;
try{const r=await apiOr("onRefreshTreeHtml","POST",`/api/projects/${enc(pid)}/tree/refresh`,{mode:"replace",force:true,allowUnbound:true});await notifyEvent("project.tree_refreshed");if(!doneOf("seed_tree_import"))setFb(r?.unbound?"尚未绑定任务树 HTML，请先导入。":"已检测任务树刷新状态。",r?.unbound?"":"ok");return r;}
catch(e){setFb(`刷新失败：${e?.message||"未知"}`,"err");return null;}
}
const bindGuideAgent=(tid,mid)=>(!tid||!mid)?Promise.resolve(null):runBusy("bind","绑定 Agent 角色…",async()=>{const r=await apiOr("onBindTaskAgent","POST",`/api/tasks/${enc(tid)}/assign`,{memberId:mid},tid,mid);await notifyEvent("task.assigned");setFb("已绑定 Agent！请展开至中栏点「分配并派工」。","ok");return r;},"绑定失败");
function openGuideTaskDetails(tid){const id=tid||pickDispatchGuideTask(arr("getTasks"),o.getSelectedTaskId?.()||"")?.id;if(!id)return setFb("尚无任务节点，请先完成第 3 步。","err"),false;o.onOpenTaskDetails?.(id);setFb("已展开至中栏详情卡，请手动点「分配并派工」。","ok");if(openState)posOverlays();return true;}
function renderPanel(){
const p=ui?.panel;if(!p||!doc.createElement)return;
p.textContent="";const cur=IDS[normalizeStepIndex(step)];p.hidden=false;
const addFb=()=>{if(fbText){const f=mk("div",C("feedback")+(fbKind?` is-${fbKind}`:""),fbText);f.dataset.onboardFeedback="1";p.append(f);}};
if(cur==="import_project"){
const list=arr("getProjects"),cid=pidOf(),curP=list.find(x=>x.id===cid),cnt=Math.max(list.length,+ob?.live?.projectCount||0),live=mk("div",C("live-row"));
live.append(chip(cnt>0?`已登记 ${cnt} 个工程${curP?` · ${curP.name}`:""}`:"尚未登记工程",cnt>0));
p.append(live,row(bt(cnt>0?"＋ 再导入工程":"＋ 选择本地目录导入",()=>pickProject(),{onboardPickProject:"1"},true)));
if(list.length)p.append(mkSel(list.map(x=>[x.id,`${x.name}${x.rootPath?` (${x.rootPath})`:""}`]),cid,{onboardProjectSelect:"1"},"切换已有工程",selectProject));
return addFb();
}
if(cur==="configure_channels"){
const ms=arr("getMembers"),ch=summarizeChannelLive(ob,ms),chips=mk("div",C("chips"));
[["GUI",ch.gui],["CLI",ch.cli],["API",ch.api],["已握手",ch.handshaked]].forEach(([l,n])=>chips.append(chip(`${l} ${n}`,n>0)));
p.append(chips,row(...KINDS.map(k=>bt(`＋ ${k.toUpperCase()}`,()=>openMemberPreset(k),{onboardAddKind:k}))),row(bt(busy.scan?"扫描中…":"扫描本机客户端",scanLocalClients,{onboardDiscover:"1"},true,busy.scan),bt("复制外部 AI 配置词",copyExternalAiPrompt,{onboardCopyPrompt:"1"}),bt(busy.hs?"握手中…":"真实握手校验",runHandshakeCheck,{onboardHandshake:"1"},false,busy.hs)));
if(discovered?.clients?.length){
const box=mk("div",C("discover-list"));box.dataset.onboardDiscoverList="1";
discovered.clients.slice(0,6).forEach(c=>{const it=mk("div",C("discover-item")),k=String(c.kind||"gui").toLowerCase(),has=ms.some(m=>!m.hiddenCard&&(m.name===c.name||(c.launchTarget&&m.launchTarget===c.launchTarget)));it.append(mk("span",C("discover-meta"),`${c.name} · ${k.toUpperCase()}`),has?chip("已接入",true):bt("一键填入",()=>openMemberPreset(KINDS.includes(k)?k:"gui",c),{onboardFillClient:c.id||c.name}));box.append(it);});
p.append(box);
}
return addFb();
}
if(cur==="seed_tree_import"){
const th=o.getTreeHtml?.()||null,lv=summarizeSeedAndDispatchLive(ob,{tasks:arr("getTasks"),treeHtml:th}),chips=mk("div",C("chips"));
chips.append(chip(lv.hasSeedTask?`种子节点 ✓ (${lv.taskCount})`:"待建种子节点",lv.hasSeedTask),chip(lv.hasTreeHtml?`HTML 已绑定${th?.relPath?` · ${th.relPath}`:""}`:"待导入任务树 HTML",lv.hasTreeHtml));
p.append(chips,row(bt(busy.seed?"创建中…":"＋ 创建首个规划种子节点",createSeedTask,{onboardCreateSeed:"1"},!lv.hasSeedTask,busy.seed),bt("填入多 AI 对话窗",fillSeedTreePrompt,{onboardFillTreePrompt:"1"}),bt("复制外部模型提示词",copySeedTreePrompt,{onboardCopyTreePrompt:"1"})),row(bt("预览 HTML",previewTreeHtml,{onboardPreviewTree:"1"}),bt("导入 HTML 任务树",importTreeHtml,{onboardImportTree:"1"},lv.hasSeedTask&&!lv.hasTreeHtml),bt("检测刷新",refreshTreeHtml,{onboardRefreshTree:"1"})));
return addFb();
}
if(cur==="dispatch_agent"){
const ts=arr("getTasks"),lv=summarizeSeedAndDispatchLive(ob,{tasks:ts,treeHtml:o.getTreeHtml?.()||null}),cand=pickDispatchGuideTask(ts,o.getSelectedTaskId?.()||""),ags=agents(),chips=mk("div",C("chips"));
chips.append(chip(`已绑定 Agent ${lv.assignedCount}`,lv.assignedCount>0),chip(`已受控派工 ${lv.dispatchedCount}`,lv.dispatchedCount>0));
const tg=mk("div",C("subhint"),cand?`引导节点：${cand.title}${cand.assignee?`（@${ags.find(m=>m.id===cand.assignee||m.name===cand.assignee)?.name||cand.assignee}）`:"（待绑定 Agent）"}`:"暂无任务节点，请先回第 3 步。");
tg.dataset.onboardDispatchTarget="1";p.append(chips,tg);
if(cand&&ags.length){
const inline=mk("div",C("inline-row")),curA=ags.find(m=>m.id===cand.assignee||m.name===cand.assignee)?.id||ags[0].id;
const s=mkSel(ags.map(m=>[m.id,`${m.name} (${String(m.kind||"").toUpperCase()})`]),curA,{onboardAgentSelect:"1"},"选择 Agent 角色");
inline.append(s,bt(busy.bind?"绑定中…":"绑定 Agent 角色",()=>bindGuideAgent(cand.id,s.value),{onboardBindAgent:"1"},false,busy.bind));
p.append(inline);
}
p.append(row(bt("展开至中栏详情卡（去点「分配并派工」）",()=>openGuideTaskDetails(cand?.id),{onboardOpenDetails:"1"},true,!cand)),mk("div",C("subhint"),"严守人工确认门禁：长按/双击左侧节点拖入中栏，或展开后手动点「分配并派工」；成果统一在右栏审批验收。"));
return addFb();
}
p.hidden=true;
}
function render(){
if(!openState||!bindDom())return;
const i=normalizeStepIndex(step),def=ONBOARDING_STEPS[i],done=doneOf(def.id),dc=(ob?.steps||[]).filter(s=>s.done).length,pct=Math.max(Math.round(((i+1)/IDS.length)*100),ob?.progress?.percent||0);
for(const [k,v] of [["kicker",`新手引导 · 第 ${i+1}/${IDS.length} 步`],["prog",`实况已完成 ${dc}/${IDS.length}`],["title",def.title],["state",done?"✓ 已达成":"待完成"],["desc",def.desc],["hint",def.hint],["next",i===IDS.length-1?"完成引导":"下一步"]])if(ui[k])ui[k].textContent=v;
if(ui["bar-fill"])ui["bar-fill"].style.width=`${pct}%`;
ui.state?.classList.toggle("is-done",done);if(ui.prev)ui.prev.disabled=i===0;
if(ui.action)ui.action.hidden=!fnOf(o.onStepAction);
ui.stepBtns.forEach((b,idx)=>{const s=ONBOARDING_STEPS[idx],ok=doneOf(s.id);b.classList.toggle("is-active",idx===i);b.classList.toggle("is-done",ok);b.setAttribute("aria-selected",String(idx===i));b.textContent=ok?`✓ ${s.shortLabel}`:s.shortLabel;});
renderPanel();cardEl.hidden=false;posOverlays();
}
function syncSettingsUi(){
const el=q("settings-onboarding-status"),dc=(ob?.steps||[]).filter(s=>s.done).length,s=ob?.tour?.status||"pending";
if(el){const lb={completed:"已完成",skipped:"已跳过",in_progress:"进行中",pending:"未开始"}[s]||"未开始";el.textContent=`${lb} · 实况 ${dc}/${IDS.length}`;el.classList.toggle("is-done",s==="completed"||dc===IDS.length);}
[...(doc.querySelectorAll?.("[data-onboard-revisit]")||[])].forEach(b=>b.classList.toggle("is-done",doneOf(b.dataset.onboardRevisit)));
}
function bindSettings(closeSettings){
if(!settingsBound){
settingsBound=true;
onClick(q("btn-onboarding-reopen-all"),()=>{closeSettings?.();open({step:IDS[0],reset:false,persistStart:true});});
onClick(q("btn-onboarding-reset"),()=>resetProgress());
[...(doc.querySelectorAll?.("[data-onboard-revisit]")||[])].forEach(b=>onClick(b,()=>{closeSettings?.();open({step:b.dataset.onboardRevisit,reset:false,persistStart:true});}));
}
syncSettingsUi();
}
const persist=async patch=>{if(!fnOf(api))return null;try{const pid=o.getProjectId?.()||"",r=await api("POST","/api/ui/layout",pid?{projectId:pid,onboardingTour:patch}:{onboardingTour:patch});if(r?.onboarding){ob=r.onboarding;syncSettingsUi();}return r;}catch{return null;}};
async function refreshStatus(){if(!fnOf(api))return ob;try{const pid=o.getProjectId?.()||"",r=await api("GET",`/api/onboarding/status${pid?`?projectId=${enc(pid)}`:""}`);if(r?.onboarding){ob=r.onboarding;syncSettingsUi();if(openState)render();}}catch{}return ob;}
async function resetProgress(){dismissed=false;if(openState)hideDom(false);await persist({reset:true,status:"pending",currentStep:IDS[0]});syncSettingsUi();st("已重置新手引导进度，随时可重新开启。");return ob;}
const scheduleRefresh=()=>{if(openState){clearTimeout(timer);timer=setTimeout(()=>{timer=null;refreshStatus();},180);}};
async function notifyEvent(ev){
if(!openState)return ob;
const cid=IDS[normalizeStepIndex(step)],was=doneOf(cid);await refreshStatus();
if(!was&&doneOf(cid)){const t=ONBOARDING_STEPS[normalizeStepIndex(cid)].title;setFb(cid==="dispatch_agent"?`✓ 「${t}」已自动达成！可点「完成引导」结束。`:`✓ 「${t}」已自动达成，可点「下一步」继续。`,"ok");st(`新手引导：${t}已达成！`);}
else if(EV_SET.has(ev))render();
return ob;
}
function hideDom(r=true){openState=false;bindVp(false);if(raf){win?.cancelAnimationFrame?.(raf);raf=0;}clearTimeout(timer);timer=null;if(spotEl)spotEl.hidden=true;if(cardEl)cardEl.hidden=true;if(r)retFocus?.focus?.();retFocus=null;}
async function open({step:s,reset=false,persistStart=true}={}){
if(!bindDom())return false;
dismissed=false;fbText="";fbKind="";if(!openState)retFocus=doc.activeElement||null;
step=reset?IDS[0]:IDS[normalizeStepIndex(s||ob?.tour?.currentStep||ob?.recommendedStep||IDS[0])];
openState=true;o.onEnsureTarget?.(step);bindVp(true);render();schedPos();
if(reset)await persist({reset:true,status:"in_progress",currentStep:step});
else if(persistStart&&ob?.tour?.status!=="in_progress")await persist({status:"in_progress",currentStep:step});
if(openState)render();return true;
}
async function goToStep(s){step=IDS[normalizeStepIndex(s)];fbText="";fbKind="";o.onEnsureTarget?.(step);render();await persist({status:"in_progress",currentStep:step});if(openState)render();}
const prev=()=>{const i=normalizeStepIndex(step);return i>0?goToStep(IDS[i-1]):Promise.resolve();};
const next=()=>{const r=resolveNextStep(step,ob?.steps||[]);return r.finished?complete():goToStep(r.nextStep);};
const skipStep=()=>{const r=resolveNextStep(step,ob?.steps||[],{skip:true});return r.skippedLast?dismiss():(st("已跳过当前步骤。"),goToStep(r.nextStep));};
const finishWith=async(status,msg)=>{dismissed=true;hideDom(true);await persist({status,currentStep:step});st(msg);};
const skipAll=()=>finishWith("skipped","已跳过新手引导，可在设置中重开。"),complete=()=>finishWith("completed","新手引导已完成，可在设置中再次查看。");
function dismiss(){if(!openState)return;dismissed=true;hideDom(true);st("已暂收新手引导，可在设置中继续。");}
function syncFromServer(pl,{afterProfilePick=false}={}){
if(!pl||typeof pl!=="object")return false;
ob=pl;if(afterProfilePick)dismissed=false;syncSettingsUi();
if(openState)return render(),true;
if(!shouldAutoLaunchTour(pl,{isProfileModalOpen:Boolean(o.isProfileModalOpen?.()),sessionDismissed:dismissed}))return false;
open({step:pl.tour?.status==="in_progress"?pl.tour.currentStep:(pl.recommendedStep||pl.tour?.currentStep||IDS[0])});return true;
}
function syncTourState(t){if(!t||typeof t!=="object")return;if(ob)ob={...ob,tour:{...ob.tour,...t}};syncSettingsUi();if(t.status==="skipped"||t.status==="completed")return void(openState&&hideDom(false));if(t.currentStep&&IDS.includes(t.currentStep))step=t.currentStep;if(openState)render();}
return{open,resume:()=>open(),restart:()=>open({reset:true}),resetProgress,bindSettings,syncSettingsUi,dismiss,goToStep,prev,next,skipStep,skipAll,complete,refreshStatus,scheduleRefresh,notifyEvent,pickProject,selectProject,openMemberPreset,scanLocalClients,copyExternalAiPrompt,runHandshakeCheck,createSeedTask,fillSeedTreePrompt,copySeedTreePrompt,previewTreeHtml,importTreeHtml,refreshTreeHtml,bindGuideAgent,openGuideTaskDetails,syncFromServer,syncTourState,isOpen:()=>openState,getState:()=>({open:openState,currentStep:step,sessionDismissed:dismissed,onboarding:ob,discovered})};
}
