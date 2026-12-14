const formats = new Map([
  ['json', 'application/json'], ['jsonl', 'application/x-ndjson'], ['ndjson', 'application/x-ndjson'],
  ['tsv', 'text/tab-separated-values'], ['log', 'text/plain'], ['yaml', 'application/yaml'],
  ['yml', 'application/yaml'], ['toml', 'application/toml'], ['ini', 'text/plain'],
]);
export const dataImportExtensions = [...formats.keys()].map(extension => '.' + extension);
export const copyImportExtensions = [
  '.pdf', '.docx', '.txt', '.md', '.markdown', '.xlsx', '.csv', '.pptx', ...dataImportExtensions,
];
export const dataReadLimit = 10 * 1024 * 1024;
export const dataOriginalLimit = 128 * 1024 * 1024;
const previewChars = 120000;

export function dataImportFormat(name) {
  const extension = /\.([a-z0-9]+)$/i.exec(name || '')?.[1].toLowerCase();
  return formats.has(extension) ? extension : null;
}

export function dataImportMime(name) {
  return formats.get(dataImportFormat(name));
}

export function originalDataPreview(name) {
  return { format: dataImportFormat(name), originalOnly: true };
}

export function dataPreviewMessage(preview) {
  if (preview?.originalOnly) return '已归档完整原件。超过 10 MiB，可下载查看。';
  if (preview?.truncated) return '正文只显示开头，完整数据保存在原件中。';
  return '';
}

function invalid(code, message) {
  return Object.assign(new Error(message), { code: 'DATA_IMPORT_' + code });
}

function jsonLines(text) {
  let line = 0, records = 0, start = 0, previewEnd = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const entry = text.slice(start, end);
    line++;
    if (entry.trim()) {
      try { JSON.parse(entry); }
      catch { throw invalid('JSONL', '第 ' + line + ' 行不是有效的 JSON 值。请核对该行后重新导入。'); }
      records++;
      if (end <= previewChars) previewEnd = end;
    }
    start = end + 1;
  }
  if (!records) throw invalid('EMPTY', '文件没有可导入的 JSON 记录。');
  return { records, previewEnd };
}

function previewText(text) {
  const cap = Math.min(text.length, previewChars);
  if (cap === text.length) return text;
  const end = text.lastIndexOf('\n', cap);
  if (end > cap / 2) return text.slice(0, end);
  // Avoid splitting a Unicode surrogate pair in a long single-line value.
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[cap - 1]) ? cap - 1 : cap);
}

export async function parseDataImport(file) {
  const format = dataImportFormat(file.name);
  if (file.size <= 0) throw invalid('EMPTY', '请选择非空的数据文件。');
  if (file.size > dataOriginalLimit) throw invalid('LIMIT', '单文件不能超过 128 MiB。');
  if (file.size > dataReadLimit) return { title: file.name, chapters: [], dataPreview: originalDataPreview(file.name) };
  const bytes = await file.arrayBuffer();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n'); }
  catch { throw invalid('ENCODING', '请选择 UTF-8 编码的数据文件。'); }
  if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) throw invalid('BINARY', '数据文件含二进制控制字符，请核对原件格式。');
  if (!text.trim()) throw invalid('EMPTY', '文件没有可导入的内容。');
  const metadata = { format };
  let header = '';
  let excerpt;
  if (format === 'jsonl' || format === 'ndjson') {
    const { records, previewEnd } = jsonLines(text);
    metadata.records = records;
    header = records + ' 条 JSON 记录';
    excerpt = text.length <= previewChars ? text : text.slice(0, previewEnd);
  } else {
    if (format === 'json') {
      try { JSON.parse(text); }
      catch { throw invalid('JSON', '文件不是有效的 JSON。请核对格式后重新导入。'); }
    }
    excerpt = previewText(text);
  }
  metadata.truncated = excerpt.length < text.length;
  const notice = dataPreviewMessage(metadata);
  const source = [header, notice, excerpt ? excerpt.split('\n').map(line => '    '+line).join('\n') : '首条记录较长，可下载原件查看。']
    .filter(Boolean).join('\n\n');
  return { title: file.name, chapters: [{ source }], dataPreview: metadata };
}
