import {receiptMetadata,checkedReceipt} from './delivery-receipt.mjs';
import {usePreparedRecord} from './prepared-evidence.mjs';
import {assertDescriptionChecks,preparedDeliveryId,preparedDescription} from './delivery-status-evidence.mjs';
import {hashFileSync} from './chunked-files.mjs';
import {assertPlainDirectory,readConfinedFile} from './safe-object.mjs';
import {mkdirSync,readFileSync,writeFileSync,existsSync,renameSync,unlinkSync,openSync,closeSync,fsyncSync,statfsSync} from 'node:fs';
import {join} from 'node:path';
import {must,owner,uuid,now,sha,Fault} from './core.mjs';
import {parseDeliveryManifest,DELIVERY_LIMITS} from './delivery-manifest.mjs';
export function migrateDeliveries(lib){lib.db.exec(`
 CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY,source TEXT NOT NULL,delivery_key TEXT NOT NULL,manifest_hash TEXT NOT NULL,manifest BLOB NOT NULL,principal TEXT NOT NULL,project_id TEXT NOT NULL REFERENCES entries(id),version_id TEXT NOT NULL REFERENCES research_versions(id),state TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(source,delivery_key));
 CREATE TABLE IF NOT EXISTS delivery_members(delivery_id TEXT NOT NULL REFERENCES deliveries(id),path TEXT NOT NULL,entry_id TEXT NOT NULL,revision INTEGER NOT NULL,asset_hash TEXT NOT NULL REFERENCES assets(hash),data TEXT NOT NULL,PRIMARY KEY(delivery_id,path),FOREIGN KEY(entry_id,revision) REFERENCES revisions(entry_id,revision));
 CREATE TABLE IF NOT EXISTS delivery_receipts(delivery_id TEXT PRIMARY KEY REFERENCES deliveries(id),receipt BLOB NOT NULL,receipt_hash TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS delivery_attempts(id TEXT PRIMARY KEY,delivery_id TEXT NOT NULL REFERENCES deliveries(id),at TEXT NOT NULL,outcome TEXT NOT NULL,data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS delivery_project ON deliveries(project_id,created_at);
`);}
const principal=a=>a.principalId||a.id;
export class Deliveries{
 constructor(lib){this.lib=lib;this.db=lib.db;this.staging=join(lib.stateDir,'delivery-staging');mkdirSync(this.staging,{recursive:true,mode:0o700});this.fault=null;}
 atomic(fn){return this.db.isTransaction?fn():this.lib.transaction(fn);}
 epoch(m){must(m.workspaceId===this.lib.setting('workspaceId'),'WORKSPACE_MISMATCH','Wrong logical library',409);must(m.expectedRecoveryGeneration===this.lib.setting('recoveryGeneration'),'RECOVERY_CHANGED','Recovery changed; reconcile before delivery',409);}
 project(actor,id,write=false){must(actor.role==='owner'||actor.role==='agent','FORBIDDEN','Owner or project agent required',403);const p=this.lib.get(actor,id);must(p.kind==='project','INVALID_PROJECT','Project required');if(write||actor.role==='agent')must(!p.deletedAt,'SOURCE_WITHDRAWN','Project withdrawn',409);return p;}
 row(actor,id){const r=this.db.prepare('SELECT * FROM deliveries WHERE id=?').get(id);must(r,'NOT_FOUND','Delivery not found',404);this.project(actor,r.project_id);must(actor.role==='owner'||r.principal===principal(actor),'FORBIDDEN','Delivery belongs to another principal',403);return r;}
 parsed(r){return parseDeliveryManifest(r.manifest,r.manifest_hash);}
 contextMetadata(actor,m){this.epoch(m);this.project(actor,m.projectId,true);const s=this.lib.research.stage(actor,m.stageId),v=this.lib.research.base(actor,m.versionId);must(s.projectId===m.projectId&&!s.deletedAt&&v.projectId===m.projectId&&v.stageId===m.stageId&&!v.deletedAt,'INVALID_DELIVERY_CONTEXT','Project/stage/version context mismatch',409);must(v.state==='draft','VERSION_FROZEN','Delivery must target a draft',409);must(v.revision===m.expectedVersionRevision,'REVISION_CONFLICT','Draft changed; reconcile delivery',409);for(const i of m.inputs||[])this.lib.research.checkedMetadata(actor,i,{latest:i.policy==='latest'});return v;}
 context(actor,m){const v=this.contextMetadata(actor,m);for(const i of m.inputs||[])this.lib.research.checked(actor,i,{latest:i.policy==='latest'});return v;}
 prepareContext(actor,m){
  const v=this.contextMetadata(actor,m);
  // Keep exact current/history authorization, withdrawal, reference hashes and
  // latest-policy checks. Only this prepare path substitutes bounded object
  // verification; generic Research.checked and legacy direct commit stay intact.
  for(const ref of m.inputs||[]){
   const record=this.lib.research.checkedMetadata(actor,ref,{latest:ref.policy==='latest'});
   if(usePreparedRecord(this.lib,record))continue;
   for(const hash of record.assets||[]){
    const asset=this.db.prepare('SELECT size FROM assets WHERE hash=?').get(hash);
    must(asset&&existsSync(join(this.lib.objectsDir,hash)),'SOURCE_OBJECT_MISSING','Required object is missing',409);
    let proof;
    try{proof=hashFileSync(this.lib.objectsDir,hash);}
    catch(error){if(['OBJECT_PATH_UNSAFE','FILE_CHANGED'].includes(error.code))throw new Fault('SOURCE_OBJECT_UNSAFE','Source object path or identity changed',409);throw error;}
    must(proof.size===asset.size&&proof.sha256===hash,'SOURCE_OBJECT_CORRUPT','Required object failed SHA256 check',409);
   }
  }
  return v;
 }
 attempt(id,outcome,data={}){this.db.prepare('INSERT INTO delivery_attempts VALUES(?,?,?,?,?)').run(uuid(),id,now(),outcome,JSON.stringify(data));}
 objectPath(id,hash){return join(this.staging,id,hash);}
 bytes(actor,r,obj){
  assertPlainDirectory(this.staging,{code:'DELIVERY_PATH_UNSAFE'});const p=this.objectPath(r.id,obj.hash);let b;
  if(existsSync(p))b=readConfinedFile(this.staging,join(r.id,obj.hash),{code:'DELIVERY_PATH_UNSAFE',maxBytes:DELIVERY_LIMITS.fileBytes});else{try{b=this.lib.asset(actor,obj.hash).bytes;}catch(e){throw new Fault('DELIVERY_OBJECT_MISSING','Required object not available',409);}}
  must(b.length===obj.size&&sha(b)===obj.hash,'DELIVERY_OBJECT_CORRUPT','Object bytes failed verification',422);return b;
 }
 verifyAvailable(actor,r,obj,checks){
  assertDescriptionChecks(checks);checks?.directory(this.staging);
  assertPlainDirectory(this.staging,{code:'DELIVERY_PATH_UNSAFE'});let proof;
  if((checks?.exists||existsSync)(this.objectPath(r.id,obj.hash))){
   // A damaged/linked staged object remains missing; do not hide it by falling
   // back to a valid canonical object with the same requested digest.
   proof=(checks?.hashFile||hashFileSync)(this.staging,join(r.id,obj.hash),{maxBytes:DELIVERY_LIMITS.fileBytes});
  }else{
   try{
    // Preserve asset() authorization before examining canonical payload bytes.
    this.lib.assetMetadata(actor,obj.hash);
    proof=(checks?.hashFile||hashFileSync)(this.lib.objectsDir,obj.hash,{maxBytes:DELIVERY_LIMITS.fileBytes});
    must(proof.sha256===obj.hash,'OBJECT_CORRUPT','Original verification failed',500);
   }catch{throw new Fault('DELIVERY_OBJECT_MISSING','Required object not available',409);}
  }
  must(proof.size===obj.size&&proof.sha256===obj.hash,'DELIVERY_OBJECT_CORRUPT','Object bytes failed verification',422);
 }
 missing(actor,r,p,checks){return p.objects.filter(obj=>{try{this.verifyAvailable(actor,r,obj,checks);return false;}catch{return true;}});}
 prepare(actor,bytes,hash){
  const p=parseDeliveryManifest(bytes,hash),m=p.manifest;this.epoch(m);this.project(actor,m.projectId,true);
  return this.atomic(()=>{
   const old=this.db.prepare('SELECT * FROM deliveries WHERE source=? AND delivery_key=?').get(m.source,m.deliveryId);
   if(old){this.row(actor,old.id);must(old.manifest_hash===p.hash,'DELIVERY_IDEMPOTENCY_MISMATCH','Same delivery identity has different bytes',409);this.attempt(old.id,'prepare_replay');return this.describe(actor,old.id);}
   this.prepareContext(actor,m);const pending=this.db.prepare("SELECT manifest FROM deliveries WHERE state IN ('receiving','needs_reconciliation')").all();const reserved=pending.reduce((n,r)=>n+parseDeliveryManifest(r.manifest).totalBytes,0),disk=this.capacityProbe?this.capacityProbe():Number(statfsSync(this.staging).bavail)*Number(statfsSync(this.staging).bsize);must(pending.length<16&&reserved+p.totalBytes<=512*1024*1024&&disk>=p.totalBytes+128*1024*1024,'DELIVERY_CAPACITY','Receiver staging capacity unavailable',429);
   const id=preparedDeliveryId(this.lib,p.hash)||uuid();this.db.prepare('INSERT INTO deliveries VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,m.source,m.deliveryId,p.hash,p.bytes,principal(actor),m.projectId,m.versionId,'receiving',now());this.attempt(id,'prepared',{manifestHash:p.hash});return this.describe(actor,id);
  });
 }
 describe(actor,id){const r=this.row(actor,id),p=this.parsed(r);return preparedDescription(this.lib,actor,r,p)||this.describeRow(actor,r,p);}
 describeRow(actor,r,p,checks){assertDescriptionChecks(checks);const id=r.id;if(r.state==='committed')return {id,state:r.state,manifestSha256:r.manifest_hash,...(checks?checkedReceipt(this.lib,actor,id,checks):this.receipt(actor,id))};return {id,state:r.state,manifestSha256:r.manifest_hash,workspaceId:this.lib.setting('workspaceId'),recoveryGeneration:this.lib.setting('recoveryGeneration'),requiresReconciliation:r.state==='needs_reconciliation'||p.manifest.expectedRecoveryGeneration!==this.lib.setting('recoveryGeneration'),missingObjects:this.missing(actor,r,p,checks)};}
 lookup(actor,source,key){const r=this.db.prepare('SELECT id FROM deliveries WHERE source=? AND delivery_key=?').get(source,key);must(r,'NOT_FOUND','Delivery not found',404);return this.describe(actor,r.id);}
 uploadAuthorization(actor,id,hash){const r=this.row(actor,id),p=this.parsed(r);this.epoch(p.manifest);must(r.state==='receiving','DELIVERY_NOT_RECEIVING','Delivery cannot accept bytes',409);const obj=p.objects.find(o=>o.hash===hash);must(obj,'INVALID_DELIVERY_OBJECT','Object not declared in manifest');return {r,obj};}
 putObject(actor,id,hash,bytes){
  const {r,obj}=this.uploadAuthorization(actor,id,hash);must(bytes.length<=DELIVERY_LIMITS.fileBytes&&bytes.length===obj.size&&sha(bytes)===hash,'DELIVERY_HASH_MISMATCH','Uploaded bytes do not match manifest',422);
  assertPlainDirectory(this.staging,{code:'DELIVERY_PATH_UNSAFE'});const folder=join(this.staging,r.id);mkdirSync(folder,{recursive:true,mode:0o700});assertPlainDirectory(folder,{code:'DELIVERY_PATH_UNSAFE'});const path=this.objectPath(r.id,hash);
  if(existsSync(path)){must(sha(readConfinedFile(folder,hash,{code:'DELIVERY_PATH_UNSAFE',maxBytes:DELIVERY_LIMITS.fileBytes}))===hash,'DELIVERY_OBJECT_CORRUPT','Existing staged object corrupt',422);return {stored:true,hash,replayed:true};}
  const temp=join(folder,'.writing-'+uuid()),fd=openSync(temp,'wx',0o600);try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
  try{renameSync(temp,path);}catch(e){if(existsSync(path)&&sha(readConfinedFile(folder,hash,{code:'DELIVERY_PATH_UNSAFE',maxBytes:DELIVERY_LIMITS.fileBytes}))===hash)unlinkSync(temp);else throw e;}
  this.attempt(id,'object_verified',{hash,size:bytes.length});return {stored:true,hash,size:bytes.length};
 }
 commitAuthorization(actor,id,hash){const r=this.row(actor,id),p=this.parsed(r);must(hash===r.manifest_hash,'MANIFEST_HASH_MISMATCH','Commit manifest mismatch',409);this.epoch(p.manifest);if(r.state!=='committed'){must(r.state==='receiving','DELIVERY_RECONCILIATION_REQUIRED','Delivery needs reconciliation',409);this.context(actor,p.manifest);}return {r,p};}
 commit(actor,id,hash){
  const result=this.atomic(()=>{
   const {r,p}=this.commitAuthorization(actor,id,hash),m=p.manifest;if(r.state==='committed')return this.receipt(actor,id);
   const v=this.lib.research.version(actor,m.versionId),oldInputs=new Map(v.inputs.map(i=>[i.entryId,i]));
   for(const i of m.inputs||[]){const old=oldInputs.get(i.entryId);must(!old||old.revision===i.revision&&old.policy===i.policy,'DELIVERY_INPUT_CONFLICT','Existing fixed input differs',409);oldInputs.set(i.entryId,i);}
   for(const obj of p.objects)this.bytes(actor,r,obj);
   const members=[];
   for(const f of m.files){
    const bytes=this.bytes(actor,r,{hash:f.sha256,size:f.size});this.lib.putAsset(actor,bytes,f.name,f.mime,f.sha256);
    let body='';if((f.mime.startsWith('text/')||f.mime==='application/json')&&f.size<=1000000){try{body=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{}}
    const kind=f.kind||'resource',entry=this.lib.create(actor,{kind,type:kind==='resource'?'reference':kind==='output'?'output':'note',title:f.title||f.name,body,lifecycle:'raw',projectIds:[m.projectId],assets:[f.sha256],sources:(m.inputs||[]).map(i=>({id:i.entryId,revision:i.revision})),provenance:{deliveryId:id,deliverySource:m.source,sourceDeliveryId:m.deliveryId,manifestSha256:p.hash,logicalPath:f.path,originalName:f.name,event:m.event,verificationSource:'agent_declared',parseStatus:body?'utf8_extracted':'not_extracted'}});
    const member={path:f.path,name:f.name,entryId:entry.id,revision:entry.revision,recordHash:sha(JSON.stringify(entry)),assetHash:f.sha256,size:f.size,role:f.role};members.push(member);this.db.prepare('INSERT INTO delivery_members VALUES(?,?,?,?,?,?)').run(id,f.path,entry.id,entry.revision,f.sha256,JSON.stringify(member));
    this.fault?.('after_member',member);
   }
   const version=this.lib.research.select(actor,m.versionId,{baseRevision:m.expectedVersionRevision,members:[...v.members,...members.map(i=>({entryId:i.entryId,revision:i.revision,role:i.role}))],inputs:[...oldInputs.values()]});
   const jobId=uuid(),job={id:jobId,kind:'classification',route:'local',query:'Classify archived delivery '+m.deliveryId,deliveryId:id,sourcePolicy:'pinned',recoveryGeneration:this.lib.setting('recoveryGeneration'),sourceRefs:members.map(i=>({id:i.entryId,revision:i.revision,assetHashes:[i.assetHash],recordHash:sha(JSON.stringify(this.lib.raw(i.entryId,i.revision)))})),actorId:actor.id,sourceActor:{id:actor.id,role:actor.role,projects:actor.projects||[],principalId:actor.principalId},createdAt:now(),attempts:0,result:null,reason:'classifier_not_configured'};
   this.db.prepare('INSERT INTO jobs(id,state,data) VALUES(?,?,?)').run(jobId,'awaiting_classifier',JSON.stringify(job));
   const receipt={format:'WOULDBAG_DELIVERY_RECEIPT_V1',id:uuid(),deliveryId:id,source:m.source,sourceDeliveryId:m.deliveryId,manifestSha256:p.hash,workspaceId:m.workspaceId,recoveryGeneration:m.expectedRecoveryGeneration,projectId:m.projectId,stageId:m.stageId,versionId:m.versionId,versionRevision:version.revision,status:'archived',archivalVerification:'sha256',members,classificationJobId:jobId,committedAt:now()};
   const raw=Buffer.from(JSON.stringify(receipt),'utf8');this.fault?.('before_receipt',receipt);this.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?)').run(id,raw,sha(raw),receipt.committedAt);this.db.prepare("UPDATE deliveries SET state='committed' WHERE id=?").run(id);this.attempt(id,'committed',{receiptSha256:sha(raw)});return this.receipt(actor,id);
  });return result;
 }
 receiptMetadata(actor,id){return receiptMetadata(this.lib,actor,id);}
 receipt(actor,id){return checkedReceipt(this.lib,actor,id);}
 list(actor,projectId){this.project(actor,projectId);return this.db.prepare('SELECT id,source,delivery_key FROM deliveries WHERE project_id=? ORDER BY created_at').all(projectId).map(r=>{try{const v=this.describe(actor,r.id);return {id:r.id,source:r.source,sourceDeliveryId:r.delivery_key,state:v.state,manifestSha256:v.manifestSha256,receipt:v.receipt,classificationState:v.classificationState,requiresReconciliation:v.requiresReconciliation};}catch(e){if(e.status===403||e.status===404)return null;throw e;}}).filter(Boolean);}
 classificationFailure(actor,id,input){
  return this.atomic(()=>{
   must(actor.role==='owner'||actor.role==='worker','FORBIDDEN','Classifier worker required',403);const rr=this.db.prepare('SELECT receipt FROM delivery_receipts WHERE delivery_id=?').get(id);must(rr,'NOT_FOUND','Archived delivery not found',404);const receipt=JSON.parse(Buffer.from(rr.receipt).toString('utf8'));must(receipt.recoveryGeneration===this.lib.setting('recoveryGeneration'),'RECOVERY_CHANGED','Classifier work belongs to old recovery',409);
   if(actor.role==='worker'){must(actor.workerRoutes?.includes('local')&&(!actor.jobIds?.length||actor.jobIds.includes(receipt.classificationJobId)),'FORBIDDEN','Worker job scope mismatch',403);}
   must(['CLASSIFIER_UNAVAILABLE','CLASSIFIER_FAILED','CLASSIFIER_TIMEOUT'].includes(input.code),'INVALID_CLASSIFICATION_FAILURE','Allowlisted classifier failure required');const row=this.db.prepare('SELECT data,state FROM jobs WHERE id=?').get(receipt.classificationJobId);must(row&&['awaiting_classifier','classification_failed'].includes(row.state),'INVALID_CLASSIFICATION_STATE','Classifier state changed',409);const job=JSON.parse(row.data);job.attempts++;job.failureCode=input.code;job.failure='Classification did not complete; archived originals retained';this.db.prepare("UPDATE jobs SET state='classification_failed',data=? WHERE id=?").run(JSON.stringify(job),job.id);return {jobId:job.id,state:'classification_failed',archiveReceiptUnchanged:true};
  });
 }
}
export function verifyDeliveryLedger(db){
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get())return;
 for(const r of db.prepare('SELECT * FROM deliveries').all()){
  const p=parseDeliveryManifest(r.manifest,r.manifest_hash),row=db.prepare('SELECT * FROM delivery_receipts WHERE delivery_id=?').get(r.id);
  must(r.state==='committed'?!!row:!row,'DELIVERY_LEDGER_CORRUPT','Receipt state inconsistent');if(!row)continue;
  const bytes=Buffer.from(row.receipt);must(sha(bytes)===row.receipt_hash,'RECEIPT_CORRUPT','Receipt hash mismatch');const receipt=JSON.parse(bytes.toString('utf8'));
  must(receipt.deliveryId===r.id&&receipt.manifestSha256===p.hash&&receipt.members.length===p.manifest.files.length,'DELIVERY_LEDGER_CORRUPT','Receipt manifest mismatch');
  const links=db.prepare('SELECT * FROM delivery_members WHERE delivery_id=?').all(r.id);must(links.length===receipt.members.length,'DELIVERY_LEDGER_CORRUPT','Delivery members incomplete');
  for(const f of p.manifest.files){const member=receipt.members.find(m=>m.path===f.path&&m.assetHash===f.sha256&&m.size===f.size),link=links.find(m=>m.path===f.path);must(member&&link&&link.entry_id===member.entryId&&link.revision===member.revision&&link.asset_hash===f.sha256,'DELIVERY_LEDGER_CORRUPT','Member reference mismatch');const revision=db.prepare('SELECT record FROM revisions WHERE entry_id=? AND revision=?').get(member.entryId,member.revision);must(revision&&sha(revision.record)===member.recordHash&&JSON.parse(revision.record).assets.includes(f.sha256),'DELIVERY_LEDGER_CORRUPT','Archived history mismatch');}
  must(db.prepare('SELECT 1 FROM jobs WHERE id=?').get(receipt.classificationJobId),'DELIVERY_LEDGER_CORRUPT','Classification queue relation missing');
 }
}
