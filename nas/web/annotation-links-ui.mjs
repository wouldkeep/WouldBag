const labels={verified:'精确关联已核对',available:'已核对固定修订',partial:'部分关联待核',unresolved:'关联待核',withdrawn:'条目已移入回收站',version_withdrawn:'封存版本已撤回',source_unavailable:'来源版本暂不可读',unavailable:'目标缺失或不可访问'};
export function installAnnotationLinks({h,button,dialog,request,openRecord,openVersion,bindEntryFolder}){
 async function open(versionId,annotationId){
  const data=await request('/research-versions/'+encodeURIComponent(versionId)+'/annotations/'+encodeURIComponent(annotationId)+'/references');
  const rows=data.references.map(r=>{const caption=(r.role==='primary'?'原条目：':'复核说明：')+(r.title||r.entryId)+' · 修订 '+r.revision+' · '+(labels[r.state]||'待核');const link=button(caption,()=>{document.querySelector('#dialog').close();return openRecord(r.entryId,r.revision);},'relation-link');link.disabled=!r.canOpen;
    if(r.canOpen)bindEntryFolder?.(link,r.entryId,r.revision);
    return h('div',{'data-exact-reference':r.referenceId,'data-reference-state':r.state},link);
  });
  const versionButton=button('查看封存版本',()=>openVersion(versionId));versionButton.disabled=!data.canOpenVersion;
  const proof=h('details',{},h('summary',{},'查看引用依据'),h('p',{},'注释 ID：'+annotationId),h('p',{},'版本 ID：'+versionId),h('p',{},'固定清单 SHA256：'+(data.version.manifestSha256||'未核对')),h('p',{},'注释正文 SHA256：'+(data.annotation.bodySha256||'当前不可读')));
  dialog('勘误与精确引用',h('section',{'data-annotation-reference-detail':annotationId},h('h3',{},data.proposalId||'勘误记录'),h('p',{role:'status','data-reference-summary':''},labels[data.state]||'关联待核'),h('p',{class:'muted'},'仅显示有稳定 ID、固定修订、原件摘要与封存清单依据的关联；不会按标题猜测。隔离勘误不表示已应用到原库或科研验收通过。'),...(rows.length?rows:[h('p',{class:'muted'},data.bodyReadable?'未找到完整、可核对的精确关联；保留待核。':'来源版本已撤回、缺失或不可访问，正文和跳转暂不提供；原记录不删除。')]),data.recoveryChanged?h('p',{class:'muted'},'当前库恢复代次已变化；可用引用已按固定修订重新核对，历史建立代次保持。'):null,versionButton,proof,...(data.bodyReadable?[h('details',{},h('summary',{},'查看完整勘误记录'),h('pre',{},data.annotation.body))]:[])));
 }
 function section(record,{offline=false,isCurrent=()=>true}={}){
  const content=h('div',{},h('p',{class:'muted',role:'status'},offline?'离线时未核对勘误引用。':'正在核对勘误引用…'));
  const area=h('section',{class:'relations','aria-label':'勘误反向引用','data-entry-reference-panel':record.id,'data-view-revision':record.revision},h('h3',{},'勘误反向引用'),content);
  if(!offline)request('/entries/'+encodeURIComponent(record.id)+'/annotation-references?revision='+record.revision).then(data=>{
   if(!isCurrent())return;area.dataset.loaded='true';if(!data.references.length){area.hidden=true;return;}
   content.replaceChildren(...data.references.map(r=>{const text=(r.proposalId||'勘误记录')+' · 所引修订 '+r.revision+(r.matchesViewedRevision?'':'（当前阅读修订 '+r.viewRevision+'）')+' · '+(labels[r.state]||'待核');const link=button(text,()=>open(r.versionId,r.annotationId),'relation-link');link.disabled=!r.canOpenAnnotation;return h('div',{'data-annotation-backlink':r.referenceId,'data-reference-state':r.state},link);}),h('p',{class:'muted'},'引用指向当时固定修订，不会自动改指向最新正文；撤回或不可用时保留记录并停用跳转。'));
  }).catch(()=>{if(isCurrent())content.replaceChildren(h('p',{class:'error',role:'alert'},'勘误引用暂未核对，未使用标题或缓存补猜。'));});
  return area;
 }
 return {open,section};
}
