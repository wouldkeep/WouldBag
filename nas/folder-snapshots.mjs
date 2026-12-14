import {mkdirSync,mkdtempSync,renameSync,rmSync,lstatSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {assertArchiveContent,assertFolderContent,contentStorage,folderArchiveFileLocation,folderBlobLocation,folderBlobRoot,folderFingerprint,folderLocation,hasFolderArchives,readFolderArchive,scanFolder} from './folder-archive.mjs';
import {copyCheckedFileSync,hashFileSync} from './chunked-files.mjs';
import {assertPlainDirectory} from './safe-object.mjs';

function usingStage(parent, work) {
  mkdirSync(parent, {recursive:true,mode:0o700});
  assertPlainDirectory(parent);
  const temporary=mkdtempSync(join(parent,'.capture-'));
  const owned=lstatSync(temporary,{bigint:true});
  try{return work(temporary);}
  finally{
    const actual=lstatSync(temporary,{bigint:true,throwIfNoEntry:false});
    if(actual&&actual.dev===owned.dev&&actual.ino===owned.ino&&!actual.isSymbolicLink()&&dirname(resolve(temporary))===resolve(parent))
      rmSync(temporary,{recursive:true,force:false});
  }
}

function matchesBlob(root, file) {
  const location=folderBlobLocation(file.sha256);
  if (!lstatSync(join(root,dirname(location)),{throwIfNoEntry:false})) return false;
  const actual=hashFileSync(root,location);
  if (actual.sha256!==file.sha256||actual.size!==file.size) throw Error('工作区快照文件校验失败。');
  return true;
}

function captureBytes(lib,root,row,{afterCopy=()=>{}}={}){
  const live=join(root,folderLocation(row.id)),manifest=scanFolder(live);
  const sha256=folderFingerprint(manifest),totalBytes=manifest.files.reduce((sum,file)=>sum+file.size,0);
  const known=readFolderArchive(lib.db,row.id,row.entry_id,sha256);
  if (known?.snapshot) {
    assertArchiveContent(root,known);
    return {...known,addedBytes:0,reusedBytes:totalBytes};
  }

  return usingStage(join(root,folderBlobRoot), temporary=>{
    const newBlobs=new Map();
    for (const file of manifest.files) {
      if (newBlobs.has(file.sha256)||matchesBlob(root,file)) continue;
      const directory=join(temporary,file.sha256);
      mkdirSync(directory,{mode:0o700});
      copyCheckedFileSync(live,file.path,directory,'data',file);
      newBlobs.set(file.sha256,file);
    }
    afterCopy(live);
    assertFolderContent(live,manifest);
    let addedBytes=0;
    for (const file of newBlobs.values()) {
      if (matchesBlob(root,file)) continue;
      const target=join(root,dirname(folderBlobLocation(file.sha256)));
      try {
        // Publish a complete directory. A concurrent, populated target cannot be overwritten.
        renameSync(join(temporary,file.sha256),target);
        addedBytes+=file.size;
      } catch(error) {
        if (!['EEXIST','ENOTEMPTY','EPERM'].includes(error.code)||!matchesBlob(root,file)) throw error;
      }
    }
    return {manifest,sha256,storage:contentStorage,addedBytes,reusedBytes:totalBytes-addedBytes};
  });
}

export function copyFolderArchive(root,archive,destination) {
  mkdirSync(destination,{recursive:true,mode:0o700});
  assertPlainDirectory(destination);
  for (const path of archive.manifest.directories)
    mkdirSync(join(destination,path),{recursive:true,mode:0o700});
  for (const file of archive.manifest.files)
    copyCheckedFileSync(root,folderArchiveFileLocation(archive,file),destination,file.path,file);
}

export function openFolderSnapshotCopy(root,archive,historyRoot) {
  const parent=join(historyRoot,archive.id), destination=join(parent,archive.sha256);
  if (lstatSync(destination,{throwIfNoEntry:false})) {
    assertFolderContent(destination,archive.manifest);
    return destination;
  }
  return usingStage(parent,temporary=>{
    copyFolderArchive(root,archive,temporary);
    assertFolderContent(temporary,archive.manifest);
    try {renameSync(temporary,destination);}
    catch(error) {
      if (!['EEXIST','ENOTEMPTY','EPERM'].includes(error.code)) throw error;
      assertFolderContent(destination,archive.manifest);
    }
    return destination;
  });
}

function ensureSnapshotTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS folder_archive_snapshots (
    archive_id TEXT NOT NULL REFERENCES folder_archives(id),sha256 TEXT NOT NULL,manifest TEXT NOT NULL,
    storage TEXT NOT NULL DEFAULT 'tree',PRIMARY KEY(archive_id,sha256))`);
  if (!db.prepare('PRAGMA table_info(folder_archive_snapshots)').all().some(column=>column.name==='storage')) {
    db.exec("ALTER TABLE folder_archive_snapshots ADD COLUMN storage TEXT NOT NULL DEFAULT 'tree'");
  }
}

export function captureFolderSnapshots(lib,{actor,projectId,entryId,afterCopy}={}){
  if(!hasFolderArchives(lib.db))return {updated:0,captured:0,addedBytes:0,reusedBytes:0};
  if(lib.db.isTransaction)throw Error('请在数据库事务外更新工作区快照。');
  if(actor&&actor.role!=='owner')throw Error('工作区快照需要所有者权限。');
  if(lib.db.prepare("SELECT 1 FROM folder_archives WHERE state='pending'").get())throw Error('请先恢复未完成的文件夹搬迁。');
  const rows=lib.db.prepare("SELECT * FROM folder_archives WHERE state='archived' ORDER BY id").all();
  const root=dirname(lib.objectsDir);
  const scoped=projectId?new Set(lib.db.prepare(`WITH RECURSIVE tree(id) AS (
    VALUES(?) UNION SELECT e.id FROM entries e,json_each(e.record,'$.projectIds') p JOIN tree t ON p.value=t.id
    WHERE e.deleted=0 AND e.kind='project') SELECT id FROM tree`).all(projectId).map(r=>r.id)):null;
  let updated=0,captured=0,addedBytes=0,reusedBytes=0;
  for(const row of rows){
    const record=lib.raw(row.entry_id),ref=record.provenance?.folderArchive;
    if(entryId&&record.id!==entryId)continue;
    if(record.deletedAt||!ref||ref.id!==row.id)continue;
    if(scoped&&!record.projectIds.some(id=>scoped.has(id)))continue;
    if(ref.sha256!==row.sha256)throw Error('当前工作区条目与归档记录不一致。');
    const snapshot=captureBytes(lib,root,row,{afterCopy});
    const owner=actor??{id:record.createdBy,role:'owner'};
    lib.transaction(()=>{
      const current=lib.raw(row.entry_id);
      if(current.revision!==record.revision||lib.db.prepare('SELECT sha256 FROM folder_archives WHERE id=?').get(row.id)?.sha256!==row.sha256)
        throw Error('工作区条目已更新，请重试。');
      if(ref.snapshot===true&&ref.sha256===snapshot.sha256)return;
      ensureSnapshotTable(lib.db);
      lib.db.prepare('INSERT OR IGNORE INTO folder_archive_snapshots (archive_id,sha256,manifest,storage) VALUES(?,?,?,?)')
        .run(row.id,snapshot.sha256,JSON.stringify(snapshot.manifest),snapshot.storage);
      const saved=lib.edit(owner,record.id,record.revision,{provenance:{...record.provenance,
        folderArchive:{...ref,id:row.id,sha256:snapshot.sha256,files:snapshot.manifest.files.length,snapshot:true,storage:snapshot.storage}}});
      if(saved.status!==200)throw Error('工作区快照修订保存失败。');
      lib.db.prepare('UPDATE folder_archives SET manifest=?,sha256=? WHERE id=?')
        .run(JSON.stringify(snapshot.manifest),snapshot.sha256,row.id);
      updated++;
    });
    captured++;
    addedBytes+=snapshot.addedBytes;
    reusedBytes+=snapshot.reusedBytes;
  }
  return {updated,captured,addedBytes,reusedBytes};
}
