import {allEntries} from './entries-pages.mjs';
const $=id=>document.getElementById(id);
let identity, policy, pending = false, issued = false;
const edited = new Set();
function usable(p) {
  return !!p?.enabled && !!p.model?.trim() && Number.isSafeInteger(p.dailyBudgetCents) &&
    p.dailyBudgetCents > 0 && p.dailyBudgetCents >= p.perRequestBudgetCents;
}
function workerMode() {
  const daily=$('worker-mode').value==='cloud-queue';
  $('job').disabled=daily;
  $('job').required=!daily;
  $('worker-submit').disabled=identity?.role!=='owner' || !usable(policy) || pending || issued || (!daily && !$('job').value);
  $('worker-submit').textContent=daily?'生成日常外部模型队列授权文件':'生成本次授权文件';
}
$('job').addEventListener('change',workerMode);
document.addEventListener('change', event => { if (event.target.form) edited.add(event.target.form.id); });
$('connections-back').addEventListener('click', event => {
  if (pending || (edited.size && !window.confirm('尚未生成授权文件。放弃本次选择并返回吗？'))) event.preventDefault();
});
document.addEventListener('keydown', event => {
  if (!event.defaultPrevented && !event.isComposing && !event.repeat && event.altKey && event.key==='ArrowLeft') {
    event.preventDefault();
    $('connections-back').click();
  }
});
$('worker-mode').addEventListener('change',workerMode);
async function request(path,data){
  const response=await fetch('/api/v1'+path,{method:data?'POST':'GET',credentials:'same-origin',redirect:'error',headers:{'X-Wouldbag-Client':'1','Content-Type':'application/json',...(data?{'Idempotency-Key':crypto.randomUUID()}:{})},...(data?{body:JSON.stringify(data)}:{})});
  const result=await response.json();if(!response.ok)throw Object.assign(Error(result.error?.message||'操作未完成'),{status:response.status,code:result.error?.code});return result;
}
function offerDownload(element,name,data){
  const link=document.createElement('a');link.href=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));link.download=name;link.textContent='下载授权文件';
  edited.delete(element.id === 'worker-result' ? 'worker-form' : 'agent-form');
  element.replaceChildren(document.createTextNode('已生成授权，有效期至 '+new Date(data.expires).toLocaleString('zh-CN')+'。文件可导入电脑工作进程。'),link);link.click();
}
function fail(element,error){element.textContent=error.message+'。如果已经提交生成请求，请先到设备列表核对；不要重复生成授权。';}
async function start(){
  try{
    identity=await request('/me');if(identity.role!=='owner')throw Error('只有知识库所有者可以授权');
    $('identity').textContent='已连接到当前资料库。请仅使用合成测试资料。';
    const [jobs,projects]=await Promise.all([request('/jobs'),allEntries(request,'/entries?kind=project')]);
    for(const job of jobs.filter(j=>j.state==='queued'&&j.route==='cloud')){const option=document.createElement('option');option.value=job.id;option.textContent=job.query.slice(0,100);$('job').append(option);}
    const picker=$('project');
    for(const project of projects.records){
      const option=document.createElement('option');
      option.value=project.id;
      option.textContent=project.title;
      picker.append(option);
    }
    picker.value=''; // Require an explicit choice, independently of project names.
    $('agent-submit').disabled=false;
    policy=await request('/model-policy');
    $('model').value=policy.model||'未配置';
    $('max-output').value=String(policy.maxOutputTokens);
    workerMode();
    if(!usable(policy)) $('worker-result').textContent='当前模型策略未启用或预算不足。不会自动扩大授权。';
    else if($('job').options.length<2)$('worker-result').textContent='尚无等待处理的外部模型任务。请先在知识库中选定资料并提交问题，再刷新本页。';
  }catch(error){$('identity').textContent=error.message+'。请先在知识库网页登录，再返回本页。';}
}
$('worker-form').addEventListener('submit',async event=>{
  event.preventDefault();
  if(pending || issued || $('worker-submit').disabled || !usable(policy)) return;
  const daily=$('worker-mode').value==='cloud-queue', jobId=daily?null:$('job').value;
  if(!daily && !jobId)return;
  if(!window.confirm(daily?'确认授权领取外部模型日常队列吗？文件中含有访问凭证。':'确认授权领取所选单一任务吗？文件中含有访问凭证。'))return;
  pending=true; $('worker-submit').disabled=true;
  try{
    const current=await request('/model-policy');
    if(!usable(current) || ['model','dailyBudgetCents','perRequestBudgetCents','maxOutputTokens'].some(k=>current[k]!==policy[k]))throw Error('预算或模型已改变，请刷新后核对');
    const model=current.model;
    issued=true;
    const session=await request('/sessions',{role:'worker',name:daily?'wouldbag PC · OpenCode Go · 日常问答':'wouldbag PC · OpenCode Go · 单任务',jobIds:daily?[]:[jobId],workerRoutes:['cloud']});
    offerDownload($('worker-result'),daily?'wouldbag-daily-worker-access.json':'wouldbag-worker-access.json',{schema:1,mode:daily?'cloud-queue':'single',libraryUrl:location.origin,instanceId:identity.instanceId,sessionId:session.id,workerToken:session.token,role:session.role,jobId,workerRoutes:session.workerRoutes,model,provider:'opencode-go',modelUrl:'https://opencode.ai/inference/go/openai/v1',route:'cloud',protocol:'compatible',expires:session.expires});
  }catch(error){fail($('worker-result'),error);}finally{pending=false;}
});
$('agent-form').addEventListener('submit',async event=>{
  event.preventDefault();
  if(pending || $('agent-submit').disabled || !$('project').value || !window.confirm('确认授权访问所选项目吗？文件中含有访问凭证。'))return;
  pending=true;$('agent-submit').disabled=true;
  try{
    const projectId=$('project').value;if(!projectId)throw Error('请选择项目');
    const session=await request('/sessions',{role:'agent',name:'WouldBag · 项目授权',projects:[projectId]});
    offerDownload($('agent-result'),'wouldbag-agent-access.json',{schema:1,libraryUrl:location.origin,instanceId:identity.instanceId,sessionId:session.id,agentToken:session.token,role:session.role,projectIds:[projectId],expires:session.expires});
  }catch(error){fail($('agent-result'),error);}finally{pending=false;}
});
start();
