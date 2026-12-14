import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {Library,sha} from '../core.mjs';
import {ManagedStorage,rootLayout} from '../local-storage.mjs';
import {ImportQueue,importWarningText} from '../web/management.mjs';
import {importFailure,extractionProvenance} from '../web/import-policy.mjs';
import {installWorkspace} from '../web/workspace-ui.mjs';
const testRoot=resolve(process.env.WOULDBAG_TEST_ROOT||'.candidate-test-data/import-context');fs.mkdirSync(testRoot,{recursive:true});
function makeSyntheticSheet() {
  const env=vm.createContext({self:{}, Uint8Array, Uint32Array, TextDecoder, TextEncoder});
  vm.runInContext(fs.readFileSync(join(project,'client/importer/vendor/fflate-0.8.3.min.js'),'utf8'),env);
  const zip=env.fflate || env.self.fflate;
  const ns='http://schemas.openxmlformats.org/';
  const rel=ns+'officeDocument/2006/relationships';
  const sheet=ns+'spreadsheetml/2006/main';
  const relationship=(type,target)=>'<Relationships xmlns="'+ns+'package/2006/relationships"><Relationship Id="rId1" Type="'+rel+'/'+type+'" Target="'+target+'"/></Relationships>';
  const xml={
    '[Content_Types].xml':'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    '_rels/.rels':relationship('officeDocument','xl/workbook.xml'),
    'xl/workbook.xml':'<workbook xmlns="'+sheet+'" xmlns:r="'+rel+'"><sheets><sheet name="Synthetic" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels':relationship('worksheet','worksheets/sheet1.xml'),
    'xl/worksheets/sheet1.xml':'<worksheet xmlns="'+sheet+'"><dimension ref="A1:C1"/><sheetData><row r="1"><c r="A1" t="n"><v>1</v></c><c r="B1" t="n"><v>2</v></c><c r="C1" t="n"><v>3</v></c></row></sheetData></worksheet>'
  };
  return Buffer.from(zip.zipSync(Object.fromEntries(Object.entries(xml).map(([k,v])=>[k,Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'+v)]))));
}
const project=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
function fixture(){const dir=fs.mkdtempSync(join(testRoot,'import-')),root=join(dir,'library'),lib=new Library(rootLayout(root)),actor={id:'synthetic-owner',role:'owner'};return {dir,root,lib,actor,close(){lib.close();assert(dir.startsWith(testRoot));fs.rmSync(dir,{recursive:true,force:true});}};}
const digest=async bytes=>sha(bytes instanceof ArrayBuffer?new Uint8Array(bytes):bytes);
test('same bytes in different projects and purposes create independent records while the object is reused',()=>{
 const f=fixture();try{const {lib,actor}=f,p=lib.create(actor,{title:'Project A',kind:'project'}),q=lib.create(actor,{title:'Project B',kind:'project'}),asset=lib.putAsset(actor,Buffer.from('one original'),'a.txt');
  const input={title:'A use',kind:'resource',assets:[asset.hash],projectIds:[p.id],provenance:{importPurpose:'comparison'}};
  const a=lib.importFile(actor,input),b=lib.importFile(actor,{...input,title:'B use',projectIds:[q.id]});
  assert.equal(a.duplicate,false);assert.equal(b.duplicate,false);assert.equal(b.reusedObject,true);assert.equal(b.sourceRetained,true);assert.notEqual(a.record.id,b.record.id);
  assert.deepEqual(lib.raw(a.record.id).projectIds,[p.id]);assert.equal(lib.raw(a.record.id).title,'A use');assert.equal(lib.raw(a.record.id).revision,1);
  assert.equal(lib.importFile(actor,{...input,title:'Renamed source'}).record.id,a.record.id);
  const c=lib.importFile(actor,{...input,provenance:{importPurpose:'validation'}});assert.equal(c.duplicate,false);assert.notEqual(c.record.id,a.record.id);
  assert.equal(lib.db.prepare('SELECT count(*) n FROM assets').get().n,1);
  assert.equal(lib.importedAsset(actor,asset.hash,{projectIds:[q.id],provenance:{importPurpose:'comparison'}}).id,b.record.id);
  assert.throws(()=>lib.importFile(actor,{...input,projectIds:['missing-project']}));
 }finally{f.close();}
});
test('native reuse retains each selected source and never grants recycling from a duplicate match',()=>{
 const f=fixture();try{const {lib,actor}=f,manager=new ManagedStorage(lib,f.root),p=lib.create(actor,{title:'P',kind:'project'}),q=lib.create(actor,{title:'Q',kind:'project'}),path=join(f.dir,'one.md');fs.writeFileSync(path,'native shared original');
  const [first]=manager.prepare([path]),a=manager.commit(actor,first.ticket,{title:'First',projectIds:[p.id]});assert.equal(a.duplicate,false);assert.equal(manager.recyclingReceipt(actor,first.ticket).path,path);
  const second=join(f.dir,'second.md');fs.copyFileSync(path,second);const [ticket]=manager.prepare([second]),b=manager.commit(actor,ticket.ticket,{title:'Second',projectIds:[q.id]});
  assert.equal(b.duplicate,false);assert.equal(b.sourceRetained,true);assert.equal(b.receipt,false);assert.throws(()=>manager.recyclingReceipt(actor,ticket.ticket));
  const replay=manager.commit(actor,ticket.ticket,{title:'Ignored replay'});assert.equal(replay.record.id,b.record.id);assert.equal(replay.sourceRetained,true);assert.equal(replay.receipt,false);
  assert(fs.existsSync(path)&&fs.existsSync(second));assert.deepEqual(lib.asset(actor,first.hash).bytes,Buffer.from('native shared original'));
 }finally{f.close();}
});
test('managed receiver keeps independent context with durable proof but marks shared-byte source retained',()=>{
 const f=fixture();try{const {lib,actor}=f,p=lib.create(actor,{title:'P',kind:'project'}),q=lib.create(actor,{title:'Q',kind:'project'}),asset=lib.putAsset(actor,Buffer.from('shared remote original'),'a.txt');
  const input={kind:'resource',title:'One',assets:[asset.hash],projectIds:[p.id],sourceTicket:randomUUID()},a=lib.managedImport(actor,input),b=lib.managedImport(actor,{...input,title:'Two',projectIds:[q.id],sourceTicket:randomUUID()});
  assert.equal(b.duplicate,false);assert.equal(b.sourceRetained,true);assert.equal(lib.managedReceipt(actor,b.receipt.id).record.id,b.record.id);assert.notEqual(a.record.id,b.record.id);
  assert.equal(lib.managedImport(actor,{...input,sourceTicket:randomUUID()}).duplicate,true);
 }finally{f.close();}
});
test('browser queue does not skip a new project context and stores extraction failure explicitly',async()=>{
 const stored=new Map(),uploads=[];let sequence=0;
 const queue=new ImportQueue({hash:digest,lookup:async hash=>stored.get(hash),upload:async(file,hash)=>{uploads.push(hash);return {hash};},parse:async()=>{throw Object.assign(Error('safe text extraction limit'),{code:'EXTRACTION_FAILED'});},save:async input=>{const record={...input,id:String(++sequence)};stored.set(input.assets[0],record);return {record};}});
 queue.add([new File(['same'],'one.xlsx')],['project-a'],'compare');await queue.start();queue.add([new File(['same'],'two.xlsx')],['project-b'],'compare');await queue.start();
 assert.deepEqual(queue.items.map(i=>i.state),['success','success']);assert.equal(sequence,2);assert.deepEqual(queue.items[0].record.projectIds,['project-a']);assert.deepEqual(queue.items[1].record.projectIds,['project-b']);
 assert.equal(queue.items[1].input.provenance.parseStatus,'not_extracted');assert.equal(queue.items[1].input.provenance.extractionState,'pending');assert.equal(queue.items[1].input.provenance.parseFailure,'safe text extraction limit');
});
test('safety rejection prevents browser upload and record creation; pure native worker failure remains pending',async()=>{
 let uploads=0,saves=0;const queue=new ImportQueue({hash:digest,lookup:async()=>null,upload:async()=>{uploads++;},parse:async()=>{throw Object.assign(Error('unsafe macro'),{code:'IMPORT_SAFETY_REJECTED'});},save:async()=>{saves++;}});
 queue.add([new File(['unsafe'],'macro.xlsx')]);await queue.start();assert.equal(queue.items[0].state,'failed');assert.equal(uploads,0);assert.equal(saves,0);
 assert.equal(importFailure({code:'ZIP_PATH',message:'escape'}).rejected,true);assert.equal(importFailure({code:'PDF_ENCRYPTED',message:'encrypted'}).rejected,true);
 assert.equal(importFailure({code:'IMPORT_SAFETY_UNVERIFIED',message:'worker missing'}).rejected,true);
 const failure=importFailure({code:'IMPORT_SAFETY_UNVERIFIED',message:'worker missing'},{safetyValidated:true});assert.equal(failure.rejected,false);assert.equal(extractionProvenance(failure).parseStatus,'not_extracted');
});
test('an older receiver cannot silently report a different project context as a successful duplicate',async()=>{
 const queue=new ImportQueue({hash:digest,lookup:async()=>({projectIds:['old-project']}),upload:async(file,hash)=>({hash}),parse:async()=>({chapters:[{text:'body'}]}),save:async()=>({duplicate:true,record:{id:'old',projectIds:['old-project']}})});
 queue.add([new File(['same'],'one.md')],['new-project']);await queue.start();assert.equal(queue.items[0].state,'failed');assert.match(queue.items[0].error,/不支持按项目与用途/);assert.equal(queue.items[0].record,undefined);
});
test('purpose entered after file selection is applied at Start and retained unchanged on a failed-item retry',async()=>{
 let saves=0;const requests=[];
 const queue=new ImportQueue({hash:digest,lookup:async()=>({id:'old',projectIds:['project-a'],provenance:{importPurpose:''}}),upload:async(file,hash)=>({hash}),parse:async()=>({chapters:[{text:'body'}]}),save:async(input,key)=>{requests.push({input,key});if(++saves===1)throw Error('reply lost');return {record:{...input,id:'new-purpose'}};}});
 queue.add([new File(['same'],'purpose.md')],['project-a']);await queue.start(undefined,{importPurpose:'  validation  '});
 const item=queue.items[0];assert.equal(item.state,'failed');assert.equal(item.input.provenance.importPurpose,'validation');
 await queue.start(item.id,{importPurpose:'changed after submit'});assert.equal(item.state,'success');assert.equal(item.record.provenance.importPurpose,'validation');assert.equal(requests[0].input,requests[1].input);assert.equal(requests[0].key,requests[1].key);
});
test('extraction warning does not claim a saved original until the record is confirmed',async()=>{
 let uploads=0;const queue=new ImportQueue({hash:digest,lookup:async()=>null,upload:async(file,hash)=>{if(++uploads===1)throw Error('upload unavailable');return {hash};},parse:async()=>{throw Error('safe parser failure');},save:async input=>({record:{...input,id:'confirmed'}})});
 queue.add([new File(['original'],'warning.md')]);await queue.start();const item=queue.items[0];assert.equal(item.state,'failed');assert.equal(item.record,undefined);assert.match(importWarningText(item),/尚未确认入库/);assert(!importWarningText(item).includes('原件已保存'));
 await queue.start(item.id);assert.equal(item.state,'success');assert.match(importWarningText(item),/原件已保存/);assert.equal(item.record.provenance.parseStatus,'not_extracted');
});
test('actual Office worker separates audited extraction limits from unsafe content',()=>{
 const ctx=vm.createContext({TextDecoder,Uint8Array,ArrayBuffer,DataView,console,setTimeout,clearTimeout});ctx.self=ctx;ctx.importScripts=(...names)=>{for(const name of names)vm.runInContext(fs.readFileSync(join(project,'client/importer',name),'utf8'),ctx);};ctx.postMessage=value=>ctx.result=value;
 vm.runInContext(fs.readFileSync(join(project,'client/importer/office-worker.js'),'utf8'),ctx);
 ctx.importScripts('vendor/fflate-0.8.3.min.js');
 const send=bytes=>{ctx.onmessage({data:{id:1,buffer:bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),ext:'xlsx'}});return ctx.result;};
 const base=makeSyntheticSheet(),parts=ctx.fflate.unzipSync(base);
 const worksheet='xl/worksheets/sheet1.xml';parts[worksheet]=Buffer.from(Buffer.from(parts[worksheet]).toString().replace(/<dimension ref="[^"]*"/, '<dimension ref="A1:C10001"'));
 const limited=send(Buffer.from(ctx.fflate.zipSync(parts)));assert.equal(limited.code,'EXTRACTION_FAILED',limited.error);
 parts['xl/vbaProject.bin']=Buffer.from('macro marker');const unsafe=send(Buffer.from(ctx.fflate.zipSync(parts)));assert.equal(unsafe.code,'IMPORT_SAFETY_REJECTED');
 const invalid=send(Buffer.from('MZ disguised executable'));assert.equal(invalid.code,'IMPORT_SAFETY_REJECTED');
});
test('managed Office UI process preserves a preflight-safe original when its extraction worker cannot run',async()=>{
 const dir=fs.mkdtempSync(join(testRoot,'ui-pipe-')),profile=join(dir,'profile'),source=join(dir,'safe.xlsx');fs.writeFileSync(source,makeSyntheticSheet());
 const child=spawn(process.execPath,['--disable-warning=ExperimentalWarning','nas/windows-runtime.mjs',profile],{stdio:['pipe','pipe','pipe']}),pending=[];let stderr='';child.stderr.on('data',b=>stderr+=b);
 const lines=createInterface({input:child.stdout});lines.on('line',line=>{const value=JSON.parse(line),next=pending.shift();value.ok?next.resolve(value.result):next.reject(Error(value.error));});
 const call=(op,args={})=>new Promise((resolve,reject)=>{pending.push({resolve,reject});child.stdin.write(JSON.stringify({op,args})+'\n');});
 const oldDocument=globalThis.document,buttons=[],recycling=[];
 globalThis.document={querySelector:()=>({value:''})};
 const h=(tag,attrs,...children)=>({tag,attrs,children,replaceChildren(...next){this.children=next;}});
 try{
  const [ticket]=await call('start').then(()=>call('import.prepare',{paths:[source]}));assert(ticket.ticket);
  const ui=installWorkspace({h,field:(label,value)=>({el:h('label',{},label),input:{value}}),
   selectField:()=>({el:h('label',{},'storage mode'),input:{value:'move'}}),
   button:(label,click)=>{const b={label,click};buttons.push(b);return b;},dialog:()=>{},notice:()=>{},invoke:async(operation,args={})=>operation==='start_local_library'?call('connection'):operation==='local_workspace'?call(args.operation,args.args):recycling.push(operation),activate:()=>{},flushEditor:()=>{},loadList:()=>{},isLocal:()=>true,parse:async()=>{throw Object.assign(Error('synthetic worker unavailable after native safety preflight'),{code:'IMPORT_SAFETY_UNVERIFIED'});}});
  await ui.managedImport([ticket]);await buttons.find(b=>b.label==='开始导入').click();
  const original=await call('import.original',{ticket:ticket.ticket});
  assert.equal(original.record.provenance.parseStatus,'not_extracted');assert.equal(original.record.provenance.extractionState,'pending');assert.match(original.record.provenance.parseFailure,/worker unavailable/);
  assert.equal(sha(Buffer.from(original.bytes,'base64')),sha(fs.readFileSync(source)));assert(fs.existsSync(source));assert.deepEqual(recycling,['recycle_import_source']);
 }finally{globalThis.document=oldDocument;child.stdin.end();await once(child,'exit');assert.equal(stderr,'');assert(dir.startsWith(testRoot));fs.rmSync(dir,{recursive:true,force:true});}
});
test('native extraction retry preserves pending warning on CAS conflict and clears it only after confirmed save',async()=>{
 const oldDocument=globalThis.document,buttons=[];let parseCount=0,bodyCalls=0;const item={ticket:'synthetic-ticket',name:'safe.xlsx',bytes:Buffer.from('safe original').toString('base64'),hash:sha('safe original')};
 globalThis.document={querySelector:()=>({value:''})};const h=(tag,attrs,...children)=>({tag,attrs,children,replaceChildren(...next){this.children=next;}});
 try{
  const ui=installWorkspace({h,field:(label,value)=>({el:h('label',{},label),input:{value}}),
   selectField:()=>({el:h('label',{},'storage mode'),input:{value:'copy'}}),
   button:(label,click)=>{const value={label,click};buttons.push(value);return value;},dialog:()=>{},notice:()=>{},invoke:async(operation,args={})=>{
   if(operation==='start_local_library')return {};
   if(operation!=='local_workspace')throw Error('unexpected native command');
   if(args.operation==='import.commit')return {record:{id:'record'},duplicate:false,sourceRetained:true};
   if(args.operation==='import.original')return {bytes:Buffer.from('safe original').toString('base64'),name:item.name,record:{revision:2}};
   if(args.operation==='import.body'){bodyCalls++;return bodyCalls===1?{status:409,error:{message:'concurrent revision changed'}}:{status:200,record:{revision:3}};}
   throw Error('unexpected pipe operation');
  },activate:()=>{},flushEditor:()=>{},loadList:()=>{},isLocal:()=>true,parse:async()=>{if(++parseCount===1)throw Error('safe extraction failed');return {chapters:[{text:'recovered body'}]};}});
  await ui.managedImport([item]);await buttons.find(b=>b.label==='开始导入').click();assert(item.warning);
  await buttons.findLast(b=>b.label==='重试提取正文').click();assert.match(item.parseError,/concurrent revision changed/);assert(item.warning);assert(!item.status.includes('重新提取完成'));
  await buttons.findLast(b=>b.label==='重试提取正文').click();assert.equal(item.warning,'');assert.equal(item.parseError,'');assert.equal(item.status,'已入库，正文重新提取完成');assert.equal(bodyCalls,2);
 }finally{globalThis.document=oldDocument;}
});
