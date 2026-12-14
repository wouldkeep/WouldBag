import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AIError, normalizeProviderUsage } from './ai-chat.mjs';
import { must, owner } from './core.mjs';

export const localProvider = 'local-transformers';
export const localAdapter = 'transformers-nf4';
const workerFile = null;
const aliasPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const hashPattern = /^[a-f0-9]{64}$/;

function fault(code, message, status = 503) {
  return new AIError(code, message, status);
}

function readConfiguration(lib, bootstrap) {
  const path = join(bootstrap, 'local-models.json');
  if (!existsSync(path)) return [];
  const st = lstatSync(path);
  must(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size <= 65536,
    'LOCAL_MODEL_CONFIG', '本机模型配置文件无效。');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  must(raw.version === 1 && raw.workspaceId === lib.setting('workspaceId') &&
    raw.recoveryGeneration === lib.setting('recoveryGeneration') && Array.isArray(raw.profiles) && raw.profiles.length <= 4,
  'LOCAL_MODEL_CONFIG', '本机模型配置不属于当前资料库。');
  const seen = new Set();
  for (const p of raw.profiles) {
    must(p.protocol === 'transformers-nf4-v1' && aliasPattern.test(p.alias) && !seen.has(p.alias) &&
      /^[\w./:-]{1,160}$/.test(p.model) && isAbsolute(p.python ?? '') && isAbsolute(p.snapshot ?? '') &&
      /^[a-f0-9]{40}$/.test(p.lock?.revision ?? '') && hashPattern.test(p.lock.generationConfigSha256 ?? '') &&
      hashPattern.test(p.lock.chatTemplateSha256 ?? '') && p.lock.files && p.lock.versions,
    'LOCAL_MODEL_CONFIG', '本机 Transformers 配置不完整。');
    seen.add(p.alias);
  }
  return raw.profiles;
}

function post(endpoint, token, body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = request({
      hostname: '127.0.0.1', port: endpoint, path: '/v1/chat/completions', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(180000),
    }, response => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 128000) response.destroy(fault('LOCAL_MODEL_RESPONSE_LIMIT', '本机模型响应超出大小限制。'));
        else chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { reject(fault('LOCAL_MODEL_RESPONSE', '本机模型响应格式无效。')); }
      });
    });
    req.once('error', error => reject(error.name === 'AbortError'
      ? fault('AI_TIMEOUT', '等待本机模型响应超时。', 504)
      : fault('LOCAL_MODEL_DISCONNECTED', '本机推理进程的连接中断。')));
    req.end(data);
  });
}

class TransformersWorker {
  constructor(profile) {
    this.profile = profile;
    this.active = false;
    this.child = null;
    this.status = 'idle';
  }

  async launch() {
    if (!workerFile) throw Error('Local model weights and runner not included in the preview.');
    if (this.child?.exitCode === null && this.port) return;
    const token = randomBytes(32).toString('hex');
    this.status = 'starting';
    this.errorCode = null;
    const localEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(?:SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|ProgramFiles(?:\(x86\))?|ProgramData|CUDA_PATH(?:_V[\w]+)?|CUDA_HOME|CUDA_VISIBLE_DEVICES|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key)));
    const child = spawn(this.profile.python, ['-I', '-B', '-u', workerFile], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...localEnv, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
    });
    this.child = child;
    let stdout = '';
    try {
      const ready = await new Promise((resolve, reject) => {
        const unavailable = () => reject(fault('LOCAL_MODEL_STARTUP', '无法启动本机 Transformers 进程。'));
        const timer = setTimeout(() => reject(fault('LOCAL_MODEL_STARTUP_TIMEOUT', '加载本机模型超时。')), 115000);
        timer.unref();
        const settle = fn => value => { clearTimeout(timer); fn(value); };
        child.once('error', settle(unavailable));
        child.once('close', settle(unavailable));
        child.stdin.on('error', settle(unavailable));
        child.stdout.on('data', chunk => {
          stdout += chunk.toString('utf8');
          if (stdout.length > 4096) return settle(unavailable)();
          if (!stdout.includes('\n')) return;
          try {
            const value = JSON.parse(stdout.split('\n', 1)[0]);
            if (/^LOCAL_MODEL_[A-Z0-9_]{1,40}$/.test(value.error ?? '')) {
              settle(reject)(fault(value.error, '本机模型启动检查失败。'));
            } else if (Number.isSafeInteger(value.port) && value.port > 1024 && value.port <= 65535 &&
                value.profile === this.profile.protocol) {
              settle(resolve)(value);
            } else settle(unavailable)();
          } catch { settle(unavailable)(); }
        });
        child.stdin.write(JSON.stringify({ token, profile: this.profile }) + '\n');
      });
      this.port = ready.port;
      this.token = token;
      this.status = 'ready';
      child.once('close', () => {
        if (this.child !== child) return;
        this.child = null;
        this.port = null;
        this.token = null;
        if (this.status !== 'error') this.status = 'idle';
      });
    } catch (error) {
      child.kill();
      this.status = 'error';
      this.errorCode = error.code;
      throw error;
    }
  }

  async invoke(input, beforeSend, onReceipt) {
    if (this.active) throw fault('LOCAL_MODEL_BUSY', '本机 GPU 正在执行一次推理，可稍后使用原请求编号。', 429);
    this.active = true;
    clearTimeout(this.idle);
    try {
      await this.launch();
      // Recheck the owner's grant immediately before any prompt enters the worker.
      beforeSend();
      const response = await post(this.port, this.token, {
        model: this.profile.model, messages: input.messages, seed: input.seed, request_id: input.requestId, stream: false,
      });
      const { body, status } = response;
      const error = body?.error?.code;
      const providerErrorCode = /^LOCAL_MODEL_[A-Z0-9_]{1,40}$/.test(error ?? '') ? error : undefined;
      onReceipt({ stage: 'headers_received', httpStatus: status, providerErrorCode });
      if (status !== 200) throw fault(providerErrorCode ?? 'LOCAL_MODEL_RESPONSE', providerErrorCode === 'LOCAL_MODEL_CONTEXT_LIMIT'
        ? '对话超过已锁定的 9216 输入 token 上限。' : '本机模型未完成请求。', status);
      const choice = body.choices?.[0];
      const proof = body.wouldbag;
      const usage = normalizeProviderUsage(body.usage);
      const expectedId = 'wb-local-' + input.requestId;
      if (body.id !== expectedId || body.model !== this.profile.model || !usage || typeof choice?.message?.content !== 'string' ||
          !['stop', 'length', 'unknown'].includes(choice.finish_reason) || !proof ||
          proof.profile !== this.profile.protocol || proof.seed !== input.seed || proof.revision !== this.profile.lock.revision ||
          proof.generationConfigSha256 !== this.profile.lock.generationConfigSha256 ||
          !['renderedPromptSha256', 'outputTokenIdsSha256', 'rawAnswerSha256'].every(key => hashPattern.test(proof[key] ?? '')) ||
          createHash('sha256').update(choice.message.content).digest('hex') !== proof.rawAnswerSha256) {
        throw fault('LOCAL_MODEL_RESPONSE', '本机模型回执与绑定的推理配置不符。');
      }
      const provenance = {
        profile: proof.profile, revision: proof.revision, seed: proof.seed, generationConfigSha256: proof.generationConfigSha256,
        renderedPromptSha256: proof.renderedPromptSha256, outputTokenIdsSha256: proof.outputTokenIdsSha256,
        rawAnswerSha256: proof.rawAnswerSha256, terminalEos: proof.terminalEos === true,
        nf4Layers: proof.nf4Layers, inferenceMs: proof.inferenceMs,
      };
      onReceipt({ stage: 'body_received', providerRequestId: expectedId, finishReason: choice.finish_reason, usage, provenance });
      return { answer: choice.message.content, usage, providerRequestId: expectedId, provenance };
    } finally {
      this.active = false;
      this.idle = setTimeout(() => this.close(), 300000);
      this.idle.unref();
    }
  }

  close() {
    clearTimeout(this.idle);
    this.child?.kill();
    this.child = null;
    this.port = null;
    this.token = null;
    this.status = 'idle';
  }
}

