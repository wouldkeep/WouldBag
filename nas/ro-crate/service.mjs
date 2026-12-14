import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, renameSync, statfsSync } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Fault, must, owner, sha } from '../core.mjs';
import { writeProjectZip, ZipOriginalIntegrityError } from '../project-zip.mjs';
import { assertPlainDirectory } from '../safe-object.mjs';
import { EXPORTER, SPEC } from './adapter.mjs';
import { prepareCrate, releaseOptions, validId } from './source.mjs';

const PREFIX = 'ro-crate:v1:';
const PREVIEW_MS = 15 * 60 * 1000;
const principal = actor => actor.principalId || actor.id;
const reasons = new Set([
  'SOURCE_FORBIDDEN', 'SOURCE_WITHDRAWN', 'SOURCE_RECORD_CORRUPT', 'SOURCE_HASH_MISMATCH',
  'SOURCE_OBJECT_MISSING', 'SOURCE_OBJECT_CORRUPT', 'SOURCE_OBJECT_UNSAFE',
  'VERSION_MANIFEST_CORRUPT', 'UNAUTHORIZED', 'FORBIDDEN', 'NOT_FOUND', 'ENOSPC',
]);

function reasonFor(error) {
  if (error instanceof ZipOriginalIntegrityError) return 'SOURCE_OBJECT_CORRUPT';
  if (error?.code === 'ENOENT') return 'SOURCE_OBJECT_MISSING';
  if (error?.code === 'OBJECT_PATH_UNSAFE') return 'SOURCE_OBJECT_UNSAFE';
  return reasons.has(error?.code) || error?.code?.startsWith('CRATE_') ? error.code : 'CRATE_WRITE_FAILED';
}

export class ROCrateExports {
  constructor(lib, secureStorage, bootstrap) {
    this.lib = lib;
    this.secureStorage = secureStorage;
    this.bootstrap = bootstrap;
    this.previews = new Map();
    this.job = null;
  }

  audit(actor, receipt, action, decision, reason) {
    this.secureStorage.audit({
      actor: principal(actor), agentId: 'owner', projectId: receipt.projectId ?? null,
      action: 'ro_crate_' + action, decision, reason,
      details: {
        receiptId: receipt.id, versionId: receipt.versionId, revision: receipt.revision,
        manifestSha256: receipt.manifestSha256, exporterVersion: EXPORTER, sha256: receipt.sha256,
      },
    });
  }

  preview(actor, versionId, input) {
    owner(actor);
    const id = randomUUID();
    const context = { id, versionId };
    try {
      must(input && typeof input === 'object' && !Array.isArray(input), 'CRATE_RELEASE_INVALID', '需要封存版本和分享选项。');
      const { projectId, workspaceId, recoveryGeneration, manifestSha256, revision } = input.pin ?? {};
      const pin = { projectId, workspaceId, recoveryGeneration, manifestSha256, revision };
      const release = releaseOptions(input.release);
      const crate = prepareCrate(this.lib, this.secureStorage, actor, versionId, pin, release, { scan: true });
      Object.assign(context, { projectId: crate.projectId, revision, manifestSha256 });
      const preview = {
        ...context, version: crate.version, exporterVersion: EXPORTER, spec: SPEC,
        files: crate.files.map(({ path, name, size, sha256 }) => ({ path, name, size, sha256 })),
        metadata: crate.metadata,
      };
      preview.digest = sha(JSON.stringify(preview));
      for (const [key, entry] of this.previews) {
        if (entry.principal === principal(actor) || entry.expires <= Date.now()) this.previews.delete(key);
      }
      this.audit(actor, context, 'preview', 'allowed', 'CRATE_PREVIEW_READY');
      this.previews.set(id, {
        principal: principal(actor), pin, release, digest: preview.digest,
        metadataHash: crate.files[0].sha256, versionId, projectId: crate.projectId, expires: Date.now() + PREVIEW_MS,
      });
      return preview;
    } catch (error) {
      this.audit(actor, context, 'preview', 'denied', reasonFor(error));
      throw error;
    }
  }

