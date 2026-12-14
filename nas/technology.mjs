import { IDEA_WRITE, must, now, owner, sha } from './core.mjs';
import { ideaProjectUses } from './project-relations.mjs';

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const order = (a, b) => a.localeCompare(b, 'zh-CN');
const uniqueBy = (rows, key) => [...new Map(rows.map(row => [key(row), row])).values()];

function text(value, max, label, required = false) {
  must(typeof value === 'string' && value.length <= max && (!required || value.trim()),
    'INVALID_TECHNOLOGY', '技术评估字段无效：' + label);
  return value.trim();
}

function items(value, max, label) {
  must(Array.isArray(value) && value.length <= max, 'INVALID_TECHNOLOGY', '技术评估列表无效：' + label);
  return value;
}

function distinct(value, key, label) {
  const keys = value.map(key);
  must(new Set(keys).size === keys.length, 'TECHNOLOGY_DUPLICATE', '技术评估有重复标识：' + label, 409);
  return value;
}

function url(value) {
  const raw = text(value ?? '', 2048, '来源地址');
  if (!raw) return '';
  let parsed;
  try { parsed = new URL(raw); } catch {}
  must(parsed && ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password,
    'INVALID_TECHNOLOGY', '技术来源须为不含凭据的 HTTP(S) 地址');
  return raw;
}

function score(value, max) {
  must(value == null || Number.isFinite(value) && value >= 0 && value <= max,
    'INVALID_TECHNOLOGY_SCORE', '评估分数须在 0–' + max + ' 区间');
  return value ?? null;
}

function assessments(values, projectKey, max) {
  const result = items(values ?? [], 50, '用途评估').map(value => {
    must(isObject(value), 'INVALID_TECHNOLOGY', '用途评估须为对象');
    return {
      [projectKey]: text(value[projectKey], 240, projectKey, true),
      score: score(value.score, max),
      purpose: text(value.purpose ?? '', 2000, '用途'),
      action: text(value.action ?? '', 4000, '验证动作'),
      conclusion: text(value.conclusion ?? '', 4000, '结论'),
      taskIds: distinct(items(value.taskIds ?? [], 40, '验证任务')
        .map(id => text(id, 80, '验证任务 ID', true)).sort(order), id => id, '任务 ID'),
    };
  });
  return distinct(result, value => value[projectKey], projectKey).sort((a, b) => order(a[projectKey], b[projectKey]));
}

function normalize(value) {
  must(isObject(value), 'INVALID_TECHNOLOGY', '技术评估须为对象');
  const workbook = value.workbook ?? null;
  must(workbook === null || isObject(workbook) && /^[a-f0-9]{64}$/.test(workbook.sha256) &&
    /^\d{4}-\d{2}-\d{2}$/.test(workbook.assessedOn),
  'INVALID_TECHNOLOGY', '工作簿取证需要 SHA-256 与评估日期');
  const sources = items(value.sources ?? [], 100, '来源').map(source => {
    must(isObject(source), 'INVALID_TECHNOLOGY', '来源须为对象');
    const link = url(source.url);
    const legacyId = text(source.legacyId ?? '', 80, '旧来源编号');
    must(link || legacyId, 'INVALID_TECHNOLOGY', '每条来源须有原址或旧编号');
    return { legacyId, url: link, note: text(source.note ?? '', 4000, '来源说明') };
  });
  return {
    name: text(value.name, 240, '技术名称', true),
    legacyIds: distinct(items(value.legacyIds ?? [], 30, '旧项目编号')
      .map(id => text(id, 80, '旧项目编号', true)).sort(order), id => id, '旧项目编号'),
    aliases: distinct(items(value.aliases ?? [], 30, '别名')
      .map(alias => text(alias, 240, '别名', true)).sort(order), alias => alias, '别名'),
    canonicalUrl: url(value.canonicalUrl),
    version: text(value.version ?? '', 240, '技术版本'),
    classification: text(value.classification ?? '', 240, '类别'),
    overallScore: score(value.overallScore, 100),
    grade: text(value.grade ?? '', 80, '等级'),
    reason: text(value.reason ?? '', 4000, '评分依据'),
    action: text(value.action ?? '', 4000, '建议动作'),
    sources: distinct(sources, source => JSON.stringify([source.legacyId, source.url]), '来源编号/原址')
      .sort((a, b) => order(a.legacyId, b.legacyId) || order(a.url, b.url)),
    legacyAssessments: assessments(value.legacyAssessments, 'target', 5),
    projectAssessments: assessments(value.projectAssessments, 'projectId', 5),
    workbook: workbook && { version: text(workbook.version, 80, '工作簿版本', true),
      sha256: workbook.sha256, assessedOn: workbook.assessedOn },
  };
}

