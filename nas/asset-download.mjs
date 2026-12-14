import {read,closeSync,fstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {openConfinedFile} from './safe-object.mjs';
import {BLOCK_BYTES} from './chunked-files.mjs';
import {Fault,must} from './core.mjs';

const digest=b=>createHash('sha256').update(b).digest();
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
function unchanged(opened,root,hash,code){
  const current=openConfinedFile(root,hash,{code});
  try{must(same(opened.stat,current.stat)&&same(opened.stat,fstatSync(opened.fd,{bigint:true})),code,'Object changed during download',409);}
  finally{closeSync(current.fd);}
}
async function readBlock(fd,position,length){
  const block=Buffer.allocUnsafe(length);let offset=0;
  while(offset<length){
    const n=await new Promise((ok,fail)=>read(fd,block,offset,length-offset,position+offset,(error,bytes)=>error?fail(error):ok(bytes)));
    must(n>0,'OBJECT_TRUNCATED','Object became shorter during download',409);offset+=n;
  }
  return block;
}
async function verify(root,asset,{pathCode,corruptCode,status,retain=false}){
  const opened=openConfinedFile(root,asset.hash,{code:pathCode});let kept=false;
  try{
    must(Number.isSafeInteger(asset.size)&&asset.size>=0&&opened.stat.size===BigInt(asset.size),corruptCode,'Object size does not match metadata',status);
    const full=createHash('sha256'),blocks=[];
    for(let pos=0;pos<asset.size;pos+=BLOCK_BYTES){
      const block=await readBlock(opened.fd,pos,Math.min(BLOCK_BYTES,asset.size-pos));full.update(block);
      if(retain)blocks.push(digest(block));
    }
    unchanged(opened,root,asset.hash,pathCode);
    must(full.digest('hex')===asset.hash,corruptCode,'Object failed SHA256 check',status);
    if(retain){kept=true;return {...opened,blocks,asset};}
  }finally{if(!kept)closeSync(opened.fd);}
}

// Resolve a record's files for the Windows IPC only. Callers supply IDs, never paths.
export function entryFileLocation(lib,actor,{id,revision,hash,name},{reference,folder}={}){
  must(actor?.role==='owner','FORBIDDEN','此角色不能定位本机原件',403);
  must(typeof id==='string'&&Number.isSafeInteger(revision)&&revision>0,'INVALID_REVISION','请使用原件的有效修订');
  const current=lib.get(actor,id);
  const record=current.revision===revision?current:lib.get(actor,id,revision);
  must(!current.deletedAt&&!record.deletedAt,'NOT_FOUND','原件所在资料已移入回收站',404);
  if(!record.assets.length && record.provenance?.localOriginal && reference){
    must(hash==null || hash===record.provenance.localOriginal.sha256,'NOT_FOUND','此修订未关联该文件',404);
    return {kind:'file',...reference(id,revision)};
  }
  if(hash==null&&!record.assets.length){
    if(record.provenance?.folderArchive&&folder)return {kind:'directory',...folder(id,revision)};
    throw new Fault('NOT_FOUND','这条内容尚未关联可定位的原件',404);
  }
  must(hash==null||record.assets.includes(hash),'NOT_FOUND','此修订未关联该文件',404);
  let assets=(hash==null?record.assets:[hash]).map(value=>lib.assetMetadata(actor,value));
  if(assets.length>1&&typeof name==='string'){
    const key=name.normalize('NFC').toLowerCase();
    const matches=assets.filter(item=>item.name.normalize('NFC').toLowerCase()===key);
    if(matches.length)assets=matches;
  }
  if(assets.length>1)return {choices:assets.map(({hash,name,size})=>({hash,name,size}))};
  const [asset]=assets;
  const opened=openConfinedFile(lib.objectsDir,asset.hash);
  try{
    must(opened.stat.size===BigInt(asset.size),'OBJECT_CORRUPT','原件已变化，请重新核对',409);
    return {kind:'file',path:opened.path};
  }finally{closeSync(opened.fd);}
}
function writeBlock(req,res,block){
  return new Promise((ok,fail)=>{
    const closed=()=>{cleanup();fail(new Fault('DOWNLOAD_ABORTED','Download connection closed',499));};
    const failed=error=>{cleanup();fail(error);};
    const cleanup=()=>{res.off('close',closed);res.off('error',failed);};
    if(req.aborted||res.destroyed)return fail(new Fault('DOWNLOAD_ABORTED','Download connection closed',499));
    res.once('close',closed);res.once('error',failed);
    try{res.write(block,error=>{cleanup();error?fail(error):ok();});}catch(error){failed(error);}
  });
}

// Only the two existing public download routes use this path. The buffered
// Library APIs remain compatible for their other callers.
export async function sendAssetDownload(lib,token,req,res,{hash,entryId,revision}){
  const workspace=lib.setting('workspaceId'),generation=lib.setting('recoveryGeneration'),historical=entryId!==undefined;
  const pathCode=historical?'SOURCE_OBJECT_UNSAFE':'OBJECT_PATH_UNSAFE',corruptCode=historical?'SOURCE_OBJECT_CORRUPT':'OBJECT_CORRUPT',status=historical?409:500;
  let pin=null,opened=null;
  const authorize=()=>{
    const actor=lib.authenticate(token);
    must(lib.setting('workspaceId')===workspace,'WORKSPACE_CHANGED','Library identity changed during download',409);
    must(lib.setting('recoveryGeneration')===generation,'RECOVERY_CHANGED','Library recovery generation changed during download',409);
    const value=historical?lib.research.historicalAssetMetadata(actor,entryId,revision,hash):{asset:lib.assetMetadata(actor,hash)};
    const current=JSON.stringify({hash:value.asset.hash,size:value.asset.size,recordHash:value.recordHash,objects:value.objects?.map(a=>({hash:a.hash,size:a.size}))});
    if(pin===null)pin=current;else must(current===pin,'SOURCE_CHANGED','Pinned download metadata changed',409);
    return value;
  };
  try{
    const initial=authorize();
    // Exact-history reads retain their original all-referenced-object preflight.
    for(const a of initial.objects||[])if(a.hash!==hash)await verify(lib.objectsDir,a,{pathCode,corruptCode,status});
    opened=await verify(lib.objectsDir,initial.asset,{pathCode,corruptCode,status,retain:true});
    const verifiedBlock=async(pos)=>{
      authorize();unchanged(opened,lib.objectsDir,hash,pathCode);
      const block=await readBlock(opened.fd,pos,Math.min(BLOCK_BYTES,opened.asset.size-pos));
      unchanged(opened,lib.objectsDir,hash,pathCode);
      // Match the prevalidated bytes even if an in-place writer could preserve
      // timestamps. No merely prehashed-but-later-modified chunk is released.
      must(digest(block).equals(opened.blocks[pos/BLOCK_BYTES]),corruptCode,'Object block changed after verification',status);
      authorize();return block;
    };
    let first=opened.asset.size?await verifiedBlock(0):null;
    authorize();
    must(!req.aborted&&!res.destroyed,'DOWNLOAD_ABORTED','Download connection closed',499);
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(opened.asset.name),'Content-Length':opened.asset.size,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    if(first){await writeBlock(req,res,first);first=null;}
    for(let pos=BLOCK_BYTES;pos<opened.asset.size;pos+=BLOCK_BYTES){
      const block=await verifiedBlock(pos);await writeBlock(req,res,block);
    }
    authorize();unchanged(opened,lib.objectsDir,hash,pathCode);res.end();
  }catch(error){
    // A late failure must truncate the response, never append JSON or finish a
    // partial Content-Length response as a successful complete download.
    if(res.headersSent||res.destroyed||req.aborted){res.destroy();return;}
    throw error;
  }finally{if(opened)closeSync(opened.fd);}
}
