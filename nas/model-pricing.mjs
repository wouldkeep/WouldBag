import { Fault, must, owner, uuid } from './core.mjs';

const PRICE_UNITS = Object.freeze({
  per_1m_tokens: 1_000_000,
  per_1k_tokens: 1_000,
});

const hasProviderUsage = usage => [usage?.input_tokens, usage?.output_tokens].every(value =>
  (typeof value === 'number' || typeof value === 'string' && value.trim()) &&
  Number.isSafeInteger(Number(value)) && Number(value) >= 0);

export const PRICE_STATUSES = Object.freeze([
  'VERIFIED_CURRENT',
  'VERIFIED_STALE',
  'ESTIMATED',
  'PRICE_UNKNOWN',
]);

export const DEFAULT_PRICE_STALE_DAYS = 90;

function roundCost(n) {
  return Number(Number(n || 0).toFixed(8));
}

export function computeEffectivePriceStatus(pricing, atIso = new Date().toISOString(), staleDays = DEFAULT_PRICE_STALE_DAYS) {
  if (!pricing) return 'PRICE_UNKNOWN';
  const stored = String(pricing.price_status || 'VERIFIED_CURRENT').toUpperCase();
  if (stored === 'ESTIMATED') return 'ESTIMATED';
  if (stored === 'VERIFIED_STALE') return 'VERIFIED_STALE';
  const atMs = Date.parse(atIso);
  if (pricing.effective_until && Number.isFinite(atMs) && Date.parse(pricing.effective_until) < atMs) {
    return 'VERIFIED_STALE';
  }
  if (pricing.verified_at && Number.isFinite(atMs)) {
    const verMs = Date.parse(pricing.verified_at);
    if (Number.isFinite(verMs) && (atMs - verMs) > staleDays * 86_400_000) {
      return 'VERIFIED_STALE';
    }
  }
  return 'VERIFIED_CURRENT';
}

/**
 * Pure, human-verifiable provider cost calculator.
 *
 * Rules:
 * 1. Unknown price -> returns `PRICE_UNKNOWN` (totalCost = null), NEVER `$0.00 USD`!
 * 2. Missing actual token usage -> returns `PENDING_USAGE` (actualCost = null), optionally with estimatedCost.
 * 3. Cached input tokens: when `pricing.cached_included_in_input === true` (e.g. OpenAI / DeepSeek),
 *    billable normal input = max(0, input_tokens - cached_input_tokens) so cached tokens are NEVER double-charged!
 * 4. Cache write price is applied ONLY when the provider's pricing record explicitly defines `cache_write_price !== null`.
 * 5. For providers without `cached_input_price`, cached tokens are billed at `input_price` (never borrowing another provider's rate).
 * 6. Multi-currency: preserves native currency and only computes `usd_equivalent_cost` when currency is USD or explicit `fx_rate_to_usd` is configured.
 */
