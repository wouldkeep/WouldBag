import {STUDIO_COLOR_TOKENS} from './appearance-tokens.mjs';
import {APPEARANCE_DEFAULTS,FONT_FAMILIES,normalizeAppearance,appearanceWarnings,mixColor,readableColor,contrastRatio,panelBackgrounds,readableOn,canvasSurface} from './appearance-model.mjs';
import {hexToRgba} from './color-input.mjs';

export function applyAppearance(value=APPEARANCE_DEFAULTS){
 const a=normalizeAppearance(value),root=document.documentElement;
 const safeSurface=color=>readableOn(a.textColor,[color])?color:a.panelColor;
 const surface2=safeSurface(mixColor(a.panelColor,a.textColor,.035)),nav=safeSurface(mixColor(a.panelColor,a.backgroundColor,.5));
 const canvas=canvasSurface(a);
 const baseSurfaces=[a.panelColor,surface2,nav,...canvas.backgrounds,...panelBackgrounds(a,a.pageOpacity),...panelBackgrounds(a,a.topBarOpacity)];
 const accent=['#2b57d1','#9bb5ff',a.textColor].find(color=>readableOn(color,[...baseSurfaces,safeSurface(mixColor(a.panelColor,color,.10))]));
 const accentSoft=safeSurface(mixColor(a.panelColor,accent,.10)),surfaces=[...baseSurfaces,accentSoft];
 const mutedCandidate=mixColor(a.textColor,a.panelColor,.24),muted=readableOn(mutedCandidate,surfaces)?mutedCandidate:a.textColor;
 const danger=['#a23a2f','#ffb5ac',a.textColor].find(color=>readableOn(color,surfaces));
 const vars={'--bg':a.backgroundColor,'--text':a.textColor,'--surface':a.panelColor,'--surface-2':surface2,'--line':mixColor(a.panelColor,a.textColor,.16),'--muted':muted,'--accent':accent,'--accent-soft':accentSoft,'--on-accent':readableColor(accent),'--danger':danger,'--workspace-panel':hexToRgba(a.panelColor,a.pageOpacity/100),'--workspace-topbar':hexToRgba(a.panelColor,a.topBarOpacity/100),'--nav-surface':nav};
 const custom=!!a.backgroundImage||a.shade>0||a.pageOpacity<100||a.topBarOpacity<100||['backgroundColor','panelColor','textColor'].some(k=>a[k].toLowerCase()!==APPEARANCE_DEFAULTS[k]);
 root.style.setProperty('--font',FONT_FAMILIES[a.font]);
 root.style.setProperty('--reader-font-size',a.fontSize+'px');
 for(const [k,v] of Object.entries(vars)){
  if(custom)root.style.setProperty(k,v);
  else root.style.removeProperty(k);
 }
 const shade='linear-gradient(rgba(0,0,0,'+a.shade/100+'),rgba(0,0,0,'+a.shade/100+'))';
 document.body.style.backgroundImage=a.backgroundImage?shade+',url("'+a.backgroundImage+'")':a.shade?shade:'';
 document.body.style.backgroundSize='cover';document.body.style.backgroundPosition='center';document.body.style.backgroundAttachment='fixed';
 document.body.classList.toggle('has-custom-background',!!a.backgroundImage);
 for(const [key,token] of Object.entries(STUDIO_COLOR_TOKENS)){
  const name='--studio-'+key;if(!custom){root.style.removeProperty(name);continue;}
  let c=token.color;if(c.length===4)c='#'+[...c.slice(1)].map(x=>x+x).join('');
  if(c.length!==7)continue;
  const light=(parseInt(c.slice(1,3),16)+parseInt(c.slice(3,5),16)+parseInt(c.slice(5,7),16))/3;
  const mapped=token.role==='ink'?(light>235?'#ffffff':light<100?a.textColor:muted):token.role==='line'?mixColor(a.panelColor,a.textColor,.18):light>235?surface2:light>185?accentSoft:light<100?a.textColor:accent;
  root.style.setProperty(name,mapped);
 }
 if(custom)root.style.setProperty('--workspace-canvas',hexToRgba(canvas.color,canvas.opacity/100));
 else root.style.removeProperty('--workspace-canvas');
 document.body.classList.toggle('appearance-custom-colors',custom);

 if(custom)root.style.colorScheme=contrastRatio('#ffffff',a.panelColor)>contrastRatio('#000000',a.panelColor)?'dark':'light';
 else root.style.removeProperty('color-scheme');
 return a;
}

