import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { must, owner, sha } from './core.mjs';
import { windowsVaultCodec } from './project-key-vault.mjs';

export const externalTicketContext = ticket => JSON.stringify([
  'WouldBag external Codex ticket v1', ticket.workspaceId, ticket.generation,
  ticket.projectId, ticket.taskId, ticket.worktree, ticket.id,
  ticket.baseUrl, ticket.expiresAt, ticket.instructionsSha256,
]);

export class ExternalCodexTickets {
  constructor({ hub, mcp, bootstrap, baseUrl, codec = windowsVaultCodec }) {
    this.hub = hub;
    this.mcp = mcp;
    this.directory = join(bootstrap, 'external-codex-tickets');
    this.baseUrl = baseUrl;
    this.codec = codec;
    this.active = new Map();
    this.closed = false;
  }

  supports(task) {
    return process.platform === 'win32' && task.agentId === 'codex'
      && task.executionMode === 'external' && task.taskType === 'coding';
  }

  async recoverStaleTickets() {
    const directory = await realpath(this.directory).catch(() => null);
    if (!directory || directory.toLowerCase() !== this.directory.toLowerCase()) return;
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const parsed = /^([a-f0-9-]{36})-([a-f0-9-]{36})\.json$/i.exec(entry.name);
      if (!entry.isFile() || !parsed) continue;
      const path = join(directory, entry.name);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.size > 16_384) continue;
      let file;
      try { file = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
      if (file?.version === 1 && file.taskId === parsed[1] && file.id === parsed[2] && file.sealed) {
        await rm(path, { force: true });
      }
    }
  }

  async prepare(actor, taskId, { projectId, confirmed, worktree }) {
    owner(actor);
    const task = this.hub.agentHub.getTaskStatus(taskId);
    must(this.supports(task) && task.projectId === projectId && confirmed === true,
      'EXTERNAL_CODEX_SCOPE', '请确认目标项目和指定的 Codex 代码任务。', 403);
    must(!this.closed && task.status === 'queued' && !this.active.has(taskId),
      'EXTERNAL_CODEX_STATE', '任务不可领取，或已签发仍有效的接入凭据。', 409);
    must(typeof worktree === 'string' && /^[A-Za-z]:[\\/]/.test(worktree) && isAbsolute(worktree),
      'EXTERNAL_CODEX_WORKTREE', '请填写独立 Git worktree 的本机绝对路径。');
    const active = {};
    this.active.set(taskId, active);
    try {
      const resolved = await realpath(worktree).catch(() => null);
      must(resolved && /^[A-Za-z]:[\\/]/.test(resolved), 'EXTERNAL_CODEX_WORKTREE', '无法打开本机 worktree。');
      const marker = join(resolved, '.git');
      const entry = await lstat(marker).catch(() => null);
      must(entry?.isFile() && !entry.isSymbolicLink() && entry.size <= 4096,
        'EXTERNAL_CODEX_WORKTREE', '请提供 Git linked worktree，目录式 .git 的主工作树不适用。');
      const pointer = (await readFile(marker, 'utf8')).trim();
      must(/^gitdir: .+[\\/]worktrees[\\/][^\\/]+$/i.test(pointer),
        'EXTERNAL_CODEX_WORKTREE', '无法确认这是独立的 Git linked worktree。');
      for (const action of ['read', 'deliverables']) this.hub.permissionCenter.assertAllowed({
        agentId: 'codex', projectId, action,
      });
      const current = this.hub.agentHub.getTaskStatus(taskId);
      must(!this.closed && current.status === 'queued' && current.projectId === projectId && this.supports(current),
        'EXTERNAL_CODEX_STATE', '任务状态在准备过程中已变化。', 409);
      const issued = this.mcp.issueOneShotTaskToken(actor, current);
      active.revoke = issued.revoke;
      const ticket = {
        version: 1, id: randomUUID(), baseUrl: this.baseUrl, ...this.mcp.context(),
        projectId, taskId, worktree: resolved, expiresAt: issued.expiresAt,
        instructionsSha256: sha(current.instructions),
      };
      const bytes = Buffer.from(issued.token, 'utf8');
      try {
        ticket.sealed = (await this.codec(true, bytes, externalTicketContext(ticket))).toString('base64');
      } finally {
        bytes.fill(0);
      }
      await mkdir(this.directory, { recursive: true });
      const directory = await realpath(this.directory);
      must(directory === this.directory || directory.toLowerCase() === this.directory.toLowerCase(),
        'EXTERNAL_CODEX_TICKET_PATH', '接入凭据目录已重定向。');
      must(!this.closed, 'EXTERNAL_CODEX_STATE', '本机接入服务已停止。', 409);
      active.path = join(directory, taskId + '-' + ticket.id + '.json');
      await writeFile(active.path, JSON.stringify(ticket) + '\n', { flag: 'wx' });
      if (this.closed) {
        await rm(active.path, { force: true });
        must(false, 'EXTERNAL_CODEX_STATE', '本机接入服务已停止。', 409);
      }
      const checkExpiry = () => {
        const remaining = issued.activeUntil() - Date.now();
        if (remaining <= 0) {
          void this.revoke(taskId).catch(() => {});
          return;
        }
        active.timer = setTimeout(checkExpiry, remaining);
        active.timer.unref();
      };
      checkExpiry();
      return { taskId, projectId, ticketPath: active.path, filename: basename(active.path), leaseOwner: issued.leaseOwner,
        expiresAt: new Date(issued.expiresAt).toISOString() };
    } catch (error) {
      await this.revoke(taskId);
      throw error;
    }
  }

  async revoke(taskId) {
    const active = this.active.get(taskId);
    if (!active) return;
    clearTimeout(active.timer);
    active.revoke?.();
    if (active.path) await rm(active.path, { force: true });
    this.active.delete(taskId);
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.active.keys()].map(taskId => this.revoke(taskId)));
  }
}
