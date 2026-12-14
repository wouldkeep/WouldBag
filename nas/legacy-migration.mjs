import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {must,owner,sha,verifyBackup} from './core.mjs';
import {planWouldbagBytes,applyMigration} from './migration.mjs';
import { MAX_TAGS } from './web/tag-limit.mjs';

export const LEGACY_LIMITS=Object.freeze({bytes:2*1024*1024,records:500,ttlMs:5*60*1000});
export class LegacyMigration {
 constructor({lib,authorize,backupRoot,backup,verify=verifyBackup,clock=Date.now}){
  this.lib=lib;this.authorize=authorize;this.backupRoot=backupRoot;
  this.backup=backup||((path)=>lib.backupTo(path));this.verify=verify;this.clock=clock;this.plans=new Map();this.busy=false;
 }
 automationGate(){must(!JSON.parse(this.lib.setting('rules')||'{}').autoSummary,'LEGACY_AUTOMATION','迁移候选拒绝自动摘要规则，避免导入触发模型任务',409);}
 identity(){return {workspaceId:this.lib.setting('workspaceId'),generation:this.lib.setting('recoveryGeneration')};}
 actor(){const actor=this.authorize();owner(actor);this.automationGate();return actor;}
 principal(actor){return actor.principalId||actor.id;}
 stamp(){
  // Same-connection writes do not change PRAGMA data_version. Bind actual mutable rows.
  const db=this.lib.db;
  return sha(JSON.stringify({entries:db.prepare('SELECT id,revision,record FROM entries ORDER BY id').all(),revisions:db.prepare('SELECT entry_id,revision,record FROM revisions ORDER BY entry_id,revision').all(),imports:db.prepare('SELECT * FROM imports ORDER BY source_key').all(),assets:db.prepare('SELECT hash,size FROM assets ORDER BY hash').all(),proposals:db.prepare('SELECT id,state,data FROM proposals ORDER BY id').all(),rules:this.lib.setting('rules')||null}));
 }
 async preview(text){
  const actor=this.actor(),identity=this.identity(),stamp=this.stamp();
  must(typeof text==='string'&&Buffer.byteLength(text)<=LEGACY_LIMITS.bytes,'LEGACY_SIZE','候选仅接受不超过 2 MiB 的完整 V2 JSON 包',413);
  let pack;try{pack=JSON.parse(text);}catch{must(false,'LEGACY_FORMAT','不是有效 JSON 完整备份');}
  must(pack?.format==='WOULDBAG_COMPLETE_BACKUP_V2'&&pack.schemaVersion===2,'LEGACY_FORMAT','仅支持 WOULDBAG_COMPLETE_BACKUP_V2，不接受裸旧数据或数据库');
  must(Array.isArray(pack.payload?.records)&&Array.isArray(pack.payload?.projects)&&Array.isArray(pack.originals)&&pack.originals.length<=LEGACY_LIMITS.records&&pack.payload.records.length+pack.payload.projects.length<=LEGACY_LIMITS.records,'LEGACY_COUNT','候选最多接受 500 条项目与资料');
  const ids=pack.payload.records.map(r=>r.filename),projects=pack.payload.projects.map(p=>p.id);
  must(ids.every(x=>typeof x==='string'&&/^SOURCE-[a-f0-9]{24,64}\.md$/.test(x))&&new Set(ids).size===ids.length&&projects.every(x=>typeof x==='string'&&x.length>0)&&new Set(projects).size===projects.length,'LEGACY_IDS','旧标识无效或重复');
  must(pack.payload.records.every(r=>{const p=pack.payload.recordProjects?.[r.filename]||r.project;return !p||projects.includes(p);}), 'LEGACY_PROJECT', '旧包引用了未提供的项目，停止迁移以免丢失归属');
  const plan=await planWouldbagBytes(Buffer.from(text),'selected-complete-backup.json');
  const fresh=this.actor();must(this.principal(fresh)===this.principal(actor),'LEGACY_ACTOR','授权主体已变化',409);
  must(JSON.stringify(this.identity())===JSON.stringify(identity)&&this.stamp()===stamp,'LEGACY_STALE','资料库已变化，请重新预览',409);
  for(const [id,p]of this.plans)if(p.expires<=this.clock())this.plans.delete(id);
  while(this.plans.size>=4)this.plans.delete(this.plans.keys().next().value);
  const id=randomUUID(),expires=this.clock()+LEGACY_LIMITS.ttlMs,principal=this.principal(actor);
  this.plans.set(id,{plan,identity,stamp,expires,principal});
  return {id,sourceSha256:plan.sourceSha256,...identity,expiresAt:new Date(expires).toISOString(),targetStateDir:this.lib.stateDir,entries:plan.entries.length,originals:plan.assets.length,missingOriginals:plan.entries.filter(r=>r.input.provenance?.missingOriginal).length,warnings:['仅导入到当前候选库，不切换旧库；源备份文件始终保留。',`映射编辑标题/正文/笔记/作者/DOI/来源网址、项目关系和已提供原件；year 不成为新字段，原编辑字段版本化保留在 provenance.legacyEdits。标签界面最多取前 ${MAX_TAGS} 个，完整旧标签保留在来源记录。不是无损迁移，云端数据不在此包内。`,'缺原件只标记缺失，不自动找回；冲突内容留为待审提案，不覆盖当前记录。'],limits:LEGACY_LIMITS};
 }
 checked(id){
  const actor=this.actor(),p=this.plans.get(id);
  must(p&&p.expires>this.clock(),'LEGACY_EXPIRED','预览已过期，请重新选择文件',409);
  must(p.principal===this.principal(actor),'LEGACY_ACTOR','预览不属于当前授权主体',403);
  must(JSON.stringify(p.identity)===JSON.stringify(this.identity()),'LEGACY_GENERATION','资料库身份或恢复代次已变化，请重新预览',409);
  return p;
 }
 key(p){return 'legacy-v2:'+p.identity.workspaceId+':'+p.identity.generation+':'+p.plan.sourceSha256;}
 replay(p){const row=this.lib.db.prepare('SELECT response FROM operations WHERE actor=? AND key=?').get(p.principal,this.key(p));return row?{...JSON.parse(row.response),replayed:true}:null;}
 cancel(id){this.actor();this.plans.delete(id);return {cancelled:true};}
 async apply({id,confirmed,sourceSha256}={}){
  const p=this.checked(id);
  must(confirmed===true&&sourceSha256===p.plan.sourceSha256,'LEGACY_CONFIRM','请先核对预览并明确确认');
  const replay=this.replay(p);if(replay)return replay;
  must(!this.busy,'LEGACY_BUSY','已有迁移正在核对，请勿重复提交',409);
  must(this.stamp()===p.stamp,'LEGACY_STALE','预览后资料库已变化，请重新预览',409);
  this.busy=true;
  try{
   const backupPath=join(this.backupRoot,'before-'+randomUUID());
   await this.backup(backupPath);this.verify(backupPath);
   // Authorization and CAS are checked again INSIDE the existing metadata transaction.
   await applyMigration(this.lib,p.plan,{beforeWrite:()=>{this.checked(id);must(this.stamp()===p.stamp,'LEGACY_STALE','备份期间资料库已变化，请重新预览',409);},afterWrite:counts=>{
    const receipt={...counts,backupPath,backupVerified:true,sourceSha256:p.plan.sourceSha256,...p.identity,replayed:false};
    this.lib.db.prepare('INSERT INTO operations(actor,key,request_hash,response) VALUES(?,?,?,?)').run(p.principal,this.key(p),p.plan.sourceSha256,JSON.stringify(receipt));
   }});
   const receipt=this.replay(p);must(receipt,'LEGACY_RECEIPT_UNKNOWN','提交回执未确认，请重新预览核对',409);return {...receipt,replayed:false};
  }finally{this.busy=false;}
 }
}
