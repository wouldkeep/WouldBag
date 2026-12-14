import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, statfsSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { owner, must, sha } from './core.mjs';
import { verifySealedManifest } from './research.mjs';
import { assertPlainDirectory, openConfinedFile } from './safe-object.mjs';
import { assertArchiveContent, folderArchiveFileLocation, readFolderArchive } from './folder-archive.mjs';
import {captureFolderSnapshots} from './folder-snapshots.mjs';
import { backlogReferences } from './web/backlog-model.mjs';
import { backlogMarkdown } from './web/backlog-report.mjs';
import { writeProjectZip } from './project-zip.mjs';

const format = 'WOULDBAG_PROJECT_PACKAGE_V1';

function safeFilename(name, max = 90) {
  const clean = String(name ?? '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').trim();
  return clean.slice(0, max).replace(/[\ud800-\udbff]$|[. ]+$/g, '') || '未命名';
}

function numbered(index) {
  return String(index + 1).padStart(5, '0');
}

function originalFilename(name) {
  const extension = extname(name ?? '');
  const suffix = /^\.[A-Za-z0-9]{1,12}$/.test(extension) ? extension : '';
  return suffix ? safeFilename(name.slice(0, -suffix.length), 90 - suffix.length) + suffix : safeFilename(name);
}

function markdownRecord(record) {
  return ['# ' + record.title.replace(/\r?\n/g, ' '), '', '资料修订 ' + record.revision,
    record.sourceURL ? '来源：' + record.sourceURL : '', record.doi ? 'DOI：' + record.doi : '',
    '', record.body, ...(record.note ? ['', '## 附注', '', record.note] : []), ''].join('\n');
}

function textFile(path, text) {
  return { path, text, size: Buffer.byteLength(text, 'utf8') };
}

export function prepareProjectPackage(lib, actor, id, exportedAt = new Date().toISOString()) {
  owner(actor);
  const project=lib.get(actor,id);
  must(project.kind==='project'&&!project.deletedAt,'INVALID_PROJECT','请选择在用项目。',409);
  if(!lib.db.isTransaction)captureFolderSnapshots(lib,{actor,projectId:id});
  if (lib.db.isTransaction) return collectProjectPackage(lib, actor, id, exportedAt);
  lib.db.exec('BEGIN');
  try {
    const result = collectProjectPackage(lib, actor, id, exportedAt);
    lib.db.exec('COMMIT');
    return result;
  } catch (error) {
    lib.db.exec('ROLLBACK');
    throw error;
  }
}

