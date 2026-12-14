import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import { must, now, owner, uuid } from './core.mjs';
import { atomicJSON, checkedPath } from './local-storage.mjs';
import { connectionPath } from './mcp-import-connection.mjs';
import { runMcpProjectAction } from './mcp-project.mjs';
import { projectSourceDirectories } from './mcp-common-tools.mjs';
import { assertPlainDirectory, readConfinedFile } from './safe-object.mjs';
import { AiPermissionCenter, FULL_BUSINESS_PERMISSIONS } from './ai-permissions.mjs';
import { dataImportExtensions, dataImportMime } from './web/import-data-formats.mjs';

const settingKey = 'nativeMcpImport';
const projectsSettingKey = 'nativeMcpProjectGrants';
const fullPermissions = Object.freeze({ ...FULL_BUSINESS_PERMISSIONS });
const maxBytes = 2 * 1024 ** 3;
const AGENT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SCOPED_TOKEN_DEFAULT_TTL_MS = 60 * 60 * 1000;
const SCOPED_TOKEN_MIN_TTL_MS = 5 * 60 * 1000;
const SCOPED_TOKEN_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const EXTERNAL_TASK_TOKEN_IDLE_MS = 30 * 60_000;
const EXTERNAL_TASK_TOKEN_LIMIT_MS = 4 * 60 * 60_000;

function normalizeTokenScope(input = {}) {
  const rawPerms = input?.permissions && typeof input.permissions === 'object' ? input.permissions : {};
  const permissions = {
    read: rawPerms.read !== false,
    originals: rawPerms.originals !== false,
    write: rawPerms.write === true,
    propose: false,
    package: false,
    manage: false,
    dispatch: false,
    models: false,
    deliverables: false,
  };
  const allowedWorkspaceActions = ['read', 'search', 'project-plan'];
  if (permissions.write) allowedWorkspaceActions.push('create-note');
  const allowedHubActions = permissions.originals ? ['inspect-original', 'read-original'] : [];
  const allowedRecordIds = Array.isArray(input?.allowedRecordIds)
    ? [...new Set(input.allowedRecordIds.map(x => String(x || '').trim().toLowerCase()).filter(Boolean))]
    : [];
  for (const rid of allowedRecordIds) {
    must(/^[a-f0-9-]{36}$/.test(rid), 'AI_TOKEN_SCOPE_INVALID', '限定原件条目 ID 格式无效。');
  }
  return {
    mode: 'scoped_project_acceptance',
    permissions,
    allowedWorkspaceActions,
    allowedHubActions,
    allowedRecordIds,
    allowImports: false,
    allowWorkerRoutes: false,
    automaticOperations: false,
    inheritBroaderGrant: false,
  };
}

function applyTokenScopeToGrant(grant, tokenScope) {
  if (!tokenScope) return grant;
  const basePerms = grant.permissions || {};
  const capped = {};
  for (const key of Object.keys(fullPermissions)) {
    capped[key] = Boolean(basePerms[key]) && Boolean(tokenScope.permissions?.[key]);
  }
  return {
    ...grant,
    permissions: capped,
    automaticOperations: false,
    sourceDirectory: null,
    sourceDirectories: [],
    inherited: false,
    scopedToken: true,
  };
}
const extensions = new Set(['.pdf', '.txt', '.md', '.markdown', '.docx', '.xlsx', '.csv', '.pptx', '.epub',
  '.zip', '.rar', '.7z', '.mph', '.stl', '.opju', '.png', '.jpg', '.jpeg', '.webp', ...dataImportExtensions]);
const mimeTypes = { '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown',
  '.csv': 'text/csv', '.zip': 'application/zip', '.webp': 'image/webp' };

function runFileWorker(operation, root, name, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./mcp-import-worker.mjs', import.meta.url), { workerData: { operation, root, name, options } });
    worker.once('message', ({ result, error }) => error ? reject(Object.assign(Error(error), { code: error })) : resolve(result));
    worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(Error('文件处理提前停止。')); });
  });
}

