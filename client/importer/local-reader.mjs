import { parseOffice, officeFormat } from './office-document.mjs';

const reject = (message,code='IMPORT_SAFETY_REJECTED') => Object.assign(new Error(message),{code});
const limit=10*1024*1024, maxText=1000000;
const checked = (value,message) => { if (!value) throw reject(message); };
const pdfRoot = new URL('vendor/pdfjs-6.4.299/', import.meta.url);

async function paper(data) {
  checked(new TextDecoder().decode(data.subarray(0,5))==='%PDF-', '无法核对 PDF 格式。');
  if (!window.WouldBagPDFResources) {
    await import(new URL('pdf-resources.js',pdfRoot).href);
  }
  const lib=await import(new URL('pdf.min.mjs',pdfRoot).href);
  class FontTable {
    async fetch({kind,filename}) {
      checked(['standardFontDataUrl','cMapUrl'].includes(kind),'未启用此类资源。');
      const map=window.WouldBagPDFResources[kind];
      checked(Object.hasOwn(map,filename),'缺少离线字体。');
      return Uint8Array.from(atob(map[filename]),s=>s.charCodeAt(0));
    }
  }
  const port=new Worker(new URL('pdf.worker.min.mjs',pdfRoot),{type:'module'});
  let loader,pdfWorker,timeout;
  try {
    pdfWorker=new lib.PDFWorker({port});
    loader=lib.getDocument({
      worker:pdfWorker, data, BinaryDataFactory:FontTable,
      disableFontFace:true, useWorkerFetch:false, useSystemFonts:false, useWasm:false,
      isEvalSupported:false, enableXfa:false, disableAutoFetch:true, disableStream:true,
      disableRange:true, maxImageSize:16000000, stopAtErrors:true, verbosity:0
    });
    const closed=new Promise((_,fail)=>{
      timeout=setTimeout(()=>fail(reject('PDF 解析超时。')),25000);
      loader.onPassword=()=>fail(reject('请提供已解密的 PDF。','PDF_ENCRYPTED'));
    });
    const extract=async()=>{
      const doc=await loader.promise;
      checked(doc.numPages>=1 && doc.numPages<=200&&!doc.isPureXfa,'仅提取 200 页内的普通 PDF。');
      let size=0;
      const pages=[];
      for (let page=1;page<=doc.numPages;page++) {
        const view=await doc.getPage(page);
        const content=await view.getTextContent();
        const source=content.items.map(it=>(it.str||'')+(it.hasEOL?'\n':' ')).join('').trim();
        size+=source.length;
        checked(size<=maxText,'PDF 正文过长，请拆分。');
        pages.push({source, title:'第 '+page+' 页', location:{page}});
        view.cleanup();
      }
      if(!size)throw reject('没有可读取的文字层。','EXTRACTION_FAILED');
      return pages;
    };
    return await Promise.race([extract(),closed]);
  } finally {
    clearTimeout(timeout);
    if(loader)loader.destroy().catch(()=>{});
    pdfWorker?.destroy();
    port.terminate();
  }
}

export async function readLocalFile(file) {
  checked(file.size>0 && file.size<=limit,'单文件上限为 10 MiB。');
  const type=officeFormat(file.name);
  if(['docx','xlsx','pptx','csv'].includes(type))return parseOffice(file);
  const data=new Uint8Array(await file.arrayBuffer());
  checked(data.length===file.size,'文件读取不完整。');
  const title=file.name.replace(/\.[^.]+$/,'') || '资料';
  let chapters;
  if(type==='pdf') {
    try { chapters=await paper(data); }
    catch(e){ throw e?.code==='EXTRACTION_FAILED'?e:reject('无法验证或解析此 PDF。'); }
  } else {
    checked(['md','markdown','txt'].includes(type),'此版本只接受本地支持的文件格式。');
    let source;
    try { source=new TextDecoder('utf-8',{fatal:true}).decode(data); }
    catch { throw reject('请转换成 UTF-8 纯文本。','BINARY_TEXT'); }
    checked(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(source) && source.length<=maxText,'只支持不含控制字符的短文本。');
    chapters=[{title,source}];
  }
  return {title,chapters,text:chapters.map(x=>x.source).join('\n\n')};
}

