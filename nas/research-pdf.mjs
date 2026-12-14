import {Worker, parentPort, workerData, isMainThread} from 'node:worker_threads';
import {readFile} from 'node:fs/promises';
import {Fault, must} from './core.mjs';

const vendor = new URL('../client/importer/vendor/pdfjs-6.4.299/', import.meta.url);
const maximumChars = 4_000_000;
let resources;

class OfflineResources {
  async fetch({kind, filename}) {
    if (!resources) {
      const source = await readFile(new URL('pdf-resources.js', vendor), 'utf8');
      const start = source.indexOf('window.WouldBagPDFResources=');
      if (start < 0) throw Error('缺少 PDF 字体资源。');
      resources = JSON.parse(source.slice(source.indexOf('=',start) + 1).trim().replace(/;$/, ''));
    }
    const data = Object.hasOwn(resources, kind) && Object.hasOwn(resources[kind], filename) && resources[kind][filename];
    if (typeof data !== 'string') throw Error('缺少 PDF 编码资源。');
    return new Uint8Array(Buffer.from(data, 'base64'));
  }
}

async function extract({bytes, page}) {
  const pdf = await import(new URL('pdf.min.mjs', vendor));
  pdf.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', vendor).href;
  const loading = pdf.getDocument({data: bytes, BinaryDataFactory: OfflineResources, useWorkerFetch: false,
    useSystemFonts: false, disableFontFace: true, useWasm: false, isEvalSupported: false, enableXfa: false, verbosity: 0});
  try {
    const doc = await loading.promise;
    must(page == null || (Number.isSafeInteger(page) && page >= 1 && page <= doc.numPages),
      'PAGE_OUT_OF_RANGE', `页码超出范围（共 ${doc.numPages} 页）。`);
    must(page != null || doc.numPages <= 500, 'PDF_READ_LIMIT', '此 PDF 超过 500 页，请指定单页读取。', 413);
    const pages = [];
    let chars = 0;
    for (let i = page ?? 1; i <= (page ?? doc.numPages); i++) {
      const current = await doc.getPage(i);
      const content = await current.getTextContent();
      const text = content.items.filter(item => typeof item.str === 'string')
        .map(item => item.str + (item.hasEOL ? '\n' : ' ')).join('').trim();
      chars += text.length;
      must(chars <= maximumChars, 'PDF_READ_LIMIT', 'PDF 文字量过大，请指定单页读取。', 413);
      pages.push({page: i, text});
      current.cleanup();
    }
    return {pageCount: doc.numPages, pages, text: pages.map(item => item.text).join('\n\n')};
  } finally { await loading.destroy(); }
}

if (!isMainThread && workerData?.operation === 'read-research-pdf') {
  try { parentPort.postMessage({result: await extract(workerData)}); }
  catch (error) {
    parentPort.postMessage({error: error instanceof Fault ? {code:error.code, message:error.message, status:error.status}
      : {code:'PDF_UNREADABLE', message:'无法提取 PDF 文字，请检查文件完整性及密码保护。', status:422}});
  }
}

export async function readPdfText(bytes, page) {
  must(bytes.length <= 64 * 1024 * 1024, 'PDF_READ_LIMIT', 'PDF 超过 64 MiB，请拆分后读取。', 413);
  const worker = new Worker(new URL(import.meta.url), {workerData:{operation:'read-research-pdf', bytes, page},
    execArgv: [], stdout:true, stderr:true, resourceLimits:{maxOldGenerationSizeMb:256}});
  worker.stdout.resume();
  worker.stderr.resume();
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Fault('PDF_READ_TIMEOUT','PDF 解析超时，请缩小读取范围。', 408)), 30000);
      worker.once('message', ({result, error}) => error
        ? reject(new Fault(error.code, error.message, error.status)) : resolve(result));
      worker.once('error', () => reject(new Fault('PDF_UNREADABLE','PDF 解析进程失败。', 422)));
      worker.once('exit', () => reject(new Fault('PDF_UNREADABLE','PDF 解析进程已退出。', 422)));
    });
  } finally {clearTimeout(timer); await worker.terminate();}
}
