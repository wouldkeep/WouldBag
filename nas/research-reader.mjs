import { extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { readPdfText } from './research-pdf.mjs';
import { decodeMarkdown } from './web/markdown-preview.mjs';
import { Fault, must } from './core.mjs';

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.jsonl', '.ndjson',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.c', '.cpp', '.h', '.hpp',
  '.rs', '.go', '.java', '.m', '.f90', '.sh', '.ps1', '.bat', '.cmd',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.xml', '.html', '.htm', '.css',
  '.tex', '.bib', '.log', '.sql', '.env', '.svg',
]);
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg']);
const MAX_CHUNK_CHARS = 16000;
const DEFAULT_CHUNK_CHARS = 8000;

export function classifyDataOrigin(record) {
  if (!record) return 'raw_data';
  if (record.verification === 'verified' || record.lifecycle === 'canonical') return 'human_reviewed';
  if (record.provenance?.aiGenerated || record.provenance?.deliverableId || record.provenance?.agentId) {
    return 'ai_generated';
  }
  if (record.kind === 'output' || record.lifecycle === 'candidate') return 'processed_data';
  return 'raw_data';
}

function getAuthorizedRecord(lib, actor, projectId, recordId, revision) {
  const belongs = r => r && !r.deletedAt && (r.id === projectId || (r.projectIds || []).includes(projectId));
  const current = lib.get(actor, recordId);
  must(belongs(current), 'NOT_FOUND', '在获授权的项目中找不到该资料条目。', 404);
  if (revision == null || current.revision === revision) return current;
  const fixed = lib.get(actor, recordId, revision);
  must(belongs(fixed), 'NOT_FOUND', '在获授权的项目中找不到该固定历史修订。', 404);
  return fixed;
}

function resolveAsset(lib, actor, record, hash, readReference) {
  const hashes = Array.isArray(record.assets) ? record.assets : [];
  const localRef = record.provenance?.localOriginal;
  const folderRef = record.provenance?.folderArchive;
  if (!hashes.length && (localRef || folderRef) && readReference) {
    if (localRef) {
      must(hash == null || hash === localRef.sha256, 'ORIGINAL_HASH_NOT_IN_RECORD', '指定的哈希不属于此修订。', 404);
    }
    const resolved = readReference(record);
    must(hash == null || hash === resolved.hash, 'ORIGINAL_HASH_NOT_IN_RECORD', '指定的哈希不属于此修订。', 404);
    return resolved;
  }
  must(hashes.length > 0, 'ORIGINAL_NO_ASSET', '该资料条目没有关联的受管理原件文件。', 404);
  const targetHash = hash || hashes[0];
  must(hashes.includes(targetHash), 'ORIGINAL_HASH_NOT_IN_RECORD', '指定的文件 SHA-256 不属于该资料修订。', 404);
  const asset = lib.asset(actor, targetHash);
  return { hash: targetHash, name: asset.name, mime: asset.mime, size: asset.size, bytes: asset.bytes };
}

/**
 * Lightweight zero-dependency ZIP entry reader for DOCX / XLSX / PPTX XML extraction.
 */
function readZipEntries(buffer) {
  const entries = new Map();
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocd = -1;
  for (let i = Math.max(0, buffer.length - 65557); i <= buffer.length - 22; i++) {
    if (buffer.readUInt32LE(i) === 0x06054b50) eocd = i;
  }
  if (eocd < 0) return entries;
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  const cdCount = buffer.readUInt16LE(eocd + 10);
  let pos = cdOffset;
  for (let idx = 0; idx < cdCount && pos + 46 <= buffer.length; idx++) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(pos + 10);
    const compSize = buffer.readUInt32LE(pos + 20);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lhNameLen = buffer.readUInt16LE(localOffset + 26);
    const lhExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    const compData = buffer.subarray(dataStart, dataStart + compSize);
    try {
      if (method === 0) entries.set(name, compData);
      else if (method === 8) entries.set(name, inflateRawSync(compData));
    } catch { /* skip corrupt entry */ }
  }
  return entries;
}