function checkedName(name) {
  must(typeof name === 'string' && name.length > 0 && name.length <= 220 && name === name.trim() &&
    !/[<>:"/\\|?*\u0000-\u001f]/.test(name) && !name.startsWith('.') &&
    !/^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i.test(name), 'MCP_IMPORT_NAME', '请使用待导入目录中的文件名。');
  must(extensions.has(extname(name).toLowerCase()), 'MCP_IMPORT_FORMAT', '此文件类型不支持通过 MCP 入库。');
}

export class McpImport {
  constructor(lib, bootstrap, options = {}) {
    this.lib = lib;
    this.bootstrap = bootstrap;
    this.permissionCenter = options.permissionCenter || new AiPermissionCenter(lib);
    this.hubHandler = options.hubHandler || null;
    this.defaultFullAccessOnFresh = options.defaultFullAccessOnFresh === true;
    this.oneShotTokens = new Map();
    this.lib.db.exec(`CREATE TABLE IF NOT EXISTS mcp_import_batches (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, generation TEXT NOT NULL, project_id TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS mcp_import_batches_project
        ON mcp_import_batches(workspace_id, project_id, created_at, id);
      CREATE TABLE IF NOT EXISTS ai_agent_tokens (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        label TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        expires_at TEXT,
        scope_json TEXT
      );
      CREATE INDEX IF NOT EXISTS ai_agent_tokens_ws_agent
        ON ai_agent_tokens(workspace_id, agent_id, revoked);`);
    const tokenCols = new Set(this.lib.db.prepare('PRAGMA table_info(ai_agent_tokens)').all().map(column => column.name));
    if (!tokenCols.has('project_id')) this.lib.db.exec('ALTER TABLE ai_agent_tokens ADD COLUMN project_id TEXT');
    if (!tokenCols.has('expires_at')) this.lib.db.exec('ALTER TABLE ai_agent_tokens ADD COLUMN expires_at TEXT');
    if (!tokenCols.has('scope_json')) this.lib.db.exec('ALTER TABLE ai_agent_tokens ADD COLUMN scope_json TEXT');
    this.grants = new Map();
    this.defaultPolicy = {enabled:false,automaticOperations:false};
    this.excludedProjects = new Set();
    this.connection = null;
    this.busy = false;
  }

  context() {
    return { workspaceId: this.lib.setting('workspaceId'), generation: this.lib.setting('recoveryGeneration') };
  }

  activeProject(actor, id) {
    owner(actor);
    const project = this.lib.get(actor, id);
    must(project.kind === 'project' && !project.deletedAt, 'MCP_IMPORT_PROJECT', '请选择仍在使用的项目。', 409);
    return project;
  }

  attach(port, getActor, locations = {}) {
    this.port = port;
    this.getActor = getActor;
    this.locations = locations;
    try {
      const stored = this.lib.setting(projectsSettingKey);
      const saved = JSON.parse(stored ?? this.lib.setting(settingKey) ?? 'null');
      const context = this.context();
      if (saved?.workspaceId === context.workspaceId && saved.generation === context.generation) {
        const actor = getActor();
        this.defaultPolicy = {
          enabled:saved.defaultPolicy?.enabled===true,
          automaticOperations:saved.defaultPolicy?.automaticOperations===true,
          ...(Array.isArray(saved.defaultPolicy?.sourceDirectories)?{sourceDirectories:saved.defaultPolicy.sourceDirectories}:{}),
          ...(saved.defaultPolicy?.shareSources===true?{shareSources:true}:{}),
          ...(typeof saved.defaultPolicy?.sourceDirectory==='string'&&saved.defaultPolicy.sourceDirectory?
            {sourceDirectory:saved.defaultPolicy.sourceDirectory}:{}),
        };
        this.excludedProjects = new Set((Array.isArray(saved.excludedProjectIds)?saved.excludedProjectIds:[])
          .filter(id=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)));
        const entries = stored == null ? [saved] : saved.projects;
        for (const item of Array.isArray(entries) ? entries : []) {
          if(this.excludedProjects.has(item?.projectId))continue;
          try {
            const grant = this.makeGrant(actor, item.projectId, item.permissions, item.sourceDirectory, {
              restore: true, automaticOperations: item.automaticOperations, sourceDirectories:item.sourceDirectories,
            });
            this.inbox(grant.projectId);
            this.grants.set(grant.projectId, grant);
          } catch { /* A removed project cannot invalidate other grants. */ }
        }
        if (this.grants.size||this.defaultPolicy.enabled) this.openConnection();
      } else if (this.defaultFullAccessOnFresh) {
        const pc = this.permissionCenter;
        pc.reloadIfContextChanged();
        if (!pc.policy.emergencyPaused && pc.policy.workspaceDefaults.defaultFullAccess && pc.policy.agents.chatgpt?.enabled) {
          this.defaultPolicy = {
            enabled: true,
            automaticOperations: pc.policy.workspaceDefaults.automaticOperations !== false,
            shareSources: pc.policy.workspaceDefaults.shareSources !== false,
            ...(pc.policy.workspaceDefaults.sourceDirectories?.length
              ? {
                sourceDirectory: pc.policy.workspaceDefaults.sourceDirectories[0],
                sourceDirectories: [...pc.policy.workspaceDefaults.sourceDirectories],
              } : {}),
          };
          this.openConnection();
        }
      }
      this.permissionCenter.syncFromMcpImport(this);
    } catch { this.disconnect(); }
  }

  isExcluded(projectId) {
    return this.excludedProjects.has(projectId) ||
      this.permissionCenter.policy.projectOverrides?.[projectId]?.excluded === true;
  }

  grantFor(projectId, project, agentId = 'chatgpt') {
    const pc = this.permissionCenter;
    pc.reloadIfContextChanged();
    if (pc.policy.emergencyPaused) return undefined;
    const agent = pc.policy.agents?.[agentId];
    if (agent && (agent.paused || !agent.enabled)) return undefined;
    if (this.isExcluded(projectId)) return undefined;
    const pcOverride = pc.policy.projectOverrides?.[projectId];
    const projectAgentOverride = pcOverride?.agentOverrides?.[agentId];
    const individual = this.grants.get(projectId);
    if (projectAgentOverride) {
      const resolved = pc.resolve({ agentId, projectId, action: 'read' });
      if (!resolved.allowed) return undefined;
      return {
        ...this.context(),
        projectId,
        permissions: resolved.effectivePermissions,
        automaticOperations: resolved.automaticOperations === true,
        inherited: false,
      };
    }
    if (pcOverride && (pcOverride.mode === 'custom' || pcOverride.mode === 'restricted')) {
      const baseSources = [...new Set([
        ...(pcOverride.sourceDirectories || []),
        ...(individual ? projectSourceDirectories(individual) : []),
        ...(this.defaultPolicy.shareSources ? projectSourceDirectories(this.defaultPolicy) : []),
      ])];
      return {
        ...this.context(),
        projectId,
        permissions: pcOverride.permissions || (individual?.permissions ?? fullPermissions),
        ...(baseSources.length ? { sourceDirectory: baseSources[0], sourceDirectories: baseSources } : {}),
        automaticOperations: typeof pcOverride.automaticOperations === 'boolean'
          ? pcOverride.automaticOperations
          : (individual?.automaticOperations === true),
        inherited: false,
      };
    }
    if(individual&&this.defaultPolicy.enabled&&this.defaultPolicy.shareSources){
      const individualSources=projectSourceDirectories(individual);
      const sourceDirectories=[...new Set([...individualSources,...projectSourceDirectories(this.defaultPolicy)])];
      return {...individual,individualSources,sourceDirectory:sourceDirectories[0],sourceDirectories};
    }
    if (individual||!this.defaultPolicy.enabled||typeof projectId!=='string'||!/^[0-9a-f-]{36}$/i.test(projectId)) return individual;
    if (!project) {
      try { project=this.lib.raw(projectId); }
      catch (error) { if(error.code==='NOT_FOUND')return undefined;throw error; }
    }
    if (project.kind!=='project'||project.deletedAt) return undefined;
    const {sourceDirectory,automaticOperations}=this.defaultPolicy;
    const effectivePerms = agent?.fullAccess && pc.policy.workspaceDefaults.defaultFullAccess
      ? pc.policy.workspaceDefaults.permissions
      : (agent?.permissions || fullPermissions);
    return {...this.context(),projectId,permissions:effectivePerms,sourceDirectory,sourceDirectories:projectSourceDirectories(this.defaultPolicy),automaticOperations,inherited:true};
  }

  firstGrant(actor) {
    const individual=this.grants.values().next().value;
    if(individual||!this.defaultPolicy.enabled)return individual;
    for(const project of this.lib.search(actor,{kind:'project'})){
      const grant=this.grantFor(project.id,project);
      if(grant)return grant;
    }
    return undefined;
  }

  inbox(projectId) {
    let folder = this.bootstrap;
    assertPlainDirectory(folder);
    for (const part of ['mcp-inbox', projectId]) {
      folder = join(folder, part);
      mkdirSync(folder, { recursive: true });
      assertPlainDirectory(folder);
    }
    return folder;
  }

  status(actor, projectId) {
    owner(actor);
    const grant = projectId === undefined ? this.firstGrant(actor) : this.grantFor(projectId);
    return { defaultPolicy:{...this.defaultPolicy},excluded:this.isExcluded(projectId),
      ...(grant?{enabled:true,...this.projectGrantInfo(grant)}:{enabled:false}) };
  }

  projectGrantInfo(grant) {
    const sourceDirectories=projectSourceDirectories(grant);
    const p = grant.permissions || {};
    const permissions = {
      read: p.read === true,
      write: p.write === true,
      propose: p.propose === true,
      ...(p.package === true ? { package: true } : {}),
      ...(p.manage === true ? { manage: true } : {}),
    };
    return {projectId:grant.projectId,inbox:this.inbox(grant.projectId),permissions,
      ...(grant.individualSources?{individualSources:grant.individualSources}:{}),
      ...(sourceDirectories.length?{sourceDirectory:sourceDirectories[0],sourceDirectories}:{}),
      ...(grant.automaticOperations?{automaticOperations:true}:{}),
      ...(grant.inherited?{inherited:true}:{})};
  }

  makeGrant(actor, projectId, permissions, sourceDirectory, {restore=false,automaticOperations,sourceDirectories}={}) {
    const project = this.activeProject(actor, projectId);
    const previous = this.grants.get(projectId)??this.grantFor(projectId);
    const priorSources=projectSourceDirectories(previous);
    const requested=sourceDirectories===undefined
      ? (sourceDirectory===undefined?priorSources:sourceDirectory==null||sourceDirectory===''?[]:[sourceDirectory])
      : sourceDirectories;
    must(Array.isArray(requested)&&requested.every(path=>typeof path==='string'&&isAbsolute(path)),
      'MCP_SOURCE_ROOT','请选择本机迁移源目录。');
    const roots=[];
    for(const path of requested){
      const prior=priorSources.find(existing=>relative(existing,path)==='');
      const root=restore?path:prior??this.locations.operations.validateSourceRoot(path);
      if(!roots.some(existing=>relative(existing,root)===''))roots.push(root);
    }
    must(/^[0-9a-f-]{36}$/i.test(project.id), 'MCP_IMPORT_PROJECT', '项目标识无效。');
    return { ...this.context(), projectId: project.id,
      permissions:{ read:permissions?.read===true,write:permissions?.write===true,propose:permissions?.propose===true,
        ...(permissions?.package===true?{package:true}:{}), ...(permissions?.manage===true?{manage:true}:{}) },
      ...(roots.length?{sourceDirectory:roots[0],sourceDirectories:roots}:{}),
      ...((automaticOperations??previous?.automaticOperations)===true?{automaticOperations:true}:{}) };
  }

  openConnection() {
    if(this.connection)return;
    const file = connectionPath(this.bootstrap);
    mkdirSync(dirname(file), { recursive: true });
    assertPlainDirectory(dirname(file));
    const token = randomBytes(32).toString('base64url');
    atomicJSON(file, { port: this.port, token });
    this.connection = {...this.context(),token,file};
  }

  saveGrants() { this.lib.transaction(() => this.writeGrantSettings()); }

  // Called inside the library transaction that also updates Agent policies.
  writeGrantSettings() {
    const saved={...this.context(),projects:[...this.grants.values()],defaultPolicy:this.defaultPolicy,
      excludedProjectIds:[...this.excludedProjects]};
    // The original setting keeps older desktop versions limited to one active grant.
    this.lib.setSetting(projectsSettingKey,JSON.stringify(saved));
    this.lib.setSetting(settingKey,JSON.stringify(saved.projects[0]??null));
  }

  withFullProjectAccess(actor, projectIds, updatePolicies) {
    owner(actor);
    must(!this.busy, 'MCP_IMPORT_BUSY', '请等待当前导入批次完成。', 409);
    const previous = { defaultPolicy:this.defaultPolicy, grants:this.grants, excludedProjects:this.excludedProjects };
    const opened = !this.connection;
    this.openConnection();
    try {
      this.defaultPolicy = {...this.defaultPolicy, enabled:true, automaticOperations:true};
      this.grants = new Map(this.grants);
      this.excludedProjects = new Set(this.excludedProjects);
      for (const id of projectIds) {
        this.excludedProjects.delete(id);
        const grant = this.grants.get(id);
        if (grant) this.grants.set(id, {...grant, automaticOperations:true,
          permissions:{read:true,write:true,propose:true,package:true,manage:true}});
      }
      return this.lib.transaction(() => { this.writeGrantSettings(); return updatePolicies(); });
    } catch (error) {
      Object.assign(this, previous);
      if (opened) { this.removeConnection(this.connection); this.connection = null; }
      throw error;
    }
  }

  enable(actor, projectId, permissions, sourceDirectory, options={}) {
    must(!this.busy, 'MCP_IMPORT_BUSY', '请等待当前导入批次完成。', 409);
    const old = this.grants.get(projectId), excluded=this.isExcluded(projectId);
    const grant = this.makeGrant(actor,projectId,permissions,sourceDirectory,options);
    this.inbox(projectId);
    this.openConnection();
    this.grants.set(projectId,grant);
    this.excludedProjects.delete(projectId);
    try{this.saveGrants();}
    catch(error){
      if(old)this.grants.set(projectId,old);else this.grants.delete(projectId);
      if(excluded)this.excludedProjects.add(projectId);
      this.closeIdleConnection();
      throw error;
    }
    return this.status(actor,projectId);
  }

  configureDefaults(actor, {enabled,automaticOperations,sourceDirectory,sourceDirectories,shareSources} = {}) {
    owner(actor);
    must(!this.busy, 'MCP_IMPORT_BUSY', '请等待当前导入批次完成。', 409);
    const previous=this.defaultPolicy;
    const requested=sourceDirectories??(sourceDirectory===undefined?projectSourceDirectories(previous):sourceDirectory?[sourceDirectory]:[]);
    must(Array.isArray(requested),'MCP_SOURCE_ROOT','请选择本机目录。');
    const roots=[...new Set(requested.map(path=>this.locations.operations.validateSourceRoot(path)))];
    if(enabled===true)this.openConnection();
    this.defaultPolicy={enabled:enabled===true,automaticOperations:automaticOperations===true,
      ...(roots.length?{sourceDirectory:roots[0],sourceDirectories:roots}:{}),
      ...((shareSources??previous.shareSources)===true?{shareSources:true}:{})};
    try { this.saveGrants(); }
    catch(error) {
      this.defaultPolicy=previous;
      this.closeIdleConnection();
      throw error;
    }
    if(!this.defaultPolicy.enabled){
      this.supersedeBatches(batch => !this.grants.has(batch.projectId));
    }
    this.closeIdleConnection();
    this.permissionCenter.updateWorkspaceDefaults(actor, {
      defaultFullAccess: this.defaultPolicy.enabled,
      automaticOperations: this.defaultPolicy.automaticOperations,
      shareSources: this.defaultPolicy.shareSources === true,
      sourceDirectories: projectSourceDirectories(this.defaultPolicy),
    });
    return {...this.defaultPolicy};
  }

  closeIdleConnection() {
    if(this.defaultPolicy.enabled||this.grants.size)return;
    this.removeConnection(this.connection);
    this.connection=null;
  }

  removeConnection(grant) {
    if (!grant) return;
    try {
      const existing = JSON.parse(readConfinedFile(dirname(grant.file), basename(grant.file), { maxBytes: 4096 }));
      if (existing.token === grant.token) unlinkSync(grant.file);
    } catch { /* A stale descriptor carries no active authorization. */ }
  }

  setProjectDefault(actor,projectId,excluded) {
    owner(actor);
    must(!this.busy, 'MCP_IMPORT_BUSY', '请等待当前导入批次完成。', 409);
    projectId??=this.firstGrant(actor)?.projectId;
    if(!projectId)return {enabled:false};
    this.activeProject(actor,projectId);
    const prior=new Map(this.grants), wasExcluded=this.isExcluded(projectId);
    this.grants.delete(projectId);
    if(excluded)this.excludedProjects.add(projectId);else this.excludedProjects.delete(projectId);
    try{this.saveGrants();}
    catch(error){
      this.grants=prior;
      if(wasExcluded)this.excludedProjects.add(projectId);else this.excludedProjects.delete(projectId);
      throw error;
    }
    this.supersedeBatches(batch => batch.projectId === projectId);
    this.closeIdleConnection();
    this.permissionCenter.setProjectOverride(actor, projectId, {
      mode: excluded ? 'excluded' : 'inherit',
      excluded: excluded === true,
    });
    return this.status(actor,projectId);
  }

  disable(actor,projectId) { return this.setProjectDefault(actor,projectId,true); }

  disconnect() {
    const connection = this.connection;
    this.connection = null;
    this.grants.clear();
    this.defaultPolicy={enabled:false,automaticOperations:false};
    this.excludedProjects.clear();
    this.removeConnection(connection);
  }

  issueAgentToken(actor, agentId, { projectId, label = '' } = {}) {
    owner(actor);
    const id = String(agentId || '').toLowerCase();
    must(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id), 'AI_AGENT_ID', 'Agent 标识无效。');
    must(typeof projectId === 'string' && /^[a-f0-9-]{36}$/.test(projectId), 'AI_AGENT_PROJECT_REQUIRED', '签发 Agent 令牌时必须选择项目。');
    const project = this.activeProject(actor, projectId);
    const rawToken = 'wba_' + randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const ctx = this.context();
    const ts = now();
    this.lib.db.prepare(
      `INSERT INTO ai_agent_tokens(token_hash, workspace_id, generation, agent_id, project_id, label, revoked, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL)`,
    ).run(tokenHash, ctx.workspaceId, ctx.generation, id, project.id, String(label || id).slice(0, 100), ts);
    this.permissionCenter.recordAudit({
      actor: actor.id || 'owner',
      agentId: id,
      projectId: project.id,
      action: 'issue_agent_token',
      decision: 'policy_updated',
      reason: `已为 Agent「${id}」签发可撤销身份令牌。`,
    });
    return { agentId: id, projectId: project.id, token: rawToken, createdAt: ts,
      expiresAt: new Date(Date.parse(ts) + AGENT_TOKEN_TTL_MS).toISOString() };
  }

  issueOneShotTaskToken(actor, task) {
    owner(actor);
    this.activeProject(actor, task.projectId);
    const token = 'wba_' + randomBytes(32).toString('base64url');
    const hash = createHash('sha256').update(token).digest('hex');
    this.permissionCenter.recordAudit({
      actor: actor.id, agentId: task.agentId, projectId: task.projectId,
      action: 'issue_one_shot_task_token', decision: 'policy_updated',
      reason: '所有者为单次本机任务签发凭据。', details: { taskId: task.id },
    });
    const issuedAt = Date.now();
    const external = task.executionMode === 'external';
    const leaseOwner = external ? uuid() : null;
    const expiresAt = issuedAt + (external ? EXTERNAL_TASK_TOKEN_IDLE_MS : 180_000);
    this.oneShotTokens.set(hash, {
      ...this.context(), taskId: task.id, agentId: task.agentId, projectId: task.projectId,
      authSource: 'agent-bearer-token', expiresAt,
      leaseOwner,
      renewalLimit: external ? issuedAt + EXTERNAL_TASK_TOKEN_LIMIT_MS : null,
    });
    return { token, expiresAt, leaseOwner, activeUntil: () => this.oneShotTokens.get(hash)?.expiresAt ?? 0,
      revoke: () => this.oneShotTokens.delete(hash) };
  }

  renewExternalTaskTokenAfterHeartbeat(header, taskId) {
    const token = typeof header === 'string' ? header.match(/^Bearer (wba_[A-Za-z0-9_-]{43})$/)?.[1] : null;
    if (!token || !taskId) return;
    const hash = createHash('sha256').update(token).digest('hex');
    const scoped = this.oneShotTokens.get(hash);
    const now = Date.now();
    if (scoped?.taskId === taskId && scoped.renewalLimit && scoped.expiresAt > now) {
      scoped.expiresAt = Math.min(scoped.renewalLimit, now + EXTERNAL_TASK_TOKEN_IDLE_MS);
    }
  }

  issueScopedAgentToken(actor, {
    agentId,
    projectId,
    label = '',
    ttlMinutes = 60,
    permissions = null,
    allowedRecordIds = [],
  } = {}) {
    owner(actor);
    const id = String(agentId || '').toLowerCase();
    must(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id), 'AI_AGENT_ID', 'Agent 标识无效。');
    must(typeof projectId === 'string' && /^[a-f0-9-]{36}$/.test(projectId), 'AI_AGENT_PROJECT_REQUIRED', '签发 Agent 令牌时必须选择项目。');
    const project = this.activeProject(actor, projectId);
    const parsedTtl = Number(ttlMinutes);
    must(Number.isFinite(parsedTtl) && parsedTtl > 0, 'AI_TOKEN_TTL_INVALID', '令牌有效期无效。');
    const ttlMs = Math.round(parsedTtl * 60 * 1000);
    must(ttlMs >= SCOPED_TOKEN_MIN_TTL_MS && ttlMs <= SCOPED_TOKEN_MAX_TTL_MS,
      'AI_TOKEN_TTL_INVALID', '临时令牌有效期必须在 5 分钟至 24 小时之间。');
    const scope = normalizeTokenScope({
      permissions: permissions || { read: true, originals: true, write: true },
      allowedRecordIds,
    });
    const rawToken = 'wba_' + randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const tokenId = tokenHash.slice(0, 12);
    const ctx = this.context();
    const ts = now();
    const expiresAt = new Date(Date.parse(ts) + ttlMs).toISOString();
    const cleanLabel = String(label || `${id}:${project.title}`).trim().slice(0, 100) || id;
    this.lib.db.prepare(
      `INSERT INTO ai_agent_tokens(token_hash, workspace_id, generation, agent_id, project_id, label, revoked, created_at, revoked_at, expires_at, scope_json)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
    ).run(tokenHash, ctx.workspaceId, ctx.generation, id, project.id, cleanLabel, ts, expiresAt, JSON.stringify(scope));
    this.permissionCenter.recordAudit({
      actor: actor.id || 'owner',
      agentId: id,
      projectId: project.id,
      action: 'issue_scoped_agent_token',
      decision: 'policy_updated',
      reason: `所有者已为 Agent「${id}」签发单项目短时令牌（${tokenId}）。`,
      details: { tokenId, label: cleanLabel, expiresAt, scope },
    });
    return {
      tokenId,
      agentId: id,
      projectId: project.id,
      projectTitle: project.title,
      label: cleanLabel,
      token: rawToken,
      createdAt: ts,
      expiresAt,
      scope,
      workspaceId: ctx.workspaceId,
      generation: ctx.generation,
    };
  }

  listAgentTokens(actor, { agentId = null, projectId = null, limit = 50 } = {}) {
    owner(actor);
    const ctx = this.context();
    const clauses = ['workspace_id=?'];
    const params = [ctx.workspaceId];
    if (agentId) {
      clauses.push('agent_id=?');
      params.push(String(agentId).toLowerCase());
    }
    if (projectId) {
      clauses.push('project_id=?');
      params.push(String(projectId));
    }
    const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
    params.push(safeLimit);
    const rows = this.lib.db.prepare(
      `SELECT token_hash, generation, agent_id, project_id, label, revoked, created_at, revoked_at, expires_at, scope_json
       FROM ai_agent_tokens
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC LIMIT ?`,
    ).all(...params);
    const nowMs = Date.now();
    return {
      workspaceId: ctx.workspaceId,
      generation: ctx.generation,
      tokens: rows.map(row => {
        const expiresAt = row.expires_at || new Date(Date.parse(row.created_at) + AGENT_TOKEN_TTL_MS).toISOString();
        const expired = Date.parse(expiresAt) <= nowMs;
        let scope = null;
        try { scope = row.scope_json ? JSON.parse(row.scope_json) : null; } catch { scope = null; }
        return {
          tokenId: row.token_hash.slice(0, 12),
          agentId: row.agent_id,
          projectId: row.project_id,
          label: row.label,
          createdAt: row.created_at,
          expiresAt,
          revoked: row.revoked === 1,
          revokedAt: row.revoked_at || null,
          expired,
          staleGeneration: row.generation !== ctx.generation,
          active: row.revoked === 0 && !expired && row.generation === ctx.generation,
          scope,
        };
      }),
    };
  }

  revokeAgentTokenById(actor, tokenId) {
    owner(actor);
    const cleanId = String(tokenId || '').trim().toLowerCase();
    must(/^[a-f0-9]{12,64}$/.test(cleanId), 'AI_TOKEN_ID_INVALID', '令牌标识无效。');
    const ctx = this.context();
    const matched = this.lib.db.prepare(
      'SELECT token_hash, agent_id, project_id, revoked FROM ai_agent_tokens WHERE workspace_id=? AND token_hash LIKE ?',
    ).all(ctx.workspaceId, `${cleanId}%`);
    must(matched.length === 1, matched.length === 0 ? 'AI_TOKEN_NOT_FOUND' : 'AI_TOKEN_AMBIGUOUS',
      matched.length === 0 ? '未找到对应的 Agent 令牌。' : '令牌前缀不唯一，请提供更长标识。', matched.length === 0 ? 404 : 409);
    const target = matched[0];
    const ts = now();
    const res = this.lib.db.prepare(
      'UPDATE ai_agent_tokens SET revoked=1, revoked_at=? WHERE token_hash=? AND revoked=0',
    ).run(ts, target.token_hash);
    this.permissionCenter.recordAudit({
      actor: actor.id || 'owner',
      agentId: target.agent_id,
      projectId: target.project_id || null,
      action: 'revoke_agent_token',
      decision: 'policy_updated',
      reason: `已撤销 Agent「${target.agent_id}」的指定令牌（${target.token_hash.slice(0, 12)}）。`,
      details: { tokenId: target.token_hash.slice(0, 12), revokedCount: res.changes },
    });
    return {
      tokenId: target.token_hash.slice(0, 12),
      agentId: target.agent_id,
      projectId: target.project_id || null,
      revokedCount: res.changes,
      revokedAt: ts,
    };
  }

  revokeAgentTokens(actor, agentId, { projectId = null } = {}) {
    owner(actor);
    const id = String(agentId || '').toLowerCase();
    const ts = now();
    const res = projectId
      ? this.lib.db.prepare(
        'UPDATE ai_agent_tokens SET revoked=1, revoked_at=? WHERE workspace_id=? AND agent_id=? AND project_id=? AND revoked=0',
      ).run(ts, this.context().workspaceId, id, projectId)
      : this.lib.db.prepare(
        'UPDATE ai_agent_tokens SET revoked=1, revoked_at=? WHERE workspace_id=? AND agent_id=? AND revoked=0',
      ).run(ts, this.context().workspaceId, id);
    this.permissionCenter.recordAudit({
      actor: actor.id || 'owner',
      agentId: id,
      projectId: projectId || null,
      action: 'revoke_agent_token',
      decision: 'policy_updated',
      reason: `已撤销 Agent「${id}」的 ${res.changes} 个身份令牌。`,
    });
    return { agentId: id, projectId: projectId || null, revokedCount: res.changes };
  }

  resolveTokenPrincipal(header, allowOneShot = false) {
    const supplied = typeof header === 'string' ? header.match(/^Bearer ([A-Za-z0-9_-]{43,64})$/)?.[1] : undefined;
    must(supplied, 'MCP_IMPORT_UNAUTHORIZED', '请在 WouldBag 中启用目标项目的「MCP 项目授权」或使用有效的 Agent 令牌。', 403);
    const { workspaceId, generation } = this.context();
    const connection = this.connection;
    if (connection && supplied.length === connection.token.length &&
        timingSafeEqual(Buffer.from(supplied), Buffer.from(connection.token))) {
      must(connection.workspaceId === workspaceId && connection.generation === generation,
        'MCP_IMPORT_CONTEXT', '资料库状态已变化，请重新授权。', 409);
      return { agentId: 'chatgpt', authSource: 'local-mcp-bridge' };
    }
    if (supplied.startsWith('wba_')) {
      const tokenHash = createHash('sha256').update(supplied).digest('hex');
      const temporary = this.oneShotTokens.get(tokenHash);
      if (temporary) {
        must(allowOneShot && temporary.workspaceId === workspaceId && temporary.generation === generation
          && temporary.expiresAt > Date.now(), 'AI_TASK_ROUTE_FORBIDDEN', '单次 Worker 凭据已失效或超出用途。', 403);
        return temporary;
      }
      const row = this.lib.db.prepare(
        'SELECT agent_id, project_id, workspace_id, generation, revoked, created_at, expires_at, scope_json FROM ai_agent_tokens WHERE token_hash=?',
      ).get(tokenHash);
      must(row && row.revoked === 0, 'MCP_IMPORT_UNAUTHORIZED', 'Agent 身份令牌无效或已被撤销。', 403);
      must(row.workspace_id === workspaceId && row.generation === generation,
        'MCP_IMPORT_CONTEXT', '资料库状态已变化，请重新签发 Agent 令牌。', 409);
      must(row.project_id, 'AI_AGENT_PROJECT_REQUIRED', '此 Agent 令牌未绑定项目，请重新签发。', 403);
      const expiresAtMs = row.expires_at ? Date.parse(row.expires_at) : Date.parse(row.created_at) + AGENT_TOKEN_TTL_MS;
      must(Number.isFinite(expiresAtMs) && expiresAtMs > Date.now(),
        'AI_AGENT_TOKEN_EXPIRED', 'Agent 身份令牌已到期，请重新签发。', 403);
      let tokenScope = null;
      if (row.scope_json) {
        try { tokenScope = JSON.parse(row.scope_json); } catch {
          must(false, 'AI_TOKEN_SCOPE_INVALID', 'Agent 令牌范围定义损坏，请重新签发。', 403);
        }
      }
      return {
        agentId: row.agent_id,
        projectId: row.project_id,
        tokenId: tokenHash.slice(0, 12),
        tokenScope,
        authSource: 'agent-bearer-token',
      };
    }
    must(false, 'MCP_IMPORT_UNAUTHORIZED', '请在 WouldBag 中启用目标项目的「MCP 项目授权」。', 403);
  }

  authenticateConnection(header, claimedAgentId = null, { allowOneShot = false } = {}) {
    const principal = this.resolveTokenPrincipal(header, allowOneShot);
    // Strictly forbid clients from spoofing another agent identity (e.g. claiming chatgpt with another token)!
    if (claimedAgentId && String(claimedAgentId).toLowerCase() !== principal.agentId) {
      this.permissionCenter.recordAudit({
        actor: `token:${principal.agentId}`,
        agentId: principal.agentId,
        action: 'identity_spoof_attempt',
        decision: 'deny',
        reason: '请求声明与已认证的身份不一致。',
      });
      must(false, 'AI_IDENTITY_SPOOF_REJECTED',
        '请求声明与已认证的身份不一致。', 403);
    }
    const pc = this.permissionCenter;
    pc.reloadIfContextChanged();
    must(!pc.policy.emergencyPaused, 'AI_EMERGENCY_PAUSED',
      pc.policy.emergencyPauseReason || '全局 AI 访问已紧急暂停。', 403);
    const agent = pc.policy.agents?.[principal.agentId];
    if (principal.projectId) must(agent, 'AI_AGENT_UNKNOWN', 'Agent 未获得访问授权。', 403);
    if (agent) {
      must(!agent.paused, 'AI_AGENT_PAUSED', `Agent「${agent.name}」访问已被暂停。`, 403);
      must(agent.enabled, 'AI_AGENT_DISABLED', `Agent「${agent.name}」未获得访问授权。`, 403);
    }
    const actor = this.getActor?.();
    must(actor?.role === 'owner', 'HUB_UNAVAILABLE', '本机 Agent 接入服务未就绪。', 503);
    return { ...principal, actor };
  }

  authorize(header, projectId, claimedAgentId = null) {
    return this.authorizePrincipal(this.authenticateConnection(header, claimedAgentId), projectId);
  }

  authorizePrincipal({ actor, agentId, projectId: boundProject, tokenScope = null, tokenId = null }, projectId) {
    if (boundProject && projectId !== boundProject) {
      this.permissionCenter.recordAudit({
        actor: `token:${agentId}`,
        agentId,
        projectId: typeof projectId === 'string' ? projectId : null,
        action: 'project_scope_check',
        decision: 'deny',
        reason: '项目超出 Agent 令牌的授权范围。',
        details: { boundProject, tokenId },
      });
      must(false, 'AI_AGENT_PROJECT_MISMATCH', '项目超出 Agent 令牌的授权范围。', 403);
    }
    const baseGrant = this.grantFor(projectId, undefined, agentId);
    must(baseGrant, 'MCP_IMPORT_PROJECT', '该项目未获得 MCP 授权。', 403);
    const grant = applyTokenScopeToGrant({ ...this.projectGrantInfo(baseGrant), ...baseGrant }, tokenScope);
    return { grant, actor, agentId, tokenScope, tokenId, project: this.activeProject(actor, grant.projectId) };
  }

  taskAgent(principal) {
    const { agentId, projectId, taskId, tokenScope = null } = principal;
    must(principal.authSource === 'agent-bearer-token' && projectId, 'AI_TASK_TOKEN_REQUIRED', 'Worker 操作需要绑定 Agent 和项目的令牌。', 403);
    must(!tokenScope || tokenScope.allowWorkerRoutes === true, 'AI_TOKEN_SCOPE_FORBIDDEN', '该临时令牌未授权 Worker 任务接口。', 403);
    this.authorizePrincipal(principal, projectId);
    const id = `hub-agent:${projectId}:${agentId}`;
    return { agentId, projectId, taskId, leaseOwner: principal.leaseOwner,
      actor: { id, principalId: id, role: 'agent', projects: [projectId] } };
  }

  assertScopedRoute(principal, route, args) {
    const scope = principal.tokenScope;
    if (!scope) return;
    const deny = (code, reason) => {
      this.permissionCenter.recordAudit({
        actor: `token:${principal.agentId}`,
        agentId: principal.agentId,
        projectId: typeof args?.projectId === 'string' ? args.projectId : principal.projectId,
        action: `${route}:${args?.action || ''}`,
        decision: 'deny',
        reason,
        details: { tokenId: principal.tokenId, route, action: args?.action || null },
      });
      must(false, code, reason, 403);
    };
    if (route === 'workspace') {
      if (!Array.isArray(scope.allowedWorkspaceActions) || !scope.allowedWorkspaceActions.includes(args?.action)) {
        deny('AI_TOKEN_SCOPE_FORBIDDEN', '该临时令牌未授权此项目操作。');
      }
      return;
    }
    if (route === 'hub') {
      if (!Array.isArray(scope.allowedHubActions) || !scope.allowedHubActions.includes(args?.action)) {
        deny('AI_TOKEN_SCOPE_FORBIDDEN', '该临时令牌未授权此 Hub 操作。');
      }
      if (args?.projectId !== principal.projectId) {
        deny('AI_AGENT_PROJECT_MISMATCH', '项目超出 Agent 令牌的授权范围。');
      }
      if (Array.isArray(scope.allowedRecordIds) && scope.allowedRecordIds.length > 0
          && ['inspect-original', 'read-original'].includes(args?.action)) {
        const targetRecordId = String(args?.id || '').trim().toLowerCase();
        if (!scope.allowedRecordIds.includes(targetRecordId)) {
          deny('AI_TOKEN_RECORD_FORBIDDEN', '该临时令牌仅授权读取指定原件。');
        }
      }
      return;
    }
    if (route !== 'projects' && !scope.allowImports) {
      deny('AI_TOKEN_SCOPE_FORBIDDEN', '该临时令牌未授权此导入操作。');
    }
  }

  async request(route, header, args) {
    const claimedAgentId = typeof args?.agentId === 'string' && args.agentId ? args.agentId.toLowerCase() : null;
    if (route === 'projects') {
      const { actor, agentId, projectId, tokenScope } = this.authenticateConnection(header, claimedAgentId);
      const projects = [];
      for (const project of this.lib.search(actor, { kind: 'project' })) {
        if (projectId && project.id !== projectId) continue;
        const grant = this.grantFor(project.id, project, agentId);
        if (grant) {
          const info = tokenScope
            ? applyTokenScopeToGrant({ ...this.projectGrantInfo(grant), permissions: grant.permissions }, tokenScope)
            : this.projectGrantInfo(grant);
          projects.push({ ...info, title: project.title, maxFileBytes: maxBytes });
        }
      }
      return { projects };
    }
    if (route === 'hub') {
      const principal = this.authenticateConnection(header, claimedAgentId);
      this.assertScopedRoute(principal, 'hub', args);
      const { actor, agentId } = principal;
      must(this.hubHandler, 'HUB_UNAVAILABLE', 'AI Collaboration Hub 服务未就绪。', 503);
      return await this.hubHandler({
        actor,
        agentId,
        worker: principal.projectId && (!principal.tokenScope || principal.tokenScope.allowWorkerRoutes === true)
          ? this.taskAgent(principal) : null,
        args: args || {},
        mcpImport: this,
        permissionCenter: this.permissionCenter,
        authorizeProject: projectId => this.authorize(header, projectId, claimedAgentId),
      });
    }
    must(typeof args?.projectId === 'string', 'MCP_IMPORT_PROJECT', '请提供已授权的项目标识。');
    const guard = () => {
      const principal = this.authenticateConnection(header, claimedAgentId);
      this.assertScopedRoute(principal, route, args);
      return this.authorizePrincipal(principal, args.projectId);
    };
    if (route === 'workspace') return runMcpProjectAction(this.lib, guard(), args, this.locations, guard);
    return this.importRequest(route, args, guard);
  }

  async importRequest(route,args,guard) {
    const {project}=guard();
    if (route === 'batches') return this.listBatches(project.id, args);
    if (route === 'receipt') return this.batchReceipt(this.findBatch(args.batchId, project.id));
    must(!this.busy, 'MCP_IMPORT_BUSY', '请等待当前导入批次完成。', 409);
    this.busy = true;
    try {
      if (route === 'preview') return await this.preview(args.files, guard);
      return await this.commit(this.findBatch(args.batchId,project.id), guard, route === 'resume');
    } finally { this.busy = false; }
  }

  findBatch(id,projectId) {
    must(typeof id === 'string' && /^[a-f0-9-]{36}$/i.test(id), 'MCP_IMPORT_BATCH', '批次编号无效。');
    const row = this.lib.db.prepare('SELECT * FROM mcp_import_batches WHERE id=? AND workspace_id=?')
      .get(id, this.context().workspaceId);
    must(row, 'MCP_IMPORT_BATCH', '没有本库的批次记录，请核对已入库资料后重新预检。', 409);
    must(row.project_id===projectId,'MCP_IMPORT_PROJECT','该导入批次属于另一个项目。',403);
    return JSON.parse(row.data);
  }

  saveBatch(batch) {
    const { batchId, workspaceId, generation, projectId, createdAt, verifiedAt } = batch;
    this.lib.db.prepare(`INSERT INTO mcp_import_batches VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,data=excluded.data`)
      .run(batchId, workspaceId, generation, projectId, createdAt, verifiedAt, JSON.stringify(batch));
  }

  supersedeBatches(matches) {
    const { workspaceId, generation } = this.context();
    const rows = this.lib.db.prepare(`SELECT data FROM mcp_import_batches
      WHERE workspace_id=? AND generation=? AND json_extract(data,'$.state') IN ('prepared','running','partial')`)
      .all(workspaceId, generation);
    for (const { data } of rows) {
      const batch = JSON.parse(data);
      if (matches(batch)) this.saveBatch({ ...batch, state: 'superseded', verifiedAt: now() });
    }
  }

  batchReceipt(batch) {
    const { result, generation, batchId, createdAt, verifiedAt, workspaceId, projectId, state, files, entries } = batch;
    const superseded = generation !== this.context().generation || state === 'superseded';
    if (result && state === 'completed') return superseded ? { ...result, historical: true } : result;
    return result && !superseded ? result : { batchId, projectId, workspaceId, createdAt, verifiedAt,
      state: superseded ? 'superseded' : state,
      files: files.map((file, i) => entries[i] ?? { name: file.name, sha256: file.sha256,
        status: superseded ? 'needs_reconciliation' : 'prepared', nextAction: superseded ? '核对本库条目后重新预检' : '提交原批次' }) };
  }

  listBatches(projectId, { before, limit = 20 }) {
    must(Number.isSafeInteger(limit) && limit > 0 && limit <= 50, 'INVALID_PAGE', '每页 1–50 个批次。');
    const cursor = before ? this.findBatch(before, projectId) : null;
    const rows = this.lib.db.prepare(`SELECT data FROM mcp_import_batches
       WHERE workspace_id=? AND project_id=? AND (? IS NULL OR (created_at,id)<(?,?))
       ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(this.context().workspaceId, projectId, cursor?.createdAt ?? null, cursor?.createdAt ?? null,
        cursor?.batchId ?? null, limit + 1);
    const batches = rows.slice(0, limit).map(({ data }) => this.batchReceipt(JSON.parse(data)));
    return { projectId, batches, nextBefore: rows.length > limit ? batches.at(-1).batchId : null };
  }

  async preview(names, guard) {
    must(Array.isArray(names) && names.length > 0 && names.length <= 20, 'MCP_IMPORT_COUNT', '每批请指定 1 到 20 个文件。');
    const { grant, project } = guard();
    for (const name of names) {
      checkedName(name);
      checkedPath(join(grant.inbox, name));
    }
    must(new Set(names.map(name => name.toLowerCase())).size === names.length, 'MCP_IMPORT_DUPLICATES', '预检清单包含重复文件名。');
    const files = [];
    for (const name of names) {
      try {
        const proof = await runFileWorker('hash', grant.inbox, name, { maxBytes });
        files.push({ name, ...proof });
      } catch (error) {
        throw Object.assign(Error(name + (error.code === 'FILE_TOO_LARGE' ? ' 超过单文件 2 GiB 上限。' : ' 无法校验，请检查待导入文件。')), { status: 409, code: 'MCP_IMPORT_PREFLIGHT' });
      }
      guard();
    }
    const createdAt = now();
    const batch = { batchId: uuid(), projectId: project.id, ...this.context(), createdAt,
      verifiedAt: createdAt, state: 'prepared', files, entries: files.map(() => null) };
    this.saveBatch(batch);
    return { batchId: batch.batchId, projectId: project.id, files };
  }

  async commit(batch, guard, resume = false) {
    must(batch.generation === this.context().generation && batch.state !== 'superseded',
      'MCP_IMPORT_CONTEXT', '此批次属于先前恢复代次或授权状态，请先对账。', 409);
    if (batch.result && !resume) return batch.result;
    if (batch.result && batch.state !== 'partial') return batch.result;
    batch.state = 'running';
    batch.result = null;
    this.saveBatch(batch);
    const check = () => {
      const current = guard();
      must(this.findBatch(batch.batchId, batch.projectId).state === 'running',
        'MCP_IMPORT_CONTEXT', '批次授权已变化，请重新预检。', 409);
      return current;
    };
    for (const [index, file] of batch.files.entries()) {
      const previous = batch.entries[index];
      if (previous && previous.status !== 'failed') continue;
      check();
      const save = receipt => {
        batch.verifiedAt = now();
        batch.entries[index] = { ...receipt, verifiedAt: batch.verifiedAt,
          nextAction: receipt.status === 'failed' ? '处理失败原因后继续此项，内容变化时重新预检' : null };
        this.saveBatch(batch);
      };
      try {
        await this.importFile(file, check, save);
      } catch (error) {
        check();
        save({ name: file.name, sha256: file.sha256, status: 'failed', reason: error.code || 'FILE_IO_FAILED' });
      }
    }
    batch.state = batch.entries.some(file => file.status === 'failed') ? 'partial' : 'completed';
    batch.result = { batchId: batch.batchId, projectId: batch.projectId, workspaceId: batch.workspaceId,
      state: 'completed', outcome: batch.state, createdAt: batch.createdAt, verifiedAt: batch.verifiedAt, files: batch.entries };
    this.saveBatch(batch);
    return batch.result;
  }

  async importFile(file, guard, recordResult) {
    return archiveImportedFile(this.lib, file, guard, { purpose: 'MCP 副本导入', recordResult });
  }
}

