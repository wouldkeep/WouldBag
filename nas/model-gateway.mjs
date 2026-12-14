import { Fault, must, now, uuid } from './core.mjs';
import { grantHasUse } from './project-key-vault.mjs';
import { createHash } from 'node:crypto';
import { localAdapter, localProvider } from './managed-local-models.mjs';
import { modelCallInput } from './model-call-input.mjs';
import { commandId } from './library-command-format.mjs';

export const DEFAULT_MODEL_METADATA = Object.freeze({
  capabilities: ['chat', 'reasoning'],
  contextLimit: 128000,
  inputTypes: ['text'],
  outputTypes: ['text', 'json'],
  costPer1kInput: 0,
  costPer1kOutput: 0,
  currency: 'USD',
});

export class UnifiedModelGateway {
  constructor(lib, { vault = null, permissionCenter = null, eventBus = null, pricingCenter = null, agentRegistry = null, clock = () => new Date() } = {}) {
    this.lib = lib;
    this.vault = vault;
    this.permissionCenter = permissionCenter;
    this.eventBus = eventBus;
    this.pricingCenter = pricingCenter;
    this.agentRegistry = agentRegistry;
    this.clock = clock;
    this.adapters = new Map();

    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS model_registry_meta (
        key_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        adapter TEXT NOT NULL DEFAULT 'openai-compatible',
        capabilities TEXT NOT NULL,
        context_limit INTEGER NOT NULL DEFAULT 128000,
        input_types TEXT NOT NULL,
        output_types TEXT NOT NULL,
        cost_per_1k_input REAL NOT NULL DEFAULT 0,
        cost_per_1k_output REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        status TEXT NOT NULL DEFAULT 'available',
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS model_gateway_logs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        project_id TEXT,
        key_id TEXT NOT NULL,
        key_label TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        response_format TEXT NOT NULL DEFAULT 'text',
        attempts INTEGER NOT NULL DEFAULT 1,
        prompt_chars INTEGER NOT NULL DEFAULT 0,
        answer_chars INTEGER NOT NULL DEFAULT 0,
        estimated_cost REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'USD',
        state TEXT NOT NULL,
        error_code TEXT,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS model_gateway_logs_ws_at
        ON model_gateway_logs(workspace_id, at DESC);
    `);

    // Register default adapter descriptors (actual provider calls route through ProjectKeyVault's encrypted DPAPI codec or custom adapters)
    this.registerAdapter('openai-compatible', { protocol: 'openai-chat-completions', local: false });
    this.registerAdapter('local-openai', { protocol: 'local-openai-compatible', local: true });
    this.registerAdapter(localAdapter, { protocol: 'managed-transformers-nf4', local: true });
    this.registerAdapter('anthropic', { protocol: 'anthropic-messages', local: false });
    this.registerAdapter('gemini', { protocol: 'gemini-generate-content', local: false });
  }

  wsId() {
    return this.lib.setting('workspaceId') || 'uninitialized';
  }

  registerAdapter(name, adapter) {
    must(typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,40}$/.test(name), 'GATEWAY_ADAPTER_NAME', '模型适配器名称无效。');
    this.adapters.set(name, adapter);
    return { name, registered: true };
  }

  listAdapters() {
    return [...this.adapters.entries()].map(([name, a]) => ({
      name,
      protocol: a.protocol || name,
      local: a.local === true,
      hasCustomInvoker: typeof a.invoke === 'function',
    }));
  }

  setModelMetadata(actor, keyId, meta = {}) {
    must(actor?.role === 'owner', 'FORBIDDEN', '修改模型元数据需要所有者权限。', 403);
    const ws = this.wsId();
    const adapter = typeof meta.adapter === 'string' && this.adapters.has(meta.adapter) ? meta.adapter : 'openai-compatible';
    const capabilities = Array.isArray(meta.capabilities) ? meta.capabilities.map(String).slice(0, 20) : DEFAULT_MODEL_METADATA.capabilities;
    const contextLimit = Number.isInteger(meta.contextLimit) && meta.contextLimit > 0 ? meta.contextLimit : DEFAULT_MODEL_METADATA.contextLimit;
    const inputTypes = Array.isArray(meta.inputTypes) ? meta.inputTypes.map(String).slice(0, 10) : DEFAULT_MODEL_METADATA.inputTypes;
    const outputTypes = Array.isArray(meta.outputTypes) ? meta.outputTypes.map(String).slice(0, 10) : DEFAULT_MODEL_METADATA.outputTypes;
    const costPer1kInput = Number.isFinite(Number(meta.costPer1kInput)) ? Math.max(0, Number(meta.costPer1kInput)) : 0;
    const costPer1kOutput = Number.isFinite(Number(meta.costPer1kOutput)) ? Math.max(0, Number(meta.costPer1kOutput)) : 0;
    const currency = typeof meta.currency === 'string' && /^[A-Z]{3}$/.test(meta.currency) ? meta.currency : 'USD';
    const status = ['available', 'degraded', 'disabled'].includes(meta.status) ? meta.status : 'available';

    this.lib.db.prepare(`
      INSERT INTO model_registry_meta(
        key_id, workspace_id, adapter, capabilities, context_limit,
        input_types, output_types, cost_per_1k_input, cost_per_1k_output,
        currency, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key_id) DO UPDATE SET
        adapter=excluded.adapter, capabilities=excluded.capabilities, context_limit=excluded.context_limit,
        input_types=excluded.input_types, output_types=excluded.output_types,
        cost_per_1k_input=excluded.cost_per_1k_input, cost_per_1k_output=excluded.cost_per_1k_output,
        currency=excluded.currency, status=excluded.status, updated_at=excluded.updated_at
    `).run(
      keyId, ws, adapter, JSON.stringify(capabilities), contextLimit,
      JSON.stringify(inputTypes), JSON.stringify(outputTypes),
      costPer1kInput, costPer1kOutput, currency, status, now(),
    );
    return this.getModelMetadata(keyId);
  }

  getModelMetadata(keyId) {
    const row = this.lib.db.prepare('SELECT * FROM model_registry_meta WHERE key_id=? AND workspace_id=?').get(keyId, this.wsId());
    if (!row) return { adapter: 'openai-compatible', ...DEFAULT_MODEL_METADATA, status: 'available' };
    return {
      adapter: row.adapter,
      capabilities: JSON.parse(row.capabilities || '[]'),
      contextLimit: row.context_limit,
      inputTypes: JSON.parse(row.input_types || '[]'),
      outputTypes: JSON.parse(row.output_types || '[]'),
      costPer1kInput: row.cost_per_1k_input,
      costPer1kOutput: row.cost_per_1k_output,
      currency: row.currency,
      status: row.status,
    };
  }

  listModels(actor, { scope = 'all', projectId = null, agentId = 'chatgpt' } = {}) {
    must(this.vault, 'GATEWAY_VAULT_UNAVAILABLE', '本机模型密钥库未就绪。', 503);
    if (this.permissionCenter && agentId) {
      this.permissionCenter.assertAllowed({
        agentId,
        projectId: scope === 'project' ? projectId : null,
        action: 'models',
        modelScope: scope === 'all' ? null : scope,
        audit: false,
      });
    }

    const full = this.vault.list(actor);
    const grantsByKey = new Map();
    for (const g of [...full.grants, ...full.allProjectGrants, ...full.generalGrants]) {
      const arr = grantsByKey.get(g.keyId) || [];
      arr.push(g);
      grantsByKey.set(g.keyId, arr);
    }

    const models = [];
    for (const k of full.keys) {
      const meta = this.getModelMetadata(k.id);
      const keyGrants = grantsByKey.get(k.id) || [];
      const scopes = [...new Set(keyGrants.map(g => g.scope))];
      const matchingGrants = keyGrants.filter(g => {
        if (scope === 'all') return true;
        if (scope === 'general') return g.scope === 'general';
        if (scope === 'workspace') return g.scope === 'workspace';
        if (scope === 'project') return g.scope === 'workspace' || (g.scope === 'project' && g.projectId === projectId);
        return false;
      });
      if (scope !== 'all' && !matchingGrants.length) continue;

      const remaining = k.monthlyLimit == null ? null : Math.max(0, k.monthlyLimit - (k.usedThisMonth || 0));
      const unused = matchingGrants.filter(grantHasUse);
      let availabilityReason = null;
      if (!matchingGrants.length) availabilityReason = 'VAULT_PERMISSION';
      else if (!unused.length) availabilityReason = 'VAULT_CONSUMED';
      else if (remaining === 0 || !unused.some(grant => grant.monthlyLimit == null || grant.usedThisMonth < grant.monthlyLimit))
        availabilityReason = 'VAULT_QUOTA';
      const computedStatus = meta.status === 'disabled' || !availabilityReason ? meta.status
        : availabilityReason === 'VAULT_PERMISSION' ? 'not_authorized' : 'quota_exhausted';

      const pricing = this.pricingCenter?.resolveActivePricing(k.provider, k.model);
      const divisor = pricing?.price_unit === 'per_1m_tokens' ? 1000 : 1;
      const local = k.provider === localProvider ? this.vault.localModels?.describe(k.label,k.model,k.endpoint) : null;
      models.push({
        id: k.id,
        alias: k.label,
        label: k.label,
        provider: k.provider,
        model: k.model,
        adapter: meta.adapter,
        capabilities: meta.capabilities,
        contextLimit: meta.contextLimit,
        inputTypes: meta.inputTypes,
        outputTypes: meta.outputTypes,
        costPer1kInput: pricing ? pricing.input_price / divisor : null,
        costPer1kOutput: pricing ? pricing.output_price / divisor : null,
        currency: pricing?.currency ?? null,
        priceStatus: pricing?.effective_price_status ?? 'PRICE_UNKNOWN',
        status: computedStatus === 'available' && local && ['error','not_configured'].includes(local.state) ? 'degraded' : computedStatus,
        availabilityReason,
        ...(local ? { local } : {}),
        authorizedScopes: scopes,
        quota: {
          usedThisMonth: k.usedThisMonth || 0,
          monthlyLimit: k.monthlyLimit,
          remaining,
          resetsAt: full.resetsAt,
        },
      });
    }

    return {
      models,
      adapters: this.listAdapters(),
      resetsAt: full.resetsAt,
    };
  }

  resolveKeyId(actor, { keyId = null, alias = null, scope = 'general', projectId = null }) {
    if (keyId) return keyId;
    must(typeof alias === 'string' && alias.trim(), 'GATEWAY_KEY_REQUIRED', '请提供模型密钥 ID 或别名（alias）。');
    const available = this.listModels(actor, { scope, projectId, agentId: null }).models;
    const found = available.find(m => m.alias.toLowerCase() === alias.trim().toLowerCase() || m.model.toLowerCase() === alias.trim().toLowerCase());
    must(found, 'GATEWAY_MODEL_NOT_FOUND', `在当前授权范围（${scope}）内找不到别名或模型「${alias}」。`, 404);
    return found.id;
  }

  async callModel(actor, {
    agentId = 'chatgpt',
    scope = 'general',
    projectId = null,
    keyId = null,
    alias = null,
    requestId = uuid(),
    prompt,
    messages,
    seed,
    responseFormat = 'text',
    maxRetries = 1,
    projectGrantContext = null,
    externalAgentVerified = false,
  } = {}, { entrypoint = 'gateway', trustedVaultGrant = false, systemInstructions = null, authorizationGuard } = {}) {
    must(this.vault, 'GATEWAY_VAULT_UNAVAILABLE', '本机模型密钥库未就绪。', 503);
    must(['project', 'workspace', 'general'].includes(scope), 'GATEWAY_SCOPE_INVALID', '模型调用范围须为 project、workspace 或 general。');
    must(['text', 'json'].includes(responseFormat), 'GATEWAY_FORMAT_INVALID', '输出格式须为 text 或 json。');
    try { modelCallInput({ prompt, messages, seed }); }
    catch (error) { throw new Fault('VAULT_INPUT', error.message, 400); }
    requestId=commandId(requestId);
    if (scope === 'project') {
      must(typeof projectId === 'string' && projectId.length === 36, 'GATEWAY_PROJECT_REQUIRED', '项目级模型调用必须指定 projectId。');
    }

    const checkPermission = () => {
      authorizationGuard?.();
      if (!this.permissionCenter) return;
      if (externalAgentVerified || trustedVaultGrant) {
        this.permissionCenter.reloadIfContextChanged?.();
        if (this.permissionCenter.policy?.emergencyPaused) {
          throw new Fault('AI_EMERGENCY_PAUSED', this.permissionCenter.policy.emergencyPauseReason || '全局 AI 访问已紧急暂停。', 403);
        }
        if (scope === 'project' && projectId && this.permissionCenter.policy?.projectOverrides?.[projectId]?.excluded) {
          throw new Fault('AI_PROJECT_EXCLUDED', '该项目已显式禁止外部 AI 访问。', 403);
        }
      } else {
        this.permissionCenter.assertAllowed({
          agentId,
          projectId: scope === 'project' ? projectId : null,
          action: 'models',
          modelScope: scope,
        });
      }
    };
    checkPermission();

    const resolvedKeyId = this.resolveKeyId(actor, { keyId, alias, scope, projectId });
    const meta = this.getModelMetadata(resolvedKeyId);
    must(meta.status !== 'disabled', 'GATEWAY_MODEL_DISABLED', '该模型已在模型网关中被停用。', 403);

    // The vault enforces the current key and grant quotas when it claims a new call.
    const full = this.vault.list(actor);
    const keyInfo = full.keys.find(k => k.id === resolvedKeyId);
    must(keyInfo, 'GATEWAY_MODEL_NOT_FOUND', '找不到指定的模型密钥。', 404);
    must(!keyId || !alias || (typeof alias === 'string' && [keyInfo.label,keyInfo.model].some(name=>name.toLowerCase()===alias.trim().toLowerCase())),
      'GATEWAY_MODEL_BINDING','模型别名与密钥编号不匹配。',409);
    const isLocal = keyInfo.provider === localProvider;
    must(isLocal || seed === undefined, 'GATEWAY_LOCAL_INPUT', '配对种子参数仅适用于已登记的本机模型。');
    const localInput = isLocal ? {
      agentId, format: responseFormat,
      messages: messages?.map(({role,content})=>({role,content})) ?? [
        ...(systemInstructions ? [{role:'system',content:systemInstructions}] : []), {role:'user',content:prompt},
      ],
      seed: seed ?? (createHash('sha256').update(requestId).digest().readBigUInt64BE() & 0x7fffffffffffffffn).toString(),
      recheck: checkPermission,
    } : null;

    const remoteMessages = isLocal ? undefined : messages?.map(({role,content})=>({role,content}));
    const effectivePrompt = !isLocal && !remoteMessages && responseFormat === 'json'
      ? `${prompt}\n\n[Output Requirement: Respond ONLY with valid JSON.]`
      : prompt;
    const inputMessages = localInput?.messages || remoteMessages;
    const inputChars = inputMessages
      ? inputMessages.reduce((sum,message)=>sum+message.content.length,0)
      : effectivePrompt.length;

    // Run only when the vault claims a new request. Replays do not incur provider costs.
    const beforeSubmit = () => { if(!isLocal)this.pricingCenter?.assertWithinBudget({ agentId, projectId }); };

    const startMs = Date.now();
    let attempts = 0;
    let lastError = null;
    const retries = Math.min(3, Math.max(0, Number(maxRetries) || 0));

    while (attempts <= retries) {
      attempts++;
      try {
        let result;
        // v0.2.8 Idempotency Fix: ALWAYS reuse the SAME requestId across retries to prevent double-billing!
        const callReqId = requestId;
        const callArgs = { keyId:resolvedKeyId, requestId:callReqId, prompt:effectivePrompt, localInput,
          ...(remoteMessages ? {messages:remoteMessages,responseFormat,recheck:checkPermission} : {}) };
        if (scope === 'general') {
          result = await this.vault.askGeneral(actor, callArgs, beforeSubmit, systemInstructions);
        } else if (scope === 'project') {
          const ctx = projectGrantContext || {
            project: this.lib.get(actor, projectId),
            guard: () => ({ actor, grant: { permissions: { write: true } } }),
          };
          result = await this.vault.ask(ctx, callArgs, beforeSubmit);
        } else {
          // Workspace-level call: verify workspace (*) grant exists and submit through vault
          result = await this.vault.submit('*', callArgs, () => {
            must(actor?.role === 'owner', 'FORBIDDEN', '工作区级调用需要所有者上下文。', 403);
          }, beforeSubmit);
        }

        const estTokensIn = Math.ceil(inputChars / 4);
        const estTokensOut = Math.ceil((result.answer?.length || 0) / 4);
        const latencyMs = Date.now() - startMs;

        // v0.2.8 Immutable Historical Price Snapshot (unknown price -> PRICE_UNKNOWN, NEVER $0.00 USD!)
        const snapshot = this.pricingCenter
          ? this.pricingCenter.recordCallSnapshot({
            requestId,
            agentId,
            projectId,
            scope,
            provider: keyInfo.provider,
            modelId: result.model || keyInfo.model,
            state: 'completed',
            // Snapshots are keyed to the original submission. A crash between storing
            // the answer and creating its snapshot must not turn that call into a free one.
            cacheHit: false,
            calledAt: result.originalSubmittedAt,
            usage: result.usage || null,
            estimatedTokens: { input_tokens: estTokensIn, output_tokens: estTokensOut },
            entrypoint,
            providerRequestId: result.providerRequestId ?? null,
          })
          : null;

        let parsedJson = null;
        if (responseFormat === 'json') {
          try {
            const stripped = result.answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
            parsedJson = JSON.parse(stripped);
          } catch {
            throw new Fault('GATEWAY_INVALID_JSON_OUTPUT', '模型已答复但未返回可解析的 JSON。供应商用量可在成本快照中核对。', 502);
          }
        }

        const estimatedCost = snapshot ? (snapshot.actual_cost ?? snapshot.estimated_cost) : null;
        const costStatus = snapshot ? snapshot.cost_status : 'PRICE_UNKNOWN';
        const currency = snapshot ? snapshot.currency : 'UNKNOWN';

        this.logCall({
          requestId,
          agentId,
          scope,
          projectId,
          keyId: resolvedKeyId,
          keyLabel: keyInfo.label,
          provider: keyInfo.provider,
          model: result.model || keyInfo.model,
          responseFormat,
          attempts,
          promptChars: inputChars,
          answerChars: result.answer?.length || 0,
          estimatedCost: estimatedCost ?? 0,
          currency,
          state: 'completed',
          errorCode: null,
          latencyMs,
        });

        // Low quota warning (<15% remaining) — skip on idempotent replay
        if (!result.replayed && keyInfo.monthlyLimit != null) {
          const remainingAfter = Math.max(0, keyInfo.monthlyLimit - (keyInfo.usedThisMonth + 1));
          if (remainingAfter / keyInfo.monthlyLimit <= 0.15) {
            this.eventBus?.emit({
              type: 'model.quota_low',
              projectId,
              agentId,
              title: `模型「${keyInfo.label}」额度偏低`,
              summary: `本月剩余 ${remainingAfter}/${keyInfo.monthlyLimit} 次调用。`,
              dedupeKey: `quota-low:${resolvedKeyId}:${remainingAfter}`,
            });
          }
        }

        return {
          ...result,
          providerRequestId: snapshot?.provider_request_id ?? result.providerRequestId ?? null,
          replayed: Boolean(result.replayed),
          cacheHit: Boolean(result.replayed),
          keyId: resolvedKeyId,
          alias: keyInfo.label,
          provider: keyInfo.provider,
          scope,
          responseFormat,
          ...(responseFormat === 'json' ? { json: parsedJson } : {}),
          attempts,
          costStatus,
          priceStatus: snapshot?.price_status ?? 'PRICE_UNKNOWN',
          actualCost: snapshot?.actual_cost ?? null,
          estimatedCost,
          cacheSavedAmount: snapshot?.cache_saved_amount ?? 0,
          pricingVersion: snapshot?.pricing_version ?? null,
          billing: {
            entrypoint: snapshot?.entrypoint ?? entrypoint,
            budgetAccounting: result.replayed ? 'replay' : !snapshot || estimatedCost == null
              ? 'pending' : (costStatus !== 'ACTUAL' || snapshot.price_status !== 'VERIFIED_CURRENT') ? 'estimated' : 'metered',
          },
          currency,
          latencyMs,
        };
      } catch (err) {
        lastError = err;
        const nonRetriable = err instanceof Fault && [400, 401, 403, 404, 409].includes(err.status);
        if (err.details?.modelCallReceipt || nonRetriable || attempts > retries) break;
      }
    }

    const receipt=lastError?.details?.modelCallReceipt;
    let failureCost;
    if (this.pricingCenter && receipt?.stage!=='not_sent' && !(lastError instanceof Fault && [400, 401, 403, 404, 409].includes(lastError.status))) {
      failureCost=this.pricingCenter.recordCallSnapshot({
        requestId,
        agentId,
        projectId,
        scope,
        provider: keyInfo.provider,
        modelId: keyInfo.model,
        state: 'failed',
        cacheHit: false,
        usage: receipt?.usage ?? null,
        providerRequestId: receipt?.providerRequestId ?? receipt?.providerTraceId ?? null,
        errorCode: lastError?.code || 'GATEWAY_CALL_FAILED',
        entrypoint,
      });
    }

    this.logCall({
      requestId,
      agentId,
      scope,
      projectId,
      keyId: resolvedKeyId,
      keyLabel: keyInfo.label,
      provider: keyInfo.provider,
      model: keyInfo.model,
      responseFormat,
      attempts,
      promptChars: inputChars,
      answerChars: 0,
      estimatedCost: failureCost?.actual_cost ?? failureCost?.estimated_cost ?? 0,
      currency: meta.currency,
      state: 'failed',
      errorCode: lastError?.code || 'GATEWAY_CALL_FAILED',
      latencyMs: Date.now() - startMs,
    });
    throw lastError;
  }

  logCall(entry) {
    this.lib.db.prepare(`
      INSERT INTO model_gateway_logs(
        id, workspace_id, request_id, agent_id, scope, project_id,
        key_id, key_label, provider, model, response_format, attempts,
        prompt_chars, answer_chars, estimated_cost, currency, state, error_code, latency_ms, at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      uuid(), this.wsId(), entry.requestId, entry.agentId, entry.scope, entry.projectId ?? null,
      entry.keyId, entry.keyLabel, entry.provider, entry.model, entry.responseFormat, entry.attempts,
      entry.promptChars, entry.answerChars, entry.estimatedCost, entry.currency,
      entry.state, entry.errorCode, entry.latencyMs, this.clock().toISOString(),
    );
  }

  listLogs({ limit = 50, keyId = null, agentId = null } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(`
      SELECT id, request_id AS requestId, agent_id AS agentId, scope, project_id AS projectId,
             key_id AS keyId, key_label AS keyLabel, provider, model, response_format AS responseFormat,
             attempts, prompt_chars AS promptChars, answer_chars AS answerChars,
             CASE WHEN state='failed' AND estimated_cost=0 THEN NULL ELSE estimated_cost END AS estimatedCost,
             currency, state, error_code AS errorCode,
             latency_ms AS latencyMs, at
      FROM model_gateway_logs
      WHERE workspace_id = ?
        AND (? IS NULL OR key_id = ?)
        AND (? IS NULL OR agent_id = ?)
      ORDER BY at DESC
      LIMIT ?
    `).all(this.wsId(), keyId, keyId, agentId, agentId, lim);
    return { logs: rows };
  }
}
