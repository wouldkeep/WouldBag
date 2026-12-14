import { createHash } from 'node:crypto';
import { closeSync, createReadStream, fstatSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { openConfinedFile } from './safe-object.mjs';
import { dirname } from 'node:path';

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const UTF8 = 0x0800;

export class ZipOriginalIntegrityError extends Error {}

function zip64Extra(values) {
  if (!values.length) return Buffer.alloc(0);
  const data = Buffer.alloc(4 + 8 * values.length);
  data.writeUInt16LE(1, 0);
  data.writeUInt16LE(data.length - 4, 2);
  values.forEach((value, index) => data.writeBigUInt64LE(BigInt(value), 4 + 8 * index));
  return data;
}

function localHeader({ size, name }, streamed) {
  const large = size >= UINT32_MAX;
  const extra = zip64Extra(large ? [size, size] : []);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(large ? 45 : 20, 4);
  header.writeUInt16LE(UTF8 | (streamed ? 8 : 0), 6);
  header.writeUInt16LE(33, 12); // 1980-01-01. Source dates are in the project manifest.
  header.writeUInt32LE(large ? UINT32_MAX : size, 18);
  header.writeUInt32LE(large ? UINT32_MAX : size, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(extra.length, 28);
  return Buffer.concat([header, name, extra]);
}

function directoryHeader({ size, name, crc, offset }, streamed) {
  const large = size >= UINT32_MAX;
  const remote = offset >= UINT32_MAX;
  const extra = zip64Extra([...(large ? [size, size] : []), ...(remote ? [offset] : [])]);
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(large || remote ? 45 : 20, 4);
  header.writeUInt16LE(large || remote ? 45 : 20, 6);
  header.writeUInt16LE(UTF8 | (streamed ? 8 : 0), 8);
  header.writeUInt16LE(33, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(large ? UINT32_MAX : size, 20);
  header.writeUInt32LE(large ? UINT32_MAX : size, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt16LE(extra.length, 30);
  header.writeUInt32LE(remote ? UINT32_MAX : offset, 42);
  return Buffer.concat([header, name, extra]);
}

function endDirectory(count, size, offset) {
  const classic = Buffer.alloc(22);
  classic.writeUInt32LE(0x06054b50, 0);
  classic.writeUInt16LE(Math.min(count, UINT16_MAX), 8);
  classic.writeUInt16LE(Math.min(count, UINT16_MAX), 10);
  classic.writeUInt32LE(Math.min(size, UINT32_MAX), 12);
  classic.writeUInt32LE(Math.min(offset, UINT32_MAX), 16);
  if (count < UINT16_MAX && size < UINT32_MAX && offset < UINT32_MAX) return classic;
  const zip64 = Buffer.alloc(56);
  zip64.writeUInt32LE(0x06064b50, 0);
  zip64.writeBigUInt64LE(44n, 4);
  zip64.writeUInt16LE(45, 12);
  zip64.writeUInt16LE(45, 14);
  zip64.writeBigUInt64LE(BigInt(count), 24);
  zip64.writeBigUInt64LE(BigInt(count), 32);
  zip64.writeBigUInt64LE(BigInt(size), 40);
  zip64.writeBigUInt64LE(BigInt(offset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(offset + size), 8);
  locator.writeUInt32LE(1, 16);
  return Buffer.concat([zip64, locator, classic]);
}

async function writeAt(file, data, position) {
  for (let done = 0; done < data.length;) {
    const result = await file.write(data, done, data.length - done, position + done);
    if (!result.bytesWritten) throw Error('写入项目压缩包失败。');
    done += result.bytesWritten;
  }
}

// ZIP "store" keeps original bytes intact. Seekable files patch the CRC in
// place, while HTTP streams append it in a data descriptor.
export async function writeProjectZip(file, items, { objectsDir, signal, copied = () => {}, stream = null }) {
  const entries = [];
  let position = 0;
  async function write(data) {
    signal.throwIfAborted();
    if (stream) await stream(data);
    else await writeAt(file, data, position);
    position += data.length;
  }
  for (const item of items) {
    const entry = { name: Buffer.from(item.path, 'utf8'), size: item.size, offset: position, crc: 0 };
    await write(localHeader(entry, Boolean(stream)));
    if (item.text !== undefined) {
      const bytes = Buffer.from(item.text, 'utf8');
      entry.crc = crc32(bytes);
      await write(bytes);
    } else {
      const { fd, stat } = item.archivedPath ? openConfinedFile(dirname(objectsDir), item.archivedPath) : openConfinedFile(objectsDir, item.hash);
      try {
        const digest = createHash('sha256');
        let size = 0;
        if (stat.size !== BigInt(item.size)) throw new ZipOriginalIntegrityError('导出前原件大小已变化。');
        for await (const block of createReadStream(null, { fd, autoClose: false, highWaterMark: 1024 * 1024 })) {
          size += block.length;
          if (size > item.size) throw new ZipOriginalIntegrityError('导出中原件大小已变化。');
          digest.update(block);
          entry.crc = crc32(block, entry.crc);
          await write(block);
          copied(block.length);
        }
        const after = fstatSync(fd, { bigint: true });
        if (size !== item.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs || digest.digest('hex') !== item.hash) {
          throw new ZipOriginalIntegrityError('原件 SHA-256 校验失败。项目包未保存。');
        }
      } finally {
        closeSync(fd);
      }
    }
    if (stream) {
      const wide = entry.size >= UINT32_MAX;
      const descriptor = Buffer.alloc(wide ? 24 : 16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(entry.crc, 4);
      if (wide) {
        descriptor.writeBigUInt64LE(BigInt(entry.size), 8);
        descriptor.writeBigUInt64LE(BigInt(entry.size), 16);
      } else {
        descriptor.writeUInt32LE(entry.size, 8);
        descriptor.writeUInt32LE(entry.size, 12);
      }
      await write(descriptor);
    } else {
      const crc = Buffer.alloc(4);
      crc.writeUInt32LE(entry.crc);
      await writeAt(file, crc, entry.offset + 14);
    }
    entries.push(entry);
  }
  const offset = position;
  for (const entry of entries) await write(directoryHeader(entry, Boolean(stream)));
  await write(endDirectory(entries.length, position - offset, offset));
  return position;
}
