import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, relative, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { sha, normalize, must } from './core.mjs';
import { MAX_TAGS } from './web/tag-limit.mjs';

const fixedId = key => {
  const h = sha(key); return h.slice(0,8) + '-' + h.slice(8,12) + '-4' + h.slice(13,16) + '-a' + h.slice(17,20) + '-' + h.slice(20,32);
};
function frontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/), fields = {};
  if (match) for (const line of match[1].split(/\r?\n/)) {
    const p = line.match(/^([a-zA-Z_]+):\s*(.*)$/); if (!p) continue;
    const v = p[2].trim(); fields[p[1]] = v.replace(/^["']|["']$/g, '');
    if (p[1] === 'tags') { try { fields.tags = JSON.parse(v.replaceAll("'", '"')); } catch { fields.tags = v.replace(/^\[|\]$/g, '').split(',').map(x => x.trim()).filter(Boolean); } }
  }
  return { fields, body: match ? text.slice(match[0].length) : text };
}
export async function planMigration(source, format) {
  const path = resolve(source), entries = [], assets = [], warnings = [], inputs = [];
  if (format === 'knowledgehub') {
    must(statSync(path).isDirectory(), 'INVALID_SOURCE', '请选择 KnowledgeHub 数据目录');
    const projectsRoot = join(path, '10_PROJECTS');
    if (existsSync(projectsRoot)) for (const dir of readdirSync(projectsRoot, { withFileTypes: true }).filter(d => d.isDirectory() && !d.isSymbolicLink())) {
      const key = 'knowledgehub:project:' + dir.name, id = fixedId(key);
      entries.push({ sourceKey: key, id, inputHash: sha(dir.name), input: { kind: 'project', type: 'project', title: dir.name, body: '导入的 KnowledgeHub 项目索引', provenance: { legacyId: dir.name, originalPath: join(projectsRoot, dir.name) } } });
    }
    const roots = ['10_PROJECTS', '30_RESOURCES', '90_SYSTEM'];
    function walk(dir) {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.isSymbolicLink() || f.name.startsWith('.') || /(?:secret|credential|token|password)/i.test(f.name)) continue;
        const file = join(dir, f.name);
        if (f.isDirectory()) walk(file);
        else if (f.isFile() && /\.(md|txt)$/i.test(f.name)) {
          const info = statSync(file); if (info.size > 2 * 1024 * 1024) { warnings.push('超出文本限制，保留原位：' + relative(path, file)); continue; }
          const bytes = readFileSync(file), text = new TextDecoder('utf-8', { fatal: true }).decode(bytes), { fields, body } = frontmatter(text);
          const rel = relative(path, file).replaceAll('\\', '/'), key = 'knowledgehub:' + rel;
          const project = rel.startsWith('10_PROJECTS/') ? entries.find(e => e.sourceKey === 'knowledgehub:project:' + rel.split('/')[1]) : null;
          const title = body.match(/^#\s+(.+)$/m)?.[1] || basename(file);
          const accepted = ['project', 'note', 'decision', 'reference', 'method', 'concept', 'output'];
          const input = {
            title: title.slice(0,240), body: body.slice(0,1000000), kind: 'note',
            type: accepted.includes(fields.type) ? fields.type : 'note',
            lifecycle: 'candidate', privacy: 'private',
            status: ['active','paused','completed','deprecated'].includes(fields.status) ? fields.status : 'active',
            scope: ['project','cross_project','global'].includes(fields.scope) ? fields.scope : 'project',
            tags: Array.isArray(fields.tags) ? fields.tags.slice(0,MAX_TAGS) : [],
            projectIds: project ? [project.id] : [],
            provenance: { migration: 'knowledgehub', originalPath: file, relativePath: rel, originalModifiedAt: info.mtime.toISOString(), sourceSha256: sha(bytes), legacyFields: fields, legacyLifecycle: fields.lifecycle || 'unknown' }
          };
          input.assets = [sha(bytes)];
          assets.push({ bytes, name: basename(file), type: 'text/plain; charset=utf-8', sha256: sha(bytes) });
          entries.push({ sourceKey: key, id: fixedId(key), inputHash: sha(bytes), input });
          inputs.push({ path: rel, sha256: sha(bytes), size: bytes.length });
        }
      }
    }
    for (const dir of roots) if (existsSync(join(path, dir))) walk(join(path, dir));
    warnings.push('仅导入项目、资料和分类说明中的 MD/TXT；不读取运行数据库、备份、会话或凭据；源文件未修改。');
    return { format, entries, assets, warnings, sourceSha256: sha(JSON.stringify(inputs)), inputs };
  }
  must(format === 'wouldbag', 'INVALID_FORMAT', '支持 knowledgehub 或 wouldbag');
  return planWouldbagBytes(readFileSync(path),path);
}
export async function planWouldbagBytes(bytes, path='selected-backup.json') {
  const format='wouldbag',entries=[],assets=[],warnings=[];
  const pack=JSON.parse(bytes.toString('utf8'));
  const code = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../client/library.js'), 'utf8');
  const context = { crypto: webcrypto, TextEncoder, Uint8Array, Blob, atob, btoa };
  context.window = context;
  vm.runInNewContext(code, context, { timeout: 1000 });
  const validated = await context.WouldbagLibraryCore.validatePackage(pack), state = validated.payload;
  const projectMap = new Map();
  for (const p of state.projects || []) {
    const key = 'wouldbag:project:' + p.id, id = fixedId(key); projectMap.set(p.id, id);
    entries.push({ sourceKey: key, id, inputHash: sha(JSON.stringify(p)), input: { kind: 'project', type: 'project', title: p.name || p.id, body: '', lifecycle: 'candidate', provenance: { migration: 'wouldbag', legacyId: p.id, legacyRecord: p } } });
  }
  for (const a of validated.originals) assets.push({ bytes: Buffer.from(await a.blob.arrayBuffer()), ...a.descriptor });
  for (const r of state.records || []) {
    const edits = state.kb?.metadata?.[r.filename] || {}, oldProject = state.recordProjects?.[r.filename] || r.project;
    const id = fixedId('wouldbag:record:' + r.filename), attachment = r.local_file?.sha256;
    const body = edits.body ?? r.body ?? r.document_text ?? r.text ?? '';
    const sourceKey = 'wouldbag:record:' + r.filename;
    const { body:oldBody, text:oldText, document_text:oldDocument, note:oldNote, ...legacyMetadata }=r;
    const input = { title: edits.title || r.title || r.filename, body, note: edits.note ?? r.note ?? '', author: edits.author || '', doi: edits.doi || '', sourceURL: edits.sourceURL || (/^https?:/.test(r.url || '') ? r.url : ''), kind: r.kind === 'document' || r.kind === 'source' ? 'resource' : 'note', type: 'reference', projectIds: projectMap.has(oldProject) ? [projectMap.get(oldProject)] : [], assets: attachment && assets.some(a => a.sha256 === attachment) ? [attachment] : [], tags: (r.tags || []).slice(0,MAX_TAGS), privacy: 'private', lifecycle: 'candidate', provenance: { migration: 'wouldbag', legacyId: r.filename, originalPath: path, legacyRecord: legacyMetadata, legacyEdits: { schemaVersion: 2, fields: edits }, legacyTrash: state.kb?.trash?.[r.filename] || null, missingOriginal: !!attachment && !assets.some(a => a.sha256 === attachment), locations: state.kb?.locations?.[r.filename] ? [state.kb.locations[r.filename]] : [], bodySha256: sha(body) } };
    entries.push({ id, sourceKey, inputHash: sha(JSON.stringify(input)), input, deletedAt: state.kb?.trash?.[r.filename]?.deletedAt || null });
  }
  warnings.push('云端日报及云端 AI/R2 数据不在浏览器备份中；旧包中缺失的原件继续标注缺失。');
  return { format, entries, assets, warnings, sourceSha256: sha(bytes) };
}
export async function applyMigration(lib, plan, {beforeWrite=()=>{},afterWrite=()=>{}} = {}) {
  const actor = { id: 'migration:' + plan.sourceSha256, role: 'owner' };
  const plannedIds=new Set(plan.entries.map(e=>e.id)),assetHashes=new Set(plan.assets.map(a=>a.sha256));
  for(const row of plan.entries){
    const normalized=normalize(row.input);
    for(const p of normalized.projectIds)must(plannedIds.has(p)||lib.db.prepare('SELECT 1 FROM entries WHERE id=?').get(p),'INVALID_PROJECT','迁移项目关联缺失');
    for(const a of normalized.assets)must(assetHashes.has(a)||lib.db.prepare('SELECT 1 FROM assets WHERE hash=?').get(a),'MISSING_ASSET','迁移附件缺失');
  }
  for(const a of plan.assets)must(sha(a.bytes)===a.sha256,'HASH_MISMATCH','迁移原件校验失败');
  return lib.transaction(() => {
    beforeWrite();
    for (const a of plan.assets) lib.putAsset(actor, a.bytes, a.name, a.type, a.sha256);
    let added = 0, skipped = 0, conflicts = 0;
    for (const row of plan.entries) {
      const old = lib.db.prepare('SELECT * FROM imports WHERE source_key=?').get(row.sourceKey);
      if (old) {
        if (old.content_hash === row.inputHash) skipped++;
        else {
          const conflictKey='conflict:'+row.sourceKey+':'+row.inputHash;
          if(lib.db.prepare('SELECT 1 FROM imports WHERE source_key=?').get(conflictKey)){skipped++;continue;}
          const proposalId=lib.propose(actor, { kind: 'migration', proposed: { ...row.input, provenance: { ...row.input.provenance, conflictingEntry: old.entry_id } } });
          lib.db.prepare('INSERT INTO imports VALUES(?,?,?)').run(conflictKey,row.inputHash,proposalId);conflicts++;
        }
        continue;
      }
      const r = lib.create(actor, row.input, { id: row.id });
      if (row.deletedAt) { r.deletedAt = row.deletedAt; r.revision++; lib.persist(r); }
      lib.db.prepare('INSERT INTO imports VALUES(?,?,?)').run(row.sourceKey, row.inputHash, row.id); added++;
    }
    const result={ added, skipped, conflicts, originals: plan.assets.length, sourceWrites: 0 };
    afterWrite(result);
    return result;
  });
}