function collectProjectPackage(lib, actor, id, exportedAt) {
  const project = lib.get(actor, id);
  must(project.kind === 'project' && !project.deletedAt, 'INVALID_PROJECT', '请选择在用项目。', 409);
  const issues = [];
  const records = new Map();
  const active = new Map();
  const projects = [project];
  const membersOf = lib.db.prepare('SELECT data FROM version_members WHERE version_id=? ORDER BY entry_id');
  const inputsOf = lib.db.prepare('SELECT data FROM version_inputs WHERE version_id=? ORDER BY entry_id');
  const annotationsOf = lib.db.prepare('SELECT data FROM version_annotations WHERE version_id=? ORDER BY rowid');

  function remember(record, relation) {
    const key = record.id + ':' + record.revision;
    if (!records.has(key)) records.set(key, { record, relations: new Set() });
    records.get(key).relations.add(relation);
  }
  function addReference(ref, relation) {
    const entryId = ref.entryId ?? ref.id;
    try {
      const current = active.get(entryId) ?? lib.get(actor, entryId);
      must(!current.deletedAt, 'SOURCE_WITHDRAWN', '引用的资料已撤回。', 409);
      const record = current.revision === ref.revision ? current : lib.get(actor, entryId, ref.revision);
      const digest = ref.recordHash ?? ref.recordSha256;
      must(!digest || sha(JSON.stringify(record)) === digest, 'SOURCE_RECORD_CORRUPT', '引用修订已发生变化。', 409);
      must(!ref.assetHashes || JSON.stringify(record.assets) === JSON.stringify(ref.assetHashes),
        'SOURCE_HASH_MISMATCH', '引用的原件清单已发生变化。', 409);
      remember(record, relation);
    } catch (error) {
      if (!error.code || !['NOT_FOUND', 'SOURCE_WITHDRAWN', 'SOURCE_RECORD_CORRUPT', 'SOURCE_HASH_MISMATCH'].includes(error.code)) throw error;
      issues.push({ type: 'reference', entryId, revision: ref.revision, relation, reason: error.message });
    }
  }

  active.set(project.id, project);
  remember(project, '项目');
  const members = lib.db.prepare(`WITH RECURSIVE links(parent,member,kind) AS MATERIALIZED (
    SELECT p.value,e.id,e.kind FROM entries e,json_each(e.record,'$.projectIds') p WHERE e.deleted=0
  ), subtree(id) AS (
    VALUES (?) UNION SELECT l.member FROM links l JOIN subtree s ON l.parent=s.id WHERE l.kind='project'
  ) SELECT record FROM entries WHERE id<>? AND id IN (
    SELECT l.member FROM links l JOIN subtree s ON s.id=l.parent
  ) ORDER BY rowid`);
  for (const row of members.iterate(id, id)) {
    const record = JSON.parse(row.record);
    active.set(record.id, record);
    remember(record, '项目关联资料');
    if (record.kind === 'project') projects.push(record);
  }
  const stages = [];
  const versions = [];
  const receipts = [];
  const archived = lib.db.prepare('SELECT d.id FROM deliveries d JOIN delivery_receipts r ON r.delivery_id=d.id WHERE d.project_id=? ORDER BY d.created_at');
  for (const current of projects) {
    if (current.backlog?.plan) {
      for (const ref of backlogReferences(current.backlog.plan)) {
        if (ref.type === 'entry') addReference(ref, '项目脉络证据');
      }
    }
    stages.push(...lib.research.stages(actor, current.id).filter(stage => !stage.deletedAt));
    for (const version of lib.research.versions(actor, current.id).versions) {
      if (version.deletedAt) continue;
      const members = membersOf.all(version.id).map(row => JSON.parse(row.data));
      const inputs = inputsOf.all(version.id).map(row => JSON.parse(row.data));
      const annotations = annotationsOf.all(version.id).map(row => JSON.parse(row.data));
      verifySealedManifest(version,members,inputs);
      for (const ref of [...members, ...inputs]) addReference(ref, '研究版本 ' + version.name);
      versions.push({ ...version, members, inputs, annotations });
    }
    for (const { id: deliveryId } of archived.iterate(current.id)) {
      const { receipt, receiptSha256, reconciliationReason } = lib.deliveries.receiptMetadata(actor, deliveryId);
      receipts.push({ receipt, receiptSha256, reconciliationReason });
      for (const member of receipt.members) {
        addReference({ entryId: member.entryId, revision: member.revision, recordHash: member.recordHash, assetHashes: [member.assetHash] }, '交付回执');
      }
    }
  }
  // Map iteration visits newly discovered pinned revisions once, including references of version-only members.
  for (const { record } of records.values()) {
    for (const ref of record.sources ?? []) addReference(ref, '资料引用');
  }

  const files = [];
  const originals = new Map();
  const folderCopies = new Map();
  const externalLinks = [];
  const inventory = [];
  let originalBytes = 0;
  let originalCount = 0;
  function addObject(hash) {
    if (originals.has(hash)) return originals.get(hash);
    let asset;
    try {
      asset = lib.assetMetadata(actor, hash);
      const { fd, stat } = openConfinedFile(lib.objectsDir, hash);
      closeSync(fd);
      if (stat.size !== BigInt(asset.size)) {
        originals.set(hash, { reason: '原件大小与库内记录不符。' });
        return originals.get(hash);
      }
    } catch (error) {
      if (!['ENOENT', 'NOT_FOUND', 'OBJECT_PATH_UNSAFE'].includes(error.code)) throw error;
      originals.set(hash, { reason: '库内原件找不到或无法安全读取。' });
      return originals.get(hash);
    }
    const original = { path: '原件/' + numbered(originalCount++) + '-' + originalFilename(asset.name), size: asset.size, hash, mime: asset.mime };
    files.push(original);
    originals.set(hash, original);
    originalBytes += original.size;
    return original;
  }
  for (const { record, relations } of records.values()) {
    let pdfPath;
    const attachments = (record.assets ?? []).map(hash => {
      const file = addObject(hash);
      if (file.reason) issues.push({ type: 'original', entryId: record.id, title: record.title, revision: record.revision, hash, reason: file.reason });
      if(file.path&&(file.mime==='application/pdf'||extname(file.path).toLowerCase()==='.pdf'))pdfPath??=file.path;
      return { sha256: hash, path: file.path ?? null };
    });
    const paper = pdfPath && ['resource','inbox'].includes(record.kind) &&
      (attachments.length===1 || /\.pdf$/i.test(record.provenance?.originalName??''));
    const markdownPath = record.id === id && record.revision === project.revision ? '项目说明.md' :
      '关联资料/' + numbered(inventory.length) + '-' + safeFilename(record.title) + '-r' + record.revision + '.md';
    const path = paper&&!record.note?.trim()?pdfPath:markdownPath;
    if(path===markdownPath)files.push(textFile(path,markdownRecord(paper?{...record,body:''}:record)));
    const folderRef = record.provenance?.folderArchive;
    let folderArchive;
    if (folderRef) {
      const archive = readFolderArchive(lib.db, folderRef.id, record.id,folderRef.sha256);
      if (!archive || archive.sha256 !== folderRef.sha256) {
        issues.push({ type: 'folder-original', entryId: record.id, title: record.title, revision: record.revision,
          reason: '当前资料库缺少完整归档文件夹。' });
      } else {
        const folderKey=archive.id+':'+archive.sha256;
        folderArchive = folderCopies.get(folderKey);
        if (!folderArchive) {
          const prefix = '归档文件夹/' + archive.id + '/' + archive.sha256.slice(0,12) + '/' + safeFilename(archive.name) + '/';
          assertArchiveContent(dirname(lib.objectsDir), archive, { verifyHashes: false });
          files.push(textFile(prefix, ''));
          for (const relative of archive.manifest.directories) files.push(textFile(prefix + relative + '/', ''));
          const contents = [];
          for (const item of archive.manifest.files) {
            files.push({ path: prefix + item.path, size: item.size, hash: item.sha256, archivedPath: folderArchiveFileLocation(archive,item) });
            contents.push({ path: prefix + item.path, sha256: item.sha256, size: item.size });
            originalBytes += item.size;
            originalCount++;
          }
          folderArchive = { root: prefix, files: contents };
          folderCopies.set(folderKey, folderArchive);
        }
      }
    }
    const localOriginal = record.provenance?.localOriginal;
    if (localOriginal && !attachments.length) {
      issues.push({ type: 'external-original', entryId: record.id, title: record.title, revision: record.revision, reason: '原件保留在原处，ZIP 中仅含资料记录。' });
    } else if (record.provenance?.missingOriginal && !attachments.length) {
      issues.push({ type: 'original', entryId: record.id, title: record.title, revision: record.revision, reason: '资料已登记，原件未入库。' });
    }
    if (record.sourceURL && !attachments.length) {
      externalLinks.push({ title: record.title, entryId: record.id, revision: record.revision, url: record.sourceURL });
    }
    inventory.push({
      id: record.id, revision: record.revision, title: record.title, kind: record.kind, type: record.type,
      sourceURL: record.sourceURL, projectIds: record.projectIds, sources: record.sources,
      originalName: record.provenance?.originalName ?? null, relations: [...relations], path, attachments,
      ...(folderArchive ? { folderArchive } : {}),
      ...(localOriginal && !attachments.length ? { localOriginal: { sha256: localOriginal.sha256, size: localOriginal.size } } : {}),
    });
  }
  const subprojects = [];
  for (const current of projects) {
    const prefix = current.id === id ? '' : '子项目/' + current.id + '/';
    const planPath = current.backlog?.plan ? prefix + '项目脉络.json' : null;
    if (planPath) {
      files.push(textFile(planPath, JSON.stringify(current.backlog.plan, null, 2)));
      files.push(textFile(prefix + '项目进度.md', backlogMarkdown(current.title, current.backlog.plan)));
    }
    if (prefix) subprojects.push({id:current.id,title:current.title,revision:current.revision,projectIds:current.projectIds,planPath});
  }
  const contents = { projectId: id, title: project.title, projectRevision: project.revision,
    records: inventory, subprojects, stages, versions, receipts, externalLinks, issues };
  const snapshot = sha(JSON.stringify(contents));
  const manifest = { format, exportedAt, ...contents };
  files.push(textFile('导出清单.json', JSON.stringify(manifest, null, 2)));
  if (issues.length) files.push(textFile('缺失清单.txt', issues.map(item =>
    [item.title ?? item.entryId, '修订 ' + item.revision, item.reason].join(' · ')).join('\r\n')));
  const bytes = files.reduce((total, file) => total + file.size + 2 * Buffer.byteLength(file.path, 'utf8') + 160, 100);
  return {
    project: { id, title: project.title, revision: project.revision }, snapshot, subprojectCount:subprojects.length, files, bytes, originalBytes,
    recordCount: inventory.length, originalCount,
    externalCount: externalLinks.length, issueCount: issues.length,
  };
}

