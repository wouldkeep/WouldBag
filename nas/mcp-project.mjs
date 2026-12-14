import { entryFileLocation } from './asset-download.mjs';
import { Fault, must, sha, uuid } from './core.mjs';
import { executeLibraryCommand } from './library-command-relay.mjs';
import { commandId, libraryCommand, maxLibraryReceiptBytes } from './library-command-format.mjs';
import { ProjectBacklog } from './project-backlog.mjs';
import { indexBacklog, newBacklogNode } from './web/backlog-model.mjs';
import { parentOptions } from './web/backlog-structure.mjs';
import { projectContinuation } from './project-continuation.mjs';

const reads = new Set(['project-plan', 'work-item', 'search', 'read', 'file-location', 'continuation', 'changes']);
const writes = new Set(['create-note', 'update-note', 'create-idea', 'update-idea', 'propose-assumption-state']);
const proposals = new Set(['preview-changes', 'submit-changes', 'change-receipt']);
const taskFields = ['assignee', 'dueDate', 'priority'];
const structuralFields = ['id', 'kind', 'children', 'stageId'];

function validate(parse) {
  try { return parse(); }
  catch (error) { throw new Fault('MCP_PROJECT_INPUT', error.message, 400); }
}

function projectRecord(lib, actor, project, id, revision) {
  const belongs = record => !record.deletedAt && (record.id === project.id || record.projectIds.includes(project.id));
  const current = lib.get(actor, id);
  must(belongs(current), 'NOT_FOUND', '在获授权的项目中找不到该条目。', 404);
  if (revision == null || current.revision === revision) return current;
  const record = lib.get(actor, id, revision);
  must(belongs(record), 'NOT_FOUND', '在获授权的项目中找不到该历史修订。', 404);
  return record;
}

function workItem(lib, actor, project, args) {
  const { taskId } = validate(() => libraryCommand('project-plan', { id: project.id, taskId: args.itemId }));
  const current = new ProjectBacklog(lib).get(actor, project.id);
  const entry = indexBacklog(current.plan).get(taskId);
  must(entry, 'NOT_FOUND', '当前项目中找不到该阶段、工作包或任务。', 404);
  const { children, ...fields } = entry.node;
  const detail = { projectId: project.id, revision: current.revision, parentId: entry.parent?.id ?? null,
    workItem: { ...fields, children: children.map(({ id, kind, title }) => ({ id, kind, title })) } };
  must(Buffer.byteLength(JSON.stringify(detail)) <= maxLibraryReceiptBytes, 'LIBRARY_RESULT_TOO_LARGE',
    '工作项超出单次读取容量，请在项目脉络中打开。', 413);
  return detail;
}

function projectChanges(lib, actor, project, { cursor, limit = 25 }) {
  const scope = [lib.setting('workspaceId'), lib.setting('recoveryGeneration'), project.id].join('/');
  let seq = 0;
  if (cursor != null) {
    must(typeof cursor === 'string' && cursor.startsWith(scope + '/'), 'CHANGE_CURSOR_EXPIRED',
      '游标属于另一资料库、项目或恢复代次，请重新读取', 409);
    const suffix = cursor.slice(scope.length + 1);
    must(/^\d+$/.test(suffix) && Number.isSafeInteger(Number(suffix)), 'INVALID_CHANGE_CURSOR', '游标格式无效');
    seq = Number(suffix);
  }
  must(Number.isInteger(limit) && limit > 0 && limit <= 100, 'INVALID_PAGE', '每页可读 1–100 条变化');
  const events = [];
  const belongs = record => record && !record.deletedAt && (record.id === project.id || record.projectIds.includes(project.id));
  const rows = lib.db.prepare(`SELECT c.seq,c.entry_id,c.revision,c.at,r.record,
    previous.record AS prior FROM changes c LEFT JOIN revisions r ON r.entry_id=c.entry_id AND r.revision=c.revision
    LEFT JOIN revisions previous ON previous.entry_id=c.entry_id AND previous.revision=c.revision-1
    WHERE c.seq>? ORDER BY c.seq LIMIT 500`).all(seq);
  const max = lib.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM changes').get().seq;
  must(seq <= max, 'CHANGE_CURSOR_EXPIRED', '游标超出当前资料库，请重新读取', 409);
  for (const row of rows) {
    seq = row.seq;
    must(row.record, 'CHANGE_HISTORY_MISSING', '变更的固定修订不可用，请重新读取项目。',409);
    const record = JSON.parse(row.record);
    const prior = row.prior ? JSON.parse(row.prior) : null;
    if (!belongs(record) && !belongs(prior)) continue;
    const current = lib.get(actor,row.entry_id);
    const visible = belongs(current) && belongs(record);
    events.push({ entryId: row.entry_id, revision: row.revision, changedAt: row.at,
      state: visible ? (belongs(prior) ? 'changed' : 'entered') : 'unavailable',
      ...(visible ? { kind: record.kind, title: record.title } : {}) });
    if (events.length >= limit) break;
  }
  return { projectId: project.id, events, cursor: scope + '/' + seq, hasMore: seq < max };
}

