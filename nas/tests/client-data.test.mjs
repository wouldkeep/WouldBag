import test from 'node:test';
import assert from 'node:assert/strict';
import { readRecord, matchesCachedRecord, mergeCachedRecords, paragraphsForRecord, referenceForParagraph } from '../web/client-data.mjs';

const record={id:'note-1',revision:2,kind:'note',title:'样例 Test',body:'完整正文',tags:['归档'],projectIds:['project-1']};
function fixture(rows=[]){const data=new Map(rows.map(([key,value])=>['record:'+key,value]));return{get:async(t,id)=>data.get(t+':'+id),put:async(t,id,v)=>data.set(t+':'+id,v)};}

test('explicit cached reading works after sign-out without making an unauthorized request',async()=>{
  let calls=0;
  const result=await readRecord({id:record.id,store:fixture(),records:[record],cacheOnly:true,fetchRecord:async()=>{calls++;throw Object.assign(Error('login'),{status:401});}});
  assert.equal(result.record.body,record.body);assert.equal(result.fromCache,true);assert.equal(calls,0);
});
test('cache fallback tolerates an outage but preserves online authorization failures',async()=>{
  const store=fixture([[record.id,record]]);
  for(const status of [undefined,502,503])assert.equal((await readRecord({id:record.id,store,fetchRecord:async()=>{throw Object.assign(Error('unavailable'),{status});}})).record.body,record.body);
  for(const status of [401,403,404])await assert.rejects(readRecord({id:record.id,store,fetchRecord:async()=>{throw Object.assign(Error('denied'),{status});}}),e=>e.status===status);
});
test('a version-bound citation never silently substitutes a newer downloaded revision',async()=>{
  const store=fixture([[record.id,record]]);
  await assert.rejects(readRecord({id:record.id,revision:1,store,records:[record],cacheOnly:true}),/此版本尚未下载/);
  const old={...record,revision:1,body:'第一版'};await store.put('record',record.id+'@1',old);
  assert.equal((await readRecord({id:record.id,revision:1,store,cacheOnly:true})).record.body,'第一版');
});
test('successful online reads refresh exactly the requested cache entry',async()=>{
  const store=fixture();const result=await readRecord({id:record.id,revision:2,store,fetchRecord:async()=>record});
  assert.equal(result.fromCache,false);assert.deepEqual(await store.get('record',record.id+'@2'),record);
});
test('a cached directory summary is never presented as an empty editable document',async()=>{
  const {body,...summary}=record;
  await assert.rejects(readRecord({id:record.id,store:fixture(),records:[summary],cacheOnly:true}),/此版本尚未下载/);
});
test('offline filters retain project, trash, type and case-insensitive query boundaries',()=>{
  assert(matchesCachedRecord(record,{q:'TEST 归档',kind:'note',projectId:'project-1'}));
  assert(!matchesCachedRecord(record,{projectId:'project-2'}));
  assert(!matchesCachedRecord(record,{kind:'resource'}));
  assert(!matchesCachedRecord(record,{kind:'trash'}));
  assert(!matchesCachedRecord({...record,deletedAt:'2001-10-18'},{}));
  assert(matchesCachedRecord({...record,deletedAt:'2001-10-18'},{kind:'trash'}));
  assert(matchesCachedRecord({ ...record, id:'project-1', kind:'project', projectIds:[] }, { projectId:'project-1' }));
});
test('offline search reconciles saved results with the latest current records and ignores pinned history',()=>{
  const query = { q:'归档', kind:'note', projectId:'project-1' };
  const exact = [
    { ...record, id:'same', tags:[] },
    { ...record, id:'trashed' },
    { ...record, id:'edited' },
    { ...record, id:'moved' },
  ];
  const downloaded = [
    { id:'trashed', value:{ ...record, id:'trashed', revision:3, deletedAt:'2001-11-20' } },
    { id:'edited', value:{ ...record, id:'edited', revision:3, tags:[] } },
    { id:'moved', value:{ ...record, id:'moved', revision:3, projectIds:[] } },
    { id:'new', value:{ ...record, id:'new' } },
    { id:'only-history@1', value:{ ...record, id:'only-history', revision:1 } },
  ];
  assert.deepEqual(mergeCachedRecords({ exact, downloaded }, query).map(row => row.id), ['same','new']);
  assert.deepEqual(mergeCachedRecords({ exact, downloaded }, { ...query, kind:'trash' }).map(row => row.id), ['trashed']);
});
test('current offline reading uses a newer downloaded record instead of an older keyed copy',async()=>{
  const current = { ...record, revision:3, body:'新版本' };
  const store = fixture([[record.id,record]]);
  assert.deepEqual((await readRecord({ id:record.id, store, records:[current], cacheOnly:true })).record, current);
  assert.deepEqual((await readRecord({ id:record.id, revision:2, store, records:[current], cacheOnly:true })).record, record);
});
test('paragraph references pin the observed version and reject nonexistent locations',()=>{
  const paragraphs=[{index:1,text:'第一段'},{index:2,text:'第二段'}];
  assert.deepEqual(referenceForParagraph(record,'2',paragraphs),{id:'note-1',revision:2,paragraph:2});
  assert.deepEqual(referenceForParagraph(record,' ',paragraphs),{id:'note-1',revision:2});
  for(const value of ['0','3','-1','1.5','Infinity','1e0'])assert.throws(()=>referenceForParagraph(record,value,paragraphs),/段落编号/);
});
test('CRLF and whitespace-separated paragraphs use the same indexes as server validation',()=>{
  const body='第一段\r\n\r\n第二段\r\n \t\r\n第三段';
  assert.deepEqual(paragraphsForRecord(body),[{index:1,text:'第一段'},{index:2,text:'第二段'},{index:3,text:'第三段'}]);
  assert.equal(paragraphsForRecord(body).length,body.split(/\n\s*\n/).filter(Boolean).length);
});
