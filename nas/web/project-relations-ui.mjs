export const purposeLabels = { execution: '执行项目', archive: '资料档案', parent: '父项目' };
const roleLabels = { collected: '整理来源', candidate: '候选适用', trial: '正在试用', adopted: '已采用' };

export function editProjectDetails({ h, button, field, selectField, dialog, request, notice, record, isCurrent, refresh }) {
  const purpose = selectField('用途', { '': '未分类', ...purposeLabels }, record.projectPurpose ?? '');
  const aliases = field('别名（每行一个）', (record.projectAliases ?? []).join('\n'), 'textarea');
  const status = h('p', { role: 'status' });
  const save = button('保存用途与别名', async () => {
    if (!isCurrent()) return;
    save.disabled = true;
    try {
      await request('/entries/' + record.id, { method: 'PATCH', key: crypto.randomUUID(),
        data: { baseRevision: record.revision, patch: { projectPurpose: purpose.input.value || null,
          projectAliases: aliases.input.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean) } } });
      if (!isCurrent()) return;
      document.querySelector('#dialog').close();
      notice('项目用途与别名已保存');
      await refresh();
    } catch (error) { status.textContent = error.message; }
    finally { save.disabled = false; }
  }, 'primary');
  dialog('项目用途与别名', purpose.el, aliases.el, status, save);
}

export async function showRelationSuggestions({ h, button, dialog, request, isCurrent, openIdea, offset = 0, snapshot }) {
  const params = new URLSearchParams({ offset });
  if (snapshot) params.set('snapshot', snapshot);
  const page = await request('/project-link-suggestions?' + params);
  if (!isCurrent()) return;
  const rows = page.records.map(record => h('section', { class: 'review-row' },
    button(record.title, () => openIdea(record.id)), h('ul', {}, ...record.suggestions.map(suggestion =>
      h('li', {}, suggestion.alias + ' · ' + roleLabels[suggestion.role], ' · ',
        suggestion.candidates.map(project => project.title).join('、') || '待匹配项目')))));
  const next = page.nextOffset === null ? null : button('下一页', async () => {
    try {
      await showRelationSuggestions({ h, button, dialog, request, isCurrent, openIdea, offset: page.nextOffset, snapshot: page.snapshot });
    } catch (error) {
      if (error.code !== 'SEARCH_CHANGED') throw error;
      await showRelationSuggestions({ h, button, dialog, request, isCurrent, openIdea });
    }
  });
  dialog('待核对的项目关联', h('p', { class: 'muted' }, page.total + ' 条灵感'), ...rows, next);
}

export async function editIdeaRelation({ h, button, field, selectField, dialog, request, record, projects, isCurrent, save }) {
  const current = await request('/ideas/' + record.id + '/project-relations');
  if (!isCurrent()) return;
  const suggestions = current.suggestions.filter(row => row.state !== 'linked');
  const first = suggestions.find(row => row.state === 'suggested');
  const existing = new Map(current.relations.map(row => [row.projectId, row]));
  const projectField = selectField('项目', { '': '请选择', ...Object.fromEntries(projects.map(project => [project.id, project.title])) },
    first?.candidates[0]?.id ?? '');
  const selected = existing.get(projectField.input.value);
  const role = selectField('关系', roleLabels, selected?.role ?? first?.role ?? 'candidate');
  const note = field('说明与正文定位', selected?.note ?? first?.source ?? '', 'textarea');
  projectField.input.onchange = () => {
    const relation = existing.get(projectField.input.value);
    const suggested = suggestions.find(row => row.candidates.some(project => project.id === projectField.input.value));
    role.input.value = relation?.role ?? suggested?.role ?? 'candidate';
    note.input.value = relation?.note ?? suggested?.source ?? '';
  };
  dialog('关联项目及用途', h('ul', {}, ...suggestions.map(row => h('li', {}, row.alias + ' · ' +
    (row.candidates.map(project => project.title).join('、') || '待匹配项目')))), projectField.el, role.el, note.el,
    button('保存并锁定此关系', () => {
      if (!isCurrent() || !projectField.input.value) return;
      return save({ baseRevision: current.revision, projectId: projectField.input.value,
        role: role.input.value, note: note.input.value });
    }, 'primary'));
}
