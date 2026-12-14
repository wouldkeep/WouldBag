import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Library } from '../core.mjs';
import { ManagedStorage, rootLayout } from '../local-storage.mjs';
import { extractionProvenance } from '../web/import-policy.mjs';
import { dataReadLimit, parseDataImport } from '../web/import-data-formats.mjs';
import { ImportQueue } from '../web/management.mjs';

test('JSONL and NDJSON validate per line without rewriting identifiers or payloads', async () => {
  const content = '\uFEFF{"id":9007199254740993,"value":"示例助手 <script>"}\r\n\r\nnull';
  const parsed = await parseDataImport(new File([content], 'sample.NDJSON'));
  assert.deepEqual(parsed.dataPreview, { format: 'ndjson', records: 2, truncated: false });
  assert.match(parsed.chapters[0].source, /    \{"id":9007199254740993,"value":"示例助手 <script>"\}/);
  assert.match(parsed.chapters[0].source, /    null/);
  await assert.rejects(parseDataImport(new File(['{}\n\n{"broken":\n'], 'broken.jsonl')), /第 3 行/);
  await assert.rejects(parseDataImport(new File([new Uint8Array([0xff])], 'binary.log')), { code: 'DATA_IMPORT_ENCODING' });
  const long = '{"payload":"' + 'x'.repeat(125000) + '"}';
  const preview = await parseDataImport(new File(['{"first":1}\n' + long + '\n'], 'long.jsonl'));
  assert.equal(preview.dataPreview.records, 2);
  assert.equal(preview.dataPreview.truncated, true);
  assert.doesNotMatch(preview.chapters[0].source, /payload/);
  assert.equal(extractionProvenance(null, preview.dataPreview).extractionState, 'partial');
});

test('the browser import queue accepts structured data and rejects malformed JSONL before uploading', async () => {
  const uploads = [], records = [];
  const queue = new ImportQueue({
    hash: value => createHash('sha256').update(Buffer.from(value)).digest('hex'),
    lookup: async () => null,
    upload: async file => { uploads.push(file.name); return {}; },
    parse: parseDataImport,
    save: async data => { records.push(data); return { record: data }; },
  });
  const examples = [
    ['dataset.jsonl', '{"text":"original"}\n'], ['args.json', '{"temperature":0.2}'],
    ['sample.tsv', 'id\tvalue\n1\t中文'], ['config.yaml', 'name: test'],
    ['config.toml', 'name = "test"'], ['run.log', '2026 test OK'],
    ['broken.jsonl', '{}\n{bad}'],
  ];
  queue.add(examples.map(([name, value]) => new File([value], name)), ['project'], 'test');
  await queue.start();
  assert.deepEqual(uploads, examples.slice(0, -1).map(([name]) => name));
  assert.deepEqual(records[0].provenance.dataPreview, { format: 'jsonl', records: 1, truncated: false });
  assert.match(records[2].body, /    id\tvalue/);
  assert.equal(queue.items.at(-1).state, 'failed');
  assert.match(queue.items.at(-1).error, /第 2 行/);
});

test('native import stores exact bytes and limits WebView transfer for large structured originals', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wouldbag-structured-fixture-'));
  const inputs = join(root, 'input');
  mkdirSync(inputs);
  const libraryRoot = join(root, 'library');
  const library = new Library(rootLayout(libraryRoot));
  t.after(() => library.db.close());
  library.initialize('Fixture', 'structured-import-test');
  const actor = library.authenticate(library.login('Fixture', 'structured-import-test').token);
  const managed = new ManagedStorage(library, libraryRoot);
  const contents = Buffer.from('\ufeff{"name":"示例助手"}\r\n{"text":"查找标记"}\r\n');
  const path = join(inputs, 'data.jsonl');
  writeFileSync(path, contents);
  const [selected] = managed.prepare([path]);
  assert.ok(selected.ticket);
  const parsed = await parseDataImport(new File([Buffer.from(selected.bytes, 'base64')], selected.name));
  const result = managed.commit(actor, selected.ticket, {
    title: selected.name, body: parsed.chapters[0].source, privacy: 'private',
    provenance: { originalName: selected.name, sourceSha256: selected.hash, ...extractionProvenance(null, parsed.dataPreview) },
  }, 'copy');
  assert.match(result.record.body, /查找标记/);
  const original = library.asset(actor, result.record.assets[0]);
  assert.equal(original.mime, 'application/x-ndjson');
  assert.deepEqual(original.bytes, contents);
  assert.deepEqual(readFileSync(path), original.bytes);
  const big = join(inputs, 'large.ndjson');
  writeFileSync(big, '{}\n'.repeat(Math.ceil((dataReadLimit + 1) / 3)));
  const [large] = managed.prepare([big]);
  assert.ok(large.ticket);
  assert.equal(large.bytes, undefined);
  assert.deepEqual(large.dataPreview, { format: 'ndjson', originalOnly: true });
});
