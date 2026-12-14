import { createHash } from 'node:crypto';
import { closeSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { hashFileSync } from './chunked-files.mjs';
import { assertPlainDirectory, openConfinedFile } from './safe-object.mjs';

export const folderRoot = 'folder-originals';
export const folderBackupFormat = 'WOULDBAG_BACKUP_V2';
export const folderSnapshotBackupFormat = 'WOULDBAG_BACKUP_V3';
export const folderContentBackupFormat = 'WOULDBAG_BACKUP_V4';
export const folderBlobRoot = 'folder-blobs';
export const treeStorage = 'tree';
export const contentStorage = 'content';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalidName = /[<>:"/\\|?*\u0000-\u001f]|[ .]$/u;
const reservedName = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function checkedArchiveName(name) {
  if (!name || name === '.' || name === '..' || invalidName.test(name) || reservedName.test(name)) {
    throw Error('文件夹中有不支持的文件名，未改动原件。');
  }
  return name;
}

export function folderLocation(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw Error('目录归档标识无效。');
  return folderRoot + '/' + id + '/data';
}

export function folderFingerprint(manifest) {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

export function folderSnapshotLocation(id, digest) {
  folderLocation(id);
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('目录快照摘要无效。');
  return folderRoot + '/' + id + '/snapshots/' + digest + '/data';
}

export function folderBlobLocation(digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('目录快照文件摘要无效。');
  return folderBlobRoot + '/' + digest + '/data';
}

export function folderArchiveFileLocation(archive, file) {
  return archive.storage === contentStorage ? folderBlobLocation(file.sha256) : archive.location + '/' + file.path;
}

export function scanFolder(root, { verifyHashes = true, guard = () => {} } = {}) {
  assertPlainDirectory(root);
  const directories = [], files = [];
  function walk(relative) {
    const full = join(root, relative);
    assertPlainDirectory(full);
    for (const name of readdirSync(full).sort()) {
      const path = relative ? relative + '/' + checkedArchiveName(name) : checkedArchiveName(name);
      const native = join(root, path);
      guard(native);
      const item = lstatSync(native);
      if (item.isSymbolicLink()) throw Error('文件夹中含链接或目录联接，未改动原件。');
      if (item.isDirectory()) {
        directories.push(path);
        walk(path);
      } else {
        if (!item.isFile() || item.nlink !== 1) throw Error('文件夹中含硬链接或特殊文件，未改动原件。');
        const proof = verifyHashes ? hashFileSync(root, path) : { size: item.size };
        files.push({ path, ...proof });
      }
    }
  }
  walk('');
  return { directories, files };
}

export function assertFolderContent(root, expected, { verifyHashes = true } = {}) {
  const manifest = scanFolder(root, { verifyHashes });
  const wanted = verifyHashes ? expected : {
    directories: expected.directories,
    files: expected.files.map(({ path, size }) => ({ path, size })),
  };
  if (JSON.stringify(manifest) !== JSON.stringify(wanted)) {
    throw Object.assign(Error('归档目录与登记的内容不同。请核对原件后再打包或备份。'), { code: 'FOLDER_ARCHIVE_CHANGED' });
  }
}

export function assertArchiveContent(root, archive, { verifyHashes = true } = {}) {
  if (archive.storage !== contentStorage) {
    assertFolderContent(join(root, archive.location), archive.manifest, {verifyHashes});
    return;
  }
  const checked = new Map();
  for (const file of archive.manifest.files) {
    let size = checked.get(file.sha256);
    if (size === undefined) {
      const location = folderBlobLocation(file.sha256);
      if (verifyHashes) {
        const actual = hashFileSync(root, location);
        if (actual.sha256 !== file.sha256) throw Error('工作区快照文件校验失败。');
        size = actual.size;
      } else {
        const {fd, stat} = openConfinedFile(root, location);
        closeSync(fd);
        size = Number(stat.size);
      }
      checked.set(file.sha256, size);
    }
    if (size !== file.size) throw Error('工作区快照文件大小与清单不符。');
  }
}

export function hasFolderArchives(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='folder_archives'").get();
}

function validatedArchive(row) {
  folderLocation(row.id);
  const manifest = JSON.parse(row.manifest);
  if (folderFingerprint(manifest) !== row.sha256 || !Array.isArray(manifest.directories) || !Array.isArray(manifest.files)) {
    throw Error('目录归档清单损坏。');
  }
  for (const name of [...manifest.directories, ...manifest.files.map(file => file.path)]) {
    if (typeof name !== 'string') throw Error('目录归档清单路径无效。');
    name.split('/').forEach(checkedArchiveName);
  }
  for (const { size, sha256 } of manifest.files) {
    if (!Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('目录归档清单文件摘要无效。');
  }
  const fileName = row.file_name;
  if (fileName && !manifest.files.some(file => file.path === checkedArchiveName(fileName))) {
    throw Error('归档清单缺少原件。');
  }
  return { id: row.id, name: row.name, entryId: row.entry_id, sha256: row.sha256, manifest,
    ...(fileName ? { fileName } : {}) };
}

export function readFolderArchive(db, id, entryId, digest) {
  if (!hasFolderArchives(db)) return null;
  const row = db.prepare("SELECT * FROM folder_archives WHERE id=? AND entry_id=? AND state='archived'").get(id, entryId);
  if (!row) return null;
  const wanted = digest ?? row.sha256;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='folder_archive_snapshots'").get()) {
    const snapshot=db.prepare('SELECT * FROM folder_archive_snapshots WHERE archive_id=? AND sha256=?').get(id,wanted);
    if (snapshot) {
      const storage=snapshot.storage??treeStorage;
      if (![treeStorage,contentStorage].includes(storage)) throw Error('无法识别工作区快照存储格式。');
      return {...validatedArchive({...row,...snapshot}),location:storage===treeStorage?folderSnapshotLocation(id,wanted):null,snapshot:true,storage};
    }
  }
  return row.sha256===wanted ? {...validatedArchive(row),location:folderLocation(id),snapshot:false,storage:treeStorage} : null;
}

export function archiveBackupInventory(db) {
  if (!hasFolderArchives(db)) return { directories: [], files: [], archives: [], workingCopies: [] };
  if (db.prepare("SELECT 1 FROM folder_archives WHERE state='pending' LIMIT 1").get()) {
    throw Error('有待恢复的文件夹搬迁。请先在 Windows 客户端处理，再备份资料库。');
  }
  const directories = [], files = new Map(), archives = [], workingCopies = [];
  function include(archive) {
    const prefix=archive.location;
    archives.push(archive);
    if (prefix) directories.push(prefix, ...archive.manifest.directories.map(relative => prefix + '/' + relative));
    for (const item of archive.manifest.files) {
      const path=folderArchiveFileLocation(archive,item), previous=files.get(path);
      if (previous && (previous.size!==item.size || previous.sha256!==item.sha256))
        throw Error('快照清单中的文件引用不一致。');
      if (!previous) files.set(path,{...item,path});
    }
  }
  for (const row of db.prepare("SELECT * FROM folder_archives WHERE state='archived' ORDER BY id").iterate()) {
    const current=readFolderArchive(db,row.id,row.entry_id);
    if (!current.snapshot) include(current);
    else {
      for (const snap of db.prepare('SELECT sha256 FROM folder_archive_snapshots WHERE archive_id=? ORDER BY sha256').all(row.id))
        include(readFolderArchive(db,row.id,row.entry_id,snap.sha256));
      workingCopies.push({id:row.id,sha256:row.sha256});
    }
  }
  return { directories, files:[...files.values()], archives, workingCopies };
}

export function folderInventoryBackupFormat(inventory) {
  if (inventory.archives.some(archive=>archive.storage===contentStorage)) return folderContentBackupFormat;
  if (inventory.workingCopies.length) return folderSnapshotBackupFormat;
  return inventory.archives.length ? folderBackupFormat : 'WOULDBAG_BACKUP_V1';
}
