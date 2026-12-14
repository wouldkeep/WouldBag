import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { Library } from '../core.mjs';

const password='a synthetic password only';
async function open(t,{preExisting=false,type='preview'}={}){
 const root=mkdtempSync(join(tmpdir(),'wb-guided-'));
 const opts={stateDir:join(root,'state'),objectsDir:join(root,'obj'),backupRoot:join(root,'backup'),host:'127.0.0.1',port:0,localPreview:type==='preview'};
 if(preExisting){const previous=new Library(opts);previous.initialize('synthetic',password);previous.close();}
 const app=createApp(opts);await app.start();
 t.after(async()=>{await app.stop();rmSync(root,{recursive:true,force:true});});
 const url='http://127.0.0.1:'+app.server.address().port+'/api/v1';
 const api=async(path,body,token)=>{
  const r=await fetch(url+path,{headers:{'Content-Type':'application/json','X-Wouldbag-Client':'1',...(token?{Authorization:'Bearer '+token}:{})},
   ...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});
  return {status:r.status,body:await r.json()};
 };
 if(!preExisting)assert.equal((await api('/setup',{name:'synthetic',password})).status,201);
 const token=(await api('/login',{name:'synthetic',password})).body.token;
 return {app,api,token,actor:app.lib.authenticate(token)};
}

test('guided welcome is opt-in for existing libraries and stored per owner and recovery generation',async t=>{
 const f=await open(t,{preExisting:true});
 const {api,token,app}=f;
 assert.equal((await api('/welcome/guide',undefined,token)).body.progress,null);
 assert.equal((await api('/welcome/guide')).status,401);
 const p=app.lib.create(f.actor,{kind:'project',type:'project',title:'Only synthetic project'});
 const att=app.lib.newSession(f.actor,{role:'agent',name:'synthetic agent',projects:[p.id]}).token;
 assert.equal((await api('/welcome/example',{},att)).status,403);
 const pos={module:'notes',step:2,phase:'paused'};
 assert.deepEqual((await api('/welcome/guide',pos,token)).body.progress,pos);
 assert.equal((await api('/welcome/guide',{...pos,step:999},token)).status,400);
 assert.equal((await api('/welcome/guide',{...pos,request:'external'},token)).status,400);
 assert.deepEqual((await api('/welcome/guide',undefined,token)).body.progress,pos);
});

test('new library auto starts, creates exactly one real sample set with markdown, version history and a task, no paid model or unrelated writes',async t=>{
 const {api,token,app,actor}=await open(t);
 assert.deepEqual((await api('/welcome/guide',undefined,token)).body.progress,{phase:'ready',module:'desk',step:0});
 assert.equal((await api('/welcome/example',undefined,token)).body.example,null);
 assert.equal(app.lib.search(actor).length,0);
 assert.equal((await api('/welcome/example',{use:'arbitrary input'},token)).status,400);
 app.lib.rules(actor,{autoSummary:true,archiveDeprecated:false});
 const unrelated=app.lib.create(actor,{kind:'note',title:'Protected synthetic existing note',body:'does not change'});
 const [a,b]=await Promise.all([api('/welcome/example',{},token),api('/welcome/example',{},token)]);
 assert.equal(a.status,200,JSON.stringify(a.body));
 const ids=a.body.example;assert.ok(ids);
 assert.deepEqual(b.body.example,ids);
 const all=app.lib.search(actor);assert.equal(all.length,4);
 assert.equal(app.lib.get(actor,ids.noteId).revision,2);
 assert.equal(app.lib.get(actor,ids.noteId).sources[0].id,ids.resourceId);
 const src=app.lib.get(actor,ids.resourceId);
 assert.match(Buffer.from(app.lib.asset(actor,src.assets[0]).bytes).toString(),/合成/);
 const proj=app.lib.get(actor,ids.projectId);
 assert.equal(proj.backlog.plan.stages[0].children[0].children[0].id,ids.taskId);
 const ws=await api('/workbench-tools/prepare',{projectId:ids.projectId,modelId:'offline',tool:{op:'tasks'}},token);
 assert.equal(ws.body.items[0].id,ids.taskId);
 assert.equal((await api('/model-policy',undefined,token)).body.enabled,false);
 assert.equal(app.lib.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
 assert.equal(app.lib.get(actor,unrelated.id).revision,1);
 app.lib.trash(actor,ids.resourceId,src.revision);
 assert.equal((await api('/welcome/example',{},token)).body.unavailable,true);
 assert.equal(app.lib.search(actor,{trash:true}).length,1);
 const paused={module:'backup',step:1,phase:'paused'};
 await api('/welcome/guide',paused,token);
 const freshToken=(await api('/login',{name:'synthetic',password})).body.token;
 assert.deepEqual((await api('/welcome/guide',undefined,freshToken)).body.progress,paused);
});

test('source NAS mode does not expose demo or tutorial endpoints',async t=>{
 const {api,token}=await open(t,{type:'not-preview'});
 assert.equal((await api('/welcome/guide',undefined,token)).status,404);
 assert.equal((await api('/welcome/example',{},token)).status,404);
});
