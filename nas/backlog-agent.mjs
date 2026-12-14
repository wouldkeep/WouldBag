#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { MAX_BACKLOG_BYTES, validateBacklog } from './web/backlog-model.mjs';

export async function backlogAgentRequest({ action, url, token, payload, fetcher = fetch }) {
  if (!['get', 'propose'].includes(action)) throw Error('Use get or propose.');
  const base = new URL(url);
  const match = base.pathname.match(/^\/api\/v1\/project-backlog\/([a-f0-9-]{36})$/);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || !base.port ||
      base.username || base.password || base.search || base.hash || !match) {
    throw Error('Use the exact 127.0.0.1 project API address shown by the Windows desktop.');
  }
  if (!/^[A-Za-z0-9_-]{30,180}$/.test(token || '')) throw Error('Set WOULDBAG_BACKLOG_TOKEN for this process.');
  const headers = { Authorization: 'Bearer ' + token, 'X-Wouldbag-Client': '1' };
  const options = { headers, redirect: 'error', signal: AbortSignal.timeout(15_000) };
  if (action === 'propose') {
    if (payload?.projectId !== match[1]) throw Error('The proposal file is for a different project.');
    if (!payload.summary?.trim()) throw Error('Fill in the proposal summary.');
    const plan = validateBacklog(payload.plan);
    const { baseRevision, context, summary } = payload;
    options.body = JSON.stringify({ baseRevision, context, summary, plan });
    options.method = 'POST';
    headers['Content-Type'] = 'application/json';
    headers['Idempotency-Key'] = 'project-backlog-' + createHash('sha256').update(options.body).digest('hex');
    base.pathname += '/proposals';
  }
  const response = await fetcher(base, options);
  const result = await response.json();
  if (!response.ok) throw Error(result.error?.code + ' · ' + result.error?.message);
  return result;
}

async function main() {
  const [action, file] = process.argv.slice(2);
  if (action !== 'get' && action !== 'propose') {
    throw Error('Usage: node nas/backlog-agent.mjs get | propose <proposal.json>');
  }
  let payload;
  if (action === 'propose') {
    if (!file) throw Error('Specify the prepared proposal JSON file.');
    const bytes = await readFile(file);
    if (bytes.length > MAX_BACKLOG_BYTES + 32 * 1024) throw Error('Proposal exceeds the file size limit.');
    payload = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  }
  const result = await backlogAgentRequest({
    action, payload, url: process.env.WOULDBAG_BACKLOG_URL, token: process.env.WOULDBAG_BACKLOG_TOKEN,
  });
  if (action === 'get') result.baseRevision = result.revision;
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && (await import('node:url')).pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  });
}
