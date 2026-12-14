import { Fault, must, now, owner, sha } from './core.mjs';
import {
  backlogChanges, backlogProgress, backlogReferences, emptyBacklog, indexBacklog, validateBacklog,
} from './web/backlog-model.mjs';
import { CHAT_PLAN_FORMAT, normalizeChatPacket } from './web/chat-plan-packet.mjs';
import { bridgeDraft } from './web/nas-bridge-format.mjs';
import { projectContinuation } from './project-continuation.mjs';

export const BACKLOG_WRITER = 'backlog-writer';
export const BACKLOG_PROPOSAL = 'project-backlog-update';
export const BACKLOG_API = '/api/v1/project-backlog';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function isBacklogDesktop(config) {
  return config.runtimeForm === 'native-local' && config.host === '127.0.0.1';
}

function checkedPlan(raw) {
  try {
    return validateBacklog(raw);
  } catch (error) {
    if (error.code !== 'INVALID_BACKLOG') throw error;
    throw new Fault(error.code, error.message);
  }
}

function assertIntent(input) {
  must(input && typeof input === 'object' && !Array.isArray(input), 'INVALID_BACKLOG_REQUEST', '请求须为对象');
}

function requireId(id) {
  must(typeof id === 'string' && uuid.test(id), 'INVALID_ID', '项目或工作项标识无效');
  return id;
}

export class ProjectBacklog {
  constructor(lib, bridge = null, projectSeed = null) {
    this.projectSeed = projectSeed;
    this.lib = lib;
    this.db = lib.db;
    this.bridge = bridge;
  }

  context() {
    return { workspaceId: this.lib.setting('workspaceId'), recoveryGeneration: this.lib.setting('recoveryGeneration') };
  }

  assertContext(body) {
    assertIntent(body);
    const { workspaceId, recoveryGeneration } = this.context();
    must(body.context?.workspaceId === workspaceId && body.context?.recoveryGeneration === recoveryGeneration,
      'BACKLOG_WORKSPACE_CHANGED', '资料库或恢复代际已变化，请重新打开项目', 409);
  }

  project(actor, id, allowWriter = false) {
    requireId(id);
    if (actor.role === BACKLOG_WRITER) {
      must(allowWriter && actor.projects.includes(id), 'FORBIDDEN', '此令牌仅能向获准项目提交建议', 403);
    } else owner(actor);
    const project = this.lib.raw(id);
    must(project.kind === 'project' && !project.deletedAt, 'INVALID_PROJECT', '请使用在用项目', 409);
    return project;
  }

  currentPlan(project, actor) {
    if (project.backlog) return checkedPlan(project.backlog.plan);
    const plan = emptyBacklog();
    plan.goal = project.body.slice(0, 2400);
    if (actor.role === 'owner') {
      plan.stages = this.lib.research.stages(actor, project.id).filter(stage => !stage.deletedAt).map(stage => ({
        id: stage.id, kind: 'stage', stageId: stage.id, title: stage.name, goal: '', output: '', boundary: '', children: [],
      }));
    }
    return plan;
  }

  get(actor, id) {
    const project = this.project(actor, id, true);
    const plan = this.currentPlan(project, actor);
    return {
      context: this.context(), projectId: project.id, title: project.title, revision: project.revision,
      plan, progress: backlogProgress(plan).count(), initialized: Boolean(project.backlog), updatedAt: project.backlog?.updatedAt ?? null,
      quickAcceptance: true,
    };
  }

  history(actor, id, before) {
    const project = this.project(actor, id);
    const cursor = before == null ? project.revision : Number(before);
    must(Number.isSafeInteger(cursor) && cursor > 0 && cursor <= project.revision,
      'INVALID_REVISION', '项目修订标识无效');
    const rows = this.db.prepare(`
      SELECT revision, json_extract(record, '$.backlog.plan') AS plan,
             json_extract(record, '$.backlog.updatedAt') AS savedAt
      FROM revisions WHERE entry_id=? AND revision<=? AND json_type(record, '$.backlog.plan')='object'
      ORDER BY revision DESC
    `).iterate(id, cursor);
    const versions = [];
    let previousPlan;
    for (const row of rows) {
      if (row.revision === cursor || row.plan === previousPlan) {
        previousPlan = row.plan;
        continue;
      }
      if (versions.length === 20) return { versions, nextBefore: versions.at(-1).revision };
      versions.push({ revision: row.revision, savedAt: row.savedAt });
      previousPlan = row.plan;
    }
    return { versions, nextBefore: null };
  }

