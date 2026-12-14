const conflictCodes={
 ANNOTATION_REVISION_CONFLICT:'已有新的说明。你的正文和类型已保留，请先刷新上下文，核对后再提交。',
 REVISION_CONFLICT:'这个版本已发生变化。你的编辑已保留，请先刷新上下文，核对后再提交。',
 RECOVERY_CHANGED:'资料库已恢复，原编辑条件已过期。你的编辑已保留，请刷新并核对已有说明后再提交。',
 WORKSPACE_MISMATCH:'当前资料库与这份草稿不同。编辑已保留，请回到原资料库后刷新。',
 IDEMPOTENCY_MISMATCH:'此次提交编号对应的内容不同。编辑已保留，请刷新核对后重新提交。'
};
const busy=s=>['loading','refreshing','submitting'].includes(s.phase);
export function createAnnotationDraft({versionId,request,newKey=()=>crypto.randomUUID(),onSaved=()=>{}}){
 const s={versionId,body:'',kind:'comment',context:null,reviewContext:null,annotations:[],phase:'loading',message:'正在读取所选版本的编辑条件…',needsRefresh:false,pending:null,saved:null,error:null};let notify=()=>{};
 const emit=()=>notify(s);
 function edit(body,kind){if(busy(s)||s.phase==='saved'||s.pending)return false;s.body=body;s.kind=kind;emit();return true;}
 async function refresh(){
  if(busy(s)&&s.phase!=='loading')return false;if(s.refreshing)return false;s.refreshing=true;s.phase=s.context?'refreshing':'loading';s.message='正在刷新所选版本，正文和类型会保留…';emit();
  try{
   const [w,v]=await Promise.all([request('/workspace'),request('/research-versions/'+encodeURIComponent(versionId))]);
   if(v.id!==versionId||!w.workspaceId||!w.recoveryGeneration||!Number.isSafeInteger(v.revision)||!Number.isSafeInteger(v.annotationRevision)||!Array.isArray(v.annotations))throw Error('未获得完整的版本条件，暂不能提交。');
   if(s.context&&s.context.workspaceId!==w.workspaceId){const e=Error(conflictCodes.WORKSPACE_MISMATCH);e.status=409;e.code='WORKSPACE_MISMATCH';throw e;}
   const next={workspaceId:w.workspaceId,expectedRecoveryGeneration:w.recoveryGeneration,baseRevision:v.revision,expectedAnnotationRevision:v.annotationRevision,versionId:v.id,versionName:v.name};
   const previous=s.context;s.reviewContext=next;s.annotations=v.annotations;s.error=null;
   if(s.pending){s.needsRefresh=false;s.phase='uncertain';s.message='已刷新已有说明，但上次提交结果尚未确认。请核对此次提交；不会自动再次写入。';}
   else if(s.saved){s.context=next;s.phase='saved';s.message='说明已经保存；当前版本信息已刷新。';}
   else{s.context=next;s.needsRefresh=false;s.phase='ready';s.message=previous?(previous.expectedRecoveryGeneration!==next.expectedRecoveryGeneration?'恢复代次已更新，正文和类型保持原样。请核对已有说明，再明确重新提交。':'上下文已刷新，正文和类型保持原样。请核对已有说明，再明确提交。'):'编辑条件已读取。提交会追加说明，原封存内容保持不变。';}
  }catch(e){s.error={status:e.status,code:e.code||e.data?.error?.code||'',message:e.message};s.phase=s.pending?'uncertain':'error';s.needsRefresh=true;s.message=(conflictCodes[s.error.code]||e.message||'上下文读取失败。')+' 正文和类型仍保留。';}
  finally{s.refreshing=false;emit();}
 }
 async function submit(){
  if(busy(s)||s.saved||s.needsRefresh||!s.context)return false;
  if(!s.body.trim()||s.body.length>20000){s.phase='error';s.message=!s.body.trim()?'请填写说明正文。':'说明正文不能超过20,000个字符，当前内容已保留。';emit();return false;}
  const operation=s.pending||{key:newKey(),data:{workspaceId:s.context.workspaceId,expectedRecoveryGeneration:s.context.expectedRecoveryGeneration,baseRevision:s.context.baseRevision,expectedAnnotationRevision:s.context.expectedAnnotationRevision,kind:s.kind,body:s.body}};
  s.pending=operation;s.phase='submitting';s.message='正在提交，请稍候。正文和类型已锁定，避免重复写入。';s.error=null;emit();
  try{
   const result=await request('/research-versions/'+encodeURIComponent(versionId)+'/annotations',{method:'POST',data:operation.data,key:operation.key});
   if(!result.id||result.versionId!==versionId||result.kind!==operation.data.kind||result.body!==operation.data.body||!Number.isSafeInteger(result.annotationRevision))throw Error('未能确认提交回执，请核对此次提交。');
   s.pending=null;s.saved=result;s.phase='saved';s.message='说明已保存。';emit();
   try{await onSaved(result);}catch{s.message='说明已保存，但版本页面暂未刷新。可以再次查看版本，不要重复提交。';emit();}
   return true;
  }catch(e){
   const code=e.code||e.data?.error?.code||'';s.error={status:e.status,code,message:e.message};
   if(e.status===409||e.status===428){s.pending=null;s.needsRefresh=true;s.phase='conflict';s.message=conflictCodes[code]||'编辑条件已失效，正文和类型已保留。请先刷新上下文，核对后再提交。';}
   else if(!e.status||e.status>=500||e.status===200){s.phase='uncertain';s.message='提交结果尚未确认，编辑已保留。核对此次提交会沿用同一编号，避免重复写入。';}
   else{s.pending=null;s.phase='error';s.message=(e.message||'提交未完成。')+' 正文和类型已保留。';}
   emit();return false;
  }
 }
 return {state:s,edit,refresh,submit,subscribe(fn){notify=fn;emit();}};
}

