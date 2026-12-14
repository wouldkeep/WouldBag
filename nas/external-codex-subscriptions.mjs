import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { must, owner } from './core.mjs';
import { createCli } from './agent-cli-worker.mjs';
import { cliTaskPayload } from './cli-task-policy.mjs';
import { nativeHostContract, requestsNativeHost } from './host-access-task.mjs';

const key = 'externalCodexSubscriptionsV1';
const chatKey = 'chatgptWindowsCodexAutoClaimV1';
const missingExecutorReason = '已自动领取。请配置本任务适用的外部执行器后恢复任务。';
const launchStoppedReason = '外部执行器已退出或中断，未核验到成果。请核对本机启动记录和已有副作用。';
const attemptKey = taskId => 'externalCodexAutoAttempt:' + taskId;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const drivePath = /^[A-Za-z]:[\\/]/;
const pollMs = 5_000;
const stamp = () => new Date().toISOString();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const childVariables = new Set([
  'allusersprofile', 'appdata', 'codex_home', 'commonprogramfiles', 'comspec',
  'home', 'homedrive', 'homepath', 'localappdata', 'number_of_processors', 'os',
  'path', 'pathext', 'programdata', 'programfiles', 'programfiles(x86)', 'programw6432',
  'systemdrive', 'systemroot', 'temp', 'tmp', 'userdomain', 'username', 'userprofile', 'windir',
]);

async function localPath(value, extension) {
  must(typeof value === 'string' && drivePath.test(value) && value.length <= 1024,
    'EXTERNAL_SUBSCRIPTION_PATH', '请输入 Windows 本机绝对路径。');
  const path = await realpath(value).catch(() => null);
  must(path && path.toLowerCase() === resolve(value).toLowerCase(),
    'EXTERNAL_SUBSCRIPTION_PATH', '本机路径不存在或已重定向。');
  const entry = await lstat(path);
  if (!extension) {
    const marker = await lstat(join(path, '.git')).catch(() => null);
    must(entry.isDirectory() && marker?.isFile() && marker.size <= 4096,
      'EXTERNAL_SUBSCRIPTION_WORKTREE', '请选择独立 Git worktree。');
    const link = (await readFile(join(path, '.git'), 'utf8')).trim();
    must(/^gitdir: .+[\\/]worktrees[\\/][^\\/]+$/i.test(link),
      'EXTERNAL_SUBSCRIPTION_WORKTREE', '无法确认这是独立 Git worktree。');
    return { path };
  }
  must(entry.isFile() && extname(path).toLowerCase() === extension && entry.size <= 256 * 1024,
    'EXTERNAL_SUBSCRIPTION_PATH', '执行器须为 .mjs，运行参数须为 .json，每个文件最多 256 KiB。');
  const bytes = await readFile(path);
  return { path, sha256: digest(bytes), bytes };
}

function assertHostLauncher(task, parameters) {
  if (!requestsNativeHost(task)) return;
  const binding = nativeHostContract(task);
  const config = JSON.parse(parameters.bytes);
  must(binding && config?.taskId === task.id && config.mode === binding.mode,
    'EXTERNAL_SUBSCRIPTION_HOST_MODE', '主机任务需要绑定此任务 ID 和对应的主机执行模式。', 409);
}

export class ExternalCodexSubscriptions {
  constructor({ hub, tickets, authorize, bootstrap, chatCli = null }) {
    this.hub = hub;
    this.lib = hub.lib;
    this.tickets = tickets;
    this.authorize = authorize;
    this.logs = join(bootstrap, 'external-codex-subscription-logs');
    this.chatCli = chatCli;
    this.chatEnabled = this.lib.setting(chatKey) === 'true';
    this.chatRun = null;
    this.chatLastRun = null;
    this.profiles = JSON.parse(this.lib.setting(key) || '[]');
    this.live = new Map();
    this.closed = false;
    this.polling = null;
    this.active = null;
    this.timer = setInterval(() => this.poll(), pollMs);
    this.timer.unref();
  }

