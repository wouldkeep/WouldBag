import crypto from 'node:crypto';
import { Fault, must, owner, uuid } from './core.mjs';

export const AGENT_LIFECYCLE_STATES = Object.freeze([
  'registered',
  'pending_approval',
  'authorized',
  'online',
  'expired',
  'revoked',
]);

export const PRESET_EXTERNAL_AGENTS = Object.freeze({
  'file-reviewer': {
    agent_id: 'file-reviewer',
    display_name: '文件审核工具（示例）',
    description: '本机文件生命周期治理与科研文件语义理解客户端（默认最小权限，不继承其他 Agent 授权）',
    agent_type: 'desktop-governance-client',
    default_allowed_tasks: [
      'file_semantic_analysis',
      'file_role_classification',
      'file_project_association',
      'file_dependency_reasoning',
      'file_regenerability_assessment',
      'research_document_understanding',
    ],
    default_lease_ttl_sec: 300,
  },
  hermes: {
    agent_id: 'hermes',
    display_name: 'Hermes 桌面科研助理',
    description: '科研文献分诊与日常助理 Agent（默认最小权限）',
    agent_type: 'research-assistant',
    default_allowed_tasks: ['literature_triage', 'summary', 'classification'],
    default_lease_ttl_sec: 600,
  },
  companion: {
    agent_id: 'companion',
    display_name: '示例助手',
    description: '资源目录协同 Agent（默认最小权限，预留接入）',
    agent_type: 'asset-catalog-agent',
    default_allowed_tasks: ['asset_metadata_analysis', 'render_catalog'],
    default_lease_ttl_sec: 300,
  },
});

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const ALLOWED_SCOPES_SET = new Set(['project', 'general', 'workspace']);

