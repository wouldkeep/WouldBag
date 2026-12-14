import { Fault, must } from './core.mjs';

export function documentPath(raw) {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  let path;
  try { path = decodeURIComponent(raw.split(/[?#]/, 1)[0]).replaceAll('\\', '/'); }
  catch { return null; }
  if (!path || path.startsWith('/') || /[:\u0000-\u001f\u007f]/.test(path)) return null;
  const parts = path.split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return parts.join('/').normalize('NFC').toLowerCase();
}

export function ensureMarkdownLinks(lib) {
  lib.db.exec(`CREATE TABLE IF NOT EXISTS markdown_link_bindings (
    source_hash TEXT NOT NULL, path TEXT NOT NULL, entry_id TEXT NOT NULL, revision INTEGER NOT NULL,
    asset_hash TEXT NOT NULL, PRIMARY KEY(source_hash, path)
  )`);
}

function result(lib, actor, entryId, revision, hash) {
  const current = lib.get(actor, entryId);
  if (current.deletedAt) return null;
  const entry = current.revision === revision ? current : lib.get(actor, entryId, revision);
  if (hash == null && !entry.assets.length && entry.provenance?.localOriginal) {
    const name = fileName(entry.provenance.originalName);
    const size = entry.provenance.localOriginal.size;
    if (name && Number.isSafeInteger(size) && size >= 0)
      return { entryId, revision, hash:null, name, size, title:entry.title, current:current.revision===revision };
    return null;
  }
  if (!entry.assets.includes(hash)) return null;
  const asset = lib.assetMetadata(actor, hash);
  return { entryId, revision, hash, name: asset.name, size: asset.size, title: entry.title, current:current.revision===revision };
}

function activeDocument(lib, actor, entryId, revision) {
  must(Number.isSafeInteger(revision) && revision > 0, 'INVALID_REVISION', '请使用文档的有效修订。');
  const current = lib.get(actor, entryId);
  must(!current.deletedAt, 'DOCUMENT_LINK_NOT_FOUND', '来源文档已移入回收站。', 404);
  return lib.get(actor, entryId, revision);
}

export function resolveMarkdownLink(lib, actor, entryId, revision, raw) {
  const path = documentPath(raw);
  must(path, 'INVALID_DOCUMENT_LINK', '这个地址不是可打开的资料库路径。');
  const source = activeDocument(lib, actor, entryId, revision);
  const binding = source.assets.length && lib.db.prepare('SELECT * FROM markdown_link_bindings WHERE source_hash=? AND path=?').get(source.assets[0], path);
  if (binding) {
    const target = result(lib, actor, binding.entry_id, binding.revision, binding.asset_hash);
    must(target, 'DOCUMENT_LINK_NOT_FOUND', '关联原件已不可用。', 404);
    return target;
  }

  const projects = source.kind === 'project' ? [source.id] : source.projectIds;
  const byId = new Map();
  for (const projectId of projects) {
    for (const item of lib.search(actor, { projectId })) {
      if (item.id !== entryId && (item.assets.length || item.provenance?.localOriginal)) byId.set(item.id, item);
    }
  }
  const exact = [], fileNames = [];
  const name = path.split('/').at(-1);
  for (const item of byId.values()) {
    if (item.assets.length > 1) {
      for (const hash of item.assets) {
        const assetName = documentPath(lib.assetMetadata(actor, hash).name);
        const candidate = {item,hash};
        if (assetName === path) exact.push(candidate);
        if (assetName === name) fileNames.push(candidate);
      }
      continue;
    }
    const p = item.provenance ?? {};
    const original = documentPath(p.originalName) ||
      (item.assets[0] ? documentPath(lib.assetMetadata(actor,item.assets[0]).name) : null);
    const locations = [p.logicalPath, p.historicalArchive?.sourceRelative].map(documentPath);
    const candidate = {item,hash:item.assets[0]??null};
    if (locations.includes(path) || original === path) exact.push(candidate);
    if (original === name) fileNames.push(candidate);
  }
  const matching = exact.length ? exact : fileNames;
  if (matching.length > 1) throw new Fault('DOCUMENT_LINK_AMBIGUOUS', '当前项目有多份同名资料，请从资料列表确认。', 409);
  const match = matching[0];
  const target = match && result(lib, actor, match.item.id, match.item.revision, match.hash);
  must(target, 'DOCUMENT_LINK_NOT_FOUND', '当前项目还没有这份关联资料。', 404);
  return target;
}

function fileName(raw) {
  if (typeof raw !== 'string' || raw.length > 255 || /[\\/<>:"|?*\u0000-\u001f\u007f]/.test(raw)) return null;
  const name = raw.trim().normalize('NFC');
  return /[^.]+\.[a-z0-9]{1,12}$/i.test(name) ? name : null;
}

function* fileRecords(lib, actor, sourceId) {
  // Project restrictions are checked on the originating record, even when bytes are shared.
  const query = lib.db.prepare(`SELECT e.id,e.revision,e.kind,json_extract(e.record,'$.title') AS title,
    json_extract(e.record,'$.projectIds') AS projects,json_extract(e.record,'$.provenance.originalName') AS original,
    json_extract(e.record,'$.provenance.logicalPath') AS logicalPath,json_array_length(e.record,'$.assets') AS assetCount,
    a.hash,a.name,a.size FROM entries e JOIN json_each(e.record,'$.assets') AS link JOIN assets a ON a.hash=link.value
    WHERE e.deleted=0 AND e.id<>? ORDER BY e.revision DESC,e.id,a.hash`);
  const references = lib.db.prepare(`SELECT id,revision,kind,json_extract(record,'$.title') AS title,
    json_extract(record,'$.projectIds') AS projects,json_extract(record,'$.provenance.originalName') AS name,
    json_extract(record,'$.provenance.localOriginal.size') AS size,NULL AS hash
    FROM entries WHERE deleted=0 AND id<>? AND json_array_length(record,'$.assets')=0
      AND json_type(record,'$.provenance.localOriginal')='object' ORDER BY revision DESC,id`);
  for (const rows of [query.iterate(sourceId), references.iterate(sourceId)]) {
    for (const row of rows) {
      const projectIds = JSON.parse(row.projects ?? '[]');
      if (!lib.accessible(actor, { id: row.id, kind: row.kind, projectIds })) continue;
      if (row.hash == null && (!Number.isSafeInteger(row.size) || row.size < 0)) continue;
      const aliases = row.assetCount === 1 ? [row.name, row.original, row.logicalPath?.split(/[\\/]/).at(-1)] : [row.name];
      const names = [...new Set(aliases.map(fileName).filter(Boolean))];
      if (names.length) yield { ...row, projectIds, names };
    }
  }
}

export function documentFileNames(lib, actor, entryId, revision) {
  activeDocument(lib, actor, entryId, revision);
  const names = new Set();
  for (const record of fileRecords(lib, actor, entryId)) for (const name of record.names) names.add(name);
  return { names: [...names] };
}

export function resolveDocumentFileName(lib, actor, entryId, revision, raw) {
  const source = activeDocument(lib, actor, entryId, revision);
  const name = fileName(raw);
  must(name, 'INVALID_DOCUMENT_LINK', '请输入有效的文件名。');
  const key = name.toLowerCase();
  const projects = new Set(source.kind === 'project' ? [source.id] : source.projectIds);
  const all = [], scoped = [];
  for (const record of fileRecords(lib, actor, source.id)) {
    if (!record.names.some(alias => alias.toLowerCase() === key)) continue;
    all.push(record);
    if (record.projectIds.some(id => projects.has(id))) scoped.push(record);
  }
  const candidates = new Map();
  for (const row of scoped.length ? scoped : all) {
    const identity = row.hash ?? 'reference:' + row.id;
    if (candidates.has(identity)) continue;
    const label = row.projectIds.map(id => {
      try { return lib.get(actor, id).title; } catch (error) { if (error.code === 'NOT_FOUND') return ''; throw error; }
    }).filter(Boolean).join(' / ');
    candidates.set(identity, { entryId: row.id, revision: row.revision, title: row.title, project: label,
      hash: row.hash, name, size: row.size, current:true });
  }
  must(candidates.size, 'DOCUMENT_LINK_NOT_FOUND', '资料库里还没有这份原件。', 404);
  return { candidates: [...candidates.values()] };
}
