/* Copyright (c) 2026 WouldBag contributors. MIT. Linux user-mode trial desktop launcher. */
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {mkdirSync,lstatSync,realpathSync,readFileSync,writeFileSync,unlinkSync,rmSync,mkdtempSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {createApp} from './nas/server.mjs';

const [, , state, chromium]=process.argv;
process.umask(0o077);
const fail=what=>{throw Error(what);};
const dir=p=>{mkdirSync(p,{mode:0o700,recursive:true});const l=lstatSync(p);
 if(!l.isDirectory()||l.uid!==process.getuid()||(l.mode&0o077)!==0||realpathSync(p)!==p)fail('试用数据目录必须由你独占且不能是链接。');
 return p;
};
const stored=(file,size)=>{
 try {
  const a=lstatSync(file);
  if(!a.isFile()||a.uid!==process.getuid()||(a.mode&0o077)!==0||a.size>size)fail('试用本机配置不可用。');
  return readFileSync(file,'utf8');
 } catch(e) {if(e.code==='ENOENT')return null;throw e;}
};
const bootScript="(async()=>{const k=location.hash.slice(1);history.replaceState(null,'',location.pathname);try{if(!/^[a-f0-9]{64}$/.test(k))throw Error();const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'text/plain'},body:k,credentials:'same-origin',redirect:'error'});if(!r.ok)throw Error();location.replace('/');}catch{document.querySelector('p').textContent='试用窗口已过期。关闭它，再从应用菜单打开 WouldBag。';}})();";
const scriptHash=createHash('sha256').update(bootScript).digest('base64');
const bootPath='/__wouldbag/boot';
const quitPath='/__wouldbag/quit';
let app=null, child=null, startup=null, session=null, stopping=false, browserExit=false;
const noCache={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'};
const result=(res,status,value)=>{
 res.writeHead(status,{...noCache,'Content-Type':'application/json; charset=utf-8'});
 res.end(JSON.stringify(value));
};
const reject=(res,code,text='只能从 WouldBag 的独立本机窗口访问。')=>result(res,403,{error:{code,message:text}});
const same=(a,b)=>typeof a==='string'&&/^[a-f0-9]{64}$/.test(a)&&timingSafeEqual(Buffer.from(a,'ascii'),Buffer.from(b,'ascii'));
const remoteClosed=/^\/api\/v1\/(?:hub|mcp-import|worker|nas-projects|nas|agents?|tokens?|handoffs|ask|jobs)(?:\/|$)/;
const offlineConnect=['/connections.html','/connections.mjs'];
async function stop(code=0) {
 if(stopping)return;
 stopping=true;
 let timeout;
 try {
  if(child?.pid&&!browserExit) {try{process.kill(-child.pid,'SIGTERM');}catch(e){if(e.code!=='ESRCH')throw e;}}
  if(app?.server?.listening){
   timeout=setTimeout(()=>app.server.closeAllConnections(),1800);
   await app.stop();clearTimeout(timeout);
  } else if(app)app.lib.close();
  if(child?.pid&&!browserExit)await new Promise(resolve=>{
   const timer=setTimeout(resolve,1500);child.once('exit',()=>{clearTimeout(timer);resolve();});
  });
 } finally {
  if(session)rmSync(session,{recursive:true,force:true});
  process.exitCode=code;
 }
}
async function start() {
 if(process.platform!=='linux'||process.arch!=='x64'||!process.getuid()||!isAbsolute(state??'')||!isAbsolute(chromium??''))fail('此试用版需要 Linux x86_64 普通桌面账户。');
 if(!process.env.DISPLAY&&!process.env.WAYLAND_DISPLAY)fail('没有图形桌面显示。请在普通桌面会话中运行；不要转发本机端口。');
 const data=dir(state), profile=dir(join(data,'browser')), downloads=dir(join(data,'downloads')), defaultProfile=dir(join(profile,'Default'));
 const preferences=join(defaultProfile,'Preferences');
 if(!stored(preferences,16*1024*1024))writeFileSync(preferences,JSON.stringify({
   download:{default_directory:downloads,prompt_for_download:false},
   browser:{check_default_browser:false},credentials_enable_service:false,profile:{password_manager_enabled:false},
 }),{flag:'wx'});
 const endpoint=join(data,'endpoint.json');
 const saved=JSON.parse(stored(endpoint,2048)??'null');
 if(saved && (!/^[a-f0-9]{32}\.localhost$/.test(saved.host)||!Number.isInteger(saved.port)||saved.port<1024||saved.port>65535))
  fail('试用本机地址文件无效；已停止，未改写数据。');
 const host=saved?.host??randomBytes(16).toString('hex')+'.localhost';
 const secret=randomBytes(32).toString('hex');
 const browserCookie=randomBytes(32).toString('hex');
 const bootExpiry=Date.now()+90000;
 let bootUsed=false, origin='', authority='';
 app=createApp({
  host:'127.0.0.1',port:saved?.port??0,allowedHosts:[host],allowedOrigins:[],localPreview:true,secureCookies:false,
  stateDir:dir(join(data,'state')),objectsDir:dir(join(data,'objects')),backupRoot:dir(join(data,'backups')),nasProjects:false,
 });
 if(!app.workbench||app.mcpImport||app.nasBridge)fail('本机限制无法建立。');
 // The model gateway is disconnected at the tool layer as well as at HTTP.
 app.workbench.gateway=null;
 const handler=app.server.listeners('request');
 if(handler.length!==1)fail('无法建立本机访问隔离。');
 app.server.removeListener('request',handler[0]);
 app.server.on('request',async(req,res)=>{
  try {
   if(req.socket.remoteAddress!=='127.0.0.1'||req.headers.host!==authority||!req.url?.startsWith('/')||req.url.startsWith('//'))
    return reject(res,'REVIEW_INSTANCE');
   const u=new URL(req.url,origin);
   if(u.origin!==origin||u.pathname+u.search!==req.url||u.pathname.startsWith('/api')&&u.pathname.includes('%'))
    return reject(res,'REVIEW_INSTANCE');
   if(req.headers.origin&&req.headers.origin!==origin)return reject(res,'REVIEW_ORIGIN');
   if(['cross-site','same-site'].includes(req.headers['sec-fetch-site'])&&u.pathname!==bootPath)
    return reject(res,'REVIEW_ORIGIN');
   if(u.pathname===bootPath&&u.search===''){
    if(Date.now()>bootExpiry||bootUsed)return reject(res,'REVIEW_BOOT_EXPIRED');
    if(req.method==='GET'){
     res.writeHead(200,{...noCache,'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; script-src 'sha256-"+scriptHash+"'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"});
     return res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>WouldBag</title><p>正在打开本机试用库…</p><script>'+bootScript+'</script></html>');
    }
    if(req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='text/plain'||req.headers['content-length']!=='64')
     return reject(res,'REVIEW_BOOT');
    const parts=[];let bytes=0;
    for await(const b of req){bytes+=b.length;if(bytes>64)return reject(res,'REVIEW_BOOT');parts.push(b);}
    if(bootUsed||Date.now()>bootExpiry||!same(Buffer.concat(parts).toString('ascii'),secret))return reject(res,'REVIEW_BOOT');
    bootUsed=true;
    if(startup){unlinkSync(startup);startup=null;}
    res.writeHead(204,{...noCache,'Set-Cookie':'__Host-wouldbag-linux='+browserCookie+'; Path=/; HttpOnly; SameSite=Strict; Secure'});
    return res.end();
   }
   const cap=req.headers.cookie?.split(';').map(x=>x.trim()).filter(x=>x.startsWith('__Host-wouldbag-linux='))??[];
   if(!bootUsed||cap.length!==1||!same(cap[0].slice('__Host-wouldbag-linux='.length),browserCookie))return reject(res,'REVIEW_INSTANCE');
   if(!['GET','HEAD'].includes(req.method)&&req.headers.origin!==origin)return reject(res,'REVIEW_ORIGIN');
   if(remoteClosed.test(u.pathname)||offlineConnect.includes(u.pathname)||
      u.pathname==='/api/v1/workbench-tools/interpret'||u.pathname==='/api/v1/model-policy'&&req.method!=='GET'||
      u.pathname==='/api/v1/sessions'&&req.method==='POST')
    return reject(res,'REVIEW_LOCAL_ONLY','Linux 试用版不启用云模型、外部授权、远程接入或 NAS。');
   if(u.pathname===quitPath&&req.method==='POST'&&req.headers['x-wouldbag-quit']==='1'){
    result(res,200,{ok:true});setTimeout(()=>void stop(),200);return;
   }
   return handler[0](req,res);
  } catch {
   if(!res.headersSent)reject(res,'REVIEW_INSTANCE');else res.end();
  }
 });
 app.server.on('connect',(_req,socket)=>socket.destroy()); // This is not an external HTTP proxy.
 app.server.on('upgrade',(_req,socket)=>socket.destroy());
 let address;
 try{address=await app.start();}catch(e){if(e.code==='EADDRINUSE')fail('试用版的本机端口正在使用。请先关闭同一试用版窗口，不要改端口或连接其他进程。');throw e;}
 authority=host+':'+address.port;origin='http://'+authority;
 if(!saved)writeFileSync(endpoint,JSON.stringify({host,port:address.port}),{flag:'wx'});
 session=mkdtempSync(join(data,'run-'));
 startup=join(session,'open.html');
 const dest=JSON.stringify(origin+bootPath+'#'+secret);
 writeFileSync(startup,'<!doctype html><meta charset="utf-8"><title>WouldBag</title><meta name="referrer" content="no-referrer"><script>location.replace('+dest+');</script>',{flag:'wx'});
 const env={...process.env};
 for(const k of ['CHROMIUM_FLAGS','CHROME_EXTRA_FLAGS','LD_PRELOAD','NODE_OPTIONS','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'])
  delete env[k];
 const args=['--user-data-dir='+profile,'--app='+pathToFileURL(startup).href,
 '--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-background-mode','--disable-component-update',
 '--disable-default-apps','--disable-extensions','--disable-sync','--password-store=basic',
 '--proxy-server=http://127.0.0.1:'+address.port,'--proxy-bypass-list=<-loopback>;'+host];
 child=spawn(chromium,args,{env,detached:true,stdio:'ignore'});
 child.once('error',()=>{console.error('无法启动系统 Chromium。请检查 Debian 的浏览器及桌面环境。');void stop(1);});
 child.once('exit',code=>{browserExit=true;if(!stopping)void stop(code===0?0:1);});
 process.once('SIGTERM',()=>void stop());
 process.once('SIGINT',()=>void stop());
 console.log('WouldBag 已请求打开独立窗口；可从「设置与系统」退出。未提供可复制的端口或访问令牌。');
}
try{await start();}catch(e){console.error(e.code?'Could not initialize the isolated Linux trial: '+e.code:e.message);await stop(1);}

