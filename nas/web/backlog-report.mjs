import { backlogProgress, nodeLabels, taskPriorities, taskStates } from './backlog-model.mjs';
import { itemPath } from './backlog-structure.mjs';

export const taskFilters = { query: '', state: '', priority: '', assignee: '', due: '', order: '' };

function calendarDate(day) {
  return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
}

const normalize = value => value.normalize('NFKC').toLowerCase();

export function searchBacklog(progress, filters, today = new Date()) {
  const terms = normalize(filters.query).trim().split(/\s+/).filter(Boolean);
  const deadline = new Date(today);
  deadline.setDate(deadline.getDate() + 6);
  const from = calendarDate(today);
  const until = calendarDate(deadline);
  const rows = [];
  for (const { node, parent } of progress.index.values()) {
    if (node.kind !== 'task') continue;
    const state = progress.status(node);
    if (filters.state === 'open' && state === 'done' || filters.state && filters.state !== 'open' && filters.state !== state) continue;
    if (filters.priority && (node.priority || 'none') !== filters.priority) continue;
    if (filters.assignee && node.assignee !== filters.assignee) continue;
    if (filters.due === 'late' && (!node.dueDate || node.dueDate >= from || state === 'done')) continue;
    if (filters.due === 'soon' && (!node.dueDate || node.dueDate < from || node.dueDate > until || state === 'done')) continue;
    if (filters.due === 'none' && node.dueDate) continue;
    const path = itemPath(progress.index, parent.id);
    const fields = [path, node.title, node.goal, node.method, node.output, node.boundary, node.risk, node.assignee,
      ...node.checks.map(row => row.text), ...node.inputs.flatMap(row => [row.name, row.source]),
      ...node.acceptance.flatMap(row => [row.text, row.evidence]), ...node.assumptions.flatMap(row => [row.text, row.test])];
    if (terms.length) {
      const content = normalize(fields.join(' '));
      if (!terms.every(term => content.includes(term))) continue;
    }
    rows.push({ node, state, path });
  }
  if (filters.order === 'due') rows.sort((a, b) => (a.node.dueDate || '9999-99-99').localeCompare(b.node.dueDate || '9999-99-99'));
  if (filters.order === 'priority') {
    const weight = { high: 1, medium: 2, low: 3 };
    rows.sort((a, b) => (weight[a.node.priority] ?? 4) - (weight[b.node.priority] ?? 4));
  }
  return rows;
}

export function taskSchedule(node) {
  return [node.priority ? '优先级' + taskPriorities[node.priority] : '', node.assignee, node.dueDate ? '截止 ' + node.dueDate : ''].filter(Boolean).join(' · ');
}

function csvCell(value) {
  let cell = String(value ?? '');
  if (/^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

const progressText = ({ done, total }) => done + ' / ' + total;

export function backlogCsv(plan) {
  const progress = backlogProgress(plan);
  const header = ['类型', '阶段', '工作项路径', '名称', '状态', '优先级', '负责人', '截止日期', '已验收 / 总数', '目标', '交付物', '验收边界', '待验收条件'];
  const rows = [header];
  for (const { node, stage, parent } of progress.index.values()) {
    const task = node.kind === 'task';
    rows.push([task && parent?.kind === 'task' ? '子任务' : nodeLabels[node.kind], stage.title, itemPath(progress.index, node.id),
      node.title, task ? taskStates[progress.status(node)] : '', taskPriorities[node.priority] ?? '', node.assignee, node.dueDate,
      progressText(progress.count([node])), node.goal, node.output, node.boundary, task ? progress.blockers(node).join('\n') : '']);
  }
  return '\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function markdownText(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\\`*_{}\[\]()#+.!|~]/g, '\\$&');
}

export function backlogMarkdown(title, plan) {
  const progress = backlogProgress(plan);
  const lines = ['# ' + markdownText(title.replace(/\s*\n\s*/g, ' ')), '', '已验收 ' + progressText(progress.count())];
  for (const [label, value] of [['项目目标', plan.goal], ['交付物', plan.output], ['验收边界', plan.boundary]]) {
    if (value) lines.push('', '**' + label + '**', '', markdownText(value));
  }
  function writeNode(node, depth) {
    const task = node.kind === 'task';
    const prefix = '  '.repeat(depth);
    const name = markdownText(node.title.replace(/\s*\n\s*/g, ' '));
    const meta = task ? [taskStates[progress.status(node)], taskSchedule(node)].filter(Boolean).join(' · ') : '已验收 ' + progressText(progress.count([node]));
    lines.push(prefix + '- **' + name + '** · ' + markdownText(meta));
    if (node.output) lines.push(prefix + '  - 交付物 ' + markdownText(node.output.replace(/\s*\n\s*/g, ' ')));
    for (const child of node.children) writeNode(child, depth + 1);
  }
  for (const stage of plan.stages) {
    lines.push('', '## ' + markdownText(stage.title.replace(/\s*\n\s*/g, ' ')), '', '已验收 ' + progressText(progress.count([stage])));
    if (stage.goal) lines.push('', markdownText(stage.goal));
    if (stage.children.length) lines.push('');
    for (const child of stage.children) writeNode(child, 0);
  }
  return lines.join('\n') + '\n';
}
