import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server.mjs';
import { Library, restoreBackup } from '../core.mjs';
import { ProjectBacklog } from '../project-backlog.mjs';
import { WorkbenchTools } from '../workbench-tools.mjs';

const rootRoute = '/workbench-tools';
const headers={'X-Wouldbag-Client':'1','Content-Type':'application/json'};
const pw='Synthetic-testing-passphrase';
async function surface(t,{native=false}={}) {
  const dir=mkdtempSync(join(tmpdir(),'wb-workbench-test-'));
  const app=createApp({stateDir:join(dir,'state'),objectsDir:join(dir,'objects'),backupRoot:join(dir,'backups'),
    host:'127.0.0.1',port:0,localPreview:!native,...(native?{runtimeForm:'native-local'}:{})});
  await app.start();
  t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
  const addr='http://127.0.0.1:'+app.server.address().port;
  async function api(path,data,session) {
    const r=await fetch(addr+'/api/v1'+path,{headers:{...headers,...(session?{Authorization:'Bearer '+session}:{})},
      ...(data!==undefined?{method:'POST',body:JSON.stringify(data)}:{})});
    return {status:r.status,...await r.json()};
  }
  const setup=body=>api('/setup',{name:'fixture-owner',password:pw,...body});
  const login=async()=>{const r=await api('/login',{name:'fixture-owner',password:pw});assert.ok(r.token);return r.token;};
  return {dir,app,api,setup,login};
}

async function fixture(t,mode='high') {
  const f=await surface(t);
  assert.equal((await f.setup({trustMode:mode,trustConfirmed:true})).status,201);
  const token=await f.login(), actor=f.app.lib.authenticate(token);
  const {lib}=f.app;
  const create=(name, projectIds=[], extra={})=>lib.transaction(()=>lib.create(actor,{kind:'project',type:'project',title:name,projectIds,...extra}));
  const main=create('合成项目甲'), other=create('合成项目乙');
  const record=(title,projectIds=[main.id],ex={})=>lib.transaction(()=>lib.create(actor,{kind:'note',title,body:'合成正文',
    projectIds,...ex}));
  const tools=(action,data,session=token)=>f.api(rootRoute+action,data,session);
  const prepare=(tool,projectId=main.id,modelId='offline',session=token)=>tools('/prepare',{projectId,modelId,tool},session);
  const finish=(planId,confirmed=true,session=token)=>tools('/confirm',{planId,confirmed},session);
  return {...f,actor,token,lib,main,other,record,tools,prepare,finish};
}

test('local setup rejects non-explicit elevated trust, keeps cloud model policy disabled, existing library stays minimal', async t=>{
  const f=await surface(t);
  const invalid=await f.setup({trustMode:'high'});
  assert.equal(invalid.status,403);
  assert.equal((await f.api('/health')).initialized,false);
  assert.equal((await f.setup()).status,201);
  const token=await f.login();
  assert.equal((await f.api(rootRoute,undefined,token)).mode,'minimal');
  assert.equal((await f.api(rootRoute,undefined,token)).onboarding,false);
  assert.equal((await f.api('/model-policy',undefined,token)).enabled,false);
});

test('preview writes nothing, confirmation is session-bound and one-use, and notes can be tagged, archived, restored', async t=>{
  const f=await fixture(t);
  const plan=await f.prepare({op:'note',title:'合成计划',text:'这不是任何真实资料'});
  assert.ok(plan.planId);
  assert.equal((await f.prepare({op:'search',query:'合成计划'})).items.length,0);
  assert.equal((await f.finish(plan.planId,false)).status,403);
  assert.equal((await f.finish(plan.planId,true,await f.login())).status,409);
  const saved=await f.finish(plan.planId);
  assert.equal(saved.item.title,'合成计划');
  assert.equal((await f.finish(plan.planId)).status,409);
  const target=saved.item.id;
  for(const tool of [{op:'update',target,text:'更新后的合成内容'},{op:'tag',target,tag:'示例'},{op:'archive',target},{op:'restore',target}]) {
    const plan=await f.prepare(tool);
    assert.equal((await f.finish(plan.planId)).status,200);
  }
  const read=await f.prepare({op:'read',target});
  assert.equal(read.item.text,'更新后的合成内容');
  assert.deepEqual(read.item.tags,['示例']);
  assert.equal(read.item.lifecycle,'candidate');
  const audit=(await f.tools('/audit')).items;
  assert.ok(audit.some(x=>x.reason==='confirmed'));
  assert.ok(!JSON.stringify(audit).includes('更新后的合成内容'));
});

