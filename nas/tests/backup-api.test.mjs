import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createApp } from '../server.mjs';
import { verifyBackup, restoreBackup, Library } from '../core.mjs';

test('only owner can trigger a recoverable backup; concurrent requests cannot overlap', async()=>{
  const root=resolve(process.env.WOULDBAG_TEST_ROOT||'.runtime/fixtures');mkdirSync(root,{recursive:true});
  const dir=mkdtempSync(join(root,'backup-api-')), backupRoot=join(dir,'backups');
  const app=createApp({stateDir:join(dir,'state'),objectsDir:join(dir,'objects'),backupRoot,host:'127.0.0.1',port:0});
  app.lib.initialize('owner','synthetic-password');
  const owner={id:'fixture-owner',role:'owner'};
  const project=app.lib.create(owner,{kind:'project',type:'project',title:'备份测试项目'});
  const asset=app.lib.putAsset(owner,Buffer.from('backup fixture'),'fixture.txt');
  const source=app.lib.create(owner,{title:'原件',body:'可定位的原件正文',assets:[asset.hash],projectIds:[project.id]});
  const note=app.lib.create(owner,{title:'引用笔记',body:'第一版',sources:[{id:source.id,revision:1,paragraph:1}],projectIds:[project.id]});
  app.lib.edit(owner,note.id,1,{body:'第二版'});
  const token=app.lib.login('owner','synthetic-password').token;
  const agent=app.lib.newSession(owner,{role:'agent',name:'fixture',projects:[project.id]}).token;
  const address=await app.start(), base='http://127.0.0.1:'+address.port;
  const call=t=>fetch(base+'/api/v1/backups',{method:'POST',headers:{'X-Wouldbag-Client':'1','Content-Type':'application/json',...(t?{Authorization:'Bearer '+t}:{})},body:'{}'});
  try{
    assert.equal((await call()).status,401);assert.equal((await call(agent)).status,403);
    const original=app.lib.backupTo.bind(app.lib);let release,entered;
    const hold=new Promise(ok=>{release=ok}),started=new Promise(ok=>{entered=ok});
    app.lib.backupTo=async (destination,options)=>{entered();await hold;return original(destination,options);};
    const first=call(token);await started;const second=await call(token);release();
    const responses=[await first,second];
    assert.deepEqual(responses.map(r=>r.status).sort(),[201,409]);
    const result=await responses.find(r=>r.status===201).json();assert.equal(result.independentCopyVerified,false);assert.equal(result.restoreChecked,true);
    const point=join(backupRoot,result.snapshot), manifest=verifyBackup(point);assert.equal(manifest.instanceId,app.lib.setting('instanceId'));
    assert.equal(manifest.createdAt.replaceAll(':','-').replaceAll('.','-'),result.snapshot);
    assert.equal(readdirSync(backupRoot).filter(p=>/^\d{4}-\d{2}-\d{2}T/.test(p)).length,1);
    const destination=join(dir,'independent-restore');restoreBackup(point,destination);
    const restored=new Library({stateDir:join(destination,'state'),objectsDir:join(destination,'objects')});
    try{assert.equal(restored.raw(note.id).body,'第二版');assert.equal(restored.raw(note.id,1).body,'第一版');assert.equal(restored.raw(note.id).sources[0].id,source.id);assert.equal(restored.raw(note.id).projectIds[0],project.id);assert.equal(restored.asset(owner,asset.hash).bytes.toString(),'backup fixture');}finally{restored.close();}
  }finally{await app.stop();}
});
