import test from 'node:test';
import assert from 'node:assert/strict';
import {plainExcerpt} from '../web/studio-ui.mjs';
test('register excerpts remove Markdown structure without changing source strings',()=>{
 const source='# 检查说明\n\n| 项目 | 状态 |\n| --- | --- |\n| 网格 | 未核对 |';
 const result=plainExcerpt(source);assert(!result.includes('|'));assert(!result.includes('---'));assert(!result.includes('#'));assert(result.includes('网格'));assert(result.includes('未核对'));assert(source.includes('| --- |'));
});
test('excerpts preserve ordinary text and isolated mathematical pipe symbols',()=>{assert.equal(plainExcerpt('普通文字\n下一行'),'普通文字 下一行');assert.equal(plainExcerpt('A | B'),'A | B');});
