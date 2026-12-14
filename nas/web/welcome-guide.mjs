import { cursor, first, modules, example } from './welcome-model.mjs';

const el=(tag,props={},...kids)=>{
 const n=document.createElement(tag);
 for(const [k,v] of Object.entries(props))n.setAttribute(k,String(v));
 n.append(...kids.filter(x=>x!=null));return n;
};
const find=selector=>document.querySelector(selector);
const alive=node=>node?.isConnected&&!node.disabled&&node.getClientRects().length>0&&getComputedStyle(node).visibility!=='hidden';
const ready=(module=first,step=0)=>({phase:'ready',module,step});
const nextTask=ms=>new Promise(ok=>setTimeout(ok,ms));
const actionable='button:not(:disabled),select:not(:disabled),a[href],[tabindex="0"]';

export function installWelcome({ request, scope, available, ensure, onFinish, report }) {
 let active=null,exampleIds=null,exampleMissing=false,progress=null,frames=[],revision=0,busy=false,waiting=false,
   enterFailed=false,allowed=null,returnFocus=null,savedDescription=null,changed=new Set(),frame=0,observing=false,writeChain=Promise.resolve();
 const modal=()=>find('#dialog[open]');
 const layer=el('div',{id:'wb-welcome-layer',popover:'manual',hidden:''});
 const ring=el('div',{class:'wb-welcome-ring','aria-hidden':'true',hidden:''});
 const arrow=el('div',{class:'wb-welcome-arrow','aria-hidden':'true',hidden:''},'↓');
 const dim=el('div',{class:'wb-welcome-dimmer','aria-hidden':'true'});
 const title=el('h2',{id:'wb-welcome-title',tabindex:'-1'});
 const text=el('p',{id:'wb-welcome-description'});
 const kicker=el('div',{class:'wb-welcome-kicker'});
 const live=el('p',{class:'wb-welcome-live',role:'status','aria-live':'polite'});
 const exercise=el('div',{class:'wb-welcome-exercise'});
 const chapter=el('select',{'aria-label':'新手教程章节'});
 for(const m of modules)chapter.append(el('option',{value:m.id},m.title));
 const chapterRow=el('label',{class:'wb-welcome-chapter'},'任选模块',chapter);
 const actions=el('div',{class:'wb-welcome-actions'});
 const card=el('section',{class:'wb-welcome-card',role:'dialog','aria-modal':'true','aria-labelledby':'wb-welcome-title','aria-describedby':'wb-welcome-description'},
  kicker,title,text,live,exercise,chapterRow,actions);
 layer.append(dim,ring,arrow,card);document.body.append(layer);
 const button=(label,fn,primary=false)=>{
  const b=el('button',{type:'button',...(primary?{'data-primary':''}:{})},label);
  b.onclick=()=>Promise.resolve(fn()).catch(err=>{if(active)live.textContent=err?.message||'这个步骤暂时无法完成。';});
  return b;
 };
 const clickStep=(heading,body,target,enter)=>({heading,body,target,enter,click:true});
 const look=(heading,body,target,enter)=>({heading,body,target,enter,click:false});
 const sim=(heading,body,sequence,enter)=>({heading,body,sequence,enter});
 const context=()=>({ids:exampleIds});
 const before=(name)=>()=>ensure(name,context());
 const lessons={
  desk:[
   look('用三分钟熟悉 WouldBag','系统默认启动这段教程，不会替你修改资料。课程只启用提示与高亮项。可按 Esc 或「稍后继续」暂停，也可跳过全部。'),
   clickStep('认识工作台','点上方高亮的 WouldBag 标志回到工作台；左侧导航继续通往项目与资料库。','#home'),
   clickStep('打开内置示例','点高亮按钮。第一次会建立一个独立、私密的合成项目，内置 Markdown、笔记两个版本和一项任务。再次打开不会重复增加资料。','#welcome-example',before('home')),
   clickStep('认识新建入口','点「新建」查看内容类型；暂时不会保存。','#new'),
   clickStep('选择「研究项目」','点高亮的「研究项目」，打开真正的项目编辑器。','[data-welcome-project]'),
   look('项目如何保存','此处填写标题，把项目目标填在正文里。也可保留草稿。为了不新建额外项目，教程只展示按钮，锁住输入和「保存并提交」。以后可从工作台用同样路径创建。','#reader .editor-footer'),
  ],
  files:[
   clickStep('找到导入资料','点顶部「导入资料」。日常可导入 Markdown 或带文字层的 PDF；教程不读取你的文件。','#import',before('clean')),
   clickStep('不用自备文件','点高亮的「试读内置资料」。会显示同一个合成 Markdown，不打开电脑文件选择器。','#welcome-import-example'),
   look('只看这个示例项目','资料库的项目筛选已选「合成示例」。平时从这里换项目；可以再按「资料」或「笔记」缩小列表。','#project-filter',before('sample-resource')),
   look('在选定范围内搜索','上方搜索框已用固定关键词查找示例。日常可换成资料名或主题标签，这一步不会搜索其他项目。','#query',before('sample-search')),
  ],
  notes:[
   clickStep('从「新建」开始','点顶部「新建」。这一步只打开选择菜单。','#new',before('clean')),
   clickStep('选择笔记','点「笔记」打开真实编辑器。平时填写标题和正文并关联项目；教程不会帮你提交。','[data-welcome-note]'),
   look('认识保存和本机草稿','下方「保存并提交」会生成记录；「保留草稿并返回」只保留本机草稿。现在都锁住，避免提交空白或真实输入。编辑已有笔记同样用这些控件。','#reader .editor-footer'),
   clickStep('看同一篇笔记的两个版本','这里是示例笔记。平时用「编辑内容」修订，再用「查看版本」比较记录。点高亮项，只读取已经预置的两个版本。','[data-welcome-versions]',before('sample-history')),
   look('查看预置的版本列表','这是正常的历史版本列表。版本 1 是初稿，版本 2 是复核。你可以在教程结束后打开两版比较；只查看不会覆盖当前笔记。','#dialog-title'),
  ],
  tasks:[
   clickStep('查看真实的示例任务','当前只对合成项目执行「查看项目任务」。点击「预览 / 读取」，不会新建、改权限或写入。','#welcome-workbench-submit',before('sample-tasks')),
   sim('掌握任务的可逆操作','此处模拟工作区的新增、归档与恢复。只练操作顺序，不写入项目。日常请到项目工作包或在权限允许时使用本机助手。',[
    ['新增任务（演示）','已添加一项临时任务，状态为待开始。'],
    ['归档任务（演示）','任务从在用列表隐藏，历史仍保留。'],
    ['恢复任务（演示）','同一个任务回到在用列表，不会创建副本。'],
   ]),
  ],
  assistant:[
   clickStep('打开本机 AI 助手','点右下方助手图标。默认最小权限不影响手动编辑，也无需开启外部模型。','.assistant-ball',before('sample-assistant')),
   clickStep('进入管理工作区','只点「管理工作区」。这不是聊天发送，不会要求外部账号或调用计费模型。','.assistant-workspace-tools'),
   clickStep('读取是直接的，写入要预览并确认','已固定选择合成项目和本机无模型费助手。点「预览 / 读取」体验读取。真实写入权限由后端检查：先预览，再人工确认。最小权限不能写，建议用手动编辑，无需为了教程提高信任。','#welcome-workbench-submit'),
   {...sim('看结果，再演练写入确认','高亮处显示真实的本机只读结果。下方两步是独立模拟，不改变示例、助手可信度或预算。真实写入还要检查目标、范围、拟改内容，再自行确认。',[
    ['预览单项修改（演示）','待确认：只给合成笔记添加「待复核」标签，尚未写入。'],
    ['确认本次修改（演示）','已经在演示中确认。真实工作区没有收到写入。'],
   ]),target:'.workbench-results'},
  ],
  trust:[
   clickStep('了解信任入口','点高亮「助手信任模式」。不会保存设置，也不改变项目边界。','#workbench-trust',before('sidebar')),
   look('默认的最小权限足够开始','可在这里查看模型权限的三档说明，权限中心另有项目例外和撤回。教程锁住选项与保存按钮，不会扩权或启用费用。','.workbench-trust-options'),
  ],
  backup:[
   clickStep('在设置里找备份','点「设置与系统」。完整备份与仅导出的 JSON 不同。','#settings',before('sidebar')),
   clickStep('只查看备份与恢复状态','点「备份与恢复状态」只打开概览。恢复应先校验备份、使用独立目录；教程不产生备份或执行恢复。','#welcome-backup-status',before('storage')),
   look('备份概览和恢复不是同一个动作','这里只查看本机的备份状态。完整备份要含原件和历史；恢复应先验证完整性，在独立目录演练。教程不会创建备份、不选择你的文件，也不执行恢复。','#dialog-title'),
  ],
  manual:[
   clickStep('离线打开使用手册','点「使用手册 · MCP 接入」。会打开内置手册，不访问外部站点。','#guide',before('sidebar')),
   look('MCP 合成演练不连接真实库','本机正常使用无需 MCP，也不需要联网。手册里的演练只用固定的只读工具；客户端看到入口或 Connected 不能证明真实调用成功。到这里即可结束。'),
  ],
 };
 function keyOf(){return scope();}
 function writes(value) {
  const key=keyOf();
  progress=value;
  writeChain=writeChain.catch(()=>{}).then(()=>{
   if(key===keyOf()&&available())return request('/welcome/guide',{method:'POST',data:value});
  }).catch(()=>{if(active)live.textContent='教程位置暂时未保存；可继续使用。';});
  return writeChain;
 }
 function restoreInert() {
  for(const n of changed)n.inert=false;
  changed=new Set();
 }
 function clearTarget(){
  if(allowed&&savedDescription!==null){
   if(savedDescription)allowed.setAttribute('aria-describedby',savedDescription);
   else allowed.removeAttribute('aria-describedby');
  }
  allowed=null;savedDescription=null;
 }
 function updateInert(target){
  const keep=[layer,...(target?[target]:[])];
  const next=new Set();
  function visit(node) {
   if(keep.includes(node))return;
   if(keep.some(x=>node.contains(x))){
    for(const sub of node.children)visit(sub);
   }else if(node instanceof HTMLElement && !['SCRIPT','STYLE','LINK','TEMPLATE'].includes(node.tagName))next.add(node);
  }
  for(const n of document.body.children)visit(n);
  for(const n of changed)if(!next.has(n)){n.inert=false;changed.delete(n);}
  for(const n of next)if(!n.inert){n.inert=true;changed.add(n);}
 }
 const observer=new MutationObserver(()=>positionSoon());
 function placeLayer(){
  const parent=modal()||document.body;
  if(layer.parentElement!==parent||layer.hidden){
   if(layer.matches(':popover-open'))layer.hidePopover();
   parent.append(layer);layer.hidden=false;
   // Rejoin the top layer after a real modal opens, but keep the tutorial
   // inside that modal's accessible subtree.
   if(typeof layer.showPopover==='function')layer.showPopover();
  }
 }
 function toolTarget(item,module){
  return item.target!=='#welcome-workbench-submit' || exampleIds&&
    find('#workbench-project')?.value===exampleIds.projectId && find('#workbench-model')?.value==='offline' &&
    find('#workbench-op')?.value===(module==='tasks'?'tasks':'search');
 }
 function layout(){
  frame=0;if(!active)return;
  placeLayer();
  const item=frames[active.step],node=item.target?find(item.target):null;
  const visual=alive(node)?node:null;
  const safeTool=toolTarget(item,active.module);
  const candidate=visual&&item.click&&!busy&&!waiting&&!enterFailed&&safeTool?visual:null;
  const changing=allowed!==candidate;
  if(changing){clearTarget();allowed=candidate;if(allowed){savedDescription=allowed.getAttribute('aria-describedby')||'';allowed.setAttribute('aria-describedby',[savedDescription,'wb-welcome-description'].filter(Boolean).join(' '));}}
  updateInert(allowed);
  const vw=window.innerWidth,vh=Math.round(window.visualViewport?.height||window.innerHeight),pad=10;
  const w=Math.min(496,vw-24),height=Math.min(card.scrollHeight+8,vh-2*pad);
  let x=Math.max(pad,Math.round((vw-w)/2)),y=pad,max=Math.max(96,vh-2*pad);
  const r=visual?.getBoundingClientRect();
  const rect=r?{l:Math.max(4,r.left-5),t:Math.max(4,r.top-5),r:Math.min(vw-4,r.right+5),b:Math.min(vh-4,r.bottom+5)}:null;
  const v=rect&&rect.r-rect.l>3&&rect.b-rect.t>3;
  ring.hidden=arrow.hidden=!v;dim.hidden=Boolean(v);
  if(v){
   Object.assign(ring.style,{left:rect.l+'px',top:rect.t+'px',width:(rect.r-rect.l)+'px',height:(rect.b-rect.t)+'px'});
   const above=rect.t-pad-36,below=vh-rect.b-pad-36;
   const sideR=vw-rect.r-48,sideL=rect.l-48;
   if(vw>=780&&Math.max(sideR,sideL)>=w){x=sideR>=sideL?rect.r+42:rect.l-w-42;y=Math.max(pad,Math.min(rect.t,vh-height-pad));}
   else if(below>=above){y=rect.b+36;max=Math.max(94,vh-y-pad);x=Math.max(pad,Math.min((rect.l+rect.r-w)/2,vw-w-pad));}
   else {max=Math.max(94,above);y=Math.max(pad,rect.t-36-Math.min(height,max));x=Math.max(pad,Math.min((rect.l+rect.r-w)/2,vw-w-pad));}
   const toRight=x>=rect.r,toLeft=x+w<=rect.l;
   const ax=toRight?rect.r+5:toLeft?rect.l-38:Math.max(5,Math.min((rect.l+rect.r)/2-16,vw-38));
   const ay=toRight||toLeft?Math.max(4,Math.min((rect.t+rect.b)/2-16,vh-36)):y>rect.b?rect.b+2:Math.max(2,rect.t-33);
   const arrowGlyph=toRight?'←':toLeft?'→':y>rect.b?'↑':'↓';
   if(arrow.textContent!==arrowGlyph)arrow.textContent=arrowGlyph;
   arrow.style.left=ax+'px';arrow.style.top=ay+'px';
  }
  card.style.setProperty('--guide-x',x+'px');card.style.setProperty('--guide-y',y+'px');card.style.setProperty('--guide-max',max+'px');
  if((!visual||enterFailed||!safeTool)&&item.target&&!busy&&!waiting){
   find('#wb-welcome-next').hidden=false;find('#wb-welcome-retry').hidden=false;
   if(!find('#wb-welcome-missing'))live.replaceChildren(el('span',{id:'wb-welcome-missing'},'当前按钮不可用或未找到，可继续、重试或跳过该模块。'));
  }
 }
 function positionSoon(){if(active&&!frame)frame=requestAnimationFrame(layout);}
 const focusList=()=>[...(alive(allowed)?[allowed]:[]),...card.querySelectorAll(actionable)].filter(alive);
 function block(e){if(e.cancelable)e.preventDefault();e.stopImmediatePropagation();}
 function isCard(e){return e.composedPath().includes(card);}
 function isAllowed(e){return allowed&&toolTarget(frames[active.step],active.module)&&e.composedPath().includes(allowed);}
 function guard(e){
  if(!active)return;
  if(e.type==='keydown'){
   if(e.key==='Escape'){block(e);void stop('paused');return;}
   if(e.key==='Tab'){
    block(e);const tabs=focusList(),index=tabs.indexOf(document.activeElement);
    tabs[index<0?(e.shiftKey?tabs.length-1:0):(index+(e.shiftKey?-1:1)+tabs.length)%tabs.length]?.focus();return;
   }
   if(e.altKey||e.ctrlKey||e.metaKey||(!isCard(e)&&!(isAllowed(e)&&['Enter',' ','Spacebar'].includes(e.key))))block(e);
   return;
  }
  if(e.type==='focusin'){
   if(!isCard(e)&&!isAllowed(e)){block(e);title.focus({preventScroll:true});}
   return;
  }
  if(['dragstart','dragover','drop','contextmenu','auxclick','submit'].includes(e.type)){block(e);return;}
  if(!isCard(e)&&!isAllowed(e)){block(e);return;}
  if(e.type==='click'&&isAllowed(e)){
   const ack=revision;
   setTimeout(()=>{if(active&&revision===ack&&!busy)void stepNext();},140);
   // Existing target handlers get exactly this deliberate activation.
  }
 }
 const events=['keydown','focusin','click','dblclick','auxclick','contextmenu','pointerdown','pointerup','mousedown','mouseup',
  'touchstart','touchend','dragstart','dragover','drop','submit','beforeinput','input','change'];
 function monitor(on){
  if(on===observing)return;observing=on;
  for(const event of events)if(on)window.addEventListener(event,guard,{capture:true,passive:false});else window.removeEventListener(event,guard,true);
  if(on){
   observer.observe(document.body,{childList:true,subtree:true});
   window.addEventListener('scroll',positionSoon,true);window.addEventListener('resize',positionSoon);
   window.visualViewport?.addEventListener('resize',positionSoon);
  }else{
   observer.disconnect();window.removeEventListener('scroll',positionSoon,true);window.removeEventListener('resize',positionSoon);
   window.visualViewport?.removeEventListener('resize',positionSoon);
  }
 }
 function hide() {
  active=null;revision++;busy=false;waiting=false;monitor(false);clearTarget();restoreInert();
  if(frame){cancelAnimationFrame(frame);frame=0;}
  if(layer.matches(':popover-open'))layer.hidePopover();layer.hidden=true;document.body.append(layer);
  void ensure('unlock');
  if(alive(returnFocus)&&!returnFocus.closest('[inert]'))returnFocus.focus({preventScroll:true});
  returnFocus=null;
 }
 function stop(phase){
  if(!active)return;
  const pos={...active,phase};
  hide();
  const save=writes(pos);
  if(phase==='complete'&&onFinish)Promise.resolve(onFinish()).catch(e=>report(e?.message||'完成页未打开。可从设置重试。'));
  return save;
 }
 function exerciseCard(sequence){
  const out=el('output',{'aria-live':'polite'},'演示还没有执行。');
  const box=el('div',{class:'wb-welcome-sim'},out);
  let index=0;
  const draw=()=>{
   box.replaceChildren(out);
   if(index>=sequence.length){box.append(el('p',{},'完成演示。没有向真实工作区提交这些操作。'));return;}
   box.append(button(sequence[index][0],()=>{
    out.textContent=sequence[index++][1];draw();box.querySelector('button')?.focus();
   }));
  };
  draw();return box;
 }
 async function loadExample(){
  const key=keyOf();
  const result=await request('/welcome/example');
  if(key!==keyOf())return;
  exampleIds=result.example;exampleMissing=result.unavailable;
 }
 async function prepareExample(create=false){
  const key=keyOf();
  const result=await request('/welcome/example',create?{method:'POST',data:{}}:undefined);
  if(key!==keyOf())return null;
  exampleIds=result.example;exampleMissing=result.unavailable;
  if(!exampleIds&&exampleMissing)throw Error('已存在的示例不可用。请在资料库或回收站查找原示例；教程不会重复创建。');
  return exampleIds;
 }
 async function show(value,{save=true}={}){
  if(!available())return;
  const pos=cursor(value);if(!pos)return;
  if(!active)returnFocus=document.activeElement;
  active=pos;frames=lessons[pos.module];
  const stamp=++revision,item=frames[pos.step],moduleIndex=modules.findIndex(m=>m.id===pos.module);
  clearTarget();waiting=!!item.target;busy=true;enterFailed=false;
  const warn=()=>{if(active&&stamp===revision)positionSoon();};
  kicker.textContent='新手教程 · '+(moduleIndex+1)+' / '+modules.length+' · '+modules[moduleIndex].title+' · '+(pos.step+1)+' / '+frames.length;
  title.textContent=item.heading;text.textContent=item.body;live.textContent='';exercise.replaceChildren();
  if(item.sequence)exercise.append(exerciseCard(item.sequence));
  const next=button(pos.module==='manual'&&pos.step===frames.length-1?'完成教程':'下一步',stepNext,true);
  next.id='wb-welcome-next';next.hidden=item.click;
  const retry=button('再找一次',()=>show(pos,{save:false}));retry.id='wb-welcome-retry';retry.hidden=true;
  const addExample=button('准备合成示例',async()=>{
   await prepareExample(true);
   await show(pos,{save:false});
  });addExample.hidden=true;
  actions.replaceChildren(next,retry,addExample,button('跳过本模块',moduleNext),button('跳过全部',()=>stop('skipped')),button('稍后继续',()=>stop('paused')));
  chapter.value=pos.module;
  placeLayer();monitor(true);layout();title.focus({preventScroll:true});
  if(save)void writes(pos);
  let err;
  try{await item.enter?.();}catch(e){err=e;}
  if(!active||stamp!==revision)return;
  if(item.target&&!err){
   for(let i=0;i<25&&!alive(find(item.target));i++){
    await nextTask(65);if(!active||stamp!==revision)return;
   }
  }
  if(!active||stamp!==revision)return;
  const dst=item.target?find(item.target):null;
  const found=alive(dst)&&!err&&toolTarget(item,pos.module);
  enterFailed=Boolean(err);
  if(found)dst.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
  waiting=false;busy=false;
  if(item.target&&!found){
   next.hidden=false;retry.hidden=false;
   if(!exampleIds&&!exampleMissing)addExample.hidden=false;
   if(err)live.textContent=err.message||'当前操作不可用。';
  }
  if(item.click&&found)live.textContent='请点击高亮项，或用 Tab 聚焦后按回车。';
  if(err&&!item.target)live.textContent=err.message||'无法加载此提示。';
  warn();
 }
 async function moduleNext(){
  if(!active)return;
  const idx=modules.findIndex(m=>m.id===active.module);
  if(idx===modules.length-1)return stop('complete');
  return show(ready(modules[idx+1].id));
 }
 async function stepNext(){
  if(!active||busy)return;
  if(active.step+1===frames.length)return moduleNext();
  return show(ready(active.module,active.step+1));
 }
 chapter.onchange=()=>{if(active&&chapter.value!==active.module)void show(ready(chapter.value));};
 return {
  async auto(){
   if(active||!available())return;
   const key=keyOf();
   try{
    const state=await request('/welcome/guide');
    if(key!==keyOf()||!available())return;
    progress=cursor(state.progress);await loadExample();
    if(progress?.phase==='ready')await show(progress,{save:false});
   }catch{/* A preview must remain usable if guidance is unavailable. */}
  },
  async open({restart=false}={}){
   if(!available()||await ensure('clean',context())===false)return;
   const key=keyOf();
   const p=await request('/welcome/guide');
   if(key!==keyOf())return;
   await loadExample();
   if(key!==keyOf())return;
   // The settings dialog is closed before any request.
   try{await show(!restart&&p.progress?.phase==='paused'?{...p.progress,phase:'ready'}:ready());}
   catch(error){hide();report(error?.message||'教程暂时不可用。');}
  },
  async example(create=false){return prepareExample(create);},
  reset(){if(active)hide();exampleIds=null;exampleMissing=false;progress=null;},
  teaching(place){return !!active&&active.module===place;},
  active:()=>!!active,
 };
}
