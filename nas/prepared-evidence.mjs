import {closeSync,fstatSync,readSync} from 'node:fs';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {openConfinedFile,readConfinedFile} from './safe-object.mjs';
import {BLOCK_BYTES} from './chunked-files.mjs';
import {must,sha,now} from './core.mjs';
const states=new WeakMap(),scopes=new WeakMap();
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
function state(proof){const s=states.get(proof);must(s&&!s.closed,'PREPARATION_INVALID','Live server preparation required',409);return s;}
function checkFile(p){
 const current=openConfinedFile(p.root,p.name);
 try{must(same(p.stat,current.stat)&&same(p.stat,fstatSync(p.fd,{bigint:true})),'PREPARED_OBJECT_CHANGED','Prepared object identity changed',409);}
 finally{closeSync(current.fd);}
}
export function newEvidence(lib,actor){const proof=Object.freeze({});states.set(proof,{lib,actor:JSON.stringify(actor),files:new Map(),objects:new Map(),bodies:new Map(),closed:false});return proof;}
export function assertActor(proof,lib,actor){const s=state(proof);must(s.lib===lib&&s.actor===JSON.stringify(actor),'SESSION_CHANGED','Session or principal changed after preparation',409);}
export function captureEvidence(proof,root,name,hash,size,{canonical=false}={}){
 const s=state(proof);must(!s.lib.db.isTransaction,'PAYLOAD_IN_TRANSACTION','Payload verification must precede SQL',500);
 const key=resolve(root)+'\0'+name;let p=s.files.get(key);
 if(!p){
  const opened=openConfinedFile(root,name);let kept=false;
  try{
   must(opened.stat.size===BigInt(size),'DELIVERY_OBJECT_CORRUPT','Prepared object size mismatch',422);
   const h=createHash('sha256'),block=Buffer.alloc(BLOCK_BYTES);let pos=0;
   while(true){const n=readSync(opened.fd,block,0,block.length,pos);if(!n)break;h.update(block.subarray(0,n));pos+=n;}
   p={...opened,root,name,hash,size};checkFile(p);must(pos===size&&h.digest('hex')===hash,'DELIVERY_OBJECT_CORRUPT','Prepared object hash mismatch',422);
   s.files.set(key,p);kept=true;
  }finally{if(!kept)closeSync(opened.fd);}
 }else{must(p.hash===hash&&p.size===size,'PREPARATION_INVALID','Conflicting prepared object',409);checkFile(p);}
 if(canonical)s.objects.set(hash,p);
}
export function assertAllEvidence(proof){for(const p of state(proof).files.values())checkFile(p);}
export function withEvidence(lib,proof,fn){
 const s=state(proof);must(s.lib===lib&&lib.db.isTransaction&&!scopes.has(lib),'PREPARATION_SCOPE_INVALID','Synchronous metadata transaction required',500);scopes.set(lib,proof);
 try{const value=fn();must(!value?.then,'ASYNC_METADATA_SCOPE','No await in prepared metadata scope',500);return value;}finally{scopes.delete(lib);}
}
export function usePreparedRecord(lib,record){
 const proof=scopes.get(lib);if(!proof)return false;
 const s=state(proof);must(lib.db.isTransaction,'PREPARATION_SCOPE_INVALID','Prepared scope outside transaction',500);
 for(const hash of record.assets||[]){const a=lib.db.prepare('SELECT size FROM assets WHERE hash=?').get(hash),p=s.objects.get(hash);must(a&&p&&a.size===p.size,'PREPARATION_INCOMPLETE','Required source object lacks server evidence',409);checkFile(p);}
 return true;
}
export function prepareBody(proof,file){
 const s=state(proof);must(!s.lib.db.isTransaction,'PAYLOAD_IN_TRANSACTION','Text preparation outside SQL required',500);let body='';
 if((file.mime.startsWith('text/')||file.mime==='application/json')&&file.size<=1000000){
  const p=s.objects.get(file.sha256);must(p,'PREPARATION_INCOMPLETE','No prepared original',409);checkFile(p);
  const bytes=readConfinedFile(p.root,p.name,{maxBytes:1000000});must(sha(bytes)===file.sha256,'DELIVERY_OBJECT_CORRUPT','Text original changed',422);checkFile(p);
  try{body=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{}
 }
 s.bodies.set(file.path,{hash:file.sha256,size:file.size,mime:file.mime,body});
}
export function preparedBody(proof,file){const b=state(proof).bodies.get(file.path);must(b&&b.hash===file.sha256&&b.size===file.size&&b.mime===file.mime,'PREPARATION_INCOMPLETE','Bounded text was not prepared',409);return b.body;}
export function registerPreparedAsset(lib,proof,actor,file){
 const s=state(proof);must(scopes.get(lib)===proof&&lib.db.isTransaction,'PREPARATION_SCOPE_INVALID','Private metadata scope required',500);assertActor(proof,lib,actor);
 must(actor.role==='owner'||actor.role==='agent','FORBIDDEN','This role cannot upload',403);
 must(typeof file.name==='string'&&file.name.length>0&&file.name.length<=240&&!/[\\/\x00-\x1f]/.test(file.name),'INVALID_NAME','Invalid original filename');
 const p=s.objects.get(file.sha256);must(p&&p.size===file.size,'PREPARATION_INCOMPLETE','No server verified object',409);checkFile(p);
 const old=lib.db.prepare('SELECT size FROM assets WHERE hash=?').get(file.sha256);must(!old||old.size===file.size,'OBJECT_METADATA_CORRUPT','Existing object metadata size mismatch',409);
 lib.db.prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?,?)').run(file.sha256,file.size,file.name,file.mime,now(),actor.id);
 lib.db.prepare('INSERT OR IGNORE INTO asset_grants VALUES(?,?)').run(file.sha256,actor.principalId||actor.id);
}
export function closeEvidence(proof){const s=states.get(proof);if(!s||s.closed)return;for(const p of s.files.values())closeSync(p.fd);s.closed=true;}
