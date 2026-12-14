import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { Library, sha } from '../core.mjs';
import { prepareProjectPackage, ProjectPackages } from '../project-package.mjs';
import { ProjectBacklog } from '../project-backlog.mjs';
import { emptyBacklog, newBacklogNode } from '../web/backlog-model.mjs';

const context = { Uint8Array, Uint16Array, Uint32Array, TextEncoder, TextDecoder };
context.self = context;
runInNewContext(readFileSync(new URL('../../client/importer/vendor/fflate-0.8.3.min.js', import.meta.url), 'utf8'), context);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'wb-project-package-'));
  const bootstrap = join(root, 'app', 'local-workspace');
  mkdirSync(bootstrap, { recursive: true });
  const lib = new Library({ stateDir: join(root, 'state'), objectsDir: join(root, 'objects') });
  t.after(() => { lib.close(); rmSync(root, { recursive: true, force: true }); });
  lib.initialize('Owner', 'isolated-package-fixture');
  const actor = lib.authenticate(lib.login('Owner', 'isolated-package-fixture').token);
  const project = lib.create(actor, { kind: 'project', title: '合成归档项目' });
  return { lib, actor, project, bootstrap, service: new ProjectPackages(lib, bootstrap) };
}

test('project ZIP contains exact originals, fixed source revisions and an explicit missing-file list', async t => {
  const { lib, actor, project, service } = fixture(t);
  const archive = lib.putAsset(actor, Buffer.from('早期原件'), '记录-旧版.txt');
  const latest = lib.putAsset(actor, Buffer.from('现用原件'), '光'.repeat(110) + '.xlsx');
  const outside = lib.putAsset(actor, Buffer.from('无关原件'), '无关.txt');
  const absent = lib.putAsset(actor, Buffer.from('缺失原件'), '缺失.txt');
  const source = lib.create(actor, { kind: 'resource', title: '检查记录', projectIds: [project.id], assets: [archive.hash] });
  lib.edit(actor, source.id, source.revision, { assets: [latest.hash] });
  lib.create(actor, { kind: 'note', title: '引用旧版的笔记', projectIds: [project.id], sources: [{ id: source.id, revision: source.revision }] });
  lib.create(actor, { kind: 'resource', title: '重复附件', projectIds: [project.id], assets: [latest.hash] });
  lib.create(actor, { kind: 'resource', title: '仅外链', projectIds: [project.id], sourceURL: 'https://example.com/source' });
  lib.create(actor, { kind: 'resource', title: '缺失记录', projectIds: [project.id], assets: [absent.hash] });
  lib.create(actor, { kind: 'resource', title: '其他项目外资料', assets: [outside.hash] });
  unlinkSync(join(lib.objectsDir, absent.hash));

  assert.throws(() => prepareProjectPackage(lib, { role: 'agent' }, project.id), { code: 'FORBIDDEN' });
  const preview = service.preview(actor, project.id);
  assert.equal(preview.originalCount, 2);
  assert.equal(preview.externalCount, 1);
  assert.equal(preview.issueCount, 1);
  service.start(actor, preview.id);
  await service.job.done;
  const result = service.status(actor, preview.id);
  assert.equal(result.state, 'finished');
  const files = context.fflate.unzipSync(readFileSync(result.path));
  const manifest = JSON.parse(Buffer.from(files['导出清单.json']));
  assert.equal(manifest.projectId, project.id);
  assert.equal(manifest.records.filter(row => row.id === source.id).length, 2);
  assert.ok(manifest.records.find(row => row.id === source.id && row.revision === 1).relations.includes('资料引用'));
  assert.ok(files['缺失清单.txt']);
  assert.equal(manifest.externalLinks.length, 1);
  const originals = Object.keys(files).filter(path => path.startsWith('原件/'));
  assert.deepEqual(new Set(originals.map(path => sha(files[path]))), new Set([latest.hash, archive.hash]));
  assert.ok(originals.some(path => path.endsWith('.xlsx')));
  assert.ok(!Object.values(files).some(file => sha(file) === outside.hash));
});

test('a cancelled or corrupted ZIP leaves no completed or temporary file', async t => {
  const { lib, actor, project, bootstrap, service } = fixture(t);
  const original = lib.putAsset(actor, Buffer.from('verified'), 'record.bin');
  lib.create(actor, { kind: 'resource', title: '原件', projectIds: [project.id], assets: [original.hash] });
  const output = join(bootstrap, '..', 'downloads', 'wouldbag');
  let preview = service.preview(actor, project.id);
  service.start(actor, preview.id);
  service.cancel(actor, preview.id);
  await service.job.done;
  assert.equal(service.status(actor, preview.id).state, 'cancelled');
  assert.deepEqual(readdirSync(output), []);

  preview = service.preview(actor, project.id);
  writeFileSync(join(lib.objectsDir, original.hash), 'corrupt!');
  service.start(actor, preview.id);
  await service.job.done;
  assert.equal(service.status(actor, preview.id).state, 'failed');
  assert.match(service.status(actor, preview.id).message, /SHA-256/);
  assert.deepEqual(readdirSync(output), []);
});

