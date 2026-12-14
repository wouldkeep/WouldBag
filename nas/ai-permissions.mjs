import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Fault, must, now, owner, sha, uuid } from './core.mjs';

const POLICY_SETTING_KEY = 'aiPermissionCenterV1';

export const BUSINESS_PERMISSION_KEYS = Object.freeze([
  'read',
  'write',
  'propose',
  'package',
  'manage',
  'dispatch',
  'models',
  'deliverables',
  'originals',
]);

export const FULL_BUSINESS_PERMISSIONS = Object.freeze(
  Object.fromEntries(BUSINESS_PERMISSION_KEYS.map(k => [k, true])),
);

export const ALL_MODEL_SCOPES = Object.freeze(['project', 'workspace', 'general']);
export function fullAgentAccess() {
  return { enabled: true, paused: false, fullAccess: true, automaticOperations: true,
    autoInheritExisting: true, autoInheritNew: true, permissions: { ...FULL_BUSINESS_PERMISSIONS },
    modelScopes: [...ALL_MODEL_SCOPES] };
}

export const EMPTY_PERMISSIONS = Object.freeze(
  Object.fromEntries(BUSINESS_PERMISSION_KEYS.map(k => [k, false])),
);

export const HIGH_RISK_ACTIONS = Object.freeze(new Set([
  'permanent_delete',
  'database_overwrite',
  'expand_file_scope',
  'raise_spend_limit',
  'modify_permission_policy',
]));

