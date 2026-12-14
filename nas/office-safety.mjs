import * as fs from 'node:fs';import {join,resolve,dirname} from 'node:path';import {fileURLToPath} from 'node:url';import vm from 'node:vm';import {inflateRawSync} from 'node:zlib';
const codeRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
let tools;
function zipTools(){
 if(!tools){
  const sandbox=vm.createContext({TextDecoder,Uint8Array,Uint32Array,DataView,Map,self:{}});
  for(const asset of ['vendor/fflate-0.8.3.min.js','archive-check.js']){
   const js=fs.readFileSync(join(codeRoot,'client/importer',asset),'utf8');
   vm.runInContext(js,sandbox,{timeout:5000});
  }
  tools={...sandbox.WouldBagArchive,fflate:sandbox.fflate||sandbox.self.fflate};
 }
 return tools;
}
export const OFFICE_EDIT_MAX_BYTES=10*1024*1024;
export const OFFICE_EDIT_TYPES=['.docx','.xlsx','.csv','.pptx'];
export function officePackage(bytes,extension,{sanitize=true}={}){
 if(!OFFICE_EDIT_TYPES.includes(extension)||!bytes.length||bytes.length>OFFICE_EDIT_MAX_BYTES)throw Error('仅支持 10MiB 内的 DOCX / XLSX / CSV / PPTX，源文件保留');
 if(extension==='.csv'){const text=new TextDecoder('utf8',{fatal:true}).decode(bytes);if(/\x00/.test(text)||/^\s*(?:MZ|<!doctype|<html)/i.test(text))throw Error('CSV 内容不是有效的 UTF-8 表格文本');return {bytes,removedExternal:0};}
 const zip=zipTools(),entries=zip.audit(bytes),files={};let removedExternal=0;
 const primary={'.docx':'word/document.xml','.xlsx':'xl/workbook.xml','.pptx':'ppt/presentation.xml'};
 if(!entries.has(primary[extension]))throw Error('Office 内容与扩展名不匹配');
 for(const [name,entry] of entries){
  if(name.endsWith('/'))continue;if(/vbaProject|activeX\/|embeddings\/|scripts\//i.test(name))throw Error('文件含宏或嵌入活动对象；请另存为纯静态 XLSX/PPTX');
  const compressed=bytes.subarray(entry.start,entry.start+entry.compressed),data=entry.method===0?Buffer.from(compressed):inflateRawSync(compressed,{maxOutputLength:Math.max(1,entry.size)});
  if(data.length!==entry.size||zip.crc(data)!==entry.crc)throw Error('Office 部件校验失败');
  if(/\.(xml|rels)$/i.test(name)){if(data.length>2*1024*1024)throw Error('XML part exceeds 2MiB; split the document');
   let text=new TextDecoder('utf8',{fatal:true}).decode(data);if(/<!\s*(DOCTYPE|ENTITY)/i.test(text))throw Error('Office XML 含不支持的自定义实体');
   if(/macroEnabled|vbaProject|activeX|oleObject/i.test(text)&&(/Content_Types/.test(name)||name.endsWith('.rels')))throw Error('Active or macro content is not supported');
   if(!sanitize)continue;
   if(extension==='.xlsx'&&/^xl\/worksheets\//.test(name))text=text.replace(/<(?:\w+:)?f\b[^>]*\/>/g,'').replace(/<(?:\w+:)?f\b[^>]*>[\s\S]*?<\/(?:\w+:)?f>/g,'');if(name.endsWith('.rels'))text=text.replace(/<(?:\w+:)?Relationship\b[^>]*\/?\s*>/g,tag=>{const decoded=tag.replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>String.fromCodePoint(n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n)));if(/TargetMode\s*=\s*['"]External['"]/i.test(decoded)||/Target\s*=\s*['"](?:[a-z][\w+.-]*:|\/\/)/i.test(decoded)){removedExternal++;return '';}return tag;});
   files[name]=Buffer.from(text);
  }else if(sanitize)files[name]=data;
 }
 return {bytes:sanitize?Buffer.from(zip.fflate.zipSync(files,{level:3})):bytes,removedExternal};
}
