import {Fault,must,sha} from './core.mjs';
import {tools,routes,hubRoutes,importRoutes,guide} from './mcp-catalog.mjs';
import {runMcpProjectAction} from './mcp-project.mjs';
import {hubMcpTools,sharedProjectTools,onlineProjectTools} from './mcp-common-tools.mjs';
const companionCredentialStore=()=>{throw new Fault('PAIRING_DISABLED','No paired device in a source review.',403);};
const companionCredentialOrigin=companionCredentialStore;

const gemini = { id: 'gemini-web', type: 'oauth-workspace-gateway', label: 'Gemini', client: 'Gemini OAuth gateway' };
const companion = { id: 'sample-companion-id', type: 'private-nas-companion', label: '示例助手', client: 'Sample companion' };
const ideaSearch = {
 name: 'search_library_ideas',
 description: '按明确关键词查找当前资料库的灵感。包括未关联项目的灵感和允许读取的项目灵感。返回标题、资源 ID、修订号和分页信息。',
 inputSchema: {type:'object',additionalProperties:false,required:['query'],properties:{
   query:{type:'string',minLength:2,maxLength:120,description:'灵感标题、正文或标签关键词。'},
   limit:{type:'integer',minimum:1,maximum:20,description:'最多返回 20 条标题。'},
   offset:{type:'integer',minimum:0},snapshot:{type:'string',maxLength:64},
 }},
 annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
};

const excluded=new Set(['permission-policy-update','submit-agent-output','secure-revoke-access']);
const permissions=new Map([...sharedProjectTools,...onlineProjectTools,...hubMcpTools].map(([,action,permission])=>[action,permission]));
for(const a of ['create-note','update-note','create-idea','update-idea'])permissions.set(a,'write');
permissions.set('propose-assumption-state','propose');
const desktopOnly=new Set(['preview','commit','receipt','batches','resume','file-location','drive-status','file-reference',
 'migration-list','migration-preview','migration-commit','migration-verify','office-prepare','office-status','office-save','office-from-file']);
