import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { must, sha } from './core.mjs';
import { commandId } from './library-command-format.mjs';
import { checkedPath } from './local-storage.mjs';
import { assertPlainDirectory, readConfinedFile } from './safe-object.mjs';
import { officeRevision } from './office-revision.mjs';
import { OFFICE_EDIT_MAX_BYTES } from './office-safety.mjs';
import { assertFolderContent, hasFolderArchives } from './folder-archive.mjs';
import { FolderMoves } from './folder-move.mjs';
import { hashFileSync } from './chunked-files.mjs';
import { paperNoteInfo, savePaperNote } from './paper-notes.mjs';
import { MAX_TAGS } from './web/tag-limit.mjs';
import { requestWindowsFileLink } from './request-windows-file-link.mjs';
import { projectSourceDirectories, sharedProjectTools } from './mcp-common-tools.mjs';
import { Ideas } from './ideas.mjs';

const stat = path => lstatSync(path,{throwIfNoEntry:false});
const digest = value => sha(JSON.stringify(value));
const permissions = new Map(sharedProjectTools.map(([,action,permission])=>[action,permission]));
for(const action of ['tags-apply','office-prepare','office-save'])permissions.set(action,'manage');
const inside = (root,path) => {
  const rel=relative(root,path);
  return rel!=='..' && !rel.startsWith('..'+sep) && !isAbsolute(rel);
};
const sourceAllowed = (grant, source) => projectSourceDirectories(grant).some(path=>relative(path,source)==='');
const matchingSource = (sources, path) => sources.filter(source=>inside(source,path)).sort((a,b)=>b.length-a.length)[0];

function confirmed(ctx,args) {
  must(args.confirmed===true||(ctx.grant.automaticOperations===true&&args.confirmed===undefined),
    'MCP_CONFIRM_REQUIRED','请核对预览并按用户确认的内容提交。',409);
}

function editTags(record, mode, tags) {
  if (mode==='replace') return tags;
  if (mode==='add') return [...new Set([...record.tags,...tags])];
  return record.tags.filter(tag=>!tags.includes(tag));
}

function tagPreview(ctx,args) {
  const {mode,entries}=args;
  must(Array.isArray(entries)&&entries.length>=1&&entries.length<=25,
    'MCP_BATCH_ENTRIES','每批请选择 1 至 25 条资料。');
  must(['add','remove','replace'].includes(mode)&&Array.isArray(args.tags)&&args.tags.length<=MAX_TAGS&&
    args.tags.every(value=>typeof value==='string'&&value.trim()&&value.length<=100),
    'MCP_BATCH_TAGS','请输入有效的标签及增改方式。');
  const tags=[...new Set(args.tags.map(value=>value.trim()))];
  const rows=entries.map(entry=>{
    const r=ctx.record(commandId(entry?.id));
    must(r.revision===entry.baseRevision,'REVISION_CONFLICT','有条目已被修改，请重新预览批量标签。',409);
    const after=editTags(r,mode,tags);
    must(after.length<=MAX_TAGS,'MCP_BATCH_TAGS','条目标签超过 '+MAX_TAGS+' 个。请先缩小改动范围。');
    return {id:r.id,title:r.title,kind:r.kind,revision:r.revision,before:r.tags,after};
  });
  must(new Set(rows.map(r=>r.id)).size===rows.length,'MCP_BATCH_ENTRIES','同一批次不能重复指定条目。');
  const previewDigest=digest([ctx.grant.workspaceId,ctx.grant.generation,ctx.project.id,mode,rows]);
  return {projectId:ctx.project.id,mode,rows,previewDigest};
}

export class McpProjectOperations {
  constructor(lib,{root,packages,office,executable,managed,cloudDrive,vault,modelGateway,bootstrap,requestLink=requestWindowsFileLink}) {
    this.lib=lib;
    this.root=root;
    this.packages=packages;
    this.office=office;
    this.executable=executable;
    this.managed=managed;
    this.cloudDrive=cloudDrive;
    this.vault=vault;
    this.modelGateway=modelGateway;
    this.privateRoots=[root,...(executable?[dirname(executable)]:[]),...(bootstrap?[bootstrap]:[])];
    this.requestLink=requestLink;
    this.applying=new Set();
  }

  supports(action){return permissions.has(action);}

