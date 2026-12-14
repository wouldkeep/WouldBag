import { renderMarkdown } from './markdown-preview.mjs';
import { copyMarkdownText } from './markdown-copy.mjs';
import { paperInstructions, paperQuestion } from './paper-question.mjs';
import { paperPreferences, paperServices } from './ai-settings-ui.mjs';

const vendor = './importer/vendor/pdfjs-6.4.299/';
const maximum = 64 * 1024 * 1024;
const maxPagePixels = 12_000_000;
let resources;

async function pdfEngine() {
  resources??=new Promise((resolve,reject)=>{
    if(window.WouldBagPDFResources){resolve();return;}
    const script=document.createElement('script');
    script.src=vendor+'pdf-resources.js';
    script.onload=resolve;
    script.onerror=()=>reject(Error('本机 PDF 字体与编码资源无法加载。'));
    document.head.append(script);
  }).catch(error=>{resources=null;throw error;});
  await resources;
  return import(vendor+'pdf.min.mjs');
}

class OfflinePDFResource {
  async fetch({kind,filename}) {
    const bucket=window.WouldBagPDFResources?.[kind];
    const content=bucket&&Object.hasOwn(bucket,filename)?bucket[filename]:null;
    if(typeof content!=='string')throw Error('缺少 PDF 所需的本地字体或编码。');
    return Uint8Array.from(atob(content),c=>c.charCodeAt(0));
  }
}

const pageModeKey = 'wouldbag-paper-reading-mode';

