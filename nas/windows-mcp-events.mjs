import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';

const cursorKey = 'chatMcpEventsCursorV1';
const statuses = new Map([
  ['deliverable.pending_review', 'submitted'], ['task.completed', 'completed'],
  ['task.failed', 'failed'], ['task.requeued', 'retrying'],
  ['task.paused', 'stopped'],
]);
const agents = new Set(['codex', 'dsh', 'gemini-antigravity']);
const stateNames = new Set([...statuses.values(), 'receipt_updated', 'stopped']);
const codePattern = /^(CLI_AUTH_REQUIRED|CLI_QUOTA|CLI_TIMEOUT|CLI_FAILED|CLI_UNAVAILABLE|WORKER_TASK_FAILED|TASK_LEASE_EXPIRED|TASK_LEASE_INVALID)$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const privateNetworks = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) privateNetworks.addSubnet(address, prefix, 'ipv4');

export const publicCallbackAddress = address => isIPv4(address) && !privateNetworks.check(address, 'ipv4');
export function callbackUrl(value) {
  if (typeof value !== 'string' || value.length > 1500) throw Error('Invalid callback.');
  const target = new URL(value);
  if (target.protocol !== 'https:' || target.port || target.username || target.password || target.hash ||
      !/^[a-z0-9][a-z0-9.-]+\.[a-z][a-z0-9-]+$/i.test(target.hostname)) throw Error('Invalid callback.');
  return target;
}

export function signedHeaders(body, eventId, subscriptionId, keys, seconds = Math.floor(Date.now() / 1000)) {
  const canonical = `${eventId}.${seconds}.${body}`;
  const signatures = keys.map(value => {
    if (!/^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/.test(value)) throw Error('Invalid signing key.');
    const key = Buffer.from(value.slice(6), 'base64');
    try {
      if (key.length < 24 || key.length > 64) throw Error('Invalid signing key size.');
      return 'v1,' + createHmac('sha256', key).update(canonical).digest('base64');
    } finally {
      key.fill(0);
    }
  });
  return {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'webhook-id': eventId,
    'webhook-timestamp': String(seconds),
    'webhook-signature': signatures.join(' '),
    'X-MCP-Subscription-Id': subscriptionId,
  };
}

