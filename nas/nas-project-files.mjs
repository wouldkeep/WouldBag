import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Fault, must, owner } from './core.mjs';
import { LibraryTransfers } from './library-transfer.mjs';
import { prepareProjectPackage } from './project-package.mjs';
import { writeProjectZip } from './project-zip.mjs';
import { LIBRARY_HEADER_BYTES, MAX_LIBRARY_BATCH_BYTES, MAX_LIBRARY_MANIFEST_BYTES } from './web/library-transfer-format.mjs';

const maxBundleBytes = LIBRARY_HEADER_BYTES + MAX_LIBRARY_MANIFEST_BYTES + MAX_LIBRARY_BATCH_BYTES;

export class NasProjectFiles {
  constructor(lib) {
    this.lib = lib;
    this.importing = false;
    this.exporting = false;
  }

  async importBundle(request, actor, token, projectId) {
    owner(actor);
    return this.importStream(request, Number(request.headers['content-length']), () => this.lib.authenticate(token), projectId);
  }

  async importStream(stream, expected, authorize, projectId, transferId = null) {
    must(!this.importing, 'LIBRARY_TRANSFER_BUSY', '已有资料包正在校验，请稍后重试。', 409);
    must(Number.isSafeInteger(expected) && expected > LIBRARY_HEADER_BYTES && expected <= maxBundleBytes,
      'LIBRARY_TRANSFER_SIZE', '资料包大小不符合导入限制。', 413);
    this.importing = true;
    let folder;
    try {
      folder = await mkdtemp(join(tmpdir(), 'wouldbag-library-'));
      const transfer = new LibraryTransfers(this.lib, folder, authorize);
      transfer.guard(projectId);
      const filename = join(folder, 'upload.wblibrary');
      let read = 0;
      const limit = new Transform({ transform(chunk, _encoding, callback) {
        read += chunk.length;
        if (read > expected) return callback(new Fault('LIBRARY_TRANSFER_SIZE', '资料包超过声明大小。', 413));
        callback(null, chunk);
      } });
      await pipeline(stream, limit, createWriteStream(filename, { flags: 'wx', mode: 0o600 }));
      must(read === expected, 'LIBRARY_TRANSFER_SIZE', '资料包上传不完整。', 422);
      try {
        const preview = transfer.inspect(filename, projectId);
        must(!transferId || preview.manifest.transferId === transferId, 'LIBRARY_TRANSFER_MISMATCH', '资料包标识与同步指令不符。', 409);
        return await transfer.commit(preview.ticket, projectId);
      } catch (error) {
        if (error instanceof Fault) throw error;
        throw new Fault('LIBRARY_TRANSFER_INVALID', '资料包无法验证，请重新下载后再试。', 422);
      }
    } finally {
      try { if (folder) await rm(folder, { recursive: true, force: true }); }
      finally { this.importing = false; }
    }
  }

  preview(actor, projectId) {
    const { files, ...summary } = prepareProjectPackage(this.lib, actor, projectId);
    return summary;
  }

  async download(response, actor, projectId, revision, snapshot = null) {
    owner(actor);
    must(!this.exporting, 'EXPORT_BUSY', '已有项目正在打包，请稍后重试。', 409);
    const prepared = prepareProjectPackage(this.lib, actor, projectId);
    must(String(prepared.project.revision) === revision && (snapshot === null || snapshot === prepared.snapshot),
      'EXPORT_PREVIEW_CHANGED', '项目资料已变化，请重新预览后导出。', 409);
    const abort = new AbortController();
    const stop = () => abort.abort();
    response.on('close', stop);
    this.exporting = true;
    try {
      const filename = 'WouldBag-' + prepared.project.title.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').slice(0, 60).toWellFormed() + '.zip';
      response.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(filename),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      await writeProjectZip(null, prepared.files, {
        objectsDir: this.lib.objectsDir, signal: abort.signal,
        stream: async block => {
          if (!response.write(block)) await once(response, 'drain', { signal: abort.signal });
        },
      });
      response.end();
    } catch (error) {
      response.destroy();
      if (!abort.signal.aborted) console.error('[wouldbag] project ZIP: ' + error.message);
    } finally {
      this.exporting = false;
      response.off('close', stop);
    }
  }
}
