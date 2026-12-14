import test from 'node:test';
import assert from 'node:assert/strict';
import { isPracticeDownloadName } from '../web/practice-model.mjs';

test('practice accepts only the suggested text filename or an ordinary positive collision number',()=>{
 for(const good of ['wouldbag-practice.txt','wouldbag-practice (1).txt','wouldbag-practice (2).txt',
    'wouldbag-practice (12).txt','wouldbag-practice (123).txt'])
  assert.equal(isPracticeDownloadName(good),true,good);
 for(const bad of [null,undefined,{},'notes.txt','wouldbag-practice.txt.exe','wouldbag-practice (0).txt',
   'wouldbag-practice (01).txt','wouldbag-practice (２).txt','wouldbag-practice (12a).txt',
   'wouldbag-practice(1).txt','wouldbag-practice  (1).txt','wouldbag-practice (1).TXT',
   'wouldbag-practice (1) (2).txt','wouldbag-practice.txt\n','wouldbag-practice.txt.crdownload',
   'wouldbag-practice (-1).txt','../wouldbag-practice.txt','C:\\fakepath\\wouldbag-practice.txt'])
  assert.equal(isPracticeDownloadName(bad),false,bad);
});
