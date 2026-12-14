import { basename, dirname } from 'node:path';
import { Fault, must, owner, sha } from './core.mjs';
import { readConfinedFile } from './safe-object.mjs';
import { AiPermissionCenter, ALL_MODEL_SCOPES, fullAgentAccess } from './ai-permissions.mjs';
import { HubEventBus } from './hub-events.mjs';
import { AgentHub } from './agent-hub.mjs';
import { AgentRegistryV2 } from './agent-registry-v2.mjs';
import { ModelPricingAndCostCenter } from './model-pricing.mjs';
import { UnifiedModelGateway } from './model-gateway.mjs';
import { DeliverableHub } from './deliverable-hub.mjs';
import { SecureStorageService, scanForSecrets } from './secure-storage.mjs';
import { getWorkspaceOverview } from './workspace-overview.mjs';
import { citeOriginal, inspectOriginal, readOriginalChunk, searchOriginalContent } from './research-reader.mjs';
import { cliTaskPayload } from './cli-task-policy.mjs';
import { createCompanionTools } from './paired-gemini.mjs';

import { readHostPolicy, updateHostPolicy } from './host-access-runtime.mjs';
import { runNativeHostTask } from './host-access-task.mjs';

export class CollaborationHub {
  constructor(lib, { bootstrap = null, permissionCenter = null, vault = null, clock = () => new Date() } = {}) {
    this.lib = lib;
    this.clock = clock;
    this.permissionCenter = permissionCenter || new AiPermissionCenter(lib);
    this.eventBus = new HubEventBus(lib, { clock });
    this.secureStorage = new SecureStorageService(lib, { bootstrap, permissionCenter: this.permissionCenter, clock });
    this.agentHub = new AgentHub(lib, { permissionCenter: this.permissionCenter, eventBus: this.eventBus, clock });
    this.agentRegistry = new AgentRegistryV2(lib, { eventBus: this.eventBus, clock });
    const enroll = (actor, id, name) => {
      const pc = this.permissionCenter;
      pc.reloadIfContextChanged();
      if (!pc.policy.workspaceDefaults.grantNewAgents || Object.hasOwn(pc.policy.agents, id)) return;
      must(id !== 'owner' && !Object.hasOwn(Object.prototype,id),'AI_AGENT_ID','此标识保留给系统使用。');
      pc.updateAgentPolicy(actor, id, {name, ...fullAgentAccess()});
      if (pc.policy.workspaceDefaults.grantNewProtectedFiles) this.secureStorage.grantWorkspaceFiles([id], actor.id);
    };
    this.agentHub.onEnrolled = this.agentRegistry.onEnrolled = enroll;
    this.agentRegistry.approvalDefaults = () => {
      this.permissionCenter.reloadIfContextChanged();
      return this.permissionCenter.policy.workspaceDefaults.grantNewAgents
        ? {allowed_scopes:ALL_MODEL_SCOPES, allowed_projects:['*'], allowed_tasks:[]} : {};
    };
    this.pricingCenter = new ModelPricingAndCostCenter(lib, { eventBus: this.eventBus, clock });
    this.modelGateway = new UnifiedModelGateway(lib, {
      vault,
      permissionCenter: this.permissionCenter,
      eventBus: this.eventBus,
      pricingCenter: this.pricingCenter,
      agentRegistry: this.agentRegistry,
      clock,
    });
    this.deliverableHub = new DeliverableHub(lib, { agentHub: this.agentHub, eventBus: this.eventBus, secureStorage: this.secureStorage, clock });
    this.vault = vault;
  }

  applyWorkspaceAccess(actor, {revision, confirmed} = {}) {
    owner(actor);
    must(confirmed === true, 'AI_DEFAULTS_CONFIRMATION', '请确认应用范围。');
    const pc = this.permissionCenter;
    const projectIds = this.lib.search(actor, {kind:'project'}).map(project => project.id);
    const apply = () => {
      pc.reloadIfContextChanged();
      must(revision === sha(JSON.stringify(pc.policy)), 'AI_POLICY_CHANGED', '权限已变化，请重新打开权限中心。', 409);
      const identities = new Map(Object.values(pc.policy.agents).map(a => [a.id,a.name]));
      for (const a of this.agentHub.listAgents().agents) if (!identities.has(a.id)) identities.set(a.id,a.name);
      const registered = this.agentRegistry.listRegistrations().agents.filter(a => a.has_active_credential);
      for (const a of registered) {
        identities.set(a.agent_id,a.display_name);
        if (!ALL_MODEL_SCOPES.every(scope => a.allowed_scopes.includes(scope)) ||
            !a.allowed_projects.includes('*') || a.allowed_tasks.length)
          this.agentRegistry.updatePermissions(actor, a.agent_id, {allowed_scopes:ALL_MODEL_SCOPES,allowed_projects:['*'],allowed_tasks:[]});
      }
      pc.applyWorkspaceAccess(actor,identities,projectIds);
      const fileGrants = this.secureStorage.grantWorkspaceFiles([...identities.keys()],actor.id);
      return {agents:identities.size, projects:projectIds.length, registered:registered.length, fileGrants};
    };
    try {
      return this.mcpImport?.port
        ? this.mcpImport.withFullProjectAccess(actor,projectIds,apply) : this.lib.transaction(apply);
    } catch (error) {
      pc.policy = pc.loadPolicy();
      throw error;
    }
  }

  setVault(vault) {
    this.vault = vault;
    this.modelGateway.vault = vault;
  }

