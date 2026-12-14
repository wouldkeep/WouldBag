import { resolve, join } from 'node:path';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { Library, restoreBackup, verifyBackup, now, must } from './core.mjs';
import { createApp } from './server.mjs';
const [command = 'serve', ...args] = process.argv.slice(2);
const value = key => { const i = args.indexOf('--' + key); return i >= 0 ? args[i + 1] : undefined; };
const stateDir = resolve('.runtime/state');
const objectsDir = resolve('.runtime/objects');
const port = Number(process.env.WOULDBAG_REVIEW_PORT ?? 49723);
if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw Error('Invalid local port');
const config = { stateDir, objectsDir, host:'127.0.0.1', localPreview:true, port, secureCookies:false,
  allowedOrigins:[], allowedHosts:['127.0.0.1','localhost','[::1]'] };
config.backupRoot = resolve('.runtime/backups');
config.nasProjects = false;

async function main() {
  if (command === 'serve') {
    const app = createApp(config);
    const address = await app.start();
    console.log('wouldbag: http://' + config.host + ':' + address.port);
    const stop = async () => { await app.stop(); process.exit(0); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    return;
  }
  if (command === 'verify-backup') { const m = verifyBackup(value('source')); console.log(JSON.stringify({ verified: true, files: m.files.length })); return; }
  if (command === 'restore' || command === 'clone-backup') { console.log(JSON.stringify(restoreBackup(value('source'), value('destination'),{independent:command==='clone-backup'}))); return; }
  const lib = new Library(config);
  try {
    if (command === 'init-stdin') {
      let text = ''; for await (const chunk of process.stdin) text += chunk;
      const { name, password } = JSON.parse(text); console.log(JSON.stringify(lib.initialize(name, password)));
    } else if (command === 'backup') console.log(JSON.stringify(await lib.backupTo(value('destination'))));
    else if (command === 'migrate') {
      const { planMigration, applyMigration } = await import('./migration.mjs');
      const plan = await planMigration(value('source'), value('format') || 'knowledgehub');
      if (value('report')) writeFileSync(value('report'), JSON.stringify({ format: plan.format, records: plan.entries.length, assets: plan.assets.length, sourceSha256: plan.sourceSha256, warnings: plan.warnings }, null, 2));
      console.log(JSON.stringify(args.includes('--apply') ? await applyMigration(lib, plan) : { dryRun: true, records: plan.entries.length, assets: plan.assets.length, warnings: plan.warnings }));
    } else throw Error('Unknown command');
  } finally { lib.close(); }
}
main().catch(e => { console.error(e.code || e.name, e.message); process.exitCode = 1; });
