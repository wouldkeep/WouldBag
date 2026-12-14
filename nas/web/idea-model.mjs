export const ideaStates = {inbox:'随手记下',exploring:'开始探索',prototyped:'已有原型',parked:'暂放',archived:'已归档'};
export const splitLabels = value => [...new Set(String(value || '').split(/[,，\n]/).map(x=>x.trim()).filter(Boolean))];
export function ideaTitle(body) { return String(body || '').trim().split(/[\r\n。！？!?]/)[0].slice(0,120); }
export function safeIdeaURL(value) {
 if(!value)return '';
 try { const url=new URL(value);return ['http:','https:'].includes(url.protocol)&&!url.username&&!url.password?url.href:''; } catch { return ''; }
}
// Persist the exact request before network IO. Unknown outcomes never acquire a new key.
export function createIdeaOperations({storage,scope,request,newKey=()=>crypto.randomUUID()}) {
 const key='wouldbag-idea-operation-v1:'+scope;let flight=null;
 function pending(){return JSON.parse(storage.getItem(key)||'null');}
 async function perform(operation){
  const result=await request(operation.path,{method:operation.method,data:operation.data,key:operation.key});
  storage.removeItem(key);return result;
 }
 function send(path,method,data){
  if(flight){const current=pending();return current?.path===path&&current?.method===method&&JSON.stringify(current?.data)===JSON.stringify(data)?flight:Promise.reject(Error('已有提交正在进行，请等待确认。'));}
  if(pending())return Promise.reject(Error('上次提交结果待核对，请先重试原请求。'));
  const operation={path,method,data:structuredClone(data),key:newKey()};storage.setItem(key,JSON.stringify(operation));
  return execute(operation);
 }
 function execute(operation){
  flight=perform(operation).catch(error=>{
   // 408/429/server failures may have uncertain outcomes. Keep their original key.
   if(error.status>=400&&error.status<500&&![408,429].includes(error.status))storage.removeItem(key);
   throw error;
  }).finally(()=>{flight=null;});return flight;
 }
 function retry(){if(flight)return flight;const operation=pending();return operation?execute(operation):Promise.reject(Error('没有待核对的提交。'));}
 return {send,retry,pending};
}