export class ProjectPackages {
  constructor(lib, bootstrap) {
    this.lib = lib;
    this.bootstrap = bootstrap;
  }

  preview(actor, projectId) {
    const { files, ...summary } = prepareProjectPackage(this.lib, actor, projectId);
    const id = randomUUID();
    this.prepared = { id, files, ...summary };
    return { id, ...summary };
  }

  state(actor, id) {
    owner(actor);
    must(this.job && this.job.id === id, 'EXPORT_NOT_FOUND', '找不到此次项目导出。', 404);
    return this.job;
  }

  status(actor, id) {
    return { ...this.state(actor, id).progress };
  }

  cancel(actor, id) {
    const job = this.state(actor, id);
    if (job.progress.state === 'writing') job.abort.abort();
    return { ...job.progress };
  }

  start(actor, id) {
    owner(actor);
    must(this.job?.progress.state !== 'writing', 'EXPORT_BUSY', '另一个项目正在打包，请等待完成。', 409);
    must(this.prepared && this.prepared.id === id, 'EXPORT_PREVIEW_CHANGED', '导出预览已更新，请重新预览。', 409);
    const prepared = this.prepared;
    const current = prepareProjectPackage(this.lib, actor, prepared.project.id);
    must(current.snapshot === prepared.snapshot, 'EXPORT_PREVIEW_CHANGED', '项目资料已变化，请重新预览后导出。', 409);
    const destination = this.destination();
    const space = statfsSync(destination, { bigint: true });
    must(space.bavail * space.bsize >= BigInt(prepared.bytes), 'EXPORT_NO_SPACE', '保存目录的可用空间不足。', 409);
    this.prepared = null;
    const progress = { id, state: 'writing', copied: 0, total: prepared.originalBytes, path: null, issueCount: prepared.issueCount };
    const job = { id, projectId:prepared.project.id, progress, abort: new AbortController() };
    this.job = job;
    job.done = this.write(job, prepared, destination);
    return { ...progress };
  }

