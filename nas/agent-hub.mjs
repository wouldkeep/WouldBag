import { Fault, must, now, owner, sha, uuid } from './core.mjs';
import { cliSmokeTaskType, cliTaskPayload, cliTypes } from './cli-task-policy.mjs';
import { scanForSecrets } from './secure-storage.mjs';

export const TASK_STATES = Object.freeze([
  'queued',
  'assigned',
  'running',
  'paused',
  'review',
  'completed',
  'blocked',
  'failed',
  'cancelled',
]);

const ACTIVE_TASK_STATES = new Set(['queued', 'assigned', 'running', 'paused', 'blocked', 'review']);
const TERMINAL_TASK_STATES = new Set(['completed', 'cancelled']);

export const BUILTIN_AGENTS = Object.freeze([
  {
    id: 'codex',
    name: 'Codex',
    adapterType: 'cli-mcp',
    connectionMode: 'mcp-or-cli',
    capabilities: ['code_edit', 'test_run', 'refactor', 'analysis', 'deliverable_build'],
    acceptedTaskTypes: ['coding', 'debugging', 'testing', 'simulation_script', 'analysis'],
    resourceLimits: { maxConcurrentTasks: 2, defaultLeaseSec: 600 },
    heartbeatTimeoutSec: 120,
  },
  {
    id: 'gemini-antigravity',
    name: 'Gemini / Antigravity',
    adapterType: 'antigravity-agent',
    connectionMode: 'mcp-stdio',
    capabilities: ['architecture', 'code_edit', 'research_synthesis', 'browser_automation', 'verification'],
    acceptedTaskTypes: ['architecture', 'coding', 'research', 'review', 'verification'],
    resourceLimits: { maxConcurrentTasks: 3, defaultLeaseSec: 900 },
    heartbeatTimeoutSec: 120,
  },
  {
    id: 'hermes',
    name: 'Hermes',
    adapterType: 'hermes-agent',
    connectionMode: 'local-http-or-mcp',
    capabilities: ['desktop_assistant', 'literature_triage', 'routine_automation', 'notification_relay'],
    acceptedTaskTypes: ['assistant', 'triage', 'summary', 'monitoring'],
    resourceLimits: { maxConcurrentTasks: 2, defaultLeaseSec: 600 },
    heartbeatTimeoutSec: 120,
  },
  {
    id: 'chatgpt-work',
    name: 'ChatGPT Work',
    adapterType: 'chatgpt-bridge',
    connectionMode: 'cloud-mcp-bridge',
    capabilities: ['planning', 'research_synthesis', 'review', 'task_orchestration'],
    acceptedTaskTypes: ['planning', 'research', 'writing', 'review'],
    resourceLimits: { maxConcurrentTasks: 4, defaultLeaseSec: 600 },
    heartbeatTimeoutSec: 180,
  },
  {
    id: 'local-model',
    name: 'Local Model Agent',
    adapterType: 'local-inference',
    connectionMode: 'local-http',
    capabilities: ['local_inference', 'extraction', 'classification', 'drafting'],
    acceptedTaskTypes: ['extraction', 'classification', 'summary', 'local_eval'],
    resourceLimits: { maxConcurrentTasks: 1, defaultLeaseSec: 300 },
    heartbeatTimeoutSec: 120,
  },
  {
    id: 'mcp-external',
    name: 'External API / MCP Agent',
    adapterType: 'generic-mcp',
    connectionMode: 'mcp-or-api',
    capabilities: ['custom_tool_execution'],
    acceptedTaskTypes: ['custom', 'analysis', 'research'],
    resourceLimits: { maxConcurrentTasks: 1, defaultLeaseSec: 300 },
    heartbeatTimeoutSec: 120,
  },
]);

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class AgentHub {
  constructor(lib, { permissionCenter = null, eventBus = null, clock = () => new Date() } = {}) {
    this.lib = lib;
    this.permissionCenter = permissionCenter;
    this.eventBus = eventBus;
    this.clock = clock;
    this.adapters = new Map();
    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_agents (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        name TEXT NOT NULL,
        adapter_type TEXT NOT NULL,
        connection_mode TEXT NOT NULL,
        endpoint TEXT,
        capabilities TEXT NOT NULL,
        accepted_task_types TEXT NOT NULL,
        resource_limits TEXT NOT NULL,
        status TEXT NOT NULL,
        last_heartbeat_at TEXT,
        heartbeat_timeout_sec INTEGER NOT NULL DEFAULT 120,
        active_task_id TEXT,
        metadata TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_agent_tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        project_id TEXT NOT NULL,
        stage_id TEXT,
        work_item_id TEXT,
        agent_id TEXT NOT NULL,
        task_type TEXT NOT NULL,
        title TEXT NOT NULL,
        instructions TEXT NOT NULL,
        inputs TEXT NOT NULL,
        expected_outputs TEXT NOT NULL,
        acceptance_criteria TEXT NOT NULL,
        budget TEXT NOT NULL,
        dependencies TEXT NOT NULL,
        status TEXT NOT NULL,
        blocked_reason TEXT,
        lease_id TEXT,
        lease_expires_at TEXT,
        last_heartbeat_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 2,
        output TEXT,
        review TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ai_agent_tasks_ws_req
        ON ai_agent_tasks(workspace_id, request_id);
      CREATE INDEX IF NOT EXISTS ai_agent_tasks_ws_proj_status
        ON ai_agent_tasks(workspace_id, project_id, status);
      CREATE INDEX IF NOT EXISTS ai_agent_tasks_ws_agent_status
        ON ai_agent_tasks(workspace_id, agent_id, status);
      CREATE TABLE IF NOT EXISTS ai_agent_worker_heartbeats (
        workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, agent_id TEXT NOT NULL,
        last_heartbeat_at TEXT NOT NULL, runtime TEXT,
        PRIMARY KEY(workspace_id,project_id,agent_id)
      );
    `);
    const taskColumns = new Set(this.lib.db.prepare('PRAGMA table_info(ai_agent_tasks)').all().map(column => column.name));
    if (!taskColumns.has('execution_mode')) {
      this.lib.db.exec('ALTER TABLE ai_agent_tasks ADD COLUMN execution_mode TEXT');
    }
    if (!taskColumns.has('dispatch_source')) {
      this.lib.db.exec('ALTER TABLE ai_agent_tasks ADD COLUMN dispatch_source TEXT');
    }
    if (!taskColumns.has('lease_owner')) {
      this.lib.db.exec('ALTER TABLE ai_agent_tasks ADD COLUMN lease_owner TEXT');
    }
    this.lib.db.exec(`CREATE INDEX IF NOT EXISTS ai_agent_tasks_dispatch_source
      ON ai_agent_tasks(workspace_id, dispatch_source, agent_id, status, created_at)`);
    this.ensureBuiltinAgents();
  }

  wsId() {
    return this.lib.setting('workspaceId') || 'uninitialized';
  }

  nowIso() {
    return this.clock().toISOString();
  }

  emit(type, payload) {
    try {
      this.eventBus?.emit({ type, ...payload });
    } catch { /* Event emission must never corrupt task state. */ }
  }

  ensureBuiltinAgents() {
    const ws = this.wsId();
    const ts = this.nowIso();
    const stmt = this.lib.db.prepare(`
      INSERT OR IGNORE INTO ai_agents(
        id, workspace_id, name, adapter_type, connection_mode, endpoint,
        capabilities, accepted_task_types, resource_limits, status,
        last_heartbeat_at, heartbeat_timeout_sec, active_task_id, metadata, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 'not_connected', NULL, ?, NULL, '{}', ?)
    `);
    for (const a of BUILTIN_AGENTS) {
      stmt.run(
        a.id, ws, a.name, a.adapterType, a.connectionMode,
        JSON.stringify(a.capabilities),
        JSON.stringify(a.acceptedTaskTypes),
        JSON.stringify(a.resourceLimits),
        a.heartbeatTimeoutSec,
        ts,
      );
    }
  }

  registerAdapter(agentId, adapter) {
    must(AGENT_ID_RE.test(agentId), 'AGENT_ID_INVALID', 'Agent 标识无效。');
    must(typeof adapter?.dispatch === 'function', 'AGENT_ADAPTER_INVALID', '适配器缺少派发入口。');
    this.adapters.set(agentId, adapter);
    return { agentId, adapterRegistered: true };
  }

  unregisterAdapter(agentId) {
    this.adapters.delete(agentId);
  }

  registerAgent(actor, config = {}) {
    owner(actor);
    return this.lib.transaction(() => this.saveAgentRegistration(actor, config));
  }

  saveAgentRegistration(actor, config) {
    this.ensureBuiltinAgents();
    const id = String(config.id || '').toLowerCase();
    must(AGENT_ID_RE.test(id), 'AGENT_ID_INVALID', 'Agent ID 仅允许小写字母、数字、短横线、下划线。');
    const name = String(config.name || id).trim().slice(0, 100);
    must(name.length > 0, 'AGENT_NAME_REQUIRED', '请提供 Agent 名称。');
    const adapterType = String(config.adapterType || 'generic-mcp').slice(0, 60);
    const connectionMode = String(config.connectionMode || 'mcp-or-api').slice(0, 60);
    const endpoint = typeof config.endpoint === 'string' && config.endpoint.trim() ? config.endpoint.trim() : null;
    if (endpoint) {
      let parsed;
      try { parsed = new URL(endpoint); } catch {}
      must(endpoint.length <= 500 && ['http:','https:'].includes(parsed?.protocol) &&
        !parsed.username && !parsed.password && !parsed.search && !parsed.hash && !scanForSecrets(endpoint).hasSecrets,
        'AGENT_ENDPOINT_INVALID', 'Agent 地址必须为无凭据的 HTTP 或 HTTPS 地址。');
    }
    const capabilities = Array.isArray(config.capabilities) ? config.capabilities.map(String).slice(0, 30) : [];
    const acceptedTaskTypes = id === 'dsh' ? cliTypes(id)
      : Array.isArray(config.acceptedTaskTypes) ? config.acceptedTaskTypes.map(String).slice(0, 30) : ['custom'];
    const resourceLimits = config.resourceLimits && typeof config.resourceLimits === 'object'
      ? config.resourceLimits : { maxConcurrentTasks: 1, defaultLeaseSec: 300 };
    const heartbeatTimeoutSec = Number.isInteger(config.heartbeatTimeoutSec) && config.heartbeatTimeoutSec >= 10
      ? Math.min(3600, config.heartbeatTimeoutSec) : 120;
    const ts = this.nowIso();
    const ws = this.wsId();
    // Never fake online status on registration: starts as 'not_connected' until real heartbeat/adapter proves liveness
    this.lib.db.prepare(`
      INSERT INTO ai_agents(
        id, workspace_id, name, adapter_type, connection_mode, endpoint,
        capabilities, accepted_task_types, resource_limits, status,
        last_heartbeat_at, heartbeat_timeout_sec, active_task_id, metadata, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_connected', NULL, ?, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, adapter_type=excluded.adapter_type, connection_mode=excluded.connection_mode,
        endpoint=excluded.endpoint, capabilities=excluded.capabilities,
        accepted_task_types=excluded.accepted_task_types, resource_limits=excluded.resource_limits,
        heartbeat_timeout_sec=excluded.heartbeat_timeout_sec, metadata=excluded.metadata, updated_at=excluded.updated_at
    `).run(
      id, ws, name, adapterType, connectionMode, endpoint,
      JSON.stringify(capabilities), JSON.stringify(acceptedTaskTypes),
      JSON.stringify(resourceLimits), heartbeatTimeoutSec,
      JSON.stringify(config.metadata || {}), ts,
    );
    this.onEnrolled?.(actor, id, name);
    return this.getAgentStatus(id);
  }

  assertLease(taskId, agentId, leaseId) {
    const lease = this.lib.db.prepare(`SELECT lease_expires_at FROM ai_agent_tasks
      WHERE id=? AND workspace_id=? AND agent_id=? AND status='running' AND lease_id=?`)
      .get(taskId, this.wsId(), agentId, leaseId ?? null);
    must(lease && Date.parse(lease.lease_expires_at) > this.clock().getTime(),
      'TASK_LEASE_INVALID', '任务租约已失效，请重新领取。', 409);
  }

  heartbeat(agentId, { metadata = null, taskId = null, leaseId = null, projectId = null } = {}) {
    this.ensureBuiltinAgents();
    const row = this.lib.db.prepare('SELECT * FROM ai_agents WHERE id=? AND workspace_id=?').get(agentId, this.wsId());
    must(row, 'AGENT_NOT_FOUND', `找不到已注册的 Agent：${agentId}`, 404);
    if (taskId) this.assertLease(taskId, agentId, leaseId);
    const ts = this.nowIso();
    const activeTask = this.lib.db.prepare(
      "SELECT id FROM ai_agent_tasks WHERE workspace_id=? AND agent_id=? AND status='running' ORDER BY updated_at DESC LIMIT 1",
    ).get(this.wsId(), agentId);
    const status = activeTask ? 'busy' : 'online';
    const nextMeta = metadata && typeof metadata === 'object'
      ? { ...JSON.parse(row.metadata || '{}'), ...metadata } : JSON.parse(row.metadata || '{}');
    this.lib.db.prepare(
      'UPDATE ai_agents SET status=?, last_heartbeat_at=?, active_task_id=?, metadata=?, updated_at=? WHERE id=? AND workspace_id=?',
    ).run(status, ts, activeTask?.id ?? null, JSON.stringify(nextMeta), ts, agentId, this.wsId());
    if (projectId) {
      this.lib.db.prepare(`INSERT INTO ai_agent_worker_heartbeats(workspace_id,project_id,agent_id,last_heartbeat_at,runtime)
        VALUES(?,?,?,?,?) ON CONFLICT(workspace_id,project_id,agent_id) DO UPDATE SET
        last_heartbeat_at=excluded.last_heartbeat_at,runtime=COALESCE(excluded.runtime, runtime)`)
        .run(this.wsId(),projectId,agentId,ts,metadata?.runtime ?? null);
    }
    if (taskId) {
      const taskRow = this.lib.db.prepare(
        "SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=? AND agent_id=? AND status='running'",
      ).get(taskId, this.wsId(), agentId);
      if (taskRow) {
        const limits = JSON.parse(row.resource_limits || '{}');
        const leaseSec = Number(limits.defaultLeaseSec) || 600;
        const leaseExpiresAt = new Date(this.clock().getTime() + leaseSec * 1000).toISOString();
        this.lib.db.prepare(
          'UPDATE ai_agent_tasks SET last_heartbeat_at=?, lease_expires_at=?, updated_at=? WHERE id=? AND lease_id=?',
        ).run(ts, leaseExpiresAt, ts, taskId, leaseId);
      }
    }
    return this.getAgentStatus(agentId);
  }

  sweepHealth() {
    this.ensureBuiltinAgents();
    const nowMs = this.clock().getTime();
    const ts = this.nowIso();
    const ws = this.wsId();
    const offlineAgents = [];
    const expiredTasks = [];

    // 1. Detect offline agents whose heartbeat expired
    const agents = this.lib.db.prepare('SELECT * FROM ai_agents WHERE workspace_id=?').all(ws);
    for (const a of agents) {
      if (a.status === 'not_connected' || a.status === 'offline') continue;
      if (!a.last_heartbeat_at) continue;
      const elapsedSec = (nowMs - Date.parse(a.last_heartbeat_at)) / 1000;
      if (elapsedSec > (a.heartbeat_timeout_sec || 120)) {
        this.lib.db.prepare(
          "UPDATE ai_agents SET status='offline', updated_at=? WHERE id=? AND workspace_id=?",
        ).run(ts, a.id, ws);
        offlineAgents.push(a.id);
        this.emit('agent.offline', {
          agentId: a.id,
          title: `Agent「${a.name}」已离线`,
          summary: `超过 ${a.heartbeatTimeoutSec || a.heartbeat_timeout_sec}s 未收到心跳。`,
          dedupeKey: `agent-offline:${a.id}:${a.last_heartbeat_at}`,
        });
      }
    }

    // 2. Reap expired task leases
    const runningTasks = this.lib.db.prepare(
      "SELECT * FROM ai_agent_tasks WHERE workspace_id=? AND status='running' AND lease_expires_at IS NOT NULL",
    ).all(ws);
    for (const t of runningTasks) {
      if (Date.parse(t.lease_expires_at) <= nowMs) {
        const canRetry = t.attempt_count < t.max_retries;
        const nextStatus = canRetry ? 'queued' : 'failed';
        const reason = canRetry
          ? `任务租约已超时（第 ${t.attempt_count} 次尝试），已自动重新排队。`
          : `任务租约超时且已达到最大重试次数（${t.max_retries}）。`;
        const reaped = this.lib.db.prepare(
          'UPDATE ai_agent_tasks SET status=?, blocked_reason=?, lease_id=NULL, lease_expires_at=NULL, updated_at=? WHERE id=? AND lease_id=?',
        ).run(nextStatus, reason, ts, t.id, t.lease_id);
        if (!reaped.changes) continue;
        this.lib.db.prepare(
          'UPDATE ai_agents SET active_task_id=NULL, updated_at=? WHERE id=? AND active_task_id=?',
        ).run(ts, t.agent_id, t.id);
        expiredTasks.push({ taskId: t.id, nextStatus, reason });
        this.emit(canRetry ? 'task.requeued' : 'task.failed', {
          projectId: t.project_id,
          agentId: t.agent_id,
          taskId: t.id,
          title: `任务「${t.title}」租约超时`,
          summary: reason,
          dedupeKey: `task-lease-expired:${t.id}:${t.attempt_count}`,
        });
      }
    }

    return { offlineAgents, expiredTasks };
  }

  formatAgent(row) {
    const ws = this.wsId();
    const activeTasks = this.lib.db.prepare(
      "SELECT id, title, project_id AS projectId, status, lease_expires_at AS leaseExpiresAt FROM ai_agent_tasks WHERE workspace_id=? AND agent_id=? AND status IN ('assigned','running') ORDER BY updated_at DESC",
    ).all(ws, row.id);
    const hasAdapter = this.adapters.has(row.id);
    const isConnected = row.status === 'online' || row.status === 'busy' || row.status === 'idle';
    // Never claim working solely because agent is online — require an actual running task
    const working = activeTasks.some(t => t.status === 'running');
    const permProfile = this.permissionCenter?.policy?.agents?.[row.id] ?? null;
    return {
      id: row.id,
      name: row.name,
      adapterType: row.adapter_type,
      connectionMode: row.connection_mode,
      adapterRegistered: hasAdapter,
      endpointConfigured: Boolean(row.endpoint),
      executionTransport: JSON.parse(row.metadata || '{}').runtime === 'wouldbag-cli-worker-v1'
        ? 'direct-poll' : hasAdapter ? 'in-process-adapter' : null,
      textTaskTypes: cliTypes(row.id).filter(type => type === cliSmokeTaskType ||
        JSON.parse(row.accepted_task_types || '[]').includes(type)),
      connected: isConnected,
      working,
      status: permProfile?.paused ? 'paused' : row.status,
      lastHeartbeatAt: row.last_heartbeat_at,
      heartbeatTimeoutSec: row.heartbeat_timeout_sec,
      capabilities: JSON.parse(row.capabilities || '[]'),
      acceptedTaskTypes: JSON.parse(row.accepted_task_types || '[]'),
      resourceLimits: JSON.parse(row.resource_limits || '{}'),
      permissionScopeKind: 'workspace-agent-profile',
      permissionScope: permProfile
        ? {
          enabled: permProfile.enabled,
          fullAccess: permProfile.fullAccess,
          paused: permProfile.paused,
          permissions: permProfile.permissions,
        }
        : null,
      activeTasks,
      metadata: JSON.parse(row.metadata || '{}'),
      updatedAt: row.updated_at,
    };
  }

  listAgents() {
    this.sweepHealth();
    const rows = this.lib.db.prepare('SELECT * FROM ai_agents WHERE workspace_id=? ORDER BY id').all(this.wsId());
    return { agents: rows.map(r => this.formatAgent(r)) };
  }

  getAgentStatus(agentId) {
    this.sweepHealth();
    const row = this.lib.db.prepare('SELECT * FROM ai_agents WHERE id=? AND workspace_id=?').get(agentId, this.wsId());
    must(row, 'AGENT_NOT_FOUND', `找不到已注册的 Agent：${agentId}`, 404);
    return this.formatAgent(row);
  }

  formatTask(row) {
    const task = {
      id: row.id,
      requestId: row.request_id,
      projectId: row.project_id,
      stageId: row.stage_id,
      workItemId: row.work_item_id,
      agentId: row.agent_id,
      taskType: row.task_type,
      title: row.title,
      instructions: row.instructions,
      inputs: JSON.parse(row.inputs || '[]'),
      expectedOutputs: JSON.parse(row.expected_outputs || '[]'),
      acceptanceCriteria: JSON.parse(row.acceptance_criteria || '[]'),
      budget: JSON.parse(row.budget || '{}'),
      dependencies: JSON.parse(row.dependencies || '[]'),
      status: row.status,
      blockedReason: row.blocked_reason,
      executionMode: row.execution_mode,
      dispatchSource: row.dispatch_source ?? null,
      leaseExpiresAt: row.lease_expires_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      attemptCount: row.attempt_count,
      maxRetries: row.max_retries,
      output: row.output ? JSON.parse(row.output) : null,
      review: row.review ? JSON.parse(row.review) : null,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (task.status === 'queued') {
      const agent = this.lib.db.prepare('SELECT accepted_task_types,heartbeat_timeout_sec FROM ai_agents WHERE id=? AND workspace_id=?')
        .get(task.agentId,this.wsId());
      const types = task.agentId === 'dsh' ? cliTypes(task.agentId) : JSON.parse(agent?.accepted_task_types || '[]');
      const textType = cliTypes(task.agentId).includes(task.taskType);
      const permitted = action => this.permissionCenter?.resolve({
        agentId:task.agentId,projectId:task.projectId,action,audit:false,
      }).allowed !== false;
      if (!types.includes(task.taskType) && !(textType && task.taskType === cliSmokeTaskType)) {
        task.routingReason = '任务类型已不在 Agent 注册范围内。';
      } else if (task.executionMode === 'text' || (task.executionMode == null && textType)) {
        const payload = cliTaskPayload(task);
        if (!payload.prompt && !payload.output) task.routingReason = '任务不符合文本执行约定。';
        else if (!permitted('read') || !permitted('deliverables')) task.routingReason = '等待目标项目的读取和成果提交授权。';
        else {
          const worker = this.lib.db.prepare(`SELECT last_heartbeat_at,runtime FROM ai_agent_worker_heartbeats
            WHERE workspace_id=? AND project_id=? AND agent_id=?`).get(this.wsId(),task.projectId,task.agentId);
          if (worker?.runtime !== 'wouldbag-cli-worker-v1' ||
              this.clock().getTime() - Date.parse(worker.last_heartbeat_at) > (agent?.heartbeat_timeout_sec ?? 120)*1000) {
            task.routingReason = '等待对应项目的文本 Worker 接入。';
          }
        }
      } else if (!this.adapters.has(task.agentId)) task.routingReason = '等待独立授权的执行方领取。';
    }
    return task;
  }

  checkDependencies(dependencies, projectId) {
    if (!Array.isArray(dependencies) || !dependencies.length) return { met: true, unmet: [] };
    const ws = this.wsId();
    const unmet = [];
    for (const depId of dependencies) {
      const dep = this.lib.db.prepare('SELECT id, title, status FROM ai_agent_tasks WHERE id=? AND workspace_id=? AND project_id=?')
        .get(depId, ws, projectId);
      if (!dep || dep.status !== 'completed') {
        unmet.push({ id: depId, status: dep?.status || 'missing', title: dep?.title || depId });
      }
    }
    return { met: unmet.length === 0, unmet };
  }

  async dispatchTask(actor, input = {}, { dispatchSource = null } = {}) {
    this.sweepHealth();
    const ws = this.wsId();
    const requestId = String(input.requestId || uuid());
    must(typeof input.projectId === 'string' && input.projectId.length === 36, 'TASK_PROJECT_REQUIRED', '必须指定有效的项目 ID。');
    const project = this.lib.get(actor, input.projectId);
    must(project.kind === 'project' && !project.deletedAt, 'TASK_PROJECT_INVALID', '目标项目不存在或已移入回收站。', 404);

    const agentId = String(input.agentId || '').toLowerCase();
    const agentRow = this.lib.db.prepare('SELECT * FROM ai_agents WHERE id=? AND workspace_id=?').get(agentId, ws);
    must(agentRow, 'AGENT_NOT_FOUND', `目标 Agent「${agentId}」未注册。`, 404);
    const existing = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE workspace_id=? AND request_id=?')
      .get(ws,requestId);

    const title = String(input.title || '').trim();
    const instructions = String(input.instructions || '').trim();
    const declaredTypes = agentId === 'dsh' ? cliTypes(agentId) : JSON.parse(agentRow.accepted_task_types || '[]');
    const taskType = String(input.taskType || existing?.task_type ||
      (declaredTypes.includes('research') ? 'research' : declaredTypes[0]) || '').trim();
    must(title.length >= 1 && title.length <= 240, 'TASK_TITLE_REQUIRED', '任务标题不能为空且不超过 240 字。');
    must(instructions.length >= 1 && instructions.length <= 20000, 'TASK_INSTRUCTIONS_REQUIRED', '任务说明不能为空。');

    const normalized = {
      projectId: input.projectId,
      stageId: input.stageId ?? null,
      workItemId: input.workItemId ?? null,
      agentId,
      taskType,
      title,
      instructions,
      inputs: Array.isArray(input.inputs) ? input.inputs : [],
      expectedOutputs: Array.isArray(input.expectedOutputs) ? input.expectedOutputs : [],
      acceptanceCriteria: Array.isArray(input.acceptanceCriteria) ? input.acceptanceCriteria : [],
      budget: input.budget && typeof input.budget === 'object' ? input.budget : {},
      dependencies: Array.isArray(input.dependencies) ? [...new Set(input.dependencies.map(String))] : [],
      maxRetries: Number.isInteger(input.maxRetries) ? Math.min(5, Math.max(0, input.maxRetries)) : 2,
    };
    const cliPayload = cliTaskPayload(normalized);
    const useText = Boolean(cliPayload.output || cliPayload.prompt);
    const executionMode = input.executionMode ?? (cliTypes(agentId).includes(taskType) ? 'text' : 'external');
    const fingerprint = sha(JSON.stringify(input.executionMode == null ? normalized : {...normalized, executionMode}));

    // Idempotency check
    if (existing) {
      must(existing.fingerprint === fingerprint, 'TASK_IDEMPOTENCY_CONFLICT', '相同的 requestId 已用于不同的任务参数。', 409);
      return { task: this.formatTask(existing), deduplicated: true };
    }
    must(declaredTypes.includes(taskType) || (taskType === cliSmokeTaskType && cliTypes(agentId).includes(taskType)),
      'TASK_TYPE_UNSUPPORTED', '目标 Agent 未声明此任务类型。', 400);
    must(['text','external'].includes(executionMode), 'TASK_MODE_UNSUPPORTED', '此入口尚未开启工具型执行。', 400);
    must((executionMode !== 'text' || useText) &&
      (executionMode === 'text' || taskType !== cliSmokeTaskType),
      'TASK_TEXT_CONTRACT', '文本任务类型、输入或成果约定不受支持。', 400);
    must(![title,instructions,...normalized.expectedOutputs].some(value => scanForSecrets(value).hasSecrets),
      'TASK_SENSITIVE_INPUT', '任务包含疑似凭证，请移除后重试。', 400);

    // Duplicate active task guard
    if (input.allowDuplicate !== true) {
      const dup = this.lib.db.prepare(
        `SELECT id, status FROM ai_agent_tasks
         WHERE workspace_id=? AND project_id=? AND agent_id=? AND title=?
           AND COALESCE(work_item_id,'')=COALESCE(?,'')
           AND status IN ('queued','assigned','running','paused','blocked','review')`,
      ).get(ws, normalized.projectId, normalized.agentId, normalized.title, normalized.workItemId);
      must(!dup, 'TASK_DUPLICATE_ACTIVE', `已存在相同的活跃任务（${dup?.id}，状态：${dup?.status}），如需重复派发请显式指定 allowDuplicate=true。`, 409);
    }

    const depCheck = this.checkDependencies(normalized.dependencies, normalized.projectId);
    must(!depCheck.unmet.some(dep => dep.status === 'missing'),
      'TASK_DEPENDENCY_SCOPE', '任务依赖必须属于同一项目。', 400);
    const initialStatus = depCheck.met ? 'queued' : 'blocked';
    const blockedReason = depCheck.met
      ? null
      : `等待前置依赖任务完成：${depCheck.unmet.map(d => `${d.id}(${d.status})`).join(', ')}`;

    const id = uuid();
    const ts = this.nowIso();
    this.lib.db.prepare(`
      INSERT INTO ai_agent_tasks(
        id, workspace_id, request_id, fingerprint, project_id, stage_id, work_item_id,
        agent_id, task_type, title, instructions, inputs, expected_outputs,
        acceptance_criteria, budget, dependencies, status, blocked_reason,
        lease_id, lease_expires_at, last_heartbeat_at, attempt_count, max_retries,
        output, review, created_by, created_at, updated_at, execution_mode, dispatch_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, NULL, NULL, ?, ?, ?, ?, ?)
    `).run(
      id, ws, requestId, fingerprint, normalized.projectId, normalized.stageId, normalized.workItemId,
      normalized.agentId, normalized.taskType, normalized.title, normalized.instructions,
      JSON.stringify(normalized.inputs), JSON.stringify(normalized.expectedOutputs),
      JSON.stringify(normalized.acceptanceCriteria), JSON.stringify(normalized.budget),
      JSON.stringify(normalized.dependencies), initialStatus, blockedReason,
      normalized.maxRetries, actor?.id || 'owner', ts, ts, executionMode, dispatchSource,
    );

    if (initialStatus === 'blocked') {
      this.emit('task.blocked', {
        projectId: normalized.projectId,
        agentId,
        taskId: id,
        title: `任务「${title}」已阻塞`,
        summary: blockedReason,
        dedupeKey: `task-blocked:${id}`,
      });
    }

    // If a live callable adapter is registered and task is queued, assign & invoke asynchronously/synchronously via adapter
    let dispatchedViaAdapter = false;
    const adapter = this.adapters.get(agentId);
    if (executionMode === 'external' && initialStatus === 'queued' && adapter?.dispatch) {
      const assigned = this.claimTask(agentId, id);
      dispatchedViaAdapter = true;
      try {
        await adapter.dispatch(assigned.task, {
          heartbeat: () => this.heartbeat(agentId, { taskId: id, leaseId: assigned.leaseId }),
          submitOutput: output => this.submitOutput(id, { ...output, agentId, leaseId: assigned.leaseId }),
          fail: () => this.failAttempt(id, agentId, assigned.leaseId, 'ADAPTER_EXECUTION_FAILED'),
        });
      } catch {
        try { this.failAttempt(id, agentId, assigned.leaseId, 'ADAPTER_EXECUTION_FAILED'); }
        catch (failure) { if (failure.code !== 'TASK_LEASE_INVALID') throw failure; }
      }
    }

    return {
      task: this.getTaskStatus(id),
      deduplicated: false,
      dispatchedViaAdapter,
      executionTransport: executionMode === 'text' ? 'direct-poll' : dispatchedViaAdapter ? 'in-process-adapter' : 'external',
      agentConnected: ['online', 'busy', 'idle'].includes(agentRow.status),
    };
  }

  claimTask(agentId, taskId = null, { leaseOwner = null } = {}) {
    this.sweepHealth();
    const ws = this.wsId();
    const agent = this.lib.db.prepare('SELECT * FROM ai_agents WHERE id=? AND workspace_id=?').get(agentId, ws);
    must(agent, 'AGENT_NOT_FOUND', `Agent「${agentId}」未注册。`, 404);

    const row = taskId
      ? this.lib.db.prepare("SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=? AND agent_id=?").get(taskId, ws, agentId)
      : this.lib.db.prepare("SELECT * FROM ai_agent_tasks WHERE workspace_id=? AND agent_id=? AND status='queued' ORDER BY created_at ASC LIMIT 1").get(ws, agentId);
    must(row, 'TASK_NOT_FOUND', '没有可领取的排队任务。', 404);
    must(row.status === 'queued' || row.status === 'assigned', 'TASK_STATE_INVALID', `任务当前状态「${row.status}」不可领取。`, 409);
    const accepted = agentId === 'dsh' ? cliTypes(agentId) : JSON.parse(agent.accepted_task_types || '[]');
    must(accepted.includes(row.task_type) || (row.task_type === cliSmokeTaskType && cliTypes(agentId).includes(row.task_type)),
      'TASK_TYPE_UNSUPPORTED', '目标 Agent 未声明此任务类型。', 409);
    must(row.attempt_count < Math.max(1, row.max_retries), 'TASK_ATTEMPTS_EXHAUSTED', '任务已达到尝试次数上限。', 409);

    const depCheck = this.checkDependencies(JSON.parse(row.dependencies || '[]'), row.project_id);
    must(depCheck.met, 'TASK_BLOCKED', '任务前置依赖尚未完成。', 409);

    const ts = this.nowIso();
    const limits = JSON.parse(agent.resource_limits || '{}');
    const maxConcurrent = Number.isInteger(limits.maxConcurrentTasks) && limits.maxConcurrentTasks > 0
      ? limits.maxConcurrentTasks : 1;
    const leaseSec = Number(limits.defaultLeaseSec) || 600;
    const leaseId = uuid();
    const leaseExpiresAt = new Date(this.clock().getTime() + leaseSec * 1000).toISOString();

    const update = this.lib.db.prepare(`
      UPDATE ai_agent_tasks
      SET status='running', blocked_reason=NULL, lease_id=?, lease_expires_at=?, lease_owner=?,
          last_heartbeat_at=?, attempt_count=attempt_count+1, updated_at=?
      WHERE id=? AND workspace_id=? AND attempt_count=? AND status IN ('queued','assigned')
        AND (SELECT COUNT(*) FROM ai_agent_tasks WHERE workspace_id=? AND agent_id=? AND status='running') < ?
    `).run(leaseId, leaseExpiresAt, leaseOwner, ts, ts, row.id, ws, row.attempt_count,ws,agentId,maxConcurrent);
    must(update.changes === 1, 'TASK_CLAIM_CONFLICT', '任务已被领取或 Agent 已达到并发上限。', 409);
    this.lib.db.prepare(
      "UPDATE ai_agents SET status='busy', last_heartbeat_at=?, active_task_id=?, updated_at=? WHERE id=? AND workspace_id=?",
    ).run(ts, row.id, ts, agentId, ws);

    const task = this.getTaskStatus(row.id);
    this.emit('task.started', {
      projectId: task.projectId,
      agentId,
      taskId: task.id,
      title: `任务「${task.title}」已开始执行`,
      summary: `由 ${agent.name} 领取执行（第 ${task.attemptCount} 次尝试）。`,
      dedupeKey: `task-started:${task.id}:${task.attemptCount}`,
    });
    return { task, leaseId, leaseExpiresAt };
  }

  pauseTask(actor, taskId, reason = '') {
    const row = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=?').get(taskId, this.wsId());
    must(row, 'TASK_NOT_FOUND', '找不到指定任务。', 404);
    must(['queued', 'assigned', 'running'].includes(row.status), 'TASK_STATE_INVALID', `状态「${row.status}」不可暂停。`, 409);
    const ts = this.nowIso();
    this.lib.db.prepare(
      "UPDATE ai_agent_tasks SET status='paused', blocked_reason=?, lease_id=NULL, lease_expires_at=NULL, updated_at=? WHERE id=?",
    ).run(reason || '已手动暂停', ts, taskId);
    this.lib.db.prepare('UPDATE ai_agents SET active_task_id=NULL, updated_at=? WHERE id=? AND active_task_id=?').run(ts, row.agent_id, taskId);
    this.emit('task.paused', {
      projectId: row.project_id, agentId: row.agent_id, taskId,
      title: `任务「${row.title}」已暂停`,
      summary: reason || '已手动暂停',
    });
    return this.getTaskStatus(taskId);
  }

  parkExternalLaunch(actor, { taskId, leaseOwner, baselineAttempt }, reason) {
    owner(actor);
    const row = this.lib.db.prepare(`
      SELECT status,attempt_count,lease_owner FROM ai_agent_tasks
      WHERE id=? AND workspace_id=? AND agent_id='codex' AND execution_mode='external'
    `).get(taskId, this.wsId());
    if (!row) return;
    const ours = Boolean(leaseOwner) && row.lease_owner === leaseOwner;
    const neverClaimed = row.status === 'queued' && row.attempt_count === baselineAttempt;
    if ((row.status === 'running' && ours) || (row.status === 'queued' && (ours || neverClaimed))) {
      this.pauseTask(actor, taskId, reason);
    }
  }

  resumeTask(actor, taskId) {
    const row = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=?').get(taskId, this.wsId());
    must(row, 'TASK_NOT_FOUND', '找不到指定任务。', 404);
    must(['paused', 'failed', 'blocked'].includes(row.status), 'TASK_STATE_INVALID', `状态「${row.status}」不可恢复/重试。`, 409);
    must(row.attempt_count < Math.max(1, row.max_retries), 'TASK_ATTEMPTS_EXHAUSTED', '任务已达到尝试次数上限。', 409);
    const depCheck = this.checkDependencies(JSON.parse(row.dependencies || '[]'), row.project_id);
    const nextStatus = depCheck.met ? 'queued' : 'blocked';
    const ts = this.nowIso();
    this.lib.db.prepare(
      'UPDATE ai_agent_tasks SET status=?, blocked_reason=?, updated_at=? WHERE id=?',
    ).run(nextStatus, depCheck.met ? null : `等待依赖：${depCheck.unmet.map(d => d.id).join(', ')}`, ts, taskId);
    return this.getTaskStatus(taskId);
  }

  cancelTask(actor, taskId, reason = '') {
    const row = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=?').get(taskId, this.wsId());
    must(row, 'TASK_NOT_FOUND', '找不到指定任务。', 404);
    if (row.status === 'cancelled') return this.getTaskStatus(taskId);
    must(row.status !== 'completed', 'TASK_ALREADY_COMPLETED', '已验收完成的任务不可取消。', 409);
    const ts = this.nowIso();
    this.lib.db.prepare(
      "UPDATE ai_agent_tasks SET status='cancelled', blocked_reason=?, lease_id=NULL, lease_expires_at=NULL, updated_at=? WHERE id=?",
    ).run(reason || '已取消', ts, taskId);
    this.lib.db.prepare('UPDATE ai_agents SET active_task_id=NULL, updated_at=? WHERE id=? AND active_task_id=?').run(ts, row.agent_id, taskId);
    return this.getTaskStatus(taskId);
  }

  failTask(taskId, { agentId = null, reason = '执行失败' } = {}) {
    const row = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=?').get(taskId, this.wsId());
    must(row, 'TASK_NOT_FOUND', '找不到指定任务。', 404);
    if (agentId) must(row.agent_id === agentId, 'TASK_AGENT_MISMATCH', '只有指派的 Agent 可以更新该任务。', 403);
    const ts = this.nowIso();
    this.lib.db.prepare(
      "UPDATE ai_agent_tasks SET status='failed', blocked_reason=?, lease_id=NULL, lease_expires_at=NULL, updated_at=? WHERE id=?",
    ).run(String(reason).slice(0, 500), ts, taskId);
    this.lib.db.prepare('UPDATE ai_agents SET active_task_id=NULL, updated_at=? WHERE id=? AND active_task_id=?').run(ts, row.agent_id, taskId);
    const task = this.getTaskStatus(taskId);
    this.emit('task.failed', {
      projectId: task.projectId,
      agentId: task.agentId,
      taskId: task.id,
      title: `任务「${task.title}」执行失败`,
      summary: task.blockedReason,
      dedupeKey: `task-failed:${task.id}:${task.attemptCount}`,
    });
    return task;
  }

  failAttempt(taskId, agentId, leaseId, code) {
    this.assertLease(taskId, agentId, leaseId);
    const row = this.lib.db.prepare('SELECT project_id,attempt_count,max_retries FROM ai_agent_tasks WHERE id=?').get(taskId);
    const requiresIntervention = ['CLI_AUTH_REQUIRED','CLI_QUOTA','CLI_SENSITIVE_INPUT','CLI_SENSITIVE_OUTPUT','CLI_TOOL_ACTIVITY'].includes(code);
    if (requiresIntervention || row.attempt_count >= Math.max(1, row.max_retries)) {
      return this.failTask(taskId, {agentId,reason:code});
    }
    const ts = this.nowIso();
    this.lib.db.prepare(`UPDATE ai_agent_tasks SET status='queued', blocked_reason=?, lease_id=NULL,
      lease_expires_at=NULL, updated_at=? WHERE id=? AND lease_id=?`).run(code, ts, taskId, leaseId);
    this.lib.db.prepare(`UPDATE ai_agents SET active_task_id=NULL, updated_at=? WHERE id=? AND active_task_id=?`)
      .run(ts, agentId, taskId);
    this.emit('task.requeued', {projectId:row.project_id,agentId,taskId,title:'任务重新排队',summary:code,
      dedupeKey:`task-requeued:${taskId}:${row.attempt_count}`});
    return this.getTaskStatus(taskId);
  }

  /**
   * Agent submits output. NEVER auto-completes — ALWAYS transitions to `review` for verification!
   */
  submitOutput(taskId, payload = {}) {
    const ws = this.wsId();
    const row = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=?').get(taskId, ws);
    must(row, 'TASK_NOT_FOUND', '找不到指定任务。', 404);
    must(!TERMINAL_TASK_STATES.has(row.status), 'TASK_ALREADY_TERMINAL', `任务处于终态「${row.status}」，不能重复提交成果。`, 409);
    if (payload.agentId) {
      must(row.agent_id === String(payload.agentId).toLowerCase(), 'TASK_AGENT_MISMATCH', '提交者与任务指派的 Agent 不一致。', 403);
    }
    const submissionId = String(payload.submissionId || payload.requestId || uuid());
    const priorOutput = row.output ? JSON.parse(row.output) : null;
    if (priorOutput && priorOutput.submissionId === submissionId) {
      must(row.status === 'review', 'TASK_SUBMISSION_REUSED', '此提交编号已属于另一次验收。', 409);
      return { task: this.formatTask(row), duplicateSubmission: true };
    }
    must(row.status === 'running', 'TASK_STATE_INVALID', '请先领取任务，再提交成果。', 409);
    if (payload.leaseId != null) this.assertLease(taskId, row.agent_id, payload.leaseId);

    const summary = String(payload.summary || '').trim();
    must(summary.length > 0 && summary.length <= 16000, 'TASK_OUTPUT_SUMMARY', '请提供成果摘要说明。');
    const output = {
      submissionId,
      summary,
      artifacts: Array.isArray(payload.artifacts) ? payload.artifacts : [],
      evidenceRefs: Array.isArray(payload.evidenceRefs) ? payload.evidenceRefs : [],
      conclusions: typeof payload.conclusions === 'string' ? payload.conclusions.slice(0, 8000) : '',
      limitations: typeof payload.limitations === 'string' ? payload.limitations.slice(0, 8000) : '',
      deliverableId: payload.deliverableId ?? null,
      submittedBy: payload.agentId || row.agent_id,
      submittedAt: this.nowIso(),
    };
    const ts = this.nowIso();
    const update = this.lib.db.prepare(`
      UPDATE ai_agent_tasks
      SET status='review', blocked_reason=NULL, lease_id=NULL, lease_expires_at=NULL, output=?, updated_at=?
      WHERE id=? AND status='running' AND (? IS NULL OR lease_id=?)
    `).run(JSON.stringify(output), ts, taskId, payload.leaseId ?? null, payload.leaseId ?? null);
    must(update.changes === 1, 'TASK_LEASE_INVALID', '任务租约已失效，请重新领取。', 409);
    this.lib.db.prepare(
      "UPDATE ai_agents SET active_task_id=NULL, status=CASE WHEN status='busy' THEN 'online' ELSE status END, updated_at=? WHERE id=? AND active_task_id=?",
    ).run(ts, row.agent_id, taskId);

    const task = this.getTaskStatus(taskId);
    this.emit('deliverable.pending_review', {
      projectId: task.projectId,
      agentId: task.agentId,
      taskId: task.id,
      title: `任务「${task.title}」已提交成果，待验收`,
      summary: '成果已提交，等待人工验收。',
      dedupeKey: `task-review:${task.id}:${submissionId}`,
    });
    return { task, duplicateSubmission: false };
  }

  /**
   * Review submitted agent output. Only explicit approval with review decision marks task `completed`.
   */
  reviewOutput(actor, taskId, { decision, notes = '', verifiedEvidence = [] } = {}) {
    const ws = this.wsId();
    const row = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=?').get(taskId, ws);
    must(row, 'TASK_NOT_FOUND', '找不到指定任务。', 404);
    must(row.status === 'review', 'TASK_NOT_IN_REVIEW', `任务当前状态为「${row.status}」，只有处于 review 状态的任务可以验收。`, 409);
    must(['approve', 'reject', 'request_changes'].includes(decision), 'REVIEW_DECISION_INVALID', '验收结论须为 approve、reject 或 request_changes。');

    const output = row.output ? JSON.parse(row.output) : null;
    must(output, 'TASK_OUTPUT_MISSING', '任务尚未提交可验收的成果。', 409);
    const hasEvidence = (Array.isArray(verifiedEvidence) && verifiedEvidence.length > 0) ||
      (Array.isArray(output.evidenceRefs) && output.evidenceRefs.length > 0) ||
      (Array.isArray(output.artifacts) && output.artifacts.length > 0) ||
      (typeof notes === 'string' && notes.trim().length > 0);
    if (decision === 'approve') {
      must(hasEvidence, 'REVIEW_EVIDENCE_REQUIRED', '科研任务验收通过必须提供验收证据、成果附件或明确的审查说明，不得仅凭 Agent 自报完成通过。', 400);
    }

    if (decision === 'request_changes') {
      must(row.attempt_count < Math.max(1, row.max_retries), 'TASK_ATTEMPTS_EXHAUSTED', '任务已达到尝试次数上限。', 409);
    }
    const nextStatus = decision === 'approve' ? 'completed' : decision === 'request_changes' ? 'queued' : 'failed';
    const review = {
      decision,
      notes: String(notes || '').slice(0, 4000),
      verifiedEvidence: Array.isArray(verifiedEvidence) ? verifiedEvidence : [],
      reviewedBy: actor?.id || 'owner',
      reviewedAt: this.nowIso(),
    };
    const ts = this.nowIso();
    this.lib.db.prepare(
      'UPDATE ai_agent_tasks SET status=?, blocked_reason=?, review=?, updated_at=? WHERE id=?',
    ).run(nextStatus, decision === 'approve' ? null : (review.notes || '验收未通过'), JSON.stringify(review), ts, taskId);

    // Unblock dependent tasks when this task completes
    if (nextStatus === 'completed') {
      const blockedDependents = this.lib.db.prepare(
        "SELECT * FROM ai_agent_tasks WHERE workspace_id=? AND status='blocked'",
      ).all(ws);
      for (const depTask of blockedDependents) {
        const deps = JSON.parse(depTask.dependencies || '[]');
        if (deps.includes(taskId) && this.checkDependencies(deps, depTask.project_id).met) {
          this.lib.db.prepare(
            "UPDATE ai_agent_tasks SET status='queued', blocked_reason=NULL, updated_at=? WHERE id=?",
          ).run(ts, depTask.id);
        }
      }
      this.emit('task.completed', {
        projectId: row.project_id,
        agentId: row.agent_id,
        taskId,
        title: `任务「${row.title}」已通过验收`,
        summary: '任务已通过人工验收。',
        dedupeKey: `task-completed:${taskId}`,
      });
    }

    return this.getTaskStatus(taskId);
  }

  getTaskStatus(taskId) {
    this.sweepHealth();
    const row = this.lib.db.prepare('SELECT * FROM ai_agent_tasks WHERE id=? AND workspace_id=?').get(taskId, this.wsId());
    must(row, 'TASK_NOT_FOUND', `找不到任务：${taskId}`, 404);
    const task = this.formatTask(row);
    const db = this.lib.db;
    task.acceptanceEvidence = [];
    task.acceptanceEvidenceTotal = 0;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hub_acceptance_evidence'").get()) {
      const scope = [row.workspace_id, row.project_id, row.id];
      const match = ' FROM hub_acceptance_evidence WHERE workspace_id=? AND project_id=? AND task_id=?';
      task.acceptanceEvidenceTotal = db.prepare('SELECT COUNT(*) AS n' + match).get(...scope).n;
      task.acceptanceEvidence = db.prepare('SELECT id, kind, title, description, verification_status, created_at' +
        match + ' ORDER BY created_at DESC, id DESC LIMIT 12').all(...scope).map(e => ({
          id: e.id, kind: e.kind, title: e.title, description: e.description.slice(0, 700),
          descriptionTruncated: e.description.length > 700, verificationStatus: e.verification_status, createdAt: e.created_at,
        }));
    }
    return task;
  }

  assertWorkerTask(taskId, { agentId, projectId }) {
    must(typeof taskId === 'string' && taskId.length > 0, 'TASK_ID_REQUIRED', '请提供任务标识。');
    const row = this.lib.db.prepare(
      'SELECT 1 FROM ai_agent_tasks WHERE id=? AND workspace_id=? AND agent_id=? AND project_id=?',
    ).get(taskId, this.wsId(), agentId, projectId);
    must(row, 'HUB_TASK_SCOPE', '任务超出此 Agent 令牌的授权范围。', 403);
  }

  listTextQueue(agentId, projectId, limit = 50) {
    this.sweepHealth();
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const agent = this.getAgentStatus(agentId);
    const eligibleTypes = new Set(agent.textTaskTypes);
    const tasks = [];
    const rows = this.lib.db.prepare(`SELECT * FROM ai_agent_tasks
      WHERE workspace_id=? AND project_id=? AND agent_id=? AND status='queued'
      AND (execution_mode IS NULL OR execution_mode='text')
      ORDER BY created_at, id`).iterate(this.wsId(), projectId, agentId);
    for (const row of rows) {
      if (!eligibleTypes.has(row.task_type) || row.attempt_count >= Math.max(1, row.max_retries)) continue;
      const task = this.formatTask(row);
      const payload = cliTaskPayload(task);
      if (payload.output || payload.prompt) tasks.push(task);
      if (tasks.length === lim) break;
    }
    return { tasks };
  }

  queuedChatCodexTaskIds() {
    return this.lib.db.prepare(`SELECT id FROM ai_agent_tasks
      WHERE workspace_id=? AND dispatch_source='chatgpt-windows-bridge' AND agent_id='codex' AND status='queued'
      ORDER BY created_at, id`).all(this.wsId()).map(row => row.id);
  }

  listOpenTaskSummaries() {
    this.sweepHealth();
    return this.lib.db.prepare(`SELECT id, title, status, project_id AS projectId, agent_id AS agentId,
      blocked_reason AS blockedReason, updated_at AS updatedAt, json_extract(output, '$.submittedAt') AS submittedAt
      FROM ai_agent_tasks WHERE workspace_id=? AND status IN ('queued','assigned','running','paused','blocked','review')
      ORDER BY updated_at DESC, id`).all(this.wsId());
  }

  listTasks({ projectId = null, agentId = null, status = null, limit = 50 } = {}) {
    this.sweepHealth();
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(`
      SELECT * FROM ai_agent_tasks
      WHERE workspace_id = ?
        AND (? IS NULL OR project_id = ?)
        AND (? IS NULL OR agent_id = ?)
        AND (? IS NULL OR status = ?)
      ORDER BY updated_at DESC, created_at DESC
      LIMIT ?
    `).all(this.wsId(), projectId, projectId, agentId, agentId, status, status, lim);
    return { tasks: rows.map(r => this.formatTask(r)) };
  }
}
