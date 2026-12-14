const FIELDS=['documentRole','topicIds','tagIds'];
const LABELS={documentRole:'文档角色',topicIds:'分类主题',tagIds:'分类标签'};
const ORIGINS={human:'人工建议',agent:'Agent 建议',model:'模型来源未核验'};
function originLabel(p){const s=p.displaySource;if(s?.version===1&&s.evidence==='completed-job-and-submission-v1'){if(s.kind==='rule'&&s.modelCalled===false)return '规则拒判';if(s.kind==='model'&&s.modelCalled===true)return s.outcome==='deferred'?'模型拒判':'模型建议';}return ORIGINS[p.origin]||'来源待核验';}
const clone=value=>JSON.parse(JSON.stringify(value));
const code=e=>e?.code||e?.data?.error?.code||'';
const issue=(message,name)=>Object.assign(Error(message),{code:name});
const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}':JSON.stringify(value);
const same=(a,b)=>canonical(a)===canonical(b);
const scopeOf=s=>({workspaceId:s.workspaceId,restoreGeneration:s.restoreGeneration,principalId:s.principalId});
const validScope=s=>s&&['workspaceId','restoreGeneration','principalId'].every(k=>typeof s[k]==='string'&&s[k]);
const mutationPaths=new Set(['/classification/taxonomy','/classification/proposals','/classification/apply','/classification/reject','/classification/correct','/classification/locks','/classification/revert']);
function safePayload(value){
 if(Array.isArray(value)){value.forEach(safePayload);return;}
 if(value&&typeof value==='object')for(const [key,item] of Object.entries(value)){
  if(/^(body|token|credential|authorization|actor|lease)$/i.test(key))throw issue('提交记录不能保存正文、凭据或权限对象。','UNSAFE_JOURNAL');
  safePayload(item);
 }
}

// This journal is deliberately independent of optional directory/body caching.
// It stores only mutation payloads (hash pins, decisions and reasons), never source.body.
export function createClassificationJournal({storage,request,scope,newKey=()=>crypto.randomUUID()}){
 if(!validScope(scope))throw issue('尚未获得完整的资料库与账户身份。','IDENTITY_REQUIRED');
 const namespace='wouldbag-classification-operation-v1:'+JSON.stringify([scope.workspaceId,scope.restoreGeneration,scope.principalId]);
 let busy=false;
 function pending(){
  let raw;try{raw=storage.getItem(namespace);}catch{throw issue('无法读取分类提交记录，暂不能写入。','JOURNAL_UNAVAILABLE');}
  if(!raw)return null;
  let op;try{op=JSON.parse(raw);}catch{throw issue('分类提交记录损坏，请保留记录并核对。','JOURNAL_CORRUPT');}
  if(op.version!==1||!same(op.scope,scope)||!mutationPaths.has(op.path)||typeof op.key!=='string'||!op.payload)throw issue('分类提交记录与当前资料库不符。','JOURNAL_CORRUPT');
  safePayload(op.payload);return op;
 }
 function save(op){
  const raw=JSON.stringify(op);try{storage.setItem(namespace,raw);if(storage.getItem(namespace)!==raw)throw Error();}catch{throw issue('无法持久保存提交编号；尚未发送请求。请恢复本地存储后重试。','JOURNAL_UNAVAILABLE');}
 }
 function clear(){try{storage.removeItem(namespace);if(storage.getItem(namespace)!==null)throw Error();}catch{throw issue('提交已确认，但本地提交记录暂未清除。请再次核对，勿重新提交。','JOURNAL_CLEANUP');}}
 async function send(op,retry=false){
  try{
   const receipt=await request(op.path,{method:'POST',key:op.key,data:clone(op.payload)});
   if(!receipt||typeof receipt.auditId!=='string')throw issue('未收到完整回执，请核对上次提交。','UNCERTAIN_RESULT');
   try{clear();}catch(e){e.receipt=receipt;throw e;}return receipt;
  }catch(e){
   if(!retry&&e.status>=400&&e.status<500){try{clear();}catch(cleanup){cleanup.cause=e;throw cleanup;}}
   throw e;
  }
 }
 async function reconcileInner(){
  const op=pending();if(!op)return {state:'none'};
  try{
   const receipt=await request('/classification/operations/'+encodeURIComponent(op.key)+'?'+new URLSearchParams({workspaceId:scope.workspaceId,restoreGeneration:scope.restoreGeneration}));
   if(!receipt||typeof receipt.auditId!=='string')throw issue('提交查询未返回完整回执。','UNCERTAIN_RESULT');
   try{clear();}catch(e){e.receipt=receipt;throw e;}return {state:'committed',receipt};
  }catch(e){if(e.status===404)return {state:'not_found',operation:op};throw e;}
 }
 return {
  namespace,pending,
  async commit(path,payload){
   if(busy)throw issue('正在处理上次提交。','BUSY');busy=true;
   try{
    if(pending())throw issue('上次提交结果尚未核对，请先核对提交编号。','PENDING_OPERATION');
    if(!mutationPaths.has(path))throw issue('不支持的分类写入路径。','INVALID_OPERATION');
    safePayload(payload);if(payload.workspaceId!==scope.workspaceId||payload.restoreGeneration!==scope.restoreGeneration)throw issue('提交条件属于其他资料库或恢复代次。','RECOVERY_CHANGED');
    const op={version:1,scope:clone(scope),path,key:'classification-'+newKey(),payload:clone(payload),createdAt:new Date().toISOString()};save(op);return await send(op);
   }finally{busy=false;}
  },
  async reconcile(){if(busy)throw issue('正在处理上次提交。','BUSY');busy=true;try{return await reconcileInner();}finally{busy=false;}},
  async retry(){
   if(busy)throw issue('正在处理上次提交。','BUSY');busy=true;
   try{const found=await reconcileInner();if(found.state!=='not_found')return found;return {state:'committed',receipt:await send(found.operation,true)};}finally{busy=false;}
  }
 };
}

