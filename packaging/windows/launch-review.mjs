import { createInterface } from 'node:readline';
import { resolve, join, isAbsolute } from 'node:path';
import { existsSync, lstatSync, realpathSync, mkdirSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { createApp } from './nas/server.mjs';

const lines=createInterface({input:process.stdin,terminal:false,crlfDelay:Infinity});
let app, once=false, closed=false;
function stop(){
  closed=true;
  if(app)app.stop().then(()=>process.exit(0),()=>process.exit(1));
}
lines.once('close',stop);
lines.once('line', async row=>{
  if(once)return;once=true;
  try {
    const {data,capability}=JSON.parse(row);
    if(typeof data!=='string'||!isAbsolute(data)||!(/^[a-f0-9]{64}$/).test(capability))throw Error();
    const base=resolve(data);
    mkdirSync(base,{recursive:true});
    if(realpathSync(base).toLowerCase()!==base.toLowerCase())throw Error();
    const straight=path=>{
      if (existsSync(path) && (!lstatSync(path).isDirectory()||lstatSync(path).isSymbolicLink()))throw Error();
      return path;
    };
    const secret=Buffer.from(capability,'ascii');
    const verify=raw=>{
      if(typeof raw!=='string'||raw.length!==64 || !(/^[a-f0-9]{64}$/).test(raw))return false;
      return timingSafeEqual(secret,Buffer.from(raw,'ascii'));
    };
    app=createApp({
      host:'127.0.0.1',port:0,allowedHosts:['127.0.0.1'],allowedOrigins:[],localPreview:true,secureCookies:false,
      stateDir:straight(join(base,'state')),objectsDir:straight(join(base,'objects')),backupRoot:straight(join(base,'backups')),
      nasProjects:false, installerCapability:verify,
    });
    const addr=await app.start();
    if(closed)return stop();
    process.stdout.write(String(addr.port)+'\n');
  } catch { process.stdout.write('START_FAILED\n');process.exit(1); }
});