export function calculateModelCallCost({
  pricing = null,
  usage = null,
  estimatedTokens = null,
  cacheHit = false,
  atIso = null,
} = {}) {
  if (!pricing) {
    return {
      cost_status: 'PRICE_UNKNOWN',
      price_status: 'PRICE_UNKNOWN',
      display_cost: 'PRICE_UNKNOWN',
      actual_cost: null,
      estimated_cost: null,
      usd_equivalent_cost: null,
      fx_rate_to_usd: null,
      cache_saved_amount: 0,
      currency: 'UNKNOWN',
      pricing_version: null,
      breakdown: {
        normal_input_tokens: 0,
        cached_input_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 0,
        normal_input_cost: null,
        cached_input_cost: null,
        cache_write_cost: null,
        output_cost: null,
      },
    };
  }

  const priceStatus = pricing.effective_price_status || computeEffectivePriceStatus(pricing, atIso || new Date().toISOString());
  const fxRate = pricing.currency === 'USD'
    ? 1
    : (pricing.fx_rate_to_usd !== null && pricing.fx_rate_to_usd !== undefined && Number(pricing.fx_rate_to_usd) > 0
      ? Number(pricing.fx_rate_to_usd)
      : null);
  const toUsd = (amt) => (amt !== null && amt !== undefined && fxRate !== null ? roundCost(Number(amt) * fxRate) : null);

  const divisor = PRICE_UNITS[pricing.price_unit] || 1_000_000;
  const inPrice = Number(pricing.input_price);
  const outPrice = Number(pricing.output_price);
  const cachedInPrice = pricing.cached_input_price === null || pricing.cached_input_price === undefined
    ? null
    : Number(pricing.cached_input_price);
  const cacheWritePrice = pricing.cache_write_price === null || pricing.cache_write_price === undefined
    ? null
    : Number(pricing.cache_write_price);
  const cachedIncluded = Boolean(pricing.cached_included_in_input);

  const hasActualUsage = hasProviderUsage(usage);

  const computeFor = (tok) => {
    const rawIn = Math.max(0, Number(tok.input_tokens || 0));
    const cachedIn = Math.max(0, Number(tok.cached_input_tokens || 0));
    const cacheWrite = Math.max(0, Number(tok.cache_write_tokens || 0));
    const outTok = Math.max(0, Number(tok.output_tokens || 0));

    const normalIn = cachedIncluded ? Math.max(0, rawIn - cachedIn) : rawIn;
    const effectiveCachedPrice = cachedInPrice !== null ? cachedInPrice : inPrice;
    const normalInCost = (normalIn / divisor) * inPrice;
    const cachedInCost = (cachedIn / divisor) * effectiveCachedPrice;
    const cacheWriteCost = cacheWritePrice !== null ? (cacheWrite / divisor) * cacheWritePrice : 0;
    const outputCost = (outTok / divisor) * outPrice;
    const total = normalInCost + cachedInCost + cacheWriteCost + outputCost;
    const savedFromProviderCache = cachedInPrice !== null && cachedIn > 0
      ? Math.max(0, (cachedIn / divisor) * (inPrice - cachedInPrice))
      : 0;

    return {
      normal_input_tokens: normalIn,
      cached_input_tokens: cachedIn,
      cache_write_tokens: cacheWrite,
      output_tokens: outTok,
      normal_input_cost: roundCost(normalInCost),
      cached_input_cost: roundCost(cachedInCost),
      cache_write_cost: roundCost(cacheWriteCost),
      output_cost: roundCost(outputCost),
      total_cost: roundCost(total),
      provider_cache_saved: roundCost(savedFromProviderCache),
    };
  };

  // Local idempotent cache hit -> 0 external cost, full cost saved!
  if (cacheHit) {
    const refTok = hasActualUsage ? usage : (estimatedTokens || { input_tokens: 0, output_tokens: 0 });
    const full = computeFor(refTok);
    return {
      cost_status: 'CACHE_ZERO',
      price_status: priceStatus,
      display_cost: `0 ${pricing.currency} (本地缓存命中)`,
      actual_cost: 0,
      estimated_cost: 0,
      usd_equivalent_cost: fxRate !== null ? 0 : null,
      fx_rate_to_usd: fxRate,
      cache_saved_amount: full.total_cost,
      currency: pricing.currency,
      pricing_version: pricing.pricing_version,
      breakdown: { ...full, normal_input_cost: 0, cached_input_cost: 0, cache_write_cost: 0, output_cost: 0 },
    };
  }

  if (!hasActualUsage) {
    const est = estimatedTokens ? computeFor(estimatedTokens) : null;
    return {
      cost_status: 'PENDING_USAGE',
      price_status: priceStatus,
      display_cost: est ? `待核算 (估算 ${est.total_cost.toFixed(6)} ${pricing.currency})` : '待核算 (缺少实际 Token)',
      actual_cost: null,
      estimated_cost: est ? est.total_cost : null,
      usd_equivalent_cost: null,
      fx_rate_to_usd: fxRate,
      cache_saved_amount: 0,
      currency: pricing.currency,
      pricing_version: pricing.pricing_version,
      breakdown: est || {
        normal_input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0,
        normal_input_cost: null, cached_input_cost: null, cache_write_cost: null, output_cost: null,
      },
    };
  }

  const calc = computeFor(usage);
  return {
    cost_status: 'ACTUAL',
    price_status: priceStatus,
    display_cost: `${calc.total_cost.toFixed(6)} ${pricing.currency}`,
    actual_cost: calc.total_cost,
    estimated_cost: calc.total_cost,
    usd_equivalent_cost: toUsd(calc.total_cost),
    fx_rate_to_usd: fxRate,
    cache_saved_amount: calc.provider_cache_saved,
    currency: pricing.currency,
    pricing_version: pricing.pricing_version,
    breakdown: calc,
  };
}

