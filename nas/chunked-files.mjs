import {openSync,closeSync,readSync,writeSync,fsyncSync,fstatSync} from 'node:fs';
import {createHash} from 'node:crypto';import {join,dirname} from 'node:path';
import {openConfinedFile as openConfined,assertPlainDirectory} from './safe-object.mjs';
export const BLOCK_BYTES=64*1024;
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
function check(v,code){if(!v)throw Object.assign(Error(code),{code,status:422});}
function unchanged(opened,root,name){const current=openConfined(root,name);try{check(same(opened.stat,current.stat)&&same(opened.stat,fstatSync(opened.fd,{bigint:true})),'FILE_CHANGED');}finally{closeSync(current.fd);}}
export function hashFileSync(root,name,{maxBytes=Infinity}={}){
 const opened=openConfined(root,name);try{
  check(Number(opened.stat.size)<=maxBytes,'FILE_TOO_LARGE');const h=createHash('sha256'),block=Buffer.alloc(BLOCK_BYTES);let size=0;
  while(true){const n=readSync(opened.fd,block,0,block.length,size);if(!n)break;size+=n;check(BigInt(size)<=opened.stat.size,'FILE_CHANGED');h.update(block.subarray(0,n));}
  unchanged(opened,root,name);check(BigInt(size)===opened.stat.size,'FILE_CHANGED');return {size,sha256:h.digest('hex')};
 }finally{closeSync(opened.fd);}
}
export function copyCheckedFileSync(root,name,destinationRoot,destinationName,{sha256,size}){
 const input=openConfined(root,name);let fd=null;
 try{
  check(input.stat.size===BigInt(size),'FILE_SIZE_MISMATCH');assertPlainDirectory(destinationRoot);assertPlainDirectory(dirname(join(destinationRoot,destinationName)));
  fd=openSync(join(destinationRoot,destinationName),'wx',0o600);const block=Buffer.alloc(BLOCK_BYTES),h=createHash('sha256');let pos=0;
  while(true){const n=readSync(input.fd,block,0,block.length,pos);if(!n)break;check(pos+n<=size,'FILE_SIZE_MISMATCH');h.update(block.subarray(0,n));for(let written=0;written<n;){const w=writeSync(fd,block,written,n-written,pos+written);check(w>0,'FILE_WRITE_FAILED');written+=w;}pos+=n;}
  check(pos===size&&h.digest('hex')===sha256,'FILE_HASH_MISMATCH');unchanged(input,root,name);fsyncSync(fd);closeSync(fd);fd=null;
  const proof=hashFileSync(destinationRoot,destinationName);check(proof.sha256===sha256&&proof.size===size,'FILE_COPY_MISMATCH');return {size,sha256};
 }finally{if(fd!==null)closeSync(fd);closeSync(input.fd);}
 // An incomplete backup/restore directory is retained on error, never published as complete.
}
