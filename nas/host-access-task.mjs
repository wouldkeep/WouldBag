import { mkdirSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { must, sha } from './core.mjs';
import { hostToolReadOnly, localHostCatalog, uuid, validHostArguments } from './host-access-contract.mjs';

const uuidPattern = new RegExp(uuid.pattern);
const audit = new Set(['host_capabilities', 'host_list', 'host_search', 'host_stat', 'host_read', 'host_volume',
  'host_hash', 'host_structured_read', 'host_receipt']);
const operation = new Set(['host_write_text']);
const outputTypes = new Set(['.txt', '.md', '.json', '.csv']);

export function requestsNativeHost(task) {
  return Array.isArray(task?.inputs) && task.inputs.some(input => input?.kind === 'wouldbag-host-access');
}

export function nativeHostContract(task) {
  const matches = task?.inputs?.filter(item => item?.kind === 'wouldbag-host-access') ?? [];
  if (matches.length !== 1 || task.agentId !== 'codex' || task.executionMode !== 'external' || task.taskType !== 'coding') return null;
  const { mode, scope, deviceId, policyRevision, outputPrefix, grantId } = matches[0];
  if (!['host-audit', 'host-operation'].includes(mode) || !/^[\w.-]{1,128}$/.test(scope ?? '') ||
      !/^[\w.-]{1,128}$/.test(deviceId ?? '') || !uuidPattern.test(policyRevision ?? '')) return null;
  if(grantId!==undefined&&(typeof grantId!=='string'||!uuidPattern.test(grantId)))return null;
  if (mode === 'host-operation' && (typeof outputPrefix !== 'string' ||
      !/^[\w.-]{1,64}(\/[\w.-]{1,64}){0,3}$/.test(outputPrefix) || outputPrefix.split('/').some(part => ['.', '..'].includes(part)))) return null;
  return { mode, scope, deviceId, policyRevision, outputPrefix, grantId };
}

export function nativeHostCatalog(contract) {
  const tools = localHostCatalog.filter(tool => audit.has(tool.name) ||
    (contract.grantId&&tool.name==='host_authorization_status') || (contract.mode === 'host-operation' && operation.has(tool.name)));
  if (contract.mode === 'host-audit') return tools;
  return [...tools, { name: 'host_import_result', description: '把本任务输出目录内已提交并核验的原件登记到项目。提供宿主写入的 id。',
    inputSchema: { type: 'object', properties: { id: uuid }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }];
}

export async function runNativeHostTask(hub, worker, authorizeWorker, taskId, input) {
  const { actor, agentId, projectId } = worker;
  const guard = () => {
    const current = authorizeWorker();
    must(current.taskId === taskId && current.projectId === projectId && current.agentId === agentId && agentId === 'codex',
      'HOST_TASK_BINDING', '需要当前 Codex 任务的专用凭证。', 403);
    hub.agentHub.assertWorkerTask(taskId, current);
    hub.agentHub.assertLease(taskId, agentId, input.leaseId);
    return hub.agentHub.getTaskStatus(taskId);
  };
  const task = guard();
  const contract = nativeHostContract(task);
  const host = hub.hostAccess;
  must(contract && host && contract.deviceId === host.deviceId,
    'HOST_TASK_MODE', '任务未绑定此设备的 Host Access 执行模式。', 403);
  const inputBound = (tool, args) => host.call({actor,agentId,projectId,tool,args,guard,policyRevision:contract.policyRevision,grantId:contract.grantId});
  const inOutput = path => typeof path === 'string' && path.startsWith(contract.outputPrefix + '/');
  const { tool, args } = input;
  if (tool === 'host_import_result') {
    must(contract.mode === 'host-operation' && args && Object.keys(args).length === 1 && uuidPattern.test(args.id ?? ''),
      'HOST_TASK_OUTPUT', '需要来自此任务输出目录的已提交操作。', 403);
    guard();
    const source = await inputBound('host_receipt', { id: args.id });
    must(source.ok && source.status === 'committed' && source.spec?.scope === contract.scope &&
      inOutput(source.spec?.path) && source.spec.bytes <= 12 * 1024,
    'HOST_TASK_OUTPUT', '原件未提交、超出任务输出目录或超过试点传输预算。', 403);
    const extension = extname(source.spec.path).toLowerCase();
    must(outputTypes.has(extension), 'HOST_TASK_OUTPUT_TYPE', '本试点支持 Markdown、JSON、CSV 和纯文本成果。', 403);
    const importer = hub.mcpImport;
    const importGuard = () => {
      guard();
      const owner = importer?.getActor?.();
      const project = owner && importer.activeProject(owner, projectId);
      const grant = importer?.grantFor(projectId, project, agentId);
      must(project && grant?.permissions.write && grant.automaticOperations === true,
        'HOST_TASK_IMPORT_DENIED', '当前 Agent 未获正式自动入库权限。', 403);
      hub.permissionCenter.assertAllowed({ agentId, projectId, action: 'deliverables', audit: false });
      return { actor: owner, project, grant: { ...importer.projectGrantInfo(grant), ...grant } };
    };
    const { grant } = importGuard();
    const key = 'hostTaskImport:' + taskId + ':' + args.id;
    const lock = hub.hostTaskImports ??= new Set();
    must(!lock.has(key), 'HOST_TASK_IMPORT_BUSY', '原回执正在登记。', 409);
    lock.add(key);
    try {
      let batchId = hub.lib.setting(key);
      if (!batchId) {
        const bytes = await inputBound('host_read', { scope: contract.scope, path: source.spec.path,
          limit: Math.max(1, source.spec.bytes) });
        const data = Buffer.from(bytes.data ?? '', 'base64');
        must(bytes.ok && bytes.nextOffset === null && bytes.revision === source.revision &&
          sha(data) === source.sha256, 'HOST_TASK_OUTPUT_CHANGED', '原件已发生变化。', 409);
        importGuard();
        const file = 'native-codex-' + taskId + '-' + args.id + extension;
        mkdirSync(grant.inbox, { recursive: true });
        try { writeFileSync(join(grant.inbox, file), data, { flag: 'wx' }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const prepared = await importer.importRequest('preview', { files: [file] }, importGuard);
        must(prepared.files[0].sha256 === source.sha256, 'HOST_TASK_OUTPUT_CHANGED', '入库预检哈希与输出不符。', 409);
        batchId = prepared.batchId;
        hub.lib.setSetting(key, batchId);
      }
      const receipt = await importer.importRequest('commit', { batchId }, importGuard);
      const file = receipt.files?.[0];
      must(file && ['imported','duplicate'].includes(file.status) && file.recordId && file.sha256 === source.sha256,
        'HOST_TASK_IMPORT_FAILED', '原件入库回执尚未完成。', 409);
      return { ok: true, taskId, projectId, operationId: args.id, batchId, recordId: file.recordId,
        revision: file.revision, sha256: file.sha256 };
    } finally {
      lock.delete(key);
    }
  }
  must(nativeHostCatalog(contract).some(row => row.name === tool) && validHostArguments(tool, args),
    'HOST_TASK_TOOL', '操作超出此任务的已绑定工具范围。', 403);
  if (args.scope !== undefined) must(args.scope === contract.scope, 'HOST_TASK_SCOPE', '目录不属于这项任务。', 403);
  if (!hostToolReadOnly(tool)) must(inOutput(args.path), 'HOST_TASK_OUTPUT', '写入须在任务输出目录。', 403);
  if (tool === 'host_receipt') {
    const result = await inputBound(tool, args);
    if (result.ok) must(result.spec.scope === contract.scope, 'HOST_TASK_SCOPE', '回执不属于这项任务。', 403);
    return result;
  }
  const result = await inputBound(tool, args);
  if (tool === 'host_capabilities' && result.ok && Array.isArray(result.scopes)) {
    result.scopes = result.scopes.filter(scope => scope.scope === contract.scope);
  }
  return result;
}