/**
 * WouldBag v0.2.8 Model Pricing Registry, Immutable Call Cost Snapshots & Unified Cost Statistics Center.
 */
export class ModelPricingAndCostCenter {
  constructor(lib, { eventBus = null, clock = () => new Date() } = {}) {
    this.lib = lib;
    this.eventBus = eventBus;
    this.clock = clock;

    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS model_pricing_registry (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        model_version TEXT NOT NULL DEFAULT '',
        currency TEXT NOT NULL DEFAULT 'USD',
        input_price REAL NOT NULL,
        output_price REAL NOT NULL,
        cached_input_price REAL,
        cache_write_price REAL,
        cached_included_in_input INTEGER NOT NULL DEFAULT 1,
        price_unit TEXT NOT NULL DEFAULT 'per_1m_tokens',
        effective_from TEXT NOT NULL,
        effective_until TEXT,
        price_source TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        pricing_version TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pricing_lookup
        ON model_pricing_registry(workspace_id, provider, model_id, effective_from DESC);

      CREATE TABLE IF NOT EXISTS model_call_cost_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        project_id TEXT,
        scope TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        model_version TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        cache_hit INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        usage_source TEXT NOT NULL DEFAULT 'missing',
        pricing_version TEXT,
        unit_input_price REAL,
        unit_output_price REAL,
        unit_cached_input_price REAL,
        unit_cache_write_price REAL,
        price_unit TEXT,
        cost_status TEXT NOT NULL,
        actual_cost REAL,
        estimated_cost REAL,
        cache_saved_amount REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'UNKNOWN',
        error_code TEXT,
        called_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cost_snap_ws_req
        ON model_call_cost_snapshots(workspace_id, request_id);
      CREATE INDEX IF NOT EXISTS idx_cost_snap_ws_at
        ON model_call_cost_snapshots(workspace_id, called_at DESC);

      CREATE TABLE IF NOT EXISTS cost_budget_alerts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        target_type TEXT NOT NULL, -- 'workspace' | 'agent' | 'project'
        target_id TEXT NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD',
        monthly_budget_limit REAL NOT NULL,
        warn_threshold_ratio REAL NOT NULL DEFAULT 0.8,
        hard_block INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cost_budget_target
        ON cost_budget_alerts(workspace_id, target_type, target_id);
    `);

    // Safe additive schema upgrade for RC1/RC2 databases -> RC3 (4-status pricing + explicit FX rate)
    const pCols = new Set(this.lib.db.prepare('PRAGMA table_info(model_pricing_registry)').all().map(c => c.name));
    if (!pCols.has('price_status')) this.lib.db.exec("ALTER TABLE model_pricing_registry ADD COLUMN price_status TEXT NOT NULL DEFAULT 'VERIFIED_CURRENT'");
    if (!pCols.has('fx_rate_to_usd')) this.lib.db.exec('ALTER TABLE model_pricing_registry ADD COLUMN fx_rate_to_usd REAL');
    if (!pCols.has('fx_rate_source')) this.lib.db.exec('ALTER TABLE model_pricing_registry ADD COLUMN fx_rate_source TEXT');

    const sCols = new Set(this.lib.db.prepare('PRAGMA table_info(model_call_cost_snapshots)').all().map(c => c.name));
    if (!sCols.has('price_status')) this.lib.db.exec("ALTER TABLE model_call_cost_snapshots ADD COLUMN price_status TEXT NOT NULL DEFAULT 'PRICE_UNKNOWN'");
    if (!sCols.has('entrypoint')) this.lib.db.exec("ALTER TABLE model_call_cost_snapshots ADD COLUMN entrypoint TEXT NOT NULL DEFAULT 'gateway'");
    if (!sCols.has('provider_request_id')) this.lib.db.exec('ALTER TABLE model_call_cost_snapshots ADD COLUMN provider_request_id TEXT');
    if (!sCols.has('fx_rate_to_usd')) this.lib.db.exec('ALTER TABLE model_call_cost_snapshots ADD COLUMN fx_rate_to_usd REAL');
    if (!sCols.has('usd_equivalent_cost')) this.lib.db.exec('ALTER TABLE model_call_cost_snapshots ADD COLUMN usd_equivalent_cost REAL');
  }

  wsId() {
    return this.lib.setting('workspaceId') || 'uninitialized';
  }

  nowIso() {
    return this.clock().toISOString();
  }

  /**
   * Register a verified provider price version (append-only versioned; NEVER overwrites historical snapshots!).
   */
  upsertPricing(actor, input = {}) {
    owner(actor);
    const provider = String(input.provider || '').trim().toLowerCase();
    const modelId = String(input.model_id || '').trim();
    const modelVersion = String(input.model_version || '').trim();
    const currency = String(input.currency || 'USD').trim().toUpperCase();
    const priceUnit = String(input.price_unit || 'per_1m_tokens').trim();
    const priceSource = String(input.price_source || '').trim();

    must(provider.length >= 2 && provider.length <= 60, 'PRICING_INPUT', '请提供有效的服务商名称（provider）。');
    must(modelId.length >= 1 && modelId.length <= 160, 'PRICING_INPUT', '请提供有效的模型 ID（model_id）。');
    must(/^[A-Z]{3}$/.test(currency), 'PRICING_INPUT', '币种必须为 3 位 ISO 代码（如 USD / CNY）。');
    must(Object.hasOwn(PRICE_UNITS, priceUnit), 'PRICING_INPUT', '计价单位仅支持 per_1m_tokens 或 per_1k_tokens。');
    must(priceSource.length >= 3, 'PRICING_SOURCE_REQUIRED', '必须填写价格来源（price_source），禁止猜测价格。');

    must([input.input_price, input.output_price].every(value =>
      typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')),
      'PRICING_INPUT', '请填写输入与输出价格，免费价格请明确填写 0。');
    const inputPrice = Number(input.input_price);
    const outputPrice = Number(input.output_price);
    must(Number.isFinite(inputPrice) && inputPrice >= 0, 'PRICING_INPUT', 'input_price 必须为非负数字。');
    must(Number.isFinite(outputPrice) && outputPrice >= 0, 'PRICING_INPUT', 'output_price 必须为非负数字。');

    const cachedInPrice = input.cached_input_price === null || input.cached_input_price === undefined || input.cached_input_price === ''
      ? null : Number(input.cached_input_price);
    if (cachedInPrice !== null) must(Number.isFinite(cachedInPrice) && cachedInPrice >= 0, 'PRICING_INPUT', 'cached_input_price 无效。');

    const cacheWritePrice = input.cache_write_price === null || input.cache_write_price === undefined || input.cache_write_price === ''
      ? null : Number(input.cache_write_price);
    if (cacheWritePrice !== null) must(Number.isFinite(cacheWritePrice) && cacheWritePrice >= 0, 'PRICING_INPUT', 'cache_write_price 无效。');

    const cachedIncluded = input.cached_included_in_input === false ? 0 : 1;
    const effectiveFrom = String(input.effective_from || this.nowIso());
    const effectiveUntil = input.effective_until ? String(input.effective_until) : null;
    const verifiedAt = String(input.verified_at || this.nowIso());
    const pricingVersion = String(input.pricing_version || `${provider}:${modelId}:${effectiveFrom.slice(0, 10)}:${uuid().slice(0, 6)}`);
    const rawStatus = String(input.price_status || 'VERIFIED_CURRENT').trim().toUpperCase();
    must(['VERIFIED_CURRENT', 'VERIFIED_STALE', 'ESTIMATED'].includes(rawStatus), 'PRICING_STATUS_INVALID', 'price_status 仅支持 VERIFIED_CURRENT / VERIFIED_STALE / ESTIMATED。');

    let fxRateToUsd = null;
    let fxRateSource = input.fx_rate_source ? String(input.fx_rate_source).trim() : null;
    if (currency === 'USD') {
      fxRateToUsd = 1.0;
      fxRateSource = fxRateSource || 'Native USD';
    } else if (input.fx_rate_to_usd !== null && input.fx_rate_to_usd !== undefined && input.fx_rate_to_usd !== '') {
      fxRateToUsd = Number(input.fx_rate_to_usd);
      must(Number.isFinite(fxRateToUsd) && fxRateToUsd > 0, 'PRICING_FX_INVALID', 'fx_rate_to_usd 须为正数。');
      must(fxRateSource && fxRateSource.length >= 3, 'PRICING_FX_SOURCE_REQUIRED', '配置非 USD 汇率折算时必须填写 fx_rate_source。');
    }

    const id = uuid();
    const ts = this.nowIso();

    this.lib.db.prepare(`
      INSERT INTO model_pricing_registry (
        id, workspace_id, provider, model_id, model_version, currency,
        input_price, output_price, cached_input_price, cache_write_price,
        cached_included_in_input, price_unit, effective_from, effective_until,
        price_source, verified_at, pricing_version, price_status, fx_rate_to_usd, fx_rate_source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, this.wsId(), provider, modelId, modelVersion, currency,
      inputPrice, outputPrice, cachedInPrice, cacheWritePrice,
      cachedIncluded, priceUnit, effectiveFrom, effectiveUntil,
      priceSource, verifiedAt, pricingVersion, rawStatus, fxRateToUsd, fxRateSource, ts,
    );
    const saved = this.lib.db.prepare('SELECT * FROM model_pricing_registry WHERE id=?').get(id);
    return { ...saved, effective_price_status: computeEffectivePriceStatus(saved, this.nowIso()) };
  }

  listPricing() {
    const now = this.nowIso();
    const rows = this.lib.db.prepare(
      'SELECT * FROM model_pricing_registry WHERE workspace_id=? ORDER BY provider, model_id, effective_from DESC, created_at DESC, rowid DESC',
    ).all(this.wsId()).map(r => ({
      ...r,
      effective_price_status: computeEffectivePriceStatus(r, now),
    }));
    return { pricing: rows };
  }

  resolveActivePricing(provider, modelId, atIso = null) {
    const at = atIso || this.nowIso();
    const prov = String(provider || '').trim().toLowerCase();
    const mid = String(modelId || '').trim();
    const row = this.lib.db.prepare(`
      SELECT * FROM model_pricing_registry
      WHERE workspace_id=? AND lower(provider)=? AND lower(model_id)=lower(?)
        AND effective_from <= ?
        AND (effective_until IS NULL OR effective_until >= ?)
      ORDER BY effective_from DESC, created_at DESC, rowid DESC
      LIMIT 1
    `).get(this.wsId(), prov, mid, at, at);
    if (row) {
      return { ...row, effective_price_status: computeEffectivePriceStatus(row, at) };
    }
    // Check if an expired historical price exists -> mark explicitly as VERIFIED_STALE rather than silently guessing
    const expired = this.lib.db.prepare(`
      SELECT * FROM model_pricing_registry
      WHERE workspace_id=? AND lower(provider)=? AND lower(model_id)=lower(?)
        AND effective_from <= ? AND effective_until IS NOT NULL AND effective_until < ?
      ORDER BY effective_until DESC, created_at DESC, rowid DESC
      LIMIT 1
    `).get(this.wsId(), prov, mid, at, at);
    if (expired) {
      return { ...expired, effective_price_status: 'VERIFIED_STALE' };
    }
    return null;
  }

  /**
   * Record an IMMUTABLE historical call cost snapshot (idempotent on request_id; NEVER overwritten by future price edits!).
   */
  recordCallSnapshot({
    requestId,
    agentId,
    projectId = null,
    scope = 'project',
    provider,
    modelId,
    modelVersion = '',
    state = 'completed',
    cacheHit = false,
    usage = null,
    estimatedTokens = null,
    errorCode = null,
    calledAt = null,
    entrypoint = 'gateway',
    providerRequestId = null,
  }) {
    const ts = calledAt || this.nowIso();
    const existing = this.lib.db.prepare(
      'SELECT * FROM model_call_cost_snapshots WHERE workspace_id=? AND request_id=?',
    ).get(this.wsId(), requestId);
    if (existing) return existing; // Immutable & idempotent!

    const pricing = this.resolveActivePricing(provider, modelId, ts);
    const calc = calculateModelCallCost({ pricing, usage, estimatedTokens, cacheHit, atIso: ts });

    const usageSource = cacheHit
      ? 'cache_hit'
      : (hasProviderUsage(usage) ? 'provider_actual' : (estimatedTokens ? 'estimated' : 'missing'));
    const tok = hasProviderUsage(usage)
      ? usage
      : (estimatedTokens || { input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0 });

    const snapshotId = uuid();
    this.lib.db.prepare(`
      INSERT INTO model_call_cost_snapshots (
        snapshot_id, workspace_id, request_id, agent_id, project_id, scope,
        provider, model_id, model_version, state, cache_hit,
        input_tokens, cached_input_tokens, cache_write_tokens, output_tokens,
        usage_source, pricing_version, unit_input_price, unit_output_price,
        unit_cached_input_price, unit_cache_write_price, price_unit,
        cost_status, price_status, actual_cost, estimated_cost, fx_rate_to_usd, usd_equivalent_cost,
        cache_saved_amount, currency, error_code, called_at, entrypoint, provider_request_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      snapshotId, this.wsId(), requestId, agentId, projectId ?? null, scope,
      String(provider || '').toLowerCase(), modelId, modelVersion || (pricing?.model_version || ''),
      state, cacheHit ? 1 : 0,
      Math.max(0, Number(tok.input_tokens || 0)),
      Math.max(0, Number(tok.cached_input_tokens || 0)),
      Math.max(0, Number(tok.cache_write_tokens || 0)),
      Math.max(0, Number(tok.output_tokens || 0)),
      usageSource,
      pricing?.pricing_version || null,
      pricing ? pricing.input_price : null,
      pricing ? pricing.output_price : null,
      pricing ? pricing.cached_input_price : null,
      pricing ? pricing.cache_write_price : null,
      pricing ? pricing.price_unit : null,
      calc.cost_status,
      calc.price_status,
      calc.actual_cost,
      calc.estimated_cost,
      calc.fx_rate_to_usd,
      calc.usd_equivalent_cost,
      calc.cache_saved_amount,
      calc.currency,
      errorCode || null,
      ts,
      entrypoint,
      providerRequestId,
    );

    const saved = this.lib.db.prepare('SELECT * FROM model_call_cost_snapshots WHERE snapshot_id=?').get(snapshotId);
    this._checkBudgetAlerts(agentId, projectId);
    return saved;
  }

  setBudgetAlert(actor, { target_type = 'workspace', target_id = 'default', currency = 'USD', monthly_budget_limit, warn_threshold_ratio = 0.8, hard_block = true }) {
    owner(actor);
    must(['workspace', 'agent', 'project'].includes(target_type), 'BUDGET_INPUT', 'target_type 须为 workspace / agent / project。');
    const limit = Number(monthly_budget_limit);
    must(Number.isFinite(limit) && limit >= 0, 'BUDGET_INPUT', '月度预算上限须为非负数字。');
    const ratio = Number(warn_threshold_ratio);
    must(Number.isFinite(ratio) && ratio > 0 && ratio <= 1, 'BUDGET_INPUT', '告警阈值须在 (0, 1] 之间。');
    const ts = this.nowIso();
    this.lib.db.prepare(`
      INSERT INTO cost_budget_alerts (
        id, workspace_id, target_type, target_id, currency, monthly_budget_limit, warn_threshold_ratio, hard_block, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, target_type, target_id) DO UPDATE SET
        currency=excluded.currency,
        monthly_budget_limit=excluded.monthly_budget_limit,
        warn_threshold_ratio=excluded.warn_threshold_ratio,
        hard_block=excluded.hard_block,
        updated_at=excluded.updated_at
    `).run(uuid(), this.wsId(), target_type, String(target_id), String(currency).toUpperCase(), limit, ratio, hard_block ? 1 : 0, ts);
    return this.getBudgetStatus();
  }

  assertWithinBudget({ agentId = null, projectId = null } = {}) {
    const status = this.getBudgetStatus();
    for (const b of status.budgets) {
      if (!b.hard_block) continue;
      const applies = b.target_type === 'workspace'
        || (b.target_type === 'agent' && b.target_id === agentId)
        || (b.target_type === 'project' && b.target_id === projectId);
      if (applies && b.current_spend >= b.monthly_budget_limit) {
        throw new Fault(
          'COST_BUDGET_EXCEEDED',
          `预算拦截：${b.target_type}:${b.target_id} 本月费用已达上限 (${b.current_spend.toFixed(6)} / ${b.monthly_budget_limit} ${b.currency})，已停止调用（不会自动增加预算）。`,
          403,
        );
      }
    }
  }

  _checkBudgetAlerts(agentId, projectId) {
    const status = this.getBudgetStatus();
    for (const b of status.budgets) {
      if (b.alert_triggered) {
        this.eventBus?.emit({
          type: 'cost.budget_alert',
          agentId,
          projectId,
          title: `预算告警：${b.target_type}:${b.target_id} 已达 ${(b.usage_ratio * 100).toFixed(1)}%`,
          summary: `本月费用 ${b.current_spend.toFixed(6)} / ${b.monthly_budget_limit} ${b.currency}（不自动加预算）。`,
          dedupeKey: `cost-budget:${b.target_type}:${b.target_id}:${b.month}`,
        });
      }
    }
  }

  getBudgetStatus() {
    const month = this.nowIso().slice(0, 7);
    const rules = this.lib.db.prepare('SELECT * FROM cost_budget_alerts WHERE workspace_id=?').all(this.wsId());
    const budgets = rules.map(r => {
      let sql = "SELECT COALESCE(SUM(COALESCE(actual_cost, estimated_cost, 0)), 0) AS spend FROM model_call_cost_snapshots WHERE workspace_id=? AND substr(called_at,1,7)=? AND currency=? AND state='completed'";
      const params = [this.wsId(), month, r.currency];
      if (r.target_type === 'agent') { sql += ' AND agent_id=?'; params.push(r.target_id); }
      if (r.target_type === 'project') { sql += ' AND project_id=?'; params.push(r.target_id); }
      const spend = roundCost(this.lib.db.prepare(sql).get(...params)?.spend || 0);
      const ratio = r.monthly_budget_limit > 0 ? spend / r.monthly_budget_limit : (spend > 0 ? 1 : 0);
      return {
        ...r,
        hard_block: Boolean(r.hard_block),
        month,
        current_spend: spend,
        usage_ratio: Number(ratio.toFixed(4)),
        alert_triggered: ratio >= r.warn_threshold_ratio,
        exceeded: spend >= r.monthly_budget_limit,
      };
    });
    return { month, budgets };
  }

  /**
   * Unified Cost Statistics Center (all 10 dimensions; strictly separates actual, estimated, unknown & cache saved).
   */
  getCostStatistics({ limitRecent = 50 } = {}) {
    const rows = this.lib.db.prepare(
      'SELECT * FROM model_call_cost_snapshots WHERE workspace_id=? ORDER BY called_at DESC',
    ).all(this.wsId());

    const initBucket = () => ({
      calls: 0,
      actual_cost: 0,
      usd_equivalent_cost: 0,
      estimated_cost: 0,
      cache_saved_amount: 0,
      unknown_price_calls: 0,
      stale_price_calls: 0,
      estimated_price_calls: 0,
      pending_usage_calls: 0,
      failed_calls: 0,
      failed_cost: 0,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
    });

    const addTo = (b, r) => {
      b.calls++;
      if (r.cost_status === 'ACTUAL') {
        b.actual_cost = roundCost(b.actual_cost + Number(r.actual_cost || 0));
        if (r.usd_equivalent_cost !== null && r.usd_equivalent_cost !== undefined) {
          b.usd_equivalent_cost = roundCost(b.usd_equivalent_cost + Number(r.usd_equivalent_cost || 0));
        }
      }
      if (r.cost_status === 'PENDING_USAGE' && r.estimated_cost !== null) {
        b.estimated_cost = roundCost(b.estimated_cost + Number(r.estimated_cost || 0));
      }
      if (r.cost_status === 'PRICE_UNKNOWN' || r.price_status === 'PRICE_UNKNOWN') b.unknown_price_calls++;
      if (r.price_status === 'VERIFIED_STALE') b.stale_price_calls++;
      if (r.price_status === 'ESTIMATED') b.estimated_price_calls++;
      if (r.cost_status === 'PENDING_USAGE') b.pending_usage_calls++;
      b.cache_saved_amount = roundCost(b.cache_saved_amount + Number(r.cache_saved_amount || 0));
      if (r.state === 'failed') {
        b.failed_calls++;
        b.failed_cost = roundCost(b.failed_cost + Number(r.actual_cost || r.estimated_cost || 0));
      }
      b.input_tokens += Number(r.input_tokens || 0);
      b.cached_input_tokens += Number(r.cached_input_tokens || 0);
      b.output_tokens += Number(r.output_tokens || 0);
    };

    const totals = initBucket();
    const byAgent = {};
    const byProject = {};
    const byModel = {};
    const byProvider = {};
    const byCurrency = {};
    const byDay = {};
    const byWeek = {};
    const byMonth = {};

    for (const r of rows) {
      addTo(totals, r);
      const day = String(r.called_at || '').slice(0, 10) || 'unknown';
      const month = day.slice(0, 7);
      const d = new Date(r.called_at);
      const weekKey = Number.isNaN(d.getTime()) ? 'unknown' : `${d.getUTCFullYear()}-W${String(Math.ceil((((d - new Date(Date.UTC(d.getUTCFullYear(), 0, 1))) / 86400000) + 1) / 7)).padStart(2, '0')}`;

      addTo(byAgent[r.agent_id] ||= initBucket(), r);
      addTo(byProject[r.project_id || '(non-project)'] ||= initBucket(), r);
      addTo(byModel[`${r.provider}/${r.model_id}`] ||= initBucket(), r);
      addTo(byProvider[r.provider] ||= initBucket(), r);
      addTo(byCurrency[r.currency || 'UNKNOWN'] ||= initBucket(), r);
      addTo(byDay[day] ||= initBucket(), r);
      addTo(byWeek[weekKey] ||= initBucket(), r);
      addTo(byMonth[month] ||= initBucket(), r);
    }

    return {
      totals,
      by_agent: byAgent,
      by_project: byProject,
      by_model: byModel,
      by_provider: byProvider,
      by_currency: byCurrency,
      by_period: { daily: byDay, weekly: byWeek, monthly: byMonth },
      monthly_trend: Object.entries(byMonth).sort(([a], [b]) => a.localeCompare(b)).map(([month, v]) => ({ month, ...v })),
      budget_status: this.getBudgetStatus(),
      recent_snapshots: rows.slice(0, Math.min(200, Math.max(1, Number(limitRecent) || 50))),
    };
  }
}
