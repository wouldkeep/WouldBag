import { MAX_TAGS } from './web/tag-limit.mjs';
import { assumptionStates } from './web/hypothesis-states.mjs';

export const libraryActions = Object.freeze([
  'search','read','projects','project-plan','complete-project','propose-assumption-state','create-note','update-note','create-idea','update-idea','trash','restore',
]);
export const isLibraryWrite = action => ['complete-project','propose-assumption-state','create-note','update-note','create-idea','update-idea','trash','restore'].includes(action);
export const maxLibraryReceiptBytes = 118000;
export const libraryIdeaStates = Object.freeze(['inbox','exploring','prototyped','parked','archived']);
export const librarySorts = Object.freeze(['default','updated-desc','created-desc','title-asc']);
const kinds = ['resource','note','idea','knowledge','project','output','inbox'];
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function taskId(value) {
  if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value))throw Error('请使用项目返回的任务 ID。');
  return value;
}

function hypothesisState(value) {
  if(typeof value!=='string'||!Object.hasOwn(assumptionStates,value))throw Error('假设的验证状态无效。');
  return value;
}

export function commandId(value) {
  if (typeof value !== 'string' || !idPattern.test(value)) throw Error('条目标识须用 WouldBag 返回的 ID。');
  return value;
}

export function commandWorkspace(value) {
  if (value !== 'windows' && value !== 'nas') throw Error('请选择 Windows 本地库或 NAS。');
  return value;
}

function integer(value, low, high) {
  if (!Number.isSafeInteger(value) || value < low || value > high) throw Error('修订号或分页范围无效。');
  return value;
}

function text(value, limit, label, required=false) {
  if(typeof value!=='string'||value.length>limit||(required&&!value.trim()))throw Error(label+'格式无效或超过长度限制。');
  return value;
}

export function libraryCommand(action, raw) {
  if(!libraryActions.includes(action)||!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('不支持此资料库操作。');
  if(action==='projects')return {query:text(raw.query??'',120,'搜索词'),offset:integer(raw.offset??0,0,100000),limit:integer(raw.limit??15,1,30)};
  if(action==='search'){
    const kind=raw.kind??(raw.hypothesisState!=null||raw.explorationState!=null?'idea':'');
    if(kind&&!kinds.includes(kind))throw Error('请选择支持的资料类型。');
    if(raw.hypothesisState!=null&&kind!=='idea')throw Error('假设状态筛选适用于灵感。');
    if(raw.explorationState!=null&&(kind!=='idea'||!libraryIdeaStates.includes(raw.explorationState)))throw Error('请选择灵感的探索状态。');
    if(raw.sort!=null&&!librarySorts.includes(raw.sort))throw Error('请选择支持的排序。');
    if(raw.snapshot!=null&&(typeof raw.snapshot!=='string'||!/^[a-f0-9]{64}$/.test(raw.snapshot)))throw Error('请沿用分页回执中的快照编号。');
    const range = {};
    for (const field of ['updatedFrom','updatedBefore']) {
      const value = raw[field];
      if (value == null || value === '') continue;
      if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value)
        throw Error('修改时间须为带毫秒的 UTC ISO 时间。');
      range[field] = value;
    }
    if (range.updatedFrom && range.updatedBefore && range.updatedFrom>=range.updatedBefore)throw Error('请选择有效的修改时间范围。');
    return {query:text(raw.query??'',120,'搜索词'),kind,projectId:raw.projectId==null?null:commandId(raw.projectId),
      offset:integer(raw.offset??0,0,100000),limit:integer(raw.limit??10,1,20),trash:raw.trash===true,
      ...range,...(raw.explorationState==null?{}:{explorationState:raw.explorationState}),
      ...(raw.sort==null?{}:{sort:raw.sort}),...(raw.snapshot==null?{}:{snapshot:raw.snapshot}),
      ...(raw.tag==null?{}:{tag:text(raw.tag,100,'标签')}),
      ...(raw.hypothesisState==null?{}:{hypothesisState:hypothesisState(raw.hypothesisState)})};
  }
  if(action==='read')return {id:commandId(raw.id),revision:raw.revision==null?null:integer(raw.revision,1,Number.MAX_SAFE_INTEGER),offset:integer(raw.offset??0,0,1000000)};
  if(action==='project-plan')return {id:commandId(raw.id),offset:integer(raw.offset??0,0,2000),
    ...(raw.taskId==null?{}:{taskId:taskId(raw.taskId)})};
  if(action==='propose-assumption-state')return {id:commandId(raw.id),taskId:taskId(raw.taskId),
    baseRevision:integer(raw.baseRevision,1,Number.MAX_SAFE_INTEGER),assumptionIndex:integer(raw.assumptionIndex,0,39),
    state:hypothesisState(raw.state),reason:text(raw.reason??'',240,'变更说明')};
  if(action==='complete-project'||action==='trash'||action==='restore')
    return {id:commandId(raw.id),baseRevision:integer(raw.baseRevision,1,Number.MAX_SAFE_INTEGER)};
  const creating=action.startsWith('create-');
  const values={};
  const found=Object.keys(raw).filter(k=>['title','body','tags','projectIds','sourceURL'].includes(k)||
    (action.endsWith('-idea')&&['explorationState','hypothesisState'].includes(k)));
  for(const field of found){
    const v=raw[field];
    if(field==='title')values.title=text(v,240,'标题',true);
    if(field==='body')values.body=text(v,20000,'正文',action==='create-note');
    if(field==='sourceURL')values.sourceURL=text(v,2048,'来源地址');
    if(field==='projectIds'){
      if(!Array.isArray(v)||v.length>20)throw Error('关联项目格式无效。');
      values.projectIds=[...new Set(v.map(commandId))];
    }
    if(field==='tags'){
      if(!Array.isArray(v)||v.length>MAX_TAGS)throw Error(`标签须为列表，最多 ${MAX_TAGS} 个。`);
      values.tags=[...new Set(v.map(x=>text(x,100,'标签',true)))];
    }
    if(field==='hypothesisState')values.hypothesisState=v===null?null:hypothesisState(v);
    if(field==='explorationState'){
      const state=v==='paused'?'parked':v;
      if(!libraryIdeaStates.includes(state))throw Error('灵感状态无效。');
      values.explorationState=state;
    }
  }
  if(creating){
    if(action==='create-note'&&(!values.body?.trim()||!values.title))throw Error('请填写正文和笔记标题。');
    if(action==='create-idea'&&!values.body?.trim()&&!(values.sourceURL&&values.title))throw Error('请填写灵感正文，或记录标题和来源。');
    return values;
  }
  if(!found.length)throw Error('请至少填写一个要更新的字段。');
  return { id:commandId(raw.id),baseRevision:integer(raw.baseRevision,1,Number.MAX_SAFE_INTEGER),...values };
}
