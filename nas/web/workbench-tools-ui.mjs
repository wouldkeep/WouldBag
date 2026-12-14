import { fields, tools, trustModes, taskStates, offlineModel } from './workbench-tools.mjs';

const reasons={read:'仅读取',confirmed:'管理员已确认',confirm_required:'需管理员确认',
  discarded:'预览已撤销',proposal_only:'仅拟议、未调用工具',explicit_prompt_only:'只发送明确输入的请求'};
const asLevel = { none:'停用', read:'只读', manage:'常规管理', default:'跟随工作区' };
const entries = Object.entries;

export function trustChoice(h, { mode = 'minimal', onboarding = false } = {}) {
  const options = entries(trustModes).map(([value, info]) => {
    const box = h('input',{type:'radio',name:'workbench-trust-mode',value});
    box.checked=value===mode;
    return {box,label:h('label',{class:'workbench-option'},box,h('span',{},h('strong',{},info.label),h('small',{},info.description)))};
  });
  const checked = h('input',{type:'checkbox'});
  const consent = h('label',{class:'check workbench-consent'},checked,
    '我确认变更该工作区的助手权限，了解高信任会让当前及以后接入的已授权模型默认可预览常规修改。');
  const panel = h('fieldset',{class:'workbench-trust-options'},h('legend',{},'工作区助手信任模式'),options.map(o=>o.label),consent);
  const modeNow = () => options.find(o=>o.box.checked)?.box.value || 'minimal';
  const sync = () => { consent.hidden=onboarding && modeNow()==='minimal'; checked.checked=false; };
  panel.addEventListener('change',e=>{if(e.target!==checked)sync();});
  sync();
  return {panel,mode:modeNow,confirmed:()=>checked.checked || (onboarding && modeNow()==='minimal')};
}

