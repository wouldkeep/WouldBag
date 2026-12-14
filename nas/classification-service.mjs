import {randomUUID} from 'node:crypto';
import {inspectClassification} from './classification-storage.mjs';
import {FIELDS, LIMITS, ClassificationFault, need, strict, string, integer, digest, canonical, hash, clone, bounded, context, pin, suggestions, decisions, taxonomy, validateTerm,fieldValue} from './classification-contract.mjs';

const timestamp = () => new Date().toISOString();
const emptyHead = () => ({revision: 0, lockRevision: 0, values: {documentRole: null, topicIds: [], tagIds: []}, writers: {}, locks: {}});
const decode = row => row ? JSON.parse(row.data) : null;
const same = (a, b) => canonical(a) === canonical(b);
const ownerActions = new Set(['configure', 'preview', 'apply', 'reject', 'correct', 'lock', 'previewRevert', 'revert']);

export class ClassificationService {
  constructor({db, adapter, fault = () => {}}) {
    need(db && typeof db.prepare === 'function' && adapter && typeof adapter.resolve === 'function' && typeof adapter.verifySource === 'function', 'TRUSTED_ADAPTER_REQUIRED', 500);
    this.db = db; this.adapter = adapter; this.fault = fault;
    need(!db.isTransaction, 'EXTERNAL_TRANSACTION_FORBIDDEN', 500);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='classification_schema'").get()) {
      const versions = db.prepare('SELECT version FROM classification_schema').all();
      need(versions.length === 1 && versions[0].version === 1, 'UNSUPPORTED_CLASSIFICATION_SCHEMA', 500);
    }
    db.exec('BEGIN IMMEDIATE');
    try { inspectClassification(db); db.exec(`
      CREATE TABLE IF NOT EXISTS classification_schema(version INTEGER PRIMARY KEY CHECK(version=1));
      INSERT OR IGNORE INTO classification_schema VALUES(1);
      CREATE TABLE IF NOT EXISTS classification_taxonomies(id TEXT NOT NULL,version INTEGER NOT NULL,hash TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS classification_config(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS classification_heads(record_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,lock_revision INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS classification_revisions(record_id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(record_id,revision));
      CREATE TABLE IF NOT EXISTS classification_proposals(id TEXT PRIMARY KEY,record_id TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS classification_decisions(proposal_id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS classification_applications(id TEXT PRIMARY KEY,record_id TEXT NOT NULL,proposal_id TEXT UNIQUE,reverts_id TEXT,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS classification_audit(id TEXT PRIMARY KEY,record_id TEXT,at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS classification_operations(workspace_id TEXT NOT NULL,generation TEXT NOT NULL,principal TEXT NOT NULL,key TEXT NOT NULL,request_hash TEXT NOT NULL,record_id TEXT,response TEXT NOT NULL,PRIMARY KEY(workspace_id,generation,principal,key));
      CREATE TABLE IF NOT EXISTS classification_reversal_fields(original_id TEXT NOT NULL,field TEXT NOT NULL,reversal_id TEXT NOT NULL,PRIMARY KEY(original_id,field));
      CREATE TABLE IF NOT EXISTS classification_submissions(workspace_id TEXT NOT NULL,generation TEXT NOT NULL,job_id TEXT NOT NULL,attempt_id TEXT NOT NULL,lease_epoch INTEGER NOT NULL,result_hash TEXT NOT NULL,response TEXT NOT NULL,PRIMARY KEY(workspace_id,generation,job_id,attempt_id,lease_epoch));
      `); db.exec('COMMIT'); }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  atomic(fn) {
    need(!this.db.isTransaction, 'EXTERNAL_TRANSACTION_FORBIDDEN', 500);
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  read(fn) {
    if(this.readDepth)return fn();
    return this.atomic(()=>{this.readDepth=1;try{return fn();}finally{this.readDepth=0;}});
  }
  trusted(credential, action, recordId, expected = null, write = false) {
    const c = this.adapter.resolve({credential, action, recordId});
    need(c && !c.then, 'TRUSTED_CONTEXT_MISSING', 500);
    need(c.actor && string(c.actor.principalId) && string(c.actor.sessionId) && ['owner', 'agent', 'worker'].includes(c.actor.role) && string(c.workspaceId) && string(c.restoreGeneration), 'TRUSTED_CONTEXT_MISSING', 500);
    if (ownerActions.has(action)) need(c.actor.role === 'owner', 'FORBIDDEN', 403);
    if (recordId !== null) {
      const s = c.source;
      need(s && s.recordId === recordId && integer(s.revision) && s.revision > 0 && digest(s.recordHash) && digest(s.bodySha256) && Array.isArray(s.assetHashes) && s.assetHashes.every(digest) && integer(s.bodyBytes) && typeof s.body === 'string' && string(s.extractionVersion) && typeof s.visible === 'boolean' && typeof s.withdrawn === 'boolean', 'TRUSTED_SOURCE_CONTEXT_MISSING', 500);
      need(s.visible, 'SOURCE_FORBIDDEN', 403);
      need(hash(s.body) === s.bodySha256 && Buffer.byteLength(s.body) === s.bodyBytes, 'TRUSTED_SOURCE_CONTEXT_INVALID', 500);
      if (write) need(!s.withdrawn, 'SOURCE_WITHDRAWN');
      if ((action === 'read' || write) && !s.withdrawn) need(this.adapter.verifySource({credential, recordId, source: s}) === true, 'SOURCE_VERIFICATION_REQUIRED', 500);
    }
    if (expected) {
      need(c.workspaceId === expected.workspaceId, 'WORKSPACE_MISMATCH');
      need(c.restoreGeneration === expected.restoreGeneration, 'RECOVERY_CHANGED');
    }
    return c;
  }
  once(credential, key, request, action, fn, recordId = request.recordId ?? null) {
    need(typeof key === 'string' && /^[a-zA-Z0-9._:-]{8,180}$/.test(key), 'IDEMPOTENCY_REQUIRED', 400);
    return this.atomic(() => {
      // Identity, current authorization, visibility and withdrawal precede every replay.
      const c = this.trusted(credential, action, recordId, request, true);
      const requestHash = hash({action, request});
      const old = this.db.prepare('SELECT request_hash,response FROM classification_operations WHERE workspace_id=? AND generation=? AND principal=? AND key=?').get(c.workspaceId, c.restoreGeneration, c.actor.principalId, key);
      if (old) { need(old.request_hash === requestHash, 'IDEMPOTENCY_MISMATCH');if(recordId)this.authorizeHistorical(credential,request);return JSON.parse(old.response); }
      const response = fn(c);
      this.fault('before_operation', {action});
      this.db.prepare('INSERT INTO classification_operations VALUES(?,?,?,?,?,?,?)').run(c.workspaceId, c.restoreGeneration, c.actor.principalId, key, requestHash, recordId, canonical(response));
      return response;
    });
  }
  audit(c, action, recordId, details) {
    const id = randomUUID(), at = timestamp();
    const sourcePin=c.source?{recordId:c.source.recordId,baseRevision:c.source.revision,recordHash:c.source.recordHash}:null;
    this.db.prepare('INSERT INTO classification_audit VALUES(?,?,?,?)').run(id, recordId, at, canonical({id, at, action, workspaceId: c.workspaceId, restoreGeneration: c.restoreGeneration, actor: c.actor, ...(sourcePin?{sourcePin}:{}), ...details}));
    return id;
  }
  activeTaxonomy() {
    const row = this.db.prepare('SELECT revision,data FROM classification_config WHERE singleton=1').get();
    if (!row) return {revision: 0, taxonomy: null};
    const pointer = JSON.parse(row.data);
    strict(pointer, ['id', 'version', 'sha256']);
    const stored = decode(this.db.prepare('SELECT data FROM classification_taxonomies WHERE id=? AND version=? AND hash=?').get(pointer.id, pointer.version, pointer.sha256));
    need(stored, 'TAXONOMY_CORRUPT', 500);
    const {sha256, ...definition} = stored;
    let checked; try { checked = taxonomy(definition); } catch { need(false, 'TAXONOMY_CORRUPT', 500); }
    need(checked.id === pointer.id && checked.version === pointer.version && checked.sha256 === pointer.sha256 && sha256 === pointer.sha256, 'TAXONOMY_CORRUPT', 500);
    return {revision: row.revision, taxonomy: pointer};
  }
  configureTaxonomy({credential, key, request}) {
    bounded(request); strict(request, ['workspaceId', 'restoreGeneration', 'expectedTaxonomyRevision', 'definition']);
    need(string(request.workspaceId) && string(request.restoreGeneration) && integer(request.expectedTaxonomyRevision), 'INVALID_PRECONDITION', 400);
    const definition = taxonomy(request.definition);
    return this.once(credential, key, request, 'configure', c => {
      const current = this.activeTaxonomy(); need(current.revision === request.expectedTaxonomyRevision, 'TAXONOMY_CONFLICT');
      const old = this.db.prepare('SELECT hash FROM classification_taxonomies WHERE id=? AND version=?').get(definition.id, definition.version);
      need(!old || old.hash === definition.sha256, 'IMMUTABLE_TAXONOMY');
      if (!old) this.db.prepare('INSERT INTO classification_taxonomies VALUES(?,?,?,?)').run(definition.id, definition.version, definition.sha256, canonical(definition));
      const t = {id: definition.id, version: definition.version, sha256: definition.sha256};
      this.db.prepare('INSERT INTO classification_config VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,data=excluded.data').run(current.revision + 1, canonical(t));
      const auditId = this.audit(c, 'configure', null, {taxonomy: t, taxonomyRevision: current.revision + 1});
      return {taxonomy: t, taxonomyRevision: current.revision + 1, auditId};
    }, null);
  }
  head(recordId) {
    const row=this.db.prepare('SELECT * FROM classification_heads WHERE record_id=?').get(recordId);if(!row)return emptyHead();
    try{
      const h=JSON.parse(row.data);strict(h,['revision','lockRevision','values','writers','locks']);strict(h.values,FIELDS);
      need(integer(h.revision)&&integer(h.lockRevision)&&h.revision===row.revision&&h.lockRevision===row.lock_revision,'CLASSIFICATION_HEAD_CORRUPT',500);
      need(Object.keys(h.writers).every(f=>FIELDS.includes(f))&&Object.keys(h.locks).every(f=>FIELDS.includes(f)),'CLASSIFICATION_HEAD_CORRUPT',500);
      for(const f of FIELDS){fieldValue(f,h.values[f]);const w=h.writers[f];if(w){const a=this.storedApplication(w.applicationId,recordId).data;need(same(a.after.writers[f],w)&&same(a.after.values[f],h.values[f]),'CLASSIFICATION_HEAD_CORRUPT',500);}else need(same(h.values[f],emptyHead().values[f]),'CLASSIFICATION_HEAD_CORRUPT',500);const l=h.locks[f];if(l?.locked)need(l.valueHash===hash(h.values[f]),'CLASSIFICATION_HEAD_CORRUPT',500);}
      return h;
    }catch(e){if(['APPLICATION_CORRUPT','CLASSIFICATION_HEAD_CORRUPT'].includes(e.code))throw e;need(false,'CLASSIFICATION_HEAD_CORRUPT',500);}
  }
  checkPins(credential, c, request, {checkHead = true, requireTaxonomy = true} = {}) {
    const s = c.source;
    need(s.revision === request.baseRevision, 'SOURCE_REVISION_CONFLICT');
    need(s.recordHash === request.recordHash && s.bodySha256 === request.content.bodySha256 && same(s.assetHashes, request.content.assetHashes) && s.extractionVersion === request.content.extractionVersion, 'SOURCE_HASH_CONFLICT');
    const verified = this.adapter.verifySource({credential, recordId: request.recordId, source: s});
    need(verified === true, 'SOURCE_VERIFICATION_REQUIRED', 500);
    const h = this.head(request.recordId);
    if (checkHead) {
      need(h.revision === request.baseClassificationRevision, 'CLASSIFICATION_REVISION_CONFLICT');
      need(h.lockRevision === request.expectedLockRevision, 'LOCK_REVISION_CONFLICT');
    }
    const active = this.activeTaxonomy();
    need(active.revision === request.taxonomyRevision && same(active.taxonomy, request.taxonomy), 'TAXONOMY_CONFLICT');
    if (requireTaxonomy) need(active.taxonomy !== null, 'TAXONOMY_UNCONFIGURED', 422);
    const definition = active.taxonomy ? decode(this.db.prepare('SELECT data FROM classification_taxonomies WHERE id=? AND version=? AND hash=?').get(active.taxonomy.id, active.taxonomy.version, active.taxonomy.sha256)) : null;
    need(!active.taxonomy || definition, 'TAXONOMY_CORRUPT', 500);
    return {head: h, definition};
  }
  eligibility(source) { return source.body.trim() === '' ? 'BODY_MISSING' : source.bodyBytes > LIMITS.bodyBytes ? 'BODY_TOO_LARGE' : null; }
  validateSuggestions(c, list, definition) {
    const blocked = this.eligibility(c.source);
    for (const s of list) {
      if (s.status === 'suggested') {
        need(!blocked, blocked, 422); need(definition, 'TAXONOMY_UNCONFIGURED', 422); validateTerm(definition, s.field, s.value);
      }
      if (s.evidence) need(s.evidence.bodySha256 === c.source.bodySha256 && c.source.body.includes(s.evidence.quote), 'INVALID_EVIDENCE', 422);
    }
  }
  insertProposal(c, request, origin, details = {}) {
    const id = randomUUID(), data = {id, context: pin(request), suggestions: clone(request.suggestions), origin, createdAt: timestamp(), createdBy: c.actor, ...details};
    this.db.prepare('INSERT INTO classification_proposals VALUES(?,?,?,?,?)').run(id, request.recordId, 'pending', 1, canonical(data));
    return {proposalId: id, proposalRevision: 1, state: 'pending', origin};
  }
  propose({credential, key, request}) {
    context(request, ['suggestions', 'submission', 'modelOutput'], ['suggestions']); suggestions(request.suggestions);
    return this.once(credential, key, request, 'propose', c => {
      const {definition} = this.checkPins(credential, c, request, {requireTaxonomy: false});
      this.validateSuggestions(c, request.suggestions, definition);
      let details = {}, submissionHash = null, origin = c.actor.role === 'owner' ? 'human' : 'agent';
      if (c.actor.role === 'worker') {
        strict(request.submission, ['jobId', 'attemptId', 'lease', 'leaseEpoch']);
        need(string(request.submission.jobId) && string(request.submission.attemptId) && string(request.submission.lease, 500) && integer(request.submission.leaseEpoch), 'INVALID_SUBMISSION', 400);
        need(typeof this.adapter.verifySubmission === 'function', 'SUBMISSION_ADAPTER_REQUIRED', 403);
        need(this.adapter.verifySubmission({credential, context: c, request: clone(request)}) === true, 'INVALID_LEASE');
        need(request.modelOutput !== undefined, 'MODEL_OUTPUT_REQUIRED', 400);
        const containsLease=v=>typeof v==='string'?v.includes(request.submission.lease):Array.isArray(v)?v.some(containsLease):v&&typeof v==='object'?Object.entries(v).some(([k,x])=>containsLease(k)||containsLease(x)):false;
        need(!containsLease({modelOutput:request.modelOutput,suggestions:request.suggestions}), 'SECRET_IN_MODEL_OUTPUT',400);
        bounded(request.modelOutput); origin = 'model';
        const {lease, ...submission} = request.submission; details = {submission, modelOutput: clone(request.modelOutput)};
        submissionHash = hash({context: pin(request), suggestions: request.suggestions, modelOutput: request.modelOutput, submission});
        const old = this.db.prepare('SELECT result_hash,response FROM classification_submissions WHERE workspace_id=? AND generation=? AND job_id=? AND attempt_id=? AND lease_epoch=?').get(c.workspaceId, c.restoreGeneration, submission.jobId, submission.attemptId, submission.leaseEpoch);
        if (old) { need(old.result_hash === submissionHash, 'SUBMISSION_RESULT_CONFLICT');const result=JSON.parse(old.response),existing=this.proposal(result.proposalId,request.recordId);need(existing.data.createdBy.principalId===c.actor.principalId,'SUBMISSION_PRINCIPAL_MISMATCH',403);return result; }
      } else {
        need(request.submission === undefined && request.modelOutput === undefined, 'MODEL_SUBMISSION_FORBIDDEN', 403);
        need(request.content.modelInputSha256 === c.source.bodySha256, 'INPUT_HASH_CONFLICT');
      }
      const result = this.insertProposal(c, request, origin, details);
      result.auditId = this.audit(c, 'propose', request.recordId, {...result, context: pin(request)});
      if (submissionHash) this.db.prepare('INSERT INTO classification_submissions VALUES(?,?,?,?,?,?,?)').run(c.workspaceId, c.restoreGeneration, request.submission.jobId, request.submission.attemptId, request.submission.leaseEpoch, submissionHash, canonical(result));
      return result;
    });
  }
  proposal(id, recordId) {
    need(string(id), 'INVALID_ID', 400);
    const row = this.db.prepare('SELECT * FROM classification_proposals WHERE id=?').get(id);
    need(row && row.record_id === recordId, 'NOT_FOUND', 404); return {...row, data: JSON.parse(row.data)};
  }
  pending(p, request, exactContext = true) {
    need(p.state === 'pending', 'PROPOSAL_CLOSED');
    need(integer(request.expectedProposalRevision) && p.revision === request.expectedProposalRevision, 'PROPOSAL_REVISION_CONFLICT');
    if (exactContext) need(same(p.data.context, pin(request)), 'PROPOSAL_CONTEXT_CONFLICT');
  }
  plan(credential, c, request) {
    const {head, definition} = this.checkPins(credential, c, request);
    this.authorizeHead(credential,request.recordId,head);
    const p = this.proposal(request.proposalId, request.recordId); this.pending(p, request);
    decisions(request.decisions, p.data.suggestions);
    const changes = [], blocked = [], after = clone(head.values);
    for (const d of request.decisions) {
      if (!['accept', 'correct'].includes(d.decision)) continue;
      const s = p.data.suggestions.find(s => s.field === d.field);
      const value = d.decision === 'correct' ? d.value : s.value;
      if (d.decision === 'accept' && s.status === 'deferred') { blocked.push({field: d.field, code: 'FIELD_DEFERRED'}); continue; }
      const eligibility = this.eligibility(c.source);
      if (eligibility) { blocked.push({field: d.field, code: eligibility}); continue; }
      validateTerm(definition, d.field, value);
      if (head.locks[d.field]?.locked) { blocked.push({field: d.field, code: 'FIELD_LOCKED'}); continue; }
      const writer = head.writers[d.field], active = this.activeTaxonomy();
      const confirmationOnly = same(head.values[d.field], value) && writer && !this.currentWriter(c, writer, active);
      if (!same(head.values[d.field], value) || confirmationOnly) { changes.push({field: d.field, before: head.values[d.field], after: clone(value), confirmationOnly: !!confirmationOnly}); after[d.field] = clone(value); }
    }
    const plan = {kind: 'apply', proposalId: p.id, proposalRevision: p.revision, context: pin(request), decisions: clone(request.decisions), before: head.values, after, writers: head.writers, locks: head.locks, changes, blocked, researchImpact: 'none'};
    return {...plan, previewHash: hash(plan)};
  }
  preview({credential, request}) {
    context(request, ['proposalId', 'expectedProposalRevision', 'decisions']);
    return this.atomic(() => { const c = this.trusted(credential, 'preview', request.recordId, request, true); return this.plan(credential, c, request); });
  }
  saveHead(recordId, before, after, revisionChanged) {
    if (before.revision === 0 && before.lockRevision === 0 && !this.db.prepare('SELECT 1 FROM classification_heads WHERE record_id=?').get(recordId)) {
      this.db.prepare('INSERT INTO classification_heads VALUES(?,?,?,?)').run(recordId, after.revision, after.lockRevision, canonical(after));
    } else {
      const result = this.db.prepare('UPDATE classification_heads SET revision=?,lock_revision=?,data=? WHERE record_id=? AND revision=? AND lock_revision=?').run(after.revision, after.lockRevision, canonical(after), recordId, before.revision, before.lockRevision);
      need(result.changes === 1, 'CLASSIFICATION_REVISION_CONFLICT');
    }
    if (revisionChanged) this.db.prepare('INSERT INTO classification_revisions VALUES(?,?,?)').run(recordId, after.revision, canonical(after));
    this.fault('after_head', {recordId});
  }
  closeProposal(p, state) {
    const result = this.db.prepare('UPDATE classification_proposals SET state=?,revision=revision+1 WHERE id=? AND state=? AND revision=?').run(state, p.id, 'pending', p.revision);
    need(result.changes === 1, 'PROPOSAL_REVISION_CONFLICT');
  }
  apply({credential, key, request}) {
    context(request, ['proposalId', 'expectedProposalRevision', 'decisions', 'previewHash', 'reason']);
    need(digest(request.previewHash) && string(request.reason, 2000), 'INVALID_APPLICATION', 400);
    return this.once(credential, key, request, 'apply', c => {
      const plan = this.plan(credential, c, request); need(plan.previewHash === request.previewHash, 'PREVIEW_CONFLICT'); need(plan.blocked.length === 0, plan.blocked[0]?.code || 'FIELDS_BLOCKED');
      const before = this.head(request.recordId), after = clone(before), id = randomUUID();
      if (plan.changes.length) {
        after.revision++;
        for (const change of plan.changes) { after.values[change.field] = change.after; after.writers[change.field] = this.writer(id, after.revision, request); }
        this.saveHead(request.recordId, before, after, true);
      }
      const p = this.proposal(request.proposalId, request.recordId); this.closeProposal(p, 'applied');
      this.db.prepare('INSERT INTO classification_decisions VALUES(?,?)').run(p.id, canonical({decisions: request.decisions, reason: request.reason, actor: c.actor, at: timestamp()}));
      const deferred = request.decisions.filter(d => d.decision === 'defer').map(d => p.data.suggestions.find(s => s.field === d.field));
      let deferredProposalId = null;
      if (deferred.length) {
        const successorRequest = {...pin(request), baseClassificationRevision: after.revision, suggestions: deferred};
        const details = {deferredFromProposalId: p.id, deferredApplicationId: id};
        if (p.data.modelOutput !== undefined) details.modelOutput = p.data.modelOutput;
        if (p.data.submission !== undefined) details.submission = p.data.submission;
        deferredProposalId = this.insertProposal(c, successorRequest, p.data.origin, details).proposalId;
      }
      const receipt = this.application(c, id, request, before, after, plan.changes, {proposalId: p.id, decisions: request.decisions, reason: request.reason, deferredProposalId});
      return receipt;
    });
  }
  application(c, id, request, before, after, changes, details) {
    const auditId = this.audit(c, details.revertsId ? 'revert' : 'apply', request.recordId, {applicationId: id, context: pin(request), before, after, changes, ...details});
    const receipt = {applicationId: id, state: details.revertsId ? 'reverted' : 'applied', workspaceId: c.workspaceId, restoreGeneration: c.restoreGeneration, recordId: request.recordId, sourceRevision: request.baseRevision, beforeClassificationRevision: before.revision, classificationRevision: after.revision, changedFields: changes.map(x => x.field), entryRevisionUnchanged: true, researchManifestUnchanged: true, auditId, committedAt: timestamp(), ...details};
    receipt.snapshotSha256 = hash({context:pin(request),before,after,changes});
    receipt.receiptSha256 = hash(receipt);
    this.db.prepare('INSERT INTO classification_applications VALUES(?,?,?,?,?)').run(id, request.recordId, details.proposalId || null, details.revertsId || null, canonical({receipt, context: pin(request), before, after, changes}));
    if (details.revertsId) for (const change of changes) this.db.prepare('INSERT INTO classification_reversal_fields VALUES(?,?,?)').run(details.revertsId, change.field, id);
    this.fault('after_application', {applicationId: id}); return receipt;
  }
  writer(applicationId, revision, request) {
    return {revision, applicationId, confirmed: true, sourceRevision: request.baseRevision, recordHash: request.recordHash, workspaceId: request.workspaceId, restoreGeneration: request.restoreGeneration, taxonomy: request.taxonomy, taxonomyRevision: request.taxonomyRevision, extractionVersion: request.content.extractionVersion};
  }
  currentWriter(c, w, active) {
    return w.confirmed === true && !c.source.withdrawn && w.workspaceId === c.workspaceId && w.restoreGeneration === c.restoreGeneration && w.sourceRevision === c.source.revision && w.recordHash === c.source.recordHash && w.extractionVersion === c.source.extractionVersion && w.taxonomyRevision === active.revision && same(w.taxonomy, active.taxonomy);
  }
  reject({credential, key, request}) {
    context(request, ['proposalId', 'expectedProposalRevision', 'reason']); need(string(request.reason, 2000), 'REASON_REQUIRED', 400);
    return this.once(credential, key, request, 'reject', c => {
      this.checkPins(credential, c, request, {requireTaxonomy: false});
      const p = this.proposal(request.proposalId, request.recordId); this.pending(p, request, false); this.closeProposal(p, 'rejected');
      const decisions = p.data.suggestions.map(s => ({field: s.field, decision: 'reject', reason: request.reason}));
      this.db.prepare('INSERT INTO classification_decisions VALUES(?,?)').run(p.id, canonical({decisions, actor: c.actor, at: timestamp()}));
      return {proposalId: p.id, state: 'rejected', auditId: this.audit(c, 'reject', request.recordId, {proposalId: p.id, reason: request.reason})};
    });
  }
  correct({credential, key, request}) {
    context(request, ['proposalId', 'expectedProposalRevision', 'suggestions', 'reason']); suggestions(request.suggestions); need(string(request.reason, 2000), 'REASON_REQUIRED', 400);
    return this.once(credential, key, request, 'correct', c => {
      const {definition} = this.checkPins(credential, c, request, {requireTaxonomy: false}); this.validateSuggestions(c, request.suggestions, definition);
      const p = this.proposal(request.proposalId, request.recordId); this.pending(p, request, false);
      need(request.content.modelInputSha256 === c.source.bodySha256, 'INPUT_HASH_CONFLICT');
      const result = this.insertProposal(c, request, 'human', {supersedesProposalId: p.id, correctionReason: request.reason}); this.closeProposal(p, 'superseded');
      result.auditId = this.audit(c, 'correct', request.recordId, {fromProposalId: p.id, toProposalId: result.proposalId, reason: request.reason}); return result;
    });
  }
  setLock({credential, key, request}) {
    context(request, ['field', 'locked', 'reason']); need(FIELDS.includes(request.field) && typeof request.locked === 'boolean' && string(request.reason, 2000), 'INVALID_LOCK', 400);
    return this.once(credential, key, request, 'lock', c => {
      const {head} = this.checkPins(credential, c, request, {requireTaxonomy: false}); const after = clone(head); after.lockRevision++;
      after.locks[request.field] = {locked: request.locked, lockRevision: after.lockRevision, valueHash: hash(head.values[request.field]), actor: c.actor, reason: request.reason, at: timestamp(),sourcePin:{recordId:request.recordId,baseRevision:request.baseRevision,recordHash:request.recordHash}};
      this.saveHead(request.recordId, head, after, false);
      return {recordId: request.recordId, field: request.field, locked: request.locked, classificationRevision: after.revision, lockRevision: after.lockRevision, auditId: this.audit(c, request.locked ? 'lock' : 'unlock', request.recordId, {field: request.field, before: head.locks[request.field] || null, after: after.locks[request.field]})};
    });
  }
  storedApplication(id, recordId) {
    const row=this.db.prepare('SELECT * FROM classification_applications WHERE id=?').get(id);
    need(row&&row.record_id===recordId,'NOT_FOUND',404);
    try {
      const data=JSON.parse(row.data),{receiptSha256,...receipt}=data.receipt;
      need(digest(receiptSha256)&&hash(receipt)===receiptSha256&&digest(receipt.snapshotSha256)&&receipt.snapshotSha256===hash({context:data.context,before:data.before,after:data.after,changes:data.changes}),'APPLICATION_CORRUPT',500);
      need(receipt.applicationId===row.id&&receipt.recordId===row.record_id&&data.context.recordId===row.record_id&&(receipt.proposalId||null)===row.proposal_id&&(receipt.revertsId||null)===row.reverts_id,'APPLICATION_CORRUPT',500);
      return {...row,data};
    } catch(error) { if(error.code==='APPLICATION_CORRUPT')throw error;need(false,'APPLICATION_CORRUPT',500); }
  }
  revertPlan(credential, c, request) {
    const {head, definition} = this.checkPins(credential, c, request), application = this.storedApplication(request.applicationId, request.recordId);
    this.authorizeHead(credential,request.recordId,head);this.authorizeApplication(credential,application.data);
    need(!application.reverts_id, 'REVERSAL_NOT_REVERSIBLE');
    need(application.data.context.restoreGeneration === c.restoreGeneration && application.data.context.workspaceId === c.workspaceId, 'RECOVERY_CHANGED');
    need(Array.isArray(request.fields) && request.fields.length > 0 && new Set(request.fields).size === request.fields.length && request.fields.every(f => FIELDS.includes(f)), 'INVALID_REVERT_FIELDS', 400);
    const changes = [], blocked = [], after = clone(head.values);
    for (const field of request.fields) {
      need(!this.db.prepare('SELECT 1 FROM classification_reversal_fields WHERE original_id=? AND field=?').get(application.id, field), 'ALREADY_REVERTED');
      const original = application.data.changes.find(x => x.field === field); need(original, 'FIELD_NOT_APPLIED', 400);
      if (!same(head.writers[field] || null, application.data.after.writers[field] || null) || !same(head.values[field], original.after)) { blocked.push({field, code: 'REVERT_CONFLICT'}); continue; }
      if (head.locks[field]?.locked) { blocked.push({field, code: 'FIELD_LOCKED'}); continue; }
      validateTerm(definition, field, original.before);
      changes.push({field, before: head.values[field], after: original.before, restoreWriter: application.data.before.writers[field] || null}); after[field] = original.before;
    }
    const comparisonTaxonomies=Object.fromEntries(request.fields.map(field=>{const restore=changes.find(x=>x.field===field)?.restoreWriter;return [field,{before:this.definition(head.writers[field]?.taxonomy||null),after:this.definition(restore?.taxonomy||null)}];}));
    const plan = {kind: 'revert', applicationId: application.id, context: pin(request), fields: request.fields, before: head.values, after, writers: head.writers, locks: head.locks, changes, blocked, comparisonTaxonomies,researchImpact: 'none'};
    return {...plan, previewHash: hash(plan)};
  }
  previewRevert({credential, request}) {
    context(request, ['applicationId', 'fields']);
    return this.atomic(() => { const c = this.trusted(credential, 'previewRevert', request.recordId, request, true); return this.revertPlan(credential, c, request); });
  }
  revert({credential, key, request}) {
    context(request, ['applicationId', 'fields', 'previewHash', 'reason']); need(digest(request.previewHash) && string(request.reason, 2000), 'INVALID_REVERT', 400);
    return this.once(credential, key, request, 'revert', c => {
      const plan = this.revertPlan(credential, c, request); need(plan.previewHash === request.previewHash, 'PREVIEW_CONFLICT'); need(!plan.blocked.length, plan.blocked[0]?.code || 'FIELDS_BLOCKED');
      const before = this.head(request.recordId), after = clone(before), id = randomUUID(); after.revision++;
      for (const change of plan.changes) {
        after.values[change.field] = clone(change.after);
        // A compensation restores the old evidence, never relabels it as confirmed on today's source.
        after.writers[change.field] = {...(change.restoreWriter || {confirmed: false}), revision: after.revision, applicationId: id, restoredFromApplicationId: request.applicationId};
      }
      this.saveHead(request.recordId, before, after, true);
      return this.application(c, id, request, before, after, plan.changes, {revertsId: request.applicationId, reason: request.reason});
    });
  }
  staleReasons(c, ctx) {
    const active = this.activeTaxonomy(), head = this.head(ctx.recordId), reasons = [];
    if (ctx.workspaceId !== c.workspaceId) reasons.push('WORKSPACE_MISMATCH');
    if (ctx.restoreGeneration !== c.restoreGeneration) reasons.push('RECOVERY_CHANGED');
    if (c.source.withdrawn) reasons.push('SOURCE_WITHDRAWN');
    if (ctx.baseRevision !== c.source.revision || ctx.recordHash !== c.source.recordHash || ctx.content.bodySha256 !== c.source.bodySha256 || !same(ctx.content.assetHashes, c.source.assetHashes) || ctx.content.extractionVersion!==c.source.extractionVersion) reasons.push('SOURCE_CHANGED');
    if (head.revision !== ctx.baseClassificationRevision) reasons.push('CLASSIFICATION_CHANGED');
    if (head.lockRevision !== ctx.expectedLockRevision) reasons.push('LOCK_CHANGED');
    if (active.revision !== ctx.taxonomyRevision || !same(active.taxonomy, ctx.taxonomy)) reasons.push('TAXONOMY_CHANGED');
    return reasons;
  }
  getRecord({credential, recordId}) {
    if(!this.readDepth)return this.read(()=>this.getRecord({credential,recordId}));
    const c = this.trusted(credential, 'read', recordId), h = this.head(recordId), active = this.activeTaxonomy(), fields = {}, currentValues = clone(emptyHead().values);
    for (const field of FIELDS) {
      const w = h.writers[field], stale = !!w && !this.currentWriter(c, w, active);
      let hidden=false;try{if(w?.confirmed!==false&&w)this.authorizeHistorical(credential,{recordId,...w});}catch(e){if([403,404].includes(e.status))hidden=true;else throw e;}
      let lock=h.locks[field]||null;if(lock){try{if(lock.sourcePin)this.authorizeHistorical(credential,lock.sourcePin);else need(c.actor.role==='owner','FORBIDDEN',403);}catch(e){if([403,404].includes(e.status))lock={locked:lock.locked,lockRevision:lock.lockRevision};else throw e;}}
      if(hidden){fields[field]={value:clone(emptyHead().values[field]),stale:true,hidden:true,writer:null,lock};continue;}
      fields[field] = {value: h.values[field], stale, hidden:false, writer: w || null, lock,taxonomyDefinition:this.definition(w?.taxonomy||null)};
      if (!stale) currentValues[field] = h.values[field];
    }
    return {recordId, classificationRevision: h.revision, lockRevision: h.lockRevision, fields, stale: FIELDS.some(f => fields[f].stale), currentValues, taxonomy: active.taxonomy, taxonomyRevision: active.revision, sourceRevision: c.source.revision};
  }
  getProposal({credential, proposalId}) {
    if(!this.readDepth)return this.read(()=>this.getProposal({credential,proposalId}));
    this.trusted(credential,'read',null);
    const row = this.db.prepare('SELECT record_id FROM classification_proposals WHERE id=?').get(proposalId); need(row, 'NOT_FOUND', 404);
    const c = this.trusted(credential, 'read', row.record_id), p = this.proposal(proposalId, row.record_id);
    this.authorizeHistorical(credential,p.data.context);
    const decision = decode(this.db.prepare('SELECT data FROM classification_decisions WHERE proposal_id=?').get(proposalId));
    const staleReasons = this.staleReasons(c, p.data.context);
    return {id: p.id, state: p.state, revision: p.revision, ...p.data, taxonomyDefinition:this.definition(p.data.context.taxonomy), decisions: decision, stale: staleReasons.length > 0, staleReasons};
  }
  getApplication({credential, applicationId}) {
    if(!this.readDepth)return this.read(()=>this.getApplication({credential,applicationId}));
    this.trusted(credential,'read',null);
    const row = this.db.prepare('SELECT record_id FROM classification_applications WHERE id=?').get(applicationId); need(row, 'NOT_FOUND', 404);
    const c = this.trusted(credential, 'read', row.record_id), a = this.storedApplication(applicationId, row.record_id);
    this.authorizeApplication(credential,a.data);
    const {receiptSha256, ...receipt} = a.data.receipt; need(digest(receiptSha256) && hash(receipt) === receiptSha256, 'RECEIPT_CORRUPT', 500);
    const revertedFields=this.db.prepare('SELECT field,reversal_id FROM classification_reversal_fields WHERE original_id=? ORDER BY field').all(applicationId);
    return {...a.data,revertedFields,availableRevertFields:a.reverts_id?[]:a.data.changes.map(x=>x.field).filter(f=>!revertedFields.some(x=>x.field===f)), stale: this.staleReasons(c, a.data.context).filter(r => !['CLASSIFICATION_CHANGED', 'LOCK_CHANGED'].includes(r)).length > 0};
  }
  getOperation({credential, workspaceId, restoreGeneration, key}) {
    if(!this.readDepth)return this.read(()=>this.getOperation({credential,workspaceId,restoreGeneration,key}));
    need(typeof key === 'string' && /^[a-zA-Z0-9._:-]{8,180}$/.test(key), 'INVALID_IDEMPOTENCY_KEY', 400);
    const c = this.trusted(credential, 'read', null, {workspaceId, restoreGeneration});
    const row = this.db.prepare('SELECT record_id,response FROM classification_operations WHERE workspace_id=? AND generation=? AND principal=? AND key=?').get(workspaceId, restoreGeneration, c.actor.principalId, key);
    need(row, 'NOT_FOUND', 404); if (row.record_id) this.trusted(credential, 'read', row.record_id, {workspaceId, restoreGeneration});
    const response=JSON.parse(row.response);
    if(response.applicationId)this.getApplication({credential,applicationId:response.applicationId});
    else if(response.proposalId)this.getProposal({credential,proposalId:response.proposalId});
    return JSON.parse(row.response);
  }
  authorizeHistorical(credential,pins) {
    const revision=pins.baseRevision??pins.sourceRevision;
    need(string(pins.recordId)&&integer(revision)&&revision>0&&digest(pins.recordHash),'HISTORICAL_SOURCE_INVALID',500);
    need(typeof this.adapter.verifyHistorical==='function'&&this.adapter.verifyHistorical({credential,recordId:pins.recordId,revision,recordHash:pins.recordHash})===true,'HISTORICAL_AUTH_REQUIRED',403);
  }
  authorizeApplication(credential,data) {
    this.authorizeHistorical(credential,data.context);
    for(const head of [data.before,data.after])this.authorizeHead(credential,data.context.recordId,head);
  }
  authorizeLock(credential,recordId,lock) {
    if(!lock)return;
    if(lock.sourcePin)this.authorizeHistorical(credential,lock.sourcePin);
    else need(this.trusted(credential,'read',recordId).actor.role==='owner','HISTORICAL_AUTH_REQUIRED',403);
  }
  authorizeHead(credential,recordId,head) {
    for(const writer of Object.values(head.writers))if(writer.confirmed!==false)this.authorizeHistorical(credential,{recordId,...writer});
    for(const lock of Object.values(head.locks))this.authorizeLock(credential,recordId,lock);
  }
  authorizeAudit(credential,data) {
    const c=this.trusted(credential,'read',data.sourcePin?.recordId||data.context?.recordId||null);
    if(data.sourcePin)this.authorizeHistorical(credential,data.sourcePin);
    else if(data.context)this.authorizeHistorical(credential,data.context);
    else if(data.action!=='configure'&&data.action!=='classification_restore')need(c.actor.role==='owner','FORBIDDEN',403);
    if(data.context)this.authorizeHistorical(credential,data.context);
    const recordId=data.sourcePin?.recordId||data.context?.recordId;
    for(const part of [data.before,data.after])if(part?.locks&&part?.writers)this.authorizeHead(credential,recordId,part);else if(part&&typeof part.locked==='boolean')this.authorizeLock(credential,recordId,part);
    if(data.applicationId)this.authorizeApplication(credential,this.storedApplication(data.applicationId,data.sourcePin?.recordId||data.context?.recordId).data);
    for(const key of ['proposalId','fromProposalId','toProposalId'])if(data[key]){const row=this.db.prepare('SELECT data FROM classification_proposals WHERE id=?').get(data[key]);need(row,'CLASSIFICATION_STORAGE_CORRUPT',500);this.authorizeHistorical(credential,JSON.parse(row.data).context);}
  }
  status({credential}) {
    return this.read(()=>{
      const c=this.trusted(credential,'read',null),active=this.activeTaxonomy();
      const definition=active.taxonomy?decode(this.db.prepare('SELECT data FROM classification_taxonomies WHERE id=? AND version=?').get(active.taxonomy.id,active.taxonomy.version)):null;
      return {workspaceId:c.workspaceId,restoreGeneration:c.restoreGeneration,principalId:c.actor.principalId,taxonomyRevision:active.revision,taxonomy:definition,capabilities:{propose:['owner','agent'].includes(c.actor.role),review:c.actor.role==='owner'},contractVersion:1,allowlistVersion:1};
    });
  }
  definition(pointer) {
    if(!pointer)return null;
    const stored=decode(this.db.prepare('SELECT data FROM classification_taxonomies WHERE id=? AND version=? AND hash=?').get(pointer.id,pointer.version,pointer.sha256));
    need(stored,'TAXONOMY_CORRUPT',500);const {sha256,...data}=stored;const checked=taxonomy(data);
    need(sha256===pointer.sha256&&checked.sha256===sha256,'TAXONOMY_CORRUPT',500);return stored;
  }
  reviewContext({credential,recordId}) {
    return this.read(()=>{
      const c=this.trusted(credential,'read',recordId),s=c.source,state=this.getRecord({credential,recordId}),status=this.status({credential});
      const request={contractVersion:1,workspaceId:c.workspaceId,restoreGeneration:c.restoreGeneration,recordId,baseRevision:s.revision,recordHash:s.recordHash,content:{bodySha256:s.bodySha256,assetHashes:s.assetHashes,extractionVersion:s.extractionVersion,modelInputSha256:s.bodySha256},taxonomy:state.taxonomy,taxonomyRevision:state.taxonomyRevision,allowlistVersion:1,baseClassificationRevision:state.classificationRevision,expectedLockRevision:state.lockRevision};
      return {context:request,source:{recordId,title:s.title||recordId,body:s.bodyBytes<=LIMITS.bodyBytes?s.body:s.body.slice(0,8000),bodyTruncated:s.bodyBytes>LIMITS.bodyBytes,bodyBytes:s.bodyBytes,revision:s.revision,withdrawn:s.withdrawn,eligibilityReason:s.withdrawn?'SOURCE_WITHDRAWN':this.eligibility(s)},classification:state,taxonomyDefinition:status.taxonomy,capabilities:status.capabilities,principalId:c.actor.principalId};
    });
  }
  page(c,query,records) {
    const limit=query.limit===undefined?50:Number(query.limit),offset=query.offset===undefined?0:Number(query.offset);
    need(/^\d+$/.test(String(query.limit??50))&&integer(limit)&&limit>0&&limit<=100&&/^\d+$/.test(String(query.offset??0))&&integer(offset),'INVALID_PAGE',400);
    const epoch=this.db.prepare('SELECT COALESCE(MAX(rowid),0) AS seq FROM classification_audit').get().seq;
    const snapshot=hash({workspaceId:c.workspaceId,generation:c.restoreGeneration,classification:epoch,sources:String(this.adapter.scopeSnapshot?.()??'unavailable')});
    if(query.snapshot!==undefined)need(query.snapshot===snapshot,'SEARCH_CHANGED');
    const total=records.length,items=records.slice(offset,offset+limit),hasMore=offset+items.length<total;
    return {records:items,total,limit,offset,hasMore,nextOffset:hasMore?offset+items.length:null,snapshot};
  }
  listProposals({credential,query={}}) {
    strict(query,['recordId','state','projectId','limit','offset','snapshot'],[]);
    need(query.state===undefined||['pending','all','applied','rejected','superseded'].includes(query.state),'INVALID_STATE',400);
    return this.read(()=>{
      const actor=this.trusted(credential,'read',null);
      if(query.recordId)this.trusted(credential,'read',query.recordId);
      if(query.projectId)need(this.adapter.authorizeProject?.({credential,projectId:query.projectId})===true,'FORBIDDEN',403);
      const records=[];
      for(const row of this.db.prepare('SELECT * FROM classification_proposals ORDER BY rowid DESC,id').all()){
        if(query.recordId&&row.record_id!==query.recordId||query.state&&query.state!=='all'&&row.state!==query.state)continue;
        let c;try{c=this.trusted(credential,'read',row.record_id);}catch(e){if([403,404].includes(e.status))continue;throw e;}
        if(query.projectId&&!c.source.projectIds?.includes(query.projectId))continue;
        const p=JSON.parse(row.data),staleReasons=this.staleReasons(c,p.context);
        try{this.authorizeHistorical(credential,p.context);}catch(e){if([403,404].includes(e.status))continue;throw e;}
        records.push({id:row.id,recordId:row.record_id,title:c.source.title||row.record_id,state:row.state,revision:row.revision,origin:p.origin,createdAt:p.createdAt,fields:p.suggestions.map(s=>s.field),staleReasons,requiresReconciliation:staleReasons.some(x=>['RECOVERY_CHANGED','WORKSPACE_MISMATCH'].includes(x))});
      }
      return this.page(actor,query,records);
    });
  }
  listAudit({credential,query={}}) {
    strict(query,['recordId','limit','offset','snapshot'],[]);
    return this.read(()=>{
      const c=this.trusted(credential,'read',query.recordId||null);
      need(query.recordId||c.actor.role==='owner','FORBIDDEN',403);
      const rows=[];for(const row of this.db.prepare('SELECT * FROM classification_audit ORDER BY rowid DESC,id').all()) {if(query.recordId&&row.record_id!==query.recordId)continue;const data=JSON.parse(row.data);try{this.authorizeAudit(credential,data);}catch(e){if([403,404].includes(e.status))continue;throw e;}rows.push(data);}
      return this.page(c,query,rows);
    });
  }
  listApplications({credential,query={}}) {
    strict(query,['recordId','limit','offset','snapshot'],['recordId']);
    return this.read(()=>{
      const c=this.trusted(credential,'read',query.recordId);
      const records=[];for(const {id} of this.db.prepare('SELECT id FROM classification_applications WHERE record_id=? ORDER BY rowid DESC,id').all(query.recordId)){let a;try{a=this.getApplication({credential,applicationId:id});}catch(e){if([403,404].includes(e.status))continue;throw e;}records.push({id,recordId:query.recordId,state:a.receipt.state,changedFields:a.receipt.changedFields,committedAt:a.receipt.committedAt,restoreGeneration:a.receipt.restoreGeneration,stale:a.stale,revertedFields:a.revertedFields,availableRevertFields:a.availableRevertFields});}
      return this.page(c,query,records);
    });
  }
}
