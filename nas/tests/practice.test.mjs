import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createApp} from '../server.mjs';
import {sha} from '../core.mjs';
import {practiceFile} from '../web/practice-model.mjs';

const pw='Synthetic secret for this test only';
async function run(t,{localPreview=true,setupToken}={}){
 const dir=mkdtempSync(join(tmpdir(),'wb-practice-smoke-'));
 const app=createApp({host:'127.0.0.1',port:0,localPreview,setupToken,stateDir:join(dir,'state'),objectsDir:join(dir,'objects'),backupRoot:join(dir,'backup')});
 t.after(async()=>{await app.stop();rmSync(dir,{recursive:true,force:true});});
 await app.start();
 const root='http://127.0.0.1:'+app.server.address().port+'/api/v1';
 const api=async(url,input,token)=>{
  const r=await fetch(root+url,{headers:{'X-Wouldbag-Client':'1','Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
   ...(input===undefined?{}:{method:'POST',body:JSON.stringify(input)})});
  return {status:r.status,body:await r.json()};
 };
 const setup=data=>api('/setup',{name:'synthetic',password:pw,...data});
 const login=async()=>(await api('/login',{name:'synthetic',password:pw})).body.token;
 return {api,setup,login,app};
}

test('explicit practice creates one private project, exactly one import, a scoped search, and a linked note',async t=>{
 const {api,setup,login,app}=await run(t);
 assert.equal((await api('/health')).body.setupRequiresToken,false);
 assert.equal((await setup()).status,201);
 const token=await login(),actor=app.lib.authenticate(token);
 const practice=input=>api('/welcome/practice',input,token);
 const old=app.lib.create(actor,{kind:'note',title:'unrelated synthetic entry',body:practiceFile.keyword});
 assert.equal((await api('/welcome/practice')).status,401);
 assert.equal((await practice()).body.step,'project');
 assert.equal(app.lib.search(actor).length,1);
 assert.equal((await practice({step:'note',title:'wrong order',body:'no'})).status,409);
 assert.equal((await practice({step:'project',title:'',body:'empty title'})).status,400);
 const first=await practice({step:'project',title:'我的合成练习',body:'在正文写目标'});
 assert.equal(first.body.step,'import');
 const project=first.body.project.id;
 assert.equal((await practice({step:'project',title:'重复点击',body:'ignored'})).body.project.id,project);
 const spec={step:'import',name:practiceFile.name,digest:sha(new TextEncoder().encode(practiceFile.text))};
 assert.equal((await practice({...spec,digest:'bad'})).status,422);
 assert.equal((await practice({...spec,name:'wouldbag-practice (1).txt'})).status,422);
 assert.equal((await practice({...spec,projectId:old.id})).status,400);
 const received=(await practice(spec)).body;
 assert.equal(received.step,'search');
 assert.equal((await practice(spec)).body.resource.id,received.resource.id);
 assert.equal((await practice({step:'search',query:'不存在的另一条'})).body.match,false);
 assert.equal((await practice({step:'note',title:'越过搜索',body:'no'})).status,409);
 const found=(await practice({step:'search',query:practiceFile.keyword})).body;
 assert.equal(found.match,true);
 assert.equal(found.step,'note');
 assert.equal((await practice({step:'note',title:'bad scope',body:'no',projectIds:[old.id]})).status,400);
 const done=(await practice({step:'note',title:'我的观察',body:'全是合成数据'})).body;
 assert.equal(done.step,'done');
 const actual=app.lib.get(actor,done.note.id);
 assert.equal(actual.privacy,'private');
 assert.deepEqual(actual.projectIds,[project]);
 assert.deepEqual(actual.sources,[{id:received.resource.id,revision:1,page:null,paragraph:null}]);
 assert.equal((await practice({step:'note',title:'不应覆盖',body:'no'})).body.note.id,done.note.id);
 assert.equal(app.lib.get(actor,old.id).revision,1);
 assert.equal(app.lib.search(actor).length,4);
 assert.equal(app.lib.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
 assert.equal((await api('/welcome/practice',undefined,await login())).body.note.id,done.note.id);
});

test('practice is owner-only and presents an unavailable state without replacing removed records',async t=>{
 const {api,setup,login,app}=await run(t);
 await setup();const token=await login(),actor=app.lib.authenticate(token);
 const state=(await api('/welcome/practice',{step:'project',title:'test',body:'fixture'},token)).body;
 const p=state.project;
 const agent=app.lib.newSession(actor,{role:'agent',name:'test',projects:[p.id]}).token;
 assert.equal((await api('/welcome/practice',undefined,agent)).status,403);
 app.lib.trash(actor,p.id,p.revision);
 assert.equal((await api('/welcome/practice',undefined,token)).body.step,'unavailable');
 assert.equal((await api('/welcome/practice',{step:'project',title:'not allowed',body:'no'},token)).status,409);
 assert.equal(app.lib.search(actor,{trash:true}).length,1);
});

test('a required deployment code remains required; non-preview deployment cannot access practice',async t=>{
 const {api,setup,login}=await run(t,{setupToken:'synthetic-must-be-provided',localPreview:false});
 assert.equal((await api('/health')).body.setupRequiresToken,true);
 assert.equal((await setup()).status,403);
 assert.equal((await setup({setupToken:'synthetic-must-be-provided'})).status,201);
 assert.equal((await api('/welcome/practice',undefined,await login())).status,404);
});