export class ManagedLocalModels {
  constructor(lib, bootstrap) {
    let profiles;
    try { profiles = readConfiguration(lib, bootstrap); }
    catch { console.error('[wouldbag] LOCAL_MODEL_CONFIG_INVALID'); profiles = []; }
    this.workers = new Map(profiles.map(profile => [profile.alias, new TransformersWorker(profile)]));
  }

  requireProfile(alias, model = null) {
    const worker = this.workers.get(alias);
    if (!worker || (model !== null && worker.profile.model !== model)) {
      throw fault('LOCAL_MODEL_NOT_CONFIGURED', '此模型未绑定当前 Windows 资料库中的本机推理配置。');
    }
    return worker;
  }

  describe(alias, model, binding = null) {
    const worker = this.workers.get(alias);
    if (!worker || worker.profile.model !== model || (binding && binding !== 'wouldbag-local:'+alias+'/'+worker.profile.lock.revision))
      return { state: 'not_configured' };
    const { profile, status: state, errorCode } = worker;
    return { state, engine: profile.protocol, revision: profile.lock.revision, inputTokenLimit: 9216,
      outputTokenLimit: 256, generationConfigSha256: profile.lock.generationConfigSha256, ...(errorCode ? { errorCode } : {}) };
  }

  invoke(key, input, beforeSend, onReceipt) {
    const worker = this.requireProfile(key.label, key.model);
    if (key.endpoint !== 'wouldbag-local:'+key.label+'/'+worker.profile.lock.revision)
      throw fault('LOCAL_MODEL_REVISION_CHANGED', '本机快照与当前模型登记的修订不一致。');
    return worker.invoke(input, beforeSend, onReceipt);
  }

  enroll(actor, gateway, alias) {
    owner(actor);
    const worker = this.requireProfile(alias);
    const { profile } = worker;
    const key = gateway.vault.enrollLocal(actor, { alias, model: profile.model, revision: profile.lock.revision });
    gateway.setModelMetadata(actor, key.id, { adapter: localAdapter, contextLimit: 9216,
      capabilities: ['chat', 'local', 'seeded', 'nf4'], inputTypes: ['text', 'messages'], outputTypes: ['text', 'json'] });
    const current = gateway.pricingCenter.resolveActivePricing(localProvider, profile.model);
    if (!current) gateway.pricingCenter.upsertPricing(actor, {
      provider: localProvider, model_id: profile.model, model_version: profile.lock.revision,
      input_price: 0, output_price: 0, currency: 'USD',
      price_source: 'WouldBag 本机 GPU 推理，无供应商 API 费用',
    });
    return { ...key, local: this.describe(alias, profile.model) };
  }

  close() {
    for (const worker of this.workers.values()) worker.close();
  }
}
