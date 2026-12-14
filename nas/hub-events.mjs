import { must, now, owner, uuid } from './core.mjs';

export const HUB_EVENT_TYPES = Object.freeze([
  'task.started',
  'task.completed',
  'task.failed',
  'task.blocked',
  'task.paused',
  'task.requeued',
  'agent.offline',
  'deliverable.pending_review',
  'model.quota_low',
  'stage.completed',
  'evidence.discovered',
  'decision.required',
]);

export const NOTIFICATION_CHANNELS = Object.freeze([
  { id: 'local-inbox', name: 'WouldBag 应用内通知中心', connected: true, builtin: true },
  { id: 'hermes', name: 'Hermes 桌面助理', connected: false, builtin: true, note: '预留通知适配器接口，待 Hermes 接入后启用' },
  { id: 'companion', name: '示例助手', connected: false, builtin: true, note: '预留通知适配器接口，待示例助手接入后启用' },
  { id: 'desktop-wake', name: '系统提醒', connected: false, builtin: true, note: '预留系统级提醒适配器接口' },
  { id: 'webhook', name: '自定义 Webhook', connected: false, builtin: true, note: '需配置目标 URL 后启用' },
]);

export class HubEventBus {
  constructor(lib, { clock = () => new Date() } = {}) {
    this.lib = lib;
    this.clock = clock;
    this.adapters = new Map();

    this.lib.db.exec(`
      CREATE TABLE IF NOT EXISTS hub_events (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        project_id TEXT,
        agent_id TEXT,
        task_id TEXT,
        deliverable_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload TEXT NOT NULL,
        dedupe_key TEXT,
        acknowledged INTEGER NOT NULL DEFAULT 0,
        acknowledged_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS hub_events_ws_at
        ON hub_events(workspace_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS hub_events_ws_dedupe
        ON hub_events(workspace_id, dedupe_key);
      CREATE TABLE IF NOT EXISTS hub_event_subscriptions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        event_types TEXT NOT NULL,
        project_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        config TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // Built-in local-inbox adapter
    this.adapters.set('local-inbox', {
      connected: true,
      deliver: async () => ({ delivered: true, channel: 'local-inbox' }),
    });
  }

  wsId() {
    return this.lib.setting('workspaceId') || 'uninitialized';
  }

  registerAdapter(channel, adapter) {
    must(typeof channel === 'string' && /^[a-z0-9][a-z0-9_-]{0,40}$/.test(channel), 'EVENT_CHANNEL_INVALID', '通知渠道名称无效。');
    must(adapter && typeof adapter.deliver === 'function', 'EVENT_ADAPTER_INVALID', '通知适配器必须提供 deliver 方法。');
    this.adapters.set(channel, { connected: true, ...adapter });
    return { channel, connected: true };
  }

  listChannels() {
    return NOTIFICATION_CHANNELS.map(ch => ({
      ...ch,
      connected: this.adapters.get(ch.id)?.connected === true,
    }));
  }

  emit(event = {}) {
    const type = String(event.type || '');
    must(HUB_EVENT_TYPES.includes(type), 'EVENT_TYPE_INVALID', `不支持的项目事件类型：${type}`);
    const ws = this.wsId();
    const dedupeKey = event.dedupeKey ? String(event.dedupeKey).slice(0, 200) : null;

    // Deduplicate: skip if an identical dedupeKey already exists
    if (dedupeKey) {
      const dup = this.lib.db.prepare(
        'SELECT id FROM hub_events WHERE workspace_id=? AND dedupe_key=? LIMIT 1',
      ).get(ws, dedupeKey);
      if (dup) return { emitted: false, deduplicated: true, id: dup.id };
    }

    const severity = ['info', 'warn', 'critical'].includes(event.severity)
      ? event.severity
      : (type === 'task.failed' || type === 'agent.offline' || type === 'model.quota_low' ? 'warn'
        : type === 'decision.required' ? 'critical' : 'info');
    const id = uuid();
    const ts = this.clock().toISOString();
    const title = String(event.title || type).slice(0, 240);
    const summary = String(event.summary || '').slice(0, 1000);
    const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};

    this.lib.db.prepare(`
      INSERT INTO hub_events(
        id, workspace_id, type, severity, project_id, agent_id, task_id, deliverable_id,
        title, summary, payload, dedupe_key, acknowledged, acknowledged_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
    `).run(
      id, ws, type, severity, event.projectId ?? null, event.agentId ?? null,
      event.taskId ?? null, event.deliverableId ?? null,
      title, summary, JSON.stringify(payload), dedupeKey, ts,
    );
    this.onStored?.();

    const formatted = {
      id, type, severity, projectId: event.projectId ?? null, agentId: event.agentId ?? null,
      taskId: event.taskId ?? null, deliverableId: event.deliverableId ?? null,
      title, summary, payload, dedupeKey, acknowledged: false, createdAt: ts,
    };

    // Dispatch to matching enabled subscriptions (best-effort async)
    const subs = this.lib.db.prepare(
      'SELECT * FROM hub_event_subscriptions WHERE workspace_id=? AND enabled=1',
    ).all(ws);
    for (const sub of subs) {
      const types = JSON.parse(sub.event_types || '[]');
      if (types.length && !types.includes('*') && !types.includes(type)) continue;
      if (sub.project_id && sub.project_id !== formatted.projectId) continue;
      const adapter = this.adapters.get(sub.channel);
      if (adapter?.deliver) {
        Promise.resolve(adapter.deliver(formatted, JSON.parse(sub.config || '{}'))).catch(() => {});
      }
    }

    return { emitted: true, deduplicated: false, event: formatted };
  }

  listEvents({ projectId = null, type = null, unacknowledgedOnly = false, limit = 50 } = {}) {
    const lim = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = this.lib.db.prepare(`
      SELECT id, type, severity, project_id AS projectId, agent_id AS agentId,
             task_id AS taskId, deliverable_id AS deliverableId, title, summary,
             payload, dedupe_key AS dedupeKey, acknowledged, acknowledged_at AS acknowledgedAt,
             created_at AS createdAt
      FROM hub_events
      WHERE workspace_id = ?
        AND (? IS NULL OR project_id = ?)
        AND (? IS NULL OR type = ?)
        AND (? = 0 OR acknowledged = 0)
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(this.wsId(), projectId, projectId, type, type, unacknowledgedOnly ? 1 : 0, lim);

    return {
      events: rows.map(r => ({
        ...r,
        acknowledged: r.acknowledged === 1,
        payload: JSON.parse(r.payload || '{}'),
      })),
    };
  }

  acknowledgeEvent(actor, eventId) {
    const ts = this.clock().toISOString();
    const res = this.lib.db.prepare(
      'UPDATE hub_events SET acknowledged=1, acknowledged_at=? WHERE id=? AND workspace_id=?',
    ).run(ts, eventId, this.wsId());
    must(res.changes === 1, 'EVENT_NOT_FOUND', '找不到指定事件。', 404);
    return { id: eventId, acknowledged: true, acknowledgedAt: ts };
  }

  upsertSubscription(actor, { id = null, channel, eventTypes = ['*'], projectId = null, enabled = true, config = {} } = {}) {
    owner(actor);
    must(typeof channel === 'string' && channel.trim().length > 0, 'EVENT_CHANNEL_REQUIRED', '请指定通知渠道。');
    const types = Array.isArray(eventTypes) ? [...new Set(eventTypes.map(String))] : ['*'];
    const subId = id || uuid();
    const ts = now();
    this.lib.db.prepare(`
      INSERT INTO hub_event_subscriptions(id, workspace_id, channel, event_types, project_id, enabled, config, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        channel=excluded.channel, event_types=excluded.event_types, project_id=excluded.project_id,
        enabled=excluded.enabled, config=excluded.config, updated_at=excluded.updated_at
    `).run(subId, this.wsId(), channel, JSON.stringify(types), projectId, enabled ? 1 : 0, JSON.stringify(config || {}), ts, ts);
    return { id: subId, channel, eventTypes: types, projectId, enabled: Boolean(enabled) };
  }

  listSubscriptions() {
    const rows = this.lib.db.prepare(
      'SELECT id, channel, event_types AS eventTypes, project_id AS projectId, enabled, config, created_at AS createdAt, updated_at AS updatedAt FROM hub_event_subscriptions WHERE workspace_id=? ORDER BY created_at DESC',
    ).all(this.wsId());
    return {
      subscriptions: rows.map(r => ({
        ...r,
        enabled: r.enabled === 1,
        eventTypes: JSON.parse(r.eventTypes || '[]'),
        config: JSON.parse(r.config || '{}'),
      })),
      channels: this.listChannels(),
    };
  }
}