  validateSourceRoot(path) {
    must(typeof path==='string'&&isAbsolute(path),'MCP_SOURCE_ROOT','请选择本机源目录。');
    const root=checkedPath(path);
    must(root!==dirname(root)&&!this.privateRoots.some(priv=>inside(priv,root)),
      'MCP_SOURCE_ROOT','请选择与 WouldBag 资料库分开的源目录。');
    assertPlainDirectory(root);
    return root;
  }

  checkedSource(grant,value) {
    const roots=projectSourceDirectories(grant);
    must(roots.length&&typeof value==='string'&&value.trim()&&value.length<=1024,'MCP_SOURCE_PATH','请提供已授权目录内的路径。',403);
    const path=resolve(roots[0],value), source=matchingSource(roots,path);
    must(source&&!this.privateRoots.some(priv=>inside(priv,path)||inside(path,priv)),'MCP_SOURCE_PATH','请选择授权范围内的项目文件。',403);
    return {path:checkedPath(path),authorized:this.validateSourceRoot(source)};
  }

  readRegisteredOriginal(scope, record) {
    must(scope.grant.permissions.read, 'MCP_PROJECT_PERMISSION', '项目未授权读取资料。', 403);
    const expected = record.provenance.localOriginal;
    const {path} = this.managed.locateReference(scope.actor, record.id, record.revision,
      source => this.checkedSource(scope.grant, source));
    const bytes = readConfinedFile(dirname(path), basename(path), {maxBytes: expected.size});
    must(bytes.length === expected.size && sha(bytes) === expected.sha256,
      'ORIGINAL_CHANGED', '原处文件已变化，请重新定位该修订的原件。', 409);
    return {hash: expected.sha256, size: expected.size, name: basename(path),
      mime: 'application/octet-stream', bytes};
  }

