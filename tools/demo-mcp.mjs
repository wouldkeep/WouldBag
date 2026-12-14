// Deliberately isolated smoke test. No workspace path, database, network,
// filesystem reads or credentials. This is NOT the WouldBag production MCP.
import { createInterface } from 'node:readline';
const protocols=new Set(['2024-11-05','2025-03-26','2025-06-18','2025-11-25']);
const tool='wouldbag_demo_read';
const reply = row=>process.stdout.write(JSON.stringify(row)+'\n');
const lines=createInterface({input:process.stdin,crlfDelay:Infinity,terminal:false});
lines.on('line',line=>{
  let m; try{if(line.length>32768)return; m=JSON.parse(line);}catch{return;}
  if(!m||m.jsonrpc!=='2.0'||!Object.hasOwn(m,'id'))return;
  const base={jsonrpc:'2.0',id:m.id};
  const okay=result=>reply({...base,result});
  const error=(code,message)=>reply({...base,error:{code,message}});
  switch(m.method){
    case 'initialize':
      return okay({protocolVersion:protocols.has(m.params?.protocolVersion)?m.params.protocolVersion:'2025-06-18',
        serverInfo:{name:'WouldBag Synthetic MCP',version:'1.0.0'},capabilities:{tools:{}}});
    case 'ping':return okay({});
    case 'tools/list':return okay({tools:[{name:tool,description:'Returns a fixed synthetic receipt. No real workspace access.',
      inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}}]});
    case 'tools/call':
      if(m.params?.name!==tool||Object.keys(m.params?.arguments??{}).length)return error(-32602,'Expected only an empty demo read.');
      return okay({content:[{type:'text',text:'WOULDBAG_DEMO_OK · 合成项目 · 只读'}]});
    default:return error(-32601,'Method not supported');
  }
});
