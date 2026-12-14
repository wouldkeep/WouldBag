import {randomUUID} from 'node:crypto';
const session=randomUUID();
const httpHints={400:'请求参数或模型协议不匹配',401:'密钥无效或已失效',403:'账户权限、服务用途或访问策略限制',404:'接口路径或模型 ID 不存在',408:'服务请求超时',429:'额度不足或请求过于频繁'};
const safeCodes=new Set(['invalid_api_key','insufficient_quota','model_not_found','invalid_request_error','rate_limit_exceeded','unsupported_parameter','authentication_error','permission_denied']);
export class AIError extends Error{constructor(code,message,status){super(message);this.name='AIError';this.code=code;if(status)this.status=status;}}
export function chatEndpoint(value){
 let u;try{u=new URL(String(value).trim());}catch{throw new AIError('AI_ENDPOINT','API 地址无效，请填写公网 HTTPS 基础地址或完整 chat/completions 地址');}
 if(u.protocol!=='https:'||u.username||u.password||u.search||u.hash||u.port&&u.port!=='443')throw new AIError('AI_ENDPOINT','API 地址必须是无凭据、无查询参数的公网 HTTPS 地址');
 let path=u.pathname.replace(/\/+$/,'');
 if(/\/(responses|messages)$/.test(path)||/\/v1beta(?:\/|$)/.test(path))throw new AIError('AI_PROTOCOL','此处支持 Chat Completions；当前地址使用 Responses、Messages 或 Gemini 协议，请选择匹配的接口和模型');
 if(/\/v1\/v1(?:\/|$)/.test(path)||/\/chat\/completions\/chat\/completions$/.test(path))throw new AIError('AI_ENDPOINT','接口路径重复，请移除重复的 v1 或 chat/completions');
 if(!path.endsWith('/chat/completions'))path+='/chat/completions';
 u.pathname=path;return u.href;
}
export function safeAIError(error){
 if(error instanceof AIError)return error;
 const code=error?.cause?.code||error?.code;
 if(error?.name==='TimeoutError'||error?.name==='AbortError'||['ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'].includes(code))return new AIError('AI_TIMEOUT','等待模型服务响应超时');
 if(['CERT_HAS_EXPIRED','DEPTH_ZERO_SELF_SIGNED_CERT','UNABLE_TO_VERIFY_LEAF_SIGNATURE','SELF_SIGNED_CERT_IN_CHAIN','ERR_TLS_CERT_ALTNAME_INVALID','UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(code))return new AIError('AI_TLS','TLS 证书校验失败；请检查证书或受信任的代理配置，不要关闭证书校验');
 if(['ENOTFOUND','EAI_AGAIN'].includes(code))return new AIError('AI_DNS','API 域名解析失败，请检查地址与 DNS');
 if(['ECONNREFUSED','ECONNRESET','ENETUNREACH','EHOSTUNREACH'].includes(code))return new AIError('AI_NETWORK','无法连接 API 服务；桌面后端与浏览器可能使用不同的代理设置');
 return new AIError('AI_NETWORK','连接请求失败；请检查网络、服务地址或代理配置（未记录密钥或服务响应正文）');
}
export const modelCompletionTimeoutMs=180_000;
const finishReasons=new Set(['stop','length','content_filter','tool_calls','function_call','end_turn','max_tokens']);

export function safeProviderId(value,secret){
 return typeof value==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(value)&&
   !(secret&&value.includes(secret))&&!/^(?:sk[-_]|oc_sk_|wba[g]?_|gh[pousr]_)/i.test(value)?value:undefined;
}

export async function requestAI(url,options,{validateURL,fetcher=fetch,timeoutMs=60000,beforeSend,onReceipt}={}){
 if(validateURL){
  try{await validateURL(url);}catch(error){
   if(['ENOTFOUND','EAI_AGAIN'].includes(error?.code))throw safeAIError(error);
   throw new AIError('AI_ENDPOINT','API 地址未通过公网 HTTPS 安全检查');
  }
 }
 beforeSend?.();
 try{
  const response=await fetcher(url,{...options,redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
  if(onReceipt){
   const header=name=>response.headers?.get(name);
   const trace=header('x-opencode-log-id')||header('x-request-id')||header('request-id');
   onReceipt({stage:'headers_received',httpStatus:response.status,providerTraceId:trace});
  }
  const text=await response.text();if(text.length>2e6)throw new AIError('AI_RESPONSE_SIZE','API 响应超过 2MB 限制');
  let data;try{data=JSON.parse(text);}catch{}
  if(data&&onReceipt){
   const finish=data.choices?.[0]?.finish_reason;
   onReceipt({stage:'body_received',providerRequestId:data.id,usage:normalizeProviderUsage(data.usage),
     finishReason:finishReasons.has(finish)?finish:undefined,
     providerErrorCode:safeCodes.has(data.error?.code)?data.error.code:undefined});
  }
  if(!response.ok||data?.error){const status=response.status;const code=safeCodes.has(data?.error?.code)?data.error.code:'';throw new AIError('AI_HTTP','AI 服务返回 HTTP '+status+'：'+(httpHints[status]||(status>=500?'服务暂时异常':'服务拒绝请求'))+(code?' ['+code+']':''),status);}
  if(!data)throw new AIError('AI_RESPONSE','HTTP 成功，但响应不是 JSON；可能填写了网站页面或错误的接口');
  return text;
 }catch(error){throw safeAIError(error);}
}
export function chatOptions(endpoint,model,key,messages,maxTokens){
 const headers={'Content-Type':'application/json',Authorization:'Bearer '+key,'User-Agent':'wouldbag/0.2.0-ai-fix'};
 if(new URL(endpoint).hostname==='opencode.ai')headers['x-opencode-session']=session;
 return {method:'POST',headers,body:JSON.stringify({model,messages,max_tokens:maxTokens,stream:false})};
}
export function normalizeProviderUsage(u){
 if(!u||typeof u!=='object')return null;
 const tokenCount=n=>(typeof n==='number'||typeof n==='string'&&n.trim())&&Number.isSafeInteger(Number(n))&&Number(n)>=0;
 // OpenAI / DeepSeek / OpenAI-compatible Chat Completions usage format
 if(tokenCount(u.prompt_tokens)&&tokenCount(u.completion_tokens)){
  return {
   input_tokens:Math.max(0,Number(u.prompt_tokens)),
   output_tokens:Math.max(0,Number(u.completion_tokens)),
   cached_input_tokens:Math.max(0,Number(u.prompt_tokens_details?.cached_tokens??u.prompt_cache_hit_tokens??0)||0),
   cache_write_tokens:Math.max(0,Number(u.cache_creation_input_tokens??0)||0),
  };
 }
 // Anthropic Messages API usage format (input_tokens is non-cached input; cache_read & cache_creation separate)
 if(tokenCount(u.input_tokens)&&tokenCount(u.output_tokens)){
  return {
   input_tokens:Math.max(0,Number(u.input_tokens)),
   output_tokens:Math.max(0,Number(u.output_tokens)),
   cached_input_tokens:Math.max(0,Number(u.cache_read_input_tokens??u.cached_input_tokens??0)||0),
   cache_write_tokens:Math.max(0,Number(u.cache_creation_input_tokens??u.cache_write_tokens??0)||0),
  };
 }
 return null;
}
export function chatResponse(payload,{probe=false}={}){
 let data;try{data=JSON.parse(payload);}catch{throw new AIError('AI_RESPONSE','HTTP 成功，但响应不是有效 JSON');}
 if(data?.error)throw new AIError('AI_RESPONSE','服务返回错误对象，请检查服务配置');
 const choice=data?.choices?.[0],message=choice?.message;
 let content='';
 if(typeof message?.content==='string')content=message.content;
 else if(Array.isArray(message?.content))content=message.content.filter(x=>x?.type==='text'&&typeof x.text==='string').map(x=>x.text).join('\n');
 else if(Array.isArray(data?.content))content=data.content.filter(x=>x?.type==='text'&&typeof x.text==='string').map(x=>x.text).join('\n');
 const usage=normalizeProviderUsage(data?.usage);
 const providerRequestId=typeof data?.id==='string'&&/^[A-Za-z0-9_.:-]{1,160}$/.test(data.id)?data.id:null;
 if(content.trim())return {content,...(usage?{usage}:{}),...(providerRequestId?{providerRequestId}:{})};
 if(probe&&message&&['length','content_filter'].includes(choice.finish_reason))return {content:'',warning:choice.finish_reason==='length'?'服务已接受请求；测试输出额度耗尽，未获得最终正文':'服务已接受请求；测试回复被内容策略过滤'};
 if(['length','max_tokens'].includes(choice?.finish_reason))throw new AIError('AI_OUTPUT_LIMIT','模型达到输出上限，未返回最终正文');
 throw new AIError('AI_RESPONSE','服务返回了 JSON，但没有 Chat Completions 正文；请核对模型协议（推理输出可能耗尽额度）');
}
