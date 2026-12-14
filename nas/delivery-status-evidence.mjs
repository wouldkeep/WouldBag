import {lstatSync,existsSync,fstatSync,closeSync} from 'node:fs';
import {resolve,join,parse} from 'node:path';
import {hashFileSync} from './chunked-files.mjs';
import {openConfinedFile} from './safe-object.mjs';
import {must,Fault} from './core.mjs';
const states=new WeakMap(),scopes=new WeakMap(),trustedChecks=new WeakSet();
const fileId=s=>[s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].map(String).join(':');
const rowId=r=>JSON.stringify([r.id,r.source,r.delivery_key,r.manifest_hash,r.principal,r.project_id,r.version_id,r.state]);
function state(proof){const s=states.get(proof);must(s&&!s.closed,'PREPARE_STATUS_REQUIRED','Live private status evidence required',409);return s;}
function changed(s){const error=new Fault('PREPARE_STATUS_CHANGED','Delivery availability changed; retry the original operation key',429);s.failure=error;throw error;}
// Metadata only; stop at the first missing, linked or non-directory component.
// Directory content timestamps are intentionally ignored: unrelated arrivals
// cannot invalidate evidence or reveal unrelated object activity.
function pathStamp(path){
 const full=resolve(path),drive=parse(full).root,out=[];let current=drive;
 for(const part of full.slice(drive.length).split(/[\\/]/).filter(Boolean)){
  current=join(current,part);
  try{const st=lstatSync(current,{bigint:true});out.push([current,st.isDirectory()?[st.dev,st.ino,st.mode].map(String).join(':'):fileId(st)]);if(st.isSymbolicLink()||current!==full&&!st.isDirectory())break;}
  catch(error){out.push([current,'error:'+error.code]);break;}
 }
 return JSON.stringify(out);
}
function checkEntry(s,e){
 if(s.failure)throw s.failure;
 if(pathStamp(e.path)!==e.stamp)changed(s);
 if(e.kind==='exists'&&existsSync(e.path)!==e.value)changed(s);
 if(e.kind==='hash'){
  let now=null,error=null;try{now=openConfinedFile(e.root,e.name);}catch(cause){error=cause;}
  try{
   if(e.opened){if(error||fileId(now.stat)!==fileId(e.opened.stat)||fileId(fstatSync(e.opened.fd,{bigint:true}))!==fileId(e.opened.stat))changed(s);}
   else if(!error||error.code!==e.error?.code)changed(s);
  }finally{if(now)closeSync(now.fd);}
 }
}
function checks(s,replay){
 const used=new Set();
 const observe=(kind,path,root,name,options,run)=>{
  if(s.failure)throw s.failure;
  const key=kind+'\0'+resolve(path)+'\0'+String(options?.maxBytes??Infinity);
  if(replay||s.entries.has(key)){
   const e=s.entries.get(key);if(!e)changed(s);used.add(key);checkEntry(s,e);
   if(e.error)throw Object.assign(new Error(e.error.message),e.error);
   return e.value&&typeof e.value==='object'?{...e.value}:e.value;
  }
  const e={kind,path:resolve(path),root,name,stamp:pathStamp(path),opened:null,value:null,error:null};let kept=false;
  try{
   if(kind==='hash')try{e.opened=openConfinedFile(root,name);}catch{}
   try{e.value=run();}catch(error){e.error={code:error.code,status:error.status,message:error.message};}
   if(e.stamp!==pathStamp(path))changed(s);
   // A content mismatch is a normal computed hash, so its bad bytes are pinned
   // as well. Unprovable transient read failures cannot become cached success.
   if(e.error&&(!['OBJECT_PATH_UNSAFE','FILE_TOO_LARGE','ENOENT','ENOTDIR','EACCES','EPERM'].includes(e.error.code)||e.opened&&e.error.code!=='FILE_TOO_LARGE')){
    s.failure=new Fault('PREPARE_STATUS_UNPROVABLE','Availability could not be pinned safely',503);throw s.failure;
   }
   checkEntry(s,e);s.entries.set(key,e);kept=true;
   if(e.error)throw Object.assign(new Error(e.error.message),e.error);
   return e.value&&typeof e.value==='object'?{...e.value}:e.value;
  }finally{if(!kept&&e.opened)closeSync(e.opened.fd);}
 };
 const api=Object.freeze({
  directory:path=>observe('directory',path,null,null,null,()=>true),
  exists:path=>observe('exists',path,null,null,null,()=>existsSync(path)),
  hashFile:(root,name,options)=>observe('hash',join(root,name),root,name,options,()=>hashFileSync(root,name,options))
 });trustedChecks.add(api);return {api,used};
}
export function assertDescriptionChecks(value){must(!value||trustedChecks.has(value),'PREPARE_STATUS_INVALID','Private description checks required',500);}
export function captureDescription(lib,actor,row,p,{planned=false}={}){
 must(!lib.db.isTransaction,'PAYLOAD_IN_TRANSACTION','Status preflight must precede SQL',500);
 const proof=Object.freeze({}),s={lib,actor:JSON.stringify(actor),row:rowId(row),id:row.id,hash:p.hash,planned,entries:new Map(),response:null,failure:null,closed:false};states.set(proof,s);
 try{
  s.response=lib.deliveries.describeRow(actor,row,p,checks(s,false).api);
  if(s.failure)throw s.failure;
  for(const e of s.entries.values())checkEntry(s,e);
  s.response=JSON.parse(JSON.stringify(s.response));return proof;
 }catch(error){closeDescription(proof);throw error;}
}
export function assertDescriptionTarget(proof,lib,actor,row,hash){
 const s=state(proof);if(s.lib!==lib||s.hash!==hash||s.actor!==JSON.stringify(actor))changed(s);
 if(row){if(s.planned||rowId(row)!==s.row)changed(s);}else if(!s.planned)changed(s);
}
export function withDescriptionEvidence(lib,proof,fn){
 const s=state(proof);must(s.lib===lib&&lib.db.isTransaction&&!scopes.has(lib),'PREPARE_STATUS_INVALID','Synchronous status metadata scope required',500);scopes.set(lib,proof);
 try{const result=fn();must(!result?.then,'PREPARE_STATUS_INVALID','No asynchronous status scope',500);return result;}finally{scopes.delete(lib);}
}
export function preparedDeliveryId(lib,hash){
 const proof=scopes.get(lib);if(!proof)return null;const s=state(proof);if(!s.planned||s.hash!==hash)changed(s);return s.id;
}
export function preparedDescription(lib,actor,row,p){
 const proof=scopes.get(lib);if(!proof)return null;const s=state(proof);
 if(!lib.db.isTransaction||s.lib!==lib||s.hash!==p.hash||s.row!==rowId(row)||s.actor!==JSON.stringify(actor))changed(s);
 const replay=checks(s,true),result=lib.deliveries.describeRow(actor,row,p,replay.api);
 if(s.failure)throw s.failure;
 // Do not inspect old paths after authorization no longer reaches them. A
 // changed trace conflicts before any unvisited/now-forbidden object is probed.
 if(replay.used.size!==s.entries.size)changed(s);
 for(const e of s.entries.values())checkEntry(s,e);
 if(JSON.stringify(result)!==JSON.stringify(s.response))changed(s);
 return result;
}
export function closeDescription(proof){const s=states.get(proof);if(!s||s.closed)return;for(const e of s.entries.values())if(e.opened)closeSync(e.opened.fd);s.closed=true;}
