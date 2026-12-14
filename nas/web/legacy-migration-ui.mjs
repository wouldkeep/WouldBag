export function openLegacyMigration({h,button,dialog,invoke,onDone}){
 let selected=null,preview=null,busy=false,closed=false,epoch=0;
 const rpc=(operation,args)=>invoke('local_workspace',{operation,args});
 const status=h('p',{role:'status'},'仅在独立候选库验证。选择旧版完整 V2 JSON 包，源包不会被移动或回收。');
 const details=h('div',{}),file=h('input',{type:'file',accept:'.json,application/json','aria-label':'旧版完整 V2 备份文件'});
 const enable=()=>{read.disabled=busy||!selected;apply.disabled=busy||!preview;file.disabled=busy;};
 const invalidate=()=>{epoch++;const old=preview;preview=null;details.replaceChildren();if(old)rpc('legacy.cancel',{id:old.id}).catch(()=>{});};
 file.addEventListener('change',()=>{invalidate();selected=file.files?.[0]||null;status.textContent=selected?'已选择 '+selected.name+'。先预览，不会自动导入。':'未选择文件。';enable();});
 const read=button('预览迁移',async()=>{
  if(busy||!selected)return;
  invalidate();const ticket=epoch,chosen=selected;busy=true;enable();
  try{
   if(chosen.size>2*1024*1024)throw Error('本候选仅接受不超过 2 MiB 的 JSON 包。');
   const result=await rpc('legacy.preview',{text:await chosen.text()});
   if(closed||ticket!==epoch){await rpc('legacy.cancel',{id:result.id});return;}
   preview=result;status.textContent='预览完成，尚未写入。请核对目的库与缺原件数。';
   details.replaceChildren(h('p',{},'目的库：'+result.targetStateDir),h('p',{},'workspace：'+result.workspaceId+' / generation：'+result.generation),h('p',{},'源包 SHA256：'+result.sourceSha256),h('p',{},'项目与资料 '+result.entries+' 条；提供原件 '+result.originals+' 个；缺原件 '+result.missingOriginals+' 条。'),...result.warnings.map(w=>h('p',{class:'muted'},w)),h('p',{},'确认后先创建并校验当前库备份，再导入；同包重放不重复新增。预览 5 分钟有效。'));
  }catch(e){if(!closed)status.textContent='预览未完成：'+(e.message||String(e));}
  finally{busy=false;enable();}
 });
 const apply=button('确认备份并导入当前候选库',async()=>{
  if(busy||!preview)return;
  const pending=preview;busy=true;enable();status.textContent='正在备份并校验，之后才写入。请勿重复提交；关闭窗口不保证中止已经开始的操作。';
  try{
   const result=await rpc('legacy.apply',{id:pending.id,sourceSha256:pending.sourceSha256,confirmed:true});
   if(closed)return;
   preview=null;
   status.textContent=legacyMigrationResultText(result);
   await onDone?.();
  }catch(e){if(!closed)status.textContent='本次结果未确认或被拒绝：'+(e.message||String(e))+'。请重新选择同一源包预览核对，不要假定已成功。';preview=null;}
  finally{busy=false;enable();}
 },'primary');
 const cancel=button('取消并关闭',()=>{if(!busy)dialog.dismiss ? dialog.dismiss() : document.querySelector('#dialog').close();});
 dialog('导入旧版完整备份 · 本地候选',status,file,read,details,apply,cancel);
 dialog.guard?.({busy:()=>busy,protected:true});
 const panel=document.querySelector('#dialog');
 const close=()=>{if(closed)return;closed=true;epoch++;if(preview&&!busy)rpc('legacy.cancel',{id:preview.id}).catch(()=>{});panel.removeEventListener('close',close);panel.removeEventListener('wouldbag-dialog-change',close);};
 panel.addEventListener('close',close);panel.addEventListener('wouldbag-dialog-change',close);enable();
}

export function legacyOriginalWarning(record){return record?.provenance?.missingOriginal?'缺少原件：旧版备份未包含此文件，当前仅保留条目和正文；不会自动找回原件。':'';}
export function legacyMigrationResultText(result){
 const backup=' 备份已校验：'+result.backupPath+'。源备份保留。';
 return result.replayed?'此前同源已完成，本次新增 0，未重复写入。首次导入新增 '+result.added+'、跳过 '+result.skipped+'、保留冲突 '+result.conflicts+'。'+backup:'导入完成。 新增 '+result.added+'、跳过 '+result.skipped+'、保留冲突 '+result.conflicts+'。'+backup;
}