export function installClassification({h,button,field,dialog,request,notice,openRecord:openSource,getScope}){
 let generation=0;
 const change=()=>{generation++;};document.querySelector('#dialog')?.addEventListener('wouldbag-dialog-change',change);document.querySelector('#dialog')?.addEventListener('close',change);
 const statusLine=()=>h('p',{class:'classification-status',role:'status','aria-live':'polite'});
 const raw=value=>JSON.stringify(value??null);
 function mount(title){const root=h('section',{class:'classification-ui','aria-busy':'true'}),message=statusLine();root.append(message);dialog(title,root);const ticket=++generation,scope=getScope();return {root,message,scope,live:()=>ticket===generation&&scope===getScope()&&root.isConnected};}
 function message(view,text,error=false){if(!view.live())return;view.message.textContent=text;view.message.classList.toggle('error',error);view.message.setAttribute('role',error?'alert':'status');}
 function guarded(view,fn){let busy=false;return async()=>{
  if(busy||!view.live())return;busy=true;view.root.setAttribute('aria-busy','true');const controls=[...view.root.querySelectorAll('button,input,select,textarea')].map(el=>[el,el.disabled]);controls.forEach(([el])=>el.disabled=true);
  try{return await fn();}catch(e){if(view.live()){if(e.status===409||e.status===428)view.root.dispatchEvent(new Event('classification-context-conflict'));message(view,errorText(e),true);if(e.receipt)showReceipt(view,e.receipt);}}finally{busy=false;if(view.live()){controls.forEach(([el,disabled])=>{if(el.disabled)el.disabled=disabled;});view.root.setAttribute('aria-busy','false');}}
 };}
 function errorText(e){
  if(e.status===403)return '当前或历史分类来源因权限不可见，不能展示或修改这部分内容。';
  const messages={SOURCE_REVISION_CONFLICT:'来源修订已变化。请刷新，再明确创建人工后继建议。',SOURCE_HASH_CONFLICT:'来源内容或提取条件已变化，请重新核对。',CLASSIFICATION_REVISION_CONFLICT:'分类已被其他操作更新，请刷新核对。',LOCK_REVISION_CONFLICT:'人工锁已变化，请刷新并重新审阅。',PROPOSAL_CONTEXT_CONFLICT:'提案条件已过时；请明确创建人工后继建议。',PREVIEW_CONFLICT:'预览已失效，请重新预览。',RECOVERY_CHANGED:'资料库恢复代次已变化。旧提交保留待核对，不能自动重放。',WORKSPACE_MISMATCH:'当前资料库与提交条件不符。',SOURCE_WITHDRAWN:'来源或所属项目已撤回，只能查看历史。',TAXONOMY_UNCONFIGURED:'尚未配置正式词表，不能预览或应用分类。',TAXONOMY_CONFLICT:'正式词表已变化，请刷新并重新审阅。',FIELD_LOCKED:'字段已人工锁定，请先核对锁定原因。',REVERT_CONFLICT:'字段已有后续修改，不能补偿此操作。',IDEMPOTENCY_MISMATCH:'提交编号对应另一份请求，请保留记录并核对。'};
  return messages[code(e)]||e.message||code(e)||'分类操作未完成。';
 }
 async function status(){const s=await request('/classification/status');if(!validScope(s)||s.contractVersion!==1||s.allowlistVersion!==1)throw issue('分类接口或身份不完整，暂不能操作。','IDENTITY_REQUIRED');return s;}
 function journal(s){return createClassificationJournal({storage:window.localStorage,request,scope:scopeOf(s)});}
 async function write(view,s,path,payload){
  if(!view.live())throw issue('此审核窗口已关闭，请重新打开。','CANCELLED');if(view.completed)throw issue('本次操作已经提交，请刷新或重新打开后再操作。','ALREADY_CONFIRMED');const current=await status();
  if(!view.live()||!same(scopeOf(current),scopeOf(s)))throw issue('资料库、恢复代次或账户已变化，请重新打开审核。','RECOVERY_CHANGED');
  try{const result=await journal(s).commit(path,payload);view.completed=true;return result;}catch(e){if(e.receipt)view.completed=true;if(view.live()){const old=view.root.querySelector('.classification-journal'),next=journalPanel(view,s);if(old)old.replaceWith(next);else view.root.prepend(next);}throw e;}
 }
 function named(value,field,taxonomy){const terms=taxonomy?.terms||[];return (field==='documentRole'?(value===null?[]:[value]):Array.isArray(value)?value:[]).map(id=>{const term=terms.find(t=>t.id===id&&t.fields.includes(field));return term?term.label+'（'+id+'）':id+'（当前词表无对应标签）';}).join('、')||'空值';}
 function comparison(label,value,field,taxonomy){return h('div',{class:'classification-value'},h('strong',{},label),h('span',{},named(value,field,taxonomy)),h('code',{},raw(value)));}
 function savedField(label,f,name,taxonomy){return f.hidden?h('div',{class:'classification-value'},h('strong',{},label),h('span',{class:'classification-warning'},'历史分类因权限不可见')):comparison(label,f.value,name,Object.hasOwn(f,'taxonomyDefinition')?f.taxonomyDefinition:taxonomy);}
 function fieldState(f){return f.hidden?'历史分类因权限不可见':f.stale?(f.writer?.confirmed===false?'补偿后的空状态尚未在当前来源下重新确认':'旧来源证据，当前分类不采用此值'):f.writer?.confirmed?'已人工确认':'尚未确认';}
 function editor(fieldName,value,taxonomy){
  const terms=(taxonomy?.terms||[]).filter(t=>t.fields.includes(fieldName)),ids=fieldName==='documentRole'?(value===null||value===undefined?[]:[value]):Array.isArray(value)?value:[];
  const select=h('select',{'aria-label':LABELS[fieldName]+' 人工值',...(fieldName==='documentRole'?{}:{multiple:'',size:'5'})},...(fieldName==='documentRole'?[h('option',{value:''},'清空文档角色')]:[]),...terms.map(t=>h('option',{value:t.id},t.label+' · '+t.id)),...ids.filter(id=>!terms.some(t=>t.id===id)).map(id=>h('option',{value:id},'旧词表项，请重新选择 · '+id)));
  for(const option of select.options)option.selected=ids.includes(option.value);if(fieldName==='documentRole')select.value=ids[0]||'';
  return {el:h('label',{class:'field'},LABELS[fieldName]+' 人工值',select),input:select,value(){const value=fieldName==='documentRole'?(select.value||null):[...select.selectedOptions].map(o=>o.value);for(const id of fieldName==='documentRole'?(value===null?[]:[value]):value)if(!terms.some(t=>t.id===id))throw Error('请为“'+LABELS[fieldName]+'”选择当前词表中的值。');if(Array.isArray(value)&&value.length>20)throw Error('每个分类集合最多20项。');return value;}};
 }
 function sourceInfo(data){return h('div',{class:'classification-source'},h('strong',{},data.source.title||data.source.recordId),h('span',{},'来源修订 '+data.source.revision+' · '+data.source.bodyBytes+' 字节'+(data.source.withdrawn?' · 已撤回':'')),h('small',{},'条目 '+data.source.recordId),button('查看来源正文',()=>{document.querySelector('#dialog')?.close();return openSource(data.source.recordId,data.source.revision);}));}
 function showReceipt(view,receipt){if(!view.live())return;let host=view.root.querySelector('.classification-receipt');if(!host){host=h('section',{class:'classification-receipt',role:'status'});view.root.append(host);}host.replaceChildren(h('h3',{},'提交回执'),h('p',{},'已提交 · '+(receipt.state||'完成')),h('p',{},'审计编号 '+receipt.auditId),...(receipt.applicationId?[h('p',{},'应用编号 '+receipt.applicationId),button('查看应用与字段补偿',()=>application(receipt.recordId,receipt.applicationId))]:[]),...(receipt.deferredProposalId?[button('审阅延后字段',()=>proposal(receipt.deferredProposalId))]:[]),h('details',{},h('summary',{},'完整回执'),h('pre',{},JSON.stringify(receipt,null,2))));}
 function journalPanel(view,s){
  const box=h('section',{class:'classification-journal'}),text=h('p',{role:'status'});let pending;
  try{pending=journal(s).pending();}catch(e){box.append(h('p',{class:'error',role:'alert'},e.message));return box;}if(!pending)return box;
  text.textContent='有一笔尚未核对的提交：'+pending.key+'。不会自动创建新的写入。';
  const reconcile=button('核对上次提交',guarded(view,async()=>{const found=await journal(s).reconcile();if(found.state==='committed'){view.completed=true;text.textContent='上次提交已确认。';showReceipt(view,found.receipt);retry.disabled=true;}else{text.textContent=found.state==='not_found'?'当前未找到已提交结果；可明确使用原编号重试。':'没有待核对提交。';retry.disabled=found.state!=='not_found';}}));
  const retry=button('使用原编号重试',guarded(view,async()=>{const now=await status();if(!same(scopeOf(now),scopeOf(s)))throw issue('恢复代次或账户已变化，禁止重放。','RECOVERY_CHANGED');const found=await journal(s).retry();if(found.receipt){view.completed=true;text.textContent='上次提交已确认。';showReceipt(view,found.receipt);}}));retry.disabled=true;box.append(text,reconcile,retry);return box;
 }
 async function pageData(path,query={},offset=0,snapshot){return request(path+'?'+new URLSearchParams({...query,limit:'50',offset:String(offset),...(snapshot!==undefined?{snapshot}:{})}));}
 function pager(view,data,load){const previous=button('上一页',guarded(view,()=>load(Math.max(0,data.offset-50),data.snapshot))),next=button('下一页',guarded(view,()=>load(data.nextOffset,data.snapshot)));previous.disabled=data.offset===0;next.disabled=!data.hasMore;return h('nav',{class:'classification-pagination','aria-label':'分类分页'},previous,h('span',{role:'status'},'第 '+(data.total?data.offset+1:0)+'–'+(data.offset+data.records.length)+' / '+data.total+' 项'),next);}

 async function dashboard(options={}){
  const view=mount('分类待审'),selected=new Map();let s,rowsHost,filters;
  try{s=await status();if(!view.live())return;view.root.append(journalPanel(view,s));
   const state=h('select',{'aria-label':'提案状态'},h('option',{value:'pending'},'待审'),h('option',{value:'all'},'全部状态')),record=field('精确条目 ID（可留空）',options.recordId||''),project=field('项目 ID（可留空）',''),chosen=h('p',{role:'status'},'已选0项'),review=button('逐项审阅所选',()=>{const ids=[...selected.keys()];if(ids.length)return proposal(ids[0],ids);});review.disabled=true;
   const update=()=>{chosen.textContent='已选 '+selected.size+' 项（含其他页）；只进入逐项审核。';review.disabled=!selected.size;};
   filters=()=>({state:state.value,...(record.input.value.trim()?{recordId:record.input.value.trim()}:{}),...(project.input.value.trim()?{projectId:project.input.value.trim()}:{} )});rowsHost=h('div');
   async function load(offset=0,snapshot){const data=await pageData('/classification/proposals',filters(),offset,snapshot);if(!view.live())return;rowsHost.replaceChildren(pager(view,data,load),...data.records.map(row=>{
    const check=h('input',{type:'checkbox','aria-label':'选择提案 '+(row.title||row.recordId)});check.checked=selected.has(row.id);check.onchange=()=>{if(check.checked)selected.set(row.id,row);else selected.delete(row.id);update();};
   return h('article',{class:'classification-queue-row'},check,h('div',{},button(row.title||row.recordId,()=>proposal(row.id)) ,h('p',{},originLabel(row)+' · '+row.state+' · '+(row.fields||[]).map(f=>LABELS[typeof f==='string'?f:f.field]||f.field).join('、')),h('small',{},row.recordId+' · '+row.createdAt),row.staleReasons?.length?h('p',{class:'error'},'需重新核对：'+row.staleReasons.join('、')):null,row.requiresReconciliation?h('p',{class:'error'},'恢复后待核对'):null));
   }),...(!data.total?[h('p',{class:'muted'},'当前范围没有分类提案。')]:[]));update();message(view,'分类建议与正文标签分别保存。每项需单独预览、确认。');}
   view.root.append(h('div',{class:'classification-filters'},h('label',{class:'field'},'提案状态',state),record.el,project.el),button('读取当前范围',guarded(view,async()=>{selected.clear();update();await load();})),h('div',{class:'toolbar'},chosen,review),rowsHost);
   if(s.capabilities.review)view.root.append(button('配置正式词表',()=>taxonomyForm(s)));
   if(!s.taxonomy)view.root.append(h('p',{class:'classification-warning',role:'status'},'尚未配置正式词表。可以记录延后建议或拒绝提案，不能应用语义分类。'));
   await load();view.root.setAttribute('aria-busy','false');
  }catch(e){message(view,errorText(e),true);view.root.setAttribute('aria-busy','false');}
 }
 async function taxonomyForm(s){
  const view=mount('配置正式分类词表'),definition=field('正式词表 JSON（没有默认内容）','','textarea');definition.input.rows=12;
  const preview=h('div');view.root.append(h('p',{class:'muted'},'粘贴或导入你已确定的正式词表。词表版本不可覆盖；这一步不会自动运行分类。'),definition.el);
  const input=h('input',{type:'file',accept:'.json,application/json','aria-label':'导入正式词表 JSON'});input.onchange=async()=>{try{const file=input.files?.[0];if(!file)return;if(file.size>131072)throw Error('词表文件不能超过128KiB。');definition.input.value=await file.text();preview.replaceChildren();}catch(e){message(view,e.message,true);}};
  view.root.append(input,button('核对词表内容',guarded(view,async()=>{const value=JSON.parse(definition.input.value);if(!value||typeof value.id!=='string'||!Number.isInteger(value.version)||!Array.isArray(value.terms)||!value.terms.length)throw Error('请提供 id、version 与非空 terms 数组。');const exact=clone(value),serialized=definition.input.value;preview.replaceChildren(h('p',{},'词表 '+value.id+' · 版本 '+value.version+' · '+value.terms.length+' 个术语'),h('pre',{},JSON.stringify(value,null,2)),button('明确启用此正式词表',guarded(view,async()=>{if(definition.input.value!==serialized)throw Error('词表内容已修改，请重新核对。');const receipt=await write(view,s,'/classification/taxonomy',{workspaceId:s.workspaceId,restoreGeneration:s.restoreGeneration,expectedTaxonomyRevision:s.taxonomyRevision,definition:exact});showReceipt(view,receipt);message(view,'正式词表已配置。重新打开审核后使用新词表。');})) );})),preview);definition.input.addEventListener('input',()=>preview.replaceChildren());view.root.setAttribute('aria-busy','false');
 }
 async function openRecord(recordId){
  const view=mount('条目分类与审核');try{const [s,data]=await Promise.all([status(),request('/classification/context/'+encodeURIComponent(recordId))]);if(!view.live())return;
   view.root.append(journalPanel(view,s),sourceInfo(data),h('p',{class:'muted'},'分类修订 '+data.classification.classificationRevision+' · 锁修订 '+data.classification.lockRevision));
   for(const name of FIELDS){const f=data.classification.fields[name],section=h('section',{class:'classification-field'},h('h3',{},LABELS[name]),savedField('已保存值',f,name,data.taxonomyDefinition),h('p',{class:f.stale||f.hidden?'error':'muted'},fieldState(f)),f.lock?.locked?h('p',{},'人工锁定：'+(f.lock.reason||'历史锁定理由因权限不可见')):h('p',{class:'muted'},'未锁定'));
    if(s.capabilities.review&&!data.source.withdrawn)section.append(button(f.lock?.locked?'核对并解锁':'人工锁定',()=>lockForm(recordId,name,!f.lock?.locked)));
    view.root.append(section);
   }
   view.root.append(button('查看此条目的提案',()=>dashboard({recordId})),button('查看分类应用与审计',()=>history(recordId)));
   if(s.capabilities.propose&&!data.source.withdrawn)view.root.append(button(data.taxonomyDefinition?'创建人工分类建议':'记录三字段延后建议',()=>suggestionForm(recordId)));
   if(!data.taxonomyDefinition)view.root.append(h('p',{class:'classification-warning'},'尚未配置正式词表；不会自动生成或应用语义分类。'));
   message(view,data.source.withdrawn?'来源已撤回，仅供查看历史。':'分类值与原条目 tags、正文和研究封存版本分别保存。');view.root.setAttribute('aria-busy','false');
  }catch(e){message(view,errorText(e),true);view.root.setAttribute('aria-busy','false');}
 }
 async function lockForm(recordId,name,locked){
  const view=mount(locked?'人工锁定分类字段':'解除人工锁定');try{const [s,data]=await Promise.all([status(),request('/classification/context/'+encodeURIComponent(recordId))]);if(!view.live())return;const reason=field('锁定或解锁理由','','textarea');view.root.append(sourceInfo(data),savedField(LABELS[name],data.classification.fields[name],name,data.taxonomyDefinition),reason.el,h('p',{class:'muted'},'锁定条件会更新，旧提案需要重新核对。'),button(locked?'明确锁定此字段':'明确解除此字段锁定',guarded(view,async()=>{if(!reason.input.value.trim())throw Error('请填写理由。');const receipt=await write(view,s,'/classification/locks',{...clone(data.context),field:name,locked,reason:reason.input.value.trim()});showReceipt(view,receipt);message(view,'人工锁状态已更新，请重新打开条目核对。');})));view.root.setAttribute('aria-busy','false');}catch(e){message(view,errorText(e),true);}
 }
 async function suggestionForm(recordId,oldProposal=null){
  const view=mount(oldProposal?'明确创建人工后继建议':'创建人工分类建议');try{
   const [s,data]=await Promise.all([status(),request('/classification/context/'+encodeURIComponent(recordId))]);if(!view.live())return;const configured=!!data.taxonomyDefinition,eligible=!data.source.withdrawn&&data.source.body.trim()!==''&&data.source.bodyBytes<=1000000,rows=[];view.root.append(journalPanel(view,s),sourceInfo(data));
   if(oldProposal)view.root.append(h('p',{class:'classification-warning'},'原提案和原始来源条件保留。此操作基于当前资料与词表创建人工后继，随后仍需逐字段审核。'));
   for(const name of FIELDS){const original=oldProposal?.suggestions.find(x=>x.field===name),current=data.classification.fields[name].value,value=editor(name,original?.status==='suggested'?original.value:current,data.taxonomyDefinition),reason=field(LABELS[name]+' 建议理由',oldProposal?'重新核对当前来源与正式词表后提出人工建议。':'','textarea'),state=h('select',{'aria-label':LABELS[name]+' 建议状态'},h('option',{value:'deferred'},'延后，暂不提出分类'),...(configured&&eligible?[h('option',{value:'suggested'},'提出当前词表中的分类建议')]:[]));state.value='deferred';value.input.disabled=true;state.onchange=()=>value.input.disabled=state.value!=='suggested';view.root.append(h('section',{class:'classification-field'},h('h3',{},LABELS[name]),savedField('当前已保存值',data.classification.fields[name],name,data.taxonomyDefinition),...(original?[comparison('原提案值',original.value,name,data.taxonomyDefinition)]:[]),h('label',{class:'field'},'建议状态',state),value.el,reason.el));rows.push({name,state,value,reason});}
   const explanation=field(oldProposal?'人工后继总说明':'本次建议说明','','textarea');view.root.append(explanation.el,h('p',{class:'muted'},configured&&eligible?'建议不会直接写入分类值。未选择语义建议的字段将明确延后。':'当前仅能记录延后：缺正式词表、正文为空/过大或来源已撤回。'),button(oldProposal?'明确创建人工后继建议':'保存人工建议，稍后审核',guarded(view,async()=>{
    if(data.source.withdrawn)throw Error('来源已撤回，不能创建建议。');const suggestions=rows.map(row=>{const reason=row.reason.input.value.trim()||explanation.input.value.trim();if(!reason)throw Error('请为每个字段填写理由或总说明。');return {field:row.name,status:row.state.value,value:row.state.value==='suggested'?row.value.value():null,reason};});
    const payload={...clone(data.context),suggestions,...(oldProposal?{proposalId:oldProposal.id,expectedProposalRevision:oldProposal.revision,reason:explanation.input.value.trim()}: {})};if(oldProposal&&!payload.reason)throw Error('请填写人工后继总说明。');const receipt=await write(view,s,oldProposal?'/classification/correct':'/classification/proposals',payload);showReceipt(view,receipt);view.root.append(button('审阅新建议',()=>proposal(receipt.proposalId)));message(view,'建议已保存，尚未应用分类值。');
   })));view.root.setAttribute('aria-busy','false');
  }catch(e){message(view,errorText(e),true);view.root.setAttribute('aria-busy','false');}
 }
 async function proposal(id,queue=[]){
  const view=mount('逐字段分类审核');try{
   const [s,p]=await Promise.all([status(),request('/classification/proposals/'+encodeURIComponent(id))]);if(!view.live())return;const data=await request('/classification/context/'+encodeURIComponent(p.context.recordId));if(!view.live())return;
   const configured=!!data.taxonomyDefinition,canReview=s.capabilities.review&&!data.source.withdrawn;
   // Model input hashes may differ from human-body input hashes; compare actual
   // current source/head/lock/taxonomy pins, but preserve original proposal.context.
   const currentComparable=clone(data.context),proposedComparable=clone(p.context);delete currentComparable.content.modelInputSha256;delete proposedComparable.content.modelInputSha256;
   const contextStale=!!p.stale||p.requiresReconciliation||!same(currentComparable,proposedComparable),hiddenFields=p.suggestions.some(suggestion=>data.classification.fields[suggestion.field]?.hidden),applicable=canReview&&p.state==='pending'&&!contextStale&&configured&&!hiddenFields;
   view.root.append(journalPanel(view,s),sourceInfo(data),h('p',{},originLabel(p)+' · '+p.state+' · '+p.createdAt),h('p',{class:'muted'},'分数说明：不是正确概率，不作为自动接受依据。'));
   const display=p.displaySource;
   if(display?.version===1&&display.evidence==='completed-job-and-submission-v1'){
    if(display.kind==='rule'&&display.modelCalled===false)view.root.append(h('p',{class:'muted'},'未调用模型 · 前置规则：'+display.reason));
    if(display.kind==='model'&&display.modelCalled===true){view.root.append(h('p',{class:'muted'},'实际来源：'+display.provider+' · '+display.model.repository+' · '+display.model.revision));for(const score of display.scores||[])view.root.append(h('p',{class:'classification-score'},(LABELS[score.field]||score.field)+' 原始分数：'+score.value+'；不是正确概率，不作为自动接受依据。'));}
   }
   if(p.modelOutput!==undefined)view.root.append(h('details',{},h('summary',{},'原始模型输出（包含的分数为自报值）'),h('pre',{},JSON.stringify(p.modelOutput,null,2))));
   if(contextStale)view.root.append(h('p',{class:'classification-warning',role:'alert'},'此提案条件已变化：'+(p.staleReasons||[]).join('、')+'。不能直接应用；可以明确创建人工后继建议。'));
   if(hiddenFields)view.root.append(h('p',{class:'classification-warning',role:'alert'},'历史分类因权限不可见；当前窗口不能预览覆盖这部分值。'));
   if(!configured)view.root.append(h('p',{class:'classification-warning'},'未配置正式词表，不能预览或应用。整条拒绝使用独立操作。'));
   const rows=[],previewHost=h('div',{class:'classification-preview'}),reason=field('本次审核总理由','','textarea');let preview=null,previewSignature='';
   const invalidate=()=>{preview=null;previewSignature='';previewHost.replaceChildren();};view.root.addEventListener('classification-context-conflict',invalidate);
   for(const suggestion of p.suggestions){const name=suggestion.field,f=data.classification.fields[name],choice=h('select',{'aria-label':LABELS[name]+' 审核决定'},h('option',{value:''},'请明确选择'),h('option',{value:'accept'},'接受建议'),h('option',{value:'reject'},'拒绝该字段'),h('option',{value:'correct'},'人工改正'),h('option',{value:'defer'},'延后待审')),value=editor(name,suggestion.value,data.taxonomyDefinition),correctionReason=field(LABELS[name]+' 人工改正理由','','textarea');value.input.disabled=true;correctionReason.input.disabled=true;choice.disabled=!applicable;
    const pendingValue=h('div',{class:'classification-pending'},h('p',{class:'muted'},'待确认值：尚未选择决定'));
    const updatePending=()=>{invalidate();try{const decision=choice.value;if(!decision){pendingValue.replaceChildren(h('p',{class:'muted'},'待确认值：尚未选择决定'));return;}if(f.hidden){pendingValue.replaceChildren(h('p',{class:'classification-warning'},'历史分类因权限不可见'));return;}const next=decision==='accept'?suggestion.value:decision==='correct'?value.value():f.value;pendingValue.replaceChildren(comparison(decision==='defer'?'延后，分类值不变':decision==='reject'?'拒绝，分类值不变':'待确认值',next,name,data.taxonomyDefinition));}catch(e){pendingValue.replaceChildren(h('p',{class:'error'},e.message));}};
    choice.onchange=()=>{value.input.disabled=choice.value!=='correct';correctionReason.input.disabled=choice.value!=='correct';updatePending();};value.input.addEventListener('change',updatePending);correctionReason.input.addEventListener('input',invalidate);
    view.root.append(h('section',{class:'classification-field','data-classification-field':name},h('h3',{},LABELS[name]),h('div',{class:'classification-comparison'},savedField(f.stale?'已保存旧证据值':'当前值',f,name,data.taxonomyDefinition),comparison('提案值 · '+suggestion.status,suggestion.value,name,p.taxonomyDefinition||null),pendingValue),h('p',{},'建议理由：'+suggestion.reason),f.lock?.locked?h('p',{class:'error'},'人工锁定：'+(f.lock.reason||'历史锁定理由因权限不可见')):null,suggestion.evidence?h('blockquote',{},suggestion.evidence.quote):null,h('label',{class:'field'},'逐字段决定',choice),value.el,correctionReason.el));rows.push({name,choice,value,correctionReason});
   }
   function decisions(){return rows.map(row=>{if(!row.choice.value)throw Error('请为每个字段明确选择审核决定。');return {field:row.name,decision:row.choice.value,...(row.choice.value==='correct'?{value:row.value.value(),reason:row.correctionReason.input.value.trim()}: {})};});}
   reason.input.addEventListener('input',invalidate);view.root.append(reason.el);
   const previewButton=button('预览逐字段结果',guarded(view,async()=>{
    const selected=decisions();for(const d of selected)if(d.decision==='correct'&&!d.reason)throw Error('人工改正必须填写理由。');if(!reason.input.value.trim())throw Error('请填写本次审核总理由。');
    const payload={...clone(p.context),proposalId:p.id,expectedProposalRevision:p.revision,decisions:selected},plan=await request('/classification/preview',{method:'POST',data:payload});if(!view.live())return;preview=clone(payload);previewSignature=JSON.stringify({decisions:selected,reason:reason.input.value});
    const confirm=button('明确应用此预览',guarded(view,async()=>{if(!preview||previewSignature!==JSON.stringify({decisions:decisions(),reason:reason.input.value}))throw Error('审核内容已修改，请重新预览。');const receipt=await write(view,s,'/classification/apply',{...clone(preview),previewHash:plan.previewHash,reason:reason.input.value.trim()});invalidate();showReceipt(view,receipt);message(view,'分类审核已提交。再次操作前请刷新当前分类。');}),'primary');confirm.disabled=!!plan.blocked.length;
    previewHost.replaceChildren(h('h3',{},'服务器预览'),...FIELDS.filter(name=>p.suggestions.some(x=>x.field===name)).map(name=>h('div',{class:'classification-comparison'},comparison('之前 · '+LABELS[name],plan.before[name],name,data.classification.fields[name].taxonomyDefinition||null),comparison('之后',plan.after[name],name,data.taxonomyDefinition))),...plan.blocked.map(b=>h('p',{class:'error',role:'alert'},LABELS[b.field]+'：'+b.code)),h('p',{class:'muted'},'延后字段会保留为后继待审提案。'),confirm);
   }));previewButton.disabled=!applicable;
   view.root.append(h('div',{class:'toolbar'},previewButton,button('刷新并重新核对',()=>proposal(id,queue))),previewHost);
   if(canReview&&p.state==='pending'){
    view.root.append(button('整条拒绝此提案',guarded(view,async()=>{if(!reason.input.value.trim())throw Error('整条拒绝需要填写审核总理由。');const receipt=await write(view,s,'/classification/reject',{...clone(data.context),proposalId:p.id,expectedProposalRevision:p.revision,reason:reason.input.value.trim()});showReceipt(view,receipt);message(view,'提案已拒绝，分类值未改动。');})),button('明确创建人工后继建议',()=>suggestionForm(data.source.recordId,p)));
   }
   view.root.append(button('查看当前分类与人工锁',()=>openRecord(data.source.recordId)),button('查看分类应用与审计',()=>history(data.source.recordId)));
   if(queue.length){const i=queue.indexOf(id),previous=button('审阅上一项',()=>proposal(queue[i-1],queue)),next=button('审阅下一项',()=>proposal(queue[i+1],queue));previous.disabled=i<=0;next.disabled=i<0||i===queue.length-1;view.root.append(h('nav',{class:'classification-pagination','aria-label':'所选提案逐项审阅'},previous,h('span',{},'所选第 '+(i+1)+' / '+queue.length+' 项；切换不会自动提交'),next));}
   message(view,applicable?'为每个建议字段明确选择，再预览和确认。':'当前仅供核对；可按可用操作处理提案。');view.root.setAttribute('aria-busy','false');
  }catch(e){message(view,errorText(e),true);view.root.setAttribute('aria-busy','false');}
 }
 async function history(recordId){
  const view=mount('分类应用与审计');try{const s=await status();if(!view.live())return;view.root.append(journalPanel(view,s));const applications=h('section'),audits=h('section');view.root.append(applications,audits);
   async function loadApplications(offset=0,snapshot){const data=await pageData('/classification/applications',{recordId},offset,snapshot);if(!view.live())return;applications.replaceChildren(h('h3',{},'应用与补偿回执'),pager(view,data,loadApplications),...data.records.map(a=>{const id=a.applicationId||a.id,r=a.receipt||a;return h('article',{class:'classification-field'},button(r.state+' · '+(r.committedAt||a.createdAt||id),()=>application(recordId,id)),h('small',{},id));}));}
   async function loadAudit(offset=0,snapshot){const data=await pageData('/classification/audit',{recordId},offset,snapshot);if(!view.live())return;audits.replaceChildren(h('h3',{},'审计记录'),pager(view,data,loadAudit),...data.records.map(a=>{let payload=a.data;if(typeof payload==='string'){try{payload=JSON.parse(payload);}catch{payload={error:'审计内容无法解析'};}}return h('details',{},h('summary',{},(a.action||payload?.action||'操作')+' · '+(a.at||payload?.at||a.id)),h('pre',{},JSON.stringify(payload||a,null,2)));}));}
   await Promise.all([loadApplications(),loadAudit()]);message(view,'历史回执与当前分类状态分别展示。');view.root.setAttribute('aria-busy','false');
  }catch(e){message(view,errorText(e),true);view.root.setAttribute('aria-busy','false');}
 }
 async function application(recordId,id){
  const view=mount('分类应用回执与字段补偿');try{const [s,a,data]=await Promise.all([status(),request('/classification/applications/'+encodeURIComponent(id)),request('/classification/context/'+encodeURIComponent(recordId))]);if(!view.live())return;const receipt=a.receipt,fields=a.availableRevertFields||[],selected=[];view.root.append(journalPanel(view,s),sourceInfo(data),h('p',{},'历史回执：'+receipt.state+' · '+receipt.committedAt),h('p',{class:a.stale?'error':'muted'},a.stale?'回执所依据的来源或词表已过时':'回执保留原提交事实'),h('details',{},h('summary',{},'完整不可变回执'),h('pre',{},JSON.stringify(receipt,null,2))),h('p',{},'已补偿字段：'+(a.revertedFields||[]).map(f=>LABELS[typeof f==='string'?f:f.field]||f).join('、')));
   const reason=field('逐字段补偿理由','','textarea'),previewHost=h('div');let preview=null;
   for(const name of fields){const check=h('input',{type:'checkbox','aria-label':'补偿 '+LABELS[name]});check.onchange=()=>{const i=selected.indexOf(name);if(check.checked&&i<0)selected.push(name);if(!check.checked&&i>=0)selected.splice(i,1);preview=null;previewHost.replaceChildren();};view.root.append(h('label',{class:'check'},check,'补偿 '+LABELS[name]));}
   reason.input.oninput=()=>{preview=null;previewHost.replaceChildren();};const previewButton=button('预览所选字段补偿',guarded(view,async()=>{
    if(!selected.length||!reason.input.value.trim())throw Error('请选择字段并填写补偿理由。');const payload={...clone(data.context),applicationId:id,fields:[...selected]},plan=await request('/classification/revert/preview',{method:'POST',data:payload});if(!view.live())return;preview={payload:clone(payload),reason:reason.input.value};const confirm=button('明确补偿所选字段',guarded(view,async()=>{if(!preview||!same(preview.payload.fields,selected)||preview.reason!==reason.input.value)throw Error('补偿选择已变化，请重新预览。');const r=await write(view,s,'/classification/revert',{...clone(preview.payload),previewHash:plan.previewHash,reason:reason.input.value.trim()});preview=null;previewHost.replaceChildren();showReceipt(view,r);message(view,'补偿回执已保存。其他字段继续保留，后续操作前请刷新。');}),'primary');confirm.disabled=!!plan.blocked.length;previewHost.replaceChildren(...selected.map(name=>h('div',{class:'classification-comparison'},comparison('当前 · '+LABELS[name],plan.before[name],name,plan.comparisonTaxonomies?.[name]?.before||null),comparison('补偿后',plan.after[name],name,plan.comparisonTaxonomies?.[name]?.after||null))),...plan.blocked.map(b=>h('p',{class:'error'},LABELS[b.field]+'：'+b.code)),h('p',{class:'muted'},'补偿保留原有证据，不代表在当前来源下重新确认。'),confirm);
   }));previewButton.disabled=!s.capabilities.review||data.source.withdrawn||!fields.length||!data.taxonomyDefinition;view.root.append(reason.el,previewButton,previewHost,button('刷新回执与当前状态',()=>application(recordId,id)));view.root.setAttribute('aria-busy','false');
  }catch(e){message(view,errorText(e),true);view.root.setAttribute('aria-busy','false');}
 }
 function entryPanel(record){
  const root=h('section',{class:'classification-entry-panel'},h('h3',{},'分类审核'),h('p',{class:'muted'},'正在读取分类状态…'),button('查看分类与审核',()=>openRecord(record.id)));const scope=getScope();
  queueMicrotask(async()=>{try{const data=await request('/classification/records/'+encodeURIComponent(record.id));if(!root.isConnected||scope!==getScope())return;root.querySelector('p').textContent=Object.values(data.fields||{}).some(f=>f.hidden)?'历史分类因权限不可见':data.classificationRevision?'分类修订 '+data.classificationRevision+(data.stale?' · 有旧证据值待核对':''):'尚未确认分类；原条目标签分别保留。';}catch(e){if(root.isConnected&&scope===getScope())root.querySelector('p').textContent='分类状态暂未读取：'+errorText(e);}});return root;
 }
 return {dashboard,openRecord,entryPanel};
}
