import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../server.mjs';
import { sha, verifyBackup, restoreBackup, Library } from '../core.mjs';
import { BACKLOG_API } from '../project-backlog.mjs';
import { readProjectSeed } from '../backlog-project-seed.mjs';
import { backlogProgress, emptyBacklog, indexBacklog, newBacklogNode, prepareBacklogRemoval, validateBacklog } from '../web/backlog-model.mjs';
import { backlogAgentRequest } from '../backlog-agent.mjs';

const seedBytes = Buffer.from('sample,value\nsynthetic-1,1\n');
const seedURL = 'https://example.com/research-seed';

function syntheticSeed(directory) {
  const plan = emptyBacklog();
  plan.goal = '使用合成输入逐项验证。';
  const groups = [
    ['input', '合成输入', ['receipt', 'hash-readback', 'sample-map', 'input-schema']],
    ['forward', '模型验证', ['preserve', 'limit-review', 'repeat', 'compare']],
    ['validation', '验证', ['verification', 'result-review', 'uncertainty']],
    ['archive', '归档', ['archive-contents', 'publish-index', 'restore']],
  ];
  plan.stages = groups.map(([id, title, tasks]) => ({
    ...newBacklogNode('stage', id), title,
    children: [{
      ...newBacklogNode('branch', id + '-group'), title: title + '工作包',
      children: tasks.map((taskId, index) => {
        const ref = { type: 'seed-source' };
        const item = {
          ...newBacklogNode('task', taskId), title: taskId,
          acceptance: [{ text: '有可复核的证据。', result: id === 'input' && index < 2 ? 'pass' : 'pending',
            evidence: id === 'input' && index < 2 ? '合成原件' : '', ref: id === 'input' && index < 2 ? ref : null }],
        };
        if (id === 'input' && index < 2) {
          item.state = 'review';
          item.checks = [{ text: '合成原件验证', done: true }];
        }
        if (taskId === 'limit-review') {
          item.state = 'blocked';
          item.inputs = [{ name: '合成输入', source: '测试', ready: false, ref: null }];
        }
        return item;
      }),
    }],
  }));
  writeFileSync(join(directory, 'synthetic.csv'), seedBytes);
  const config = join(directory, 'seed.json');
  writeFileSync(config, JSON.stringify({
    key: 'local-synthetic-v1', title: '合成研究项目', filename: 'synthetic.csv', sourceFile: 'synthetic.csv',
    mime: 'text/csv', sourceURL: seedURL, sha256: sha(seedBytes), goal: plan.goal, plan,
  }));
  return readProjectSeed(config);
}

