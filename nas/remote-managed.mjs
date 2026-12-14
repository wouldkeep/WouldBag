import {createHash} from 'node:crypto';
const digest=b=>createHash('sha256').update(b).digest('hex');
export function remoteContext(value){
 const u=new URL(value?.base);if(u.username||u.password||u.search||u.hash||u.pathname!=='/'||!(u.protocol==='https:'||u.protocol==='http:'&&['127.0.0.1','localhost'].includes(u.hostname)))throw Error('NAS 地址无效');
 if(typeof value.token!=='string'||value.token.length<20||typeof value.instanceId!=='string')throw Error('请先登录目标 NAS');
 return {base:u.origin,token:value.token,instanceId:value.instanceId};
}
async function request(context,path,{method='GET',data,bytes,headers={}}={}){
 const response=await fetch(context.base+'/api/v1'+path,{method,redirect:'error',signal:AbortSignal.timeout(120000),headers:{Authorization:'Bearer '+context.token,'X-Wouldbag-Client':'1',Connection:'close','Content-Type':bytes?'application/octet-stream':'application/json',...headers},body:bytes||(data===undefined?undefined:JSON.stringify(data))});
 if(!response.ok){await response.body?.cancel();throw Error('NAS 未确认操作（HTTP '+response.status+'）；电脑源文件保留');}
 return response;
}
async function json(context,path,options){return (await request(context,path,options)).json();}
async function health(context){const h=await json(context,'/health');if(h.instanceId!==context.instanceId)throw Error('NAS 实例已变化，源文件保留');if(h.managedImports!==1)throw Error('NAS 版本尚不支持托管移动，源文件保留；请先审阅并升级 NAS 候选');}
export async function proveRemote(context,receipt,ticket,hash){
 await health(context);const data=await json(context,'/managed-imports/'+encodeURIComponent(receipt.id));
 if(data.receipt.ticket!==ticket||data.receipt.hash!==hash||data.receipt.instanceId!==context.instanceId||data.record.deletedAt||!data.record.assets.includes(hash))throw Error('NAS 提交凭证不匹配，源文件保留');
 const response=await request(context,'/assets/'+hash),bytes=Buffer.from(await response.arrayBuffer());if(bytes.length>128*1024*1024||digest(bytes)!==hash)throw Error('NAS 原件复核失败，源文件保留');
 return {...data,bytes};
}
export async function commitRemote(context,ticket,hash,bytes,name,input){
 context=remoteContext(context);await health(context);
 const asset=await json(context,'/assets',{method:'POST',bytes,headers:{'X-File-Name':encodeURIComponent(name),'X-File-Sha256':hash}});if(asset.hash!==hash)throw Error('NAS 原件校验不匹配，源文件保留');
 const result=await json(context,'/managed-imports',{method:'POST',data:{...input,kind:'resource',assets:[hash],sourceTicket:ticket},headers:{'Idempotency-Key':'native-managed-'+ticket}});
 if(result.duplicate)return result;
 if(!result.receipt?.id)throw Error('NAS 未返回提交凭证，源文件保留');
 await proveRemote(context,result.receipt,ticket,hash);return {...result,remote:context};
}
export async function editRemote(context,id,baseRevision,patch){return json(context,'/entries/'+encodeURIComponent(id),{method:'PATCH',data:{baseRevision,patch},headers:{'Idempotency-Key':crypto.randomUUID()}});}