function patchFields(node, fields) {
  must(fields && typeof fields === 'object' && !Array.isArray(fields), 'MCP_PLAN_FIELDS', '请提供要修改的字段。');
  const editable = Object.keys(newBacklogNode(node.kind, node.id)).filter(key => !structuralFields.includes(key));
  if (node.kind === 'task') editable.push(...taskFields);
  for (const [key, value] of Object.entries(fields)) {
    must(editable.includes(key), 'MCP_PLAN_FIELDS', '此工作项不支持直接修改字段 ' + key + '。');
    node[key] = value;
  }
}

function planChanges(plan, changes) {
  must(Array.isArray(changes) && changes.length >= 1 && changes.length <= 30,
    'MCP_PLAN_CHANGES', '每次预览请提交 1 至 30 项更改。');
  const next = structuredClone(plan);
  const edited = [];
  for (const change of changes) {
    must(change && typeof change === 'object' && !Array.isArray(change), 'MCP_PLAN_CHANGES', '修改内容格式无效。');
    const index = indexBacklog(next);
    const node = index.get(change.id)?.node;
    if (change.op === 'add') {
      const parentId = change.parentId ?? '';
      must(!node && ['stage', 'branch', 'task'].includes(change.kind) &&
        parentOptions(next, change.kind).some(option => option.id === parentId),
      'MCP_PLAN_TARGET', '请选择有效父工作项，并为新增工作项使用新的唯一 ID。');
      const created = newBacklogNode(change.kind, change.id);
      patchFields(created, change.fields);
      (index.get(parentId)?.node.children ?? next.stages).push(created);
      edited.push({ id: change.id, fields: Object.keys(change.fields), op: 'add' });
    } else if (change.op === 'edit') {
      must(node, 'NOT_FOUND', '当前项目中找不到该工作项。', 404);
      patchFields(node, change.fields);
      edited.push({ id: node.id, fields: Object.keys(change.fields), op: 'edit' });
    } else if (change.op === 'evidence') {
      const row = Number.isSafeInteger(change.criterionIndex) && node?.kind === 'task' && node.acceptance[change.criterionIndex];
      must(row && change.ref, 'MCP_PLAN_EVIDENCE', '请选择任务中的已有验收判据及固定证据。');
      row.ref = change.ref;
      if (change.evidence != null) row.evidence = change.evidence;
      edited.push({ id: node.id, fields: ['acceptance'], criterionIndex: change.criterionIndex, op: 'evidence' });
    } else throw new Fault('MCP_PLAN_CHANGES', '支持新增、编辑和关联验收证据。');
  }
  return { plan: next, edited };
}

function projectProposal(lib, actor, project, args, automatic) {
  const service = new ProjectBacklog(lib);
  if (args.action === 'change-receipt') return service.receipt(actor, project.id, args.proposalId);
  const preview = () => {
    const current = service.get(actor, project.id);
    service.assertRevision(current, args.baseRevision);
    const { plan, edited } = planChanges(current.plan, args.changes);
    const prepared = service.prepareProposal(actor, project.id, { context: current.context, baseRevision: args.baseRevision,
      summary: args.summary, plan });
    const digest = sha(JSON.stringify([prepared.context, project.id, prepared.baseRevision, prepared.summary, prepared.plan]));
    return { prepared, edited, digest };
  };
  if (args.action === 'preview-changes') {
    const { prepared, edited, digest } = preview();
    return { workspaceId: prepared.context.workspaceId, projectId: project.id, baseRevision: prepared.baseRevision,
      summary: prepared.summary, diff: prepared.diff, workItems: edited, previewDigest: digest };
  }
  const requestId = validate(() => commandId(args.requestId));
  must((typeof args.previewDigest === 'string' && /^[a-f0-9]{64}$/.test(args.previewDigest))||
    (automatic&&args.previewDigest===undefined),
    'MCP_PLAN_PREVIEW', '请先预览修改并使用返回的校验值。');
  const request={baseRevision:args.baseRevision,previewDigest:args.previewDigest,
    ...(args.previewDigest===undefined?{summary:args.summary,changes:args.changes}:{})};
  return lib.once(actor, 'local-mcp-proposal-' + project.id + '-' + requestId,request, () => {
      const { prepared, digest } = preview();
      must(digest===args.previewDigest||(automatic&&args.previewDigest===undefined),
        'MCP_PLAN_PREVIEW','内容已变更，请重新预览。',409);
      const { proposalId } = service.propose(actor, project.id, prepared, { source: 'local-mcp' });
      if(automatic)service.review(actor,project.id,proposalId,{context:service.context(),decision:'approve'});
      return service.receipt(actor, project.id, proposalId);
    });
}