export function installPaperReader({h,button,dialog,field,notice,invoke,readAsset,native,historyStore,request,openNote,canWrite,chatGpt,openAiSettings}) {
  const call=(operation,args)=>invoke('local_workspace',{operation,args});

  function section(record,hash,isCurrent,linkedNote,initialPage) {
    const viewportArea=h('div',{class:'paper-pages'});
    const info=h('p',{class:'muted',role:'status'},'正在读取 PDF 原件…');
    const selectionStatus=h('p',{class:'muted'},'可在页面原文中划选文字。');
    const pageInput=h('input',{type:'number',min:1,value:1,'aria-label':'PDF 页码'});
    const previous=button('上一页',()=>show(pageNumber-1),'secondary');
    const next=button('下一页',()=>show(pageNumber+1),'secondary');
    const leftEdge=button('‹',()=>show(pageNumber-1),'paper-page-edge');
    const rightEdge=button('›',()=>show(pageNumber+1),'paper-page-edge');
    leftEdge.setAttribute('aria-label','左侧翻到上一页');rightEdge.setAttribute('aria-label','右侧翻到下一页');
    const readingMode=h('select',{'aria-label':'PDF 阅读模式'},h('option',{value:'paged'},'单页翻页'),h('option',{value:'continuous'},'连续滚动'));
    try{readingMode.value=localStorage.getItem(pageModeKey)==='continuous'?'continuous':'paged';}catch{readingMode.value='paged';}
    const zoom=h('select',{'aria-label':'PDF 缩放'},...[75,100,125,150,175].map(value=>h('option',{value:value/100},value+'%')));
    zoom.prepend(h('option',{value:'fit'},'适合宽度'));
    zoom.value=matchMedia('(max-width:700px)').matches?'fit':'1';
    function scaledPage(page) {
      if (zoom.value !== 'fit') return page.getViewport({scale:Number(zoom.value)});
      const baseWidth=page.getViewport({scale:1}).width;
      const room=Math.max(1,viewportArea.clientWidth-26);
      return page.getViewport({scale:Math.min(1.75,room/baseWidth)});
    }
    const ask=button('就选区问 AI',question,'primary');
    ask.onmousedown=event=>{if(event.button===0)event.preventDefault();};
    const aiToggle=button('AI 问答',()=>showSide(side.hidden),'secondary');
    const backButton=button('← 返回',()=>leaveFullscreen(),'quiet history-back');
    backButton.hidden=true;
    const fullButton=button('全屏阅读',()=>fullscreen?leaveFullscreen():enterFullscreen(),'secondary');
    const links=h('div',{class:'paper-controls'});
    const side=h('aside',{class:'paper-sidebar','aria-label':'论文 AI 问答'});
    const composer=h('div',{class:'paper-composer'});
    const selectedQuote=h('blockquote',{class:'paper-selection'},'请先在正文划选文字。');
    const query=field('问题','解释选段的含义，并指出它依赖的条件。','textarea');query.input.maxLength=1200;
    const neighbors=h('input',{type:'checkbox'});neighbors.checked=true;
    const askStatus=h('p',{class:'muted',role:'status'});
    const saveStatus=h('p',{class:'muted',role:'status'});
    const send=button('发送问题',askQuestion,'primary');
    const openChat=button('复制问题并打开普通聊天',copyQuestionToChat,'secondary');
    const pasted=field('粘贴 ChatGPT 回复','','textarea');
    pasted.input.maxLength=12000;
    const pasteArea=h('div', { class: 'paper-pasted-reply' }, pasted.el, button('保存这条回复',saveChatReply,'secondary'));
    pasteArea.hidden=true;
    const save=button('保存所选到笔记库',saveReplies,'primary');
    const history=h('div',{class:'paper-history'});
    const count=h('p',{class:'muted'});
    previous.disabled=next.disabled=leftEdge.disabled=rightEdge.disabled=ask.disabled=send.disabled=openChat.disabled=save.disabled=true;
    const viewingArea=h('div',{class:'paper-viewing-area'},leftEdge,viewportArea,rightEdge);
    const pdfColumn=h('div',{class:'paper-document'},h('div',{class:'paper-page-status'},info,selectionStatus),viewingArea);
    const layout=h('div',{class:'paper-layout'},pdfColumn,side);
    const root=h('section',{class:'paper-reader','aria-label':'PDF 原文阅读'},
      h('header',{class:'paper-header'},backButton,h('h3',{},'PDF 原文'),h('span',{class:'paper-document-title'},record.title),
        h('div',{class:'paper-controls'},previous,pageInput,next,readingMode,zoom,ask,aiToggle,fullButton),links),layout);
    composer.append(selectedQuote,query.el,h('label',{class:'check'},neighbors,'同时发送前后相邻页片段'),
      h('p',{class:'muted'},'发送时会向当前 AI 服务提供选区和选定的上下文。'),
      h('div',{class:'paper-controls'},send,openChat,native()?button('AI 设置',()=>openAiSettings({paper:true}),'secondary'):null),askStatus,pasteArea);
    side.append(h('div',{class:'paper-sidebar-title'},h('h4',{},'AI 问答'),button('收起',()=>showSide(false),'quiet')),
      native()?composer:h('p',{class:'muted'},'可在 Windows 客户端提问。'),
      h('h4',{},'最近回复'),count,history,save,saveStatus);
    showSide(false);
    let pdf,task,worker,disposed=false,pageNumber=1,serial=0,picked=null,slots=[],pendingScroll=0;
    const paints=new Map();
    let fullscreen=false,systemFull=false,placeholder=null,questionSelection=null,asking=false,saving=false,replies=[],historyReady=false;
    let replyHistory=[];
    let browserQuestion=null;
    let vaultAttempt=null;
    const focusBefore=()=>fullButton.focus();
    const cache=historyStore(), historyId=record.id+':'+hash;
    const checked=new Set();
    const session=crypto.randomUUID().replaceAll('-','');
    const live=()=>!disposed&&isCurrent();
    const writable=()=>live()&&historyStore()===cache&&canWrite();
    const notePath='/entries/'+encodeURIComponent(record.id)+'/paper-note';
    let historyWrites=Promise.resolve();
    readLinks();
    const isContinuous=()=>readingMode.value==='continuous';
    function displayMode(){
      viewingArea.classList.toggle('paper-continuous',isContinuous());
      leftEdge.hidden=rightEdge.hidden=isContinuous();
    }
    displayMode();

    function showSide(visible) {
      side.hidden=!visible;
      aiToggle.setAttribute('aria-expanded',String(visible));
      root?.classList.toggle('paper-side-open',visible);
    }

    async function enterFullscreen() {
      if(!live()||fullscreen)return;
      placeholder=document.createComment('paper-reader');root.before(placeholder);document.body.append(root);
      fullscreen=true;root.classList.add('paper-fullscreen');fullButton.hidden=true;backButton.hidden=false;
      backButton.focus({preventScroll:true});
      try{
        if(native()&&document.querySelector('#toggle-fullscreen')?.getAttribute('aria-pressed')!=='true'){
          await invoke('set_reader_fullscreen',{enabled:true});
          if(!fullscreen)await invoke('set_reader_fullscreen',{enabled:false});else systemFull=true;
        }else if(!native()&&!document.fullscreenElement&&document.documentElement.requestFullscreen){
          await document.documentElement.requestFullscreen();
          if(!fullscreen&&document.fullscreenElement)await document.exitFullscreen();else systemFull=fullscreen;
        }
      }catch{ /* The reading view still fills the current window. */ }
    }

    async function leaveFullscreen(systemExited=false) {
      if(!fullscreen)return;
      fullscreen=false;root.classList.remove('paper-fullscreen');fullButton.hidden=false;backButton.hidden=true;
      if(placeholder?.isConnected){placeholder.replaceWith(root);focusBefore();}else root.remove();
      placeholder=null;
      const exit=systemFull&&!systemExited;systemFull=false;
      if(exit&&native())await invoke('set_reader_fullscreen',{enabled:false});
      if(exit&&!native()&&document.fullscreenElement)await document.exitFullscreen();
    }

    const onFullscreenChange=()=>{if(fullscreen&&systemFull&&!native()&&!document.fullscreenElement)leaveFullscreen(true);};
    const exitKey=event=>{
      if(fullscreen&&!event.isComposing&&!event.defaultPrevented&&!document.querySelector('dialog[open],.assistant-panel:not([hidden])')&&
        (event.key==='Escape'||(event.altKey&&event.key==='ArrowLeft'))){
        event.preventDefault();event.stopPropagation();if(!event.repeat)leaveFullscreen().catch(error=>notice(error.message,true));
      }
    };

    function readLinks() {
      const note=linkedNote;
      if(!note||note.deletedAt){links.replaceChildren();return;}
      links.replaceChildren(...[button('打开 AI 笔记',async()=>{await leaveFullscreen();return openNote(note.id);},'secondary'),
        writable()?button(note.preferred?'恢复原论文为默认':'用 AI 笔记作为默认阅读入口',async()=>{
          if(!writable())return;
          const result=await request(notePath,{method:'POST',data:{mode:'prefer',preferred:!note.preferred},key:crypto.randomUUID()});
          linkedNote=result.note;readLinks();
          notice(result.note.preferred?'论文的默认阅读入口已设为 AI 笔记。':'已恢复默认打开原论文。');
        },'quiet'):null].filter(Boolean));
    }

    function persistReply(reply, append=false) {
      if(!cache)return;
      const snapshot={...reply};
      historyWrites=historyWrites.then(()=>cache.update('paper-replies',historyId,value=>{
        const history=Array.isArray(value)?value:[];
        return append?[snapshot,...history.filter(item=>item.id!==snapshot.id)].slice(0,10):
          history.map(item=>item.id===snapshot.id?snapshot:item);
      }))
        .catch(()=>{if(live())saveStatus.textContent='本机回复记录未保存，可以立即导入笔记库。';});
    }

    function refreshSave() {save.disabled=saving||!writable()||!replies.some(reply=>checked.has(reply.id));}

    function renderReplies(openId) {
      count.textContent=replies.length+' / 10 条';
      history.replaceChildren(...replies.map(reply=>{
        const check=h('input',{type:'checkbox','aria-label':'选择回复：'+reply.question});
        check.checked=checked.has(reply.id);
        check.onchange=()=>{if(check.checked)checked.add(reply.id);else checked.delete(reply.id);refreshSave();};
        const text=field('编辑 AI 回复',reply.answer,'textarea');text.input.maxLength=12000;
        text.input.oninput=()=>{reply.answer=text.input.value;persistReply(reply);};
        text.el.hidden=true;
        const answer=h('div',{class:'markdown-body paper-rendered-reply','aria-label':'AI 回复预览'});
        let rendered;
        const refresh=()=>{
          const source=reply.answer;
          if(rendered===source)return;
          rendered=source;
          renderMarkdown(answer,source,undefined,{isCurrent:()=>rendered===source}).catch(()=>{
            if(rendered===source){
              rendered=undefined;
              answer.replaceChildren(h('p',{role:'status',class:'error'},'Markdown 未能渲染'),button('重试渲染',refresh,'quiet'));
            }
          });
        };
        const edit=button('编辑回复',()=>{
          const editing=text.el.hidden;
          text.el.hidden=!editing;answer.hidden=editing;
          edit.textContent=editing?'完成编辑':'编辑回复';
          if(editing)text.input.focus();else refresh();
        },'secondary');
        const copy=button('复制 Markdown',async()=>{await copyMarkdownText(reply.answer);notice('已复制 Markdown');},'quiet');
        const follow=reply.selection?button('继续追问',()=>continueFrom(reply),'secondary'):null;
        const regenerate=reply.selection?button('重新生成',()=>askQuestion({
          selection:{page:reply.page,text:reply.selection},prompt:reply.question,history:reply.history||[],replacement:reply.id
        }),'quiet'):null;
        const details=h('details',{class:'paper-reply'},h('summary',{},reply.question),
          h('p',{class:'muted'},`${reply.provider} · ${reply.model} · 原论文第 ${reply.page} 页`),
          answer,text.el,h('div',{class:'paper-reply-actions'},follow,regenerate,edit,copy,h('label',{class:'check'},check,'保存这一条')),
          h('div',{class:'paper-controls'},...reply.pages.map(n=>button('查看第 '+n+' 页',()=>show(n),'quiet'))));
        details.addEventListener('toggle',()=>{if(details.open)refresh();});
        details.open=reply.id===openId;
        return details;
      }));
      refreshSave();
    }

    async function saveReplies() {
      if(saving||!writable())return;
      const selected=replies.filter(reply=>checked.has(reply.id));
      if(!selected.length)return;
      if(selected.some(reply=>!reply.answer.trim())){saveStatus.textContent='请补全所选回复后保存。';return;}
      saving=true;refreshSave();saveStatus.textContent='正在合并到这篇论文的 AI 笔记…';
      try{
        const {note}=await request(notePath,{method:'POST',key:crypto.randomUUID(),data:{mode:'merge',
          replies:selected.slice().reverse().map(({id,revision,asset,page,selection,question,answer})=>({id,revision,asset,page,selection,question,answer}))}});
        if(!live())return;
        linkedNote=note;readLinks();saveStatus.textContent=`已把 ${selected.length} 条回复保存到同一篇笔记。`;
      }catch(error){if(live())saveStatus.textContent=error.message??String(error);}
      finally{saving=false;if(live())refreshSave();}
    }

    (async()=>{
      try{const loaded=await cache?.get('paper-replies',historyId);if(Array.isArray(loaded))replies=loaded.slice(0,10);}
      catch{saveStatus.textContent='本机历史未能读取。';}
      if(!live())return;
      historyReady=true;renderReplies();send.disabled=openChat.disabled=!native()||!questionSelection;
    })();

    function clearSelection(message=native()?'可在页面原文中划选文字。':'请在 Windows 客户端使用划选问答。') {
      picked=null;ask.disabled=true;
      selectionStatus.textContent=message;
    }
    function capture() {
      if(!live())return;
      const selection=window.getSelection();
      const anchor=selection?.anchorNode;
      const layer=(anchor?.nodeType===Node.ELEMENT_NODE?anchor:anchor?.parentElement)?.closest('.paper-text-layer[data-page]');
      if(!selection?.rangeCount||selection.isCollapsed||!layer||!viewportArea.contains(layer)){
        clearSelection();
        return;
      }
      if(!layer.contains(selection.focusNode)){
        clearSelection('一次只能就同一页的选区提问。');
        return;
      }
      const text=selection.toString().trim();
      if(!text){clearSelection();return;}
      picked={text:text.slice(0,2500),page:Number(layer.dataset.page)};
      selectionStatus.textContent='第 '+picked.page+' 页已选 '+picked.text.length+' 字'+(text.length>2500?'，取前 2500 字':'');
      ask.disabled=!native();
    }

    function setPage(number,remember) {
      if(remember&&pageNumber!==number)cache?.put('paper-position',historyId,number).catch(()=>{});
      pageNumber=number;pageInput.value=number;
      previous.disabled=leftEdge.disabled=number===1;
      next.disabled=rightEdge.disabled=number===pdf.numPages;
      info.textContent='第 '+number+' / '+pdf.numPages+' 页';
    }

    function cancelPaint(slot) {
      const job=paints.get(slot);
      paints.delete(slot);
      job?.drawing?.cancel();job?.layer?.cancel();
      slot.replaceChildren();
    }

    async function paintPage(number,slot) {
      const job={};paints.set(slot,job);
      const current=()=>live()&&paints.get(slot)===job;
      try {
        const page=await pdf.getPage(number);
        if(!current())return;
        const viewport=scaledPage(page);
        if(slot!==viewportArea)measureSlot(slot,estimateHeight(viewport));
        if(viewport.width*viewport.height>maxPagePixels)throw Error('页面尺寸过大，请调低缩放后重试。');
        const canvas=h('canvas',{'aria-label':'第 '+number+' 页 PDF 原文'});
        const density=Math.min(devicePixelRatio||1,Math.sqrt(maxPagePixels/(viewport.width*viewport.height)),2);
        canvas.width=Math.ceil(viewport.width*density);canvas.height=Math.ceil(viewport.height*density);
        const layer=h('div',{class:'textLayer paper-text-layer','data-page':number});
        const frame=h('div',{class:'paper-page'},canvas,layer);
        frame.style.width=viewport.width+'px';frame.style.height=viewport.height+'px';
        frame.style.setProperty('--total-scale-factor',String(viewport.scale*(page.userUnit||1)));
        frame.style.setProperty('--scale-round-x','1px');frame.style.setProperty('--scale-round-y','1px');
        slot.replaceChildren(frame);
        const engine=await pdfEngine();
        if(!current())return;
        job.drawing=page.render({canvasContext:canvas.getContext('2d'),viewport,
          transform:density===1?null:[density,0,0,density,0,0]});
        job.layer=new engine.TextLayer({textContentSource:page.streamTextContent(),container:layer,viewport});
        await Promise.all([job.drawing.promise,job.layer.render()]);
        if(current()&&!isContinuous())info.textContent='第 '+number+' / '+pdf.numPages+' 页'+(layer.textContent.trim()?'':' · 此页没有可选的文本层');
      } catch(error){
        if(current()){
          const message='PDF 第 '+number+' 页未能显示。'+(error.message??String(error));
          slot.replaceChildren(h('p',{class:'error',role:'status'},message));
          if(!isContinuous())info.textContent=message;
        }
      }
    }

    function pageAt(y) {
      let lo=0,hi=slots.length-1;
      while(lo<hi){const mid=Math.ceil((lo+hi)/2);if(slots[mid].offsetTop<=y)lo=mid;else hi=mid-1;}
      return lo;
    }

    function estimateHeight(viewport) {
      return viewport.width*viewport.height>maxPagePixels?44:Math.max(40,Math.ceil(viewport.height));
    }

    function measureSlot(slot,height) {
      const value=height+'px';
      if(slot.style.height===value)return;
      // Keep the reading line on its page as estimated heights are replaced.
      const scrollTop=viewportArea.scrollTop;
      const inset=slots[0].offsetTop;
      const anchor=slots[pageAt(scrollTop+inset)];
      const pageOffset=scrollTop+inset-anchor.offsetTop;
      slot.style.height=value;
      const offset=anchor===slot?Math.min(pageOffset,anchor.offsetHeight-1):pageOffset;
      viewportArea.scrollTop=anchor.offsetTop-inset+offset;
      scheduleVisiblePages();
    }

    function refreshVisiblePages() {
      pendingScroll=0;
      if(!isContinuous()||!slots.length||!live())return;
      const top=viewportArea.scrollTop,height=viewportArea.clientHeight;
      const active=pageAt(top+slots[0].offsetTop);
      if(pageNumber!==active+1)setPage(active+1,true);
      // Retain only the visible pages and one neighboring page in either direction.
      const first=Math.max(0,active-1),last=Math.min(slots.length-1,pageAt(top+height)+1);
      for(const slot of paints.keys()){
        const index=Number(slot.dataset.pdfIndex);
        if(index<first||index>last)cancelPaint(slot);
      }
      for(let index=first;index<=last;index++)if(!paints.has(slots[index]))paintPage(index+1,slots[index]);
    }

    function scheduleVisiblePages() {
      if(isContinuous()&&!pendingScroll)pendingScroll=requestAnimationFrame(refreshVisiblePages);
    }

    function clearPages() {
      if(pendingScroll)cancelAnimationFrame(pendingScroll);
      pendingScroll=0;
      for(const slot of paints.keys())cancelPaint(slot);
      slots=[];viewportArea.replaceChildren();
    }

    async function changeMode(number) {
      const seq=++serial;
      clearPages();clearSelection();displayMode();
      if(!pdf||!live())return;
      if(!isContinuous())return show(number,false);
      const page=await pdf.getPage(number);
      if(seq!==serial||!live())return;
      const estimate=estimateHeight(scaledPage(page));
      const fragment=document.createDocumentFragment();
      slots=Array.from({length:pdf.numPages},(_,index)=>{
        const slot=h('div',{class:'paper-scroll-slot','data-pdf-index':index,'aria-label':'PDF 第 '+(index+1)+' 页'});
        slot.style.height=estimate+'px';fragment.append(slot);return slot;
      });
      viewportArea.append(fragment);show(number,false);
    }

    function show(number,remember=true) {
      if(!pdf||!live())return;
      if(!Number.isInteger(number)||number<1||number>pdf.numPages){pageInput.value=pageNumber;return;}
      clearSelection();setPage(number,remember);
      if(isContinuous()){
        if(!slots.length)return changeMode(number);
        viewportArea.scrollTop=slots[number-1].offsetTop-slots[0].offsetTop;
        if(pendingScroll)cancelAnimationFrame(pendingScroll);
        refreshVisiblePages();return;
      }
      cancelPaint(viewportArea);viewportArea.scrollTop=0;
      info.textContent='正在显示第 '+number+' / '+pdf.numPages+' 页…';
      return paintPage(number,viewportArea);
    }

    function question() {
      if(!picked||!live()||!native())return;
      questionSelection={...picked};
      replyHistory=[];
      selectedQuote.textContent='第 '+picked.page+' 页 · '+picked.text;
      showSide(true);send.disabled=openChat.disabled=asking||!historyReady;
      query.input.focus();
    }

    function continueFrom(reply) {
      if(!live()||asking)return;
      questionSelection={page:reply.page,text:reply.selection};
      replyHistory=[...(reply.history||[]),{question:reply.question,answer:reply.answer}].slice(-3)
        .map(({question,answer})=>({question:question.slice(0,700),answer:answer.slice(0,1100)}));
      selectedQuote.textContent='追问第 '+reply.page+' 页 · '+reply.selection;
      query.input.value='';
      showSide(true);send.disabled=openChat.disabled=!historyReady;
      query.input.focus();
    }

    async function collectQuestion(selection, question, history) {
      const pages=[];
      const start=neighbors.checked?Math.max(1,selection.page-1):selection.page;
      const end=neighbors.checked?Math.min(pdf.numPages,selection.page+1):selection.page;
      for(let n=start;n<=end;n++){
        const p=await pdf.getPage(n);
        const text=(await p.getTextContent()).items.filter(item=>typeof item.str==='string').map(item=>item.str+(item.hasEOL?'\n':' ')).join('').trim();
        const match=text.toLowerCase().indexOf(selection.text.slice(0,85).replaceAll('\n',' ').toLowerCase());
        const offset=n===selection.page&&match>=0?Math.max(0,match-850):n<selection.page?Math.max(0,text.length-3000):0;
        pages.push({page:n,text:text.slice(offset,offset+3000)});
      }
      if(!live())throw Error('原论文已关闭。');
      return { document:record.title, question, selected:selection.text, page:selection.page, pages, history };
    }

    function keepReply(input, answer, provider, model, pages, replacement) {
      const refs=[...new Set([...answer.matchAll(/\[第\s*(\d+)\s*页\]/g)].map(m=>Number(m[1])))].filter(n=>pages.includes(n));
      const reply={id:replacement||crypto.randomUUID(),revision:record.revision,asset:hash,page:input.page,selection:input.selected,
        question:input.question,answer,provider,model,pages:refs,history:input.history};
      replies=replacement?replies.map(item=>item.id===replacement?reply:item):[reply,...replies].slice(0,10);
      persistReply(reply,!replacement);
      if(!live())return;
      const kept=new Set(replies.map(item=>item.id));for(const id of checked)if(!kept.has(id))checked.delete(id);
      checked.add(reply.id);renderReplies(reply.id);askStatus.textContent='回复已保存，可以编辑或放入笔记库。';
    }

    async function withQuestion(work,{selection=questionSelection,prompt=query.input.value.trim(),history=replyHistory}={}) {
      if(!selection||!historyReady||!live()||asking)return;
      if(!prompt){askStatus.textContent='请填写问题。';return;}
      asking=true;send.disabled=openChat.disabled=true;askStatus.textContent='正在整理选区上下文…';
      try {
        if(record.privacy==='restricted')throw Error('受限论文不能发送给外部模型。');
        await work(await collectQuestion(selection, prompt, history));
      }
      catch(error){if(live())askStatus.textContent=error.message??String(error);}
      finally{asking=false;if(live())send.disabled=openChat.disabled=!questionSelection;}
    }

    function askQuestion(options={}) {
      return withQuestion(async input => {
        const prefs=paperPreferences(native()), target=paperServices[prefs.provider];
        const model=prefs.models[prefs.provider]||target.model;
        askStatus.textContent='已向 '+target.title+' 提交第 '+input.pages.map(p=>p.page).join('、')+' 页文本片段，正在等待回答…';
        if (prefs.provider === 'chatgpt') {
          const { prompt, pageNumbers } = paperQuestion(input);
          const result = await chatGpt.call('respond', { model, prompt, instructions: paperInstructions });
          keepReply(input, result.answer, target.title, result.model, pageNumbers, options.replacement);
        } else if (prefs.provider === 'vault') {
          const state=await call('settings.get',{});
          if(!live())throw Error('原论文已关闭。');
          const keyId=state.settings.ai.paperVaultKeyId || state.settings.ai.vaultKeyId;
          if(!keyId)throw Error('请先在 AI 设置选择论文问答的密钥库模型。');
          const payload={...input,surface:'paper',keyId};
          const signature=JSON.stringify(payload);
          if(vaultAttempt?.signature!==signature)vaultAttempt={signature,requestId:crypto.randomUUID()};
          const result=await call('vault.settings.ask',{...payload,requestId:vaultAttempt.requestId});
          if(!live())return;
          keepReply(input,result.answer,target.title,result.model,result.pages,options.replacement);
          vaultAttempt=null;
        } else {
          const result=await call('paper.ask',{...input,provider:prefs.provider,model,session});
          keepReply(input, result.answer, target.title, result.model, result.pages, options.replacement);
        }
      },options);
    }

    function copyQuestionToChat() {
      return withQuestion(async input => {
        const { prompt, pageNumbers } = paperQuestion(input);
        await copyMarkdownText(paperInstructions + '\n\n' + prompt);
        browserQuestion = { input, pageNumbers };
        pasteArea.hidden = false;
        askStatus.textContent = '已复制问题和选区。请在普通聊天中粘贴并发送，回答可贴回此处。';
        await chatGpt.call('open-chat');
      });
    }

    function saveChatReply() {
      const answer = pasted.input.value.trim();
      if (!browserQuestion || !answer || !live()) throw Error('请粘贴这次 ChatGPT 回复。');
      keepReply(browserQuestion.input, answer, 'ChatGPT 普通聊天', '网页会话', browserQuestion.pageNumbers);
      pasted.input.value = '';
      pasteArea.hidden = true;
      browserQuestion = null;
    }

    function reflow() {changeMode(pageNumber).catch(error=>{if(live())info.textContent='无法切换阅读布局。'+(error.message??String(error));});}
    // Reflow on a genuine width change, not on every paint of the PDF.
    let lastWidth = 0, resizeFrame = 0;
    const sizeWatch = new ResizeObserver(() => {
      const width = viewportArea.clientWidth;
      if (!width || width === lastWidth) return;
      lastWidth = width;
      if (pdf && zoom.value === 'fit' && live()) {
        cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => { if (pdf && live()) reflow(); });
      }
    });
    sizeWatch.observe(viewportArea);
    pageInput.onchange=()=>show(Number(pageInput.value));zoom.onchange=reflow;
    readingMode.onchange=()=>{try{localStorage.setItem(pageModeKey,readingMode.value);}catch{}reflow();};
    viewportArea.onscroll=scheduleVisiblePages;
    const readerResize=new ResizeObserver(scheduleVisiblePages);
    readerResize.observe(viewportArea);
    document.addEventListener('selectionchange',capture);
    document.addEventListener('fullscreenchange',onFullscreenChange);
    document.addEventListener('keydown',exitKey,true);
    const observer=new MutationObserver(()=>{
      if(root.isConnected&&(!fullscreen||placeholder?.isConnected))return;
      disposed=true;observer.disconnect();document.removeEventListener('selectionchange',capture);
      sizeWatch.disconnect();cancelAnimationFrame(resizeFrame);
      document.removeEventListener('fullscreenchange',onFullscreenChange);document.removeEventListener('keydown',exitKey,true);
      leaveFullscreen().catch(()=>{});
      readerResize.disconnect();clearPages();
      if(task)task.destroy().catch(()=>{}).finally(()=>worker?.terminate());else worker?.terminate();
    });
    queueMicrotask(()=>observer.observe(document.body,{childList:true,subtree:true}));
    (async()=>{
      try{
        const [engine,{blob}]=await Promise.all([pdfEngine(),readAsset(hash,{entryId:record.id,revision:record.revision},{maxBytes:maximum})]);
        if(!live())return;
        const data=new Uint8Array(await blob.arrayBuffer());
        if(!live())return;
        worker=new Worker(new URL(vendor+'pdf.worker.min.mjs',import.meta.url),{type:'module'});
        task=engine.getDocument({data,worker:new engine.PDFWorker({port:worker}),BinaryDataFactory:OfflinePDFResource,
          useWorkerFetch:false,disableFontFace:true,useSystemFonts:false,useWasm:false,enableXfa:false,isEvalSupported:false,
          disableAutoFetch:true,disableStream:true,disableRange:true,maxImageSize:32000000,stopAtErrors:true,verbosity:0});
        task.onPassword=()=>{info.textContent='此 PDF 受密码保护，请使用已授权的未加密副本。';task.destroy().catch(()=>{});};
        pdf=await task.promise;
        if(!live())return;
        pageInput.max=pdf.numPages;
        const validPage=number=>Number.isSafeInteger(number)&&number>0&&number<=pdf.numPages;
        const startPage=validPage(initialPage)?initialPage:await cache?.get('paper-position',historyId).catch(()=>undefined);
        if(live())await changeMode(validPage(startPage)?startPage:1);
      }catch(error){if(live()&&!info.textContent.includes('密码保护'))info.textContent='PDF 原文暂时无法打开。'+(error.message??String(error));}
    })();
    return root;
  }

  return {section};
}
