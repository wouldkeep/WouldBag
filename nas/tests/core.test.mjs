import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { Library, verifyBackup, restoreBackup, sha } from '../core.mjs';
import { createApp } from '../server.mjs';
import { planMigration, applyMigration } from '../migration.mjs';

const root = resolve(process.env.WOULDBAG_TEST_ROOT || '.runtime/fixtures');
mkdirSync(root, { recursive: true });
const fixture = () => {
  const dir = mkdtempSync(join(root, 'case-'));
  const lib = new Library({ stateDir: join(dir, 'state'), objectsDir: join(dir, 'objects') });
  return { lib, dir, owner: { id: 'owner-test', role: 'owner' } };
};
test('two writers, idempotent replay, immutable history and preserved conflict', () => {
  const { lib, owner } = fixture();
  try {
    const create = () => lib.once(owner, 'create-001', { title: '第一条' }, () => lib.create(owner, { title: '第一条', body: '原始内容' }));
    const r = create(); assert.equal(create().id, r.id);
    assert.throws(() => lib.once(owner, 'create-001', { title: '不同内容' }, () => null), /不同内容/);
    const first = lib.once(owner, 'update-001', {}, () => lib.edit(owner, r.id, 1, { body: '电脑修改' }));
    assert.equal(first.record.revision, 2);
    const second = lib.once(owner, 'update-002', {}, () => lib.edit(owner, r.id, 1, { body: '手机离线修改' }));
    assert.equal(second.status, 409); assert.equal(lib.raw(r.id).body, '电脑修改'); assert.equal(lib.raw(r.id, 1).body, '原始内容');
    assert.equal(lib.proposals(owner)[0].data.proposed.body, '手机离线修改');
    assert.equal(lib.once(owner, 'update-002', {}, () => null).error.conflictId, second.error.conflictId);
  } finally { lib.close(); }
});
test('Chinese one/two character retrieval, full query, filters and soft deletion', () => {
  const { lib, owner } = fixture();
  try {
    const p = lib.create(owner, { title: '科研', kind: 'project', type: 'project' });
    const r = lib.create(owner, { title: '样例研究', body: '文件归档与记录复核', tags: ['示例'], projectIds: [p.id] });
    for (const q of ['档', '归档', '文件归档', '记录 复核']) assert(lib.search(owner, { q }).some(x => x.id === r.id), q);
    assert.equal(lib.search(owner, { q: '归档', kind: 'output' }).length, 0);
    lib.trash(owner, r.id, 1); assert.equal(lib.search(owner, { q: '归档' }).length, 0);
    assert.equal(lib.search(owner, { q: '归档', trash: true }).length, 1);
    assert.equal(lib.search(owner, { q: '文件归档', trash: true }).length, 1);
    lib.trash(owner, r.id, 2, true); lib.rebuild(owner); assert.equal(lib.search(owner, { q: '归档' }).length, 1);
  } finally { lib.close(); }
});
test('compatibility characters match in new, rebuilt and upgraded search indexes', () => {
  const { lib, dir, owner } = fixture();
  let indexed = lib;
  try {
    const record = indexed.create(owner, { title:'ＡＢＣ 索引', body:'檢索 ﬁle 樣本', tags:['㎏級解析'] });
    const includes = q => indexed.search(owner, { q }).some(row => row.id === record.id);
    const assertSearch = () => {
      for (const q of ['ABC file', 'ＡＢＣ ﬁle', 'kg級解析', '檢索', '不存在']) {
        assert.equal(includes(q), q !== '不存在', q);
      }
    };
    assertSearch();
    indexed.rebuild(owner);
    assertSearch();

    // Simulate the raw FTS text and missing format marker from the previous release.
    indexed.db.exec("DELETE FROM settings WHERE key='searchTextFormat'");
    indexed.db.prepare('UPDATE search SET title=?,body=?,tags=? WHERE id=?').run(record.title, record.body, record.tags.join(' '), record.id);
    indexed.close();
    indexed = new Library({ stateDir:join(dir,'state'), objectsDir:join(dir,'objects') });
    assertSearch();
    assert.deepEqual(indexed.raw(record.id), record);
    assert.deepEqual(indexed.get(owner,record.id,1), record);
    indexed.edit(owner, record.id, 1, { body:'更新為 ａｒｃｈｉｖｅ' });
    assert(includes('archive'));
    assert(!includes('file'));
  } finally { indexed.close(); }
});
test('asset mismatch and duplicate uploads never replace original bytes', () => {
  const { lib, owner } = fixture();
  try {
    const bytes = Buffer.from('原始合成文档');
    assert.throws(() => lib.putAsset(owner, bytes, '原文.txt', 'text/plain', '0'.repeat(64)), /校验失败/);
    const a = lib.putAsset(owner, bytes, '原文.txt'); lib.putAsset(owner, bytes, '另一文件名.txt');
    assert.equal(lib.db.prepare('SELECT count(*) n FROM assets').get().n, 1);
    assert.deepEqual(lib.asset(owner, a.hash).bytes, bytes);
    assert.throws(() => lib.putAsset(owner, bytes, '../escape.txt'), /文件名/);
  } finally { lib.close(); }
});
test('project-scoped agent cannot read or overwrite unrelated data or promote knowledge', () => {
  const { lib, owner } = fixture();
  try {
    const p = lib.create(owner, { title: '授权项目', kind: 'project' }), p2 = lib.create(owner, { title: '另一个项目', kind: 'project' });
    const secret = lib.create(owner, { title: '私密', projectIds: [p2.id] });
    const session = lib.newSession(owner, { role: 'agent', name: 'Agent', projects: [p.id] }), agent = lib.authenticate(session.token);
    assert.throws(() => lib.get(agent, secret.id), /不可访问/);
    const draft = lib.create(agent, { title: '候选', projectIds: [p.id], lifecycle: 'canonical', verification: 'verified' });
    assert.equal(draft.lifecycle, 'candidate'); assert.equal(draft.verification, 'unverified');
    assert.throws(() => lib.edit(agent, draft.id, 1, { body: '覆盖' }), /所有者/);
    lib.revoke(owner, session.id); assert.throws(() => lib.authenticate(session.token), /撤销/);
  } finally { lib.close(); }
});
test('ordinary entry history lists exactly the revisions readable in the current project scope', async () => {
  const { lib, dir } = fixture();
  lib.close();
  const app = createApp({ host:'127.0.0.1', port:0, stateDir:join(dir,'state'), objectsDir:join(dir,'objects') });
  try {
    const {port} = await app.start();
    app.lib.initialize('history-fixture', 'synthetic-history-only');
    const token = app.lib.login('history-fixture', 'synthetic-history-only').token;
    const owner = app.lib.authenticate(token);
    const outside = app.lib.create(owner, { kind:'project', title:'原始项目' });
    const shared = app.lib.create(owner, { kind:'project', title:'共享项目' });
    const entry = app.lib.create(owner, { title:'移入共享项目的资料', projectIds:[outside.id] });
    app.lib.edit(owner, entry.id, 1, { projectIds:[shared.id] });
    app.lib.edit(owner, entry.id, 2, { body:'共享后的修订' });
    const agent = app.lib.newSession(owner, { name:'Scoped history', role:'agent', projects:[shared.id] }).token;
    const request = (auth, action) => fetch(`http://127.0.0.1:${port}/api/v1/entries/${entry.id}${action}`, {
      headers: { Authorization:'Bearer '+auth, 'X-Wouldbag-Client':'1' }
    });
    assert.deepEqual(await (await request(token,'/versions')).json(), [{revision:3},{revision:2},{revision:1}]);
    assert.deepEqual(await (await request(agent,'/versions')).json(), [{revision:3},{revision:2}]);
    assert.equal((await request(agent,'?revision=1')).status, 404);
    assert.equal((await request(agent,'?revision=2')).status, 200);
    app.lib.edit(owner, entry.id, 3, { projectIds:[outside.id] });
    assert.equal((await request(agent,'/versions')).status, 404);
  } finally { await app.stop(); }
});
test('source revision invalidates dependents and propagates privacy; AI cannot silently export private content', () => {
  const { lib, owner } = fixture();
  try {
    const r = lib.create(owner, { title: '公开来源', body: '第一段\n\n第二段', privacy: 'public' });
    const d = lib.create(owner, { title: '知识', privacy: 'public', sources: [{ id: r.id, revision: 1, paragraph: 2 }] });
    lib.edit(owner, r.id, 1, { body: '新版本', privacy: 'private' });
    assert.equal(lib.raw(d.id).privacy, 'private'); assert.equal(lib.raw(d.id).needsReview, true);
    assert.equal(lib.raw(d.id).sources[0].revision, 1);
    assert.throws(() => lib.ask(owner, { query: '总结', ids: [d.id], route: 'cloud' }), /外发/);
    const result = lib.ask(owner, { query: '总结', ids: [d.id], route: 'local' }); assert.equal(result.status, 'queued');
    assert.equal(lib.jobs(owner)[0].attempts, 0);
    assert.equal(lib.ask(owner, { query: '不存在的词' }).status, 'insufficient_evidence');
  } finally { lib.close(); }
});
test('worker answers require citations, stay in review and cannot rewrite formal records', () => {
  const { lib, owner } = fixture();
  try {
    const r = lib.create(owner, { title: '来源', body: '合成证据' });
    const response = lib.ask(owner, { query: '总结来源', ids: [r.id] });
    const worker = lib.authenticate(lib.newSession(owner, { role: 'worker', name: '本地工作进程' }).token);
    const job = lib.claim(worker);
    assert.throws(() => lib.finish(worker, job.id, { lease: job.lease, claims: [{ text: '无引用', citations: [] }] }), /来源/);
    const done = lib.finish(worker, job.id, { lease: job.lease, claims: [{ text: '根据合成证据形成的候选', citations: [{ id: r.id, revision: 1 }] }] });
    assert.equal(done.state, 'completed'); assert.equal(lib.raw(r.id).revision, 1);
    const decision = lib.transaction(() => lib.review(owner, done.proposalId, 'approve'));
    assert.equal(decision.result.lifecycle, 'candidate');
    const promotion = lib.requestReview(owner, decision.result.id);
    lib.transaction(() => lib.review(owner, promotion.proposalId, 'approve'));
    assert.equal(lib.raw(decision.result.id).lifecycle, 'canonical');
    assert.throws(() => lib.finish(worker, job.id, { lease: job.lease, claims: [] }), /租约/);
  } finally { lib.close(); }
});
test('expired or stale work is not silently reissued', () => {
  const { lib, owner } = fixture();
  try {
    const r = lib.create(owner, { title: '文档' }); lib.ask(owner, { query: '问题', ids: [r.id] });
    lib.edit(owner, r.id, 1, { body: '已更新' });
    assert.equal(lib.claim(owner), null); assert.equal(lib.jobs(owner)[0].state, 'stale');
    lib.ask(owner, { query: '新问题', ids: [r.id] }); const j = lib.claim(owner);
    lib.db.prepare('UPDATE jobs SET lease_until=? WHERE id=?').run('2000-01-01T00:00:00Z', j.id);
    assert.equal(lib.claim(owner), null); assert.equal(lib.jobs(owner)[0].state, 'unknown');
  } finally { lib.close(); }
});
test('backup restores attachments, links, history and revokes old sessions; corruption leaves destination untouched', async () => {
  const { lib, owner, dir } = fixture();
  try {
    lib.initialize('synthetic', 'synthetic-password');
    const token = lib.login('synthetic', 'synthetic-password').token;
    const a = lib.putAsset(owner, Buffer.from('附件'), '附件.txt');
    const p = lib.create(owner, { title: '项目', kind: 'project' });
    const r = lib.create(owner, { title: '笔记', assets: [a.hash], projectIds: [p.id] }); lib.edit(owner, r.id, 1, { body: '更新正文' });
    const path = join(dir, 'backup'); await lib.backupTo(path); verifyBackup(path);
    restoreBackup(path, join(dir, 'restored'));
    const restored = new Library({ stateDir: join(dir, 'restored/state'), objectsDir: join(dir, 'restored/objects') });
    try { assert.equal(restored.raw(r.id).revision, 2); assert.equal(restored.raw(r.id, 1).body, ''); assert.equal(restored.raw(r.id).projectIds[0], p.id); assert.equal(restored.asset(owner, a.hash).bytes.toString(), '附件'); assert.throws(() => restored.authenticate(token), /撤销/); } finally { restored.close(); }
    writeFileSync(join(path, 'objects', a.hash), '损坏');
    assert.throws(() => restoreBackup(path, join(dir, 'must-not-exist')), e => e.code === 'BACKUP_HASH_MISMATCH');
    assert.equal((await import('node:fs')).existsSync(join(dir, 'must-not-exist')), false);
  } finally { lib.close(); }
});
test('KnowledgeHub migration preserves provenance, repeats safely, retains changed inputs as proposals', async () => {
  const { lib, dir } = fixture();
  try {
    const source = join(dir, 'legacy'); mkdirSync(join(source, '10_PROJECTS/P-01'), { recursive: true });
    const file = join(source, '10_PROJECTS/P-01/note.md');
    const original = '---\ntype: note\nlifecycle: candidate\ntags: [研究]\n---\n# 文献笔记\n\n这是原始内容。';
    writeFileSync(file, original);
    const plan = await planMigration(source, 'knowledgehub');
    assert.equal((await applyMigration(lib, plan)).added, 2);
    assert.equal((await applyMigration(lib, plan)).skipped, 2);
    assert.equal(readFileSync(file, 'utf8'), original);
    writeFileSync(file, original + '\n新修改');
    assert.equal((await applyMigration(lib, await planMigration(source, 'knowledgehub'))).conflicts, 1);
    assert.equal((await applyMigration(lib, await planMigration(source, 'knowledgehub'))).conflicts, 0);
  } finally { lib.close(); }
});
test('HTTP end to end: auth, custom-header protection, idempotency, stale saves, sessions, upload', {skip:process.env.WOULDBAG_TEST_NO_HTTP==='1'}, async () => {
  const dir = mkdtempSync(join(root, 'http-'));
  const app = createApp({ stateDir: join(dir, 'state'), objectsDir: join(dir, 'objects'), host: '127.0.0.1', port: 0, allowedOrigins:['http://tauri.localhost'] });
  const addr = await app.start(), base = 'http://127.0.0.1:' + addr.port;
  const call = (path, method = 'GET', data, token, key = 'request-key-1') => fetch(base + '/api/v1' + path, { method, headers: { 'X-Wouldbag-Client': '1', 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Idempotency-Key': key }, body: data === undefined ? undefined : JSON.stringify(data) });
  try {
    assert.equal((await call('/entries')).status, 401);
    assert.equal((await fetch(base + '/api/v1/setup', { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await call('/setup', 'POST', { name: 'owner', password: 'synthetic-password' })).status, 201);
    const login = await (await call('/login', 'POST', { name: 'owner', password: 'synthetic-password' })).json(), token = login.token;
    const first = await (await call('/entries', 'POST', { title: '端到端测试', body: '中文内容' }, token)).json();
    const replay = await (await call('/entries', 'POST', { title: '端到端测试', body: '中文内容' }, token)).json(); assert.equal(first.record.id, replay.record.id);
    const patch = '/entries/' + first.record.id;
    const ask = await call('/ask','POST',{query:'中文',ids:[first.record.id]},token,'ask-request-1');
    assert.equal(ask.status,200);assert.equal((await ask.json()).status,'queued');
    assert.equal((await call(patch, 'PATCH', { baseRevision: 1, patch: { body: '电脑' } }, token, 'patch-request-1')).status, 200);
    assert.equal((await call(patch, 'PATCH', { baseRevision: 1, patch: { body: '手机' } }, token, 'patch-request-2')).status, 409);
    const original=Buffer.from('native-original');
    const upload=await fetch(base+'/api/v1/assets',{method:'POST',headers:{Authorization:'Bearer '+token,Origin:'http://tauri.localhost','X-Wouldbag-Client':'1','X-File-Name':encodeURIComponent('中文原件.txt'),'X-File-Sha256':sha(original),'Content-Type':'text/plain'},body:original});
    assert.equal(upload.status,201);
    const download=await fetch(base+'/api/v1/assets/'+sha(original),{headers:{Authorization:'Bearer '+token,Origin:'http://tauri.localhost'}});
    assert.equal(download.headers.get('access-control-expose-headers'),'Content-Disposition');
    assert(download.headers.get('content-disposition').includes(encodeURIComponent('中文原件.txt')));
    assert.equal(sha(Buffer.from(await download.arrayBuffer())),sha(original));
    const revoked = await call('/sessions/' + login.id, 'DELETE', {}, token); assert.equal(revoked.status, 200); assert.equal((await call('/me', 'GET', undefined, token)).status, 401);
  } finally { await app.stop(); }
});
test('idempotency survives expired session and re-login',()=>{
  const {lib}=fixture();
  try{
    lib.initialize('owner','synthetic-password');
    const first=lib.authenticate(lib.login('owner','synthetic-password','Windows').token);
    const r=lib.once(first,'lost-response', {title:'响应丢失'},()=>lib.create(first,{title:'响应丢失'}));
    const second=lib.authenticate(lib.login('owner','synthetic-password','Android').token);
    assert.notEqual(first.id,second.id);assert.equal(first.principalId,second.principalId);
    const replay=lib.once(second,'lost-response',{title:'响应丢失'},()=>lib.create(second,{title:'重复'}));
    assert.equal(replay.id,r.id);assert.equal(lib.search(second).length,1);
  }finally{lib.close();}
});
test('handoff forbids worker, wrong project and borrowed attachment; repeat full upload grants exact bytes',()=>{
  const {lib,owner}=fixture();
  try{
    const a=lib.create(owner,{kind:'project',title:'A'}), b=lib.create(owner,{kind:'project',title:'B'});
    const agent=lib.authenticate(lib.newSession(owner,{role:'agent',name:'A',projects:[a.id]}).token);
    const worker=lib.authenticate(lib.newSession(owner,{role:'worker',name:'W'}).token);
    const bytes=Buffer.from('附件'),asset=lib.putAsset(owner,bytes,'note.txt');
    const batch={schemaVersion:1,batchId:'batch-1',project:{id:b.id,name:'B',canonicalRoot:'D:/projects/B',originalPaths:[]},verification:'verified',files:[{relativePath:'note.txt',sha256:asset.hash,size:bytes.length}],unresolved:[]};
    assert.throws(()=>lib.handoff(worker,batch),/角色/);
    assert.throws(()=>lib.handoff(agent,batch),/项目超出/);
    batch.project.id=a.id;assert.throws(()=>lib.handoff(agent,batch),/并非由此/);
    lib.putAsset(agent,bytes,'note.txt');assert(lib.handoff(agent,batch).proposalId);
  }finally{lib.close();}
});
test('backup rejects internally self-consistent manifest with corrupt content-addressed object',async()=>{
  const {lib,owner,dir}=fixture();
  try{
    const a=lib.putAsset(owner,Buffer.from('正确原件'),'note.txt');lib.create(owner,{title:'笔记',assets:[a.hash]});
    const dest=join(dir,'backup');await lib.backupTo(dest);
    writeFileSync(join(dest,'objects',a.hash),'伪造损坏内容');
    const manifest=JSON.parse(readFileSync(join(dest,'manifest.json'),'utf8')),f=manifest.files.find(x=>x.path==='objects/'+a.hash),bad=readFileSync(join(dest,f.path));
    f.sha256=sha(bad);f.size=bad.length;writeFileSync(join(dest,'manifest.json'),JSON.stringify(manifest));
    assert.throws(()=>verifyBackup(dest),/摘要或大小/);
  }finally{lib.close();}
});
test('invalid migration leaves no registered assets and no metadata',async()=>{
  const {lib}=fixture();
  try{
    const bytes=Buffer.from('fixture');
    const plan={sourceSha256:sha('plan'),assets:[{bytes,name:'fixture.txt',sha256:sha(bytes)}],entries:[{sourceKey:'x',id:'00000000-0000-4000-8000-000000000001',inputHash:sha('x'),input:{title:'x',tags:Array.from({length:11},(_,index)=>String(index))}}]};
    await assert.rejects(applyMigration(lib,plan),{code:'INVALID_LIST'});
    assert.equal(lib.db.prepare('SELECT count(*) n FROM assets').get().n,0);assert.equal(lib.db.prepare('SELECT count(*) n FROM entries').get().n,0);
  }finally{lib.close();}
});
test('cloud work is disabled by default and reservations survive uncertain outcomes',()=>{
  const {lib,owner}=fixture();
  try{
    const r=lib.create(owner,{title:'公开',body:'公开合成资料',privacy:'public'});
    lib.ask(owner,{query:'总结',ids:[r.id],route:'cloud'});
    assert.equal(lib.claim(owner,'cloud'),null);
    lib.cloudPolicy(owner,{enabled:true,model:'fixture',dailyBudgetCents:10,perRequestBudgetCents:10,maxOutputTokens:100});
    const claimed=lib.claim(owner,'cloud');assert.equal(claimed.reservedCents,10);
    lib.ask(owner,{query:'再总结',ids:[r.id],route:'cloud'});
    assert.equal(lib.claim(owner,'cloud'),null);
  }finally{lib.close();}
});