export function installAnnotationEditor({h,button,field,dialog,request,notice,openVersion}){
 const drafts=new Map();
 function open(versionId){
  let draft=drafts.get(versionId);const fresh=!draft;
  if(!draft){draft=createAnnotationDraft({versionId,request,onSaved:()=>notice('说明已追加，原封存内容保持不变。')});drafts.set(versionId,draft);}
  const s=draft.state,body=field('说明正文',s.body,'textarea');body.input.maxLength=20000;
  const kind=h('select',{'aria-label':'说明类型'},...Object.entries({comment:'评论',acceptance:'科研验收记录',classification:'分类说明',erratum:'勘误'}).map(([value,label])=>h('option',{value},label)));kind.value=s.kind;
  const target=h('p',{class:'muted'}),status=h('p',{role:'status','aria-live':'polite','data-annotation-status':''}),remote=h('div',{'data-annotation-remote':''}),details=h('details',{},h('summary',{},'查看编辑条件')),conditions=h('pre',{});details.append(conditions);
  const submit=button('追加说明',()=>draft.submit(),'primary'),refresh=button('刷新上下文',()=>draft.refresh()),back=button('查看版本',()=>{if(s.saved)drafts.delete(versionId);return openVersion(versionId);});
  const root=h('section',{'data-annotation-editor':versionId},target,h('label',{class:'field'},'说明类型',kind),body.el,status,h('div',{class:'toolbar'},submit,refresh,back),details,h('details',{},h('summary',{},'核对已有说明'),remote),h('p',{class:'muted'},'未提交编辑只保留在当前页面内存中；关闭程序或整页重载后不会保留。刷新上下文只读取，不会自动提交。'));
  body.input.addEventListener('input',()=>draft.edit(body.input.value,kind.value));kind.addEventListener('change',()=>draft.edit(body.input.value,kind.value));
  draft.subscribe(state=>{
   const locked=busy(state)||!!state.pending||!!state.saved;
   root.setAttribute('aria-busy',String(busy(state)));body.input.disabled=locked;kind.disabled=locked;
   if(body.input.value!==state.body)body.input.value=state.body;if(kind.value!==state.kind)kind.value=state.kind;
   submit.disabled=busy(state)||state.needsRefresh||!state.context||!!state.saved;refresh.disabled=busy(state);back.disabled=busy(state);
   submit.textContent=state.phase==='submitting'?'正在提交…':state.saved?'已保存':state.pending?'核对此次提交':state.context&&state.reviewContext?'明确提交说明':'追加说明';
   target.textContent=state.context?(state.context.versionName+' · 版本修订 '+state.context.baseRevision+' · 说明修订 '+state.context.expectedAnnotationRevision):'所选版本 '+versionId;
   status.textContent=state.message;status.setAttribute('role',['conflict','error','uncertain'].includes(state.phase)?'alert':'status');status.className=['conflict','error','uncertain'].includes(state.phase)?'error':'muted';
   conditions.textContent=state.context?JSON.stringify(state.context,null,2):'尚未读取到完整条件';
   remote.replaceChildren(...(state.annotations.length?state.annotations.map(a=>h('section',{class:'review-row'},h('strong',{},a.kind),h('p',{},a.body),h('p',{class:'muted'},a.createdAt))):[h('p',{class:'muted'},'暂无已有说明。')]));
  });
  dialog('追加说明',root);if(fresh)draft.refresh();return draft;
 }
 return {open};
}
