import {sameImportContext,importFailure,extractionProvenance} from './import-policy.mjs';
import {copyImportExtensions,dataImportFormat,dataOriginalLimit} from './import-data-formats.mjs';
// Shared by mouse, touch and keyboard management controls.
export function selectIds(ids, selected, id, anchor, {ctrlKey=false, metaKey=false, shiftKey=false}={}) {
  const next=new Set(ctrlKey||metaKey||shiftKey?selected:[]);
  if(shiftKey&&ids.includes(anchor)) {
    const a=ids.indexOf(anchor),b=ids.indexOf(id);
    for(const value of ids.slice(Math.min(a,b),Math.max(a,b)+1))next.add(value);
  } else if((ctrlKey||metaKey)&&next.has(id))next.delete(id);
  else next.add(id);
  return next;
}
export function managementPatch(record, action, value) {
  if(action==='rename') {
    if(!value.trim())throw Error('请填写名称');
    return {title:value.trim()};
  }
  if(action==='move')return {projectIds:value?[value]:[]};
  if(action==='link')return {projectIds:[...new Set([...record.projectIds,value].filter(Boolean))]};
  if (['tags', 'tags-add', 'tags-remove'].includes(action)) {
    const selected = [...new Set(value.split(/[,，]/).map(tag => tag.trim()).filter(Boolean))];
    const existing = record.tags ?? [];
    if (action === 'tags-add') return { tags: [...new Set([...existing, ...selected])] };
    if (action === 'tags-remove') return { tags: existing.filter(tag => !selected.includes(tag)) };
    return { tags: selected };
  }
  throw Error('未知操作');
}

export function importWarningText(item) {
  if(!item.warning)return '';
  return (item.record?'；原件已保存，正文提取未完成：':'；正文提取未完成，原件尚未确认入库：')+item.warning;
}

export function managedSpacePreview(items, mode, remote = false) {
  const known = items.filter(item => item.ticket && !item.mode && item.storage);
  const distinct = new Set();
  const recycle = new Map();
  let additionalBytes = 0;
  let reuseCount = 0;
  for (const { hash, storage } of known) {
    if (mode === 'reference') continue;
    if (distinct.has(hash) || !remote && storage.alreadyStored) {
      reuseCount++;
      continue;
    }
    distinct.add(hash);
    additionalBytes += storage.size;
    if (mode === 'move') recycle.set(storage.sourceVolume, (recycle.get(storage.sourceVolume) ?? 0) + storage.size);
  }
  return { files: known.length, additionalBytes, reuseCount, recycle: [...recycle], libraryVolume: known[0]?.storage.libraryVolume };
}
export class ImportQueue {
  constructor({hash,lookup,upload,parse,save,update,onChange=()=>{}}){Object.assign(this,{hash,lookup,upload,parse,save,update,onChange});this.items=[];this.running=false;}
  add(files,projectIds=[],importPurpose='') {
    for(const file of files) {
      const supported=copyImportExtensions.includes(/\.[^.]+$/.exec(file.name)?.[0].toLowerCase());
      this.items.push({id:crypto.randomUUID(),file,projectIds:[...projectIds],importPurpose:String(importPurpose).trim(),key:'batch-import-'+crypto.randomUUID(),state:supported?'waiting':'failed',progress:0,error:supported?'':'暂不支持此格式',supported});
    }
    this.onChange();
  }
  async start(onlyId,{importPurpose}={}) {
    if(this.running)return;
    // The visible batch purpose applies when Start is pressed; retries keep their original payload.
    if(importPurpose!==undefined)for(const item of this.items)if(item.state==='waiting')item.importPurpose=String(importPurpose).trim();
    this.running=true;this.onChange();
    try {
      for(const item of this.items) {
        if(onlyId?item.id!==onlyId||item.state!=='failed':item.state!=='waiting')continue;
        if(!item.supported)continue;
        const update=(state,progress)=>{Object.assign(item,{state,progress,error:''});this.onChange();};
        try {
          if(dataImportFormat(item.file.name)&&item.file.size>dataOriginalLimit)throw Error('单文件不能超过 128 MiB。');
          update('hashing',5);
          item.hash ||= await this.hash(await item.file.arrayBuffer());
          const context={projectIds:item.projectIds,provenance:{importPurpose:item.importPurpose}};
          const existing=await this.lookup(item.hash,context);
          if(sameImportContext(existing,context)){item.record=existing;update('duplicate',100);continue;}
          update('parsing',20);
          if(!item.input) {
            let parsed=null,failure=null;
            try{parsed=await this.parse(item.file);}catch(e){failure=importFailure(e);if(failure.rejected)throw e;}
            const chapters=parsed?.chapters||[],body=chapters.map(c=>c.source||c.text||'').join('\n\n');
            item.warning=failure?.reason||null;
            item.input={title:parsed?.title||item.file.name,body,kind:'resource',type:'reference',assets:[item.hash],privacy:'private',lifecycle:'raw',projectIds:item.projectIds,provenance:{originalName:item.file.name,importPurpose:item.importPurpose,sourceSha256:item.hash,bodySha256:await this.hash(body),...extractionProvenance(failure,parsed?.dataPreview),locations:chapters.filter(c=>c.location?.page).map(c=>({page:c.location.page,chapter:c.title}))}};
          }
          update('uploading',65);
          if(!item.asset)item.asset=await this.upload(item.file,item.hash,p=>{item.progress=65+Math.round(p*0.2);this.onChange();});
          update('saving',90);
          const result=await this.save(item.input,item.key);
          if(result.duplicate&&!sameImportContext(result.record,item.input))throw Error('目标服务不支持按项目与用途保留导入；本次上下文尚未保存，请使用匹配的 WouldBag 候选');
          item.record=result.record;update(result.duplicate?'duplicate':'success',100);
        } catch(e){item.state='failed';item.error=e.message||'导入未完成';this.onChange();}
      }
    } finally {this.running=false;this.onChange();}
  }
  async retryBody(id){
    const item=this.items.find(i=>i.id===id);
    if(this.running||!item?.warning||!item.record)return;
    this.running=true;item.error='';this.onChange();
    try{
      if(!item.bodyRetry){
        const parsed=await this.parse(item.file),chapters=parsed?.chapters||[],body=chapters.map(c=>c.source||c.text||'').join('\n\n');
        item.bodyRetry={key:'parse-retry-'+crypto.randomUUID(),baseRevision:item.record.revision,patch:{body,provenance:{...item.record.provenance,bodySha256:await this.hash(body),...extractionProvenance(null,parsed.dataPreview),locations:chapters.filter(c=>c.location?.page).map(c=>({page:c.location.page,chapter:c.title}))}}};
      }
      const result=await this.update(item.record.id,item.bodyRetry);
      item.record=result.record;item.warning=null;item.bodyRetry=null;
    }catch(e){item.error='正文重试未完成：'+e.message;}
    finally{this.running=false;this.onChange();}
  }
}
