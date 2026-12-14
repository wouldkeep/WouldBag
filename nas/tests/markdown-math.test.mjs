import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeMarkdown, isMarkdownRecord, protectMath, readMarkdownSource} from '../web/markdown-preview.mjs';
test('user standalone brackets and standard inline/display delimiters protect formulas only for preview',()=>{
 const source=String.raw`[
\beta_c=\max_i \frac{|b-Ax|_i}{(|A||x|+|b|)_i}, \qquad \mathrm{RCOND},\ \mathrm{FERR},\ \mathrm{BERR}.
]

Inline $a+b$ and \(x^2\).
$$\sum_i x_i$$
\[
\frac{1}{2}
\]`;
 const before=source,result=protectMath(source,'TEST');assert.equal(result.math.length,5);assert(result.math[0].tex.includes(String.raw`\beta_c`));assert(result.math[0].display);assert(!result.math[1].display);assert(result.math[4].display);assert.equal(source,before);
});
test('fenced/inline/indented code, escaped dollars, links and ordinary bracket blocks remain literal',()=>{
 const source='```js\nconst x="$a$";\n```\n`$b$`\n    $c$\n\\$5\n[normal link](https://example.org)\n[\nordinary text\n]\n';const result=protectMath(source,'TEST');assert.equal(result.math.length,0);assert.equal(result.source,source);
});
test('very large formulas remain readable literal text rather than expanding without bound',()=>{const source='$$'+'x'.repeat(9000)+'$$';const result=protectMath(source,'TEST');assert.equal(result.math.length,0);assert.equal(result.source,source);});

test('a Markdown file is recognized in legacy rows and when linked as a secondary original',async()=>{
 const old={title:'旧资料.md',kind:'resource',body:'索引摘要',assets:['old']};
 const multi={title:'证据',kind:'resource',body:'其他正文',assets:['pdf','md']};
 const linked={name:'条件.MARKDOWN',hash:'md'};
 const source='# 样例\n\n**原始语法**\r\n';
 let loaded=[];
 const read=async hash=>{loaded.push(hash);return {blob:new Blob([source])};};
 assert.equal(isMarkdownRecord(old),true);
 assert.equal(isMarkdownRecord(multi,linked),true);
 assert.equal(isMarkdownRecord(multi,{...linked,hash:'unrelated'}),false);
 assert.equal(await readMarkdownSource(old,read),source);
 assert.equal(await readMarkdownSource(multi,read,linked),source);
 assert.deepEqual(loaded,['old','md']);
});

test('editing a Markdown entry prioritizes its saved body while the original is still readable',async()=>{
 const record={title:'条件.md',kind:'resource',body:'# 修改版\n\n**仍是 Markdown**',
  assets:['original'],provenance:{originalName:'条件.md',markdownBodyEdited:true}};
 const read=async()=>({blob:new Blob(['# 原始版\n'])});
 assert.equal(await readMarkdownSource(record,read),record.body);
 assert.equal(await readMarkdownSource(record,read,{name:'条件.md',hash:'original'}),'# 原始版\n');
 const reference={...record,assets:[],provenance:{originalName:'条件.md'}};
 assert.equal(await readMarkdownSource(reference,read,undefined,async()=> '# 原处原件'), '# 原处原件');
});

test('Windows Markdown text with a UTF-16 BOM is read as source',()=>{
 const source='# 条件\r\n\r\n**公式**';
 const bytes=Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(source,'utf16le')]);
 assert.equal(decodeMarkdown(bytes),source);
});
