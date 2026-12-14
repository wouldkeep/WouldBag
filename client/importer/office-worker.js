// Fixed local libraries only. No formula evaluation, HTML rendering or network fetches.
importScripts('vendor/fflate-0.8.3.min.js','archive-check.js','vendor/xlsx-0.20.3.min.js');
const officeText=value=>String(value||'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>String.fromCodePoint(n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n))).replace(/&amp;/g,'&');
self.onmessage=event=>{const {id,buffer,ext}=event.data;let safetyValidated=false;try{
 const bytes=new Uint8Array(buffer);if(!bytes.length||bytes.length>10*1024*1024)throw Error('文件为空或超过 10MiB，请拆分后重试');
 let names=[],entries,extract;
 if(ext!=='csv'){
  const bundle=self.WouldBagArchive.open(bytes,self.fflate);entries=bundle.entries;extract=bundle.read;names=Array.from(entries.keys());
  if(names.some(n=>/vbaProject|activeX\/|embeddings\/|scripts\//i.test(n)))throw Error('此文件含宏或嵌入活动对象；本轮不处理，请另存为纯静态 XLSX/PPTX');
  const required={xlsx:'xl/workbook.xml',docx:'word/document.xml',pptx:'ppt/presentation.xml'};if(!Object.hasOwn(required,ext)||!entries.has(required[ext]))throw Error('文件内容与扩展名不匹配');
  // Validate every XML relationship before deciding that only text extraction failed.
  for(const name of names.filter(n=>/\.(xml|rels)$/i.test(n))){
   const xml=new TextDecoder('utf8',{fatal:true}).decode(extract(name));
   if(/<!\s*(DOCTYPE|ENTITY)/i.test(xml))throw Error('不支持自定义 XML 实体');
   if((/Content_Types/.test(name)||name.endsWith('.rels'))&&/macroEnabled|vbaProject|activeX|oleObject/i.test(xml))throw Error('文件含宏或嵌入活动对象');
  }
 }
 if(ext==='csv'){const text=new TextDecoder('utf8',{fatal:true}).decode(bytes);if(/\x00/.test(text)||/^\s*(?:MZ|<!doctype|<html)/i.test(text))throw Error('CSV 必须是 UTF-8 文本，不能是伪装的二进制或网页');}
 if(ext==='docx'){
  const xml=new TextDecoder('utf-8',{fatal:true}).decode(extract('word/document.xml'));
  if(!/<w:document(?:\s|>)/.test(xml)||!/<\/w:document>/.test(xml)||/<w:(?:altChunk|object|instrText)\b/i.test(xml))throw Error('只支持静态 Word 正文。');
  const result=[];
  for(const part of xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t\s*>|<\/w:p\s*>|<w:(?:br|tab)\s*\/>/g)){
    result.push(part[1]===undefined?'\n':officeText(part[1]));
  }
  const text=result.join('').trim();
  if(!text||text.length>1000000)throw Error('未找到可导入的短正文。');
  self.postMessage({id,result:{format:'docx',text,chapters:[{source:text,title:'正文'}]}});
  return;
 }
 safetyValidated=true;
 if(ext==='pptx'){
  const slides=names.filter(n=>/^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a,b)=>Number(a.match(/(\d+)\.xml$/)[1])-Number(b.match(/(\d+)\.xml$/)[1]));
  if(!slides.length||slides.length>200)throw Error('PPTX 无有效幻灯片或超过 200 页');
  const chapters=slides.map((name,index)=>{const xml=new TextDecoder().decode(extract(name));if(/<!\s*(DOCTYPE|ENTITY)/i.test(xml))throw Error('不支持自定义 XML 实体');const text=[...xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map(m=>officeText(m[1])).join('\n');return {title:'幻灯片 '+(index+1),source:text||'[此页无可索引文字，请打开静态预览查看图片和版式]',location:{kind:'slide',slide:index+1}};});
  self.postMessage({id,result:{format:ext,chapters,text:chapters.map(c=>c.source).join('\n\n'),slides:slides.length,warnings:['此处索引文字不等于幻灯片预览；静态页面由本机 LibreOffice 转换并以 PDF.js 显示。']}});return;
 }
 if(ext==='csv'){const text=new TextDecoder('utf8',{fatal:true}).decode(bytes);if(/\x00/.test(text)||/^\s*(?:MZ|<!doctype|<html)/i.test(text))throw Error('CSV 必须是 UTF-8 文本，不能是伪装的二进制或网页');}
 const book=XLSX.read(bytes,{type:'array',raw:ext==='csv',cellFormula:true,cellNF:true,cellStyles:true,cellText:true,bookVBA:false});
 if(!book.SheetNames.length||book.SheetNames.length>50)throw Error('工作表为空或超过 50 张');
 const sheets=book.SheetNames.map(name=>{const ws=book.Sheets[name],range=ws['!ref']?XLSX.utils.decode_range(ws['!ref']):{s:{r:0,c:0},e:{r:0,c:0}};if(range.e.r>=10000||range.e.c>=256)throw Error('单表超过 10000 行或 256 列，请拆分后预览');
  const cells={};let cellCount=0;for(const key of Object.keys(ws)){if(key.startsWith('!'))continue;const cell=ws[key];cells[key]={text:cell.v==null&&cell.f?'[未保存计算结果]':cell.w??(cell.v==null?'':String(cell.v)),formula:cell.f||'',style:cell.s||null};if(++cellCount>50000)throw Error('单表超过 50000 个非空单元格，请拆分后预览');}
  return {name,rows:range.e.r+1,cols:range.e.c+1,cells,merges:ws['!merges']||[],widths:(ws['!cols']||[]).map(c=>c?.wpx||c?.width*7||90),heights:(ws['!rows']||[]).map(row=>row?.hpx||row?.hpt*1.333||24)};
 });
 const chapters=sheets.map(sheet=>({title:sheet.name,source:Object.entries(sheet.cells).map(([cell,value])=>cell+'\t'+value.text).join('\n')||'[空工作表]'}));
 const text=chapters.map(c=>c.source).join('\n\n');if(text.length>1000000)throw Error('可检索文字超过 100 万字符，请拆分后重试');
 self.postMessage({id,result:{format:ext,sheets,chapters,text,chartCount:names.filter(n=>/^xl\/charts\/chart\d+\.xml$/.test(n)).length,warnings:['只读表格显示文件已保存的值，不重新计算公式；字体/复杂格式可能不同。图表请查看本机静态排版预览。']}});
 }catch(e){self.postMessage({id,error:String(e.message||'Office 文件解析失败'),code:safetyValidated?'EXTRACTION_FAILED':'IMPORT_SAFETY_REJECTED'});}};
