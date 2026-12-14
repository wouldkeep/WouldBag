import { dialogPage } from './navigation-history.mjs';
function dateText(value){
  if(typeof value!=='string'||!value)return null;
  const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleString():null;
}
export function backupCheckText(state,local,outcome){
  const place=local?'Windows 本地库':'NAS',time=dateText(state?.lastRestoreCheck);
  const latest=time?'最近 '+place+'内建隔离恢复检查：'+time:'尚无 '+place+'内建隔离恢复检查记录';
  if(outcome?.restoreChecked===true)return '本次 '+place+'备份已通过内建隔离恢复检查'+(time?'。已知检查时间：'+time:'（时间未提供）');
  if(outcome?.restoreChecked===false)return '本次未新增内建隔离恢复检查。'+latest;
  return outcome?'本次响应未说明是否执行内建隔离恢复检查。'+latest:latest;
}
export async function openBackupSettings({h,button,dialog,request,local}){
  const reopen=()=>openBackupSettings({h,button,dialog,request,local});
  let state;
  try{state=await request('/status');}
  catch{dialogPage(dialog,'backup','备份与恢复状态',reopen,h('p',{class:'error',role:'alert'},'备份状态读取失败，请重新打开本页核对。'));return;}
  const place=local?'Windows 本地库':'NAS',last=dateText(state?.lastBackup);
  const result=h('p',{role:'status',class:'muted'},last?'最近 '+place+'备份：'+last:'尚未生成 '+place+'备份');
  const restore=h('p',{class:'muted','data-backup-restore-status':''},backupCheckText(state,local));
  const start=button('立即生成完整备份',async()=>{
    start.disabled=true;result.classList.remove('error');result.textContent='正在生成并校验备份…';
    try{
      const outcome=await request('/backups',{method:'POST',data:{},timeout:120000});
      if(!outcome||typeof outcome!=='object'||Array.isArray(outcome))throw Error('服务未返回可核对的备份结果');
      result.textContent=place+'备份已生成'+(typeof outcome.snapshot==='string'&&outcome.snapshot?'：'+outcome.snapshot:'（响应未提供快照标识）');
      // Keep the operation's confirmed facts if the following read fails.
      restore.textContent=backupCheckText(null,local,outcome);
      try{state=await request('/status');restore.textContent=backupCheckText(state,local,outcome);}
      catch{restore.textContent+='。历史状态刷新失败，请重新打开本页核对。';}
    }catch{
      result.classList.add('error');result.textContent='本次备份结果未确认，请重新打开本页核对状态，避免重复操作。';
      restore.textContent=backupCheckText(state,local)+'。本次检查结果未确认。';
    }finally{start.disabled=false;}
  },'primary');
  dialogPage(dialog,'backup','备份与恢复状态',reopen,result,restore,
    h('p',{class:'muted'},'完整备份包含数据库、修改历史和原件；结构化 JSON 导出不含原件与历史。内建隔离恢复检查不代表独立设备备份已验证。另存到独立设备后再校验，才形成独立备份。'),start);
}
