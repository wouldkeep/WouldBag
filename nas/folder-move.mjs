import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertFolderContent, checkedArchiveName, contentStorage, folderFingerprint, folderLocation, hasFolderArchives, readFolderArchive, scanFolder } from './folder-archive.mjs';
import { openFolderSnapshotCopy } from './folder-snapshots.mjs';
import { assertPlainDirectory, openConfinedFile } from './safe-object.mjs';
import { checkedPath } from './local-storage.mjs';
import { contained, owner } from './core.mjs';
import { copyCheckedFileSync, hashFileSync } from './chunked-files.mjs';

const identity = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const sameDirectory = (stat, row) => stat?.isDirectory() && !stat.isSymbolicLink() &&
  String(stat.dev) === row.device && String(stat.ino) === row.inode;
const sameFile = (stat, row) => stat?.isFile() && String(stat.dev) === row.device && String(stat.ino) === row.inode;
const copyIdentity = row => row.move_copy ? JSON.parse(row.move_copy) : null;
function volumeFree(path) {
  const stats = statfsSync(path,{bigint:true});
  return Number(stats.bavail*stats.bsize);
}
function flushFileCopy(path) {
  const {mode} = lstatSync(path);
  const readOnly = process.platform === 'win32' && !(mode & 0o200);
  if (readOnly) chmodSync(path,mode | 0o200);
  try {
    const fd = openSync(path,'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } finally {
    if (readOnly) chmodSync(path,mode);
  }
}
const normalized = path => resolve(path).toLowerCase();
const inside = (parent, path) => {
  const rel = relative(parent, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
};

export class FolderMoves {
  constructor(lib, root, authorize, fault = () => {}, historyRoot = join(dirname(root),'folder-history-opened')) {
    this.lib = lib;
    this.root = root;
    this.authorize = () => {
      const actor = authorize();
      owner(actor);
      return actor;
    };
    this.fault = fault;
    this.historyRoot = historyRoot;
  }

  project(actor, id) {
    if (!id) return null;
    const project = this.lib.get(actor, id);
    if (project.kind !== 'project' || project.deletedAt) throw Error('请选择当前资料库中的有效项目。');
    return project;
  }

  workspace() {
    return [this.lib.setting('workspaceId'), this.lib.setting('recoveryGeneration')].join('/');
  }

  target(id) {
    return join(this.root, folderLocation(id));
  }

  plan(path, projectId) {
    const project = this.project(this.authorize(), projectId);
    if (process.platform !== 'win32') throw Error('目录联接需要 Windows 客户端。');
    const source = checkedPath(path);
    if (source === dirname(source) || inside(this.root, source) || inside(source, this.root)) {
      throw Error('请选择独立资料目录。系统盘根目录、资料库及其上级目录不能搬迁。');
    }
    const stat = assertPlainDirectory(source), root = assertPlainDirectory(this.root);
    const id = randomUUID();
    const manifest = scanFolder(source, { guard: item => checkedPath(item) });
    const bytes = manifest.files.reduce((sum,file)=>sum+file.size,0);
    const crossVolume = stat.dev !== root.dev;
    const row = { id, project_id: project?.id ?? null, source, name: basename(source),
      device: String(stat.dev), inode: String(stat.ino), workspace: this.workspace(), crossVolume,
      manifest: JSON.stringify(manifest), sha256: folderFingerprint(manifest) };
    this.prepared = row;
    return { id, source, target: this.target(id), project: project?.title ?? null,
      files: manifest.files.length, folders: manifest.directories.length, bytes,
      crossVolume, availableBytes:crossVolume ? volumeFree(this.root) : null };
  }

  stage(row) {
    this.lib.db.exec(`CREATE TABLE IF NOT EXISTS folder_archives (
      id TEXT PRIMARY KEY, entry_id TEXT REFERENCES entries(id), source TEXT NOT NULL, name TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, workspace TEXT NOT NULL, manifest TEXT NOT NULL, sha256 TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','archived')), move_copy TEXT, file_name TEXT
    )`);
    const columns = this.lib.db.prepare('PRAGMA table_info(folder_archives)').all();
    if (!columns.some(column => column.name === 'move_copy')) this.lib.db.exec('ALTER TABLE folder_archives ADD COLUMN move_copy TEXT');
    if (!columns.some(column => column.name === 'file_name')) this.lib.db.exec('ALTER TABLE folder_archives ADD COLUMN file_name TEXT');
    this.lib.db.prepare(`INSERT INTO folder_archives (id,source,name,device,inode,workspace,manifest,sha256,state,move_copy,file_name)
      VALUES(?,?,?,?,?,?,?,?,'pending',?,?)`).run(
      row.id,row.source,row.name,row.device,row.inode,row.workspace,row.manifest,row.sha256,row.move_copy||null,row.file_name||null);
  }

  hasCopyColumn() {
    return hasFolderArchives(this.lib.db) &&
      this.lib.db.prepare('PRAGMA table_info(folder_archives)').all().some(column=>column.name==='move_copy');
  }

  planFile(path, projectId) {
    const project = this.project(this.authorize(), projectId);
    const source = checkedPath(path);
    if (inside(this.root, source)) throw Error('文件已在 WouldBag 资料库内。');
    const name = checkedArchiveName(basename(source));
    const opened = openConfinedFile(dirname(source), name);
    closeSync(opened.fd);
    const stat = opened.stat, id = randomUUID();
    const proof = hashFileSync(dirname(source), name);
    const current = identity(source), pin = {device:String(stat.dev),inode:String(stat.ino)};
    if (!sameFile(current,pin) || current.mtimeNs!==stat.mtimeNs || BigInt(proof.size)!==stat.size) {
      throw Error('文件在预览期间已变化，请重新选择。');
    }
    const manifest = {directories:[],files:[{path:name,...proof}]};
    const row = {id,source,name,file_name:name,project_id:project?.id ?? null,
      ...pin,sourceMtime:String(stat.mtimeNs),workspace:this.workspace(),
      manifest:JSON.stringify(manifest),sha256:folderFingerprint(manifest)};
    this.preparedFile = row;
    return {id,source,target:this.originalTarget(row),project:project?.title ?? null,bytes:proof.size,
      crossVolume:stat.dev!==assertPlainDirectory(this.root).dev,availableBytes:volumeFree(this.root)};
  }

  originalTarget(row) {
    return row.file_name ? join(this.target(row.id), checkedArchiveName(row.file_name)) : this.target(row.id);
  }

  beginFileMove(id) {
    const actor = this.authorize(), row = this.preparedFile;
    if (!row || row.id !== id || row.workspace !== this.workspace()) throw Error('搬迁预览已过期，请重新选择。');
    if (this.pending().length) throw Error('请先恢复未完成的搬迁。');
    this.project(actor, row.project_id);
    const source = checkedPath(row.source), side = this.side(row), target = this.originalTarget(row);
    const data = dirname(target), slot = dirname(data), archiveRoot = dirname(slot);
    const manifest = JSON.parse(row.manifest);
    const original=identity(source);
    if (!sameFile(original,row) || String(original.mtimeNs)!==row.sourceMtime || identity(side) || identity(this.holding(row))) {
      throw Error('原文件或暂存位置已变化，请重新选择。');
    }
    if (volumeFree(this.root) < manifest.files[0].size) throw Error('资料库所在磁盘空间不足。');
    mkdirSync(archiveRoot,{recursive:true,mode:0o700});
    assertPlainDirectory(archiveRoot);
    mkdirSync(slot,{mode:0o700});
    mkdirSync(data,{mode:0o700});
    const copy = assertPlainDirectory(data);
    row.move_copy = JSON.stringify({device:String(copy.dev),inode:String(copy.ino),sourceMtime:row.sourceMtime});
    this.stage(row);
    try {
      // Windows copies alternate data streams along with the file, including download-zone metadata.
      copyFileSync(source,target,constants.COPYFILE_EXCL);
      assertFolderContent(data,manifest);
      flushFileCopy(target);
      try { symlinkSync(target,side,'file'); }
      catch (error) {
        if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
        // Only the native app can ask Windows for one-time link creation.
        return {needsLinkPermission:true,side,target};
      }
      return {needsLinkPermission:false};
    } catch (error) {
      this.failFileMove(row,error);
    }
  }

  finishFileMove(id) {
    const actor = this.authorize(), plan = this.preparedFile;
    const row = plan?.id === id && this.lib.db.prepare(
      "SELECT * FROM folder_archives WHERE id=? AND state='pending' AND workspace=?").get(id,this.workspace());
    if (!row?.file_name) throw Error('搬迁预览已过期，请重新选择。');
    const target = this.originalTarget(row), side = this.side(row), holding = this.holding(row);
    const manifest = JSON.parse(row.manifest);
    let record;
    try {
      const project = this.project(actor,plan.project_id);
      checkedPath(row.source);
      if (!sameFile(identity(row.source),row) || identity(holding) || !this.ourJunction(side,target) ||
          !sameDirectory(assertPlainDirectory(dirname(target)),copyIdentity(row))) throw Error('原件、链接或归档位置已变化。');
      this.assertOriginalFile(row.source,row,manifest);
      assertFolderContent(dirname(target),manifest);
      this.fault('before-file-move',row);
      renameSync(row.source,holding);
      this.fault('after-file-move',row);
      // Publishing the staged link fails if another file has appeared at the old path.
      linkSync(side,row.source);
      if (!this.ourJunction(row.source,target) || normalized(realpathSync(row.source)) !== normalized(target)) {
        throw Error('原路径文件链接校验失败。');
      }
      unlinkSync(side);
      this.assertOriginalFile(holding,row,manifest);
      record = this.catalogArchive(actor,project,row,manifest);
    } catch (error) {
      this.failFileMove(row,error);
    }
    this.preparedFile = null;
    let retainedSource;
    try { this.releaseSource(row); }
    catch { retainedSource = holding; }
    return {entryId:record.id,source:row.source,target,files:1,...(retainedSource?{retainedSource}:{})};
  }

  assertOriginalFile(path,row,manifest) {
    const current=identity(path);
    if (!sameFile(current,row) || String(current.mtimeNs)!==copyIdentity(row).sourceMtime) throw Error('原文件已变化。');
    const {size,sha256} = hashFileSync(dirname(path),basename(path)), expected = manifest.files[0];
    if (size !== expected.size || sha256 !== expected.sha256) throw Error('原内容已变化，保留该文件。');
  }

  failFileMove(row,error) {
    try { this.rollback(row); }
    catch { throw Error('搬迁未完成。请在「搬迁并保留原路径」中查看待恢复的原件位置。'); }
    throw Error('搬迁未完成，原文件已保留。'+error.message);
  }

  catalogArchive(actor,project,row,manifest) {
    return this.lib.transaction(() => {
      const fileName = row.file_name;
      const created = this.lib.create(actor, { kind:'resource',type:'reference',lifecycle:'raw',privacy:'private',
        title:fileName?row.name.slice(0,240):row.name,body:fileName?'WouldBag 文件归档。':'WouldBag 目录归档。可从「原件与来源」查看归档目录。',
        projectIds:project?[project.id]:[],provenance:{
          ...(fileName?{originalName:fileName}:{}),
          folderArchive:{id:row.id,sha256:row.sha256,files:manifest.files.length,...(fileName?{fileName}:{})},
        } });
      this.lib.db.prepare("UPDATE folder_archives SET state='archived',entry_id=? WHERE id=?").run(created.id,row.id);
      return created;
    });
  }

  move(id) {
    const actor = this.authorize();
    const row = this.prepared;
    if (!row || row.id !== id || row.workspace !== this.workspace()) throw Error('搬迁预览已过期，请重新选择。');
    if (this.pending().length) throw Error('请先处理待恢复的文件夹搬迁。');
    const project = this.project(actor, row.project_id);
    const target = this.target(id), slot = dirname(target), root = dirname(slot);
    const source = checkedPath(row.source), side = this.side(row);
    const manifest = JSON.parse(row.manifest);
    const holding = this.holding(row);
    const original = identity(source);
    const crossVolume = original?.dev !== assertPlainDirectory(this.root).dev;
    if (crossVolume !== row.crossVolume || !sameDirectory(original,row) || identity(side) || identity(holding)) {
      throw Error('原目录或临时位置已变化，请重新预览。');
    }
    if (crossVolume) {
      const bytes = manifest.files.reduce((sum,file)=>sum+file.size,0);
      if (volumeFree(this.root)<bytes) throw Error('资料库所在磁盘空间不足。原目录仍在原处。');
    } else assertFolderContent(source, manifest);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    assertPlainDirectory(root);
    mkdirSync(slot, { mode: 0o700 });
    assertPlainDirectory(slot);
    if (crossVolume) {
      mkdirSync(target, { mode:0o700 });
      const copy = assertPlainDirectory(target);
      row.move_copy = JSON.stringify({device:String(copy.dev),inode:String(copy.ino)});
    }
    this.stage(row);
    let entryId;
    try {
      // Validate that junction creation works in this source parent before moving its data.
      symlinkSync(target, side, 'junction');
      this.fault('before-move', row);
      if (crossVolume) {
        this.copyFolder(source,target,manifest);
        assertFolderContent(source,manifest);
        if (!sameDirectory(identity(source),row) || identity(holding)) throw Error('复制期间原目录位置已变化。');
        renameSync(source,holding);
      } else renameSync(source, target);
      this.fault('after-move', row);
      if (identity(source)) throw Error('原位置新增了其他内容。');
      renameSync(side, source);
      if (!this.ourJunction(source, target) || !sameDirectory(identity(target), copyIdentity(row) || row) ||
        normalized(realpathSync(source)) !== normalized(target)) throw Error('原位置目录联接校验失败。');
      assertFolderContent(target, manifest);
      // Source path and project linkage are committed only after the link and files are verified.
      const record = this.catalogArchive(actor,project,row,manifest);
      entryId = record.id;
    } catch (error) {
      try { this.rollback(row); }
      catch { throw Error('搬迁未完成，文件保留在原目录或库内归档目录。请打开「恢复未完成的搬迁」核对位置。'); }
      throw Error('搬迁未完成，已恢复原目录。' + error.message);
    }
    this.prepared = null;
    let retainedSource = null;
    if (crossVolume) {
      try { this.releaseSource(row); }
      catch { if (identity(holding)) retainedSource = holding; }
    }
    return { entryId, source, target, files:manifest.files.length, ...(retainedSource?{retainedSource}:{}) };
  }

  copyFolder(source,target,manifest) {
    for (const path of manifest.directories) mkdirSync(contained(target,path),{recursive:true,mode:0o700});
    for (const file of manifest.files) {
      const temporary='.wouldbag-copy-' + randomUUID();
      const partial=contained(target,temporary);
      try {
        copyCheckedFileSync(source,file.path,target,temporary,file);
        renameSync(partial,contained(target,file.path));
      } finally {
        if (identity(partial)) unlinkSync(partial);
      }
    }
    assertFolderContent(target,manifest);
  }

  side(row) {
    return join(dirname(row.source), '.wouldbag-move-' + row.id);
  }

  holding(row) {
    return join(dirname(row.source),'.wouldbag-original-' + row.id);
  }

  ourJunction(path, target) {
    if (!identity(path)?.isSymbolicLink()) return false;
    const link = readlinkSync(path).replace(/^\\\\\?\\/, '');
    return normalized(link) === normalized(target);
  }

  pending() {
    this.authorize();
    if (!hasFolderArchives(this.lib.db)) return [];
    return this.lib.db.prepare("SELECT * FROM folder_archives WHERE state='pending' AND workspace=? ORDER BY id").all(this.workspace())
      .map(row => {
        const held=this.holding(row);
        return {id:row.id,source:row.source,target:this.originalTarget(row),
          ...(row.file_name?{singleFile:true}:{}),...(identity(held)?{retainedSource:held}:{})};
      });
  }

  recover(id) {
    this.authorize();
    if (!hasFolderArchives(this.lib.db)) throw Error('没有待恢复的搬迁。');
    const row = this.lib.db.prepare("SELECT * FROM folder_archives WHERE id=? AND state='pending' AND workspace=?").get(id, this.workspace());
    if (!row) throw Error('没有待恢复的搬迁。');
    this.rollback(row);
    return { restored: true, source: row.source };
  }

  pendingCleanup() {
    this.authorize();
    if (!this.hasCopyColumn()) return [];
    return this.lib.db.prepare("SELECT * FROM folder_archives WHERE state='archived' AND move_copy IS NOT NULL AND workspace=?")
    .all(this.workspace()).map(row=>({id:row.id,source:row.source,retainedSource:this.holding(row),
      ...(row.file_name?{singleFile:true}:{})}));
  }

  cleanup(id) {
    this.authorize();
    const row=this.hasCopyColumn() && this.lib.db.prepare(
      "SELECT * FROM folder_archives WHERE id=? AND state='archived' AND move_copy IS NOT NULL AND workspace=?"
    ).get(id,this.workspace());
    if (!row) throw Error('没有待清理的源盘副本。');
    this.releaseSource(row);
    return { cleaned:true };
  }

  releaseSource(row) {
    const target=this.target(row.id), manifest=JSON.parse(row.manifest), holding=this.holding(row);
    assertPlainDirectory(dirname(row.source));
    if (!this.ourJunction(row.source,this.originalTarget(row)) || !sameDirectory(identity(target),copyIdentity(row))) {
      throw Error('归档位置或原路径联接已变化，源盘副本已保留。');
    }
    assertFolderContent(target,manifest);
    if (identity(holding)) {
      this.fault('before-source-cleanup',row);
      if (row.file_name) {
        this.assertOriginalFile(holding,row,manifest);
        unlinkSync(holding);
      } else this.removeCheckedCopy(holding,dirname(row.source),row,manifest);
    }
    this.lib.db.prepare("UPDATE folder_archives SET move_copy=NULL WHERE id=? AND state='archived'").run(row.id);
  }

  removeCheckedCopy(path, parent, expected, manifest) {
    assertPlainDirectory(parent);
    if (!isAbsolute(path) || dirname(path)!==parent || !sameDirectory(identity(path),expected) ||
        normalized(realpathSync(path))!==normalized(path)) throw Error('待清理目录的位置或标识已变化。');
    const current=scanFolder(path);
    const directories=new Set(manifest.directories);
    const files=new Map(manifest.files.map(file=>[file.path,file]));
    if (!current.directories.every(name=>directories.has(name)) || !current.files.every(file=>{
      const prior=files.get(file.path);
      return prior && prior.sha256===file.sha256 && prior.size===file.size;
    })) throw Error('该副本包含未确认的修改，已保留，请人工核对。');
    rmSync(path,{recursive:true,force:false});
  }

  rollback(row) {
    if (row.file_name) return this.rollbackFile(row);
    const target = this.target(row.id), side = this.side(row);
    assertPlainDirectory(dirname(row.source));
    assertPlainDirectory(dirname(target));
    const copy=copyIdentity(row);
    if (copy) {
      const holding=this.holding(row);
      if (sameDirectory(identity(holding),row)) {
        if (identity(row.source)) {
          if (!this.ourJunction(row.source,target)) throw Error('原路径已被其他目录占用。');
          rmdirSync(row.source);
        }
        renameSync(holding,row.source);
      } else if (identity(holding) || !sameDirectory(identity(row.source),row)) {
        throw Error('原目录标识已变化。');
      }
      if (this.ourJunction(side,target)) rmdirSync(side);
      if (identity(target)) this.removeCheckedCopy(target,dirname(target),copy,JSON.parse(row.manifest));
      rmdirSync(dirname(target));
      this.lib.db.prepare("DELETE FROM folder_archives WHERE id=? AND state='pending'").run(row.id);
      return;
    }
    const original = identity(row.source), moved = identity(target);
    if (sameDirectory(moved, row)) {
      if (original) {
        if (!this.ourJunction(row.source, target)) throw Error('原路径已被其他目录占用。');
        rmdirSync(row.source);
      }
      renameSync(target, row.source);
    } else if (moved || !sameDirectory(original, row)) {
      throw Error('原目录标识已变化。');
    }
    if (this.ourJunction(side, target)) rmdirSync(side);
    rmdirSync(dirname(target));
    this.lib.db.prepare("DELETE FROM folder_archives WHERE id=? AND state='pending'").run(row.id);
  }

  rollbackFile(row) {
    const source=row.source, holding=this.holding(row), side=this.side(row);
    const target=this.originalTarget(row), data=dirname(target), slot=dirname(data);
    assertPlainDirectory(dirname(source));
    const original=identity(source), held=identity(holding);
    if (sameFile(held,row)) {
      if (this.ourJunction(source,target)) unlinkSync(source);
      else if (original && !sameFile(original,row)) throw Error('原位置已被其他文件占用。');
      if (!identity(source)) linkSync(holding,source);
      unlinkSync(holding);
    } else if (held || !sameFile(original,row)) throw Error('原文件标识已变化。');
    if (this.ourJunction(side,target)) unlinkSync(side);
    if (identity(data)) this.removeCheckedCopy(data,slot,copyIdentity(row),JSON.parse(row.manifest));
    if (identity(slot)) {
      assertPlainDirectory(slot);
      rmdirSync(slot);
    }
    this.lib.db.prepare("DELETE FROM folder_archives WHERE id=? AND state='pending'").run(row.id);
  }

  location(id, revision) {
    const actor = this.authorize();
    const record = this.lib.get(actor, id, revision);
    if (record.deletedAt || this.lib.get(actor, id).deletedAt) throw Error('目录归档已进入回收站。');
    const ref = record.provenance?.folderArchive;
    const archive = ref && readFolderArchive(this.lib.db, ref.id, id,ref.sha256);
    if (!archive || archive.sha256 !== ref.sha256) throw Error('找不到此目录归档。');
    const current=this.lib.get(actor,id);
    const isCurrent = current.revision===record.revision;
    const path = !isCurrent && archive.storage===contentStorage ? openFolderSnapshotCopy(this.root,archive,this.historyRoot) :
      isCurrent ? this.target(archive.id) : join(this.root,archive.location);
    assertPlainDirectory(path);
    if (archive.fileName) {
      const opened = openConfinedFile(path,archive.fileName);
      closeSync(opened.fd);
      return {path:opened.path,kind:'file'};
    }
    return { path };
  }
}
