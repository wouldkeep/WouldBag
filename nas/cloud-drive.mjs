import * as fs from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { contained, restoreBackup, sha } from './core.mjs';
import { copyCheckedFileSync } from './chunked-files.mjs';
import { folderBlobRoot, folderRoot } from './folder-archive.mjs';
import { atomicJSON } from './local-storage.mjs';
import { assertPlainDirectory, openConfinedFile, readConfinedFile } from './safe-object.mjs';

export const driveNames = Object.freeze({ baidu: '百度网盘', onedrive: 'OneDrive' });
const format = 'WOULDBAG_CLOUD_SNAPSHOT_V1';
const digest = /^[0-9a-f]{64}$/;
const snapshotName = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-([0-9a-f]{64})\.json$/;
const autoMs = 6 * 60 * 60 * 1000;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const providerKeys = Object.keys(driveNames);
const safeJobCode = code => /^[A-Z][A-Z0-9_]{1,64}$/.test(code || '') ? code : 'CLOUD_DRIVE_FAILED';

function timeLabel(date) {
  return date.replaceAll(':', '-').replace('.', '-');
}

function contains(parent, child) {
  const path = relative(parent, child);
  return !path || (!isAbsolute(path) && path !== '..' && !path.startsWith('..\\') && !path.startsWith('../'));
}

function plainDirectory(path) {
  try { assertPlainDirectory(path); }
  catch { throw Error('同步文件夹不可用。请在网盘客户端核对本地路径。'); }
}

function releaseStage(folder, parent) {
  try {
    const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (stat?.isDirectory() && !stat.isSymbolicLink() && dirname(folder) === parent &&
        basename(folder).startsWith('wb-sync-') && fs.realpathSync(folder) === folder) {
      fs.rmSync(folder, { recursive:true, force:true });
    }
  } catch { /* A temporary local copy is never used as a published cloud backup. */ }
}

