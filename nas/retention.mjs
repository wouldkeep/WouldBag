import { readdirSync, readFileSync, writeFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { verifyBackup, must, sha, now } from './core.mjs';
export function selectRecoveryPoints(snapshots,{daily=30,monthly=12}={}) {
  const days=new Set(),months=new Set(),keep=[];
  for(const s of [...snapshots].sort((a,b)=>b.createdAt.localeCompare(a.createdAt))){
    const day=s.createdAt.slice(0,10),month=s.createdAt.slice(0,7);
    const keepDay=days.size<daily&&!days.has(day),keepMonth=months.size<monthly&&!months.has(month);
    if(keepDay)days.add(day);if(keepMonth)months.add(month);if(keepDay||keepMonth)keep.push(s.name);
  }
  return {keep,eligibleForPrune:snapshots.filter(s=>!keep.includes(s.name)).map(s=>s.name)};
}
export function applyRetention(root,instanceId,{restoreVerified=false}={}){
  must(restoreVerified,'RESTORE_CHECK_REQUIRED','恢复检查通过后才能执行保留策略');
  const base=realpathSync(root),snapshots=[];
  for(const d of readdirSync(base,{withFileTypes:true})){
    if(!d.isDirectory()||d.isSymbolicLink()||!/^\d{4}-\d{2}-\d{2}T[\dTZ.-]+$/.test(d.name))continue;
    const target=join(base,d.name),manifest=join(target,'manifest.json');
    if(!existsSync(manifest))continue;
    const m=JSON.parse(readFileSync(manifest,'utf8'));
    if(['WOULDBAG_BACKUP_V1','WOULDBAG_BACKUP_V2','WOULDBAG_BACKUP_V3','WOULDBAG_BACKUP_V4'].includes(m.format)&&m.instanceId===instanceId)snapshots.push({name:d.name,createdAt:m.createdAt});
  }
  const selected=selectRecoveryPoints(snapshots),pruned=[],held=[];
  for(const name of selected.eligibleForPrune){
    const target=resolve(base,name),rel=relative(base,realpathSync(target));
    must(rel&&!rel.startsWith('..')&&!isAbsolute(rel),'INVALID_BACKUP_PATH','待清理备份不在指定根目录内');
    try{
      const manifest=verifyBackup(target);
      must(manifest.instanceId===instanceId,'WRONG_LIBRARY','备份属于其他知识库');
      const digest=sha(readFileSync(join(target,'manifest.json')));
      rmSync(target,{recursive:true,force:false});
      pruned.push({name,manifestSha256:digest});
    }catch(e){held.push({name,reason:e.code||'verification_failed'});}
  }
  const result={at:now(),daily:30,monthly:12,keep:selected.keep,pruned,held};
  writeFileSync(join(base,'retention-result.json'),JSON.stringify(result,null,2),{mode:0o600});
  return result;
}