function hashCredential(rawSecret, salt) {
  return crypto.createHash('sha256').update(`${salt}:${rawSecret}`).digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * WouldBag v0.2.8 External Agent Registration Center.
 *
 * Security invariants:
 * - Owner authenticates inside WouldBag UI to register/approve/rotate/revoke; owner token is NEVER given to external agents.
 * - Server issues an agent-bound credential (`wbag_<agent_id>_<random>`) stored only as salted SHA-256 hash.
 * - Registration NEVER implies model call authorization (`allowed_scopes = []`, `allowed_projects = []` by default).
 * - Zero inheritance from ChatGPT or any other agent.
 * - Cross-agent credential reuse is detected and blocked with `AGENT_IMPERSONATION_BLOCKED`.
 */
export class AgentRegistryV2 {
  constructor(lib, { eventBus = null, clock = () => new Date() } = {}) {
    this.lib = lib;
    this.eventBus = eventBus;
    this.clock = clock;
    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_agent_registrations (
        agent_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        agent_type TEXT NOT NULL DEFAULT 'external-client',
        status TEXT NOT NULL DEFAULT 'pending_approval',
        created_at TEXT NOT NULL,
        last_heartbeat TEXT,
        lease_expires_at TEXT,
        lease_ttl_sec INTEGER NOT NULL DEFAULT 300,
        allowed_scopes_json TEXT NOT NULL DEFAULT '[]',
        allowed_projects_json TEXT NOT NULL DEFAULT '[]',
        allowed_tasks_json TEXT NOT NULL DEFAULT '[]',
        auth_epoch TEXT NOT NULL,
        credential_id TEXT,
        credential_salt TEXT,
        credential_hash TEXT,
        credential_prefix TEXT,
        revoked_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_agent_registry_audit (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        outcome TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_agent_reg_audit_at
        ON ai_agent_registry_audit(workspace_id, at DESC);
    `);
  }

  wsId() {
    return this.lib.setting('workspaceId') || 'uninitialized';
  }

  nowIso() {
    return this.clock().toISOString();
  }

  audit(agentId, action, actor, outcome, detail = {}) {
    // Strip any accidental credential/token field before persisting audit
    const safe = {};
    for (const [k, v] of Object.entries(detail || {})) {
      if (/token|secret|credential|password|key/i.test(k) && !/credential_id|credential_prefix|key_id/i.test(k)) {
        safe[k] = '[REDACTED]';
      } else {
        safe[k] = v;
      }
    }
    this.lib.db.prepare(`
      INSERT INTO ai_agent_registry_audit(id, workspace_id, agent_id, action, actor, outcome, detail_json, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(uuid(), this.wsId(), String(agentId || ''), action, String(actor || 'system'), outcome, JSON.stringify(safe), this.nowIso());
  }

  sweepExpiredLeases() {
    const nowMs = this.clock().getTime();
    const ts = this.nowIso();
    const rows = this.lib.db.prepare(
      "SELECT agent_id, lease_expires_at FROM ai_agent_registrations WHERE workspace_id=? AND status IN ('online','authorized') AND lease_expires_at IS NOT NULL",
    ).all(this.wsId());
    const expired = [];
    for (const r of rows) {
      if (Date.parse(r.lease_expires_at) <= nowMs) {
        this.lib.db.prepare(
          "UPDATE ai_agent_registrations SET status='expired', updated_at=? WHERE agent_id=? AND workspace_id=?",
        ).run(ts, r.agent_id, this.wsId());
        this.audit(r.agent_id, 'lease_expired', 'system', 'expired', { lease_expires_at: r.lease_expires_at });
        expired.push(r.agent_id);
      }
    }
    return { expired };
  }

  formatRow(row) {
    if (!row) return null;
    return {
      agent_id: row.agent_id,
      display_name: row.display_name,
      description: row.description,
      agent_type: row.agent_type,
      status: row.status,
      created_at: row.created_at,
      last_heartbeat: row.last_heartbeat,
      lease_expires_at: row.lease_expires_at,
      lease_ttl_sec: row.lease_ttl_sec,
      allowed_scopes: JSON.parse(row.allowed_scopes_json || '[]'),
      allowed_projects: JSON.parse(row.allowed_projects_json || '[]'),
      allowed_tasks: JSON.parse(row.allowed_tasks_json || '[]'),
      auth_epoch: row.auth_epoch,
      credential_id: row.credential_id || null,
      credential_prefix: row.credential_prefix || null,
      has_active_credential: Boolean(row.credential_hash && row.status !== 'revoked'),
      revoked_at: row.revoked_at,
      updated_at: row.updated_at,
    };
  }

  listRegistrations() {
    this.sweepExpiredLeases();
    const rows = this.lib.db.prepare(
      'SELECT * FROM ai_agent_registrations WHERE workspace_id=? ORDER BY created_at DESC',
    ).all(this.wsId());
    return {
      agents: rows.map(r => this.formatRow(r)),
      presets: Object.values(PRESET_EXTERNAL_AGENTS),
    };
  }

  getRegistration(agentId) {
    this.sweepExpiredLeases();
    const row = this.lib.db.prepare(
      'SELECT * FROM ai_agent_registrations WHERE agent_id=? AND workspace_id=?',
    ).get(String(agentId || '').toLowerCase(), this.wsId());
    must(row, 'AGENT_NOT_FOUND', `找不到已登记的外部 Agent：${agentId}`, 404);
    return this.formatRow(row);
  }

  /**
   * Step 1 of lifecycle: registered -> pending_approval (owner-initiated; duplicate active registration blocked).
   */
  registerExternalAgent(actor, config = {}) {
    owner(actor);
    this.sweepExpiredLeases();
    const id = String(config.agent_id || config.id || '').trim().toLowerCase();
    must(AGENT_ID_RE.test(id), 'AGENT_ID_INVALID', 'Agent ID 仅允许小写字母、数字、短横线、下划线（2-64位）。');

    const existing = this.lib.db.prepare(
      'SELECT * FROM ai_agent_registrations WHERE agent_id=? AND workspace_id=?',
    ).get(id, this.wsId());
    if (existing && !['revoked', 'expired'].includes(existing.status)) {
      this.audit(id, 'register_duplicate_blocked', actor.name || 'owner', 'denied', { current_status: existing.status });
      throw new Fault('AGENT_ALREADY_REGISTERED', `Agent「${id}」已处于 ${existing.status} 状态，禁止重复注册。`, 409);
    }

    const preset = PRESET_EXTERNAL_AGENTS[id] || null;
    const displayName = String(config.display_name || preset?.display_name || id).trim().slice(0, 100);
    const description = String(config.description ?? preset?.description ?? '').trim().slice(0, 300);
    const agentType = String(config.agent_type || preset?.agent_type || 'external-client').trim().slice(0, 60);
    const leaseTtlSec = Number.isInteger(config.lease_ttl_sec) && config.lease_ttl_sec >= 15
      ? Math.min(3600, config.lease_ttl_sec)
      : (preset?.default_lease_ttl_sec || 300);

    const ts = this.nowIso();
    const epoch = uuid();
    // Strict default minimal permissions: NEVER grant scopes/projects on registration!
    this.lib.db.prepare(`
      INSERT INTO ai_agent_registrations (
        agent_id, workspace_id, display_name, description, agent_type, status,
        created_at, last_heartbeat, lease_expires_at, lease_ttl_sec,
        allowed_scopes_json, allowed_projects_json, allowed_tasks_json,
        auth_epoch, credential_id, credential_salt, credential_hash, credential_prefix,
        revoked_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pending_approval', ?, NULL, NULL, ?, '[]', '[]', ?, ?, NULL, NULL, NULL, NULL, NULL, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        display_name=excluded.display_name,
        description=excluded.description,
        agent_type=excluded.agent_type,
        status='pending_approval',
        last_heartbeat=NULL,
        lease_expires_at=NULL,
        lease_ttl_sec=excluded.lease_ttl_sec,
        allowed_scopes_json='[]',
        allowed_projects_json='[]',
        allowed_tasks_json=excluded.allowed_tasks_json,
        auth_epoch=excluded.auth_epoch,
        credential_id=NULL,
        credential_salt=NULL,
        credential_hash=NULL,
        credential_prefix=NULL,
        revoked_at=NULL,
        updated_at=excluded.updated_at
    `).run(
      id, this.wsId(), displayName, description, agentType,
      ts, leaseTtlSec, JSON.stringify(preset?.default_allowed_tasks || []), epoch, ts,
    );
    this.audit(id, existing ? 'reregister' : 'register', actor.name || 'owner', 'pending_approval', {
      agent_type: agentType,
      lease_ttl_sec: leaseTtlSec,
    });
    return this.getRegistration(id);
  }

  /**
   * Step 2 of lifecycle: pending_approval -> authorized, issues agent-bound credential ONCE (never an owner token).
   */
  approveAgent(actor, agentId, options = {}) {
    owner(actor);
    return this.lib.transaction(() => this.issueApprovedCredential(actor, agentId, options));
  }

  issueApprovedCredential(actor, agentId, {
    allowed_scopes,
    allowed_projects,
    allowed_tasks = null,
    lease_ttl_sec = null,
  } = {}) {
    owner(actor);
    const id = String(agentId || '').trim().toLowerCase();
    const row = this.lib.db.prepare(
      'SELECT * FROM ai_agent_registrations WHERE agent_id=? AND workspace_id=?',
    ).get(id, this.wsId());
    must(row, 'AGENT_NOT_FOUND', `找不到待批准的 Agent：${id}`, 404);
    must(row.status !== 'revoked', 'AGENT_REVOKED', `Agent「${id}」已撤销，请先重新注册。`, 409);

    const defaults = this.approvalDefaults?.() || {};
    // Explicit choices take precedence. Omitted scopes inherit only on owner approval.
    if (allowed_scopes === undefined && allowed_projects === undefined) {
      allowed_scopes = defaults.allowed_scopes;
      allowed_projects = defaults.allowed_projects;
      if (defaults.allowed_tasks && allowed_tasks === null) allowed_tasks = defaults.allowed_tasks;
    }
    const scopes = [...new Set((Array.isArray(allowed_scopes) ? allowed_scopes : []).map(String).filter(s => ALLOWED_SCOPES_SET.has(s)))];
    const projects = [...new Set((Array.isArray(allowed_projects) ? allowed_projects : []).map(s => String(s).trim()).filter(Boolean))];
    const tasks = allowed_tasks === null
      ? JSON.parse(row.allowed_tasks_json || '[]')
      : [...new Set((Array.isArray(allowed_tasks) ? allowed_tasks : []).map(String).filter(Boolean))];
    const ttl = Number.isInteger(lease_ttl_sec) && lease_ttl_sec >= 15 ? Math.min(3600, lease_ttl_sec) : row.lease_ttl_sec;

    const credId = uuid();
    const salt = crypto.randomBytes(16).toString('hex');
    const rawCredential = `wbag_${id}_${crypto.randomBytes(24).toString('hex')}`;
    const credHash = hashCredential(rawCredential, salt);
    const credPrefix = `${rawCredential.slice(0, 14)}…`;
    const epoch = uuid();
    const ts = this.nowIso();
    const leaseExp = new Date(this.clock().getTime() + ttl * 1000).toISOString();

    this.lib.db.prepare(`
      UPDATE ai_agent_registrations
      SET status='authorized', allowed_scopes_json=?, allowed_projects_json=?, allowed_tasks_json=?,
          lease_ttl_sec=?, lease_expires_at=?, auth_epoch=?,
          credential_id=?, credential_salt=?, credential_hash=?, credential_prefix=?, updated_at=?
      WHERE agent_id=? AND workspace_id=?
    `).run(
      JSON.stringify(scopes), JSON.stringify(projects), JSON.stringify(tasks),
      ttl, leaseExp, epoch, credId, salt, credHash, credPrefix, ts, id, this.wsId(),
    );

    this.onEnrolled?.(actor, id, row.display_name);
    this.audit(id, 'approve_and_issue_credential', actor.name || 'owner', 'authorized', {
      credential_id: credId,
      credential_prefix: credPrefix,
      allowed_scopes: scopes,
      allowed_projects_count: projects.length,
    });

    return {
      agent: this.getRegistration(id),
      issued_credential: {
        agent_id: id,
        credential_id: credId,
        agent_credential: rawCredential, // Returned ONCE to owner for binding into external agent; NEVER logged!
        notice: '此为绑定至该 Agent 的专属受限凭证（非所有者令牌），仅展示一次，服务端仅保存加盐哈希。',
      },
    };
  }

  /**
   * Verify an external agent's own credential and block cross-agent impersonation, expired lease, or revocation.
   */
  authenticateAgent(claimedAgentId, rawCredential, { renewLocalLease = false } = {}) {
    this.sweepExpiredLeases();
    const claimed = String(claimedAgentId || '').trim().toLowerCase();
    must(AGENT_ID_RE.test(claimed), 'AGENT_ID_INVALID', 'Agent ID 无效。', 401);
    must(typeof rawCredential === 'string' && rawCredential.startsWith('wbag_'), 'AGENT_CREDENTIAL_INVALID', '缺少有效的 Agent 专属凭证。', 401);

    // Cross-agent impersonation check: embedded prefix must match claimed agent_id!
    const parts = rawCredential.split('_');
    const embeddedId = parts.length >= 3 ? parts.slice(1, -1).join('_').toLowerCase() : '';
    if (embeddedId && embeddedId !== claimed) {
      this.audit(claimed, 'cross_agent_impersonation_attempt', `agent:${embeddedId}`, 'blocked', {
        claimed_agent_id: claimed,
        credential_owner: embeddedId,
      });
      throw new Fault('AGENT_IMPERSONATION_BLOCKED', `安全拦截：禁止跨 Agent 冒用身份（凭证归属 ${embeddedId}，尝试冒充 ${claimed}）。`, 403);
    }

    const row = this.lib.db.prepare(
      'SELECT * FROM ai_agent_registrations WHERE agent_id=? AND workspace_id=?',
    ).get(claimed, this.wsId());
    must(row, 'AGENT_NOT_REGISTERED', `Agent「${claimed}」未注册。`, 401);

    if (row.status === 'revoked') {
      this.audit(claimed, 'call_after_revoke_blocked', `agent:${claimed}`, 'blocked', {});
      throw new Fault('AGENT_REVOKED', `Agent「${claimed}」已被撤销，拒绝访问。`, 403);
    }
    if (row.status === 'expired' && !renewLocalLease) {
      this.audit(claimed, 'call_after_lease_expired_blocked', `agent:${claimed}`, 'blocked', { lease_expires_at: row.lease_expires_at });
      throw new Fault('AGENT_LEASE_EXPIRED', `Agent「${claimed}」租约已过期，请重新注册或经所有者重新批准。`, 403);
    }
    if (!(['authorized', 'online'].includes(row.status) || (renewLocalLease && row.status === 'expired')) || !row.credential_hash || !row.credential_salt) {
      throw new Fault('AGENT_NOT_AUTHORIZED', `Agent「${claimed}」尚未获得所有者批准（当前状态：${row.status}）。`, 403);
    }

    const expected = hashCredential(rawCredential, row.credential_salt);
    if (!timingSafeHexEqual(expected, row.credential_hash)) {
      this.audit(claimed, 'invalid_credential_rejected', `agent:${claimed}`, 'blocked', {});
      throw new Fault('AGENT_CREDENTIAL_INVALID', 'Agent 凭证校验失败或已轮换失效。', 401);
    }
    return this.formatRow(row);
  }

  /**
   * Agent heartbeat & lease renewal using its own agent-bound credential (no owner token!).
   */
  heartbeat(claimedAgentId, rawCredential, { metadata = {} } = {}, verification = {}) {
    const agent = this.authenticateAgent(claimedAgentId, rawCredential, verification);
    const ts = this.nowIso();
    const nextLeaseExp = new Date(this.clock().getTime() + agent.lease_ttl_sec * 1000).toISOString();
    this.lib.db.prepare(`
      UPDATE ai_agent_registrations
      SET status='online', last_heartbeat=?, lease_expires_at=?, updated_at=?
      WHERE agent_id=? AND workspace_id=?
    `).run(ts, nextLeaseExp, ts, agent.agent_id, this.wsId());
    this.audit(agent.agent_id, 'heartbeat', `agent:${agent.agent_id}`, 'online', {
      lease_expires_at: nextLeaseExp,
      client: metadata?.client || '',
    });
    return this.getRegistration(agent.agent_id);
  }

  /**
   * Enforce agent-bound scope, project & task boundaries (prevents cross-project & unauthorized scope escalation).
   */
  assertAuthorizedCall(agent, { scope, projectId = null, taskType = null } = {}) {
    must(['authorized', 'online'].includes(agent.status), 'AGENT_NOT_ACTIVE', `Agent「${agent.agent_id}」当前状态为 ${agent.status}，不可调用模型。`, 403);
    if (!agent.allowed_scopes.includes(scope)) {
      this.audit(agent.agent_id, 'scope_denied', `agent:${agent.agent_id}`, 'denied', { scope });
      throw new Fault('AGENT_SCOPE_DENIED', `Agent「${agent.agent_id}」未获准在 ${scope} 范围调用模型（注册成功不等于自动授权）。`, 403);
    }
    if (scope === 'project') {
      must(typeof projectId === 'string' && projectId.length > 0, 'PROJECT_ID_REQUIRED', '项目级调用必须指定 projectId。', 400);
      if (!agent.allowed_projects.includes(projectId) && !agent.allowed_projects.includes('*')) {
        this.audit(agent.agent_id, 'cross_project_denied', `agent:${agent.agent_id}`, 'denied', { project_id: projectId });
        throw new Fault('CROSS_PROJECT_DENIED', `越权拦截：Agent「${agent.agent_id}」未获准访问项目 ${projectId}。`, 403);
      }
    }
    if (taskType && agent.allowed_tasks.length > 0 && !agent.allowed_tasks.includes(taskType)) {
      this.audit(agent.agent_id, 'task_denied', `agent:${agent.agent_id}`, 'denied', { task_type: taskType });
      throw new Fault('AGENT_TASK_DENIED', `Agent「${agent.agent_id}」未获准执行任务类型 ${taskType}。`, 403);
    }
    return true;
  }

  updatePermissions(actor, agentId, { allowed_scopes, allowed_projects, allowed_tasks } = {}) {
    owner(actor);
    const cur = this.getRegistration(agentId);
    const scopes = allowed_scopes === undefined
      ? cur.allowed_scopes
      : [...new Set((Array.isArray(allowed_scopes) ? allowed_scopes : []).map(String).filter(s => ALLOWED_SCOPES_SET.has(s)))];
    const projects = allowed_projects === undefined
      ? cur.allowed_projects
      : [...new Set((Array.isArray(allowed_projects) ? allowed_projects : []).map(s => String(s).trim()).filter(Boolean))];
    const tasks = allowed_tasks === undefined
      ? cur.allowed_tasks
      : [...new Set((Array.isArray(allowed_tasks) ? allowed_tasks : []).map(String).filter(Boolean))];
    const epoch = uuid();
    const ts = this.nowIso();
    this.lib.db.prepare(`
      UPDATE ai_agent_registrations
      SET allowed_scopes_json=?, allowed_projects_json=?, allowed_tasks_json=?, auth_epoch=?, updated_at=?
      WHERE agent_id=? AND workspace_id=?
    `).run(JSON.stringify(scopes), JSON.stringify(projects), JSON.stringify(tasks), epoch, ts, cur.agent_id, this.wsId());
    this.audit(cur.agent_id, 'permissions_updated', actor.name || 'owner', 'allowed', {
      allowed_scopes: scopes,
      allowed_projects_count: projects.length,
    });
    return this.getRegistration(cur.agent_id);
  }

  rotateCredential(actor, agentId) {
    owner(actor);
    const cur = this.getRegistration(agentId);
    must(['authorized', 'online'].includes(cur.status), 'AGENT_NOT_ACTIVE', `Agent「${cur.agent_id}」当前状态为 ${cur.status}，无法轮换凭证。`, 409);
    const credId = uuid();
    const salt = crypto.randomBytes(16).toString('hex');
    const rawCredential = `wbag_${cur.agent_id}_${crypto.randomBytes(24).toString('hex')}`;
    const credHash = hashCredential(rawCredential, salt);
    const credPrefix = `${rawCredential.slice(0, 14)}…`;
    const epoch = uuid();
    const ts = this.nowIso();
    this.lib.db.prepare(`
      UPDATE ai_agent_registrations
      SET credential_id=?, credential_salt=?, credential_hash=?, credential_prefix=?, auth_epoch=?, updated_at=?
      WHERE agent_id=? AND workspace_id=?
    `).run(credId, salt, credHash, credPrefix, epoch, ts, cur.agent_id, this.wsId());
    this.audit(cur.agent_id, 'credential_rotated', actor.name || 'owner', 'allowed', { credential_id: credId });
    return {
      agent: this.getRegistration(cur.agent_id),
      issued_credential: { agent_id: cur.agent_id, credential_id: credId, agent_credential: rawCredential },
    };
  }

  revokeAgent(actor, agentId, reason = '所有者手动撤销') {
    owner(actor);
    const cur = this.getRegistration(agentId);
    const ts = this.nowIso();
    const epoch = uuid();
    this.lib.db.prepare(`
      UPDATE ai_agent_registrations
      SET status='revoked', credential_hash=NULL, credential_salt=NULL, lease_expires_at=NULL,
          auth_epoch=?, revoked_at=?, updated_at=?
      WHERE agent_id=? AND workspace_id=?
    `).run(epoch, ts, ts, cur.agent_id, this.wsId());
    this.audit(cur.agent_id, 'revoked', actor.name || 'owner', 'revoked', { reason: String(reason || '').slice(0, 200) });
    return this.getRegistration(cur.agent_id);
  }

  listAudit({ limit = 50, agentId = null } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(`
      SELECT id, agent_id, action, actor, outcome, detail_json, at
      FROM ai_agent_registry_audit
      WHERE workspace_id=? AND (? IS NULL OR agent_id=?)
      ORDER BY at DESC LIMIT ?
    `).all(this.wsId(), agentId, agentId, lim);
    return {
      logs: rows.map(r => ({ ...r, detail: JSON.parse(r.detail_json || '{}') })),
    };
  }
}
