import {sameImportContext,importFailure,extractionProvenance} from './import-policy.mjs';
import {dataPreviewMessage} from './import-data-formats.mjs';
import {STANDALONE_RELEASE} from './build-info.mjs';
import {dailySourcePresets} from './daily-source-presets.mjs';
import {markManagedReview} from './managed-import-outcome.mjs';
import {managedSpacePreview} from './management.mjs';
import {applyAppearance,installAppearance} from './appearance-ui.mjs';
import {ClientStore} from './storage.mjs';
export {applyAppearance};
export function installWorkspace({h,field,selectField,button,dialog,notice,run,invoke,activate,flushEditor,loadList,isLocal,parse,onCopyDrop,getRemoteContext,openNAS}){
 let boot=null,currentSettings=null,timer=null,runningDaily=false,runningCleanup=false;const queue=[];
 const call=(operation,args={})=>invoke('local_workspace',{operation,args});
 const appearancePanel=installAppearance({h,button,dialog,notice,load:async()=>{await ensure();return (await call('settings.get')).settings;},save:async patch=>{const latest=(await call('settings.get')).settings;currentSettings=await call('settings.save',{settings:{...latest,...patch}});return currentSettings;}});
 async function ensure(){if(!boot)boot=await invoke('start_local_library');return boot;}
 async function openLocal(){await flushEditor();const b=await ensure();await loadSettings();localStorage.setItem('wouldbag-workspace-mode','local');await activate(b);if(STANDALONE_RELEASE)return;const found=await call('library.discover');const key='wouldbag-library-choice-v1:'+b.root;if(!found.current.allLive&&!localStorage.getItem(key))await libraries(found,key);}
 async function confirmOpen(plan){
  const closed=h('input',{type:'checkbox'}),backup=h('input',{type:'checkbox'});
  const confirm=button('确认打开此已有库',async()=>{
   if(!closed.checked||!backup.checked)throw Error('请先关闭旧版并完成含原件和历史的完整备份');
   await flushEditor();const result=await invoke('open_existing_library',{id:plan.id,backupConfirmed:backup.checked,closedConfirmed:closed.checked});boot=result;
   if(result.rolledBack){notice(result.error,true);return;}
   localStorage.setItem('wouldbag-workspace-mode','local');await activate(result);await loadSettings();document.querySelector('#dialog').close();notice('已打开已有资料库；未搬迁、合并或重新导入。原空库仍保留。');
  },'primary');confirm.disabled=true;const update=()=>confirm.disabled=!closed.checked||!backup.checked||plan.missingAssets>0;closed.onchange=update;backup.onchange=update;
  dialog('打开已有本地资料库',h('p',{},plan.root),h('p',{},'全库在库 '+plan.allLive+' 条；资料 '+(plan.kinds.resource||0)+'、笔记 '+(plan.kinds.note||0)+'、知识 '+(plan.kinds.knowledge||0)+'、项目 '+(plan.kinds.project||0)+'、成果 '+(plan.kinds.output||0)+'；回收站 '+plan.trashed+' 条。附件 '+plan.assetsPresent+'/'+plan.assets+'，历史 '+plan.revisions+' 版。'),h('p',{class:'muted'},'这是直接打开原目录，之后编辑将写入该库；不复制、不合并、不覆盖当前空库。切换前先关闭旧版和外部编辑器，并保存含原件与历史的完整备份。回退时退出新候选，再由旧版打开原路径；新产生的数据不要用旧备份覆盖。'),plan.missingAssets?h('p',{class:'error'},'附件不完整，禁止切换；请先核对原目录与备份。'):null,h('label',{class:'check'},closed,'已关闭旧版客户端及外部编辑器'),h('label',{class:'check'},backup,'已完成含原件与历史的完整备份'),confirm,button('取消，保持当前库',()=>document.querySelector('#dialog').close()));
 }
 async function libraries(found=null,firstKey=null){
  found||=await call('library.discover');const current=found.current;
  dialog('选择资料所在位置',h('p',{},'当前是 Windows 本地库，全库在库 '+current.allLive+' 条（当前项目筛选不代表全库）。'),h('p',{class:'muted'},current.root),h('p',{},'NAS 与 Windows 本地库是两个位置。新版解压目录中的空库不会自动同步旧目录或 NAS；请打开已有位置，无需重新导入。'),button('连接原 NAS（手动选择）',()=>openNAS()),button('打开已有本地资料库…',async()=>confirmOpen(await invoke('pick_existing_library')),'primary'),...found.items.map(item=>h('section',{class:'review-row'},h('p',{},item.root),h('p',{class:'muted'},'全库 '+item.allLive+' 条，项目 '+(item.kinds.project||0)+'，附件 '+item.assetsPresent+'/'+item.assets),button('查看并打开此已有库',async()=>confirmOpen(await call('library.open.discovered',{id:item.id}))))),button(current.allLive?'继续使用当前本地库':'继续此空库（新建资料）',()=>{if(firstKey)localStorage.setItem(firstKey,'1');document.querySelector('#dialog').close();}));
 }
 async function loadSettings(){await ensure();currentSettings=(await call('settings.get')).settings;applyAppearance(currentSettings.appearance);ClientStore.cacheEnabled=currentSettings.cache.enabled;schedule();return currentSettings;}
 async function runReleaseCleanup(){
  if(!isLocal()||runningCleanup)return;
  runningCleanup=true;
  try{return await call('release.cleanup.run');}finally{runningCleanup=false;}
 }
 function schedule(){clearInterval(timer);timer=setInterval(()=>run(async()=>{
  await runReleaseCleanup();
  if(!currentSettings?.daily.enabled||runningDaily)return;
  const now=new Date(),date=now.toLocaleDateString('en-CA'),time=String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0');
  if(time<currentSettings.daily.time||localStorage.getItem('wouldbag-daily-attempt')===date)return;
  localStorage.setItem('wouldbag-daily-attempt',date);await daily(true);
 }),60000);}
 async function releaseCleanup(){
  const saved=await call('release.cleanup.get'), rows=[];
  const enabled=h('input',{type:'checkbox'});enabled.checked=saved.enabled;
  const list=h('div'), status=h('div',{role:'status','aria-live':'polite'});
  const values=()=>rows.map(row=>({title:row.name.value,directory:row.path.value,patterns:row.pattern.input.value.split('\n')}));
  function addRule(rule={}){
   const name=field('软件与平台',rule.title||'');
   const path=field('安装包目录',rule.directory||'');path.input.readOnly=true;
   const pattern=field('安装包文件名样式，每行一个',rule.patterns?.join('\n')||'','textarea');
   pattern.input.placeholder='WouldBag_{version}_Windows_x64_Setup.exe';
   const row={name:name.input,path:path.input,pattern};
   const remove=button('移除此规则',()=>{rows.splice(rows.indexOf(row),1);row.section.remove();},'quiet');
   const choose=button('选择安装包目录',async()=>{const selection=await call('release.cleanup.pick');path.input.value=selection.directory;},'quiet');
   row.section=h('section',{class:'review-row'},name.el,path.el,choose,pattern.el,remove);
   rows.push(row);list.append(row.section);
  }
  for(const rule of saved.rules)addRule(rule);
  const preview=button('预览清理',async()=>{
   const plan=await call('release.cleanup.preview',{rules:values()});
   status.replaceChildren(...plan.groups.map(group=>h('p',{},group.title+' 保留 '+(group.keptVersions.join('、')||'暂无'),
    group.settling?' · 刚更新的安装包仍在等待写入完成':'')),
    h('p',{},'可移入系统回收站 '+plan.total+' 个安装包'),
    ...(plan.files.length?[h('ul',{},...plan.files.map(file=>h('li',{},file.path)))]:[]));
  });
  const apply=button('保存清理规则',async()=>{
   await call('release.cleanup.save',{enabled:enabled.checked,rules:values()});
   status.textContent='已保存清理规则。';
  },'primary');
  dialog('软件版本清理',h('p',{},'WouldBag 运行时按规则保留最近两个版本。较旧的安装包移入 Windows 回收站。'),
   h('label',{class:'check'},enabled,'自动清理旧版安装包'),list,button('添加清理规则',()=>addRule()),preview,apply,status);
 }
 async function daily(generate=false){await ensure();if(!currentSettings)await loadSettings();let data;
  if(generate){runningDaily=true;try{data=await call('daily.run');}finally{runningDaily=false;}}else data=await call('daily.latest');
  const refresh=button('刷新公开来源并生成',()=>daily(true),'primary');
  refresh.disabled=!currentSettings?.daily.sources.length;
  const children=[h('p',{class:'muted'},'汇总你配置的公开 RSS / Atom 来源。定时任务在 Windows 客户端运行时执行。'),refresh];
  if(data)children.push(h('h3',{},data.date+' · '+(data.mode==='api'?'AI 中文总结':'来源摘录')),h('p',{class:'daily-summary'},data.summary),...data.items.map((x,i)=>h('section',{class:'review-row'},h('a',{href:x.url,target:'_blank',rel:'noopener noreferrer'},'['+(i+1)+'] '+x.title),h('p',{},x.description))),...data.failures.map(x=>h('p',{class:'error'},x.source+'：'+x.error)));
  else children.push(h('p',{},'还没有日报。先在设置中填写公开来源。'));
  dialog('每日简报',...children);
 }
 async function libraryBridgeStatus(){
  await ensure();
  const info=await call('library.bridge.status');
  const states={
   online:'Windows 本地库已上线。可以通过 WouldBag 插件访问。',
   connecting:'正在连接 Windows 本地库。',
   retrying:'连接暂未成功，WouldBag 会自动重试。',
   unpaired:'当前 Windows 客户端还没有插件配对记录。',
   'invalid-pair':'本机配对记录无法读取。',
   'wrong-library':'现有配对属于另一个资料库。',
  };
  dialog('ChatGPT 与 Dot 连接',h('p',{role:'status'},states[info.state]||'正在检查连接。'),
   h('p',{class:'muted'},'已配对的 Windows 资料库会随 WouldBag 打开自动上线。'),
   info.lastConnectedAt?h('p',{class:'muted'},'上次上线 '+new Date(info.lastConnectedAt).toLocaleString()):null,
   button('刷新连接状态',libraryBridgeStatus,'secondary'));
 }
 async function settings(){
  const s=await loadSettings(),state=await call('settings.get');
  const dailyEnabled=h('input',{type:'checkbox'});dailyEnabled.checked=s.daily.enabled;const cache=h('input',{type:'checkbox'});cache.checked=s.cache.enabled;
  const time=field('每日简报时间（本机时区，客户端运行时）',s.daily.time);time.input.type='time';const sourceChoices=Object.entries(dailySourcePresets).map(([id,label])=>{const input=h('input',{type:'checkbox'});input.checked=s.daily.sources.includes(id);return {id,input,el:h('label',{class:'check'},input,label)};});const sources=field('公开 RSS / Atom 地址（每行一个 HTTPS 地址）',s.daily.sources.filter(x=>!x.startsWith('legacy:')).join('\n'),'textarea');
  const save=async()=>{
    const latest=(await call('settings.get')).settings;
    const daily={enabled:dailyEnabled.checked,time:time.input.value,sources:[...sourceChoices.filter(x=>x.input.checked).map(x=>x.id),...sources.input.value.split('\n')]};
    currentSettings=await call('settings.save',{settings:{...latest,daily,cache:{enabled:cache.checked}}});applyAppearance(currentSettings.appearance);ClientStore.cacheEnabled=currentSettings.cache.enabled;schedule();notice('设置已保存');return currentSettings;
  };
  dialog('设置',h('h3',{},'Windows 本地库'),h('p',{class:'muted'},'数据库、原件、全文索引、设置和日报：'+state.root+'。NAS 主库单独管理；浏览器缓存和未提交草稿保留在客户端资料目录。'),button(isLocal()?'正在使用 Windows 本地库':'切换到 Windows 本地库',openLocal),button('ChatGPT 与 Dot 连接',libraryBridgeStatus,'secondary'),button('打开已有资料库 / 查看资料位置',()=>libraries()),button('搬迁当前库（复制到空目录）',async()=>{await save();await flushEditor();const plan=await invoke('pick_storage_root');(dialog.protected ?? dialog)('确认迁移本地库',h('p',{},'从 '+plan.source+' 迁移至 '+plan.target),h('p',{},'需复制 '+plan.bytes+' 字节；目标可用 '+plan.free+' 字节。迁移会暂停本地写入、校验后切换。旧根目录完整保留。'),button('确认迁移此本地库',async()=>{const b=await call('move.commit',{id:plan.id});boot=b;if(isLocal())await activate(b);notice(b.rolledBack?b.error:'根目录已切换，旧库保留在 '+b.previousRoot);await settings();},'primary'));}),
   button('软件版本清理',releaseCleanup,'secondary'),h('h3',{},'缓存与每日简报'),h('label',{class:'check'},cache,'缓存已读取的资料；关闭后仍保留未提交草稿和已入库原件'),h('label',{class:'check'},dailyEnabled,'客户端运行时每日生成'),time.el,...sourceChoices.map(x=>x.el),sources.el,button('查看每日简报',()=>daily()),button('保存设置',save,'primary'));
 }
 async function linkedArchiveDialog(projectId,{singleFile=false,autoPick=true}={}){
  const original=singleFile?'文件':'文件夹';
  const operation=singleFile?'file.archive':'folder.archive';
  const returnToPicker=()=>linkedArchiveDialog(projectId,{singleFile,autoPick:false});
  const status=h('p',{role:'status',class:'muted'});
  const recoveries=h('div');
  const message=(text,error=false)=>{
   status.className=error?'error':'muted';
   status.setAttribute('role',error?'alert':'status');
   status.textContent=text;
  };
  const reason=error=>typeof error==='string'?error:error.message||'操作未完成。';
  const choose=button('选择'+original,async()=>{
   choose.disabled=true;
   message('正在等待选择并核对'+original+'…');
   try{
    const plan=await call(operation+'.pick',{projectId});
    if(!status.isConnected)return;
    if(plan.cancelled){message('已取消选择。可以重新选择'+original+'。');return;}
    showPreview(plan);
   }catch(error){if(status.isConnected)message(reason(error),true);}
   finally{choose.disabled=false;}
  },'primary');
  choose.disabled=true;
  dialog('搬迁'+original+'并保留原路径',
   h('p',{class:'muted'},singleFile?'确认后，原件存到 Windows 本地库。原来的文件名和路径会指向库内原件。':
    '先选择文件夹，再核对归档位置与文件清单。确认后原路径会成为 Windows 目录联接。'),
   status,recoveries,choose);

  function showPreview(plan){
   const result=h('p',{role:'status',class:'muted'});
   const back=button('返回选择'+original,returnToPicker,'secondary');
   const confirm=button(singleFile?'确认搬迁并建立链接':'确认搬迁并建立联接',async()=>{
    if(confirm.disabled)return;
    confirm.disabled=back.disabled=true;
    result.textContent=singleFile?'正在校验并建立文件链接，留意 Windows 的授权提示…':
     plan.crossVolume?'正在复制、校验并建立目录联接…':'正在搬迁并核对目录联接…';
    result.className='muted';result.setAttribute('role','status');
    try{
     const done=await call(operation+'.move',{id:plan.id});
     if(result.isConnected){
      dialog(original+'搬迁完成',h('p',{role:'status'},'已归档 '+done.files+' 个文件，原路径可以继续访问。'),
       h('p',{},'原路径 '+done.source),h('p',{},'归档位置 '+done.target),
       done.retainedSource?h('p',{class:'muted'},'源盘副本待清理 '+done.retainedSource):null,
       done.retainedSource?button('查看待清理副本',returnToPicker,'secondary'):null,
       singleFile?button('继续搬迁文件',()=>linkedArchiveDialog(projectId,{singleFile}),'secondary'):null);
     }
     await loadList();
    }catch(error){
     if(result.isConnected){result.className='error';result.setAttribute('role','alert');result.textContent=reason(error);}
    }finally{confirm.disabled=back.disabled=false;}
   },'primary');
   const needsSpace=singleFile||plan.crossVolume;
   const insufficient=needsSpace&&plan.availableBytes<plan.bytes;
   confirm.disabled=insufficient;
   (dialog.protected ?? dialog)('确认搬迁'+original+'并保留原路径',
    h('p',{},'原位置 '+plan.source),h('p',{},'WouldBag 归档位置 '+plan.target),
    h('p',{},(singleFile?'':plan.files+' 个文件，'+plan.folders+' 个子目录，')+plan.bytes.toLocaleString()+' 字节。'+(plan.project?' 项目 '+plan.project+'。':'')),
    needsSpace?h('p',{class:insufficient?'error':'muted'},'搬迁会先复制并校验。目标盘可用 '+plan.availableBytes.toLocaleString()+' 字节。'+
     (insufficient?'空间不足，请腾出空间后重新预览。':'')):null,
    h('p',{class:'muted'},singleFile?'Windows 可能会要求单次授权。取消授权时，原文件会留在原处。':
     '以后从原路径打开或修改文件，使用的是库内的同一份原件。'),
    result,h('div',{class:'backlog-actions'},confirm,back));
  }

  function recoveryRow(item, unfinished){
   const action=button(unfinished?(item.singleFile?'恢复原文件':'恢复原目录'):'校验并清理源盘副本',async()=>{
    action.disabled=true;
    try{
     await call(unfinished?'folder.archive.recover':'folder.archive.cleanup',{id:item.id});
     await returnToPicker();
    }catch(error){message(reason(error),true);}
    finally{action.disabled=false;}
   },'secondary');
   return h('section',{class:'review-row'},h('strong',{},unfinished?'有未完成的搬迁':'源盘副本待清理'),
    h('p',{},'原路径 '+item.source),item.target?h('p',{},'归档位置 '+item.target):null,
    item.retainedSource?h('p',{},'暂存位置 '+item.retainedSource):null,action);
  }
  try{
   const [pending,cleanup]=await Promise.all([call('folder.archive.pending'),call('folder.archive.pendingCleanup')]);
   if(!status.isConnected)return;
   recoveries.replaceChildren(...pending.map(item=>recoveryRow(item,true)),...cleanup.map(item=>recoveryRow(item,false)));
   choose.disabled=pending.length>0;
   if(autoPick&&!pending.length)choose.click();
  }catch(error){if(status.isConnected)message(reason(error),true);}
 }
 async function managedImport(dropped=[]){
  const projectIds=[document.querySelector('#project-filter')?.value].filter(Boolean);
  const destination=isLocal()?null:await getRemoteContext();
  if(destination&&!destination.managed){
   const files=dropped.filter(x=>!x.error&&!x.originalOnly).map(x=>new File([Uint8Array.from(atob(x.bytes),c=>c.charCodeAt(0))],x.name));
   return onCopyDrop(files);
  }
  await ensure();
  const modes={copy:'复制到 WouldBag',move:'搬迁到 WouldBag'};
  if(!destination)modes.reference='保留在原处';
  const mode=selectField('原件保存方式',modes,'copy'),purpose=field('本次用途（可选）','');
  const messages={
   copy:'将文件复制入库并保留原位置的文件。可随项目导出和备份。',
   move:'入库并复核后，Windows 才把原位置的文件移到系统回收站。重复文件或复核失败时会保留源文件。',
   reference:'仅登记一个 Windows 本机文件关联。文件移走后可重新定位同一原件。备份和项目 ZIP 会记录关联，原件仍由原位置保存。',
  };
  const modeInfo=h('p',{class:'muted'},messages.copy), list=h('div'), batch=[];
  const space=h('section',{class:'review-row',role:'status'});space.hidden=true;
  const byteText=bytes=>bytes >= 1024 * 1024 ? (bytes / (1024 * 1024)).toLocaleString(undefined,{maximumFractionDigits:2})+' MiB' : bytes.toLocaleString()+' 字节';
  mode.input.onchange=()=>{modeInfo.textContent=messages[mode.input.value];render();};
  const start=button('开始导入',async()=>{
   const selected=batch.filter(item=>item.ticket&&!item.mode);
   const selectedMode=mode.input.value, importPurpose=purpose.input.value.trim();
   for(const item of selected){item.mode=selectedMode;item.importPurpose=importPurpose;}
   render();
   for(const item of selected)await process(item);
  },'primary');
  const render=()=>{
   start.disabled=!batch.some(item=>item.ticket&&!item.mode)||batch.some(item=>item.running);
   const forecast=managedSpacePreview(batch,mode.input.value,Boolean(destination));
   space.hidden=!forecast.files;
   space.replaceChildren(...[h('strong',{},'磁盘占用预览'),
    h('p',{},(destination?'NAS':forecast.libraryVolume||'本库')+' 新增原件上限 '+byteText(forecast.additionalBytes)),
    forecast.reuseCount?h('p',{},forecast.reuseCount+' 项可复用相同内容'):null,
    ...forecast.recycle.map(([volume,bytes])=>h('p',{},volume+' 可移入回收站上限 '+byteText(bytes)+'。清空回收站后才释放空间。'))].filter(Boolean));
   list.replaceChildren(...queue.map(item=>h('section',{class:'review-row'},h('strong',{},item.name),
    item.storage?.sourcePath?h('p',{class:'muted'},item.storage.sourcePath):null,
    h('p',{class:item.error?'error':'muted'},item.status||item.error||'等待导入'),
    h('progress',{max:100,value:item.progress||0,'aria-label':item.name+' 导入进度'}),
    item.error&&item.mode&&item.ticket&&!item.reconciliation?button(item.saved?'重试移入系统回收站':'重试本次操作',()=>process(item)):null,
    item.warning&&item.done&&!item.reconciliation?button('重试提取正文',()=>retryBody(item)):null,
    item.parseError?h('p',{class:'error'},item.parseError):null)));
  };
  const enqueue=items=>{
   for(const item of items){item.context=destination;item.projectIds=projectIds;}
   queue.push(...items);
   batch.push(...items);
   render();
  };
  async function retryBody(item){
   try{
    const original=await call('import.original',{ticket:item.ticket});
    const bytes=Uint8Array.from(atob(original.bytes),c=>c.charCodeAt(0));
    const parsed=await parse(new File([bytes],original.name));
    const result=await call('import.body',{ticket:item.ticket,baseRevision:original.record.revision,body:(parsed.chapters||[]).map(c=>c.source||c.text||'').join('\n\n')});
    if(result?.status===409||result?.error)throw Error(result.error?.message||'正文已变化，请重新核对后重试');
    item.warning='';item.parseError='';item.status='已入库，正文重新提取完成';
   }catch(e){item.parseError='正文重试失败：'+String(e);}
   render();
  }
  async function process(item){
   if(item.running||item.done||item.reconciliation||!item.ticket||!item.mode)return;
   item.running=true;item.error='';
   try{
    if(!item.saved){
     let body='',failure=null,dataPreview=item.dataPreview;
     if(item.mode!=='reference'&&!item.originalOnly){
      item.status='提取正文';item.progress=25;render();
      try{
       const bytes=Uint8Array.from(atob(item.bytes),c=>c.charCodeAt(0));
       const parsed=await parse(new File([bytes],item.name));
       body=(parsed.chapters||[]).map(c=>c.source||c.text||'').join('\n\n');
       dataPreview=parsed.dataPreview;
      }catch(e){failure=importFailure(e,{safetyValidated:true});if(failure.rejected)throw e;}
     }
     item.status=item.mode==='reference'?'核对原处文件':'复制、校验并提交';item.progress=60;render();
     item.input||={title:item.name,body,type:'reference',privacy:'private',lifecycle:'raw',projectIds:item.projectIds,
      provenance:{originalName:item.name,importPurpose:item.importPurpose,sourceSha256:item.hash,
       ...(item.originalOnly&&!dataPreview?{parseStatus:'original_only'}:extractionProvenance(failure,dataPreview))}};
     const result=await call(item.context?'import.remoteCommit':'import.commit',
      {ticket:item.ticket,input:item.input,context:item.context,mode:item.mode});
     if(markManagedReview(item,result))return;
     if(result.duplicate&&!sameImportContext(result.record,item.input))
      throw Error('目标服务不支持按项目与用途保留导入；本次上下文尚未保存，源文件保留');
     item.saved=true;item.warning=failure?.reason||'';
     item.dataNotice=item.mode==='reference'?'':dataPreviewMessage(dataPreview);
     if(result.duplicate||item.mode!=='move'||result.sourceRetained){
      item.status=result.duplicate?'已有相同记录，源文件保留':item.mode==='reference'?'已关联，原件保留在原处':
       item.mode==='copy'?'已复制入库，源文件保留':'已保存本次项目与用途，复用原件，源文件保留';
      if(item.warning)item.status+='；正文待处理：'+item.warning;
      if(item.dataNotice)item.status+=' · '+item.dataNotice;
      item.progress=100;item.done=true;delete item.bytes;return;
     }
    }
    item.status='已提交，移入系统回收站';item.progress=90;render();
    await invoke('recycle_import_source',{ticket:item.ticket});
    item.status='已搬迁入库，源文件已移入系统回收站'+(item.warning?'；正文待处理：'+item.warning:'')+(item.dataNotice?' · '+item.dataNotice:'');
    item.progress=100;item.done=true;delete item.bytes;
   }catch(e){item.error=String(e);item.status=(item.saved?'已入库；':'完成状态未确认；')+item.error;}
   finally{item.running=false;render();}
  }
  const pick=button('选择电脑文件',async()=>enqueue(await invoke('pick_managed_files')));
  enqueue(dropped);
  dialog(destination?'导入资料 · NAS':'导入资料 · Windows 本地库',
   mode.el,modeInfo,h('p',{class:'muted'},'支持 JSONL / NDJSON、JSON、TSV、日志和配置文本，以及文档、表格、图片和压缩包。单文件上限 128 MiB。'),
   destination?null:button('搬迁单个文件并保留原路径',()=>linkedArchiveDialog(projectIds[0]??null,{singleFile:true}),'secondary'),
   destination?null:button('搬迁整个文件夹并保留原路径',()=>linkedArchiveDialog(projectIds[0]??null),'secondary'),
   purpose.el,pick,space,list,start,button('查看入库资料',async()=>{
    if(queue.some(item=>item.running))throw Error('请等待当前文件完成');
    document.querySelector('#dialog').close();await loadList();
   }));
 }
 async function acceptDropped(){await ensure();return managedImport(await invoke('take_dropped_files'));}
 return {settings,openLocal,confirmOpen,managedImport,daily,loadSettings,acceptDropped,appearance:appearancePanel.open};
}