export class TechnologyEvaluations {
  constructor(lib, ideas) {
    this.lib = lib;
    this.ideas = ideas;
  }

  context() {
    return { workspaceId: this.lib.setting('workspaceId'), recoveryGeneration: this.lib.setting('recoveryGeneration') };
  }

  guard(actor, body) {
    owner(actor);
    const current = this.context();
    must(body?.context?.workspaceId === current.workspaceId &&
      body.context.recoveryGeneration === current.recoveryGeneration,
    'TECHNOLOGY_WORKSPACE_CHANGED', '工作区或恢复代次已变化，请使用当前库重新预览', 409);
  }

  records(actor) {
    owner(actor);
    return this.lib.db.prepare(`SELECT record FROM entries
      WHERE kind='idea' AND deleted=0 AND json_type(record,'$.technology')='object'
      AND json_extract(record,'$.technologyMerge.targetId') IS NULL`).all()
      .map(row => JSON.parse(row.record));
  }

  view(actor, projectId) {
    owner(actor);
    if (projectId) {
      const project = this.lib.get(actor, projectId);
      must(project.kind === 'project' && !project.deletedAt, 'INVALID_PROJECT', '请选择在用项目');
    }
    const rows = this.records(actor).flatMap(record => {
      const { id: entryId, revision, title, technology, updatedAt } = record;
      const assessment = technology.projectAssessments.find(item => item.projectId === projectId) ?? null;
      const projectUses = ideaProjectUses(this.lib, actor, record, projectId);
      if (projectId && !projectUses.length) return [];
      return [{ entryId, revision, title, technology, updatedAt, assessment, projectUses }];
    });
    rows.sort((a, b) => order(a.technology.name, b.technology.name) || order(a.entryId, b.entryId));
    const targets = new Map();
    for (const { technology } of rows) for (const row of technology.legacyAssessments) {
      if (!targets.has(row.target)) targets.set(row.target, []);
      targets.get(row.target).push(row.score);
    }
    const stats = values => ({ thresholds: [4, 3, 1].map(min => values.filter(value => value !== null && value >= min).length),
      unscored: rows.length - values.filter(value => value !== null).length });
    return { ...this.context(), generatedAt: now(),
      filter: { projectId: projectId || null, included: '有技术评估的在用灵感，按技术名称及 entryId 排序' }, rows,
      summary: { entities: rows.length, overallScored: rows.filter(row => row.technology.overallScore !== null).length,
        legacyAdaptation: [...targets].sort(([a], [b]) => order(a, b)).map(([target, values]) => ({ target, ...stats(values) })),
        projectAdaptation: projectId ? stats(rows.map(row => row.assessment?.score ?? null)) : null } };
  }

  prepare(actor, body) {
    this.guard(actor, body);
    const changes = items(body.changes, 100, '待更新灵感');
    must(changes.length > 0, 'INVALID_TECHNOLOGY', '请选择至少一条既有灵感');
    const current = new Map(this.records(actor).map(record => [record.id, record.technology]));
    const prepared = distinct(changes.map(change => {
      must(isObject(change), 'INVALID_TECHNOLOGY', '更新项须为对象');
      const record = this.ideas.get(actor, change.entryId);
      must(!record.deletedAt, 'IDEA_TRASHED', '请先恢复该灵感', 409);
      must(!record.technologyMerge, 'TECHNOLOGY_MERGED', '请到主技术记录查看合并或先撤销合并', 409);
      const technology = normalize(change.technology);
      const unchanged = equal(technology, record.technology);
      must(Number.isSafeInteger(change.baseRevision) && change.baseRevision > 0,
        'PRECONDITION_REQUIRED', '需要当前灵感修订号', 428);
      must(unchanged || record.revision === change.baseRevision, 'TECHNOLOGY_REVISION_CONFLICT',
        '灵感已有新修订，请保留预览内容并核对：' + record.title, 409);
      for (const row of technology.projectAssessments) {
        const project = this.lib.get(actor, row.projectId);
        must(project.kind === 'project' && !project.deletedAt, 'INVALID_PROJECT', '评估须关联在用项目');
      }
      current.set(record.id, technology);
      return { entryId: record.id, title: record.title, baseRevision: record.revision, unchanged, technology };
    }), row => row.entryId, '灵感 ID');
    distinct([...current].flatMap(([id, technology]) => technology.legacyIds.map(legacyId => ({ id, legacyId }))),
      item => item.legacyId, '旧项目编号映射');
    const context = this.context();
    return { context, changes: prepared, previewDigest: sha(JSON.stringify([context, prepared])) };
  }

