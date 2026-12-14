import { readFileSync, lstatSync } from 'node:fs';
import { Readable } from 'node:stream';
import { must, now, sha } from './core.mjs';
import { runLibraryCommands } from './library-command-relay.mjs';
import { bridgeId, bridgeReview, bridgeTarget, bridgeWorkspace } from './web/nas-bridge-format.mjs';

const defaultOrigin = undefined; // No pre-configured relay for a review build.
const cadence = 20000;

function syncOrigin(value) {
  let url;
  try { url = typeof value === 'string' && value.length <= 512 ? new URL(value) : null; }
  catch { /* Report the same configuration error without printing a supplied URL. */ }
  if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw Error('请填写独立的 HTTPS 同步站点地址。');
  }
  return url.origin;
}

export function readNasBridgeConfig(filename) {
  if (!filename) return null;
  const info = lstatSync(filename);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 8192 || (process.platform !== 'win32' && (info.mode & 0o077))) throw Error('NAS 同步凭据文件权限或格式无效。');
  const data = JSON.parse(readFileSync(filename, 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(data.key) || !/^[A-Za-z0-9._~-]{24,4096}$/.test(data.siteToken)) throw Error('NAS 同步凭据无效。');
  return { key: data.key, siteToken: data.siteToken, origin: syncOrigin(data.origin ?? defaultOrigin) };
}

export class RemoteFault extends Error {
  constructor(status) { super('Cloud sync HTTP ' + status); this.status = status; }
}

export async function postBridgeRequest(origin, config, operation, body, { signal, fetcher = fetch }) {
  const response = await fetcher(origin + '/api/nas-bridge/' + operation, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', 'X-Wouldbag-Bridge-Key': config.key, 'OAI-Sites-Authorization': 'Bearer ' + config.siteToken },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new RemoteFault(response.status);
  }
  return response;
}

export class NasBridge {
  constructor(lib, projectFiles, config) {
    this.lib = lib;
    this.files = projectFiles;
    this.config = config;
    this.origin = syncOrigin(config.origin ?? defaultOrigin);
    this.abort = new AbortController();
    this.delayedTransfers = new Map();
    lib.db.exec(`CREATE TABLE IF NOT EXISTS nas_bridge_outbox (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, generation TEXT NOT NULL, operation TEXT NOT NULL,
      payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      retry_after INTEGER NOT NULL DEFAULT 0, last_http INTEGER, updated_at TEXT NOT NULL
    )`);
  }

  workspace() {
    return bridgeWorkspace({ workspaceId: this.lib.setting('workspaceId'), recoveryGeneration: this.lib.setting('recoveryGeneration') });
  }

  add(id, operation, payload, workspace) {
    const bytes = JSON.stringify(payload);
    const db = this.lib.db;
    db.prepare('INSERT OR IGNORE INTO nas_bridge_outbox (id,workspace_id,generation,operation,payload,updated_at) VALUES(?,?,?,?,?,?)')
      .run(id, workspace.workspaceId, workspace.recoveryGeneration, operation, bytes, now());
    must(db.prepare('SELECT payload FROM nas_bridge_outbox WHERE id=?').get(id).payload === bytes,
      'NAS_BRIDGE_CONFLICT', '已有不同的同步回执。', 409);
  }

  queueReview(proposal, projectRevision, state, reviewedAt = now()) {
    if (!proposal.handoff) return null;
    const workspace = this.workspace();
    if (JSON.stringify(workspace) !== JSON.stringify(bridgeWorkspace(proposal.context))) return null;
    const status = state === 'approved' ? 'applied' : 'rejected';
    const receipt = bridgeReview({ ...proposal.handoff, ...workspace, projectId: proposal.projectId, proposalId: proposal.id,
      status, baseRevision: proposal.baseRevision, appliedRevision: status === 'applied' ? projectRevision : null, reviewedAt });
    const sha256 = sha(JSON.stringify(receipt));
    this.add('review/' + proposal.id, 'review', { receipt, sha256 }, workspace);
    return { state: 'queued', sha256 };
  }

