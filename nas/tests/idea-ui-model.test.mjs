import test from 'node:test';
import assert from 'node:assert/strict';
import {createIdeaOperations,ideaTitle,safeIdeaURL,splitLabels} from '../web/idea-model.mjs';
const memory=()=>{const map=new Map();return {getItem:k=>map.get(k)||null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};};

test('Chinese title, Unicode and label deduplication',()=>{assert.equal(ideaTitle('\n  灵感第一句。第二句\n第三行'),'灵感第一句');assert.deepEqual(splitLabels('算法，原型,算法\n测试'),['算法','原型','测试']);});
test('Only HTTP(S) non-credential links can be rendered',()=>{for(const value of ['javascript:alert(1)','data:text/html,test','file:///x','https://fixture:fixture@example.invalid','not a url'])assert.equal(safeIdeaURL(value),'');assert.equal(safeIdeaURL('https://example.com/x?q=中文'),'https://example.com/x?q=%E4%B8%AD%E6%96%87');});
test('Unknown result survives restart and retries frozen payload and key',async()=>{
 const storage=memory(),calls=[];let fails=true;const request=async(path,options)=>{calls.push({path,...options});if(fails)throw Error('timeout');return {record:{id:'idea-1'}};};
 const first=createIdeaOperations({storage,scope:'workspace:owner',request,newKey:()=> 'key-1'}),payload={body:'原始中文'};
 await assert.rejects(first.send('/ideas','POST',payload));payload.body='改过的草稿';assert.equal(first.pending().data.body,'原始中文');
 const restarted=createIdeaOperations({storage,scope:'workspace:owner',request,newKey:()=> 'must-not-use'});
 await assert.rejects(restarted.send('/ideas','POST',payload),/核对/);fails=false;assert.equal((await restarted.retry()).record.id,'idea-1');
 assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);assert.equal(restarted.pending(),null);
});
test('Conflict clears the request but does not modify independently saved draft',async()=>{
 const storage=memory();storage.setItem('draft','my unsaved words');const ops=createIdeaOperations({storage,scope:'one',request:async()=>{throw Object.assign(Error('conflict'),{status:409});},newKey:()=> 'key'});
 await assert.rejects(ops.send('/ideas/a','PATCH',{baseRevision:1,patch:{body:'new'}}));assert.equal(ops.pending(),null);assert.equal(storage.getItem('draft'),'my unsaved words');
});
test('Different concurrent actions cannot borrow another success',async()=>{
 const storage=memory();let resolve,count=0;const ops=createIdeaOperations({storage,scope:'one',newKey:()=> 'key',request:()=>{count++;return new Promise(r=>resolve=r);}});
 const first=ops.send('/ideas/a/projects','POST',{title:'A'});const repeated=ops.send('/ideas/a/projects','POST',{title:'A'});assert.equal(first,repeated);
 await assert.rejects(ops.send('/ideas/b/trash','POST',{}),/正在进行/);resolve({project:{id:'p'}});await first;assert.equal(count,1);
});
test('Workspace, recovery generation and account scopes isolate pending requests',async()=>{
 const storage=memory();const a=createIdeaOperations({storage,scope:'workspace:recovery1:ownerA',newKey:()=> 'a',request:async()=>{throw Error('offline');}});
 await assert.rejects(a.send('/ideas','POST',{body:'private'}));const b=createIdeaOperations({storage,scope:'workspace:recovery1:ownerB',request:async()=>{}});assert.equal(b.pending(),null);
});
test('Cannot write network before durable operation journal exists',async()=>{
 let called=false;const storage={getItem:()=>null,setItem:()=>{throw Error('quota');}};const ops=createIdeaOperations({storage,scope:'a',request:async()=>{called=true;},newKey:()=> 'key'});
 assert.throws(()=>ops.send('/ideas','POST',{body:'abc'}),/quota/);assert.equal(called,false);
});
test('HTTP 500 keeps the same request for reconciliation',async()=>{
 const storage=memory(),ops=createIdeaOperations({storage,scope:'a',newKey:()=> 'key',request:async()=>{throw Object.assign(Error('server'),{status:500});}});
 await assert.rejects(ops.send('/ideas/a/projects','POST',{baseRevision:3,title:'Project'}));assert.equal(ops.pending().key,'key');
});