function stripXml(xml) {
  return xml
    .replace(/<\/(?:w:p|p|a:p|row|tr)>/gi, '\n')
    .replace(/<\/(?:w:tc|td|c)>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractOfficeText(ext, buffer) {
  const zip = readZipEntries(buffer);
  if (ext === '.docx') {
    const doc = zip.get('word/document.xml');
    return doc ? { text: stripXml(doc.toString('utf8')), pages: null } : { text: '', pages: null };
  }
  if (ext === '.pptx') {
    const slides = [...zip.keys()]
      .filter(k => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    const pages = slides.map((k, i) => ({
      page: i + 1,
      text: stripXml(zip.get(k).toString('utf8')),
    }));
    return { text: pages.map(p => `[Slide ${p.page}]\n${p.text}`).join('\n\n'), pages };
  }
  if (ext === '.xlsx') {
    const shared = zip.get('xl/sharedStrings.xml');
    const sharedList = shared
      ? [...shared.toString('utf8').matchAll(/<si[^>]*>([\s\S]*?)<\/si>/gi)].map(m => stripXml(m[1]))
      : [];
    const sheets = [...zip.keys()]
      .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    const pages = sheets.map((k, i) => {
      const raw = zip.get(k).toString('utf8');
      const cells = [...raw.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)].map(m => {
        const isShared = /\bt="s"/.test(m[1]);
        const valMatch = m[2].match(/<v>([\s\S]*?)<\/v>/i);
        if (/\bt="inlineStr"/.test(m[1])) return stripXml(m[2]);
        if (!valMatch) return '';
        return isShared ? (sharedList[Number(valMatch[1])] ?? '') : valMatch[1];
      }).filter(Boolean);
      return { page: i + 1, text: cells.join(' | ') };
    });
    return { text: pages.map(p => `[Sheet ${p.page}]\n${p.text}`).join('\n\n'), pages };
  }
  return { text: '', pages: null };
}

function inspectImageDimensions(ext, buffer) {
  try {
    if (ext === '.png' && buffer.length >= 24 && buffer.readUInt32BE(0) === 0x89504e47) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), format: 'png' };
    }
    if ((ext === '.jpg' || ext === '.jpeg') && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buffer.length) {
        if (buffer[i] !== 0xff) break;
        const marker = buffer[i + 1];
        const len = buffer.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xc3) {
          return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7), format: 'jpeg' };
        }
        i += 2 + len;
      }
    }
    if (ext === '.gif' && buffer.length >= 10) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8), format: 'gif' };
    }
  } catch { /* ignore malformed headers */ }
  return { width: null, height: null, format: ext.slice(1) || 'image' };
}

async function extractReadable(asset, page = null) {
  const ext = extname(asset.name || '').toLowerCase();
  if (ext === '.pdf' || asset.mime === 'application/pdf') {
    const pdf = await readPdfText(asset.bytes, page);
    return {
      format: 'pdf',
      readable: pdf.text.trim().length > 0,
      pageCount: pdf.pageCount,
      pages: pdf.pages,
      text: pdf.text,
      requiresOcr: !pdf.text.trim(),
    };
  }
  if (OFFICE_EXTENSIONS.has(ext)) {
    const office = extractOfficeText(ext, asset.bytes);
    return {
      format: ext.slice(1),
      readable: true,
      pageCount: office.pages ? office.pages.length : null,
      pages: office.pages,
      text: office.text,
    };
  }
  if (IMAGE_EXTENSIONS.has(ext) && ext !== '.svg') {
    return {
      format: 'image',
      readable: false,
      image: inspectImageDimensions(ext, asset.bytes),
      text: '',
      pages: null,
    };
  }
  if (TEXT_EXTENSIONS.has(ext) || (asset.mime || '').startsWith('text/') || asset.mime === 'application/json') {
    let text;
    try { text = decodeMarkdown(asset.bytes); }
    catch { throw new Fault('ORIGINAL_TEXT_ENCODING','无法解码原件，请使用 UTF-8 或带 BOM 的 UTF-16 文本。',422); }
    return {
      format: ext ? ext.slice(1) : 'text',
      readable: true,
      pageCount: null,
      pages: null,
      text,
      lineCount: text ? text.split(/\r?\n/).length : 0,
    };
  }
  return {
    format: ext ? ext.slice(1) : 'binary',
    readable: false,
    pageCount: null,
    pages: null,
    text: '',
  };
}

