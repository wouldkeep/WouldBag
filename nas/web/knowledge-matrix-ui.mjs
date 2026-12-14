import { icon } from './icons.mjs';
import { plainExcerpt } from './studio-ui.mjs';

const kindNames = {
  inbox: '收件箱', resource: '资料', note: '笔记', knowledge: '知识',
  project: '项目', output: '成果', idea: '灵感',
};

export function renderKnowledgeMatrix({ h, button, records, projects, openRecord, openProject, filterByTopic }) {
  const activeProjects = projects.filter(p => !p.deletedAt);
  const contentRecords = records.filter(r => !r.deletedAt && r.kind !== 'project');
  const projectMap = new Map(activeProjects.map(p => [p.id, p]));

  // Count topics across content records
  const topicCounts = new Map();
  for (const r of contentRecords) {
    for (const tag of (r.tags || [])) topicCounts.set(tag, (topicCounts.get(tag) || 0) + 1);
  }
  const topTopics = [...topicCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 8)
    .map(([t]) => t);

  // Build matrix cell lookup: `${projectId}::${topic}` -> records[]
  const cells = new Map();
  let maxCount = 1;
  for (const r of contentRecords) {
    const pids = (r.projectIds || []).filter(id => projectMap.has(id));
    const tags = r.tags || [];
    for (const pid of pids) {
      for (const tag of tags) {
        if (!topTopics.includes(tag)) continue;
        const key = pid + '::' + tag;
        if (!cells.has(key)) cells.set(key, []);
        const list = cells.get(key);
        list.push(r);
        if (list.length > maxCount) maxCount = list.length;
      }
    }
  }

  // Discover cross-project shared materials (belonging to >=2 projects)
  const crossProject = contentRecords.filter(r => (r.projectIds || []).filter(id => projectMap.has(id)).length >= 2);
  // Also discover multi-topic bridge materials (belonging to >=2 topics)
  const multiTopic = contentRecords.filter(r => (r.tags || []).length >= 2).slice(0, 8);

  const inspectorHost = h('div');
  let selectedCellKey = '';

  function showCellDetails(project, topic, list) {
    selectedCellKey = project.id + '::' + topic;
    table.querySelectorAll('.wb-matrix-cell-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.cellKey === selectedCellKey);
    });
    const cards = list.map(r => {
      const card = button('', () => openRecord(r.id), 'wb-cross-item');
      const linkedNames = (r.projectIds || []).map(id => projectMap.get(id)?.title).filter(Boolean);
      card.append(
        h('div', { class: 'wb-review-item-head' },
          h('strong', {}, r.title),
          h('span', { class: 'wb-pill' }, (kindNames[r.kind] || r.kind) + ' · v' + r.revision)),
        h('p', { class: 'muted' }, plainExcerpt(r.snippet || '').slice(0, 96) || '点击打开正文、原件与引用关系'),
        h('div', { class: 'record-chips-row' },
          ...linkedNames.map(n => h('span', { class: 'wb-project-chip' }, n)),
          ...(r.tags || []).slice(0, 4).map(t => h('span', { class: 'wb-tag-chip' }, '#' + t))));
      return card;
    });
    inspectorHost.replaceChildren(
      h('section', { class: 'wb-matrix-inspector', 'aria-live': 'polite' },
        h('div', { class: 'section-title' },
          h('h3', {}, `交叉交集：${project.title} × #${topic}（${list.length} 条）`),
          h('div', { class: 'wb-header-actions' },
            button('在资料库筛选此主题', () => filterByTopic(topic), 'text-button'),
            button('打开项目脉络', () => openProject(project.id), 'text-button'))),
        h('div', { class: 'wb-cross-grid' }, ...cards)));
  }

  const table = h('table', { class: 'wb-matrix-table', 'aria-label': '项目与主题二维关联矩阵' },
    h('thead', {}, h('tr', {},
      h('th', { scope: 'col' }, '研究项目 \\ 并行主题'),
      ...topTopics.map(t => h('th', { scope: 'col' },
        button('#' + t, () => filterByTopic(t), 'text-button'))))),
    h('tbody', {}, ...activeProjects.map(p => h('tr', {},
      h('th', { scope: 'row' },
        button(p.title, () => openProject(p.id), 'text-button')),
      ...topTopics.map(t => {
        const key = p.id + '::' + t;
        const list = cells.get(key) || [];
        if (!list.length) return h('td', {}, h('span', { class: 'wb-matrix-empty-dot', 'aria-label': '0 条' }, '·'));
        const ratio = list.length / maxCount;
        const heat = ratio >= 0.75 ? ' heat-3' : ratio >= 0.4 ? ' heat-2' : '';
        const btn = button(String(list.length), () => showCellDetails(p, t, list), 'wb-matrix-cell-btn' + heat);
        btn.dataset.cellKey = key;
        btn.title = `${p.title} × #${t}：${list.length} 条内容`;
        return h('td', {}, btn);
      })))));

  const crossSection = h('section', { class: 'wb-card' },
    h('div', { class: 'section-title' },
      h('h3', {}, crossProject.length ? `跨项目共享与复用资料（${crossProject.length}）` : `多主题交叉资料（${multiTopic.length}）`),
      h('span', { class: 'muted' }, '同一份科研资料可并行归属于多个项目与多个主题')),
    (crossProject.length || multiTopic.length)
      ? h('div', { class: 'wb-cross-grid' }, ...(crossProject.length ? crossProject : multiTopic).slice(0, 8).map(r => {
        const card = button('', () => openRecord(r.id), 'wb-cross-item');
        const linkedNames = (r.projectIds || []).map(id => projectMap.get(id)?.title).filter(Boolean);
        card.append(
          h('div', { class: 'wb-review-item-head' },
            h('strong', {}, r.title),
            h('span', { class: 'wb-pill info' }, linkedNames.length >= 2 ? `跨 ${linkedNames.length} 个项目` : `${(r.tags || []).length} 个主题`)),
          h('div', { class: 'record-chips-row' },
            ...linkedNames.map(n => h('span', { class: 'wb-project-chip' }, n)),
            ...(r.tags || []).slice(0, 4).map(t => h('span', { class: 'wb-tag-chip' }, '#' + t))));
        return card;
      }))
      : h('p', { class: 'muted' }, '为资料添加多个项目关联或主题标签后，交叉复用关系将自动呈现在此。'));

  return h('div', { class: 'wb-matrix-panel' },
    h('div', { class: 'section-title' },
      h('div', {},
        h('h2', {}, '项目 × 主题 · 二维知识关联矩阵'),
        h('p', { class: 'muted' }, '点击任意数字热力单元格，即可展开查看该“项目与主题交集”下的全部关联资料。')),
      h('span', { class: 'wb-pill info tabular' }, `${activeProjects.length} 项目 × ${topTopics.length} 主题`)),
    activeProjects.length && topTopics.length
      ? h('div', { class: 'wb-matrix-wrap' }, table)
      : h('section', { class: 'wb-card' }, h('p', { class: 'muted' }, '暂无可构成二维矩阵的项目与主题标签，请先为资料关联项目或添加主题标签。')),
    inspectorHost,
    crossSection);
}
