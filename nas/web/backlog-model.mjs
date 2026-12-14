import { assumptionStates } from './hypothesis-states.mjs';
export { assumptionStates };

export const BACKLOG_SCHEMA = 'wouldbag.project-backlog.v1';
export const MAX_BACKLOG_BYTES = 256 * 1024;

export const taskStates = {
  todo: '待开始',
  doing: '进行中',
  review: '待验收',
  blocked: '受阻',
  done: '已验收',
};
export const verdicts = { pending: '待判定', pass: '通过', fail: '未通过' };

export const nodeLabels = { stage: '阶段', branch: '工作包', task: '任务' };
export const taskPriorities = { high: '高', medium: '中', low: '低' };

const nodeId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const bounds = { nodes: 600, depth: 10, rows: 40 };

function requireValue(condition, path, explanation) {
  if (condition) return;
  throw Object.assign(new Error(path + ' ' + explanation), { code: 'INVALID_BACKLOG', status: 400 });
}

function object(value, path) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), path, '须为对象');
  return value;
}

function text(value, path, limit, required = false) {
  value ??= '';
  requireValue(typeof value === 'string' && value.length <= limit, path, '须为合适长度的文字');
  const normalized = value.trim();
  requireValue(!required || normalized.length > 0, path, '不能为空');
  return normalized;
}

function choice(value, options, path, fallback) {
  value ??= fallback;
  requireValue(options.includes(value), path, '取值无效');
  return value;
}

function flag(value, path) {
  value ??= false;
  requireValue(typeof value === 'boolean', path, '须为布尔值');
  return value;
}

function list(value, path, limit = bounds.rows) {
  value ??= [];
  requireValue(Array.isArray(value) && value.length <= limit, path, '须为合适长度的列表');
  return value;
}

function identifier(value, pattern, path) {
  requireValue(typeof value === 'string' && pattern.test(value), path, '标识无效');
  return value;
}

function date(value, path) {
  const normalized = text(value, path, 10);
  if (!normalized) return '';
  requireValue(/^\d{4}-\d{2}-\d{2}$/.test(normalized) && !normalized.startsWith('0000'), path, '请填写有效的截止日期');
  const day = new Date(normalized + 'T00:00:00Z');
  requireValue(!Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === normalized, path, '请填写有效的截止日期');
  return normalized;
}

function ref(value, path) {
  if (value == null) return null;
  const { type, id, revision, asset, page } = object(value, path);
  choice(type, ['entry', 'version', 'receipt'], path + '.type');
  const result = { type, id: identifier(id, uuid, path + '.id') };
  if (type === 'entry') {
    requireValue(Number.isSafeInteger(revision) && revision > 0, path + '.revision', '须为固定的正整数修订');
    result.revision = revision;
    if (asset != null) result.asset = identifier(asset, /^[a-f0-9]{64}$/, path + '.asset');
    if (page != null) {
      requireValue(result.asset && Number.isSafeInteger(page) && page > 0, path + '.page', '请选择 PDF 原件并填写正整数页码');
      result.page = page;
    }
  }
  return result;
}

function taskFields(input, path) {
  const rows = (name, read) => list(input[name], path + '.' + name).map((item, index) => {
    const at = path + '.' + name + '[' + index + ']';
    return read(object(item, at), at);
  });
  const priority = choice(input.priority, ['', ...Object.keys(taskPriorities)], path + '.priority', '');
  const assignee = text(input.assignee, path + '.assignee', 120);
  const dueDate = date(input.dueDate, path + '.dueDate');
  return {
    method: text(input.method, path + '.method', 4000),
    state: choice(input.state, ['todo', 'doing', 'review', 'blocked'], path + '.state', 'todo'),
    risk: text(input.risk, path + '.risk', 1500),
    ...(flag(input.archived, path + '.archived') ? { archived: true } : {}),
    ...(priority ? { priority } : {}),
    ...(assignee ? { assignee } : {}),
    ...(dueDate ? { dueDate } : {}),
    checks: rows('checks', (item, at) => ({
      text: text(item.text, at + '.text', 1000, true),
      done: flag(item.done, at + '.done'),
    })),
    inputs: rows('inputs', (item, at) => ({
      name: text(item.name, at + '.name', 500, true),
      source: text(item.source, at + '.source', 1500),
      ready: flag(item.ready, at + '.ready'),
      ref: ref(item.ref, at + '.ref'),
    })),
    acceptance: rows('acceptance', (item, at) => {
      const result = choice(item.result, Object.keys(verdicts), at + '.result', 'pending');
      const evidence = text(item.evidence, at + '.evidence', 2000);
      const pointer = ref(item.ref, at + '.ref');
      requireValue(result !== 'pass' || evidence || pointer, at, '判定通过须引用证据或填写证据定位');
      return { text: text(item.text, at + '.text', 1000, true), result, evidence, ref: pointer };
    }),
    assumptions: rows('assumptions', (item, at) => ({
      text: text(item.text, at + '.text', 1000, true),
      test: text(item.test, at + '.test', 1500),
      state: choice(item.state, Object.keys(assumptionStates), at + '.state', 'pending'),
    })),
    depends: [...new Set(list(input.depends, path + '.depends').map(id => identifier(id, nodeId, path + '.depends')))],
  };
}