export function installWorkbenchTools({ h, button, dialog, field, request, run, available, getProjects, getProjectId, refreshLibrary, scope }) {
  const route = '/workbench-tools';
  const local = (path,data,timeout) => request(route+path,{method:'POST',data,timeout});
  const header = (name,...parts) => h('section',{class:'workbench-panel','aria-label':name},parts);
  const option = (value,label) => h('option',{value},label);

  async function audit() {
    const lib = scope();
    const state=await request(route+'/audit');
    if(lib!==scope())return;
    const list = h('ul',{class:'workbench-log'},state.items.map(row=>h('li',{},
      h('time',{datetime:row.at},new Date(row.at).toLocaleString()),
      h('strong',{},tools[row.action]?.label || ({'change-trust':'信任模式变更','change-model':'模型权限变更','interpret':'模型拟议'}[row.action] || row.action)),
      h('span',{},({completed:'完成',proposed:'待确认',denied:'未执行',cancelled:'已取消',allowed:'已授权'}[row.decision] || row.decision)+
        ' · '+(asLevel[row.reason] || trustModes[row.reason]?.label || reasons[row.reason] || row.reason)))));
    dialog('助手操作审计',header('最近 40 条',h('p',{class:'muted'},'在本机保留操作、时间与决定，不保存提示词、正文或密钥。'),state.items.length?list:h('p',{},'还没有操作。')));
  }

  async function trust({onboarding=false}={}) {
    if(!available())return;
    const lib=scope(), config=await request(route);
    if (lib!==scope() || onboarding && !config.onboarding) return;
    const choice=trustChoice(h,{mode:config.mode,onboarding});
    const msg=h('p',{role:'status',class:'workbench-feedback'});
    const row=h('div',{class:'workbench-overrides'});
    let busy=false,dirty=false,revision=config.revision;
    let models=config.models;
    const setNotice = text=>{ msg.textContent=text; };
    function draw() {
      row.replaceChildren(...models.map(model=>{
        const sel=h('select',{'aria-label':model.label+' 权限'},entries(asLevel).map(([k,v])=>option(k,v)));
        sel.value=config.overrides[model.id] || 'default';
        sel.addEventListener('change',()=>{dirty=true;});
        const save=button('保存单项',async()=>{
          if(busy || lib!==scope())return;
          busy=true;
          try {
            const next=await local('/trust',{revision,modelId:model.id,level:sel.value,confirmed:true});
            if(lib!==scope())return;
            Object.assign(config,next);revision=next.revision;models=next.models;dirty=false;dialog.saved();draw();
            setNotice('该模型的权限已保存。未执行的操作已撤销。');
          } finally {busy=false;}
        },'secondary');
        return h('div',{class:'workbench-model-row'},h('div',{},h('strong',{},model.label),
          h('small',{class:'muted'},'当前：'+asLevel[model.effective]+(model.available?'':' · 未就绪或无额度'))),sel,save);
      }));
    }
    draw();
    choice.panel.addEventListener('change',()=>{dirty=true;});
    const apply=button('保存信任模式',async()=>{
      if(busy || lib!==scope())return;
      if(!choice.confirmed())throw Error('请先勾选“我确认变更该工作区的助手权限”。');
      busy=true;
      try {
        const next=await local('/trust',{revision,mode:choice.mode(),confirmed:true});
        if(lib!==scope())return;
        Object.assign(config,next);revision=next.revision;models=next.models;dirty=false;dialog.saved();draw();
        setNotice('已保存：'+trustModes[next.mode].label+'。旧的待确认操作已失效。');
      } finally {busy=false;}
    },'primary');
    const content=header('工作区助手信任',h('p',{},'信任只影响这个工作区的助手工具，不会启动模型、增加预算、允许未验证连接或变更 MCP、主机和项目授权。'),
      choice.panel,h('div',{class:'toolbar'},apply,button('查看操作审计',()=>{if(dialog.mayLeave())return audit();},'secondary')),msg,
      h('h3',{},'单个模型覆盖'),h('p',{class:'muted'},'最小权限下，单项覆盖不能启用写入；降级即时生效。'),row);
    dialog(onboarding?'首次设置：助手信任':'助手信任模式',content);
    dialog.guard({busy:()=>busy,dirty:()=>dirty});
  }

  async function open({lesson=null}={}) {
    if (!available()) throw Error('工作区管理只在已登录的本机资料库可用。');
    const lib=scope(), initial=await request(route);
    if(lib!==scope())return;
    const allProjects=getProjects();
    const model=h('select',{id:'workbench-model'},option(offlineModel,initial.models[0].label));
    const project=h('select',{id:'workbench-project'},option('','请选择项目'),allProjects.map(x=>option(x.id,x.title)));
    if(allProjects.some(p=>p.id===getProjectId()))project.value=getProjectId();
    else if(allProjects.length===1)project.value=allProjects[0].id;
    const mode=h('select',{id:'workbench-op'},entries(tools).map(([k,v])=>option(k,v.label)));
    if(lesson){
      if(!allProjects.some(p=>p.id===lesson.projectId)||!['search','tasks'].includes(lesson.op))throw Error('合成示例未就绪。');
      project.value=lesson.projectId;mode.value=lesson.op;model.value=offlineModel;
    }
    const workFields=h('div',{class:'workbench-fields'});
    const resultView=h('div',{class:'workbench-results','aria-live':'polite'});
    const info=h('p',{class:'workbench-feedback',role:'status'});
    const prompt=h('textarea',{id:'workbench-prompt',rows:3,maxlength:1600,placeholder:'例如：请给「校验记录」加上「待核查」标签'});
    const agreement=h('input',{type:'checkbox'});
    const promptBlock = h('fieldset',{class:'workbench-prompt-box'},h('legend',{},'让已授权模型拟议操作（可选）'),
      h('label',{for:'workbench-prompt'},'写下你希望执行的单项任务'),prompt,
      h('label',{class:'check'},agreement,'若选外部模型，我允许本次仅发送这里输入的请求。不会自动发送所选资料、搜索结果或历史对话。'),
      button('让模型拟议',()=>work(interpret),'secondary'));
    let inputs={},busy=false,dirty=false,pending=null,generation=0;

    async function work(task) {
      if(busy||lib!==scope())return;
      busy=true;
      try {return await task();}
      finally {busy=false;}
    }
    function draw(suggestion) {
      if(suggestion)mode.value=suggestion.op;
      inputs={};
      workFields.replaceChildren(...tools[mode.value].inputs.map(k=>{
        const spec=fields[k];
        if(k==='state'){
          const sel=h('select',{'aria-label':spec.label},option('','不变'),entries(taskStates).map(([v,l])=>option(v,l)));
          sel.value=suggestion?.[k] || '';
          inputs[k]=sel;
          return h('label',{class:'field'},h('span',{},spec.label),sel);
        }
        const row=field(spec.label,suggestion?.[k]||'',k==='text'?'textarea':'input');
        row.input.maxLength=spec.limit;
        if(k==='text' && ['update','taskUpdate'].includes(mode.value))row.input.placeholder='不输入则保留原文';
        inputs[k]=row.input;
        return row.el;
      }));
      project.disabled=mode.value==='project';
      if(mode.value==='project')model.value=offlineModel;
    }
    async function getModels() {
      const here=++generation, selected=model.value;
      const state=project.value?await request(route+'?projectId='+encodeURIComponent(project.value)):initial;
      if(generation!==here||lib!==scope())return;
      model.replaceChildren(...state.models.filter(m=>m.id===offlineModel || project.value && m.available).map(m=>
        option(m.id,m.label+' · '+asLevel[m.effective])));
      if([...model.options].some(o=>o.value===selected))model.value=selected;
    }
    async function cancel() {
      if(!pending)return;
      const target=pending;pending=null;
      await local('/cancel',{planId:target}).catch(e=>{ if(e.code!=='WORKBENCH_PLAN')throw e; });
    }
    function display(res) {
      resultView.replaceChildren();
      if(res.item) {
        const r=res.item;
        resultView.append(h('article',{class:'workbench-result'},h('strong',{},r.title),
          h('small',{class:'muted'},r.kind==='task'?(r.archived?'已归档':taskStates[r.state] || r.state):
            '第 '+r.revision+' 版 · '+(r.lifecycle==='archived'?'已归档':'保存在工作区')),
          r.text===undefined?null:h('pre',{},r.text),r.truncated?h('p',{class:'muted'},'只显示正文前 4000 字。'):null));
      }
      if(res.items)resultView.append(res.items.length?h('ul',{class:'workbench-log'},res.items.map(r=>
        h('li',{},h('strong',{},r.title),h('span',{class:'muted'},r.archived || r.lifecycle==='archived'?'已归档':''),
          h('code',{},r.id),button('复制到目标栏',()=>{
            const copy=model.value, source=project.value;
            if (!inputs.target) { mode.value=r.kind==='task'?'taskUpdate':'read';draw(); model.value=copy;project.value=source; }
            inputs.target.value=r.id;dirty=true;inputs.target.focus();
          },'quiet')))):h('p',{},'没有找到符合条件的条目。'));
    }
    async function runTool() {
      await cancel();
      const op=mode.value, tool={op};
      for(const [k,input] of entries(inputs))if(input.value.trim())tool[k]=input.value;
      const res=await local('/prepare',{projectId:op==='project'?null:project.value || null, modelId:model.value, tool});
      if(lib!==scope())return;
      if(!res.planId){
        dirty=false;dialog.saved();display(res);info.textContent='读取完成，未修改工作区。';return;
      }
      const planId=res.planId;pending=planId;
      dirty=true;info.textContent='操作已列出，尚未写入。';
      const card=h('section',{class:'workbench-confirm',role:'region','aria-label':'待确认的工作区操作'},
        h('h3',{},tools[res.op].label),h('p',{},'项目：'+res.projectTitle),
        res.target?h('p',{},'目标：'+res.target.title+(res.target.revision?' · 第 '+res.target.revision+' 版':'')):null,
        ...entries(res.fields).filter(([k,v])=>k!=='op'&&k!=='target'&&v).map(([k,v])=>h('div',{},h('strong',{},fields[k].label),h('pre',{},v))),
        h('p',{class:'muted'},'确认只应用这个操作。预览 5 分钟有效；权限变化会撤销。'),
        h('div',{class:'toolbar'},button('确认执行',()=>work(async()=>{
          if(planId!==pending)throw Error('请重新生成预览。');
          const result=await local('/confirm',{planId,confirmed:true});
          if(lib!==scope())return;
          pending=null;dirty=false;dialog.saved();display(result);info.textContent='执行完成。已记录到助手操作审计。';
          resultView.scrollIntoView({block:'end',behavior:'instant'});
          await refreshLibrary?.(result);
        }),'primary'),button('取消预览',()=>work(async()=>{
          await cancel();dirty=false;dialog.saved();resultView.replaceChildren();info.textContent='已取消，未修改工作区。';
        }),'secondary')));
      resultView.replaceChildren(card);
      card.scrollIntoView({block:'end',behavior:'instant'});
      card.querySelector('button:last-child')?.focus({preventScroll:true});
    }
    async function interpret() {
      if (model.value===offlineModel) throw Error('请选有项目授权的模型，或者直接用下方工具；无模型费工具不发送任何内容。');
      await cancel();
      const value=prompt.value.trim();
      if(!value)throw Error('请填写要模型拟议的单项操作。');
      info.textContent='正在生成建议，未读取或修改资料。';
      try {
        const {suggestion}=await local('/interpret',{projectId:project.value,modelId:model.value,prompt:value,
          consent:agreement.checked,requestId:crypto.randomUUID()},195000);
        if(lib!==scope())return;
        draw(suggestion);resultView.replaceChildren();dirty=true;
        info.textContent='模型仅填写了下方草案。请核对后点“预览 / 读取”。';
      } catch(error) { info.textContent='没有执行工作区操作。';throw error; }
      finally {agreement.checked=false;}
    }
    project.addEventListener('change',()=>run(()=>work(async()=>{await cancel();resultView.replaceChildren();await getModels();})));
    model.addEventListener('change',()=>run(()=>work(async()=>{await cancel();resultView.replaceChildren();agreement.checked=false;})));
    mode.addEventListener('change',()=>run(()=>work(async()=>{await cancel();draw();resultView.replaceChildren();})));
    workFields.addEventListener('input',()=>{dirty=true; if(pending)run(()=>work(async()=>{await cancel();resultView.replaceChildren();}));});
    prompt.addEventListener('input',()=>{dirty=true;});
    draw();
    dialog('让 AI 管理工作区',header('工作区工具',
      h('p',{},'先选择一个项目。读取只在本机显示。所有修改都会先展示内容，再由你确认。'),
      h('div',{class:'toolbar'},button('信任设置',()=>{if(dialog.mayLeave())return work(async()=>{await cancel();return trust();});},'secondary'),
        button('操作审计',()=>{if(dialog.mayLeave())return work(async()=>{await cancel();return audit();});},'secondary')),
      h('div',{class:'workbench-selects'},h('label',{for:'workbench-project'},'工作区项目',project),
        h('label',{for:'workbench-model'},'工具或模型',model)),
      promptBlock,
      h('label',{for:'workbench-op',class:'workbench-operation'},'操作',mode),workFields,
      (() => {const b=button('预览 / 读取',()=>work(runTool),'primary');b.id='welcome-workbench-submit';return b;})(),info,resultView));
    dialog.guard({busy:()=>busy,dirty:()=>dirty, protected:false});
    await work(getModels);
  }
  return { open, trust };
}
