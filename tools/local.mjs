// Both review commands verify the local asset set. They never install packages.
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const mode = process.argv[2];
if (!['serve', 'test'].includes(mode)) throw Error('Choose serve or test');
for (const key of Object.keys(process.env)) {
  if (/^WOULDBAG_/i.test(key) && key !== 'WOULDBAG_REVIEW_PORT') delete process.env[key];
}
const {assets} = JSON.parse(readFileSync('tools/assets.lock.json', 'utf8'));
const prefix='client/importer/vendor';
if (!existsSync(prefix)) throw Error('Run python tools/prepare.py once before using this source tree.');
function directory(path) {
  if (!lstatSync(path).isDirectory()) throw Error('Expected a local directory: '+path);
}
directory('client');
directory('client/importer');
const files = new Set();
function inventory(folder) {
  directory(folder);
  for(const entry of readdirSync(folder,{withFileTypes:true})) {
    const path=folder+'/'+entry.name;
    if(entry.isDirectory()) { inventory(path); continue; }
    if(!entry.isFile()) throw Error('Unsupported asset type: '+path);
    const key=path.slice(prefix.length+1);
    if (!Object.hasOwn(assets,key) || createHash('sha256').update(readFileSync(path)).digest('hex') !== assets[key]) {
      throw Error('Unexpected or modified asset: '+key);
    }
    files.add(key);
  }
}
inventory(prefix);
if (files.size !== 78 || Object.keys(assets).length !== files.size) throw Error('Incomplete local asset directory');
if (mode === 'serve') {
  for(const dir of ['.runtime','.runtime/state','.runtime/objects','.runtime/backups']) {
    if (existsSync(dir)) directory(dir);
  }
  process.argv=[process.execPath, 'nas/cli.mjs', 'serve'];
  await import('../nas/cli.mjs');
} else {
  const tests=readdirSync('nas/tests').filter(n=>n.endsWith('.test.mjs')).sort().map(n=>'nas/tests/'+n);
  if (!tests.length) throw Error('No tests found');
  const child=spawnSync(process.execPath, ['--test','--test-concurrency=3',...tests],{stdio:'inherit',windowsHide:true});
  process.exitCode=child.status ?? 1;
}
