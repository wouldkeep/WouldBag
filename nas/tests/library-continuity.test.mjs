import test from 'node:test';import assert from 'node:assert/strict';
import * as fs from 'node:fs';import {join,resolve} from 'node:path';import {tmpdir} from 'node:os';import {spawn} from 'node:child_process';import {createInterface} from 'node:readline';import {createHash} from 'node:crypto';
import {Library as G01Library,restoreBackup as restoreG01Backup} from './fixtures/g01/core.mjs';
import {DatabaseSync} from 'node:sqlite';import {Library} from '../core.mjs';import {rootLayout,atomicJSON,planMove,copyVerified} from '../local-storage.mjs';import {inspectLibrary,LibraryChoices} from '../library-continuity.mjs';
const actor={id:'synthetic-owner',role:'owner'},temp=join(tmpdir(),'wouldbag-continuity-tests');fs.mkdirSync(temp,{recursive:true});
function fixture(LibraryClass=Library){const dir=fs.mkdtempSync(join(temp,'continuity-'));const bootstrap=join(dir,'Windows_0.2.1_RC1_READY','wouldbag-candidate-data','local-workspace'),root=join(bootstrap,'library');fs.mkdirSync(root,{recursive:true});atomicJSON(join(root,'.wouldbag-local-library'),{format:'wouldbag-local-library',version:1});const lib=new LibraryClass(rootLayout(root));lib.initialize('Synthetic continuity','synthetic-password-12345');const project=lib.create(actor,{title:'Synthetic project',kind:'project'}),asset=lib.putAsset(actor,Buffer.from('synthetic original'),'synthetic.txt'),record=lib.create(actor,{title:'Synthetic resource',kind:'resource',body:'synthetic',assets:[asset.hash],projectIds:[project.id]}),note=lib.create(actor,{title:'Synthetic note',kind:'note',sources:[{id:record.id,revision:record.revision}],projectIds:[project.id]});lib.edit(actor,record.id,record.revision,{title:'Synthetic resource revision 2'});lib.close();return {dir,bootstrap,root,project,record,note,close(){fs.rmSync(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50});}};}
function runtime(bootstrap){
 const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning',resolve('nas/windows-runtime.mjs'),bootstrap],{
  stdio:['pipe','pipe','pipe'],windowsHide:true,
 });
 const pending=[];
 let failure,closing,stderr='';
 const reader=createInterface({input:child.stdout});
 const fail=error=>{
  failure=error;
  for(const request of pending.splice(0))request.reject(error);
 };
 child.stderr.setEncoding('utf8');
 child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-3000);});
 const exited=new Promise(resolve=>{
  child.once('error',fail);
  child.once('close',code=>{
   fail(new Error('Synthetic WouldBag process closed ('+code+'): '+stderr));
   reader.close();
   resolve();
  });
 });
 child.stdin.on('error',fail);
 reader.on('line',line=>{
  const request=pending.shift();
  if(!request)return;
  try{const reply=JSON.parse(line);reply.ok?request.resolve(reply.result):request.reject(new Error(reply.error));}
  catch(e){request.reject(e);}
 });
 return {
  call(op,args={}){
   if(failure)return Promise.reject(failure);
   return new Promise((resolve,reject)=>{
    pending.push({resolve,reject});
    child.stdin.write(JSON.stringify({op,args})+'\n');
   });
  },
  close(){
   if(!closing){
    child.stdin.end();
    const timeout=setTimeout(()=>child.kill(),5000);
    closing=exited.finally(()=>clearTimeout(timeout));
   }
   return closing;
  },
 };
}

