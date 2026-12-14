import {plainExcerpt} from './studio-ui.mjs';
import {icon} from './icons.mjs';
import { MAX_TAGS } from './tag-limit.mjs';
// This module installs the existing application's minimal management surface.
export function installManagement({h,button,dialog,field,selectField,request,download,storeRef,loadList,flushEditor,openRecord,run,getRecords,getProjects,getSelection,setSelection,getAnchor,setAnchor,managementPatch,selectIds,manageRelations,deriveEntry,isOffline,askRecords,recordContext=()=>null,recordCaption=r=>[r.kind,'版本 '+r.revision],fileLocationAction=()=>null}) {
  let menu=null,rowNodes=new Map(),renderedSelection=new Set(),activeRecordId=null,selectionBar=null,selectionCount=null;
  let pageIndex=0,pager=null,pageStatus=null,pageButtons=[];
  const pageSize=100;
  function targets(records){const all=getProjects(),map=new Map(all.map(p=>[p.id,p]));return all.filter(p=>{const pending=[p.id],seen=new Set();while(pending.length){const id=pending.pop();if(records.some(r=>r.id===id))return false;if(!seen.has(id)){seen.add(id);pending.push(...(map.get(id)?.projectIds||[]));}}return true;});}
  function closeMenu(focus=false){if(menu){const origin=menu.origin;menu.el.remove();menu=null;if(focus)origin?.focus();}}
  function projectField(record){
    const input=h('select',{multiple:'',size:'4','aria-label':'关联项目（可多选）'});
    const choices=new Map(targets([record]).map(p=>[p.id,p.title]));
    for(const id of record.projectIds)if(!choices.has(id))choices.set(id,'保留关联 · '+id);
    for(const [id,title] of choices){const option=h('option',{value:id},title);option.selected=record.projectIds.includes(id);input.append(option);}
    return {input,el:h('label',{class:'field'},'关联项目（Ctrl / Shift 多选；取消选中才移除）',input)};
  }
  function updateSelection(){
    const selected=getSelection();
    for(const id of new Set([...renderedSelection,...selected])){
      if(renderedSelection.has(id)===selected.has(id))continue;
      const node=rowNodes.get(id);if(!node)continue;
      const active=selected.has(id);node.row.classList.toggle('multi-selected',active);node.check.checked=active;
    }
    renderedSelection=new Set(selected);
    if(selectionCount)selectionCount.textContent='已选 '+selected.size+' 项（含其他页）';
    if(selectionBar)selectionBar.hidden=!selected.size;
  }
  function markCurrentRecord(id){
    if(activeRecordId===id)return;
    rowNodes.get(activeRecordId)?.content.classList.remove('selected');
    rowNodes.get(id)?.content.classList.add('selected');activeRecordId=id;
  }
  const chosen=()=>getRecords().filter(r=>getSelection().has(r.id));
  function select(record,event){setSelection(selectIds(getRecords().map(r=>r.id),getSelection(),record.id,getAnchor(),event));if(!event.shiftKey)setAnchor(record.id);updateSelection();}
  function listPosition(id){
    return {id,pageIndex,scrollTop:document.querySelector('#records').scrollTop,collectionTop:document.querySelector('.collection').scrollTop};
  }
  function renderRecords(resetPage=true,position=null){
    const list=document.querySelector('#records');
    if(!selectionBar){selectionCount=h('span');selectionBar=h('div',{id:'selection-bar',class:'selection-bar',role:'status'},selectionCount,button('⋯ 批量管理',()=>showMenu(chosen())));list.before(selectionBar);}
    const all=getRecords(),pageCount=Math.max(1,Math.ceil(all.length/pageSize));
    const anchorIndex=position?all.findIndex(record=>record.id===position.id):-1;
    pageIndex=position?Math.min(anchorIndex<0?position.pageIndex:Math.floor(anchorIndex/pageSize),pageCount-1):resetPage?0:Math.min(pageIndex,pageCount-1);
    if(!pager){
      const turn=target=>async()=>{await flushEditor();closeMenu();pageIndex=target();renderRecords(false);document.querySelector('.collection').scrollTop=0;};
      const first=button('首页',turn(()=>0)),previous=button('上一页',turn(()=>Math.max(0,pageIndex-1))),next=button('下一页',turn(()=>pageIndex+1)),last=button('末页',turn(()=>Math.ceil(getRecords().length/pageSize)-1));
      pageButtons=[first,previous,next,last];pageStatus=h('span',{role:'status','aria-live':'polite'});
      pager=h('nav',{class:'entries-pagination','aria-label':'内容分页'},first,previous,pageStatus,next,last);list.before(pager);
    }
    pager.hidden=all.length<=pageSize;
    pageButtons[0].disabled=pageButtons[1].disabled=pageIndex===0;pageButtons[2].disabled=pageButtons[3].disabled=pageIndex===pageCount-1;
    pageStatus.textContent='第 '+(pageIndex+1)+' / '+pageCount+' 页 · '+(all.length?pageIndex*pageSize+1:0)+'–'+Math.min(all.length,(pageIndex+1)*pageSize)+' / '+all.length+' 条';
    rowNodes=new Map();renderedSelection=new Set();activeRecordId=null;
    const titleCounts=new Map();for(const r of all)titleCounts.set(r.title,(titleCounts.get(r.title)||0)+1);
    const projectTitles=new Map(getProjects().map(p=>[p.id,p.title]));
    list.replaceChildren(...all.slice(pageIndex*pageSize,(pageIndex+1)*pageSize).map(r=>{
      const check=h('input',{type:'checkbox','aria-label':'选择 '+r.title});
      check.onclick=event=>{
        select(r,{ctrlKey:true,shiftKey:event.shiftKey});
        check.checked=getSelection().has(r.id);
      };
      const caption=recordCaption(r),ctx=recordContext(r),duplicate=titleCounts.get(r.title)>1;
      const snippet=r.matchedAttachment?'原件 · '+r.matchedAttachment:ctx?ctx.stageName:plainExcerpt(r.snippet||'').slice(0,110);
      const linkedProjects=(r.projectIds||[]).map(id=>projectTitles.get(id)).filter(Boolean);
      const chips=[];
      for(const tag of (r.tags||[]).slice(0,3))chips.push(h('span',{class:'wb-tag-chip'},'#'+tag));
      const content=h('button',{type:'button',class:'record','data-id':r.id},
        h('span',{class:'record-title-cell'},
          h('span',{class:'file-icon kind-'+r.kind},icon(r.kind)),
          h('span',{},
            h('strong',{},r.title),
            h('span',{class:'snippet'},snippet),
            chips.length?h('span',{class:'record-chips-row'},...chips):null)),
        h('small',{class:'record-kind'},
          linkedProjects.length?h('span',{class:'wb-project-chip'},linkedProjects[0]+(linkedProjects.length>1?' +'+String(linkedProjects.length-1):'')):null,
          h('span',{},ctx?ctx.versionName+' · v'+r.revision:caption[0]),
          duplicate?h('span',{class:'record-identity'},'条目 '+r.id.slice(0,8)):null),
        h('small',{class:'record-version tabular'},caption[1]));
      content.onclick=e=>{if(e.ctrlKey||e.metaKey||e.shiftKey)select(r,e);else{setSelection(new Set());updateSelection();run(()=>openRecord(r.id));}};
      const more=button('⋯',()=>{if(!getSelection().has(r.id)){setSelection(new Set([r.id]));updateSelection();}showMenu(chosen());},'record-more');more.setAttribute('aria-label','管理 '+r.title);more.setAttribute('aria-haspopup','menu');
      const row=h('div',{class:'record-row','data-id':r.id},check,content,more);
      rowNodes.set(r.id,{row,check,content});
      row.oncontextmenu=e=>{e.preventDefault();if(!getSelection().has(r.id)){setSelection(new Set([r.id]));setAnchor(r.id);updateSelection();}showMenu(chosen(),e,content);};
      row.onkeydown=e=>{if(e.key==='ContextMenu'||e.shiftKey&&e.key==='F10'){e.preventDefault();if(!getSelection().has(r.id)){setSelection(new Set([r.id]));updateSelection();}showMenu(chosen());}if(e.key==='Escape'){setSelection(new Set());updateSelection();}};
      return row;
    }));updateSelection();
    if(position){
      const content=rowNodes.get(position.id)?.content;
      markCurrentRecord(content?position.id:null);
      list.scrollTop=position.scrollTop;
      document.querySelector('.collection').scrollTop=position.collectionTop;
      if(content&&pageIndex!==position.pageIndex)content.scrollIntoView({block:'nearest'});
      if(position.focus)content?.focus({preventScroll:true});
    }
  }
  async function exportSelected(records){
    await flushEditor();const entries=[];
    for(const r of records)entries.push(await request('/entries/'+r.id));
    await download('wouldbag-selection-'+new Date().toISOString().slice(0,10)+'.json',new Blob([JSON.stringify({format:'WOULDBAG_SELECTION_V1',exportedAt:new Date().toISOString(),scope:'selected-current-records',includesOriginalBytes:false,includesHistory:false,entries},null,2)],{type:'application/json'}));
  }
  function applyManagement(records,action,value){
    const jobs=records.map(r=>({record:r,key:'manage-'+crypto.randomUUID(),done:false,error:'',blocked:false,patch:['trash','restore'].includes(action)?null:managementPatch(r,action,value)}));
    const list=h('div'),summary=h('p',{role:'status'});let running=false;
    const retry=button('重试未确认项',execute,'primary'),finish=button('完成并刷新',async()=>{if(running)return;await loadList();document.querySelector('#dialog').close();});
    function render(){summary.textContent=`已完成 ${jobs.filter(j=>j.done).length} / ${jobs.length} 项`;retry.disabled=running||!jobs.some(j=>!j.done&&!j.blocked);finish.disabled=running;list.replaceChildren(...jobs.map(j=>h('p',{class:j.error?'error':'muted'},j.record.title+'：'+(j.done?'已完成':j.error||'等待处理'))));}
    async function execute(){
      if(running)return;running=true;render();
      try{await flushEditor();for(const job of jobs){if(job.done||job.blocked)continue;try{
        const r=job.record,path='/entries/'+r.id+(job.patch?'':'/'+action);
        const result=await request(path,{method:job.patch?'PATCH':'POST',data:{baseRevision:r.revision,...(job.patch?{patch:job.patch}:{})},key:job.key});
        if(result.record)await storeRef()?.put('record',r.id,result.record);job.done=true;job.error='';
      }catch(e){job.error=e.message;job.blocked=[400,409,422].includes(e.status);if(job.blocked)job.error+='；请刷新检查后重新操作';}render();}}
      finally{running=false;render();}
    }
    dialog('操作结果',summary,h('p',{class:'muted'},'逐项保存，已完成项不会再次执行。版本冲突需刷新后核对。'),list,retry,finish);run(execute);
  }
  function confirmTrash(records){
    const restore=records.every(r=>r.deletedAt),projectCount=records.filter(r=>r.kind==='project').length;
    (dialog.protected ?? dialog)(restore?'恢复内容':'移入回收站',h('p',{},`已选 ${records.length} 项。`),h('p',{class:'muted'},restore?'恢复所选内容，不改变项目关联。':projectCount?`包含 ${projectCount} 个项目：仅将所选项目移入回收站，项目中的资料与下级项目继续保留，现有多项目关联不移除。所选资料若也在列表中，将单独移入回收站。原件与历史版本保留，可恢复。`:'所选内容移入回收站，原件与历史版本保留，可恢复。'),button(restore?'确认恢复':'确认移入回收站',()=>applyManagement(records,restore?'restore':'trash'),'primary'));
  }
  function editAction(records,action){
    if (action === 'tags') return manageTags(records);
    const names={rename:'重命名',move:'移动到',link:'关联到项目'};
    let f;
    if(action==='move'||action==='link')f=selectField('目标项目',Object.fromEntries([...(action==='move'?[['','不关联项目']]:[]),...targets(records).map(p=>[p.id,p.title])]),'');
    else f=field('名称',records[0].title);
    dialog(names[action],f.el,h('p',{class:'muted'},action==='move'?'将全部现有项目关联替换为目标项目；需要保留其他关联时，请使用“关联到项目”。':action==='link'?'添加目标项目，保留全部现有项目关联。':'只修改名称，正文、原件与历史继续保留。'),button('应用到 '+records.length+' 项',()=>{if(action==='link'&&!f.input.value)throw Error('请选择目标项目');applyManagement(records,action,f.input.value);},'primary'));
  }

  function manageTags(records) {
    const mode = selectField('标签操作', { 'tags-add': '追加标签', 'tags-remove': '移除指定标签', tags: '替换主题标签' },
      records.length === 1 ? 'tags' : 'tags-add');
    const value = field('主题标签（用逗号分隔）', records.length === 1 ? records[0].tags.join(', ') : '');
    const status = h('p', { role: 'status' });
    const preview = h('ul', { class: 'muted' });
    let candidates = [];
    const submit = button('应用标签修改', () => applyManagement(candidates, mode.input.value, value.input.value), 'primary');
    function recalculate() {
      const changes = records.map(record => ({ record, tags: managementPatch(record, mode.input.value, value.input.value).tags }))
        .filter(item => JSON.stringify(item.tags) !== JSON.stringify(item.record.tags));
      const overflow = changes.find(item => item.tags.length > MAX_TAGS);
      candidates = changes.map(item => item.record);
      status.textContent = overflow ? `「${overflow.record.title}」会超过 ${MAX_TAGS} 个主题标签，请调整后重试。` :
        `将修改 ${changes.length} 项，保留 ${records.length - changes.length} 项。`;
      preview.replaceChildren(...changes.slice(0, 6).map(({ record, tags }) => h('li', {},
        record.title + '　' + (record.tags.join('、') || '无标签') + ' → ' + (tags.join('、') || '无标签'))));
      submit.disabled = Boolean(overflow) || !candidates.length;
    }
    mode.input.onchange = recalculate;
    value.input.oninput = recalculate;
    recalculate();
    dialog('管理标签', mode.el, value.el, status, preview, submit);
  }
  function presentMenu(label, origin, event, fill){
    closeMenu();
    const el=h('div',{class:'context-menu',role:'menu','aria-label':label});
    const add=(name,fn,disabled=false)=>{const b=button(name,()=>{closeMenu();return fn();});b.setAttribute('role','menuitem');b.disabled=disabled;el.append(b);};
    fill(add,el);
    const host=origin?.closest('dialog[open]')||document.body;
    host.append(el);menu={el,origin};
    const box=origin?.getBoundingClientRect(),x=event?.clientX??box?.left??20,y=event?.clientY??box?.bottom??80;
    el.style.left=Math.max(8,Math.min(x,innerWidth-el.offsetWidth-8))+'px';el.style.top=Math.max(8,Math.min(y,innerHeight-el.offsetHeight-8))+'px';
    el.onkeydown=e=>{const buttons=[...el.querySelectorAll('button:not(:disabled)')],i=buttons.indexOf(document.activeElement);if(e.key==='Escape'){e.preventDefault();closeMenu(true);}if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length]?.focus();}if(e.key==='Tab')closeMenu();};
    el.querySelector('button:not(:disabled)')?.focus();
  }
  function showMenu(records,event,origin=document.activeElement){
    if(!records.length)return;
    presentMenu('管理 '+records.length+' 项',origin,event,(add,el)=>{
      if(records.every(r=>r.deletedAt))add('恢复',()=>confirmTrash(records),isOffline());
      else {
        if(records.length===1){
          const r=records[0],locate=fileLocationAction(r);
          if(locate)add('打开所在文件夹',locate);
          add('管理关联',()=>manageRelations(r),isOffline());
          add('新建关联笔记',()=>deriveEntry(r,'note'),isOffline());
          add('按段落引用写笔记',()=>deriveEntry(r,'cite'),isOffline());
          if(r.kind==='note')add('形成知识',()=>deriveEntry(r,'knowledge'),isOffline());
          if(['resource','note','knowledge'].includes(r.kind))add('用于成果',()=>deriveEntry(r,'output'),isOffline());
          add('重命名',()=>editAction(records,'rename'),isOffline());
        }
        add('移动到…',()=>editAction(records,'move'),isOffline());
        add('关联到项目…',()=>editAction(records,'link'),isOffline());
        add('管理标签…',()=>editAction(records,'tags'),isOffline());
        if(askRecords)add('向所选资料提问',()=>askRecords(records),isOffline());
        add('移入回收站',()=>confirmTrash(records),isOffline());
      }
      add('导出所选内容（JSON）',()=>exportSelected(records),isOffline());
      el.append(h('small',{class:'muted'},'JSON 含当前正文与关联，不含原件字节或历史。'));
    });
  }
  function bindFileLocation(node,locate){
    const show=(event,keyboard=false)=>{
      event.preventDefault();
      event.stopPropagation();
      presentMenu('文件操作',node,keyboard?null:event,add=>add('打开所在文件夹',locate));
    };
    node.addEventListener('contextmenu',event=>show(event));
    node.addEventListener('keydown',event=>{
      if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10')show(event,true);
    });
    return node;
  }
  document.addEventListener('pointerdown',e=>{if(menu&&!menu.el.contains(e.target))closeMenu();});
  document.addEventListener('keydown',e=>{if(e.key==='Escape')closeMenu(true);});
  window.addEventListener('resize',()=>closeMenu());
  return {renderRecords,listPosition,closeMenu,projectField,showMenu,confirmTrash,updateSelection,markCurrentRecord,bindFileLocation};
}
