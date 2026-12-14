import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { checkedPath } from './local-storage.mjs';
import { assertPlainDirectory } from './safe-object.mjs';
import { hashFileSync } from './chunked-files.mjs';

const versionSlot = '{version}';
const publishedFileTypes = new Set(['.apk', '.exe', '.msi', '.zip']);
const settingsKey = 'nativeReleaseCleanup';
const settleMilliseconds = 60_000;
const previewLimit = 40;
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
const within = (root, path) => {
  const tail = relative(pathKey(root), pathKey(path));
  return tail === '' || (tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail));
};

function compile(pattern) {
  const parts = pattern.split(versionSlot);
  if (parts.length !== 2 || !parts[0] || !publishedFileTypes.has(extname(pattern).toLowerCase()) ||
      /[\\/<>:*?"|\u0000-\u001f]/.test(parts.join(''))) {
    throw Error('请填写带 {version} 的完整安装包文件名样式。');
  }
  return new RegExp('^'+escapeRegex(parts[0])+'([0-9]{1,8}(?:\\.[0-9]{1,8}){0,3})'+
    escapeRegex(parts[1].slice(0, -extname(pattern).length))+'(?: \\([0-9]+\\))?'+escapeRegex(extname(pattern))+'$', 'i');
}

export function normalizeReleaseRules(value, libraryRoot) {
  if (!Array.isArray(value) || value.length > 20) throw Error('版本清理最多支持 20 条规则。');
  return value.map(rule => {
    const title = String(rule?.title ?? '').trim().slice(0, 100);
    if (!title || typeof rule?.directory !== 'string' || !isAbsolute(rule.directory)) throw Error('请填写软件名称和安装包目录。');
    const directory = checkedPath(rule.directory);
    if (dirname(directory) === directory || within(libraryRoot,directory) || within(directory,libraryRoot)) {
      throw Error('请选择独立的软件发布目录。');
    }
    assertPlainDirectory(directory);
    const patterns = [...new Set(Array.isArray(rule.patterns) ? rule.patterns.map(x=>String(x).trim()).filter(Boolean) : [])];
    if (!patterns.length || patterns.length > 6 || patterns.some(p=>p.length>220)) throw Error('每条规则需要 1 至 6 个安装包文件名样式。');
    patterns.forEach(compile);
    return {title,directory,patterns};
  });
}

function compareVersions(a,b) {
  for (let i=0;i<Math.max(a.length,b.length);i++) {
    const difference=(a[i]??0)-(b[i]??0);
    if(difference)return difference;
  }
  return 0;
}

function knownArchiveTargets(lib) {
  if(!lib?.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='folder_archives'").get())return new Map();
  const scope=[lib.setting('workspaceId'),lib.setting('recoveryGeneration')].join('/');
  return new Map(lib.db.prepare(`SELECT source,id,file_name FROM folder_archives
    WHERE state='archived' AND workspace=? AND file_name IS NOT NULL`).all(scope)
    .filter(row=>/^[a-f0-9-]{36}$/i.test(row.id)&&row.file_name===basename(row.file_name)&&!['.','..'].includes(row.file_name))
    .map(row=>[pathKey(row.source),join(dirname(lib.stateDir),'folder-originals',row.id,'data',row.file_name)]));
}

export function planReleaseCleanup(rules, { libraryRoot, lib, now = Date.now(), hash = false }) {
  const normalized=normalizeReleaseRules(rules,libraryRoot);
  const archived=knownArchiveTargets(lib);
  const groups=[], byPath=new Map(), protectedPaths=new Set();
  for(const rule of normalized){
    const matchers=rule.patterns.map(compile);
    const files=[];
    for(const name of readdirSync(rule.directory)){
      const match=matchers.map(re=>re.exec(name)).find(Boolean);
      if(!match)continue;
      const path=join(rule.directory,name);
      const info=lstatSync(path,{throwIfNoEntry:false});
      if(!info)continue;
      if(info.isSymbolicLink()){
        const known=archived.get(pathKey(path));
        try {
          if(!known || pathKey(realpathSync(path))!==pathKey(known) || !statSync(path).isFile())continue;
        }catch {continue;}
      }else if(!info.isFile()||info.size<=0)continue;
      const number=match[1].split('.').map(Number);
      while(number.length>1&&number.at(-1)===0)number.pop();
      files.push({name,path,number,version:number.join('.'),bytes:info.size,
        plain:info.isFile()&&!info.isSymbolicLink()&&info.nlink===1,recent:now-Math.max(info.mtimeMs,info.ctimeMs)<settleMilliseconds});
    }
    files.sort((a,b)=>compareVersions(b.number,a.number));
    const keep=[...new Set(files.map(f=>f.version))].slice(0,2);
    const settling=files.some(f=>keep.includes(f.version)&&f.recent);
    const older=[];
    for(const file of files){
      const key=pathKey(file.path);
      if(keep.includes(file.version)||!file.plain||file.recent||settling){protectedPaths.add(key);continue;}
      byPath.set(key,file);
      older.push(file.name);
    }
    groups.push({title:rule.title,directory:rule.directory,keptVersions:keep,older,settling});
  }
  const candidates=[...byPath.entries()].filter(([key])=>!protectedPaths.has(key)).map(([,file])=>file);
  const files=[];
  for(const item of candidates.slice(0,previewLimit)){
    let sha256;
    if(hash){
      try {
        const checked=hashFileSync(dirname(item.path),item.name);
        if(checked.size!==item.bytes)continue;
        sha256=checked.sha256;
      }catch {continue;}
    }
    files.push({path:item.path,version:item.version,bytes:item.bytes,...(sha256?{sha256}:{})});
  }
  return {groups,files,total:candidates.length};
}

export function readReleaseCleanup(lib) {
  const stored=JSON.parse(lib.setting(settingsKey)||'null');
  const workspaceId=lib.setting('workspaceId'), generation=lib.setting('recoveryGeneration');
  return stored?.workspaceId===workspaceId&&stored.generation===generation?{enabled:stored.enabled===true,rules:stored.rules??[]}:{enabled:false,rules:[]};
}

export function saveReleaseCleanup(lib, input, root) {
  const rules=normalizeReleaseRules(input.rules,root);
  const result={enabled:input.enabled===true,rules};
  lib.setSetting(settingsKey,JSON.stringify({workspaceId:lib.setting('workspaceId'),generation:lib.setting('recoveryGeneration'),...result}));
  return result;
}