  async run(ctx,args) {
    const permission=permissions.get(args.action);
    must(permission&&(permission==='source'?projectSourceDirectories(ctx.grant).length:ctx.grant.permissions[permission]),
      'MCP_PROJECT_PERMISSION',permission==='source'?'请在目标项目的「MCP 项目授权」中添加迁移源目录。':
        '请在目标项目的「MCP 项目授权」中开启相应权限。',403);
    if(args.action==='vault-list')return this.vault.available(ctx.actor,ctx.project.id);
    if(args.action==='vault-ask'&&this.modelGateway)return this.modelGateway.callModel(ctx.actor,{
      keyId:args.keyId,prompt:args.prompt,requestId:args.requestId,scope:'project',projectId:ctx.project.id,
      agentId:'mcp-project',projectGrantContext:ctx,maxRetries:0,
    },{entrypoint:'mcp-project',trustedVaultGrant:true});
    if(args.action==='vault-ask')return this.vault.ask(ctx,args);
    if(args.action==='tags-preview')return tagPreview(ctx,args);
    if(args.action==='project-recycle'){
      must(args.confirmed===true&&Array.isArray(args.entries)&&args.entries.length>=1&&args.entries.length<=25,'MCP_RECYCLE_INPUT','请确认 1 至 25 条待回收的资料。');
      return this.lib.once(ctx.actor,'project-recycle-'+ctx.project.id+'-'+commandId(args.requestId),{entries:args.entries},()=>{
        const selected=args.entries.map(item=>{
          const record=ctx.record(commandId(item.id));
          must(['resource','note','output','inbox'].includes(record.kind)&&record.projectIds.length===1&&record.revision===item.baseRevision,
            'MCP_RECYCLE_CHANGED','条目必须独属于当前项目并匹配指定修订。',409);
          return record;
        });
        must(new Set(selected.map(r=>r.id)).size===selected.length,'MCP_RECYCLE_INPUT','条目编号重复。');
        for(const record of selected){
          const current=ctx.record(record.id);
          this.lib.trash(ctx.actor,current.id,current.revision);
        }
        return {recycled:selected.map(r=>r.id)};
      },ctx.guard);
    }
    if(args.action==='drive-status'){
      const {providers,job}=this.cloudDrive.status();
      return {providers:providers.map(p=>({provider:p.provider,configured:!!p.folder,auto:p.auto===true,lastPublished:p.lastPublished??null})),job:job?{state:job.state,action:job.action,provider:job.provider,processed:job.processed??0,
        ...(job.state==='failed'?{errorCode:job.errorCode??'CLOUD_DRIVE_FAILED'}:{})}:null};
    }
    if(args.action==='file-reference'){
      const {path}=this.checkedSource(ctx.grant,args.source);
      const [prepared]=this.managed.prepare([path]);
      must(prepared.ticket,'MCP_REFERENCE_INVALID',prepared.error||'无法核验本机文件。');
      try{
        const current=ctx.guard();
        this.checkedSource(current.grant,path);
        const result=this.managed.commit(current.actor,prepared.ticket,{projectIds:[ctx.project.id]},'reference');
        return {id:result.record.id,revision:result.record.revision,sha256:prepared.hash,duplicate:result.duplicate,sourceRetained:true};
      }finally{this.managed.tickets.delete(prepared.ticket);}
    }
    if(args.action==='tags-apply'){
      confirmed(ctx,args);
      return this.lib.once(ctx.actor,'mcp-tags-'+ctx.project.id+'-'+commandId(args.requestId),
        {entries:args.entries,mode:args.mode,tags:args.tags,previewDigest:args.previewDigest},()=>{
          const preview=tagPreview(ctx,args);
          must(preview.previewDigest===args.previewDigest||(ctx.grant.automaticOperations===true&&args.previewDigest===undefined),
            'MCP_PREVIEW_CHANGED','标签方案已变更，请重新预览。',409);
          const records=preview.rows.map(row=>{
            const changed=JSON.stringify(row.before)!==JSON.stringify(row.after);
            if(!changed)return {id:row.id,revision:row.revision,tags:row.after,changed:false};
            const patch={tags:row.after};
            const saved=row.kind==='idea'?new Ideas(this.lib).edit(ctx.actor,row.id,row.revision,patch):
              this.lib.edit(ctx.actor,row.id,row.revision,patch);
            must(saved.status===200,'REVISION_CONFLICT','批量标签遇到修订冲突。',409);
            return {id:row.id,revision:saved.record.revision,tags:row.after,changed:true};
          });
          return {projectId:ctx.project.id,records};
        },ctx.guard);
    }
    if(args.action.startsWith('package-'))return this.package(ctx,args);
    if(args.action.startsWith('migration-'))return this.migration(ctx,args);
    const record=ctx.record(commandId(args.id),args.revision);
    if(args.action==='office-from-file'){
      confirmed(ctx,args);
      const {path}=this.checkedSource(ctx.grant,args.source);
      const base=ctx.record(record.id,args.baseRevision);
      must(base.assets.length===1&&base.assets[0]===args.baseHash,'OFFICE_EDIT_SOURCE','请核对原文件的版本和哈希。',409);
      const original=this.lib.assetMetadata(ctx.actor,args.baseHash);
      must(extname(original.name).toLowerCase()===extname(path).toLowerCase(),'OFFICE_EDIT_FORMAT','编辑稿与原件扩展名不同。');
      const bytes=readConfinedFile(dirname(path),basename(path),{maxBytes:OFFICE_EDIT_MAX_BYTES});
      must(sha(bytes)===args.hash,'OFFICE_EDIT_HASH','编辑稿内容已变化。',409);
      const saved=officeRevision(this.lib,ctx.actor,record.id,{workspaceId:ctx.grant.workspaceId,recoveryGeneration:ctx.grant.generation,
        baseRevision:args.baseRevision,baseHash:args.baseHash,hash:args.hash,bytes:bytes.toString('base64'),asCopy:false,body:null});
      return {id:saved.record.id,revision:saved.record.revision,sha256:saved.record.assets[0]};
    }
    if(args.action==='paper-excerpt'){
      const asset=record.assets.includes(args.hash)&&this.lib.assetMetadata(ctx.actor,args.hash);
      must(asset&&(asset.mime==='application/pdf'||/\.pdf$/i.test(asset.name))&&Number.isSafeInteger(args.revision)&&args.revision>0&&Number.isSafeInteger(args.page)&&args.page>0,'MCP_PAPER_SOURCE','请核对 PDF 的修订、哈希与页码。');
      must(typeof args.quote==='string'&&args.quote.trim()&&args.quote.length<=4000&&
        (args.comment===undefined||typeof args.comment==='string'&&args.comment.length<=8000),'MCP_PAPER_EXCERPT','引文或批注长度无效。');
      return this.lib.once(ctx.actor,'paper-excerpt-'+commandId(args.requestId),{...args,projectId:ctx.project.id},()=>{
        const note=this.lib.create(ctx.actor,{kind:'note',type:'note',privacy:'private',title:(record.title.slice(0,200)+' · 第 '+args.page+' 页摘录'),
          body:args.quote.split('\n').map(line=>'> '+line).join('\n')+(args.comment?'\n\n'+args.comment:''),projectIds:[ctx.project.id],
          sources:[{id:record.id,revision:record.revision,page:args.page}],provenance:{paperExcerpt:{hash:args.hash,page:args.page}}});
        return {id:note.id,revision:note.revision,paperId:record.id,page:args.page};
      },ctx.guard);
    }
    if(args.action==='office-prepare')return this.office.prepare(record.id,record.revision);
    if(args.action==='office-status'){
      const {bytes,...metadata}=this.office.status(record.id);
      return metadata;
    }
    if(args.action==='office-save'){
      confirmed(ctx,args);
      const result=this.office.commit(record.id,args.hash,null,args.asCopy===true);
      return {id:result.record.id,revision:result.record.revision,title:result.record.title,copied:result.copied,
        sha256:result.record.assets[0]};
    }
    if(args.action==='paper-note')return paperNoteInfo(this.lib,ctx.actor,record.id);
    return this.lib.once(ctx.actor,'mcp-paper-'+ctx.project.id+'-'+commandId(args.requestId),
      {id:record.id,replies:args.replies},
      ()=>savePaperNote(this.lib,ctx.actor,record.id,{mode:'merge',replies:args.replies}),ctx.guard);
  }