async function fixture(t, runtimeForm = 'native-local', configureSeed = true) {
  const directory = mkdtempSync(join(tmpdir(), 'wb-backlog-'));
  const config = { runtimeForm, stateDir: join(directory, 'state'), objectsDir: join(directory, 'objects'), host: '127.0.0.1', port: 0 };
  const app = createApp({ ...config, projectSeed: configureSeed ? syntheticSeed(directory) : null });
  t.after(async () => {
    await app.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  app.lib.initialize('Test owner', 'isolated-test-only-owner');
  const session = app.lib.login('Test owner', 'isolated-test-only-owner');
  const actor = app.lib.authenticate(session.token);
  const { port } = await app.start();
  const base = 'http://127.0.0.1:' + port;
  const ownerToken = session.token;
  const api = async (path, { method = 'GET', data, token = ownerToken, key = randomUUID() } = {}) => {
    const headers = { 'Content-Type': 'application/json', 'X-Wouldbag-Client': '1', 'Idempotency-Key': key };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetch(base + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
    const json = await response.json();
    return { status: response.status, json };
  };
  return { app, api, base, actor, directory };
}

const imported = BACKLOG_API + '/import/project-seed';
async function importPlan(api, projectId = null, key) {
  const { json: listing } = await api(imported);
  const { status, json } = await api(imported, { method: 'POST', data: { context: listing.context, projectId }, key });
  assert.equal(status, 200, JSON.stringify(json));
  return json;
}

test('native project entry imports configured synthetic original, reuses an explicit project and persists through backup restore', async t => {
  const { app, api, actor, directory } = await fixture(t);
  const original = app.lib.create(actor, { kind: 'project', type: 'project', title: '合成项目', body: '原有项目说明' });
  const retained = app.lib.create(actor, { title: '已有合成笔记', projectIds: [original.id] });
  const existingStage = app.lib.research.createStage(actor, { projectId: original.id, name: '模型验证', order: 2 });
  const importedPlan = await importPlan(api, original.id);
  assert.equal(importedPlan.projectId, original.id);
  assert.deepEqual(importedPlan.progress, { done: 2, total: 14 });
  assert.equal(importedPlan.plan.stages.length, 4);
  assert.equal(importedPlan.plan.stages[1].stageId, existingStage.id);
  assert.equal(app.lib.research.stages(actor, original.id).length, 4);
  assert.equal(app.lib.get(actor, original.id).body, original.body);
  assert.equal(app.lib.get(actor, retained.id).revision, 1);
  const source = app.lib.get(actor, importedPlan.sourceEntryId);
  assert.equal(source.sourceURL, seedURL);
  assert.deepEqual(source.projectIds, [original.id]);
  assert.equal(sha(seedBytes), source.assets[0]);
  const index = indexBacklog(importedPlan.plan);
  assert.equal(index.get('forward-group').node.title, '模型验证工作包');
  assert.equal(index.get('limit-review').node.state, 'blocked');
  assert.equal(index.get('verification').node.acceptance[0].result, 'pending');
  const again = await importPlan(api, original.id);
  assert.equal(again.alreadyImported, true);
  assert.equal(again.revision, importedPlan.revision);
  assert.equal(again.sourceEntryId, importedPlan.sourceEntryId);
  const generic = await api('/api/v1/entries/' + original.id, {
    method: 'PATCH', data: { baseRevision: importedPlan.revision, patch: { title: '合成项目 · 试点' } },
  });
  assert.equal(generic.status, 200, JSON.stringify(generic.json));
  assert.equal((await api(BACKLOG_API + '/' + original.id)).json.progress.total, 14);
  const entries = await api('/api/v1/entries?kind=project');
  assert.equal(entries.json.records[0].backlog, undefined);
  const backup = join(directory, 'snapshot');
  await app.lib.backupTo(backup);
  verifyBackup(backup);
  const restored = join(directory, 'restored');
  restoreBackup(backup, restored);
  const lib = new Library({ stateDir: join(restored, 'state'), objectsDir: join(restored, 'objects') });
  try {
    assert.equal(lib.raw(original.id).backlog.plan.stages.length, 4);
    assert.equal(lib.raw(source.id).assets[0], sha(seedBytes));
  } finally {
    lib.close();
  }
});

test('external AI gets one project, proposes idempotently and applies through the owner review path', async t => {
  const { api, base, app, actor } = await fixture(t);
  const importedPlan = await importPlan(api);
  const id = importedPlan.projectId;
  const other = app.lib.create(actor, { kind: 'project', title: '另一个科研项目' });
  const path = BACKLOG_API + '/' + id;
  const issue = await api(path + '/writers', { method: 'POST', data: { name: '本地试用 AI', context: importedPlan.context } });
  assert.equal(issue.status, 201);
  const token = issue.json.token;
  assert.ok(token);
  const { operations } = app.lib.db.prepare('SELECT count(*) AS operations FROM operations WHERE response LIKE ?').get('%' + token + '%');
  assert.equal(operations, 0);
  assert.equal((await api('/api/v1/entries', { token })).status, 403);
  assert.equal((await api(BACKLOG_API + '/' + other.id, { token })).status, 403);
  assert.equal((await api(path, { token: '' })).status, 401);
  assert.equal((await api(path, { method: 'PATCH', token, data: {} })).status, 403);
  const url = base + path;
  const view = await backlogAgentRequest({ action: 'get', url, token });
  assert.equal(view.projectId, id);
  const { plan, context, revision } = view;
  plan.goal += ' 根据团队复核结果补齐输入定义。';
  const payload = { projectId: id, context, baseRevision: revision, summary: '更新输入范围', plan };
  const proposal = await backlogAgentRequest({ action: 'propose', url, token, payload });
  assert.equal((await backlogAgentRequest({ action: 'propose', url, token, payload })).proposalId, proposal.proposalId);
  const proposals = await api(path + '/proposals');
  assert.equal(proposals.json.proposals.length, 1);
  assert.match((await api(path)).json.plan.goal, /逐项验证。$/);
  const reviewPath = path + '/proposals/' + proposal.proposalId;
  assert.equal((await api(reviewPath, { token })).status, 403);
  const actual = await api(reviewPath, { method: 'POST', data: { context, decision: 'approve' } });
  assert.equal(actual.status, 200, JSON.stringify(actual.json));
  assert.equal(actual.json.updated.revision, revision + 1);
  assert.equal(actual.json.updated.plan.goal, plan.goal);
  const revoked = await api(path + '/writers/' + issue.json.id, { method: 'DELETE', data: { context } });
  assert.equal(revoked.status, 200);
  assert.equal((await api(path, { token })).status, 401);
});

test('stale and invalid saves leave the project and pending suggestions intact', async t => {
  const { api, app, actor } = await fixture(t);
  const start = await importPlan(api);
  const path = BACKLOG_API + '/' + start.projectId;
  const bodyFor = plan => ({ context: start.context, baseRevision: start.revision, plan });
  const plan = structuredClone(start.plan);
  const tasks = indexBacklog(plan);
  const sampleTask = tasks.get('limit-review').node;
  sampleTask.depends.push(sampleTask.id);
  assert.equal((await api(path, { method: 'PATCH', data: bodyFor(plan) })).json.error.code, 'INVALID_BACKLOG');
  sampleTask.depends.pop();
  sampleTask.acceptance[0].result = 'pass';
  assert.throws(() => validateBacklog(plan), /引用证据/);
  sampleTask.acceptance[0].result = 'pending';
  sampleTask.state = 'doing';
  const suggestion = await api(path + '/proposals', { method: 'POST', data: { ...bodyFor(plan), summary: '调整执行状态' } });
  assert.equal(suggestion.status, 201);
  const outside = app.lib.create(actor, { title: '另一项目资料' });
  sampleTask.inputs[0].ref = { type: 'entry', id: outside.id, revision: 1 };
  const scope = await api(path, { method: 'PATCH', data: bodyFor(plan) });
  assert.equal(scope.json.error.code, 'BACKLOG_EVIDENCE_SCOPE');
  sampleTask.inputs[0].ref = null;
  const saved = await api(path, { method: 'PATCH', data: bodyFor(plan) });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const reviewPath = path + '/proposals/' + suggestion.json.proposalId;
  const rejected = await api(reviewPath, { method: 'POST', data: { context: start.context, decision: 'approve' } });
  assert.equal(rejected.json.error.code, 'BACKLOG_REVISION_CONFLICT');
  assert.equal((await api(reviewPath)).json.state, 'pending');
  const ignored = await api(path, { method: 'PATCH', data: { ...bodyFor(plan), baseRevision: saved.json.revision,
    context: { ...start.context, recoveryGeneration: 'older-copy' } } });
  assert.equal(ignored.json.error.code, 'BACKLOG_WORKSPACE_CHANGED');
  assert.equal(app.lib.raw(start.projectId).revision, saved.json.revision);
  assert.deepEqual(backlogProgress(saved.json.plan).count(), { done: 2, total: 14 });
});

test('multiline boundaries persist and work-item removal preserves previous revisions and linked research stages', async t => {
  const { api, app, actor } = await fixture(t);
  const project = app.lib.create(actor, { kind: 'project', title: '工作项删除测试' });
  const path = BACKLOG_API + '/' + project.id;
  const { json: initial } = await api(path);
  const boundary = '第一段：纳入的范围。\n\n第二段：验收条件。\n最后一行。';
  const item = (kind, id, children = []) => ({ ...newBacklogNode(kind, id), title: id, boundary, children });
  const prerequisite = item('task', 'prerequisite');
  const dependent = { ...item('task', 'dependent'), depends: [prerequisite.id] };
  const parent = item('task', 'parent', [prerequisite]);
  const firstPackage = item('branch', 'package-a', [parent]);
  const firstStage = item('stage', 'stage-a', [firstPackage]);
  const secondStage = item('stage', 'stage-b', [item('branch', 'package-b', [dependent])]);
  async function save(anchor, plan) {
    return api(path, { method: 'PATCH', data: { context: anchor.context, baseRevision: anchor.revision, plan } });
  }

  let result = await save(initial, { ...emptyBacklog(), boundary, stages: [firstStage, secondStage] });
  assert.equal(result.status, 200);
  const original = (await api(path)).json;
  assert.equal(original.plan.boundary, boundary);
  for (const { node } of indexBacklog(original.plan).values()) assert.equal(node.boundary, boundary);

  for (const id of [prerequisite.id, parent.id, firstPackage.id, firstStage.id]) {
    const removal = prepareBacklogRemoval(original.plan, id);
    assert.equal(removal.plan, null);
    assert.deepEqual(removal.dependents, [{ title: dependent.title, stageTitle: secondStage.title }]);
  }
  const invalid = structuredClone(original.plan);
  indexBacklog(invalid).get(parent.id).node.children = [];
  assert.equal((await save(original, invalid)).status, 400);

  const detached = structuredClone(original.plan);
  indexBacklog(detached).get(dependent.id).node.depends = [];
  result = await save(original, detached);
  assert.equal(result.status, 200);
  let current = result.json;
  const stale = prepareBacklogRemoval(original.plan, secondStage.id);
  assert.equal((await save(original, stale.plan)).status, 409);
  for (const [id, parentId] of [[prerequisite.id, parent.id], [parent.id, firstPackage.id], [firstPackage.id, firstStage.id], [firstStage.id, undefined]]) {
    const removal = prepareBacklogRemoval(current.plan, id);
    assert.equal(removal.parentId, parentId);
    assert.ok(indexBacklog(current.plan).has(id));
    result = await save(current, removal.plan);
    assert.equal(result.status, 200);
    current = (await api(path)).json;
    assert.ok(!indexBacklog(current.plan).has(id));
  }
  assert.equal(current.plan.boundary, boundary);
  assert.deepEqual(current.plan.stages.map(stage => stage.id), [secondStage.id]);
  assert.equal(app.lib.research.stages(actor, project.id).length, 2);
  assert.equal(indexBacklog(app.lib.raw(project.id, original.revision).backlog.plan).get(prerequisite.id).node.boundary, boundary);
});

test('removing a branch removes its descendants and their internal dependencies together', () => {
  const prerequisite = { ...newBacklogNode('task', 'prior'), title: '前置' };
  const successor = { ...newBacklogNode('task', 'next'), title: '后续', depends: [prerequisite.id] };
  const branch = { ...newBacklogNode('branch', 'branch'), title: '工作包', children: [prerequisite, successor] };
  const stage = { ...newBacklogNode('stage', 'stage'), title: '阶段', children: [branch] };
  const plan = validateBacklog({ ...emptyBacklog(), stages: [stage] });

  const removal = prepareBacklogRemoval(plan, branch.id);
  assert.equal(removal.descendants, 2);
  assert.deepEqual(removal.dependents, []);
  assert.deepEqual(validateBacklog(removal.plan).stages[0].children, []);
  assert.equal(indexBacklog(plan).size, 4);
});

test('history pages through saved plans, skips unrelated record revisions and remains owner-only', async t => {
  const { api, app, actor } = await fixture(t);
  const created = app.lib.create(actor, { kind: 'project', title: '历史测试' });
  const path = BACKLOG_API + '/' + created.id;
  let current = (await api(path)).json;
  for (let i = 1; i <= 23; i += 1) {
    const saved = await api(path, { method: 'PATCH', data: {
      context: current.context, baseRevision: current.revision, plan: { ...current.plan, goal: '目标 ' + i },
    } });
    assert.equal(saved.status, 200);
    current = saved.json;
  }
  const unrelated = app.lib.edit(actor, created.id, current.revision, { note: '额外说明' }).record;
  const first = (await api(path + '/history')).json;
  assert.equal(first.versions.length, 20);
  assert.equal(first.versions[0].revision, current.revision - 1);
  const second = (await api(path + '/history?before=' + first.nextBefore)).json;
  assert.equal(second.versions.length, 2);
  assert.equal(second.nextBefore, null);
  const oldest = second.versions.at(-1).revision;
  assert.equal((await api(path + '/history/' + oldest)).json.plan.goal, '目标 1');
  assert.equal((await api(path + '/history/' + unrelated.revision)).status, 400);
  assert.equal((await api(path + '/history/1')).status, 404);
  const writer = (await api(path + '/writers', { method: 'POST', data: { context: current.context, name: '本地测试令牌' } })).json;
  assert.equal((await api(path + '/history', { token: writer.token })).status, 403);
  assert.equal((await api(path + '/history/' + oldest, { token: writer.token })).status, 403);
});

test('ordinary NAS mode has no writable backlog endpoints and cannot mint backlog-only credentials', async t => {
  const { api, app, actor } = await fixture(t, 'nas');
  assert.equal((await api(imported)).status, 404);
  const group = app.lib.create(actor, { kind: 'project', title: 'NAS fixture' });
  const result = await api('/api/v1/sessions', { method: 'POST', data: { role: 'backlog-writer', projects: [group.id] } });
  assert.equal(result.status, 400);
});

test('desktop project seed endpoint remains unavailable without an explicit seed', async t => {
  const { api } = await fixture(t, 'native-local', false);
  const result = await api(imported);
  assert.equal(result.status, 404);
  assert.equal(result.json.error.code, 'PROJECT_SEED_UNAVAILABLE');
});
