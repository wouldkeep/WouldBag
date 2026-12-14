import { runLibraryCommands } from './library-command-relay.mjs';
import { postBridgeRequest, RemoteFault } from './nas-bridge.mjs';
import { desktopProjectProtocol } from './mcp-common-tools.mjs';
import { planDraftProtocol } from './web/nas-bridge-format.mjs';
import { MAX_PACKET_BYTES } from './web/chat-plan-packet.mjs';

const primary = 'https://primary.invalid';
const alternate = 'https://alternate.invalid';
const heartbeatMs = 15_000;

async function readReply(response, limit) {
  if (!response.body || !response.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) {
    await response.body?.cancel();
    throw Error('云端回复格式无效。');
  }
  const reader = response.body.getReader(), chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) throw Error('云端回复过大。');
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    return { json: async () => body };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Lives with the native library, so connection and shutdown follow the same owner and workspace.
export class WindowsLibraryBridge {
  #pair;

  constructor(lib, pair, { fetcher = fetch, interval = heartbeatMs, execute, planDrafts = false, onSync, hostPresence } = {}) {
    this.lib = lib;
    this.fetcher = fetcher;
    this.interval = interval;
    this.execute = execute;
    this.planDrafts = planDrafts;
    this.onSync = onSync;
    this.hostPresence = hostPresence;
    this.abort = new AbortController();
    this.origin = primary;
    this.failures = 0;
    this.info = { state: 'unpaired', lastConnectedAt: null, httpStatus: null };
    if (pair) this.info.state = 'pairing-disabled';
  }

  status() { return { ...this.info }; }

  schedule(delay) {
    this.timer = setTimeout(() => { this.inFlight = this.poll(); }, delay);
    this.timer.unref();
  }

  async poll() {
    const signal = this.abort.signal;
    if (this.lib.setting('workspaceId') !== this.#pair.workspaceId) {
      this.info.state = 'wrong-library';
      return;
    }
    let delay = this.interval;
    try {
      await runLibraryCommands(this.lib, (operation, body) => this.call(operation, body), 'windows', { signal, execute:this.execute });
      if (signal.aborted) return;
      this.failures = 0;
      this.info = { state: 'online', lastConnectedAt: new Date().toISOString(), httpStatus: null };
      this.onSync?.();
    } catch (error) {
      if (signal.aborted) return;
      const httpStatus = error instanceof RemoteFault ? error.status : null;
      this.info = { ...this.info, state: 'retrying', httpStatus };
      delay = Math.min(this.interval, 5000 * 2 ** Math.min(this.failures++, 4));
    }
    if (!signal.aborted) this.schedule(delay);
  }

  async call(operation, body) {
    const signal = this.abort.signal;
    let failure;
    for (const origin of [this.origin, this.origin === primary ? alternate : primary]) {
      signal.throwIfAborted();
      if (body.workspaceId !== this.#pair.workspaceId || this.lib.setting('workspaceId') !== body.workspaceId) {
        throw Error('当前资料库与配对记录不同。');
      }
      try {
        const hostAccess = ['library-poll','library-complete'].includes(operation) ? this.hostPresence?.() : undefined;
        const request={...body,...(this.execute?{projectTools:desktopProjectProtocol}:{}),
          ...(this.planDrafts?{planDrafts:planDraftProtocol}:{}), ...(hostAccess?{hostAccess}:{})};
        const response = await postBridgeRequest(origin, this.#pair, operation, request, {
          fetcher: this.fetcher,
          signal: AbortSignal.any([signal, AbortSignal.timeout(operation==='library-bundle-download'?120000:12000)]),
        });
        if(operation==='library-bundle-download'){this.origin=origin;return response;}
        const limit = ['library-plan-payload','library-plan-list'].includes(operation) ? MAX_PACKET_BYTES + 8192 :
          operation === 'library-poll' ? 400_000 : 65_536;
        const reply = await readReply(response, limit);
        this.origin = origin;
        return reply;
      } catch (error) { failure = error; }
    }
    throw failure;
  }

  async reportApproval(operationId,name){
    const body={workspace:'windows',workspaceId:this.lib.setting('workspaceId'),recoveryGeneration:this.lib.setting('recoveryGeneration'),
      operationId,phase:'awaiting-windows-approval',name};
    const result=await (await this.call('library-progress',body)).json();
    if(result.operationId!==operationId)throw Error('此迁移申请已失效。');
  }

  callPlan(operation, body = {}) {
    if (!this.#pair || !this.planDrafts) throw Error('请先配对此 Windows 本地库。');
    return this.call(operation, { ...body, workspace:'windows', workspaceId:this.lib.setting('workspaceId'),
      recoveryGeneration:this.lib.setting('recoveryGeneration') }).then(reply => reply.json());
  }

  async stop() {
    clearTimeout(this.timer);
    this.abort.abort();
    await this.inFlight;
    this.#pair = undefined;
  }
}