export async function archiveImportedFile(lib, file, guard, { purpose, sourceURL = '', provenance = {}, recordResult }) {
    const { grant } = guard();
    const { name, sha256, size } = file;
    const objects = lib.objectsDir;
    assertPlainDirectory(objects);
    const canonical = join(objects, sha256);
    const temporary = '.mcp-import-' + uuid();
    let staged = false;
    try {
      // Check the inbox against the preview even when an archived object exists.
      checkedPath(join(grant.inbox, name));
      if (existsSync(canonical)) {
        const fresh = await runFileWorker('hash', grant.inbox, name, { maxBytes });
        must(fresh.size === size && fresh.sha256 === sha256, 'MCP_IMPORT_FILE_CHANGED', '文件已变化，请重新预检。', 409);
      } else {
        staged = true;
        await runFileWorker('copy', grant.inbox, name, { destination: objects, temporary, proof: { sha256, size } });
      }
      if (existsSync(canonical)) {
        const proof = await runFileWorker('hash', objects, sha256, { maxBytes });
        must(proof.size === size && proof.sha256 === sha256, 'OBJECT_CORRUPT', '已有原件校验失败。', 409);
      }
      const { actor, project } = guard();
      assertPlainDirectory(objects);
      if (!existsSync(canonical)) {
        must(staged, 'OBJECT_MISSING', '已有原件已变化，请重新预检。', 409);
        renameSync(join(objects, temporary), canonical);
        staged = false;
      }
      const result = lib.transaction(() => {
        const mime = file.mimeType ?? dataImportMime(name) ?? mimeTypes[extname(name).toLowerCase()] ?? 'application/octet-stream';
        lib.db.prepare('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?,?)').run(sha256, size, name, mime, now(), actor.id);
        lib.db.prepare('INSERT OR IGNORE INTO asset_grants VALUES(?,?)').run(sha256, actor.principalId || actor.id);
        const imported = lib.importFile(actor, { kind: 'resource', type: 'reference', title: file.originalName || name, privacy: 'private',
          lifecycle: 'raw', projectIds: [project.id], assets: [sha256],
          sourceURL, provenance: { ...provenance, originalName: file.originalName || name, sourceSha256: sha256, importPurpose: purpose } });
        const receipt = { name, sha256, status: imported.duplicate ? 'duplicate' : 'imported',
          recordId: imported.record.id, revision: imported.record.revision };
        recordResult?.(receipt);
        return receipt;
      });
      return result;
    } finally {
      if (staged) {
        try { assertPlainDirectory(objects); unlinkSync(join(objects, temporary)); } catch { /* Retain unverified paths. */ }
      }
    }
}
