import {readConfinedFile} from './safe-object.mjs';
import {usePreparedRecord} from './prepared-evidence.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { must, owner, uuid, now, sha, Fault, VERSION } from './core.mjs';

const decode = row => row && JSON.parse(row.data);
const text = (value, max = 240) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

export function verifySealedManifest(version, members, inputs) {
  if (version.state !== 'sealed') return;
  const manifest = version.manifest;
  must(manifest && sha(JSON.stringify(manifest)) === version.manifestHash &&
    JSON.stringify(manifest.members) === JSON.stringify(members) && JSON.stringify(manifest.inputs) === JSON.stringify(inputs) &&
    manifest.parentVersionId === version.parentVersionId && manifest.projectId === version.projectId &&
    manifest.stageId === version.stageId && manifest.versionId === version.id && manifest.sourcePolicy === version.sourcePolicy,
    'VERSION_MANIFEST_CORRUPT', 'Frozen manifest and stored references disagree', 409);
}

export function migrateResearch(lib) {
  lib.db.exec(`
    CREATE TABLE IF NOT EXISTS stages(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES entries(id), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS research_versions(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES entries(id), stage_id TEXT NOT NULL REFERENCES stages(id), parent_id TEXT REFERENCES research_versions(id), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS version_members(version_id TEXT NOT NULL REFERENCES research_versions(id), entry_id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(version_id,entry_id), FOREIGN KEY(entry_id,revision) REFERENCES revisions(entry_id,revision));
    CREATE TABLE IF NOT EXISTS version_inputs(version_id TEXT NOT NULL REFERENCES research_versions(id), entry_id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(version_id,entry_id), FOREIGN KEY(entry_id,revision) REFERENCES revisions(entry_id,revision));
    CREATE TABLE IF NOT EXISTS version_annotations(id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES research_versions(id), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS project_recommendations(project_id TEXT PRIMARY KEY REFERENCES entries(id), version_id TEXT NOT NULL REFERENCES research_versions(id));
    CREATE INDEX IF NOT EXISTS research_project ON research_versions(project_id,stage_id);
  `);
  if (!lib.setting('workspaceId')) lib.setSetting('workspaceId', lib.setting('instanceId') || uuid());
  if (!lib.setting('recoveryGeneration')) lib.setSetting('recoveryGeneration', uuid());
  // Existing queued work keeps schema-2 latest semantics, now explicitly recorded.
  for (const row of lib.db.prepare('SELECT id,data FROM jobs').all()) {
    const job=JSON.parse(row.data);
    if(!job.sourcePolicy) {
      job.sourcePolicy='latest';job.sourcePolicyCompatibility='schema2-default-latest';
      lib.db.prepare('UPDATE jobs SET data=? WHERE id=?').run(JSON.stringify(job),row.id);
    }
  }
}