  workerTaskAction(worker, action, args) {
    const { actor, agentId, projectId } = worker;
    if (worker.taskId) {
      must(args.taskId === worker.taskId
        && ['claim', 'heartbeat', 'get-agent-task-status', 'local-evidence', 'submit-agent-output', 'fail'].includes(action),
      'HUB_TASK_SCOPE', '单次 Worker 只授权处理指定任务。', 403);
    }
    for (const claimed of [args.agentId, args.targetAgentId, args.pathAgentId]) {
      must(claimed == null || (typeof claimed === 'string' && claimed.toLowerCase() === agentId),
        'AI_IDENTITY_SPOOF_REJECTED', '请求中的 Agent 与令牌绑定的身份不一致。', 403);
    }
    must(args.projectId == null || args.projectId === projectId,
      'AI_AGENT_PROJECT_MISMATCH', '项目超出 Agent 令牌的授权范围。', 403);
    this.permissionCenter.assertAllowed({ agentId, projectId, action: 'read' });
    if (!['list-agent-tasks', 'get-agent-task-status'].includes(action) && (action !== 'heartbeat' || args.taskId)) {
      this.permissionCenter.assertAllowed({ agentId, projectId, action: 'deliverables' });
    }

    if (action === 'list-agent-tasks') {
      if (args.executionMode === 'text') {
        this.permissionCenter.assertAllowed({ agentId, projectId, action: 'deliverables' });
        return this.agentHub.listTextQueue(agentId, projectId, args.limit);
      }
      return this.agentHub.listTasks({ agentId, projectId, status: args.status || null, limit: args.limit });
    }
    if (action === 'heartbeat') {
      if (args.taskId != null) {
        this.agentHub.assertWorkerTask(args.taskId, worker);
        const task = this.agentHub.getTaskStatus(args.taskId);
        must(task.status === 'running', 'TASK_STATE_INVALID', '只能为正在运行的任务续期。', 409);
      }
      const metadata = Object.fromEntries(['runtime','cliVersion','phase'].flatMap(key =>
        typeof args.metadata?.[key] === 'string' && /^[\w.+ -]{1,100}$/.test(args.metadata[key])
          ? [[key, args.metadata[key]]] : []));
      const heartbeat = this.agentHub.heartbeat(agentId, { projectId, taskId: args.taskId, leaseId: args.leaseId, metadata });
      return { id: agentId, projectId, status: heartbeat.status, lastHeartbeatAt: heartbeat.lastHeartbeatAt };
    }
    if (action === 'submit-deliverable' && args.taskId == null) {
      return this.deliverableHub.submitDeliverable(actor, { ...args, agentId, projectId });
    }

    this.agentHub.assertWorkerTask(args.taskId, worker);
    const task = this.agentHub.getTaskStatus(args.taskId);
    if (action === 'local-evidence') {
      must(worker.taskId === task.id && this.localTaskWorker?.supports(task),
        'AI_TASK_ROUTE_FORBIDDEN', '该任务没有本机只读核验权限。', 403);
      this.agentHub.assertLease(task.id, agentId, args.leaseId);
      return this.localTaskWorker.readEvidence(task, actor);
    }
    if (action === 'claim') {
      if (args.executionMode === 'text' || task.executionMode === 'text') {
        const payload = cliTaskPayload(task);
        must(payload.output || payload.prompt, 'TASK_TEXT_CONTRACT', '任务不符合文本 Worker 的执行约定。', 409);
      }
      return this.agentHub.claimTask(agentId, args.taskId, { leaseOwner: worker.leaseOwner ?? null });
    }
    if (action === 'get-agent-task-status') return task;
    if (action === 'fail') {
      const code = /^CLI_(?:TIMEOUT_OR_ABORT|START_FAILED|OUTPUT_LIMIT|AUTH_REQUIRED|QUOTA|EXIT_(?:\d{1,4}|SIGNAL)|OUTPUT_UNRECOGNIZED|OUTPUT_EMPTY|SUMMARY_LIMIT|TOOL_ACTIVITY|NO_COMPLETION|RESPONSE_MISMATCH|SENSITIVE_INPUT|SENSITIVE_OUTPUT)$/.test(args.code)
        ? args.code : 'WORKER_TASK_FAILED';
      return this.agentHub.failAttempt(task.id, agentId, args.leaseId, code);
    }
    const submissionId = action === 'submit-deliverable' ? args.requestId : args.submissionId || args.requestId;
    const replay = task.status === 'review' && typeof submissionId === 'string' && task.output?.submissionId === submissionId;
    must(task.status === 'running' || replay, 'TASK_STATE_INVALID', '请先领取任务，再提交成果。', 409);
    if (!replay) this.agentHub.assertLease(task.id, agentId, args.leaseId);
    if (action === 'submit-deliverable') {
      must(task.executionMode !== 'text', 'TASK_TEXT_CONTRACT', '文本任务仅接受文本摘要。', 409);
      must(!replay || task.output.deliverableId, 'TASK_STATE_INVALID', '此任务的原提交不含成果包。', 409);
      return this.deliverableHub.submitDeliverable(actor, { ...args, taskId: task.id, agentId, projectId });
    }
    must(action === 'submit-agent-output', 'AI_TASK_ROUTE_FORBIDDEN', '此操作不接受 Agent 任务令牌。', 403);
    if (!replay && task.executionMode === 'text') {
      must(!args.deliverableId && !args.artifacts?.length && !args.evidenceRefs?.length,
        'TASK_TEXT_CONTRACT', '文本任务仅接受文本摘要。', 409);
      must(!scanForSecrets(JSON.stringify([args.summary,args.conclusions,args.limitations])).hasSecrets,
        'TASK_SENSITIVE_OUTPUT', '成果包含疑似凭证，请移除后重试。', 400);
    }
    if (args.deliverableId != null) {
      const deliverable = this.deliverableHub.getDeliverable(args.deliverableId);
      must(deliverable.agentId === agentId && deliverable.projectId === projectId && deliverable.taskId === task.id,
        'HUB_TASK_SCOPE', '成果包与此 Agent、项目或任务不对应。', 403);
    }
    return this.agentHub.submitOutput(task.id, { ...args, submissionId, agentId });
  }