export function buildCitation({ projectId, record, asset, page = null, lineStart = null, lineEnd = null, offset = null }) {
  const dataOrigin = classifyDataOrigin(record);
  const locator = page != null
    ? `p.${page}`
    : lineStart != null
      ? `L${lineStart}${lineEnd && lineEnd !== lineStart ? `-L${lineEnd}` : ''}`
      : offset != null
        ? `offset:${offset}`
        : 'full';
  return {
    projectId,
    recordId: record.id,
    revision: record.revision,
    sha256: asset.hash,
    fileName: asset.name,
    page,
    lineStart,
    lineEnd,
    offset,
    dataOrigin,
    markdown: `[${record.title} · ${asset.name} (${locator})](wouldbag://project/${projectId}/entry/${record.id}@r${record.revision}?sha256=${asset.hash.slice(0, 12)}&loc=${encodeURIComponent(locator)})`,
  };
}

export async function inspectOriginal(lib, actor, projectId, { recordId, revision = null, hash = null } = {}, readReference = null) {
  const record = getAuthorizedRecord(lib, actor, projectId, recordId, revision);
  const assets = (record.assets || []).map(h => {
    const meta = lib.assetMetadata(actor, h);
    return { hash: h, name: meta.name, mime: meta.mime, size: meta.size };
  });
  let primary = null;
  if (assets.length || (readReference && (record.provenance?.localOriginal || record.provenance?.folderArchive))) {
    const asset = resolveAsset(lib, actor, record, hash, readReference);
    if (!assets.length) assets.push({hash: asset.hash, name: asset.name, size: asset.size, mime: asset.mime, storage: 'local_reference'});
    const extracted = await extractReadable(asset);
    primary = {
      hash: asset.hash,
      name: asset.name,
      mime: asset.mime,
      size: asset.size,
      format: extracted.format,
      readable: extracted.readable,
      pageCount: extracted.pageCount ?? null,
      lineCount: extracted.lineCount ?? null,
      totalChars: extracted.text.length,
      ...(extracted.image ? { image: extracted.image } : {}),
      ...(extracted.requiresOcr ? { requiresOcr: true } : {}),
    };
  }
  return {
    projectId,
    recordId: record.id,
    title: record.title,
    kind: record.kind,
    revision: record.revision,
    dataOrigin: classifyDataOrigin(record),
    verification: record.verification,
    lifecycle: record.lifecycle,
    assets,
    primary,
  };
}

export async function readOriginalChunk(lib, actor, projectId, {
  recordId,
  revision = null,
  hash = null,
  page = null,
  offset = 0,
  limit = DEFAULT_CHUNK_CHARS,
  lineStart = null,
  lineEnd = null,
} = {}, readReference = null) {
  const record = getAuthorizedRecord(lib, actor, projectId, recordId, revision);
  const asset = resolveAsset(lib, actor, record, hash, readReference);
  const extracted = await extractReadable(asset, page);
  const chunkLimit = Math.min(MAX_CHUNK_CHARS, Math.max(200, Number(limit) || DEFAULT_CHUNK_CHARS));

  if (!extracted.readable) {
    return {
      projectId,
      recordId: record.id,
      revision: record.revision,
      sha256: asset.hash,
      fileName: asset.name,
      format: extracted.format,
      readable: false,
      page, pageCount: extracted.pageCount ?? null,
      ...(extracted.requiresOcr ? { requiresOcr: true } : {}),
      dataOrigin: classifyDataOrigin(record),
      ...(extracted.image ? { image: extracted.image } : {}),
      content: '',
      hasMore: false,
      nextOffset: null,
      citation: buildCitation({ projectId, record, asset, page }),
    };
  }

  let sourceText = extracted.text;
  let actualPage = null;
  if (page != null) {
    must(Number.isInteger(page) && page >= 1, 'INVALID_PAGE', '页码必须为正整数。');
    const selected = extracted.pages?.find(item => item.page === page);
    must(selected, 'PAGE_OUT_OF_RANGE', `页码超出范围（共 ${extracted.pageCount || 0} 页）。`, 400);
    sourceText = selected.text;
    actualPage = page;
  } else if (lineStart != null) {
    must(Number.isInteger(lineStart) && lineStart >= 1, 'INVALID_LINE_RANGE', '起始行号必须为正整数。');
    const lines = sourceText.split(/\r?\n/);
    const end = lineEnd != null ? Math.min(lines.length, Math.max(lineStart, Number(lineEnd))) : Math.min(lines.length, lineStart + 199);
    must(lineStart <= lines.length && (lineEnd == null || lineEnd >= lineStart), 'INVALID_LINE_RANGE', '行号超出范围。');
    const range = lines.slice(lineStart - 1, end).join('\n');
    const start = Math.max(0, Number(offset) || 0);
    const slice = range.slice(start, start + chunkLimit);
    const next = start + slice.length;
    const partial = next < range.length;
    const first = lineStart + (range.slice(0, start).match(/\n/g) || []).length;
    const last = Math.min(end, first + (slice.replace(/\n$/, '').match(/\n/g) || []).length);
    return {
      projectId,
      recordId: record.id,
      revision: record.revision,
      sha256: asset.hash,
      fileName: asset.name,
      format: extracted.format,
      readable: true,
      dataOrigin: classifyDataOrigin(record),
      lineStart: first,
      lineEnd: last,
      offset: start,
      nextOffset: partial ? next : null,
      totalLines: lines.length,
      content: slice,
      hasMore: partial || end < lines.length,
      nextLineStart: partial ? lineStart : end < lines.length ? end + 1 : null,
      citation: buildCitation({ projectId, record, asset, lineStart: first, lineEnd: last }),
    };
  }

  const start = Math.max(0, Number(offset) || 0);
  const content = sourceText.slice(start, start + chunkLimit);
  const hasMore = start + chunkLimit < sourceText.length;

  return {
    projectId,
    recordId: record.id,
    revision: record.revision,
    sha256: asset.hash,
    fileName: asset.name,
    format: extracted.format,
    readable: true,
    dataOrigin: classifyDataOrigin(record),
    page: actualPage,
    pageCount: extracted.pageCount ?? null,
    offset: start,
    totalChars: sourceText.length,
    content,
    hasMore,
    nextOffset: hasMore ? start + chunkLimit : null,
    citation: buildCitation({ projectId, record, asset, page: actualPage, offset: actualPage ? null : start }),
  };
}

