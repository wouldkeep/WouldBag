import {randomUUID} from 'node:crypto';
import {FIELDS, ClassificationFault, canonical, hash, clone, strict, string, integer, digest, plain, context, suggestions, decisions, taxonomy, fieldValue, validateTerm} from './classification-contract.mjs';

// Logical, versioned storage validation. SQLite integrity_check alone cannot prove these facts.
export const CLASSIFICATION_TABLES = Object.freeze({
  classification_schema: ['version'],
  classification_taxonomies: ['id','version','hash','data'],
  classification_config: ['singleton','revision','data'],
  classification_heads: ['record_id','revision','lock_revision','data'],
  classification_revisions: ['record_id','revision','data'],
  classification_proposals: ['id','record_id','state','revision','data'],
  classification_decisions: ['proposal_id','data'],
  classification_applications: ['id','record_id','proposal_id','reverts_id','data'],
  classification_audit: ['id','record_id','at','data'],
  classification_operations: ['workspace_id','generation','principal','key','request_hash','record_id','response'],
  classification_reversal_fields: ['original_id','field','reversal_id'],
  classification_submissions: ['workspace_id','generation','job_id','attempt_id','lease_epoch','result_hash','response']
});
const PRIMARY_KEYS = {
  classification_schema:['version'],classification_taxonomies:['id','version'],classification_config:['singleton'],
  classification_heads:['record_id'],classification_revisions:['record_id','revision'],classification_proposals:['id'],
  classification_decisions:['proposal_id'],classification_applications:['id'],classification_audit:['id'],
  classification_operations:['workspace_id','generation','principal','key'],classification_reversal_fields:['original_id','field'],
  classification_submissions:['workspace_id','generation','job_id','attempt_id','lease_epoch']
};
const defaults={documentRole:null,topicIds:[],tagIds:[]};
const same=(a,b)=>canonical(a)===canonical(b);
const fail=(code='CLASSIFICATION_STORAGE_CORRUPT')=>{throw new ClassificationFault(code,500);};
const check=value=>{if(!value)fail();};
const iso=value=>typeof value==='string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value;
const parsed=text=>{check(typeof text==='string'&&Buffer.byteLength(text)<=1024*1024);try{const value=JSON.parse(text);check(plain(value));return value;}catch{fail();}};
const shape=(value,keys,required=keys)=>{try{strict(value,keys,required);}catch{fail();}};
const actor=(value,system=false)=>{shape(value,['principalId','sessionId','role']);check(string(value.principalId)&&string(value.sessionId)&&['owner','agent','worker',...(system?['system']:[])].includes(value.role));};
const sortedRows=rows=>rows.map(r=>Object.fromEntries(Object.entries(r))).sort((a,b)=>canonical(a)<canonical(b)?-1:canonical(a)>canonical(b)?1:0);
const setting=(db,key)=>db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
function identity(db){const workspaceId=setting(db,'workspaceId'),recoveryGeneration=setting(db,'recoveryGeneration');check(string(workspaceId)&&string(recoveryGeneration));return {workspaceId,recoveryGeneration};}
function read(db){
 const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND lower(name) GLOB 'classification_*' ORDER BY name").all().map(r=>r.name);
 if(!names.length)return null;
 if(names.includes('classification_schema')){let versions;try{versions=db.prepare('SELECT version FROM classification_schema').all();}catch{fail();}if(versions.length!==1||versions[0].version!==1)fail('UNSUPPORTED_CLASSIFICATION_SCHEMA');}
 if(names.length!==Object.keys(CLASSIFICATION_TABLES).length||names.some(n=>!Object.hasOwn(CLASSIFICATION_TABLES,n)))fail('INCOMPLETE_CLASSIFICATION_SCHEMA');
 const tables={};
 for(const [name,columns] of Object.entries(CLASSIFICATION_TABLES)){
  const info=db.prepare('PRAGMA table_info('+name+')').all();
  check(same(info.map(c=>c.name),columns));
  check(same(info.filter(c=>c.pk).sort((a,b)=>a.pk-b.pk).map(c=>c.name),PRIMARY_KEYS[name]));
  check(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name=?").get(name));
  tables[name]=sortedRows(db.prepare('SELECT * FROM '+name).all());
 }
 if(tables.classification_schema.length!==1||tables.classification_schema[0].version!==1)fail('UNSUPPORTED_CLASSIFICATION_SCHEMA');
 return tables;
}

function validate(db,t){
 const maps={};
 for(const [name,rows] of Object.entries(t)){
  const map=new Map();for(const row of rows){const k=canonical(PRIMARY_KEYS[name].map(key=>row[key]));check(!map.has(k));map.set(k,row);}maps[name]=map;
 }
 const by=(name,...keys)=>maps[name].get(canonical(keys));
 const entry=id=>{check(string(id));const r=db.prepare('SELECT id,revision,record FROM entries WHERE id=?').get(id);check(r);const d=parsed(r.record);check(d.id===id&&d.revision===r.revision);return d;};
 const historicalReference=(pin,recordId)=>{
  shape(pin,['recordId','baseRevision','recordHash']);check(pin.recordId===recordId&&integer(pin.baseRevision)&&pin.baseRevision>0&&digest(pin.recordHash));
  const r=db.prepare('SELECT record FROM revisions WHERE entry_id=? AND revision=?').get(recordId,pin.baseRevision);check(r&&hash(r.record)===pin.recordHash);const d=parsed(r.record);check(d.id===recordId&&d.revision===pin.baseRevision);
 };
 const tax=new Map();
 for(const r of t.classification_taxonomies){
  const data=parsed(r.data),{sha256,...definition}=data;let valid;try{valid=taxonomy(definition);}catch{fail();}
  check(r.id===valid.id&&r.version===valid.version&&r.hash===valid.sha256&&sha256===valid.sha256);tax.set(canonical([r.id,r.version]),data);
 }
 const taxPointer=p=>{shape(p,['id','version','sha256']);const d=tax.get(canonical([p.id,p.version]));check(d&&d.sha256===p.sha256);return d;};
 const config=t.classification_config;
 check(config.length<=1);if(config.length){const r=config[0];check(r.singleton===1&&integer(r.revision)&&r.revision>0);taxPointer(parsed(r.data));}
 else check(!tax.size);
 const configurations=new Map();
 const audits=new Map();
 for(const r of t.classification_audit){
  const data=parsed(r.data);check(string(r.id)&&data.id===r.id&&data.at===r.at&&iso(r.at)&&string(data.workspaceId)&&string(data.restoreGeneration)&&string(data.action));
  actor(data.actor,data.action==='classification_restore');
  if(r.record_id!==null)entry(r.record_id);
  if(data.sourcePin!==undefined){check(r.record_id!==null);historicalReference(data.sourcePin,r.record_id);if(data.context)check(data.sourcePin.baseRevision===data.context.baseRevision&&data.sourcePin.recordHash===data.context.recordHash);}
  if(data.action==='configure'){check(r.record_id===null&&integer(data.taxonomyRevision)&&data.taxonomyRevision>0&&!configurations.has(data.taxonomyRevision));taxPointer(data.taxonomy);configurations.set(data.taxonomyRevision,data.taxonomy);}
  if(data.action==='classification_restore'){
   check(r.record_id===null&&same(data.actor,{principalId:'system:backup-restore',sessionId:'system:backup-restore',role:'system'}));
   shape(data.transition,['previousWorkspaceId','previousGeneration','workspaceId','recoveryGeneration']);
   for(const v of Object.values(data.transition))check(string(v));
   check(data.workspaceId===data.transition.workspaceId&&data.restoreGeneration===data.transition.recoveryGeneration&&data.transition.recoveryGeneration!==data.transition.previousGeneration&&digest(data.snapshotSha256));
   shape(data.pendingNeedsReconciliation,['pendingProposals','staleWriters']);
   for(const v of Object.values(data.pendingNeedsReconciliation))check(integer(v));
  }else check(['configure','propose','apply','revert','reject','correct','lock','unlock'].includes(data.action)&&data.actor.role!=='system');
  audits.set(r.id,{row:r,data});
 }
 if(config.length){check(configurations.size===config[0].revision);for(let n=1;n<=config[0].revision;n++)check(configurations.has(n));check(same(configurations.get(config[0].revision),parsed(config[0].data)));}else check(!configurations.size);
 for(const definition of tax.values())check([...configurations.values()].some(p=>p.id===definition.id&&p.version===definition.version&&p.sha256===definition.sha256));
 const sourcePin=pin=>{
  try{context(pin);}catch{fail();}
  const record=entry(pin.recordId);check(record.id===pin.recordId);
  const row=db.prepare('SELECT record FROM revisions WHERE entry_id=? AND revision=?').get(pin.recordId,pin.baseRevision);check(row);
  const historical=parsed(row.record);
  check(historical.id===pin.recordId&&historical.revision===pin.baseRevision&&hash(row.record)===pin.recordHash&&hash(historical.body)===pin.content.bodySha256&&same(historical.assets,pin.content.assetHashes)&&(historical.provenance?.parseStatus||'stored-body-v1')===pin.content.extractionVersion);
  if(pin.taxonomy===null)check(pin.taxonomyRevision===0);
  else{taxPointer(pin.taxonomy);check(same(configurations.get(pin.taxonomyRevision),pin.taxonomy));}
  const h=by('classification_heads',pin.recordId);check(pin.baseClassificationRevision<=(h?.revision||0)&&pin.expectedLockRevision<=(h?.lock_revision||0));
  return pin;
 };
 const head=(h,recordId)=>{
  shape(h,['revision','lockRevision','values','writers','locks']);check(integer(h.revision)&&integer(h.lockRevision));
  shape(h.values,FIELDS);shape(h.writers,FIELDS,[]);shape(h.locks,FIELDS,[]);
  for(const field of FIELDS){
   try{fieldValue(field,h.values[field]);}catch{fail();}
   const w=h.writers[field];
   if(w){
    check(plain(w)&&integer(w.revision)&&w.revision>0&&w.revision<=h.revision&&string(w.applicationId)&&typeof w.confirmed==='boolean');
    const application=by('classification_applications',w.applicationId);check(application&&application.record_id===recordId);
    if(w.confirmed){check(string(w.workspaceId)&&string(w.restoreGeneration)&&integer(w.sourceRevision)&&w.sourceRevision>0&&digest(w.recordHash)&&integer(w.taxonomyRevision)&&string(w.extractionVersion));taxPointer(w.taxonomy);}
    else check(same(h.values[field],defaults[field]));
   }else check(same(h.values[field],defaults[field]));
   const lock=h.locks[field];if(lock){shape(lock,['locked','lockRevision','valueHash','actor','reason','at','sourcePin'],['locked','lockRevision','valueHash','actor','reason','at']);check(typeof lock.locked==='boolean'&&integer(lock.lockRevision)&&lock.lockRevision>0&&lock.lockRevision<=h.lockRevision&&digest(lock.valueHash)&&string(lock.reason,2000)&&iso(lock.at));actor(lock.actor);if(lock.sourcePin!==undefined)historicalReference(lock.sourcePin,recordId);if(lock.locked)check(lock.valueHash===hash(h.values[field]));}
  }
 };
 const proposals=new Map();
 for(const r of t.classification_proposals){
  const d=parsed(r.data);check(string(r.id)&&d.id===r.id&&d.context?.recordId===r.record_id&&['pending','applied','rejected','superseded'].includes(r.state)&&r.revision===(r.state==='pending'?1:2)&&iso(d.createdAt)&&['human','agent','model'].includes(d.origin));actor(d.createdBy);sourcePin(d.context);
  shape(d,['id','context','suggestions','origin','createdAt','createdBy','submission','modelOutput','supersedesProposalId','correctionReason','deferredFromProposalId','deferredApplicationId'],['id','context','suggestions','origin','createdAt','createdBy']);
  check(d.origin==='model'?d.submission&&Object.hasOwn(d,'modelOutput'):d.submission===undefined&&d.modelOutput===undefined);
  try{suggestions(d.suggestions);}catch{fail();}
  const definition=d.context.taxonomy?taxPointer(d.context.taxonomy):null;
  for(const suggestion of d.suggestions){if(suggestion.status==='suggested'){check(definition);try{validateTerm(definition,suggestion.field,suggestion.value);}catch{fail();}}if(suggestion.evidence){const historic=parsed(db.prepare('SELECT record FROM revisions WHERE entry_id=? AND revision=?').get(r.record_id,d.context.baseRevision).record);check(suggestion.evidence.bodySha256===d.context.content.bodySha256&&historic.body.includes(suggestion.evidence.quote));}}
  if(d.submission){shape(d.submission,['jobId','attemptId','leaseEpoch']);check(string(d.submission.jobId)&&string(d.submission.attemptId)&&integer(d.submission.leaseEpoch)&&d.origin==='model');}
  proposals.set(r.id,{row:r,data:d});
 }
 for(const {row:r,data:d} of proposals.values()){
  if(d.supersedesProposalId){const old=proposals.get(d.supersedesProposalId);check(old&&old.row.record_id===r.record_id&&old.row.state==='superseded'&&string(d.correctionReason,2000));}
  if(d.deferredFromProposalId){const old=proposals.get(d.deferredFromProposalId),a=by('classification_applications',d.deferredApplicationId);check(old&&old.row.record_id===r.record_id&&old.row.state==='applied'&&a&&a.proposal_id===old.row.id);}
  const decision=by('classification_decisions',r.id);
  if(['applied','rejected'].includes(r.state)){check(decision);const v=parsed(decision.data);try{decisions(v.decisions,d.suggestions);}catch{fail();}actor(v.actor);check(iso(v.at));if(r.state==='rejected')check(v.decisions.every(x=>x.decision==='reject'));}
  else check(!decision);
 }
 for(const r of t.classification_decisions)check(proposals.has(r.proposal_id));
 const applications=new Map();
 for(const r of t.classification_applications){
  const d=parsed(r.data);shape(d,['receipt','context','before','after','changes']);sourcePin(d.context);head(d.before,r.record_id);head(d.after,r.record_id);
  const receipt=d.receipt,{receiptSha256,...unsigned}=receipt;check(digest(receiptSha256)&&hash(unsigned)===receiptSha256&&digest(receipt.snapshotSha256)&&receipt.snapshotSha256===hash({context:d.context,before:d.before,after:d.after,changes:d.changes})&&receipt.applicationId===r.id&&receipt.recordId===r.record_id&&d.context.recordId===r.record_id&&receipt.workspaceId===d.context.workspaceId&&receipt.restoreGeneration===d.context.restoreGeneration&&receipt.sourceRevision===d.context.baseRevision&&receipt.beforeClassificationRevision===d.before.revision&&receipt.classificationRevision===d.after.revision&&receipt.entryRevisionUnchanged===true&&receipt.researchManifestUnchanged===true&&iso(receipt.committedAt));
  check(Array.isArray(d.changes)&&d.changes.length<=FIELDS.length&&new Set(d.changes.map(x=>x.field)).size===d.changes.length&&same(receipt.changedFields,d.changes.map(x=>x.field)));
  check(d.after.revision===d.before.revision+(d.changes.length?1:0)&&d.after.lockRevision===d.before.lockRevision&&same(d.before.locks,d.after.locks));
  for(const field of FIELDS){const change=d.changes.find(x=>x.field===field);if(change){check(same(change.before,d.before.values[field])&&same(change.after,d.after.values[field])&&d.after.writers[field]?.applicationId===r.id&&d.after.writers[field]?.revision===d.after.revision);}else check(same(d.before.values[field],d.after.values[field])&&same(d.before.writers[field]||null,d.after.writers[field]||null));}
  const audit=audits.get(receipt.auditId);check(audit&&audit.row.record_id===r.record_id&&audit.data.applicationId===r.id&&same(audit.data.context,d.context)&&same(audit.data.before,d.before)&&same(audit.data.after,d.after)&&same(audit.data.changes,d.changes));
  if(r.reverts_id){check(!r.proposal_id&&receipt.revertsId===r.reverts_id&&receipt.state==='reverted'&&audit.data.action==='revert');}
  else{const p=proposals.get(r.proposal_id);check(p&&p.row.record_id===r.record_id&&p.row.state==='applied'&&receipt.proposalId===r.proposal_id&&receipt.state==='applied'&&audit.data.action==='apply'&&same(p.data.context,d.context));const decision=parsed(by('classification_decisions',r.proposal_id).data);check(same(receipt.decisions,decision.decisions));for(const c of d.changes)check(same(d.after.writers[c.field],{revision:d.after.revision,applicationId:r.id,confirmed:true,sourceRevision:d.context.baseRevision,recordHash:d.context.recordHash,workspaceId:d.context.workspaceId,restoreGeneration:d.context.restoreGeneration,taxonomy:d.context.taxonomy,taxonomyRevision:d.context.taxonomyRevision,extractionVersion:d.context.content.extractionVersion}));}
  applications.set(r.id,{row:r,data:d});
 }
 for(const {row:r,data:d} of applications.values())if(r.reverts_id){
  const original=applications.get(r.reverts_id);check(original&&!original.row.reverts_id&&original.row.record_id===r.record_id);
  for(const change of d.changes){const previous=original.data.changes.find(x=>x.field===change.field),oldWriter=original.data.before.writers[change.field]||null;check(previous&&same(change.after,previous.before)&&same(change.restoreWriter,oldWriter)&&same(d.after.writers[change.field],{...(oldWriter||{confirmed:false}),revision:d.after.revision,applicationId:r.id,restoredFromApplicationId:r.reverts_id}));const relation=by('classification_reversal_fields',r.reverts_id,change.field);check(relation&&relation.reversal_id===r.id);}
 }
 for(const {row:r,data:d} of applications.values()){
  const current=by('classification_heads',r.record_id);check(d.after.revision<=(current?.revision||0)&&d.after.lockRevision<=(current?.lock_revision||0));
  if(d.changes.length){const revision=by('classification_revisions',r.record_id,d.after.revision);check(revision&&same(parsed(revision.data),d.after));}
  if(d.before.revision){const prior=by('classification_revisions',r.record_id,d.before.revision);check(prior);const h=parsed(prior.data);check(same(h.values,d.before.values)&&same(h.writers,d.before.writers));}
  else check(same(d.before.values,defaults)&&same(d.before.writers,{}));
 }
 for(const r of t.classification_reversal_fields){const original=applications.get(r.original_id),reversal=applications.get(r.reversal_id);check(FIELDS.includes(r.field)&&original&&reversal&&reversal.row.reverts_id===r.original_id&&reversal.row.record_id===original.row.record_id&&reversal.data.changes.some(c=>c.field===r.field));}
 for(const {row:r} of proposals.values())if(r.state==='applied')check(t.classification_applications.filter(a=>a.proposal_id===r.id).length===1);
 for(const {row:r,data:d} of proposals.values()){
  const creatingAudits=[...audits.values()].filter(a=>d.supersedesProposalId?a.data.action==='correct'&&a.data.toProposalId===r.id:a.data.action==='propose'&&a.data.proposalId===r.id);
  if(d.deferredFromProposalId){check(!d.supersedesProposalId&&creatingAudits.length===0&&applications.get(d.deferredApplicationId)?.data.receipt.deferredProposalId===r.id);}
  else check(creatingAudits.length===1);
  if(r.state==='superseded')check([...proposals.values()].filter(p=>p.data.supersedesProposalId===r.id).length===1);
  if(r.state==='rejected')check([...audits.values()].filter(a=>a.data.action==='reject'&&a.data.proposalId===r.id).length===1);
 }
 const revisions=new Map();
 for(const r of t.classification_revisions){const d=parsed(r.data);entry(r.record_id);head(d,r.record_id);check(integer(r.revision)&&r.revision>0&&r.revision===d.revision);const h=by('classification_heads',r.record_id);check(h&&r.revision<=h.revision);if(!revisions.has(r.record_id))revisions.set(r.record_id,new Map());revisions.get(r.record_id).set(r.revision,d);const matching=[...applications.values()].filter(a=>a.row.record_id===r.record_id&&a.data.changes.length&&a.data.after.revision===r.revision);check(matching.length===1&&same(matching[0].data.after,d));}
 for(const r of t.classification_heads){
  const d=parsed(r.data);entry(r.record_id);head(d,r.record_id);check(r.revision===d.revision&&r.lock_revision===d.lockRevision);const history=revisions.get(r.record_id)||new Map();check(history.size===r.revision);
  for(let n=1;n<=r.revision;n++){check(history.has(n));const a=[...applications.values()].find(a=>a.row.record_id===r.record_id&&a.data.changes.length&&a.data.after.revision===n);const prior=n===1?{values:defaults,writers:{}}:history.get(n-1);check(same(a.data.before.values,prior.values)&&same(a.data.before.writers,prior.writers));}
  if(r.revision){const latest=history.get(r.revision);check(same(latest.values,d.values)&&same(latest.writers,d.writers)&&latest.lockRevision<=d.lockRevision);}
  const lockAudits=[...audits.values()].filter(a=>a.row.record_id===r.record_id&&['lock','unlock'].includes(a.data.action));check(lockAudits.length===d.lockRevision);const byRevision=new Map();
  for(const a of lockAudits){const {field,after}=a.data;check(FIELDS.includes(field)&&after&&integer(after.lockRevision)&&!byRevision.has(after.lockRevision));byRevision.set(after.lockRevision,{field,after});}
  const expectedLocks={};for(let n=1;n<=d.lockRevision;n++){
   const a=byRevision.get(n);check(a);const audit=lockAudits.find(x=>x.data.after.lockRevision===n).data;
   check(same(audit.before,expectedLocks[a.field]||null)&&same(audit.actor,a.after.actor)&&a.after.locked===(audit.action==='lock'));
   shape(a.after,['locked','lockRevision','valueHash','actor','reason','at','sourcePin'],['locked','lockRevision','valueHash','actor','reason','at']);
   check(digest(a.after.valueHash)&&string(a.after.reason,2000)&&iso(a.after.at));actor(a.after.actor);
   if(a.after.sourcePin!==undefined){historicalReference(a.after.sourcePin,r.record_id);if(audit.sourcePin!==undefined)check(same(a.after.sourcePin,audit.sourcePin));}
   expectedLocks[a.field]=a.after;
  }check(same(expectedLocks,d.locks));
 }
 // Cross-link immutable history and operation receipts. Request hashes are opaque: full requests are not persisted.
 for(const {row:r,data:d} of audits.values()){
  if(['apply','revert'].includes(d.action))check(applications.get(d.applicationId)?.data.receipt.auditId===r.id);
  if(d.action==='propose'){const p=proposals.get(d.proposalId);check(p&&p.row.record_id===r.record_id&&same(d.context,p.data.context)&&same(d.actor,p.data.createdBy)&&d.origin===p.data.origin&&d.proposalRevision===1&&d.state==='pending');}
  if(d.action==='reject'){const p=proposals.get(d.proposalId);check(p?.row.state==='rejected'&&p.row.record_id===r.record_id&&same(d.actor,parsed(by('classification_decisions',d.proposalId).data).actor));}
  if(d.action==='correct'){const p=proposals.get(d.toProposalId);check(proposals.get(d.fromProposalId)?.row.state==='superseded'&&p?.data.supersedesProposalId===d.fromProposalId&&p.row.record_id===r.record_id&&same(d.actor,p.data.createdBy)&&d.reason===p.data.correctionReason);}
  if(['lock','unlock'].includes(d.action))check(by('classification_heads',r.record_id));
 }
 const response=(text,workspace,generation,recordId,principal=null)=>{
  const data=parsed(text);check(string(data.auditId));const audit=audits.get(data.auditId);check(audit&&audit.data.workspaceId===workspace&&audit.data.restoreGeneration===generation&&audit.row.record_id===recordId&&(!principal||audit.data.actor.principalId===principal));
  if(data.applicationId){const a=applications.get(data.applicationId);check(a&&a.row.record_id===recordId&&same(data,a.data.receipt));}
  else if(data.proposalId){const p=proposals.get(data.proposalId);check(p&&p.row.record_id===recordId);if(audit.data.action==='reject')check(data.state==='rejected'&&data.proposalId===audit.data.proposalId);else check(['propose','correct'].includes(audit.data.action)&&data.proposalId===(audit.data.proposalId||audit.data.toProposalId)&&data.proposalRevision===1&&data.state==='pending'&&data.origin===p.data.origin);}
  else if(data.taxonomy){taxPointer(data.taxonomy);check(audit.data.action==='configure'&&recordId===null&&same(configurations.get(data.taxonomyRevision),data.taxonomy)&&same(audit.data.taxonomy,data.taxonomy)&&audit.data.taxonomyRevision===data.taxonomyRevision);}
  else check(data.field&&FIELDS.includes(data.field)&&recordId!==null&&by('classification_heads',recordId)&&['lock','unlock'].includes(audit.data.action)&&data.recordId===recordId&&data.field===audit.data.field&&data.lockRevision===audit.data.after.lockRevision&&data.locked===audit.data.after.locked&&integer(data.classificationRevision)&&data.classificationRevision<=by('classification_heads',recordId).revision);
  return data;
 };
 const operationAudits=new Set();
 for(const r of t.classification_operations){check(string(r.workspace_id)&&string(r.generation)&&string(r.principal)&&/^[a-zA-Z0-9._:-]{8,180}$/.test(r.key)&&digest(r.request_hash));if(r.record_id!==null)entry(r.record_id);operationAudits.add(response(r.response,r.workspace_id,r.generation,r.record_id,r.principal).auditId);}
 for(const [id,a] of audits)if(a.data.action!=='classification_restore')check(operationAudits.has(id));
 for(const r of t.classification_submissions){check(string(r.workspace_id)&&string(r.generation)&&string(r.job_id)&&string(r.attempt_id)&&integer(r.lease_epoch)&&digest(r.result_hash));const result=parsed(r.response),p=proposals.get(result.proposalId);check(p&&p.data.origin==='model'&&p.data.context.workspaceId===r.workspace_id&&p.data.context.restoreGeneration===r.generation&&p.data.submission?.jobId===r.job_id&&p.data.submission?.attemptId===r.attempt_id&&p.data.submission?.leaseEpoch===r.lease_epoch);const expected=hash({context:p.data.context,suggestions:p.data.suggestions,modelOutput:p.data.modelOutput,submission:p.data.submission});check(r.result_hash===expected);response(r.response,r.workspace_id,r.generation,p.row.record_id);}
 const current=identity(db);let pendingProposals=0,staleWriters=0;
 for(const p of proposals.values())if(p.row.state==='pending'&&(p.data.context.workspaceId!==current.workspaceId||p.data.context.restoreGeneration!==current.recoveryGeneration))pendingProposals++;
 for(const r of t.classification_heads)for(const w of Object.values(parsed(r.data).writers))if(w.confirmed&&(w.workspaceId!==current.workspaceId||w.restoreGeneration!==current.recoveryGeneration))staleWriters++;
 return {pendingProposals,staleWriters};
}

function capture(db){
 try{
  const tables=read(db),ids=identity(db);
  if(!tables)return {...ids,legacyAbsent:true,schemaVersion:null,tableCounts:{},tables:{},pendingNeedsReconciliation:{pendingProposals:0,staleWriters:0}};
  const pendingNeedsReconciliation=validate(db,tables);
  return {...ids,legacyAbsent:false,schemaVersion:1,tableCounts:Object.fromEntries(Object.entries(tables).map(([n,rows])=>[n,rows.length])),tables,pendingNeedsReconciliation};
 }catch(e){if(['CLASSIFICATION_STORAGE_CORRUPT','UNSUPPORTED_CLASSIFICATION_SCHEMA','INCOMPLETE_CLASSIFICATION_SCHEMA'].includes(e.code))throw e;fail();}
}
function readConsistently(db,fn){
 if(db.isTransaction)return fn();
 // A read transaction prevents mixing logical rows across another connection's commits.
 db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}
}
export function inspectClassification(db){return readConsistently(db,()=>{const {tables,...result}=capture(db);return result;});}
export function exportClassificationSnapshot(db){return readConsistently(db,()=>{const {pendingNeedsReconciliation,...data}=capture(db);const snapshot={format:'WOULDBAG_CLASSIFICATION_SNAPSHOT_V1',...data};return {...snapshot,sha256:hash(snapshot)};});}
export function verifyClassificationSnapshot(db,snapshot){
 try{return readConsistently(db,()=>{shape(snapshot,['format','workspaceId','recoveryGeneration','legacyAbsent','schemaVersion','tableCounts','tables','sha256']);const {sha256,...body}=snapshot;check(digest(sha256)&&hash(body)===sha256);check(same(exportClassificationSnapshot(db),snapshot));return inspectClassification(db);});}
 catch(e){if(e.code==='CLASSIFICATION_SNAPSHOT_MISMATCH')throw e;throw new ClassificationFault('CLASSIFICATION_SNAPSHOT_MISMATCH',422);}
}
export function recordClassificationRestore(db,transition){
 shape(transition,['previousWorkspaceId','previousGeneration','workspaceId','recoveryGeneration']);for(const v of Object.values(transition))check(string(v));
 const perform=()=>{
  const before=exportClassificationSnapshot(db),info=inspectClassification(db);check(info.workspaceId===transition.workspaceId&&info.recoveryGeneration===transition.recoveryGeneration);
  check(transition.recoveryGeneration!==transition.previousGeneration);
  if(info.legacyAbsent)return {...info.pendingNeedsReconciliation,legacyAbsent:true,auditId:null};
  const {sha256,...priorSnapshot}=before;priorSnapshot.workspaceId=transition.previousWorkspaceId;priorSnapshot.recoveryGeneration=transition.previousGeneration;
  const id=randomUUID(),at=new Date().toISOString(),data={id,at,action:'classification_restore',workspaceId:transition.workspaceId,restoreGeneration:transition.recoveryGeneration,actor:{principalId:'system:backup-restore',sessionId:'system:backup-restore',role:'system'},transition:clone(transition),snapshotSha256:hash(priorSnapshot),pendingNeedsReconciliation:info.pendingNeedsReconciliation};
  db.prepare('INSERT INTO classification_audit VALUES(?,?,?,?)').run(id,null,at,canonical(data));
  inspectClassification(db);return {...info.pendingNeedsReconciliation,legacyAbsent:false,auditId:id};
 };
 if(db.isTransaction)return perform();
 db.exec('BEGIN IMMEDIATE');try{const result=perform();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}
}
