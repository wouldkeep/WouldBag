import { Ideas } from './ideas.mjs';
import { Fault, must, owner, sha } from './core.mjs';
import { ProjectBacklog } from './project-backlog.mjs';
import { assumptionStates, indexBacklog } from './web/backlog-model.mjs';
import { commandId, commandWorkspace, isLibraryWrite, libraryCommand, maxLibraryReceiptBytes } from './library-command-format.mjs';
import { sortedEntries } from './web/entry-filters.mjs';
import { ideaProjectUses } from './project-relations.mjs';

const scope = lib => ({workspaceId:lib.setting('workspaceId'),recoveryGeneration:lib.setting('recoveryGeneration')});
const summary = r => ({id:r.id,revision:r.revision,title:r.title,kind:r.kind,projectIds:r.projectIds,tags:r.tags,privacy:r.privacy,
  lifecycle:r.lifecycle,updatedAt:r.updatedAt,deletedAt:r.deletedAt,
  ...(r.kind==='project'?{status:r.status}:{}),
  ...(r.kind==='idea'?{explorationState:r.explorationState,hypothesisState:r.hypothesisState??null}:{})});

function boundedPage(rows,offset,limit,map,build){
  const items=[];
  const next=()=>offset+items.length<rows.length?offset+items.length:null;
  // Include the envelope, per-item separators and room for a larger next offset.
  let bytes=Buffer.byteLength(JSON.stringify({ok:true,data:build(items,next())}))+16;
  for(const [index,row] of rows.slice(offset,offset+limit).entries()){
    const item=map(row,offset+index);
    bytes+=Buffer.byteLength(JSON.stringify(item))+1;
    if(bytes>maxLibraryReceiptBytes)break;
    items.push(item);
  }
  must(items.length||next()===null,'LIBRARY_RESULT_TOO_LARGE','单条资料超过回执容量，请在资料库中打开。',413);
  return build(items,next());
}

function page(rows,offset,limit,projectList=false,snapshot){
  return boundedPage(rows,offset,limit,r=>({...summary(r),snippet:r.body.slice(0,projectList?120:220)}),
    (records,nextOffset)=>({records,total:rows.length,nextOffset,...(snapshot?{snapshot}:{})}));
}

function readBody(record,offset){
  const total=record.body.length;
  let end=Math.min(total,offset+12000);
  const previous=record.body.charCodeAt(end-1), next=record.body.charCodeAt(end);
  if(previous>=0xd800&&previous<=0xdbff&&next>=0xdc00&&next<=0xdfff)end--;
  return {body:record.body.slice(offset,end),bodyLength:total,nextOffset:end<total?end:null};
}

function projectTask(index, id) {
  const task = index.get(id)?.node;
  must(task?.kind==='task','TASK_NOT_FOUND','该项目中找不到此任务。',404);
  return task;
}

