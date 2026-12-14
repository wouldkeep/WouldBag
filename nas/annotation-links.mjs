import {must,sha} from './core.mjs';

const START='\n\n## 精确关联（已回读核对）\n\n',END='\n\n## 来源证据\n\n';
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
export function parseExactBinding(annotation){
 if(annotation.kind!=='erratum'||typeof annotation.body!=='string')return {valid:false,reason:'NO_EXACT_BINDING'};
 const starts=annotation.body.split(START);if(starts.length!==2)return {valid:false,reason:'NO_EXACT_BINDING'};
 const ends=starts[1].split(END);if(ends.length!==2)return {valid:false,reason:'BINDING_DELIMITER_INVALID'};
 let b;try{b=JSON.parse(ends[0]);}catch{return {valid:false,reason:'BINDING_JSON_INVALID'};}
 if(!b||b.scope!=='copy-only'||b.originalProposalApplyStatus!=='not_applied'||typeof b.proposalId!=='string'||!b.proposalId.trim()||b.proposalId.length>120||!hash(b.proposalFileSha256)||!uuid(b.workspaceId)||!uuid(b.appendRecoveryGeneration)||!uuid(b.versionId)||!positive(b.expectedVersionRevision)||!hash(b.sealedManifestSha256)||!b.primaryTarget||!Array.isArray(b.relatedReviewTargets)||b.relatedReviewTargets.length>20)return {valid:false,reason:'BINDING_FIELDS_INVALID'};
 const refs=[{...b.primaryTarget,role:'primary'},...b.relatedReviewTargets.map(r=>({...r,role:'related_review'}))],seen=new Set();
 for(const r of refs){const key=r.entry_id+':'+r.revision;if(!uuid(r.entry_id)||!positive(r.revision)||!hash(r.asset_sha256)||!uuid(r.project_id)||r.workspace_id!==b.workspaceId||r.sealed_version_id!==b.versionId||r.sealed_version_manifest_sha256!==b.sealedManifestSha256||seen.has(key))return {valid:false,reason:'BINDING_TARGET_INVALID'};seen.add(key);}
 return {valid:true,format:'im07-copy-only-binding-v1',binding:b,refs};
}
export const referenceFailure=error=>({state:error.code==='SOURCE_WITHDRAWN'?'withdrawn':'unavailable',reason:error.code||'TARGET_UNAVAILABLE'});