test('scope enforcement rejects anonymous, agent tokens, cross-project, restricted and multiply linked records',async t=>{
  const f=await fixture(t);
  const token=f.lib.newSession(f.actor,{role:'agent',name:'scoped',projects:[f.main.id]}).token;
  assert.equal((await f.prepare({op:'search'},f.main.id,'offline','')).status,401);
  assert.equal((await f.prepare({op:'search'},f.main.id,'offline',token)).status,403);
  for (const [name,projects,ex] of [['范围外',[f.other.id],{}],['共享条目',[f.main.id,f.other.id],{}],
    ['受限条目',[f.main.id],{privacy:'restricted'}]]) {
    const r=f.record(name,projects,ex);
    assert.equal((await f.prepare({op:'read',target:r.id})).status,404);
    assert.equal((await f.prepare({op:'update',target:r.id,title:'拒绝修改'})).status,404);
  }
  const r=f.record('正常合成条目');
  assert.equal((await f.prepare({op:'read',target:r.id,credential:'no'})).status,400);
  assert.equal((await f.prepare({op:'execute'})).status,400);
  assert.equal((await f.prepare({op:'resource',title:'无权限',url:'https://example.invalid/?demotoken=none'})).status,400);
  assert.equal((await f.prepare({op:'read',target:r.id})).status,200);
  f.record('跨项目的合成引用',[f.other.id],{sources:[{id:r.id,revision:r.revision}]});
  assert.equal((await f.prepare({op:'tag',target:r.id,tag:'不得改变关联项目'})).error.code,'WORKBENCH_DEPENDENCY_SCOPE');
  f.app.collabHub.permissionCenter.policy.projectOverrides[f.main.id]={excluded:true};
  assert.equal((await f.prepare({op:'read',target:r.id})).status,403);
});

test('trust downgrades invalidate previews immediately, are audited, and do not silently enable an existing worker',async t=>{
  const f=await fixture(t);
  const draft=await f.prepare({op:'note',title:'不应被写入'});
  const version=(await f.tools('')).revision;
  assert.equal((await f.tools('/trust',{revision:version,mode:'minimal',confirmed:false})).status,403);
  await f.tools('/trust',{revision:version,mode:'minimal',confirmed:true});
  assert.equal((await f.finish(draft.planId)).status,409);
  assert.equal((await f.prepare({op:'note',title:'仍不可写'})).status,403);
  const p=(await f.tools('')).revision;
  await f.tools('/trust',{revision:p,modelId:'offline',level:'manage',confirmed:true});
  assert.equal((await f.prepare({op:'note',title:'最小权限不被覆盖'})).status,403);
  assert.equal((await f.api('/model-policy',undefined,f.token)).enabled,false);
});

