export const LIBRARY_BUNDLE_FORMAT = 'wouldbag.library-transfer.v1';
export const LIBRARY_BUNDLE_MAGIC = 'WBLIB01\n';
export const LIBRARY_HEADER_BYTES = 12;
export const MAX_LIBRARY_MANIFEST_BYTES = 32 * 1024;
export const MAX_LIBRARY_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_LIBRARY_BATCH_BYTES = 96 * 1024 * 1024;
export const MAX_LIBRARY_FILES = 8;

const extensions = new Set(['.pdf', '.txt', '.md', '.markdown', '.docx', '.xlsx', '.csv', '.pptx', '.epub',
  '.jsonl', '.ndjson', '.tsv', '.log', '.yaml', '.yml', '.toml', '.ini',
  '.zip', '.rar', '.7z', '.mph', '.stl', '.opju', '.json', '.png', '.jpg', '.jpeg', '.webp']);
const reserved = /^(?:CON|PRN|AUX|NUL|COM\d|LPT\d)(?:\.|$)/i;

export function libraryName(value) {
  if (typeof value !== 'string') return '';
  const name = value.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').trim().replace(/[. ]+$/g, '');
  if (!name || name.length > 220 || reserved.test(name) || name.startsWith('.')) return '';
  return name;
}

export function verifyLibraryFilename(name) {
  const safe = libraryName(name);
  const ext = safe.slice(safe.lastIndexOf('.')).toLowerCase();
  if (!safe || safe !== name) throw Error('FILE_NAME_INVALID · 资料包包含无法导入的文件名。');
  if (!extensions.has(ext)) throw Error('FILE_TYPE_UNSUPPORTED · 暂不支持此文件类型（' + safe + '）。');
  return safe;
}

export function canonicalLibraryLink(fileId) {
  return /^libfile_[A-Za-z0-9_-]{8,144}$/.test(fileId) ? 'https://chatgpt.com/library?file_id=' + encodeURIComponent(fileId) : '';
}

/**
 * @typedef {object} LibraryManifestFile
 * @property {string} fileId
 * @property {string} name
 * @property {string} originalName
 * @property {string} mimeType
 * @property {number} size
 * @property {string} sha256
 *
 * @typedef {object} LibraryManifest
 * @property {typeof LIBRARY_BUNDLE_FORMAT} format
 * @property {string} transferId
 * @property {string} title
 * @property {string} createdAt
 * @property {LibraryManifestFile[]} files
 */

/** @returns {LibraryManifest} */
export function normalizeLibraryManifest(raw) {
  if (!raw || raw.format !== LIBRARY_BUNDLE_FORMAT || !/^[0-9a-f-]{36}$/i.test(raw.transferId) ||
      typeof raw.title !== 'string' || !raw.title.trim() || raw.title.length > 160 ||
      typeof raw.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(raw.createdAt) ||
      !Array.isArray(raw.files) || raw.files.length < 1 || raw.files.length > MAX_LIBRARY_FILES) {
    throw Error('Library 资料包清单无效。');
  }
  const seen = new Set();
  const files = raw.files.map(item => {
    if (!item || typeof item.fileId !== 'string' || !/^[A-Za-z0-9._-]{4,160}$/.test(item.fileId) ||
        seen.has(item.fileId) || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256) ||
        !Number.isSafeInteger(item.size) || item.size < 0 || item.size > MAX_LIBRARY_FILE_BYTES) {
      throw Error('Library 资料包包含无效的原件记录。');
    }
    seen.add(item.fileId);
    const name = verifyLibraryFilename(item.name);
    const originalName = typeof item.originalName === 'string' && item.originalName.length <= 240
      ? item.originalName.replace(/[\u0000-\u001f\u007f]/g, '').trim() || name : name;
    const mimeType = typeof item.mimeType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(item.mimeType)
      ? item.mimeType : 'application/octet-stream';
    return { fileId: item.fileId, name, originalName, mimeType, size: item.size, sha256: item.sha256 };
  });
  if (files.reduce((sum, item) => sum + item.size, 0) > MAX_LIBRARY_BATCH_BYTES) throw Error('资料包超过批次大小限制。');
  return { format: LIBRARY_BUNDLE_FORMAT, transferId: raw.transferId, title: raw.title.trim(), createdAt: raw.createdAt, files };
}

export function encodeLibraryHeader(raw) {
  const manifest = normalizeLibraryManifest(raw);
  const encoder = new TextEncoder();
  const json = encoder.encode(JSON.stringify(manifest));
  if (json.length > MAX_LIBRARY_MANIFEST_BYTES) throw Error('资料包清单过大。');
  const result = new Uint8Array(LIBRARY_HEADER_BYTES + json.length);
  result.set(encoder.encode(LIBRARY_BUNDLE_MAGIC));
  new DataView(result.buffer).setUint32(8, json.length, true);
  result.set(json, LIBRARY_HEADER_BYTES);
  return result;
}

export function libraryManifestLength(header) {
  if (header.byteLength !== LIBRARY_HEADER_BYTES || new TextDecoder().decode(header.subarray(0, 8)) !== LIBRARY_BUNDLE_MAGIC) {
    throw Error('请选择插件下载的 WouldBag Library 资料包。');
  }
  const length = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(8, true);
  if (length < 1 || length > MAX_LIBRARY_MANIFEST_BYTES) throw Error('资料包清单长度无效。');
  return length;
}