export function installAppearance({h,button,dialog,notice,load,save}){
 let opened=false;
 async function open(){
  if(opened)return;opened=true;
  let state;try{state=structuredClone(await load());}catch(error){opened=false;throw error;}
  const original=normalizeAppearance(state.appearance);
  let draft={...original},backup=state.appearanceBackup||null,presets=state.appearancePresets||[],imageTask=0,saving=false,closed=false,dirty=false;
  const host=document.querySelector('#dialog');
  const status=h('p',{class:'appearance-status',role:'status','aria-live':'polite'}),preview=h('div',{class:'appearance-sample'},h('span',{class:'sample-tab'},'资料预览'),h('h3',{},'让每一份资料都有来处'),h('p',{},'阅读、整理与引用，在同一张工作台。'),h('span',{class:'sample-meta'},'固定修订 3 / 原件保留'));
  const controls={};
  function color(label,key){
   const picker=h('input',{type:'color','aria-label':label+'选择器',value:draft[key]}),text=h('input',{type:'text',value:draft[key],maxlength:7,spellcheck:'false','aria-label':label+'十六进制',pattern:'#[0-9a-fA-F]{6}'});
   controls[key]={picker,text};
   picker.oninput=()=>{text.value=picker.value;draft[key]=picker.value;update();};
   text.oninput=()=>{draft[key]=text.value;if(/^#[0-9a-f]{6}$/i.test(text.value))picker.value=text.value;update();};
   return h('label',{class:'appearance-color'},h('span',{},label),h('span',{class:'color-inputs'},picker,text));
  }
  const font=h('select',{'aria-label':'正文字体'},...Object.entries({system:'清晰黑体',serif:'书页宋体',mono:'等宽字体'}).map(([value,label])=>h('option',{value},label)));
  const size=h('input',{type:'range',min:12,max:24,step:1,'aria-label':'正文字号'}),sizeValue=h('output',{});
  const opacity=h('input',{type:'range',min:0,max:100,step:1,'aria-label':'面板不透明度'}),opacityValue=h('output',{});
  font.onchange=()=>{draft.font=font.value;update();};size.oninput=()=>{draft.fontSize=Number(size.value);update();};opacity.oninput=()=>{draft.pageOpacity=Number(opacity.value);update();};

  const topOpacity=h('input',{type:'range',min:0,max:100,step:1,'aria-label':'顶栏不透明度'}),topValue=h('output',{});
  const shadeControl=h('input',{type:'range',min:0,max:72,step:1,'aria-label':'背景压暗'}),shadeValue=h('output',{});
  topOpacity.oninput=()=>{draft.topBarOpacity=Number(topOpacity.value);update();};shadeControl.oninput=()=>{draft.shade=Number(shadeControl.value);update();};
  const file=h('input',{type:'file',accept:'image/png,image/jpeg,image/webp,image/avif,image/bmp','aria-label':'选择背景图片'}),imageInfo=h('p',{class:'muted'});
  file.onchange=async()=>{
   const selected=file.files[0],task=++imageTask;if(!selected)return;commit.disabled=true;
   try{
    if(!['image/png','image/jpeg','image/webp','image/avif','image/bmp'].includes(selected.type)||selected.size>2e6)throw Error('请选择 2 MB 以内的 PNG、JPG、WebP、AVIF 或 BMP 图片。');
    const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=()=>reject(Error('图片读取失败，请重新选择。'));r.readAsDataURL(selected);});
    const image=new Image();image.src=data;await image.decode();
    if(image.width*image.height>24000000)throw Error('图片尺寸过大，请缩小至 2400 万像素以内。');
    if(closed||task!==imageTask)return;
    draft.backgroundImage=data;imageInfo.textContent=selected.name;update();
   }catch(error){if(!closed&&task===imageTask){file.value='';status.textContent=error.message;status.classList.add('error');}}finally{if(!closed&&task===imageTask)commit.disabled=saving;}
  };
  const palette=h('div',{class:'appearance-palettes'},...[
   ['纸墨（推荐）',{...APPEARANCE_DEFAULTS,backgroundColor:'#f4f2ee',textColor:'#1a2026',panelColor:'#ffffff'}],
   ['雾蓝',APPEARANCE_DEFAULTS],
   ['苔绿',{...APPEARANCE_DEFAULTS,backgroundColor:'#e4eae1',textColor:'#283f34',panelColor:'#fbfdf9'}],
   ['深松夜研',{...APPEARANCE_DEFAULTS,backgroundColor:'#131619',textColor:'#e8ecf1',panelColor:'#1b2026'}]
  ].map(([label,colors])=>{const b=button(label,()=>{draft={...draft,backgroundColor:colors.backgroundColor,textColor:colors.textColor,panelColor:colors.panelColor};sync();update();},'palette-chip');b.style.setProperty('--chip-bg',colors.backgroundColor);b.style.setProperty('--chip-ink',colors.textColor);return b;}));
  const name=h('input',{type:'text',maxlength:24,placeholder:'例如：晚间阅读','aria-label':'外观方案名称'}),presetList=h('div',{class:'appearance-preset-list'});
  function showPresets(){presetList.replaceChildren(...presets.map((p,i)=>h('div',{class:'preset-row'},button(p.name,()=>{draft=normalizeAppearance(p.appearance);sync();update();}),button('删除',()=>{presets.splice(i,1);showPresets();update();},'quiet'))));}
  const cancel=button('取消',()=>host.close()),commit=button('保存外观',async()=>{
   if(saving)return;saving=true;commit.disabled=true;cancel.disabled=true;host.querySelector('#dialog-close').disabled=true;status.textContent='正在保存外观…';
   try{
    const result=await save({appearance:normalizeAppearance(draft),appearancePresets:presets,appearanceBackup:backup});
    state.appearance=result.appearance;applyAppearance(result.appearance);draft={...result.appearance};dirty=false;
    cleanup(false);host.close();notice('外观已保存，下次打开继续使用。');
   }catch(error){status.textContent='未能保存，预览仍在。'+error.message;status.classList.add('error');}
   finally{saving=false;commit.disabled=false;cancel.disabled=false;host.querySelector('#dialog-close').disabled=false;}
  },'primary');
  const restore=button('恢复重置前外观',()=>{if(!backup)return;draft=normalizeAppearance(backup);sync();update();},'quiet');restore.disabled=!backup;
  const body=h('div',{class:'appearance-editor'},h('p',{class:'appearance-intro'},'调整背景与字体，保留研究工作台布局。修改即时预览，保存后下次继续使用。'),
   h('section',{class:'appearance-section'},h('h3',{},'从一组配色开始'),palette),
   h('section',{class:'appearance-section'},h('h3',{},'颜色'),h('div',{class:'appearance-colors'},color('背景','backgroundColor'),color('文字','textColor'),color('面板','panelColor')),status,button('恢复清晰配色',()=>{draft={...draft,...APPEARANCE_DEFAULTS,backgroundImage:draft.backgroundImage,font:draft.font,fontSize:draft.fontSize};sync();update();},'quiet')),
   h('section',{class:'appearance-section'},h('h3',{},'字体与阅读'),h('label',{class:'field'},'正文字体',font),h('label',{class:'range-field'},h('span',{},'正文字号 ',sizeValue),size),preview),
   h('section',{class:'appearance-section'},h('h3',{},'背景图片'),h('p',{class:'muted'},'本机 PNG / JPG / WebP / AVIF / BMP，最多 2 MB。只保存在当前设备，不上传图片。'),file,imageInfo,button('移除背景图片',()=>{++imageTask;commit.disabled=saving;draft.backgroundImage='';file.value='';imageInfo.textContent='';update();},'quiet'),h('label',{class:'range-field'},h('span',{},'背景压暗 ',shadeValue),shadeControl),h('label',{class:'range-field'},h('span',{},'面板不透明度 ',opacityValue),opacity),h('label',{class:'range-field'},h('span',{},'顶栏不透明度 ',topValue),topOpacity)),
   h('section',{class:'appearance-section'},h('h3',{},'保存一套方案'),h('div',{class:'preset-name'},name,button('暂存为方案',()=>{const value=name.value.trim();if(!value){name.focus();status.textContent='请填写方案名称。';return;}const p={name:value,appearance:normalizeAppearance(draft)},i=presets.findIndex(x=>x.name===value);if(i<0&&presets.length>=24){status.textContent='最多保存 24 套方案，请先删除一套。';return;}if(i>=0)presets[i]=p;else presets.push(p);name.value='';showPresets();update();status.textContent='方案已暂存，点击“保存外观”后保留。';})),presetList),
   h('div',{class:'appearance-reset'},button('重置外观',()=>{if(JSON.stringify(normalizeAppearance(draft))!==JSON.stringify(APPEARANCE_DEFAULTS))backup=normalizeAppearance(draft);draft={...APPEARANCE_DEFAULTS};restore.disabled=false;sync();update();}),restore),
   h('footer',{class:'appearance-actions'},h('span',{class:'muted'},'取消或关闭会撤销本次预览'),cancel,commit));
  function sync(){for(const [k,c] of Object.entries(controls)){c.text.value=draft[k];c.picker.value=draft[k];}font.value=draft.font;size.value=String(draft.fontSize);opacity.value=String(draft.pageOpacity);topOpacity.value=String(draft.topBarOpacity);shadeControl.value=String(draft.shade);imageInfo.textContent=draft.backgroundImage?'已选择背景图片':'';}
  function update(){dirty=true;const safe=applyAppearance(draft),warnings=appearanceWarnings(draft);sizeValue.textContent=safe.fontSize+' px';opacityValue.textContent=safe.pageOpacity+'%';topValue.textContent=safe.topBarOpacity+'%';shadeValue.textContent=safe.shade+'%';status.textContent=warnings.join(' ')||'文字对比度 '+contrastRatio(safe.textColor,safe.panelColor).toFixed(1)+' : 1，清晰可读';status.classList.toggle('error',warnings.length>0);}
  function cleanup(revert=true){if(closed)return;closed=true;opened=false;++imageTask;host.classList.remove('appearance-dialog');host.removeEventListener('close',onClose);host.removeEventListener('cancel',onCancel);host.removeEventListener('wouldbag-dialog-change',onChange);if(revert&&dirty)applyAppearance(original);}
  const onClose=()=>cleanup(),onCancel=e=>{if(saving)e.preventDefault();else cleanup();},onChange=()=>cleanup();
  dialog('背景与字体',body);opened=true;host.classList.add('appearance-dialog');host.addEventListener('close',onClose);host.addEventListener('cancel',onCancel);host.addEventListener('wouldbag-dialog-change',onChange);
  showPresets();sync();update();dirty=false;
 }
 return {open};
}
