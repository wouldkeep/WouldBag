import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AntigravityHubAdapter } from './antigravity-adapter.mjs';
import { cliSmokeTaskType, cliTaskPayload, cliTypes, smokeOutputAllowed } from './cli-task-policy.mjs';
import { scanForSecrets } from './secure-storage.mjs';

export { cliSmokeTaskType };
const maxSummary = 16000;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const envKeys = new Set([
  'PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','USERPROFILE','APPDATA','LOCALAPPDATA',
  'PROGRAMFILES','PROGRAMFILES(X86)','PROGRAMDATA','HOMEDRIVE','HOMEPATH','HOME',
  'TEMP','TMP','LANG','HTTP_PROXY','HTTPS_PROXY','NO_PROXY',
]);

function fault(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function inspectCliTask(task, { agentId, projectId, taskPolicy = {} }, status = 'queued') {
  if (!task || task.agentId !== agentId || task.projectId !== projectId) return { reason:'scope-mismatch' };
  if (task.status !== status) return { reason:'status-or-type' };
  return cliTaskPayload(task, taskPolicy);
}

function normalizeTaskPolicy(agentId, taskPolicy = {}) {
  if (!taskPolicy || typeof taskPolicy !== 'object' || Array.isArray(taskPolicy)) {
    throw fault('INVALID_WORKER_TASK_POLICY');
  }
  const ordinaryTaskTypes = cliTypes(agentId).filter(type => type !== cliSmokeTaskType);
  const { allowedTaskTypes = ordinaryTaskTypes, allowCustomSmokeOutput = true } = taskPolicy;
  if (!Array.isArray(allowedTaskTypes) || allowedTaskTypes.length !== ordinaryTaskTypes.length ||
      !ordinaryTaskTypes.every(type => allowedTaskTypes.includes(type)) || allowCustomSmokeOutput !== true) {
    throw fault('WORKER_TASK_POLICY_MISMATCH');
  }
  return { ordinaryTaskTypes, allowCustomSmokeOutput };
}

function codexResponse(stdout) {
  const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  if (events.some(event => ['item.started','item.completed'].includes(event.type) &&
      !['agent_message','reasoning','error'].includes(event.item?.type))) {
    throw fault('CLI_TOOL_ACTIVITY');
  }
  if (!events.some(event => event.type === 'turn.completed')) throw fault('CLI_NO_COMPLETION');
  return events.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message')?.item.text?.trim();
}

const providers = {
  codex: {
    args: () => ['--ask-for-approval','never','exec','--sandbox','read-only','--skip-git-repo-check','--ephemeral',
      '--ignore-user-config','--disable','plugins','--disable','apps','--enable','skip_host_skill_discovery',
      '--disable','skill_search','--disable','shell_tool','--disable','unified_exec',
      '--disable','multi_agent','-c','web_search="disabled"','--json','--color','never','-'],
    parse: codexResponse,
  },
  'gemini-antigravity': {
    args: () => ['--mode=plan','--sandbox','--disable-slash-commands',
      '--settings',JSON.stringify({toolPermission:'strict',allowNonWorkspaceAccess:false,
        permissions:{deny:['read(*)','write(*)','command(*)','mcp(*)','read_url(*)','execute_url(*)']}}),
      '--input-format','stream-json',
      '--output-format','stream-json','--print-timeout','90s'],
    parse: stdout => {
      const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      if (events.some(event => event.event === 'step_update' && event.step_update?.step_type === 'tool')) {
        throw fault('CLI_TOOL_ACTIVITY');
      }
      const results = events.filter(event => event.event === 'result');
      const result = results[0]?.result;
      if (results.length !== 1 || result?.status !== 'SUCCESS') throw fault('CLI_NO_COMPLETION');
      return result.response?.trim();
    },
  },
  dsh: {
    args: () => ['--profile','headless','--permission-mode','read-only','--approval-policy','never','-'],
    parse: stdout => stdout.trim(),
  },
};

function cliEnvironment(agentId, { profileDir } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => envKeys.has(key.toUpperCase())));
  if (agentId === 'codex' && profileDir) env.CODEX_HOME = profileDir;
  if (agentId === 'dsh') {
    if (profileDir) env.DSH_HOME = profileDir;
    if (process.env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;
  }
  return env;
}

function capture({ executable, leadingArgs, cwd, env }, args, { input = '', signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leadingArgs, ...args], {
      cwd, env, signal, windowsHide: true, stdio: ['pipe','pipe','pipe'],
    });
    let stdout = '', stderr = '', overflow = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 300000) {
        overflow = true;
        child.kill();
      }
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 16000) stderr += chunk.slice(0, 16000 - stderr.length);
    });
    child.stdin.on('error', () => {});
    child.on('error', error => reject(fault(error.name === 'AbortError' ? 'CLI_TIMEOUT_OR_ABORT' : 'CLI_START_FAILED')));
    child.on('close', code => {
      if (overflow) return reject(fault('CLI_OUTPUT_LIMIT'));
      if (code !== 0) {
        if (/api key|authentication required|sign.in|login required|missing provider/i.test(stderr)) return reject(fault('CLI_AUTH_REQUIRED'));
        if (/quota|rate limit|usage limit|429/i.test(stderr)) return reject(fault('CLI_QUOTA'));
        return reject(fault('CLI_EXIT_'+(Number.isInteger(code)?code:'SIGNAL')));
      }
      resolve(stdout);
    });
    child.stdin.end(input);
  });
}

