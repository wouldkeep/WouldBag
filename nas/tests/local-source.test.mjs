import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanRange, hexToRgba, isHexColor, themeValues } from '../web/color-input.mjs';
import { APPEARANCE_DEFAULTS as base } from '../web/appearance-model.mjs';
import { sanitizeSettings, dailyReportVisible, runDaily } from '../workspace-settings.mjs';

test('CSS fields reject markup, limit numeric input and preserve valid colors', () => {
  for (const input of [null, {}, 1, 'FFF', '#eee', '#fffFFF\n', '#12345678', 'url(x)']) {
    assert.equal(isHexColor(input), false);
    assert.equal(themeValues({ textColor: input }, base).textColor, base.textColor);
  }
  assert.equal(hexToRgba('#A11b08', 0.25), 'rgba(161, 27, 8, 0.25)');
  assert.equal(themeValues({ shade: 99 }, base).shade, 72);
  for (const value of [null, ' ', NaN, [], Infinity]) assert.equal(cleanRange(value, 0, 100, 65), 65);
  assert.equal(cleanRange('13.6', 12, 24, 16), 14);
  assert.equal(cleanRange(-1, 12, 24, 16), 12);
});

test('daily summaries require an explicit feed and reject older preset data', async () => {
  const config = sanitizeSettings({daily:{enabled:true, sources:['legacy:fixture']}}).daily;
  assert.deepEqual(config.sources, []);
  assert.equal(config.enabled, false);
  const blank = await runDaily(config, {}, '', {request:async()=>assert.fail('unexpected request')});
  const fixture = {source:'https://example.org/feed'};
  assert(dailyReportVisible({...blank, items:[fixture], failures:[{source:'AI'}]}));
  assert(!dailyReportVisible({...blank, state:{legacy:{unknown:true}}}));
  for (const source of ['legacy:example', 'unknown', null, 'http://example.org', 'https://localhost']) {
    assert(!dailyReportVisible({...blank, items:[{source}]}));
    assert(!dailyReportVisible({...blank, failures:[{source}]}));
  }
});
