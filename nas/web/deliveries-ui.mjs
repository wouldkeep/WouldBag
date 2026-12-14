import { dialogPage } from './navigation-history.mjs';
export function installDeliveryPanel({h,button,dialog,request,openRecord,openVersion,bindEntryFolder}){
 const states={awaiting_classifier:'原件已归档 · 分类待配置',classification_failed:'原件已归档 · 分类未完成',needs_reconciliation:'恢复后待对账'};
 async function receipt(id){
  const data=await request('/deliveries/'+id+'/receipt'),r=data.receipt;
  const items=r.members.map(m=>{const b=button(m.path+' · 修订 '+m.revision,()=>{document.querySelector('#dialog').close();return openRecord(m.entryId,m.revision);});b.disabled=data.requiresReconciliation;
    if(!b.disabled)bindEntryFolder?.(b,m.entryId,m.revision,{name:m.path.split(/[\\/]/).at(-1)});
    return b;
  });
  dialogPage(dialog, 'receipt:'+id, '归档回执', () => receipt(id),h('h3',{},r.source+' / '+r.sourceDeliveryId),h('p',{},data.requiresReconciliation?'当前状态需对账；历史回执保留。':states[data.classificationState]||data.classificationState),h('p',{class:'muted'},'接收时间 '+r.committedAt),h('p',{class:'muted'},'清单 SHA256 '+r.manifestSha256),h('p',{class:'muted'},'回执 SHA256 '+data.receiptSha256),h('p',{class:'muted'},'原工作区文件保留；归档不等同科研验收。'),...items,button('查看关联研究版本',()=>openVersion(r.versionId)));
 }
 async function project(record){
  const {deliveries}=await request('/deliveries?projectId='+encodeURIComponent(record.id));
  dialogPage(dialog, 'deliveries:'+record.id, '项目交付批次', () => project(record),h('h3',{},record.title),h('p',{class:'muted'},'Agent 从独立工作区提交；原件归档与后续分类分别记录。'),...(deliveries.length?deliveries.map(d=>h('section',{class:'review-row'},h('strong',{},d.source+' / '+d.sourceDeliveryId),h('p',{},d.requiresReconciliation?'需对账':d.state==='committed'?(states[d.classificationState]||'原件已归档'):d.state==='receiving'?'接收中，尚无归档成功回执':d.state),d.receipt?button('查看长期回执',()=>receipt(d.id)):h('p',{class:'muted'},'所有必要对象校验并提交后才产生归档回执。'))):[h('p',{},'此项目尚无 Agent 交付。')]),button('刷新',()=>project(record)));
 }
 return {project,receipt};
}