function perform(lib,actor,action,payload,projectId) {
  const ideas=new Ideas(lib);
  if(action==='projects')return page(lib.search(actor,{q:payload.query,kind:'project'}),payload.offset,payload.limit,true);
  if(action==='search'){
    const {offset,limit,snapshot:expected,sort='default',...filters}=payload;
    const {seq}=lib.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').get();
    const snapshot=sha(JSON.stringify([scope(lib),seq,sort,Object.entries(filters).sort(([a],[b])=>a.localeCompare(b))]));
    must(!expected||expected===snapshot,'SEARCH_CHANGED','列表或筛选已变化，请从第一页重新读取。',409);
    const rows=lib.search(actor,{q:filters.query,kind:filters.kind||undefined,
      projectId:filters.projectId||undefined,trash:filters.trash,
      entryFilters:{tag:filters.tag,updatedFrom:filters.updatedFrom,updatedBefore:filters.updatedBefore}})
      .filter(record=>(!filters.hypothesisState||record.hypothesisState===filters.hypothesisState) &&
        (!filters.explorationState||record.explorationState===filters.explorationState));
    return page(sortedEntries(rows,sort),offset,limit,false,snapshot);
  }
  if(action==='read'){
    const record=lib.get(actor,payload.id,payload.revision??undefined);
    return {record:{...summary(record),...readBody(record,payload.offset),sourceURL:record.sourceURL,doi:record.doi,
      ...(record.kind==='idea'&&payload.offset===0?{projectUses:ideaProjectUses(lib,actor,record,projectId)}:{}),
      note:record.note.slice(0,2000),sources:record.sources.slice(0,30),assets:record.assets.slice(0,30).map(hash=>{
        const asset=lib.assetMetadata(actor,hash);return {hash,name:asset.name,size:asset.size,mime:asset.mime};})}};
  }
  if(action==='project-plan'||action==='propose-assumption-state'){
    const backlog=new ProjectBacklog(lib);
    const current=backlog.get(actor,payload.id);
    const index=indexBacklog(current.plan);
    if(action==='propose-assumption-state'){
      must(current.revision===payload.baseRevision,'REVISION_CONFLICT','项目已有新修订，请重新读取任务假设。',409);
      const task=projectTask(index,payload.taskId);
      const assumption=task.assumptions[payload.assumptionIndex];
      must(assumption,'ASSUMPTION_NOT_FOUND','该任务中找不到此假设。',404);
      const change=`${assumptionStates[assumption.state]} → ${assumptionStates[payload.state]}`;
      assumption.state=payload.state;
      const summary=`假设「${assumption.text.slice(0,120)}」${change}${payload.reason.trim()?'。'+payload.reason.trim():''}`;
      const proposal=backlog.propose(actor,payload.id,{context:current.context,baseRevision:payload.baseRevision,plan:current.plan,summary});
      return {projectId:payload.id,taskId:task.id,assumptionIndex:payload.assumptionIndex,
        proposalId:proposal.proposalId,state:proposal.state,baseRevision:proposal.baseRevision};
    }
    if(payload.taskId){
      const task=projectTask(index,payload.taskId);
      return boundedPage(task.assumptions,payload.offset,10,(row,assumptionIndex)=>({...row,assumptionIndex}),
        (assumptions,nextOffset)=>({projectId:current.projectId,revision:current.revision,taskId:task.id,title:task.title,assumptions,
          total:task.assumptions.length,nextOffset}));
    }
    return boundedPage([...index.values()],payload.offset,20,({node,parent})=>({id:node.id,parentId:parent?.id??null,kind:node.kind,
      title:node.title,state:node.state,assignee:node.assignee,dueDate:node.dueDate,assumptionCount:node.assumptions?.length,
      acceptance:node.acceptance?.slice(0,5).map(row=>({text:row.text.slice(0,120),result:row.result}))}),
      (items,nextOffset)=>({projectId:current.projectId,revision:current.revision,context:current.context,title:current.title,
        goal:current.plan.goal,output:current.plan.output,boundary:current.plan.boundary,progress:current.progress,
        items,total:index.size,nextOffset}));
  }

  const {id,baseRevision,...values}=payload;
  if(action==='complete-project'){
    owner(actor);
    const project=lib.get(actor,id);
    must(project.kind==='project'&&!project.deletedAt,'INVALID_PROJECT','请选择项目库中的有效项目。',409);
    if(project.revision!==baseRevision)return {conflict:true,code:'REVISION_CONFLICT',currentRevision:project.revision,
      message:'项目已有新修订，请重新读取项目状态。'};
    if(project.status==='completed')return {record:summary(project),changed:false};
    const saved=lib.edit(actor,id,baseRevision,{status:'completed'});
    return {record:summary(saved.record),changed:true};
  }
  for(const projectId of values.projectIds??[]){const project=lib.get(actor,projectId);must(project.kind==='project'&&!project.deletedAt,'INVALID_PROJECT','关联目标须为在用项目。',409);}
  if(action==='create-note')return {record:summary(lib.create(actor,{...values,kind:'note',type:'note',privacy:'private'}))};
  if(action==='create-idea')return {record:summary(ideas.create(actor,{...values,privacy:'private'}).record)};
  const r=lib.get(actor,id);
  if(action==='trash'||action==='restore'){
    must(['note','idea'].includes(r.kind),'FORBIDDEN','此入口仅支持笔记和灵感的回收与恢复。',403);
    must(!!r.deletedAt===(action==='restore'),'INVALID_STATUS','条目已经处于请求状态。',409);
    return {record:summary(lib.trash(actor,id,baseRevision,action==='restore'))};
  }
  const kind=action==='update-note'?'note':'idea';
  must(r.kind===kind&&!r.deletedAt,'INVALID_CONTENT','请选择相同类型的在用条目。',409);
  const saved=kind==='idea'?ideas.edit(actor,id,baseRevision,values):lib.edit(actor,id,baseRevision,values);
  if(saved.status===409)return {conflict:true,code:saved.error.code,conflictId:saved.error.conflictId,currentRevision:saved.current.revision,
    message:'资料已有新修订。本次内容保存在冲突提案中。'};
  return {record:summary(saved.record)};
}