test('PDFs use exact originals, and handwritten text and AI notes still export as Markdown', t => {
  const {lib,actor,project}=fixture(t);
  const pdf=lib.putAsset(actor,Buffer.from('%PDF-1.7 synthetic package fixture'),'论文.pdf','application/pdf');
  const links={projectIds:[project.id],assets:[pdf.hash]};
  const paper=lib.create(actor,{...links,kind:'resource',title:'论文.pdf',body:'乱序提取稿'});
  const annotated=lib.create(actor,{...links,kind:'resource',title:'论文附注.pdf',body:'重复的提取稿',note:'保留手写附注'});
  const note=lib.create(actor,{...links,kind:'note',title:'AI 阅读笔记',body:'保留真实笔记'});
  const {files}=prepareProjectPackage(lib,actor,project.id);
  const manifest=JSON.parse(files.find(file=>file.path==='导出清单.json').text);
  const byId=id=>manifest.records.find(row=>row.id===id);
  assert.equal(byId(paper.id).path,byId(paper.id).attachments[0].path);
  assert.equal(files.filter(file=>file.path.endsWith('.pdf')).length,1);
  assert.match(files.find(file=>file.path===byId(annotated.id).path).text,/保留手写附注/);
  assert.match(files.find(file=>file.path===byId(note.id).path).text,/保留真实笔记/);
  assert.equal(files.some(file=>file.text?.includes('提取稿')),false);
});

test('root ZIP includes nested projects, their plans and pinned citation chains, and only their files', async t => {
  const {lib,actor,project,service}=fixture(t);
  const child=lib.create(actor,{kind:'project',title:'下级实验',projectIds:[project.id]});
  const grandchild=lib.create(actor,{kind:'project',title:'第三级',projectIds:[child.id]});
  const other=lib.create(actor,{kind:'project',title:'独立项目'});
  const refs=new ProjectBacklog(lib),plan=emptyBacklog();
  plan.stages.push({...newBacklogNode('stage','measure'),title:'检查阶段'});
  refs.update(actor,child.id,{context:refs.context(),baseRevision:child.revision,plan});
  const stage=lib.research.createStage(actor,{projectId:grandchild.id,name:'子项阶段'});
  const version=lib.research.createVersion(actor,{projectId:grandchild.id,stageId:stage.id,name:'采样版本'});
  const first=lib.putAsset(actor,Buffer.from('cited measurement'), 'pinned.txt');
  const latest=lib.putAsset(actor,Buffer.from('revised measurement'), 'newer.txt');
  const outside=lib.putAsset(actor,Buffer.from('unrelated material'), 'unrelated.txt');
  const shared=lib.create(actor,{kind:'resource',title:'被引用的原件',projectIds:[other.id],assets:[first.hash]});
  lib.create(actor,{kind:'resource',title:'其它资料',projectIds:[other.id],assets:[outside.hash]});
  const note=lib.create(actor,{kind:'note',title:'引用旧原件',projectIds:[other.id],sources:[{id:shared.id,revision:1}]});
  const member=lib.create(actor,{kind:'output',title:'隔代关联成果',projectIds:[grandchild.id],sources:[{id:note.id,revision:1}]});
  lib.edit(actor,shared.id,1,{assets:[latest.hash]});
  const preview=service.preview(actor,project.id);
  assert.equal(preview.subprojectCount,2);
  assert.equal(preview.originalCount,1);
  service.start(actor,preview.id);await service.job.done;
  const job=service.status(actor,preview.id);assert.equal(job.state,'finished');
  const zip=context.fflate.unzipSync(readFileSync(job.path));
  const manifest=JSON.parse(Buffer.from(zip['导出清单.json']));
  assert(manifest.records.some(row=>row.id===member.id));
  assert(manifest.records.some(row=>row.id===shared.id&&row.revision===1));
  assert(!manifest.records.some(row=>row.id===other.id||row.id===shared.id&&row.revision!==1));
  const childPlan=manifest.subprojects.find(row=>row.id===child.id).planPath;
  assert.equal(JSON.parse(Buffer.from(zip[childPlan])).stages[0].title,'检查阶段');
  assert(manifest.stages.some(row=>row.id===stage.id));
  assert(manifest.versions.some(row=>row.id===version.id));
  assert.deepEqual(Object.keys(zip).filter(path=>path.startsWith('原件/')).map(path=>sha(zip[path])),[first.hash]);
});

test('project export notices changed members after preview without invalidating an unrelated edit', async t => {
  const {lib,actor,project,service}=fixture(t);
  const member=lib.create(actor,{title:'项目笔记',projectIds:[project.id]});
  const other=lib.create(actor,{title:'其它笔记'});
  const old=service.preview(actor,project.id);
  lib.edit(actor,member.id,1,{body:'预览后的修改'});
  assert.throws(()=>service.start(actor,old.id),{code:'EXPORT_PREVIEW_CHANGED'});
  const current=service.preview(actor,project.id);
  lib.edit(actor,other.id,1,{body:'不会影响本项目'});
  service.start(actor,current.id);await service.job.done;
  assert.equal(service.status(actor,current.id).state,'finished');
});

test('a package verifies the sealed version manifest before describing its evidence', t => {
  const {lib,actor,project}=fixture(t);
  const entry=lib.create(actor,{title:'版本成员',projectIds:[project.id]});
  const stage=lib.research.createStage(actor,{projectId:project.id,name:'核对'});
  const draft=lib.research.createVersion(actor,{projectId:project.id,stageId:stage.id,name:'封存依据'});
  const selected=lib.research.select(actor,draft.id,{baseRevision:draft.revision,members:[{entryId:entry.id,revision:1}],inputs:[]});
  lib.research.seal(actor,draft.id,{baseRevision:selected.revision});
  assert(prepareProjectPackage(lib,actor,project.id).snapshot);
  lib.db.prepare("UPDATE version_members SET data=json_set(data,'$.role','inconsistent-test-value') WHERE version_id=?").run(draft.id);
  assert.throws(()=>prepareProjectPackage(lib,actor,project.id),{code:'VERSION_MANIFEST_CORRUPT'});
  assert.equal(lib.db.isTransaction,false);
});
