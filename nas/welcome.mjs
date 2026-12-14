import { randomUUID } from 'node:crypto';
import { must, owner, now } from './core.mjs';
import { emptyBacklog, newBacklogNode, validateBacklog } from './web/backlog-model.mjs';
import { first, cursor, example } from './web/welcome-model.mjs';

const prefix='welcome-v1:';
const demo={builtInExample:'wouldbag-onboarding-v1'};
const sheet='# 两份合成观察记录\n\n所有名称、时间和读数均为虚构，仅用于学习软件操作。\n\n| 样品 | 1 次读数 | 2 次读数 |\n|---|---:|---:|\n| A | 4 | 6 |\n| B | 6 | 8 |\n\n先将资料关联到项目，再写一条笔记，记录这只是一次合成演练。\n';
const record=new TextEncoder().encode(sheet);
const starter={privacy:'private',lifecycle:'candidate',evidenceKind:'example',scope:'project',tags:['合成示例'],provenance:demo};
const parse=(v,fallback=null)=>{try{return JSON.parse(v)||fallback;}catch{return fallback;}};

export class Welcome {
 constructor(lib){this.lib=lib;}
 key(kind,actor){
  const principal=actor.principalId||actor.id;
  must(typeof principal==='string'&&/^[a-f0-9-]{36}$/i.test(principal),'WELCOME_ACCOUNT','无可用的教程账户。',403);
  return prefix+kind+':'+this.lib.setting('recoveryGeneration')+':'+principal;
 }
 markNew(id){
  this.lib.setSetting(this.key('progress',{id}),JSON.stringify({phase:'ready',module:first,step:0}));
 }
 progress(actor,next) {
  owner(actor);
  const key=this.key('progress',actor);
  if(next!==undefined) {
   const ready=cursor(next);must(ready,'WELCOME_CURSOR','无法保存这个教程位置。',400);
   this.lib.setSetting(key,JSON.stringify(ready));
  }
  return {progress:cursor(parse(this.lib.setting(key)))};
 }
 sample(actor,create=false) {
  owner(actor);
  const key=this.key('sample',actor);
  if(create){
   // Entire allocation is fixed and idempotent; no user file input, jobs,
   // workspace permission changes, or edits to any other records.
   return this.lib.transaction(()=>{
    const existing=parse(this.lib.setting(key));
    if(existing)return this.checkSample(actor,existing);
    // Preserve one demonstration through a backup recovery without reseeding
    // its existing records. No lookup by title or arbitrary client ID.
    const stable=prefix+'sample-registry:'+String(actor.principalId||actor.id);
    const previous=parse(this.lib.setting(stable));
    if(previous){this.lib.setSetting(key,JSON.stringify(previous));return this.checkSample(actor,previous);}
    const project=this.lib.create(actor,{...starter,kind:'project',type:'project',title:example.label,
     body:'这是 WouldBag 自带的合成练习项目，不含真实实验、账号和私人资料。\n\n先看观察记录，再打开比较笔记，最后核对任务。'},{applyAutomation:false});
    const filename='wouldbag-example-observations.md';
    const asset=this.lib.putAsset(actor,record,filename,'text/markdown');
    const source=this.lib.create(actor,{...starter,kind:'resource',type:'reference',title:example.sheet,body:sheet,projectIds:[project.id],
      assets:[asset.hash],provenance:{...demo,originalName:filename}},{applyAutomation:false});
    const note=this.lib.create(actor,{...starter,kind:'note',type:'note',title:example.note,projectIds:[project.id],
      sources:[{id:source.id,revision:source.revision}],body:'初稿：记录两组虚构读数，先不下结论。'},{applyAutomation:false});
    this.lib.edit(actor,note.id,note.revision,{body:'复核：虚构 A 的均值为 5，虚构 B 的均值为 7。两组演示数字不能说明真实实验结果。'});
    const plan=emptyBacklog();
    const task={...newBacklogNode('task',randomUUID()),title:example.task,method:'查看示例资料，再阅读示例笔记的两个版本。'};
    plan.stages=[{...newBacklogNode('stage',randomUUID()),title:'记录与复核',children:[
      {...newBacklogNode('branch',randomUUID()),title:'观察记录',children:[task]},
    ]}];
    this.lib.edit(actor,project.id,project.revision,{},{backlog:{plan:validateBacklog(plan),updatedAt:now()}});
    const result={projectId:project.id,resourceId:source.id,noteId:note.id,taskId:task.id};
    this.lib.setSetting(key,JSON.stringify(result));
    this.lib.setSetting(stable,JSON.stringify(result));
    return this.checkSample(actor,result);
   });
  }
  const row=parse(this.lib.setting(key))||parse(this.lib.setting(prefix+'sample-registry:'+String(actor.principalId||actor.id)));
  return row?this.checkSample(actor,row):{example:null,unavailable:false};
 }
 checkSample(actor,ids){
  try{
   const project=this.lib.get(actor,ids.projectId);
   const resource=this.lib.get(actor,ids.resourceId);
   const note=this.lib.get(actor,ids.noteId);
   const check=(r,k)=>r.kind===k&&!r.deletedAt&&r.privacy==='private'&&r.provenance?.builtInExample===demo.builtInExample;
   if(check(project,'project')&&check(resource,'resource')&&check(note,'note')&&
       resource.projectIds.length===1&&resource.projectIds[0]===project.id&&note.projectIds.length===1&&note.projectIds[0]===project.id)
      return {example:ids,unavailable:false};
  } catch(e){if(e.status!==404)throw e;}
  return {example:null,unavailable:true};
 }
}
