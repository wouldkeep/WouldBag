import {officePackage} from './office-safety.mjs';
import {openConfinedFile,readConfinedFile} from './safe-object.mjs';
import {BLOCK_BYTES,hashFileSync} from './chunked-files.mjs';
import {configureManagedStorage,pinManagedTicket,commitManagedTicket,liveManagedActor,assertManagedRecycle} from './managed-commit.mjs';
import {sameImportContext} from './web/import-policy.mjs';
import {dataImportFormat,dataReadLimit,originalDataPreview} from './web/import-data-formats.mjs';
// Windows-owned library operations. No NAS paths, credentials or implicit migrations.
import * as fs from 'node:fs';
import {resolve,join,dirname,basename,extname,relative,isAbsolute,parse} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
const hash=b=>createHash('sha256').update(b).digest('hex');
const documentFormats=/^\.(txt|md|markdown|pdf|epub|docx|xlsx|csv|pptx)$/i;
const originalFormats=/^\.(zip|rar|7z|mph|stl|png|jpg|jpeg)$/i;
const sourceLimit=128*1024*1024;
export function atomicJSON(path,value){
  fs.mkdirSync(dirname(path),{recursive:true}); const temp=path+'.'+randomUUID()+'.tmp';
  const fd=fs.openSync(temp,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(value,null,2));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  fs.renameSync(temp,path);
}
export function checkedPath(path,{file=false}={}){
  if(path.startsWith('\\\\?\\')){path=path.slice(4);if(!/^[a-z]:[\\/]/i.test(path))throw Error('暂不托管网络共享文件');}
  const full=resolve(path); if(full.startsWith('\\\\'))throw Error('暂不托管网络共享文件');
  let current=parse(full).root;
  for(const part of full.slice(current.length).split(/[\\/]/).filter(Boolean)){
    if(/^(research[_ -]?raw|.*zotero.*|\.ssh|\.aws|\.codex|\.env(?:\..*)?|\.npmrc|id_(?:rsa|ed25519)|credentials?(?:\..*)?|secrets?(?:\..*)?|api[_-]?keys?(?:\..*)?|tokens?(?:\..*)?|passwords?(?:\..*)?|\.netrc|\.git-credentials)$/i.test(part)||/\.(lnk|url|sqlite|sqlite3|db|pem|key|pfx|p12)$/i.test(part))throw Error('受保护位置或凭据文件，未移动');
    current=join(current,part);
    if(fs.existsSync(current)&&fs.lstatSync(current).isSymbolicLink())throw Error('链接或重解析目录不支持托管');
  }
  const extension=extname(full);
  if(file&&(!fs.statSync(full).isFile()||(!documentFormats.test(extension)&&!originalFormats.test(extension)&&!dataImportFormat(full))))throw Error('此格式不支持本机导入');
  return full;
}
const inside=(root,path)=>{const r=relative(root,path);return !r||!r.startsWith('..')&&!isAbsolute(r);};
export function rootLayout(root){root=checkedPath(root);return {root,stateDir:join(root,'state'),objectsDir:join(root,'objects'),backupRoot:join(root,'backups')};}
export class ManagedStorage{
  constructor(lib,root,options){this.lib=lib;this.root=resolve(root);this.tickets=new Map();this.busy=false;configureManagedStorage(this,options);}
  inspectSource(path){
    path=checkedPath(path,{file:true});
    const stat=fs.statSync(path);
    if(inside(this.root,path))throw Error('文件已在托管目录中');
    if(stat.nlink!==1)throw Error('不支持硬链接文件');
    if(stat.size>sourceLimit)throw Error('单文件不能超过 128 MiB');
    const {size,sha256}=hashFileSync(dirname(path),basename(path),{maxBytes:sourceLimit});
    if(stat.size!==size)throw Error('源文件已变化，请重新选择');
    return {path,hash:sha256,size,mtime:stat.mtimeMs,dev:stat.dev,ino:stat.ino,committed:false};
  }
  prepare(paths){
    if(this.busy)throw Error('正在迁移，暂停导入');
    return paths.map(path=>{try{
      const ticket=this.inspectSource(path),extension=extname(ticket.path).toLowerCase(),id=randomUUID();
      // Opaque formats only need a pinned source. Do not send their bytes to the WebView.
      const data=dataImportFormat(ticket.path);
      const bytes=documentFormats.test(extension)||data&&ticket.size<=dataReadLimit?fs.readFileSync(ticket.path):null;
      if(bytes&&hash(bytes)!==ticket.hash)throw Error('源文件已变化，请重新选择');
      if(/^\.(xlsx|csv|pptx)$/i.test(extension))officePackage(bytes,extension);
      pinManagedTicket(this,ticket);this.tickets.set(id,ticket);
      const stored = this.lib.db.prepare('SELECT size FROM assets WHERE hash=?').get(ticket.hash);
      const storage = { size: ticket.size, sourcePath: ticket.path, sourceVolume: parse(ticket.path).root,
        libraryVolume: parse(this.root).root,
        alreadyStored: stored?.size === ticket.size && fs.existsSync(join(this.lib.objectsDir, ticket.hash)) };
      return {ticket:id,name:basename(ticket.path),hash:ticket.hash,storage,
        ...(bytes?{bytes:bytes.toString('base64')}:{originalOnly:true,...(data?{dataPreview:originalDataPreview(ticket.path)}:{})})};
    }catch(e){return {name:basename(path),error:e.message};}});
  }
  verify(ticket){
    const t=this.tickets.get(ticket);if(!t)throw Error('文件选择已过期，请重新选择');
    const path=checkedPath(t.path,{file:true}),changed=()=>Error('源文件已变化，保留原文件');
    const matches=s=>s.dev===t.dev&&s.ino===t.ino&&s.size===t.size&&s.mtimeMs===t.mtime;
    const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
    const s=fs.statSync(path);
    if(inside(this.root,path)||s.nlink!==1||s.size>sourceLimit||!matches(s))throw changed();
    const opened=openConfinedFile(dirname(path),basename(path));
    try{
      // Bind the old numeric ticket fields to this exact open handle. The
      // bigint identity below also detects replacement/change while hashing.
      if(!matches(fs.fstatSync(opened.fd)))throw changed();
      const block=Buffer.alloc(BLOCK_BYTES);
      function checkContent(fd){
        const checksum=createHash('sha256');
        let size=0;
        while(true){
          const bytes=fs.readSync(fd,block,0,block.length,size);
          if(!bytes)break;
          size+=bytes;
          if(size>t.size)throw changed();
          checksum.update(block.subarray(0,bytes));
        }
        if(size!==t.size||checksum.digest('hex')!==t.hash)throw changed();
      }
      checkContent(opened.fd);
      checkedPath(path,{file:true});
      const current=openConfinedFile(dirname(path),basename(path));
      try{
        if(!same(opened.stat,current.stat)||!same(opened.stat,fs.fstatSync(opened.fd,{bigint:true})))throw changed();
        // A file system can assign the same timestamp to changes in the same clock tick.
        // Re-read against the preview digest before accepting a stable source.
        checkContent(current.fd);
        if(!same(current.stat,fs.fstatSync(current.fd,{bigint:true}))||!same(current.stat,fs.statSync(path,{bigint:true})))throw changed();
      }finally{fs.closeSync(current.fd);}
      return t;
    }finally{fs.closeSync(opened.fd);}
  }
  selectMode(ticket,mode){
    if(!['move','copy','reference'].includes(mode))throw Error('请选择有效的原件保存方式');
    const t=this.tickets.get(ticket);
    if(!t)throw Error('文件选择已过期，请重新选择');
    if(t.mode&&t.mode!==mode)throw Error('此文件已开始按选定方式处理，请重新选择文件');
    t.mode=mode;
    return t;
  }
  commit(actor,ticket,input,mode='move'){
    if(mode==='reference')return this.linkReference(actor,ticket,input);
    if(this.selectMode(ticket,mode).remote)throw Error('此文件先前已提交到 NAS，请重新选择文件');
    return commitManagedTicket(this,actor,ticket,input);
  }
  referenceTable(){
    return !!this.lib.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_original_references'").get();
  }
  writeReference(id,t){
    // The path belongs to the native runtime. It is never put in record text,
    // asset URLs, the Chat bridge or the project ZIP.
    this.lib.db.exec(`CREATE TABLE IF NOT EXISTS local_original_references (
      entry_id TEXT PRIMARY KEY REFERENCES entries(id), path TEXT NOT NULL, sha256 TEXT NOT NULL,
      size INTEGER NOT NULL, generation TEXT NOT NULL
    )`);
    this.lib.db.prepare(`INSERT INTO local_original_references VALUES(?,?,?,?,?)
      ON CONFLICT(entry_id) DO UPDATE SET path=excluded.path, sha256=excluded.sha256, size=excluded.size, generation=excluded.generation`)
      .run(id,t.path,t.hash,t.size,this.lib.setting('recoveryGeneration'));
  }
  linkReference(actor,ticket,input){
    if(this.busy)throw Error('正在迁移，暂停导入');
    const current=liveManagedActor(this,actor);
    const t=this.selectMode(ticket,'reference');
    assertManagedRecycle(this,t,current);
    if(t.linkResult)return t.linkResult;
    this.verify(ticket);
    const name=basename(t.path);
    const provenance={originalName:name,importPurpose:String(input?.provenance?.importPurpose??'').trim(),
      localOriginal:{sha256:t.hash,size:t.size}};
    const data={kind:'resource',type:'reference',privacy:'private',lifecycle:'raw',title:name,projectIds:input?.projectIds??[],provenance};
    t.linkResult=this.lib.transaction(()=>{
      assertManagedRecycle(this,t,liveManagedActor(this,actor));
      if(this.referenceTable()){
        const matches=this.lib.db.prepare(`SELECT entries.record FROM local_original_references r JOIN entries ON entries.id=r.entry_id
          WHERE r.path=? AND r.sha256=? AND r.generation=? AND entries.deleted=0`)
          .all(t.path,t.hash,this.lib.setting('recoveryGeneration'));
        const same=matches.map(row=>JSON.parse(row.record)).find(row=>row.provenance?.localOriginal?.sha256===t.hash&&sameImportContext(row,data));
        if(same)return {record:same,duplicate:true,sourceRetained:true,receipt:false};
      }
      const record=this.lib.create(current,data);
      this.writeReference(record.id,t);
      return {record,duplicate:false,sourceRetained:true,receipt:false};
    });
    return t.linkResult;
  }
  linkedRecord(actor,id,revision){
    const owner=liveManagedActor(this,actor);
    const head=this.lib.get(owner,id);
    const record=revision===undefined?head:this.lib.get(owner,id,revision);
    if(head.deletedAt||record.deletedAt||!record.provenance?.localOriginal)throw Error('此资料没有可用的原处文件关联');
    return record;
  }
  locateReference(actor,id,revision,authorizePath){
    const record=this.linkedRecord(actor,id,revision);
    const {sha256,size}=record.provenance.localOriginal;
    const link=this.referenceTable()&&this.lib.db.prepare('SELECT * FROM local_original_references WHERE entry_id=?').get(id);
    if(!link||link.generation!==this.lib.setting('recoveryGeneration')||link.sha256!==sha256||link.size!==size)
      throw Error('此电脑尚未定位这份原件，请重新定位');
    authorizePath?.(link.path);
    let actual;
    try{actual=this.inspectSource(link.path);}catch{throw Error('原处文件暂时不可用，请重新定位');}
    if(actual.hash!==sha256||actual.size!==size)throw Error('原处文件内容已变化，请重新定位同一原件，或将新文件另行导入');
    return {path:actual.path};
  }
  readMarkdownReference(actor,id,revision){
    const record=this.linkedRecord(actor,id,revision);
    const limit=4*1024*1024, expected=record.provenance.localOriginal;
    if(!/\.(md|markdown)$/i.test(record.provenance.originalName||'')||expected.size>limit)
      throw Error('此关联原件不支持 Markdown 预览');
    const {path}=this.locateReference(actor,id,record.revision);
    const bytes=readConfinedFile(dirname(path),basename(path),{maxBytes:limit});
    if(bytes.length!==expected.size||hash(bytes)!==expected.sha256)
      throw Error('原处文件内容已变化，请重新定位同一原件');
    return {bytes:bytes.toString('base64')};
  }
  relinkReference(actor,id,revision,path){
    if(this.busy)throw Error('正在迁移，暂停文件定位');
    const record=this.linkedRecord(actor,id,revision);
    const t=this.inspectSource(path),expected=record.provenance.localOriginal;
    if(t.hash!==expected.sha256||t.size!==expected.size)throw Error('所选文件与登记的原件不同');
    // A historical revision may be used to locate its original. It may not rebind a different current original.
    const head=this.linkedRecord(actor,id);
    if(head.provenance.localOriginal.sha256!==t.hash||head.provenance.localOriginal.size!==t.size)
      throw Error('当前修订已关联其他原件');
    this.lib.transaction(()=>this.writeReference(id,t));
    return {located:true};
  }
  recyclingReceipt(actor,ticket){
    const current=liveManagedActor(this,actor),t=this.verify(ticket);assertManagedRecycle(this,t,current);if(t.mode!=='move'||!t.committed||t.recycled||t.sourceRetained)throw Error('没有待回收的本次入库凭证');
    const record=this.lib.raw(t.recordId);if(!record?.assets.includes(t.hash)||hash(this.lib.asset(current,t.hash).bytes)!==t.hash)throw Error('托管原件不可用，保留源文件');
    return {path:t.path,hash:t.hash};
  }
  acknowledge(ticket){const t=this.tickets.get(ticket);if(t)t.recycled=true;}
}
function manifest(root){const out=[];function walk(path){for(const item of fs.readdirSync(path,{withFileTypes:true})){if(item.name==='.wouldbag-open.lock')continue;const p=join(path,item.name);if(item.isSymbolicLink())throw Error('托管目录含链接，迁移已停止');if(item.isDirectory())walk(p);else if(item.isFile())out.push({path:relative(root,p),size:fs.statSync(p).size,sha256:hash(fs.readFileSync(p))});}}walk(root);return out.sort((a,b)=>a.path.localeCompare(b.path));}
export function planMove(source,target){
  source=checkedPath(source);target=checkedPath(target);
  if(inside(source,target)||inside(target,source))throw Error('新旧根目录不能相同或互相包含');
  if(fs.existsSync(target)&&fs.readdirSync(target).some(name=>name!=='.wouldbag-open.lock'))throw Error('新根目录必须为空，避免覆盖其他资料');
  const files=manifest(source),bytes=files.reduce((n,f)=>n+f.size,0);let parent=target;while(!fs.existsSync(parent))parent=dirname(parent);
  const s=fs.statfsSync(parent),free=Number(s.bavail)*Number(s.bsize),required=bytes+Math.max(64*1024*1024,bytes*.1);
  if(free<required)throw Error('目标空间不足，尚未更改当前库');
  return {source,target,bytes,free,required,files};
}
export function copyVerified(plan){
  // Caller has stopped writes and checkpointed SQLite. Old root is deliberately retained.
  fs.mkdirSync(plan.target,{recursive:true});
  for(const file of plan.files){const dest=join(plan.target,file.path);fs.mkdirSync(dirname(dest),{recursive:true});fs.copyFileSync(join(plan.source,file.path),dest,fs.constants.COPYFILE_EXCL);const fd=fs.openSync(dest,'r+');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}
  if(JSON.stringify(manifest(plan.target))!==JSON.stringify(plan.files))throw Error('目标校验失败，旧库继续使用；目标副本保留供检查');
  return plan.target;
}
