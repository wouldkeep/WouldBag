import {paragraphsForRecord} from './client-data.mjs';
import {allEntries} from './entries-pages.mjs';
export function derivedEntry(record,kind,reference={id:record.id,revision:record.revision}){
 const seen=new Set(),sources=[reference,...(record.sources||[])].filter(ref=>{const key=JSON.stringify([ref.id,ref.revision,ref.page||null,ref.paragraph||null]);if(seen.has(key))return false;seen.add(key);return true;});
 if(sources.length>100)throw Error('引用来源超过 100 条，请先在“管理关联”中整理后再创建');
 return {kind,type:kind==='knowledge'?'concept':kind==='output'?'output':'note',title:(kind==='knowledge'?'结论 · ':kind==='output'?'成果 · ':'笔记 · ')+record.title,body:'',privacy:record.privacy,lifecycle:'candidate',sources,projectIds:record.kind==='project'?[record.id]:[...record.projectIds]};
}
export function installRelations({h,button,dialog,field,request,openRecord,editNew,projectField,flushEditor,notice,isOffline,labels,showProjectKind,openSettings,bindEntryFolder}){
 const location=ref=>ref?.page?'原文第 '+ref.page+' 页':ref?.paragraph?'正文第 '+ref.paragraph+' 段（非原文页码）':'文档级引用';
 const status=r=>r.state==='unavailable'?'不可访问或已失效':r.deletedAt?'已在回收站':r.newerVersion?'来源有新版本':'';
 function link(r,source=false){
  const caption=(r.title||'不可访问的关联')+(source?' · 引用 v'+r.reference.revision+' · '+location(r.reference):'')+(status(r)?' · '+status(r):'');
  const item=button('',()=>openRecord(r.id,source?r.reference.revision:undefined,source?r.reference.paragraph:undefined),'relation-link');item.append(h('strong',{},r.title||'不可访问的关联'),...(source?[h('small',{class:'source-locator'},'固定修订 '+r.reference.revision+' / '+location(r.reference))]:[]),...(status(r)?[h('small',{class:'relation-warning'},status(r))]:[]));item.setAttribute('aria-label',caption);item.disabled=r.state==='unavailable';if(source&&r.reference.paragraph&&r.state!=='unavailable')request('/entries/'+r.id+'?revision='+r.reference.revision).then(exact=>{if(!item.isConnected)return;const p=paragraphsForRecord(exact.body).find(p=>p.index===r.reference.paragraph);if(p)item.append(h('span',{class:'source-excerpt','aria-label':'引用段落片段'},p.text.slice(0,180)));}).catch(()=>{if(item.isConnected)item.append(h('small',{},'定位片段暂未读取，可打开固定修订核对。'));});
  if(!item.disabled&&!r.deletedAt&&(source||r.kind!=='project'))bindEntryFolder?.(item,r.id,source?r.reference.revision:r.revision);
  return item;
 }
 async function derive(r,kind){if(isOffline())throw Error('请连接资料库后创建关联内容');if(r.deletedAt)throw Error('请先恢复此内容');await editNew(derivedEntry(r,kind));}
 function section(record,{offline=false,isCurrent=()=>true}={}){
  const content=h('div',{},h('p',{class:'muted',role:'status'},offline?'离线时无法确认完整关联；来源与附件仍可在上方查看。':'正在读取关联…'));
  const manageButton=button('管理关联',()=>manage(record),'quiet');manageButton.disabled=offline||!!record.deletedAt;
  const area=h('section',{class:'relations','aria-label':'关联内容'},h('div',{class:'relation-heading'},h('h3',{},record.kind==='project'?'项目内容与关联':'关联内容'),manageButton),content);
  if(!offline)request('/entries/'+record.id+'/relations?revision='+record.revision).then(data=>{
   if(!isCurrent())return;
   const group=(name,rows,source=false)=>h('div',{class:'relation-group'},h('h4',{},name+' · '+rows.length),rows.length?h('div',{class:'relation-links'},...rows.slice(0,20).map(r=>link(r,source)),rows.length>20?h('p',{class:'muted'},'先显示前 20 项。其余关联保留。'):null):h('p',{class:'muted'},'暂无'));
   const groups=[group('关联项目',data.projects),group('引用来源',data.sources,true),group('被引用于',data.usedBy)];
   if(record.kind==='project'){
    const memberGroups=['resource','note','knowledge','output','project','inbox'].map(kind=>{
     const rows=data.members.filter(r=>r.kind===kind);if(!rows.length)return null;
     return h('div',{class:'relation-group','data-member-kind':kind},h('h4',{},(labels[kind]||kind)+' · '+rows.length),h('div',{class:'relation-links'},...rows.slice(0,10).map(r=>link(r))),rows.length>10?button('查看此类在库内容',()=>showProjectKind(record.id,kind),'quiet'):null);
    }).filter(Boolean);
    groups.unshift(h('div',{class:'project-members'},h('p',{class:'muted'},'直接关联到本项目的内容；同一内容可出现在多个项目。回收站内容会标注，不级联删除。'),...(memberGroups.length?memberGroups:[h('p',{class:'muted'},'尚未关联内容；在资料、笔记或成果的“管理关联”中添加本项目。')])));
   }
   if(data.currentDeletedAt)groups.unshift(h('p',{class:'muted',role:'status'},'此内容当前在回收站；关联、原件和历史版本保留。'));
   if(data.currentRevision!==record.revision)groups.unshift(h('p',{class:'muted',role:'status'},'正在查看引用时的 v'+record.revision+'；当前版本为 v'+data.currentRevision+'。'));
   content.replaceChildren(...groups);area.dataset.loaded='true';
  }).catch(error=>{
   if(!isCurrent())return;
   if(error.status===404){
    manageButton.disabled=true;
    content.replaceChildren(h('p',{class:'muted'},'当前连接的是 NAS 主库；此 NAS 尚未提供完整关联视图。可前往设置，手动切换到 Windows 本地库，或保持当前连接，待 NAS 升级后再使用。切换不会迁移资料。'),button('去设置',openSettings,'quiet'));
   }else content.replaceChildren(h('p',{class:'muted'},'关联暂未读取，请重开详情重试；这不表示关联为空。'));
  });
  return area;
 }
 async function manage(record){
  if(isOffline())throw Error('请连接资料库后管理关联');if(record.deletedAt)throw Error('请先恢复此内容');await flushEditor();
  const fresh=await request('/entries/'+record.id),data=await request('/entries/'+record.id+'/relations');
  const projects=projectField(fresh),selected=fresh.sources.map(ref=>({...ref})),titles=new Map(data.sources.map(r=>[r.id,r.title||'不可访问的来源']));
  const chosen=h('div',{class:'relation-chosen'}),results=h('div',{class:'relation-results'}),error=h('p',{class:'error',role:'alert'}),query=field('搜索可引用的内容');let generation=0,candidates=[],pageIndex=0;
  function renderSelected(){chosen.replaceChildren(...selected.map((ref,index)=>h('div',{class:'relation-choice'},h('span',{},(titles.get(ref.id)||ref.id)+' · v'+ref.revision+' · '+location(ref)),button('移除此引用',()=>{selected.splice(index,1);renderSelected();},'quiet'))),...(!selected.length?[h('p',{class:'muted'},'暂无引用来源')]:[]));}
  function renderResults(){
   const pageCount=Math.max(1,Math.ceil(candidates.length/30)),status=h('span',{role:'status'},'第 '+(pageIndex+1)+' / '+pageCount+' 页 · 共 '+candidates.length+' 个可引用条目'),previous=button('上一页',()=>{pageIndex--;renderResults();}),next=button('下一页',()=>{pageIndex++;renderResults();});previous.disabled=pageIndex===0;next.disabled=pageIndex===pageCount-1;
   results.replaceChildren(h('nav',{class:'entries-pagination','aria-label':'引用搜索分页'},previous,status,next),...candidates.slice(pageIndex*30,(pageIndex+1)*30).map(r=>{const add=button('引用 · '+r.title,()=>{if(selected.some(ref=>ref.id===r.id&&ref.revision===r.revision))return;if(selected.length>=100)throw Error('最多保留 100 条引用');selected.push({id:r.id,revision:r.revision});titles.set(r.id,r.title);renderSelected();},'relation-link');return add;}),...(!candidates.length?[h('p',{class:'muted'},'没有找到；换个标题或关键词试试。')]:[]));
  }
  async function search(){const task=++generation;results.replaceChildren(h('p',{class:'muted',role:'status'},'正在读取全部搜索结果…'));try{const response=await allEntries(request,'/entries?'+new URLSearchParams({q:query.input.value}));if(task!==generation)return;candidates=response.records.filter(r=>r.id!==fresh.id&&!r.deletedAt&&r.kind!=='project');pageIndex=0;renderResults();}catch(e){if(task===generation)results.replaceChildren(h('p',{class:'error',role:'alert'},'搜索未完成：'+e.message));throw e;}
  }
  const save=button('保存关联',async()=>{error.textContent='';save.disabled=true;try{const response=await request('/entries/'+fresh.id,{method:'PATCH',data:{baseRevision:fresh.revision,patch:{projectIds:[...projects.input.selectedOptions].map(o=>o.value),sources:selected}},key:crypto.randomUUID()});if(response.status===409)throw Error('版本已变化，请关闭并重开关联管理后核对');document.querySelector('#dialog').close();notice('关联已保存');await openRecord(fresh.id);}catch(e){error.textContent=e.message;}finally{save.disabled=false;}},'primary');
  dialog('管理关联',projects.el,h('h3',{},'引用来源'),h('p',{class:'muted'},'全部搜索结果均可翻页，每项最多保留 100 条引用。新引用固定到当前版本；已有页码/段落定位保留。移除关联不会删除原内容。'),chosen,query.el,button('搜索内容',search),results,error,save);renderSelected();await search();
 }
 return {section,manage,derive};
}
