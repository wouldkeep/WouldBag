import { dialogPage } from './navigation-history.mjs';
import { credentialGroups, models } from './credential-templates.mjs';

export function installCredentialForms({h,field,selectField,button,dialog,call},back){
  const choices=names=>Object.fromEntries(names.map(name=>[name,name]));
  const custom='__custom__';
  const more='自定义…';
  const titles=items=>Object.fromEntries(Object.entries(items).map(([id,item])=>[id,item.title]));
  function clearOnLeave(control,clear){
    const modal=control.closest('dialog');
    if(!modal)return;
    const cleanup=()=>{
      clear();
      modal.removeEventListener('close',cleanup);
      modal.removeEventListener('wouldbag-dialog-change',cleanup);
    };
    modal.addEventListener('close',cleanup);modal.addEventListener('wouldbag-dialog-change',cleanup);
  }

  function secretField(name,multiline=false){
    const input=field(name,'',multiline?'textarea':'input');
    if(!multiline)input.input.type='password';
    input.input.autocomplete='off';
    input.input.spellcheck=false;
    return input;
  }

  function modelForm(){
    const label=field('密钥名称'), provider=selectField('服务',titles(models),'openai');
    const endpoint=field('兼容接口 HTTPS 地址'), model=field('自定义模型 ID');
    const token=secretField('API Key');
    const preset=selectField('模型',{},'');
    function toggle(){model.el.hidden=preset.input.value!==custom;}
    function update(){
      const options={...choices(models[provider.input.value].presets),[custom]:more};
      const select=selectField('',options,Object.keys(options)[0]).input;
      const defaultModel=select.value;
      preset.input.replaceChildren(...Array.from(select.children));
      preset.input.value=defaultModel;
      endpoint.el.hidden=provider.input.value!=='compatible';
      toggle();
    }
    provider.input.onchange=update;preset.input.onchange=toggle;update();
    const save=button('保存模型密钥',async()=>{
      save.disabled=true;
      try{
        await call('vault.add',{label:label.input.value,provider:provider.input.value,endpoint:endpoint.input.value,
          model:preset.input.value===custom?model.input.value.trim():preset.input.value,secret:token.input.value.trim()});
        token.input.value='';await back();
      }finally{save.disabled=false;}
    },'primary');
    dialog('添加模型 API 密钥',label.el,provider.el,endpoint.el,preset.el,model.el,token.el,save);
    clearOnLeave(save,()=>{token.input.value='';});
  }

  function storedForm(category){
    const group=credentialGroups[category];
    const templates=Object.keys(group.templates);
    const label=field('凭据名称'), template=selectField('凭据类型',{...choices(templates),[custom]:more},templates[0]);
    const typeName=field('自定义类型名称'), rows=h('div',{});let entries=[];
    function append(name='',extra=false){
      if(entries.length>=32)throw Error('每项最多 32 个字段。');
      const optional=name.endsWith('?');
      const caption=optional?name.slice(0,-1):name;
      const nameField=extra?field('自定义字段名'):null;
      const multiline=extra||/PEM|SSH 私钥|JSON|证书链|多行/.test(caption);
      const value=secretField(extra?'字段值':caption+(optional?'（选填）':''),multiline);
      const row=h('div',{});const item={nameField,caption,value,optional,extra};
      if(nameField)row.append(nameField.el);
      row.append(value.el);
      if(extra)row.append(button('移除此字段',()=>{entries=entries.filter(entry=>entry!==item);row.remove();},'quiet'));
      entries.push(item);rows.append(row);
    }
    function update(){
      rows.replaceChildren();entries=[];
      const isCustom=template.input.value===custom;typeName.el.hidden=!isCustom;
      if(isCustom)append('',true);else for(const name of group.templates[template.input.value])append(name);
    }
    template.input.onchange=update;update();
    const save=button('加密保存',async()=>{
      const fields=entries.map(({caption,value,nameField,optional})=>({name:nameField?nameField.input.value.trim():caption,value:value.input.value,optional}))
        .filter(row=>!row.optional||row.value!=='').map(({name,value})=>({name,value}));
      save.disabled=true;
      try{
        await call('vault.credential.save',{label:label.input.value,category,template:template.input.value===custom?typeName.input.value:template.input.value,fields});
        for(const row of entries)row.value.input.value='';
        await back();
      }finally{save.disabled=false;}
    },'primary');
    dialog('添加'+group.title+'凭据',h('p',{class:'muted'},'仅保存在本机密钥库，可在这里查看。'),label.el,template.el,typeName.el,rows,
      button('增加自定义字段',()=>append('',true),'secondary'),save);
    clearOnLeave(save,()=>{for(const row of entries)row.value.input.value='';});
  }

  function add(){
    const category=selectField('凭据用途',{model:'调用模型 API',...titles(credentialGroups)},'model');
    dialogPage(dialog, 'add-credential', '添加密钥或凭据', add,category.el,button('下一步',()=>category.input.value==='model'?modelForm():storedForm(category.input.value),'primary'));
  }

  function details(entry){
    const remove=()=>(dialog.protected ?? dialog)('移除凭据',h('p',{},'移除「'+entry.label+'」及其保存的所有字段？'),
      button('确认移除',async()=>{await call('vault.credential.remove',{id:entry.id});await back();},'primary'),
      button('取消',()=>details(entry),'quiet'));
    const reveal=button('在本机显示字段',async()=>{
      reveal.disabled=true;
      const modal=reveal.closest('dialog');
      try{
        const {fields}=await call('vault.credential.read',{id:entry.id});
        if(!reveal.isConnected||!modal?.open)return;
        const controls=fields.map(({name,value})=>{
          const view=field(name,value,'textarea');view.input.readOnly=true;view.input.spellcheck=false;return view;
        });
        dialog(entry.label,...controls.map(view=>view.el),button('隐藏字段',()=>details(entry),'secondary'));
        clearOnLeave(controls[0].input,()=>{for(const view of controls)view.input.value='';});
      }finally{reveal.disabled=false;}
    },'secondary');
    dialogPage(dialog, 'credential:'+entry.id, entry.label, () => details(entry),h('p',{},credentialGroups[entry.category].title+' · '+entry.template),
      entry.projectId?h('p',{},'关联项目 '+(entry.projectTitle||entry.projectId)+' · 创建者 '+entry.agentId):null,
      h('p',{class:'muted'},'仅在本机查看。'),reveal,
      button('返回密钥库',back,'quiet'),button('移除此凭据…',remove,'quiet'));
  }
  return {add,details};
}
