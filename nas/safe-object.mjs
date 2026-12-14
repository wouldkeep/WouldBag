import {lstatSync,realpathSync,openSync,closeSync,fstatSync,readFileSync,constants} from 'node:fs';
import {resolve,join,relative,isAbsolute,parse} from 'node:path';
const unsafe=code=>Object.assign(new Error('Managed object path is linked, replaced or not a regular single-link file'),{code,status:code.startsWith('OUTBOX_')?0:409});
const samePath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
function inspect(path,directory,code){
 const full=resolve(path),drive=parse(full).root;let current=drive;
 for(const part of full.slice(drive.length).split(/[\\/]/).filter(Boolean)){
  current=join(current,part);const s=lstatSync(current);if(s.isSymbolicLink()||current!==full&&!s.isDirectory())throw unsafe(code);
 }
 const s=lstatSync(full,{bigint:true});if(directory?!s.isDirectory():!s.isFile()||s.nlink!==1n)throw unsafe(code);
 if(!samePath(realpathSync(full),full))throw unsafe(code);return s;
}
export function assertPlainDirectory(path,{code='OBJECT_PATH_UNSAFE'}={}){return inspect(path,true,code);}
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
export function readConfinedFile(root,name,{code='OBJECT_PATH_UNSAFE',maxBytes=Infinity}={}){
 const base=resolve(root),path=resolve(base,name),rel=relative(base,path);if(!rel||rel.startsWith('..')||isAbsolute(rel))throw unsafe(code);
 assertPlainDirectory(base,{code});const before=inspect(path,false,code);if(Number(before.size)>maxBytes)throw unsafe(code);
 const fd=openSync(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
 try{
  const opened=fstatSync(fd,{bigint:true});if(!opened.isFile()||opened.nlink!==1n||!sameFile(before,opened)||!sameFile(opened,inspect(path,false,code)))throw unsafe(code);
  const bytes=readFileSync(fd);if(BigInt(bytes.length)!==opened.size||!sameFile(opened,fstatSync(fd,{bigint:true}))||!sameFile(opened,inspect(path,false,code)))throw unsafe(code);
  return bytes;
 }finally{closeSync(fd);}
}

// Retain a validated descriptor for bounded hashing/copying without materializing bytes.
export function openConfinedFile(root,name,{code='OBJECT_PATH_UNSAFE'}={}){
 const base=resolve(root),path=resolve(base,name),rel=relative(base,path);if(!rel||rel.startsWith('..')||isAbsolute(rel))throw unsafe(code);
 assertPlainDirectory(base,{code});const before=inspect(path,false,code),fd=openSync(path,constants.O_RDONLY|(process.platform==='win32'?0:constants.O_NOFOLLOW));
 try{const opened=fstatSync(fd,{bigint:true});if(!opened.isFile()||opened.nlink!==1n||!sameFile(before,opened)||!sameFile(opened,inspect(path,false,code)))throw unsafe(code);return {fd,path,stat:opened};}
 catch(e){closeSync(fd);throw e;}
}
