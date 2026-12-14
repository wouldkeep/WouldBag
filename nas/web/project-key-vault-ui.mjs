import { dialogPage } from './navigation-history.mjs';
import { models, credentialGroups } from './credential-templates.mjs';
import { installCredentialForms } from './credential-forms.mjs';
import { describeModelBilling } from './model-billing.mjs';
import { modelReceiptSummary } from './model-call-receipt.mjs';

const scopeLabels={project:'项目级授权',workspace:'工作区级授权',general:'通用模型授权',legacy:'历史授权'};
const logStates={submitted:'已提交，结果待核对',completed:'已完成',unconfirmed:'结果未确认',revoked:'调用后授权已撤销'};
const quotaValue=input=>input.value===''?null:Number(input.value);

export function installProjectKeyVault({h,button,field,selectField,dialog,call,projects}){
  const providers=Object.fromEntries(Object.entries(models).map(([id,item])=>[id,item.title]));
  const forms=installCredentialForms({h,button,field,selectField,dialog,call},()=>open());

  function quotaField(label,value=null){
    const control=field(label,value??'');
    control.input.type='number';
    control.input.min='1';
    control.input.max='1000000';
    control.input.step='1';
    control.input.placeholder='留空表示不限';
    return control;
  }

  function quotaText(record){
    return record.monthlyLimit===null?'本月 '+record.usedThisMonth+' 次 · 不限':
      '本月 '+record.usedThisMonth+' / '+record.monthlyLimit+' 次';
  }

  function quotaEditor(key,grant=null,title=key.label){
    const quota=quotaField('每月调用上限', (grant??key).monthlyLimit);
    const status=h('p',{role:'status'});
    const target=grant?{scope:grant.scope,...(grant.scope==='project'?{projectId:grant.projectId}:{})}:{};
    const save=button('保存额度',async()=>{
      if(!quota.input.reportValidity())return;
      save.disabled=true;
      try{await call('vault.quota',{keyId:key.id,...target,limit:quotaValue(quota.input)});await open(key.id);}
      catch(error){status.textContent=error.message;save.disabled=false;}
    },'primary');
    dialog('调用额度',h('p',{},title+' · '+quotaText(grant??key)),quota.el,
      h('p',{class:'muted'},'按本机日历月计算。已提交和结果未确认的请求均计入次数。'),
      save,status,button('返回',()=>open(key.id),'quiet'));
  }

  function revoke(key,target,title){
    const status=h('p',{role:'status'});
    const confirm=button('确认撤销',async()=>{
      confirm.disabled=true;
      try{await call('vault.revoke',{keyId:key.id,...target});await open(key.id);}
      catch(error){status.textContent=error.message;confirm.disabled=false;}
    },'primary');
    (dialog.protected ?? dialog)('撤销授权',h('p',{},title),
      h('p',{class:'muted'},'撤销后该授权立即停止接受新调用。已经提交给模型服务的请求可能仍会执行。'),
      confirm,status,button('取消',()=>open(key.id),'quiet'));
  }

  function grantForm(key,availableProjects){
    const scope=selectField('授权范围',{
      project:scopeLabels.project,workspace:scopeLabels.workspace,general:scopeLabels.general,
    },'project');
    const mode=selectField('授权方式',{once:'单次授权',persistent:'持续授权'},'once');
    const quota=quotaField('此授权每月调用上限');
    const choices=availableProjects.map(project=>({project,check:h('input',{type:'checkbox'})}));
    const selection=h('fieldset',{},h('legend',{},'选择一个或多个项目'),
      ...choices.map(({check,project})=>h('label',{class:'check'},check,project.title)),
      choices.length?null:h('p',{class:'muted'},'当前没有可选项目。'));
    const help=h('p',{class:'muted'});
    const status=h('p',{role:'status'});
    const save=button('保存授权',async()=>{
      if(!quota.input.reportValidity())return;
      save.disabled=true;
      status.textContent='';
      try{
        const scopeValue=scope.input.value;
        const target=scopeValue==='project'?{projectIds:choices.filter(({check})=>check.checked).map(({project})=>project.id)}:{};
        await call('vault.grant',{keyId:key.id,scope:scopeValue,mode:mode.input.value,...target,limit:quotaValue(quota.input)});
        await open(key.id);
      }catch(error){status.textContent=error.message;update();}
    },'primary');

    function update(){
      const current=scope.input.value;
      const once=mode.input.value==='once';
      selection.hidden=current!=='project';
      const notes={
        project:once?'每个所选科研项目各可调用一次。':'每个所选科研项目均可持续调用，直到撤销。',
        workspace:once?'本库现有和以后新增项目合计可调用一次。':'本库现有和以后新增的项目均可持续调用，直到撤销。',
        general:once?'独立 AI 任务可调用一次。':'独立 AI 任务可持续调用，直到撤销。',
      };
      help.textContent=notes[current];
      save.disabled=current==='project'&&!choices.some(({check})=>check.checked);
    }
    scope.input.addEventListener('change',update);
    mode.input.addEventListener('change',update);
    selection.addEventListener('change',update);
    update();
    return h('section',{},h('h3',{},'设置授权'),scope.el,selection,mode.el,help,quota.el,save,status);
  }

  async function manage(key,state){
    const availableProjects=await projects();
    const titles=new Map(availableProjects.map(project=>[project.id,project.title]));
    const grants=[...state.allProjectGrants,...state.generalGrants,...state.grants].filter(grant=>grant.keyId===key.id);
    const rows=grants.map(grant=>{
      const label=scopeLabels[grant.scope]+(grant.scope==='project'?' · '+(titles.get(grant.projectId)??grant.projectId):'');
      const mode=grant.mode==='once'?(grant.uses?'单次已用':'单次可用'):'持续授权';
      const target={scope:grant.scope,...(grant.scope==='project'?{projectId:grant.projectId}:{})};
      return h('section',{class:'review-row'},h('strong',{},label),
        h('p',{class:'muted'},mode+' · '+quotaText(grant)),
        button('修改此授权额度',()=>quotaEditor(key,grant,label),'secondary'),
        button('撤销此授权',()=>revoke(key,target,label),'secondary'));
    });
    dialogPage(dialog, 'model:'+key.id, key.label, () => open(key.id),h('p',{},providers[key.provider]+' · '+key.model),h('p',{},key.endpoint),
      h('p',{class:'muted'},'调用会向此服务发送任务问题。所有授权共用这把密钥的月度上限。'),
      h('section',{class:'review-row'},h('strong',{},'密钥总额度'),h('p',{},quotaText(key)),
        h('p',{class:'muted'},'下次重置 '+new Date(state.resetsAt).toLocaleDateString()),
        button('修改密钥总额度',()=>quotaEditor(key),'secondary')),
      grants.length?h('section',{},h('h3',{},'已有授权'),...rows,
        button('撤销此密钥的全部授权',()=>revoke(key,{scope:'all'},'此密钥的项目、工作区和通用模型授权'),'secondary')):null,
      grantForm(key,availableProjects),
      button('查看此密钥调用日志',()=>logs(key.id),'secondary'),
      button('返回密钥库',()=>open(),'quiet'),button('移除此密钥…',()=>{
        (dialog.protected ?? dialog)('移除模型密钥',h('p',{},'移除「'+key.label+'」及其授权和调用记录？'),
          button('移除密钥',async()=>{await call('vault.remove',{keyId:key.id});await open();},'primary'),
          button('取消',()=>open(key.id),'secondary'));
      },'quiet'));
  }

  async function logs(keyId,before){
    const {calls,next}=await call('vault.logs',{keyId,before,limit:25});
    const titles=new Map((await projects()).map(project=>[project.id,project.title]));
    const list=calls.map(row=>h('li',{},h('strong',{},row.keyLabel+' · '+row.model),
      h('p',{},new Date(row.at).toLocaleString()+' · '+scopeLabels[row.scope]+
        (row.projectId?' · '+(titles.get(row.projectId)??row.projectId):'')+' · '+logStates[row.state]),
      h('p',{class:'muted'},'请求编号 '+row.requestId),
      modelReceiptSummary(row.receipt)?h('p',{},modelReceiptSummary(row.receipt)):null));
    dialogPage(dialog, 'model-logs:'+(keyId||'')+':'+(before||''), '模型调用日志', () => logs(keyId,before),list.length?h('ol',{},...list):h('p',{},'当前没有模型调用记录。'),
      next?button('查看更早记录',()=>logs(keyId,next),'secondary'):null,
      before?button('返回最新记录',()=>logs(keyId),'secondary'):null,
      button('返回密钥库',()=>open(keyId),'quiet'));
  }

  async function projectPicker() {
    const list = await projects();
    const project = selectField('选择项目', Object.fromEntries(list.map(p=>[p.id,p.title])),list[0]?.id || '');
    dialogPage(dialog,'project-model-picker','选择项目',projectPicker, project.el,
      list.length ? button('进入项目模型问答',()=>projectQuestion(list.find(p=>p.id===project.input.value)),'primary') : h('p',{},'请先创建项目。'));
  }

  const general = () => modelQuestion(null);
  const projectQuestion = project => modelQuestion({id:project.id,title:project.title});
  async function modelQuestion(project){
    const scope = project ? 'project' : 'general';
    const args = project ? {projectId:project.id} : {};
    const title = project ? '项目模型问答 · '+project.title : '通用 AI 任务';
    const {keys}=await call('vault.'+scope+'.models',args);
    const back=button('打开密钥库',()=>open(),'secondary');
    if(!keys.length){
      dialog(title,h('p',{},'当前没有可调用的模型。请核对模型授权和剩余额度。'),back);
      return;
    }
    const model=selectField(project ? '项目模型' : '通用模型',Object.fromEntries(keys.map(key=>[key.id,key.label+' · '+key.model])),keys[0].id);
    const prompt=field('任务问题','','textarea');
    prompt.input.maxLength=16000;
    const status=h('p',{role:'status'});
    const answer=field('模型回复','','textarea');
    answer.input.readOnly=true;
    const resultArea=h('div');
    let attempt=null;
    let busy=false;
    let complete=false;
    function update(){send.disabled=busy||complete||!prompt.input.value.trim();}
    const send=button('向选定模型发送',async()=>{
      const keyId=model.input.value, question=prompt.input.value.trim();
      if(!attempt||attempt.keyId!==keyId||attempt.prompt!==question)
        attempt={keyId,prompt:question,requestId:crypto.randomUUID()};
      busy=true;
      model.input.disabled=true;
      prompt.input.disabled=true;
      status.textContent='正在调用模型';
      update();
      try{
        const result=await call('vault.'+scope+'.ask',{...attempt,...args});
        status.textContent=describeModelBilling(result.billing)||'调用已完成';
        answer.input.value=result.answer;
        resultArea.replaceChildren(answer.el);
        complete=true;
      }catch(error){status.textContent=error.message;}
      finally{busy=false;model.input.disabled=false;prompt.input.disabled=false;update();}
    },'primary');
    const reset=()=>{complete=false;resultArea.replaceChildren();status.textContent='';update();};
    model.input.addEventListener('change',reset);
    prompt.input.addEventListener('input',reset);
    update();
    dialog(title,h('p',{class:'muted'},project ? '只发送你在此输入的问题，调用计入所选项目。' : '通过模型网关发送当前任务问题。适用工作区和对应调用入口的预算规则。'),
      model.el,prompt.el,send,back,status,resultArea);
  }

  async function open(id){
    const state=await call('vault.list');
    const selected=state.keys.find(key=>key.id===id);
    if(selected)return manage(selected,state);
    const auto = h('input',{type:'checkbox'});
    auto.checked = state.grantNewModels === true;
    const save = button('保存新增密钥默认值',async () => {
      await call('vault.workspace-grants',{enabled:auto.checked});
      await open();
    },'secondary');
    const bulk = button('全部模型持续授权',() => {
      const apply = button('确认授权全部模型',async () => {
        apply.disabled=true;
        try { await call('vault.workspace-grants',{enabled:true,applyExisting:true}); await open(); }
        finally { apply.disabled=false; }
      },'primary');
      (dialog.protected ?? dialog)('授权全部模型', h('p',{},`为本库 ${state.keys.length} 把模型密钥开启全部项目及通用任务的持续调用，并将此方式用于以后新增的模型密钥。已有额度继续生效。`),apply);
    },'primary');
    const full = state.keys.filter(key=>[state.allProjectGrants,state.generalGrants].every(grants=>
      grants.some(grant=>grant.keyId===key.id && grant.mode==='persistent'))).length;
    dialogPage(dialog, 'vault', '项目密钥库', () => open(),
      h('section',{class:'wb-settings-group'},h('h3',{},'模型授权'),
        h('p',{},`已为全部项目及通用任务持续授权 ${full} / ${state.keys.length} 把模型密钥。`),bulk,
        h('label',{class:'check'},auto,'新增模型密钥默认授权全部项目和通用任务'),save),
      button('添加密钥或凭据',forms.add,'primary'),
      button('项目模型问答',projectPicker,'secondary'),button('通用 AI 任务',general,'secondary'),button('模型调用日志',()=>logs(),'secondary'),
      ...state.keys.map(k=>button(k.label+' · '+providers[k.provider]+' · '+k.model,()=>open(k.id),'secondary')),
      ...state.credentials.map(entry=>button([
        entry.label, credentialGroups[entry.category].title, entry.projectTitle || entry.projectId,
      ].filter(Boolean).join(' · '),()=>forms.details(entry),'secondary')),
      !state.keys.length&&!state.credentials.length?h('p',{},'模型密钥可授权给项目及通用 AI 任务。其他凭据在本机加密保存。'):null);
  }
  return {open,general,projectQuestion};
}