  historicalPlan(actor, id, revision) {
    const project = this.project(actor, id);
    const number = Number(revision);
    must(Number.isSafeInteger(number) && number > 0 && number < project.revision,
      'INVALID_REVISION', '请选择较早的项目修订');
    const { backlog } = this.lib.raw(id, number);
    must(backlog, 'NOT_FOUND', '此修订尚未保存项目脉络', 404);
    return { revision: number, savedAt: backlog.updatedAt, plan: checkedPlan(backlog.plan) };
  }

  assertRevision(project, baseRevision) {
    must(Number.isSafeInteger(baseRevision) && baseRevision === project.revision,
      'BACKLOG_REVISION_CONFLICT', '项目已更新，请读取新修订并合并后再提交', 409);
  }

  projectEntry(actor, projectId, id, revision) {
    const current = this.lib.get(actor, id);
    const source = this.lib.get(actor, id, revision);
    const belongs = entry => !entry.deletedAt && (entry.id === projectId || entry.projectIds.includes(projectId));
    must(belongs(current) && belongs(source), 'BACKLOG_EVIDENCE_SCOPE', '资料修订须属于当前项目', 409);
    return source;
  }

  evidenceFiles(actor, id, entryId, revision) {
    this.project(actor, id);
    const n = Number(revision);
    must(Number.isSafeInteger(n) && n > 0, 'INVALID_REVISION', '请选择资料的固定修订');
    const source = this.projectEntry(actor, id, requireId(entryId), n);
    return { files: source.assets.map(hash => {
      const { name, size, mime } = this.lib.assetMetadata(actor, hash);
      return { hash, name, size, pdf: mime === 'application/pdf' || /\.pdf$/i.test(name) };
    }) };
  }

  validateLinks(actor, project, plan) {
    const scoped = actor.role === BACKLOG_WRITER ? { ...actor, role: 'agent' } : actor;
    for (const stage of plan.stages) {
      if (!stage.stageId) continue;
      const resolved = this.lib.research.stage(scoped, stage.stageId);
      must(resolved.projectId === project.id && !resolved.deletedAt,
        'BACKLOG_STAGE_SCOPE', '研究阶段须属于当前项目并处于启用状态', 409);
    }
    for (const item of backlogReferences(plan)) {
      let belongs = false;
      if (item.type === 'entry') {
        const source = this.projectEntry(scoped, project.id, item.id, item.revision);
        if (item.asset) {
          must(source.assets.includes(item.asset), 'BACKLOG_EVIDENCE_ASSET', '原件须属于选定资料修订', 409);
          if (item.page) {
            const { mime, name } = this.lib.assetMetadata(scoped, item.asset);
            must(mime === 'application/pdf' || /\.pdf$/i.test(name), 'BACKLOG_EVIDENCE_PAGE', '页码仅适用于 PDF 原件', 409);
          }
        }
        belongs = true;
      } else if (item.type === 'version') {
        const version = this.lib.research.base(scoped, item.id);
        belongs = version.projectId === project.id && !version.deletedAt;
      } else {
        const { receipt } = this.lib.deliveries.receiptMetadata(scoped, item.id);
        belongs = receipt.projectId === project.id;
      }
      must(belongs, 'BACKLOG_EVIDENCE_SCOPE', '资料修订、研究版本与交付回执须属于当前项目', 409);
    }
  }

  linkStages(actor, project, plan) {
    const active = this.lib.research.stages(actor, project.id).filter(item => !item.deletedAt);
    const used = new Set(plan.stages.flatMap(stage => stage.stageId ? [stage.stageId] : []));
    let nextOrder = Math.max(0, ...active.map(stage => stage.order)) + 1;
    for (const stage of plan.stages) {
      if (stage.stageId) continue;
      const matching = active.filter(item => item.name === stage.title && !used.has(item.id));
      must(matching.length < 2, 'BACKLOG_STAGE_AMBIGUOUS', '同名研究阶段有多个，请填入具体阶段标识', 409);
      const linked = matching[0] || this.lib.research.createStage(actor, {
        projectId: project.id, name: stage.title, order: nextOrder++,
      });
      stage.stageId = linked.id;
      used.add(linked.id);
    }
    return checkedPlan(plan);
  }

