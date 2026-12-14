import * as fs from 'node:fs';
import {join,resolve,dirname,basename} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {checkedPath} from './local-storage.mjs';
import {VERSION} from './core.mjs';

// Only explicit selections or named sibling candidate packages are inspected.
// Never inspect WebView preferences, credentials, record bodies or remote NAS data.
export function inspectLibrary(selection){
 let selected=checkedPath(selection),bootstrap=null,root=selected;
 const pointer=join(selected,'local-root.json');
 if(fs.existsSync(pointer)){
  if(fs.statSync(pointer).size>8192)throw Error('库指针异常，未打开');
  bootstrap=selected;root=checkedPath(JSON.parse(fs.readFileSync(pointer,'utf8')).root);
 }else if(fs.existsSync(join(selected,'library','.wouldbag-local-library'))){bootstrap=selected;root=checkedPath(join(selected,'library'));}
 else if(basename(selected)==='library'&&basename(dirname(selected))==='local-workspace')bootstrap=dirname(selected);
 const marker=join(root,'.wouldbag-local-library'),dbPath=join(root,'state','library.sqlite');
 if(!fs.existsSync(marker)||fs.statSync(marker).size>512)throw Error('所选目录不是已存在的 wouldbag 本地库；不会在此新建或覆盖');
 const format=JSON.parse(fs.readFileSync(marker,'utf8'));if(format.format!=='wouldbag-local-library'||format.version!==1)throw Error('资料库标记版本不兼容，未打开');
 if(!bootstrap)throw Error('自设库根请改选旧客户端 wouldbag-candidate-data/local-workspace 目录，以保护旧版并发锁');
 checkedPath(bootstrap);const stat=fs.lstatSync(dbPath);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1)throw Error('数据库不是普通独立文件，未打开');
 const db=new DatabaseSync(dbPath,{readOnly:true});
 try{
  db.exec('PRAGMA query_only=ON; BEGIN');const schema=db.prepare('PRAGMA user_version').get().user_version;
  if(schema<2||schema>VERSION)throw Error('此版本仅直接打开 schema 2 至 '+VERSION+'。其他版本需独立备份和兼容方案。');
  const kinds=db.prepare('SELECT kind,COUNT(*) AS count FROM entries WHERE deleted=0 GROUP BY kind').all();
  const allLive=kinds.reduce((n,row)=>n+row.count,0),trashed=db.prepare('SELECT COUNT(*) AS n FROM entries WHERE deleted<>0').get().n;
  const revisions=db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n;
  const assets=db.prepare('SELECT hash,size FROM assets').all();let present=0;
  for(const asset of assets){if(!/^[a-f0-9]{64}$/.test(asset.hash))throw Error('附件索引异常');const file=join(root,'objects',asset.hash);try{const st=fs.lstatSync(file);if(st.isFile()&&!st.isSymbolicLink()&&st.size===asset.size)present++;}catch{}}
  const associations=db.prepare("SELECT COUNT(*) AS n FROM entries,json_each(json_extract(record,'$.projectIds')) WHERE deleted=0").get().n;
  return {root,bootstrap,schema,allLive,kinds:Object.fromEntries(kinds.map(x=>[x.kind,x.count])),trashed,revisions,assets:assets.length,assetsPresent:present,associations,missingAssets:assets.length-present};
 }finally{db.close();}
}
export class LibraryChoices{
 constructor(bootstrap){this.bootstrap=resolve(bootstrap);this.plans=new Map();this.discovered=new Map();}
 discover(currentRoot){
  this.discovered.clear();const packageRoot=dirname(dirname(this.bootstrap)),parent=dirname(packageRoot),items=[];
  for(const entry of fs.readdirSync(parent,{withFileTypes:true})){
   if(!entry.isDirectory()||!/^Windows_0\.2\.\d+_RC\d+(?:_AI_FIX)?_READY$/.test(entry.name))continue;
   const path=join(parent,entry.name,'wouldbag-candidate-data','local-workspace');
   try{const info=inspectLibrary(path);if(resolve(info.root)===resolve(currentRoot))continue;const id=randomUUID();this.discovered.set(id,path);items.push({id,...info});}catch{}
  }
  return items;
 }
 plan(selection){const info=inspectLibrary(selection),id=randomUUID();this.plans.clear();this.plans.set(id,{...info,expires:Date.now()+300000});return {id,...info};}
 fromDiscovered(id){const path=this.discovered.get(id);if(!path)throw Error('发现列表已过期，请刷新');return this.plan(path);}
 get(id){const p=this.plans.get(id);if(!p||p.expires<Date.now())throw Error('打开预览已过期，请重新选择');const current=inspectLibrary(p.bootstrap);if(current.root!==p.root)throw Error('旧库指针已变化，请重新选择');return current;}
 consume(id){this.get(id);this.plans.delete(id);}
}