export function createCli(agentId, { executable, entrypoint, cwd, profileDir } = {}) {
  const provider = providers[agentId];
  if (!Object.hasOwn(providers, agentId) || !isAbsolute(executable ?? '') || !isAbsolute(cwd ?? '') ||
      (entrypoint != null && (agentId !== 'dsh' || !isAbsolute(entrypoint))) ||
      (profileDir != null && !isAbsolute(profileDir))) throw fault('INVALID_CLI_CONFIGURATION');
  const processOptions = { executable, leadingArgs: entrypoint ? [entrypoint] : [], cwd, env:cliEnvironment(agentId,{profileDir}) };
  async function runPrompt(prompt, signal) {
    const input = agentId === 'gemini-antigravity'
      ? JSON.stringify({event:'user',message:{content:prompt}}) + '\n'
      : prompt;
    const stdout = await capture(processOptions,provider.args(),{
      input,signal:AbortSignal.any([signal,AbortSignal.timeout(105000)]),
    });
    try { return provider.parse(stdout); }
    catch (error) { throw error.code ? error : fault('CLI_OUTPUT_UNRECOGNIZED'); }
  }
  return {
    async version() {
      const version = (await capture(processOptions,['--version'],{signal:AbortSignal.timeout(12000)})).trim();
      if (!/^[a-zA-Z0-9][\w.+ -]{0,100}$/.test(version) || !/\d+\.\d+/.test(version)) throw fault('CLI_VERSION_UNVERIFIED');
      return version;
    },
    async reply(expected, signal, allowCustomSmokeOutput = false) {
      if (!smokeOutputAllowed(agentId,expected,allowCustomSmokeOutput)) throw fault('INVALID_CLI_SMOKE_OUTPUT');
      const prompt = 'This is a synthetic connectivity test. Reply with exactly '+expected+
        ' and no other text. Do not read files, call tools, run commands, or use external sources.';
      const output = await runPrompt(prompt,signal);
      if (output !== expected) throw fault('CLI_RESPONSE_MISMATCH');
      return output;
    },
    async respond(instructions, signal) {
      if (scanForSecrets(instructions).hasSecrets) throw fault('CLI_SENSITIVE_INPUT');
      const prompt = 'Complete the following read-only task using only the information provided. '+
        'Do not read files, call tools, run commands, use external sources or modify anything. '+
        'Return the result as plain text.\n\n'+instructions;
      const output = await runPrompt(prompt,signal);
      if (typeof output !== 'string' || !output.trim()) throw fault('CLI_OUTPUT_EMPTY');
      if (output.length > maxSummary) throw fault('CLI_SUMMARY_LIMIT');
      if (scanForSecrets(output).hasSecrets) throw fault('CLI_SENSITIVE_OUTPUT');
      return output;
    },
  };
}

function localEndpoint(baseUrl) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw fault('INVALID_WORKER_ENDPOINT');
  return url.origin;
}