test('metadata-only discovery counts the entire schema-2 library and preserves original bytes and associations',()=>{const f=fixture();try{const db=join(f.root,'state/library.sqlite'),before=fs.readFileSync(db),i=inspectLibrary(f.bootstrap);assert.equal(i.allLive,3);assert.equal(i.kinds.project,1);assert.equal(i.assetsPresent,1);assert.equal(i.associations,2);assert.equal(i.revisions,5);assert(before.equals(fs.readFileSync(db)));const choices=new LibraryChoices(join(f.dir,'Windows_0.2.2_RC2_READY/wouldbag-candidate-data/local-workspace'));const found=choices.discover('synthetic-other-root');assert.equal(found.length,1);assert.equal(choices.fromDiscovered(found[0].id).root,f.root);assert.throws(()=>choices.fromDiscovered('stale'));}finally{f.close();}});
test('future schema and unrelated directories are refused without migration or overwrite; stale plans are rejected',()=>{const f=fixture();try{const choices=new LibraryChoices(f.bootstrap),p=choices.plan(f.bootstrap);choices.plans.get(p.id).expires=0;assert.throws(()=>choices.get(p.id));const db=new DatabaseSync(join(f.root,'state/library.sqlite'));db.exec('PRAGMA user_version=99');db.close();const bytes=fs.readFileSync(join(f.root,'state/library.sqlite'));assert.throws(()=>inspectLibrary(f.root),/schema 2/);assert(bytes.equals(fs.readFileSync(join(f.root,'state/library.sqlite'))));assert.throws(()=>inspectLibrary(f.dir));}finally{f.close();}});
test('explicit open retains IDs, all versions, attachments and links, persists only its own pointer, and permits old-code rollback via pre-upgrade backup',async()=>{const f=fixture(G01Library),own=join(f.dir,'Windows_0.2.2_RC2_READY/wouldbag-candidate-data/local-workspace'),app=runtime(own);try{const before=new G01Library(rootLayout(f.root)),backup=join(f.dir,'pre-upgrade-backup');await before.backupTo(backup);before.close();const initial=await app.call('start'),plan=await app.call('library.open.plan',{selection:f.bootstrap});await assert.rejects(app.call('library.open.commit',{id:plan.id}),/备份/);assert(!fs.existsSync(join(own,'local-root.json')));const opened=await app.call('library.open.commit',{id:plan.id,backupConfirmed:true,closedConfirmed:true});assert.equal(opened.root,f.root);assert.equal(opened.openedExisting,true);assert.equal(inspectLibrary(own).allLive,3);assert.equal(inspectLibrary(own).associations,2);assert(fs.existsSync(join(initial.root,'.wouldbag-local-library')));assert(!fs.existsSync(join(f.bootstrap,'local-root.json')));await app.close();assert.throws(()=>new G01Library(rootLayout(f.root)),e=>e.code==='FUTURE_DATABASE');const rollback=join(f.dir,'rollback-library');restoreG01Backup(backup,rollback);const library=new G01Library(rootLayout(rollback));try{assert.equal(library.raw(f.record.id).revision,2);assert.deepEqual(library.raw(f.record.id).projectIds,[f.project.id]);assert.equal(library.raw(f.note.id).sources[0].id,f.record.id);assert.equal(library.db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n,5);}finally{library.close();}const restarted=runtime(own);try{assert.equal((await restarted.call('start')).root,f.root);}finally{await restarted.close();}}finally{await app.close();f.close();}});
test('failed target startup rolls back to the previous empty library and leaves existing records intact',async()=>{const f=fixture(),own=join(f.dir,'Windows_0.2.2_RC2_READY/wouldbag-candidate-data/local-workspace'),app=runtime(own);try{const initial=await app.call('start'),plan=await app.call('library.open.plan',{selection:f.bootstrap});fs.writeFileSync(join(f.root,'settings.json'),'{synthetic invalid settings');const value=await app.call('library.open.commit',{id:plan.id,backupConfirmed:true,closedConfirmed:true});assert(value.rolledBack);assert.equal(value.root,initial.root);assert(!fs.existsSync(join(own,'local-root.json')));assert.equal(inspectLibrary(f.root).allLive,3);}finally{await app.close();f.close();}});
test('transient root lock metadata is excluded from verified migration snapshots',()=>{const f=fixture();try{fs.writeFileSync(join(f.root,'.wouldbag-open.lock'),'');const target=join(f.dir,'empty-target');fs.mkdirSync(target);fs.writeFileSync(join(target,'.wouldbag-open.lock'),'');const plan=planMove(f.root,target);assert(!plan.files.some(x=>x.path==='.wouldbag-open.lock'));copyVerified(plan);assert.equal(inspectLibrary(f.root).allLive,3);assert.equal(fs.readFileSync(join(target,'.wouldbag-local-library'),'utf8'),fs.readFileSync(join(f.root,'.wouldbag-local-library'),'utf8'));}finally{f.close();}});
test('custom roots are resolved only through the selected old bootstrap, preserving the legacy lock owner',()=>{const f=fixture();try{const custom=join(f.dir,'custom-library');copyVerified(planMove(f.root,custom));atomicJSON(join(f.bootstrap,'local-root.json'),{root:custom});assert.equal(inspectLibrary(f.bootstrap).root,custom);assert.equal(inspectLibrary(f.bootstrap).bootstrap,f.bootstrap);assert.throws(()=>inspectLibrary(custom),/local-workspace/);}finally{f.close();}});
test('missing original blocks confirmed open and never changes current pointer or imports a duplicate',async()=>{const f=fixture(),own=join(f.dir,'Windows_0.2.2_RC2_READY/wouldbag-candidate-data/local-workspace'),app=runtime(own);try{const initial=await app.call('start');for(const file of fs.readdirSync(join(f.root,'objects')))fs.unlinkSync(join(f.root,'objects',file));const plan=await app.call('library.open.plan',{selection:f.bootstrap});assert.equal(plan.missingAssets,1);await assert.rejects(app.call('library.open.commit',{id:plan.id,backupConfirmed:true,closedConfirmed:true}),/附件/);assert.equal((await app.call('connection')).root,initial.root);assert(!fs.existsSync(join(own,'local-root.json')));assert.equal(inspectLibrary(f.bootstrap).allLive,3);}finally{await app.close();f.close();}});