export function executeLibraryCommand(lib, actor, command, { namespace = 'chat-library', projectId } = {}) {
  try {
    const id=commandId(command.id), expected=scope(lib);
    const guard=()=>must(command.workspaceId===expected.workspaceId&&command.recoveryGeneration===expected.recoveryGeneration&&
      lib.setting('recoveryGeneration')===expected.recoveryGeneration,'WORKSPACE_CHANGED','资料库已切换或恢复，请重新提交操作。',409);
    guard();
    const args=libraryCommand(command.action,command.payload);
    const operation=()=>perform(lib,actor,command.action,args,projectId);
    const data=isLibraryWrite(command.action)?lib.once(actor,namespace+'-'+id,{action:command.action,args},operation,guard):operation();
    const result=data.conflict ? {ok:false,...data} : {ok:true,data};
    must(Buffer.byteLength(JSON.stringify(result))<=maxLibraryReceiptBytes,
      'LIBRARY_RESULT_TOO_LARGE','资料超过回执容量，请在资料库中打开。',413);
    return result;
  } catch(error) {
    if(error instanceof Fault)return {ok:false,code:error.code,message:error.message};
    return {ok:false,code:'LIBRARY_COMMAND_ERROR',message:'资料库操作未完成，请检查范围或重试。'};
  }
}

export async function runLibraryCommands(lib, call, workspace, { signal, execute = executeLibraryCommand } = {}) {
  const mode=commandWorkspace(workspace);
  const user=lib.db.prepare('SELECT id,name FROM users LIMIT 1').get();
  if(!user)return {waiting:0,conflicts:0};
  const actor={...user,principalId:user.id,role:'owner'};
  const target={workspace:mode,...scope(lib)};
  const maxCommands=12, attempted=new Set();
  let receiptFailures=0;
  for(let round=0;round<4;round++){
    signal?.throwIfAborted();
    const {commands}=await (await call('library-poll',{...target,maxCommands,
      ...(attempted.size?{skipOperationIds:[...attempted]}:{})})).json();
    if(!Array.isArray(commands)||commands.length>maxCommands)throw Error('当前资料库操作列表异常。');
    // Continue to work with a Site that predates the optional skip list.
    const pending=commands.filter(command=>!attempted.has(command.id));
    if(!pending.length)break;
    for(const command of pending){
      signal?.throwIfAborted();
      attempted.add(command.id);
      const result=await execute(lib,actor,command);
      try{
        const reply=await (await call('library-complete',{...target,operationId:command.id,result})).json();
        if(reply.operationId!==command.id||reply.status!==(result.ok?'completed':'failed'))throw Error('资料库回执不同。');
      }catch{receiptFailures++;}
    }
  }
  if(receiptFailures)throw Error('有 '+receiptFailures+' 条资料库回执未能回传，将保留原编号供下次核对。');
  return {waiting:0,conflicts:0};
}
