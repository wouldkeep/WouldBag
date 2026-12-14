import { allEntries } from './entries-pages.mjs';
import { indexBacklog } from './backlog-model.mjs';

const outcomes = { supported: '支持本次用途', rejected: '本次试验未支持', inconclusive: '证据不足' };

export function validationLinks({ h, button, dialog, field, selectField, request, record, isCurrent, save, openProject }) {
  const projectPath = id => '/project-backlog/' + encodeURIComponent(id);
  const actionPath = '/ideas/' + encodeURIComponent(record.id) + '/validation';
  async function start() {
    const { records: projects } = await allEntries(request, '/entries?kind=project');
    if (!isCurrent()) return;
    const activeProjects = projects.filter(project => project.projectPurpose !== 'archive' && project.projectPurpose !== 'parent');
    const selector = selectField('目标项目', { '': '请选择', ...Object.fromEntries(activeProjects.map(row => [row.id, row.title])) },
      activeProjects.find(project => record.projectIds.includes(project.id))?.id ?? '');
    const destination = h('select', { 'aria-label': '阶段或工作包' });
    const status = h('p', { role: 'status' });
    const values = [
      ['purpose', '使用目的'], ['conditions', '试验条件与适用范围'], ['method', '最小试验'],
      ['acceptance', '验收条件'], ['stopCondition', '停止条件'],
    ].map(([key, label]) => [key, field(label, '', key === 'purpose' ? 'input' : 'textarea')]);
    let plan = null;
    async function readPlan() {
      plan = null;
      destination.replaceChildren();
      const id = selector.input.value;
      if (!id) return;
      const current = await request(projectPath(id));
      if (selector.input.value !== id || !isCurrent() || !destination.isConnected) return;
      plan = current;
      const places = [...indexBacklog(plan.plan).values()].map(row => row.node).filter(row => row.kind !== 'task');
      destination.replaceChildren(...places.map(row => h('option', { value: row.id }, row.title)));
      status.textContent = places.length ? '' : '请先在项目脉络登记一个阶段。';
    }
    const load = () => readPlan().catch(error => { status.textContent = error.message; });
    selector.input.onchange = load;
    dialog('从灵感发起验证', h('p', {}, record.title), selector.el, h('label', { class: 'field' }, '阶段或工作包', destination),
      ...values.map(([, control]) => control.el), status, button('保存验证任务', () => {
        if (!isCurrent() || !plan || !destination.value) return;
        return save(actionPath, { context: plan.context, projectId: plan.projectId, projectRevision: plan.revision,
          ideaRevision: record.revision, parentId: destination.value,
          ...Object.fromEntries(values.map(([key, control]) => [key, control.input.value])) });
      }, 'primary'));
    await load();
  }

  async function finish(link) {
    const [plan, { records: sources }] = await Promise.all([request(projectPath(link.projectId)),
      allEntries(request, '/entries?' + new URLSearchParams({ projectId: link.projectId }))]);
    if (!isCurrent()) return;
    const outcome = selectField('试验结论', outcomes, link.result?.outcome ?? 'inconclusive');
    const evidence = selectField('固定证据修订', { '': '尚无证据', ...Object.fromEntries(sources.map(row =>
      [row.id, row.title + ' · 修订 ' + row.revision])) }, '');
    const conditions = field('结果适用条件', link.result?.conditions ?? link.conditions, 'textarea');
    const observations = field('观察与证据位置', link.result?.observations ?? '', 'textarea');
    dialog('回写验证结果', h('p', {}, link.purpose), outcome.el, evidence.el, conditions.el, observations.el,
      button('保存验证结果', () => {
        if (!isCurrent()) return;
        const source = sources.find(row => row.id === evidence.input.value);
        return save(actionPath + '/result', { context: plan.context, projectId: link.projectId,
          projectRevision: plan.revision, ideaRevision: record.revision, taskId: link.taskId,
          outcome: outcome.input.value, conditions: conditions.input.value, observations: observations.input.value,
          ref: source ? { type: 'entry', id: source.id, revision: source.revision } : null });
      }, 'primary'));
  }

  const links = record.validationLinks ?? [];
  return h('section', {}, h('h2', {}, '项目验证'),
    ...links.map(link => h('article', { class: 'review-row' }, h('strong', {}, link.purpose),
      h('p', {}, link.result ? outcomes[link.result.outcome] + ' · ' + link.result.conditions : '待执行'),
      link.result ? h('p', {}, link.result.observations) : null,
      button('打开验证任务', () => openProject(link.projectId, link.taskId)),
      button('回写结果', () => finish(link)))),
    button('发起一次验证', start));
}