export function applyMcpAssumptionProposal(lib,actor,result){
  if(!result.ok||!result.data?.proposalId)return result;
  const {projectId,proposalId}=result.data;
  return {...result,data:lib.transaction(()=>{
    const service=new ProjectBacklog(lib);
    const proposal=service.proposal(actor,projectId,proposalId);
    if(proposal.state==='pending')service.review(actor,projectId,proposalId,{context:service.context(),decision:'approve'});
    return {...result.data,...service.receipt(actor,projectId,proposalId)};
  })};
}

export function runMcpProjectAction(lib, scope, args, locations={}, guard=()=>scope) {
  const {actor,project,grant}=scope;
  const { action } = args;
  if(locations.operations?.supports(action))return locations.operations.run({
    actor,project,grant,guard,reportApproval:locations.reportApproval,
    record:(id,revision)=>{
      const current=guard();
      return projectRecord(lib,current.actor,current.project,id,revision);
    },
  },args);
  if (proposals.has(action)) {
    must(grant.permissions.propose, 'MCP_PROJECT_PERMISSION', '请在「MCP 项目授权」中启用工作项建议权限。', 403);
    return projectProposal(lib, actor, project, args, grant.automaticOperations===true);
  }
  const writing = writes.has(action);
  must(writing || reads.has(action), 'MCP_PROJECT_ACTION', '不支持此项目操作。', 404);
  must(grant.permissions[writing ? 'write' : 'read'], 'MCP_PROJECT_PERMISSION',
    writing ? '请在「MCP 项目授权」中启用保存与更新权限。' : '请在「MCP 项目授权」中启用项目与资料读取权限。', 403);

  if (action === 'work-item') return workItem(lib, actor, project, args);
  if (action === 'changes') return projectChanges(lib, actor, project, args);
  if (action === 'continuation') {
    const result = projectContinuation(new ProjectBacklog(lib), actor, project.id, args.revision);
    must(Buffer.byteLength(JSON.stringify(result)) <= maxLibraryReceiptBytes, 'LIBRARY_RESULT_TOO_LARGE',
      '请从桌面的继续项目导出完整快照。', 413);
    return result;
  }
  if (action === 'file-location') {
    const input = validate(() => libraryCommand('read', args));
    const record = projectRecord(lib, actor, project, input.id, input.revision);
    return entryFileLocation(lib, actor, { id: record.id, revision: record.revision, hash: args.hash, name: args.name }, locations);
  }

  // Fix the target and associations from the grant. Updates retain the existing project links.
  const scoped = { ...args };
  delete scoped.projectIds;
  if (action === 'search') Object.assign(scoped, { projectId: project.id, trash: false });
  if (action === 'project-plan' || action === 'propose-assumption-state') scoped.id = project.id;
  if (action === 'create-note' || action === 'create-idea') scoped.projectIds = [project.id];
  const payload = validate(() => libraryCommand(action, scoped));
  if (action === 'read' || action === 'update-note' || action === 'update-idea') {
    projectRecord(lib, actor, project, payload.id, payload.revision);
  }
  const id = writing ? validate(() => commandId(args.requestId)) : uuid();
  let result = executeLibraryCommand(lib, actor, {
    id, action, payload, workspaceId: grant.workspaceId, recoveryGeneration: grant.generation,
  }, { namespace: 'local-mcp-' + project.id, projectId: project.id });
  if(action==='propose-assumption-state'&&grant.automaticOperations===true)
    result=applyMcpAssumptionProposal(lib,actor,result);
  return result.ok ? result.data : result;
}
