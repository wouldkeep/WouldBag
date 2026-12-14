import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('demo MCP advertises one read-only tool and returns a fixed synthetic protocol receipt',()=>{
  const messages=[
    {id:1,method:'initialize',params:{protocolVersion:'2025-06-18'}},
    {method:'notifications/initialized'},
    {id:2,method:'tools/list'},
    {id:3,method:'tools/call',params:{name:'wouldbag_demo_read',arguments:{}}},
    {id:4,method:'tools/call',params:{name:'wouldbag_demo_read',arguments:{path:'not-a-test-input'}}},
  ];
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../../tools/demo-mcp.mjs',import.meta.url))],
    {encoding:'utf8',input:messages.map(m=>JSON.stringify({jsonrpc:'2.0',...m})).join('\n')+'\n',timeout:10000});
  assert.equal(result.status,0,result.stderr);
  const rows=result.stdout.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(rows.map(r=>r.id),[1,2,3,4]);
  assert.equal(rows[0].result.protocolVersion,'2025-06-18');
  assert.equal(rows[1].result.tools.length,1);
  assert.equal(rows[1].result.tools[0].annotations.readOnlyHint,true);
  assert.match(rows[2].result.content[0].text,/^WOULDBAG_DEMO_OK/);
  assert.equal(rows[3].error.code,-32602);
});