  async call(operation, body) {
    return postBridgeRequest(this.origin, this.config, operation, body, {
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(operation === 'download' ? 120000 : 12000)]),
    });
  }

  async send(row) {
    const payload = JSON.parse(row.payload);
    let state = 'sent';
    let http = null;
    try {
      const result = await (await this.call(row.operation, payload)).json();
      if (row.operation === 'review') {
        if (result.draftId !== payload.receipt.draftId || result.sha256 !== payload.sha256 || result.state !== payload.receipt.status) throw Error('审核回执回读不符。');
      } else if (result.transferId !== payload.transferId || result.state !== 'imported') throw Error('资料入库回执回读不符。');
    } catch (error) {
      if (this.abort.signal.aborted) return;
      http = error instanceof RemoteFault ? error.status : null;
      state = http === 409 || http === 422 ? 'conflict' : 'queued';
    }
    const delay = Math.min(600000, cadence * 2 ** Math.min(row.attempts, 5));
    this.lib.db.prepare('UPDATE nas_bridge_outbox SET state=?,attempts=attempts+1,retry_after=?,last_http=?,updated_at=? WHERE id=?')
      .run(state, Date.now() + delay, http, now(), row.id);
  }

  async pull(entry, workspace) {
    const target = bridgeTarget(entry.target);
    const transferId = bridgeId(entry.transferId);
    if (target.workspaceId !== workspace.workspaceId || target.recoveryGeneration !== workspace.recoveryGeneration) return;
    const id = 'import/' + transferId;
    if (this.lib.db.prepare('SELECT 1 FROM nas_bridge_outbox WHERE id=?').get(id)) return;
    if ((this.delayedTransfers.get(id) ?? 0) > Date.now()) return;
    const authorize = () => {
      const owner = this.lib.db.prepare('SELECT id,name FROM users LIMIT 1').get();
      must(owner && JSON.stringify(this.workspace()) === JSON.stringify(workspace), 'NAS_BRIDGE_WORKSPACE', '同步目标资料库已经改变。', 409);
      return { ...owner, role: 'owner', principalId: owner.id };
    };
    try {
      const project = this.lib.get(authorize(), target.projectId);
      must(project.kind === 'project' && !project.deletedAt, 'INVALID_PROJECT', '同步项目已经不可用。', 409);
      const response = await this.call('download', { transferId, target });
      const bytes = Number(response.headers.get('x-wouldbag-bundle-bytes'));
      const outcome = await this.files.importStream(Readable.fromWeb(response.body), bytes, authorize, project.id, transferId);
      if (outcome.files.some(file => file.status === 'failed')) throw Error('部分文件尚未入库。');
      this.add(id, 'imported', { transferId, target, files: outcome.files }, workspace);
      this.delayedTransfers.delete(id);
    } catch (error) {
      if (!this.abort.signal.aborted) this.delayedTransfers.set(id, Date.now() + 60000);
    }
  }

  async syncOnce() {
    if (this.running || this.abort.signal.aborted || !this.lib.initialized()) return;
    this.running = this.run();
    try { await this.running; } finally { this.running = null; }
  }

  async run() {
    const workspace = this.workspace();
    const sendPending = async () => {
      const rows = this.lib.db.prepare(`SELECT * FROM nas_bridge_outbox WHERE workspace_id=? AND generation=?
        AND state='queued' AND retry_after<=? ORDER BY rowid LIMIT 8`).all(workspace.workspaceId, workspace.recoveryGeneration, Date.now());
      for (const row of rows) {
        if (this.abort.signal.aborted) return;
        await this.send(row);
      }
    };
    await sendPending();
    if (this.abort.signal.aborted) return;
    let transfers;
    try { ({ transfers } = await (await this.call('queue', workspace)).json()); }
    catch { return; }
    if (!Array.isArray(transfers) || transfers.length > 12) return;
    for (const [id, until] of this.delayedTransfers) if (until <= Date.now()) this.delayedTransfers.delete(id);
    for (const entry of transfers) {
      if (this.abort.signal.aborted) return;
      await this.pull(entry, workspace);
    }
    await sendPending();
  }

  start() {
    if (this.timer || this.commandTimer || this.abort.signal.aborted) return;
    const tick = async () => {
      try { await this.syncOnce(); }
      catch { if (!this.abort.signal.aborted) console.error('[wouldbag] NAS 后台同步未完成，稍后重试。'); }
      finally { if (!this.abort.signal.aborted) this.timer = setTimeout(tick, cadence).unref(); }
    };
    const pollCommands = async () => {
      try {
        this.commandPoll = runLibraryCommands(this.lib, this.call.bind(this), 'nas');
        await this.commandPoll;
      } catch {
        if (!this.abort.signal.aborted) console.error('[wouldbag] NAS 资料库连接未完成，稍后重试。');
      } finally {
        this.commandPoll = null;
        if (!this.abort.signal.aborted) this.commandTimer = setTimeout(pollCommands, cadence).unref();
      }
    };
    this.timer = setTimeout(tick, 1000).unref();
    this.commandTimer = setTimeout(pollCommands, 1000).unref();
  }

  async stop() {
    clearTimeout(this.timer);
    clearTimeout(this.commandTimer);
    this.abort.abort();
    await Promise.allSettled([this.running, this.commandPoll]);
  }
}