  handleWorkerHttp({ worker, authorizeWorker, onAuthorizedHeartbeat, method, path, body, query, send }) {
    const input = body || {};
    const hostPath = path.match(/^\/api\/v1\/hub\/tasks\/([a-f0-9-]{36})\/host-access$/);
    if (method === 'POST' && hostPath) {
      return runNativeHostTask(this, worker, authorizeWorker, hostPath[1], input).then(result => send(200, result));
    }
    if (method === 'POST' && path === '/api/v1/hub/vault/signing-credentials') {
      must(this.vault?.saveProjectSigningCredential, 'VAULT_NOT_AVAILABLE', 'Windows 本机签名凭据库尚未就绪。', 409);
      const { projectId, agentId } = worker;
      const taskId = input.taskId ?? null;
      const authorize = () => {
        const current = authorizeWorker();
        must(current.projectId === projectId && current.agentId === agentId
          && input.projectId === projectId && (input.agentId == null || input.agentId === agentId),
        'VAULT_SIGNING_SCOPE', '凭据只能存入当前 Worker 已授权的项目。', 403);
        must(!current.taskId || current.taskId === taskId,
          'HUB_TASK_SCOPE', '请提供当前单次 Worker 绑定的任务。', 403);
        const policy = this.permissionCenter.assertAllowed({ agentId, projectId, action: 'write' });
        must(policy.automaticOperations, 'VAULT_SIGNING_AUTOMATION_REQUIRED',
          '当前项目没有为此 Agent 开启自动操作。', 403);
        if (taskId) {
          this.agentHub.assertWorkerTask(taskId, current);
          const task = this.agentHub.getTaskStatus(taskId);
          must(task.executionMode === 'external', 'VAULT_SIGNING_TASK_MODE',
            '只有外部执行任务可以通过任务租约存储签名凭据。', 403);
          this.agentHub.assertLease(taskId, agentId, input.leaseId);
        }
      };
      authorize();
      return this.vault.saveProjectSigningCredential({ projectId, agentId, taskId }, input, authorize)
        .then(receipt => send(200, receipt));
    }
    const heartbeat = path.match(/^\/api\/v1\/hub\/agents\/([^/]+)\/heartbeat$/);
    if (method === 'POST' && heartbeat) {
      const state = this.workerTaskAction(worker, 'heartbeat', { ...input, pathAgentId: heartbeat[1] });
      if (input.taskId && input.leaseId) onAuthorizedHeartbeat?.(input.taskId);
      return send(200, state);
    }
    if (method === 'GET' && path === '/api/v1/hub/tasks') {
      return send(200, this.workerTaskAction(worker, 'list-agent-tasks', {
        agentId: query.get('agentId'), projectId: query.get('projectId'), status: query.get('status'),
        limit: query.get('limit'), executionMode: query.get('executionMode'),
      }));
    }
    const task = path.match(/^\/api\/v1\/hub\/tasks\/([^/]+)(?:\/(claim|submit|fail|local-evidence))?$/);
    if (task && ((method === 'GET' && !task[2]) || (method === 'POST' && task[2]))) {
      const [, taskId, operation] = task;
      must(input.taskId == null || input.taskId === taskId, 'HUB_TASK_SCOPE', '路径和请求正文的任务标识不一致。', 403);
      const action = operation === 'submit' ? 'submit-agent-output' : operation || 'get-agent-task-status';
      return send(200, this.workerTaskAction(worker, action, { ...input, taskId }));
    }
    if (method === 'POST' && path === '/api/v1/hub/deliverables') {
      return send(201, this.workerTaskAction(worker, 'submit-deliverable', input));
    }
    throw new Fault('AI_TASK_ROUTE_FORBIDDEN', '此接口不接受 Agent 任务令牌。', 403);
  }