export function emptyBacklog() {
  return { schema: BACKLOG_SCHEMA, goal: '', output: '', boundary: '', stages: [] };
}

export function newBacklogNode(kind, id) {
  return {
    id, kind, title: '', goal: '', output: '', boundary: '', children: [],
    ...(kind === 'stage' ? { stageId: null } : {}),
    ...(kind === 'task' ? {
      method: '', state: 'todo', risk: '', checks: [], inputs: [], acceptance: [], assumptions: [], depends: [],
    } : {}),
  };
}

export function validateBacklog(raw) {
  const input = object(raw, '项目脉络');
  requireValue(input.schema === BACKLOG_SCHEMA, 'schema', '版本不支持');
  const byId = new Map();
  const stageIds = new Set();
  function node(value, kind, depth, path) {
    requireValue(depth <= bounds.depth && byId.size < bounds.nodes, path, '超过项目树大小或深度限制');
    const item = object(value, path);
    requireValue(kind === item.kind, path + '.kind', '层级类型不匹配');
    const id = identifier(item.id, nodeId, path + '.id');
    requireValue(!byId.has(id), path + '.id', '工作项标识重复');
    const normalized = {
      id, kind,
      title: text(item.title, path + '.title', 240, true),
      goal: text(item.goal, path + '.goal', 2400),
      output: text(item.output, path + '.output', 2400),
      boundary: text(item.boundary, path + '.boundary', 2400),
      children: [],
    };
    byId.set(id, normalized);
    if (kind === 'task') Object.assign(normalized, taskFields(item, path));
    if (kind === 'stage') {
      normalized.stageId = item.stageId == null ? null : identifier(item.stageId, uuid, path + '.stageId');
      if (normalized.stageId) {
        requireValue(!stageIds.has(normalized.stageId), path + '.stageId', '同一研究阶段已被关联');
        stageIds.add(normalized.stageId);
      }
    }
    const childKind = kind === 'stage' ? 'branch' : 'task';
    normalized.children = list(item.children, path + '.children', bounds.nodes)
      .map((child, index) => node(child, childKind, depth + 1, path + '.children[' + index + ']'));
    return normalized;
  }
  const plan = {
    schema: BACKLOG_SCHEMA,
    goal: text(input.goal, 'goal', 2400),
    output: text(input.output, 'output', 2400),
    boundary: text(input.boundary, 'boundary', 2400),
    stages: list(input.stages, 'stages', bounds.nodes).map((stage, i) => node(stage, 'stage', 1, 'stages[' + i + ']')),
  };
  requireValue(new TextEncoder().encode(JSON.stringify(plan)).length <= MAX_BACKLOG_BYTES, '项目脉络', '超过单项目大小限制');
  const active = new Set();
  const visited = new Set();
  function visit(task) {
    if (visited.has(task.id)) return;
    requireValue(!active.has(task.id), task.title, '包含循环依赖');
    active.add(task.id);
    for (const id of task.depends) {
      const dependency = byId.get(id);
      requireValue(dependency?.kind === 'task', task.title, '依赖必须指向本项目的任务');
      visit(dependency);
    }
    for (const child of task.children) visit(child);
    active.delete(task.id);
    visited.add(task.id);
  }
  for (const item of byId.values()) if (item.kind === 'task') visit(item);
  return plan;
}

export function indexBacklog(plan) {
  const result = new Map();
  function add(node, parent, stage) {
    result.set(node.id, { node, parent, stage });
    for (const child of node.children) add(child, node, stage);
  }
  for (const stage of plan.stages) add(stage, null, stage);
  return result;
}

export function prepareBacklogRemoval(plan, id) {
  const next = structuredClone(plan);
  const index = indexBacklog(next);
  const target = index.get(id);
  requireValue(target, '工作项', '已不存在');

  const removed = new Set();
  function collect(node) {
    removed.add(node.id);
    node.children.forEach(collect);
  }
  collect(target.node);

  const dependents = [...index.values()]
    .filter(({ node }) => !removed.has(node.id) && node.depends?.some(dependency => removed.has(dependency)))
    .map(({ node, stage }) => ({ title: node.title, stageTitle: stage.title }));
  const result = { descendants: removed.size - 1, dependents, parentId: target.parent?.id, plan: null };
  if (!dependents.length) {
    const siblings = target.parent?.children ?? next.stages;
    siblings.splice(siblings.indexOf(target.node), 1);
    result.plan = next;
  }
  return result;
}

