const uuid=v=>typeof v==='string'&&/^[a-f0-9-]{36}$/i.test(v);
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const reject=(code,message)=>{throw Object.assign(Error(message),{code});};
const hash=async value=>[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))))].map(b=>b.toString(16).padStart(2,'0')).join('');
export function handoffPin(version,identity){
 if(version.state!=='sealed'||version.deletedAt||!uuid(version.id)||!digest(version.manifestHash)||!uuid(identity.workspaceId)||!uuid(identity.recoveryGeneration))reject('HANDOFF_SELECTION_INVALID','请重新打开一个有效的封存版本。');
 return Object.freeze({versionId:version.id,manifestSha256:version.manifestHash,workspaceId:identity.workspaceId,recoveryGeneration:identity.recoveryGeneration});
}
export async function exportLocalHandoff({request,pin,stillCurrent,download}){
 const current=()=>{if(!stillCurrent())reject('HANDOFF_VIEW_CHANGED','所选版本已变化，未导出文件。请重新打开版本。');};
 current();const query=new URLSearchParams({workspaceId:pin.workspaceId,recoveryGeneration:pin.recoveryGeneration,manifestSha256:pin.manifestSha256});
 const result=await request('/research-versions/'+pin.versionId+'/local-handoff?'+query);current();
 if(result?.format!=='WOULDBAG_LOCAL_RESEARCH_HANDOFF_V1'||result.facts?.library?.workspaceId!==pin.workspaceId||result.facts?.library?.recoveryGeneration!==pin.recoveryGeneration||result.facts?.version?.id!==pin.versionId||result.facts?.version?.manifestSha256!==pin.manifestSha256||!digest(result.sha256))reject('HANDOFF_RESPONSE_MISMATCH','清单与所选版本不一致，未生成文件。');
 const {sha256,...unsigned}=result;
 if(await hash(unsigned)!==sha256||await hash(result.facts.sealedManifest)!==pin.manifestSha256)reject('HANDOFF_RESPONSE_MISMATCH','清单完整性校验未通过，未生成文件。');
 current();const name='wouldbag-local-handoff-'+pin.versionId+'.json';
 await download(name,new Blob([JSON.stringify(result,null,2)],{type:'application/json;charset=utf-8'}));return name;
}
export function handoffExportError(error){
 if(error.status===401)return '登录已失效，未导出文件。请重新登录并打开版本。';
 if(error.status===403||error.status===404)return '当前账号无权导出该版本或历史来源，未生成文件。请重新打开版本核对权限。';
 if(['WORKSPACE_MISMATCH','RECOVERY_CHANGED','VERSION_MANIFEST_CHANGED','SOURCE_UPDATED','SOURCE_WITHDRAWN','VERSION_WITHDRAWN','STAGE_WITHDRAWN'].includes(error.code))return '版本、来源或资料库已变化，未导出文件。请重新打开该版本后核对。';
 if(error.code?.startsWith('HANDOFF_'))return error.message;
 return '交接清单未导出，请重新打开版本后重试。';
}
