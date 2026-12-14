import {createHash} from 'node:crypto';
import {gzipSync} from 'node:zlib';

// The caller has already authenticated the paired agent and checked its current scope.
export function sendPairedCatalog(req,res,data) {
  const bytes=Buffer.from(JSON.stringify(data));
  const tag='W/"'+createHash('sha256').update(bytes).digest('hex')+'"';
  const headers={
    ETag:tag,
    'Cache-Control':'private, no-cache',
    Vary:'Origin, Authorization, X-Agent-Credential, Accept-Encoding',
    'X-Content-Type-Options':'nosniff',
  };
  const validators=String(req.headers['if-none-match'] || '').split(',').map(item=>item.trim());
  if(validators.some(item=>item==='*'||item.replace(/^W\//,'')===tag.slice(2))){
    res.writeHead(304,headers);
    return res.end();
  }
  const gzip=String(req.headers['accept-encoding'] || '').split(',').some(item=>{
    const match=/^\s*gzip\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(item);
    return match && (match[1]===undefined || Number(match[1])>0);
  });
  const transmitted=gzip?gzipSync(bytes):bytes;
  if(gzip)headers['Content-Encoding']='gzip';
  res.writeHead(200,{...headers,'Content-Type':'application/json; charset=utf-8','Content-Length':transmitted.length});
  res.end(transmitted);
}
