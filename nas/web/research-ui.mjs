import { dialogPage } from './navigation-history.mjs';
import {handoffPin,exportLocalHandoff,handoffExportError} from './local-handoff-ui.mjs';
import {installAnnotationEditor} from './annotation-editor.mjs';
import {icon} from './icons.mjs';
import {allEntries} from './entries-pages.mjs';
import {installROCrate} from './ro-crate-ui.mjs';
// Uses the same embedded native reader controls and authenticated HTTP client.
export function installResearch({h,button,field,dialog,request,notice,openRecord,flushEditor,openAnnotation,download,openRuntimeStatus}) {
 const annotationEditor=installAnnotationEditor({h,button,field,dialog,request,notice,openVersion:id=>version(id)});
 const openROCrate=installROCrate({h,button,field,dialog,request});
 const pending=new Map();let versionViewEpoch=0;
 function mutate(method,path,data){const signature=JSON.stringify([method,path,data]);if(pending.has(signature))return pending.get(signature);const task=request(path,{method,data,key:crypto.randomUUID()}).finally(()=>{if(pending.get(signature)===task)pending.delete(signature);});pending.set(signature,task);return task;}
 const write=(path,data)=>mutate('POST',path,data);
 const patch=(path,data)=>mutate('PATCH',path,data);
 async function workspace(){if(openRuntimeStatus)return openRuntimeStatus();const i=await request('/workspace');dialog('当前资料库',h('p',{},i.name),h('p',{},'库身份 '+i.workspaceId),h('p',{},'恢复代次 '+i.recoveryGeneration),h('p',{class:'muted'},i.stateDir),h('p',{class:'muted'},i.objectsDir));}
 async function project(record){
  await flushEditor();
  const [{stages},{versions,recommendedVersionId}]=await Promise.all([request('/projects/'+record.id+'/stages'),request('/projects/'+record.id+'/research-versions')]);
  const createStage=()=>{const name=field('阶段名称');dialog('新建阶段',name.el,button('创建',async()=>{await write('/projects/'+record.id+'/stages',{name:name.input.value});await project(record);},'primary'));};
  const createVersion=s=>{const name=field('研究版本名称');dialog('新建草稿版本',name.el,button('创建',async()=>{const v=await write('/projects/'+record.id+'/research-versions',{name:name.input.value,stageId:s.id,sourcePolicy:'pinned'});await version(v.id);},'primary'));};
  const editStage=s=>{const name=field('阶段名称',s.name),order=field('顺序',String(s.order));order.input.type='number';dialog('调整阶段',name.el,order.el,button('保存',async()=>{await patch('/stages/'+s.id,{baseRevision:s.revision,name:name.input.value,order:Number(order.input.value)});await project(record);},'primary'),...['active','paused','completed'].map(state=>button({active:'进行中',paused:'暂停',completed:'完成'}[state],async()=>{await patch('/stages/'+s.id,{baseRevision:s.revision,state});await project(record);})));};
  dialogPage(dialog, 'stages:'+record.id, '阶段与研究版本', () => project(record),h('h3',{},record.title),button('新建阶段',createStage,'primary'),button('当前库身份',workspace),...stages.map(s=>h('section',{class:'review-row stage-management-row'},h('h3',{},s.name+(s.deletedAt?' · 已删除':'')),h('p',{class:'muted'},({active:'进行中',paused:'已暂停',completed:'已完成'}[s.state]||s.state)+' / 阶段顺序 '+s.order),...(!s.deletedAt?[button('新建草稿',()=>createVersion(s)),button('调整阶段',()=>editStage(s))]:[]),button(s.deletedAt?'恢复阶段':'逻辑删除阶段',async()=>{await patch('/stages/'+s.id,{baseRevision:s.revision,deleted:!s.deletedAt});notice('只调整阶段可见性，阶段下的版本和文件继续保留。');await project(record);}),...versions.filter(v=>v.stageId===s.id).map(v=>button(v.name+' · '+v.state+(v.id===recommendedVersionId?' · 当前推荐':'')+(v.deletedAt?' · 已删除':''),()=>version(v.id))))),h('p',{class:'muted'},'封存固定成员修订与原件哈希。科研验收通过追加记录单独展示。'));
 }
 async function selectMembers(v){
  const {records}=await allEntries(request,'/entries?projectId='+encodeURIComponent(v.projectId));
  const choices=records.filter(r=>r.id!==v.projectId&&!r.deletedAt),selected=new Map(v.members.map(m=>[m.entryId,{entryId:m.entryId,revision:m.revision,role:m.role||'content'}])),rows=new Map(),list=h('div',{class:'member-selection-list'}),count=h('p',{class:'member-selection-count',role:'status'}),pageStatus=h('span',{role:'status','aria-live':'polite'});
  const pageSize=50,pageCount=Math.max(1,Math.ceil(choices.length/pageSize));let pageIndex=0;
  const retained=v.members.filter(m=>!choices.some(r=>r.id===m.entryId)).length;
  const updateCount=()=>{count.textContent='共 '+choices.length+' 个可选条目 · 已选 '+selected.size+' 个（含其他页）'+(retained?'；另有 '+retained+' 个原有成员不在当前项目列表，继续保留':'');};
  function row(r){
   if(rows.has(r.id))return rows.get(r.id);
   const chosen=selected.get(r.id),check=h('input',{type:'checkbox'}),initial=[...new Set([chosen?.revision,r.revision].filter(Boolean))].sort((a,b)=>b-a),select=h('select',{'aria-label':r.title+' 修订'},...initial.map(revision=>h('option',{value:revision},'修订 '+revision)));
   check.checked=!!chosen;select.value=String(chosen?.revision||r.revision);const role=field('角色',chosen?.role||'content'),error=h('p',{class:'error',role:'alert'});
   const update=()=>{if(check.checked){if(!selected.has(r.id)&&selected.size>=500){check.checked=false;error.textContent='每个研究版本最多选择 500 个成员；请分成多个版本。';return;}selected.set(r.id,{entryId:r.id,revision:Number(select.value),role:role.input.value});}else selected.delete(r.id);error.textContent='';updateCount();};
   check.addEventListener('change',update);select.addEventListener('change',update);role.input.addEventListener('input',update);
   const history=button('查看历史修订',async()=>{history.disabled=true;error.textContent='';try{const revisions=await request('/entries/'+r.id+'/versions'),value=select.value;select.replaceChildren(...revisions.map(x=>h('option',{value:x.revision},'修订 '+x.revision)));select.value=value;history.textContent='历史修订已载入';}catch(e){history.disabled=false;error.textContent=e.message;}});
   const el=h('section',{class:'review-row','data-member-id':r.id},h('label',{},check,r.title),h('div',{},select,history),role.el,error);rows.set(r.id,el);return el;
  }
  function render(){
   pageIndex=Math.max(0,Math.min(pageIndex,pageCount-1));list.replaceChildren(...choices.slice(pageIndex*pageSize,(pageIndex+1)*pageSize).map(row));
   previous.disabled=pageIndex===0;next.disabled=pageIndex===pageCount-1;pageStatus.textContent='第 '+(pageIndex+1)+' / '+pageCount+' 页 · '+(choices.length?pageIndex*pageSize+1:0)+'–'+Math.min(choices.length,(pageIndex+1)*pageSize)+' / '+choices.length+' 条';updateCount();
  }
  const previous=button('上一页',()=>{pageIndex--;render();}),next=button('下一页',()=>{pageIndex++;render();}),pager=h('nav',{class:'entries-pagination','aria-label':'成员分页'},previous,pageStatus,next);pager.hidden=choices.length<=pageSize;
  dialog('选择准确的成员修订',h('p',{class:'muted'},'全部项目条目均可跨页查找，选择会保留。每个版本最多 500 个成员；需要旧版时点击“查看历史修订”。封存后成员不能修改。'),count,pager,list,button('保存成员',async()=>{await write('/research-versions/'+v.id+'/members',{baseRevision:v.revision,members:[...selected.values()]});await version(v.id);},'primary'));render();
 }
 async function selectInputs(v){
  const id=field('输入条目 ID'),revision=field('固定修订','1');revision.input.type='number';
  const policy=h('select',{'aria-label':'来源政策'},h('option',{value:'pinned'},'pinned · 固定修订'),h('option',{value:'latest'},'latest · 开始和回写检查最新'));
  dialog('配置版本输入',h('p',{class:'muted'},'添加项目内资料作为固定输入；latest 在封存时再次核对最新修订。'),...v.inputs.map(i=>h('p',{},i.entryId+' · 修订 '+i.revision+' · '+i.policy)),id.el,revision.el,policy,button('添加或替换此输入',async()=>{const ref={entryId:id.input.value.trim(),revision:Number(revision.input.value),policy:policy.value};await write('/research-versions/'+v.id+'/members',{baseRevision:v.revision,inputs:[...v.inputs.filter(i=>i.entryId!==ref.entryId),ref]});await version(v.id);},'primary'),button('清空输入',async()=>{await write('/research-versions/'+v.id+'/members',{baseRevision:v.revision,inputs:[]});await version(v.id);}));
 }
 async function version(id){
  const viewEpoch=++versionViewEpoch,viewIdentity=await request('/me');
  const v=await request('/research-versions/'+id);
  const [projectInfo,stageInfo]=await Promise.all([request('/entries/'+v.projectId),request('/projects/'+v.projectId+'/stages')]);
  const stage=stageInfo.stages.find(s=>s.id===v.stageId),kindNames={comment:'评论',acceptance:'科研验收记录',classification:'分类说明',erratum:'勘误'},roleNames={content:'内容',source:'来源',parameters:'参数',script:'脚本',output:'成果',documentation:'说明'};
  const annotate=()=>annotationEditor.open(id);
  const branch=()=>{const name=field('分支名称',v.name+' · 继续研究'),key=field('分支标识','continue');dialog('从固定版本继续',h('p',{class:'muted'},'新草稿保留与父版本的关系。每条可编辑内容独立，原件字节共享。相同分支标识会打开已有活动草稿。'),name.el,key.el,button('创建或打开草稿',async()=>{const b=await write('/research-versions/'+id+'/branch',{name:name.input.value,branchKey:key.input.value});await version(b.id);},'primary'));};
  let exportBusy=false,panel;const exportStatus=h('p',{class:'muted','data-handoff-export-status':'',role:'status','aria-live':'polite'},'只读导出固定来源清单，不启动外部任务，也不表示科研验收通过。');
  const stillCurrent=()=>viewEpoch===versionViewEpoch&&!!panel?.isConnected&&document.querySelector('#dialog')?.open;
  const exportButton=button('导出交接清单',async()=>{if(exportBusy||!stillCurrent())return;exportBusy=true;exportButton.disabled=true;exportStatus.textContent='正在核对固定版本与权限…';exportStatus.setAttribute('role','status');try{await exportLocalHandoff({request,pin:handoffPin(v,viewIdentity),stillCurrent,download});if(stillCurrent())exportStatus.textContent='交接清单已下载；未修改资料或推荐版本。';}catch(error){if(stillCurrent()){const message=handoffExportError(error);exportStatus.textContent=message;exportStatus.setAttribute('role','alert');notice(message,true);}}finally{exportBusy=false;if(stillCurrent())exportButton.disabled=false;}});
  const actions=h('div',{class:'version-main-actions'},...(!v.deletedAt&&v.state==='draft'?[button('选择成员修订',()=>selectMembers(v)),button('封存版本',async()=>{await write('/research-versions/'+id+'/seal',{baseRevision:v.revision});await version(id);},'primary')]:[]),...(!v.deletedAt&&v.state==='sealed'?[button('从此版本继续',branch,'primary'),exportButton,viewIdentity.roCrateExport?button('导出 RO-Crate',()=>openROCrate(v,viewIdentity)):null]:[]),...(!v.deletedAt?[button('追加说明或验收',annotate)]:[]));
  const members=h('section',{class:'version-section'},h('div',{class:'version-section-head'},h('h3',{},'固定内容'),h('span',{},v.members.length+' 个成员')), ...v.members.map((m,i)=>h('div',{class:'version-member'},h('span',{class:'file-icon'},h('span',{},'↳')),button('',()=>{document.querySelector('#dialog').close();return openRecord(m.entryId,m.revision,undefined,{projectId:v.projectId,projectTitle:projectInfo.title,stageId:v.stageId,stageName:stage?.name||'研究阶段',versionId:v.id,versionName:v.name,state:v.state,memberRevision:m.revision,parentVersionId:v.parentVersionId});}),h('span',{},roleNames[m.role]||m.role))));
  [...members.querySelectorAll('.version-member>button')].forEach((b,i)=>b.append(h('strong',{},v.records[i].title),h('small',{},'固定修订 '+v.members[i].revision+' / '+(v.members[i].assetHashes||[]).length+' 个原件')));
  if(!v.members.length)members.append(h('p',{class:'version-empty'},'还没有固定内容。选择需要保留的资料、参数或成果修订。'));
  const inputArea=h('section',{class:'version-section'},h('div',{class:'version-section-head'},h('h3',{},'研究输入'),!v.deletedAt&&v.state==='draft'?button('配置输入',()=>selectInputs(v),'text-button'):null),...(v.inputs.length?v.inputs.map(i=>h('p',{class:'muted'},(v.records.find(r=>r.id===i.entryId)?.title||i.entryId)+' / 固定修订 '+i.revision+' / '+(i.policy==='latest'?'开始与回写时核对最新':'固定来源'))):[h('p',{class:'version-empty'},'未单独配置输入；固定内容按上方成员清单保留。')]));
  const acceptance=v.annotations.filter(a=>a.kind==='acceptance').length;
  const annotations=h('section',{class:'version-section'},h('div',{class:'version-section-head'},h('h3',{},'后续说明与科研验收'),h('span',{},acceptance?acceptance+' 条验收记录，需核对正文':'尚无科研验收记录')), ...(v.annotations.length?v.annotations.map(a=>h('article',{class:'version-annotation','data-annotation-id':a.id},h('div',{class:'annotation-head'},h('strong',{},kindNames[a.kind]||a.kind),h('time',{datetime:a.createdAt},new Date(a.createdAt).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}))),h('p',{},a.body),a.kind==='erratum'&&openAnnotation?button('查看勘误与精确引用',()=>openAnnotation(v.id,a.id),'text-button'):null)):[h('p',{class:'version-empty'},'封存只固定内容。补充判断、勘误与验收时，在这里追加记录。')]));
  const parent=v.parentVersionId?await request('/research-versions/'+v.parentVersionId):null;const lineage=h('div',{class:'version-lineage','aria-label':'版本接续关系'},...(parent?[button(parent.name,()=>version(parent.id),'lineage-parent'),h('span',{class:'lineage-edge','aria-hidden':'true'})]:[]),h('div',{class:'lineage-current'},h('small',{},parent?'由父版本接续':'初始研究版本'),h('strong',{},v.name)));
  const details=h('details',{class:'version-details'},h('summary',{},'完整性与版本标识'),h('p',{},'版本 ID '+v.id),v.manifestHash?h('p',{},'封存 SHA256',h('code',{},v.manifestHash)):h('p',{},'草稿尚未生成封存校验值。'),h('p',{},'版本修订 '+v.revision),...(!v.deletedAt&&v.state==='sealed'?[button('设为当前推荐',async()=>{await write('/research-versions/'+id+'/recommend',{});notice('已固定当前推荐版本。');await version(id);})]:[]),button(v.deletedAt?'恢复版本':'逻辑删除版本',async()=>{await write('/research-versions/'+id+'/trash',{baseRevision:v.revision,deleted:!v.deletedAt});await version(id);}));
  panel=h('div',{class:'research-version-panel','data-handoff-version':v.id},h('p',{class:'version-context'},projectInfo.title+' / '+(stage?.name||'研究阶段')),h('div',{class:'version-summary'},h('div',{},h('div',{class:'version-status'},h('span',{class:'state-pill '+(v.state==='sealed'?'sealed':'draft')},v.state==='sealed'?'已封存':'草稿'),h('span',{},'修订 '+v.revision),v.deletedAt?h('span',{},'已逻辑删除'):null),h('p',{},v.state==='sealed'?'内容清单和原件已固定。后续说明单独追加，封存本身不代表科研验收通过。':'选择准确的成员修订，核对后封存；封存之后仍可追加说明。')),actions),...(v.state==='sealed'&&!v.deletedAt?[exportStatus]:[]),lineage,members,inputArea,annotations,details);dialogPage(dialog, 'version:'+v.id, v.name, () => version(id), panel);
 }

 return {project,workspace,version};
}
