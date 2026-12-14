import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createApp } from '../server.mjs';
import { sha } from '../core.mjs';
import { buildCrate, SPEC } from '../ro-crate/adapter.mjs';
import { ROCrateExports } from '../ro-crate/service.mjs';
import { observations, analysis, plot, syntheticPaper } from './fixtures/ro-crate-synthetic.mjs';

const release = { mode: 'local-zip', datePublished: '2001-01-02', license: 'CC0-1.0' };

async function fixture(t, native = true) {
  const root = await mkdtemp(join(tmpdir(), 'wouldbag-ro-crate-test-'));
  const bootstrap = join(root, 'program');
  await mkdir(bootstrap);
  const config = {
    stateDir: join(root, 'state'), objectsDir: join(root, 'objects'), host: '127.0.0.1', port: 0,
    ...(native ? { runtimeForm: 'native-local', mcpImportBootstrap: bootstrap } : {}),
  };
  let app = createApp(config);
  let address = await app.start();
  t.after(async () => {
    await app.stop();
    await rm(root, { recursive: true, force: true });
  });
  app.lib.initialize('Fixture owner', 'local-fixture-password');
  const session = app.lib.login('Fixture owner', 'local-fixture-password');
  const actor = app.lib.authenticate(session.token);
  const { lib } = app;
  const project = lib.create(actor, { kind: 'project', type: 'project', title: 'Synthetic release project', privacy: 'public' });
  const stage = lib.research.createStage(actor, { projectId: project.id, name: 'Synthetic calibration' });

  function entry(title, file, options = {}) {
    const assets = file ? [lib.putAsset(actor, Buffer.from(file.bytes), file.name, file.mime).hash] : [];
    return lib.create(actor, { title, kind: 'resource', type: 'reference', privacy: 'public', projectIds: [project.id], assets, ...options });
  }
  function seal(records, inputs = []) {
    let v = lib.research.createVersion(actor, { projectId: project.id, stageId: stage.id, name: 'Synthetic calibration results' });
    const select = (record, options = {}) => ({ entryId: record.id, revision: record.revision, ...options });
    v = lib.research.select(actor, v.id, { baseRevision: v.revision, members: records.map(r => select(r)),
      inputs: inputs.map(r => select(r, { policy: 'latest' })) });
    return lib.research.seal(actor, v.id, { baseRevision: v.revision });
  }
  const pin = v => ({
    projectId: v.projectId,
    workspaceId: lib.setting('workspaceId'), recoveryGeneration: lib.setting('recoveryGeneration'),
    manifestSha256: v.manifestHash, revision: v.revision,
  });
  async function http(path, { token = session.token, method = 'GET', data } = {}) {
    const response = await fetch('http://127.0.0.1:' + address.port + '/api/v1' + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'X-Wouldbag-Client': '1', 'Content-Type': 'application/json', Connection: 'close' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { status: response.status, data: await response.json() };
  }
  const endpoint = (v, action) => '/research-versions/' + v.id + '/ro-crate/' + action;
  const preview = (v, options = {}) => http(endpoint(v, 'preview'), { method: 'POST', data: { pin: pin(v), release: { ...release, ...options } } });
  const start = (v, p, reviewed = true) => http(endpoint(v, p.id + '/start'), { method: 'POST', data: { digest: p.digest, reviewed } });
  async function finish(v, id) {
    for (let tries = 0; tries < 150; tries++) {
      const receipt = await http(endpoint(v, id));
      assert.equal(receipt.status, 200);
      if (receipt.data.state !== 'writing') return receipt.data;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Export remained in writing state');
  }
  async function reopen() {
    await app.stop();
    app = createApp(config);
    address = await app.start();
  }
  return { lib, root, bootstrap, secure: app.collabHub.secureStorage, actor, project, stage,
    entry, seal, pin, http, endpoint, preview, start, finish, reopen };
}

const file = (name, bytes, mime = 'text/plain') => ({ name, bytes, mime });
const ref = r => ({ id: r.id, revision: r.revision });
const exact = r => ({ entryId: r.id, revision: r.revision });
const row = (data, id) => data.metadata['@graph'].find(e => e['@id'] === id);
const grouped = (p, record) => row(p, '#entry-' + record.id + '-r' + record.revision);
const destination = f => join(f.bootstrap, 'downloads', 'wouldbag', 'ro-crate');

function zipEntries(zip) {
  const result = new Map();
  for (let offset = 0; zip.readUInt32LE(offset) === 0x04034b50;) {
    const length = zip.readUInt32LE(offset + 18);
    const nameSize = zip.readUInt16LE(offset + 26);
    const nameStart = offset + 30;
    const start = nameStart + nameSize + zip.readUInt16LE(offset + 28);
    const name = zip.toString('utf8', nameStart, nameStart + nameSize);
    assert(!result.has(name), 'Duplicate ZIP path');
    result.set(name, zip.subarray(start, start + length));
    offset = start + length;
  }
  return result;
}

test('standalone adapter creates a compact RO-Crate descriptor without a library', () => {
  const version = { id: randomUUID(), projectId: randomUUID(), stageId: randomUUID(), revision: 3,
    name: 'Minimal attached crate', sealedAt: '2001-01-02T02:00:00.000Z', manifestSha256: sha('synthetic sealed manifest') };
  const first = buildCrate(version, [], { ...release, license: 'restricted' });
  assert.deepEqual(first, buildCrate(version, [], { ...release, license: 'restricted' }));
  assert.equal(first.metadata['@context'], SPEC + '/context');
  assert.deepEqual(row(first, 'ro-crate-metadata.json').conformsTo, { '@id': SPEC });
  assert.deepEqual(row(first, './').hasPart, { '@id': 'README.md' });
  assert.equal(row(first, '#source-stage-id').value, version.stageId);
  assert.equal(row(first, 'README.md').sha256, sha(first.files[1].text));
});

test('sealed chain exports through normal Windows HTTP routes, with verified originals and repeatable ZIP', async t => {
  const f = await fixture(t);
  assert.equal((await f.http('/me')).data.roCrateExport, true);
  const paper = f.entry('Synthetic catalog reference', file('reference.pdf', syntheticPaper(), 'application/pdf'), {
    author: 'Synthetic contributor', evidenceKind: 'literature',
    provenance: { roCrate: { authors: [{ type: 'Person', name: 'Synthetic contributor' }] } },
  });
  const data = f.entry('Calibration observations', file('observations.csv', observations, 'text/csv'), { sources: [ref(paper)] });
  const script = f.entry('Calibration analysis script', file('analyze.py', analysis), { sources: [ref(data)] });
  const result = f.entry('Calibration result figure', file('result.png', plot(), 'image/png'), {
    kind: 'output', sources: [ref(data), ref(script)],
    provenance: { roCrate: { activity: { name: 'Render synthetic calibration', inputs: [exact(data)],
      instrument: exact(script), software: { name: 'Python', version: '3.10.12', url: 'https://www.python.org/', runtime: true },
      agent: { type: 'Organization', name: 'Synthetic calibration lab' } } } },
  });
  const report = f.entry('Calibration report', file('report.md', '# Calibration report\n\nSynthetic signal values were 2, 4 and 6.\n'), {
    kind: 'output', sources: [ref(result), ref(paper)],
    provenance: { internalRemark: 'C:\\Users\\synthetic\\should-not-appear' },
  });
  const v = f.seal([paper, data, script, result, report], [data]);
  const pinnedObjects = new Map([paper, data, script, result, report].map(r => [r.assets[0], r.id]));
  const compareCore = () => Object.fromEntries(['entries','revisions','assets','stages','research_versions','version_members','version_inputs']
    .map(name => [name, f.lib.db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()]));
  // A latest-at-seal input must remain on its recorded revision after the entry advances.
  f.lib.edit(f.actor, data.id, data.revision, { title: 'Changed after sealing' });
  const before = compareCore();
  const p = await f.preview(v);
  assert.equal(p.status, 200, JSON.stringify(p.data));
  assert.equal(p.data.files.length, 7);
  assert.deepEqual(row(p.data, './').isBasedOn, { '@id': grouped(p.data, data)['@id'] });
  assert.equal(grouped(p.data, data).name, data.title);
  assert.deepEqual(grouped(p.data, data).citation, { '@id': grouped(p.data, paper)['@id'] });
  const action = p.data.metadata['@graph'].find(e => e['@type'] === 'CreateAction');
  assert.equal(action.object['@id'], grouped(p.data, data).hasPart['@id']);
  assert.equal(action.instrument[0]['@id'], grouped(p.data, script).hasPart['@id']);
  assert.equal(action.result['@id'], grouped(p.data, result).hasPart['@id']);
  assert.equal(row(p.data, action.agent['@id'])['@type'], 'Organization');
  assert.deepEqual(row(p.data, action.instrument[0]['@id']).programmingLanguage, action.instrument[1]);
  assert(row(p.data, action.instrument[1]['@id'])['@type'].includes('SoftwareApplication'));
  assert.equal(row(p.data, grouped(p.data, paper).author['@id'])['@type'], 'Person');
  assert(!JSON.stringify(p.data).includes('should-not-appear'));
  assert(!JSON.stringify(p.data).includes('Changed after sealing'));
  assert.equal((await f.start(v, p.data, false)).data.error.code, 'CRATE_REVIEW_REQUIRED');
  assert.equal((await f.start(v, p.data)).status, 202);
  const first = await f.finish(v, p.data.id);
  assert.equal(first.state, 'finished', JSON.stringify(first));
  assert.deepEqual((await f.start(v, p.data)).data, first, 'start retries reuse the receipt');
  const firstBytes = await readFile(first.path);
  assert.equal(first.sha256, sha(firstBytes));
  const unpacked = zipEntries(firstBytes);
  assert.deepEqual(JSON.parse(unpacked.get('ro-crate-metadata.json')), p.data.metadata);
  const reportRows = [];
  for (const { path, sha256, size } of p.data.files) {
    assert.match(path, /^(?:(?:data|code|literature|reports)\/)?[A-Za-z0-9_.-]+$/);
    assert(!path.includes('..'));
    const bytes = unpacked.get(path);
    assert.equal(bytes.length, size);
    assert.equal(sha(bytes), sha256);
    if (pinnedObjects.has(sha256)) {
      const original = await readFile(join(f.lib.objectsDir, sha256));
      assert.deepEqual(bytes, original);
      reportRows.push({ path, entryId: pinnedObjects.get(sha256), revision: 1, size, sealedSha256: sha(original), crateSha256: sha(bytes) });
    }
  }
  assert.equal(reportRows.length, 5);
  const next = (await f.preview(v)).data;
  await f.start(v, next);
  const second = await f.finish(v, next.id);
  assert.equal(second.state, 'finished');
  assert.equal(second.sha256, first.sha256);
  assert.deepEqual(await readFile(second.path), firstBytes);
  assert.deepEqual(compareCore(), before);
  assert.deepEqual((await readdir(destination(f))).sort(), [first.path, second.path].map(p => p.split(/[\\/]/).at(-1)).sort());
  if (process.env.WOULDBAG_CRATE_EVIDENCE) {
    await writeFile(join(process.env.WOULDBAG_CRATE_EVIDENCE, 'Research-Crate.zip'), firstBytes);
    await writeFile(join(process.env.WOULDBAG_CRATE_EVIDENCE, 'Research-Crate-SHA256.json'),
      JSON.stringify({ versionId: v.id, manifestSha256: v.manifestHash, zipSha256: first.sha256, originals: reportRows }, null, 2) + '\n');
  }
  await f.reopen();
  assert.deepEqual(await f.finish(v, first.id), first, 'receipt survives runtime restart');
});

test('only the Windows owner can preview, execute or read the export', async t => {
  const f = await fixture(t);
  const r = f.entry('Observations', file('sample.csv', observations));
  const v = f.seal([r]);
  const agent = f.lib.newSession(f.actor, { role: 'agent', name: 'Scoped agent', projects: [f.project.id] });
  const agentPreview = await f.http(f.endpoint(v, 'preview'), { token: agent.token, method: 'POST', data: { pin: f.pin(v), release } });
  assert.equal(agentPreview.status, 403);
  const p = (await f.preview(v)).data;
  assert.equal((await f.http(f.endpoint(v, p.id + '/start'), { token: agent.token, method: 'POST', data: { digest: p.digest, reviewed: true } })).status, 403);
  assert.equal((await f.http(f.endpoint(v, p.id), { token: agent.token })).status, 403);
  assert.equal((await f.http(f.endpoint(v, p.id), { token: 'invalid' })).status, 401);
  const changed = await f.http(f.endpoint(v, 'preview'), {
    method: 'POST', data: { pin: { ...f.pin(v), recoveryGeneration: randomUUID() }, release },
  });
  assert.equal(changed.data.error.code, 'CRATE_WORKSPACE_CHANGED');
  const wrongProject = await f.http(f.endpoint(v, 'preview'), {
    method: 'POST', data: { pin: { ...f.pin(v), projectId: randomUUID() }, release },
  });
  assert.equal(wrongProject.data.error.code, 'CRATE_VERSION_CHANGED');
  const draft = f.lib.research.createVersion(f.actor, { projectId: f.project.id, stageId: f.stage.id, name: 'Draft' });
  const unsealed = await f.http(f.endpoint(draft, 'preview'), {
    method: 'POST', data: { pin: { ...f.pin(draft), manifestSha256: v.manifestHash }, release },
  });
  assert.equal(unsealed.data.error.code, 'CRATE_VERSION_NOT_SEALED');

  const remote = await fixture(t, false);
  const normal = remote.seal([remote.entry('Observations', file('sample.csv', observations))]);
  assert.equal((await remote.preview(normal)).status, 404);
});

test('L0–L4 enforce existing privacy, project policy, and secure-storage rows; denials leave no ZIP', async t => {
  const f = await fixture(t);
  const l0 = f.entry('Open data', file('open.csv', observations));
  const l1 = f.entry('Approved private data', file('approved.csv', observations + 'D,8\n'), { privacy: 'private' });
  const restricted = f.entry('Restricted data', file('restricted.csv', observations + 'D,9\n'), { privacy: 'restricted' });
  const l0Version = f.seal([l0]);
  const l1Version = f.seal([l0, l1]);
  assert.equal((await f.preview(l0Version)).status, 200);
  assert.equal((await f.preview(l1Version)).data.error.code, 'CRATE_PRIVATE_CONFIRMATION_REQUIRED');
  assert.equal((await f.preview(l1Version, { allowPrivate: true })).status, 200);
  assert.equal((await f.preview(f.seal([l0, restricted]), { allowPrivate: true })).data.error.code, 'CRATE_PROTECTED');
  for (const level of ['L2','L3','L4']) {
    f.secure.setProjectSecurityPolicy(f.actor, f.project.id, { securityLevel: level });
    assert.equal((await f.preview(l0Version, { allowPrivate: true })).data.error.code, 'CRATE_PROTECTED', level);
  }
  f.secure.setProjectSecurityPolicy(f.actor, f.project.id, { securityLevel: 'L0', syncPolicy: 'normal' });
  const protectedFile = f.secure.importProtectedFile(f.actor, {
    projectId: f.project.id, securityLevel: 'L2', name: 'synthetic.csv', contentText: observations,
  });
  const protectedVersion = f.seal([f.lib.get(f.actor, protectedFile.record.id)]);
  assert.equal((await f.preview(protectedVersion, { allowPrivate: true })).data.error.code, 'CRATE_PROTECTED');
  // A public-looking entry cannot launder a protected storage object by hash.
  const protectedVariants = [protectedFile];
  for (const level of ['L3', 'L4']) {
    protectedVariants.push(f.secure.importProtectedFile(f.actor, {
      projectId: f.project.id, securityLevel: level, name: 'synthetic-' + level + '.csv',
      contentText: 'Opaque synthetic bytes for ' + level, alreadyEncrypted: true,
    }));
  }
  for (const variant of protectedVariants) {
    const alias = f.entry('Misclassified asset', null, { assets: [variant.file.ciphertextSha256] });
    assert.equal((await f.preview(f.seal([alias]), { allowPrivate: true })).data.error.code, 'CRATE_PROTECTED');
  }
  const p = (await f.preview(l0Version)).data;
  f.lib.edit(f.actor, l0.id, l0.revision, { privacy: 'restricted' });
  const failure = (await f.start(l0Version, p)).data;
  assert.equal(failure.state, 'failed');
  assert.equal(failure.reason, 'CRATE_PROTECTED');
  assert.equal((await f.finish(l0Version, p.id)).reason, 'CRATE_PROTECTED');
  await assert.rejects(readdir(destination(f)), { code: 'ENOENT' });
  const decisions = f.secure.listAuditLogs({ limit: 80 }).logs;
  assert(decisions.some(item => item.action === 'ro_crate_preview' && item.decision === 'denied'));
});

test('blocks private metadata and credentials, unsupported or linked originals, and unsafe filenames', async t => {
  const f = await fixture(t);
  const examples = [
    ['text secret', 'source.txt', 'API_KEY=exampleSyntheticAbc123456789\n', 'CRATE_SENSITIVE_CONTENT'],
    ['certificate body', 'source.txt', '-----BEGIN CERTIFICATE-----\nFAKE\n', 'CRATE_SENSITIVE_CONTENT'],
    ['private endpoint', 'source.txt', 'https://lab.internal/results', 'CRATE_SENSITIVE_CONTENT'],
    ['internal path', 'source.txt', 'C:\\Users\\fixture\\data', 'CRATE_SENSITIVE_CONTENT'],
    ['certificate filename', 'certificate.txt', 'fixture', 'CRATE_FILE_NAME'],
    ['ZIP payload', 'backup.zip', 'fixture', 'CRATE_FILE_NAME'],
    ['unsafe format', 'document.docx', 'fixture', 'CRATE_FILE_FORMAT'],
  ];
  for (const [title, name, bytes, code] of examples) {
    const entry = f.entry(title, file(name, bytes + '\n' + title));
    assert.equal((await f.preview(f.seal([entry]))).data.error.code, code, name);
  }
  const legacy = f.entry('Unsafe historical asset name', file('old.txt', 'fixture legacy'));
  f.lib.db.prepare('UPDATE assets SET name=? WHERE hash=?').run('../escape.txt', legacy.assets[0]);
  assert.equal((await f.preview(f.seal([legacy]))).data.error.code, 'CRATE_FILE_NAME');
  const confidentialTitle = f.entry('Sample from \\\\server\\private', file('record.txt', 'safe'));
  assert.equal((await f.preview(f.seal([confidentialTitle]))).data.error.code, 'CRATE_SENSITIVE_CONTENT');
  const linked = f.entry('Local original', null, { provenance: { localOriginal: { sha256: sha('linked'), size: 6 } } });
  assert.equal((await f.preview(f.seal([linked]))).data.error.code, 'SOURCE_OBJECT_MISSING');
  const note = f.entry('Exportable laboratory note', null, { kind: 'note', body: 'Synthetic laboratory note.' });
  const caseOne = f.entry('First same name', file('a.txt', 'first'));
  const caseTwo = f.entry('Second same name', file('A.TXT', 'second'));
  const preview = (await f.preview(f.seal([note, caseOne, caseTwo]))).data;
  assert.equal(new Set(preview.files.map(f => f.path.toLowerCase())).size, 5);
  assert(preview.files.some(f => f.path.endsWith('-entry.txt')));
  await assert.rejects(readdir(destination(f)), { code: 'ENOENT' });
  assert(!JSON.stringify(f.secure.listAuditLogs({ limit: 100 })).includes('exampleSyntheticAbc123456789'));
});

test('missing, corrupted and substituted objects fail closed; partial archives are removed', async t => {
  const f = await fixture(t);
  const r = f.entry('Observations', file('sample.csv', observations));
  const v = f.seal([r]);
  const source = join(f.lib.objectsDir, r.assets[0]);
  const p = (await f.preview(v)).data;
  const broken = observations.replace('A,2', 'A,3');
  await writeFile(source, broken);
  assert.equal((await f.preview(v)).data.error.code, 'SOURCE_OBJECT_CORRUPT');
  // A valid preview cannot be reused after another preview supersedes it; create a fresh one.
  await writeFile(source, observations);
  const fresh = (await f.preview(v)).data;
  await writeFile(source, broken);
  assert.equal((await f.start(v, p)).data.error.code, 'CRATE_PREVIEW_CHANGED');
  await f.start(v, fresh);
  const receipt = await f.finish(v, fresh.id);
  assert.equal(receipt.reason, 'SOURCE_OBJECT_CORRUPT');
  assert.equal(receipt.path, undefined);
  assert.deepEqual(await readdir(destination(f)), []);
  await rm(source);
  assert.equal((await f.preview(v)).data.error.code, 'SOURCE_OBJECT_MISSING');
  const outside = join(f.root, 'outside.csv');
  await writeFile(outside, observations);
  // NTFS hard links need no elevated symlink permission.
  await link(outside, source);
  assert.equal((await f.preview(v)).data.error.code, 'SOURCE_OBJECT_UNSAFE');
  await rm(source);
  try {
    await symlink(outside, source, 'file');
    assert.equal((await f.preview(v)).data.error.code, 'SOURCE_OBJECT_UNSAFE');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('Windows symlink creation blocked by host; hard-link rejection exercised');
  }
  assert.equal(await readFile(outside, 'utf8'), observations);
});

test('cancellation and interrupted receipts clean partials and preserve the sealed source', async t => {
  const f = await fixture(t);
  const data = observations.repeat(120_000);
  const source = f.entry('Scan series', file('observations.csv', data));
  const v = f.seal([source]);
  const exporter = new ROCrateExports(f.lib, f.secure, f.bootstrap);
  const p = exporter.preview(f.actor, v.id, { pin: f.pin(v), release });
  const args = { digest: p.digest, reviewed: true };
  assert.equal(exporter.start(f.actor, v.id, p.id, args, () => f.actor).state, 'writing');
  const cancellation = await exporter.cancel(f.actor, v.id, p.id);
  assert.equal(cancellation.state, 'cancelled');
  assert.deepEqual(await readdir(destination(f)), []);

  const interruptedId = randomUUID();
  const fake = { id: interruptedId, versionId: v.id, projectId: f.project.id, state: 'writing' };
  f.lib.once(f.actor, 'ro-crate:v1:' + interruptedId, { syntheticInterruptedWrite: true }, () => fake);
  await writeFile(join(destination(f), '.' + interruptedId + '.partial'), 'incomplete');
  await writeFile(join(destination(f), 'Research-Crate-' + interruptedId + '.zip'), 'unpublished');
  const recovered = await f.finish(v, interruptedId);
  assert.equal(recovered.reason, 'CRATE_INTERRUPTED');
  assert.deepEqual(await readdir(destination(f)), []);
  assert.equal(sha(await readFile(join(f.lib.objectsDir, source.assets[0]))), source.assets[0]);
});
