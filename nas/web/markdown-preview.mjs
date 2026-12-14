import {bindMarkdownCopy, copyMarkdownText} from './markdown-copy.mjs';

// Preview only: original Markdown is never rewritten. All assets are fixed local files.
let dependencies, mathLibrary;
const script=src=>new Promise((ok,no)=>{const node=document.createElement('script');node.src=src;node.onload=ok;node.onerror=()=>no(Error('本地 Markdown / 数学渲染依赖缺失'));document.head.append(node);});
function load(){
  return dependencies||=(async()=>{
    if(!window.marked)await script('./importer/vendor/marked-18.1.1.umd.js');
    if(!window.DOMPurify)await script('./importer/vendor/dompurify-3.4.17/purify.min.js');
  })().catch(error=>{dependencies=null;throw error;});
}
function loadMath(){
  if(window.katex)return Promise.resolve(true);
  return mathLibrary||=(async()=>{
    const path='./importer/vendor/katex-0.19.0/katex.min.css';
    if(!document.head.querySelector('link[data-markdown-math-styles]')){
      const css=document.createElement('link');
      css.rel='stylesheet';
      css.href=path;
      css.dataset.markdownMathStyles='';
      document.head.append(css);
    }
    await script('./importer/vendor/katex-0.19.0/katex.min.js');
    return !!window.katex;
  })().catch(()=>{mathLibrary=null;return false;});
}

