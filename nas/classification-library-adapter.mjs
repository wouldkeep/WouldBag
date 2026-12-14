import {hash, need} from './classification-contract.mjs';

// Server-owned bridge. The credential is authenticated here; request JSON never supplies an actor.
// Worker access deliberately requires a separately audited source/submission bridge.
export function libraryClassificationAdapter(lib) {
  return {
    resolve({credential, recordId}) {
      const actor = lib.authenticate(credential);
      need(['owner', 'agent'].includes(actor.role), 'FORBIDDEN', 403);
      const result = {actor: {principalId: actor.principalId, sessionId: actor.id, role: actor.role}, workspaceId: lib.setting('workspaceId'), restoreGeneration: lib.setting('recoveryGeneration')};
      if (recordId !== null) {
        const r = lib.get(actor, recordId);
        const stored = lib.db.prepare('SELECT record FROM revisions WHERE entry_id=? AND revision=?').get(r.id, r.revision);
        need(stored, 'SOURCE_MISSING', 409);
        const current = lib.db.prepare('SELECT record FROM entries WHERE id=?').get(r.id);
        need(current && current.record === stored.record, 'SOURCE_RECORD_INCONSISTENT');
        // Conservatively block a source if any direct project was withdrawn. Do not infer
        // project membership from model output or fall back to a different active project.
        // Source access is already established. Inspect withdrawal internally;
        // requiring access to every other project would reject legitimate shared sources.
        const projects = r.projectIds.map(id => lib.raw(id));
        need(projects.every(p => p.kind === 'project'), 'SOURCE_PROJECT_INVALID');
        result.source = {recordId: r.id, title:r.title, projectIds:[...r.projectIds], revision: r.revision, recordHash: hash(stored.record), bodySha256: hash(r.body), assetHashes: [...r.assets], bodyBytes: Buffer.byteLength(r.body), body: r.body, extractionVersion: r.provenance?.parseStatus || 'stored-body-v1', visible: true, withdrawn: !!r.deletedAt || projects.some(p => !!p.deletedAt)};
      }
      return result;
    },
    scopeSnapshot() { return String(lib.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').get().seq); },
    verifyHistorical({credential,recordId,revision,recordHash}) {
      const actor=lib.authenticate(credential);need(['owner','agent'].includes(actor.role),'FORBIDDEN',403);
      lib.get(actor,recordId,revision); // Core checks both current and exact historical project scope.
      const stored=lib.db.prepare('SELECT record FROM revisions WHERE entry_id=? AND revision=?').get(recordId,revision);
      need(stored&&hash(stored.record)===recordHash,'SOURCE_HASH_CONFLICT');return true;
    },
    authorizeProject({credential,projectId}) {
      const actor=lib.authenticate(credential);
      need(actor.role==='owner'||actor.role==='agent'&&actor.projects.includes(projectId),'FORBIDDEN',403);
      need(lib.get(actor,projectId).kind==='project','INVALID_PROJECT',400); return true;
    },
    verifySource({credential, recordId, source}) {
      const actor = lib.authenticate(credential);
      lib.research.checked(actor, {entryId: recordId, revision: source.revision, recordHash: source.recordHash, assetHashes: source.assetHashes});
      return true;
    }
  };
}