  stored(actor, versionId, id) {
    owner(actor);
    must(validId(id) && validId(versionId), 'CRATE_RECEIPT_NOT_FOUND', '找不到此导出回执。', 404);
    const row = this.lib.db.prepare('SELECT response FROM operations WHERE actor=? AND key=?')
      .get(principal(actor), PREFIX + id);
    const receipt = row && JSON.parse(row.response);
    return receipt?.versionId === versionId ? receipt : null;
  }

  destination() {
    let directory = this.bootstrap;
    assertPlainDirectory(directory);
    for (const part of ['downloads', 'wouldbag', 'ro-crate']) {
      directory = join(directory, part);
      try { mkdirSync(directory, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      assertPlainDirectory(directory);
    }
    return directory;
  }

  start(actor, versionId, id, { digest, reviewed } = {}, reauthorize) {
    owner(actor);
    must(typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest) && reviewed === true,
      'CRATE_REVIEW_REQUIRED', '请核对文件、内容授权及预览元数据后明确确认。', 409);
    const stored = this.stored(actor, versionId, id);
    if (stored) {
      must(stored.previewDigest === digest, 'CRATE_PREVIEW_CHANGED', '预览编号与校验值不符。', 409);
      return this.status(actor, versionId, id);
    }
    const preview = this.previews.get(id);
    must(preview?.principal === principal(actor) && preview.versionId === versionId &&
      preview.expires > Date.now() && preview.digest === digest,
    'CRATE_PREVIEW_CHANGED', '导出预览已失效，请重新预览。', 409);
    must(!this.job, 'CRATE_BUSY', '已有研究成果包正在导出。', 409);
    const receipt = {
      id, versionId, projectId: preview.projectId, revision: preview.pin.revision,
      manifestSha256: preview.pin.manifestSha256, previewDigest: digest, spec: SPEC, exporterVersion: EXPORTER,
      workspaceId: preview.pin.workspaceId, recoveryGeneration: preview.pin.recoveryGeneration,
      state: 'writing', startedAt: new Date().toISOString(), copied: 0, total: 0,
    };
    let crate;
    let directory;
    const initial = this.lib.once(actor, PREFIX + id, { versionId, digest, reviewed }, () => {
      try {
        crate = this.recheck(actor, preview);
        directory = this.destination();
        const space = statfsSync(directory, { bigint: true });
        receipt.total = crate.files.reduce((total, file) => total + file.size, 0);
        receipt.fileCount = crate.files.length;
        const estimate = receipt.total + crate.files.length * 512 + 128;
        must(space.bavail * space.bsize >= BigInt(estimate), 'ENOSPC', '磁盘空间不足。', 409);
      } catch (error) {
        Object.assign(receipt, { state: 'failed', reason: reasonFor(error), finishedAt: new Date().toISOString() });
      }
      this.audit(actor, receipt, 'start', receipt.state === 'writing' ? 'allowed' : 'failed', receipt.reason ?? 'CRATE_WRITING');
      return receipt;
    });
    this.previews.delete(id);
    if (initial.state !== 'writing' || !crate) return initial;
    const job = { receipt, abort: new AbortController() };
    this.job = job;
    job.done = this.write(actor, reauthorize, job, preview, crate, directory).catch(() => {
      // A storage error can prevent persisting a terminal receipt. Status can
      // reconcile the original writing receipt once the library is available.
      console.error('[wouldbag] CRATE_RECEIPT_WRITE_FAILED');
    });
    return { ...receipt };
  }

  recheck(actor, preview) {
    const crate = prepareCrate(this.lib, this.secureStorage, actor, preview.versionId, preview.pin, preview.release);
    must(crate.files[0].sha256 === preview.metadataHash, 'CRATE_PREVIEW_CHANGED', '可发布清单与预览不一致。', 409);
    return crate;
  }

  save(actor, receipt) {
    this.lib.transaction(() => {
      this.lib.db.prepare('UPDATE operations SET response=? WHERE actor=? AND key=?')
        .run(JSON.stringify(receipt), principal(actor), PREFIX + receipt.id);
      this.audit(actor, receipt, 'finish', receipt.state, receipt.reason ?? 'CRATE_SAVED');
    });
  }

  async status(actor, versionId, id) {
    const receipt = this.stored(actor, versionId, id);
    must(receipt, 'CRATE_RECEIPT_NOT_FOUND', '找不到此导出回执。', 404);
    if (this.job?.receipt.id === id) return { ...this.job.receipt };
    if (receipt.state !== 'writing') return receipt;
    // This native runtime owns the output directory. A persisted write with no active
    // job was interrupted and may have left a partial ZIP or an unpublished final ZIP.
    const directory = this.destination();
    await unlink(join(directory, '.' + id + '.partial')).catch(ignoreMissing);
    await unlink(join(directory, archiveName(id))).catch(ignoreMissing);
    const interrupted = { ...receipt, state: 'failed', reason: 'CRATE_INTERRUPTED', finishedAt: new Date().toISOString() };
    if (this.stored(actor, versionId, id).state === 'writing') this.save(actor, interrupted);
    return interrupted;
  }

  async cancel(actor, versionId, id) {
    const receipt = this.stored(actor, versionId, id);
    must(receipt, 'CRATE_RECEIPT_NOT_FOUND', '找不到此导出回执。', 404);
    if (this.job?.receipt.id === id && this.job.receipt.state === 'writing') {
      this.job.abort.abort();
      await this.job.done;
    }
    return this.status(actor, versionId, id);
  }

  async close() {
    if (this.job) {
      if (this.job.receipt.state === 'writing') this.job.abort.abort();
      await this.job.done;
    }
  }

  async write(actor, reauthorize, job, preview, crate, directory) {
    const { receipt, abort: { signal } } = job;
    const temp = join(directory, '.' + receipt.id + '.partial');
    const path = join(directory, archiveName(receipt.id));
    let file;
    let opened = false;
    let published = false;
    try {
      file = await open(temp, 'wx', 0o600);
      opened = true;
      const bytes = await writeProjectZip(file, crate.files, {
        objectsDir: this.lib.objectsDir, signal, copied: count => { receipt.copied += count; },
      });
      await file.sync();
      await file.close();
      file = null;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(temp, { signal })) hash.update(chunk);
      const sha256 = hash.digest('hex');
      signal.throwIfAborted();
      this.recheck(reauthorize(), preview);
      assertPlainDirectory(directory);
      renameSync(temp, path);
      published = true;
      const finished = { ...receipt, copied: receipt.total, state: 'finished', bytes, path, sha256, finishedAt: new Date().toISOString() };
      this.save(actor, finished);
      Object.assign(receipt, finished);
    } catch (error) {
      if (file) await file.close().catch(() => {});
      let cleanupError;
      if (opened) {
        try { await unlink(published ? path : temp).catch(ignoreMissing); }
        catch (failure) { cleanupError = failure; }
      }
      const state = !cleanupError && signal.aborted ? 'cancelled' : 'failed';
      const reason = cleanupError ? 'CRATE_CLEANUP_FAILED' : signal.aborted ? 'CRATE_CANCELLED' : reasonFor(error);
      const failed = { ...receipt, state, reason, finishedAt: new Date().toISOString() };
      if (cleanupError) {
        this.audit(actor, failed, 'cleanup', 'failed', reason);
      } else {
        this.save(actor, failed);
      }
      Object.assign(receipt, failed);
    } finally {
      this.job = null;
    }
  }
}

function archiveName(id) {
  return 'Research-Crate-' + id + '.zip';
}

function ignoreMissing(error) {
  if (error.code !== 'ENOENT') throw error;
}
