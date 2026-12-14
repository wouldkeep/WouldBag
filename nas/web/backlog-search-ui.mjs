import { taskPriorities, taskStates } from './backlog-model.mjs';
import { searchBacklog, taskFilters, taskSchedule } from './backlog-report.mjs';

export function backlogSearch({ h, button, progress, filters, openTask }) {
  const controls = {};
  const input = h('input', { type: 'search', value: filters.query, placeholder: '按名称、步骤或验收条件找任务', 'aria-label': '搜索全项目任务', 'aria-controls': 'backlog-search-results' });
  const results = h('div', { id: 'backlog-search-results', class: 'backlog-search-results' });
  const count = h('p', { class: 'backlog-muted', role: 'status' });
  const list = h('ul', { class: 'backlog-search-list' });
  results.append(count, list);

  function select(key, label, choices) {
    const element = h('select', { 'aria-label': label, 'aria-controls': 'backlog-search-results' },
      Object.entries(choices).map(([value, name]) => h('option', { value }, name)));
    element.value = filters[key];
    controls[key] = element;
    element.addEventListener('change', () => {
      filters[key] = element.value;
      refresh();
    });
    return h('label', { class: 'field' }, label, element);
  }

  function readQuery() {
    filters.query = input.value.trim();
    refresh();
  }
  input.addEventListener('input', event => { if (!event.isComposing) readQuery(); });
  input.addEventListener('compositionend', readQuery);
  const submit = button('搜索', readQuery, 'secondary');
  const clear = button('清除', () => {
    Object.assign(filters, taskFilters);
    for (const element of Object.values(controls)) element.value = '';
    input.value = '';
    refresh();
    input.focus();
  }, 'quiet');

  const filterSummary = h('summary', {}, '筛选与排序');
  const people = new Set();
  for (const { node } of progress.index.values()) if (node.assignee) people.add(node.assignee);
  const assignees = Object.fromEntries([...people].sort((a, b) => a.localeCompare(b, 'zh-CN')).map(person => [person, person]));
  if (filters.assignee && !people.has(filters.assignee)) assignees[filters.assignee] = filters.assignee;
  const status = select('state', '状态', { '': '全部状态', open: '仅待推进', ...taskStates });
  const extra = h('details', { class: 'backlog-search-filters' }, filterSummary,
    h('div', { class: 'backlog-edit-grid' },
      select('priority', '优先级', { '': '全部优先级', ...taskPriorities, none: '未设优先级' }),
      select('assignee', '负责人', { '': '全部负责人', ...assignees }),
      select('due', '截止', { '': '全部日期', late: '已逾期', soon: '未来 7 天', none: '未设截止日期' }),
      select('order', '排序', { '': '按项目树顺序', priority: '高优先级在前', due: '截止日期较早在前' })));

  function refresh() {
    const active = Object.values(filters).some(Boolean);
    const extraCount = [filters.priority, filters.assignee, filters.due, filters.order].filter(Boolean).length;
    filterSummary.textContent = '筛选与排序' + (extraCount ? '（' + extraCount + '）' : '');
    clear.hidden = !active;
    results.hidden = !active;
    if (!active) {
      count.textContent = '';
      list.replaceChildren();
      return;
    }
    const matches = searchBacklog(progress, filters);
    count.textContent = matches.length ? '找到 ' + matches.length + ' 个任务' : '未找到匹配的任务。可缩短关键词或清除筛选。';
    list.replaceChildren(...matches.map(({ node, state, path }) => {
      const link = button('', () => openTask(node.id), 'quiet backlog-search-result');
      link.append(h('strong', {}, node.title), h('span', { class: 'backlog-status ' + state }, taskStates[state]),
        h('small', {}, [path, taskSchedule(node)].filter(Boolean).join(' · ')));
      return h('li', {}, link);
    }));
  }
  if ([filters.priority, filters.assignee, filters.due, filters.order].some(Boolean)) extra.open = true;
  refresh();
  return h('section', { class: 'backlog-card backlog-search', 'aria-label': '全项目任务搜索' },
    h('form', { class: 'backlog-search-bar', onsubmit: event => { event.preventDefault(); readQuery(); } },
      h('div', { class: 'backlog-search-query' }, input, submit, clear), status),
    extra, results);
}
