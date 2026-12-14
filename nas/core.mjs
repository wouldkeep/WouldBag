import {hashFileSync,copyCheckedFileSync} from './chunked-files.mjs';
import {assertPlainDirectory,readConfinedFile} from './safe-object.mjs';
import {archiveBackupInventory,assertArchiveContent,folderBackupFormat,folderSnapshotBackupFormat,folderContentBackupFormat,
  folderInventoryBackupFormat,folderLocation,folderRoot,folderBlobRoot,treeStorage} from './folder-archive.mjs';
import {captureFolderSnapshots,copyFolderArchive} from './folder-snapshots.mjs';
import {sameImportContext} from './web/import-policy.mjs';
import {exportClassificationSnapshot,verifyClassificationSnapshot,inspectClassification,recordClassificationRestore} from './classification-storage.mjs';
import {migrateDeliveries,Deliveries,verifyDeliveryLedger} from './deliveries.mjs';
import { migrateResearch, Research } from './research.mjs';
import { MAX_TAGS } from './web/tag-limit.mjs';
import { matchesEntryFilters, normalizeEntryFilters } from './web/entry-filters.mjs';
import { assumptionStates } from './web/hypothesis-states.mjs';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { createHash, randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, copyFileSync, renameSync, statSync, lstatSync, readdirSync, rmSync, rmdirSync, unlinkSync, realpathSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { resolve, join, relative, isAbsolute, dirname } from 'node:path';

// The native backlog.47 and roadmap.4 writers already refuse a higher user_version.
export const VERSION = 7;
// Internal capability: only the validated Ideas service may write idea fields.
export const IDEA_WRITE = Symbol('validated-idea-write');
export const now = () => new Date().toISOString();
export const sha = data => createHash('sha256').update(data).digest('hex');
export const uuid = () => randomUUID();
export const rank = { public: 0, private: 1, restricted: 2 };
export class Fault extends Error {
  constructor(code, message, status = 400, details = {}) { super(message); Object.assign(this, { code, status, details }); }
}
export function must(value, code, message, status = 400) { if (!value) throw new Fault(code, message, status); }
export function owner(actor) { must(actor?.role === 'owner', 'FORBIDDEN', '此操作需要所有者权限', 403); }
const json = value => JSON.stringify(value);
const parse = value => JSON.parse(value);
const foldSearchText = value => String(value ?? '').normalize('NFKC').toLowerCase();
const searchTextFormat = 'nfkc-lower-v1';
const safeName = name => typeof name === 'string' && name.length > 0 && name.length <= 240 && !/[\\/\x00-\x1f]/.test(name);
export function contained(root, path) {
  const full = resolve(root, path), rel = relative(resolve(root), full);
  must(rel && !rel.startsWith('..') && !isAbsolute(rel), 'INVALID_PATH', '路径超出指定目录');
  if (existsSync(full)) {
    const actual = relative(realpathSync(root), realpathSync(full));
    must(actual && !actual.startsWith('..') && !isAbsolute(actual), 'INVALID_PATH', '链接指向指定目录之外');
  }
  return full;
}
function strings(value, max = 100) {
  must(Array.isArray(value) && value.length <= max && value.every(x => typeof x === 'string' && x.length <= 240), 'INVALID_LIST', '列表格式无效');
  return [...new Set(value)];
}
export function normalize(input, before = null) {
  must(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_RECORD', '资料格式无效');
  const record = { ...(before || {}), ...input };
  const enums = {
    kind: ['inbox', 'resource', 'note', 'knowledge', 'project', 'output', 'idea'],
    type: ['project', 'note', 'decision', 'reference', 'method', 'concept', 'output'],
    status: ['active', 'paused', 'completed', 'deprecated'],
    lifecycle: ['raw', 'candidate', 'canonical', 'superseded', 'archived'],
    scope: ['project', 'cross_project', 'global'],
    privacy: ['public', 'private', 'restricted'],
    verification: ['unverified', 'verified', 'inconclusive', 'not_run'],
    evidenceKind: ['unspecified', 'measured', 'simulation', 'example', 'literature']
  };
  const defaults = { kind: 'note', type: 'note', status: 'active', lifecycle: 'candidate', scope: 'project', privacy: 'private', verification: 'unverified', evidenceKind: 'unspecified' };
  const out = {};
  for (const [k, choices] of Object.entries(enums)) {
    out[k] = record[k] ?? defaults[k];
    must(choices.includes(out[k]), 'INVALID_FIELD', '无效字段：' + k);
  }
  for (const [key, limit] of Object.entries({ title: 240, body: 1000000, note: 20000, author: 1000, doi: 500, sourceURL: 2048 })) {
    out[key] = record[key] ?? '';
    must(typeof out[key] === 'string' && out[key].length <= limit, 'INVALID_TEXT', '文本过长或格式无效：' + key);
  }
  must(out.title.trim(), 'TITLE_REQUIRED', '请填写标题');
  if (out.sourceURL) {
    let u; try { u = new URL(out.sourceURL); } catch { throw new Fault('INVALID_URL', '来源地址格式无效'); }
    must(['http:', 'https:'].includes(u.protocol) && !u.username && !u.password, 'INVALID_URL', '来源地址仅支持不含凭据的 HTTP/HTTPS');
  }
  const tags = record.tags ?? [];
  must(!Array.isArray(tags) || tags.length <= MAX_TAGS, 'INVALID_LIST', `标签最多 ${MAX_TAGS} 个`);
  out.tags = strings(tags, MAX_TAGS);
  out.projectIds = strings(record.projectIds ?? [], 50);
  out.assets = strings(record.assets ?? [], 100);
  must(out.assets.every(x => /^[a-f0-9]{64}$/.test(x)), 'INVALID_ASSET', '附件标识无效');
  out.sources = record.sources ?? [];
  must(Array.isArray(out.sources) && out.sources.length <= 100, 'INVALID_SOURCE', '来源列表无效');
  out.sources = out.sources.map(s => {
    must(s && typeof s.id === 'string' && Number.isSafeInteger(s.revision) && s.revision > 0, 'INVALID_SOURCE', '来源需要稳定 ID 和版本');
    must(s.page == null || Number.isSafeInteger(s.page) && s.page > 0, 'INVALID_PAGE', '页码无效');
    must(s.paragraph == null || Number.isSafeInteger(s.paragraph) && s.paragraph > 0, 'INVALID_PARAGRAPH', '段落无效');
    return { id: s.id, revision: s.revision, page: s.page ?? null, paragraph: s.paragraph ?? null };
  });
  out.provenance = record.provenance ?? {};
  must(out.provenance && typeof out.provenance === 'object' && !Array.isArray(out.provenance) && json(out.provenance).length <= 100000, 'INVALID_PROVENANCE', '来源信息无效');
  if (before?.kind === 'idea') must(out.kind === 'idea', 'IDEA_KIND_IMMUTABLE', 'Use the idea API');
  if (out.kind === 'idea') {
    must(out.body.trim() || out.sourceURL, 'BODY_REQUIRED', '请填写灵感正文，或记录标题和来源');
    out.explorationState = record.explorationState ?? 'inbox';
    must(['inbox','exploring','prototyped','parked','archived'].includes(out.explorationState), 'INVALID_STATE', 'Invalid exploration state');
    if (record.hypothesisState != null) {
      must(typeof record.hypothesisState === 'string' && Object.hasOwn(assumptionStates, record.hypothesisState),
        'INVALID_HYPOTHESIS_STATE', '假设的验证状态无效');
      out.hypothesisState = record.hypothesisState;
    }
    out.topicIds = strings(record.topicIds ?? [], 20);
    must(out.topicIds.every(id => id.trim() && id.length <= 80), 'INVALID_TOPIC', 'Invalid topic ID');
    out.captureSource = before?.captureSource ?? 'manual';
    out.topicTaxonomy = before?.topicTaxonomy ?? null;
    out.evolutionLinks = before?.evolutionLinks ?? [];
    if (before?.technology) out.technology = before.technology;
    if (before?.technologyMerge) out.technologyMerge = before.technologyMerge;
    if (before?.validationLinks) out.validationLinks = before.validationLinks;
    if (before?.projectRelations) out.projectRelations = before.projectRelations.filter(relation => out.projectIds.includes(relation.projectId));
  }
  if (before?.backlog) {
    must(out.kind === 'project', 'BACKLOG_PROJECT_REQUIRED', '此项目包含项目脉络');
    out.backlog = before.backlog;
  }
  if (out.kind === 'project') {
    if (record.projectPurpose !== undefined) {
      must(['execution','archive','parent',null].includes(record.projectPurpose),
        'INVALID_PROJECT_PURPOSE', '项目用途无效');
      out.projectPurpose = record.projectPurpose;
    }
    if (record.projectAliases !== undefined) {
      out.projectAliases = strings(record.projectAliases, 30).map(alias => alias.trim()).filter(Boolean);
      must(new Set(out.projectAliases.map(alias => alias.normalize('NFKC').toLowerCase())).size === out.projectAliases.length,
        'INVALID_PROJECT_ALIAS', '同一项目的别名不可重复');
    }
  }
  out.machineTags = before?.machineTags ?? [];
  out.needsReview = before?.needsReview ?? false;
  out.deletedAt = before?.deletedAt ?? null;
  return out;
}

export class Library {
  constructor({ stateDir, objectsDir }) {
    this.stateDir = resolve(stateDir);
    this.objectsDir = resolve(objectsDir);
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.objectsDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(this.stateDir, 'library.sqlite'));
    const schemaVersion = this.db.prepare('PRAGMA user_version').get().user_version;
    if (schemaVersion > VERSION) { this.db.close(); throw new Fault('FUTURE_DATABASE', '数据库版本高于当前程序，停止打开', 409); }
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    this.db.exec('BEGIN IMMEDIATE');
    try { this.db.exec(
      'CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, projects TEXT NOT NULL, expires TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);' +
      'CREATE TABLE IF NOT EXISTS entries(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, kind TEXT NOT NULL, privacy TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS revisions(entry_id TEXT NOT NULL, revision INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(entry_id,revision));' +
      'CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT NOT NULL, revision INTEGER NOT NULL, at TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS operations(actor TEXT NOT NULL, key TEXT NOT NULL, request_hash TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(actor,key));' +
      'CREATE TABLE IF NOT EXISTS assets(hash TEXT PRIMARY KEY, size INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, created TEXT NOT NULL, actor TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS asset_grants(hash TEXT NOT NULL, actor TEXT NOT NULL, PRIMARY KEY(hash,actor));' +
      'CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY, actor TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, created TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, state TEXT NOT NULL, data TEXT NOT NULL, lease_token TEXT, lease_until TEXT, worker TEXT);' +
      'CREATE TABLE IF NOT EXISTS imports(source_key TEXT PRIMARY KEY, content_hash TEXT NOT NULL, entry_id TEXT NOT NULL);' +
      'CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(id UNINDEXED, title, body, tags, tokenize="trigram");'
    );
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'principal')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN principal TEXT; UPDATE sessions SET principal=(SELECT id FROM users LIMIT 1) WHERE role='owner';");
    }
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'job_scope')) {
      this.db.exec("ALTER TABLE sessions ADD COLUMN job_scope TEXT NOT NULL DEFAULT '[]';");
    }
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(c => c.name === 'worker_routes')) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN worker_routes TEXT NOT NULL DEFAULT '["local","cloud"]';`);
    }
    migrateResearch(this);
    migrateDeliveries(this);
    if (this.setting('searchTextFormat') !== searchTextFormat) this.#rebuildSearchIndex();
    this.db.exec('PRAGMA user_version=' + VERSION + '; COMMIT;');
    } catch (error) { this.db.exec('ROLLBACK'); this.db.close(); throw error; }
    if (!this.setting('instanceId')) this.setSetting('instanceId', this.setting('workspaceId'));
    this.research = new Research(this);
    this.deliveries = new Deliveries(this);
  }
  close() { this.db.close(); }
  setting(key) { return this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value; }
  setSetting(key, value) { this.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, String(value)); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  once(actor, key, request, fn, beforeReplay = () => {}) {
    must(typeof key === 'string' && key.length >= 8 && key.length <= 180, 'IDEMPOTENCY_REQUIRED', '操作需要唯一提交编号');
    return this.transaction(() => {
      // Route-specific context must still hold before a cached success is returned.
      beforeReplay();
      const principal = actor.principalId || actor.id;
      const h = sha(json(request)), old = this.db.prepare('SELECT * FROM operations WHERE actor=? AND key=?').get(principal, key);
      if (old) { must(old.request_hash === h, 'IDEMPOTENCY_MISMATCH', '此提交编号已用于不同内容', 409); return parse(old.response); }
      const response = fn();
      this.db.prepare('INSERT INTO operations VALUES(?,?,?,?)').run(principal, key, h, json(response));
      return response;
    });
  }
  initialized() { return !!this.db.prepare('SELECT 1 FROM users LIMIT 1').get(); }
  initialize(name, password, onCreated) {
    must(typeof name === 'string' && name.trim().length >= 1 && name.length <= 80 && typeof password === 'string' && password.length >= 12 && password.length <= 256, 'INVALID_LOGIN', '账户名称不能为空，密码至少 12 个字符');
    return this.transaction(() => {
      must(!this.initialized(), 'ALREADY_INITIALIZED', '知识库已经初始化', 409);
      const salt = randomBytes(32).toString('hex'), id = uuid();
      this.db.prepare('INSERT INTO users VALUES(?,?,?,?)').run(id, name, salt, scryptSync(password, salt, 64).toString('hex'));
      onCreated?.(id);
      return { initialized: true, instanceId: this.setting('instanceId') };
    });
  }
  login(name, password, device = '设备') {
    const u = this.db.prepare('SELECT * FROM users WHERE name=?').get(String(name ?? ''));
    const salt = u?.salt || 'invalid-salt';
    const supplied = scryptSync(String(password ?? '').slice(0, 256), salt, 64);
    must(u && timingSafeEqual(Buffer.from(u.hash, 'hex'), supplied), 'LOGIN_FAILED', '账户或密码不正确', 401);
    return this.newSession({ id: u.id, role: 'owner' }, { role: 'owner', name: String(device).slice(0, 100) });
  }
  newSession(actor, { role, name, projects = [], jobIds = [], workerRoutes }, { nativeBacklogWriter = false } = {}) {
    owner(actor);
    const writer = role === 'backlog-writer' && nativeBacklogWriter;
    must(['owner', 'agent', 'worker'].includes(role) || writer, 'INVALID_ROLE', '角色无效');
    const allowed = strings(projects, 100);
    const jobs = strings(jobIds, 100);
    const routes = strings(workerRoutes ?? ['local','cloud'], 2);
    must(routes.length && routes.every(route => ['local','cloud'].includes(route)), 'INVALID_SCOPE', '工作进程任务位置无效');
    must(role === 'worker' || workerRoutes == null, 'INVALID_SCOPE', '仅工作进程可以限定任务位置');
    must(role === 'worker' || !jobs.length, 'INVALID_SCOPE', '仅工作进程可以限定任务范围');
    for(const jobId of jobs)must(this.db.prepare('SELECT 1 FROM jobs WHERE id=?').get(jobId),'INVALID_SCOPE','所选任务不存在');
    if (role === 'agent') must(allowed.length, 'PROJECT_SCOPE_REQUIRED', 'Agent 必须指定可访问项目');
    if (role === 'agent') for(const projectId of allowed)must(this.get(actor,projectId).kind==='project','INVALID_SCOPE','所选项目不存在');
    if (writer) {
      must(allowed.length === 1, 'PROJECT_SCOPE_REQUIRED', '写入连接必须限定一个项目');
      const project = this.get(actor, allowed[0]);
      must(project.kind === 'project' && !project.deletedAt, 'INVALID_SCOPE', '所选项目不可用');
    }
    const id = uuid(), token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + (writer ? 1 : 7) * 86400000).toISOString();
    const principal = role === 'owner' ? (actor.principalId || actor.id) : uuid();
    this.db.prepare('INSERT INTO sessions(id,token_hash,name,role,projects,expires,revoked,principal,job_scope,worker_routes) VALUES(?,?,?,?,?,?,0,?,?,?)').run(id, sha(token), String(name || role).slice(0, 100), role, json(allowed), expires, principal, json(jobs), json(routes));
    return { id, token, expires, role, name, jobIds: jobs, workerRoutes: routes, projects: allowed, instanceId: this.setting('instanceId') };
  }
  authenticate(token) {
    must(typeof token === 'string' && token.length > 20, 'UNAUTHORIZED', '请先登录', 401);
    const s = this.db.prepare('SELECT * FROM sessions WHERE token_hash=? AND revoked=0 AND expires>?').get(sha(token), now());
    must(s, 'UNAUTHORIZED', '登录已失效或设备已撤销', 401);
    return { id: s.id, principalId: s.principal || s.id, name: s.name, role: s.role, projects: parse(s.projects), jobIds: parse(s.job_scope || '[]'), workerRoutes: parse(s.worker_routes) };
  }
  sessions(actor) { owner(actor); return this.db.prepare('SELECT id,name,role,expires,revoked FROM sessions ORDER BY expires DESC').all(); }
  revoke(actor, id) { owner(actor); this.db.prepare('UPDATE sessions SET revoked=1 WHERE id=?').run(id); return { revoked: true }; }
  accessible(actor, r) { return actor.role === 'owner' || actor.role === 'agent' && (r.projectIds.some(id => actor.projects.includes(id)) || r.kind === 'project' && actor.projects.includes(r.id)); }
  raw(id, revision) {
    const row = revision ? this.db.prepare('SELECT record FROM revisions WHERE entry_id=? AND revision=?').get(id, revision) : this.db.prepare('SELECT record FROM entries WHERE id=?').get(id);
    must(row, 'NOT_FOUND', '资料或版本不存在', 404); return parse(row.record);
  }
  get(actor, id, revision) {
    const current = this.raw(id);
    must(this.accessible(actor, current), 'NOT_FOUND', '资料不存在或不可访问', 404);
    const r = revision ? this.raw(id, revision) : current;
    must(this.accessible(actor, r), 'NOT_FOUND', '该历史版本不可访问', 404);
    return r;
  }
  validateReferences(actor, r) {
    for (const p of r.projectIds) must(this.get(actor, p).kind === 'project', 'INVALID_PROJECT', '项目关联无效');
    for (const h of r.assets) {
      const a = this.db.prepare('SELECT * FROM assets WHERE hash=?').get(h);
      must(a && (actor.role === 'owner' || this.db.prepare('SELECT 1 FROM asset_grants WHERE hash=? AND actor=?').get(h, actor.principalId || actor.id)), 'MISSING_ASSET', '附件尚未上传或不可访问');
    }
    for (const s of r.sources) {
      const ref = this.get(actor, s.id, s.revision), current = this.get(actor, s.id);
      r.privacy = Object.keys(rank).find(k => rank[k] === Math.max(rank[r.privacy], rank[ref.privacy], rank[current.privacy]));
      if (current.revision !== s.revision || current.deletedAt) r.needsReview = true;
      if (s.page != null) must(ref.provenance?.bodySha256 === sha(ref.body) && ref.provenance?.locations?.some(l => l.page === s.page), 'UNVERIFIED_PAGE', '来源没有经过解析验证的该页码');
      if (s.paragraph != null) must(s.paragraph <= ref.body.split(/\n\s*\n/).filter(Boolean).length, 'INVALID_PARAGRAPH', '来源段落不存在');
    }
  }
  relations(actor, id, revision) {
    const record=this.get(actor,id,revision);
    const brief=r=>({id:r.id,title:r.title,kind:r.kind,revision:r.revision,lifecycle:r.lifecycle,deletedAt:r.deletedAt,needsReview:r.needsReview});
    const resolveRef=(ref,source=false)=>{
      try{const current=this.get(actor,ref.id),fixed=source?this.get(actor,ref.id,ref.revision):current;
        return {...brief(current),...(source?{reference:{...ref},citedTitle:fixed.title,citedRevision:fixed.revision,newerVersion:current.revision!==ref.revision}:{}),state:current.deletedAt?'trashed':'available'};
      }catch(error){if(error.status!==404)throw error;return {id:ref.id,state:'unavailable',...(source?{reference:{...ref}}:{})};}
    };
    const all=this.db.prepare('SELECT record FROM entries').all().map(row=>parse(row.record)).filter(r=>this.accessible(actor,r));
    const latest=this.get(actor,id);
    return {id:record.id,revision:record.revision,currentRevision:latest.revision,currentDeletedAt:latest.deletedAt,
      projects:record.projectIds.map(id=>resolveRef({id})),
      sources:record.sources.map(ref=>resolveRef(ref,true)),
      usedBy:all.filter(r=>r.id!==id&&r.sources.some(ref=>ref.id===id)).map(r=>({...brief(r),references:r.sources.filter(ref=>ref.id===id)})),
      members:record.kind==='project'?all.filter(r=>r.id!==id&&r.projectIds.includes(id)).map(brief):[],
      membership:'direct',includesTrashed:true};
  }
  rules(actor, value) {
    owner(actor);
    if(value){must(typeof value.autoSummary==='boolean'&&typeof value.archiveDeprecated==='boolean','INVALID_RULE','整理规则格式无效');this.setSetting('rules',json(value));}
    return parse(this.setting('rules')||'{"autoSummary":false,"archiveDeprecated":false}');
  }
  applyRules(r) {
    const rules=parse(this.setting('rules')||'{}');
    r.machineTags=[];
    if(r.sourceURL)r.machineTags.push({label:'网页来源',rule:'source-url-v1',basis:r.sourceURL});
    const mimes=[...new Set(r.assets.map(h=>this.db.prepare('SELECT mime FROM assets WHERE hash=?').get(h)?.mime).filter(Boolean))];
    for(const mime of mimes.slice(0,3))r.machineTags.push({label:mime==='application/pdf'?'PDF资料':mime.startsWith('image/')?'图片资料':mime.startsWith('text/')?'文字资料':'附件资料',rule:'asset-mime-v1',basis:mime});
    if(rules.archiveDeprecated&&r.status==='deprecated')r.lifecycle='archived';
    return r;
  }
  persist(r) {
    must(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(r.id),'INVALID_ID','资料 ID 格式无效');
    this.db.prepare('INSERT INTO entries VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,kind=excluded.kind,privacy=excluded.privacy,deleted=excluded.deleted,record=excluded.record').run(r.id, r.revision, r.kind, r.privacy, r.deletedAt ? 1 : 0, json(r));
    this.db.prepare('INSERT INTO revisions VALUES(?,?,?)').run(r.id, r.revision, json(r));
    this.db.prepare('INSERT INTO changes(entry_id,revision,at) VALUES(?,?,?)').run(r.id, r.revision, now());
    this.db.prepare('DELETE FROM search WHERE id=?').run(r.id);
    if (!r.deletedAt) this.#indexRecord(r);
    return r;
  }
  create(actor, input, { allowCanonical = false, id = uuid(), ideaMetadata, ideaWrite, applyAutomation = true } = {}) {
    must(actor.role === 'owner' || actor.role === 'agent', 'FORBIDDEN', '此角色不能创建资料', 403);
    const r = normalize(input); if(r.kind==='idea') {owner(actor);must(ideaWrite===IDEA_WRITE,'IDEA_API_REQUIRED','Use the validated ideas API',409);} this.validateReferences(actor, r);
    if (actor.role === 'agent') { r.lifecycle = 'candidate'; r.verification = 'unverified'; must(r.projectIds.length && r.projectIds.every(p => actor.projects.includes(p)), 'FORBIDDEN', '超出 Agent 项目范围', 403); }
    must(r.lifecycle !== 'canonical' || allowCanonical, 'REVIEW_REQUIRED', '正式知识需要审核晋级', 409);
    Object.assign(r, { id, revision: 1, createdAt: now(), updatedAt: now(), createdBy: actor.id });
    if (ideaMetadata && r.kind === 'idea') Object.assign(r, ideaMetadata);
    this.applyRules(r);this.persist(r);
    if(applyAutomation&&r.kind==='resource'&&r.body&&parse(this.setting('rules')||'{}').autoSummary)this.ask(actor,{query:'总结这份资料，区分来源事实与需要核查的解释。',ids:[r.id],kind:'summary',route:'local'});
    return r;
  }
  propose(actor, data) {
    const id = uuid();
    this.db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?)').run(id, actor.id, 'pending', json(data), now());
    return id;
  }
  edit(actor, id, baseRevision, patch, { approval = false, ideaMetadata, ideaWrite, backlog } = {}) {
    const old = this.get(actor, id); owner(actor);
    if(old.kind==='idea'||patch?.kind==='idea')must(ideaWrite===IDEA_WRITE,'IDEA_API_REQUIRED','Use the validated ideas API',409);
    const r = normalize(patch, old); this.validateReferences(actor, r);
    if (ideaMetadata && r.kind === 'idea') Object.assign(r, ideaMetadata);
    must(!r.sources.some(s=>s.id===id),'SELF_REFERENCE','不能将内容引用为自身来源');
    if(r.kind==='project') {
      const pending=[...r.projectIds],seen=new Set();
      while(pending.length){const p=pending.pop();must(p!==id,'PROJECT_CYCLE','不能将项目移动到自身或下级项目');if(!seen.has(p)){seen.add(p);pending.push(...this.get(actor,p).projectIds);}}
    }
    if (old.revision !== baseRevision) {
      const conflictId = this.propose(actor, { kind: 'conflict', targetId: id, baseRevision, currentRevision: old.revision, proposed: r });
      return { status: 409, error: { code: 'REVISION_CONFLICT', message: '服务器已有新版本，两份内容均已保留', conflictId }, current: old };
    }
    must(approval || r.lifecycle !== 'canonical' || old.lifecycle === 'canonical', 'REVIEW_REQUIRED', '正式知识需要审核晋级', 409);
    Object.assign(r, { id, revision: old.revision + 1, createdAt: old.createdAt, createdBy: old.createdBy, updatedAt: now() });
    if (approval) r.needsReview = false;
    if (backlog !== undefined) {
      must(r.kind === 'project', 'BACKLOG_PROJECT_REQUIRED', '项目脉络须附属于项目');
      r.backlog = backlog;
    }
    this.applyRules(r);
    this.persist(r);
    if (backlog === undefined || Object.keys(patch).length > 0) this.invalidateDependents(r);
    return { status: 200, record: r };
  }
  invalidateDependents(changed) {
    const pending = [changed], seen = new Set([changed.id]);
    while (pending.length) {
      const source = pending.shift();
      for (const row of this.db.prepare('SELECT record FROM entries WHERE deleted=0').all()) {
        const r = parse(row.record);
        if (seen.has(r.id) || !r.sources.some(s => s.id === source.id)) continue;
        seen.add(r.id); r.needsReview = true;
        if (rank[r.privacy] < rank[source.privacy]) r.privacy = source.privacy;
        r.revision++; r.updatedAt = now(); this.persist(r); pending.push(r);
      }
    }
  }
  trash(actor, id, baseRevision, restore = false) {
    owner(actor); const r = this.get(actor, id);
    must(r.revision === baseRevision, 'REVISION_CONFLICT', '版本已变化，请刷新后重试', 409);
    r.deletedAt = restore ? null : now(); r.revision++; r.updatedAt = now(); this.persist(r); this.invalidateDependents(r); return r;
  }
  importedAsset(actor, hash, context) {
    owner(actor);must(/^[a-f0-9]{64}$/.test(hash),'INVALID_ASSET','附件标识无效');
    // Include trash and old imports, without changing their project associations.
    for(const row of this.db.prepare('SELECT record FROM entries').iterate()) {
      const r=parse(row.record);
      if(r.kind!=='project'&&r.assets.includes(hash)&&(!context||sameImportContext(r,context)))return r;
    }
    return null;
  }
  importFile(actor, input) {
    owner(actor);
    must(input?.kind==='resource'&&Array.isArray(input.assets)&&input.assets.length===1,'INVALID_IMPORT','每个导入项需要一份原件');
    const normalized=normalize(input);this.validateReferences(actor,normalized);
    const existing=this.importedAsset(actor,input.assets[0],normalized);
    if(existing)return {record:existing,duplicate:true};
    const reusedObject=!!this.importedAsset(actor,input.assets[0]);
    return {record:this.create(actor,normalized),duplicate:false,reusedObject,sourceRetained:reusedObject};
  }
  durableAsset(actor,hash){
    this.asset(actor,hash);const fd=openSync(join(this.objectsDir,hash),'r+');try{fsyncSync(fd);}finally{closeSync(fd);}
    if(process.platform!=='win32'){const directory=openSync(this.objectsDir,'r');try{fsyncSync(directory);}finally{closeSync(directory);}}
  }
  managedImport(actor,input){
    owner(actor);must(/^[a-f0-9-]{36}$/.test(input.sourceTicket||''),'INVALID_TICKET','托管凭证无效');
    must(input.kind==='resource'&&input.assets?.length===1,'INVALID_IMPORT','托管导入需要一份原件');
    const normalized=normalize(input);this.validateReferences(actor,normalized);
    const hash=input.assets[0],existing=this.importedAsset(actor,hash,normalized);if(existing)return {record:existing,duplicate:true};
    const reusedObject=!!this.importedAsset(actor,hash);
    this.durableAsset(actor,hash);
    const receipt={id:uuid(),ticket:input.sourceTicket,hash,instanceId:this.setting('instanceId')};
    const record=this.create(actor,{...input,provenance:{...input.provenance,nativeManagedImport:receipt}});
    return {record,receipt,duplicate:false,reusedObject,sourceRetained:reusedObject};
  }
  managedReceipt(actor,id){
    owner(actor);must(/^[a-f0-9-]{36}$/.test(id),'INVALID_TICKET','托管凭证无效');
    const record=this.db.prepare('SELECT record FROM entries').all().map(r=>parse(r.record)).find(r=>r.provenance?.nativeManagedImport?.id===id);
    must(record&&!record.deletedAt,'NOT_FOUND','托管记录不存在或已移入回收站',404);const receipt=record.provenance.nativeManagedImport;
    must(record.assets.includes(receipt.hash),'RECEIPT_CHANGED','原件关联已变化');this.asset(actor,receipt.hash);return {record,receipt};
  }
  search(actor, { q = '', kind, projectId, trash = false, entryFilters } = {}) {
    must(actor.role !== 'worker', 'FORBIDDEN', '工作进程不能浏览知识库', 403);
    const fold = foldSearchText;
    const query = fold(q).trim(), terms = query.split(/\s+/).filter(Boolean);
    let filters;
    try { filters = normalizeEntryFilters(entryFilters); }
    catch (error) { throw new Fault('INVALID_ENTRY_FILTER', error.message); }
    must(terms.length <= 20 && terms.join('').length <= 500, 'QUERY_LIMIT', '搜索词过长');
    const assetNames = new Map(this.db.prepare('SELECT hash,name FROM assets').all().map(({hash,name}) => [hash,name]));
    const namesFor = (originalName, assets) => [...new Set([originalName, ...assets.map(hash => assetNames.get(hash))])]
      .filter(name => typeof name === 'string' && name.length > 0);
    let rows;
    if (!trash && terms.length && terms.every(t => [...t].length >= 3)) {
      const expr = terms.map(t => '"' + t.replaceAll('"', '""') + '"').join(' AND ');
      rows = this.db.prepare('SELECT e.id, e.record FROM search s JOIN entries e ON e.id=s.id WHERE search MATCH ? ORDER BY bm25(search), e.id').all(expr);
      const seen = new Set(rows.map(row => row.id));
      const read = this.db.prepare('SELECT record FROM entries WHERE id=?');
      // Supplement the text index with the current file names, including older imports and aliases.
      const originals = this.db.prepare(`SELECT id,json_extract(record,'$.provenance.originalName') AS name,
        json_extract(record,'$.assets') AS assets FROM entries WHERE deleted=0 AND (? IS NULL OR kind=?) ORDER BY rowid DESC`);
      for (const item of originals.iterate(kind || null, kind || null)) {
        if (seen.has(item.id)) continue;
        const names = namesFor(item.name, parse(item.assets || '[]')).map(fold);
        if (names.some(name => terms.some(term => name.includes(term)))) rows.push(read.get(item.id));
      }
    } else rows = this.db.prepare('SELECT record FROM entries ORDER BY rowid DESC, id').all();
    const matches=rows.map(row => parse(row.record)).filter(r => this.accessible(actor, r) && Boolean(r.deletedAt) === Boolean(trash) && (!kind || r.kind === kind) && (!projectId || r.projectIds.includes(projectId) || r.id === projectId));
    const result = matches.flatMap(r => {
      const attachmentNames=namesFor(r.provenance?.originalName,r.assets);
      if (!matchesEntryFilters(r, attachmentNames, filters)) return [];
      if(!terms.length)return [{...r,attachmentNames,snippet:r.body.slice(0,180)}];
      const text=fold([r.title,r.body,r.note,r.doi,...r.tags,...attachmentNames].join('\n'));
      if(!terms.every(term => text.includes(term)))return [];
      const at=Math.max(0,fold(r.body).indexOf(terms[0])-35);
      const matchedAttachment=attachmentNames.find(name=>fold(name)===query)||attachmentNames.find(name=>terms.some(term=>fold(name).includes(term)));
      return [{...r,attachmentNames, ...(matchedAttachment?{matchedAttachment}:{}), snippet:r.body.slice(at,at+180)}];
    });
    if(query)result.sort((a,b)=>+(fold(b.matchedAttachment)===query)-+(fold(a.matchedAttachment)===query));
    return result;
  }
  searchPage(actor, { limit = 500, offset = 0, snapshot, ...query } = {}) {
    must(/^\d+$/.test(String(limit)) && Number.isSafeInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= 500, 'INVALID_PAGE', '每页数量须为 1 到 500 的整数');
    must(/^\d+$/.test(String(offset)) && Number.isSafeInteger(Number(offset)), 'INVALID_PAGE', '分页位置须为非负整数');
    limit = Number(limit); offset = Number(offset);
    // A synchronous scan cannot interleave with writes in this process. Across requests,
    // reject a changed dataset instead of skipping/repeating entries at an offset boundary.
    const current = String(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').get().seq);
    if (snapshot !== undefined) must(String(snapshot) === current, 'SEARCH_CHANGED', '列表已变化，请重新读取全部分页', 409);
    const matches = this.search(actor, query), records = matches.slice(offset, offset + limit), total = matches.length;
    const hasMore = offset + records.length < total;
    return { records, total, limit, offset, hasMore, nextOffset: hasMore ? offset + records.length : null, snapshot: current, truncated: hasMore };
  }
  changes(actor, cursor = 0) {
    const rows = this.db.prepare('SELECT * FROM changes WHERE seq>? ORDER BY seq LIMIT 1000').all(Number(cursor) || 0);
    const items = rows.map(c => { const r = this.raw(c.entry_id); return this.accessible(actor, r) ? { seq: c.seq, record: r } : { seq: c.seq, id: c.entry_id, inaccessible: true }; });
    return { cursor: rows.at(-1)?.seq ?? Number(cursor), items };
  }
  putAsset(actor, bytes, name, mime = 'application/octet-stream', expected) {
    must(actor.role === 'owner' || actor.role === 'agent', 'FORBIDDEN', '此角色不能上传', 403);
    must(safeName(name), 'INVALID_NAME', '文件名无效');
    const h = sha(bytes); must(!expected || h === expected, 'HASH_MISMATCH', '原件校验失败，未入库', 422);
    assertPlainDirectory(this.objectsDir);
    const file = join(this.objectsDir, h);
    if (!existsSync(file)) {
      const temp = join(this.objectsDir, '.upload-' + uuid()); writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
      try { renameSync(temp, file); } catch (e) { if (!existsSync(file)) throw e; unlinkSync(temp); }
    }
    must(sha(readConfinedFile(this.objectsDir,h)) === h, 'OBJECT_CORRUPT', '现有原件校验失败', 500);
    this.db.prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?,?)').run(h, bytes.length, name, mime, now(), actor.id);
    this.db.prepare('INSERT OR IGNORE INTO asset_grants VALUES(?,?)').run(h, actor.principalId || actor.id);
    return { hash: h, size: bytes.length, name, mime };
  }
  assetMetadata(actor, hash) {
    must(/^[a-f0-9]{64}$/.test(hash), 'INVALID_HASH', '附件标识无效');
    const a = this.db.prepare('SELECT * FROM assets WHERE hash=?').get(hash);
    must(a && (actor.role === 'owner' || this.db.prepare('SELECT 1 FROM asset_grants WHERE hash=? AND actor=?').get(hash, actor.principalId || actor.id) || this.search(actor).some(r => r.assets.includes(hash))), 'NOT_FOUND', '附件不可访问', 404);
    return a;
  }
  asset(actor, hash) {
    const a=this.assetMetadata(actor,hash);
    const bytes = readConfinedFile(this.objectsDir,hash); must(sha(bytes) === hash, 'OBJECT_CORRUPT', '原件校验失败', 500);
    return { ...a, bytes };
  }
  proposals(actor) {
    owner(actor);
    return this.db.prepare("SELECT * FROM proposals WHERE COALESCE(json_extract(data,'$.kind'),'') <> 'project-backlog-update' ORDER BY created DESC")
      .all().map(p => ({ ...p, data: parse(p.data) }));
  }
  requestReview(actor, id) {
    const r = this.get(actor, id);
    return { proposalId: this.propose(actor, { kind: 'promote', targetId: id, baseRevision: r.revision }) };
  }
  review(actor, id, decision) {
    owner(actor); must(['approve', 'reject'].includes(decision), 'INVALID_DECISION', '审核决定无效');
    const row = this.db.prepare('SELECT * FROM proposals WHERE id=?').get(id);
    must(row?.state === 'pending', 'REVIEW_CLOSED', '此项已处理或不存在', 409);
    const data = parse(row.data); let result = {};
    must(data.kind !== 'project-backlog-update', 'BACKLOG_REVIEW_REQUIRED', '请在项目脉络内审核此建议', 409);
    if (decision === 'approve') {
      if (data.kind === 'promote') result = this.edit(actor, data.targetId, data.baseRevision, { lifecycle: 'canonical' }, { approval: true });
      else if (data.kind === 'conflict') {
        const current = this.get(actor, data.targetId);
        result = this.create(actor, { ...data.proposed, title: data.proposed.title + ' · 保留的修改', lifecycle: 'candidate', sources: [...data.proposed.sources, { id: current.id, revision: current.revision }] });
      } else result = this.create(actor, data.proposed);
      if (result.status === 409) return result;
    }
    this.db.prepare('UPDATE proposals SET state=? WHERE id=?').run(decision === 'approve' ? 'approved' : 'rejected', id);
    return { status: 200, decision, result };
  }
  evidence(actor, query, ids) {
    const records = ids?.length ? ids.map(id => this.get(actor, id)) : this.search(actor, { q: query }).slice(0, 8);
    return records.filter(r => !r.deletedAt).map(r => ({ id: r.id, revision: r.revision, title: r.title, privacy: r.privacy, body: r.body.slice(0, 16000), projectIds: r.projectIds, provenance: r.provenance }));
  }
  ask(actor, { query, ids = [], route = 'local', allowPrivateExternal = false, kind = 'answer', sourcePolicy = 'latest', sourceRefs }) {
    must(actor.role === 'owner' || actor.role === 'agent', 'FORBIDDEN', '角色不可发起问答', 403);
    must(typeof query === 'string' && query.trim() && query.length <= 4000, 'INVALID_QUERY', '请输入问题');
    must(['local', 'cloud'].includes(route) && ['answer', 'summary', 'links'].includes(kind), 'INVALID_JOB', '任务类型无效');
    must(['pinned','latest'].includes(sourcePolicy),'INVALID_POLICY','Use pinned or latest source policy');
    must(sourceRefs===undefined||Array.isArray(sourceRefs)&&sourceRefs.length<=100,'INVALID_SOURCE','Invalid source references');
    if(sourceRefs)must(sourcePolicy==='pinned','INVALID_POLICY','Exact sourceRefs require pinned policy');
    const evidence = sourceRefs ? sourceRefs.map(ref=>this.research.checked(actor,ref)) : this.evidence(actor, query, ids);
    if (!evidence.length) return { status: 'insufficient_evidence', message: '没有找到支持回答的资料', evidence: [] };
    if (route === 'cloud') {
      owner(actor);
      must(evidence.every(e => e.privacy !== 'restricted'), 'RESTRICTED_DATA', '受限资料不能发送给外部模型', 403);
      must(evidence.every(e => e.privacy === 'public') || allowPrivateExternal === true, 'EXTERNAL_CONSENT_REQUIRED', '私密资料需要本次明确选择外发', 403);
    }
    const id = uuid(), data = { id, query, kind, route, allowPrivateExternal, sourcePolicy, recoveryGeneration: this.setting('recoveryGeneration'), sourceActor: {id:actor.id, role:actor.role, projects:actor.projects||[], principalId:actor.principalId}, sourceRefs: evidence.map(e => ({ id: e.id, revision: e.revision, recordHash:sha(json(this.raw(e.id,e.revision))), assetHashes:[...(this.raw(e.id,e.revision).assets||[])] })), createdAt: now(), actorId: actor.id, result: null, attempts: 0 };
    this.db.prepare('INSERT INTO jobs(id,state,data) VALUES(?,?,?)').run(id, 'queued', json(data));
    return { status: 'queued', jobId: id, evidence, message: '已保存任务，等待配置的工作进程；尚未调用模型' };
  }
  jobs(actor) {
    must(actor.role !== 'worker', 'FORBIDDEN', '工作进程仅能领取任务', 403);
    return this.db.prepare('SELECT id,state,data FROM jobs ORDER BY rowid DESC').all().map(j => ({ ...parse(j.data), state: j.state })).filter(j => actor.role === 'owner' || j.actorId === actor.id);
  }
  cloudPolicy(actor, policy) {
    owner(actor);
    if (policy) {
      must(typeof policy.enabled==='boolean'&&typeof policy.model==='string'&&policy.model.length<=180,'INVALID_POLICY','模型策略格式无效');
      must(Number.isSafeInteger(policy.dailyBudgetCents)&&policy.dailyBudgetCents>=0&&Number.isSafeInteger(policy.perRequestBudgetCents)&&policy.perRequestBudgetCents>0,'INVALID_BUDGET','请配置每日预算和每次调用预留预算');
      must(Number.isSafeInteger(policy.maxOutputTokens)&&policy.maxOutputTokens>0&&policy.maxOutputTokens<=8000,'INVALID_POLICY','输出上限须为 1–8000 tokens');
      this.setSetting('cloudPolicy',json(policy));
    }
    return parse(this.setting('cloudPolicy')||'{"enabled":false,"model":"","dailyBudgetCents":0,"perRequestBudgetCents":1,"maxOutputTokens":2000}');
  }
  checkedJobSources(j) {
    must(!j.recoveryGeneration||j.recoveryGeneration===this.setting('recoveryGeneration'),'RECOVERY_CHANGED','Job belongs to a previous recovery generation',409);
    let sourceActor=j.sourceActor||{id:j.actorId,role:'owner'};
    const session=this.db.prepare('SELECT * FROM sessions WHERE id=?').get(j.actorId);
    if(session){
      must(!session.revoked&&session.expires>now(),'SOURCE_FORBIDDEN','Source principal session revoked or expired',403);
      sourceActor={id:session.id,role:session.role,projects:parse(session.projects)};
    } else if(j.sourceActor?.principalId) throw new Fault('SOURCE_FORBIDDEN','Source principal no longer exists',403);
    return j.sourceRefs.map(ref=>{
      const record=this.research.checked(sourceActor,ref,{latest:(j.sourcePolicy||'latest')==='latest'}),current=this.raw(ref.id||ref.entryId);
      return {...record,privacy:Object.keys(rank).find(k=>rank[k]===Math.max(rank[record.privacy],rank[current.privacy]))};
    });
  }
  claim(actor, route = 'local', requestedJobId) {
    if(!this.db.isTransaction)return this.transaction(()=>this.claim(actor,route,requestedJobId));
    must(actor.role === 'worker' || actor.role === 'owner', 'FORBIDDEN', '需要工作进程权限', 403);
    must(['local','cloud'].includes(route),'INVALID_JOB','任务位置无效');
    must(actor.role !== 'worker' || actor.workerRoutes?.includes(route), 'FORBIDDEN', '此工作进程不能领取该位置的任务', 403);
    must(requestedJobId == null || typeof requestedJobId === 'string' && requestedJobId.length <= 100,'INVALID_JOB','任务编号无效');
    // Expired leases become unknown; a possibly billed model request is never silently redispatched.
    this.db.prepare("UPDATE jobs SET state='unknown' WHERE state='running' AND lease_until<?").run(now());
    for (const row of this.db.prepare("SELECT * FROM jobs WHERE state='queued' ORDER BY rowid").all()) {
      if(requestedJobId && row.id !== requestedJobId)continue;
      if(actor.role === 'worker' && actor.jobIds?.length && !actor.jobIds.includes(row.id))continue;
      const j = parse(row.data); if (j.route !== route) continue;
      let policy;
      if(route==='cloud'){
        policy=parse(this.setting('cloudPolicy')||'{"enabled":false}');
        if(!policy.enabled)return null;
        const reserved=this.db.prepare('SELECT data FROM jobs').all().map(r=>parse(r.data)).filter(r=>r.claimedAt?.slice(0,10)===now().slice(0,10)).reduce((sum,r)=>sum+(r.reservedCents||0),0);
        if(reserved+policy.perRequestBudgetCents>policy.dailyBudgetCents)return null;
      }
      let evidence;
      try { evidence=this.checkedJobSources(j); }
      catch(error) {
        j.failureCode=error.code||'SOURCE_INVALID';
        this.db.prepare('UPDATE jobs SET state=?,data=? WHERE id=?').run(error.code==='SOURCE_UPDATED'?'stale':'blocked_source',json(j),j.id);continue;
      }
      const current = j.sourceRefs.map(s => this.raw(s.id));
      if (route === 'cloud' && [...evidence,...current].some(e => e.privacy === 'restricted' || e.privacy !== 'public' && !j.allowPrivateExternal)) {
        this.db.prepare("UPDATE jobs SET state='blocked_privacy' WHERE id=?").run(j.id); continue;
      }
      const lease = randomBytes(24).toString('base64url'); j.attempts++;j.claimedAt=now();
      if(policy){j.reservedCents=policy.perRequestBudgetCents;j.modelPolicy={model:policy.model,maxOutputTokens:policy.maxOutputTokens};}
      this.db.prepare("UPDATE jobs SET state='running',data=?,lease_token=?,lease_until=?,worker=? WHERE id=?").run(json(j), sha(lease), new Date(Date.now() + 10 * 60000).toISOString(), actor.id, j.id);
      return { ...j, lease, evidence: evidence.map(r => ({ id: r.id, revision: r.revision, title: r.title, body: r.body.slice(0, 16000), privacy: r.privacy })) };
    }
    return null;
  }
  finish(actor, id, { lease, claims, failure }) {
    if(!this.db.isTransaction)return this.transaction(()=>this.finish(actor,id,{lease,claims,failure}));
    const row = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
    must(row?.state === 'running' && row.worker === actor.id && row.lease_token === sha(String(lease)) && row.lease_until > now(), 'INVALID_LEASE', '任务租约无效', 409);
    const j = parse(row.data);
    if (failure) { j.failure = String(failure).slice(0, 1000); this.db.prepare("UPDATE jobs SET state='failed',data=?,lease_token=NULL WHERE id=?").run(json(j), id); return { state: 'failed' }; }
    must(Array.isArray(claims) && claims.length > 0 && claims.length <= 50, 'INVALID_ANSWER', '回答需要带来源的结论列表');
    let sources;
    try { sources=this.checkedJobSources(j); }
    catch(error) {
      j.failureCode=error.code||'SOURCE_INVALID';
      const state=error.code==='SOURCE_UPDATED'?'stale_result':'blocked_source';
      this.db.prepare('UPDATE jobs SET state=?,data=?,lease_token=NULL WHERE id=?').run(state,json(j),id);return {state,failureCode:j.failureCode};
    }
    const stale=false;
    const validated = claims.map(c => {
      must(typeof c.text === 'string' && c.text.length <= 10000 && Array.isArray(c.citations) && c.citations.length, 'UNCITED_CLAIM', '每条结论必须提供来源');
      for (const cite of c.citations) must(j.sourceRefs.some(s => s.id === cite.id && s.revision === cite.revision), 'INVALID_CITATION', '回答引用了未提供的来源');
      return { text: c.text, citations: c.citations.map(c => ({ id: c.id, revision: c.revision })) };
    });
    j.result = { claims: validated, modelVerified: false, needsReview: true };
    const privacy = Object.keys(rank).find(k => rank[k] === Math.max(...sources.map(s => rank[s.privacy])));
    const proposalId = this.propose(actor, { kind: 'ai', jobId: id, proposed: { title: j.query.slice(0, 220), body: validated.map(c => c.text).join('\n\n'), kind: 'knowledge', type: 'note', lifecycle: 'candidate', privacy, sources: j.sourceRefs, projectIds: [...new Set(sources.flatMap(s => s.projectIds))], provenance: { aiGenerated: true, jobId: id, sourcePolicy:j.sourcePolicy||'latest', recoveryGeneration:j.recoveryGeneration||null, claims: validated } } });
    j.proposalId = proposalId;
    this.db.prepare('UPDATE jobs SET state=?,data=?,lease_token=NULL WHERE id=?').run(stale ? 'stale_result' : 'completed', json(j), id);
    return { state: stale ? 'stale_result' : 'completed', proposalId };
  }
  handoff(actor, batch) {
    must(actor.role === 'owner' || actor.role === 'agent', 'FORBIDDEN', '此角色不能提交项目交接', 403);
    must(batch?.schemaVersion === 1 && typeof batch.batchId === 'string' && typeof batch.project?.id === 'string' && typeof batch.project?.name === 'string', 'INVALID_HANDOFF', '交接清单格式无效');
    must(typeof batch.project.canonicalRoot === 'string' && Array.isArray(batch.project.originalPaths) && Array.isArray(batch.unresolved), 'INVALID_HANDOFF', '缺少维护根、原路径或未解决事项');
    must(batch.verification === 'verified' && Array.isArray(batch.files), 'UNVERIFIED_HANDOFF', '仅接收已经核验的批次');
    if (actor.role === 'agent') must(actor.projects.includes(batch.project.id), 'FORBIDDEN', '项目超出 Agent 授权范围', 403);
    for (const f of batch.files) {
      must(typeof f.relativePath === 'string' && !isAbsolute(f.relativePath) && !/^[A-Za-z]:|(^|[\\/])\.\.([\\/]|$)|(^|[\\/])(?:\.git|\.env|node_modules)([\\/]|$)/.test(f.relativePath), 'INVALID_PATH', '交接文件路径无效');
      const a = this.db.prepare('SELECT * FROM assets WHERE hash=?').get(f.sha256);
      must(a && a.size === f.size, 'INCOMPLETE_HANDOFF', '文件尚未完整上传或校验不一致', 409);
      must(actor.role === 'owner' || this.db.prepare('SELECT 1 FROM asset_grants WHERE hash=? AND actor=?').get(f.sha256, actor.principalId || actor.id), 'FORBIDDEN', '交接文件并非由此 Agent 上传', 403);
    }
    const id = this.propose(actor, { kind: 'handoff', proposed: { title: batch.project.name + ' · 交接 ' + batch.batchId, kind: 'inbox', type: 'reference', assets: batch.files.map(f => f.sha256), projectIds: actor.role === 'agent' ? [batch.project.id] : [], body: batch.summary || '待接收的项目交接', provenance: { handoff: batch } } });
    return { proposalId: id, state: 'pending' };
  }
  #indexRecord(record, insert = this.db.prepare('INSERT INTO search(id,title,body,tags) VALUES(?,?,?,?)')) {
    insert.run(record.id, foldSearchText(record.title), foldSearchText(record.body + '\n' + record.note),
      foldSearchText(record.tags.join(' ') + ' ' + record.doi));
  }
  #rebuildSearchIndex() {
    this.db.exec('DELETE FROM search');
    const insert = this.db.prepare('INSERT INTO search(id,title,body,tags) VALUES(?,?,?,?)');
    for (const { record } of this.db.prepare('SELECT record FROM entries WHERE deleted=0').iterate()) {
      this.#indexRecord(parse(record), insert);
    }
    this.setSetting('searchTextFormat', searchTextFormat);
  }
  rebuild(actor) {
    owner(actor);
    this.#rebuildSearchIndex();
    return { rebuilt: true };
  }
  exportData(actor) {
    owner(actor);
    return { format: 'WOULDBAG_NAS_EXPORT_V1', classification:exportClassificationSnapshot(this.db), deliveryLedger:{deliveries:this.db.prepare('SELECT * FROM deliveries').all().map(({manifest,...r})=>({...r,manifestBytesBase64:Buffer.from(manifest).toString('base64')})),members:this.db.prepare('SELECT * FROM delivery_members').all(),receipts:this.db.prepare('SELECT * FROM delivery_receipts').all().map(({receipt,...r})=>({...r,receiptBytesBase64:Buffer.from(receipt).toString('base64')})),attempts:this.db.prepare('SELECT * FROM delivery_attempts').all()}, schema:VERSION, workspaceId:this.setting('workspaceId'), recoveryGeneration:this.setting('recoveryGeneration'), research:Object.fromEntries(['stages','research_versions','version_members','version_inputs','version_annotations','project_recommendations'].map(table=>[table,this.db.prepare('SELECT * FROM '+table).all()])), exportedAt: now(), instanceId: this.setting('instanceId'), entries: this.db.prepare('SELECT record FROM entries').all().map(r => parse(r.record)), revisions: this.db.prepare('SELECT record FROM revisions').all().map(r => parse(r.record)), proposals: this.proposals(actor), assets: this.db.prepare('SELECT hash,size,name,mime,created FROM assets').all(), jobs: this.jobs(actor) };
  }
  async backupTo(destination, { createdAt = now(), storeFile } = {}) {
    must(new Date(createdAt).toISOString() === createdAt, 'INVALID_BACKUP_DATE', '备份时间无效');
    const dest = resolve(destination);
    must(!existsSync(dest),'BACKUP_EXISTS','备份位置已存在，拒绝覆盖',409);
    captureFolderSnapshots(this);
    const conflict=new Fault('BACKUP_EXISTS','备份位置已存在，拒绝覆盖',409);
    const {path:staging,identity}=stageSnapshot(dest,'.wbb-',conflict);
    try {
      const dbPath = join(staging, 'library.sqlite');
      await sqliteBackup(this.db, dbPath);
      const snapshot = new DatabaseSync(dbPath, { readOnly: true });
      let assets,classificationSnapshot,folders;
      const markdownPaths = [];
      try {
        assets = snapshot.prepare('SELECT hash,size FROM assets').all();
        folders = archiveBackupInventory(snapshot);
        must(snapshot.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'BACKUP_CORRUPT', '数据库备份校验失败', 500);
        classificationSnapshot=exportClassificationSnapshot(snapshot);
        // Serialize one snapshot record at a time; retain only manifest paths.
        const markdown=join(staging,'markdown');
        mkdirSync(markdown, { mode: 0o700 });
        const entriesFd = openSync(join(staging, 'entries.json'), 'wx', 0o600);
        try {
          writeFileSync(entriesFd, '[');
          let first = true;
          for (const row of snapshot.prepare('SELECT record FROM entries').iterate()) {
            const e = parse(row.record);
            must(/^[a-f0-9-]{36}$/i.test(e.id),'INVALID_ID','拒绝导出异常资料 ID');
            writeFileSync(contained(markdown,e.id+'.md'), '# ' + e.title + '\n\n' + e.body + '\n\n<!-- id: ' + e.id + ' revision: ' + e.revision + ' -->\n', { mode: 0o600 });
            if (!first) writeFileSync(entriesFd, ',');
            writeFileSync(entriesFd, json(e));
            first = false;
            markdownPaths.push('markdown/' + e.id + '.md');
          }
          writeFileSync(entriesFd, ']');
        } finally { closeSync(entriesFd); }
      } finally { snapshot.close(); }
      writeFileSync(join(staging,'classification.json'),json(classificationSnapshot),{flag:'wx',mode:0o600});
      if (!storeFile) mkdirSync(join(staging, 'objects'), { mode: 0o700 });
      for (const a of assets) {
        const proof = { size: a.size, sha256: a.hash };
        if (storeFile) await storeFile(this.objectsDir, a.hash, proof);
        else copyCheckedFileSync(this.objectsDir,a.hash,join(staging,'objects'),a.hash,proof);
      }
      const physicalRoot=dirname(this.objectsDir);
      const trees=folders.archives.filter(archive=>archive.storage===treeStorage);
      for (const archive of trees) assertArchiveContent(physicalRoot,archive,{verifyHashes:false});
      if (!storeFile) for (const path of folders.directories) mkdirSync(contained(staging,path),{recursive:true,mode:0o700});
      for (const file of folders.files) {
        if (storeFile) await storeFile(physicalRoot, file.path, file);
        else {
          mkdirSync(dirname(contained(staging,file.path)),{recursive:true,mode:0o700});
          copyCheckedFileSync(physicalRoot,file.path,staging,file.path,file);
        }
      }
      for (const archive of trees) assertArchiveContent(physicalRoot,archive,{verifyHashes:false});
      const files = ['library.sqlite', 'entries.json', 'classification.json', ...(!storeFile ? assets.map(a => 'objects/' + a.hash) : []), ...markdownPaths]
        .map(path => ({path,...hashFileSync(staging,path)}));
      if (storeFile) {
        for (const file of files) await storeFile(staging, file.path, file);
        files.push(...assets.map(a => ({path:'objects/'+a.hash, size:a.size, sha256:a.hash})));
      }
      files.push(...folders.files);
      const byPath = new Map(files.map(file => [file.path,file]));
      for (const a of assets) {
        const copied=byPath.get('objects/'+a.hash);
        must(copied.sha256===a.hash&&copied.size===a.size,'BACKUP_COPY_MISMATCH','备份副本与数据库中的原件摘要不一致',500);
      }
      const manifest = { format: folderInventoryBackupFormat(folders),
        ...(folders.archives.length ? { folderDirectories: folders.directories } : {}),
        ...(folders.workingCopies.length ? {folderWorkingCopies:folders.workingCopies} : {}),
        classification:{file:'classification.json',format:classificationSnapshot.format,schemaVersion:classificationSnapshot.schemaVersion,legacyAbsent:classificationSnapshot.legacyAbsent,snapshotSha256:classificationSnapshot.sha256,tableCounts:classificationSnapshot.tableCounts}, createdAt, instanceId: this.setting('instanceId'), scope: '数据库、全部已上传原件、已归档文件夹、版本、项目关联、待审项及任务。外部路径仅保留索引。', files };
      writeFileSync(join(staging, 'manifest.json'), json(manifest), { flag: 'wx', mode: 0o600 });
      publishSnapshot(staging,dest,'manifest.json',conflict);
      return { path: dest, files: files.length, manifestSha256: sha(json(manifest)) };
    } finally { removeSnapshotStage(staging,identity); }
  }
}

const snapshotIdentity=path=>lstatSync(path,{bigint:true,throwIfNoEntry:false});
const sameSnapshot=(actual,expected)=>actual&&expected&&actual.dev===expected.dev&&actual.ino===expected.ino;

function stageSnapshot(dest,prefix,conflict) {
  if(snapshotIdentity(dest))throw conflict;
  // A short sibling name keeps SQLite staging paths bounded on Windows.
  const parent=dirname(dest);
  mkdirSync(parent,{recursive:true,mode:0o700});
  assertPlainDirectory(parent);
  const path=mkdtempSync(join(parent,prefix));
  return {path,identity:snapshotIdentity(path)};
}

function removeSnapshotStage(path,identity) {
  if(sameSnapshot(snapshotIdentity(path),identity))rmSync(path,{recursive:true,force:true});
}

function publishSnapshot(staging,dest,marker,conflict) {
  const entries=readdirSync(staging).filter(name=>name!==marker);
  try { mkdirSync(dest,{mode:0o700}); }
  catch(error) { if(error.code==='EEXIST')throw conflict;throw error; }
  const identity=snapshotIdentity(dest),moved=[];
  try {
    // POSIX directory rename can replace an existing empty directory. Claim
    // the name exclusively and make the completed snapshot discoverable last.
    for (const name of [...entries,marker]) {
      const target=join(dest,name),source=join(staging,name);
      if(!sameSnapshot(snapshotIdentity(dest),identity)||snapshotIdentity(target))throw conflict;
      const child=snapshotIdentity(source);
      renameSync(source,target);
      moved.push({name,identity:child});
    }
  } catch(error) {
    if(sameSnapshot(snapshotIdentity(dest),identity)){
      for(const child of moved.reverse()){
        const path=join(dest,child.name);
        if(sameSnapshot(snapshotIdentity(path),child.identity))renameSync(path,join(staging,child.name));
      }
      try { rmdirSync(dest); }
      catch(cleanup) { if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(cleanup.code))throw cleanup; }
    }
    throw error;
  }
}

const isFolderPayload=path=>path.startsWith(folderRoot+'/')||path.startsWith(folderBlobRoot+'/');

export function verifyBackup(path) {
  const root = resolve(path), m = parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  must(['WOULDBAG_BACKUP_V1',folderBackupFormat,folderSnapshotBackupFormat,folderContentBackupFormat].includes(m.format) && Array.isArray(m.files), 'INVALID_BACKUP', '备份清单格式无效');
  const seen = new Map();
  for (const f of m.files) {
    must(!seen.has(f.path), 'INVALID_BACKUP', '备份清单存在重复路径'); seen.set(f.path,f);
    contained(root,f.path);const proof=hashFileSync(root,f.path);
    must(proof.size===f.size&&proof.sha256===f.sha256,'BACKUP_HASH_MISMATCH','Backup file digest or size mismatch: '+f.path,422);
  }
  must(seen.has('library.sqlite') && seen.has('entries.json'), 'INVALID_BACKUP', '缺少核心备份文件');
  const db = new DatabaseSync(join(root, 'library.sqlite'), { readOnly: true });
  try {
    const folders=archiveBackupInventory(db);
    const expectedFormat=folderInventoryBackupFormat(folders);
    must(m.format===expectedFormat && json(m.folderWorkingCopies??[])===json(folders.workingCopies) &&
      json(m.folderDirectories??[])===json(folders.directories),'INCOMPLETE_BACKUP','备份缺少目录归档结构。');
    must(m.files.filter(f=>isFolderPayload(f.path)).length===folders.files.length,'INCOMPLETE_BACKUP','备份的目录归档数量不符。');
    for(const path of folders.directories) assertPlainDirectory(contained(root,path));
    for(const file of folders.files){
      const saved=seen.get(file.path);
      must(saved?.sha256===file.sha256&&saved?.size===file.size,'INCOMPLETE_BACKUP','目录归档文件与登记摘要不符。');
    }
    verifyDeliveryLedger(db);
    const classificationTables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND lower(name) GLOB 'classification_*'").all();
    if(!m.classification){must(classificationTables.length===0,'CLASSIFICATION_BACKUP_METADATA_MISSING','含分类表的备份必须有分类逻辑快照');}
    else {
      must(m.classification.file==='classification.json'&&seen.has('classification.json'),'INCOMPLETE_CLASSIFICATION_BACKUP','缺少分类逻辑快照');
      const snapshot=parse(readFileSync(join(root,'classification.json'),'utf8'));
      verifyClassificationSnapshot(db,snapshot);
      must(m.classification.format===snapshot.format&&m.classification.schemaVersion===snapshot.schemaVersion&&m.classification.legacyAbsent===snapshot.legacyAbsent&&m.classification.snapshotSha256===snapshot.sha256&&json(m.classification.tableCounts)===json(snapshot.tableCounts),'CLASSIFICATION_BACKUP_METADATA_MISMATCH','分类快照与备份清单不一致');
    }
    must(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'BACKUP_CORRUPT', '数据库完整性检查失败');
    for (const a of db.prepare('SELECT hash,size FROM assets').all()) {
      const file=m.files.find(f=>f.path==='objects/'+a.hash);
      must(file&&file.sha256===a.hash&&file.size===a.size,'INCOMPLETE_BACKUP','原件备份与数据库摘要或大小不一致');
    }
    for (const r of db.prepare('SELECT record FROM revisions UNION ALL SELECT record FROM entries').iterate()) for (const hash of parse(r.record).assets) must(seen.has('objects/' + hash), 'INCOMPLETE_BACKUP', '当前或历史版本附件缺失');
    must(!db.prepare('SELECT 1 FROM entries e LEFT JOIN revisions r ON r.entry_id=e.id AND r.revision=e.revision WHERE r.record IS NULL OR e.record<>r.record LIMIT 1').get(),'INCONSISTENT_REVISIONS','当前记录与版本快照不一致');
    for (const p of db.prepare('SELECT data FROM proposals').iterate()) for (const hash of (parse(p.data).proposed?.assets||[])) must(seen.has('objects/'+hash),'INCOMPLETE_BACKUP','待审项附件缺失');
  } finally { db.close(); }
  return m;
}
export function restoreBackup(source, destination, { independent = false } = {}) {
  const m = verifyBackup(source), dest = resolve(destination);
  const conflict=new Fault('RESTORE_EXISTS','只允许恢复到全新目录，原数据保持不变',409);
  const {path:staging,identity}=stageSnapshot(dest,'.wbr-',conflict);
  try {
  mkdirSync(join(staging, 'state'), { mode: 0o700 });
  mkdirSync(join(staging, 'objects'), { mode: 0o700 });
  copyCheckedFileSync(source,'library.sqlite',join(staging,'state'),'library.sqlite',m.files.find(f=>f.path==='library.sqlite'));
  const dbFile = join(staging, 'state', 'library.sqlite');
  must(hashFileSync(join(staging,'state'),'library.sqlite').sha256 === m.files.find(f=>f.path==='library.sqlite').sha256, 'RESTORE_COPY_MISMATCH', '恢复中的数据库副本校验失败');
  const db = new DatabaseSync(dbFile);
  let folderInventory;
  let classificationRecovery={legacyAbsent:true,pendingProposals:0,staleWriters:0,auditId:null};
  try {
    db.exec('BEGIN IMMEDIATE');
    const setting = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    const put = (key,value) => db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key,String(value));
    const previousId=setting('workspaceId')||setting('instanceId')||uuid(),previousGeneration=setting('recoveryGeneration')||'legacy';
    put('workspaceId',independent?uuid():previousId);
    if(independent) { put('clonedFromWorkspaceId',previousId); put('clonedFromRecoveryGeneration',setting('recoveryGeneration')||'legacy'); put('instanceId',setting('workspaceId')); }
    put('recoveryGeneration',uuid());put('restoredAt',now());
    db.exec("UPDATE sessions SET revoked=1; UPDATE jobs SET state='needs_reconciliation',lease_token=NULL,lease_until=NULL WHERE state IN ('queued','running','unknown','awaiting_classifier','classification_failed');");
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get())db.exec("UPDATE deliveries SET state='needs_reconciliation' WHERE state='receiving';");
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND lower(name) GLOB 'classification_*'").get())classificationRecovery=recordClassificationRestore(db,{previousWorkspaceId:previousId,previousGeneration,workspaceId:setting('workspaceId'),recoveryGeneration:setting('recoveryGeneration')});
    folderInventory=archiveBackupInventory(db);
    db.exec('COMMIT');
  } catch(e) { if(db.isTransaction)db.exec('ROLLBACK'); throw e; } finally { db.close(); }
  for (const path of m.folderDirectories??[]) mkdirSync(contained(staging,path),{recursive:true,mode:0o700});
  for (const f of m.files.filter(f => f.path.startsWith('objects/')||isFolderPayload(f.path))) {
    mkdirSync(dirname(contained(staging,f.path)),{recursive:true,mode:0o700});
    copyCheckedFileSync(source,f.path,staging,f.path,{size:f.size,sha256:f.sha256});
  }
  const savedArchives=new Map(folderInventory.archives.map(archive=>[archive.id+':'+archive.sha256,archive]));
  for(const {id,sha256} of folderInventory.workingCopies){
    copyFolderArchive(staging,savedArchives.get(id+':'+sha256),contained(staging,folderLocation(id)));
  }
  const check=new DatabaseSync(dbFile,{readOnly:true});
  try{
    if(check.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND lower(name) GLOB 'classification_*'").get())inspectClassification(check);
    must(check.prepare('PRAGMA integrity_check').get().integrity_check==='ok','RESTORE_CORRUPT','恢复库完整性检查失败');
    for(const a of check.prepare('SELECT hash,size FROM assets').all()){const proof=hashFileSync(join(staging,'objects'),a.hash);must(proof.size===a.size&&proof.sha256===a.hash,'RESTORE_COPY_MISMATCH','Restored original does not match metadata');}
  }finally{check.close();}
  writeFileSync(join(staging,'.wouldbag-local-library'),json({format:'wouldbag-local-library',version:1}),{flag:'wx',mode:0o600});
  publishSnapshot(staging,dest,'.wouldbag-local-library',conflict);
  return { restored: true, path: dest, sessionsRevoked: true, classification:classificationRecovery };
  } finally { removeSnapshotStage(staging,identity); }
}