export const isMarkdownFilename = name => /\.(md|markdown)$/i.test(typeof name==='string' ? name : '');
const markdownKinds = new Set(['note','knowledge','output','project']);
export function isLinkedMarkdown(record, linked) {
  return isMarkdownFilename(linked?.name) && Boolean(record.assets?.includes(linked.hash));
}
export function markdownOriginalHash(record) {
  if (isMarkdownFilename(record.provenance?.originalName)) return record.assets?.[0];
  if (!record.provenance?.originalName && ['resource','inbox'].includes(record.kind) &&
      isMarkdownFilename(record.title) && record.assets?.length === 1) return record.assets[0];
}
export function isMarkdownRecord(record, linked) {
  return isLinkedMarkdown(record, linked) || markdownKinds.has(record.kind) ||
    isMarkdownFilename(record.provenance?.originalName) ||
    (!record.provenance?.originalName && isMarkdownFilename(record.title));
}
export function decodeMarkdown(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le',{fatal:true}).decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be',{fatal:true}).decode(bytes);
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}
export async function readMarkdownSource(record, readAsset, linked, readReference) {
  const linkedMarkdown = isLinkedMarkdown(record, linked);
  const hash = linkedMarkdown ? linked.hash : markdownOriginalHash(record);
  const body = record.body ?? '';
  if (!linkedMarkdown && record.provenance?.markdownBodyEdited === true) return body;
  if (!hash && !readReference) return body;
  try {
    if (!hash) return await readReference();
    const asset = await readAsset(hash);
    return decodeMarkdown(new Uint8Array(await asset.blob.arrayBuffer()));
  } catch (error) {
    if (linkedMarkdown || !body) throw error;
    return body;
  }
}
const escaped=(text,index)=>{let count=0;for(let p=index-1;p>=0&&text[p]==='\\';p--)count++;return count%2===1;};
export function protectMath(source,prefix='WOULDBAGMATH'){
 const math=[];let out='',i=0;
 const add=(tex,display,raw)=>{if(tex.length>8192||math.length>=200)return null;const token=prefix+'TOKEN'+math.length+'END';math.push({token,tex,display,raw});return token;};
 while(i<source.length){
  const lineStart=i===0||source[i-1]==='\n';
  if(lineStart){const indent=source.slice(i).match(/^(?: {4}|\t)[^\n]*(?:\n|$)/);if(indent){out+=indent[0];i+=indent[0].length;continue;}const fence=source.slice(i).match(/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/);if(fence){const start=i+fence[0].length,expression=new RegExp('^ {0,3}'+fence[1][0]+'{'+fence[1].length+',}[^\\S\\n]*(?:\\n|$)','gm');expression.lastIndex=start;const close=expression.exec(source),end=close?expression.lastIndex:source.length;out+=source.slice(i,end);i=end;continue;}
   const block=source.slice(i).match(/^ {0,3}\[\s*\n([\s\S]{1,8192}?)\n {0,3}\][ \t]*(?=\n|$)/);if(block&&/\\[A-Za-z]+/.test(block[1])){const token=add(block[1],true,block[0]);if(token){out+=token;i+=block[0].length;continue;}}
  }
  if(source[i]==='`'){const run=source.slice(i).match(/^`+/)[0],end=source.indexOf(run,i+run.length);if(end>=0){out+=source.slice(i,end+run.length);i=end+run.length;continue;}}
  if(source[i]==='\\'&&source[i+1]==='$'){out+=source.slice(i,i+2);i+=2;continue;}
  let open,close,display;
  if(source.startsWith('\\[',i)&&!escaped(source,i)){open='\\[';close='\\]';display=true;}
  else if(source.startsWith('\\(',i)&&!escaped(source,i)){open='\\(';close='\\)';display=false;}
  else if(source.startsWith('$$',i)&&!escaped(source,i)){open=close='$$';display=true;}
  else if(source[i]==='$'&&!escaped(source,i)&&source[i+1]&&!/\s/.test(source[i+1])){open=close='$';display=false;}
  if(open){let end=source.indexOf(close,i+open.length);while(end>=0&&(escaped(source,end)||close==='$'&&/\s/.test(source[end-1])))end=source.indexOf(close,end+close.length);if(end>=0){const tex=source.slice(i+open.length,end);if((display||!tex.includes('\n'))&&tex.trim()){const token=add(tex,display,source.slice(i,end+close.length));if(token){out+=token;i=end+close.length;continue;}}}}
  out+=source[i++];
 }
 return {source:out,math};
}
export async function renderMarkdown(target,source,openLink,{isCurrent=()=>true,bindFile}={}){
 if(source.length>1000000)throw Error('Markdown 超过 100 万字符，请拆分后预览');
 await load();
 const protectedText=protectMath(source.replace(/\r\n?/g,'\n'),'WB'+crypto.randomUUID().replaceAll('-',''));
 const canRenderMath=protectedText.math.length>0 && await loadMath();
 if(!isCurrent())return;
 const html=window.marked.parse(protectedText.source,{gfm:true,breaks:false,async:false});
 const fragment=window.DOMPurify.sanitize(html,{RETURN_DOM_FRAGMENT:true,USE_PROFILES:{html:true},ALLOW_DATA_ATTR:false,FORBID_TAGS:['img','picture','audio','video','source','iframe','object','embed','style','link','form','input','button','svg','math'],FORBID_ATTR:['style','src','srcset','poster','action','formaction']});
 for(const link of fragment.querySelectorAll('a')){
  const href=link.getAttribute('href')||'';
  if(/^https?:\/\//i.test(href)){link.dataset.markdownHref=href;link.target='_blank';link.rel='noopener noreferrer';continue;}
  if(href.startsWith('#')){link.dataset.markdownHref=href;continue;}
  link.removeAttribute('href');
  if(!openLink||!href||href.startsWith('/')||href.startsWith('\\')||/^[a-z][a-z0-9+.-]*:/i.test(href))continue;
  link.dataset.markdownHref=href;
  link.href='#';link.removeAttribute('target');link.removeAttribute('download');link.classList.add('document-file-link');
  link.title='打开资料库中的原件';
  link.addEventListener('click',event=>{event.preventDefault();openLink(href);});
  bindFile?.(link,href);
 }
 const walker=document.createTreeWalker(fragment,NodeFilter.SHOW_TEXT),nodes=[];while(walker.nextNode())if(!walker.currentNode.parentElement?.closest('code,pre'))nodes.push(walker.currentNode);
 for(const node of nodes){let parts=[node.textContent];for(const item of protectedText.math){const next=[];for(const part of parts){if(typeof part!=='string'){next.push(part);continue;}const chunks=part.split(item.token);chunks.forEach((text,index)=>{if(index)next.push(item);next.push(text);});}parts=next;}if(parts.every(p=>typeof p==='string'))continue;
  const result=document.createDocumentFragment();
  for(const part of parts){
    if(typeof part==='string'){result.append(document.createTextNode(part));continue;}
    const element=document.createElement(part.display?'div':'span');
    element.className=part.display?'math-block':'math-inline';
    element.dataset.markdownMath=part.raw;
    try{
      if(!canRenderMath)throw Error('数学渲染暂不可用');
      window.katex.render(part.tex,element,{displayMode:part.display,throwOnError:true,trust:false,strict:'warn',maxExpand:1000,maxSize:20,macros:{},output:'htmlAndMathml'});
    }catch{
      element.className='math-error';
      const code=document.createElement('code');
      code.textContent=part.raw;
      element.append(code);
    }
    result.append(element);
  }
  node.replaceWith(result);
 }
 for(const table of fragment.querySelectorAll('table')){const wrapper=document.createElement('div');wrapper.className='markdown-table-scroll';wrapper.tabIndex=0;wrapper.setAttribute('aria-label','Markdown 表格，可横向滚动');table.before(wrapper);wrapper.append(table);}
 target.replaceChildren(fragment);
 bindMarkdownCopy(target,source);
}
export function markdownSection({h,button,notice,loadSource,title='',isCurrent,openLink,decorateFiles,bindFile}){
  let source;
  const target=h('article',{class:'markdown-body','aria-label':'Markdown 渲染预览'});
  const copy=button('复制 Markdown',async()=>{
    await copyMarkdownText(source);
    notice('已复制 Markdown');
  },'quiet');
  copy.disabled=true;
  const update=async()=>{
    target.replaceChildren(h('p',{role:'status',class:'muted'},'正在渲染 Markdown…'));
    try {
      source??=await loadSource();
      if(!isCurrent())return;
      copy.disabled=!source;
      await renderMarkdown(target,source,openLink,{isCurrent,bindFile});
      if(!isCurrent())return;
      const first=target.querySelector(':scope > h1:first-child');
      if(first&&first.textContent.trim()===title.replace(/\.(md|markdown|txt)$/i,'').trim())
        first.classList.add('redundant-document-title');
      decorateFiles?.(target);
    } catch {
      if(isCurrent())target.replaceChildren(h('p',{class:'error',role:'status'},'Markdown 未能渲染'),button('重试渲染',update,'secondary'),typeof source==='string'?h('pre',{},source):h('span',{}));
    }
  };
  update();
  return h('section',{class:'markdown-document'},h('div',{class:'markdown-document-actions'},copy),target);
}
