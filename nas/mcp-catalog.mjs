import { MAX_TAGS } from './web/tag-limit.mjs';
import { assumptionStates } from './web/hypothesis-states.mjs';
import { BACKLOG_SCHEMA } from './web/backlog-model.mjs';
import { hubMcpTools, sharedProjectTools } from './mcp-common-tools.mjs';
import { libraryIdeaStates, librarySorts } from './library-command-format.mjs';

const id = { type: 'string', description: '由 list_projects 返回的项目标识。' };
const batch = { type: 'string', description: '由 preview_import 返回的批次标识。' };
const text = (maxLength, description) => ({ type: 'string', maxLength, description });
const revision = { type: 'integer', minimum: 1, description: '从 WouldBag 最新读取的修订号。' };
const offset = { type: 'integer', minimum: 0, description: '继续读取时填上次返回的 nextOffset。' };
const entry = { type: 'string', description: '从当前项目的搜索结果取得的条目 ID。' };
const requestId = { type: 'string', format: 'uuid', description: '为一次操作生成 UUID，重试时使用同一值。' };
const hypothesisState = { type: 'string', enum: Object.keys(assumptionStates), description: '假设的验证状态。' };
const noteFields = {
  title: text(240, '笔记或灵感的标题。'), body: text(20000, '正文支持 Markdown。'),
  tags: { type: 'array', items: text(100, '标签名称。'), maxItems: MAX_TAGS },
  sourceURL: text(2048, '有可靠出处时填写来源地址。'),
};
const ideaFields = { ...noteFields, hypothesisState: { anyOf: [hypothesisState, { type: 'null' }] },
  explorationState: { enum: ['inbox', 'exploring', 'prototyped', 'parked', 'archived'] } };
