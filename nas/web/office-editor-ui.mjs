import { officeFormat, parseOffice } from './importer/office-document.mjs';

export const isExternallyEditable = name => ['docx', 'xlsx', 'pptx', 'csv'].includes(officeFormat(name));
const maximum = 10 * 1024 * 1024;
const same = (a,b) => !!a && !!b && a.key===b.key;

function encode(bytes) {
  let raw='';
  for(let start=0;start<bytes.length;start+=32768)raw+=String.fromCharCode(...bytes.subarray(start,start+32768));
  return btoa(raw);
}

export function installOfficeEditor({h,button,dialog,closeDialog,notice,invoke,request,readAsset,getContext,getCurrent,openRecord,canRefresh}) {
  let syncing=false;
  const call=(operation,args)=>invoke('local_workspace',{operation,args});
  const ensure=context=>{if(!same(context,getContext()))throw Error('资料库连接已变化，外部工作副本已保留。');};

  async function edit(record) {
    const context=getContext();
    if(!context)throw Error('请在 Windows 版连接目标资料库后编辑。');
    let remote;
    if(context.scope){
      const checkout=await request('/entries/'+encodeURIComponent(record.id)+'/office-edit?revision='+record.revision);
      ensure(context);
      if(checkout.hash!==record.assets[0])throw Error('资料已更新，请打开最新版本。');
      const {blob,name}=await readAsset(record.assets[0],{entryId:record.id,revision:record.revision});
      ensure(context);
      if(blob.size>maximum)throw Error('编辑工作副本上限为 10 MiB。');
      const bytes=encode(new Uint8Array(await blob.arrayBuffer()));
      remote={scope:context.scope,source:{revision:record.revision,hash:record.assets[0],name,bytes}};
    }
    ensure(context);
    const prepared=await invoke('open_office_editor',{id:record.id,revision:record.revision,remote});
    notice(prepared.warning);
  }

  const status=(context,id)=>context.scope?call('office.edit.remoteStatus',{scope:context.scope,id}):call('office.edit.status',{id});

  async function save(context,id,state,asCopy) {
    const file=new File([Uint8Array.from(atob(state.bytes),c=>c.charCodeAt(0))],state.name);
    let body=null;
    try { body=(await parseOffice(file)).text??null; }
    catch { /* The original is independently validated before it is saved. */ }
    ensure(context);
    if(!context.scope)return call('office.edit.commit',{id,hash:state.hash,body,asCopy});
    const data={workspaceId:context.scope.workspaceId,recoveryGeneration:context.scope.recoveryGeneration,baseRevision:state.baseRevision,
      baseHash:state.baseHash,hash:state.hash,bytes:state.bytes,body,asCopy};
    const saved=await request('/entries/'+encodeURIComponent(id)+'/office-edit',{method:'POST',data,timeout:90000});
    if(saved.record?.assets?.[0]!==state.hash || saved.copied!==asCopy || (!asCopy&&saved.record.id!==id))throw Error('NAS 回存结果有待核对。');
    await call('office.edit.remoteSaved',{scope:context.scope,id,receipt:{baseRevision:state.baseRevision,baseHash:state.baseHash,
      hash:state.hash,revision:saved.record.revision,copied:asCopy}});
    return saved;
  }

  function conflict(context,id,state) {
    const preserve=button('另存为新资料',async()=>{
      if(preserve.disabled)return;
      preserve.disabled=true;
      try {
        ensure(context);
        const current=await status(context,id);
        if(!current.changed||current.hash!==state.hash)throw Error('工作副本又有修改，请重新检查。');
        const saved=await save(context,id,current,true);
        closeDialog();
        notice('外部修改已另存为新资料。');
        if(same(context,getContext()))await openRecord(saved.record.id);
      } finally { preserve.disabled=false; }
    },'primary');
    (dialog.protected ?? dialog)('外部修改待处理',h('p',{},'资料库已有新版本。可以保留当前资料，将外部修改另存为新资料。'),
      h('p',{class:'muted'},state.path),preserve,button('稍后处理',closeDialog,'secondary'));
  }

  async function sync(selected=null) {
    if(syncing)return;
    const context=getContext();
    if(!context)return;
    syncing=true;
    try {
      const ids=selected?[selected]:await call('office.edit.list',{scope:context.scope});
      for(const id of ids){
        if(!same(context,getContext()))return;
        let state;
        try{
          state=await status(context,id);
          if(!state.changed){if(selected)notice('暂未检测到工作副本的修改。');continue;}
          const saved=await save(context,id,state,false);
          notice(saved.record.provenance?.parseStatus==='pending'?'外部修改已回存为新版本，正文索引待提取。':'外部修改已回存为新版本。');
          if(same(context,getContext())&&getCurrent()?.id===id&&canRefresh())await openRecord(saved.record.id);
        }catch(error){
          const localConflict=state?.conflict&&/资料库已有其他修改/.test(String(error));
          if(same(context,getContext())&&state&&(error.code==='OFFICE_EDIT_CONFLICT'||localConflict)){
            if(selected)conflict(context,id,state);
            else notice('发现外部编辑冲突。工作副本已保留，请打开资料并点「检查外部修改」。',true);
          }else if(same(context,getContext()))notice('外部工作副本待回存：'+(error.message??error),true);
        }
      }
    }catch(error){if(selected)notice(error.message??String(error),true);}
    finally{syncing=false;}
  }

  function controls(record,{historical=false}={}) {
    const enabled=!!getContext()&&!historical&&!record.deletedAt&&record.assets.length===1;
    const open=button('用默认应用编辑',()=>edit(record));
    const check=button('检查外部修改',()=>sync(record.id));
    open.disabled=check.disabled=!enabled;
    return [open,check];
  }

  window.addEventListener('focus',()=>sync());
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)sync();});
  return {controls,sync};
}