  snapshot(actor) {
    owner(actor);
    return {
      available: true, pollSeconds: pollMs / 1000,
      chatAutoClaim: { enabled: this.chatEnabled, lastRun: this.chatLastRun },
      profiles: this.profiles.map(profile => {
        const attemptTaskId = profile.taskId || profile.lastTaskId;
        const attempt = attemptTaskId && this.attempt(attemptTaskId);
        const live = this.live.get(profile.id);
        const launched = this.active?.taskId === attemptTaskId;
        return {
          ...profile, lastPollAt: live?.lastPollAt ?? null, reason: live?.reason ?? null,
          lastAttempt: attempt && {
            ...attempt,
            status: attempt.status === 'started' && !launched ? 'interrupted' : attempt.status,
          },
        };
      }),
    };
  }

  attempt(taskId) {
    return JSON.parse(this.lib.setting(attemptKey(taskId)) || 'null');
  }

  saveProfiles(profiles) {
    this.lib.setSetting(key, JSON.stringify(profiles));
    this.profiles = profiles;
  }

  matches(profile, task) {
    if (!this.tickets.supports(task) || task.projectId !== profile.projectId) return false;
    if (profile.taskId || requestsNativeHost(task)) return task.id === profile.taskId;
    return profile.projectDefault === true || task.title.startsWith(profile.titlePrefix);
  }

  async update(actor, input) {
    owner(actor);
    if (input.action === 'retry-stopped-launch') return await this.retryStoppedLaunch(actor, input);
    if (input.action === 'chat-auto-claim') {
      must(typeof input.enabled === 'boolean', 'EXTERNAL_SUBSCRIPTION_INPUT', '请选择启用或暂停。');
      this.lib.setSetting(chatKey, String(input.enabled));
      this.chatEnabled = input.enabled;
      this.poll();
      return this.snapshot(actor);
    }
    if (input.action === 'toggle' || input.action === 'remove') {
      const profile = this.profiles.find(p => p.id === input.id);
      must(profile, 'EXTERNAL_SUBSCRIPTION_MISSING', '找不到这条自动领取规则。', 404);
      if (input.action === 'remove') {
        this.saveProfiles(this.profiles.filter(p => p.id !== profile.id));
        this.live.delete(profile.id);
      } else {
        must(typeof input.enabled === 'boolean', 'EXTERNAL_SUBSCRIPTION_INPUT', '请选择启用或暂停。');
        profile.enabled = input.enabled;
        this.saveProfiles(this.profiles);
      }
      this.poll();
      return this.snapshot(actor);
    }

    const { projectId, worktree, launcher, config, confirmed } = input;
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim().toLowerCase() : '';
    const titlePrefix = typeof input.titlePrefix === 'string' ? input.titlePrefix.trim() : '';
    must(input.action === 'add' && confirmed === true && uuid.test(projectId) &&
      (input.projectDefault===true ? !taskId&&!titlePrefix : taskId ? uuid.test(taskId) && !titlePrefix : titlePrefix.length >= 4 && titlePrefix.length <= 120),
      'EXTERNAL_SUBSCRIPTION_INPUT', '请选择项目，并填写任务 ID 或至少四个字符的任务标题前缀。');
    const project = this.tickets.mcp.activeProject(actor, projectId);
    const selected = { projectId, taskId, titlePrefix, projectDefault:input.projectDefault===true };
    const task = taskId ? this.hub.agentHub.getTaskStatus(taskId) : null;
    if (task) must(this.matches(selected, task),
      'EXTERNAL_SUBSCRIPTION_SCOPE', '任务必须属于此项目，并指定 Codex 外部代码执行。');
    const [tree, entry, parameters] = await Promise.all([
      localPath(worktree), localPath(launcher, '.mjs'), localPath(config, '.json'),
    ]);
    try { JSON.parse(parameters.bytes); }
    catch { must(false, 'EXTERNAL_SUBSCRIPTION_CONFIG', '运行参数文件必须是有效的 JSON。'); }
    assertHostLauncher(task, parameters);
    must(!this.closed && this.profiles.length < 32,
      'EXTERNAL_SUBSCRIPTION_LIMIT', '本机运行器已关闭或订阅数量已达上限。', 409);
    must(!this.profiles.some(p => p.projectId === projectId && p.taskId === taskId && p.titlePrefix === titlePrefix),
      'EXTERNAL_SUBSCRIPTION_EXISTS', '已有相同项目和匹配条件的自动领取规则。', 409);
    this.saveProfiles([...this.profiles, { id: randomUUID(), ...selected, projectTitle: project.title,
      worktree: tree.path, launcher: entry.path, launcherSha256: entry.sha256,
      config: parameters.path, configSha256: parameters.sha256, enabled: true, lastTaskId: null }]);
    this.poll();
    return this.snapshot(actor);
  }