export async function searchOriginalContent(lib, actor, projectId, {
  recordId,
  revision = null,
  hash = null,
  query,
  maxMatches = 20,
} = {}, readReference = null) {
  must(typeof query === 'string' && query.trim().length >= 1 && query.length <= 200, 'SEARCH_QUERY_REQUIRED', '请输入有效的检索关键词。');
  const record = getAuthorizedRecord(lib, actor, projectId, recordId, revision);
  const asset = resolveAsset(lib, actor, record, hash, readReference);
  const extracted = await extractReadable(asset);
  const needle = query.trim().toLowerCase();
  const limit = Math.min(50, Math.max(1, Number(maxMatches) || 20));
  const matches = [];

  if (Array.isArray(extracted.pages) && extracted.pages.length) {
    for (const p of extracted.pages) {
      const lower = p.text.toLowerCase();
      let idx = 0;
      while ((idx = lower.indexOf(needle, idx)) !== -1 && matches.length < limit) {
        const snippet = p.text.slice(Math.max(0, idx - 80), Math.min(p.text.length, idx + needle.length + 120));
        matches.push({
          page: p.page,
          offset: idx,
          snippet,
          citation: buildCitation({ projectId, record, asset, page: p.page }),
        });
        idx += needle.length;
      }
      if (matches.length >= limit) break;
    }
  } else if (extracted.text) {
    const lines = extracted.text.split(/\r?\n/);
    for (let i = 0; i < lines.length && matches.length < limit; i++) {
      if (lines[i].toLowerCase().includes(needle)) {
        matches.push({
          line: i + 1,
          snippet: lines[i].slice(0, 300),
          citation: buildCitation({ projectId, record, asset, lineStart: i + 1, lineEnd: i + 1 }),
        });
      }
    }
  }

  return {
    projectId,
    recordId: record.id,
    revision: record.revision,
    sha256: asset.hash,
    fileName: asset.name,
    dataOrigin: classifyDataOrigin(record),
    query,
    totalMatches: matches.length,
    matches,
  };
}

export function citeOriginal(lib, actor, projectId, {
  recordId,
  revision = null,
  hash = null,
  page = null,
  lineStart = null,
  lineEnd = null,
} = {}, readReference = null) {
  const record = getAuthorizedRecord(lib, actor, projectId, recordId, revision);
  const asset = resolveAsset(lib, actor, record, hash, readReference);
  return buildCitation({ projectId, record, asset, page, lineStart, lineEnd });
}
