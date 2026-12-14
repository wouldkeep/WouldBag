import * as fs from 'node:fs';
import {join,dirname,basename} from 'node:path';
import {owner,must,uuid,Fault} from './core.mjs';
import {openConfinedFile,assertPlainDirectory} from './safe-object.mjs';
import {copyCheckedFileSync} from './chunked-files.mjs';
import {dataImportMime} from './web/import-data-formats.mjs';
import {newEvidence,captureEvidence,assertActor,assertAllEvidence,withEvidence,registerPreparedAsset,closeEvidence} from './prepared-evidence.mjs';
const managers=new WeakMap(),tickets=new WeakMap();
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
const filePin=t=>JSON.stringify([t.path,t.hash,t.size,t.mtime,t.dev,t.ino]);
export function configureManagedStorage(manager,{authorize,fault}={}){
 must(authorize===undefined||typeof authorize==='function','INVALID_MANAGED_AUTH','Trusted backend authorizer required');
 must(fault===undefined||typeof fault==='function','INVALID_MANAGED_FAULT','Trusted backend hook required');managers.set(manager,{authorize,fault});
}
export function liveManagedActor(manager,actor){const authorize=managers.get(manager)?.authorize,current=authorize?authorize():actor;owner(current);return current;}
export function pinManagedTicket(manager,t){
 // Verification-only fixtures need no Library; they cannot commit without this
 // private Library-bound pin. No client path or evidence is accepted.
 if(typeof manager.lib.setting!=='function')return;
 const authorize=managers.get(manager)?.authorize,actor=authorize?liveManagedActor(manager):null;
 tickets.set(t,{manager,lib:manager.lib,root:manager.root,stateDir:manager.lib.stateDir,objectsDir:manager.lib.objectsDir,
  workspace:manager.lib.setting('workspaceId'),generation:manager.lib.setting('recoveryGeneration'),file:filePin(t),principal:actor?(actor.principalId||actor.id):null,pending:null});
}
function context(manager,t,actor,{source=false}={}){
 const p=tickets.get(t),lib=manager.lib;
 must(p&&p.manager===manager&&p.lib===lib&&p.root===manager.root&&p.stateDir===lib.stateDir&&p.objectsDir===lib.objectsDir&&p.file===filePin(t),'MANAGED_TICKET_CHANGED','Local ticket or library path changed',409);
 must(p.workspace===lib.setting('workspaceId')&&p.generation===lib.setting('recoveryGeneration'),'RECOVERY_CHANGED','Local ticket belongs to a different library generation',409);
 must(!p.principal||p.principal===(actor.principalId||actor.id),'FORBIDDEN','Local ticket principal changed',403);
 if(source){const opened=openConfinedFile(dirname(t.path),basename(t.path));try{const s=fs.fstatSync(opened.fd);must(s.dev===t.dev&&s.ino===t.ino&&s.size===t.size&&s.mtimeMs===t.mtime&&s.nlink===1&&s.size<=128*1024*1024,'MANAGED_SOURCE_CHANGED','Source changed; original retained',409);}finally{fs.closeSync(opened.fd);}}
 return p;
}
export function assertManagedRecycle(manager,t,actor){const p=context(manager,t,actor);must(!p.pending,'MANAGED_RECONCILIATION_REQUIRED','Committed; reconciliation required; original retained',409);}
function inspect(root,name){const p=openConfinedFile(root,name);try{return p.stat;}finally{fs.closeSync(p.fd);}}
function unlinkOwned(root,name,pin){const p=openConfinedFile(root,name);try{must(same(pin,p.stat),'MANAGED_STAGE_CHANGED','Staging changed; retained for review',409);fs.unlinkSync(p.path);}finally{fs.closeSync(p.fd);}}
function prepareCanonical(lib,staging,name,t,proof){
 assertPlainDirectory(lib.objectsDir);const canonical=join(lib.objectsDir,t.hash);
 if(!fs.existsSync(canonical)){
  const temporary='.upload-'+uuid();copyCheckedFileSync(staging,name,lib.objectsDir,temporary,{sha256:t.hash,size:t.size});const pin=inspect(lib.objectsDir,temporary);
  // Existing rename/failed-.upload lifecycle. No hard links, GC or claim of
  // cross-process no-clobber publication.
  try{fs.renameSync(join(lib.objectsDir,temporary),canonical);}catch(error){if(!fs.existsSync(canonical))throw error;unlinkOwned(lib.objectsDir,temporary,pin);}
 }
 const checked=openConfinedFile(lib.objectsDir,t.hash);let fd;
 try{fd=fs.openSync(checked.path,'r+');must(same(checked.stat,fs.fstatSync(fd,{bigint:true})),'MANAGED_OBJECT_CHANGED','Original object changed',409);fs.fsyncSync(fd);}finally{if(fd!==undefined)fs.closeSync(fd);fs.closeSync(checked.fd);}
 captureEvidence(proof,lib.objectsDir,t.hash,t.hash,t.size,{canonical:true});
}
function remember(t,result){
 if(!result.duplicate){t.committed=true;t.recordId=result.record.id;t.sourceRetained=t.mode==='copy'||!!result.sourceRetained;}
 t.result={...result,sourceRetained:t.mode==='copy'||!!result.sourceRetained,receipt:!result.duplicate&&!t.sourceRetained};
}
export function commitManagedTicket(manager,actor,ticket,input){
 const lib=manager.lib;must(!manager.busy,'MANAGED_BUSY','Library migration in progress');must(!lib.db.isTransaction,'MANAGED_IN_TRANSACTION','Local original preparation must precede SQL',409);
 let current=liveManagedActor(manager,actor);const t=manager.verify(ticket),pin=context(manager,t,current);
 if(t.committed)return {...t.result,record:lib.raw(t.recordId)};
 const request=structuredClone(input??{}),proof=newEvidence(lib,current),staging=join(manager.root,'staging'),name=uuid();
 let stagePin,cleanupReady=false,outcome,failure,postFailure,cleanupFailure;
 const hook=point=>managers.get(manager)?.fault?.(point,{ticket,hash:t.hash,staging,name});
 try{
  captureEvidence(proof,dirname(t.path),basename(t.path),t.hash,t.size);context(manager,t,current,{source:true});
  fs.mkdirSync(staging,{recursive:true});assertPlainDirectory(staging);
  copyCheckedFileSync(dirname(t.path),basename(t.path),staging,name,{sha256:t.hash,size:t.size});
  hook('after_staging_copy');captureEvidence(proof,staging,name,t.hash,t.size);stagePin=inspect(staging,name);cleanupReady=true;
  prepareCanonical(lib,staging,name,t,proof);hook('after_preparation');
  outcome=lib.transaction(()=>withEvidence(lib,proof,()=>{
   current=liveManagedActor(manager,actor);assertActor(proof,lib,current);context(manager,t,current,{source:true});
   must(manager.tickets.get(ticket)===t,'MANAGED_TICKET_CHANGED','Local source ticket changed',409);assertAllEvidence(proof);
   registerPreparedAsset(lib,proof,current,{name:basename(t.path),sha256:t.hash,size:t.size,mime:dataImportMime(t.path)||'application/octet-stream'});hook('after_asset_registration');
   // Original importFile still determines project/source authorization,
   // project+purpose dedup, extraction provenance and source retention.
   const result=lib.importFile(current,{...request,kind:'resource',assets:[t.hash]});hook('before_metadata_return');
   current=liveManagedActor(manager,actor);context(manager,t,current,{source:true});assertActor(proof,lib,current);assertAllEvidence(proof);return result;
  }));
  // SQL is committed. Cache before post-commit I/O so a lost reply can be read
  // through the original in-memory ticket without another entry.
  remember(t,outcome);
  try{hook('after_metadata_commit');context(manager,t,liveManagedActor(manager,actor),{source:true});assertAllEvidence(proof);}catch(error){postFailure=error;}
 }catch(error){failure=error;}
 finally{if(cleanupReady){try{unlinkOwned(staging,name,stagePin);}catch(error){cleanupFailure=error;}}closeEvidence(proof);}
 if(outcome){
  if(postFailure||cleanupFailure){pin.pending=(postFailure||cleanupFailure).code||'MANAGED_POST_COMMIT_FAILED';t.result={...t.result,receipt:false,requiresReconciliation:true,reconciliationReason:pin.pending};}
  try{context(manager,t,liveManagedActor(manager,actor));}catch(error){pin.pending=error.code||'MANAGED_COMMITTED_AUTH_CHANGED';t.result={...t.result,receipt:false,requiresReconciliation:true,reconciliationReason:pin.pending};throw new Fault(error.code||'MANAGED_COMMITTED_AUTH_CHANGED','Committed; authorization/library changed; original retained',error.status||409,{committed:true,requiresReconciliation:true,receipt:false});}
  return t.result;
 }
 if(failure){if(cleanupFailure)failure.cleanupFailureCode=cleanupFailure.code||'MANAGED_STAGE_CLEANUP_FAILED';throw failure;}
 throw cleanupFailure||new Fault('MANAGED_COMMIT_FAILED','Local original was not committed',500);
}
