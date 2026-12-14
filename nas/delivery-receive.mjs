import {mkdirSync,existsSync,openSync,closeSync,fstatSync,write,fsync,renameSync,unlinkSync,statfsSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {must,Fault,uuid} from './core.mjs';
import {DELIVERY_LIMITS} from './delivery-manifest.mjs';
import {assertPlainDirectory,openConfinedFile} from './safe-object.mjs';
import {BLOCK_BYTES,hashFileSync} from './chunked-files.mjs';
const active=new WeakMap(),RESERVE_BYTES=128*1024*1024;
const sameId=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
function capacity(folder,bytes){const s=statfsSync(folder);must(Number(s.bavail)*Number(s.bsize)>=bytes+RESERVE_BYTES,'DELIVERY_CAPACITY','Receiver staging capacity unavailable',429);}
function ownedTemp(folder,name,fd,size){
 const opened=openConfinedFile(folder,name,{code:'DELIVERY_PATH_UNSAFE'});
 try{const own=fstatSync(fd,{bigint:true});must(own.isFile()&&own.nlink===1n&&sameId(own,opened.stat)&&own.size===BigInt(size),'DELIVERY_PATH_UNSAFE','Upload temporary object changed',409);}
 finally{closeSync(opened.fd);}
}
function checkStored(folder,name,obj){const p=hashFileSync(folder,name,{maxBytes:DELIVERY_LIMITS.fileBytes});must(p.size===obj.size&&p.sha256===obj.hash,'DELIVERY_OBJECT_CORRUPT','Staged object failed verification',422);}
async function writePart(fd,block,position){
 for(let offset=0;offset<block.length;){const n=await new Promise((ok,fail)=>write(fd,block,offset,block.length-offset,position+offset,(e,n)=>e?fail(e):ok(n)));must(n>0,'DELIVERY_WRITE_FAILED','Object write made no progress',500);offset+=n;}
}
// Live product session and stored manifest are authoritative. No client capacity
// or synthetic prepared-object capability is accepted.
export async function receiveDeliveryObject(lib,token,id,hash,req){
 const deliveries=lib.deliveries;let pin=null,fd=null,temp=null,release=null;
 const authorize=()=>{
  const value=deliveries.uploadAuthorization(lib.authenticate(token),id,hash);
  const current=JSON.stringify({id:value.r.id,manifest:value.r.manifest_hash,principal:value.r.principal,size:value.obj.size,hash:value.obj.hash});
  if(pin===null)pin=current;else must(pin===current,'DELIVERY_CHANGED','Upload context changed',409);return value;
 };
 try{
  const {r,obj}=authorize();must(obj.size<=DELIVERY_LIMITS.fileBytes,'TOO_LARGE','Object exceeds existing G02 limit',413);
  const length=req.headers['content-length'];
  if(length!==undefined){must(/^\d+$/.test(length)&&Number.isSafeInteger(Number(length)),'INVALID_LENGTH','Invalid content length');must(Number(length)<=DELIVERY_LIMITS.fileBytes,'TOO_LARGE','Object exceeds existing G02 limit',413);must(Number(length)===obj.size,'DELIVERY_HASH_MISMATCH','Upload length differs from stored manifest',422);}
  let locks=active.get(deliveries);if(!locks){locks=new Set();active.set(deliveries,locks);}const key=r.id+':'+hash;
  must(!locks.has(key),'DELIVERY_UPLOAD_RUNNING','This object is already receiving',429);locks.add(key);release=()=>locks.delete(key);
  assertPlainDirectory(deliveries.staging,{code:'DELIVERY_PATH_UNSAFE'});const folder=join(deliveries.staging,r.id);mkdirSync(folder,{recursive:true,mode:0o700});assertPlainDirectory(folder,{code:'DELIVERY_PATH_UNSAFE'});
  const path=deliveries.objectPath(r.id,hash),existing=existsSync(path);
  if(!existing){capacity(folder,obj.size);temp='.writing-'+uuid();fd=openSync(join(folder,temp),'wx',0o600);ownedTemp(folder,temp,fd,0);}
  const checksum=createHash('sha256');let received=0;
  for await(const chunk of req){
   for(let offset=0;offset<chunk.length;offset+=BLOCK_BYTES){
    const block=chunk.subarray(offset,Math.min(offset+BLOCK_BYTES,chunk.length));authorize();
    must(received+block.length<=DELIVERY_LIMITS.fileBytes,'TOO_LARGE','Object exceeds existing G02 limit',413);must(received+block.length<=obj.size,'DELIVERY_HASH_MISMATCH','Upload exceeds stored manifest size',422);
    if(fd!==null){ownedTemp(folder,temp,fd,received);capacity(folder,block.length);await writePart(fd,block,received);}checksum.update(block);received+=block.length;
   }
  }
  must(req.complete&&!req.aborted,'DELIVERY_UPLOAD_INTERRUPTED','Upload is incomplete',409);must(received===obj.size&&checksum.digest('hex')===obj.hash,'DELIVERY_HASH_MISMATCH','Uploaded bytes do not match stored manifest',422);authorize();
  if(existing){checkStored(folder,hash,obj);authorize();return {stored:true,hash,replayed:true};}
  await new Promise((ok,fail)=>fsync(fd,e=>e?fail(e):ok()));authorize();ownedTemp(folder,temp,fd,received);checkStored(folder,temp,obj);ownedTemp(folder,temp,fd,received);
  // No await from final live authorization through publication and audit.
  authorize();
  if(existsSync(path)){checkStored(folder,hash,obj);unlinkSync(join(folder,temp));temp=null;return {stored:true,hash,replayed:true};}
  // Keep the existing atomic rename lifecycle. The in-process per-object gate
  // prevents concurrent promotion here; cross-process no-clobber is not claimed.
  // Avoid adding a hard-link/unlink crash state needing a new cleanup policy.
  renameSync(join(folder,temp),path);temp=null;checkStored(folder,hash,obj);
  deliveries.attempt(id,'object_verified',{hash,size:received});return {stored:true,hash,size:received};
 }catch(error){if(req.aborted&&['ECONNRESET','ABORT_ERR','ERR_STREAM_PREMATURE_CLOSE'].includes(error.code))throw new Fault('DELIVERY_UPLOAD_INTERRUPTED','Upload connection closed before completion',409);throw error;}
 finally{if(fd!==null)closeSync(fd);release?.();}
}