  async retryStoppedLaunch(actor, { id, confirmed }) {
    owner(actor);
    const profile = this.profiles.find(item => item.id === id && item.enabled && item.taskId);
    must(confirmed === true && profile, 'EXTERNAL_SUBSCRIPTION_RETRY', '请选择已启用的精确任务规则并确认重试。');
    this.tickets.mcp.activeProject(actor, profile.projectId);
    this.permissions(profile);
    const [entry, params] = await Promise.all([
      localPath(profile.launcher, '.mjs'), localPath(profile.config, '.json'),
    ]);
    must(entry.sha256 === profile.launcherSha256 && params.sha256 === profile.configSha256,
      'EXTERNAL_SUBSCRIPTION_CHANGED', '执行器或参数文件已变更，请重新核验并保存规则。', 409);
    const task = this.hub.agentHub.getTaskStatus(profile.taskId);
    const attempt = this.attempt(task.id);
    must(!this.closed && this.profiles.includes(profile) && profile.enabled && this.matches(profile, task) &&
      task.status === 'paused' && task.blockedReason === launchStoppedReason &&
      ['failed','interrupted'].includes(attempt?.status),
    'EXTERNAL_SUBSCRIPTION_RETRY', '该任务没有可重试的中断启动记录。', 409);
    assertHostLauncher(task, params);
    this.permissions(profile);
    this.lib.db.exec('BEGIN IMMEDIATE');
    try {
      this.hub.agentHub.resumeTask(actor, task.id);
      const audit = { ...attempt, retryAuthorizedAt: stamp() };
      this.lib.setSetting(attemptKey(task.id) + ':retry:' + randomUUID(), JSON.stringify(audit));
      this.lib.setSetting(attemptKey(task.id), 'null');
      this.lib.db.exec('COMMIT');
    } catch (error) {
      this.lib.db.exec('ROLLBACK');
      throw error;
    }
    this.poll();
    return this.snapshot(actor);
  }

  poll() {
    if (this.closed || this.polling) return;
    this.polling = this.checkQueue().catch(error => {
      console.error('[wouldbag] EXTERNAL_SUBSCRIPTION_POLL_FAILED', error.code ?? '');
    }).finally(() => { this.polling = null; });
  }

  permissions(profile) {
    for (const action of ['read', 'deliverables']) {
      const grant = this.hub.permissionCenter.assertAllowed({
        agentId: 'codex', projectId: profile.projectId, action, audit: false,
      });
      must(grant.automaticOperations, 'EXTERNAL_SUBSCRIPTION_PERMISSION', '此项目的 Codex 自动操作权限已关闭。', 403);
    }
  }

