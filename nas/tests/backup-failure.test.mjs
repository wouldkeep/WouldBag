import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Library, restoreBackup, verifyBackup } from '../core.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(join(tmpdir(),'wouldbag-snapshot-'));
  const library=new Library({stateDir:join(root,'source','state'),objectsDir:join(root,'source','objects')});
  t.after(()=>{library.close();fs.rmSync(root,{recursive:true,force:true});});
  const owner={id:'backup-fixture-owner',role:'owner'};
  const bytes=Buffer.from('Synthetic backup original');
  const asset=library.putAsset(owner,bytes,'original.txt','text/plain');
  const record=library.create(owner,{title:'Synthetic snapshot',body:'Unchanged fixture',assets:[asset.hash]});
  return {root,library,bytes,asset,record};
}

test('missing originals leave the backup destination free for a retry',async t=>{
  const {root,library,bytes,asset}=fixture(t);
  const destination=join(root,'backup'), original=join(library.objectsDir,asset.hash);
  fs.unlinkSync(original);
  await assert.rejects(library.backupTo(destination),{code:'ENOENT'});
  assert.deepEqual(fs.readdirSync(root),['source']);
  fs.writeFileSync(original,bytes);
  await library.backupTo(destination);
  assert.equal(verifyBackup(destination).format,'WOULDBAG_BACKUP_V1');
});

test('failed restore copy removes its staging and can retry the same destination',async t=>{
  const {root,library,bytes,asset,record}=fixture(t);
  const backup=join(root,'backup'), destination=join(root,'restored');
  await library.backupTo(backup);
  const original=join(backup,'objects',asset.hash);
  const open=fs.openSync;
  let sourceReads=0;
  const replacement=t.mock.method(fs,'openSync',(path,...options)=>{
    // Backup verification opens the original twice. Interrupt the later restore copy.
    if(path===original&&++sourceReads===3)fs.unlinkSync(original);
    return open(path,...options);
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>restoreBackup(backup,destination),{code:'ENOENT'}); }
  finally { replacement.mock.restore();syncBuiltinESMExports(); }
  assert.equal(sourceReads,3);
  assert.deepEqual(fs.readdirSync(root),['backup','source']);
  fs.writeFileSync(original,bytes);
  restoreBackup(backup,destination);
  const restored=new Library({stateDir:join(destination,'state'),objectsDir:join(destination,'objects')});
  try { assert.equal(restored.raw(record.id).body,'Unchanged fixture'); }
  finally { restored.close(); }
  assert.deepEqual(fs.readFileSync(join(destination,'objects',asset.hash)),bytes);
});

test('concurrent backups publish only one complete snapshot at a shared destination',async t=>{
  const {root,library}=fixture(t);
  const destination=join(root,'backup');
  const outcomes=await Promise.allSettled([library.backupTo(destination),library.backupTo(destination)]);
  assert.equal(outcomes.filter(outcome=>outcome.status==='fulfilled').length,1);
  assert.equal(outcomes.find(outcome=>outcome.status==='rejected').reason.code,'BACKUP_EXISTS');
  assert.deepEqual(fs.readdirSync(root),['backup','source']);
  verifyBackup(destination);
});

test('a destination created while a backup runs remains untouched',async t=>{
  const {root,library}=fixture(t);
  const destination=join(root,'backup');
  const creating=library.backupTo(destination);
  fs.mkdirSync(destination);
  const foreign=join(destination,'foreign.txt');
  fs.writeFileSync(foreign,'another process');
  await assert.rejects(creating,{code:'BACKUP_EXISTS'});
  assert.deepEqual(fs.readdirSync(root),['backup','source']);
  assert.deepEqual(fs.readdirSync(destination),['foreign.txt']);
  assert.equal(fs.readFileSync(foreign,'utf8'),'another process');
});

test('failure publishing the completion marker rolls back published restore files',async t=>{
  const {root,library}=fixture(t);
  const backup=join(root,'backup'), destination=join(root,'restored');
  await library.backupTo(backup);
  const rename=fs.renameSync;
  const replacement=t.mock.method(fs,'renameSync',(source,target)=>{
    if(target===join(destination,'.wouldbag-local-library')){
      assert(fs.existsSync(join(destination,'state','library.sqlite')));
      assert(fs.existsSync(join(destination,'objects')));
      throw Object.assign(Error('simulated publish failure'),{code:'EIO'});
    }
    return rename(source,target);
  });
  syncBuiltinESMExports();
  try { assert.throws(()=>restoreBackup(backup,destination),{code:'EIO'}); }
  finally { replacement.mock.restore();syncBuiltinESMExports(); }
  assert.deepEqual(fs.readdirSync(root),['backup','source']);
  assert.equal(restoreBackup(backup,destination).restored,true);
  assert.throws(()=>restoreBackup(backup,destination),{code:'RESTORE_EXISTS'});
  assert(fs.existsSync(join(destination,'.wouldbag-local-library')));
});