  persist(actor, project, plan, origin = project.backlog?.origin ?? null) {
    this.validateLinks(actor, project, plan);
    const linked = this.linkStages(actor, project, plan);
    this.lib.edit(actor, project.id, project.revision, {}, {
      backlog: { plan: linked, origin, updatedAt: now() },
    });
    return this.get(actor, project.id);
  }

  update(actor, id, body) {
    this.assertContext(body);
    const project = this.project(actor, id);
    this.assertRevision(project, body.baseRevision);
    return this.persist(actor, project, checkedPlan(body.plan));
  }

  previewImport(actor) {
    owner(actor);
    const seed = this.projectSeed;
    must(seed, 'PROJECT_SEED_UNAVAILABLE', '本库没有配置项目种子。', 404);
    const projects = this.lib.search(actor, { kind: 'project' });
    return {
      context: this.context(), title: seed.title, filename: seed.filename,
      projects: projects.map(project => ({
        id: project.id, title: project.title, initialized: Boolean(project.backlog),
        alreadyImported: project.backlog?.origin?.key === seed.key,
      })),
      matchingProjects: projects.filter(project => seed.aliases.includes(project.title.trim())).map(project => project.id),
    };
  }

  importProjectSeed(actor, body) {
    const seed = this.projectSeed;
    this.assertContext(body);
    const { matchingProjects } = this.previewImport(actor);
    let project;
    if (body.projectId) project = this.project(actor, body.projectId);
    else {
      must(matchingProjects.length < 2, 'BACKLOG_IMPORT_AMBIGUOUS', '已有多个同名项目，请明确选择目标', 409);
      if (matchingProjects.length) project = this.project(actor, matchingProjects[0]);
    }
    if (project?.backlog?.origin?.key === seed.key) {
      return { ...this.get(actor, project.id), alreadyImported: true, sourceEntryId: project.backlog.origin.sourceEntryId };
    }
    must(!project?.backlog, 'BACKLOG_EXISTS', '该项目已有脉络，请先查阅其现有内容', 409);
    checkedPlan(seed.planFor({ type: 'entry', id: '00000000-0000-0000-0000-000000000000', revision: 1 }));
    const bytes = seed.bytes();
    const asset = this.lib.putAsset(actor, bytes, seed.filename, seed.mime, seed.sha256);
    if (!project) project = this.lib.create(actor, {
      kind: 'project', type: 'project', title: seed.title, body: seed.goal,
    });
    const prior = this.lib.search(actor, { kind: 'resource', projectId: project.id })
      .find(record => record.assets.includes(asset.hash));
    const source = prior || this.lib.create(actor, {
      kind: 'resource', type: 'reference', title: seed.filename, projectIds: [project.id],
      assets: [asset.hash], sourceURL: seed.sourceURL,
      provenance: { originalName: seed.filename, projectBacklogSeed: seed.key },
    });
    const plan = checkedPlan(seed.planFor({ type: 'entry', id: source.id, revision: source.revision }));
    return {
      ...this.persist(actor, project, plan, { key: seed.key, sourceEntryId: source.id }),
      alreadyImported: false, sourceEntryId: source.id,
    };
  }

