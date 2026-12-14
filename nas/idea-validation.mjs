import { IDEA_WRITE, must, now, sha } from './core.mjs';
import { indexBacklog, newBacklogNode } from './web/backlog-model.mjs';

function field(value, name, limit = 2400) {
  must(typeof value === 'string' && value.trim().length > 0 && value.length <= limit,
    'VALIDATION_FIELD_REQUIRED', '请填写' + name);
  return value.trim();
}

export class IdeaValidation {
  constructor(lib, ideas, backlog) {
    this.lib = lib;
    this.ideas = ideas;
    this.backlog = backlog;
  }

  guard(actor, id, body) {
    this.backlog.assertContext(body);
    const idea = this.ideas.get(actor, id);
    const project = this.backlog.project(actor, body.projectId);
    must(!idea.deletedAt, 'IDEA_TRASHED', '请先恢复灵感', 409);
    return { idea, project };
  }

  start(actor, id, body) {
    const { idea, project } = this.guard(actor, id, body);
    const purpose = field(body.purpose, '验证用途', 240);
    const conditions = field(body.conditions, '试验条件', 1000);
    const method = field(body.method, '最小试验');
    const acceptance = field(body.acceptance, '验收条件', 1000);
    const stop = field(body.stopCondition, '停止条件', 1000);
    const taskId = 'idea-verify-' + sha(JSON.stringify([id, project.id, purpose.normalize('NFKC').toLowerCase()])).slice(0, 32);
    const plan = this.backlog.currentPlan(project, actor);
    const index = indexBacklog(plan);
    const prior = idea.validationLinks?.find(link => link.taskId === taskId);
    if (prior && index.has(taskId)) {
      must(prior.conditions === conditions && prior.method === method && prior.acceptance === acceptance && prior.stopCondition === stop,
        'VALIDATION_LINK_REVIEW', '同一用途已有试验。核对现有任务，或为不同条件明确新的用途', 409);
      return { taskId, link: prior, ideaRevision: idea.revision, projectRevision: project.revision, unchanged: true };
    }
    must(!prior && !index.has(taskId), 'VALIDATION_LINK_REVIEW', '现有任务或灵感链接需核对后再续接', 409);
    must(idea.revision === body.ideaRevision, 'REVISION_CONFLICT', '灵感已修订，请重新读取', 409);
    this.backlog.assertRevision(project, body.projectRevision);
    const parent = index.get(body.parentId)?.node;
    must(parent && ['stage','branch'].includes(parent.kind), 'VALIDATION_PARENT', '请选择当前项目的阶段或工作包');
    const link = { projectId: project.id, taskId, purpose, conditions, method, acceptance, stopCondition: stop,
      originalIdeaRevision: idea.revision, createdAt: now(), result: null };
    const saved = this.lib.edit(actor, id, idea.revision, { projectIds: [...new Set([...idea.projectIds, project.id])] },
      { ideaWrite: IDEA_WRITE, ideaMetadata: { validationLinks: [...(idea.validationLinks ?? []), link] } });
    const task = Object.assign(newBacklogNode('task', taskId), {
      title: '验证 ' + idea.title.slice(0, 220), goal: purpose, boundary: conditions + '\n\n停止条件 · ' + stop,
      method, checks: [{ text: '按条件执行最小试验并登记观察', done: false }],
      inputs: [{ name: '灵感及来源', source: '发起验证时固定的灵感修订', ready: true,
        ref: { type: 'entry', id, revision: saved.record.revision } }],
      acceptance: [{ text: acceptance, result: 'pending', evidence: '', ref: null }],
    });
    if (parent.kind === 'stage') {
      const branchId = 'idea-validation-' + sha(parent.id).slice(0, 24);
      let branch = parent.children.find(node => node.id === branchId);
      if (!branch) {
        branch = { ...newBacklogNode('branch', branchId), title: '灵感验证' };
        parent.children.push(branch);
      }
      branch.children.push(task);
    } else parent.children.push(task);
    const updated = this.backlog.update(actor, project.id, { context: body.context, baseRevision: project.revision, plan });
    return { taskId, link, ideaRevision: saved.record.revision, projectRevision: updated.revision, unchanged: false };
  }

  recordResult(actor, id, body) {
    const { idea, project } = this.guard(actor, id, body);
    must(idea.revision === body.ideaRevision, 'REVISION_CONFLICT', '灵感已修订，请重新读取', 409);
    this.backlog.assertRevision(project, body.projectRevision);
    const link = idea.validationLinks?.find(item => item.projectId === project.id && item.taskId === body.taskId);
    const plan = this.backlog.currentPlan(project, actor);
    const task = indexBacklog(plan).get(body.taskId)?.node;
    must(link && task?.kind === 'task' && !task.children.length && task.acceptance.length > 0,
      'VALIDATION_LINK_REVIEW', '验证任务已变化，请先核对与灵感的关系', 409);
    must(['supported','rejected','inconclusive'].includes(body.outcome), 'INVALID_VALIDATION_OUTCOME', '请选择试验结果');
    const observations = field(body.observations, '观察与证据位置', 1900);
    const conditions = field(body.conditions, '结果的适用条件');
    const evidence = body.ref ?? null;
    must(body.outcome === 'inconclusive' || evidence, 'VALIDATION_EVIDENCE_REQUIRED', '给出成功或失败结论需要固定证据');
    const result = { outcome: body.outcome, conditions, observations, ref: evidence, verifiedAt: now(),
      priorResultIdeaRevision: link.result ? idea.revision : null };
    const criterion = task.acceptance[0];
    must(criterion.result === 'pending' || criterion.result === 'fail', 'VALIDATION_ACCEPTANCE_REVIEW',
      '请在项目脉络核对已判定的验收项后再回写', 409);
    criterion.ref = evidence;
    criterion.evidence = observations;
    criterion.result = body.outcome === 'rejected' ? 'fail' : 'pending';
    if (task.state !== 'blocked') task.state = 'review';
    const updated = this.backlog.update(actor, project.id, { context: body.context, baseRevision: project.revision, plan });
    const saved = this.lib.edit(actor, id, idea.revision, {}, { ideaWrite: IDEA_WRITE, ideaMetadata: {
      validationLinks: idea.validationLinks.map(item => item === link ? { ...item, result } : item),
    } });
    return { taskId: task.id, result, ideaRevision: saved.record.revision, projectRevision: updated.revision };
  }
}