export const DEFAULT_AGENT_PROFILES = Object.freeze({
  chatgpt: Object.freeze({
    id: 'chatgpt',
    name: 'ChatGPT / WouldBag Plugin',
    enabled: true,
    fullAccess: true,
    paused: false,
    automaticOperations: true,
    autoInheritExisting: true,
    autoInheritNew: true,
    permissions: FULL_BUSINESS_PERMISSIONS,
    modelScopes: ['project', 'workspace', 'general'],
  }),
  codex: Object.freeze({
    id: 'codex',
    name: 'Codex',
    enabled: false,
    fullAccess: false,
    paused: false,
    automaticOperations: false,
    autoInheritExisting: false,
    autoInheritNew: false,
    permissions: EMPTY_PERMISSIONS,
    modelScopes: ['project'],
  }),
  'gemini-antigravity': Object.freeze({
    id: 'gemini-antigravity',
    name: 'Gemini / Antigravity',
    enabled: false,
    fullAccess: false,
    paused: false,
    automaticOperations: false,
    autoInheritExisting: false,
    autoInheritNew: false,
    permissions: EMPTY_PERMISSIONS,
    modelScopes: ['project'],
  }),
  hermes: Object.freeze({
    id: 'hermes',
    name: 'Hermes',
    enabled: false,
    fullAccess: false,
    paused: false,
    automaticOperations: false,
    autoInheritExisting: false,
    autoInheritNew: false,
    permissions: EMPTY_PERMISSIONS,
    modelScopes: ['project'],
  }),
  'local-model': Object.freeze({
    id: 'local-model',
    name: 'Local Model Agent',
    enabled: false,
    fullAccess: false,
    paused: false,
    automaticOperations: false,
    autoInheritExisting: false,
    autoInheritNew: false,
    permissions: EMPTY_PERMISSIONS,
    modelScopes: ['project'],
  }),
  'mcp-external': Object.freeze({
    id: 'mcp-external',
    name: 'External MCP Agent',
    enabled: false,
    fullAccess: false,
    paused: false,
    automaticOperations: false,
    autoInheritExisting: false,
    autoInheritNew: false,
    permissions: EMPTY_PERMISSIONS,
    modelScopes: [],
  }),
});

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizePermissions(input, fallback = EMPTY_PERMISSIONS) {
  const out = {};
  for (const key of BUSINESS_PERMISSION_KEYS) {
    if (input && typeof input[key] === 'boolean') out[key] = input[key];
    else out[key] = fallback[key] === true;
  }
  return out;
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

function cloneDefaultPolicy(context) {
  const agents = {};
  for (const [id, profile] of Object.entries(DEFAULT_AGENT_PROFILES)) {
    agents[id] = {
      ...profile,
      permissions: { ...profile.permissions },
      modelScopes: [...profile.modelScopes],
    };
  }
  return {
    version: 1,
    workspaceId: context.workspaceId,
    generation: context.generation,
    emergencyPaused: false,
    emergencyPauseReason: null,
    emergencyPausedAt: null,
    workspaceDefaults: {
      defaultFullAccess: true,
      grantNewAgents: false,
      grantNewProtectedFiles: false,
      automaticOperations: true,
      autoInheritExisting: true,
      autoInheritNew: true,
      shareSources: true,
      sourceDirectories: [],
      permissions: { ...FULL_BUSINESS_PERMISSIONS },
    },
    agents,
    projectOverrides: {},
    updatedAt: now(),
  };
}

export class AiPermissionCenter {
  constructor(lib) {
    this.lib = lib;
    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS ai_permission_audit (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        action TEXT NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        details TEXT
      );
      CREATE INDEX IF NOT EXISTS ai_permission_audit_ws_at
        ON ai_permission_audit(workspace_id, at DESC, id DESC);
    `);
    this.policy = this.loadPolicy();
  }

  context() {
    return {
      workspaceId: this.lib.setting('workspaceId') || 'uninitialized',
      generation: this.lib.setting('recoveryGeneration') || '0',
    };
  }

  loadPolicy(raw = this.lib.setting(POLICY_SETTING_KEY)) {
    const ctx = this.context();
    this.savedPolicy = raw ?? null;
    if (!raw) return cloneDefaultPolicy(ctx);
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.workspaceId === ctx.workspaceId && parsed?.generation === ctx.generation) {
        return this.hydratePolicy(parsed, ctx);
      }
    } catch { /* fall through to default */ }
    return cloneDefaultPolicy(ctx);
  }

  hydratePolicy(parsed, ctx) {
    const base = cloneDefaultPolicy(ctx);
    base.emergencyPaused = parsed.emergencyPaused === true;
    base.emergencyPauseReason = parsed.emergencyPauseReason ?? null;
    base.emergencyPausedAt = parsed.emergencyPausedAt ?? null;
    if (parsed.workspaceDefaults && typeof parsed.workspaceDefaults === 'object') {
      const wd = parsed.workspaceDefaults;
      base.workspaceDefaults = {
        defaultFullAccess: wd.defaultFullAccess !== false,
        grantNewAgents: wd.grantNewAgents === true,
        grantNewProtectedFiles: wd.grantNewProtectedFiles === true,
        automaticOperations: wd.automaticOperations !== false,
        autoInheritExisting: wd.autoInheritExisting !== false,
        autoInheritNew: wd.autoInheritNew !== false,
        shareSources: wd.shareSources !== false,
        sourceDirectories: Array.isArray(wd.sourceDirectories)
          ? [...new Set(wd.sourceDirectories.filter(p => typeof p === 'string' && isAbsolute(p)))]
          : [],
        permissions: normalizePermissions(wd.permissions, wd.defaultFullAccess === false ? EMPTY_PERMISSIONS : FULL_BUSINESS_PERMISSIONS),
      };
    }
    if (parsed.agents && typeof parsed.agents === 'object') {
      for (const [id, profile] of Object.entries(parsed.agents)) {
        if (!AGENT_ID_RE.test(id) || !profile || typeof profile !== 'object') continue;
        const fallback = base.agents[id] || {
          id,
          name: String(profile.name || id).slice(0, 100),
          enabled: false,
          fullAccess: false,
          paused: false,
          automaticOperations: false,
          autoInheritExisting: false,
          autoInheritNew: false,
          permissions: { ...EMPTY_PERMISSIONS },
          modelScopes: ['project'],
        };
        base.agents[id] = {
          id,
          name: String(profile.name || fallback.name).slice(0, 100),
          enabled: profile.enabled === true,
          fullAccess: profile.fullAccess === true,
          paused: profile.paused === true,
          automaticOperations: profile.automaticOperations === true,
          autoInheritExisting: profile.autoInheritExisting === true,
          autoInheritNew: profile.autoInheritNew === true,
          permissions: normalizePermissions(profile.permissions, profile.fullAccess === true ? FULL_BUSINESS_PERMISSIONS : fallback.permissions),
          modelScopes: Array.isArray(profile.modelScopes)
            ? [...new Set(profile.modelScopes.filter(s => ['project', 'workspace', 'general'].includes(s)))]
            : [...fallback.modelScopes],
        };
      }
    }
    if (parsed.projectOverrides && typeof parsed.projectOverrides === 'object') {
      for (const [projectId, ov] of Object.entries(parsed.projectOverrides)) {
        if (!UUID_RE.test(projectId) || !ov || typeof ov !== 'object') continue;
        base.projectOverrides[projectId] = {
          projectId,
          mode: ['inherit', 'custom', 'restricted', 'excluded'].includes(ov.mode) ? ov.mode : 'custom',
          excluded: ov.excluded === true || ov.mode === 'excluded',
          automaticOperations: typeof ov.automaticOperations === 'boolean' ? ov.automaticOperations : null,
          permissions: ov.permissions ? normalizePermissions(ov.permissions, EMPTY_PERMISSIONS) : null,
          sourceDirectories: Array.isArray(ov.sourceDirectories)
            ? [...new Set(ov.sourceDirectories.filter(p => typeof p === 'string' && isAbsolute(p)))]
            : [],
          agentOverrides: ov.agentOverrides && typeof ov.agentOverrides === 'object' ? ov.agentOverrides : {},
          reason: typeof ov.reason === 'string' ? ov.reason.slice(0, 300) : '',
          updatedAt: ov.updatedAt || now(),
        };
      }
    }
    base.updatedAt = parsed.updatedAt || now();
    return base;
  }

  savePolicy() {
    const ctx = this.context();
    this.policy.workspaceId = ctx.workspaceId;
    this.policy.generation = ctx.generation;
    this.policy.updatedAt = now();
    const raw = JSON.stringify(this.policy);
    this.lib.setSetting(POLICY_SETTING_KEY, raw);
    this.savedPolicy = raw;
  }

  reloadIfContextChanged() {
    const ctx = this.context();
    const raw = this.lib.setting(POLICY_SETTING_KEY) ?? null;
    if (this.savedPolicy !== raw || this.policy.workspaceId !== ctx.workspaceId || this.policy.generation !== ctx.generation) {
      this.policy = this.loadPolicy(raw);
    }
  }

  recordAudit({ actor = 'system', agentId = 'chatgpt', projectId = null, action, decision, reason, details = null }) {
    const ctx = this.context();
    this.lib.db.prepare(
      `INSERT INTO ai_permission_audit(id, workspace_id, at, actor, agent_id, project_id, action, decision, reason, details)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      uuid(),
      ctx.workspaceId,
      now(),
      String(actor).slice(0, 120),
      String(agentId || 'unknown').slice(0, 80),
      projectId ?? null,
      String(action).slice(0, 100),
      String(decision).slice(0, 40),
      String(reason || '').slice(0, 400),
      details ? JSON.stringify(details).slice(0, 4000) : null,
    );
  }

  /**
   * Unified Permission Resolver.
   * Precedence:
   * 1. Emergency global pause
   * 2. High-risk guardrail (owner-only, never auto-approved)
   * 3. Agent identity paused / disabled
   * 4. Project-level explicit exclusion (global or per-agent)
   * 5. Project-level explicit override / restriction
   * 6. Agent profile + Workspace defaults (inheritance)
   * 7. Action capability & authorized directory check
   */
  resolve({
    agentId = 'chatgpt',
    projectId = null,
    action = 'read',
    isOwnerSession = false,
    highRiskConfirmed = false,
    sourcePath = null,
    modelScope = null,
    audit = true,
  } = {}) {
    this.reloadIfContextChanged();
    const normalizedAgent = String(agentId || 'chatgpt').toLowerCase();
    const policy = this.policy;

    const deny = (code, reason, precedence, extra = {}) => {
      if (audit) {
        this.recordAudit({
          actor: isOwnerSession ? 'owner' : `agent:${normalizedAgent}`,
          agentId: normalizedAgent,
          projectId,
          action,
          decision: 'deny',
          reason,
          details: { code, precedence, ...extra },
        });
      }
      return {
        allowed: false,
        decision: 'deny',
        code,
        reason,
        precedence,
        agentId: normalizedAgent,
        projectId,
        action,
        effectivePermissions: { ...EMPTY_PERMISSIONS },
        automaticOperations: false,
        inherited: false,
        sourceDirectories: [],
        ...extra,
      };
    };

    // 1. High-risk guardrail (always requires explicit owner session + confirmation)
    if (HIGH_RISK_ACTIONS.has(action)) {
      if (!isOwnerSession || !highRiskConfirmed) {
        return deny(
          'AI_HIGH_RISK_OWNER_REQUIRED',
          `操作「${action}」属于高风险/不可逆操作，必须由所有者独立授权确认，不能由 AI 默认权限自动执行。`,
          'high_risk_guardrail',
        );
      }
      return {
        allowed: true,
        decision: 'allow',
        code: 'OK',
        reason: '所有者已独立确认高风险操作。',
        precedence: 'owner_explicit',
        agentId: normalizedAgent,
        projectId,
        action,
        effectivePermissions: { ...FULL_BUSINESS_PERMISSIONS },
        automaticOperations: false,
        inherited: false,
        sourceDirectories: [...policy.workspaceDefaults.sourceDirectories],
      };
    }

    // 2. Emergency global pause
    if (policy.emergencyPaused && !isOwnerSession) {
      return deny(
        'AI_EMERGENCY_PAUSED',
        policy.emergencyPauseReason
          ? `全局 AI 访问已紧急暂停：${policy.emergencyPauseReason}`
          : '全局 AI 访问已紧急暂停，所有外部 Agent 操作已被立即拦截。',
        'emergency_pause',
      );
    }

    // 3. Agent identity profile
    const agent = policy.agents[normalizedAgent];
    if (!agent) {
      return deny(
        'AI_AGENT_UNKNOWN',
        `未授权的 Agent 身份「${normalizedAgent}」，请先在 AI 权限中心注册并显式授权。`,
        'agent_identity',
      );
    }
    if (agent.paused) {
      return deny(
        'AI_AGENT_PAUSED',
        `Agent「${agent.name}」的访问权限已被暂停。`,
        'agent_paused',
      );
    }
    if (!agent.enabled) {
      return deny(
        'AI_AGENT_DISABLED',
        `Agent「${agent.name}」尚未获得 WouldBag 授权，不能自动继承其他 Agent（如 ChatGPT）的权限。`,
        'agent_disabled',
      );
    }

    // 4 & 5. Project-level exclusion / override / inheritance
    let effectivePermissions = agent.fullAccess && policy.workspaceDefaults.defaultFullAccess
      ? normalizePermissions(policy.workspaceDefaults.permissions, FULL_BUSINESS_PERMISSIONS)
      : normalizePermissions(agent.permissions, EMPTY_PERMISSIONS);
    let automaticOperations = agent.automaticOperations && (agent.fullAccess ? policy.workspaceDefaults.automaticOperations : true);
    let inherited = true;
    let precedence = 'workspace_default';
    let sourceDirectories = [...policy.workspaceDefaults.sourceDirectories];
    let projectModelAccess = false;

    if (projectId) {
      const ov = policy.projectOverrides[projectId];
      const agentOv = ov?.agentOverrides?.[normalizedAgent];

      if (agentOv?.excluded === true || ov?.excluded === true || ov?.mode === 'excluded') {
        return deny(
          'AI_PROJECT_EXCLUDED',
          `项目 ${projectId} 已单独撤销或禁止 AI 访问授权。`,
          'project_exclusion',
        );
      }

      if (agentOv && typeof agentOv === 'object') {
        inherited = false;
        precedence = 'project_agent_override';
        if (agentOv.permissions) {
          effectivePermissions = normalizePermissions(agentOv.permissions, EMPTY_PERMISSIONS);
        }
        if (typeof agentOv.automaticOperations === 'boolean') {
          automaticOperations = agentOv.automaticOperations;
        }
        projectModelAccess = agentOv.projectModelAccess === true && effectivePermissions.models;
      } else if (ov && (ov.mode === 'custom' || ov.mode === 'restricted')) {
        inherited = false;
        precedence = 'project_override';
        if (ov.permissions) {
          // Intersection for non-full-access agents; direct override for full-access agents
          const projPerms = normalizePermissions(ov.permissions, EMPTY_PERMISSIONS);
          effectivePermissions = agent.fullAccess
            ? projPerms
            : Object.fromEntries(BUSINESS_PERMISSION_KEYS.map(k => [k, effectivePermissions[k] && projPerms[k]]));
        }
        if (typeof ov.automaticOperations === 'boolean') {
          automaticOperations = ov.automaticOperations;
        }
        const projectSources = ov.sourceDirectories || [];
        sourceDirectories = policy.workspaceDefaults.shareSources
          ? [...new Set([...projectSources, ...policy.workspaceDefaults.sourceDirectories])]
          : [...projectSources];
      } else {
        // Inherit workspace/agent defaults
        if (!agent.autoInheritExisting && !agent.autoInheritNew) {
          return deny(
            'AI_PROJECT_NOT_GRANTED',
            `Agent「${agent.name}」未启用项目默认继承，需要为该项目单独授权。`,
            'agent_no_inherit',
          );
        }
        inherited = true;
        precedence = agent.fullAccess ? 'workspace_default_full' : 'agent_default';
      }
    }

    // 6. Action capability check
    if (action === 'source') {
      if (!sourceDirectories.length) {
        return deny(
          'AI_SOURCE_DIR_REQUIRED',
          '未配置已授权的文件源目录。',
          'source_directory',
        );
      }
      if (sourcePath) {
        const resolvedTarget = resolve(sourcePath);
        const permitted = sourceDirectories.some(dir => inside(resolve(dir), resolvedTarget));
        if (!permitted) {
          return deny(
            'AI_SOURCE_OUT_OF_SCOPE',
            '目标文件路径超出已授权目录范围。',
            'source_directory',
            { sourcePath },
          );
        }
      }
    } else if (BUSINESS_PERMISSION_KEYS.includes(action)) {
      if (effectivePermissions[action] !== true) {
        return deny(
          'AI_ACTION_FORBIDDEN',
          `当前权限策略未允许「${agent.name}」执行「${action}」操作。`,
          precedence,
        );
      }
    }

    // 7. Model scope check
    if (modelScope && !agent.modelScopes.includes(modelScope)
        && !(modelScope === 'project' && projectModelAccess)) {
      return deny(
        'AI_MODEL_SCOPE_FORBIDDEN',
        `Agent「${agent.name}」未被授权使用「${modelScope}」范围的模型调用。`,
        'model_scope',
      );
    }

    const allowResult = {
      allowed: true,
      decision: 'allow',
      code: 'OK',
      reason: inherited ? '继承工作区默认授权。' : '通过项目/Agent 授权策略校验。',
      precedence,
      agentId: normalizedAgent,
      projectId,
      action,
      effectivePermissions,
      automaticOperations,
      inherited,
      sourceDirectories,
    };
    if (audit) {
      this.recordAudit({
        actor: isOwnerSession ? 'owner' : `agent:${normalizedAgent}`,
        agentId: normalizedAgent,
        projectId,
        action,
        decision: 'allow',
        reason: allowResult.reason,
        details: { precedence, inherited },
      });
    }
    return allowResult;
  }

  assertAllowed(params) {
    const result = this.resolve(params);
    if (!result.allowed) {
      throw new Fault(result.code, result.reason, 403, {
        agentId: result.agentId,
        projectId: result.projectId,
        action: result.action,
        precedence: result.precedence,
      });
    }
    return result;
  }

  getStatus(actor, { agentId = null, projectId = null } = {}) {
    this.reloadIfContextChanged();
    const isOwner = actor?.role === 'owner';
    const summary = {
      version: this.policy.version,
      workspaceId: this.policy.workspaceId,
      generation: this.policy.generation,
      emergencyPaused: this.policy.emergencyPaused,
      emergencyPauseReason: this.policy.emergencyPauseReason,
      emergencyPausedAt: this.policy.emergencyPausedAt,
      workspaceDefaults: structuredClone(this.policy.workspaceDefaults),
      agents: Object.values(this.policy.agents).map(a => structuredClone(a)),
      projectOverrides: Object.values(this.policy.projectOverrides).map(o => structuredClone(o)),
      highRiskActions: [...HIGH_RISK_ACTIONS],
      updatedAt: this.policy.updatedAt,
      canModifyPolicy: isOwner,
      ...(isOwner ? { inheritanceRevision: sha(JSON.stringify(this.policy)) } : {}),
    };
    if (agentId || projectId) {
      summary.resolved = this.resolve({
        agentId: agentId || 'chatgpt',
        projectId,
        action: 'read',
        isOwnerSession: false,
        audit: false,
      });
    }
    return summary;
  }

  updateWorkspaceDefaults(actor, patch = {}) {
    owner(actor);
    this.reloadIfContextChanged();
    const wd = this.policy.workspaceDefaults;
    if (typeof patch.defaultFullAccess === 'boolean') {
      wd.defaultFullAccess = patch.defaultFullAccess;
      if (patch.defaultFullAccess && !patch.permissions) {
        wd.permissions = { ...FULL_BUSINESS_PERMISSIONS };
      }
    }
    if (typeof patch.automaticOperations === 'boolean') wd.automaticOperations = patch.automaticOperations;
    if (typeof patch.autoInheritExisting === 'boolean') wd.autoInheritExisting = patch.autoInheritExisting;
    if (typeof patch.autoInheritNew === 'boolean') wd.autoInheritNew = patch.autoInheritNew;
    if (typeof patch.grantNewAgents === 'boolean') wd.grantNewAgents = patch.grantNewAgents;
    if (typeof patch.grantNewProtectedFiles === 'boolean') wd.grantNewProtectedFiles = patch.grantNewProtectedFiles;
    if (typeof patch.shareSources === 'boolean') wd.shareSources = patch.shareSources;
    if (patch.permissions && typeof patch.permissions === 'object') {
      wd.permissions = normalizePermissions(patch.permissions, wd.permissions);
    }
    if (Array.isArray(patch.sourceDirectories)) {
      must(
        patch.sourceDirectories.every(p => typeof p === 'string' && isAbsolute(p)),
        'AI_PERMISSION_SOURCE',
        '授权源目录必须为绝对路径。',
      );
      wd.sourceDirectories = [...new Set(patch.sourceDirectories)];
    }
    // Keep chatgpt profile aligned with workspace default toggle when explicitly changed
    if (typeof patch.defaultFullAccess === 'boolean' && this.policy.agents.chatgpt) {
      this.policy.agents.chatgpt.fullAccess = patch.defaultFullAccess;
      this.policy.agents.chatgpt.enabled = patch.defaultFullAccess ? true : this.policy.agents.chatgpt.enabled;
      if (patch.defaultFullAccess) {
        this.policy.agents.chatgpt.permissions = { ...FULL_BUSINESS_PERMISSIONS };
      }
    }
    if (typeof patch.automaticOperations === 'boolean' && this.policy.agents.chatgpt) {
      this.policy.agents.chatgpt.automaticOperations = patch.automaticOperations;
    }
    if (typeof patch.autoInheritExisting === 'boolean' && this.policy.agents.chatgpt) {
      this.policy.agents.chatgpt.autoInheritExisting = patch.autoInheritExisting;
    }
    if (typeof patch.autoInheritNew === 'boolean' && this.policy.agents.chatgpt) {
      this.policy.agents.chatgpt.autoInheritNew = patch.autoInheritNew;
    }
    this.savePolicy();
    this.recordAudit({
      actor: actor.id || 'owner',
      agentId: 'workspace',
      action: 'update_workspace_defaults',
      decision: 'policy_updated',
      reason: '所有者更新了工作区默认 AI 权限策略。',
      details: patch,
    });
    return this.getStatus(actor);
  }

  updateAgentPolicy(actor, agentId, patch = {}, { resetProjectOverrides = false } = {}) {
    owner(actor);
    this.reloadIfContextChanged();
    const id = String(agentId || '').toLowerCase();
    must(AGENT_ID_RE.test(id), 'AI_AGENT_ID', 'Agent 标识格式无效（仅允许小写字母、数字、短横线、下划线）。');
    const existing = this.policy.agents[id] || {
      id,
      name: String(patch.name || id).slice(0, 100),
      enabled: false,
      fullAccess: false,
      paused: false,
      automaticOperations: false,
      autoInheritExisting: false,
      autoInheritNew: false,
      permissions: { ...EMPTY_PERMISSIONS },
      modelScopes: ['project'],
    };
    const next = { ...existing };
    if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim().slice(0, 100);
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.fullAccess === 'boolean') {
      next.fullAccess = patch.fullAccess;
      if (patch.fullAccess && !patch.permissions) next.permissions = { ...FULL_BUSINESS_PERMISSIONS };
    }
    if (typeof patch.paused === 'boolean') next.paused = patch.paused;
    if (typeof patch.automaticOperations === 'boolean') next.automaticOperations = patch.automaticOperations;
    if (typeof patch.autoInheritExisting === 'boolean') next.autoInheritExisting = patch.autoInheritExisting;
    if (typeof patch.autoInheritNew === 'boolean') next.autoInheritNew = patch.autoInheritNew;
    if (patch.permissions && typeof patch.permissions === 'object') {
      next.permissions = normalizePermissions(patch.permissions, next.permissions);
    }
    if (Array.isArray(patch.modelScopes)) {
      next.modelScopes = [...new Set(patch.modelScopes.filter(s => ['project', 'workspace', 'general'].includes(s)))];
    }
    this.policy.agents[id] = next;
    let resetCount = 0;
    if (resetProjectOverrides) {
      for (const [projectId, project] of Object.entries(this.policy.projectOverrides)) {
        const override = project.agentOverrides?.[id];
        if (!override || override.excluded || project.excluded || project.mode === 'excluded') continue;
        delete project.agentOverrides[id];
        if (project.mode === 'inherit' && !Object.keys(project.agentOverrides).length) {
          delete this.policy.projectOverrides[projectId];
        } else {
          project.updatedAt = now();
        }
        resetCount++;
      }
    }
    this.savePolicy();
    this.recordAudit({
      actor: actor.id || 'owner',
      agentId: id,
      action: 'update_agent_policy',
      decision: 'policy_updated',
      reason: `所有者更新了 Agent「${next.name}」的权限配置。`,
      details: resetProjectOverrides ? { ...patch, resetProjectOverrides: resetCount } : patch,
    });
    return structuredClone(next);
  }

  applyWorkspaceAccess(actor, identities, projectIds) {
    owner(actor);
    this.reloadIfContextChanged();
    Object.assign(this.policy.workspaceDefaults, {
      defaultFullAccess: true, automaticOperations: true, autoInheritExisting: true, autoInheritNew: true,
      grantNewAgents: true, grantNewProtectedFiles: true, permissions: { ...FULL_BUSINESS_PERMISSIONS },
    });
    for (const [id, name] of identities) {
      must(AGENT_ID_RE.test(id) && id !== 'owner' && !Object.hasOwn(Object.prototype, id),
        'AI_AGENT_ID', '此标识保留给系统使用。');
      this.policy.agents[id] = { id, name, ...fullAgentAccess() };
    }
    for (const projectId of projectIds) {
      const exception = this.policy.projectOverrides[projectId];
      if (!exception) continue;
      // A project-specific directory stays with its project.
      if (exception.sourceDirectories?.length) Object.assign(exception, {
        mode: 'custom', excluded: false, permissions: { ...FULL_BUSINESS_PERMISSIONS },
        automaticOperations: true, agentOverrides: {}, reason: '保留项目源目录', updatedAt: now(),
      });
      else delete this.policy.projectOverrides[projectId];
    }
    this.savePolicy();
    this.recordAudit({actor:actor.id, agentId:'workspace', action:'apply_workspace_access',
      decision:'policy_updated', reason:'所有者为现有项目和已登记身份启用完整业务授权。',
      details:{agentCount:identities.size,projectCount:projectIds.length}});
  }

  inheritGrantedBusinessPermissions(actor, { confirmed, revision } = {}) {
    owner(actor);
    must(confirmed === true, 'AI_DEFAULTS_CONFIRMATION', '请确认已有和新建项目使用身份默认权限。');
    try {
      return this.lib.transaction(() => {
        this.reloadIfContextChanged();
        const before = JSON.stringify(this.policy);
        must(revision === sha(before), 'AI_POLICY_CHANGED', '授权已变化，请刷新权限中心后重试。', 409);
        const defaults = this.policy.workspaceDefaults;
        Object.assign(defaults, { automaticOperations: true, autoInheritExisting: true, autoInheritNew: true });
        const promoted = [];
        for (const [projectId, project] of Object.entries(this.policy.projectOverrides)) {
          if (project.excluded || project.mode !== 'inherit') continue;
          for (const [id, exception] of Object.entries(project.agentOverrides || {})) {
            const agent = this.policy.agents[id];
            if (!agent?.enabled || agent.paused || exception.excluded || !exception.permissions ||
                !BUSINESS_PERMISSION_KEYS.some(key => exception.permissions[key] === true)) continue;
            // An existing full-access identity already tracks the workspace capability switches.
            if (!agent.fullAccess) {
              for (const key of BUSINESS_PERMISSION_KEYS) {
                if (exception.permissions[key] === true) agent.permissions[key] = true;
              }
            }
            if (exception.projectModelAccess === true && exception.permissions.models && !agent.modelScopes.includes('project')) {
              agent.modelScopes.push('project');
            }
            delete project.agentOverrides[id];
            promoted.push({ projectId, agentId: id });
          }
          if (!Object.keys(project.agentOverrides || {}).length) delete this.policy.projectOverrides[projectId];
        }
        for (const agent of Object.values(this.policy.agents)) {
          if (agent.enabled && !agent.paused &&
              (agent.fullAccess || BUSINESS_PERMISSION_KEYS.some(key => agent.permissions[key] === true))) {
            Object.assign(agent, { autoInheritExisting: true, autoInheritNew: true, automaticOperations: true });
          }
        }
        const changed = before !== JSON.stringify(this.policy);
        if (changed) {
          this.savePolicy();
          this.recordAudit({ actor: actor.id || 'owner', agentId: 'workspace', action: 'inherit_granted_business_permissions',
            decision: 'policy_updated', reason: '所有者已将现有身份获授的业务能力设为项目默认。', details: { promoted } });
        }
        return { changed, promoted };
      });
    } catch (error) {
      this.policy = this.loadPolicy();
      throw error;
    }
  }

  enableCodexProjectDefaults(actor, confirmed) {
    owner(actor);
    must(confirmed === true, 'AI_DEFAULTS_CONFIRMATION', '请确认将 Codex 默认权限应用于现有及未来项目。');
    this.reloadIfContextChanged();
    const current = this.policy.agents.codex;
    return this.updateAgentPolicy(actor, 'codex', {
      enabled: true, fullAccess: false, automaticOperations: true,
      autoInheritExisting: true, autoInheritNew: true,
      permissions: FULL_BUSINESS_PERMISSIONS,
      modelScopes: [...(current?.modelScopes || []), 'project'],
    }, { resetProjectOverrides: true });
  }

  pauseAgent(actor, agentId, reason = '') {
    owner(actor);
    const updated = this.updateAgentPolicy(actor, agentId, { paused: true });
    this.recordAudit({
      actor: actor.id || 'owner',
      agentId,
      action: 'pause_agent',
      decision: 'policy_updated',
      reason: reason || `已暂停 Agent「${updated.name}」的访问权限。`,
    });
    return updated;
  }

  resumeAgent(actor, agentId) {
    owner(actor);
    const updated = this.updateAgentPolicy(actor, agentId, { paused: false });
    this.recordAudit({
      actor: actor.id || 'owner',
      agentId,
      action: 'resume_agent',
      decision: 'policy_updated',
      reason: `已恢复 Agent「${updated.name}」的访问权限。`,
    });
    return updated;
  }

  revokeAgent(actor, agentId, reason = '') {
    owner(actor);
    const updated = this.updateAgentPolicy(actor, agentId, {
      enabled: false,
      fullAccess: false,
      paused: true,
      automaticOperations: false,
      autoInheritExisting: false,
      autoInheritNew: false,
      permissions: { ...EMPTY_PERMISSIONS },
      modelScopes: [],
    });
    this.recordAudit({
      actor: actor.id || 'owner',
      agentId,
      action: 'revoke_agent',
      decision: 'policy_updated',
      reason: reason || `所有者一键撤销了 Agent「${updated.name}」的全部权限。`,
    });
    return updated;
  }

  setEmergencyPause(actor, paused, reason = '') {
    owner(actor);
    this.reloadIfContextChanged();
    const stateChanged = this.policy.emergencyPaused !== (paused === true);
    this.policy.emergencyPaused = paused === true;
    this.policy.emergencyPauseReason = paused ? String(reason || '所有者触发紧急暂停').slice(0, 300) : null;
    this.policy.emergencyPausedAt = paused ? now() : null;
    this.lib.transaction(() => {
      this.savePolicy();
      const raw = this.lib.setting('aiHostAccessPolicyV1');
      if (raw && stateChanged) {
        let host;
        try { host = JSON.parse(raw); } catch { return; }
        if (host.workspaceId === this.lib.setting('workspaceId') && host.recoveryGeneration === this.lib.setting('recoveryGeneration')) {
          this.lib.setSetting('aiHostAccessPolicyV1', JSON.stringify({ ...host, revision: uuid() }));
        }
      }
    });
    this.recordAudit({
      actor: actor.id || 'owner',
      agentId: 'all',
      action: paused ? 'emergency_pause' : 'emergency_resume',
      decision: 'policy_updated',
      reason: paused ? this.policy.emergencyPauseReason : '所有者解除了全局紧急暂停。',
    });
    return {
      emergencyPaused: this.policy.emergencyPaused,
      emergencyPauseReason: this.policy.emergencyPauseReason,
      emergencyPausedAt: this.policy.emergencyPausedAt,
    };
  }

  getProjectAgentPolicy(actor, projectId, agentId) {
    owner(actor);
    this.reloadIfContextChanged();
    must(UUID_RE.test(projectId), 'AI_PROJECT_ID', '请选择有效的项目。');
    const record = this.lib.get(actor, projectId);
    must(record.kind === 'project' && !record.deletedAt, 'AI_PROJECT_ID', '请选择有效的项目。');
    must(Object.hasOwn(this.policy.agents, agentId) && agentId !== 'owner',
      'AI_AGENT_UNKNOWN', '请选择已注册的 Agent。', 404);

    const project = this.policy.projectOverrides[projectId];
    const override = project?.agentOverrides?.[agentId] ?? null;
    // Inspect the full capability map without requiring any one permission.
    const resolved = this.resolve({ agentId, projectId, action: null, audit: false });
    const permissions = normalizePermissions(override?.permissions, resolved.effectivePermissions);
    const automaticOperations = override?.automaticOperations ?? resolved.automaticOperations;
    const blockedReason = resolved.allowed || resolved.code === 'AI_PROJECT_NOT_GRANTED' ? null : resolved.reason;
    const revision = sha(JSON.stringify([
      this.policy.workspaceId, this.policy.generation, project?.mode, override,
      permissions, automaticOperations, blockedReason,
    ]));
    return { projectId, agentId, permissions, automaticOperations, blockedReason, revision };
  }

  setProjectAgentPolicy(actor, projectId, agentId, patch = {}) {
    const current = this.getProjectAgentPolicy(actor, projectId, agentId);
    must(!current.blockedReason, 'AI_PROJECT_AGENT_POLICY_BLOCKED', current.blockedReason, 409);
    must(patch.revision === current.revision, 'AI_PROJECT_AGENT_POLICY_CHANGED',
      '权限已更新，请重新载入后再保存。', 409);
    must(typeof patch.automaticOperations === 'boolean' && patch.permissions
      && BUSINESS_PERMISSION_KEYS.every(key => typeof patch.permissions[key] === 'boolean'),
    'AI_PROJECT_AGENT_POLICY_INVALID', '请提供完整的项目 Agent 权限设置。');

    this.setProjectOverride(actor, projectId, {
      mode: this.policy.projectOverrides[projectId]?.mode ?? 'inherit',
      agentOverrides: {
        [agentId]: {
          permissions: normalizePermissions(patch.permissions, EMPTY_PERMISSIONS),
          automaticOperations: patch.automaticOperations,
          projectModelAccess: patch.permissions.models,
        },
      },
    }, agentId);
    return this.getProjectAgentPolicy(actor, projectId, agentId);
  }

  setProjectOverride(actor, projectId, override = {}, auditAgentId = 'workspace') {
    owner(actor);
    this.reloadIfContextChanged();
    must(typeof projectId === 'string' && UUID_RE.test(projectId), 'AI_PROJECT_ID', '项目 ID 格式无效。');
    const mode = override.mode || (override.excluded ? 'excluded' : 'custom');
    must(['inherit', 'custom', 'restricted', 'excluded'].includes(mode), 'AI_OVERRIDE_MODE', '无效的项目权限覆盖模式。');
    if (mode === 'inherit' && !override.agentOverrides) {
      delete this.policy.projectOverrides[projectId];
    } else {
      const prior = this.policy.projectOverrides[projectId] || {};
      this.policy.projectOverrides[projectId] = {
        projectId,
        mode,
        excluded: mode === 'excluded' || override.excluded === true,
        automaticOperations: typeof override.automaticOperations === 'boolean'
          ? override.automaticOperations
          : (prior.automaticOperations ?? null),
        permissions: override.permissions
          ? normalizePermissions(override.permissions, EMPTY_PERMISSIONS)
          : (mode === 'excluded' ? { ...EMPTY_PERMISSIONS } : (prior.permissions ?? null)),
        sourceDirectories: Array.isArray(override.sourceDirectories)
          ? [...new Set(override.sourceDirectories.filter(p => typeof p === 'string' && isAbsolute(p)))]
          : (prior.sourceDirectories ?? []),
        agentOverrides: override.agentOverrides && typeof override.agentOverrides === 'object'
          ? { ...(prior.agentOverrides || {}), ...override.agentOverrides }
          : (prior.agentOverrides || {}),
        reason: typeof override.reason === 'string' ? override.reason.slice(0, 300) : (prior.reason || ''),
        updatedAt: now(),
      };
    }
    this.savePolicy();
    this.recordAudit({
      actor: actor.id || 'owner',
      agentId: auditAgentId,
      projectId,
      action: 'set_project_override',
      decision: 'policy_updated',
      reason: auditAgentId === 'workspace'
        ? `项目权限例外已更新为「${mode}」${override.reason ? '：' + override.reason : ''}。`
        : `已更新 ${auditAgentId} 在此项目的权限。`,
      details: override,
    });
    return this.policy.projectOverrides[projectId] ?? { projectId, mode: 'inherit', excluded: false };
  }

  listAuditLogs(actor, { limit = 50, agentId = null, projectId = null, decision = null } = {}) {
    owner(actor);
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(
      `SELECT id, at, actor, agent_id AS agentId, project_id AS projectId, action, decision, reason, details
       FROM ai_permission_audit
       WHERE workspace_id = ?
         AND (? IS NULL OR agent_id = ?)
         AND (? IS NULL OR project_id = ?)
         AND (? IS NULL OR decision = ?)
       ORDER BY at DESC, id DESC
       LIMIT ?`,
    ).all(this.context().workspaceId, agentId, agentId, projectId, projectId, decision, decision, lim);
    return rows.map(r => ({ ...r, details: r.details ? JSON.parse(r.details) : null }));
  }

  /**
   * Synchronize legacy McpImport state into AiPermissionCenter (non-destructive).
   */
  syncFromMcpImport(mcpImport) {
    if (!mcpImport) return;
    this.reloadIfContextChanged();
    const dp = mcpImport.defaultPolicy || {};
    if (Array.isArray(dp.sourceDirectories) && dp.sourceDirectories.length) {
      this.policy.workspaceDefaults.sourceDirectories = [
        ...new Set([...this.policy.workspaceDefaults.sourceDirectories, ...dp.sourceDirectories]),
      ];
    } else if (dp.sourceDirectory) {
      this.policy.workspaceDefaults.sourceDirectories = [
        ...new Set([...this.policy.workspaceDefaults.sourceDirectories, dp.sourceDirectory]),
      ];
    }
    for (const excludedId of mcpImport.excludedProjects || []) {
      if (!this.policy.projectOverrides[excludedId]) {
        this.policy.projectOverrides[excludedId] = {
          projectId: excludedId,
          mode: 'excluded',
          excluded: true,
          automaticOperations: false,
          permissions: { ...EMPTY_PERMISSIONS },
          sourceDirectories: [],
          agentOverrides: {},
          reason: '从 MCP 项目排除列表同步',
          updatedAt: now(),
        };
      }
    }
    this.savePolicy();
  }
}