  package(ctx,args) {
    if(args.action==='package-preview')return this.packages.preview(ctx.actor,ctx.project.id);
    const id=commandId(args.previewId);
    if(args.action==='package-start'){
      confirmed(ctx,args);
      if(this.packages.job?.id!==id){
        must(this.packages.prepared?.id===id&&this.packages.prepared.project.id===ctx.project.id,
          'EXPORT_PREVIEW_CHANGED','找不到此项目的有效导出预览，请重新预览。',409);
        return this.packages.start(ctx.actor,id);
      }
    }
    const job=this.packages.state(ctx.actor,id);
    must(job.projectId===ctx.project.id,'EXPORT_NOT_FOUND','当前项目中找不到此次导出。',404);
    return args.action==='package-cancel'?this.packages.cancel(ctx.actor,id):this.packages.status(ctx.actor,id);
  }

  async migration(ctx,args) {
    const sources=projectSourceDirectories(ctx.grant);
    if(args.action==='migration-list'){
      must(typeof (args.directory??'')==='string','MCP_SOURCE_PATH','请提供授权目录或其中的子目录。',403);
      const requested=resolve(sources[0],args.directory??'.'),offset=args.offset??0;
      const source=matchingSource(sources,requested);
      let directory;
      if(source){
        must(!this.privateRoots.some(priv=>inside(priv,requested)),'MCP_SOURCE_PATH','此目录属于应用内部存储。',403);
        directory=resolve(this.browsableSource(ctx,source),relative(source,requested));
      }
      else if(isAbsolute(args.directory??'')){
        for(const root of sources){
          try {
            if(stat(root)?.isSymbolicLink()&&inside(this.browsableSource(ctx,root),requested)){directory=requested;break;}
          } catch { /* Other unavailable roots do not affect this lookup. */ }
        }
      }
      must(directory&&typeof (args.nameContains??'')==='string'&&
        (args.nameContains??'').length<=120&&Number.isSafeInteger(offset)&&offset>=0&&offset<=100000,
        'MCP_SOURCE_PATH','请使用授权目录或其中的子目录，以及有效分页。',403);
      assertPlainDirectory(checkedPath(directory));
      const term=(args.nameContains??'').trim().toLowerCase();
      const rows=[];
      for(const entry of readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
        if(!entry.name.toLowerCase().includes(term)||(!entry.isDirectory()&&!entry.isFile()))continue;
        try{
          const path=checkedPath(resolve(directory,entry.name)),info=stat(path);
          if(this.privateRoots.some(priv=>inside(priv,path))&&!this.privateRoots.some(priv=>inside(priv,directory)))continue;
          if(info&&(info.isDirectory()||(info.isFile()&&info.nlink===1)))rows.push({
            name:entry.name,path,kind:info.isDirectory()?'folder':'file',bytes:info.isFile()?info.size:null});
        }catch { /* Skip protected or removed entries. */ }
      }
      return {projectId:ctx.project.id,directory,sourceDirectories:sources,automaticOperations:ctx.grant.automaticOperations===true,entries:rows.slice(offset,offset+20),
        total:rows.length,nextOffset:offset+20<rows.length?offset+20:null};
    }
    this.lib.db.exec("CREATE TABLE IF NOT EXISTS mcp_project_migrations (id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT NOT NULL, plan TEXT NOT NULL, pin TEXT NOT NULL, state TEXT NOT NULL, result TEXT, expires INTEGER NOT NULL)");
    const moves=new FolderMoves(this.lib,this.root,()=>ctx.guard().actor);
    const db=this.lib.db, scope=moves.workspace();
    if(args.action==='migration-preview'){
      must(typeof args.source==='string'&&args.source.trim()&&args.source.length<=1024,
        'MCP_SOURCE_PATH','请提供文件或文件夹路径。');
      const {path,authorized}=this.checkedSource(ctx.grant,args.source);
      const file=stat(path)?.isFile();
      const info=file?moves.planFile(path,ctx.project.id):moves.plan(path,ctx.project.id);
      const pin=file?moves.preparedFile:moves.prepared;
      const expires=Date.now()+30*60*1000;
      const plan={...info,kind:file?'file':'folder',link:file?'file-symbolic-link':'directory-junction',
        projectId:ctx.project.id,projectRevision:ctx.project.revision,authorized,expiresAt:new Date(expires).toISOString(),
        sha256:file?JSON.parse(pin.manifest).files[0].sha256:pin.sha256};
      const signed={...plan,previewDigest:digest([plan,pin])};
      db.prepare("DELETE FROM mcp_project_migrations WHERE state='previewed' AND expires<?").run(Date.now()-86400000);
      db.prepare("INSERT INTO mcp_project_migrations VALUES(?,?,?,?,?,'previewed',NULL,?)")
        .run(pin.id,scope,ctx.project.id,JSON.stringify(signed),JSON.stringify(pin),expires);
      return signed;
    }
    const id=commandId(args.previewId);
    const row=db.prepare("SELECT * FROM mcp_project_migrations WHERE id=? AND scope=? AND project_id=?").get(id,scope,ctx.project.id);
    must(row,'MCP_PREVIEW_NOT_FOUND','在当前项目中找不到此迁移预览。',404);
    const plan=JSON.parse(row.plan),pin=JSON.parse(row.pin);
    if(args.action==='migration-verify')return this.inspectMigration(moves,ctx,plan,pin);
    confirmed(ctx,args);
    must(!this.applying.has(id),'MCP_MIGRATION_BUSY','此预览正在执行，请查询回执。',409);
    const {previewDigest,...signed}=plan;
    must(args.previewDigest===previewDigest&&digest([signed,pin])===previewDigest,
      'MCP_PREVIEW_CHANGED','预览已改变，请重新核对。',409);
    if(row.result)return JSON.parse(row.result);
    let error;
    if(row.state==='applying')error=new Error('前次处理已中断，已核对原件和归档状态。');
    else {
      must((ctx.grant.automaticOperations||row.expires>Date.now())&&ctx.project.revision===plan.projectRevision&&
        sourceAllowed(ctx.grant,plan.authorized)&&this.validateSourceRoot(plan.authorized)===plan.authorized,
        'MCP_PREVIEW_CHANGED','预览已到期，或项目与授权目录已经变化。',409);
      const here=plan.kind==='file'?moves.planFile(plan.source,ctx.project.id):moves.plan(plan.source,ctx.project.id);
      const current=plan.kind==='file'?moves.preparedFile:moves.prepared;
      must(['device','inode','sourceMtime','manifest'].every(key=>current[key]===pin[key])&&here.crossVolume===plan.crossVolume&&!stat(plan.target),
        'MCP_SOURCE_CHANGED','原件或归档位置已变化，请重新预览。',409);
      db.prepare("UPDATE mcp_project_migrations SET state='applying' WHERE id=?").run(id);
      this.applying.add(id);
      try{
        if(plan.kind==='file'){
          moves.preparedFile=pin;
          const staged=moves.beginFileMove(id);
          if(staged.needsLinkPermission){
            await ctx.reportApproval?.(plan.source);
            const current=ctx.guard();
            must(sourceAllowed(current.grant,plan.authorized),'MCP_SOURCE_CHANGED','授权目录已经改变。',409);
            await this.requestLink(this.executable,staged);
          }
          const current=ctx.guard();
          must(sourceAllowed(current.grant,plan.authorized),'MCP_SOURCE_CHANGED','授权目录已经改变。',409);
          moves.finishFileMove(id);
        }else{moves.prepared=pin;moves.move(id);}
      }catch(problem){error=problem;}
      finally{this.applying.delete(id);}
    }
    if(error){
      try{
        // A revoked or interrupted request may roll back its own staging only.
        const recovery=new FolderMoves(this.lib,this.root,()=>ctx.actor);
        if(recovery.pending().some(item=>item.id===id))recovery.recover(id);
      }catch{error=new Error('部分原件需在 WouldBag 的迁移恢复面板中核对。');}
    }
    const verified=this.inspectMigration(moves,ctx,plan,pin);
    const result=verified.state==='verified'?verified:{ok:false,...verified,code:error?.code??'MIGRATION_NOT_VERIFIED',
      message:String(error?.message??'请核对原链接和归档文件。').slice(0,500)};
    db.prepare("UPDATE mcp_project_migrations SET state='finished',result=? WHERE id=?").run(JSON.stringify(result),id);
    return result;
  }

