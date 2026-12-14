import {existsSync,renameSync,unlinkSync,statfsSync} from 'node:fs';
import {join} from 'node:path';
import {must,uuid,sha,now,Fault} from './core.mjs';
import {copyCheckedFileSync} from './chunked-files.mjs';
import {newEvidence,captureEvidence,assertAllEvidence,assertActor,withEvidence,prepareBody,preparedBody,registerPreparedAsset,closeEvidence} from './prepared-evidence.mjs';

const unavailableObject=()=>new Fault('DELIVERY_OBJECT_MISSING','Required object not available',409);
function requireFallbackAsset(lib,actor,obj){
 let asset;
 try{asset=lib.assetMetadata(actor,obj.hash);}
 catch(error){if(error.code==='NOT_FOUND')throw unavailableObject();throw error;}
 must(asset.size===obj.size,'DELIVERY_OBJECT_CORRUPT','Existing object size differs from manifest',422);
}

function authorizeMetadata(lib,token,id,hash){
 const actor=lib.authenticate(token),d=lib.deliveries,r=d.row(actor,id),p=d.parsed(r);
 must(hash===r.manifest_hash,'MANIFEST_HASH_MISMATCH','Commit manifest mismatch',409);d.epoch(p.manifest);
 if(r.state!=='committed'){must(r.state==='receiving','DELIVERY_RECONCILIATION_REQUIRED','Delivery needs reconciliation',409);d.contextMetadata(actor,p.manifest);}
 return {actor,r,p};
}
function prepareObjects(lib,actor,r,p,proof){
 const d=lib.deliveries,full=lib.research.versionMetadata(actor,p.manifest.versionId),fallback=[];
 const refs=[...full.members.map(ref=>({ref,latest:false})),...full.inputs.map(ref=>({ref,latest:false})),...(p.manifest.inputs||[]).map(ref=>({ref,latest:ref.policy==='latest'}))];
 for(const {ref,latest} of refs){
  const record=lib.research.checkedMetadata(actor,ref,{latest});
  for(const hash of record.assets||[]){const a=lib.db.prepare('SELECT size FROM assets WHERE hash=?').get(hash);must(a,'SOURCE_OBJECT_MISSING','Required source object metadata missing',409);captureEvidence(proof,lib.objectsDir,hash,hash,a.size,{canonical:true});}
 }
 for(const obj of p.objects){
  const stagedName=join(r.id,obj.hash),staged=existsSync(d.objectPath(r.id,obj.hash));
  if(staged){
   captureEvidence(proof,d.staging,stagedName,obj.hash,obj.size);
   if(!existsSync(join(lib.objectsDir,obj.hash))){
    const disk=statfsSync(lib.objectsDir);must(Number(disk.bavail)*Number(disk.bsize)>=obj.size+128*1024*1024,'DELIVERY_CAPACITY','Object preparation disk reserve unavailable',429);
    const temp='.upload-'+uuid();copyCheckedFileSync(d.staging,stagedName,lib.objectsDir,temp,{sha256:obj.hash,size:obj.size});
    if(existsSync(join(lib.objectsDir,obj.hash))){captureEvidence(proof,lib.objectsDir,obj.hash,obj.hash,obj.size,{canonical:true});unlinkSync(join(lib.objectsDir,temp));}
    else renameSync(join(lib.objectsDir,temp),join(lib.objectsDir,obj.hash));
   }
  }else{
   requireFallbackAsset(lib,actor,obj);fallback.push(obj);
  }
  try{captureEvidence(proof,lib.objectsDir,obj.hash,obj.hash,obj.size,{canonical:true});}
  catch(error){if(!staged&&error.code==='ENOENT')throw unavailableObject();throw error;}
 }
 for(const file of p.manifest.files)prepareBody(proof,file);
 assertAllEvidence(proof);return fallback;
}

// Preserve the original route/key/request hash. No preparation ticket or proof
// crosses HTTP; all evidence belongs to this synchronous server invocation.
export function commitPreparedDelivery(lib,token,id,request,key){
 must(!lib.db.isTransaction,'COMMIT_IN_TRANSACTION','Object preparation must precede SQL',500);
 must(typeof key==='string'&&key.length>=8&&key.length<=180,'IDEMPOTENCY_REQUIRED','Operation needs unique submit id');
 const hash=request.body.manifestSha256,initial=authorizeMetadata(lib,token,id,hash);let proof=null,durable,fallback=[];
 try{
  if(initial.r.state!=='committed'){
   proof=newEvidence(lib,initial.actor);fallback=prepareObjects(lib,initial.actor,initial.r,initial.p,proof);lib.deliveries.fault?.('after_prepare');
  }
  const scope=fn=>proof?withEvidence(lib,proof,fn):fn();
  const precheck=()=>scope(()=>{
   const current=lib.authenticate(token);
   if(proof)assertActor(proof,lib,current);else must(lib.deliveries.row(current,id).state==='committed','PREPARATION_INVALID','Fresh preparation required',409);
   const context=lib.deliveries.commitAuthorization(current,id,hash);
   if(context.r.state!=='committed')for(const obj of fallback)requireFallbackAsset(lib,current,obj);
   if(proof)assertAllEvidence(proof);
  });
  durable=lib.once(initial.actor,key,request,()=>scope(()=>{
   const actor=lib.authenticate(token);if(proof)assertActor(proof,lib,actor);
   const answer=commitMetadata.call(lib.deliveries,actor,id,hash,proof);
   if(proof)assertAllEvidence(proof);lib.authenticate(token);lib.deliveries.fault?.('before_metadata_return');return answer;
  }),precheck);
 }finally{if(proof)closeEvidence(proof);}
 // SQL is already durable. A verification interruption is reconciliation, not
 // rollback or an ambiguous transport/server failure that triggers blind retry.
 try{lib.deliveries.fault?.('after_metadata_commit');return lib.deliveries.receipt(lib.authenticate(token),id);}
 catch(error){
  const actor=lib.authenticate(token);lib.deliveries.row(actor,id); // Never return cached private data after access loss.
  try{lib.deliveries.attempt(id,'post_verification_failed',{code:error.code||'POST_COMMIT_VERIFICATION_FAILED'});}catch{}
  let envelope=durable;try{envelope=lib.deliveries.receiptMetadata(actor,id);}catch{}
  return {...envelope,requiresReconciliation:true,reconciliationReason:error.code||'POST_COMMIT_VERIFICATION_FAILED'};
 }
}