export async function runCliWorker({
  baseUrl, token, workspaceId, projectId, agentId, binary, pollMs = 2000, taskPolicy, expectedEndpoint,
},
  { signal, onState = () => {}, onPoll = () => {}, heartbeatIntervalMs = 12000 } = {}) {
  if (!signal || !idPattern.test(workspaceId) || !idPattern.test(projectId)) throw fault('INVALID_WORKER_SCOPE');
  const policy = normalizeTaskPolicy(agentId, taskPolicy);
  const cli = createCli(agentId,binary);
  const queuePath = '/api/v1/hub/tasks';
  let pollStatus = null;
  const fetcher = async (url,options) => {
    const response = await fetch(url,{...options,redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(7000)])});
    const route = new URL(url);
    if (route.pathname === queuePath && route.searchParams.get('status') === 'queued') pollStatus=response.status;
    return response;
  };
  const origin = localEndpoint(baseUrl);
  const response = await fetcher(origin+'/api/v1/health',{});
  const health = response.ok ? await response.json() : null;
  if (!health?.ok || health.workspaceId !== workspaceId || (expectedEndpoint &&
      (health.instanceId !== expectedEndpoint.instanceId || health.recoveryGeneration !== expectedEndpoint.recoveryGeneration))) {
    throw fault('WORKER_WORKSPACE_MISMATCH');
  }
  const wire = new AntigravityHubAdapter({baseUrl:origin,token,agentId,fetcher});
  const version = await cli.version();
  const metadata = {runtime:'wouldbag-cli-worker-v1',cliVersion:version};
  const heartbeat = phase => wire.sendHeartbeat({...metadata,phase});
  let heartbeatState = await heartbeat('listening');
  if (heartbeatState.id !== agentId || heartbeatState.projectId !== projectId) throw fault('WORKER_PROJECT_MISMATCH');
  onState({status:'LISTENING',agentId,version,workspaceId,projectId,heartbeatAt:heartbeatState.lastHeartbeatAt});
  let latest = null;
  let lastIdle = Date.now();
  let pollFailures = 0;
  const scope = {agentId,projectId,taskPolicy:policy};
  const query = {agentId,projectId,status:'queued',executionMode:'text'};
  const filters = {taskType:cliSmokeTaskType,ordinaryTaskTypes:policy.ordinaryTaskTypes,emptyInputs:true,
    outputContracts:['nonce-in-instructions','agent-fixed-expected-output',
      ...(policy.allowCustomSmokeOutput ? ['custom-expected-output'] : [])]};

  while (!signal.aborted) {
    pollStatus=null;
    let tasks;
    try {
      tasks = await wire.listQueuedTasks(projectId, 'text');
      if(!Array.isArray(tasks))throw fault('WORKER_QUEUE_INVALID');
      pollFailures = 0;
    }catch(error){
      onPoll({query,filters,httpStatus:pollStatus,returnedTaskCount:null,eligibleTaskCount:null,observedAt:new Date().toISOString()});
      if (signal.aborted) break;
      if (error.status >= 400 && error.status < 500) throw error;
      onState({status:'POLL_ERROR',agentId,projectId,code:'WORKER_POLL_UNAVAILABLE'});
      pollFailures++;
      await delay(Math.min(15000, pollMs * 2 ** Math.min(pollFailures, 5)),undefined,{signal}).catch(() => {});
      continue;
    }
    const inspected = tasks.map(task => ({task,...inspectCliTask(task,scope)}));
    const eligible = inspected.filter(item => item.output || item.prompt);
    const poll = {query,filters,httpStatus:pollStatus,returnedTaskCount:tasks.length,eligibleTaskCount:eligible.length,
      decisions:inspected.map(item=>({id:item.task?.id,reason:item.reason})),observedAt:new Date().toISOString()};
    onPoll(poll);
    const [selected] = eligible;
    if (selected) {
      const run = new AbortController();
      let submittedSummary;
      let outcome;
      try {
        outcome = await wire.executeTask(selected.task.id, async (task, ctx) => {
          const claimed = inspectCliTask(task,scope,'running');
          if (task.id !== selected.task.id || task.taskType !== selected.task.taskType ||
            claimed.output !== selected.output || claimed.prompt !== selected.prompt) {
            throw fault('WORKER_TASK_MISMATCH');
          }
          await ctx.heartbeat(metadata);
          const timer = setInterval(() => ctx.heartbeat(metadata).catch(error => run.abort(error)), heartbeatIntervalMs);
          try {
            const executionSignal = AbortSignal.any([signal,run.signal]);
            submittedSummary = selected.output
              ? await cli.reply(selected.output,executionSignal,policy.allowCustomSmokeOutput)
              : await cli.respond(selected.prompt,executionSignal);
            return {summary:submittedSummary,submissionId:task.id + ':' + task.attemptCount};
          } finally { clearInterval(timer); }
        }, { executionMode:'text', reportFailure: true });
      } catch (error) {
        if (signal.aborted) break;
        const code = /^[A-Z0-9_]{1,80}$/.test(error?.code || '') ? error.code : 'WORKER_TASK_FAILED';
        onState({status:'TASK_ERROR',agentId,projectId,taskId:selected.task.id,code});
        if (error.status === 401 || error.status === 403) throw error;
        await delay(pollMs,undefined,{signal}).catch(() => {});
        continue;
      }
      const task = outcome.task;
      if (task.id !== selected.task.id || task.status !== 'review' || task.output?.submittedBy !== agentId ||
          task.output?.summary !== submittedSummary) throw fault('WORKER_RECEIPT_UNVERIFIED');
      heartbeatState = await heartbeat('ready');
      latest = {taskId:task.id,receiptStatus:task.status,attemptCount:task.attemptCount,
        ...(selected.output ? {summary:task.output.summary} : {}),
        submittedAt:task.output.submittedAt,queueAtClaim:poll};
      onState({status:'READY',agentId,version,workspaceId,projectId,heartbeatAt:heartbeatState.lastHeartbeatAt,...latest});
      lastIdle = Date.now();
    } else if (Date.now() - lastIdle >= 15000) {
      heartbeatState = await heartbeat(latest?'ready':'listening');
      onState({status:latest?'READY':'LISTENING',agentId,version,workspaceId,projectId,heartbeatAt:heartbeatState.lastHeartbeatAt,...latest});
      lastIdle = Date.now();
    }
    try { await delay(pollMs,undefined,{signal}); }
    catch(error) { if (!signal.aborted) throw error; }
  }
}
