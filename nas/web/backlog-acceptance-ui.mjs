import { referenceKey } from './backlog-editor.mjs';
import { verdicts } from './backlog-model.mjs';

export async function openAcceptance({ h, button, dialog, criterion, task, isCurrent, loadReferences, loadFiles, save }) {
  const field = (label, input) => h('label', { class: 'field' }, label, input);
  const text = h('textarea', { rows: 2, maxlength: 1000, required: '' });
  text.value = criterion?.text ?? '';
  const result = h('select', {}, Object.entries(verdicts).map(([value, label]) => h('option', { value }, label)));
  result.value = criterion?.result ?? 'pending';
  const evidence = h('textarea', { rows: 3, maxlength: 2000 });
  evidence.value = criterion?.evidence ?? '';
  const query = h('input', { type: 'search', placeholder: '输入资料、版本或回执名称' });
  const selection = h('select');
  const original = h('select');
  const page = h('input', { type: 'number', min: 1, step: 1 });
  const fileField = field('固定原件', original);
  const pageField = field('PDF 页码（可选）', page);
  fileField.hidden = pageField.hidden = true;
  const message = h('p', { class: 'muted', role: 'status' }, '正在读取项目资料…');
  const error = h('p', { class: 'error', role: 'alert' });
  const savedRef = criterion?.ref;
  const plain = ref => ref?.type === 'entry' ? { type: ref.type, id: ref.id, revision: ref.revision } : ref;
  let rows = [];
  const references = new Map();
  let fileOptions = [];
  let fileSequence = 0;
  let busy = false;
  let keepSavedFile = false;

  function showOptions(keep = selection.value) {
    const term = query.value.trim().toLocaleLowerCase();
    const visible = rows.filter(item => item.label.toLocaleLowerCase().includes(term) || referenceKey(item.ref) === keep);
    selection.replaceChildren(h('option', { value: '' }, '无关联'), ...visible.map(({ label, ref }) =>
      h('option', { value: referenceKey(ref) }, label)));
    selection.value = keep;
    message.textContent = term && !visible.some(item => item.label.toLocaleLowerCase().includes(term)) ? '没有找到匹配的项目资料。' : '';
  }

  function showPage() {
    pageField.hidden = !fileOptions.some(file => file.hash === original.value && file.pdf);
    if (pageField.hidden) page.value = '';
  }

  async function refreshFiles(asset = '', number = '') {
    const sequence = ++fileSequence;
    const selected = references.get(selection.value);
    keepSavedFile = referenceKey(selected) === referenceKey(plain(savedRef));
    fileOptions = [];
    fileField.hidden = pageField.hidden = true;
    page.value = '';
    if (selected?.type !== 'entry') return;
    submit.disabled = true;
    try {
      const { files } = await loadFiles(selected);
      if (sequence !== fileSequence || !selection.isConnected || !isCurrent()) return;
      fileOptions = files;
      original.replaceChildren(h('option', { value: '' }, '打开这条资料'), ...files.map(file =>
        h('option', { value: file.hash }, file.name)));
      original.value = files.some(file => file.hash === asset) ? asset : '';
      keepSavedFile = Boolean(asset && !original.value);
      fileField.hidden = !files.length;
      page.value = number;
      showPage();
    } catch (reason) {
      if (sequence === fileSequence) {
        error.textContent = reason.message;
      }
    } finally { if (sequence === fileSequence) submit.disabled = false; }
  }

  selection.onchange = () => { error.textContent = ''; submit.disabled = false; return refreshFiles(); };
  original.onchange = () => { keepSavedFile = false; page.value = ''; showPage(); };
  query.oninput = () => showOptions();
  const submit = button('保存验收记录', async () => {
    if (busy || !isCurrent()) return;
    busy = true;
    submit.disabled = true;
    error.textContent = '';
    const chosen = references.get(selection.value);
    const ref = chosen ? { ...(keepSavedFile ? savedRef : chosen), ...(original.value && !fileField.hidden ? { asset: original.value } : {}),
      ...(page.value && !pageField.hidden ? { page: Number(page.value) } : {}) } : null;
    try { await save({ text: text.value, result: result.value, evidence: evidence.value, ref }); }
    catch (reason) { error.textContent = reason.message; }
    finally { busy = false; submit.disabled = false; }
  }, 'primary');
  submit.disabled = true;
  dialog('登记验收', h('strong', {}, task.title), field('验收判据', text), field('判定', result),
    field('证据说明', evidence), field('搜索项目资料', query), field('关联固定修订', selection),
    fileField, pageField, message, error, submit);
  try {
    rows = await loadReferences();
    if (!selection.isConnected || !isCurrent()) return;
    rows.forEach(item => references.set(referenceKey(item.ref), item.ref));
    const fixed = plain(savedRef);
    const key = referenceKey(fixed);
    if (fixed && !references.has(key)) {
      rows.unshift({ label: '当前固定修订 · ' + key, ref: fixed });
      references.set(key, fixed);
    }
    showOptions(key);
    submit.disabled = false;
    await refreshFiles(savedRef?.asset, savedRef?.page);
  } catch (reason) {
    error.textContent = reason.message;
    message.textContent = '';
    if (savedRef) {
      const key = referenceKey(savedRef);
      references.set(key, savedRef);
      rows = [{ label: '当前固定证据', ref: savedRef }];
      showOptions(key);
      keepSavedFile = true;
    }
    submit.disabled = false;
  }
}
