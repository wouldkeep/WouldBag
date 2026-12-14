import {must,sha,Fault} from './core.mjs';
export const DELIVERY_LIMITS={manifestBytes:1024*1024,fileBytes:32*1024*1024,totalBytes:256*1024*1024,files:100};
const plain=v=>v&&typeof v==='object'&&!Array.isArray(v);
const text=(v,n)=>typeof v==='string'&&v.trim().length>0&&v.length<=n;
const id=v=>typeof v==='string'&&/^[a-f0-9-]{36}$/i.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
export function logicalPath(value){
 must(text(value,500)&&value===value.normalize('NFC')&&!value.startsWith('/')&&!/[\\:\x00-\x1f<>"|?*]/.test(value),'INVALID_DELIVERY_PATH','Use a bounded NFC relative logical path');
 for(const part of value.split('/'))must(part&&part!=='.'&&part!=='..'&&!/[. ]$/.test(part)&&!/^(?:\.git|node_modules|\.ssh|\.aws|\.codex|\.env(?:\..*)?|credentials?(?:\..*)?|secrets?(?:\..*)?|api[_-]?(?:key|keys)?\.(?:txt|md)|tokens?(?:\..*)?|passwords?(?:\..*)?|id_(?:rsa|ed25519)|\.npmrc|\.netrc)$/i.test(part)&&!/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part),'INVALID_DELIVERY_PATH','Unsafe or protected path component');
 return value;
}
// JSON.parse alone silently keeps the last duplicate property. Scan before parsing.
function strictJSON(input){
 let pos=0,nodes=0;const ws=()=>{while(/[ \t\r\n]/.test(input[pos]||'!'))pos++;};
 const string=()=>{const start=pos++;while(pos<input.length){const c=input[pos++];if(c==='"'){try{return JSON.parse(input.slice(start,pos));}catch{break;}}if(c==='\\')pos++;}throw new Fault('INVALID_MANIFEST_JSON','Invalid JSON string');};
 const value=depth=>{
  must(depth<=32&&++nodes<=20000,'MANIFEST_COMPLEXITY','Manifest is too complex');ws();const c=input[pos];
  if(c==='{'){pos++;ws();const seen=new Set();if(input[pos]==='}'){pos++;return;}while(true){ws();must(input[pos]==='"','INVALID_MANIFEST_JSON','Expected object key');const k=string();must(!seen.has(k),'DUPLICATE_JSON_KEY','Duplicate JSON property');seen.add(k);ws();must(input[pos++]===':','INVALID_MANIFEST_JSON','Expected colon');value(depth+1);ws();const end=input[pos++];if(end==='}')return;must(end===',','INVALID_MANIFEST_JSON','Expected object separator');}}
  if(c==='['){pos++;ws();if(input[pos]===']'){pos++;return;}while(true){value(depth+1);ws();const end=input[pos++];if(end===']')return;must(end===',','INVALID_MANIFEST_JSON','Expected array separator');}}
  if(c==='"'){string();return;}
  const token=input.slice(pos).match(/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/);must(token,'INVALID_MANIFEST_JSON','Invalid JSON value');pos+=token[0].length;
 };
 value(0);ws();must(pos===input.length,'INVALID_MANIFEST_JSON','Trailing JSON data');try{return JSON.parse(input);}catch{throw new Fault('INVALID_MANIFEST_JSON','Invalid JSON');}
}
export function parseDeliveryManifest(input,expectedHash){
 const bytes=Buffer.from(input);must(bytes.length>0&&bytes.length<=DELIVERY_LIMITS.manifestBytes,'MANIFEST_TOO_LARGE','Manifest size limit exceeded');
 if(expectedHash!==undefined)must(hash(expectedHash)&&sha(bytes)===expectedHash,'MANIFEST_HASH_MISMATCH','Manifest SHA256 mismatch',422);
 let source;try{source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw new Fault('INVALID_MANIFEST_UTF8','Manifest must be UTF-8');}
 const m=strictJSON(source);must(plain(m),'INVALID_MANIFEST','Manifest object required');
 const keys=['manifestSchema','source','deliveryId','workspaceId','expectedRecoveryGeneration','projectId','stageId','versionId','expectedVersionRevision','createdAt','event','files','inputs','summary','verification'];must(Object.keys(m).every(k=>keys.includes(k)),'UNSUPPORTED_MANIFEST_FIELD','Unsupported manifest semantics');
 must(m.manifestSchema===1&&text(m.source,100)&&/^[A-Za-z0-9_.:-]+$/.test(m.source)&&text(m.deliveryId,100)&&/^[A-Za-z0-9_.-]+$/.test(m.deliveryId),'INVALID_MANIFEST','Manifest identity invalid');
 for(const k of ['workspaceId','expectedRecoveryGeneration','projectId','stageId','versionId'])must(id(m[k]),'INVALID_MANIFEST','Stable context identity required: '+k);
 must(Number.isSafeInteger(m.expectedVersionRevision)&&m.expectedVersionRevision>0,'INVALID_MANIFEST','Exact expected version revision required');
 must(typeof m.createdAt==='string'&&Number.isFinite(Date.parse(m.createdAt))&&new Date(m.createdAt).toISOString()===m.createdAt,'INVALID_MANIFEST','ISO createdAt required');
 must(['version_complete','stage_complete','collection_complete'].includes(m.event),'INVALID_MANIFEST','Completion event required');
 must(Array.isArray(m.files)&&m.files.length>0&&m.files.length<=DELIVERY_LIMITS.files,'INVALID_MANIFEST','Bounded nonempty file list required');
 const paths=new Set(),sizes=new Map();let total=0;
 for(const f of m.files){
  must(plain(f)&&Object.keys(f).every(k=>['path','name','sha256','size','mime','role','kind','title'].includes(k)),'INVALID_MANIFEST_FILE','Unknown file semantics');logicalPath(f.path);const key=f.path.toLowerCase();must(!paths.has(key),'DUPLICATE_DELIVERY_PATH','Duplicate or case-colliding path');paths.add(key);
  must(text(f.name,240)&&!/[\\/\x00-\x1f]/.test(f.name)&&hash(f.sha256)&&Number.isSafeInteger(f.size)&&f.size>=0&&f.size<=DELIVERY_LIMITS.fileBytes,'INVALID_MANIFEST_FILE','Invalid file metadata');logicalPath(f.name);
  must(!sizes.has(f.sha256)||sizes.get(f.sha256)===f.size,'INVALID_MANIFEST_FILE','Same object has inconsistent size');sizes.set(f.sha256,f.size);total+=f.size;
  must(text(f.mime,180)&&text(f.role,80)&&['resource','note','output'].includes(f.kind||'resource')&&(f.title===undefined||text(f.title,240)),'INVALID_MANIFEST_FILE','File role or kind invalid');
 }
 must(total<=DELIVERY_LIMITS.totalBytes,'DELIVERY_TOO_LARGE','Delivery total size limit exceeded');
 must(m.inputs===undefined||Array.isArray(m.inputs)&&m.inputs.length<=100,'INVALID_MANIFEST_INPUT','Bounded input list required');
 const inputs=new Set();for(const r of m.inputs||[]){must(plain(r)&&Object.keys(r).every(k=>['entryId','revision','policy','role'].includes(k))&&id(r.entryId)&&Number.isSafeInteger(r.revision)&&r.revision>0&&['pinned','latest'].includes(r.policy)&&(!r.role||text(r.role,80))&&!inputs.has(r.entryId),'INVALID_MANIFEST_INPUT','Unique exact input revision and policy required');inputs.add(r.entryId);}
 must(m.summary===undefined||typeof m.summary==='string'&&m.summary.length<=20000,'INVALID_MANIFEST','Summary too long');
 must(m.verification===undefined||Array.isArray(m.verification)&&m.verification.length<=100,'INVALID_MANIFEST','Bounded verification list required');
 for(const v of m.verification||[])must(plain(v)&&text(v.command,4000)&&['passed','failed','not_run'].includes(v.outcome)&&Object.keys(v).every(k=>['command','outcome','logPath'].includes(k))&&(!v.logPath||paths.has(logicalPath(v.logPath).toLowerCase())),'INVALID_MANIFEST','Invalid declared verification evidence');
 return {manifest:m,bytes,hash:sha(bytes),totalBytes:total,objects:[...sizes].map(([hash,size])=>({hash,size}))};
}
