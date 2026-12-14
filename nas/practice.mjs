import { must, owner, sha } from './core.mjs';
import { practiceFile as sample, practiceMarker as tag } from './web/practice-model.mjs';

const bytes=new TextEncoder().encode(sample.text);
const digest=sha(bytes);
const safeText=(value,max,what)=>{
 must(typeof value==='string'&&value.trim()&&value.length<=max,'PRACTICE_FIELD',what,400);
 return value.trim();
};
const meta={privacy:'private',scope:'project',lifecycle:'candidate',evidenceKind:'example',tags:['入门练习'],
 provenance:{guidedPractice:tag}};
const parse=x=>{try{return JSON.parse(x)||{};}catch{return{};}};
const shape=(input,...keys)=>{
  must(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===keys.length&&
    keys.every(k=>Object.hasOwn(input,k)),'PRACTICE_SHAPE','练习仅接受这一项的表单字段。',400);
};

export class Practice {
 constructor(lib){this.lib=lib;}
 key(actor) {
  owner(actor);
  const id=actor.principalId||actor.id;
  must(typeof id==='string'&&/^[a-f0-9-]{36}$/i.test(id),'PRACTICE_ACCOUNT','无法识别练习账号。',403);
  return 'guided-practice-v1:'+id;
 }
 #row(actor,id,kind,projectId){
  if(!id)return null;
  try {
   const row=this.lib.get(actor,id);
   return row.kind===kind&&row.privacy==='private'&&row.lifecycle!=='archived'&&!row.deletedAt&&row.provenance?.guidedPractice===tag&&
    (kind==='project'||row.projectIds.length===1&&row.projectIds[0]===projectId)?row:null;
  } catch(err) {if(err.status!==404)throw err;return null;}
 }
 #resolve(actor,state){
  const project=this.#row(actor,state.projectId,'project');
  const resource=this.#row(actor,state.resourceId,'resource',state.projectId);
  const note=this.#row(actor,state.noteId,'note',state.projectId);
  const unavailable=Boolean(state.projectId&&!project||state.resourceId&&!resource||state.noteId&&(!note||!note.sources.some(s=>s.id===state.resourceId)));
  return {project,resource,note,unavailable};
 }
 #view(actor,state){
  const {project,resource,note,unavailable}=this.#resolve(actor,state);
  const brief=x=>x?{id:x.id,title:x.title,revision:x.revision}:null;
  return {project:brief(project),resource:brief(resource),note:brief(note),found:state.found===true&&!!resource,unavailable,
   step:unavailable?'unavailable':note?'done':state.found&&resource?'note':resource?'search':project?'import':'project'};
 }
 get(actor) {const key=this.key(actor);return this.#view(actor,parse(this.lib.setting(key)));}
 perform(actor,input) {
  const key=this.key(actor);
  must(input&&typeof input==='object'&&!Array.isArray(input),'PRACTICE_SHAPE','没有这项练习操作。',400);
  return this.lib.transaction(()=>{
   const state=parse(this.lib.setting(key));
   const {project,resource,note,unavailable}=this.#resolve(actor,state);
   must(!unavailable,'PRACTICE_UNAVAILABLE','练习记录已移除、归档或改变归属。请保留现有数据；这里不会重建或改写它。',409);
   switch(input.step){
    case 'project': {
     shape(input,'step','title','body');
     if(project)return this.#view(actor,state);
     const title=safeText(input.title,100,'请填写 1 到 100 个字符的项目标题。');
     const body=safeText(input.body,1200,'请在正文填写项目目标（不超过 1200 字）。');
     state.projectId=this.lib.create(actor,{...meta,kind:'project',type:'project',title,body},{applyAutomation:false}).id;
     break;
    }
    case 'import': {
     shape(input,'step','name','digest');
     must(project,'PRACTICE_ORDER','先创建练习项目。',409);
     must(input.name===sample.name&&input.digest===digest,'PRACTICE_FILE','只能导入本页面下载的合成练习文件；不会保存其他文件。',422);
     if(resource)return this.#view(actor,state);
     const result=this.lib.putAsset(actor,bytes,sample.name,'text/plain');
     state.resourceId=this.lib.create(actor,{...meta,kind:'resource',type:'reference',title:sample.title,body:sample.text,
      provenance:{...meta.provenance,originalName:sample.name},assets:[result.hash],projectIds:[project.id]},{applyAutomation:false}).id;
     break;
    }
    case 'search': {
     shape(input,'step','query');
     must(project&&resource,'PRACTICE_ORDER','先导入合成练习文件。',409);
     const q=safeText(input.query,120,'请输入练习资料的关键词。');
     must(q.length>=2,'PRACTICE_FIELD','请输入至少两个字符。',400);
     const match=this.lib.search(actor,{kind:'resource',projectId:project.id,q}).some(row=>row.id===resource.id);
     if(!match)return {...this.#view(actor,state),match:false};
     state.found=true;break;
    }
    case 'note': {
     shape(input,'step','title','body');
     must(project&&resource&&state.found,'PRACTICE_ORDER','先在当前练习项目搜到这份资料。',409);
     if(note)return this.#view(actor,state);
     const title=safeText(input.title,100,'请填写 1 到 100 个字符的笔记标题。');
     const body=safeText(input.body,2400,'请填写笔记正文（不超过 2400 字）。');
     state.noteId=this.lib.create(actor,{...meta,kind:'note',type:'note',title,body,projectIds:[project.id],
        sources:[{id:resource.id,revision:resource.revision}]},{applyAutomation:false}).id;
     break;
    }
    default:throwInvalid();
   }
   this.lib.setSetting(key,JSON.stringify(state));
   return {...this.#view(actor,state),...(input.step==='search'?{match:true}:{})};
  });
 }
}
function throwInvalid(){must(false,'PRACTICE_STEP','没有这个练习步骤。',400);}
