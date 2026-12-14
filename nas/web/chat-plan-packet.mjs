import { emptyBacklog, indexBacklog, MAX_BACKLOG_BYTES, newBacklogNode, validateBacklog } from './backlog-model.mjs';

export const CHAT_PLAN_FORMAT = 'wouldbag.chat-plan.v1';
export const MAX_PACKET_BYTES = MAX_BACKLOG_BYTES + 32 * 1024;

function requiredText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw Error(label + '不能为空或超过长度限制。');
  return value.trim();
}

export function normalizeChatPacket(value) {
  if (!value || value.format !== CHAT_PLAN_FORMAT) throw Error('请选择 WouldBag 聊天计划包。');
  const title = requiredText(value.title, '计划标题', 240);
  const summary = requiredText(value.summary, '改动说明', 500);
  const plan = validateBacklog(value.plan);
  if (value.mode === 'revision') {
    const projectId = requiredText(value.projectId, '项目标识', 128);
    const context = {
      workspaceId: requiredText(value.context?.workspaceId, '资料库标识', 128),
      recoveryGeneration: requiredText(value.context?.recoveryGeneration, '恢复代际', 128),
    };
    if (!Number.isSafeInteger(value.baseRevision) || value.baseRevision < 1) throw Error('项目修订无效。');
    return { format: CHAT_PLAN_FORMAT, mode: 'revision', title, summary, projectId, context, baseRevision: value.baseRevision, plan };
  }
  if (value.mode !== 'append') throw Error('请选择新增计划或更新修订。');
  if (!plan.stages.length) throw Error('计划至少需要一个研究阶段。');
  for (const { node } of indexBacklog(plan).values()) {
    if (node.kind === 'stage') node.stageId = null;
    if (node.kind !== 'task') continue;
    node.state = 'todo';
    node.checks.forEach(check => { check.done = false; });
    node.inputs.forEach(input => { input.ready = false; input.ref = null; });
    node.acceptance.forEach(item => { item.result = 'pending'; item.evidence = ''; item.ref = null; });
    node.assumptions.forEach(item => { item.state = 'pending'; });
  }
  return { format: CHAT_PLAN_FORMAT, mode: 'append', title, summary, plan };
}

export function describeChatPacket(packet) {
  const items = [...indexBacklog(packet.plan).values()].map(({ node }) => node);
  return { title: packet.title, summary: packet.summary, mode: packet.mode,
    phaseNames: packet.plan.stages.map(item => item.title), packages: items.filter(item => item.kind === 'branch').length,
    tasks: items.filter(item => item.kind === 'task').length };
}

function markdownPacket(source) {
  const plan = emptyBacklog();
  let title = '聊天计划';
  let phase, pack;
  let tasks = [];
  let last;
  let seq = 0;
  const node = (kind, label) => ({ ...newBacklogNode(kind, 'outline-' + (++seq)), title: label });
  const defaultPackage = () => {
    if (!pack) { pack = node('branch', '主要任务'); phase.children.push(pack); }
    return pack;
  };
  const unsupported = line => { throw Error('无法识别第 ' + line + ' 行。请用 ## 标阶段、### 标工作包、列表标任务。'); };
  for (const [index, raw] of source.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || /^---+$/.test(line)) continue;
    let match = line.match(/^(#{1,3})\s+(.+)$/);
    if (match) {
      const [, marks, label] = match;
      tasks = [];
      if (marks === '#') {
        if (phase) unsupported(index + 1);
        title = label;
      } else if (marks === '##') {
        phase = node('stage', label);
        pack = undefined;
        plan.stages.push(phase);
        last = phase;
      } else {
        if (!phase) unsupported(index + 1);
        pack = node('branch', label);
        phase.children.push(pack);
        last = pack;
      }
      continue;
    }
    match = raw.match(/^([ \t]*)(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (match) {
      if (!phase) unsupported(index + 1);
      const depth = match[1].replaceAll('\t', '  ').length;
      while (tasks.length && tasks.at(-1).depth >= depth) tasks.pop();
      const parent = tasks.at(-1)?.item ?? defaultPackage();
      const item = node('task', match[2].trim());
      parent.children.push(item);
      tasks.push({ item, depth });
      last = item;
      continue;
    }
    if (/^#{4,}\s|^>/.test(line)) unsupported(index + 1);
    const target = last ?? plan;
    const field = target.kind === 'task' ? 'method' : 'goal';
    target[field] = target[field] ? target[field] + '\n' + line : line;
  }
  return normalizeChatPacket({ format: CHAT_PLAN_FORMAT, mode: 'append', title, summary: '从聊天计划新增阶段和任务。', plan });
}

export function parseChatImport(raw) {
  if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > MAX_PACKET_BYTES) throw Error('计划文字超过导入上限。');
  const source = raw.replace(/^\uFEFF/, '').trim()
    .replace(/^~~~(?:json|markdown|md)?\s*\n([\s\S]*?)\n~~~$/i, '$1')
    .replace(/^\x60{3}(?:json|markdown|md)?\s*\n([\s\S]*?)\n\x60{3}$/i, '$1');
  if (!source) throw Error('请粘贴聊天计划或选择 JSON 文件。');
  if (!source.startsWith('{')) return markdownPacket(source);
  const data = JSON.parse(source);
  if (data.format === CHAT_PLAN_FORMAT) return normalizeChatPacket(data);
  return normalizeChatPacket({ ...data, format: CHAT_PLAN_FORMAT, mode: 'revision', title: data.title || '项目修订建议' });
}

export async function createChatProposal(packet, current, { updateGoal = false } = {}) {
  if (packet.mode === 'revision') {
    if (packet.projectId !== current.projectId) throw Error('此建议属于另一个项目。');
    if (packet.context.workspaceId !== current.context.workspaceId || packet.context.recoveryGeneration !== current.context.recoveryGeneration) {
      throw Error('资料库或恢复代际已变化，请重新导出修订模板。');
    }
    if (packet.baseRevision !== current.revision) throw Error('项目已更新，请用当前修订重新生成建议。');
    return { context: packet.context, baseRevision: packet.baseRevision, summary: packet.summary, plan: packet.plan };
  }
  const fragment = structuredClone(packet.plan);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(fragment)));
  const prefix = 'chat-' + Array.from(new Uint8Array(digest).slice(0, 12), b => b.toString(16).padStart(2, '0')).join('');
  const entries = [...indexBacklog(fragment).values()];
  const ids = new Map(entries.map(({ node }, i) => [node.id, prefix + '-' + (i + 1)]));
  const existing = indexBacklog(current.plan);
  if ([...ids.values()].some(id => existing.has(id))) throw Error('相同计划已经应用到此项目。');
  for (const { node } of entries) {
    node.id = ids.get(node.id);
    if (node.kind === 'task') node.depends = node.depends.map(id => ids.get(id));
  }
  const plan = structuredClone(current.plan);
  if (updateGoal && fragment.goal) plan.goal = fragment.goal;
  if (updateGoal && fragment.output) plan.output = fragment.output;
  if (updateGoal && fragment.boundary) plan.boundary = fragment.boundary;
  plan.stages.push(...fragment.stages);
  return { context: current.context, baseRevision: current.revision, summary: packet.summary, plan: validateBacklog(plan) };
}
