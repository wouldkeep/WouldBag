import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { entryFileLocation } from '../asset-download.mjs';
import { documentFileMatcher } from '../web/document-file-names.mjs';

test('file mentions preserve exact Unicode names, compound extensions and surrounding prose', () => {
  const pattern = documentFileMatcher(['合成 记录.csv', 'A1_(B2)+v2.csv', '目录.json', 'notes.v2.json.bak']);
  const value = '请查合成 记录.csv和A1_(B2)+v2.csv，《待入库原件.pdf》，missing_5.json。另有目录.json.bak和notes.v2.json.bak。';
  assert.deepEqual([...value.matchAll(pattern)].map(match => match[0]),
    ['合成 记录.csv', 'A1_(B2)+v2.csv', '待入库原件.pdf', 'missing_5.json', 'notes.v2.json.bak']);
});

test('file-name lookup prefers the source project, distinguishes different bytes and filters inaccessible originals', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-file-links-'));
  const app = createApp({ stateDir: join(root, 'state'), objectsDir: join(root, 'objects'), host:'127.0.0.1', port:0 });
  t.after(async () => { await app.stop(); rmSync(root, { recursive:true, force:true }); });
  const { port } = await app.start();
  app.lib.initialize('file-name-fixture', 'isolated fixture password');
  const token = app.lib.login('file-name-fixture', 'isolated fixture password').token;
  const owner = app.lib.authenticate(token);
  const ours = app.lib.create(owner, { kind:'project', title:'来源项目' });
  const elsewhere = app.lib.create(owner, { kind:'project', title:'其他项目' });
  const source = app.lib.create(owner, { kind:'note', title:'来源正文', body:'已记录 evidence.json。', projectIds:[ours.id] });
  const store = (name, text, project, title) => {
    const { hash } = app.lib.putAsset(owner, Buffer.from(text), name);
    return app.lib.create(owner, { kind:'resource', title, projectIds:[project.id], assets:[hash] });
  };
  const first = store('evidence.json', '1', ours, '本项目版本一');
  const second = store('evidence.json', '2', ours, '本项目版本二');
  store('evidence.json', '1', ours, '同一原件的别名记录');
  store('evidence.json', '3', elsewhere, '其他项目的同名资料');
  const outside = store('shared number.json', '{}', elsewhere, '可关联的库内资料');

  function request(path, auth, body) {
    return fetch(`http://127.0.0.1:${port}/api/v1/entries/${source.id}${path}`, { method:body?'POST':'GET',
      headers:{ Authorization:`Bearer ${auth}`, 'X-Wouldbag-Client':'1', 'Content-Type':'application/json' }, body:body?JSON.stringify(body):undefined });
  }
  const lookup = (name, auth=token) => request('/markdown-link', auth, { kind:'name', revision:source.revision, path:name });
  const response = await lookup('EVIDENCE.JSON');
  assert.equal(response.status, 200);
  assert.deepEqual(new Set((await response.json()).candidates.map(row => row.hash)), new Set([first.assets[0], second.assets[0]]));
  assert.equal((await (await lookup('shared number.json')).json()).candidates[0].entryId, outside.id);
  assert.equal((await lookup('C:/shared number.json')).status, 400);
  assert.equal((await lookup('missing.json')).status, 404);
  const agent = app.lib.newSession(owner, { name:'file fixture agent', role:'agent', projects:[ours.id] }).token;
  const { names } = await (await request('/document-file-names?revision=1', agent)).json();
  assert.deepEqual(names, ['evidence.json']);
  assert.equal((await lookup('shared number.json', agent)).status, 404);

  const alternate = app.lib.putAsset(owner, Buffer.from('second attachment'), 'secondary.csv');
  const withTwo = app.lib.create(owner,{kind:'resource',title:'多附件资料',projectIds:[ours.id],
    assets:[first.assets[0],alternate.hash]});
  const originalReference = app.lib.create(owner,{kind:'resource',title:'原处关联',projectIds:[ours.id],
    provenance:{originalName:'点位.md',localOriginal:{size:5}}});
  const ref = (await (await lookup('点位.md')).json()).candidates[0];
  assert.equal(ref.entryId,originalReference.id);
  assert.equal(ref.hash,null);
  const explicit = await request('/markdown-link',token,{revision:source.revision,path:'secondary.csv'});
  assert.equal(explicit.status,200);
  assert.equal((await explicit.json()).hash,alternate.hash);
  const target={id:withTwo.id,revision:withTwo.revision};
  const choices=entryFileLocation(app.lib,owner,target).choices;
  assert.deepEqual(choices.map(item=>item.name),['evidence.json','secondary.csv']);
  assert.deepEqual(entryFileLocation(app.lib,owner,{...target,name:'secondary.CSV'}),
    {kind:'file',path:join(root,'objects',alternate.hash)});
  assert.throws(()=>entryFileLocation(app.lib,owner,{...target,hash:outside.assets[0]}),/未关联/);
  assert.throws(()=>entryFileLocation(app.lib,app.lib.authenticate(agent),target),/不能定位/);
  const referenced={id:ref.entryId,revision:ref.revision};
  assert.deepEqual(entryFileLocation(app.lib,owner,referenced,{
    reference:(id,revision)=>{assert.deepEqual({id,revision},referenced);return {path:join(root,'点位.md')};},
  }),{kind:'file',path:join(root,'点位.md')});
});
