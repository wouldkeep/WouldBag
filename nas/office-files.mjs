import {officePackage,OFFICE_EDIT_TYPES,OFFICE_EDIT_MAX_BYTES} from './office-safety.mjs';
import {decodeOfficeBytes,officeRevision} from './office-revision.mjs';
import {readConfinedFile} from './safe-object.mjs';
export {officePackage} from './office-safety.mjs';
import * as fs from 'node:fs';import {join,resolve,extname,dirname} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';import {createHash,randomUUID} from 'node:crypto';import vm from 'node:vm';import {inflateRawSync} from 'node:zlib';import {spawn} from 'node:child_process';import {checkedPath,atomicJSON} from './local-storage.mjs';
import {tmpdir} from 'node:os';
const codeRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..'),digest=b=>createHash('sha256').update(b).digest('hex');
export function libreOffice(){const locations=[process.env.ProgramFiles&&join(process.env.ProgramFiles,'LibreOffice/program'),process.env['ProgramFiles(x86)']&&join(process.env['ProgramFiles(x86)'],'LibreOffice/program')].filter(Boolean);for(const dir of locations)if(fs.existsSync(join(dir,'soffice.exe'))&&fs.existsSync(join(dir,'python.exe')))return {soffice:join(dir,'soffice.exe'),python:join(dir,'python.exe')};return null;}
export async function staticPDF(bytes,extension,tempRoot,{timeoutMs=60000}={}){
 if(!['.xlsx','.pptx'].includes(extension))throw Error('静态排版仅支持 XLSX / PPTX');const safe=officePackage(bytes,extension),lo=libreOffice();if(!lo)throw Error('未找到本机 LibreOffice 及其 Python UNO；静态排版预览不可用。软件不会自动安装或上传文档；可用默认应用查看/编辑。');
 const jobRoot=resolve(tmpdir()),dir=fs.mkdtempSync(join(jobRoot,'wbg-office-'));const input=join(dir,'static'+extension),output=join(dir,'static.pdf');fs.writeFileSync(input,safe.bytes,{flag:'wx'});
 try{
  await new Promise((ok,no)=>{const child=spawn(lo.python,[join(codeRoot,'nas/office-convert.py'),lo.soffice,input,output,join(dir,'profile')],{windowsHide:true,stdio:['ignore','ignore','pipe']});let timedOut=false;const timer=setTimeout(()=>{timedOut=true;if(process.platform==='win32')spawn('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});else child.kill();},timeoutMs);child.stderr.resume();child.on('error',()=>{clearTimeout(timer);no(Error('本机 Office 转换组件无法启动'));});child.on('exit',code=>{clearTimeout(timer);code===0&&!timedOut?ok():no(Error(timedOut?'静态预览转换超时，已停止；可拆分文件后重试':'静态预览转换失败，原件保留；请用默认应用检查文件'));});});
  const pdf=fs.readFileSync(output);if(pdf.length>32*1024*1024||!pdf.subarray(0,5).equals(Buffer.from('%PDF-')))throw Error('预览输出异常或超过 32MiB，原件保留');return {bytes:pdf.toString('base64'),removedExternal:safe.removedExternal,renderer:'LibreOffice → PDF.js（只读静态）'};
 }finally{if(dirname(resolve(dir))===jobRoot&&resolve(dir).startsWith(join(jobRoot,'wbg-office-')))fs.rmSync(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});}
}
const uuid = /^[a-f0-9-]{36}$/i;
const hashPattern = /^[a-f0-9]{64}$/;

export class OfficeWorkingFiles {
 constructor(root) { this.root = root; }
 location(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('无效条目 ID');
  return checkedPath(join(this.root,id));
 }
 state(id) {
  const dir = this.location(id), manifest = join(dir,'edit.json');
  if (!fs.existsSync(manifest)) return null;
  const state = JSON.parse(readConfinedFile(dir,'edit.json',{maxBytes:8192}));
  const path = join(dir, state.file ?? ('editable'+state.extension));
  if (state.id !== id || !OFFICE_EDIT_TYPES.includes(state.extension) || state.path !== path ||
      (state.file != null && !/^editable-[a-f0-9-]{36}\.(docx|xlsx|csv|pptx)$/i.test(state.file)) || extname(path) !== state.extension) {
    throw Error('编辑工作文件信息异常');
  }
  return state;
 }
 bytes(state) {
  const path = checkedPath(state.path);
  if (fs.statSync(path).size > OFFICE_EDIT_MAX_BYTES) throw Error('编辑工作副本超过 10 MiB，文件已保留。');
  return readConfinedFile(dirname(path), path.split(/[\\/]/).at(-1), {maxBytes:OFFICE_EDIT_MAX_BYTES});
 }
 prepare(id, { revision, hash, name, bytes }) {
  const dir = this.location(id), extension = extname(name).toLowerCase();
  if (!Number.isSafeInteger(revision) || revision < 1 || !hashPattern.test(hash) || digest(bytes) !== hash) throw Error('打开版本的原件校验失败。');
  officePackage(bytes, extension, {sanitize:false});
  fs.mkdirSync(dir,{recursive:true});
  const manifest = join(dir,'edit.json');
  let state = this.state(id);
  if (state && !state.closed && (state.extension !== extension || state.baseRevision !== revision || state.baseHash !== hash)) {
    if (digest(this.bytes(state)) !== state.baseHash) throw Error('资料库已有新版本。工作文件已保留，请先检查外部修改。');
    state = null;
  }
  if (!state || state.closed) {
    const file = 'editable-'+randomUUID()+extension;
    state = {id, baseRevision:revision, baseHash:hash, name, extension, file, path:join(dir,file)};
    fs.writeFileSync(state.path,bytes,{flag:'wx'});
    atomicJSON(manifest,state);
  }
  const working = this.bytes(state);
  officePackage(working,state.extension,{sanitize:false});
  return {path:state.path,id,openedHash:digest(working),baseRevision:state.baseRevision,baseHash:state.baseHash,
    warning:'请保存这个工作副本。回到 WouldBag 后，修改会回存为新版本。'};
 }
 status(id) {
  const state = this.state(id);
  if (!state || state.closed) return {changed:false};
  const bytes = this.bytes(state), hash = digest(bytes);
  if (hash === state.baseHash) return {changed:false,path:state.path};
  officePackage(bytes,state.extension,{sanitize:false});
  return {changed:true,hash,name:state.name,bytes:bytes.toString('base64'),baseRevision:state.baseRevision,baseHash:state.baseHash,path:state.path};
 }
 finish(id, receipt) {
  const state = this.state(id);
  if (!state || state.closed || state.baseHash !== receipt.baseHash || state.baseRevision !== receipt.baseRevision ||
      !hashPattern.test(receipt.hash) || (!receipt.copied && receipt.revision !== state.baseRevision+1)) throw Error('版本回执不匹配，外部工作副本已保留。');
  const next = receipt.copied ? {...state,closed:true} : {...state,baseHash:receipt.hash,baseRevision:receipt.revision};
  atomicJSON(join(this.location(id),'edit.json'),next);
 }
 list() {
  if (!fs.existsSync(this.root)) return [];
  return fs.readdirSync(checkedPath(this.root), {withFileTypes:true}).filter(file=>file.isDirectory()&&uuid.test(file.name)).map(file=>file.name).filter(id=>{
    try { const state=this.state(id); return state&&!state.closed; } catch { return false; }
  });
 }
}

export class OfficeEditing extends OfficeWorkingFiles {
 constructor(lib,actor,root) { super(join(root,'working-files')); this.lib=lib; this.actor=actor; }
 prepare(id,revision) {
  const record=this.lib.get(this.actor,id);
  if(record.deletedAt||record.kind!=='resource'||record.assets.length!==1||(revision!=null&&record.revision!==revision))throw Error('请从当前版本打开含单一原件的在库资料。');
  const metadata=this.lib.assetMetadata(this.actor,record.assets[0]);
  if(metadata.size>OFFICE_EDIT_MAX_BYTES)throw Error('编辑工作副本上限为 10 MiB。');
  return super.prepare(id,{...this.lib.asset(this.actor,metadata.hash),revision:record.revision});
 }
 status(id) {
  const state=super.status(id);
  if(!state.changed)return state;
  const record=this.lib.get(this.actor,id);
  if(record.deletedAt||record.revision!==state.baseRevision||record.assets[0]!==state.baseHash)return {...state,conflict:true,message:'资料库已有修改，外部工作副本已保留。'};
  return state;
 }
 commit(id,hash,body,asCopy=false) {
  const state=super.status(id);
  if(!state.changed||state.hash!==hash)throw Error('编辑工作副本已经变化，请返回文档后重试。');
  const result=officeRevision(this.lib,this.actor,id,{workspaceId:this.lib.setting('workspaceId'),recoveryGeneration:this.lib.setting('recoveryGeneration'),
    baseRevision:state.baseRevision,baseHash:state.baseHash,hash,bytes:state.bytes,body,asCopy});
  this.finish(id,{baseRevision:state.baseRevision,baseHash:state.baseHash,hash,revision:result.record.revision,copied:result.copied});
  return result;
 }
}

export function remoteOffice(root, scope) {
 const base = new URL(scope?.base);
 const trusted=base.protocol==='https:'||(base.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(base.hostname));
 if (!trusted || base.username || base.password || base.pathname!=='/' || base.search || base.hash ||
     ![scope.workspaceId,scope.recoveryGeneration,scope.principalId].every(x=>typeof x==='string'&&uuid.test(x))) throw Error('目标 NAS 身份无效。');
 return new OfficeWorkingFiles(join(root,'remote-office',digest(JSON.stringify([base.origin,scope.workspaceId,scope.recoveryGeneration,scope.principalId]))));
}

export function prepareRemoteOffice(files, id, source) {
 return files.prepare(id,{...source,bytes:decodeOfficeBytes(source.bytes)});
}
