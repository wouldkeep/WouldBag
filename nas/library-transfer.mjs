import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, fstatSync, mkdirSync, readSync, rmSync } from 'node:fs';
import { mkdtemp, open } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { must, owner } from './core.mjs';
import { checkedPath } from './local-storage.mjs';
import { archiveImportedFile } from './mcp-import.mjs';
import { assertPlainDirectory, openConfinedFile } from './safe-object.mjs';
import { canonicalLibraryLink, LIBRARY_HEADER_BYTES, libraryManifestLength, normalizeLibraryManifest } from './web/library-transfer-format.mjs';

function readExact(fd, size, position) {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size;) {
    const n = readSync(fd, bytes, at, size - at, position + at);
    if (!n) throw Error('Library 资料包不完整。');
    at += n;
  }
  return bytes;
}

function openBundle(path) {
  const source = checkedPath(path);
  if (extname(source).toLowerCase() !== '.wblibrary') throw Error('请选择插件下载的 .wblibrary 资料包。');
  const handle = openConfinedFile(dirname(source), basename(source));
  try {
    const length = libraryManifestLength(readExact(handle.fd, LIBRARY_HEADER_BYTES, 0));
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readExact(handle.fd, length, LIBRARY_HEADER_BYTES));
    const manifest = normalizeLibraryManifest(JSON.parse(raw));
    const offset = LIBRARY_HEADER_BYTES + length;
    const size = offset + manifest.files.reduce((sum, file) => sum + file.size, 0);
    if (handle.stat.size !== BigInt(size)) throw Error('Library 资料包大小与清单不符。');
    return { ...handle, source, manifest, offset };
  } catch (error) {
    closeSync(handle.fd);
    throw error;
  }
}

function stamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function extract(handle, file, offset, destination) {
  const output = await open(destination, 'wx', 0o600);
  const digest = createHash('sha256');
  let total = 0;
  try {
    if (file.size) {
      const stream = createReadStream(null, { fd: handle.fd, autoClose: false, start: offset, end: offset + file.size - 1 });
      for await (const chunk of stream) {
        digest.update(chunk);
        for (let written = 0; written < chunk.length;) {
          const result = await output.write(chunk, written, chunk.length - written, total + written);
          if (!result.bytesWritten) throw Error('Library 原件无法写入。');
          written += result.bytesWritten;
        }
        total += chunk.length;
      }
    }
    if (total !== file.size || digest.digest('hex') !== file.sha256) throw Error(file.originalName + ' 的 SHA-256 校验失败。');
    await output.sync();
  } finally { await output.close(); }
}

export class LibraryTransfers {
  constructor(lib, bootstrap, authorize) {
    this.lib = lib;
    this.bootstrap = bootstrap;
    this.authorize = authorize;
    this.busy = false;
  }

  guard(projectId) {
    const actor = this.authorize();
    owner(actor);
    const project = this.lib.get(actor, projectId);
    must(project.kind === 'project' && !project.deletedAt, 'LIBRARY_TRANSFER_PROJECT', '请选择在用项目。', 409);
    return { actor, project };
  }

  inspect(path, projectId) {
    must(!this.busy, 'LIBRARY_TRANSFER_BUSY', '请等待当前资料包导入结束。', 409);
    const { project } = this.guard(projectId);
    const pack = openBundle(path);
    try {
      const ticket = randomUUID();
      this.pending = { ticket, path: pack.source, projectId, manifest: pack.manifest, stamp: stamp(pack.stat) };
      return { ticket, projectTitle: project.title, manifest: pack.manifest };
    } finally { closeSync(pack.fd); }
  }

  async commit(ticket, projectId) {
    must(!this.busy, 'LIBRARY_TRANSFER_BUSY', '请等待当前资料包导入结束。', 409);
    const pending = this.pending;
    must(pending && pending.ticket === ticket && pending.projectId === projectId, 'LIBRARY_TRANSFER_STALE', '请重新选择该项目的资料包。', 409);
    if (pending.receipt) return pending.receipt;
    this.guard(projectId);
    const pack = openBundle(pending.path);
    this.busy = true;
    let folder;
    const stageRoot = join(this.bootstrap, 'library-staging');
    try {
      if (stamp(pack.stat) !== pending.stamp || JSON.stringify(pack.manifest) !== JSON.stringify(pending.manifest)) {
        throw Error('资料包在预览后已变化，请重新选择。');
      }
      assertPlainDirectory(this.bootstrap);
      mkdirSync(stageRoot, { recursive: true });
      assertPlainDirectory(stageRoot);
      folder = await mkdtemp(join(stageRoot, 'transfer-'));
      let position = pack.offset;
      for (const [index, file] of pack.manifest.files.entries()) {
        const inbox = join(folder, String(index));
        mkdirSync(inbox);
        await extract(pack, file, position, join(inbox, file.name));
        position += file.size;
      }
      if (stamp(fstatSync(pack.fd, { bigint: true })) !== pending.stamp) throw Error('资料包在校验期间已变化。');
      const files = [];
      for (const [index, file] of pack.manifest.files.entries()) {
        const inbox = join(folder, String(index));
        try {
          const result = await archiveImportedFile(this.lib, file, () => ({ ...this.guard(projectId), grant: { inbox } }), {
            purpose: 'ChatGPT Library 副本导入',
            sourceURL: canonicalLibraryLink(file.fileId),
            provenance: { libraryFileId: file.fileId, libraryTransferId: pack.manifest.transferId },
          });
          files.push({ ...result, name: file.originalName, libraryFileId: file.fileId });
        } catch (error) {
          files.push({ name: file.originalName, status: 'failed', reason: error.code ?? 'LIBRARY_TRANSFER_FAILED' });
        }
      }
      pending.receipt = { transferId: pack.manifest.transferId, projectId, files };
      return pending.receipt;
    } finally {
      closeSync(pack.fd);
      if (folder && /^transfer-[a-z0-9]+$/i.test(relative(stageRoot, folder))) {
        try { assertPlainDirectory(stageRoot); rmSync(folder, { recursive: true, force: true }); }
        catch { /* A staged copy can be retained for diagnosis. */ }
      }
      this.busy = false;
    }
  }
}
