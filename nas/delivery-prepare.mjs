import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {must,sha,uuid,Fault} from './core.mjs';
import {parseDeliveryManifest} from './delivery-manifest.mjs';
import {newEvidence,captureEvidence,assertActor,assertAllEvidence,withEvidence,closeEvidence} from './prepared-evidence.mjs';
import {captureDescription,assertDescriptionTarget,withDescriptionEvidence,closeDescription} from './delivery-status-evidence.mjs';
const principal=actor=>actor.principalId||actor.id;
function sourceError(error){
 if(error.code==='DELIVERY_OBJECT_CORRUPT')return new Fault('SOURCE_OBJECT_CORRUPT','Required source object failed SHA256 verification',409);
 if(['OBJECT_PATH_UNSAFE','PREPARED_OBJECT_CHANGED'].includes(error.code))return new Fault('SOURCE_OBJECT_UNSAFE','Source object path or identity changed',409);
 return error;
}
function existingDelivery(lib,m){return lib.db.prepare('SELECT * FROM deliveries WHERE source=? AND delivery_key=?').get(m.source,m.deliveryId);}
function checkEvidence(proof){try{assertAllEvidence(proof);}catch(error){throw sourceError(error);}}

// Evidence and exact-record pins remain private to this synchronous invocation.
// No ticket/capacity/proof supplied in HTTP is accepted or returned.
export function prepareDeliveryInputs(lib,token,bytes,hash,request,key){
 must(!lib.db.isTransaction,'PREPARE_IN_TRANSACTION','Input preflight must precede SQL',500);
 const parsed=parseDeliveryManifest(bytes,hash),m=parsed.manifest,d=lib.deliveries,initial=lib.authenticate(token);
 d.epoch(m);d.project(initial,m.projectId,true);
 must(typeof key==='string'&&key.length>=8&&key.length<=180,'IDEMPOTENCY_REQUIRED','Operation needs unique submit id');
 const cached=lib.db.prepare('SELECT 1 FROM operations WHERE actor=? AND key=?').get(principal(initial),key);
 let proof=null,statusProof=null,preflightError=null,statusError=null;const pins=[];
 try{
  // Existing operation and delivery identities intentionally bypass fresh input
  // validation exactly as before. Never load a cached response before live ACL.
  if(!cached&&!existingDelivery(lib,m)){
   try{
    d.contextMetadata(initial,m);proof=newEvidence(lib,initial);
    for(const ref of m.inputs||[]){
     const record=lib.research.checkedMetadata(initial,ref,{latest:ref.policy==='latest'});
     pins.push({...ref,recordHash:sha(JSON.stringify(record)),assetHashes:[...(record.assets||[])]});
     for(const object of record.assets||[]){
      const asset=lib.db.prepare('SELECT size FROM assets WHERE hash=?').get(object);
      must(asset&&existsSync(join(lib.objectsDir,object)),'SOURCE_OBJECT_MISSING','Required source object is missing',409);
      captureEvidence(proof,lib.objectsDir,object,object,asset.size,{canonical:true});
     }
    }
    checkEvidence(proof);
   }catch(error){preflightError=sourceError(error);}
   if(!preflightError)d.fault?.('after_prepare_inputs');
  }
  // Status is not preflighted for an already cached operation. An intervening
  // operation still wins atomically inside once, even if these checks fail.
  if(!cached&&!lib.db.prepare('SELECT 1 FROM operations WHERE actor=? AND key=?').get(principal(initial),key)){
   const current=existingDelivery(lib,m);
   if(current||!preflightError)try{
    let row=current;
    if(row){row=d.row(initial,row.id);must(row.manifest_hash===parsed.hash,'DELIVERY_IDEMPOTENCY_MISMATCH','Same delivery identity has different bytes',409);}
    else row={id:uuid(),source:m.source,delivery_key:m.deliveryId,manifest_hash:parsed.hash,manifest:parsed.bytes,principal:principal(initial),project_id:m.projectId,version_id:m.versionId,state:'receiving'};
    statusProof=captureDescription(lib,initial,row,parsed,{planned:!current});
    d.fault?.('after_prepare_status',{id:row.id,state:row.state});
   }catch(error){statusError=error;}
  }
  const live=()=>{
   const actor=lib.authenticate(token);
   must(actor.id===initial.id&&principal(actor)===principal(initial),'SESSION_CHANGED','Session or principal changed',409);
   d.epoch(m);d.project(actor,m.projectId,true);return actor;
  };
  return lib.once(initial,key,request,()=>{
   const actor=live();
   // An intervening writer may have created the identity while preflight ran.
   // This branch must keep old row/principal/manifest checks and describe rules.
   const current=existingDelivery(lib,m);
   if(current){
    const row=d.row(actor,current.id);must(row.manifest_hash===parsed.hash,'DELIVERY_IDEMPOTENCY_MISMATCH','Same delivery identity has different bytes',409);
    if(statusError)throw statusError;
    assertDescriptionTarget(statusProof,lib,actor,row,parsed.hash);
    return withDescriptionEvidence(lib,statusProof,()=>d.prepare(actor,bytes,hash));
   }
   d.contextMetadata(actor,m);
   if(preflightError)throw preflightError;
   if(statusError)throw statusError;
   must(proof,'PREPARATION_REQUIRED','Fresh input evidence is required',409);
   assertActor(proof,lib,actor);
   for(const pin of pins)lib.research.checkedMetadata(actor,pin,{latest:pin.policy==='latest'});
   checkEvidence(proof);
   assertDescriptionTarget(statusProof,lib,actor,null,parsed.hash);
   try{return withEvidence(lib,proof,()=>withDescriptionEvidence(lib,statusProof,()=>{
    // prepareContext still rechecks exact sources; usePreparedRecord validates
    // object metadata and fixed descriptors instead of reading input bytes.
    const result=d.prepare(actor,bytes,hash);checkEvidence(proof);live();return result;
   }));}catch(error){throw sourceError(error);}
  },live);
 }finally{if(statusProof)closeDescription(statusProof);if(proof)closeEvidence(proof);}
}
