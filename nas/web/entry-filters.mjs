const fold = value => String(value ?? '').normalize('NFC').trim().toLowerCase();

function filterText(value, max, label) {
  if (typeof value !== 'string' || value.length > max) throw Error(label + '格式无效。');
  return value.trim();
}

function timestamp(value) {
  if (!value) return '';
  if (typeof value !== 'string' || value.length !== 24 || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString() !== value) throw Error('修改日期范围无效。');
  return value;
}

export function normalizeEntryFilters(input = {}) {
  const extension = fold(filterText(input.extension ?? '', 17, '文件类型')).replace(/^\./, '');
  if (extension && !/^[a-z0-9]{1,16}$/.test(extension)) throw Error('请输入有效的文件扩展名。');
  const tag = filterText(input.tag ?? '', 100, '主题标签');
  const updatedFrom = timestamp(input.updatedFrom);
  const updatedBefore = timestamp(input.updatedBefore);
  if (updatedFrom && updatedBefore && updatedFrom >= updatedBefore) throw Error('起始日期须早于结束范围。');
  return { ...(extension ? { extension } : {}), ...(tag ? { tag } : {}),
    ...(updatedFrom ? { updatedFrom } : {}), ...(updatedBefore ? { updatedBefore } : {}) };
}

export function filtersFromDays({ extension, tag, from, through }) {
  const boundary = (value, next) => {
    if (!value) return '';
    const date = new Date(value + 'T00:00:00');
    if (next) date.setDate(date.getDate() + 1);
    return date.toISOString();
  };
  return normalizeEntryFilters({ extension, tag, updatedFrom: boundary(from, false), updatedBefore: boundary(through, true) });
}

export function matchesEntryFilters(record, names, filters) {
  if (filters.extension) {
    const suffixes = filters.extension === 'md' ? ['.md', '.markdown'] : ['.' + filters.extension];
    if (!names.some(name => suffixes.some(suffix => fold(name).endsWith(suffix)))) return false;
  }
  if (filters.tag && !record.tags?.some(tag => fold(tag) === fold(filters.tag))) return false;
  if (filters.updatedFrom || filters.updatedBefore) {
    if (!record.updatedAt || filters.updatedFrom && record.updatedAt < filters.updatedFrom ||
        filters.updatedBefore && record.updatedAt >= filters.updatedBefore) return false;
  }
  return true;
}

export function sortedEntries(rows, order = 'default') {
  if (order === 'default') return rows;
  const chronological = { 'updated-desc': 'updatedAt', 'created-desc': 'createdAt' }[order];
  return rows.sort((a,b) => (chronological ? String(b[chronological] ?? '').localeCompare(a[chronological] ?? '') :
    a.title.localeCompare(b.title, 'zh-CN')) || a.id.localeCompare(b.id));
}
