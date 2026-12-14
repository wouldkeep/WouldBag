// Shared by the local worker, authenticated device bridges, and the Sites MCP catalog.
export const hostAction = 'host-access-v1';
export const hostProtocol = 'wouldbag-host-access-v1';
export const hostPolicySetting = 'aiHostAccessPolicyV1';
export const hostCloudBytes = 12 * 1024;
export const uuid = { type: 'string', format: 'uuid', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' };
const text = (maxLength, extra = {}) => ({ type: 'string', maxLength, ...extra });
const int = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum });
const scope = text(128, { pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$' });
const path = text(800);
const revision = text(128, { minLength: 1 });
const hash = text(64, { pattern: '^[a-f0-9]{64}$' });
const transfer = { id: uuid, scope, path, bytes: int(0, 64 * 1024 ** 3), sha256: hash, baseRevision: revision,
  sourceScope: scope, sourcePath: path, sourceRevision: revision };
const writes = ['id', 'scope', 'path', 'bytes', 'sha256', 'baseRevision'];
const definitions = {
  authorization_status: ['查询自己的 Host Access 授权状态。仅返回作用域、状态及修订。', {scope}, [], true],
  capabilities: ['核对设备连接、授权范围、在线状态和资源预算。', {}, [], true],
  list: ['分页列出授权目录。续页沿用 revision。', { scope, path, offset: int(0, 100000), revision, limit: int(1, 1000) }, ['scope'], true],
  stat: ['读取授权文件的身份、大小和修订。', { scope, path }, ['scope', 'path'], true],
  read: ['读取一小块二进制数据，返回 Base64 和续读偏移。续读时沿用 revision。', { scope, path, offset: int(), revision, limit: int(1, 4 * 1024 ** 2) }, ['scope', 'path'], true],
  hash: ['计算授权文件的 SHA-256。', { scope, path }, ['scope', 'path'], true],
  volume: ['查询授权目录所在卷及其可用容量。', { scope, path }, ['scope'], true],
  search: ['在授权目录内递归按名称搜索。返回深度和截断状态。', { scope, path, query: text(128, { minLength: 1 }), depth: int(0, 12), limit: int(1, 200) }, ['scope', 'query'], true],
  structured_read: ['读取小型 UTF-8 JSON、CSV、Markdown 或文本。', { scope, path, format: { type: 'string', enum: ['json', 'csv', 'markdown', 'text'] } }, ['scope', 'path', 'format'], true],
  preview: ['生成绑定身份、基础修订和内容哈希的所有者审批摘要。', transfer, writes, true],
  begin: ['登记一个可恢复操作。创建新文件时 baseRevision 为 absent。', transfer, writes],
  append: ['按 offset 向暂存文件追加一个 Base64 数据块。', { id: uuid, offset: int(), data: text(5592408, { minLength: 4, pattern: '^[A-Za-z0-9+/]+={0,2}$' }) }, ['id', 'offset', 'data']],
  publish: ['校验基础修订、暂存大小和 SHA-256 后提交。', { id: uuid }, ['id']],
  rollback: ['核验目标和已保存副本后回滚。', { id: uuid }, ['id']],
  control: ['暂停、继续或取消指定的未提交操作。', { id: uuid, state: { type: 'string', enum: ['pause', 'resume', 'cancel'] } }, ['id', 'state']],
  receipt: ['用稳定操作编号查询宿主持久回执。', { id: uuid }, ['id'], true],
  copy_step: ['在宿主内复制固定源修订的下一块，无需返回文件内容。', { id: uuid, offset: int() }, ['id']],
  batch_create: ['登记由已有复制操作组成的批次。', { id: uuid, operations: { type: 'array', items: uuid, minItems: 1, maxItems: 100, uniqueItems: true } }, ['id', 'operations']],
  batch_step: ['推进已登记批次中的指定文件。沿用该文件回执中的 offset。', { id: uuid, operation: uuid, offset: int() }, ['id', 'operation']],
  batch_receipt: ['查询批次与每个成员的持久回执。', { id: uuid }, ['id'], true],
  mkdir: ['在已有父目录中创建一层目录。云端调用需提供稳定操作 ID。', { id: uuid, scope, path }, ['scope', 'path']],
  write_text: ['以 UTF-8 提交一段小型完整文本。创建时用 absent，替换时用 host_stat 返回的修订。', { id: uuid, scope, path, text: text(12288), baseRevision: revision }, ['id', 'scope', 'path', 'text', 'baseRevision']],
};

function catalogEntry(action, cloud) {
  const [description, input, required, readOnlyHint = false] = definitions[action];
  const properties = { ...input };
  const target = {};
  const fields = [...required];
  if (cloud) {
    Object.assign(target, {
      workspace: { type: 'string', enum: ['windows', 'nas'] }, workspaceId: uuid,
      deviceId: scope, projectId: uuid, policyRevision: uuid, grantId: uuid,
      requestId: { ...uuid, description: '每个请求独立生成。超时后沿用此编号查证和重试。' },
    });
    if (action === 'capabilities' || action === 'authorization_status') delete target.policyRevision;
    fields.push('workspace', 'workspaceId', 'projectId', 'requestId');
    if (action !== 'capabilities' && action !== 'authorization_status') fields.push('deviceId', 'policyRevision');
    if (action === 'authorization_status') fields.push('deviceId');
    if (action === 'read') properties.limit = int(1, hostCloudBytes);
    if (action === 'append') properties.data = { ...properties.data, maxLength: hostCloudBytes * 4 / 3 };
    if (action === 'mkdir') fields.push('id');
    if (action === 'copy_step' || action === 'batch_step') fields.push('offset');
  }
  return { name: 'host_' + action, description, inputSchema: {
    type: 'object', additionalProperties: false, properties: { ...target, ...properties }, required: fields,
  }, ...(cloud ? { outputSchema: { type: 'object' } } : {}), annotations: {
    readOnlyHint, destructiveHint: ['publish', 'rollback', 'write_text'].includes(action),
    idempotentHint: !['copy_step', 'batch_step'].includes(action) || cloud, openWorldHint: false,
  } };
}

export const localHostCatalog = Object.keys(definitions).map(action => catalogEntry(action, false));
export const cloudHostCatalog = Object.keys(definitions).map(action => catalogEntry(action, true));
const catalogs = [localHostCatalog, cloudHostCatalog].map(items => new Map(items.map(tool => [tool.name, tool.inputSchema])));

function validValue(value, schema) {
  switch (schema.type) {
    case 'string':
      return typeof value === 'string' && value.length >= (schema.minLength ?? 0) &&
        value.length <= (schema.maxLength ?? Infinity) && (!schema.pattern || new RegExp(schema.pattern).test(value)) &&
        (!schema.enum || schema.enum.includes(value));
    case 'integer': return Number.isSafeInteger(value) && value >= schema.minimum && value <= schema.maximum;
    case 'array':
      return Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems &&
        (!schema.uniqueItems || new Set(value).size === value.length) && value.every(item => validValue(item, schema.items));
    default: return false;
  }
}

export function validHostArguments(tool, args, cloud = false) {
  const schema = catalogs[cloud ? 1 : 0].get(tool);
  return Boolean(schema && args && typeof args === 'object' && !Array.isArray(args) &&
    schema.required.every(key => Object.hasOwn(args, key)) &&
    Object.keys(args).every(key => Object.hasOwn(schema.properties, key) && validValue(args[key], schema.properties[key])));
}

export const hostToolName = tool => catalogs[0].has(tool);
export const hostToolReadOnly = tool => Boolean(definitions[tool?.slice(5)]?.[3]);

export function hostCommand(payload, target) {
  const tool = payload?.tool;
  const input = payload?.arguments;
  if (!validHostArguments(tool, input, true) || input.workspace !== target.workspace || input.workspaceId !== target.workspaceId) {
    throw Error('INVALID_HOST_ROUTE');
  }
  const { workspace, workspaceId, projectId, deviceId, requestId, policyRevision, grantId, ...args } = input;
  if (tool === 'host_read' && args.limit === undefined) args.limit = hostCloudBytes;
  if (tool === 'host_list') args.limit = Math.min(args.limit ?? 40, 40);
  if (tool === 'host_search') args.limit = Math.min(args.limit ?? 40, 40);
  if (tool === 'host_write_text' && new TextEncoder().encode(args.text).length > hostCloudBytes) throw Error('HOST_TEXT_BUDGET');
  return { tool, workspace, workspaceId, projectId, deviceId, requestId, policyRevision, grantId, args };
}