  async checkQueue() {
    const ordered=[...this.profiles].sort((a,b)=>Number(!!b.taskId)-Number(!!a.taskId)||Number(!!a.projectDefault)-Number(!!b.projectDefault)||(b.titlePrefix?.length??0)-(a.titlePrefix?.length??0));
    for (const profile of ordered) {
      if (this.closed) break;
      this.recoverInterrupted(profile);
      if (!profile.enabled) continue;
      const live = { lastPollAt: stamp(), reason: '等待匹配的排队任务' };
      this.live.set(profile.id, live);
      if (this.active) {
        live.reason = this.active.profileId === profile.id ? '已启动本机执行器' : '等待另一条本机外部任务结束';
        continue;
      }
      let task;
      try {
        this.tickets.mcp.activeProject(this.authorize(), profile.projectId);
        this.permissions(profile);
        const queued = profile.taskId
          ? [this.hub.agentHub.getTaskStatus(profile.taskId)]
          : this.hub.agentHub.listTasks({ projectId: profile.projectId, agentId: 'codex', status: 'queued', limit: 200 }).tasks.reverse();
        task = queued.find(t => (t.status === 'queued' || this.canResumeWithRule(profile, t)) &&
          ordered.find(p=>p.enabled&&this.matches(p,t))===profile && !this.attempt(t.id));
        if (!task) continue;
        const [entry, parameters] = await Promise.all([
          localPath(profile.launcher, '.mjs'), localPath(profile.config, '.json'),
        ]);
        must(entry.sha256 === profile.launcherSha256 && parameters.sha256 === profile.configSha256,
          'EXTERNAL_SUBSCRIPTION_CHANGED', '执行器或参数文件已变更，请重新核验并保存规则。', 409);
        assertHostLauncher(task, parameters);
        if (this.closed || !this.profiles.includes(profile) || !profile.enabled) continue;
        this.permissions(profile);
        if (this.canResumeWithRule(profile, task)) {
          const current = this.hub.agentHub.getTaskStatus(task.id);
          if (!this.canResumeWithRule(profile, current)) continue;
          task = this.hub.agentHub.resumeTask(this.authorize(), task.id);
          if (task.status !== 'queued') continue;
        }
        await this.launch(profile, task, entry.path, parameters.path);
        live.reason = '已启动本机执行器';
      } catch (error) {
        live.reason = error.status && error.code ? error.message : '本机启动失败，请查看启动记录。';
      }
    }
    if (this.chatEnabled && !this.closed) await this.checkChatQueue();
  }

  recoverInterrupted(profile) {
    const taskId = profile.taskId || profile.lastTaskId;
    if (!taskId || this.active?.taskId === taskId) return;
    const record = this.attempt(taskId);
    if (record?.status !== 'started') return;
    this.hub.agentHub.parkExternalLaunch(this.authorize(), record, launchStoppedReason);
    const task = this.hub.agentHub.getTaskStatus(record.taskId);
    const submitted = ['review', 'completed'].includes(task.status) && Boolean(task.output);
    this.lib.setSetting(attemptKey(record.taskId), JSON.stringify({
      ...record, status: submitted ? 'submitted' : 'interrupted', endedAt: stamp(),
      taskStatus: task.status, attempts: task.attemptCount,
    }));
  }

  async checkChatQueue() {
    const { agentHub } = this.hub;
    agentHub.sweepHealth();
    for (const id of agentHub.queuedChatCodexTaskIds()) {
      const task = agentHub.getTaskStatus(id);
      if (task.status !== 'queued' || requestsNativeHost(task)) continue;
      if (this.profiles.some(profile => profile.enabled && this.matches(profile, task))) continue;
      const actor = this.authorize();
      try {
        this.tickets.mcp.activeProject(actor, task.projectId);
        this.permissions(task);
      } catch (error) {
        if ([403, 404, 409].includes(error.status)) continue;
        throw error;
      }
      const payload = task.executionMode === 'text' ? cliTaskPayload(task) : null;
      if (!this.chatEnabled || this.closed) return;
      let claim;
      try {
        claim = agentHub.claimTask('codex', id);
      } catch (error) {
        if (error.code === 'TASK_CLAIM_CONFLICT') return;
        throw error;
      }
      if (!payload || (!payload.output && !payload.prompt)) {
        agentHub.pauseTask(actor, id, missingExecutorReason);
        this.chatLastRun = { taskId: id, status: 'paused', updatedAt: stamp() };
        return;
      }
      const run = new AbortController();
      this.chatRun = run;
      const beat = version => agentHub.heartbeat('codex', {
        taskId: id, leaseId: claim.leaseId, projectId: task.projectId,
        metadata: { runtime: 'wouldbag-chat-auto-claim-v1', phase: 'executing', cliVersion: version },
      });
      let timer;
      try {
        const cli = this.chatCli();
        const version = await cli.version(run.signal);
        beat(version);
        timer = setInterval(() => {
          try { beat(version); } catch (error) { run.abort(error); }
        }, 12_000);
        timer.unref();
        const summary = payload.output
          ? await cli.reply(payload.output, run.signal, true)
          : await cli.respond(payload.prompt, run.signal);
        this.permissions(task);
        agentHub.submitOutput(id, {
          agentId: 'codex', leaseId: claim.leaseId, summary,
          submissionId: id + ':' + claim.task.attemptCount,
        });
        this.chatLastRun = { taskId: id, status: 'review', updatedAt: stamp() };
      } catch (error) {
        const code = /^CLI_[A-Z_0-9]+$/.test(error.code ?? '') ? error.code : 'CHAT_CLI_UNAVAILABLE';
        this.chatLastRun = { taskId: id, status: 'error', code, updatedAt: stamp() };
        try { agentHub.failAttempt(id, 'codex', claim.leaseId, code); }
        catch (failure) { if (failure.code !== 'TASK_LEASE_INVALID') throw failure; }
      } finally {
        clearInterval(timer);
        this.chatRun = null;
      }
      return;
    }
  }

