import { assumptionStates, nodeLabels, taskPriorities, taskStates, verdicts } from './backlog-model.mjs';

const fields = {
  checks: [
    { key: 'text', label: '步骤', required: true }, { key: 'done', label: '已执行', check: true },
  ],
  inputs: [
    { key: 'name', label: '数据或输入', required: true }, { key: 'source', label: '来源及定位' },
    { key: 'ready', label: '输入齐备', check: true }, { key: 'ref', label: '固定资料或版本', reference: true },
  ],
  acceptance: [
    { key: 'text', label: '可判定条件', required: true }, { key: 'result', label: '判定', choices: verdicts },
    { key: 'evidence', label: '证据说明或定位' }, { key: 'ref', label: '固定证据', reference: true },
  ],
  assumptions: [
    { key: 'text', label: '前提假设', required: true }, { key: 'test', label: '验证或证伪方法' },
    { key: 'state', label: '验证状态', choices: assumptionStates },
  ],
};

export function referenceKey(ref) {
  if (!ref) return '';
  return ref.type + '/' + ref.id + (ref.type === 'entry' ? '/' + ref.revision : '') +
    (ref.asset ? '/' + ref.asset : '') + (ref.page ? '/' + ref.page : '');
}

export function openBacklogEditor({
  h, button, dialog, closeDialog, draft, adding = false, subtask = false, index, loadReferences, save, removal,
  draftAccess, recoveryMessage, notice,
}) {
  function field(label, value, { choices, multiline, rows = 2, required, type = 'text', maxlength } = {}) {
    const input = choices ? h('select', {}, Object.entries(choices).map(([key, name]) => h('option', { value: key }, name))) :
      h(multiline ? 'textarea' : 'input', multiline ? { rows } : maxlength ? { type, maxlength } : { type });
    input.value = value ?? (choices ? Object.keys(choices)[0] : '');
    input.required = Boolean(required);
    return { input, element: h('label', { class: 'field' }, label, input), read: () => input.value };
  }

  let availableReferences;
  function referenceField(label, value) {
    const selected = referenceKey(value);
    const select = h('select', {}, h('option', { value: '' }, '无关联'));
    if (selected) select.append(h('option', { value: selected }, '当前绑定 · ' + selected));
    select.value = selected;
    const refMap = new Map(value ? [[selected, value]] : []);
    let loaded = false;
    const update = button('选择项目资料', async () => {
      if (loaded) return select.focus();
      availableReferences ??= await loadReferences();
      for (const item of availableReferences) refMap.set(referenceKey(item.ref), item.ref);
      const current = select.value;
      select.replaceChildren(h('option', { value: '' }, '无关联'));
      if (selected && !availableReferences.some(item => referenceKey(item.ref) === selected)) {
        select.append(h('option', { value: selected }, '当前固定修订 · ' + selected));
      }
      select.append(...availableReferences.map(item => h('option', { value: referenceKey(item.ref) }, item.label)));
      select.value = current;
      loaded = true;
      select.focus();
    }, 'text-button');
    return {
      element: h('div', { class: 'backlog-reference-select' }, h('label', { class: 'field' }, label, select), update),
      read: () => refMap.get(select.value) ?? null,
    };
  }

  function listField(title, rows, spec, initialOpen = false) {
    const list = h('div', { class: 'backlog-edit-rows' });
    const readers = new Map();
    function add(item) {
      const controls = spec.map(({ key, label, check, reference, ...options }) => {
        if (reference) return [key, referenceField(label, item[key])];
        if (!check) return [key, field(label, item[key], options)];
        const input = h('input', { type: 'checkbox' });
        input.checked = Boolean(item[key]);
        return [key, { element: h('label', { class: 'check' }, input, label), read: () => input.checked }];
      });
      const row = h('div', { class: 'backlog-edit-row' }, h('div', { class: 'backlog-edit-grid' }, controls.map(([, control]) => control.element)));
      readers.set(row, controls);
      row.append(button('移除本项', () => { readers.delete(row); row.remove(); rememberDraft(); }, 'text-button'));
      list.append(row);
      return controls[0][1].input;
    }
    rows.forEach(add);
    const details = h('details', { class: 'backlog-edit-section' }, h('summary', {}, title), list,
      button('新增一项', () => { add({})?.focus(); rememberDraft(); }, 'secondary'));
    details.open = initialOpen;
    return { details, read: () => [...readers.values()].map(items =>
      Object.fromEntries(items.map(([key, control]) => [key, control.read()]))) };
  }

  const task = draft.kind === 'task';
  const title = draft.kind ? field('名称', draft.title, { required: true }) : null;
  const basic = {
    goal: field('要达成的目标', draft.goal, { multiline: true }),
    output: field('交付物', draft.output, { multiline: true }),
    boundary: field('验收边界', draft.boundary, { multiline: true, rows: 5 }),
  };
  if (task) {
    basic.method = field('怎么做', draft.method, { multiline: true });
    const { done, ...choices } = taskStates;
    basic.state = field('工作状态', draft.state, { choices });
    basic.risk = field('待解决或风险', draft.risk);
  }
  const schedule = task ? {
    priority: field('优先级', draft.priority, { choices: { '': '未设优先级', ...taskPriorities } }),
    assignee: field('负责人', draft.assignee, { maxlength: 120 }),
    dueDate: field('截止日期', draft.dueDate, { type: 'date' }),
  } : {};
  const lists = task ? {
    checks: listField('执行清单', draft.checks, fields.checks, true),
    inputs: listField('所需数据与来源', draft.inputs, fields.inputs),
    acceptance: listField('验收判据与证据', draft.acceptance, fields.acceptance),
    assumptions: listField('前提假设与验证', draft.assumptions, fields.assumptions),
  } : {};
  let dependencies;
  if (task) {
    const selectable = [...index.values()].filter(({ node }) => node.kind === 'task' && node.id !== draft.id);
    dependencies = h('select', { multiple: '', size: Math.min(5, Math.max(2, selectable.length)) },
      selectable.map(({ node }) => {
        const option = h('option', { value: node.id }, node.title);
        option.selected = draft.depends.includes(node.id);
        return option;
      }));
    for (const id of draft.depends.filter(id => !index.has(id))) {
      const missing = h('option', { value: id }, '前置任务已移除 · ' + id);
      missing.selected = true;
      dependencies.append(missing);
    }
  }
  const error = h('p', { class: 'error', role: 'alert' });
  const draftStatus = h('p', { class: 'backlog-muted backlog-draft-status', role: 'status' });
  function readFields() {
    const values = Object.fromEntries(Object.entries({ ...basic, ...schedule, ...lists }).map(([key, control]) => [key, control.read()]));
    if (title) values.title = title.read();
    if (dependencies) values.depends = [...dependencies.selectedOptions].map(option => option.value);
    return values;
  }
  let pendingDraft = Promise.resolve();
  let lastDraft = JSON.stringify(readFields());
  function rememberDraft() {
    if (!draftAccess) return;
    const value = readFields();
    const serialized = JSON.stringify(value);
    if (serialized === lastDraft) return;
    lastDraft = serialized;
    draftStatus.textContent = '正在保存本机草稿…';
    const writing = pendingDraft.catch(() => {}).then(() => draftAccess.put(value));
    pendingDraft = writing;
    writing.then(() => {
      if (pendingDraft === writing) draftStatus.textContent = '草稿已保存到本机';
    }, () => {
      if (pendingDraft !== writing) return;
      lastDraft = '';
      draftStatus.textContent = '无法保存草稿。请先保存工作项或复制当前文字。';
    });
  }
  const submit = button('保存', async () => {
    if (submit.disabled) return;
    submit.disabled = true;
    cancel.disabled = true;
    editor.inert = true;
    try {
      rememberDraft();
      await save({ ...draft, ...readFields() });
      if (draftAccess) {
        await pendingDraft.catch(() => {});
        try { await draftAccess.clear(); }
        catch { notice('工作项已保存。可在本机草稿中手动清理旧草稿。', true); }
      }
      closeDialog();
    } catch (reason) {
      error.textContent = reason.message;
      if (reason.code === 'BACKLOG_REVISION_CONFLICT') {
        error.textContent += ' 请刷新项目后从本机草稿继续编辑。';
      }
    } finally {
      submit.disabled = false;
      cancel.disabled = false;
      editor.inert = false;
    }
  }, 'primary');
  const cancel = button('关闭', async () => {
    rememberDraft();
    await pendingDraft;
    closeDialog();
  }, 'secondary');
  const label = subtask ? '子任务' : nodeLabels[draft.kind] ?? '项目目标';
  const deleteButton = removal ? button('删除' + label, confirmRemoval, 'secondary backlog-delete-option') : null;
  const editor = h('div', { class: 'backlog-editor' }, title?.element,
    recoveryMessage ? h('p', { class: 'backlog-draft-recovery', role: 'status' }, recoveryMessage) : null,
    Object.values(basic).map(control => control.element),
    task ? h('div', { class: 'backlog-edit-grid' }, Object.values(schedule).map(control => control.element)) : null,
    Object.values(lists).map(control => control.details),
    dependencies ? h('details', { class: 'backlog-edit-section' }, h('summary', {}, '前置依赖'),
      h('label', { class: 'field' }, '可多选前置任务', dependencies)) : null,
    draftStatus);
  editor.addEventListener('input', event => { if (!event.isComposing) rememberDraft(); });
  editor.addEventListener('compositionend', rememberDraft);
  editor.addEventListener('change', rememberDraft);
  const actions = h('div', { class: 'backlog-actions' }, deleteButton, error, cancel, submit);

  function showEditor() {
    dialog((adding ? '新增' : '编辑') + label, editor, actions);
  }

  function confirmRemoval() {
    if (submit.disabled) return;
    const back = button('返回编辑', () => {
      showEditor();
      deleteButton.focus();
    }, 'secondary');
    const { descendants, dependents, apply } = removal;
    if (dependents.length) {
      dialog('暂不能删除' + label,
        h('p', {}, '请先在以下任务中移除或替换对「' + draft.title + '」及其下级的前置依赖。'),
        h('ul', {}, dependents.map(({ stageTitle, title }) => h('li', {}, stageTitle + ' / ' + title))),
        h('div', { class: 'backlog-actions' }, back));
    } else {
      const failure = h('p', { class: 'error', role: 'alert' });
      const confirm = button('确认删除', async () => {
        if (confirm.disabled) return;
        confirm.disabled = back.disabled = true;
        try {
          await apply();
          closeDialog();
        } catch (reason) {
          failure.textContent = reason.message;
        } finally {
          confirm.disabled = back.disabled = false;
        }
      }, 'secondary backlog-delete-confirm');
      (dialog.protected ?? dialog)('删除' + label,
        h('p', {}, '从项目脉络删除「' + draft.title + '」？'),
        descendants ? h('p', {}, '将同时删除其下的 ' + descendants + ' 个工作项。') : null,
        draft.stageId ? h('p', {}, '关联的研究阶段和版本仍可在「阶段与研究版本」中查看。') : null,
        h('div', { class: 'backlog-actions' }, failure, back, confirm));
    }
    back.focus();
  }

  showEditor();
  (title?.input || basic.goal.input).focus();
}