function plainRelative(name) {
  return typeof name === 'string' && name.length <= 4096 &&
    name.split('/').every(part => part && part !== '.' && part !== '..' &&
      !/[\\:<>"|?*\x00-\x1f]|[. ]$/u.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}

function validateManifest(manifest) {
  if (!manifest || !Array.isArray(manifest.files)) throw Error('云盘备份清单无效。');
  const names = new Set();
  const backups = new Set(['library.sqlite', 'entries.json', 'classification.json']);
  const archived = path => path.startsWith(folderRoot + '/') || path.startsWith(folderBlobRoot + '/');
  for (const file of manifest.files) {
    const name = file?.path;
    if (!plainRelative(name) ||
        !(backups.has(name) || /^markdown\/[a-f0-9-]{36}\.md$/i.test(name) ||
          /^objects\/[0-9a-f]{64}$/.test(name) && name.endsWith('/' + file.sha256) || archived(name)) ||
        names.has(name.toLowerCase()) || !digest.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0) {
      throw Error('云盘备份包含无效文件记录。');
    }
    names.add(name.toLowerCase());
  }
  if (!names.has('library.sqlite') || !names.has('entries.json') ||
      manifest.folderDirectories !== undefined && (!Array.isArray(manifest.folderDirectories) ||
        !manifest.folderDirectories.every(path => plainRelative(path) && archived(path)))) {
    throw Error('云盘备份的目录结构或数据库不完整。');
  }
  return manifest;
}

function openSnapshot(folders, name) {
  const match = typeof name === 'string' && name.match(snapshotName);
  if (!match) throw Error('请选择有效的云盘版本。');
  const raw = readConfinedFile(folders.snapshots, name, { maxBytes: 96 * 1024 * 1024 });
  const value = JSON.parse(raw.toString('utf8'));
  if (value?.format !== format || typeof value.createdAt !== 'string' || timeLabel(value.createdAt) !== match[1] ||
      value.createdAt !== value.backup?.createdAt || !digest.test(value.workspaceKey) ||
      sha(JSON.stringify({workspaceKey:value.workspaceKey,backup:value.backup})) !== match[2]) {
    throw Error('云盘版本清单未通过校验。请等待网盘同步完成后重试。');
  }
  return { ...value, backup: validateManifest(value.backup) };
}

function copyBlob(sourceRoot, name, proof, directory) {
  if (!digest.test(proof.sha256) || !Number.isSafeInteger(proof.size) || proof.size < 0) throw Error('原件索引无效。');
  const previous = fs.lstatSync(join(directory, proof.sha256), { throwIfNoEntry:false });
  if (previous) {
    const stored = openConfinedFile(directory, proof.sha256);
    try {
      if (Number(stored.stat.size) !== proof.size) throw Error('网盘中已有原件大小不符，请先核对同步状态。');
      return false;
    } finally { fs.closeSync(stored.fd); }
  }
  const temp = 'wb-part-' + randomUUID();
  try {
    copyCheckedFileSync(sourceRoot, name, directory, temp, proof);
    const finalName = join(directory, proof.sha256);
    try { fs.renameSync(join(directory, temp), finalName); }
    catch (error) {
      // Two devices may deliver the same immutable file at the same time.
      if (!['EEXIST','EPERM','EBUSY'].includes(error.code) || !fs.existsSync(finalName)) throw error;
      const stored = openConfinedFile(directory, proof.sha256);
      try { if (Number(stored.stat.size) !== proof.size) throw error; }
      finally { fs.closeSync(stored.fd); }
      return false;
    }
    return true;
  } finally {
    try { fs.unlinkSync(join(directory, temp)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export class CloudDriveSync {
  constructor({ lib, bootstrap, root }) {
    this.lib = lib;
    this.bootstrap = fs.realpathSync(bootstrap);
    this.root = resolve(root);
    this.key = sha(lib.setting('workspaceId'));
    this.preferencesKey = sha(JSON.stringify([this.key,lib.setting('recoveryGeneration')]));
    this.preferences = join(this.bootstrap, 'cloud-drives.json');
    this.lastAttempts = {};
    this.job = null;
    this.timer = setInterval(() => this.autoPublish(), 60 * 1000).unref();
  }

  settings() {
    if (!fs.existsSync(this.preferences)) return {};
    return JSON.parse(readConfinedFile(this.bootstrap, 'cloud-drives.json', { maxBytes: 512 * 1024 }).toString('utf8'));
  }

  get(provider) {
    if (!Object.hasOwn(driveNames, provider)) throw Error('请先选择百度网盘或 OneDrive。');
    return this.settings()[this.preferencesKey]?.[provider];
  }

  save(provider, choice) {
    this.get(provider);
    const current = this.settings();
    current[this.preferencesKey] = { ...current[this.preferencesKey], [provider]: choice };
    atomicJSON(this.preferences, current);
  }

  status() {
    return {
      providers: providerKeys.map(provider => ({ provider, ...(this.get(provider) || {}) })),
      job: this.job && this.publicJob(this.job),
    };
  }

  guardIdle() {
    if (this.job?.state === 'running') throw Error('云盘同步正在处理，请等待本次操作结束。');
  }

  configure(provider, path) {
    this.guardIdle();
    const open = this.get(provider);
    if (typeof path !== 'string' || !isAbsolute(path)) throw Error('请选择网盘客户端正在同步的本地文件夹。');
    const folder = resolve(path);
    plainDirectory(folder);
    for (const owned of [this.root, this.bootstrap]) {
      if (contains(folder, owned) || contains(owned, folder)) throw Error('请选择与 WouldBag 本地库分开的同步文件夹。');
    }
    if (open?.folder !== folder) this.save(provider, { folder, auto:false, lastPublished:null });
    return this.status();
  }

  setAuto(provider, enabled) {
    const choice = this.get(provider);
    if (!choice?.folder || typeof enabled !== 'boolean') throw Error('请先选择同步文件夹。');
    this.save(provider, { ...choice, auto:enabled });
    return this.status();
  }

  folders(provider) {
    const choice = this.get(provider);
    if (!choice?.folder) throw Error('请先为该网盘选择同步文件夹。');
    const folder = choice.folder;
    plainDirectory(folder);
    for (const owned of [this.root, this.bootstrap]) {
      if (contains(folder, owned) || contains(owned, folder)) throw Error('此同步文件夹与当前资料库重叠，请重新选择。');
    }
    const base = join(folder, 'WouldBag Sync');
    return { base, snapshots:join(base,'snapshots'), blobs:join(base,'files') };
  }

  list(provider) {
    const { base, snapshots } = this.folders(provider);
    if (!fs.existsSync(base) || !fs.existsSync(snapshots)) return [];
    plainDirectory(snapshots);
    return fs.readdirSync(snapshots, { withFileTypes:true }).filter(entry =>
      entry.isFile() && snapshotName.test(entry.name)).map(entry => entry.name)
      .sort().reverse().map(name => {
        const stamp = snapshotName.exec(name)[1];
        const date = stamp.slice(0,13) + ':' + stamp.slice(14,16) + ':' + stamp.slice(17,19) + '.' + stamp.slice(20);
        return { name, createdAt: date };
      });
  }

  preview(provider, name) {
    const shelves = this.folders(provider);
    const value = openSnapshot(shelves, name);
    return { name, createdAt:value.createdAt, sameLibrary:value.workspaceKey === this.key,
      fileCount:value.backup.files.length, bytes:value.backup.files.reduce((sum,file)=>sum+file.size,0) };
  }

  publicJob(job) {
    const { done, ...value } = job;
    return value;
  }

  start(provider, action, name) {
    this.guardIdle();
    this.folders(provider);
    if (action !== 'publish' && action !== 'restore') throw Error('未知的云盘操作。');
    if (action === 'restore' && (typeof name !== 'string' || !snapshotName.test(name))) throw Error('请选择要恢复的云盘版本。');
    const job = this.job = { id:randomUUID(), provider, action, state:'running', processed:0 };
    if (action === 'publish') this.lastAttempts[provider] = Date.now();
    job.done = nextTurn().then(() => action === 'publish' ? this.publish(provider,job) : this.restore(provider,name,job))
      .then(result => { Object.assign(job, { state:'completed', result }); }, error => {
        const message = error.code === 'ENOENT' ? '云盘文件尚未同步到本机，或原件已移动。请核对后重试。'
          : ['FILE_HASH_MISMATCH','FILE_SIZE_MISMATCH','FILE_COPY_MISMATCH'].includes(error.code)
            ? '有文件未通过完整性校验。请核对网盘客户端的同步状态后重试。' : error.message;
        Object.assign(job, { state:'failed', error:message, errorCode: safeJobCode(error.code) });
      });
    return this.publicJob(job);
  }

  async publish(provider, job) {
    const shelves = this.folders(provider);
    for (const dir of [shelves.base,shelves.blobs,shelves.snapshots]) {
      fs.mkdirSync(dir, { recursive:true });
      plainDirectory(dir);
    }
    const stage = fs.mkdtempSync(join(this.bootstrap,'wb-sync-'));
    let newFiles=0, newBytes=0;
    try {
      const metadata = join(stage,'snapshot');
      await this.lib.backupTo(metadata, { storeFile: async (root,name,proof) => {
        if (copyBlob(root, name, proof, shelves.blobs)) { newFiles++; newBytes += proof.size; }
        job.processed++;
        await nextTurn();
      }});
      const backup = validateManifest(JSON.parse(readConfinedFile(metadata, 'manifest.json', { maxBytes:96*1024*1024 }).toString('utf8')));
      const createdAt = backup.createdAt;
      const name = timeLabel(createdAt) + '-' + sha(JSON.stringify({workspaceKey:this.key,backup})) + '.json';
      atomicJSON(join(shelves.snapshots, name), { format, createdAt, workspaceKey:this.key, backup });
      const choice = this.get(provider);
      try { this.save(provider, { ...choice, lastPublished:createdAt }); }
      catch { /* The saved version is already visible in the synchronized folder. */ }
      return { name, createdAt, newFiles, newBytes, reusedFiles:job.processed-newFiles };
    } finally { releaseStage(stage, this.bootstrap); }
  }

  async restore(provider, name, job) {
    const shelves = this.folders(provider);
    const { backup } = openSnapshot(shelves, name);
    plainDirectory(shelves.blobs);
    const required = backup.files.reduce((sum,file)=>sum+file.size,0)*2;
    const disk = fs.statfsSync(this.bootstrap);
    if (required > disk.bavail*disk.bsize) throw Error('本地空间不足。恢复需要暂存副本和新资料库。');
    const stage = fs.mkdtempSync(join(this.bootstrap,'wb-sync-'));
    try {
      for (const file of backup.files) {
        const directory = dirname(contained(stage,file.path));
        fs.mkdirSync(directory,{recursive:true});
        copyCheckedFileSync(shelves.blobs,file.sha256,stage,file.path,file);
        job.processed++;
        await nextTurn();
      }
      for (const name of backup.folderDirectories || []) fs.mkdirSync(contained(stage,name),{recursive:true});
      atomicJSON(join(stage,'manifest.json'),backup);
      const restoreParent = join(this.bootstrap,'cloud-restores');
      fs.mkdirSync(restoreParent,{recursive:true});
      assertPlainDirectory(restoreParent);
      const recovered = join(restoreParent,'restore-' + randomUUID(),'local-workspace');
      const result = restoreBackup(stage,join(recovered,'library'));
      return { path:result.path, bootstrap:recovered };
    } finally { releaseStage(stage,this.bootstrap); }
  }

  autoPublish() {
    if (this.job?.state === 'running') return;
    for (const provider of providerKeys) {
      try {
        const choice = this.get(provider);
        const last = Math.max(this.lastAttempts[provider] || 0, Date.parse(choice?.lastPublished) || 0);
        if (choice?.auto && Date.now()-last >= autoMs) {
          this.lastAttempts[provider] = Date.now();
          this.start(provider,'publish');
          return;
        }
      } catch (error) {
        this.lastAttempts[provider] = Date.now();
        this.job = { id:randomUUID(), provider, action:'publish', state:'failed', error:error.message, errorCode:safeJobCode(error.code), processed:0 };
      }
    }
  }

  async stop() {
    clearInterval(this.timer);
    await this.job?.done;
  }
}
