import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {readLocalFile} from '../../client/importer/local-reader.mjs';
import {officePackage} from '../office-safety.mjs';
import {copyImportExtensions} from '../web/import-data-formats.mjs';

test('offline reading keeps UTF-8 Markdown as source and rejects unsupported input', async()=>{
  const input='## Notebook\n\nExample 42';
  const result=await readLocalFile(new File([input],'fixture.md'));
  assert.equal(result.text,input);
  assert.equal(result.chapters[0].source,input);
  assert.equal(result.title,'fixture');
  assert(!copyImportExtensions.includes('.epub'));
  await assert.rejects(()=>readLocalFile(new File([input],'book.epub')));
  await assert.rejects(()=>readLocalFile(new File([Uint8Array.of(255)],'bad.txt')));
});

test('local worker and service agree on a synthetic static document',()=>{
  const here=new URL('../../client/importer/',import.meta.url);
  const env=vm.createContext({TextDecoder,Uint8Array,ArrayBuffer,DataView,console,setTimeout,clearTimeout});
  env.self=env;
  env.importScripts=(...names)=>{
    for(const n of names)vm.runInContext(fs.readFileSync(new URL(n,here),'utf8'),env);
  };
  env.postMessage=result=>env.answer=result;
  env.importScripts('office-worker.js');
  const encode=s=>new TextEncoder().encode(s);
  const parts={'[Content_Types].xml':encode('<Types/>'),'word/document.xml':encode('<w:document xmlns:w="urn:example"><w:p><w:r><w:t>One &amp; two</w:t></w:r></w:p></w:document>')};
  for(const level of [0,6]){
    const doc=env.fflate.zipSync(parts,{level});
    assert(officePackage(Buffer.from(doc),'.docx').bytes.length);
    env.onmessage({data:{id:1,ext:'docx',buffer:doc.buffer.slice(doc.byteOffset,doc.byteOffset+doc.byteLength)}});
    assert.equal(env.answer.result?.text,'One & two',env.answer.error);
  }
});

