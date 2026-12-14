import { filtersFromDays } from './entry-filters.mjs';

import { dialogPage } from './navigation-history.mjs';
export function installEntryFilters({ h, button, dialog, closeDialog, getStore, getSearch, apply }) {
  const type = 'entry-filter';
  const opener = button('筛选', open, 'secondary');
  opener.setAttribute('aria-controls', 'records');
  opener.setAttribute('aria-label', '筛选资料');

  function show(filters, hidden = false) {
    const count = [filters.extension, filters.tag, filters.from || filters.through].filter(Boolean).length;
    opener.textContent = count ? '筛选（' + count + '）' : '筛选';
    opener.hidden = hidden;
  }

  async function open() {
    const store = getStore();
    const saved = store ? await store.list(type) : [];
    if (store !== getStore()) return;
    const current = getSearch();
    const label = (name, control) => h('label', { class: 'field' }, name, control);
    const extension = h('input', { type: 'text', maxlength: 17, value: current.filters.extension ?? '', placeholder: '例如 pdf、xlsx、md' });
    const tag = h('input', { type: 'text', maxlength: 100, value: current.filters.tag ?? '' });
    const from = h('input', { type: 'date', value: current.filters.from ?? '' });
    const through = h('input', { type: 'date', value: current.filters.through ?? '' });
    const name = h('input', { type: 'text', maxlength: 80 });
    const alert = h('p', { class: 'error', role: 'alert' });

    function read() {
      const filters = { extension: extension.value.trim(), tag: tag.value.trim(), from: from.value, through: through.value };
      filtersFromDays(filters);
      return { ...getSearch(), filters };
    }

    function run(action) {
      return async () => {
        alert.textContent = '';
        try {
          if (getStore() !== store) throw Error('资料库已切换，请重新打开筛选。');
          await action();
        } catch (error) { alert.textContent = error.message; }
      };
    }

    const use = run(async () => { await apply(read()); closeDialog(); });
    const reset = run(async () => { await apply({ ...getSearch(), filters: {} }); closeDialog(); });
    const save = run(async () => {
      const title = name.value.trim();
      if (!title) throw Error('请输入常用筛选名称。');
      const preset = read();
      await store.put(type, title, preset);
      await apply(preset);
      await open();
    });
    dialogPage(dialog,'filters','筛选资料',open, label('文件类型', extension), label('主题标签（准确名称）', tag),
      label('修改日期从', from), label('修改日期至', through), alert,
      h('div', { class: 'actions' }, button('应用筛选', use, 'primary'), button('清除这些条件', reset, 'secondary')),
      store ? h('section', {}, h('h3', {}, '常用筛选'), label('筛选名称', name), button('保存当前组合', save, 'secondary'),
        ...saved.map(item => h('div', { class: 'review-row' }, button(item.id, run(async () => {
          await apply(item.value);
          closeDialog();
        }), 'secondary'), button('删除筛选', run(async () => { await store.remove(type, item.id); await open(); }), 'quiet')))) : null);
  }

  return { button: opener, show };
}