export function backlogReferences(plan) {
  const references = new Map();
  for (const { node } of indexBacklog(plan).values()) {
    if (node.kind !== 'task') continue;
    for (const row of [...node.inputs, ...node.acceptance]) {
      if (row.ref) references.set(JSON.stringify(row.ref), row.ref);
    }
  }
  return [...references.values()];
}

export function backlogProgress(plan) {
  const index = indexBacklog(plan);
  const cache = new Map();
  const incoming = new Map();
  for (const { node } of index.values()) {
    for (const id of node.depends ?? []) {
      if (!incoming.has(id)) incoming.set(id, []);
      incoming.get(id).push(node);
    }
  }
  function leaves(node) {
    return node.kind === 'task' && node.children.length === 0 ? [node] : node.children.flatMap(leaves);
  }
  const inputReady = input => input.ready && (input.source || input.ref);
  const acceptanceReady = item => item.result === 'pass' && (item.evidence || item.ref);
  function dependencyReady(id) {
    const dependency = index.get(id)?.node;
    return dependency && leaves(dependency).every(accepted);
  }
  function accepted(task) {
    if (cache.has(task.id)) return cache.get(task.id);
    const result = task.state !== 'blocked' && task.checks.length > 0 && task.acceptance.length > 0 &&
      task.checks.every(check => check.done) &&
      task.inputs.every(inputReady) && task.acceptance.every(acceptanceReady) && task.depends.every(dependencyReady);
    cache.set(task.id, result);
    return result;
  }
  function count(nodes = plan.stages) {
    const tasks = nodes.flatMap(leaves).filter(task=>!task.archived);
    return { done: tasks.filter(accepted).length, total: tasks.length };
  }
  function status(task) {
    const summary = count([task]);
    if (summary.total && summary.done === summary.total) return 'done';
    if (task.children.length) return leaves(task).some(leaf => status(leaf) !== 'todo') ? 'doing' : 'todo';
    if (task.acceptance.some(item => item.result === 'fail')) return 'blocked';
    if (task.state === 'todo' && task.checks.some(item => item.done)) return 'doing';
    return task.state;
  }
  function blockers(task) {
    if (task.children.length) {
      const { done, total } = count([task]);
      return done === total ? [] : ['还有 ' + (total - done) + ' 个末级子任务待验收'];
    }
    const missingChecks = task.checks.filter(check => !check.done);
    const missingInputs = task.inputs.filter(input => !inputReady(input));
    const missingAcceptance = task.acceptance.filter(item => !acceptanceReady(item));
    const missingDependencies = task.depends.filter(id => !dependencyReady(id));
    return [
      task.state === 'blocked' ? (task.risk ? '标为受阻 · ' + task.risk : '工作状态标为受阻') : null,
      !task.checks.length ? '尚未登记执行步骤' : missingChecks.length ? '待执行 · ' + missingChecks.map(item => item.text).join('、') : null,
      missingInputs.length ? '输入未齐或缺少来源 · ' + missingInputs.map(item => item.name).join('、') : null,
      !task.acceptance.length ? '尚未登记验收判据' : missingAcceptance.length ? '验收条件 · ' + missingAcceptance.map(item =>
        item.text + '（' + (item.result === 'pass' ? '缺少证据' : verdicts[item.result]) + '）').join('、') : null,
      missingDependencies.length ? '前置未验收 · ' + missingDependencies.map(id => index.get(id)?.node.title ?? id).join('、') : null,
    ].filter(Boolean);
  }
  return { count, status, index, leaves, blockers, dependents: id => incoming.get(id) ?? [] };
}

export function backlogChanges(before, after) {
  const prior = indexBacklog(before);
  const next = indexBacklog(after);
  const { count: beforeCount } = backlogProgress(before);
  const { count: afterCount } = backlogProgress(after);
  const comparable = ({ node, parent }) => {
    const { children, ...fields } = node;
    return JSON.stringify([parent?.id, fields, children.map(child => child.id)]);
  };
  return {
    projectEdited: ['goal', 'output', 'boundary'].some(key => before[key] !== after[key]),
    stageOrderChanged: JSON.stringify(before.stages.filter(stage => next.has(stage.id)).map(stage => stage.id)) !==
      JSON.stringify(after.stages.filter(stage => prior.has(stage.id)).map(stage => stage.id)),
    added: [...next].filter(([id]) => !prior.has(id)).map(([, { node }]) => ({ id: node.id, title: node.title })),
    removed: [...prior].filter(([id]) => !next.has(id)).map(([, { node }]) => ({ id: node.id, title: node.title })),
    edited: [...next].filter(([id, item]) => prior.has(id) && comparable(item) !== comparable(prior.get(id)))
      .map(([, { node }]) => ({ id: node.id, title: node.title })),
    before: beforeCount(),
    after: afterCount(),
  };
}
