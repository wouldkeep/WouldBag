import { indexBacklog, validateBacklog } from './backlog-model.mjs';

export function itemPath(index, id) {
  const parts = [];
  for (let item = index.get(id); item; item = index.get(item.parent?.id)) parts.unshift(item.node.title);
  return parts.join(' / ');
}

const acceptsChild = (parent, kind) => kind === 'stage' ? !parent :
  kind === 'branch' ? parent?.kind === 'stage' : parent?.kind === 'branch' || parent?.kind === 'task';

export function parentOptions(plan, kind, movingId) {
  if (kind === 'stage') return [{ id: '', title: '项目阶段' }];
  const index = indexBacklog(plan);
  const subtree = new Set(movingId ? [movingId] : []);
  const options = [];
  for (const { node, parent } of index.values()) {
    if (subtree.has(parent?.id)) subtree.add(node.id);
    if (!subtree.has(node.id) && acceptsChild(node, kind)) options.push({ id: node.id, title: itemPath(index, node.id) });
  }
  return options;
}

function siblingsFor(plan, index, parentId, kind) {
  const parent = index.get(parentId)?.node;
  if ((parentId && !parent) || !acceptsChild(parent, kind)) throw Error('请选择与工作项层级匹配的目标位置。');
  return parent ? parent.children : plan.stages;
}

export function moveBacklogItem(plan, id, parentId, beforeId = '') {
  const next = structuredClone(plan);
  const index = indexBacklog(next);
  const entry = index.get(id);
  if (!entry) throw Error('此工作项已不存在。');
  for (let item = index.get(parentId); item; item = index.get(item.parent?.id)) {
    if (item.node.id === id) throw Error('不能移动到自己的下级。');
  }
  const origin = entry.parent?.children ?? next.stages;
  const target = siblingsFor(next, index, parentId, entry.node.kind);
  origin.splice(origin.indexOf(entry.node), 1);
  const position = beforeId ? target.findIndex(node => node.id === beforeId) : target.length;
  if (position < 0) throw Error('目标顺序已改变，请重新选择。');
  target.splice(position, 0, entry.node);
  return validateBacklog(next);
}

export function appendBacklogItems(plan, parentId, nodes) {
  const next = structuredClone(plan);
  const index = indexBacklog(next);
  if (!nodes.length) throw Error('请至少添加一个工作项。');
  for (const node of nodes) siblingsFor(next, index, parentId, node.kind).push(node);
  return validateBacklog(next);
}

export function freshBacklogCopy(node, newId = () => crypto.randomUUID()) {
  const copy = structuredClone(node);
  const ids = new Map();
  function rekey(item) {
    const prior = item.id;
    item.id = newId();
    ids.set(prior, item.id);
    item.children.forEach(rekey);
  }
  function reset(item) {
    if (item.kind === 'stage') item.stageId = null;
    if (item.kind === 'task') {
      item.state = 'todo';
      delete item.assignee;
      delete item.dueDate;
      item.depends = item.depends.filter(id => ids.has(id)).map(id => ids.get(id));
      for (const check of item.checks) check.done = false;
      for (const input of item.inputs) Object.assign(input, { ready: false, ref: null });
      for (const criterion of item.acceptance) Object.assign(criterion, { result: 'pending', evidence: '', ref: null });
      for (const assumption of item.assumptions) assumption.state = 'pending';
    }
    item.children.forEach(reset);
  }
  rekey(copy);
  reset(copy);
  return copy;
}

export function restoreBacklogItem(plan, previous, id) {
  const next = structuredClone(plan);
  const current = indexBacklog(next);
  const historical = indexBacklog(previous).get(id);
  if (!historical) throw Error('此版本中没有该工作项。');
  const { node, parent } = historical;
  const existing = current.get(id);
  if (existing) {
    if (existing.node.kind !== node.kind) throw Error('当前工作项的层级已改变。');
    const restored = { ...structuredClone(node), children: existing.node.children };
    if (node.kind === 'stage') restored.stageId = existing.node.stageId;
    const siblings = existing.parent?.children ?? next.stages;
    siblings[siblings.indexOf(existing.node)] = restored;
  } else {
    if (parent && !current.has(parent.id)) throw Error('请先恢复上级工作项。');
    const siblings = siblingsFor(next, current, parent?.id, node.kind);
    const priorSiblings = parent?.children ?? previous.stages;
    const following = priorSiblings.slice(priorSiblings.indexOf(node) + 1);
    const position = siblings.findIndex(item => following.some(prior => prior.id === item.id));
    siblings.splice(position < 0 ? siblings.length : position, 0, structuredClone(node));
  }
  return validateBacklog(next);
}