function pinnedRequest(target, address, { method, headers, body, responseLimit, signal }) {
  return new Promise((resolve, reject) => {
    const req = request(target, {
      method, headers, signal, agent: false, family: 4, autoSelectFamily: false,
      // Keep the original TLS hostname and pin this connection to the checked address.
      lookup: (_hostname, _options, done) => done(null, address, 4),
    }, reply => {
      const status = reply.statusCode;
      if (!responseLimit || status < 200 || status >= 300) {
        reply.destroy();
        resolve({ status, text: '' });
        return;
      }
      let text = '';
      reply.setEncoding('utf8');
      reply.on('data', piece => {
        text += piece;
        if (Buffer.byteLength(text) > responseLimit) reply.destroy(Error('HTTPS reply too large.'));
      });
      reply.on('error', reject);
      reply.on('end', () => resolve({ status, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function publicDns(hostname, signal) {
  const resolver = new URL('https://cloudflare-dns.com/dns-query');
  resolver.searchParams.set('name', hostname);
  resolver.searchParams.set('type', 'A');
  // The resolver itself is reached over authenticated HTTPS without using the local DNS answer.
  const reply = await pinnedRequest(resolver, '1.1.1.1', {
    method: 'GET', headers: { Accept: 'application/dns-json' }, responseLimit: 8192, signal,
  });
  if (reply.status !== 200) throw Error('Cannot resolve callback through public DNS.');
  const dns = JSON.parse(reply.text);
  return dns.Status === 0 && Array.isArray(dns.Answer)
    ? dns.Answer.filter(row => row.type === 1).map(row => row.data) : [];
}

export async function resolveCallbackAddress(hostname, signal, local = lookup, fallback = publicDns) {
  const rows = await local(hostname, { all: true, family: 4 }).catch(() => []);
  const addresses = rows.map(row => row.address);
  if (addresses.length && addresses.every(publicCallbackAddress)) return addresses[0];
  signal.throwIfAborted();
  const publicAnswers = await fallback(hostname, signal);
  if (!publicAnswers.length || !publicAnswers.every(publicCallbackAddress)) throw Error('Callback DNS unavailable.');
  return publicAnswers[0];
}

async function post(target, body, headers, verify, signal) {
  const address = await resolveCallbackAddress(target.hostname, signal);
  return pinnedRequest(target, address, {
    method: 'POST', headers, body, responseLimit: verify ? 4096 : 0, signal,
  });
}

export async function deliverMcpEvent(job, canRead, signal, send = post) {
  const verify = job.kind === 'verify';
  const projectId = verify ? job.projectId : job.body?.data?.projectId;
  if (projectId != null && !uuid.test(projectId)) return 'not_allowed';
  if (!canRead(projectId)) return 'not_allowed';
  let target;
  try { target = callbackUrl(job.callback); } catch { return verify ? 'challenge_failed' : 'rejected'; }
  const id = verify ? 'verify_' + randomUUID() : job.body?.eventId;
  if (!/^wb_[a-f0-9]{64}$/.test(job.subscriptionId) || (!verify &&
      (!/^evt_[a-f0-9]{64}$/.test(id) || job.body.name !== 'agent.task_status'))) return 'rejected';
  if (verify && (job.body?.type !== 'verification' || !uuid.test(job.body.challenge))) return 'challenge_failed';
  if (!Array.isArray(job.secrets) || !job.secrets.length || job.secrets.length > 2) return 'rejected';
  try {
    const event = job.body;
    let message;
    if (verify) {
      message = { type: 'verification', challenge: event.challenge };
    } else {
      const data = event.data;
      if (![data?.sourceEventId, data?.projectId, data?.taskId].every(value => uuid.test(value)) ||
        !agents.has(data.agentId) || !stateNames.has(data.status) || !Number.isFinite(Date.parse(event.timestamp))) {
        return 'rejected';
      }
      const { sourceEventId, projectId, taskId, agentId, status, code } = data;
      message = { eventId: id, name: event.name, timestamp: event.timestamp,
        data: { sourceEventId, projectId, taskId, agentId, status, ...(codePattern.test(code) ? { code } : {}) }, cursor: null };
    }
    const body = JSON.stringify(message);
    if (Buffer.byteLength(body) > 4096) return 'rejected';
    const headers = signedHeaders(body, id, job.subscriptionId, job.secrets);
    const result = await send(target, body, headers, verify, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
    if (verify) {
      if (result.status < 200 || result.status >= 300) return 'challenge_failed';
      const expected = Buffer.from(job.body.challenge);
      const actual = Buffer.from(String(JSON.parse(result.text)?.challenge ?? ''));
      return actual.length === expected.length && timingSafeEqual(actual, expected) ? 'ok' : 'challenge_failed';
    }
    if (result.status >= 200 && result.status < 300) return 'ok';
    if (result.status === 410) return 'gone';
    return result.status >= 500 || [408, 429].includes(result.status) ? 'retry' : 'rejected';
  } catch (error) {
    return verify ? (['AbortError', 'TimeoutError'].includes(error.name) ? 'timeout' : 'challenge_failed') : 'retry';
  }
}

function projectEvent(row) {
  let status = statuses.get(row.type);
  const agentId = row.agentId === 'antigravity' ? 'gemini-antigravity' : row.agentId;
  if (!status || !agents.has(agentId) || ![row.id, row.projectId, row.taskId].every(id => uuid.test(id))) return null;
  if (status === 'submitted') {
    const receipt = JSON.parse(row.output || 'null');
    if (!receipt || row.dedupeKey !== `task-review:${row.taskId}:${receipt.submissionId}`) {
      status = 'receipt_updated';
    } else if (/^\s*(?:STOP\b|执行已停止|任务已停止|预检未通过)/i.test(receipt.summary || '')) {
      status = 'stopped';
    }
  }
  const event = { eventId: row.id, taskId: row.taskId, projectId: row.projectId, agentId, status, timestamp: row.createdAt };
  if (codePattern.test(row.summary)) event.code = row.summary;
  return event;
}

export class WindowsMcpEvents {
  constructor({ hub, mcp, authorize, bridge }) {
    this.hub = hub;
    this.lib = hub.lib;
    this.mcp = mcp;
    this.authorize = authorize;
    this.bridge = bridge;
    this.abort = new AbortController();
    this.receipts = [];
    this.info = { state: 'waiting', subscriptions: 0, syncedAt: null };
    this.workspaceId = this.lib.setting('workspaceId');
    this.generation = this.lib.setting('recoveryGeneration');
    const saved = JSON.parse(this.lib.setting(cursorKey) || 'null');
    this.cursor = saved?.workspaceId === this.workspaceId && saved.generation === this.generation ? saved.cursor :
      this.lib.db.prepare('SELECT coalesce(max(rowid),0) AS high FROM hub_events WHERE workspace_id=?')
        .get(this.workspaceId).high;
    this.commitCursor(this.cursor);
  }

  snapshot() { return { ...this.info }; }

  commitCursor(cursor) {
    this.lib.setSetting(cursorKey, JSON.stringify({ workspaceId: this.workspaceId, generation: this.generation, cursor }));
    this.cursor = cursor;
  }

  canRead(projectId) {
    const allowed = this.hub.permissionCenter.resolve({ agentId: 'chatgpt', projectId, action: 'read', audit: false }).allowed;
    if (!allowed || projectId == null) return allowed;
    try {
      const project = this.mcp.activeProject(this.authorize(), projectId);
      return this.mcp.grantFor(projectId, project, 'chatgpt')?.permissions.read === true;
    } catch { return false; }
  }

  wake() {
    if (this.abort.signal.aborted || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sync();
    }, 150);
    this.timer.unref();
  }

  sync() {
    if (this.inFlight || this.abort.signal.aborted || this.bridge.status().state === 'unpaired') return;
    this.inFlight = this.exchange().catch(() => { this.info.state = 'retrying'; }).finally(() => {
      this.inFlight = null;
    });
  }

  async exchange() {
    const rows = this.lib.db.prepare(`
      SELECT e.rowid AS seq,e.id,e.type,e.project_id AS projectId,e.agent_id AS agentId,e.task_id AS taskId,
        e.created_at AS createdAt,e.summary,e.dedupe_key AS dedupeKey,t.output
      FROM hub_events e LEFT JOIN ai_agent_tasks t ON t.id=e.task_id AND t.workspace_id=e.workspace_id AND t.project_id=e.project_id
      WHERE e.workspace_id=? AND e.rowid>? ORDER BY e.rowid LIMIT 24
    `).all(this.workspaceId, this.cursor);
    // Send event fields only for authorized projects. Delivery repeats this check before using a callback.
    const events = rows.map(projectEvent).filter(event => event && this.canRead(event.projectId));
    const exchange = (events, receipts) => this.bridge.callPlan('library-events', { action: 'exchange', events, receipts });
    const reply = await exchange(events, this.receipts);
    if (this.abort.signal.aborted) return;
    if (reply?.accepted !== true || !Array.isArray(reply.jobs) || reply.jobs.length > 4) throw Error('Invalid exchange response.');
    this.receipts = [];
    if (rows.length) this.commitCursor(rows.at(-1).seq);
    let current = reply;
    for (let round = 0; round < 4 && current.jobs.length; round++) {
      this.receipts = await Promise.all(current.jobs.map(async job => ({
        jobId: job.id, lease: job.lease,
        outcome: await deliverMcpEvent(job, projectId => this.canRead(projectId), this.abort.signal),
      })));
      if (this.abort.signal.aborted) return;
      if (round === 3) break;
      current = await exchange([], this.receipts);
      if (current?.accepted !== true || !Array.isArray(current.jobs) || current.jobs.length > 4) throw Error('Invalid receipt response.');
      this.receipts = [];
    }
    this.info = { state: 'online', subscriptions: current.subscriptions, syncedAt: new Date().toISOString() };
  }

  async close() {
    this.abort.abort();
    clearTimeout(this.timer);
    await this.inFlight;
  }
}
