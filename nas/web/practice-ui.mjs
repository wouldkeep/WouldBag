import { isPracticeDownloadName, practiceFile, practiceSteps } from './practice-model.mjs';

export function installPractice({h,button,field,dialog,request,available,scope,showRecord}) {
 const has=k=>Boolean(k);
 const info=(word)=>h('p',{class:'muted'},word);
 const row=(label,value)=>h('li',{},h('strong',{},label+'：'),value);
 const phases=['project','import','search','note','done'];
 const exampleBytes=new TextEncoder().encode(practiceFile.text);
 const hex=buffer=>[...new Uint8Array(buffer)].map(b=>b.toString(16).padStart(2,'0')).join('');
 async function digest(bytes){return hex(await crypto.subtle.digest('SHA-256',bytes));}
 function send(path,body){return request(path,body?{method:'POST',data:body}:undefined);}

 async function open() {
  if(!available())throw Error('这个入门练习只在本机试用库中提供。');
  const current=scope();
  const path='/welcome/practice';
  let result=await send(path),dirty=false,busy=false,sequence=0;
  if(current!==scope()||!available())return;
  const area=h('section',{class:'practice-body','aria-label':'入门动手练习步骤'});
  const main=h('div',{class:'practice-shell'},area);
  function focused(){return area.isConnected&&scope()===current&&available();}
  function redraw(){
   if(!focused())return;
   dirty=false;dialog.saved();
   const n=++sequence,step=result.step,index=phases.indexOf(step);
   const status=h('p',{class:'practice-status',role:'status','aria-live':'polite'});
   const announce=(s,error=false)=>{status.classList.toggle('error',error);status.textContent=s;};
   const editable=(name,value='',kind='input',max=100)=>{
    const f=field(name,value,kind);f.input.maxLength=max;
    f.input.addEventListener('input',()=>dirty=true);
    return f;
   };
   function control(label,operation,{tone='primary'}={}){
    const b=button(label,async()=>{
     if(busy||!focused()||n!==sequence)return;
     busy=true;b.disabled=true;
     try {
      const payload=await operation();
      if(!payload||!focused()||n!==sequence)return;
      const next=await send(path,payload);
      if(!focused()||n!==sequence)return;
      if(payload.step==='search'&&next.match===false){announce('这个项目未搜到该练习文件。试试输入「'+practiceFile.keyword+'」。',true);return;}
      result=next;dirty=false;dialog.saved();redraw();
     }catch(error){if(focused()&&n===sequence)announce(error?.message||'这一步没有完成，请重试。',true);}
     finally{busy=false;b.disabled=false;}
    },tone);
    return b;
   }
   const desc=info('以下是实际保存，不是教程模拟。只写入这份本机试用库里的专用练习项目；退出不删除已经保存的步骤。请勿输入个人或真实研究资料。');
   const progress=h('ol',{class:'practice-steps','aria-label':'练习进度'},practiceSteps.map((name,i)=>h('li',{
    ...(i===index?{'aria-current':'step'}:{}),...(index>i?{'data-complete':'true'}:{}),
   },(index>i?'已完成 · ':'')+name)));
   const receipts=h('ul',{class:'practice-receipts','aria-label':'保存回执'},
    has(result.project)?row('项目已创建',result.project.title):null,
    has(result.resource)?row('文件已导入',result.resource.title):null,
    result.found?row('已在练习项目搜到资料',result.resource.title):null,
    has(result.note)?row('关联笔记已保存',result.note.title+' · 第 '+result.note.revision+' 版'):null);
   const form=h('div',{class:'practice-stage'});
   const mark=h('h3',{tabindex:'-1'},index>=0&&index<4?'第 '+(index+1)+' 步：'+practiceSteps[index]:
      step==='done'?'练习完成，已保存到本机':'练习暂不可用');
   if(step==='unavailable')form.append(info('练习项目、资料或笔记已移除、归档或改变归属。系统不会替你恢复、迁移或重复建立记录。可关闭并继续正常使用。'));
   if(step==='project'){
    const title=editable('标题'),body=editable('正文','','textarea',1200);
    title.input.placeholder='例如：我的第一次 WouldBag 练习';
    body.input.placeholder='例如：练习整理一份合成观察记录。';
    form.append(info('给你的练习项目写一个标题，把项目目标填在正文里。只有点击下方按钮才保存。'),
      title.el,body.el,control('创建我的练习项目',()=>({step:'project',title:title.input.value,body:body.input.value})));
   } else if(step==='import'){
    const source=h('input',{type:'file',accept:'.txt,text/plain','aria-label':'选择合成练习文件','data-transient':''});
    const selected=h('p',{class:'muted','aria-live':'polite'},'还没有选择文件。');
    source.addEventListener('change',()=>{
      announce('');
      const file=source.files[0];dirty=!!file;
      selected.textContent=!file?'还没有选择文件。':isPracticeDownloadName(file.name)?'已选择：'+file.name:
        '所选文件不是这项练习的原名或自动编号副本。';
    });
    const dl=button('下载合成练习文件',()=>{
     const link=h('a',{href:URL.createObjectURL(new Blob([exampleBytes],{type:'text/plain;charset=UTF-8'})),download:practiceFile.name});
     document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(link.href),1500);
     announce('请等下载完成，再从「下载」文件夹（或你选的保存位置）找到练习文件。若浏览器加了编号，直接选择，不用改名。');
    },'secondary');
    form.append(info('先下载并等它保存到本机，再选择文件。重复下载时，Windows 或浏览器可能在文件名后加编号；如 wouldbag-practice (1).txt、wouldbag-practice (2).txt。任选未修改的一份，不用改名。请勿选择私人文件。'),
      h('div',{class:'wb-header-actions'},dl,h('code',{class:'practice-download-name'},practiceFile.name)),
      h('label',{class:'field'},h('span',{},'选择合成练习文件'),source),selected,
      control('确认导入到练习项目',async()=>{
       const file=source.files[0];
       if(!file)throw Error('先点「下载合成练习文件」，等下载完成，再点击「选择文件」。');
       if(!isPracticeDownloadName(file.name))
        throw Error('请选择 wouldbag-practice.txt 或自动编号副本（如 wouldbag-practice (1).txt），不用改名。没有导入。');
       if(file.size!==exampleBytes.byteLength)
        throw Error('文件还在下载、只是占位，或大小不对。请重新下载，等文件完整保存到本机再选。没有导入。');
       let bytes;
       try{bytes=await file.arrayBuffer();}
       catch {throw Error('无法读取完整文件。请等下载完成并保存到本机，不要选仅占位的文件。没有导入。');}
       if(bytes.byteLength!==exampleBytes.byteLength)
        throw Error('没有读到完整文件。请重新下载后再选。没有导入。');
       const actual=await digest(bytes);
       if(actual!==await digest(exampleBytes))
        throw Error('文件内容和原练习文件不同。请重新下载，任选原名或自动编号的未修改副本。没有导入。');
       // The name is canonicalized only after validation. The backend still
       // requires its original exact fixed filename and checks the digest.
       return {step:'import',name:practiceFile.name,digest:actual};
      }));
   } else if(step==='search'){
    const query=editable('搜索词','', 'input',120);query.input.placeholder=practiceFile.keyword;
    form.append(info('搜索范围只限已创建的这个练习项目。可试「'+practiceFile.keyword+'」，找到后才进入写笔记。'),query.el,
      control('在练习项目中搜索',()=>({step:'search',query:query.input.value})));
   } else if(step==='note'){
    const title=editable('笔记标题'),body=editable('正文','','textarea',2400);
    body.input.placeholder='例如：记下虚构读数，下次复核它。';
    form.append(info('此笔记会关联回你刚搜到的练习资料，不会链接到其他项目或覆盖已有笔记。'),
      title.el,body.el,control('保存这条关联笔记',()=>({step:'note',title:title.input.value,body:body.input.value})));
   } else if(step==='done'){
    const open=(label,record)=>button(label,async()=>{
     if(!focused())return;
     document.querySelector('#dialog').close();
     await showRecord(result.project.id,record.id);
    },'secondary');
    form.append(info('项目、资料和笔记是三条真正的本机记录。笔记来源固定到这份练习资料的一个版本。再次打开此页面只会查看回执，不会重复保存。'),
      h('div',{class:'wb-header-actions'},open('在工作台查看练习项目',result.project),open('查看已保存的关联笔记',result.note)));
   }
   const close=button('关闭练习',()=>{
    if(dialog.mayLeave?.()===false)return;
    document.querySelector('#dialog').close();
   },'secondary');
   area.replaceChildren(desc,progress,mark,receipts,form,status,close);
   mark.focus({preventScroll:true});
  }
  dialog('入门动手练习',main);
  dialog.guard({dirty:()=>dirty,busy:()=>busy});
  redraw();
 }
 return {open};
}
