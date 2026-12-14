import {openSync,closeSync,fstatSync,write,fsync,existsSync,renameSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {must,Fault,uuid,now} from './core.mjs';
import {assertPlainDirectory,openConfinedFile} from './safe-object.mjs';
import {BLOCK_BYTES,hashFileSync} from './chunked-files.mjs';

// The existing ordinary HTTP upload limit; this is not the G02 receiver.
export const ASSET_UPLOAD_BYTES=128*1024*1024;
const sameId=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const safeName=name=>typeof name==='string'&&name.length>0&&name.length<=240&&!/[\\/\x00-\x1f]/.test(name);
async function writeBlock(fd,block,position){
 for(let offset=0;offset<block.length;){
  const n=await new Promise((ok,fail)=>write(fd,block,offset,block.length-offset,position+offset,(e,n)=>e?fail(e):ok(n)));
  must(n>0,'ASSET_WRITE_FAILED','Upload write made no progress',500);offset+=n;
 }
}

// Only server-received bytes can reach registration: no client proof/path or
// prepared-object capability is accepted. The legacy in-memory putAsset API
// remains unchanged for local import and its existing callers.
export async function receiveAsset(lib,token,req){
 let pin=null,fd=null,temp=null,retainOnIoFailure=false;
 const authorize=()=>{
  const actor=lib.authenticate(token);
  must(actor.role==='owner'||actor.role==='agent','FORBIDDEN','此角色不能上传',403);
  const current={workspace:lib.setting('workspaceId'),generation:lib.setting('recoveryGeneration'),principal:actor.principalId||actor.id,id:actor.id};
  if(!pin)pin=current;
  else {
   must(current.workspace===pin.workspace&&current.generation===pin.generation,'RECOVERY_CHANGED','Upload belongs to a previous library generation',409);
   must(current.principal===pin.principal&&current.id===pin.id,'FORBIDDEN','Upload session identity changed',403);
  }
  return actor;
 };
 authorize();
 const name=decodeURIComponent(req.headers['x-file-name']||'attachment.bin'),mime=req.headers['content-type']??'application/octet-stream',expected=req.headers['x-file-sha256'];
 must(safeName(name),'INVALID_NAME','文件名无效');
 const length=req.headers['content-length'];
 if(length!==undefined){must(/^\d+$/.test(length)&&Number.isSafeInteger(Number(length)),'INVALID_LENGTH','Invalid content length');must(Number(length)<=ASSET_UPLOAD_BYTES,'TOO_LARGE','请求或上传超过限制',413);}
 const folder=lib.objectsDir,directory=assertPlainDirectory(folder);
 const checkDirectory=()=>must(sameId(directory,assertPlainDirectory(folder)),'OBJECT_PATH_UNSAFE','Upload object directory changed',409);
 const ownedTemp=size=>{
  checkDirectory();const opened=openConfinedFile(folder,temp);
  try{const own=fstatSync(fd,{bigint:true});must(own.isFile()&&own.nlink===1n&&sameId(own,opened.stat)&&own.size===BigInt(size),'OBJECT_PATH_UNSAFE','Upload temporary object changed',409);}
  finally{closeSync(opened.fd);}
 };
 const removeOwnedTemp=()=>{
  if(temp===null||fd===null)return;
  // Remove only this request's still-owned file. A substituted path is never
  // deleted; a write/publish I/O failure keeps the old .upload-* repair evidence.
  checkDirectory();const opened=openConfinedFile(folder,temp);
  try{must(sameId(fstatSync(fd,{bigint:true}),opened.stat),'OBJECT_PATH_UNSAFE','Upload temporary object changed',409);unlinkSync(join(folder,temp));temp=null;}
  finally{closeSync(opened.fd);}
 };
 try{
  temp='.upload-'+uuid();fd=openSync(join(folder,temp),'wx',0o600);ownedTemp(0);
  const checksum=createHash('sha256');let received=0;
  for await(const chunk of req){
   for(let offset=0;offset<chunk.length;offset+=BLOCK_BYTES){
    const block=chunk.subarray(offset,Math.min(offset+BLOCK_BYTES,chunk.length));authorize();ownedTemp(received);
    must(received+block.length<=ASSET_UPLOAD_BYTES,'TOO_LARGE','请求或上传超过限制',413);
    try{await writeBlock(fd,block,received);}catch(error){retainOnIoFailure=true;throw error;}
    checksum.update(block);received+=block.length;
   }
  }
  must(req.complete&&!req.aborted,'ASSET_UPLOAD_INTERRUPTED','Upload is incomplete',409);
  must(length===undefined||received===Number(length),'ASSET_UPLOAD_INTERRUPTED','Upload is incomplete',409);
  const hash=checksum.digest('hex');must(!expected||hash===expected,'HASH_MISMATCH','原件校验失败，未入库',422);
  authorize();ownedTemp(received);
  try{await new Promise((ok,fail)=>fsync(fd,e=>e?fail(e):ok()));}catch(error){retainOnIoFailure=true;throw error;}
  authorize();ownedTemp(received);
  const checked=hashFileSync(folder,temp,{maxBytes:ASSET_UPLOAD_BYTES});
  must(checked.size===received&&checked.sha256===hash,'OBJECT_CORRUPT','Upload temporary object failed verification',500);
  ownedTemp(received);authorize();const file=join(folder,hash);
  // No await from the final live authorization through publication, canonical
  // verification and the original two INSERTs. Retain the existing rename
  // lifecycle, without a new hard-link crash state or cross-process claim.
  if(!existsSync(file)){
   try{renameSync(join(folder,temp),file);temp=null;}
   catch(error){if(!existsSync(file)){retainOnIoFailure=true;throw error;}removeOwnedTemp();}
  }else removeOwnedTemp();
  const stored=hashFileSync(folder,hash,{maxBytes:ASSET_UPLOAD_BYTES});
  must(stored.size===received&&stored.sha256===hash,'OBJECT_CORRUPT','已存原件校验失败',500);
  const actor=authorize();
  lib.db.prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?,?)').run(hash,received,name,mime,now(),actor.id);
  lib.db.prepare('INSERT OR IGNORE INTO asset_grants VALUES(?,?)').run(hash,actor.principalId||actor.id);
  return {hash,size:received,name,mime};
 }catch(error){
  if(req.aborted&&['ECONNRESET','ABORT_ERR','ERR_STREAM_PREMATURE_CLOSE'].includes(error.code))throw new Fault('ASSET_UPLOAD_INTERRUPTED','Upload connection closed before completion',409);
  throw error;
 }finally{
  try{if(temp!==null&&fd!==null&&!retainOnIoFailure){try{removeOwnedTemp();}catch{/* Unsafe/foreign paths and cleanup I/O failures remain for manual review. */}}}
  finally{if(fd!==null)closeSync(fd);}
 }
}