export function createGeminiTools(lib,hub,options={}){
 return createPairedTools(lib,hub,options,gemini);
}
export function createCompanionTools(lib,hub,options={}){
 return createPairedTools(lib,hub,options,companion);
}
function createPairedTools(lib,hub,{mcp=null,operations=null},device){
 const identity=device.id;
 const pc=hub.permissionCenter,reg=hub.agentRegistry;
 const published=tools.filter(t=>!excluded.has(routes.get(t.name))&&(mcp||!desktopOnly.has(routes.get(t.name))));
 published.push(ideaSearch);
 const names=new Set(published.map(t=>t.name));
 return async (path,raw,body)=>{
   must(typeof raw==='string'&&raw.startsWith('wbag_'+identity+'_'),'AGENT_CREDENTIAL_INVALID','需要独立的 '+device.label+' 配对凭据。',401);
   pc.assertAllowed({agentId:identity,action:'read',audit:false});
   const verify=()=>reg.authenticateAgent(identity,raw);
   let registered=reg.authenticateAgent(identity,raw,{renewLocalLease:true});
   must(registered.agent_type===device.type,'AGENT_SCOPE_DENIED','凭据与配对设备类型不符。',403);
   if (device===companion) {
     const saved=companionCredentialStore(mcp.bootstrap).listMetadata().find(entry=>entry.agent_id===identity);
     must(saved && saved.credential_id===registered.credential_id && saved.server_origin===companionCredentialOrigin(pc.context()),'COMPANION_REBIND_REQUIRED','当前工作区与这台设备的已保存绑定不匹配。',403);
   }
   if(registered.status!=='online'||Date.parse(registered.lease_expires_at)-Date.now()<120000)
     registered=reg.heartbeat(identity,raw,{metadata:{client:device.client}},{renewLocalLease:true});
   reg.assertAuthorizedCall(registered,{scope:'workspace'});
   if(path.endsWith('/tools'))return {tools:published};
   const name=body?.name,input=body?.arguments??{};
   must(names.has(name)&&input&&typeof input==='object'&&!Array.isArray(input),'MCP_TOOL_UNAVAILABLE','此 '+device.label+' 连接不支持该工具。',403);
   const action=routes.get(name), permission=permissions.get(action)||'read';
   const actorRow=device===companion ? mcp?.getActor?.() : lib.db.prepare('SELECT id FROM users LIMIT 1').get();
   must(actorRow,'HUB_UNAVAILABLE','资料库未初始化。',503);
   if(device===companion) must(actorRow.role==='owner','HUB_UNAVAILABLE','Windows 工作区当前没有有效的本机所有者会话。',503);
   const actor={id:actorRow.id,principalId:actorRow.id,role:'owner',name:'agent:'+identity};
   function scope(projectId,need='read'){
     const current=verify();reg.assertAuthorizedCall(current,{scope:'project',projectId});
     const decision=pc.assertAllowed({agentId:identity,projectId,action:need,audit:false});
     const project=lib.get(actor,projectId);must(!project.deletedAt&&project.kind==='project','NOT_FOUND','项目不可用。',404);
     const original=mcp?mcp.grantFor(projectId,project,identity):{...pc.context(),projectId,permissions:decision.effectivePermissions,automaticOperations:decision.automaticOperations,inherited:decision.inherited};
     must(original,'MCP_IMPORT_PROJECT','项目未授权给本连接。',403);
     const grant={...original,permissions:Object.fromEntries(Object.entries(original.permissions).map(([k,v])=>[k,v===true&&decision.effectivePermissions[k]===true])),
       automaticOperations:original.automaticOperations===true&&decision.automaticOperations===true};
     return {actor,project,grant:mcp?{...grant,...mcp.projectGrantInfo(grant)}:grant};
   }
   const projects=()=>lib.search(actor,{kind:'project'}).filter(p=>!p.deletedAt);
   function allScope(){for(const p of projects())scope(p.id);}
   if(name===ideaSearch.name){
     const {query,limit=10,offset=0,snapshot}=input;
     must(Object.keys(input).every(key=>Object.hasOwn(ideaSearch.inputSchema.properties,key)) &&
       typeof query==='string' && query.length<=120 && (query.match(/[\p{L}\p{N}]/gu)?.length??0)>=2,
       'INVALID_IDEA_QUERY','请提供至少两个字符的关键词。');
     must(Number.isSafeInteger(limit)&&limit>=1&&limit<=20&&Number.isSafeInteger(offset)&&offset>=0 &&
       (snapshot===undefined || typeof snapshot==='string'&&snapshot.length<=64),'INVALID_PAGE','灵感分页参数无效。');
     pc.assertAllowed({agentId:identity,action:'read'});
     const projectAccess=new Map();
     function canRead(id){
       if(!projectAccess.has(id)){
         try{scope(id);projectAccess.set(id,true);}
         catch(e){if(!(e instanceof Fault)||![403,404].includes(e.status))throw e;projectAccess.set(id,false);}
       }
       return projectAccess.get(id);
     }
     const matching=lib.search(actor,{kind:'idea',q:query.trim()})
       .filter(record=>record.projectIds.every(canRead))
       .map(({id,title,revision,projectIds})=>({id,title,revision,projectIds}));
     // Include permission filtering in the snapshot so changes cannot reuse an outdated page.
     const current=sha(JSON.stringify(matching));
     must(snapshot===undefined||snapshot===current,'SEARCH_CHANGED','检索结果已变化，请从第一页重新查询。',409);
     const records=matching.slice(offset,offset+limit);
     const nextOffset=offset+records.length<matching.length?offset+records.length:null;
     return {records,total:matching.length,nextOffset,snapshot:current};
   }
   if(action==='guide')return guide;
   if(action==='projects'){
     return {projects:projects().flatMap(p=>{
       try{const ctx=scope(p.id);return [{...(mcp?mcp.projectGrantInfo(ctx.grant):{projectId:p.id,permissions:ctx.grant.permissions,automaticOperations:ctx.grant.automaticOperations,inherited:ctx.grant.inherited}),title:p.title}];}
       catch(e){if(e instanceof Fault&&[403,404].includes(e.status))return [];throw e;}
     })};
   }
   if(hubRoutes.has(action)){
     let pid=input.projectId||null;
     const pins=[];
     if(input.taskId)pins.push(hub.agentHub.getTaskStatus(input.taskId).projectId);
     if(input.deliverableId)pins.push(hub.deliverableHub.getDeliverable(input.deliverableId).projectId);
     if(input.fileId)pins.push(hub.secureStorage.getMetadata(input.fileId).projectId);
     for(const p of pins.filter(Boolean)){must(!pid||pid===p,'MCP_PROJECT_PERMISSION','引用不属于所选项目。',403);pid=p;}
     if(pid)scope(pid,permission);else allScope();
     if(action==='list-models'||action==='call-model'){
       const s=input.scope||(pid?'project':action==='list-models'?'all':'general');
       for(const v of (s==='all'?['workspace','general']:[s]))reg.assertAuthorizedCall(registered,{scope:v,projectId:pid});
     }
     // Resource and catalog summaries can include workspace-wide metadata.
     if(['workspace-overview','list-agents','get-agent-status','secure-health','secure-policy','secure-audit'].includes(action))allScope();
     return hub.handleMcpAction({actor,agentId:identity,args:{...input,...(pid?{projectId:pid}:{}),action},mcpImport:mcp,authorizeProject:id=>scope(id)});
   }
   const target=input.projectId,need=importRoutes.has(action)?(['preview','commit','resume'].includes(action)?'write':'read'):permission;
   const guard=()=>scope(target,need),ctx=guard();
   pc.assertAllowed({agentId:identity,projectId:target,action:need});
   if(importRoutes.has(action))return mcp.importRequest(action,input,guard);
   return runMcpProjectAction(lib,ctx,{...input,action},mcp?.locations??{operations},guard);
 };
}
