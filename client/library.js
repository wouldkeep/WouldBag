/* Browser-local library reliability. Imported records remain immutable source snapshots. */
(function(root){
  'use strict';
  const VERSION=2, FORMAT='WOULDBAG_COMPLETE_BACKUP_V2', DB='wouldbag-originals-v1';
  const clone=v=>JSON.parse(JSON.stringify(v)), plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
  const hashPattern=/^[a-f0-9]{64}$/, recordPattern=/^SOURCE-[a-f0-9]{24,64}\.md$/;
  function fail(message){throw Error(message+'；现有资料未被覆盖。');}
  function fields(v,allowed){if(!plain(v)||Object.keys(v).some(k=>!allowed.includes(k)))fail('数据字段不受支持');}
  function date(v){return typeof v==='string'&&Number.isFinite(Date.parse(v));}
  function doi(v){let text=String(v||'').trim();if(/^https?:\/\/(?:dx\.)?doi\.org\//i.test(text)){try{const url=new URL(text);text=decodeURIComponent(url.pathname.slice(1));}catch{return '';}}return text.replace(/^doi:\s*/i,'').toLowerCase();}
  function folded(value){return String(value||'').normalize('NFKC').toLocaleLowerCase();}
  function paragraphs(value){
    const text=String(value||''),parts=[];let start=0;
    function add(end){const raw=text.slice(start,end),left=raw.search(/\S/);if(left>=0){const content=raw.trim();parts.push({index:parts.length+1,start:start+left,end:start+left+content.length,text:content});}}
    for(const m of text.matchAll(/\n[ \t]*\n+/g)){add(m.index);start=m.index+m[0].length;}add(text.length);return parts;
  }
  function recordDOI(row){const value=doi(row.doi||(/^https?:\/\/(?:dx\.)?doi\.org\//i.test(row.sourceURL||row.url||'')?(row.sourceURL||row.url):''));return /^10\.\d{4,9}\/\S+$/i.test(value)?value:'';}
  function searchMatch(row,query){
    const raw=String(query||'').trim(),normalized=/^(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)/i.test(raw)?doi(raw):folded(raw),tokens=folded(normalized).split(/\s+/).filter(Boolean);
    if(!tokens.length)return {fields:[],text:'',terms:[],paragraph:null};
    const values=[['正文',row.body||row.document_text||row.text],['笔记',row.note],['标签',(row.tags||[]).join(' ')],['DOI',recordDOI(row)],['标题',row.title],['作者',row.author],['来源',row.sourceURL||row.url],['文件名',row.local_file?.file_name||row.filename]];
    const haystack=values.map(([,v])=>folded(v)).join('\n');if(!tokens.every(t=>haystack.includes(t)))return null;
    const hits=values.filter(([,v])=>tokens.some(t=>folded(v).includes(t))),first=hits[0],text=String(first[1]||''),fold=folded(text),at=Math.min(...tokens.map(t=>fold.indexOf(t)).filter(n=>n>=0)),start=Math.max(0,at-45),snippet=(start?'…':'')+text.slice(start,start+150)+(text.length>start+150?'…':'');
    const paragraph=first[0]==='正文'?paragraphs(text).find(p=>tokens.some(t=>folded(p.text).includes(t)))?.index:null;
    return {fields:hits.map(([label])=>label),text:snippet,terms:tokens,paragraph:paragraph||null};
  }
  function duplicateCandidates(rows,request){
    const key=recordDOI(request),title=folded(request.title).replace(/[\p{P}\p{Z}\s]/gu,''),strong=[],weak=[],groups=new Map();
    for(const row of rows){if((row.filename||row.id)===request.excludeId)continue;const reasons=[];
      if(request.fileSha256&&request.fileSha256===row.local_file?.sha256)reasons.push('文件 SHA256 相同');
      if(key&&key===recordDOI(row))reasons.push('DOI 相同');
      const candidate={recordId:row.filename||row.id,title:row.title,projectId:row.project,projectPath:row.projectPath||'',deletedAt:row.deletedAt||null,reasons,count:1};
      if(reasons.length){const group=row.local_file?.sha256||candidate.recordId;if(groups.has(group)){groups.get(group).count++;continue;}groups.set(group,candidate);strong.push(candidate);continue;}
      const other=folded(row.title).replace(/[\p{P}\p{Z}\s]/gu,'');if(title.length<8||other.length<8)continue;
      const grams=s=>new Set(Array.from({length:s.length-1},(_,i)=>s.slice(i,i+2))),a=grams(title),b=grams(other),overlap=[...a].filter(g=>b.has(g)).length;
      if(2*overlap/(a.size+b.size)>=0.86)weak.push({...candidate,reasons:['标题近似，仅供核对']});
    }
    return {strong,weak:weak.slice(0,5)};
  }
  function location(value){
    fields(value,['kind','chapter','page','paragraphStart','paragraphEnd','bodySha256']);
    if(!['pdf-page','chapter'].includes(value.kind)||typeof value.chapter!=='string'||value.chapter.length>240||!hashPattern.test(value.bodySha256)||!Number.isSafeInteger(value.paragraphStart)||value.paragraphStart<1||!Number.isSafeInteger(value.paragraphEnd)||value.paragraphEnd<value.paragraphStart||value.kind==='pdf-page'&&(!Number.isSafeInteger(value.page)||value.page<1)||value.kind==='chapter'&&value.page!==null)fail('正文来源定位无效');return clone(value);
  }
  function metadata(v){
    fields(v,['title','author','year','doi','sourceURL','note','body','updatedAt']);
    for(const key of ['title','author','year','doi','sourceURL','note','body','updatedAt'])if(typeof v[key]!=='string')fail('编辑资料字段不完整');
    if(!v.title.trim()||v.title.length>240||/[\r\n]/.test(v.title)||v.author.length>1000||v.note.length>20000||v.body.length>1000000||!date(v.updatedAt))fail('编辑资料格式无效');
    if(v.year&&!/^\d{4}$/.test(v.year))fail('年份须为四位数字');
    if(v.doi&&!/^10\.\d{4,9}\/\S+$/i.test(v.doi))fail('DOI 格式无效');
    if(v.sourceURL){let u;try{u=new URL(v.sourceURL);}catch{fail('来源 URL 无效');}if(!['http:','https:'].includes(u.protocol)||u.username||u.password)fail('来源 URL 须为无凭据的 HTTP/HTTPS 地址');}
    return clone(v);
  }
  function hydrate(input){
    const out=clone(input);
    if(out.schemaVersion!==undefined&&out.schemaVersion!==VERSION)fail('此数据版本不受支持，请保留备份并使用相应版本');
    out.schemaVersion=VERSION;
    if(out.kb===undefined)out.kb={version:VERSION,metadata:{},trash:{}};
    fields(out.kb,['version','metadata','trash','locations']);if(out.kb.version!==VERSION)fail('知识库扩展版本不受支持');out.kb.locations??={};
    if(!plain(out.kb.metadata)||!plain(out.kb.trash))fail('知识库索引无效');
    const records=new Set((out.records||[]).map(r=>r.filename));
    for(const [key,value]of Object.entries(out.kb.metadata)){if(!recordPattern.test(key)||!records.has(key))fail('编辑资料关联无效');metadata(value);}
    for(const [key,value]of Object.entries(out.kb.trash)){fields(value,['deletedAt','projectId']);if(!records.has(key)||!date(value.deletedAt)||typeof value.projectId!=='string')fail('回收站关联无效');}
    if(!plain(out.kb.locations))fail('来源定位索引无效');for(const [key,value]of Object.entries(out.kb.locations)){const r=out.records.find(r=>r.filename===key);if(!r||r.kind!=='document'||value.kind==='pdf-page'&&r.local_file?.format!=='pdf')fail('来源定位关联无效');location(value);}
    return out;
  }
  function merge(current,incoming,options={}){
    const out=hydrate(current),other=hydrate(incoming),names=new Set(out.records.map(r=>r.filename)),existing=new Set(options.existingRecords||current.records.map(r=>r.filename));let added=0,conflicts=0;
    for(const section of ['metadata','trash','locations'])for(const [key,value]of Object.entries(other.kb[section])){
      if(!names.has(key))continue;
      if(section==='trash'&&existing.has(key)&&!Object.hasOwn(out.kb.trash,key)){conflicts++;continue;}
      // Never apply incoming edits/trash to a conflicting source record.
      if(out.records.find(r=>r.filename===key)?.sha256!==other.records.find(r=>r.filename===key)?.sha256){conflicts++;continue;}
      if(Object.hasOwn(out.kb[section],key)){if(JSON.stringify(out.kb[section][key])!==JSON.stringify(value))conflicts++;}
      else{out.kb[section][key]=clone(value);added++;}
    }
    return {state:out,added,conflicts};
  }
  const encoder=new TextEncoder();
  async function hash(bytes){return Array.from(new Uint8Array(await root.crypto.subtle.digest('SHA-256',typeof bytes==='string'?encoder.encode(bytes):bytes)),b=>b.toString(16).padStart(2,'0')).join('');}
  function base64(bytes){let s='';for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768));return root.btoa(s);}
  function unbase64(s){if(typeof s!=='string'||s.length%4||/[^A-Za-z0-9+/=]/.test(s)||s.indexOf('=')>=0&&s.indexOf('=')<s.length-2||s.endsWith('=')&&s.at(-2)==='='&&s.at(-3)==='=')fail('原件编码损坏');let v;try{v=root.atob(s);}catch{fail('原件编码损坏');}return Uint8Array.from(v,c=>c.charCodeAt(0));}
  function descriptor(v){fields(v,['sha256','name','size','type','createdAt','parseStatus']);if(!hashPattern.test(v.sha256)||typeof v.name!=='string'||!v.name||/[\x00-\x1f/\\]/.test(v.name)||!Number.isSafeInteger(v.size)||v.size<0||typeof v.type!=='string'||!date(v.createdAt)||!['saved','parsed','failed'].includes(v.parseStatus))fail('原件清单无效');return clone(v);}
  async function makePackage(payload,originals){
    payload=hydrate(payload);const list=[];
    for(const row of originals){const d=descriptor(row.descriptor),bytes=new Uint8Array(await row.blob.arrayBuffer());if(bytes.length!==d.size||await hash(bytes)!==d.sha256)fail('原件存储校验失败，未生成备份');list.push({descriptor:d,base64:base64(bytes)});}
    const manifest={payloadSha256:await hash(JSON.stringify(payload)),records:payload.records.length,projects:(payload.projects||[]).length,originals:list.map(r=>({sha256:r.descriptor.sha256,size:r.descriptor.size}))};
    return {format:FORMAT,schemaVersion:VERSION,exportedAt:new Date().toISOString(),scope:'当前浏览器资料、项目、标签、笔记、回收站及已保存原件。云端日报、云端AI记录和自动跨设备同步不在此备份中。',payload,manifest,originals:list};
  }
  async function validatePackage(pack){
    if(pack?.format!==FORMAT)return {payload:hydrate(pack),originals:[],legacy:true};
    fields(pack,['format','schemaVersion','exportedAt','scope','payload','manifest','originals']);
    if(pack.schemaVersion!==VERSION||!date(pack.exportedAt)||typeof pack.scope!=='string')fail('备份版本或日期无效');
    const payload=hydrate(pack.payload),m=pack.manifest;
    fields(m,['payloadSha256','records','projects','originals']);
    if(await hash(JSON.stringify(pack.payload))!==m.payloadSha256||m.records!==payload.records.length||m.projects!==(payload.projects||[]).length||!Array.isArray(m.originals)||!Array.isArray(pack.originals)||m.originals.length!==pack.originals.length)fail('备份清单校验失败');
    const seen=new Set(),originals=[];
    for(let i=0;i<pack.originals.length;i++){
      const row=pack.originals[i];fields(row,['descriptor','base64']);const d=descriptor(row.descriptor),expected=m.originals[i];fields(expected,['sha256','size']);
      if(seen.has(d.sha256)||expected.sha256!==d.sha256||expected.size!==d.size)fail('原件清单不一致');seen.add(d.sha256);
      const bytes=unbase64(row.base64);if(bytes.length!==d.size||await hash(bytes)!==d.sha256)fail('原件字节校验失败');originals.push({descriptor:d,blob:new Blob([bytes],{type:d.type})});
    }
    // Legacy documents explicitly lacking originals are allowed; a full backup must retain every provided attachment.
    return {payload,originals,legacy:false};
  }
  let dbPromise;
  function database(){
    if(!root.indexedDB)return Promise.reject(Error('此浏览器无法保存原件，请使用支持 IndexedDB 的普通浏览器。'));
    if(!dbPromise)dbPromise=new Promise((resolve,reject)=>{const request=root.indexedDB.open(DB,1);request.onupgradeneeded=()=>request.result.createObjectStore('originals',{keyPath:'sha256'});request.onsuccess=()=>{request.result.onversionchange=()=>{request.result.close();dbPromise=null;};resolve(request.result);};request.onerror=()=>{dbPromise=null;reject(request.error);};request.onblocked=()=>{dbPromise=null;reject(Error('原件库升级被其他页面阻止，请关闭旧页面重试。'));};});
    return dbPromise;
  }
  async function originals(){const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction('originals','readonly'),req=tx.objectStore('originals').getAll();tx.oncomplete=()=>resolve(req.result.map(r=>({descriptor:r.descriptor,blob:r.blob})));tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('原件读取失败'));});}
  async function stageOriginals(rows){
    const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction('originals','readwrite'),store=tx.objectStore('originals');
      for(const row of rows){const request=store.get(row.descriptor.sha256);request.onsuccess=()=>{if(!request.result)store.add({sha256:row.descriptor.sha256,descriptor:row.descriptor,blob:row.blob});};}
      tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||Error('原件空间不足，恢复未提交'));});
  }
  function project(record,state,available){
    const saved=state.kb.metadata[record.filename||record.id],deleted=state.kb.trash[record.filename||record.id];
    const fileHash=record.local_file?.sha256,attachment=fileHash&&available?.find(r=>r.sha256===fileHash);
    return {...record,doi:recordDOI(record),...(saved?{...saved,text:saved.body,body:saved.body,document_text:saved.body,sourceSnapshot:record.text,importedSha256:record.sha256,sha256:root.G1_API?._kbBridge?.hashSync(saved.body)||record.sha256,highlight:{state:'stale',text:'正文已编辑，请核对当前版本后重新提炼。'},edited:true}:{}),deletedAt:deleted?.deletedAt||null,originalStatus:attachment?'saved':fileHash?'missing':'not-applicable',originalSha256:fileHash||null};
  }
  const core={VERSION,FORMAT,hydrate,merge,metadata,doi,hash,makePackage,validatePackage,descriptor,project,folded,paragraphs,recordDOI,searchMatch,duplicateCandidates,location};root.WouldbagLibraryCore=core;
  if(!root.G1_API?._kbBridge)return;
  const api=root.G1_API,bridge=api._kbBridge;
  const snapshot=()=>hydrate(bridge.snapshot()), capture=()=>bridge.capture();
  function write(state,raw){bridge.commit(hydrate(state),raw);}
  function editable(current,id){const r=current.records.find(r=>r.filename===id);if(!r)fail('固定样例只读或资料不存在');return r;}
  async function allOriginals(){return (await originals()).map(r=>r.descriptor);}
  api.librarySnapshot=()=>snapshot();
  api.librarySearchCore={folded,searchMatch,paragraphs};
  api.libraryOriginals=allOriginals;
  api.duplicateCandidates=async request=>{const current=snapshot(),projects=(await api.projects()).projects;const rows=[...(root.PUBLIC_PREVIEW_DATA?.records||[]),...current.records].map(r=>{const row=project(bridge.material(r,current),current,[]);return {...row,projectPath:projects.find(p=>p.id===row.project)?.path};});return duplicateCandidates(rows,request);};
  api.recordLocations=record=>{const current=snapshot(),saved=current.kb.locations[record.filename||record.id],body=record.body||record.document_text||'',same=!!saved&&saved.bodySha256===bridge.hashSync(body);return {saved:saved||null,applicable:same,notice:saved&&!same?'正文已编辑，原解析页码仅适用于导入快照；当前按段落定位。':!saved?'未保存解析页码；当前按正文段落定位。':'解析器记录的原文位置。',paragraphs:paragraphs(body).map(p=>({...p,label:(same&&saved.kind==='pdf-page'?'PDF 第'+saved.page+'页 · ':same&&saved.chapter?'章节：'+saved.chapter+' · ':'')+'第'+p.index+'段',originalParagraph:same?saved.paragraphStart+p.index-1:null}))};};
  api.saveOriginal=async file=>{
    const bytes=new Uint8Array(await file.arrayBuffer()),sha256=await hash(bytes),d=descriptor({sha256,name:file.name,size:bytes.length,type:file.type||'application/octet-stream',createdAt:new Date().toISOString(),parseStatus:'saved'});
    await stageOriginals([{descriptor:d,blob:new Blob([bytes],{type:d.type})}]);return d;
  };
  api.downloadOriginal=async id=>{const row=(await originals()).find(r=>r.descriptor.sha256===id);if(!row)throw Error('原件尚未保存，请保留并重新导入原始文件。');if(await hash(await row.blob.arrayBuffer())!==id)throw Error('原件校验失败，未下载。');bridge.download(row.descriptor.name,row.blob,row.descriptor.type);};
  api.editRecord=async(id,patch)=>{
    const raw=capture(),current=snapshot(),record=editable(current,id),existing=current.kb.metadata[id];
    const shown=existing||await api.read(id);if(capture()!==raw)fail('其他页面已修改资料，请重新打开编辑');
    const value=metadata({title:patch.title,author:patch.author,year:patch.year,doi:doi(patch.doi),sourceURL:patch.sourceURL,note:patch.note,body:patch.body,updatedAt:new Date().toISOString()});
    const candidates=await api.duplicateCandidates({...value,excludeId:id});
    if(candidates.strong.length&&recordDOI(shown)!==recordDOI(value)&&patch.duplicateConfirmed!==true){const e=Error('发现相同 DOI 的资料，请先核对；未自动合并或删除。');e.code='DUPLICATE_CONFIRMATION_REQUIRED';e.candidates=candidates;throw e;}
    if(JSON.stringify(existing||null)!==JSON.stringify(current.kb.metadata[id]||null)||!record)fail('编辑冲突');
    current.kb.metadata[id]=value;write(bridge.editTags(current,id,patch.tags),raw);return value;
  };
  api.trashRecord=async id=>{const raw=capture(),current=snapshot();editable(current,id);if(!current.kb.trash[id])current.kb.trash[id]={deletedAt:new Date().toISOString(),projectId:current.recordProjects[id]||bridge.fixedId};write(current,raw);};
  api.restoreRecord=async id=>{const raw=capture();let current=snapshot();editable(current,id);const row=current.kb.trash[id];if(!row)return;const valid=(await api.projects()).projects.some(p=>p.id===row.projectId&&p.status==='active');if(!valid){const fallback=bridge.fallbackProject(current);current=fallback.state;current.recordProjects[id]=fallback.id;}delete current.kb.trash[id];write(current,raw);return {unclassified:!valid};};
  api.libraryTrash=async()=>{const current=snapshot();let files=[];try{files=await allOriginals();}catch{}return current.records.filter(r=>current.kb.trash[r.filename]).map(r=>project(bridge.material(r,current),current,files));};
  const oldList=api.list.bind(api),oldRead=api.read.bind(api);
  api.list=async(q='',options={})=>{const result=await oldList('',options),current=snapshot();let files=[];try{files=await allOriginals();}catch{/* Metadata remains readable when original storage is unavailable. */}const source=options.scope==='all'?[...(root.PUBLIC_PREVIEW_DATA?.records||[]),...current.records].map(r=>bridge.material(r,current)):result.records;
    const visible=source.filter(r=>!current.kb.trash[r.filename]);const rows=visible.map(r=>{const row=project(r,current,files),p=result.projects.find(p=>p.id===row.project);return {...row,projectPath:p?.path||p?.name||'未分类',searchMatch:searchMatch(row,q)};}).filter(r=>r.searchMatch&&(options.type===undefined||options.type==='all'||r.kind===options.type));
    return {...result,scope:options.scope==='all'?'all':'project',totalRecords:visible.length,records:rows};};
  const oldPreview=api.previewDocument.bind(api);
  api.previewDocument=async(parsed,options={})=>({...await oldPreview(parsed,options),duplicateWarnings:await api.duplicateCandidates({title:options.title||parsed.title,fileSha256:parsed.fileSha256})});
  const oldCollect=api.collect.bind(api);
  api.collect=async data=>{const candidates=await api.duplicateCandidates({title:data.title,sourceURL:data.url});const normalizedURL=String(data.url||'').trim(),current=snapshot(),records=[...(root.PUBLIC_PREVIEW_DATA?.records||[]),...current.records];
    const distinct=candidates.strong.filter(row=>records.find(r=>r.filename===row.recordId)?.url!==normalizedURL);
    if(distinct.length&&data.duplicateConfirmed!==true){const e=Error('此 DOI 已有资料，请核对来源；未自动合并或删除。');e.code='DUPLICATE_CONFIRMATION_REQUIRED';e.candidates={...candidates,strong:distinct};throw e;}return oldCollect(data);};
  api.read=async id=>{const current=snapshot();if(current.kb.trash[id])throw Error('资料在回收站，可恢复后阅读。');let files=[];try{files=await allOriginals();}catch{}return project(await oldRead(id),current,files);};
  api.createBackup=async()=>{const raw=capture(),payload=snapshot(),rows=await originals(),pack=await makePackage(payload,rows);if(capture()!==raw)fail('备份期间资料已改变，请重试');return pack;};
  api.restoreBackup=async pack=>{
    const raw=capture(),validated=await validatePackage(pack);
    const preview=await bridge.previewImport(validated.payload);
    if(capture()!==raw)fail('恢复期间资料已改变，请重试');
    // Stage content-addressed immutable bytes first. No deletion or overwrite occurs in this transaction.
    if(validated.originals.length){const existing=await originals();for(const incoming of validated.originals){const row=existing.find(r=>r.descriptor.sha256===incoming.descriptor.sha256);if(row&&(await hash(await row.blob.arrayBuffer())!==row.descriptor.sha256))fail('当前原件存储损坏，请保留备份并换隔离浏览器恢复');}await stageOriginals(validated.originals);}
    if(capture()!==raw)fail('恢复期间资料已改变，原件已安全暂存，请重新预览');write(preview.state,raw);
    return {...preview.result,originals:validated.originals.length,legacy:validated.legacy};
  };
  api.exportData=async()=>{const pack=await api.createBackup();bridge.download('wouldbag-complete-'+new Date().toISOString().slice(0,10)+'.json',JSON.stringify(pack),'application/json;charset=utf-8');};
  api.importPayload=api.restoreBackup;
  const oldMarkdown=api.exportMarkdown.bind(api);
  api.exportMarkdown=async id=>{const current=snapshot(),edit=current.kb.metadata[id];if(!edit)return oldMarkdown(id);const r=editable(current,id);bridge.download(id,'# '+edit.title+'\n\n作者：'+edit.author+'\n年份：'+edit.year+'\nDOI：'+edit.doi+'\n来源：'+edit.sourceURL+'\n导入时间：'+r.collected+'\n原始记录 SHA256：'+r.sha256+'\n\n## 正文\n\n'+edit.body+'\n\n## 笔记\n\n'+edit.note);};
  api.importData=()=>new Promise((resolve,reject)=>{const input=root.document.createElement('input');input.type='file';input.accept='.json,application/json';input.oncancel=()=>resolve({cancelled:true});input.onchange=async()=>{const file=input.files?.[0];if(!file)return resolve({cancelled:true});try{resolve(await api.restoreBackup(JSON.parse(await file.text())));}catch(e){reject(e);}};input.click();});
  if(root.ResearchDocumentImport){const parse=root.ResearchDocumentImport.parse;root.ResearchDocumentImport={...root.ResearchDocumentImport,parse:async(file,options)=>{const original=await api.saveOriginal(file);try{const result=await parse(file,options);if(result.fileSha256!==original.sha256)fail('解析文件与保存原件不一致');return result;}catch(e){throw Error((e.message||'解析失败')+' 原件已保存在“原件与回收站”，提取失败不会删除原件。');}}};}
})(typeof window!=='undefined'?window:globalThis);