  prepareProposal(actor, id, body) {
    this.assertContext(body);
    const project = this.project(actor, id, true);
    this.assertRevision(project, body.baseRevision);
    must(project.backlog || actor.role === 'owner', 'BACKLOG_NOT_INITIALIZED', '所有者建立项目脉络后可提交建议', 409);
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    must(summary && summary.length <= 500, 'INVALID_BACKLOG_SUMMARY', '请填写 1 至 500 字的改动说明');
    const plan = checkedPlan(body.plan);
    this.validateLinks(actor, project, plan);
    let handoff;
    if (body.handoff) {
      owner(actor);
      must(this.bridge, 'NAS_BRIDGE_DISABLED', '当前库未启用 NAS 审核回传。', 409);
      const { mode, title } = body.handoff;
      try { handoff = { ...bridgeDraft(body.handoff), mode }; }
      catch { throw new Fault('NAS_BRIDGE_DRAFT', '云端草稿的交接标识无效。'); }
      must(['append', 'revision'].includes(mode), 'NAS_BRIDGE_DRAFT', '云端草稿的模式无效。');
      if (mode === 'revision') {
        must(typeof title === 'string' && title.trim() && title.trim().length <= 240, 'NAS_BRIDGE_DRAFT', '云端草稿名称无效。');
        const source = normalizeChatPacket({ format: CHAT_PLAN_FORMAT, mode, title, summary, plan,
          projectId: id, context: this.context(), baseRevision: body.baseRevision });
        must(sha(JSON.stringify(source)) === handoff.draftSha256, 'NAS_BRIDGE_DRAFT_HASH', '建议正文与云端草稿哈希不同。', 409);
      }
    }
    const diff = backlogChanges(this.currentPlan(project, actor), plan);
    must(diff.projectEdited || diff.stageOrderChanged || diff.added.length || diff.removed.length || diff.edited.length,
      'BACKLOG_UNCHANGED', '没有发现项目脉络变更', 409);
    return {
      kind: BACKLOG_PROPOSAL, projectId: id, baseRevision: body.baseRevision,
      context: this.context(), submittedBy: actor.name, summary, plan, diff, ...(handoff ? { handoff } : {}),
    };
  }

  propose(actor, id, body, { source } = {}) {
    const prepared = this.prepareProposal(actor, id, body);
    const proposalId = this.lib.propose(actor, { ...prepared, ...(source ? { source } : {}) });
    return { status: 201, proposalId, state: 'pending', baseRevision: body.baseRevision };
  }

  pending(actor, id) {
    this.project(actor, id);
    const rows = this.db.prepare(
      "SELECT id,state,created,data FROM proposals WHERE state='pending' AND json_extract(data,'$.kind')=? AND json_extract(data,'$.projectId')=? ORDER BY rowid DESC LIMIT 50",
    ).all(BACKLOG_PROPOSAL, id);
    return { proposals: rows.map(row => {
      const { plan, context, ...metadata } = JSON.parse(row.data);
      return { id: row.id, created: row.created, staleWorkspace: context?.recoveryGeneration !== this.context().recoveryGeneration, ...metadata };
    }) };
  }

  proposal(actor, id, proposalId) {
    this.project(actor, id);
    const row = this.db.prepare('SELECT * FROM proposals WHERE id=?').get(requireId(proposalId));
    const data = row && JSON.parse(row.data);
    must(data?.kind === BACKLOG_PROPOSAL && data.projectId === id, 'NOT_FOUND', '项目写入建议不存在', 404);
    return { id: row.id, state: row.state, created: row.created, ...data };
  }

  receipt(actor, id, proposalId) {
    const { id: receiptId, state, created, baseRevision, appliedRevision, reviewedAt, summary, source, diff } =
      this.proposal(actor, id, proposalId);
    return { proposalId: receiptId, projectId: id, workspaceId: this.context().workspaceId,
      state, created, baseRevision, appliedRevision: appliedRevision ?? null, reviewedAt: reviewedAt ?? null,
      summary, source: source ?? null,
      changes: { added: diff.added.length, edited: diff.edited.length, removed: diff.removed.length,
        projectEdited: diff.projectEdited, stageOrderChanged: diff.stageOrderChanged },
      workItems: ['added', 'edited', 'removed'].flatMap(type => diff[type].slice(0, 15).map(item => ({ type, ...item }))) };
  }

  receipts(actor, id) {
    this.project(actor, id);
    const rows = this.db.prepare(
      "SELECT id FROM proposals WHERE json_extract(data,'$.kind')=? AND json_extract(data,'$.projectId')=? ORDER BY rowid DESC LIMIT 30",
    ).all(BACKLOG_PROPOSAL, id);
    return { receipts: rows.map(row => this.receipt(actor, id, row.id)) };
  }

