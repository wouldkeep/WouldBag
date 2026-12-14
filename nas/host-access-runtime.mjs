import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { Fault, must, owner } from './core.mjs';
import { hostAction, hostCommand, hostPolicySetting, hostProtocol, hostToolReadOnly, localHostCatalog, uuid } from './host-access-contract.mjs';
import { maxLibraryReceiptBytes } from './library-command-format.mjs';
import { createHostWorker } from './mcp-host-access.mjs';
import { HostAuthorizationStore } from './host-authorization.mjs';


const uuidPattern = new RegExp(uuid.pattern);
const labelPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const validTime = value => typeof value === 'string' && value.length <= 40
  && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
const permissions = new Set(['list', 'stat', 'read', 'hash', 'volume', 'receipt', 'search', 'structured_read',
  'write', 'copy', 'mkdir', 'rollback']);
const strategies = new Set(['auto', 'preview', 'deny']);
const budgetLimits = { chunkBytes: 4 * 1024 ** 2, fileBytes: 64 * 1024 ** 3, activeJobs: 1000, stagingBytes: 128 * 1024 ** 3,
  hashBytes: 64 * 1024 ** 3, listEntries: 1000, batchFiles: 100, searchEntries: 50000, structuredBytes: 64 * 1024 };
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

function within(parent, child) {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path));
}

export function readHostPolicy(lib) {
  const stored = lib.setting(hostPolicySetting);
  if (!stored) return null;
  const policy = JSON.parse(stored);
  if (policy.workspaceId !== lib.setting('workspaceId') || policy.recoveryGeneration !== lib.setting('recoveryGeneration')) return null;
  return policy;
}

function boundedPath(path) {
  return typeof path === 'string' && path.length <= 1000 && !path.includes('\0') && isAbsolute(path)
    && path !== parse(path).root && !path.split(/[\\/]/).includes('..');
}

function verifyPolicy(input, lib, runtime) {
  must(object(input) && labelPattern.test(input.device) && input.device === runtime?.deviceId,
    'HOST_DEVICE_UNAVAILABLE', '此设备尚未通过本机配置登记。', 409);
  must(typeof input.paused === 'boolean' && object(input.scopes) && Object.keys(input.scopes).length <= 16,
    'INVALID_HOST_POLICY', '需要明确的启停状态和最多 16 个授权目录。');
  const protectedRoots = [lib.stateDir, lib.objectsDir, runtime.ownerDirectory];
  must(Array.isArray(input.protected ?? []) && (input.protected ?? []).length <= 256,
    'INVALID_HOST_POLICY', '受保护目录清单无效。');
  const protectedPaths = [...new Set([...protectedRoots, ...(input.protected ?? [])])];
  must(protectedPaths.every(boundedPath), 'INVALID_HOST_POLICY', '受保护目录必须为有界的本机绝对路径。');
  const scopes = {};
  let count = 0;
  for (const [name, group] of Object.entries(input.scopes)) {
    must(labelPattern.test(name) && !Object.hasOwn(Object.prototype, name) && object(group) &&
      boundedPath(group.path) && typeof group.identity === 'string' &&
      /^(?:[0-9a-f]{8}:[0-9a-f]{16}|linux:[0-9a-f]+:[0-9a-f]+)$/.test(group.identity) &&
      !protectedRoots.some(blocked => within(group.path, blocked) || within(blocked, group.path)) &&
      Array.isArray(group.grants),
    'INVALID_HOST_SCOPE', '授权目录必须绑定真实文件身份并置于应用状态目录之外。');
    const grants = group.grants.map(rule => {
      must(++count <= 200 && object(rule) && typeof rule.agent === 'string' && /^[a-z0-9][a-z0-9_.-]{0,99}$/.test(rule.agent)
        && rule.agent !== 'owner' && (rule.project === '*' || uuidPattern.test(rule.project)) && object(rule.operations)
        && (rule.expires == null || validTime(rule.expires)),
      'INVALID_HOST_GRANT', 'Host Access 授权的 Agent、项目、操作或有效期无效。');
      const prefix = rule.prefix ?? '';
      must(typeof prefix === 'string' && prefix.length <= 800 && !prefix.split('/').includes('..') &&
        !prefix.startsWith('/') && !/[\x00-\x1f:\\]/.test(prefix), 'INVALID_HOST_GRANT', '授权前缀无效。');
      const entries = Object.entries(rule.operations);
      must(entries.length > 0 && entries.every(([permission, strategy]) => permissions.has(permission) && strategies.has(strategy) &&
        (strategy !== 'preview' || ['write', 'copy', 'rollback'].includes(permission))),
      'INVALID_HOST_GRANT', '有不支持的操作或批准模式。');
      return { agent: rule.agent, project: rule.project, device: input.device, prefix,
        ...(rule.expires ? { expires: rule.expires } : {}), operations: Object.fromEntries(entries) };
    });
    scopes[name] = { path: resolve(group.path), identity: group.identity, allowReplace: group.allowReplace === true, grants };
  }
  const budgets = input.budgets ?? {};
  must(object(budgets) && Object.entries(budgets).every(([key, value]) => Object.hasOwn(budgetLimits, key) &&
    Number.isSafeInteger(value) && value > 0 && value <= budgetLimits[key]), 'INVALID_HOST_POLICY', '资源预算无效。');
  const approvals = input.approvals ?? [];
  must(Array.isArray(approvals) && approvals.length <= 128 && approvals.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)),
    'INVALID_HOST_POLICY', '所有者预览摘要格式无效。');
  return { version: 1, device: input.device, workspaceId: lib.setting('workspaceId'),
    recoveryGeneration: lib.setting('recoveryGeneration'), revision: randomUUID(), paused: input.paused,
    scopes, protected: protectedPaths.map(path => resolve(path)), approvals, budgets };
}

