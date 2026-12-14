import { must } from './core.mjs';

/**
 * Live runtime adapter for Gemini / Antigravity connecting to WouldBag AI Collaboration Hub.
 * Supports real heartbeat loop, task claiming with lease renewal, handler execution,
 * failure reporting, and SHA-256 verified deliverable submission.
 */
export class AntigravityHubAdapter {
  constructor({
    baseUrl,
    token,
    agentId = 'gemini-antigravity',
    heartbeatIntervalMs = 30_000,
    fetcher = fetch,
  } = {}) {
    must(typeof baseUrl === 'string' && baseUrl.startsWith('http'), 'ADAPTER_BASE_URL', '必须提供有效的 WouldBag 服务地址。');
    must(typeof token === 'string' && /^wba_[A-Za-z0-9_-]{43}$/.test(token), 'ADAPTER_TOKEN', '必须使用绑定 Agent 和项目的令牌。');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.agentId = agentId;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.fetcher = fetcher;
    this.timer = null;
    this.activeTaskId = null;
    this.activeLeaseId = null;
    this.running = false;
  }

  async request(path, { method = 'GET', body = null } = {}) {
    const res = await this.fetcher(this.baseUrl + path, {
      method,
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + this.token,
        'X-Wouldbag-Client': '1',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(`WouldBag API error ${res.status}`);
      err.code = /^[A-Z0-9_]{1,80}$/.test(data?.error?.code || '') ? data.error.code : 'HUB_HTTP_ERROR';
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async sendHeartbeat(metadata = {}) {
    return await this.request(`/api/v1/hub/agents/${encodeURIComponent(this.agentId)}/heartbeat`, {
      method: 'POST',
      body: {
        taskId: this.activeTaskId,
        leaseId: this.activeLeaseId,
        metadata: { runtime: 'antigravity-adapter-v1', ...metadata },
      },
    });
  }

  startHeartbeat(metadata = {}) {
    this.stopHeartbeat();
    this.running = true;
    this.timer = setInterval(() => {
      this.sendHeartbeat(metadata).catch(() => {});
    }, this.heartbeatIntervalMs);
    this.timer.unref?.();
  }

  stopHeartbeat() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async listQueuedTasks(projectId = null, executionMode = null) {
    const qs = new URLSearchParams({ agentId: this.agentId, status: 'queued' });
    if (projectId) qs.set('projectId', projectId);
    if (executionMode) qs.set('executionMode', executionMode);
    const { tasks } = await this.request('/api/v1/hub/tasks?' + qs.toString());
    return tasks || [];
  }

  async claimTask(taskId, executionMode = null) {
    const claimed = await this.request(`/api/v1/hub/tasks/${encodeURIComponent(taskId)}/claim`, {
      method: 'POST',
      body: { agentId: this.agentId, executionMode },
    });
    this.activeTaskId = claimed.task.id;
    this.activeLeaseId = claimed.leaseId;
    return claimed;
  }

  async submitDeliverable(payload) {
    return await this.request('/api/v1/hub/deliverables', {
      method: 'POST',
      body: {
        ...payload,
        agentId: this.agentId,
      },
    });
  }

  async submitTaskOutput(taskId, output) {
    return await this.request(`/api/v1/hub/tasks/${encodeURIComponent(taskId)}/submit`, {
      method: 'POST',
      body: {
        ...output,
        agentId: this.agentId,
      },
    });
  }

  async storeSigningCredential(input) {
    return await this.request('/api/v1/hub/vault/signing-credentials', {
      method: 'POST',
      body: { ...input, agentId: this.agentId, taskId: this.activeTaskId, leaseId: this.activeLeaseId },
    });
  }

  /**
   * Claims and executes a single queued task end-to-end:
   * heartbeat -> claim -> run handler -> submit deliverable / output (enters review, never self-completes)
   * or let the server manage the failed attempt through its lease.
   */
  async executeTask(taskId, handler, { executionMode = null, reportFailure = false } = {}) {
    await this.sendHeartbeat({ phase: 'claiming' });
    const claimed = await this.claimTask(taskId, executionMode);
    try {
      const result = await handler(claimed.task, {
        heartbeat: meta => this.sendHeartbeat({ phase: 'executing', ...meta }),
        request: (p, opts) => this.request(p, opts),
      });
      if (result?.deliverable) {
        const delivered = await this.submitDeliverable({
          ...result.deliverable,
          projectId: claimed.task.projectId,
          taskId: claimed.task.id,
          leaseId: claimed.leaseId,
        });
        return { status: 'submitted_for_review', task: claimed.task, deliverable: delivered.deliverable };
      }
      const submitted = await this.submitTaskOutput(claimed.task.id, { ...result, leaseId: claimed.leaseId });
      return { status: 'submitted_for_review', task: submitted.task };
    } catch (error) {
      if (reportFailure) {
        await this.request(`/api/v1/hub/tasks/${encodeURIComponent(taskId)}/fail`, {
          method: 'POST', body: { leaseId: claimed.leaseId, code: error.code },
        }).catch(() => {});
      }
      throw error;
    } finally {
      this.activeTaskId = null;
      this.activeLeaseId = null;
      await this.sendHeartbeat({ phase: 'idle' }).catch(() => {});
    }
  }
}
