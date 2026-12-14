import {hash,canonical,digest} from './classification-contract.mjs';
const PURPOSE='WOULDBAG_LAYA_ADVISORY_V1',PROOF='completed-job-and-submission-v1';
const same=(a,b)=>canonical(a)===canonical(b);
const unknown=()=>({version:1,kind:'unknown',evidence:'unverified',modelCalled:null});
const parsed=value=>typeof value==='string'?JSON.parse(value):value;

// Presentation only. Do not infer a call from modelOutput's self-reported flag,
// a deferred value, or a legacy origin label. The API already authorized the
// exact proposal/history before this limited, read-only proof is attached.
export function deriveDisplaySource({proposal:p,jobRow,submissionRow,identity}) {
 if(p.origin==='human'||p.origin==='agent')return {version:1,kind:p.origin,evidence:'stored-principal-origin',modelCalled:null};
 try{
  if(p.origin!=='model'||p.createdBy?.role!=='worker'||!jobRow||!submissionRow)return unknown();
  const j=parsed(jobRow.data),task=j.classification,s=p.submission,m=p.modelOutput,completion=task?.completion;
  if(!task||!s||!m||jobRow.state!=='completed'||jobRow.worker!==p.createdBy.sessionId||j.id!==s.jobId||jobRow.id!==s.jobId)return unknown();
  if(task.purpose!==PURPOSE||m.adapter!==PURPOSE||task.manualOnly!==true||j.sourcePolicy!=='pinned'||j.route!=='local')return unknown();
  if(task.workspaceId!==p.context.workspaceId||j.recoveryGeneration!==p.context.restoreGeneration||identity.workspaceId!==p.context.workspaceId||identity.restoreGeneration!==p.context.restoreGeneration)return unknown();
  if(!same(task.context,p.context)||!Array.isArray(j.sourceRefs)||j.sourceRefs.length!==1)return unknown();
  const ref=j.sourceRefs[0];if(ref.id!==p.context.recordId||ref.revision!==p.context.baseRevision||ref.recordHash!==p.context.recordHash)return unknown();
  if(j.attempts!==s.leaseEpoch||s.attemptId!==s.jobId+':'+s.leaseEpoch||!digest(completion?.leaseHash)||completion.response?.proposalId!==p.id)return unknown();
  if(hash(task.input)!==p.context.content.modelInputSha256||m.exactInputSha256!==p.context.content.modelInputSha256)return unknown();
  const normalized={outcome:m.outcome,suggestions:p.suggestions,modelOutput:m};
  if(completion.resultHash!==hash(normalized)||submissionRow.result_hash!==hash({context:p.context,suggestions:p.suggestions,modelOutput:m,submission:s})||parsed(submissionRow.response).proposalId!==p.id)return unknown();
  if(task.refusal&&task.input.preflight===task.refusal&&['BODY_MISSING','BODY_TOO_LARGE','TAXONOMY_UNCONFIGURED','INPUT_TOO_LARGE','TAXONOMY_NOT_SUPPORTED'].includes(task.refusal)&&m.outcome==='deferred'&&m.reason===task.refusal&&m.modelCalled===false&&m.simulation===false&&p.suggestions.every(x=>x.status==='deferred'&&x.value===null&&x.reason===task.refusal))return {version:1,kind:'rule',evidence:PROOF,modelCalled:false,outcome:'deferred',reason:task.refusal,scores:[]};
  if(task.refusal!==null||m.modelCalled!==true||m.simulation!==false||!same(m.model,task.modelPin)||m.model.repository!=='convaiinnovations/laya'||!['suggested','deferred'].includes(m.outcome))return unknown();
  const answers=m.answers||{documentRole:m.answer};
  const scores=Object.entries(answers).filter(([field,a])=>['documentRole','topicIds','tagIds'].includes(field)&&typeof a?.rawLayaConfidence==='number'&&Number.isFinite(a.rawLayaConfidence)).map(([field,a])=>({field,value:a.rawLayaConfidence}));
  return {version:1,kind:'model',evidence:PROOF,modelCalled:true,outcome:m.outcome,provider:'Laya',model:{...m.model},scores};
 }catch{return unknown();}
}
export function readDisplaySource(lib,proposal) {
 try{
  const s=proposal.submission;
  const jobRow=s?lib.db.prepare('SELECT id,state,data,worker FROM jobs WHERE id=?').get(s.jobId):null;
  const submissionRow=s?lib.db.prepare('SELECT result_hash,response FROM classification_submissions WHERE workspace_id=? AND generation=? AND job_id=? AND attempt_id=? AND lease_epoch=?').get(proposal.context.workspaceId,proposal.context.restoreGeneration,s.jobId,s.attemptId,s.leaseEpoch):null;
  return deriveDisplaySource({proposal,jobRow,submissionRow,identity:{workspaceId:lib.setting('workspaceId'),restoreGeneration:lib.setting('recoveryGeneration')}});
 }catch{return unknown();}
}