const planEdit = { projectId: id, baseRevision: revision, summary: text(500, '改动说明和依据。'),
  changes: { type: 'array', minItems: 1, maxItems: 30, items: {
    type: 'object', additionalProperties: false, required: ['op', 'id'], properties: {
      op: { enum: ['add', 'edit', 'evidence'] }, id: text(80, '已有工作项 ID，或新增工作项的唯一 ID。'),
      kind: { enum: ['stage', 'branch', 'task'], description: '新增时填写类型。' },
      parentId: text(80, '新增时填写父工作项 ID，阶段不填。'),
      fields: { type: 'object', description: '新增或编辑时提供字段，如 title、checks、inputs、acceptance。列表字段填写完整的新列表。' },
      criterionIndex: { type: 'integer', minimum: 0, maximum: 39, description: '关联证据时填写从 0 起的验收判据下标。' },
      ref: { type: 'object', description: '关联证据时填固定来源对象，资料用 type=entry、id 和 revision，可填 asset 哈希及 PDF 页码 page。' },
      evidence: text(2000, '关联证据时填写说明或定位。'),
    },
  } },
};
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const definitions = [
  ['list_projects', '查询当前授权项目、权限和待导入目录。', {}, [], 'projects', true],
  ['preview_import', '预检指定项目待导入目录中的文件。参数用文件名，预检会计算 SHA-256 并返回批次标识。', {
    projectId: id, files: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' }, description: '用户明确指定并已复制到待导入目录的文件名。' },
  }, ['projectId', 'files'], 'preview', true],
  ['commit_import', '将已预检批次的文件副本导入指定项目。若文件有变化，需重新预检。保留待导入目录中的文件。', {
    projectId: id, batchId: batch,
  }, ['projectId', 'batchId'], 'commit', false],
  ['get_import_receipt', '查看已完成批次逐文件的入库、重复与失败回执。', {
    projectId: id, batchId: batch,
  }, ['projectId', 'batchId'], 'receipt', true],
  ['list_import_batches', '按授权项目查找已预检及历史导入批次。', {
    projectId: id, before: batch, limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['projectId'], 'batches', true],
  ['resume_import_batch', '继续原批次的失败项，保留成功项和预检哈希。文件内容变化需要重新预检。', {
    projectId: id, batchId: batch,
  }, ['projectId', 'batchId'], 'resume', false],
  ['get_project_guide', '获取 WouldBag 项目清单、资料整理和验收的填写规范。', {}, [], 'guide', true],
  ['read_project_plan', '读取当前项目目标、交付物、边界、进度和分层工作项清单。', {
    projectId: id, offset,
  }, ['projectId'], 'project-plan', true],
  ['read_project_continuation', '从现有计划、研究版本及交付回执生成继续项目快照。指定修订时只读取固定计划和来源。', {
    projectId: id, revision,
  }, ['projectId'], 'continuation', true],
  ['list_project_changes', '按工作区和授权项目读取条目修订增量。下一次沿用 cursor。', {
    projectId: id, cursor: text(180, '沿用上次变更回执中的 cursor。'),
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  }, ['projectId'], 'changes', true],
  ['read_project_work_item', '读取指定阶段、工作包或任务的清单、输入、依赖、验收、证据与假设。', {
    projectId: id, itemId: text(80, '由 read_project_plan 或父工作项返回的工作项 ID。'),
  }, ['projectId', 'itemId'], 'work-item', true],
  ['search_project_content', '在获授权项目中按关键词、资料类型或假设状态查找关联资料。', {
    projectId: id, query: text(120, '标题、正文或标签中的关键词。'),
    kind: { enum: ['resource', 'note', 'idea', 'knowledge', 'project', 'output', 'inbox'] }, hypothesisState,
    offset, limit: { type: 'integer', minimum: 1, maximum: 20 },
    snapshot: text(64, '继续分页时沿用首个回执的 snapshot。列表变化后从第一页重读。'),
    explorationState: { enum: libraryIdeaStates }, sort: { enum: librarySorts },
    tag: text(100, '按标签精确筛选。'), updatedFrom: { type: 'string', format: 'date-time' },
    updatedBefore: { type: 'string', format: 'date-time' },
  }, ['projectId'], 'search', true],
  ['read_project_content', '读取当前项目中一条资料的正文、来源和关联文件清单。', {
    projectId: id, id: entry, revision, offset,
  }, ['projectId', 'id'], 'read', true],
  ['locate_project_original', '获取本地原件的路径。多份原件时先查看候选列表，再指定文件哈希。', {
    projectId: id, id: entry, revision, hash: text(64, 'read_project_content 返回的文件 SHA-256。'),
    name: text(240, '可用准确的文件名缩小候选范围。'),
  }, ['projectId', 'id'], 'file-location', true],
  ['create_project_note', '把研究结论、会议记录或整理结果保存为当前项目笔记。', {
    projectId: id, requestId, ...noteFields,
  }, ['projectId', 'requestId', 'title', 'body'], 'create-note', false],
  ['update_project_note', '按当前修订更新项目笔记。提交需要修改的字段。', {
    projectId: id, id: entry, baseRevision: revision, requestId, ...noteFields,
  }, ['projectId', 'id', 'baseRevision', 'requestId'], 'update-note', false],
  ['create_project_idea', '把灵感或待验证假设保存到当前项目的灵感池。', {
    projectId: id, requestId, ...ideaFields,
  }, ['projectId', 'requestId'], 'create-idea', false],
  ['update_project_idea', '按当前修订更新项目灵感、探索状态或假设验证状态。', {
    projectId: id, id: entry, baseRevision: revision, requestId, ...ideaFields,
  }, ['projectId', 'id', 'baseRevision', 'requestId'], 'update-idea', false],
  ['propose_task_assumption_state', '提交任务假设状态变更，等待 WouldBag 待审中心审核。终态须有用户提供的证据。', {
    projectId: id, taskId: text(80, '工作项读取结果中的任务 ID。'), baseRevision: revision, requestId,
    assumptionIndex: { type: 'integer', minimum: 0, maximum: 39, description: '假设在任务 assumptions 列表中的下标，从 0 起。' },
    state: hypothesisState, reason: text(240, '说明实验结果、证据定位或当前存在的缺口。'),
  }, ['projectId', 'taskId', 'baseRevision', 'requestId', 'assumptionIndex', 'state'], 'propose-assumption-state', false],
  ['preview_project_changes', '预览新增、编辑工作项或关联验收证据的改动。返回差异和预览校验值。',
    planEdit, ['projectId', 'baseRevision', 'summary', 'changes'], 'preview-changes', true],
  ['submit_project_changes', '提交工作项改动。此项目开启便捷模式时自动核对并生效，其他项目进入待审中心。',
    { ...planEdit, requestId, previewDigest: text(64, '由 preview_project_changes 返回。') },
    ['projectId', 'baseRevision', 'summary', 'changes', 'requestId'], 'submit-changes', false],
  ['read_project_change_receipt', '按回执编号读取项目修改建议的当前审核状态、实际生效修订和受影响工作项。',
    { projectId: id, proposalId: { type: 'string', format: 'uuid' } }, ['projectId', 'proposalId'], 'change-receipt', true],
];
for(const [name,route, ,readOnly,description,properties,required] of sharedProjectTools){
  definitions.push([name,description,{projectId:id,...properties},['projectId',...required],route,readOnly]);
}
const hubRoutes = new Set();
for(const [name,route, ,readOnly,description,properties,required] of hubMcpTools){
  hubRoutes.add(route);
  definitions.push([name,description,{...properties},[...required],route,readOnly]);
}
const tools = definitions.map(([name, description, properties, required, , readOnlyHint]) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint, destructiveHint: ['commit_project_migration','apply_project_tags','save_project_office_edit','save_project_office_from_file','recycle_project_records','update_ai_permission_policy'].includes(name),
    idempotentHint: !name.startsWith('preview_'), openWorldHint: name==='call_project_model'||name==='call_model' },
}));
const routes = new Map(definitions.map(item => [item[0], item[4]]));
const importRoutes = new Set(['projects', 'preview', 'commit', 'receipt', 'batches', 'resume']);
const guide = Object.freeze({
  schema: BACKLOG_SCHEMA,
  structure: ['项目写明目标、交付物和验收边界。', '用里程碑划分阶段，用交付物划分工作包，用可执行动作划分任务。',
    '末级任务写出执行清单、所需输入、依赖、验收条件和证据位置。'],
  research: ['先搜索当前项目，优先采用项目中已有的原件、有效修订和证据。',
    '把可以复用的结论保存为笔记。把尚需验证的解释保存为灵感或任务假设，说明缺口和验证办法。',
    '验收通过需要证据。在任务假设状态建议里记录证据或证据不足的原因。'],
  writes: ['更新前读取最新修订，提交 baseRevision。', '每次写入带唯一 requestId，同一次重试复用它。',
    '任务假设与工作项修改建议在待审中心审核后生效。先用 preview_project_changes 核对增改与证据，再提交和查询回执。'],
});

export { versions, tools, routes, hubRoutes, importRoutes, guide };