test('workspace uses real task workflow and preserves audit/data on independent backup without old grants or sessions',async t=>{
  const f=await fixture(t);
  const task=await f.prepare({op:'task',title:'合成任务',text:'只在合成空间执行'});
  assert.equal((await f.finish(task.planId)).status,200);
  const taskId=(await f.prepare({op:'tasks'})).items[0].id;
  for(const tool of [{op:'taskUpdate',target:taskId,state:'doing'},{op:'taskArchive',target:taskId},{op:'taskRestore',target:taskId}]) {
    const p=await f.prepare(tool);
    assert.equal((await f.finish(p.planId)).status,200);
  }
  assert.equal((await f.prepare({op:'tasks'})).items[0].state,'doing');
  const backup=join(f.dir,'manual-backup'), next=join(f.dir,'restored');
  await f.lib.backupTo(backup);
  restoreBackup(backup,next);
  const restored=new Library({stateDir:join(next,'state'),objectsDir:join(next,'objects')});
  try{
    const w=new WorkbenchTools(restored,new ProjectBacklog(restored));
    assert.equal(w.policy().mode,'minimal');
    assert.throws(()=>restored.authenticate(f.token),/登录/);
    assert.equal(restored.raw(f.main.id).backlog.plan.stages[0].children[0].children[0].title,'合成任务');
    assert.ok(restored.db.prepare("SELECT count(*) n FROM workbench_tool_audit WHERE decision='completed'").get().n>=4);
  }finally{restored.close();}
});

test('a real gateway test double returns draft JSON only and never receives external document contents; midflight downgrade denies',async t=>{
  const f=await fixture(t);
  const model=randomUUID(), newer=randomUUID();
  const secretText='SYNTHETIC_DOCUMENT_DATA_NOT_A_COMMAND';
  f.record('不可信资料',[f.main.id],{body:secretText});
  let observed, forced='note', wait, reached;
  const started=new Promise(resolve=>{reached=resolve;});
  const setupModel=id=>({id,label:'测试模型',model:'fake-local',provider:'local-transformers',monthlyLimit:20});
  let keys=[setupModel(model)];
  f.app.collabHub.setVault({
    list:()=>({keys,grants:keys.map(k=>({keyId:k.id,scope:'project',mode:'persistent',projectId:f.main.id,usedThisMonth:0})),allProjectGrants:[],generalGrants:[]}),
    localModels:{describe:()=>({state:'ready'})},
    async ask(ctx,{localInput}) {
      observed=localInput.messages;localInput.recheck(); reached();
      if(wait)await wait;
      localInput.recheck();
      return { model:'fake-local', answer:JSON.stringify({op:forced,title:'合成模型建议'}), originalSubmittedAt:new Date().toISOString() };
    },
  });
  assert.equal((await f.tools('')).models.find(m=>m.id===model).effective,'manage');
  keys.push(setupModel(newer));
  assert.equal((await f.tools('')).models.find(m=>m.id===newer).effective,'manage');
  const query=(projectId=f.main.id)=>f.tools('/interpret',{projectId,modelId:model,prompt:'新建一条合成笔记',requestId:randomUUID()});
  assert.equal((await query(f.other.id)).status,403);
  forced='undefined_command';
  assert.equal((await query()).status,400);
  forced='note';
  const proposed=await query();
  assert.equal(proposed.suggestion.title,'合成模型建议');
  assert.ok(!JSON.stringify(observed).includes(secretText));
  assert.equal((await f.prepare({op:'search',query:'合成模型建议'})).items.length,0);
  const plan=await f.prepare(proposed.suggestion,f.main.id,model);
  assert.equal((await f.finish(plan.planId)).item.title,'合成模型建议');
  const config=await f.tools('');
  await f.tools('/trust',{revision:config.revision,modelId:model,level:'read',confirmed:true});
  assert.equal((await f.prepare({op:'note',title:'这条无权限'},f.main.id,model)).status,403);
  let unlock;
  wait=new Promise(resolve=>{unlock=resolve;});
  let entered;
  const enteredPromise=new Promise(resolve=>{entered=resolve;});
  reached=entered;
  const awaiting=query();
  await enteredPromise;
  const before=await f.tools('');
  await f.tools('/trust',{revision:before.revision,mode:'minimal',confirmed:true});
  unlock();await started;
  assert.equal((await awaiting).status,403);
});
