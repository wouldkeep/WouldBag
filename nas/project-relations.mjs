import { IDEA_WRITE, must, now, owner } from './core.mjs';

export const projectRoles = Object.freeze({
  collected: '整理来源',
  candidate: '候选适用',
  trial: '正在试用',
  adopted: '已采用',
});

export function ideaProjectUses(lib, actor, idea, onlyProjectId) {
  const assessments = new Map((idea.technology?.projectAssessments ?? []).map(row => [row.projectId, row]));
  const relations = new Map((idea.projectRelations ?? []).map(row => [row.projectId, row]));
  const validations = new Map();
  for (const row of idea.validationLinks ?? []) {
    if (!validations.has(row.projectId)) validations.set(row.projectId, []);
    validations.get(row.projectId).push(row);
  }
  const selected = new Set([...idea.projectIds, ...relations.keys(), ...assessments.keys(), ...validations.keys()]);
  return [...selected].filter(id => !onlyProjectId || onlyProjectId === id).sort().flatMap(projectId => {
    let project;
    try { project = lib.get(actor, projectId); }
    catch (error) { if (error.status === 404) return []; throw error; }
    if (project.kind !== 'project' || project.deletedAt) return [];
    const assessment = assessments.get(projectId);
    const relation = relations.get(projectId);
    const trials = validations.get(projectId) ?? [];
    return [{
      projectId, projectTitle: project.title, projectRevision: project.revision,
      role: relation?.role ?? null, roleLabel: projectRoles[relation?.role] ?? null,
      locked: relation?.locked ?? null, relationNote: relation?.note ?? '',
      score: assessment?.score ?? null, purpose: assessment?.purpose ?? '',
      action: assessment?.action ?? '', conclusion: assessment?.conclusion ?? '',
      taskIds: [...new Set([...(assessment?.taskIds ?? []), ...trials.map(row => row.taskId)])],
      validations: trials,
    }];
  });
}
const key = value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

function mentions(body) {
  const found = [];
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?(适配(?:项目|方向)?|待关联项目|候选适用|对应项目|适用项目|整理来源|收藏项目)(?:\*\*)?\s*[：:](?:\*\*)?\s*(.+)$/);
    if (!match) continue;
    const collected = match[1] === '整理来源' || match[1] === '收藏项目';
    const target = match[2].replace(/（当前 Windows 项目清单未找到唯一匹配，暂不建立关系）$/, '');
    for (const alias of target.split(/[；;、，,]/).map(value => value.trim()).filter(value => value.length && value.length <= 240)) {
      found.push({ alias, role: collected ? 'collected' : 'candidate', source: line.trim().slice(0, 1000) });
    }
  }
  return [...new Map(found.map(row => [JSON.stringify([key(row.alias), row.role]), row])).values()].slice(0, 50);
}

function aliasIndex(lib) {
  const projects = lib.db.prepare("SELECT record FROM entries WHERE kind='project' AND deleted=0").all()
    .map(row => JSON.parse(row.record));
  const aliases = new Map();
  for (const project of projects) {
    for (const alias of new Set([project.title, ...(project.projectAliases ?? [])].map(key))) {
      if (!aliases.has(alias)) aliases.set(alias, []);
      aliases.get(alias).push({ id: project.id, title: project.title });
    }
  }
  return aliases;
}

export function projectLinkSuggestions(lib, actor, idea, aliases) {
  owner(actor);
  aliases ??= aliasIndex(lib);
  const relationByProject = new Map((idea.projectRelations ?? []).map(relation => [relation.projectId, relation]));
  return mentions(idea.body).flatMap(row => {
    const candidates = aliases.get(key(row.alias)) ?? [];
    if (candidates.length === 1 && relationByProject.get(candidates[0].id)?.locked) return [];
    if (candidates.length === 1 && idea.projectIds.includes(candidates[0].id))
      return [{ ...row, candidates, state: 'linked' }];
    return [{ ...row, candidates, state: candidates.length > 1 ? 'ambiguous' : candidates.length ? 'suggested' : 'unresolved' }];
  });
}

export function projectLinkQueue(lib, actor, { limit = 30, offset = 0, snapshot } = {}) {
  owner(actor);
  limit = Number(limit);
  offset = Number(offset);
  must(Number.isSafeInteger(limit) && limit >= 1 && limit <= 50 && Number.isSafeInteger(offset) && offset >= 0,
    'INVALID_PAGE', '每页须为 1–50 条');
  const current = String(lib.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').get().seq);
  must(!snapshot || current === snapshot, 'SEARCH_CHANGED', '项目或灵感已变化，请从第一页重新读取', 409);
  const aliases = aliasIndex(lib);
  const records = lib.db.prepare("SELECT record FROM entries WHERE kind='idea' AND deleted=0 ORDER BY rowid DESC,id").all().flatMap(row => {
    const idea = JSON.parse(row.record);
    const suggestions = projectLinkSuggestions(lib, actor, idea, aliases).filter(row => row.state !== 'linked');
    return suggestions.length ? [{ id: idea.id, revision: idea.revision, title: idea.title, suggestions }] : [];
  });
  return { records: records.slice(offset, offset + limit), snapshot: current, total: records.length,
    nextOffset: offset + limit < records.length ? offset + limit : null };
}

export function setProjectRelation(lib, ideas, actor, id, input, { automatic = false } = {}) {
  owner(actor);
  const record = ideas.get(actor, id);
  must(!record.deletedAt, 'IDEA_TRASHED', '请先恢复灵感', 409);
  must(Number.isSafeInteger(input?.baseRevision) && input.baseRevision > 0, 'PRECONDITION_REQUIRED', '需要灵感修订号', 428);
  const project = lib.get(actor, input.projectId);
  must(project.kind === 'project' && !project.deletedAt, 'INVALID_PROJECT', '请选择在用项目');
  must(Object.hasOwn(projectRoles, input.role) && typeof input.note === 'string' && input.note.length <= 2000,
    'INVALID_PROJECT_ROLE', '请选择关系角色并核对说明');
  const old = record.projectRelations?.find(relation => relation.projectId === project.id);
  if (automatic && old?.locked) return { record, unchanged: true };
  const projectRelations = (record.projectRelations ?? []).filter(relation => relation.projectId !== project.id);
  projectRelations.push({ projectId: project.id, role: input.role, note: input.note.trim(),
    locked: !automatic, updatedAt: now(), priorRole: old?.role ?? null });
  return lib.edit(actor, id, input.baseRevision, { projectIds: [...new Set([...record.projectIds, project.id])] },
    { ideaWrite: IDEA_WRITE, ideaMetadata: { projectRelations } });
}

export function applyUnambiguousRelation(lib, ideas, actor, input, getGrant) {
  owner(actor);
  const idea = ideas.get(actor, input.ideaId);
  must(idea.revision === input.baseRevision, 'REVISION_CONFLICT', '灵感已更新，请重新核对', 409);
  const matches = projectLinkSuggestions(lib, actor, idea).filter(item =>
    item.state === 'suggested' && item.alias === input.alias && item.role === input.role);
  must(matches.length === 1 && matches[0].candidates[0].id === input.projectId,
    'PROJECT_LINK_CHANGED', '项目关联已变化或存在歧义，请重新核对', 409);
  const grant = getGrant(input.projectId);
  must(grant?.permissions.write && grant.automaticOperations, 'PROJECT_LINK_REVIEW',
    '此项目关联需要人工核对', 403);
  return setProjectRelation(lib, ideas, actor, idea.id,
    { ...input, note: matches[0].source }, { automatic: true });
}