  /**
   * Dispatch MCP Hub tool calls (routed via /api/v1/mcp-import/hub or cloud bridge).
   */
  async handleMcpAction({ actor, agentId = 'chatgpt', args = {}, mcpImport = null, authorizeProject = null, worker = null,
    fromChatWindowsBridge = false }) {
    const action = args.action;
    must(typeof action === 'string' && action.length > 0, 'HUB_ACTION_REQUIRED', '缺少 Hub 操作名称。');
    if (worker) {
      must(['list-agent-tasks', 'get-agent-task-status', 'submit-agent-output', 'submit-deliverable'].includes(action),
        'AI_TASK_ROUTE_FORBIDDEN', '此操作不接受 Agent 任务令牌。', 403);
      return this.workerTaskAction(worker, action, args);
    }

    // 1. Permission status & policy management
    if (action === 'permission-status') {
      const status = this.permissionCenter.getStatus(actor, {
        agentId: args.targetAgentId || agentId,
        projectId: args.projectId || null,
      });
      if (agentId !== 'owner') {
        status.canModifyPolicy = false;
        delete status.inheritanceRevision;
      }
      return status;
    }
    if (action === 'permission-policy-update') {
      // Strictly forbid non-owner agents from escalating permissions!
      must(actor?.role === 'owner' && args.ownerConfirmed === true && agentId === 'owner', 'AI_POLICY_OWNER_ONLY',
        '修改 AI 授权策略必须由所有者在受信任会话中显式确认，禁止外部 Agent 通过 MCP 自行提升权限。', 403);
      if (args.operation === 'emergency_pause') {
        return this.permissionCenter.setEmergencyPause(actor, args.paused === true, args.reason || '');
      }
      if (args.operation === 'update_defaults') {
        return this.permissionCenter.updateWorkspaceDefaults(actor, args.patch || {});
      }
      if (args.operation === 'update_agent') {
        return this.permissionCenter.updateAgentPolicy(actor, args.targetAgentId, args.patch || {});
      }
      if (args.operation === 'pause_agent') {
        return this.permissionCenter.pauseAgent(actor, args.targetAgentId, args.reason || '');
      }
      if (args.operation === 'resume_agent') {
        return this.permissionCenter.resumeAgent(actor, args.targetAgentId);
      }
      if (args.operation === 'revoke_agent') {
        return this.permissionCenter.revokeAgent(actor, args.targetAgentId, args.reason || '');
      }
      if (args.operation === 'project_override') {
        return this.permissionCenter.setProjectOverride(actor, args.projectId, args.override || {});
      }
      throw new Fault('HUB_POLICY_OP_INVALID', '不支持的权限策略更新操作。');
    }

    // 2. Full-project Workspace Command Center
    if (action === 'workspace-overview') {
      this.permissionCenter.assertAllowed({ agentId, action: 'read' });
      return getWorkspaceOverview(this.lib, actor, {
        agentHub: this.agentHub,
        permissionCenter: this.permissionCenter,
        vault: this.vault,
        deliverableHub: this.deliverableHub,
        eventBus: this.eventBus,
        includeArchived: args.includeArchived === true,
      });
    }

    // 3. Agent Registry & Task Scheduler
    if (action === 'list-agents') {
      this.permissionCenter.assertAllowed({ agentId, action: 'read' });
      return this.agentHub.listAgents();
    }
    if (action === 'get-agent-status') {
      this.permissionCenter.assertAllowed({ agentId, action: 'read' });
      return this.agentHub.getAgentStatus(args.targetAgentId || args.agentId);
    }
    if (action === 'list-agent-tasks') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId || null, action: 'read' });
      if (authorizeProject && args.projectId) authorizeProject(args.projectId);
      const readable = authorizeProject ? this.agentHub.listTasks({
        projectId: args.projectId || null, agentId: args.targetAgentId || null, status: args.status || null, limit: args.limit,
      }) : null;
      if (readable) return { tasks: readable.tasks.filter(task => {
        try {
          authorizeProject(task.projectId);
          return this.permissionCenter.resolve({agentId,projectId:task.projectId,action:'read',audit:false}).allowed;
        } catch (error) {
          if (error instanceof Fault && [403,404].includes(error.status)) return false;
          throw error;
        }
      }) };
      return this.agentHub.listTasks({
        projectId: args.projectId || null,
        agentId: args.targetAgentId || null,
        status: args.status || null,
        limit: args.limit,
      });
    }
    if (action === 'dispatch-agent-task') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId, action: 'dispatch' });
      if (authorizeProject) authorizeProject(args.projectId);
      return await this.agentHub.dispatchTask(actor, { ...args, agentId: args.targetAgentId }, {
        dispatchSource: fromChatWindowsBridge && agentId === 'chatgpt' ? 'chatgpt-windows-bridge' : null,
      });
    }
    if (action === 'get-agent-task-status') {
      const task = this.agentHub.getTaskStatus(args.taskId);
      this.permissionCenter.assertAllowed({ agentId, projectId: task.projectId, action: 'read' });
      if (authorizeProject) authorizeProject(task.projectId);
      return task;
    }
    if (action === 'cancel-agent-task') {
      const task = this.agentHub.getTaskStatus(args.taskId);
      this.permissionCenter.assertAllowed({ agentId, projectId: task.projectId, action: 'dispatch' });
      if (authorizeProject) authorizeProject(task.projectId);
      return this.agentHub.cancelTask(actor, args.taskId, args.reason || '');
    }
    if (action === 'submit-agent-output') {
      throw new Fault('AI_TASK_TOKEN_REQUIRED', '任务提交需要绑定 Agent 和项目的令牌。', 403);
    }
    if (action === 'review-agent-output') {
      const task = this.agentHub.getTaskStatus(args.taskId);
      this.permissionCenter.assertAllowed({ agentId, projectId: task.projectId, action: 'deliverables' });
      if (authorizeProject) authorizeProject(task.projectId);
      return this.agentHub.reviewOutput(actor, args.taskId, {
        decision: args.decision,
        notes: args.notes,
        verifiedEvidence: args.verifiedEvidence,
      });
    }

    // 4. Unified Model Gateway
    if (action === 'list-models') {
      return this.modelGateway.listModels(actor, {
        scope: args.scope || 'all',
        projectId: args.projectId || null,
        agentId,
      });
    }
    if (action === 'call-model') {
      const scope = args.scope || (args.projectId ? 'project' : 'general');
      let projectGrantContext;
      if (scope === 'project' && authorizeProject) {
        const guard = () => authorizeProject(args.projectId);
        projectGrantContext = { ...guard(), guard };
      }
      return await this.modelGateway.callModel(actor, {
        projectGrantContext,
        agentId,
        scope,
        projectId: args.projectId || null,
        keyId: args.keyId || null,
        alias: args.alias || null,
        requestId: args.requestId,
        prompt: args.prompt,
        messages: args.messages,
        seed: args.seed,
        responseFormat: args.responseFormat || 'text',
        maxRetries: args.maxRetries ?? 1,
      });
    }

    const originalReaders = {
      'inspect-original': inspectOriginal, 'read-original': readOriginalChunk,
      'search-original': searchOriginalContent, 'cite-original': citeOriginal,
    };
    if (Object.hasOwn(originalReaders, action)) {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId, action: 'originals' });
      const scope = authorizeProject?.(args.projectId);
      if (scope) must(scope.grant.permissions.read, 'MCP_PROJECT_PERMISSION', '项目未授权读取资料。', 403);
      const operations = mcpImport?.locations?.operations;
      const locateFolder = mcpImport?.locations?.folder;
      const readReference = scope && (operations || locateFolder)
        ? record => {
          if (record.provenance?.localOriginal && operations) {
            return operations.readRegisteredOriginal(scope, record);
          }
          if (record.provenance?.folderArchive && locateFolder) {
            const loc = locateFolder(record.id, record.revision);
            must(loc?.kind === 'file' && typeof loc.path === 'string',
              'ORIGINAL_NO_ASSET', '该目录归档不是单文件原件，无法按单文件读取。', 404);
            const bytes = readConfinedFile(dirname(loc.path), basename(loc.path), { maxBytes: 64 * 1024 * 1024 });
            return {
              hash: sha(bytes),
              size: bytes.length,
              name: basename(loc.path),
              mime: 'application/octet-stream',
              bytes,
            };
          }
          throw new Fault('ORIGINAL_NO_ASSET', '该资料条目没有关联的受管理原件文件。', 404);
        }
        : null;
      return originalReaders[action](this.lib, actor, args.projectId,
        { ...args, recordId: args.id }, readReference);
    }

    // 6. Research Deliverable Pipeline & Acceptance
    if (action === 'submit-deliverable') {
      must(args.taskId == null, 'AI_TASK_TOKEN_REQUIRED', '任务成果包需要绑定 Agent 和项目的令牌。', 403);
      must(args.targetAgentId == null || args.targetAgentId === agentId,
        'AI_IDENTITY_SPOOF_REJECTED', '提交者必须与认证的 Agent 身份一致。', 403);
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId, action: 'deliverables' });
      if (authorizeProject) authorizeProject(args.projectId);
      return this.deliverableHub.submitDeliverable(actor, { ...args, agentId });
    }
    if (action === 'register-evidence') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId, action: 'deliverables' });
      if (authorizeProject) authorizeProject(args.projectId);
      return this.deliverableHub.registerEvidence(actor, args);
    }
    if (action === 'review-deliverable') {
      this.permissionCenter.assertAllowed({ agentId, action: 'deliverables' });
      return this.deliverableHub.reviewDeliverable(actor, args.deliverableId, {
        decision: args.decision,
        notes: args.notes,
        promoteRecord: args.promoteRecord === true,
      });
    }
    if (action === 'list-research-versions') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId, action: 'read' });
      if (authorizeProject) authorizeProject(args.projectId);
      return this.deliverableHub.listResearchVersions(actor, args.projectId);
    }

    // 7. Project Event System
    if (action === 'list-hub-events') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId || null, action: 'read' });
      return this.eventBus.listEvents({
        projectId: args.projectId || null,
        type: args.type || null,
        unacknowledgedOnly: args.unacknowledgedOnly === true,
        limit: args.limit,
      });
    }
    if (action === 'acknowledge-hub-event') {
      this.permissionCenter.assertAllowed({ agentId, action: 'write' });
      return this.eventBus.acknowledgeEvent(actor, args.eventId);
    }

    // 8. Unified Secure Storage (10 MCP tools)
    if (action === 'secure-policy') {
      this.permissionCenter.assertAllowed({ agentId, action: 'read' });
      return this.secureStorage.getPolicy();
    }
    if (action === 'secure-list') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId || null, action: 'read' });
      return this.secureStorage.listProtectedFiles({
        projectId: args.projectId || null,
        securityLevel: args.securityLevel || null,
        quarantinedOnly: args.quarantinedOnly === true,
        limit: args.limit,
      });
    }
    if (action === 'secure-metadata') {
      this.permissionCenter.assertAllowed({ agentId, action: 'read' });
      return this.secureStorage.getMetadata(args.fileId);
    }
    if (action === 'secure-import') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId || null, action: 'write' });
      if (args.projectId && authorizeProject) authorizeProject(args.projectId);
      return this.secureStorage.importProtectedFile(actor, { ...args, agentId });
    }
    if (action === 'secure-request-access') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId || null, action: 'read' });
      // External agents cannot self-approve decryption; record request in audit and require owner grant
      const file = this.secureStorage.getMetadata(args.fileId);
      this.secureStorage.audit({
        actor: `agent:${agentId}`,
        agentId,
        projectId: file.projectId,
        fileId: file.id,
        action: 'request_protected_file_access',
        decision: 'pending_owner_approval',
        reason: args.reason || `Agent「${agentId}」申请访问受保护文件「${file.displayName}」。`,
        details: { taskId: args.taskId || null, capabilities: args.capabilities || ['decrypt_content'] },
      });
      return {
        status: 'pending_owner_approval',
        fileId: file.id,
        agentId,
        message: '已记录受保护文件访问申请，请由所有者在「统一安全存储」面板中审核授权。',
      };
    }
    if (action === 'secure-read') {
      const {projectId} = this.secureStorage.getMetadata(args.fileId);
      this.permissionCenter.assertAllowed({ agentId, projectId, action: 'originals' });
      if (projectId && authorizeProject) authorizeProject(projectId);
      return this.secureStorage.readProtectedFile(actor, {
        fileId: args.fileId,
        agentId,
        mode: args.mode || 'decrypt',
        taskId: args.taskId || null,
      });
    }
    if (action === 'secure-revoke-access') {
      must(actor?.role === 'owner' && agentId === 'owner', 'AI_POLICY_OWNER_ONLY',
        '撤销受保护文件授权需要所有者会话确认。', 403);
      return this.secureStorage.revokeFileAccess(actor, args);
    }
    if (action === 'secure-export-preview') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId, action: 'package' });
      return this.secureStorage.previewSecureExport(actor, {
        projectId: args.projectId,
        includeProtectedCiphertext: args.includeProtectedCiphertext === true,
      });
    }
    if (action === 'secure-audit') {
      this.permissionCenter.assertAllowed({ agentId, projectId: args.projectId || null, action: 'read' });
      return this.secureStorage.listAuditLogs({
        limit: args.limit,
        projectId: args.projectId || null,
        agentId: args.targetAgentId || null,
      });
    }
    if (action === 'secure-health') {
      this.permissionCenter.assertAllowed({ agentId, action: 'read' });
      return this.secureStorage.getHealth();
    }

    throw new Fault('HUB_ACTION_UNKNOWN', `不支持的 AI Collaboration Hub 操作：${action}`, 404);
  }

  /**
   * Reject any secret/credential fields placed inside JSON request bodies (headers ONLY!).
   */
  _assertNoBodyCredential(body, agentId = 'unknown') {
    if (!body || typeof body !== 'object') return;
    const forbiddenKeys = ['agent_credential', 'agentCredential', 'credential', 'owner_token', 'ownerToken', 'authorization'];
    for (const k of forbiddenKeys) {
      if (Object.hasOwn(body, k) && body[k] !== undefined && body[k] !== null && body[k] !== '') {
        this.agentRegistry.audit(agentId, 'body_credential_rejected', `agent:${agentId}`, 'blocked', {
          rejected_field: k,
        });
        throw new Fault(
          'AGENT_CREDENTIAL_IN_BODY_FORBIDDEN',
          `安全拦截：禁止在 JSON 请求体中传输凭证字段（${k}），必须通过 Authorization: Bearer wbag_... 或 X-Agent-Credential 请求头传输。`,
          400,
        );
      }
    }
  }

  /**
   * Dedicated HTTP router for external agents authenticating strictly with their own
   * `wbag_<agent_id>_<hex48>` credential header (NEVER requires or exposes an owner token).
   */
  async handleExternalAgentHttp({ rawCredential, method, path, body, query, send }) {
    if (method === 'POST' && ['/api/v1/hub/paired-companion/tools','/api/v1/hub/paired-companion/call'].includes(path)) {
      must(this.mcpImport, 'GATEWAY_UNAVAILABLE', '此连接需要 Windows 本机项目服务。', 503);
      this.companionTools ??= createCompanionTools(this.lib,this,{mcp:this.mcpImport});
      return send(200,await this.companionTools(path,rawCredential,body));
    }
    if ((path === '/api/v1/hub/paired-mcp/tools' && ['GET', 'POST'].includes(method)) ||
        (path === '/api/v1/hub/paired-mcp/call' && method === 'POST')) {
      must(this.geminiGateway,'GATEWAY_UNAVAILABLE','本资料库未启用 Gemini 网关。',503);
      return send(200,await this.geminiGateway(path,rawCredential,body));
    }
    const hbMatch = path.match(/^\/api\/v1\/hub\/registry\/agents\/([^/]+)\/heartbeat$/);
    if (hbMatch && method === 'POST') {
      const aid = decodeURIComponent(hbMatch[1]);
      this._assertNoBodyCredential(body, aid);
      return send(200, this.agentRegistry.heartbeat(aid, rawCredential, { metadata: body?.metadata || {} }));
    }
    if (path === '/api/v1/hub/models/call' && method === 'POST') {
      const claimed = String(body?.agentId || '').trim().toLowerCase();
      const scope = body?.scope ?? 'project';
      this._assertNoBodyCredential(body, claimed || 'unknown');
      const authorize = () => {
        const agent = this.agentRegistry.authenticateAgent(claimed, rawCredential);
        this.agentRegistry.assertAuthorizedCall(agent, {
          scope, projectId: body?.projectId || null, taskType: body?.taskType || null,
        });
        return agent;
      };
      const agent = authorize();
      // Internal scoped execution context after strict agent credential + scope + project verification
      const scopedActor = { role: 'owner', name: `agent:${agent.agent_id}` };
      const { externalAgentVerified: _ignored, ...safeBody } = body || {};
      return send(200, await this.modelGateway.callModel(scopedActor, {
        ...safeBody,
        scope,
        agentId: agent.agent_id,
        externalAgentVerified: true,
      }, { authorizationGuard: authorize }));
    }
    throw new Fault('AGENT_ROUTE_FORBIDDEN', `外部 Agent 凭证无权访问管理路由 ${method} ${path}。`, 403);
  }

  /**
   * Owner-authenticated HTTP API router under /api/v1/hub/*
   */
  async handleHttp({ actor, method, path, body, query, send }) {
    owner(actor);
    if(path==='/api/v1/hub/permissions/storage-owner-report') {
      const report=this.hostAccess?.ownerReport;
      if(method==='GET')return send(200,report?report.status(actor):{available:false});
      must(method==='POST'&&report,'OWNER_REPORT_DISABLED','Windows 设备所有者报表尚未启用。',403);
      return send(200,await report.run(actor,body));
    }
    if (method === 'POST' && path === '/api/v1/hub/permissions/paired-companion') {
      throw new Fault('PAIRING_DISABLED', 'This review has no paired devices.', 403);

    }
    // Overview
    if (path === '/api/v1/hub/overview' && method === 'GET') {
      return send(200, getWorkspaceOverview(this.lib, actor, {
        agentHub: this.agentHub,
        permissionCenter: this.permissionCenter,
        vault: this.vault,
        deliverableHub: this.deliverableHub,
        eventBus: this.eventBus,
        includeArchived: query.get('includeArchived') === 'true',
      }));
    }

    // Permissions Center (owner-only mutations)
    const hostAuthPath='/api/v1/hub/permissions/host-authorizations';
    if(path===hostAuthPath||path.startsWith(hostAuthPath+'/')){
      const runtime=this.hostAccess;
      must(runtime?.authorization,'HOST_NOT_DEPLOYED','此设备还未启用独立主机授权。',404);
      const authority=runtime.authorization;
      if(method==='GET'&&path===hostAuthPath)return send(200,authority.list(actor));
      if(method==='GET'&&path===hostAuthPath+'/audit')return send(200,authority.history(actor,Number(query.get('limit')||100)));
      if(method==='POST'&&path===hostAuthPath+'/issue')return send(201,runtime.issue(actor,body??{}));
      if(method==='POST'&&path===hostAuthPath+'/transition')return send(200,authority.change(actor,body??{}));
      if(method==='POST'&&path===hostAuthPath+'/device')return send(200,authority.setDevice(actor,body??{}));
      throw new Fault('NOT_FOUND','未知主机授权操作。',404);
    }
    if (path === '/api/v1/hub/permissions/host-access' && method === 'GET') {
      return send(200, { policy: readHostPolicy(this.lib), device: this.hostAccess?.presence() ?? null });
    }
    if (path === '/api/v1/hub/permissions/host-access' && method === 'POST') {
      return send(200, { policy: updateHostPolicy(this.permissionCenter, actor, this.hostAccess, body ?? {}) });
    }
    if (path === '/api/v1/hub/permissions' && method === 'GET') {
      const status = this.permissionCenter.getStatus(actor, {
        agentId: query.get('agentId') || null,
        projectId: query.get('projectId') || null,
      });
      return send(200, { ...status, companionPairingAvailable: false });
    }
    if (path === '/api/v1/hub/permissions/defaults' && method === 'POST') {
      return send(200, this.permissionCenter.updateWorkspaceDefaults(actor, body || {}));
    }
    if (path === '/api/v1/hub/permissions/emergency-pause' && method === 'POST') {
      return send(200, this.permissionCenter.setEmergencyPause(actor, body?.paused === true, body?.reason || ''));
    }
    if (path === '/api/v1/hub/permissions/workspace-access' && method === 'POST') {
      return send(200, this.applyWorkspaceAccess(actor, body || {}));
    }
    if (path === '/api/v1/hub/permissions/inherit-grants' && method === 'POST') {
      return send(200, this.permissionCenter.inheritGrantedBusinessPermissions(actor, body || {}));
    }
    if (path === '/api/v1/hub/permissions/agents/codex/project-defaults' && method === 'POST') {
      return send(200, this.permissionCenter.enableCodexProjectDefaults(actor, body?.confirmed));
    }
    const agentPerm = path.match(/^\/api\/v1\/hub\/permissions\/agents\/([^/]+)(?:\/(pause|resume|revoke))?$/);
    if (agentPerm && method === 'POST') {
      const [, targetId, sub] = agentPerm;
      if (sub === 'pause') return send(200, this.permissionCenter.pauseAgent(actor, targetId, body?.reason || ''));
      if (sub === 'resume') return send(200, this.permissionCenter.resumeAgent(actor, targetId));
      if (sub === 'revoke') return send(200, this.permissionCenter.revokeAgent(actor, targetId, body?.reason || ''));
      return send(200, this.permissionCenter.updateAgentPolicy(actor, targetId, body || {}));
    }
    const projectAgentPerm = path.match(/^\/api\/v1\/hub\/permissions\/projects\/([^/]+)\/agents\/([a-z0-9][a-z0-9_-]{0,63})$/);
    if (projectAgentPerm && method === 'GET') {
      return send(200, this.permissionCenter.getProjectAgentPolicy(actor, projectAgentPerm[1], projectAgentPerm[2]));
    }
    if (projectAgentPerm && method === 'POST') {
      return send(200, this.permissionCenter.setProjectAgentPolicy(actor, projectAgentPerm[1], projectAgentPerm[2], body || {}));
    }
    const projPerm = path.match(/^\/api\/v1\/hub\/permissions\/projects\/([^/]+)$/);
    if (projPerm && method === 'POST') {
      return send(200, this.permissionCenter.setProjectOverride(actor, projPerm[1], body || {}));
    }
    if (path === '/api/v1/hub/permissions/audit' && method === 'GET') {
      return send(200, {
        logs: this.permissionCenter.listAuditLogs(actor, {
          limit: Number(query.get('limit')) || 50,
          agentId: query.get('agentId') || null,
          projectId: query.get('projectId') || null,
          decision: query.get('decision') || null,
        }),
      });
    }
    if (path === '/api/v1/hub/permissions/tokens' && method === 'GET') {
      must(this.mcpImport, 'AI_TOKEN_ISSUER_UNAVAILABLE', '当前资料库未启用本机 Agent 令牌签发服务。', 404);
      return send(200, this.mcpImport.listAgentTokens(actor, {
        agentId: query.get('agentId') || null,
        projectId: query.get('projectId') || null,
        limit: Number(query.get('limit')) || 50,
      }));
    }
    if (path === '/api/v1/hub/permissions/tokens' && method === 'POST') {
      must(this.mcpImport, 'AI_TOKEN_ISSUER_UNAVAILABLE', '当前资料库未启用本机 Agent 令牌签发服务。', 404);
      return send(201, this.mcpImport.issueScopedAgentToken(actor, body || {}));
    }
    const revokeTokenById = path.match(/^\/api\/v1\/hub\/permissions\/tokens\/([a-f0-9]{12,64})\/revoke$/i);
    if (revokeTokenById && method === 'POST') {
      must(this.mcpImport, 'AI_TOKEN_ISSUER_UNAVAILABLE', '当前资料库未启用本机 Agent 令牌签发服务。', 404);
      return send(200, this.mcpImport.revokeAgentTokenById(actor, revokeTokenById[1]));
    }
    const revokeAgentTokens = path.match(/^\/api\/v1\/hub\/permissions\/agents\/([a-z0-9][a-z0-9_-]{0,63})\/tokens\/revoke$/i);
    if (revokeAgentTokens && method === 'POST') {
      must(this.mcpImport, 'AI_TOKEN_ISSUER_UNAVAILABLE', '当前资料库未启用本机 Agent 令牌签发服务。', 404);
      return send(200, this.mcpImport.revokeAgentTokens(actor, revokeAgentTokens[1], { projectId: body?.projectId || null }));
    }

    // Agents & Tasks
    if (path === '/api/v1/hub/external-codex-subscriptions') {
      if (method === 'GET') return send(200, this.externalCodexSubscriptions?.snapshot(actor) || { available: false });
      if (method === 'POST') {
        must(this.externalCodexSubscriptions, 'EXTERNAL_SUBSCRIPTION_UNAVAILABLE', '请在 Windows 本地库中设置自动领取。', 404);
        return send(200, await this.externalCodexSubscriptions.update(actor, body || {}));
      }
    }
    if (path === '/api/v1/hub/agents' && method === 'GET') {
      return send(200, this.agentHub.listAgents());
    }
    if (path === '/api/v1/hub/agents' && method === 'POST') {
      return send(201, this.agentHub.registerAgent(actor, body || {}));
    }
    const agentHeartbeat = path.match(/^\/api\/v1\/hub\/agents\/([^/]+)\/heartbeat$/);
    if (agentHeartbeat && method === 'POST') {
      throw new Fault('AI_TASK_TOKEN_REQUIRED', '心跳需要绑定 Agent 和项目的令牌。', 403);
    }
    if (path === '/api/v1/hub/tasks' && method === 'GET') {
      const result = this.agentHub.listTasks({
        projectId: query.get('projectId') || null,
        agentId: query.get('agentId') || null,
        status: query.get('status') || null,
        limit: Number(query.get('limit')) || 50,
      });
      if (this.localTaskWorker) for (const task of result.tasks) {
        task.localReadonlySupported = this.localTaskWorker.supports(task);
      }
      if (this.externalCodexTickets) for (const task of result.tasks) {
        task.externalCodexTicketSupported = this.externalCodexTickets.supports(task);
      }
      return send(200, result);
    }
    if (path === '/api/v1/hub/tasks' && method === 'POST') {
      return send(201, await this.agentHub.dispatchTask(actor, body || {}));
    }
    const taskAction = path.match(/^\/api\/v1\/hub\/tasks\/([^/]+)(?:\/(claim|pause|resume|cancel|submit|review|run-local-readonly|prepare-external-codex))?$/);
    if (taskAction) {
      const [, taskId, sub] = taskAction;
      if (method === 'GET' && !sub) return send(200, this.agentHub.getTaskStatus(taskId));
      if (method === 'POST' && sub === 'run-local-readonly') {
        must(this.localTaskWorker, 'LOCAL_TASK_UNAVAILABLE', '本机只读 Worker 仅在 Windows 本地库可用。', 404);
        return send(202, this.localTaskWorker.start(actor, taskId, body || {}));
      }
      if (method === 'POST' && sub === 'prepare-external-codex') {
        must(this.externalCodexTickets, 'EXTERNAL_CODEX_UNAVAILABLE', '本机外部 Codex 接入仅在 Windows 本地库可用。', 404);
        return send(201, await this.externalCodexTickets.prepare(actor, taskId, body || {}));
      }
      if (method === 'POST' && (sub === 'claim' || sub === 'submit')) {
        throw new Fault('AI_TASK_TOKEN_REQUIRED', '任务领取和提交需要绑定 Agent 和项目的令牌。', 403);
      }
      if (method === 'POST' && sub === 'pause') return send(200, this.agentHub.pauseTask(actor, taskId, body?.reason || ''));
      if (method === 'POST' && sub === 'resume') return send(200, this.agentHub.resumeTask(actor, taskId));
      if (method === 'POST' && sub === 'cancel') return send(200, this.agentHub.cancelTask(actor, taskId, body?.reason || ''));
      if (method === 'POST' && sub === 'review') return send(200, this.agentHub.reviewOutput(actor, taskId, body || {}));
    }

    // Model Gateway
    if (path === '/api/v1/hub/models' && method === 'GET') {
      if (!this.vault) return send(200, { models: [], adapters: this.modelGateway.listAdapters(), vaultAvailable: false });
      return send(200, { ...this.modelGateway.listModels(actor, { scope: query.get('scope') || 'all', projectId: query.get('projectId') || null, agentId: null }), vaultAvailable: true });
    }
    if (path === '/api/v1/hub/models/logs' && method === 'GET') {
      return send(200, this.modelGateway.listLogs({ limit: Number(query.get('limit')) || 50 }));
    }
    if (path === '/api/v1/hub/models/local' && method === 'POST') {
      must(this.vault?.localModels, 'LOCAL_MODEL_NOT_CONFIGURED', '此资料库没有本机推理配置。', 404);
      return send(201, this.vault.localModels.enroll(actor,this.modelGateway,body?.alias));
    }
    if (path === '/api/v1/hub/models/call' && method === 'POST') {
      return send(200, await this.modelGateway.callModel(actor, body || {}));
    }

    // v0.2.8 External Agent Registration Center
    if (path === '/api/v1/hub/registry/agents' && method === 'GET') {
      return send(200, this.agentRegistry.listRegistrations());
    }
    if (path === '/api/v1/hub/registry/agents' && method === 'POST') {
      return send(201, this.agentRegistry.registerExternalAgent(actor, body || {}));
    }
    if (path === '/api/v1/hub/registry/audit' && method === 'GET') {
      return send(200, this.agentRegistry.listAudit({ limit: Number(query.get('limit')) || 50, agentId: query.get('agentId') || null }));
    }
    const regAction = path.match(/^\/api\/v1\/hub\/registry\/agents\/([^/]+)\/(approve|heartbeat|permissions|rotate|revoke)$/);
    if (regAction && method === 'POST') {
      const [, aid, act] = regAction;
      if (act === 'approve') return send(200, this.agentRegistry.approveAgent(actor, aid, body || {}));
      if (act === 'permissions') return send(200, this.agentRegistry.updatePermissions(actor, aid, body || {}));
      if (act === 'rotate') return send(200, this.agentRegistry.rotateCredential(actor, aid));
      if (act === 'revoke') return send(200, this.agentRegistry.revokeAgent(actor, aid, body?.reason || ''));
      if (act === 'heartbeat') {
        this._assertNoBodyCredential(body, aid);
        throw new Fault('AGENT_CREDENTIAL_HEADER_REQUIRED', '外部 Agent 心跳必须通过 Authorization: Bearer wbag_... 或 X-Agent-Credential 请求头认证（禁止在 JSON Body 传输凭证）。', 403);
      }
    }

    // v0.2.8 Model Pricing Registry & Unified Cost Statistics Center
    if (path === '/api/v1/hub/pricing' && method === 'GET') {
      return send(200, this.pricingCenter.listPricing());
    }
    if (path === '/api/v1/hub/pricing' && method === 'POST') {
      return send(201, this.pricingCenter.upsertPricing(actor, body || {}));
    }
    if (path === '/api/v1/hub/costs/summary' && method === 'GET') {
      return send(200, this.pricingCenter.getCostStatistics({ limitRecent: Number(query.get('limit')) || 50 }));
    }
    if (path === '/api/v1/hub/costs/budgets' && method === 'POST') {
      return send(200, this.pricingCenter.setBudgetAlert(actor, body || {}));
    }
    const modelMeta = path.match(/^\/api\/v1\/hub\/models\/([^/]+)\/metadata$/);
    if (modelMeta && method === 'POST') {
      return send(200, this.modelGateway.setModelMetadata(actor, modelMeta[1], body || {}));
    }

    // Deliverables & Acceptance
    if (path === '/api/v1/hub/deliverables' && method === 'GET') {
      return send(200, this.deliverableHub.listDeliverables({
        projectId: query.get('projectId') || null,
        status: query.get('status') || null,
        limit: Number(query.get('limit')) || 50,
      }));
    }
    if (path === '/api/v1/hub/deliverables' && method === 'POST') {
      must(body?.taskId == null, 'AI_TASK_TOKEN_REQUIRED', '任务成果包需要绑定 Agent 和项目的令牌。', 403);
      return send(201, this.deliverableHub.submitDeliverable(actor, body || {}));
    }
    const delivRoute = path.match(/^\/api\/v1\/hub\/deliverables\/([^/]+)(?:\/(review))?$/);
    if (delivRoute) {
      const [, delivId, sub] = delivRoute;
      if (method === 'GET' && !sub) return send(200, this.deliverableHub.getDeliverable(delivId));
      if (method === 'POST' && sub === 'review') return send(200, this.deliverableHub.reviewDeliverable(actor, delivId, body || {}));
    }
    if (path === '/api/v1/hub/evidence' && method === 'POST') {
      return send(201, this.deliverableHub.registerEvidence(actor, body || {}));
    }

    // Events & Subscriptions
    if (path === '/api/v1/hub/events' && method === 'GET') {
      return send(200, this.eventBus.listEvents({
        projectId: query.get('projectId') || null,
        type: query.get('type') || null,
        unacknowledgedOnly: query.get('unacknowledgedOnly') === 'true',
        limit: Number(query.get('limit')) || 50,
      }));
    }
    const ackRoute = path.match(/^\/api\/v1\/hub\/events\/([^/]+)\/ack$/);
    if (ackRoute && method === 'POST') {
      return send(200, this.eventBus.acknowledgeEvent(actor, ackRoute[1]));
    }
    if (path === '/api/v1/hub/events/subscriptions' && method === 'GET') {
      if (this.windowsMcpEvents) {
        const base = this.eventBus.listSubscriptions();
        return send(200, { ...base, mcpFeedback: this.windowsMcpEvents.snapshot() });
      }
      return send(200, this.eventBus.listSubscriptions());
    }
    if (path === '/api/v1/hub/events/subscriptions' && method === 'POST') {
      return send(201, this.eventBus.upsertSubscription(actor, body || {}));
    }

    // Secure Storage HTTP API (owner-authenticated)
    if (path === '/api/v1/hub/secure/policy' && method === 'GET') {
      return send(200, this.secureStorage.getPolicy());
    }
    if (path === '/api/v1/hub/secure/health' && method === 'GET') {
      return send(200, this.secureStorage.getHealth());
    }
    if (path === '/api/v1/hub/secure/files' && method === 'GET') {
      return send(200, this.secureStorage.listProtectedFiles({
        projectId: query.get('projectId') || null,
        securityLevel: query.get('securityLevel') || null,
        quarantinedOnly: query.get('quarantinedOnly') === 'true',
        limit: Number(query.get('limit')) || 50,
      }));
    }
    if (path === '/api/v1/hub/secure/files' && method === 'POST') {
      return send(201, this.secureStorage.importProtectedFile(actor, body || {}));
    }
    const shareFile = path.match(/^\/api\/v1\/hub\/secure\/files\/([^/]+)\/share$/);
    if (shareFile && method === 'POST') {
      this.permissionCenter.reloadIfContextChanged();
      must(Object.hasOwn(this.permissionCenter.policy.agents, body?.agentId), 'AI_AGENT_UNKNOWN', '请选择已登记的身份。');
      const file = this.secureStorage.getMetadata(shareFile[1]);
      must(!file.quarantined, 'SECURE_QUARANTINED', '请先核对隔离文件。');
      return send(200, {added:this.secureStorage.grantWorkspaceFile(file,[body.agentId],actor.id)});
    }
    if (path === '/api/v1/hub/secure/grants' && method === 'POST') {
      return send(201, this.secureStorage.grantFileAccess(actor, body || {}));
    }
    if (path === '/api/v1/hub/secure/grants/revoke' && method === 'POST') {
      return send(200, this.secureStorage.revokeFileAccess(actor, body || {}));
    }
    if (path === '/api/v1/hub/secure/temp/cleanup' && method === 'POST') {
      return send(200, this.secureStorage.cleanupSecureTemp(body || {}));
    }
    if (path === '/api/v1/hub/secure/audit' && method === 'GET') {
      return send(200, this.secureStorage.listAuditLogs({
        limit: Number(query.get('limit')) || 50,
        projectId: query.get('projectId') || null,
        agentId: query.get('agentId') || null,
      }));
    }

    throw new Fault('NOT_FOUND', 'AI Collaboration Hub 接口不存在。', 404);
  }
}
