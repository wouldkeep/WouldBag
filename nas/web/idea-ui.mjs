import {icon} from './icons.mjs';
import {allEntries} from './entries-pages.mjs';
import {markdownSection} from './markdown-preview.mjs';
import { MAX_TAGS } from './tag-limit.mjs';
import { assumptionStates } from './hypothesis-states.mjs';
import {ideaStates,ideaTitle,splitLabels,safeIdeaURL,createIdeaOperations} from './idea-model.mjs';
import {showTechnology} from './technology-ui.mjs';
import {editIdeaRelation, showRelationSuggestions} from './project-relations-ui.mjs';
import {validationLinks} from './idea-validation-ui.mjs';
import {filtersFromDays} from './entry-filters.mjs';

// Native replaceChildren stringifies null; unlike h(), it does not omit optional nodes.
function replaceNodes(target,...children){target.replaceChildren(...children.filter(child=>child!=null));}

export function installIdeas({onVisit,h,button,field,selectField,dialog,notice,request,download,flushEditor,leaveStudio,getScope,openProject,
  canUseTechnology = () => false, canValidate = () => false}) {
 const workspace=document.querySelector('.workspace'),host=h('main',{id:'idea-pool',tabindex:'-1','aria-label':'灵感池'});host.hidden=true;workspace.append(host);
 const emptyFilters=()=>({q:'',explorationState:'',hypothesisState:'',projectId:'',topic:'',tag:'',sort:'default',from:'',through:'',trash:false});
 let active=false,generation=0,selected=null,filters=emptyFilters(),draftDirty=false,filterScope='';
 let refreshList=null,refreshTimer;
 const scope=()=>getScope();
 const draftKey=(id='new')=>'wouldbag-idea-draft-v1:'+scope()+':'+id;
 const operations=()=>createIdeaOperations({storage:localStorage,scope:scope(),request});
 let ops=null,opsScope='';
 function journal(){if(opsScope!==scope()||!ops){opsScope=scope();ops=operations();}return ops;}
 function leave(){active=false;generation++;clearTimeout(refreshTimer);refreshList=null;host.hidden=true;workspace.classList.remove('idea-view');document.querySelector('#idea-nav')?.classList.remove('active');}
 workspace.addEventListener('wouldbag-layout-home',leave);
 globalThis.addEventListener?.('focus',()=>refreshList?.(true));
 globalThis.addEventListener?.('beforeunload',event=>{if(draftDirty){event.preventDefault();event.returnValue='';}});
 const nav=button('',()=>show(),'studio-nav');nav.id='idea-nav';
 if(typeof document.createElementNS==='function')nav.append(icon('idea'));
 nav.append(h('span',{},'灵感与技术'));
 (document.querySelector('#library-nav')||document.querySelector('#studio-nav')).after(nav);
 const quick=button('+ 记录灵感',()=>capture(),'primary');quick.id='idea-capture';nav.after(quick);
 document.addEventListener('keydown',e=>{if(e.ctrlKey&&e.shiftKey&&e.key.toLowerCase()==='i'&&!e.isComposing){e.preventDefault();capture().catch(error=>notice(error.message,true));}});
 function stamp(value){return value?new Date(value).toLocaleString('zh-CN'):'未记录';}
 function pendingPanel(){
  if(!journal().pending())return null;
  return h('section',{class:'idea-warning',role:'status'},h('strong',{},'上次提交结果尚未确认'),h('p',{},'草稿仍保留。核对会使用原请求与原幂等键，不会新建重复项目。'),button('核对并重试原请求',async()=>{
   const before=scope(),pending=journal().pending();try{const result=await journal().retry();if(scope()!==before)return;reconcileDraft(pending);notice('原请求已确认完成');document.querySelector('#dialog').close();if(result.record)await detail(result.record.id);else await show();}catch(e){notice(e.status===409?'数据已变化，草稿保留，请重新打开编辑核对。':e.message,true);}
  }));
 }
 function reconcileDraft(pending){const match=pending.path.match(/^\/ideas(?:\/([^/]+))?$/);if(!match)return;const key=draftKey(match[1]||'new');const saved=JSON.parse(localStorage.getItem(key)||'null');if(saved&&JSON.stringify(saved.value)===JSON.stringify(pending.data.patch||pending.data))localStorage.removeItem(key);}
 function failure(error,output){output.textContent=error.status===409?'保存冲突：服务器内容已变化。你的草稿没有覆盖，请复制保留并与最新版本核对后再提交。':error.message+' 草稿保留；若结果未知，请核对原请求。';output.setAttribute('role','alert');}
 async function enter(){await flushEditor();leaveStudio();workspace.dispatchEvent(new Event('wouldbag-layout-home'));active=true;host.hidden=false;workspace.classList.add('idea-view');workspace.classList.remove('home-view','projects-view','ai-view','reading');document.querySelectorAll?.('#studio-nav, #projects-nav, #library-nav, #ai-hub-nav, #navigation .active')?.forEach(x=>x.classList.remove('active'));document.querySelector('#idea-nav').classList.add('active');document.querySelector('#view-title').textContent='灵感与技术';}
 async function show(){
  await enter();onVisit?.('ideas','灵感与技术',show,'#'+host.id);selected=null;const ticket=++generation,at=scope();
  const savedViewKey='wouldbag-idea-view-v1:'+at;
  if(filterScope!==at){
   filterScope=at;
   filters=emptyFilters();
   try{const saved=JSON.parse(localStorage.getItem(savedViewKey)||'null');if(saved)filters={...filters,...saved};}catch{}
  }
  const query=field('搜索标题、正文和标签',filters.q),state=selectField('探索状态',{'':'全部状态',...ideaStates},filters.explorationState),verification=selectField('假设验证状态',{'':'全部验证状态',...assumptionStates},filters.hypothesisState),topic=selectField('主题',{'':'全部主题'},filters.topic),tag=field('标签',filters.tag),project=selectField('项目',{'':'全部项目'},filters.projectId),trash=h('input',{type:'checkbox'});trash.checked=filters.trash;
  const sort=selectField('排序',{'default':'默认顺序','updated-desc':'最近修改','created-desc':'最近创建','title-asc':'按标题'},filters.sort);
  const from=field('修改起始日期',filters.from),through=field('修改结束日期',filters.through);
  from.input.type='date';through.input.type='date';
  const results=h('div',{class:'idea-list','aria-live':'polite'},'正在读取…');
  const readStatus=h('p',{class:'muted',role:'status'});
  const clear=()=>{filters=emptyFilters();return show();};
  const form=h('form',{class:'idea-filters'},query.el,state.el,verification.el,project.el,topic.el,tag.el,sort.el,from.el,through.el,h('label',{class:'check'},trash,'仅回收站'),h('button',{type:'submit',class:'secondary'},'筛选'));
  const values=()=>({q:query.input.value,explorationState:state.input.value,hypothesisState:verification.input.value,
    projectId:project.input.value,topic:topic.input.value,tag:tag.input.value,sort:sort.input.value,
    from:from.input.value,through:through.input.value,trash:trash.checked});
  function applyValues(save=false){
    const next=values();
    try{
      filtersFromDays(next);
      if(save)localStorage.setItem(savedViewKey,JSON.stringify(next));
      filters=next;
      return show();
    }catch(error){notice(error.message,true);}
  }
  form.addEventListener('submit',e=>{e.preventDefault();applyValues();});
  const current=()=>active&&ticket===generation&&at===scope();
  const {from:fromDay,through:throughDay,...selectedFilters}=filters;
  const params=new URLSearchParams(Object.entries({...selectedFilters,...filtersFromDays({from:fromDay,through:throughDay})})
    .filter(([k,v])=>v!==''&&v!==false&&(k!=='sort'||v!=='default')).map(([k,v])=>[k,String(v)]));
  let snapshot=null,busy=false;
  const refresh=async(onlyIfChanged=false)=>{
   if(!current()||busy||onlyIfChanged&&document.visibilityState==='hidden')return;
   busy=true;
   try{
    if(onlyIfChanged&&snapshot!==null){
     const status=await request('/ideas/status');
     if(!current()||status.snapshot===snapshot)return;
    }
    readStatus.textContent='正在更新灵感列表…';
    const data=await allEntries(request,'/ideas?'+params);
    if(!current())return;
    snapshot=data.snapshot??null;
    const focused=document.activeElement?.dataset?.ideaId;
    const statePillClass = s => s==='exploring'?'info':s==='archived'?'success':s==='parked'?'warn':'';
    const hypPillClass = s => s==='supported'?'success':s==='testing'?'info':s==='rejected'?'danger':s==='inconclusive'?'warn':'';
    const shortDate = v => v ? new Date(v).toLocaleDateString('zh-CN',{month:'2-digit',day:'2-digit'}) : '未记录';
    const cards=data.records.map(record=>{
     const card=button('',()=>detail(record.id),'idea-card');card.setAttribute('data-idea-id',record.id);
     let domain='';try{if(record.sourceURL)domain=new URL(record.sourceURL).hostname.replace(/^www\./,'');}catch{}
     card.append(...[
      h('div',{class:'idea-card-badges'},
       h('span',{class:'wb-pill '+statePillClass(record.explorationState)},ideaStates[record.explorationState]||'随手记下'),
       record.hypothesisState?h('span',{class:'wb-pill '+hypPillClass(record.hypothesisState)},assumptionStates[record.hypothesisState]):null,
       domain?h('span',{class:'wb-tag-chip'},domain):null),
      h('h2',{},record.title),
      h('p',{class:'idea-excerpt'},record.snippet||record.body),
      (record.tags||[]).length?h('div',{class:'record-chips-row'},...(record.tags||[]).slice(0,4).map(t=>h('span',{class:'wb-tag-chip'},'#'+t))):null,
      h('div',{class:'idea-card-footer tabular'},
       h('span',{},(record.projectIds||[]).length?`${record.projectIds.length} 个关联项目`:'未关联项目'),
       h('span',{},'更新 '+shortDate(record.updatedAt)))
     ].filter(Boolean));
     return card;
    });
    const prefix=filters.trash?'回收站 · ':params.size?'筛选结果 · ':'';
    replaceNodes(results,h('p',{class:'muted tabular'},prefix+data.total+' 条灵感'),...cards);
    if(!cards.length)results.append(h('p',{class:'muted'},params.size?'暂无符合筛选的灵感。':'灵感池暂时为空。'));
    if(focused)cards.find(card=>card.dataset.ideaId===focused)?.focus({preventScroll:true});
    readStatus.textContent='';
   }catch(e){if(current())readStatus.textContent=snapshot===null?'读取失败：'+e.message:'暂时无法更新，当前显示上次读取的结果。';}
   finally{busy=false;}
  };
  refreshList=refresh;
  const technology = canUseTechnology() ? button('技术评估视图', () => showTechnology({
    h,button,selectField,dialog,request,download,notice,projectId:filters.projectId,scope,journal,
    openIdea:(id, revision)=>{document.querySelector('#dialog').close();return detail(id,revision);},
  }).catch(error=>notice(error.message,true)), 'secondary') : null;
  const suggestions = canUseTechnology() ? button('待核对项目关联', () => showRelationSuggestions({
    h,button,dialog,request,isCurrent:current,openIdea:id=>{document.querySelector('#dialog').close();return detail(id);},
  }).catch(error=>notice(error.message,true)), 'secondary') : null;
  const quickStates = [['', '全部'], ...Object.entries(ideaStates)];
  const stateTabs = h('div', { class: 'segmented-tabs', role: 'tablist', 'aria-label': '探索状态快速筛选' },
    ...quickStates.map(([key, label]) => {
      const b = button(label, () => {
        state.input.value = key;
        applyValues();
      }, 'segmented-tab' + (filters.explorationState === key ? ' active' : ''));
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', String(filters.explorationState === key));
      return b;
    }));
  const quickSearch = h('input', { type: 'search', value: filters.q, placeholder: '搜索灵感标题、正文或标签…', 'aria-label': '快速搜索灵感' });
  const quickSearchForm = h('form', { class: 'idea-search-inline', onsubmit: e => { e.preventDefault(); query.input.value = quickSearch.value; applyValues(); } },
    quickSearch, h('button', { type: 'submit', class: 'secondary' }, '搜索'));
  const hasAdvanced = Boolean(filters.hypothesisState || filters.projectId || filters.topic || filters.tag || filters.from || filters.through || filters.trash || (filters.sort && filters.sort !== 'default'));
  const advancedDetails = h('details', { class: 'idea-advanced-details', ...(hasAdvanced ? { open: '' } : {}) },
    h('summary', {}, hasAdvanced ? '高级筛选（已启用条件）' : '更多筛选（假设状态、项目、主题、标签、时间）'),
    form);
  const toolbarCard = h('section', { class: 'idea-toolbar-card' },
    h('div', { class: 'idea-quick-bar' }, stateTabs, quickSearchForm),
    advancedDetails);
  replaceNodes(host,h('div',{class:'wb-page-wrap'},
   h('div',{class:'idea-heading'},
    h('div',{},h('h1',{},'灵感与技术'),h('p',{class:'muted'},'跨项目追踪技术线索、假设验证、技术评估来源与项目适配落地。')),
    h('div',{class:'idea-actions'},
     technology,suggestions,button('刷新',()=>refresh(),'quiet'),button('保存视图',()=>applyValues(true),'quiet'),
     params.size?button('清除筛选',clear,'quiet'):null,button('+ 记录灵感',()=>capture(),'primary'))),
   pendingPanel(),toolbarCard,readStatus,results));
  const tick=async()=>{if(current()){await refresh(true);if(current())refreshTimer=setTimeout(tick,5000);}};
  refreshTimer=setTimeout(tick,5000);
  await Promise.all([refresh(),allEntries(request,'/entries?kind=project').then(projects=>{
   if(!current())return;const value=project.input.value;replaceNodes(project.input,h('option',{value:''},'全部项目'),...projects.records.map(p=>h('option',{value:p.id},p.title)));project.input.value=value;
  }).catch(()=>{}),request('/ideas/topics').then(taxonomy=>{
   if(!current())return;const value=topic.input.value;replaceNodes(topic.input,h('option',{value:''},taxonomy.topics.length?'全部主题':'主题词表未配置'),...taxonomy.topics.map(t=>h('option',{value:t.id},t.label)));topic.input.value=value;
  }).catch(()=>{})]);
 }
 async function detail(id,revision){
  await enter();const ticket=++generation,at=scope();replaceNodes(host,h('p',{role:'status'},'正在读取灵感…'));
  try{
   const record=await request('/ideas/'+encodeURIComponent(id)+(revision?'?revision='+revision:''));if(!active||ticket!==generation||at!==scope())return;selected=record;
   onVisit?.('idea:'+id+':'+(revision||''),record.title,()=>detail(id,revision),'#'+host.id);
   const linkedProjects=h('section',{},h('h2',{},'关联项目'),...(record.projectIds||[]).map(pid=>button(pid,()=>openProject(pid))),!(record.projectIds||[]).length?h('p',{class:'muted'},'尚未关联项目'):null),topicNames=h('p',{},'主题：'+((record.topicIds||[]).join('、')||'无'));
   const historical=!!revision,url=safeIdeaURL(record.sourceURL),actions=h('div',{class:'idea-actions'},button('返回列表',show),historical?button('查看最新版本',()=>detail(id)):button('编辑与整理',()=>capture(record)));
   if(!historical&&!record.deletedAt)actions.append(button('开始探索',()=>mutate(record,{explorationState:'exploring'})),button('暂放',()=>mutate(record,{explorationState:'parked'})),button('归档',()=>mutate(record,{explorationState:'archived'})),button('创建 / 关联项目',()=>promote(record)),button('移到回收站',()=>trashRecord(record)));
   if(!historical&&record.deletedAt)actions.append(button('恢复灵感',()=>action('/ideas/'+id+'/restore',{baseRevision:record.revision},id)));
   actions.append(button('历史修订',()=>history(record)),button('导出 Markdown',async()=>{const out=await request('/ideas/'+id+'/export');await download(out.filename,new Blob([out.markdown],{type:'text/markdown;charset=utf-8'}));notice('已导出 Markdown');}));
   const markdown=markdownSection({h,button,notice,title:record.title,loadSource:()=>record.body,
    isCurrent:()=>active&&ticket===generation&&at===scope()});
   const merged = record.technologyMerge;
   const technical = record.technology ? h('section', {}, h('h2', {}, '技术评估来源'),
     h('p', { class: 'muted' }, record.technology.legacyIds.join('、') + ' · ' + (record.technology.workbook?.version ?? '当前记录')),
     h('ul', {}, ...record.technology.sources.map(item => h('li', {}, item.legacyId,
       item.url ? h('a', { href: safeIdeaURL(item.url), rel: 'noopener noreferrer', target: '_blank' }, item.url) : null, item.note))),
     merged ? button('查看合并时的主记录', () => detail(merged.targetId, merged.targetRevision)) : null,
     merged && !historical && canUseTechnology() ? button('核对撤销合并', async () => {
       const [main, health] = await Promise.all([request('/ideas/' + merged.targetId), request('/health')]);
       if (scope() !== at || ticket !== generation) return;
       const body = { context: { workspaceId: health.workspaceId, recoveryGeneration: health.recoveryGeneration },
         targetId: main.id, targetRevision: main.revision, sourceId: record.id, sourceRevision: record.revision, undo: true };
       const compared = await request('/technical-evaluations/merge-preview', { method: 'POST', data: body });
       if (scope() !== at || ticket !== generation) return;
       (dialog.protected ?? dialog)('撤销技术记录合并', h('p', {}, '独立显示“' + record.title + '”，并恢复主记录合并前的技术评估。'),
         button('确认撤销', () => action('/technical-evaluations/merge', { ...body, previewDigest: compared.previewDigest }, record.id), 'primary'));
     }) : null) : null;
   const validations = !historical && !record.deletedAt && canValidate() ? validationLinks({
     h,button,dialog,field,selectField,request,record,openProject,
     isCurrent:()=>ticket===generation&&at===scope(),save:(path,data)=>action(path,data,id),
   }) : null;
   replaceNodes(host,actions,pendingPanel(),h('article',{class:'idea-detail'},h('p',{class:'muted'},(historical?'历史版本 · ':'')+'修订 '+record.revision+' · '+(ideaStates[record.explorationState]||'随手记下')+(record.deletedAt?' · 回收站':'')),h('h1',{},record.title),h('p',{class:'muted'},'创建 '+stamp(record.createdAt)+' · 修改 '+stamp(record.updatedAt)),record.hypothesisState?h('p',{},'假设验证状态：'+assumptionStates[record.hypothesisState]):null,markdown,h('p',{},'标签：'+((record.tags||[]).join('、')||'无')),topicNames,url?h('a',{href:url,target:'_blank',rel:'noopener noreferrer'},'来源：'+url):record.sourceURL?h('p',{},'来源（不可打开）：'+record.sourceURL):null,technical,linkedProjects,validations,h('section',{},h('h2',{},'项目演变记录'),...(record.evolutionLinks||[]).map(link=>h('p',{},link.action==='created'?'创建项目：':'关联项目：',button(link.projectId,()=>openProject(link.projectId)), ' · '+stamp(link.at)+' · ',button('原灵感修订 '+link.sourceRevision,()=>detail(id,link.sourceRevision)))))));
   Promise.all([allEntries(request,'/entries?kind=project'),request('/ideas/topics')]).then(([projects,taxonomy])=>{if(ticket!==generation||at!==scope())return;const names=new Map(projects.records.map(p=>[p.id,p.title]));replaceNodes(linkedProjects,h('h2',{},'关联项目'),...(record.projectIds||[]).map(pid=>button(names.get(pid)||pid,()=>openProject(pid))),!(record.projectIds||[]).length?h('p',{class:'muted'},'尚未关联项目'):null);const topics=new Map(taxonomy.topics.map(t=>[t.id,t.label]));topicNames.textContent='主题：'+((record.topicIds||[]).map(id=>topics.get(id)||id).join('、')||'无');}).catch(()=>{/* IDs remain explicit when display labels cannot be loaded. */});
  }catch(e){if(ticket===generation)replaceNodes(host,h('p',{role:'alert'},'读取失败：'+e.message),button('返回列表',show));}
 }
 async function action(path,data,id,method='POST'){
  const at=scope();try{await journal().send(path,method,data);if(at!==scope())return;notice('操作已保存');document.querySelector('#dialog').close();await detail(id);}catch(e){if(at!==scope())return;notice(e.message,true);await detail(id);dialog('操作未完成',h('p',{role:'alert'},e.status===409?'内容已变化。请返回最新灵感，核对后重新操作。':e.message),pendingPanel(),button('返回灵感',()=>document.querySelector('#dialog').close()));}
 }
 const mutate=(record,patch)=>action('/ideas/'+record.id,{baseRevision:record.revision,patch},record.id,'PATCH');
 function trashRecord(record){(dialog.protected ?? dialog)('移到灵感回收站',h('p',{},'将“'+record.title+'”软删除。原文与历史保留，可以恢复。'),button('确认移到回收站',()=>action('/ideas/'+record.id+'/trash',{baseRevision:record.revision},record.id),'primary'));}
 async function history(record){const versions=await request('/ideas/'+record.id+'/versions');dialog('灵感历史修订',...versions.map(v=>button('修订 '+v.revision,()=>{document.querySelector('#dialog').close();return detail(record.id,v.revision);})));}
 async function capture(record=null){
  await flushEditor();const at=scope(),id=record?.id||'new',key=draftKey(id);let saved=null;try{saved=JSON.parse(localStorage.getItem(key)||'null');}catch{}
  const initial=saved?.value||record||{},body=field('灵感正文',initial.body||'','textarea'),title=field('标题（留空从首句生成）',initial.title||''),source=field('来源 URL',initial.sourceURL||''),tags=field(`标签（逗号分隔，最多 ${MAX_TAGS} 个）`,(initial.tags||[]).join('，')),state=selectField('探索状态',ideaStates,initial.explorationState||'inbox');
  const verification=selectField('假设验证状态',{'':'未登记为假设',...assumptionStates},(Object.hasOwn(initial,'hypothesisState')?initial.hypothesisState:record?.hypothesisState)??'');
  body.input.rows=6;const output=h('p',{'aria-live':'polite',class:'idea-warning'}),choices=h('div',{},'正在读取可选项目…'),projectIds=new Set(initial.projectIds||[]);let projectLoadFailed=false;const topicChoices=h('div',{},'正在读取主题词表…'),topicIds=new Set(initial.topicIds||[]);
  const payload=()=>({body:body.input.value,title:title.input.value.trim()||ideaTitle(body.input.value),sourceURL:source.input.value,tags:splitLabels(tags.input.value),topicIds:[...topicIds],explorationState:state.input.value,hypothesisState:verification.input.value||null,projectIds:[...projectIds]});
  const baseRevision=saved?.baseRevision??record?.revision;
  function persist(){draftDirty=true;try{localStorage.setItem(key,JSON.stringify({value:payload(),baseRevision}));draftDirty=false;}catch{output.textContent='本机草稿写入失败，请先复制正文备份。';}}
  const details=h('details',{},h('summary',{},'标签、主题和探索状态'),tags.el,topicChoices,state.el,verification.el);
  const submit=h('button',{type:'submit',class:'primary'},'保存灵感'),form=h('form',{},title.el,source.el,
    h('p',{class:'muted'},'可先保存标题和来源，之后补充正文。'),body.el,choices,details,output,pendingPanel(),submit,button('取消（保留草稿）',()=>{if(!submitting){persist();if(!draftDirty)document.querySelector('#dialog').close();}}));
  form.addEventListener('input',persist);form.addEventListener('change',persist);
  if(saved)output.textContent='已恢复本机未提交草稿'+(record&&baseRevision!==record.revision?'，它基于旧修订。请先核对最新正文。':'。');
  if(record?.deletedAt){submit.disabled=true;output.textContent='请先恢复回收站中的灵感，再编辑。';}
  let submitting=false;
  form.addEventListener('submit',async event=>{event.preventDefault();if(submitting)return;if(scope()!==at){failure(Error('资料库已切换，请重新打开此草稿。'),output);return;}persist();
   if(!body.input.value.trim()&&!(title.input.value.trim()&&safeIdeaURL(source.input.value))){failure(Error('请填写灵感正文，或记录标题和来源。'),output);return;}if(source.input.value&&!safeIdeaURL(source.input.value)){failure(Error('来源只支持不含用户名密码的 HTTP(S) 链接。'),output);return;}
   if(splitLabels(tags.input.value).length>MAX_TAGS){failure(Error(`标签最多 ${MAX_TAGS} 个，请精简后保存。`),output);return;}
   if(projectLoadFailed&&projectIds.size){failure(Error('项目列表未完整读取，请稍后重开编辑。'),output);return;}
   if(record&&baseRevision!==record.revision){replaceNodes(output,h('span',{},'此草稿基于旧修订，请复制并核对最新版本。'),button('查看最新版本（保留草稿）',()=>{document.querySelector('#dialog').close();return detail(record.id);}),button('已核对，使用草稿作为新修订',()=>{localStorage.setItem(key,JSON.stringify({value:payload(),baseRevision:record.revision}));return capture(record);}));return;}
   submitting=true;submit.disabled=true;dialog.guard?.({});
   try{const result=await journal().send(record?'/ideas/'+record.id:'/ideas',record?'PATCH':'POST',record?{baseRevision,patch:payload()}:payload());if(at!==scope())return;localStorage.removeItem(key);draftDirty=false;document.querySelector('#dialog').close();notice('灵感已保存');await detail(result.record.id);}catch(e){failure(e,output);if(e.status===409&&record)output.append(button('读取最新版本，保留草稿',async()=>capture(await request('/ideas/'+record.id))));else if(e.status===409)output.append(h('p',{},'新建请求发生冲突，草稿已保留。请先在灵感列表核对是否已有记录；确认尚未保存后，可返回草稿再次保存。'),button('查看灵感列表（保留草稿）',()=>{document.querySelector('#dialog').close();return show();}));else if(journal().pending())output.append(button('核对原请求',async()=>{if(at!==scope())return;try{const pending=journal().pending();const result=await journal().retry();if(at!==scope())return;reconcileDraft(pending);draftDirty=false;document.querySelector('#dialog').close();notice('原请求已确认保存');await detail(result.record.id);}catch(error){failure(error,output);}}));}finally{submitting=false;submit.disabled=false;if(form.isConnected)dialog.guard?.({});}
  });
  dialog(record?'编辑灵感':'记录灵感',form);
  dialog.guard?.({busy:()=>submitting, draftSaved:()=>!draftDirty});
  (record?body:title).input.focus();
  form.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'&&!e.isComposing){e.preventDefault();form.requestSubmit();}});
  try{const taxonomy=await request('/ideas/topics');if(at===scope()&&topicChoices.isConnected)replaceNodes(topicChoices,h('p',{},taxonomy.topics.length?'主题（可多选）':'主题词表未配置，仍可保存无主题灵感。'),...taxonomy.topics.map(t=>{const input=h('input',{type:'checkbox'});input.checked=topicIds.has(t.id);input.onchange=()=>{input.checked?topicIds.add(t.id):topicIds.delete(t.id);persist();};return h('label',{class:'check'},input,t.label);}));}catch{topicChoices.textContent='主题词表读取失败，已有主题会保留。';}
  try{const data=await allEntries(request,'/entries?kind=project');if(at!==scope()||!choices.isConnected)return;replaceNodes(choices,h('p',{},'关联项目（可多选）'),...data.records.map(p=>{const input=h('input',{type:'checkbox'});input.checked=projectIds.has(p.id);input.onchange=()=>{input.checked?projectIds.add(p.id):projectIds.delete(p.id);persist();};return h('label',{class:'check'},input,p.title);}));}catch{projectLoadFailed=true;choices.textContent='可选项目读取失败。无项目灵感仍可保存。';}
 }
 async function promote(record){
  const at=scope(), ticket=generation;
  const projects=(await allEntries(request,'/entries?kind=project')).records,title=field('新项目名称',record.title),existing=selectField('已有项目',{'':'请选择',...Object.fromEntries(projects.map(p=>[p.id,p.title]))},'');
  if(scope()!==at || ticket!==generation)return;
  dialog('从灵感创建或关联项目',title.el,button('确认创建新项目并关联',()=>action('/ideas/'+record.id+'/projects',{baseRevision:record.revision,title:title.input.value},record.id),'primary'),
    canUseTechnology()?button('关联已有项目并注明用途',()=>editIdeaRelation({h,button,field,selectField,dialog,request,record,projects,
      isCurrent:()=>scope()===at&&ticket===generation,save:data=>action('/ideas/'+record.id+'/project-relations',data,record.id)})):
      h('div',{},existing.el,button('确认关联所选项目',()=>{if(!existing.input.value)throw Error('请选择已有项目');return action('/ideas/'+record.id+'/projects',{baseRevision:record.revision,projectId:existing.input.value},record.id);})));
 }
 return {show,detail,capture,leave,isActive:()=>active};
}
