const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const keys=['schema','server','instanceId','token','expiresAt','account'];
export function serverOrigin(value){
  const url=new URL(value);
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||!['http:','https:'].includes(url.protocol))throw Error('NAS 服务地址格式无效');
  if(url.protocol!=='https:'&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname))throw Error('远程 NAS 需要 HTTPS');
  return url.origin;
}
export function validateSavedLogin(value,{server,instanceId,now=Date.now()}={}){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||Object.keys(value).some(key=>!keys.includes(key))||value.schema!==1)throw Error('记住的登录格式无效');
  if(serverOrigin(value.server)!==value.server||value.server!==serverOrigin(server))throw Error('记住的登录属于其他 NAS 地址');
  if(!uuid.test(value.instanceId)||value.instanceId!==instanceId)throw Error('NAS 实例已经变化，请核对后重新登录');
  if(typeof value.token!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(value.token)||typeof value.account!=='string'||!value.account.trim()||value.account.length>80)throw Error('记住的登录内容无效');
  if(!Number.isSafeInteger(value.expiresAt)||value.expiresAt<=now||value.expiresAt>now+8*86400000)throw Error('记住的登录已到期或时间无效，请重新登录');
  return {...value};
}
export function savedLoginPayload({server,session,account,now=Date.now()}){
  if(session.role!=='owner')throw Error('仅保存所有者登录状态');
  const value={schema:1,server:serverOrigin(server),instanceId:session.instanceId,token:session.token,expiresAt:Date.parse(session.expires),account};
  return JSON.stringify(validateSavedLogin(value,{server:value.server,instanceId:session.instanceId,now}));
}
export async function restoreSavedLogin({server,load,fetcher=fetch,now=Date.now()}){
  const origin=serverOrigin(server);
  // Never load or attach a saved credential until an anonymous, non-redirected health check succeeds.
  const response=await fetcher(origin+'/api/v1/health',{credentials:'omit',redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok){const error=Error('NAS 暂时不可用');error.status=response.status;throw error;}
  const health=await response.json();
  if(typeof health.initialized!=='boolean'||!uuid.test(health.instanceId))throw Error('NAS 身份响应无效，未读取记住的登录');
  if(!health.initialized)return {health,saved:null};
  try{
    const raw=await load();if(raw==null)return {health,saved:null};
    if(typeof raw!=='string'||raw.length>8192)throw Error('记住的登录格式无效');
    return {health,saved:validateSavedLogin(JSON.parse(raw),{server:origin,instanceId:health.instanceId,now})};
  }catch(error){return {health,saved:null,warning:typeof error==='string'?error:error.message};}
}