  canResumeWithRule(profile, task) {
    return Boolean(profile.taskId) && task.id === profile.taskId && task.status === 'paused' &&
      task.dispatchSource === 'chatgpt-windows-bridge' && task.blockedReason === missingExecutorReason &&
      task.attemptCount < Math.max(1, task.maxRetries);
  }

  async launch(profile, task, launcher, config) {
    const ticket = await this.tickets.prepare(this.authorize(), task.id, {
      projectId: profile.projectId, worktree: profile.worktree, confirmed: true,
    });
    let fd;
    let record;
    try {
      if (this.closed || !this.profiles.includes(profile) || !profile.enabled) {
        await this.tickets.revoke(task.id);
        return;
      }
      this.permissions(profile);
      mkdirSync(this.logs, { recursive: true });
      const logPath = join(this.logs, task.id + '-' + randomUUID() + '.log');
      fd = openSync(logPath, 'wx');
      record = { taskId: task.id, leaseOwner: ticket.leaseOwner, baselineAttempt: task.attemptCount,
        status: 'started', startedAt: stamp(), logPath };
      // Persist before spawning so app restarts never replay a task with uncertain side effects.
      this.lib.setSetting(attemptKey(task.id), JSON.stringify(record));
      profile.lastTaskId = task.id;
      this.saveProfiles(this.profiles);
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => childVariables.has(name.toLowerCase())));
      const child = spawn(process.execPath, [launcher, ticket.ticketPath, config, task.id], {
        cwd: profile.worktree, windowsHide: true, stdio: ['ignore', fd, fd], env,
      });
      this.active = { taskId: task.id, profileId: profile.id };
      child.on('error', error => { record.code = error.code ?? 'SPAWN_FAILED'; });
      child.once('close', (exitCode, signal) => {
        void this.finish(record, exitCode, signal);
      });
    } catch (error) {
      await this.tickets.revoke(task.id);
      if (record) this.recordLaunchExit({ ...record, code: error.code ?? 'START_FAILED' }, null, null);
      throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  async finish(record, exitCode, signal) {
    try {
      await this.tickets.revoke(record.taskId);
      if (this.closed) return;
      this.recordLaunchExit(record, exitCode, signal);
    } catch (error) {
      console.error('[wouldbag] EXTERNAL_SUBSCRIPTION_FINISH_FAILED', error.code ?? '');
    } finally {
      this.active = null;
      this.poll();
    }
  }

  recordLaunchExit(record, exitCode, signal) {
    this.hub.agentHub.parkExternalLaunch(this.authorize(), record, launchStoppedReason);
    const task = this.hub.agentHub.getTaskStatus(record.taskId);
    const submitted = ['review', 'completed'].includes(task.status) && Boolean(task.output);
    this.lib.setSetting(attemptKey(task.id), JSON.stringify({
      ...record, status: submitted ? 'submitted' : 'failed', exitCode, signal,
      taskStatus: task.status, attempts: task.attemptCount, endedAt: stamp(),
    }));
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.chatRun?.abort();
    await this.polling;
  }
}

export function createWindowsChatCli(cwd) {
  must(process.env.APPDATA, 'CHAT_CLI_UNAVAILABLE', 'Windows 未提供 Codex CLI 的安装目录。', 503);
  const executable = join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex',
    'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  return createCli('codex', { executable, cwd });
}
