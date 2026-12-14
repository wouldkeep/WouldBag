import {must,sha,now} from './core.mjs';
import {AnnotationLinks} from './annotation-links.mjs';
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const clone=v=>JSON.parse(JSON.stringify(v));

// Read-only local export. No task dispatch, workspace creation, source copy or recommendation write.
export function localResearchHandoff(lib,actor,versionId,preconditions){
 must(actor?.role==='owner'||actor?.role==='agent','FORBIDDEN','Owner or scoped project agent required',403);
 must(uuid(versionId),'INVALID_VERSION','Exact version ID required');
 must(preconditions&&Object.keys(preconditions).length===3&&['workspaceId','recoveryGeneration','manifestSha256'].every(k=>Object.hasOwn(preconditions,k)),'PRECONDITION_REQUIRED','Reload the library identity and sealed manifest',428);
 must(uuid(preconditions.workspaceId)&&uuid(preconditions.recoveryGeneration)&&digest(preconditions.manifestSha256),'INVALID_PRECONDITION','Exact identity, generation and manifest digest required');
 must(!lib.db.isTransaction,'HANDOFF_BUSY','Generate outside another transaction',409);
 lib.db.exec('BEGIN');
 try{
  const workspaceId=lib.setting('workspaceId'),generation=lib.setting('recoveryGeneration');
  must(preconditions.workspaceId===workspaceId,'WORKSPACE_MISMATCH','Wrong logical library',409);
  must(preconditions.recoveryGeneration===generation,'RECOVERY_CHANGED','Reload after recovery',409);
  const v=lib.research.version(actor,versionId); // Includes exact historical ACL, record/object hashes and frozen manifest consistency.
  must(v.state==='sealed'&&v.manifest,'VERSION_NOT_SEALED','A sealed research version is required',409);
  must(!v.deletedAt,'VERSION_WITHDRAWN','Version was withdrawn',409);
  const stage=lib.research.stage(actor,v.stageId);must(!stage.deletedAt&&stage.projectId===v.projectId,'STAGE_WITHDRAWN','Version stage is unavailable',409);
  must(v.manifest.workspaceId===workspaceId,'SEALED_WORKSPACE_MISMATCH','Seal belongs to another logical workspace',409);
  must(v.manifestHash===preconditions.manifestSha256,'VERSION_MANIFEST_CHANGED','Reload the sealed manifest',409);
  const missing=[],declaredEvidence=[];
  const reference=(ref,section)=>{
   must(digest(ref.recordHash)&&Array.isArray(ref.assetHashes)&&ref.assetHashes.every(digest),'INCOMPLETE_SEALED_REFERENCE','Seal lacks exact record/object hashes',409);
   // Never substitute current/latest contents for the recorded exact revision.
   // A seal-time latest input must also remain current; otherwise refuse this handoff.
   const r=lib.research.checked(actor,ref,{latest:section==='inputs'&&ref.policy==='latest'}),current=lib.get(actor,r.id);
   const objects=(ref.assetHashes||[]).map(hash=>{const a=lib.db.prepare('SELECT size FROM assets WHERE hash=?').get(hash);must(a,'SOURCE_OBJECT_MISSING','Required original is missing',409);return {sha256:hash,size:a.size,readPath:'/api/v1/entries/'+r.id+'/assets/'+hash+'?revision='+r.revision};});
   declaredEvidence.push({entryId:r.id,revision:r.revision,storedVerification:r.verification??null,evidenceKind:r.evidenceKind??null,meaning:'stored assertion; not scientific acceptance established by this export'});
   if(r.provenance?.dependencyStatus==='pending')missing.push({code:'DEPENDENCIES_PENDING',section,entryId:r.id,revision:r.revision,basis:'recorded provenance.dependencyStatus'});
   else if(!Object.hasOwn(r.provenance||{},'dependencyStatus'))missing.push({code:'DEPENDENCY_INFORMATION_NOT_RECORDED',section,entryId:r.id,revision:r.revision});
   if(r.provenance?.parseStatus==='not_extracted')missing.push({code:'TEXT_NOT_EXTRACTED',section,entryId:r.id,revision:r.revision,basis:'recorded provenance.parseStatus'});
   return {...clone(ref),title:r.title,kind:r.kind,type:r.type,currentRevisionAtRead:current.revision,effectiveReadPolicy:'exact-revision-only',bodySha256:typeof r.body==='string'?sha(r.body):null,noteSha256:typeof r.note==='string'?sha(r.note):null,objects,readPath:'/api/v1/entries/'+r.id+'?revision='+r.revision,annotationBacklinksPath:'/api/v1/entries/'+r.id+'/annotation-references?revision='+r.revision};
  };
  const members=v.manifest.members.map(r=>reference(r,'members')),inputs=v.manifest.inputs.map(r=>reference(r,'inputs'));
  const links=new AnnotationLinks(lib),annotations=v.annotations.map(a=>{
   const d=links.byAnnotation(actor,v.id,a.id);
   return {id:a.id,kind:a.kind,bodySha256:sha(a.body),createdAt:a.createdAt,referenceState:d.state,referenceReason:d.reason,readPath:'/api/v1/research-versions/'+v.id+'/annotations/'+a.id+'/references',meaning:'recorded annotation metadata; review the authorized source before relying on it'};
  });
  missing.push({code:'NEXT_TASK_NOT_RECORDED',meaning:'A research task, scope and acceptance criteria must be explicitly supplied; no task is inferred.'},{code:'RUNTIME_ENVIRONMENT_NOT_CAPTURED',meaning:'The sealed manifest does not define a runnable environment or a complete dependency package.'},{code:'SEAL_GENERATION_NOT_RECORDED',meaning:'Current library generation is known; the seal format has no recovery-generation field.'});
  const result={format:'WOULDBAG_LOCAL_RESEARCH_HANDOFF_V1',purpose:'local read-only fixed-version handoff',generatedAt:now(),facts:{library:{workspaceId,recoveryGeneration:generation},version:{id:v.id,revision:v.revision,projectId:v.projectId,stageId:v.stageId,parentVersionId:v.parentVersionId,state:v.state,sealedAt:v.sealedAt,manifestSha256:v.manifestHash,sourcePolicyAtSeal:v.sourcePolicy,annotationRevision:v.annotationRevision},sealedManifest:clone(v.manifest),members,inputs},recordedEvidence:{objectIntegrity:'SHA256/size and confined object reads checked using existing Research rules at generation time',resourceAssertions:declaredEvidence,annotations},missingInformation:missing,boundary:{externalWorkspaceCreated:false,externalAgentStarted:false,originalsCopied:false,recommendedVersionChanged:false,scientificAcceptance:'not_established_by_handoff',notAHousekeeperDispatchContract:true}};
  lib.db.exec('COMMIT');return {...result,sha256:sha(JSON.stringify(result))};
 }catch(e){if(lib.db.isTransaction)lib.db.exec('ROLLBACK');throw e;}
}