  apply(actor, body) {
    const prepared = this.prepare(actor, body);
    must(prepared.previewDigest === body.previewDigest, 'TECHNOLOGY_PREVIEW_CHANGED', '预览已变化，请重新核对', 409);
    const records = prepared.changes.map(row => {
      if (row.unchanged) return { entryId: row.entryId, revision: row.baseRevision, unchanged: true };
      const result = this.lib.edit(actor, row.entryId, row.baseRevision, {},
        { ideaWrite: IDEA_WRITE, ideaMetadata: { technology: row.technology } });
      must(result.status === 200, 'TECHNOLOGY_REVISION_CONFLICT', '写入前灵感修订已变化', 409);
      return { entryId: row.entryId, revision: result.record.revision, unchanged: false };
    });
    return { context: this.context(), verifiedAt: now(), records };
  }

  mergePreview(actor, body) {
    this.guard(actor, body);
    const target = this.ideas.get(actor, body.targetId), source = this.ideas.get(actor, body.sourceId);
    must(target.id !== source.id && target.technology && source.technology && !target.deletedAt && !source.deletedAt,
      'TECHNOLOGY_MERGE_TARGET', '请选择两个不同的在用技术记录');
    must(target.revision === body.targetRevision && source.revision === body.sourceRevision,
      'TECHNOLOGY_REVISION_CONFLICT', '来源或主技术记录已修订，请重新预览', 409);
    if (body.undo === true) {
      const event = source.technologyMerge;
      must(event?.targetId === target.id, 'TECHNOLOGY_MERGE_NOT_FOUND', '本次合并记录不存在', 409);
      const merged = this.ideas.get(actor, target.id, event.targetRevision);
      must(equal(target.technology, merged.technology), 'TECHNOLOGY_MERGE_CHANGED',
        '主记录评估已变化，请从最近一次合并向前核对', 409);
      const prior = this.ideas.get(actor, target.id, event.targetBaseRevision);
      return this.mergeResult(body, target, source, prior.technology, []);
    }
    const [main, other] = [target.technology, source.technology];
    must(!target.technologyMerge && !source.technologyMerge && !this.lib.db.prepare(
      "SELECT 1 FROM entries WHERE json_extract(record,'$.technologyMerge.targetId')=? LIMIT 1").get(source.id),
    'TECHNOLOGY_MERGE_CHAIN', '请使用在用独立记录。已有合并请从主记录处理', 409);
    must(main.canonicalUrl && main.canonicalUrl === other.canonicalUrl && main.version === other.version,
      'TECHNOLOGY_MERGE_IDENTITY', '官方实体地址和版本须一致；原帖地址不能作为合并依据', 409);
    const conflicts = ['overallScore', 'grade', 'reason', 'action', 'legacyAssessments', 'projectAssessments']
      .filter(field => !equal(main[field], other[field]));
    const technology = normalize({ ...main,
      legacyIds: [...new Set([...main.legacyIds, ...other.legacyIds])],
      aliases: [...new Set([...main.aliases, ...other.aliases, other.name])],
      sources: uniqueBy([...other.sources, ...main.sources], row => JSON.stringify([row.legacyId, row.url])),
      projectAssessments: uniqueBy([...other.projectAssessments, ...main.projectAssessments], row => row.projectId),
      legacyAssessments: uniqueBy([...other.legacyAssessments, ...main.legacyAssessments], row => row.target),
    });
    return this.mergeResult(body, target, source, technology, conflicts);
  }

  mergeResult(body, target, source, technology, conflicts) {
    const context = this.context();
    const preview = { context, undo: body.undo === true, conflicts, technology,
      target: { entryId: target.id, revision: target.revision, title: target.title },
      source: { entryId: source.id, revision: source.revision, title: source.title } };
    return { ...preview, previewDigest: sha(JSON.stringify(preview)) };
  }

  merge(actor, body) {
    const preview = this.mergePreview(actor, body);
    must(preview.previewDigest === body.previewDigest, 'TECHNOLOGY_PREVIEW_CHANGED', '请使用当前合并预览', 409);
    must(!preview.conflicts.length || body.keepTargetAssessment === true,
      'TECHNOLOGY_MERGE_CONFLICT', '两条记录有评分或结论差异，请核对后确认沿用主记录评估', 409);
    const target = this.lib.edit(actor, preview.target.entryId, preview.target.revision, {},
      { ideaWrite: IDEA_WRITE, ideaMetadata: { technology: preview.technology } });
    const technologyMerge = preview.undo ? null : { targetId: target.record.id, targetRevision: target.record.revision,
      targetBaseRevision: preview.target.revision, sourceBaseRevision: preview.source.revision, at: now() };
    const source = this.lib.edit(actor, preview.source.entryId, preview.source.revision, {},
      { ideaWrite: IDEA_WRITE, ideaMetadata: { technologyMerge } });
    return { context: preview.context, undo: preview.undo, verifiedAt: now(),
      target: { entryId: target.record.id, revision: target.record.revision },
      source: { entryId: source.record.id, revision: source.record.revision } };
  }
}