function commitMetadata(actor,id,hash,proof){
  const result=this.atomic(()=>{
   const {r,p}=this.commitAuthorization(actor,id,hash),m=p.manifest;if(r.state==='committed')return this.receiptMetadata(actor,id);
   const v=this.lib.research.version(actor,m.versionId),oldInputs=new Map(v.inputs.map(i=>[i.entryId,i]));
   for(const i of m.inputs||[]){const old=oldInputs.get(i.entryId);must(!old||old.revision===i.revision&&old.policy===i.policy,'DELIVERY_INPUT_CONFLICT','Existing fixed input differs',409);oldInputs.set(i.entryId,i);}
   assertAllEvidence(proof);
   const members=[];
   for(const f of m.files){
    registerPreparedAsset(this.lib,proof,actor,f);
    const body=preparedBody(proof,f);
    const kind=f.kind||'resource',entry=this.lib.create(actor,{kind,type:kind==='resource'?'reference':kind==='output'?'output':'note',title:f.title||f.name,body,lifecycle:'raw',projectIds:[m.projectId],assets:[f.sha256],sources:(m.inputs||[]).map(i=>({id:i.entryId,revision:i.revision})),provenance:{deliveryId:id,deliverySource:m.source,sourceDeliveryId:m.deliveryId,manifestSha256:p.hash,logicalPath:f.path,originalName:f.name,event:m.event,verificationSource:'agent_declared',parseStatus:body?'utf8_extracted':'not_extracted'}});
    const member={path:f.path,name:f.name,entryId:entry.id,revision:entry.revision,recordHash:sha(JSON.stringify(entry)),assetHash:f.sha256,size:f.size,role:f.role};members.push(member);this.db.prepare('INSERT INTO delivery_members VALUES(?,?,?,?,?,?)').run(id,f.path,entry.id,entry.revision,f.sha256,JSON.stringify(member));
    this.fault?.('after_member',member);
   }
   const version=this.lib.research.select(actor,m.versionId,{baseRevision:m.expectedVersionRevision,members:[...v.members,...members.map(i=>({entryId:i.entryId,revision:i.revision,role:i.role}))],inputs:[...oldInputs.values()]});
   const jobId=uuid(),job={id:jobId,kind:'classification',route:'local',query:'Classify archived delivery '+m.deliveryId,deliveryId:id,sourcePolicy:'pinned',recoveryGeneration:this.lib.setting('recoveryGeneration'),sourceRefs:members.map(i=>({id:i.entryId,revision:i.revision,assetHashes:[i.assetHash],recordHash:sha(JSON.stringify(this.lib.raw(i.entryId,i.revision)))})),actorId:actor.id,sourceActor:{id:actor.id,role:actor.role,projects:actor.projects||[],principalId:actor.principalId},createdAt:now(),attempts:0,result:null,reason:'classifier_not_configured'};
   this.db.prepare('INSERT INTO jobs(id,state,data) VALUES(?,?,?)').run(jobId,'awaiting_classifier',JSON.stringify(job));
   const receipt={format:'WOULDBAG_DELIVERY_RECEIPT_V1',id:uuid(),deliveryId:id,source:m.source,sourceDeliveryId:m.deliveryId,manifestSha256:p.hash,workspaceId:m.workspaceId,recoveryGeneration:m.expectedRecoveryGeneration,projectId:m.projectId,stageId:m.stageId,versionId:m.versionId,versionRevision:version.revision,status:'archived',archivalVerification:'sha256',members,classificationJobId:jobId,committedAt:now()};
   const raw=Buffer.from(JSON.stringify(receipt),'utf8');this.fault?.('before_receipt',receipt);this.db.prepare('INSERT INTO delivery_receipts VALUES(?,?,?,?)').run(id,raw,sha(raw),receipt.committedAt);this.db.prepare("UPDATE deliveries SET state='committed' WHERE id=?").run(id);this.attempt(id,'committed',{receiptSha256:sha(raw)});return this.receiptMetadata(actor,id);
  });return result;
 }