  review(actor, id, proposalId, body) {
    this.assertContext(body);
    const project = this.project(actor, id);
    const proposal = this.proposal(actor, id, proposalId);
    must(proposal.state === 'pending', 'REVIEW_CLOSED', '建议已经处理', 409);
    must(['approve', 'reject'].includes(body.decision), 'INVALID_DECISION', '审核决定无效');
    let updated = null;
    if (body.decision === 'approve') {
      this.assertContext(proposal);
      this.assertRevision(project, proposal.baseRevision);
      updated = this.persist(actor, project, checkedPlan(proposal.plan));
    }
    const state = body.decision === 'approve' ? 'approved' : 'rejected';
    this.db.prepare("UPDATE proposals SET state=?,data=json_set(data,'$.reviewedAt',?,'$.appliedRevision',?) WHERE id=?")
      .run(state, now(), updated?.revision ?? null, proposalId);
    const nasReceipt = this.bridge?.queueReview(proposal, updated?.revision, state);
    return { proposalId, state, updated, ...(nasReceipt ? { nasReceipt } : {}) };
  }

  writers(actor, id) {
    this.project(actor, id);
    return { writers: this.db.prepare(
      "SELECT id,name,expires,revoked FROM sessions WHERE role=? AND projects=? AND revoked=0 AND expires>? ORDER BY rowid DESC",
    ).all(BACKLOG_WRITER, JSON.stringify([id]), now()) };
  }

  issueWriter(actor, id, body) {
    this.assertContext(body);
    const project = this.project(actor, id);
    must(project.backlog, 'BACKLOG_NOT_INITIALIZED', '请先保存该项目的脉络', 409);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    must(name && name.length <= 80, 'INVALID_NAME', '请填写 AI 连接名称');
    return this.lib.newSession(actor, { name, role: BACKLOG_WRITER, projects: [id] }, { nativeBacklogWriter: true });
  }

  revokeWriter(actor, id, sessionId, body) {
    this.assertContext(body);
    this.project(actor, id);
    const row = this.db.prepare('SELECT role,projects FROM sessions WHERE id=?').get(requireId(sessionId));
    must(row?.role === BACKLOG_WRITER && row.projects === JSON.stringify([id]), 'NOT_FOUND', '项目写入连接不存在', 404);
    return this.lib.revoke(actor, sessionId);
  }
}

export function dispatchBacklog(service, { actor, method, path, body, send, mutate, query }) {
  const respond = data => send(200, data);
  if (path === BACKLOG_API + '/import/project-seed') {
    owner(actor);
    if (method === 'GET') return respond(service.previewImport(actor));
    if (method === 'POST') return mutate(() => service.importProjectSeed(actor, body), () => {
      owner(actor);
      service.assertContext(body);
      if (body.projectId) service.project(actor, body.projectId);
    });
  }
  const route = path.slice(BACKLOG_API.length).match(/^\/([^/]+)(?:\/(proposals|writers|history|evidence|receipts|continuation)(?:\/([^/]+))?)?$/);
  if (route) {
    const [, id, group, child] = route;
    const guard = () => service.project(actor, id, method === 'GET' && !group || method === 'POST' && group === 'proposals' && !child);
    guard();
    const write = fn => mutate(fn, () => { guard(); service.assertContext(body); });
    if (!group && method === 'GET') return respond(service.get(actor, id));
    if (!group && method === 'PATCH') return write(() => service.update(actor, id, body));
    if (group === 'continuation' && !child && method === 'GET')
      return respond(projectContinuation(service, actor, id, query?.get('revision')));
    if (group === 'history' && method === 'GET') return respond(child ?
      service.historicalPlan(actor, id, child) : service.history(actor, id, query?.get('before')));
    if (group === 'evidence' && child && method === 'GET') return respond(service.evidenceFiles(actor, id, child, query?.get('revision')));
    if (group === 'receipts' && !child && method === 'GET') return respond(service.receipts(actor, id));
    if (group === 'proposals' && !child && method === 'POST') return write(() => service.propose(actor, id, body));
    if (group === 'proposals' && !child && method === 'GET') return respond(service.pending(actor, id));
    if (group === 'proposals' && child && method === 'GET') return respond(service.proposal(actor, id, child));
    if (group === 'proposals' && child && method === 'POST') return write(() => service.review(actor, id, child, body));
    if (group === 'writers' && !child && method === 'GET') return respond(service.writers(actor, id));
    // The token is sent once; response caching would retain its plaintext.
    if (group === 'writers' && !child && method === 'POST') return send(201, service.issueWriter(actor, id, body));
    if (group === 'writers' && child && method === 'DELETE') return write(() => service.revokeWriter(actor, id, child, body));
  }
  throw new Fault('NOT_FOUND', '项目脉络接口不存在', 404);
}