  destination() {
    let folder = dirname(this.bootstrap);
    assertPlainDirectory(folder);
    for (const part of ['downloads', 'wouldbag']) {
      folder = join(folder, part);
      mkdirSync(folder, { recursive: true });
      assertPlainDirectory(folder);
    }
    return folder;
  }

  async write(job, prepared, destination) {
    const { progress, abort: { signal } } = job;
    const temp = join(destination, '.wouldbag-project-export-' + job.id + '.partial');
    const final = join(destination, 'WouldBag-' + safeFilename(prepared.project.title, 64) + '-' + job.id + '.zip');
    let file;
    let opened = false;
    try {
      file = await open(temp, 'wx', 0o600);
      opened = true;
      progress.bytes = await writeProjectZip(file, prepared.files, {
        objectsDir: this.lib.objectsDir, signal, copied: bytes => { progress.copied += bytes; },
      });
      await file.sync();
      await file.close();
      file = null;
      signal.throwIfAborted();
      await rename(temp, final);
      Object.assign(progress, { state: 'finished', path: final });
    } catch (error) {
      if (file) await file.close().catch(() => {});
      if (opened) await unlink(temp).catch(() => {});
      progress.state = signal.aborted ? 'cancelled' : 'failed';
      progress.message = error.code === 'ENOSPC' ? '磁盘空间不足。项目包未保存。' :
        error.code ? '无法完成项目打包。请检查原件和保存目录后重试。' : error.message;
    }
  }
}