export class AnnotationLinks{
 constructor(lib){this.lib=lib;this.db=lib.db;}
 sealedContext(actor,v,p){
  const b=p.binding;if(b.workspaceId!==this.lib.setting('workspaceId'))return 'WORKSPACE_MISMATCH';
  if(b.versionId!==v.id||b.sealedManifestSha256!==v.manifestHash)return 'SEALED_CONTEXT_MISMATCH';
  if(v.state!=='sealed'||!v.manifest)return 'VERSION_NOT_SEALED';
  const members=this.db.prepare('SELECT data FROM version_members WHERE version_id=? ORDER BY entry_id').all(v.id).map(r=>JSON.parse(r.data));
  const inputs=this.db.prepare('SELECT data FROM version_inputs WHERE version_id=? ORDER BY entry_id').all(v.id).map(r=>JSON.parse(r.data));
  const m=v.manifest;if(sha(JSON.stringify(m))!==v.manifestHash||m.workspaceId!==b.workspaceId||m.versionId!==v.id||m.projectId!==v.projectId||m.stageId!==v.stageId||m.parentVersionId!==v.parentVersionId||m.sourcePolicy!==v.sourcePolicy||JSON.stringify(m.members)!==JSON.stringify(members)||JSON.stringify(m.inputs)!==JSON.stringify(inputs))return 'VERSION_MANIFEST_CORRUPT';
  return null;
 }
 resolve(actor,v,ref,contextError){
  const out={entryId:ref.entry_id,revision:ref.revision,role:ref.role,declaredAssetSha256:ref.asset_sha256,state:'unresolved',reason:contextError||null,canOpen:false};if(contextError)return out;
  const member=v.manifest.members.find(m=>m.entryId===ref.entry_id&&m.revision===ref.revision);
  if(ref.project_id!==v.projectId||!member||!member.assetHashes.includes(ref.asset_sha256))return {...out,reason:'REFERENCE_NOT_IN_SEAL'};
  if(v.deletedAt)return {...out,state:'version_withdrawn',reason:'VERSION_WITHDRAWN'};
  try{
   const current=this.lib.get(actor,ref.entry_id),r=this.lib.research.checked(actor,member);
   return {...out,state:'available',reason:null,canOpen:true,title:r.title,currentRevision:current.revision,recordSha256:member.recordHash,assetHashes:member.assetHashes};
  }catch(error){return {...out,...referenceFailure(error)};}
 }
 projection(actor,versionId,annotationId){
  const v=this.lib.research.base(actor,versionId),row=this.db.prepare('SELECT version_id,data FROM version_annotations WHERE id=?').get(annotationId);
  must(row&&row.version_id===versionId,'NOT_FOUND','Annotation not found',404);const a=JSON.parse(row.data);must(a.id===annotationId&&a.versionId===versionId,'ANNOTATION_CORRUPT','Annotation identity mismatch',409);
  let bodyReadable=false,sourceError=null;
  if(v.deletedAt)sourceError='VERSION_WITHDRAWN';else{try{this.lib.research.version(actor,versionId);bodyReadable=true;}catch(e){sourceError=e.code||'VERSION_UNAVAILABLE';}}
  const p=parseExactBinding(a),contextError=p.valid?this.sealedContext(actor,v,p):p.reason,refs=p.valid?p.refs.map(ref=>this.resolve(actor,v,ref,contextError)):[];
  const state=v.deletedAt?'version_withdrawn':!bodyReadable?'source_unavailable':contextError?'unresolved':refs.every(r=>r.state==='available')?'verified':'partial';
  const dto={annotationId,versionId,state,reason:sourceError||contextError,bodyReadable,annotation:{id:a.id,versionId,kind:a.kind,...(bodyReadable?{body:a.body,createdAt:a.createdAt,bodySha256:sha(a.body)}:{})},version:{id:v.id,name:v.name,state:v.state,revision:v.revision,deletedAt:v.deletedAt,manifestSha256:v.manifestHash},scope:p.valid?'copy-only':null,proposalId:bodyReadable&&p.valid?p.binding.proposalId:null,format:p.valid?p.format:null,currentWorkspaceId:this.lib.setting('workspaceId'),currentRecoveryGeneration:this.lib.setting('recoveryGeneration'),recordedRecoveryGeneration:bodyReadable&&p.valid?p.binding.appendRecoveryGeneration:null,recoveryChanged:!!(p.valid&&p.binding.appendRecoveryGeneration!==this.lib.setting('recoveryGeneration')),recordedVersionRevision:bodyReadable&&p.valid?p.binding.expectedVersionRevision:null,references:bodyReadable?refs.map(r=>({...r,referenceId:annotationId+':'+r.entryId+':'+r.revision})):[],canOpenVersion:bodyReadable&&!v.deletedAt};
  // No body or declared target list is exposed when the existing version access
  // rules reject reading its content. A reverse lookup only retains a minimal
  // unavailable marker for the entry the caller already has permission to read.
  return {dto,parsed:p,refs};
 }
 byAnnotation(actor,versionId,annotationId){return this.projection(actor,versionId,annotationId).dto;}
 forEntry(actor,entryId,revision){
  must(revision===undefined||positive(revision),'INVALID_SOURCE','Exact positive view revision required');
  const current=this.lib.get(actor,entryId),view=revision===undefined?current:this.lib.get(actor,entryId,revision),rows=[];
  for(const raw of this.db.prepare('SELECT id,version_id,data FROM version_annotations ORDER BY rowid').all()){
   const a=JSON.parse(raw.data),p=parseExactBinding(a);if(!p.valid||!p.refs.some(r=>r.entry_id===entryId))continue;
   let full;try{full=this.projection(actor,raw.version_id,raw.id);}catch(e){if([403,404].includes(e.status)||e.code==='INVALID_PROJECT')continue;throw e;}
   for(const r of full.refs.filter(x=>x.entryId===entryId)){
    const d=full.dto;rows.push({referenceId:raw.id+':'+entryId+':'+r.revision,annotationId:raw.id,versionId:raw.version_id,proposalId:d.proposalId,entryId,revision:r.revision,viewRevision:view.revision,matchesViewedRevision:view.revision===r.revision,role:r.role,state:d.bodyReadable?r.state:(d.state==='version_withdrawn'?'version_withdrawn':r.state==='withdrawn'?'withdrawn':'source_unavailable'),reason:d.reason||r.reason,canOpenAnnotation:d.bodyReadable&&r.state==='available',scope:'copy-only',recoveryChanged:d.recoveryChanged,...(d.bodyReadable?{annotationBodySha256:d.annotation.bodySha256,manifestSha256:d.version.manifestSha256,recordSha256:r.recordSha256,assetHashes:r.assetHashes}:{})});
   }
  }
  return {entryId,viewRevision:view.revision,currentRevision:current.revision,currentDeletedAt:current.deletedAt,references:rows,index:'read-only projection of explicit verified bindings; no title inference',currentRecoveryGeneration:this.lib.setting('recoveryGeneration')};
 }
}