export function updateHostPolicy(center, actor, runtime, input) {
  owner(actor);
  const lib = center.lib;
  return lib.transaction(() => {
    const current = readHostPolicy(lib);
    must(Object.hasOwn(input, 'baseRevision') && input.baseRevision === (current?.revision ?? null),
      'HOST_POLICY_CHANGED', '授权策略修订已改变，请重新读取后更新。', 409);
    const desired = typeof input.paused === 'boolean' && !input.policy && current ? { ...current, paused: input.paused } : input.policy;
    const policy = verifyPolicy(desired, lib, runtime);
    lib.setSetting(hostPolicySetting, JSON.stringify(policy));
    center.recordAudit({ actor: actor.id, action: 'host_access_policy_update', decision: 'policy_updated',
      reason: policy.paused ? 'Host Access 已暂停' : 'Host Access 策略已更新',
      details: { device: policy.device, revision: policy.revision, scopes: Object.keys(policy.scopes) } });
    return policy;
  });
}

export function createHostRuntime(lib, permissionCenter, { workspace, configFile, workspaceGuard } = {}) {
  if (!configFile) return null;
  let config;
  try {
    const stat = lstatSync(configFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192 || (process.platform !== 'win32' && (stat.mode & 0o022))) return null;
    config = JSON.parse(readFileSync(configFile, 'utf8'));
  } catch {
    return null;
  }
  if (!labelPattern.test(config?.deviceId) || !boundedPath(config.ownerDirectory) || !boundedPath(config.python)) return null;
  if(config.socketPath!==undefined&&(process.platform!=='linux'||!boundedPath(config.socketPath)))return null;
  const { deviceId, ownerDirectory, python } = config;
  const target = () => ({ workspace, workspaceId: lib.setting('workspaceId'), recoveryGeneration: lib.setting('recoveryGeneration') });
  let authorization;
  try { authorization = new HostAuthorizationStore(ownerDirectory,{...target(),deviceId}); }
  catch { return null; }
  const worker = createHostWorker({ ownerDirectory, python, policyDatabase: join(lib.stateDir, 'library.sqlite'),
    authorizationDatabase: authorization.path,socketPath:config.socketPath });
  const roots = config.managedRoots ?? {};
  const protectedRoots = [lib.stateDir,lib.objectsDir,ownerDirectory];
  const usableRoot = path => boundedPath(path) &&
    !(/^(?:\/volume[0-9]+)$/i.test(path)) && !protectedRoots.some(blocked=>within(path,blocked)||within(blocked,path));
  const presence = () => {
    const selected = readHostPolicy(lib);
    const configured=selected?.device===deviceId || Object.values(roots).some(root=>usableRoot(root?.path));
    return { protocol: hostProtocol, deviceId, platform: process.platform === 'win32' ? 'windows' : 'linux',authorizationVersion:1,
      deployment: !configured ? 'not_configured' : authorization.device().paused ? 'stopped' : 'deployed' };
  };

  function issue(actor, spec) {
    owner(actor);
    const project=lib.get(actor,spec.projectId);
    must(project?.kind==='project'&&!project.deletedAt,'HOST_PROJECT_UNAVAILABLE','请选择正常项目。',403);
    const selected=readHostPolicy(lib);
    let parent;
    if(workspace==='windows') {
      const group=selected?.scopes?.[spec.parentScope];
      must(spec.parentScope==='phase2-synthetic' && group && usableRoot(group.path) && !selected.paused,
        'HOST_AUTH_PARENT','Windows 只允许从现有合成试点授予子目录。',403);
      const rule=group.grants.find(r=>r.agent===spec.agentId&&(r.project===spec.projectId||r.project==='*') &&
        r.expires && Date.parse(r.expires)>Date.now() && r.prefix==='' && Array.isArray(spec.operations) &&
        spec.operations.every(op=>r.operations[op]==='auto'));
      must(rule,'HOST_AUTH_PARENT','此身份或操作超出现有合成范围。',403);
      parent={path:group.path,expiresAt:rule.expires,budgets:selected.budgets};
    } else {
      const root=Object.hasOwn(roots,spec.parentScope) ? roots[spec.parentScope] : null;
      must(root&&usableRoot(root.path),'HOST_AUTH_PARENT','请选择设备登记的 NAS 合成父目录。',403);
      parent=root;
    }
    return authorization.issue(actor,spec,parent);
  }

  async function call({ actor, agentId, projectId, tool, args, policyRevision, grantId, guard }) {
    guard?.();
    const project = lib.get(actor, projectId);
    must(project?.kind === 'project' && !project.deletedAt, 'HOST_PROJECT_UNAVAILABLE', '项目不可用。', 403);
    if (tool === 'host_authorization_status') {
      if(grantId)return {ok:true,...authorization.subject(grantId,agentId,projectId)};
      if(authorization.device().paused)return {ok:true,effectiveState:'device_paused'};
      if(!readHostPolicy(lib))return {ok:true,effectiveState:'not_authorized'};
      const status=await worker.call('host_capabilities',{}, {...target(),deviceId,agentId,projectId});
      const active=status.ok&&status.state==='authorized'&&(!args.scope||status.scopes.some(scope=>scope.scope===args.scope));
      return {ok:true,effectiveState:active?'active':'not_authorized',policyRevision:status.policyRevision??null};
    }
    if (tool !== 'host_capabilities') {
      permissionCenter.assertAllowed({ agentId, projectId, action: hostToolReadOnly(tool) ? 'read' : 'write', audit: false });
    } else {
      const decision = permissionCenter.resolve({ agentId, projectId, action: 'read', audit: false });
      if (!decision.allowed) return { ok: true, device: deviceId, state: 'not_authorized' };
      if (presence().deployment === 'not_configured') return { ok: true, device: deviceId, state: 'not_configured' };
    }
    const discovery=tool==='host_capabilities'&&!grantId;
    const legacy=readHostPolicy(lib);
    const grants=discovery?authorization.discover(agentId,projectId):undefined;
    if(discovery && !legacy) {
      return {ok:true,schema:1,device:deviceId,workspaceId:target().workspaceId,
        state:authorization.device().paused?'stopped':grants.length?'authorized':'not_authorized',grants,
        actions:localHostCatalog.map(row=>row.name.slice('host_'.length))};
    }
    const context={...target(),deviceId,agentId,projectId,protectedRoots,
      ...(grantId?{grantId}:{}),...(policyRevision?{policyRevision}:{})};
    let result;
    if(tool==='host_read'){
      result=await worker.readBytes(args,context);
      if(result.ok&&Buffer.isBuffer(result.data))result.data=result.data.toString('base64');
    }else if(tool==='host_append'&&typeof args.data==='string'&&args.data.length%4===0&&
        /^[A-Za-z0-9+/]+={0,2}$/.test(args.data)){
      const {data,...rest}=args;
      result=await worker.appendBytes(rest,Buffer.from(data,'base64'),context);
    }else result=await worker.call(tool,args,context);
    return discovery?{...result,grants}:result;
  }

  async function cloud(actor, command) {
    try {
      const live = target();
      must(command.action === hostAction && command.workspaceId === live.workspaceId &&
        command.recoveryGeneration === live.recoveryGeneration, 'HOST_TARGET_CHANGED', '设备工作区已切换。', 409);
      const input = hostCommand(command.payload, live);
      must(!input.deviceId || input.deviceId === deviceId, 'HOST_DEVICE_MISMATCH', '请求设备与本机身份不一致。', 403);
      const result = await call({ actor, agentId: 'chatgpt', ...input, guard: () => workspaceGuard?.(input.projectId) });
      must(Buffer.byteLength(JSON.stringify(result)) + 500 <= maxLibraryReceiptBytes,
        'HOST_RESULT_TOO_LARGE', '回执超过限额，请缩小查询范围。', 413);
      return result.ok ? { ok: true, data: result } : { ok: false, code: result.code, message: result.message, data: result };
    } catch (error) {
      return { ok: false, code: error instanceof Fault ? error.code : 'HOST_CALL_REJECTED',
        message: error instanceof Fault ? error.message : '主机请求未通过本机校验。' };
    }
  }
  const ownerReport=null; // A private machine binding is not a portable capability.
  return {deviceId,ownerDirectory,presence,call,cloud,authorization,issue,ownerReport,async close(){await worker.close();authorization.close();}};
}