export class Research {
  constructor(lib) { this.lib = lib; this.db = lib.db; }
  atomic(fn) { return this.db.isTransaction ? fn() : this.lib.transaction(fn); }
  project(actor, id, write = false) {
    if (write) must(actor.role === 'owner' || actor.role === 'agent', 'FORBIDDEN', 'Owner or scoped project agent required', 403);
    const p = this.lib.get(actor, id);
    must(p.kind === 'project' && !p.deletedAt, 'INVALID_PROJECT', 'Active project required', 409);
    return p;
  }
  identity(actor) {
    owner(actor);
    return { workspaceId: this.lib.setting('workspaceId'), recoveryGeneration: this.lib.setting('recoveryGeneration'), schema: VERSION, name: this.lib.setting('workspaceName') || 'WouldBag', stateDir: this.lib.stateDir, objectsDir: this.lib.objectsDir };
  }
  stage(actor, id) {
    const s = decode(this.db.prepare('SELECT data FROM stages WHERE id=?').get(id));
    must(s, 'NOT_FOUND', 'Stage not found', 404); this.project(actor, s.projectId); return s;
  }
  stages(actor, projectId) {
    this.project(actor, projectId);
    return this.db.prepare('SELECT data FROM stages WHERE project_id=?').all(projectId).map(decode).sort((a,b)=>a.order-b.order);
  }
  createStage(actor, input) {
    this.project(actor, input.projectId, true); must(text(input.name), 'INVALID_STAGE', 'Stage name required');
    const s = { id: uuid(), projectId: input.projectId, name: input.name.trim(), order: input.order ?? 0, state: 'active', revision: 1, deletedAt: null, createdAt: now(), updatedAt: now() };
    must(Number.isSafeInteger(s.order), 'INVALID_STAGE', 'Integer order required');
    this.db.prepare('INSERT INTO stages VALUES(?,?,?)').run(s.id,s.projectId,JSON.stringify(s)); return s;
  }
  updateStage(actor, id, input) {
    if(!this.db.isTransaction)return this.atomic(()=>this.updateStage(actor,id,input));
    owner(actor); const s = this.stage(actor,id);
    must(s.revision === input.baseRevision, 'REVISION_CONFLICT', 'Stage changed; reload', 409);
    if (input.name !== undefined) { must(text(input.name), 'INVALID_STAGE', 'Stage name required'); s.name=input.name.trim(); }
    if (input.order !== undefined) { must(Number.isSafeInteger(input.order), 'INVALID_STAGE', 'Integer order required'); s.order=input.order; }
    if (input.state !== undefined) { must(['active','paused','completed'].includes(input.state), 'INVALID_STAGE', 'Invalid stage state'); s.state=input.state; }
    if (input.deleted !== undefined) { must(typeof input.deleted === 'boolean', 'INVALID_STAGE', 'Boolean deletion required'); s.deletedAt=input.deleted?now():null; }
    s.revision++; s.updatedAt=now(); this.db.prepare('UPDATE stages SET data=? WHERE id=?').run(JSON.stringify(s),id);
    if(s.deletedAt)this.db.prepare('DELETE FROM project_recommendations WHERE version_id IN (SELECT id FROM research_versions WHERE stage_id=?)').run(id);
    return s;
  }
  base(actor,id) {
    const v=decode(this.db.prepare('SELECT data FROM research_versions WHERE id=?').get(id));
    must(v,'NOT_FOUND','Research version not found',404); this.project(actor,v.projectId); return v;
  }
  versionMetadata(actor,id) {
    const v=this.base(actor,id);
    const members=this.db.prepare('SELECT data FROM version_members WHERE version_id=? ORDER BY entry_id').all(id).map(decode);
    const inputs=this.db.prepare('SELECT data FROM version_inputs WHERE version_id=? ORDER BY entry_id').all(id).map(decode);
    verifySealedManifest(v,members,inputs);
    // A frozen snapshot never grants access to an input that is now forbidden or withdrawn.
    const records=members.map(m=>this.checkedMetadata(actor,m));
    for(const i of inputs) this.checkedMetadata(actor,i);
    const annotations=this.db.prepare('SELECT data FROM version_annotations WHERE version_id=? ORDER BY rowid').all(id).map(decode);
    return {...v,members,inputs,records,annotations,annotationRevision:annotations.length};
  }
  version(actor,id) {
    const v=this.versionMetadata(actor,id);
    for(const m of v.members)this.checked(actor,m);
    for(const i of v.inputs)this.checked(actor,i);
    return v;
  }
  versions(actor,projectId) {
    this.project(actor,projectId);
    return { versions:this.db.prepare('SELECT data FROM research_versions WHERE project_id=? ORDER BY rowid').all(projectId).map(decode), recommendedVersionId:this.db.prepare('SELECT version_id FROM project_recommendations WHERE project_id=?').get(projectId)?.version_id || null };
  }
  createVersion(actor,input) {
    this.project(actor,input.projectId,true); const stage=this.stage(actor,input.stageId);
    must(stage.projectId===input.projectId&&!stage.deletedAt,'INVALID_STAGE','Stage must belong to active project',409);
    must(text(input.name),'INVALID_VERSION','Version name required');
    must(['pinned','latest'].includes(input.sourcePolicy ?? 'pinned'),'INVALID_POLICY','Unknown source policy');
    if(input.parentVersionId) { const p=this.base(actor,input.parentVersionId); must(p.projectId===input.projectId&&p.state==='sealed'&&!p.deletedAt,'INVALID_PARENT','Parent must be a sealed version in this project',409); }
    const v={id:uuid(),projectId:input.projectId,stageId:input.stageId,name:input.name.trim(),parentVersionId:input.parentVersionId||null,sourcePolicy:input.sourcePolicy||'pinned',state:'draft',revision:1,deletedAt:null,createdAt:now(),createdBy:actor.principalId||actor.id,updatedAt:now(),manifest:null,manifestHash:null};
    this.db.prepare('INSERT INTO research_versions VALUES(?,?,?,?,?)').run(v.id,v.projectId,v.stageId,v.parentVersionId,JSON.stringify(v)); return v;
  }
  save(v) { this.db.prepare('UPDATE research_versions SET data=? WHERE id=?').run(JSON.stringify(v),v.id); return v; }
  editable(actor,id,revision) {
    const v=this.base(actor,id); this.project(actor,v.projectId,true);
    must(v.revision===revision,'REVISION_CONFLICT','Version changed; reload',409);
    must(v.state==='draft'&&!v.deletedAt&&!this.stage(actor,v.stageId).deletedAt,'VERSION_FROZEN','Only an active draft can change',409); return v;
  }
  checkedMetadata(actor,ref,{latest=false}={}) {
    must(ref&&typeof ref==='object'&&text(ref.entryId||ref.id)&&Number.isSafeInteger(ref.revision)&&ref.revision>0,'INVALID_SOURCE','Exact positive source revision required');
    let current,record;
    try { current=this.lib.get(actor,ref.entryId||ref.id); record=this.lib.get(actor,ref.entryId||ref.id,ref.revision); }
    catch(e) { throw new Fault('SOURCE_FORBIDDEN','Source is missing or permission was revoked',403); }
    must(!current.deletedAt,'SOURCE_WITHDRAWN','Source was explicitly withdrawn',409);
    if(ref.recordHash) must(sha(JSON.stringify(record))===ref.recordHash,'SOURCE_RECORD_CORRUPT','Historical record failed SHA256 check',409);
    if(latest) must(current.revision===ref.revision,'SOURCE_UPDATED','Latest source changed',409);
    const hashes=record.assets||[];
    if(ref.assetHashes) must(JSON.stringify(hashes)===JSON.stringify(ref.assetHashes),'SOURCE_HASH_MISMATCH','Source asset references changed',409);
    return record;
  }
  checked(actor,ref,options={}) {
    const record=this.checkedMetadata(actor,ref,options);
    if(usePreparedRecord(this.lib,record))return record;
    for(const hash of record.assets||[]) {
      const a=this.db.prepare('SELECT size FROM assets WHERE hash=?').get(hash),path=join(this.lib.objectsDir,hash);
      must(a&&existsSync(path),'SOURCE_OBJECT_MISSING','Required object is missing',409);
      const bytes=readConfinedFile(this.lib.objectsDir,hash,{code:'SOURCE_OBJECT_UNSAFE'}); must(bytes.length===a.size&&sha(bytes)===hash,'SOURCE_OBJECT_CORRUPT','Required object failed SHA256 check',409);
    }
    return record;
  }
  historicalAsset(actor,id,revision,hash) {
    const record=this.checked(actor,{entryId:id,revision});
    must(record.assets.includes(hash),'NOT_FOUND','Asset does not belong to this exact revision',404);
    const asset=this.db.prepare('SELECT * FROM assets WHERE hash=?').get(hash);
    return {...asset,bytes:readConfinedFile(this.lib.objectsDir,hash,{code:'SOURCE_OBJECT_UNSAFE'})};
  }
  historicalAssetMetadata(actor,id,revision,hash) {
    const record=this.checkedMetadata(actor,{entryId:id,revision});
    must(record.assets.includes(hash),'NOT_FOUND','Asset does not belong to this exact revision',404);
    const objects=record.assets.map(h=>{
      const a=this.db.prepare('SELECT * FROM assets WHERE hash=?').get(h);
      must(a&&existsSync(join(this.lib.objectsDir,h)),'SOURCE_OBJECT_MISSING','Required object is missing',409);
      return a;
    });
    return {asset:objects.find(a=>a.hash===hash),objects,recordHash:sha(JSON.stringify(record))};
  }
  select(actor,id,input) {
    return this.atomic(()=>{
      const v=this.editable(actor,id,input.baseRevision);
      for(const [key,table] of [['members','version_members'],['inputs','version_inputs']]) {
        if(input[key]===undefined) continue;
        must(Array.isArray(input[key])&&input[key].length<=500,'INVALID_MEMBERS','At most 500 references');
        const seen=new Set(), refs=input[key].map(ref=>{
          must(ref&&text(ref.entryId)&&Number.isSafeInteger(ref.revision)&&ref.revision>0&&!seen.has(ref.entryId),'INVALID_MEMBER','Unique entry and exact revision required'); seen.add(ref.entryId);
          const record=this.checked(actor,ref);
          must(record.projectIds.includes(v.projectId)||record.id===v.projectId,'INVALID_MEMBER','Member must belong to this project',409);
          must(ref.role===undefined||text(ref.role,80),'INVALID_MEMBER','Invalid member role');
          const policy=key==='inputs'?(ref.policy||v.sourcePolicy):'pinned'; must(['pinned','latest'].includes(policy),'INVALID_POLICY','Unknown source policy');
          return {entryId:ref.entryId,revision:ref.revision,role:ref.role||'content',recordHash:sha(JSON.stringify(record)),assetHashes:[...record.assets],policy};
        });
        this.db.prepare(`DELETE FROM ${table} WHERE version_id=?`).run(id);
        const stmt=this.db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?)`); for(const ref of refs)stmt.run(id,ref.entryId,ref.revision,JSON.stringify(ref));
      }
      v.revision++;v.updatedAt=now();return this.save(v);
    });
  }
  seal(actor,id,input) {
    owner(actor);
    return this.atomic(()=>{
      const v=this.editable(actor,id,input.baseRevision),full=this.version(actor,id);
      must(full.members.length,'EMPTY_VERSION','Select at least one member',409);
      const inputs=full.inputs.map(i=>{this.checked(actor,i,{latest:i.policy==='latest'});return i;});
      const manifest={format:'WOULDBAG_RESEARCH_V1',workspaceId:this.lib.setting('workspaceId'),versionId:id,projectId:v.projectId,stageId:v.stageId,parentVersionId:v.parentVersionId,sourcePolicy:v.sourcePolicy,members:full.members,inputs};
      v.manifest=manifest;v.manifestHash=sha(JSON.stringify(manifest));v.state='sealed';v.sealedAt=now();v.updatedAt=v.sealedAt;v.revision++;
      return this.save(v);
    });
  }
  annotationContext(actor,id,input) {
    const v=this.base(actor,id);this.project(actor,v.projectId,true);
    must(input&&typeof input==='object'&&!Array.isArray(input)&&['workspaceId','expectedRecoveryGeneration','baseRevision','expectedAnnotationRevision'].every(k=>Object.hasOwn(input,k)),'PRECONDITION_REQUIRED','Reload workspace and version; annotation preconditions are required',428);
    must(text(input.workspaceId)&&text(input.expectedRecoveryGeneration)&&Number.isSafeInteger(input.baseRevision)&&input.baseRevision>0&&Number.isSafeInteger(input.expectedAnnotationRevision)&&input.expectedAnnotationRevision>=0,'INVALID_PRECONDITION','Exact workspace, recovery generation and integer revisions required');
    must(input.workspaceId===this.lib.setting('workspaceId'),'WORKSPACE_MISMATCH','Wrong logical library',409);
    must(input.expectedRecoveryGeneration===this.lib.setting('recoveryGeneration'),'RECOVERY_CHANGED','Recovery changed; reconcile before annotation',409);
    must(!v.deletedAt&&text(input.body,20000)&&['comment','acceptance','classification','erratum'].includes(input.kind),'INVALID_ANNOTATION','Annotation kind and body required');
    if(input.kind==='acceptance')owner(actor);
    return v;
  }
  annotate(actor,id,input) {
    return this.atomic(()=>{
      const v=this.annotationContext(actor,id,input);
      must(v.revision===input.baseRevision,'REVISION_CONFLICT','Version changed; reload',409);
      // Annotations are append-only. Their persisted row count is a separate CAS
      // revision; appending never changes the sealed version or its manifest.
      const revision=this.db.prepare('SELECT count(*) AS revision FROM version_annotations WHERE version_id=?').get(id).revision;
      must(revision===input.expectedAnnotationRevision,'ANNOTATION_REVISION_CONFLICT','Annotations changed; reload and explicitly resubmit',409);
      const a={id:uuid(),versionId:id,kind:input.kind,body:input.body,createdAt:now(),createdBy:actor.principalId||actor.id};
      this.db.prepare('INSERT INTO version_annotations VALUES(?,?,?)').run(a.id,id,JSON.stringify(a));return {...a,annotationRevision:revision+1};
    });
  }
  trash(actor,id,input) {
    if(!this.db.isTransaction)return this.atomic(()=>this.trash(actor,id,input));
    owner(actor);const v=this.base(actor,id);must(v.revision===input.baseRevision,'REVISION_CONFLICT','Version changed; reload',409);
    must(typeof input.deleted==='boolean','INVALID_VERSION','Boolean deletion required');v.deletedAt=input.deleted?now():null;v.updatedAt=now();v.revision++;
    if(v.deletedAt)this.db.prepare('DELETE FROM project_recommendations WHERE version_id=?').run(id);
    return this.save(v);
  }
  recommend(actor,id) {
    owner(actor);const v=this.base(actor,id);must(v.state==='sealed'&&!v.deletedAt&&!this.stage(actor,v.stageId).deletedAt,'INVALID_RECOMMENDATION','Recommend an active sealed version',409);
    this.db.prepare('INSERT INTO project_recommendations VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET version_id=excluded.version_id').run(v.projectId,id);return {recommendedVersionId:id};
  }
  branch(actor,id,input) {
    owner(actor);
    return this.atomic(()=>{
      const p=this.version(actor,id);must(p.state==='sealed'&&!p.deletedAt,'INVALID_PARENT','Branch from an active sealed version',409);
      const label=input.branchKey||'continue';must(text(label,120),'INVALID_BRANCH','Branch key required');
      const old=this.versions(actor,p.projectId).versions.find(v=>v.parentVersionId===id&&v.branchKey===label&&v.state==='draft'&&!v.deletedAt);
      if(old&&!input.newBranch)return {...old,reused:true};
      const v=this.createVersion(actor,{projectId:p.projectId,stageId:p.stageId,parentVersionId:id,name:input.name||p.name+' branch',sourcePolicy:p.sourcePolicy});
      v.branchKey=label;this.save(v);
      const members=p.members.map(m=>{
        const r=this.checked(actor,m); // Always clone editable metadata/body; immutable bytes remain shared.
        const clone=this.lib.create(actor,{...r,lifecycle:'candidate',verification:'unverified',provenance:{...r.provenance,branchedFrom:{versionId:id,entryId:r.id,revision:r.revision}}});
        return {entryId:clone.id,revision:clone.revision,role:m.role};
      });
      return this.select(actor,v.id,{baseRevision:v.revision,members,inputs:p.inputs});
    });
  }
}