  browsableSource(ctx, source) {
    if(!stat(source)?.isSymbolicLink())return this.validateSourceRoot(source);
    const row=hasFolderArchives(this.lib.db)&&this.lib.db.prepare(
      "SELECT * FROM folder_archives WHERE source=? COLLATE NOCASE AND state='archived'"
    ).get(source);
    must(row?.entry_id&&!row.file_name,'MCP_SOURCE_ROOT','此链接没有对应的目录归档。',409);
    const record=ctx.record(row.entry_id);
    const moves=new FolderMoves(this.lib,this.root,()=>ctx.actor), target=moves.target(row.id);
    must(record.provenance?.folderArchive?.id===row.id&&moves.ourJunction(source,target)&&relative(realpathSync(source),target)==='',
      'MCP_SOURCE_ROOT','已归档目录的链接目标已经变化。',409);
    assertPlainDirectory(checkedPath(target));
    return target;
  }

  inspectMigration(moves,ctx,plan,pin) {
    const expected={previewId:plan.id,projectId:ctx.project.id,source:plan.source,target:plan.target,sha256:plan.sha256};
    try{
      const archive=hasFolderArchives(this.lib.db)&&this.lib.db.prepare('SELECT * FROM folder_archives WHERE id=? AND workspace=?').get(pin.id,pin.workspace);
      if(!archive){
        if(!stat(plan.source)||stat(plan.source).isSymbolicLink())return {...expected,state:'source-changed'};
        const unchanged=plan.kind==='file'?
          hashFileSync(dirname(plan.source),pin.file_name).sha256===plan.sha256:
          (assertFolderContent(plan.source,JSON.parse(pin.manifest)),true);
        return {...expected,state:unchanged?'original-in-place':'source-changed'};
      }
      if(archive.state!=='archived')return {...expected,state:'needs-recovery'};
      const record=ctx.record(archive.entry_id);
      if(record.provenance?.folderArchive?.id!==pin.id)return {...expected,state:'needs-review'};
      const linkVerified=moves.ourJunction(plan.source,plan.target)&&relative(realpathSync(plan.source),plan.target)==='';
      const contentVerified=plan.kind==='file'?
        hashFileSync(dirname(plan.target),pin.file_name).sha256===plan.sha256:
        (assertFolderContent(plan.target,JSON.parse(pin.manifest)),true);
      const retainedSource=Boolean(stat(moves.holding(pin)));
      const state=linkVerified&&contentVerified&&!retainedSource?'verified':'needs-review';
      return {...expected,state,entryId:record.id,revision:record.revision,linkVerified,contentVerified,retainedSource};
    }catch{return {...expected,state:'needs-review'};}
  }
}
