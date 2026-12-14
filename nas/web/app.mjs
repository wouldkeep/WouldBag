import { installDialogNavigation } from './dialog-navigation.mjs';
import { createNavigationHistory } from './navigation-history.mjs';
import {openLegacyMigration,legacyOriginalWarning} from './legacy-migration-ui.mjs';
import {installIdeas} from './idea-ui.mjs';
import {editProjectDetails, purposeLabels} from './project-relations-ui.mjs';
import {showResearchCards} from './research-cards-ui.mjs';
import { MAX_TAGS } from './tag-limit.mjs';
import {DEFAULT_NAS_ORIGIN,STANDALONE_RELEASE,initialServerOrigin} from './build-info.mjs';
import {openBackupSettings} from './backup-status-ui.mjs';
import {installRuntimeStatus} from './runtime-status-ui.mjs';
import {installClassification} from './classification-ui.mjs';
import {sameImportContext} from './import-policy.mjs';
import {installStudio} from './studio-ui.mjs';
import {installProjectsHub} from './projects-hub-ui.mjs';
import {installAiHub} from './ai-hub-ui.mjs';
import {installSettingsHub} from './settings-hub-ui.mjs';
import {installCommandPalette} from './command-palette-ui.mjs';
import {renderKnowledgeMatrix} from './knowledge-matrix-ui.mjs';
import {installProjectBacklog} from './backlog-ui.mjs';
import {installProjectPackage} from './project-package-ui.mjs';
import {installMcpImportSettings} from './mcp-import-ui.mjs';
import {installLibraryImport} from './library-transfer-ui.mjs';
import {allEntries} from './entries-pages.mjs';
import {icon} from './icons.mjs';
import {applyAppearance,installAppearance} from './appearance-ui.mjs';
import {installDeliveryPanel} from './deliveries-ui.mjs';
import {workspaceCacheKey} from './workspace-identity.mjs';
import {installResearch} from './research-ui.mjs';
import {installAnnotationLinks} from './annotation-links-ui.mjs';
import {decodeMarkdown, isLinkedMarkdown, isMarkdownFilename, isMarkdownRecord, markdownOriginalHash, markdownSection, readMarkdownSource, renderMarkdown} from './markdown-preview.mjs';
import {documentFileMatcher,linkDocumentFileNames} from './document-file-names.mjs';
import {isOffice} from './importer/office-document.mjs';
import {installOfficePreview} from './office-preview.mjs';
import {installOfficeEditor,isExternallyEditable} from './office-editor-ui.mjs';
import {installPaperReader} from './paper-reader.mjs';
import {installLayout} from './workspace-layout.mjs';
import {readLocalFile} from './importer/local-reader.mjs';
import {installRelations,derivedEntry} from './relations-ui.mjs';
import { installManagement } from './management-ui.mjs';
import { installChatGptPlan } from './chatgpt-plan-ui.mjs';
import { installAiSettings } from './ai-settings-ui.mjs';
import { installProjectKeyVault } from './project-key-vault-ui.mjs';
import { installWorkbenchTools, trustChoice } from './workbench-tools-ui.mjs';
import { installWelcome } from './welcome-guide.mjs';
import { installPractice } from './practice-ui.mjs';
import { installAssistant } from './assistant-ui.mjs';
import { createAssistantRequest } from './assistant-request.mjs';
import { installChatImport } from './chat-import-ui.mjs';
import { installCloudDriveUi } from './cloud-drive-ui.mjs';
import { installEntryFilters } from './entry-filters-ui.mjs';
import { filtersFromDays, matchesEntryFilters } from './entry-filters.mjs';
import { selectIds, managementPatch, ImportQueue, importWarningText } from './management.mjs';
import { copyImportExtensions, dataImportFormat, dataImportMime, dataPreviewMessage, parseDataImport } from './import-data-formats.mjs';
import { ClientStore } from './storage.mjs';
import { canUseCachedRead, readRecord, mergeCachedRecords, paragraphsForRecord, referenceForParagraph, followStatusNote } from './client-data.mjs';
import { restoreSavedLogin, savedLoginPayload } from './saved-login.mjs';
import { installWorkspace } from './workspace-ui.mjs';
const $ = s => document.querySelector(s);
const labels = { '':'全部内容',inbox:'收件箱',resource:'资料库',note:'笔记库',knowledge:'知识库',project:'项目库',output:'成果库',review:'待审中心',trash:'回收站' };
const kindCaptions = { ...labels, idea:'灵感' };
const libraryTabs = [['','全部'],['inbox','收件箱'],['resource','资料'],['note','笔记'],['knowledge','知识'],['output','成果'],['trash','回收站']];
const life = { raw:'原始资料',candidate:'候选',canonical:'正式',superseded:'已有新版本',archived:'已归档' };
const privacy = { public:'公开',private:'私密',restricted:'受限' };
const typeLabels = { note:'笔记',reference:'资料',project:'项目',method:'方法',concept:'概念',decision:'决策',output:'成果' };
let base = initialServerOrigin(location,localStorage.getItem('wouldbag-server') || '');
const nativeRemember=!!window.__TAURI__?.core?.invoke&&/Windows/i.test(navigator.userAgent);
const localPreview = !nativeRemember && ['127.0.0.1','localhost','[::1]'].includes(location.hostname);
let token = nativeRemember?'':sessionStorage.getItem('wouldbag-token') || '';
if(nativeRemember)sessionStorage.removeItem('wouldbag-token');
let rememberedLogin=null,nativeBoundInstance='',loginWarning='';
const invokeNative=(command,args)=>window.__TAURI__.core.invoke(command,args);
function setToken(value){const changed=token!==value;if(changed)welcome.reset();token=value;activeEntryFilters={};runtimeStatus?.reset();if(nativeRemember||!value)sessionStorage.removeItem('wouldbag-token');else sessionStorage.setItem('wouldbag-token',value);if(changed)resetNavigation();if(changed)window.dispatchEvent(new Event('wouldbag-chat-scope-changed'));}
function savedAccount(){try{const value=JSON.parse(localStorage.getItem('wouldbag-account')||'null');return value?.server===base?value.account:'';}catch{return '';}}
async function forgetLogin({keepPreference=false,forgetAccount=false}={}){if(nativeRemember)await invokeNative('clear_saved_login');rememberedLogin=null;if(!keepPreference)localStorage.removeItem('wouldbag-remember-login');if(forgetAccount)localStorage.removeItem('wouldbag-account');}
let identity = JSON.parse(localStorage.getItem('wouldbag-last-identity') || 'null');
let store = identity ? new ClientStore(workspaceCacheKey(base,identity)) : null;
let current = null, kind = '', records = [], projects = [], isOnline = false, cacheOnly = false, editor = null, noticeTimer, submitting = false;
let selectedIds=new Set(),selectionAnchor=null;
let listRequestId=0,readRequestId=0,projectOptionsKey='';
let listView=null,returnPoint=null;
let activeEntryFilters={};
let workbenchAvailable=false;
let windowsLocal=false,studio=null,projectsHub=null,aiHub=null,settingsHub=null,commandPalette=null,readingResearchContext=null,runtimeStatus=null,ideas=null,technologyAvailable=false,ideaValidationAvailable=false,researchCardsAvailable=false;
let libraryTagCatalog=[],libraryViewMode='list';
let nasProjectsAvailable=false;
let nasBridgeAvailable=false;
let documentFileNamesAvailable=false;
let nasOfficeAvailable=false,paperNotesAvailable=false;
const canWritePaperNote=()=>paperNotesAvailable&&!cacheOnly&&isOnline&&identity?.role==='owner';
const isSignedInOwner=()=>!cacheOnly && identity?.role==='owner';
const projectOwner=()=>!cacheOnly && identity?.role==='owner' && (windowsLocal || nasProjectsAvailable);
const tabId=sessionStorage.getItem('wouldbag-tab')||crypto.randomUUID();sessionStorage.setItem('wouldbag-tab',tabId);
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key,value] of Object.entries(attrs)) {
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value);
  }
  for (const child of children.flat()) if (child != null) el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return el;
}
function button(text, fn, cls = '') { return h('button', { type:'button', class:cls, onclick: event => run(() => dialogNav.action(event.currentTarget, fn)) }, text); }
function notice(text, error = false) {
  const modal = $('#dialog');
  let message = modal.querySelector('[data-dialog-error]');
  if (error && modal.open) {
    if (!message) {
      message = h('p',{class:'error',role:'alert','data-dialog-error':''});
      $('#dialog-body').prepend(message);
    }
    message.textContent = text;
    message.scrollIntoView({block:'nearest'});
  } else message?.remove();
  clearTimeout(noticeTimer); $('#notice').textContent = text; $('#notice').style.display = 'block'; $('#notice').setAttribute('role',error?'alert':'status'); noticeTimer = setTimeout(() => $('#notice').style.display='none',6500); }
async function run(fn) { try { return await fn(); } catch (e) { notice(typeof e==='string'?e:e.message || '操作未完成',true); } }
function connection(online) { isOnline = online; const local=/^https?:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(base);$('#connection').textContent = online ? (windowsLocal?'Windows 本地库':local?'已连接 · 本机预览':'已连接 · 远端资料库') : '离线 · 本机草稿'; }
async function request(path, { method='GET', data, key, raw, headers={}, timeout, anonymous=false } = {}) {
  if (!base) throw Error('请先设置 NAS 服务地址');
  let response;
  try {
    response = await fetch(base + '/api/v1' + path, { method, redirect:'error', credentials:nativeRemember?'omit':'include', headers:{ 'X-Wouldbag-Client':'1', ...(!anonymous&&token?{Authorization:'Bearer '+token}:{}), ...(key?{'Idempotency-Key':key}:{}), ...(raw?{}:{'Content-Type':'application/json'}), ...headers }, body: raw || (data === undefined?undefined:JSON.stringify(data)), signal: AbortSignal.timeout(timeout ?? (raw?120000:15000)) });
  } catch (e) { connection(false); throw Error('暂时无法连接资料库，编辑仍保存在本机'); }
  let result;
  try { result = await response.json(); }
  catch { const error=Error('NAS 暂时无法提供有效响应，已保存的草稿仍在本机');error.status=response.status;connection(false);throw error; }
  if (response.ok) connection(true);
  if (!response.ok) { const e = Error(result.error?.message || '操作未完成'); Object.assign(e,{status:response.status,code:result.error?.code||'',data:result}); if(response.status===401)connection(false); throw e; }
  return result;
}
const pageHistory = createNavigationHistory((label, busy) => {
  const back = $('#workspace-back');
  back.disabled = !label || busy;
  back.title = label ? '返回' + label + ' (Alt+←)' : '当前已是起点';
});
const dialogHistory = createNavigationHistory((label, busy) => {
  dialogNav.historyBusy(busy);
  $('#dialog-back').title = label ? '返回' + label + ' (Alt+←)' : '返回工作区 (Alt+←)';
}, { collapseAncestors: true });
let capturePosition = null;
function visitPage(key, label, reopen, selector, readState) {
  let position, viewState;
  capturePosition = () => {
    viewState = readState?.();
    position = selector === '#records' ? listPosition(document.activeElement?.closest('.record')?.dataset.id)
      : $(selector)?.scrollTop;
  };
  pageHistory.visit(key, label, reopen && (async () => {
    await flushEditor();
    await reopen(position, viewState);
    if (pageHistory.currentKey === key && typeof position === 'number' && $(selector)) $(selector).scrollTop = position;
  }));
}
for (const event of ['pointerdown', 'click', 'keydown', 'submit', 'change']) {
  document.addEventListener(event, () => capturePosition?.(), true);
}
function resetNavigation() {
  capturePosition = null;
  pageHistory.reset();
  dialogHistory.reset();
}
const dialogNav = installDialogNavigation({ modal: $('#dialog'), history: dialogHistory, run });
function dialog(title, ...children) { dialogNav.show(null, title, null, children); }
dialog.page = (key, title, reopen, ...children) => dialogNav.show(key, title, reopen, children);
dialog.protected = (title, ...children) => dialogNav.show(null, title, null, children, { protected: true });
dialog.guard = dialogNav.guard;
dialog.saved = dialogNav.saved;
dialog.mayLeave = dialogNav.mayLeave;
dialog.dismiss = () => run(() => dialogNav.exit('close'));
async function goBack() {
  if ($('#dialog').open) return dialogNav.exit('back');
  if (submitting || $('#workspace-back').disabled) return;
  const leaving = editor;
  if (editor?.dirty) {
    if (!window.confirm('内容尚未提交。保留本机草稿并返回上一页吗？')) return;
    await flushEditor();
  }
  if (await pageHistory.back() && leaving && editor === leaving) editor = null;
}
$('#workspace-back').onclick = $('#dialog-back').onclick = () => run(goBack);
document.addEventListener('keydown', event => {
  if (!event.defaultPrevented && !event.isComposing && event.altKey && event.key === 'ArrowLeft' && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
      !document.querySelector('dialog[open]:not(#dialog)')) {
    event.preventDefault();
    if (!event.repeat) run(goBack);
  }
});
function field(label,value='',tag='input') { const input=h(tag,tag==='textarea'?{rows:'5'}:{type:'text'}); input.value=value; return {input,el:h('label',{class:'field'},label,input)}; }
function selectField(label,choices,value) { const input=h('select',{},Object.entries(choices).map(([v,t])=>h('option',{value:v},t))); input.value=value; return {input,el:h('label',{class:'field'},label,input)}; }
const entryFilterControls = installEntryFilters({ h, button, dialog, closeDialog: () => $('#dialog').close(),
  getStore: () => store,
  getSearch: () => ({ q: $('#query').value, projectId: $('#project-filter').value, kind, filters: activeEntryFilters }),
  apply: async selected => {
    filtersFromDays(selected.filters);
    await flushEditor();
    if (selected.projectId && !projects.some(project => project.id === selected.projectId)) throw Error('常用筛选所含的项目已不可用。');
    activeEntryFilters = { ...selected.filters };
    if (Object.hasOwn(labels, selected.kind)) kind = selected.kind;
    $('#query').value = selected.q;
    $('#project-filter').value = selected.projectId;
    await loadList(cacheOnly, false);
  },
});
($('.collection-controls')||$('.collection-head')).append(entryFilterControls.button);
async function draftCount(){ if(store)$('#draft-count').textContent=(await store.list('draft')).length; }
function leaveAllHubs(except=''){
  if (except !== 'library') { ++listRequestId; ++readRequestId; }
  if(except!=='studio')studio?.leave();
  if(except!=='projects')projectsHub?.leave();
  if(except!=='ai')aiHub?.leave();
  if(except!=='ideas')ideas?.leave();
  const libBtn=$('#library-nav');
  if(libBtn){
    const libActive=except==='library';
    libBtn.classList.toggle('active',libActive);
    libBtn.setAttribute('aria-current',libActive?'page':'false');
  }
  const hubTitles={projects:'研究项目总览',ai:'AI 协同中心',ideas:'灵感与技术池'};
  if(hubTitles[except])assistant?.syncAppContext({view:except,title:hubTitles[except],kind:'',projectId:'',projectTitle:''});
}
function renderLibraryViewToggle(){
  const host=$('#library-view-toggle');if(!host)return;
  const listBtn=button('列表',async()=>{if(libraryViewMode==='list')return;libraryViewMode='list';applyLibraryViewMode();rememberList();},libraryViewMode==='list'?'active':'');
  const matBtn=button('项目 × 主题矩阵',async()=>{if(libraryViewMode==='matrix')return;await openMatrixView();},libraryViewMode==='matrix'?'active':'');
  listBtn.setAttribute('aria-pressed',String(libraryViewMode==='list'));
  matBtn.setAttribute('aria-pressed',String(libraryViewMode==='matrix'));
  host.replaceChildren(listBtn,matBtn);
}
function applyLibraryViewMode(){
  renderLibraryViewToggle();
  const cols=$('.catalog-columns'),recHost=$('#records'),matHost=$('#knowledge-matrix-host');
  if(!matHost)return;
  const isMatrix=libraryViewMode==='matrix';
  if(cols)cols.hidden=isMatrix;
  if(recHost)recHost.hidden=isMatrix;
  matHost.hidden=!isMatrix;
  if(isMatrix){
    matHost.replaceChildren(renderKnowledgeMatrix({
      h,button,records,projects,
      openRecord:id=>{libraryViewMode='list';return openFromList(id);},
      openProject:async id=>{libraryViewMode='list';await flushEditor();kind='project';$('#query').value='';$('#project-filter').value='';await loadList(cacheOnly,true,null,false);await openRecord(id,undefined,undefined,null,{showBacklog:true});},
      filterByTopic:async tag=>{libraryViewMode='list';activeEntryFilters={...activeEntryFilters,tag};kind='';await loadList(cacheOnly,false);},
    }));
    studio?.context('项目 × 主题矩阵');
    assistant?.syncAppContext({view:'matrix',title:'项目 × 主题知识矩阵',kind:'',projectId:'',projectTitle:''});
  } else {
    matHost.replaceChildren();
  }
}
async function openMatrixView(){
  await flushEditor();
  libraryViewMode='matrix';
  kind='';
  $('#query').value='';
  $('#project-filter').value='';
  activeEntryFilters={};
  await loadList(cacheOnly,true);
}
function renderLibraryTabs(){
  const host=$('#collection-kind-tabs');if(!host)return;
  host.replaceChildren(...libraryTabs.map(([k,name])=>{
    const active=kind===k;
    const b=button(name,async()=>{await flushEditor();kind=k;await loadList(cacheOnly,false);},'segmented-tab'+(active?' active':''));
    b.dataset.navKind=k||'all';
    b.setAttribute('role','tab');
    b.setAttribute('aria-selected',String(active));
    return b;
  }));
}
function renderTopicFacets(sourceRecords){
  const bar=$('#topic-facet-bar');if(!bar)return;
  if(!activeEntryFilters.tag){
    const counts=new Map();
    for(const r of sourceRecords)for(const t of (r.tags||[]))counts.set(t,(counts.get(t)||0)+1);
    libraryTagCatalog=[...counts.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0],'zh-CN')).slice(0,14);
  }
  const activeTag=activeEntryFilters.tag||'';
  if(!libraryTagCatalog.length&&!activeTag){bar.hidden=true;bar.replaceChildren();return;}
  bar.hidden=false;
  const items=[...libraryTagCatalog];
  if(activeTag&&!items.some(([t])=>t===activeTag))items.unshift([activeTag,0]);
  const allBtn=button('全部主题',async()=>{if(!activeTag)return;delete activeEntryFilters.tag;await loadList(cacheOnly,false);},'topic-chip-btn'+(!activeTag?' active':''));
  bar.replaceChildren(
    h('span',{class:'topic-facet-label'},icon('topic'),'按主题'),
    allBtn,
    ...items.map(([tag,count])=>{
      const isSelected=activeTag===tag;
      const chip=button('',async()=>{
        if(isSelected)delete activeEntryFilters.tag;else activeEntryFilters.tag=tag;
        await loadList(cacheOnly,false);
      },'topic-chip-btn'+(isSelected?' active':''));
      chip.append(...[h('span',{},'#'+tag),count?h('span',{class:'chip-count'},String(count)):null].filter(Boolean));
      return chip;
    }));
}
function nav() {
  renderLibraryTabs();
  $('#navigation').replaceChildren(...Object.entries(labels).filter(([k])=>k!=='trash').map(([k,name])=>{const b=button('',async()=>{await flushEditor();if(k==='review'&&aiHub)return aiHub.show('reviews');if(k==='project'&&projectsHub)return projectsHub.show();kind=k;$('#query').value='';await loadList(cacheOnly,false);},kind===k?'active':'');b.dataset.navKind=k||'all';b.setAttribute('aria-current',kind===k?'page':'false');b.append(icon(k||'all'),h('span',{},name));return b;}),button('＋ 新建',()=>editNew(),'mobile-new'));
}
async function connect() {
  cacheOnly=false;
  nasProjectsAvailable=false;
  nasBridgeAvailable=false;
  documentFileNamesAvailable=false;
  nasOfficeAvailable=false;
  await draftCount();
  if (!base) return settings();
  try {
    let health;
    if(nativeRemember&&!token){const restored=await restoreSavedLogin({server:base,load:()=>invokeNative('load_saved_login')});health=restored.health;loginWarning=restored.warning||'';if(restored.saved){rememberedLogin=restored.saved;nativeBoundInstance=restored.saved.instanceId;setToken(restored.saved.token);}}
    else health=await request('/health',{anonymous:true});
    workbenchAvailable=health.features?.includes('local-workbench-tools-v1')===true;
    welcomeAvailable=health.features?.includes('guided-welcome-v1')===true;
    updateWorkbenchButtons();
    if(!health.initialized)return login(true,{setupRequiresToken:health.setupRequiresToken});
    if(nativeRemember&&token&&nativeBoundInstance!==health.instanceId){setToken('');nativeBoundInstance='';loginWarning='NAS 实例已经变化，请核对服务地址后重新登录。';return login(false);}
    const me=await request('/me');
    if (identity?.workspaceId !== me.workspaceId || identity?.recoveryGeneration !== me.recoveryGeneration || identity?.principalId !== me.principalId) resetNavigation();
    identity=me;nasProjectsAvailable=health.features?.includes('nas-project-files-v1')===true;nasBridgeAvailable=health.features?.includes('nas-library-bridge-v1')===true;documentFileNamesAvailable=health.features?.includes('document-file-names-v1')===true;nasOfficeAvailable=health.features?.includes('office-edit-v1')===true;paperNotesAvailable=health.features?.includes('paper-notes-v1')===true;technologyAvailable=health.features?.includes('technical-evaluations-v1')===true;ideaValidationAvailable=health.features?.includes('idea-validation-v1')===true;localStorage.setItem('wouldbag-last-identity',JSON.stringify(me));await runtimeStatus?.refresh().catch(()=>{});store=new ClientStore(workspaceCacheKey(windowsLocal?'windows-local':base,me));
    researchCardsAvailable=health.features?.includes('research-cards-v1')===true;updateWorkbenchButtons();
    await loadList(cacheOnly,true,null,!studio?.initialHomeWanted); await draftCount();if(studio?.initialHomeWanted)await studio.show();officeEditor.sync();
    if(windowsLocal && workbenchAvailable && me.role==='owner')await workbench.trust({onboarding:true});
    if(usableWelcome())void welcome.auto();
  } catch(e) {
    if(e.status===401&&windowsLocal)throw Error('本地会话已过期，请重新启动客户端；NAS 登录未改变');
    if(e.status===401){if(nativeRemember){const hadCredential=!!token;await forgetLogin({keepPreference:true});setToken('');nativeBoundInstance='';if(!loginWarning&&hadCredential)loginWarning='登录已到期或设备已撤销，请重新登录。';}return login(false);}
    connection(false);if(store&&canUseCachedRead(e)){cacheOnly=true;await loadList(true);await draftCount();}else if(!store)settings();else throw e;
  }
}
function login(setup=false,{setupRequiresToken}={}){
  const localSignup=setup&&localPreview&&workbenchAvailable;
  const showSetupCode=setup&&(!localSignup||setupRequiresToken!==false);
  const name=field(localSignup?'本机账号名称':'账户',nativeRemember?savedAccount():''),pass=field(setup?(localSignup?'设置本机密码（至少 12 个字符）':'设置密码（至少 12 个字符）'):'密码','');pass.input.type='password';pass.input.autocomplete=setup?'new-password':'current-password';
  name.input.autocomplete='username';$('#connection').textContent='NAS 可用 · 等待登录';
  const setupCode=field(setupRequiresToken?'管理员设置码（必填）':'管理员设置码','');setupCode.input.type='password';
  const codeOptions=showSetupCode?h('details',{class:'login-advanced'},h('summary',{},'高级选项 · 管理员设置码'),
    h('p',{class:'muted'},setupRequiresToken?'该部署要求管理员设置码，请向部署管理员获取。':'仅在部署管理员提供设置码时填写。'),setupCode.el):null;
  const remember=h('input',{type:'checkbox'});remember.checked=localStorage.getItem('wouldbag-remember-login')==='1';
  const submit=h('button',{class:'primary',type:'submit'},setup?'建立知识库':'登录');
  const trust=setup&&workbenchAvailable?trustChoice(h,{onboarding:true}):null;
  const manual=h('a',{href:'./manual.html',target:'_blank',rel:'noopener noreferrer',class:'workbench-guide-link'},'打开使用手册');
  const form=h('form',{},localSignup?h('p',{class:'muted'},'只用于这份本机试用库，不是 Windows、ChatGPT 或其他平台登录。请为这里新建账号，不要复用其他平台密码。'):null,
    name.el,pass.el,trust&&localSignup?h('p',{class:'muted'},'第一次使用，建议保留已选中的「最小权限（推荐）」，不影响手动整理资料。'):null,
    trust?.panel,manual,codeOptions,...(nativeRemember?[h('label',{class:'check'},remember,'在这台电脑上记住登录（7 天内）'),h('p',{class:'muted'},'记住账号，并由 Windows 加密保存可撤销的登录凭据。退出登录会清除凭据。')]:[]),loginWarning?h('p',{class:'muted',role:'status'},loginWarning):null,h('p',{class:'muted'},setup?(workbenchAvailable?'创建仅本机使用的所有者账户。':'建立 NAS 主库的所有者账户。'):'登录后读取 NAS 正式资料；本机草稿会继续保留。'),submit);
  form.addEventListener('submit',e=>{e.preventDefault();if(submit.disabled)return;submit.disabled=true;dialog.guard({});run(async()=>{try{
    if(nativeRemember)await forgetLogin({keepPreference:true});
    if(trust&&!trust.confirmed())throw Error('请确认你选择的助手信任模式。');
    if(setup&&setupRequiresToken&&!setupCode.input.value.trim()){
      codeOptions.open=true;setupCode.input.focus();throw Error('请输入部署管理员提供的设置码。');
    }
    if(setup)await request('/setup',{method:'POST',anonymous:true,data:{name:name.input.value,password:pass.input.value,...(showSetupCode?{setupToken:setupCode.input.value}:{}),
      ...(trust?{trustMode:trust.mode(),trustConfirmed:trust.confirmed()}:{})}});
    const r=await request('/login',{method:'POST',anonymous:true,data:{name:name.input.value,password:pass.input.value,device:nativeRemember?'Windows 客户端':navigator.userAgent.includes('Android')?'Android':'Windows / 网页'}});
    pass.input.value='';setToken(r.token);nativeBoundInstance=r.instanceId;loginWarning='';let saveWarning='';
    if(nativeRemember){localStorage.setItem('wouldbag-account',JSON.stringify({server:base,account:name.input.value}));if(remember.checked){try{const payload=savedLoginPayload({server:base,session:r,account:name.input.value});await invokeNative('save_saved_login',{payload});rememberedLogin=JSON.parse(payload);localStorage.setItem('wouldbag-remember-login','1');}catch{localStorage.removeItem('wouldbag-remember-login');saveWarning='本次已登录，但未能记住登录；下次启动需要重新登录。';}}else localStorage.removeItem('wouldbag-remember-login');}
    $('#dialog').close();await connect();if(saveWarning)notice(saveWarning,true);
  }finally{submit.disabled=false;if(form.isConnected)dialog.guard({});}});});
  dialog.protected(setup?(localSignup?'新建本机账号':'首次设置'):(localPreview?'登录本机知识库':'登录 WouldBag'),form,...(store?[button('先阅读本机缓存',async()=>{$('#dialog').close();cacheOnly=true;connection(false);await loadList(true);await draftCount();})]:[]),localPreview ? null : button('修改服务地址',settings));
  dialog.guard({required:setup || (localPreview && !identity), busy:()=>submit.disabled});
}
async function settings(initialTab='connection') {
  if(settingsHub)return settingsHub.open(initialTab);
  const children=[];
  if(nativeRemember)children.unshift(button('本地存储与应用设置',()=>workspace.settings()),button('Windows 本地库',()=>workspace.openLocal()));
  dialog('连接与设备',...children);
}
async function backupSettings(){
  return openBackupSettings({h,button,dialog,request,local:windowsLocal});
}
async function devices(){
  const sessions=await request('/sessions');
  dialog('已授权设备',...sessions.map(s=>h('div',{class:'review-row'},h('strong',{},s.name),h('p',{class:'muted'},s.role+' · '+(s.revoked?'已撤销':s.expires.slice(0,10)+' 到期')),s.revoked?null:button('撤销访问',async()=>{await request('/sessions/'+s.id,{method:'DELETE',data:{}});await devices();}))));
}
async function automationSettings(){
  const rules=await request('/rules'),policy=await request('/model-policy');
  const auto=h('input',{type:'checkbox'}),archive=h('input',{type:'checkbox'}),cloud=h('input',{type:'checkbox'});
  auto.checked=rules.autoSummary;archive.checked=rules.archiveDeprecated;cloud.checked=policy.enabled;
  const model=field('外部工作进程的模型名称',policy.model),daily=field('每日预算（分，0 为不允许调用）',String(policy.dailyBudgetCents)),per=field('每次请求预留预算（分）',String(policy.perRequestBudgetCents)),max=field('每次最大输出 tokens',String(policy.maxOutputTokens));
  dialog('自动整理与模型预算',h('label',{class:'check'},auto,'为新导入资料安排本地摘要，结果保存为候选'),h('label',{class:'check'},archive,'将业务状态“已废弃”的内容自动归档'),h('p',{class:'muted'},'机器标签由文件类型和来源生成。模型任务需要另外配置的工作进程；摘要不会直接成为正式知识。'),h('label',{class:'check'},cloud,'启用外部模型任务领取'),model.el,daily.el,per.el,max.el,h('p',{class:'muted'},'每次调用预留金额由你根据服务商价格与输出上限设置。无法确认结果的调用仍占用预算，不自动重试；服务商实际计费以账单为准。私密资料仍需逐次选择外发。'),button('保存设置',async()=>{await request('/rules',{method:'POST',data:{autoSummary:auto.checked,archiveDeprecated:archive.checked},key:crypto.randomUUID()});await request('/model-policy',{method:'POST',data:{enabled:cloud.checked,model:model.input.value,dailyBudgetCents:Number(daily.input.value),perRequestBudgetCents:Number(per.input.value),maxOutputTokens:Number(max.input.value)},key:crypto.randomUUID()});notice('设置已保存');$('#dialog').close();},'primary'));
}
async function loadList(offline=cacheOnly,refreshProjects=true,position=null,remember=true) {
  listView=null;returnPoint=null;
  leaveAllHubs('library');
  const requestId=++listRequestId;readRequestId++;
  selectedIds.clear();selectionAnchor=null;closeMenu();updateSelection();markCurrentRecord(null);
  nav();$('#collection-title').textContent=kind?labels[kind]:'资料库';$('.workspace').classList.remove('reading');editor=null;current=null;
  entryFilterControls.show(activeEntryFilters, kind === 'review');
  $('#backlog-collection-import')?.remove();
  if (!STANDALONE_RELEASE && kind === 'project' && !offline && windowsLocal && identity?.role === 'owner') {
    const importButton = projectBacklog.buttonForImport();
    importButton.id = 'backlog-collection-import';
    ($('.collection-controls')||$('.collection-head')).append(importButton);
  }
  if(kind==='review'&&!offline){if(aiHub){await aiHub.show('reviews');return;}await showReviews(requestId);return;}
  $('#reader').replaceChildren(h('div',{class:'empty'},h('div',{class:'welcome-folio','aria-hidden':'true'},icon('resource')),h('h2',{},'资料在手，来处清楚。'),h('p',{},'从左侧选择一份资料开始阅读。原件、笔记、研究版本与来源关系，都在这里相遇。'),h('div',{class:'welcome-actions'},button('导入资料',importDialog,'primary'),button('写一则笔记',()=>editNew()))));
  const q=$('#query').value,projectId=$('#project-filter').value,viewKind=kind,viewStore=store;
  const filterDraft = { ...activeEntryFilters }, entryFilters = filtersFromDays(filterDraft);
  const filteredByDetails = Object.keys(entryFilters).length > 0;
  const baseKey = JSON.stringify({ q, kind: viewKind, projectId });
  const key = filteredByDetails ? JSON.stringify({ q, kind: viewKind, projectId, entryFilters }) : baseKey;
  $('.collection').setAttribute('aria-busy','true');$('#count').textContent='正在读取列表…';
  let nextRecords,nextProjects=projects,fresh=false;
  try {
    try {
      if(offline)throw Error('offline');
      const [entries,projectList]=await Promise.all([
        allEntries(request,'/entries?'+new URLSearchParams({q,kind:viewKind==='trash'?'':viewKind,projectId,trash:String(viewKind==='trash'),...entryFilters}),{onProgress:({loaded,total})=>{if(requestId===listRequestId)$('#count').textContent='正在读取 '+loaded+' / '+total+' 条…';}}),
        refreshProjects?allEntries(request,'/entries?kind=project'):Promise.resolve({records:projects})
      ]);
      nextRecords=entries.records;nextProjects=projectList.records;fresh=true;
    } catch(e) {
      if(requestId!==listRequestId)return;
      if(!canUseCachedRead(e))throw e;connection(false);
      const scope = { q, kind:viewKind, projectId };
      const broaderKeys = [...new Set([
        baseKey,
        JSON.stringify({ ...scope, q:'' }),
        JSON.stringify({ q:'', kind:viewKind, projectId:'' }),
        JSON.stringify({ q:'', kind:'', projectId:'' })
      ])].filter(candidate => candidate !== key);
      const [exact, broader, downloaded, cachedProjects] = await Promise.all([
        viewStore?.get('list', key),
        Promise.all(broaderKeys.map(candidate => viewStore?.get('list', candidate))),
        viewStore?.list('record'),
        viewStore?.get('projects', 'all')
      ]);
      nextRecords = mergeCachedRecords({ exact, broader:broader.filter(Boolean), downloaded }, scope);
      nextProjects = cachedProjects || [];
    }
    if(requestId!==listRequestId)return;
    if (filteredByDetails) nextRecords = nextRecords.filter(record => matchesEntryFilters(record,
      record.attachmentNames ?? [record.provenance?.originalName], entryFilters));
    records=nextRecords;projects=nextProjects;studio?.updateProjects(projects);studio?.context(projectId?(projects.find(p=>p.id===projectId)?.title||(kind?labels[kind]:'资料库')):(kind?labels[kind]:'资料库'));
    const optionsKey=JSON.stringify(projects.map(p=>[p.id,p.title]));
    if(optionsKey!==projectOptionsKey){$('#project-filter').replaceChildren(h('option',{value:''},'全部项目'),...projects.map(p=>h('option',{value:p.id},p.title)));projectOptionsKey=optionsKey;}
    $('#project-filter').value=projectId;
    listView={kind:viewKind,q,projectId,store:viewStore,filters:filterDraft};
    if (remember) rememberList();
    $('#count').textContent=(fresh?'共 ':'本机已下载 ')+records.length+' 条内容';renderTopicFacets(records);renderRecords(true,position);applyLibraryViewMode();
    if(libraryViewMode!=='matrix')assistant?.syncAppContext({view:'library',title:kind?labels[kind]:'资料库',kind:kind||'',projectId:projectId||'',projectTitle:projectId?(projects.find(p=>p.id===projectId)?.title||''):''});
    if(!records.length){
      const filtered=q.trim()||projectId||filteredByDetails;
      const scope=projects.find(project=>project.id===projectId)?.title;
      const caption=[q.trim()?'「'+q.trim()+'」':'',scope?'项目「'+scope+'」':'',labels[viewKind]].filter(Boolean).join(' · ');
      $('#records').append(h('div',{class:'search-empty'},
        h('p',{class:'muted'},filtered?'未找到匹配内容。'+caption:isOnline?'还没有内容，可以新建或导入资料。':'此筛选下还没有下载的内容。'),
        filtered?button('清除搜索筛选',async()=>{
          $('#query').value='';$('#project-filter').value='';activeEntryFilters={};await loadList(cacheOnly,false);$('#query').focus();
        },'secondary'):null));
    }
    // List snapshots are still cached, but disk completion does not gate visible selection.
    if(fresh&&viewStore)setTimeout(()=>Promise.all([viewStore.put('list',key,nextRecords),...(refreshProjects?[viewStore.put('projects','all',nextProjects)]:[])]).catch(()=>notice('列表缓存暂未更新；NAS 内容不受影响',true)),0);
  } catch(e){if(requestId===listRequestId)$('#count').textContent='列表读取未完成，请重试';throw e;}
  finally{if(requestId===listRequestId)$('.collection').setAttribute('aria-busy','false');}
}
function rememberList() {
  if (!listView) return;
  const {kind: listKind, q, projectId, filters} = listView, mode = libraryViewMode;
  const key = JSON.stringify(['list', listKind, q, projectId, filters, mode]);
  visitPage(key, mode === 'matrix' ? '项目 × 主题矩阵' : (labels[listKind] || '资料库'), async position => {
    kind = listKind;
    libraryViewMode = mode;
    activeEntryFilters = {...filters};
    $('#query').value = q;
    $('#project-filter').value = projectId;
    await loadList(cacheOnly, false, position);
  }, '#records');
}
function openFromList(id) {
  returnPoint={view:listView,position:listPosition(id)};
  return openRecord(id);
}
async function returnToList(focus=true) {
  const point=returnPoint;
  if(!point?.view||point.view.store!==store)return loadList();
  kind=point.view.kind;$('#query').value=point.view.q;$('#project-filter').value=point.view.projectId;
  activeEntryFilters = { ...point.view.filters };
  return loadList(cacheOnly,false,{...point.position,focus});
}
async function openRecord(id,revision,paragraph,researchContext=null,backlogContext=null,restoredView=null) {
  leaveAllHubs('library');nav();
  const requestId=++readRequestId;markCurrentRecord(id);
  await flushEditor();if(requestId!==readRequestId)return;editor=null;current=null;
  const reader=$('#reader'),summary=records.find(r=>r.id===id);reader.setAttribute('aria-busy','true');
  reader.replaceChildren(h('h2',{},summary?.title||'正在读取内容'),h('p',{class:'muted',role:'status'},'正在读取正文…'));$('.workspace').classList.add('reading');
  try {
  const {record:r,fromCache}=await readRecord({id,revision,store,records,cacheOnly,fetchRecord:()=>request('/entries/'+encodeURIComponent(id)+(revision?'?revision='+revision:''))});
  if(requestId!==readRequestId)return;
  if(r.kind==='idea')return ideas.detail(id,revision);
  if(fromCache)connection(false);
  const linkedPdf=backlogContext?.linkedAsset;
  const paperHash=(linkedPdf?.pdf || /\.pdf$/i.test(linkedPdf?.name||''))&&r.assets.includes(linkedPdf.hash)?linkedPdf.hash:
    r.assets.length===1&&!r.provenance?.paperNote&&(/\.pdf$/i.test(r.provenance?.originalName||'')||r.machineTags?.some(tag=>tag.basis==='application/pdf'))?r.assets[0]:null;
  const paperNote=r.provenance?.paperNote;
  let linkedNote=null;
  if(paperHash&&!fromCache&&!r.deletedAt&&canWritePaperNote()){
    try{({note:linkedNote}=await request('/entries/'+encodeURIComponent(r.id)+'/paper-note'));}catch{/* The original remains readable if note lookup is unavailable. */}
    if(requestId!==readRequestId)return;
    if(linkedNote?.preferred&&!linkedNote.deletedAt&&!revision&&!paragraph&&!backlogContext?.showPaperOriginal){
      return await openRecord(linkedNote.id);
    }
  }
  let projectView = null;
  visitPage(JSON.stringify(['entry', id, revision, paragraph, backlogContext]), r.title,
    (_, view) => openRecord(id, revision, paragraph, researchContext, backlogContext, view), '#reader',
    () => projectView?.());
  current=r;const researchReading=researchContext||studio?.contextFor(r.id,r.revision)||(revision&&readingResearchContext?{...readingResearchContext,contextOnly:true}:studio?.projectContextFor(r));readingResearchContext=researchReading;$('.workspace').classList.add('reading');markCurrentRecord(id);
  const isProj=r.kind==='project';
  $('#projects-nav')?.classList.toggle('active',isProj);
  $('#projects-nav')?.setAttribute('aria-current',isProj?'page':'false');
  $('#library-nav')?.classList.toggle('active',!isProj);
  $('#library-nav')?.setAttribute('aria-current',!isProj?'page':'false');
  document.querySelectorAll('#project-shortcuts .project-shortcut').forEach(el=>el.classList.toggle('active',isProj&&el.dataset.projectId===r.id));
  const linkedProjectChips=(r.projectIds||[]).map(pid=>projects.find(p=>p.id===pid)).filter(Boolean).map(p=>button(p.title,()=>openRecord(p.id,undefined,undefined,null,{showBacklog:true}),'wb-project-chip'));
  const topicTagChips=(r.tags||[]).map(t=>button('#'+t,async()=>{activeEntryFilters={...activeEntryFilters,tag:t};kind='';await loadList(cacheOnly,false);},'wb-tag-chip'));
  const meta=h('div',{class:'meta'},h('span',{class:'badge'},life[r.lifecycle]),h('span',{class:'badge'},privacy[r.privacy]),h('span',{class:'badge tabular'},'修订 v'+r.revision),...linkedProjectChips,...topicTagChips,...(r.machineTags||[]).map(t=>h('span',{class:'badge',title:t.rule+' · '+t.basis},t.label+' · 自动')),r.needsReview?h('span',{class:'badge warning'},'来源有更新 · 需要复核'):null);
  const backlogEligible = r.kind === 'project' && !r.deletedAt && !revision &&
    !fromCache && projectOwner();
  const toolbar=h('div',{class:'toolbar reader-actions'},...(r.kind==='project'&&!fromCache&&!cacheOnly&&!backlogEligible?[button('阶段与研究版本',()=>research.project(r)),button('交付批次',()=>deliveries.project(r))]:[]),button('返回列表',returnToList),button('编辑内容',()=>editRecord(r),'primary'),button('新建关联笔记',()=>linkage.derive(r,'note')),...(r.kind==='note'&&!r.deletedAt?[button('形成知识',()=>linkage.derive(r,'knowledge'))]:[]),...(r.kind==='knowledge'&&!r.deletedAt?[button('用于成果',()=>linkage.derive(r,'output'))]:[]),(() => {const b=button('查看版本',()=>versions(r));if(r.provenance?.builtInExample==='wouldbag-onboarding-v1'&&r.kind==='note')b.dataset.welcomeVersions='';return b;})(),button('提交审核',async()=>{await request('/entries/'+r.id+'/review',{method:'POST',data:{},key:crypto.randomUUID()});notice('已加入待审中心');}),button('⋯ 管理',()=>showMenu([r])),button(r.deletedAt?'恢复':'移入回收站',()=>confirmTrash([r])));
  if(backlogEligible)toolbar.append(button('打包项目 ZIP',()=>openProjectPackage(r.id)));
  if (r.kind === 'project' && r.projectPurpose) meta.append(h('span', { class: 'badge' }, purposeLabels[r.projectPurpose]));
  if (backlogEligible && windowsLocal && technologyAvailable) toolbar.append(button('项目用途与别名', () =>
    editProjectDetails({h,button,field,selectField,dialog,request,notice,record:r,
      isCurrent:()=>requestId===readRequestId,refresh:()=>openRecord(r.id,undefined,undefined,null,{showBacklog:false})})));
  if (windowsLocal && researchCardsAvailable && projectOwner() && !revision && !r.deletedAt && !fromCache)
    toolbar.append(button('结构化研究记录', () => showResearchCards({h,button,field,selectField,dialog,request,download,record:r,
      isCurrent:()=>requestId===readRequestId,
      openSource:ref=>{$('#dialog').close();return openRecord(ref.id,ref.revision,undefined,null,ref.page?
        {showPaperOriginal:true,paperPage:ref.page,linkedAsset:{hash:ref.asset,pdf:true}}:null);},
      refresh:async()=>{$('#dialog').close();return openRecord(r.id);}})));
  if(paperNote?.sourceId){
    const original=()=>openRecord(paperNote.sourceId,undefined,undefined,null,{showPaperOriginal:true});
    toolbar.append(button('查看原论文',original,'secondary'));
    if(paperNote.preferred&&!revision&&!r.deletedAt&&canWritePaperNote())toolbar.append(button('恢复原论文为默认',async()=>{
      await request('/entries/'+encodeURIComponent(paperNote.sourceId)+'/paper-note',{method:'POST',key:crypto.randomUUID(),data:{mode:'prefer',preferred:false}});
      await original();
    },'quiet'));
  }
  const secondaryActions=h('details',{class:'reader-more'},h('summary',{},'更多操作'),h('div',{class:'reader-more-menu'}));for(const action of [...toolbar.children])if(!['编辑内容','新建关联笔记','阶段与研究版本','打包项目 ZIP','查看原论文'].includes(action.textContent))secondaryActions.lastElementChild.append(action);toolbar.append(secondaryActions);
  // PDF imports keep searchable extraction text. Reading normally uses the original PDF.
  const body=(!paperHash||paragraph)?h('article',{class:'body'},...paragraphsForRecord(r.body).map(p=>h('p',{id:'p-'+p.index,tabindex:'-1'},p.text))):null;
  const linkedMarkdown=isLinkedMarkdown(r,backlogContext?.linkedAsset);
  const isMarkdown=isMarkdownRecord(r,backlogContext?.linkedAsset);
  const indexDetails=body&&(isMarkdown||isOffice(r.provenance?.originalName))?h('details',{class:'indexed-text'},h('summary',{},'索引文字与段落定位（不改原件）'),body):body;
  const documentApi='/entries/'+encodeURIComponent(r.id);
  const openLinked=linked=>openRecord(linked.entryId,linked.revision,undefined,null,{ documentSource:{id:r.id,revision:r.revision}, linkedAsset:linked });
  const useDocumentTarget=async(path,kind,action)=>{
    if(requestId!==readRequestId)return;
    if(cacheOnly||fromCache)throw Error('连接资料库后可打开文档中的关联原件。');
    const target=await request(documentApi+'/markdown-link',{method:'POST',data:{revision:r.revision,path,kind}});
    if(requestId!==readRequestId)return;
    if(kind!=='name')return action(target);
    if(target.candidates.length===1)return action(target.candidates[0]);
    dialog('选择同名文件',h('p',{},path),...target.candidates.map(candidate=>{
      const choice=button(candidate.title,()=>{$('#dialog').close();return action(candidate);},'secondary');
      return h('section',{class:'review-row'},choice,h('p',{class:'muted'},[candidate.project||'未关联项目','修订 '+candidate.revision,candidate.size+' 字节'].join(' · ')));
    }));
  };
  const openLink=(path,kind)=>run(()=>useDocumentTarget(path,kind,openLinked));
  const bindDocumentFile=(node,path,kind)=>{
    if(!fromCache&&canRevealLocalFiles())bindFileLocation(node,()=>useDocumentTarget(path,kind,linked=>
      revealEntryFolder(linked.entryId,linked.revision,{hash:linked.hash})));
  };
  let fileMatcher;
  const decorateFiles=async target=>{
    if(!documentFileNamesAvailable||fromCache||cacheOnly||!target.textContent.includes('.'))return;
    try {
      fileMatcher??=request(documentApi+'/document-file-names?revision='+r.revision).then(({names})=>documentFileMatcher(names));
      const matcher=await fileMatcher;
      if(requestId===readRequestId)linkDocumentFileNames(target,matcher,name=>openLink(name,'name'),
        (node,name)=>bindDocumentFile(node,name,'name'));
    } catch { /* The rest of the document remains readable without the catalogue. */ }
  };
  if(body)decorateFiles(body);
  const assetContext={entryId:r.id,revision:r.revision};
  const readable=isMarkdown&&!paperHash?markdownSection({h,button,notice,
    title:linkedMarkdown?backlogContext.linkedAsset.name:r.title,
    loadSource:()=>recordMarkdownText(r,backlogContext?.linkedAsset),
    isCurrent:()=>requestId===readRequestId,openLink,decorateFiles,bindFile:bindDocumentFile}):null;
  const sources=h('section',{class:'sources'},h('h3',{},'原件与来源'));
  if(r.sourceURL)sources.append(h('a',{href:r.sourceURL,target:'_blank',rel:'noopener noreferrer'},r.sourceURL));
  if(r.provenance?.folderArchive){
    const {fileName,files,storage}=r.provenance.folderArchive;
    const archived=h('section',{class:'review-row'},h('strong',{},fileName||'文件夹原件'),
      fileName?null:h('p',{class:'muted'},files+' 个文件。新快照复用相同内容的文件。'));
    if(canRevealLocalFiles()&&!fromCache)
      archived.append(bindEntryFolder(button(fileName?'在文件夹中显示原件':revision&&storage==='content'?'打开历史副本':'打开归档文件夹',()=>invokeNative('local_workspace',{
        operation:'folder.archive.open',args:{id:r.id,revision:r.revision}})),r.id,r.revision));
    if(nativeRemember&&windowsLocal&&identity?.role==='owner'&&!fromCache&&!cacheOnly&&!revision)
      archived.append(button('保存工作区快照',async()=>{
        const result=await invokeNative('local_workspace',{operation:'folder.archive.snapshot',args:{id:r.id}});
        const size=bytes=>bytes>=1048576?(bytes/1048576).toLocaleString(undefined,{maximumFractionDigits:2})+' MiB':bytes.toLocaleString()+' 字节';
        notice(result.updated?'已保存快照。新增 '+size(result.addedBytes)+'，复用 '+size(result.reusedBytes)+'。':'工作区内容与已存快照一致。');
        await openRecord(r.id);
      },'secondary'));
    sources.append(archived);
  }
  if(r.provenance?.localOriginal&&!r.assets.length){
    const local=h('section',{class:'review-row'},bindEntryFolder(h('strong',{},r.provenance.originalName||r.title),r.id,r.revision),
      h('p',{class:'muted'},'原件保留在原处。项目 ZIP 与资料库备份仅含这条关联。'));
    if(nativeRemember&&windowsLocal&&identity?.role==='owner'&&!fromCache&&!cacheOnly){
      const locateArgs={id:r.id,revision:r.revision};
      local.append(bindEntryFolder(button('在资源管理器中定位',()=>invokeNative('local_workspace',{operation:'import.reference.locate',args:locateArgs})),r.id,r.revision),
       button('重新定位同一原件',async()=>{
        await invokeNative('local_workspace',{operation:'import.reference.relink',args:locateArgs});
        notice('已重新定位原件。');
       },'secondary'));
    }
    sources.append(local);
  }
  for(const s of r.sources)sources.append(bindEntryFolder(button('来源 · v'+s.revision+(s.page?' · 第 '+s.page+' 页':'')+(s.paragraph?' · 段落 '+s.paragraph:''),()=>openRecord(s.id,s.revision,s.paragraph),'legacy-citation'),s.id,s.revision));
  for(const page of paperNote?.pages??[])sources.append(bindEntryFolder(button(`查看原 PDF 第 ${page.page} 页 · 修订 ${page.revision}`,
    ()=>openRecord(paperNote.sourceId,page.revision,undefined,null,{showPaperOriginal:true,paperPage:page.page,linkedAsset:{hash:page.asset,name:'原论文.pdf'}}),'paper-page-link'),paperNote.sourceId,page.revision,{hash:page.asset}));
  for(const [index,a] of r.assets.entries()){
    const original=button('',()=>downloadAsset(a,assetContext),'source-original');
    original.append(h('strong',{},'下载原件'),h('small',{},r.assets.length===1&&r.provenance?.originalName?r.provenance.originalName:'原件 '+(index+1)+' / '+a.slice(0,12)));
    sources.append(bindEntryFolder(original,r.id,r.revision,{hash:a}));
    if(a===markdownOriginalHash(r)&&r.provenance?.markdownBodyEdited){
      sources.append(bindEntryFolder(button('预览 Markdown 原件',()=>openRecord(r.id,r.revision,undefined,null,{
        linkedAsset:{hash:a,name:r.provenance.originalName||r.title},
      }),'secondary'),r.id,r.revision,{hash:a}));
    }
  }
  if(r.note)sources.append(h('h3',{},'附注'),h('p',{},r.note));
  if(!r.provenance?.missingOriginal&&!r.provenance?.localOriginal&&!r.provenance?.folderArchive&&!r.sources.length&&!r.assets.length&&!r.sourceURL)sources.append(h('p',{class:'muted'},'尚未关联来源。'));
  const evidence=h('details',{class:'evidence-drawer',...(innerWidth>=1280?{open:''}:{})},h('summary',{},'来源与上下文'),sources,linkage.section(r,{offline:fromCache||cacheOnly,isCurrent:()=>requestId===readRequestId}),annotationLinks.section(r,{offline:fromCache||cacheOnly,isCurrent:()=>requestId===readRequestId}),...(!fromCache&&!cacheOnly?[classificationReview.entryPanel(r)]:[]));
  if(r.provenance?.branchedFrom){const origin=r.provenance.branchedFrom;evidence.append(h('section',{class:'branch-provenance'},h('h3',{},'版本接续'),button('查看父研究版本',()=>research.version(origin.versionId),'text-button'),button('父条目 / 固定修订 '+origin.revision,()=>openRecord(origin.entryId,origin.revision),'text-button')));}
  const projectName=r.kind==='project'?r.title:projects.find(p=>r.projectIds.includes(p.id))?.title;
  studio?.context(projectName||labels[r.kind]||'内容');
  commandPalette?.rememberRecent(r);
  assistant?.syncAppContext({view:'reader',title:r.title,kind:r.kind,projectId:r.kind==='project'?r.id:(r.projectIds?.[0]||''),projectTitle:projectName||''});
  const historical=!!revision&&!backlogContext?.linkedAsset?.current;
  const officeName=r.provenance?.originalName||backlogContext?.linkedAsset?.name;
  const editableOffice=r.kind==='resource'&&r.assets.length===1&&isExternallyEditable(officeName);
  const overview = [
    toolbar, r.kind === 'project' && !fromCache ? studio.overview(r) : null,
    h('div', { class: 'document-stage' }, h('div', { class: 'document-content' },
      r.kind === 'resource' && isOffice(r.provenance?.originalName) && r.assets.length ?
        officeView.section(r, () => requestId === readRequestId, { historical }) :
        editableOffice ? h('div',{class:'office-tools'},officeEditor.controls(r,{historical})) : null,
      paperHash ? paperReader.section(r,paperHash,()=>requestId===readRequestId,linkedNote,backlogContext?.paperPage) : null,
      backlogContext?.linkedAsset && !linkedMarkdown && !paperHash ? linkedOriginalPreview(r,backlogContext.linkedAsset,()=>requestId===readRequestId) : null,
      readable, indexDetails), evidence),
  ];
  const backlogPanel = backlogEligible ? projectBacklog.mount({
      restoredView, openProjectModel:windowsLocal ? () => vaultUi.projectQuestion(r) : null,
      record: r, overview, showBacklog: backlogContext?.showBacklog ?? Boolean(r.backlog), focusTaskId: backlogContext?.taskId,
      isCurrent: () => requestId === readRequestId,
      reloadOverview: () => openRecord(r.id, undefined, undefined, null, { showBacklog: false }),
    }) : null;
  projectView = backlogPanel?.getView;
  const doc = backlogContext?.documentSource;
  const back = doc ? button('返回来源文档', () => openRecord(doc.id, doc.revision), 'text-button') : backlogContext?.returnProjectId ? button('返回项目脉络',
    () => openRecord(backlogContext.returnProjectId, undefined, undefined, null, {
      showBacklog: true, taskId: backlogContext.taskId,
    }), 'text-button') : button('返回内容列表', returnToList, 'text-button');
  const missingOriginal = legacyOriginalWarning(r);
  const title=h('h1', { class: 'document-title' }, r.title);
  if(hasFileLocation(r))bindEntryFolder(title,r.id,r.revision,{hash:backlogContext?.linkedAsset?.hash});
  const readerContents = [
    h('div', { class: 'reader-breadcrumb' }, back, h('span', {}, projectName || labels[r.kind] || '内容')),
    researchReading ? studio.contextBar(researchReading, r.revision) : null,
    h('div', { class: 'document-heading' }, h('span', { class: 'document-kind' }, icon(r.kind), labels[r.kind] || '内容'), title, meta),
    missingOriginal ? h('p', { class: 'error', role: 'status', 'data-missing-original': 'true' }, missingOriginal) : null,
    fromCache ? h('p', { class: 'muted', role: 'status' }, '正在阅读本机保存的版本；修改会先保存为草稿，登录后再提交。') : null,
    welcomeProjectShortcuts(r),
    ...(backlogPanel ? [backlogPanel.body] : overview),
  ];
  reader.replaceChildren(...readerContents.filter(Boolean));
  if(backlogContext?.linkedAsset)reader.scrollTop=0;
  if (backlogPanel) await backlogPanel.start();
  if (requestId !== readRequestId) return;
  reader.focus();
  followStatusNote({
    record:r, pinned:Boolean(revision || paragraph || researchContext || backlogContext),
    current:()=>requestId===readRequestId && current===r && !editor && reader.contains(toolbar),
    visible:()=>!document.hidden && !cacheOnly && !$('#dialog').open && !window.getSelection()?.toString() &&
      (document.activeElement===document.body || reader.contains(document.activeElement)),
    latest:()=>request('/entries/'+encodeURIComponent(r.id),{timeout:6000}),
    reopen:()=>run(async()=>{
      const top=reader.scrollTop;
      await openRecord(r.id);
      if(current?.id===r.id && !editor)reader.scrollTop=top;
    }),
  });
  if(paragraph){const p=$('#p-'+paragraph);if(p){const details=p.closest('details');if(details)details.open=true;p.classList.add('located');p.scrollIntoView({block:'center'});p.focus();}}
  } finally {if(requestId===readRequestId)reader.setAttribute('aria-busy','false');}
}

function canRevealLocalFiles(){
  return nativeRemember&&windowsLocal&&identity?.role==='owner'&&!cacheOnly;
}
function hasFileLocation(record){
  return !record.deletedAt&&Boolean(record.assets?.length||record.provenance?.localOriginal||record.provenance?.folderArchive);
}
async function revealEntryFolder(id,revision,{hash,name}={}){
  if(!canRevealLocalFiles())throw Error('请在 Windows 本地库中打开所在文件夹');
  const {workspaceId,recoveryGeneration}=identity;
  const current=()=>canRevealLocalFiles()&&identity.workspaceId===workspaceId&&identity.recoveryGeneration===recoveryGeneration;
  const fixedRevision=revision??(await request('/entries/'+encodeURIComponent(id))).revision;
  const locate=asset=>{
    if(!current())throw Error('资料库已切换，请重新选择该文件');
    return invokeNative('local_workspace',{operation:'file.location.reveal',args:{
      id,revision:fixedRevision,hash:asset,name,workspaceId,recoveryGeneration,
    }});
  };
  const result=await locate(hash);
  if(result.choices?.length&&current()){
    dialog('选择要定位的文件',...result.choices.map(file=>h('section',{class:'review-row'},
      button(file.name,async()=>{$('#dialog').close();await locate(file.hash);},'secondary'),
      h('p',{class:'muted'},file.size.toLocaleString()+' 字节'))));
  }
}
function bindEntryFolder(node,id,revision,asset){
  return canRevealLocalFiles()?bindFileLocation(node,()=>revealEntryFolder(id,revision,asset)):node;
}

function isLocalMarkdownReference(record){
  return windowsLocal&&nativeRemember&&identity?.role==='owner'&&record.provenance?.localOriginal&&
    isMarkdownFilename(record.provenance.originalName);
}
function recordMarkdownText(record,linked){
  const context={entryId:record.id,revision:record.revision};
  const reference=isLocalMarkdownReference(record)?async()=>{
    const result=await invokeNative('local_workspace',{operation:'import.reference.markdown',args:{id:record.id,revision:record.revision}});
    return decodeMarkdown(Uint8Array.from(atob(result.bytes),char=>char.charCodeAt(0)));
  }:undefined;
  return readMarkdownSource(record,hash=>readAssetBlob(hash,context),linked,reference);
}

function linkedOriginalPreview(record, linked, isCurrent) {
  const image=/\.(png|jpe?g|webp|gif)$/i.test(linked.name);
  const text=dataImportFormat(linked.name)||/\.(csv|txt)$/i.test(linked.name);
  if (!record.assets.includes(linked.hash)) return null;
  const context={entryId:record.id,revision:record.revision};
  const original=bindEntryFolder(button('下载原件',()=>downloadAsset(linked.hash,context),'secondary'),
    record.id,record.revision,{hash:linked.hash});
  if (!image && !text) return h('section',{class:'markdown-body linked-original'},h('h2',{},linked.name),original);
  const content=h('div',{role:'status'},'正在读取原件…');
  if(linked.size>(image?20:1)*1024*1024)content.textContent='文件较大，可下载原件查看。';
  else readAssetBlob(linked.hash,context).then(({blob})=>{
    if(!isCurrent())return;
    if (image) {
      const url=URL.createObjectURL(blob);
      const preview=h('img',{src:url,alt:linked.name});
      preview.addEventListener('load',()=>URL.revokeObjectURL(url),{once:true});
      preview.addEventListener('error',()=>{URL.revokeObjectURL(url);content.textContent='图片暂时无法预览，可下载原件。';},{once:true});
      content.replaceChildren(preview);
      return;
    }
    if(blob.size>1024*1024){content.textContent='文件较大，可下载原件查看。';return;}
    return blob.text().then(value=>{if(isCurrent())content.replaceChildren(h('pre',{},value));});
  }).catch(()=>{if(isCurrent())content.textContent='原件暂时无法预览。';});
  return h('section',{class:'markdown-body linked-original'},h('h2',{},'原件预览'),content,original);
}

async function citeRecord(record){
  if(typeof record.body!=='string')record=await request('/entries/'+record.id);
  const paragraphs=paragraphsForRecord(record.body),position=field('段落编号（留空引用整篇）');
  position.input.type='number';position.input.min='1';position.input.max=String(paragraphs.length);position.input.step='1';
  const preview=h('p',{class:'citation-preview muted'}),error=h('p',{class:'error',role:'alert'});
  const update=()=>{error.textContent='';try{const ref=referenceForParagraph(record,position.input.value,paragraphs);preview.textContent=ref.paragraph?'第 '+ref.paragraph+' 段：'+paragraphs.find(p=>p.index===ref.paragraph).text:'将引用整篇资料的第 '+record.revision+' 版。';}catch(e){preview.textContent='';error.textContent=e.message;}};
  position.input.addEventListener('input',update);update();
  dialog('选择引用位置',h('strong',{},record.title),h('p',{class:'muted'},'当前第 '+record.revision+' 版，共 '+paragraphs.length+' 段。引用会固定到这一版本。'),position.el,preview,error,button('引用并写笔记',async()=>{let ref;try{ref=referenceForParagraph(record,position.input.value,paragraphs);}catch(e){error.textContent=e.message;position.input.focus();return;}$('#dialog').close();await editNew(derivedEntry(record,'note',ref));},'primary'));
}
async function versions(r){const cached=cacheOnly?(await store.list('record')).map(x=>x.value).filter(v=>v.id===r.id):null,all=cacheOnly?[...new Map([r,...cached].map(v=>[v.revision,v])).values()].sort((a,b)=>b.revision-a.revision):await request('/entries/'+r.id+'/versions');dialog(cacheOnly?'已下载的历史版本':'历史版本',...all.map(v=>button('版本 '+v.revision,async()=>{$('#dialog').close();await openRecord(r.id,v.revision);})));}
async function readAssetBlob(hash,context,{maxBytes=Infinity}={}){
  const cached=await store.get('asset',hash);
  let bytes=cached instanceof Blob?cached:cached?.blob,name=cached?.name;
  if(context&&!cacheOnly||!bytes||!name&&isOnline){
    if(cacheOnly)throw Error('原件尚未下载；连接并登录 NAS 后再下载');
    const response=await fetch(base+'/api/v1'+(context?'/entries/'+encodeURIComponent(context.entryId)+'/assets/'+hash+'?revision='+context.revision:'/assets/'+hash),{credentials:'include',headers:token?{Authorization:'Bearer '+token}:{}});if(!response.ok)throw Error('原件下载失败');
    if(Number(response.headers.get('Content-Length'))>maxBytes){await response.body?.cancel().catch(()=>{});throw Error('PDF 阅读器支持不超过 64 MiB 的原件。');}
    bytes=await response.blob();
    if(bytes.size>maxBytes)throw Error('PDF 阅读器支持不超过 64 MiB 的原件。');
    const encoded=response.headers.get('Content-Disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    name=encoded?decodeURIComponent(encoded):hash+'.bin';
    await store.put('asset',hash,{blob:bytes,name});
  }
  if(bytes.size>maxBytes)throw Error('PDF 阅读器支持不超过 64 MiB 的原件。');
  if(await window.WouldbagLibraryCore.hash(await bytes.arrayBuffer())!==hash)throw Error('原件校验失败，未保存到磁盘');
  return {name:name||hash+'.bin',blob:bytes};
}
async function downloadAsset(hash,context){const asset=await readAssetBlob(hash,context);await download(asset.name,asset.blob);}
async function download(name,blob){
  if(window.__TAURI__?.core?.invoke){
    const path=await window.__TAURI__.core.invoke('save_download',await blob.arrayBuffer(),{headers:{'x-wouldbag-name':encodeURIComponent(name)}});
    let receipt=$('#download-receipt');if(!receipt){receipt=h('p',{id:'download-receipt',class:'muted',role:'status'});$('#reader').append(receipt);}receipt.textContent='已保存到：'+path;notice('文件已保存到下载文件夹中的 wouldbag 目录');return path;
  }
  const a=h('a',{href:URL.createObjectURL(blob),download:name});a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);return null;
}
async function editNew(extra={}){await flushEditor();await editRecord({id:null,revision:0,title:'',body:'',kind:'note',type:'note',privacy:'private',lifecycle:'candidate',tags:[],projectIds:[],sources:[],...extra});}
async function editRecord(record,existingDraft=null){
  leaveAllHubs('library');
  const editRequest=++readRequestId;$('#reader').setAttribute('aria-busy','false');
  if(!store)throw Error('先连接一次知识库，以确定草稿所属账户');
  await flushEditor();$('.workspace').classList.add('reading');
  const draftId=existingDraft?.draftId||(record.id?record.id+':'+tabId:'new-'+crypto.randomUUID()),saved=existingDraft||await store.get('draft',draftId);
  const r=saved?{...record,...saved.patch}:record;
  const hasMarkdownOriginal=Boolean(markdownOriginalHash(r)||isLocalMarkdownReference(r));
  let editorSource=r.body??'';
  if(!saved&&hasMarkdownOriginal){
    try { editorSource=await recordMarkdownText(r); }
    catch { /* Existing indexed text remains editable when an old original is missing. */ }
  }
  if(editRequest!==readRequestId)return;
  const title=field('标题',r.title),body=field('正文',editorSource,'textarea');title.input.className='title';
  const initialText=body.input.value;
  const k=selectField('内容入口',Object.fromEntries(Object.entries(labels).filter(([key])=>['inbox','resource','note','knowledge','project','output'].includes(key))),r.kind);
  const t=selectField('内容类型',typeLabels,r.type),p=selectField('隐私等级',privacy,r.privacy),tags=field(`主题标签（最多 ${MAX_TAGS} 个，逗号分隔）`,r.tags.join(', '));
  const project=projectField(r);
  const business=selectField('业务状态',{active:'进行中',paused:'暂停',completed:'完成',deprecated:'已废弃'},r.status||'active'),scope=selectField('适用范围',{project:'当前项目',cross_project:'跨项目',global:'全局'},r.scope||'project'),evidenceKind=selectField('证据类型',{unspecified:'未说明',measured:'实测',simulation:'仿真',example:'示例',literature:'文献'},r.evidenceKind||'unspecified');
  const author=field('作者',r.author||''),doi=field('DOI',r.doi||''),sourceURL=field('来源 URL',r.sourceURL||''),note=field('附注',r.note||'','textarea');
  const status=h('span',{class:'saved-status',role:'status'},saved?'已恢复本机草稿':'尚未修改');
  if(isOffice(r.provenance?.originalName))body.input.readOnly=true;
  const fields={title,body,kind:k,type:t,privacy:p,tags,project,business,scope,evidenceKind,author,doi,sourceURL,note};
  const read=()=>{
    const edited=body.input.value!==initialText;
    const provenance=edited&&hasMarkdownOriginal?{...r.provenance,markdownBodyEdited:true}:r.provenance;
    return {...r,provenance,title:title.input.value,body:edited?body.input.value:(r.body??''),kind:k.input.value,
      type:t.input.value,privacy:p.input.value,status:business.input.value,scope:scope.input.value,
      evidenceKind:evidenceKind.input.value,author:author.input.value,doi:doi.input.value,sourceURL:sourceURL.input.value,
      note:note.input.value,tags:tags.input.value.split(/[,，]/).map(x=>x.trim()).filter(Boolean),
      projectIds:[...project.input.selectedOptions].map(o=>o.value)};
  };
  visitPage('edit:'+draftId, '编辑内容', null, '#reader');
  editor={draftId,record,baseRevision:saved?.baseRevision??record.revision,operationId:saved?.operationId||crypto.randomUUID(),fields,read,status,dirty:!!saved};
  for(const f of Object.values(fields))f.input.addEventListener('input',()=>{editor.dirty=true;status.textContent='正在保存到本机…';run(flushEditor);});
  const save=button('保存并提交',async()=>{
    if(submitting)return;
    if(read().tags.length>MAX_TAGS)throw Error(`标签最多 ${MAX_TAGS} 个，请精简后保存。`);
    submitting=true;const editing=editor;
    save.disabled=true;Object.values(fields).forEach(f=>f.input.disabled=true);
    try{await flushEditor();await draftWrite;const result=await submitDraft(draftId);if(result&&editor===editing){editor=null;await returnToList(false);await openFromList(result.id);}}
    finally{submitting=false;save.disabled=false;Object.values(fields).forEach(f=>f.input.disabled=false);}
  },'primary');
  $('#reader').replaceChildren(h('p',{class:'eyebrow'},record.id?'编辑内容':'新建内容'),h('div',{class:'editor'},title.el,h('div',{class:'form-row'},k.el,t.el,p.el),h('div',{class:'form-row'},project.el,tags.el),body.el,h('details',{},h('summary',{},'来源与分类'),h('div',{class:'form-row'},business.el,scope.el,evidenceKind.el),author.el,doi.el,sourceURL.el,note.el),h('div',{class:'editor-footer'},save,button('保留草稿并返回',async()=>{await flushEditor();editor=null;if (!await pageHistory.back()) await returnToList();}),status)));
  title.input.focus();await draftCount();
}
let draftWrite=Promise.resolve();
async function flushEditor(){
  const e=editor;if(!e?.dirty)return draftWrite;
  const draft={draftId:e.draftId,entryId:e.record.id,baseRevision:e.baseRevision,operationId:e.operationId,patch:e.read(),updatedAt:new Date().toISOString()};
  draftWrite=draftWrite.catch(()=>{}).then(async()=>{const previous=await store.get('draft',e.draftId);if(previous?.pending)draft.pending=previous.pending;if(previous?.conflict)draft.conflict=previous.conflict;await store.put('draft',e.draftId,draft);e.status.textContent='草稿已保存在本机';await draftCount();});return draftWrite;
}
async function submitDraft(id){
  const d=await store.get('draft',id);if(!d)return null;
  if(!d.patch.title.trim())throw Error('请填写标题');
  if(d.conflict)throw Error('这份修改已保留为冲突候选。请在待审中心处理，或在本机草稿中另存新笔记。');
  if(!d.pending){d.pending={entryId:d.entryId,baseRevision:d.baseRevision,patch:d.patch,operationId:d.operationId};await store.put('draft',id,d);}
  const p=d.pending;
  let result;
  try{result=await request(p.entryId?'/entries/'+p.entryId:'/entries',{method:p.entryId?'PATCH':'POST',data:p.entryId?{baseRevision:p.baseRevision,patch:p.patch}:p.patch,key:p.operationId});}
  catch(e){
    if([400,409,413,422].includes(e.status)&&e.data?.error?.code!=='IDEMPOTENCY_MISMATCH'){
      const rejected=await store.get('draft',id);
      if(rejected){delete rejected.pending;rejected.operationId=crypto.randomUUID();if(e.data?.error?.code==='REVISION_CONFLICT')rejected.conflict=e.data.error.conflictId;await store.put('draft',id,rejected);if(editor?.draftId===id)editor.operationId=rejected.operationId;}
    }
    if(e.status===401)e.message='请通过“连接与设备”重新登录后再提交；原提交编号和草稿均已保留';
    throw e;
  }
  cacheOnly=false;
  const latest=await store.get('draft',id);
  const hasNewer=latest&&JSON.stringify(latest.patch)!==JSON.stringify(p.patch);
  if(!hasNewer)await store.remove('draft',id);
  else if(latest){latest.entryId=result.record.id;latest.baseRevision=result.record.revision;latest.operationId=crypto.randomUUID();delete latest.pending;await store.put('draft',id,latest);}
  await store.put('record',result.record.id,result.record);await draftCount();
  if(hasNewer){if(editor?.draftId===id){editor.record=result.record;editor.baseRevision=result.record.revision;editor.operationId=latest.operationId;}notice('上次提交已确认，新的修改仍作为草稿保留');return null;}
  if(editor?.draftId===id){editor.dirty=false;editor.record=result.record;editor.baseRevision=result.record.revision;editor.operationId=crypto.randomUUID();}
  notice(windowsLocal?'已保存到 Windows 本地库':'已保存到资料库');return result.record;
}
async function showDrafts(){
  await flushEditor();const drafts=await store.list('draft');
  dialog('本机草稿',h('p',{class:'muted'},'每份草稿会保留编辑时的版本。提交有冲突时，服务器和本机内容都会保留。'),...drafts.map(d=>h('div',{class:'review-row'},h('strong',{},d.value.patch.title||'未命名草稿'),h('p',{class:'muted'},d.value.updatedAt+(d.value.conflict?' · 有冲突':'')),button('继续编辑',async()=>{$('#dialog').close();await editRecord({...d.value.patch,id:d.value.entryId,revision:d.value.baseRevision},d.value);}),button('提交',async()=>{const saved=await submitDraft(d.id);if(saved&&editor?.draftId===d.id){editor=null;await openRecord(saved.id);}await showDrafts();}),d.value.conflict?button('另存为新笔记',async()=>{const copy={...d.value,entryId:null,baseRevision:0,operationId:crypto.randomUUID(),patch:{...d.value.patch,title:d.value.patch.title+' · 修改副本',lifecycle:'candidate'}};delete copy.pending;delete copy.conflict;await store.put('draft',d.id,copy);const saved=await submitDraft(d.id);if(saved&&editor?.draftId===d.id){editor=null;await openRecord(saved.id);}await showDrafts();}):null)),!drafts.length?h('p',{},'暂无草稿'):null);
}
function citedClaims(claims) {
  return claims.map(claim => h('div', { class: 'cited-claim' }, h('p', {}, claim.text),
    h('div', { class: 'claim-sources' }, (claim.citations ?? []).map((source, index) => {
      const position = source.page ? ' · 第 ' + source.page + ' 页' : source.paragraph ? ' · 段落 ' + source.paragraph : '';
      return button('来源 ' + (index + 1) + ' · 版本 ' + source.revision + position, async () => {
        $('#dialog').close();
        await openRecord(source.id, source.revision, source.paragraph, null,
          source.page ? { paperPage: source.page, showPaperOriginal: true } : null);
      }, 'quiet');
    }))));
}
async function showReviews(expectedListId=listRequestId){
  const all=await request('/proposals');if(expectedListId!==listRequestId)return;$('.workspace').classList.add('reading');$('#count').textContent=all.filter(x=>x.state==='pending').length+' 项待审';
  $('#reader').replaceChildren(h('p',{class:'eyebrow'},'REVIEW'),h('h2',{},'待审中心'),h('p',{class:'muted'},'候选内容与正式知识分开保存。AI 结果接收后仍为候选，晋级需要单独审核。'),...all.map(p=>h('section',{class:'review-row'},h('strong',{},p.data.proposed?.title||({promote:'知识晋级',conflict:'编辑冲突'}[p.data.kind]||'待审项')),h('p',{class:'muted'},p.data.kind+' · '+p.state),...(p.data.kind==='ai'&&Array.isArray(p.data.proposed?.provenance?.claims)?citedClaims(p.data.proposed.provenance.claims):[h('pre',{},p.data.proposed?.body||('目标：'+p.data.targetId+' · 版本 '+p.data.baseRevision))]),...(p.state==='pending'?[button(p.data.kind==='conflict'?'另存这份修改':'通过',async()=>{await request('/proposals/'+p.id,{method:'POST',data:{decision:'approve'},key:crypto.randomUUID()});await showReviews();}),button('驳回',async()=>{await request('/proposals/'+p.id,{method:'POST',data:{decision:'reject'},key:crypto.randomUUID()});await showReviews();})]:[]))));
}
function uploadFile(file,hash,onProgress){
  // XHR exposes byte progress while retaining the existing auth and origin policy.
  return new Promise((resolve,reject)=>{
    if(!base)return reject(Error('请先设置 NAS 服务地址'));
    const xhr=new XMLHttpRequest();xhr.open('POST',base+'/api/v1/assets');xhr.timeout=120000;xhr.withCredentials=!nativeRemember;
    xhr.setRequestHeader('X-Wouldbag-Client','1');if(token)xhr.setRequestHeader('Authorization','Bearer '+token);
    xhr.setRequestHeader('Content-Type',dataImportMime(file.name)||file.type||'application/octet-stream');xhr.setRequestHeader('X-File-Name',encodeURIComponent(file.name));xhr.setRequestHeader('X-File-Sha256',hash);
    xhr.upload.onprogress=e=>{if(e.lengthComputable)onProgress(e.loaded/e.total*100);};
    xhr.onload=()=>{try{const result=JSON.parse(xhr.responseText);if(xhr.status<200||xhr.status>=300)throw Error(result.error?.message||'原件上传失败');connection(true);resolve(result);}catch(e){reject(e);}};
    xhr.onerror=xhr.ontimeout=()=>{connection(false);reject(Error('原件上传未确认，请重试此文件'));};xhr.send(file);
  });
}
const legacyImportServers=new Set();
async function lookupImported(hash,context={}){
  if(!legacyImportServers.has(base)){
    try{return (await request('/imports/'+hash+'?context=1&'+new URLSearchParams([...(context.projectIds||[]).map(id=>['projectId',id]),['purpose',context.provenance?.importPurpose||'']]))).record;}
    catch(e){if(e.status!==404)throw e;legacyImportServers.add(base);}
  }
  // NAS 0.1.10 compatibility: owner export covers entries beyond the 500-row list limit,
  // including trash. Recheck each file/retry and preserve the original import hash key.
  const exported=await request('/export');
  return exported.entries.find(r=>r.kind!=='project'&&r.assets?.includes(hash)&&sameImportContext(r,context))||null;
}
const parseLibraryFile=file=>dataImportFormat(file.name)?parseDataImport(file):readLocalFile(file);
const importQueue=new ImportQueue({
  hash:value=>window.WouldbagLibraryCore.hash(value),
  lookup:lookupImported,
  upload:uploadFile,parse:parseLibraryFile,
  update:(id,retry)=>request('/entries/'+id,{method:'PATCH',data:{baseRevision:retry.baseRevision,patch:retry.patch},key:retry.key}),
  save:(data,key)=>legacyImportServers.has(base)?request('/entries',{method:'POST',data,key}):request('/imports',{method:'POST',data,key})
});
async function importDialog(droppedFiles=[],copyOnly=false){
  if(nativeRemember&&!copyOnly)return workspace.managedImport();
  const file=h('input',{'data-transient':'',type:'file',multiple:'',accept:copyImportExtensions.join(','),'aria-label':'选择一批资料'});
  const drop=h('div',{class:'import-drop',tabindex:'0',role:'button','aria-label':'拖入资料或按回车选择文件'},'拖入 JSONL / NDJSON、JSON、TSV、文本或文档，或点击选择');
  const list=h('div',{class:'import-items'}),summary=h('p',{class:'muted',role:'status'}),purpose=field('本次用途（可选）','');
  const add=files=>{importQueue.add(files,$('#project-filter').value?[$('#project-filter').value]:[],purpose.input.value);file.value='';};
  file.onchange=()=>add(file.files);drop.onclick=()=>file.click();drop.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();file.click();}};
  drop.ondragover=e=>{e.preventDefault();drop.classList.add('dragging');};drop.ondragleave=()=>drop.classList.remove('dragging');drop.ondrop=e=>{e.preventDefault();drop.classList.remove('dragging');add(e.dataTransfer.files);};
  const start=button('开始导入',()=>importQueue.start(undefined,{importPurpose:purpose.input.value}),'primary');
  const stateLabels={waiting:'等待上传',hashing:'校验原件',uploading:'上传原件',parsing:'提取正文',saving:'保存到资料库',success:'已保存到资料库',duplicate:'已有相同原件 · 已跳过',failed:'失败'};
  const render=()=>{
    start.disabled=importQueue.running||!importQueue.items.some(i=>i.state==='waiting');
    summary.textContent=`共 ${importQueue.items.length} 项 · 已保存 ${importQueue.items.filter(i=>i.state==='success').length} · 已跳过 ${importQueue.items.filter(i=>i.state==='duplicate').length} · 失败 ${importQueue.items.filter(i=>i.state==='failed').length}。关闭窗口后可重新打开查看；退出客户端前请完成重试。`;
    list.replaceChildren(...importQueue.items.map(item=>h('div',{class:'review-row'},h('strong',{},item.file.name),h('p',{class:item.state==='failed'?'error':'muted'},stateLabels[item.state]+(item.record?.deletedAt?'（在回收站，可恢复）':'')+(item.error?'：'+item.error:'')+importWarningText(item)),
      dataPreviewMessage(item.record?.provenance?.dataPreview)?h('p',{class:'muted'},dataPreviewMessage(item.record.provenance.dataPreview)):null,
      h('progress',{value:String(item.progress),max:'100','aria-label':item.file.name+' 导入进度'}),item.state==='failed'&&item.supported?button('重试此文件',()=>importQueue.start(item.id)):item.warning&&item.record?button('重试提取正文',()=>importQueue.retryBody(item.id)):null)));
    list.querySelectorAll('button').forEach(b=>b.disabled=importQueue.running);
  };
  importQueue.onChange=render;if(droppedFiles?.length)add(droppedFiles);render();
  const exampleAction=usableWelcome()?button('试读内置资料',()=>openWelcomeExample('resourceId'),'secondary'):null;
  if(exampleAction)exampleAction.id='welcome-import-example';
  dialog('批量导入资料',exampleAction,drop,file,h('p',{class:'muted'},'浏览器导入上传副本，保留电脑源文件。要在入库后移入系统回收站，请使用 Windows 本地库的托管导入。相同项目与用途的重复项不再新建；新项目或用途保留独立记录，底层原件复用。'),purpose.el,summary,start,list,button('查看资料库',async()=>{if(importQueue.running)throw Error('请等待当前批次完成');$('#dialog').close();await loadList();}));
  dialog.guard({busy:()=>importQueue.running});
}
function askDialog(selection) { return assistant.open(selection); }
async function exportData(){const result=await request('/export');await download('wouldbag-'+new Date().toISOString().slice(0,10)+'.json',new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));notice(windowsLocal?'已导出结构化 JSON；完整原件与历史请在备份设置生成':'已导出结构化知识；完整原件备份由 NAS 服务生成');}
const {renderRecords,listPosition,closeMenu,projectField,showMenu,confirmTrash,updateSelection,markCurrentRecord,bindFileLocation}=installManagement({h,button,dialog,field,selectField,request,download,storeRef:()=>store,loadList,flushEditor,openRecord:openFromList,run,getRecords:()=>records,getProjects:()=>projects,getSelection:()=>selectedIds,setSelection:v=>selectedIds=v,getAnchor:()=>selectionAnchor,setAnchor:v=>selectionAnchor=v,managementPatch,selectIds,manageRelations:r=>linkage.manage(r),deriveEntry:(r,k)=>k==='cite'?citeRecord(r):linkage.derive(r,k),isOffline:()=>cacheOnly||!isOnline,askRecords:askDialog,recordContext:r=>studio?.contextFor(r.id,r.revision),recordCaption:r=>[(kindCaptions[r.kind]||r.kind)+' · '+(life[r.lifecycle]||r.lifecycle),privacy[r.privacy]+' · v'+r.revision],
  fileLocationAction:r=>canRevealLocalFiles()&&hasFileLocation(r)
    ?()=>revealEntryFolder(r.id,r.revision,{name:r.matchedAttachment}):null});
const officeEditor=installOfficeEditor({h,button,dialog,closeDialog:()=>$('#dialog').close(),notice,invoke:invokeNative,request,
  readAsset:readAssetBlob,getCurrent:()=>current,openRecord,canRefresh:()=>!editor,getContext:()=>{
    if(!nativeRemember||!isOnline||cacheOnly||identity?.role!=='owner')return null;
    if(windowsLocal)return {key:JSON.stringify(['local',identity.workspaceId,identity.recoveryGeneration])};
    if(!nasOfficeAvailable)return null;
    const scope={base,workspaceId:identity.workspaceId,recoveryGeneration:identity.recoveryGeneration,principalId:identity.principalId};
    return {key:JSON.stringify(scope),scope};
  }});
const officeView=installOfficePreview({h,button,readAsset:readAssetBlob,invoke:invokeNative,isLocal:()=>windowsLocal,editor:officeEditor});
const chatGpt=installChatGptPlan({h,button,dialog,invoke:invokeNative});
const aiSettings=installAiSettings({h,button,field,selectField,dialog,invoke:invokeNative,native:nativeRemember,notice,chatGpt,
  openVault:()=>vaultUi.open()});
const vaultUi=installProjectKeyVault({h,button,field,selectField,dialog,call:(operation,args={})=>invokeNative('local_workspace',{operation,args}),
  projects:async()=> (await allEntries(request,'/entries?kind=project')).records});
const assistantScope=()=>JSON.stringify([windowsLocal,base,token,identity?.workspaceId,identity?.recoveryGeneration]);
const workbench=installWorkbenchTools({h,button,dialog,field,request,run,scope:assistantScope,
  available:()=>workbenchAvailable&&!cacheOnly&&identity?.role==='owner',
  getProjects:()=>projects.filter(p=>!p.deletedAt&&p.lifecycle!=='archived'&&p.privacy!=='restricted'),
  getProjectId:()=>current?.kind==='project'?current.id:current?.projectIds?.[0]||$('#project-filter').value,
  refreshLibrary:()=>loadList(cacheOnly,true,null,false)});
function updateWorkbenchButtons(){
  const visible=workbenchAvailable&&identity?.role==='owner'&&!cacheOnly;
  $('#workbench-trust').hidden=!visible;
  assistant.toggleWorkspaceTools(visible);
}
const assistant=installAssistant({h,button,scope:assistantScope,getSources:()=>current?[current]:[],
  answer:createAssistantRequest({request,invoke:invokeNative,chatGpt,scope:assistantScope}),
  jobs:()=>request('/jobs'),openRecord,openSettings:aiSettings,native:nativeRemember,
  onOpenPalette:()=>commandPalette?.open(),
  onOpenReviews:()=>aiHub?.show('reviews'),
  openWorkspaceTools:async()=>{
    await flushEditor();
    if(welcome.teaching('assistant')){
      const ids=await welcome.example();
      if(!ids)throw Error('请先准备合成示例。');
      return workbench.open({lesson:{projectId:ids.projectId,op:'search'}});
    }
    await workbench.open();
  },
  fullscreenWindow:enabled=>invokeNative('set_reader_fullscreen',{enabled})});
async function exitDesktop(){await flushEditor();await invokeNative('exit_desktop');}
if(nativeRemember){
  const minimize=button('–',()=>invokeNative('minimize_desktop'),'quiet desktop-minimize');
  minimize.title='最小化到系统托盘';minimize.setAttribute('aria-label',minimize.title);
  ($('.topbar-right')||$('.topbar')).append(minimize);
  window.__TAURI__.event.listen('wouldbag-exit-requested',()=>run(exitDesktop));
}
const paperReader=installPaperReader({h,button,dialog,field,notice,request,invoke:invokeNative,readAsset:readAssetBlob,
  native:()=>nativeRemember,historyStore:()=>store,openNote:id=>openRecord(id),canWrite:canWritePaperNote,chatGpt,openAiSettings:aiSettings});
const workspaceLayout=installLayout({invoke:invokeNative,native:nativeRemember,notice});
let welcomeAvailable=false,guideOwnsAssistant=false;
function usableWelcome(){return welcomeAvailable&&localPreview&&!cacheOnly&&identity?.role==='owner';}
function welcomeScope(){return identity?JSON.stringify([base,identity.workspaceId,identity.recoveryGeneration,identity.principalId]):'';}
function cleanWelcomeDialog(){
 const active=$('#dialog');
 if(!active.open)return true;
 if(!dialog.mayLeave())return false;
 active.close();return true;
}
async function navigateWelcomeExample(ids,recordKey=null,search=''){
 if(!ids)throw Error('请先准备内置合成示例。');
 if(!cleanWelcomeDialog())throw Error('请先处理当前弹窗中的操作或草稿。');
 await flushEditor();libraryViewMode='list';kind='';activeEntryFilters={};
 const projectPicker=$('#project-filter');$('#query').value='';
 await loadList(false,true,null,false);
 if(![...projectPicker.options].some(o=>o.value===ids.projectId))throw Error('示例项目当前不可用。');
 projectPicker.value=ids.projectId;$('#query').value=search;
 await loadList(false,false,null,false);
 if(recordKey)await openRecord(ids[recordKey]);
}
async function openWelcomeExample(recordKey='projectId'){
 if(!cleanWelcomeDialog())return;
 const ids=await welcome.example(true);
 return navigateWelcomeExample(ids,recordKey);
}
async function ensureWelcome(name,{ids}={}){
 if(name==='unlock'){
  workspaceLayout.restoreAfterGuide();
  if(guideOwnsAssistant){guideOwnsAssistant=false;await assistant.minimizeForGuide();}
  return true;
 }
 if(name==='storage'){await settings('storage');return true;}
 if(name==='clean')return cleanWelcomeDialog();
 if(!cleanWelcomeDialog())throw Error('请先处理当前弹窗中的操作或草稿。');
 if(name==='home'){await studio.show();return true;}
 if(name==='sidebar'){
  if(guideOwnsAssistant){guideOwnsAssistant=false;await assistant.minimizeForGuide();}
  workspaceLayout.revealForGuide();return true;
 }
 if(name==='sample-resource')return navigateWelcomeExample(ids,'resourceId');
 if(name==='sample-search')return navigateWelcomeExample(ids,null,'虚构');
 if(name==='sample-history'){
  await navigateWelcomeExample(ids,'noteId');
  const versions=$('[data-welcome-versions]');
  if(versions?.closest('details'))versions.closest('details').open=true;
  return true;
 }
 if(name==='sample-assistant'){
  await navigateWelcomeExample(ids,'projectId');
  guideOwnsAssistant=true;
  return assistant.minimizeForGuide();
 }
 if(name==='sample-tasks'){
  await navigateWelcomeExample(ids,'projectId');
  await workbench.open({lesson:{projectId:ids.projectId,op:'tasks'}});
  return true;
 }
}
const welcome=installWelcome({request,scope:welcomeScope,available:usableWelcome,ensure:ensureWelcome,onFinish:showWelcomeFinish,report:m=>notice(m,true)});
const gettingStarted=installPractice({h,button,field,dialog,request,scope:welcomeScope,available:usableWelcome,
 showRecord:(projectId,recordId)=>navigateWelcomeExample({projectId,recordId},'recordId')});
async function openGettingStarted(){
 if(!cleanWelcomeDialog())return;
 await flushEditor();
 if(usableWelcome())return gettingStarted.open();
}
async function showWelcomeFinish(){
 if(!usableWelcome()||!cleanWelcomeDialog())return;
 dialog('新手教程已结束',
   h('p',{},'刚才的指引和任务、助手模拟不会替你提交资料。现在可以自愿做一次真实的本机练习，或直接回工作台。'),
   h('p',{class:'muted'},'路径：新建我的项目 → 导入合成文件 → 搜到它 → 保存一条关联笔记。每一步由你自己确认。以后可从首页或设置重新打开。'),
   h('div',{class:'wb-header-actions'},button('开始动手练习',openGettingStarted,'primary'),
   button('先回工作台',async()=>{ $('#dialog').close();await studio.show();},'secondary')));
}
function welcomeProjectShortcuts(record){
 if(!usableWelcome()||record.kind!=='project'||record.deletedAt||record.provenance?.builtInExample!=='wouldbag-onboarding-v1')return null;
 const jump=key=>async()=>{
  const ids=await welcome.example();
  if(ids?.projectId!==record.id)throw Error('该内置合成示例已不可用。');
  if(key==='taskId')return workbench.open({lesson:{projectId:ids.projectId,op:'tasks'}});
  return navigateWelcomeExample(ids,key);
 };
 return h('section',{class:'wb-welcome-callout','aria-label':'示例工作流'},
  h('div',{},h('h2',{},'用三步走完示例'),h('p',{},'这是合成资料；不读取电脑上的其他项目。')),
  h('div',{class:'wb-header-actions'},
   button('读示例资料',jump('resourceId'),'secondary'),button('看示例笔记',jump('noteId'),'secondary'),button('查看示例任务',jump('taskId'),'secondary')));
}
function homeWelcomeCallout(){
 if(!usableWelcome())return null;
 const open=button('打开示例项目',()=>openWelcomeExample(),'primary');open.id='welcome-example';
 const learn=button('新手教程',()=>welcome.open(),'secondary');
 const practice=button('入门动手练习',openGettingStarted,'secondary');practice.id='welcome-practice-home';
 return h('section',{class:'wb-welcome-callout','aria-label':'从示例开始'},h('div',{},h('h2',{},'没有资料也能开始'),h('p',{},'在一个独立的合成项目里，读资料、看笔记版本，再检查任务。')),h('div',{class:'wb-header-actions'},open,learn,practice));
}
const annotationLinks=installAnnotationLinks({h,button,dialog,request,openRecord,bindEntryFolder,openVersion:id=>research.version(id)});
runtimeStatus=installRuntimeStatus({h,button,dialog,request,getScope:()=>[base,token,identity?.workspaceId,identity?.recoveryGeneration].join(':'),
  getMcpAccess: async () => {
      if (!nativeRemember || !windowsLocal || identity?.role !== 'owner') return null;
    const status = await invokeNative('local_workspace', { operation: 'mcp.import.status', args: {} });
    return { ...status, title: projects.find(project => project.id === status.projectId)?.title };
  },
});
const research=installResearch({h,button,field,dialog,request,notice,openRecord,flushEditor,download,openRuntimeStatus:()=>runtimeStatus.open(),openAnnotation:(v,a)=>annotationLinks.open(v,a)});
const deliveries=installDeliveryPanel({h,button,dialog,request,openRecord,bindEntryFolder,openVersion:research.version});
const classificationReview=installClassification({h,button,field,dialog,request,notice,openRecord,getScope:()=>identity?workspaceCacheKey(windowsLocal?'windows-local':base,identity):''});
const linkage=installRelations({h,button,dialog,field,request,openRecord,editNew,projectField,flushEditor,notice,bindEntryFolder,openSettings:settings,isOffline:()=>cacheOnly||!isOnline,labels,showProjectKind:async(projectId,nextKind)=>{await flushEditor();kind=nextKind;$('#project-filter').value=projectId;$('#query').value='';await loadList();}});
$('#workbench-trust').onclick=()=>run(async()=>{await flushEditor();await workbench.trust();});
$('#access-settings').onclick=()=>run(()=>settings('ai'));
$('#settings').onclick=()=>run(()=>settings('connection'));$('#new').onclick=()=>run(()=>editNew({kind:['inbox','resource','note','knowledge','project','output'].includes(kind)?kind:'note',type:kind==='project'?'project':kind==='output'?'output':kind==='resource'?'reference':kind==='knowledge'?'concept':'note',projectIds:$('#project-filter').value?[$('#project-filter').value]:[]}));$('#home').onclick=()=>run(()=>studio.show());$('#drafts').onclick=()=>run(showDrafts);$('#import').onclick=()=>run(importDialog);$('#ask').onclick=()=>run(askDialog);$('#export').onclick=()=>run(exportData);
$('#library-nav').onclick=()=>run(async()=>{await flushEditor();libraryViewMode='list';kind='';await loadList(cacheOnly,false);});
$('#cmd-palette-trigger')?.addEventListener('click',()=>run(()=>commandPalette?.open()));
$('#sidebar-new-project').onclick=()=>run(()=>editNew({kind:'project',type:'project'}));
$('#search-form').onsubmit=e=>{e.preventDefault();run(async()=>{await flushEditor();await loadList(cacheOnly,false);});};$('#project-filter').onchange=()=>run(async()=>{await flushEditor();await loadList(cacheOnly,false);});
$('#trash').onclick=()=>run(async()=>{await flushEditor();kind='trash';$('#query').value='';await loadList();});
const themeKey='wouldbag-theme-mode-v1';
function applyThemeMode(mode){
  const dark=mode==='dark';
  if(dark)document.documentElement.dataset.theme='dark';else delete document.documentElement.dataset.theme;
  const toggle=$('#theme-toggle');
  if(toggle){
    toggle.replaceChildren(icon(dark?'sun':'moon'));
    toggle.title=dark?'切换到浅色纸墨主题':'切换到深色夜研主题';
    toggle.setAttribute('aria-label',toggle.title);
  }
}
applyThemeMode(localStorage.getItem(themeKey)||'light');
$('#theme-toggle')?.addEventListener('click',()=>{
  const next=document.documentElement.dataset.theme==='dark'?'light':'dark';
  localStorage.setItem(themeKey,next);
  applyThemeMode(next);
});
document.addEventListener('keydown',e=>{
  if(document.querySelector('dialog[open]')||e.isComposing)return;
  const inInput=e.target instanceof HTMLElement&&['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName)||e.target?.isContentEditable;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();if(commandPalette)run(()=>commandPalette.open());else{$('#query')?.focus();$('#query')?.select();}return;}
  if(!inInput&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&e.key==='/'){e.preventDefault();$('#query')?.focus();}
});
window.addEventListener('offline',()=>{cacheOnly=true;connection(false);});window.addEventListener('online',()=>{if(!cacheOnly)run(connect);});
window.addEventListener('beforeunload',e=>{if(editor?.dirty || ($('#dialog').open && dialogNav.dirty())){if(editor?.dirty)flushEditor();e.preventDefault();e.returnValue='';}});
document.addEventListener('visibilitychange',()=>{if(document.hidden)run(flushEditor);});
if('serviceWorker' in navigator&&location.protocol.startsWith('http')&&!location.hostname.includes('tauri'))navigator.serviceWorker.register('sw.js').catch(()=>{});
const cloudDriveUi=installCloudDriveUi({h,button,dialog,notice,invoke:invokeNative,
  canUse:()=>nativeRemember&&windowsLocal&&identity?.role==='owner'&&!cacheOnly,
  openExisting:plan=>workspace.confirmOpen(plan)});
const workspace=installWorkspace({openNAS:settings,h,field,selectField,button,dialog,notice,run,invoke:invokeNative,flushEditor,loadList,isLocal:()=>windowsLocal,onCopyDrop:files=>importDialog(files,true),getRemoteContext:async()=>{if(!base||!token||!identity)throw Error('请先登录目标 NAS');const health=await request('/health');return {base,token,instanceId:identity.instanceId,managed:health.managedImports===1};},parse:parseLibraryFile,activate:async boot=>{
  windowsLocal=true;base=boot.base;setToken(boot.token);nativeBoundInstance=boot.instanceId;rememberedLogin=null;identity=null;store=null;editor=null;current=null;projects=[];projectOptionsKey='';$('#dialog').close();await connect();$('#connection').textContent='Windows 本地库';
}});
for(const [id,name] of [['new','add'],['import','import'],['drafts','note'],['settings','settings']]){$('#'+id)?.prepend(icon(name));}
const appearanceKey='wouldbag-studio-appearance-v1';
const browserAppearance=installAppearance({h,button,dialog,notice,load:async()=>{try{return JSON.parse(localStorage.getItem(appearanceKey)||'{}');}catch{return {};}},save:async patch=>{localStorage.setItem(appearanceKey,JSON.stringify(patch));return patch;}});
$('#appearance').onclick=()=>run(async()=>{await flushEditor();return nativeRemember?workspace.appearance():browserAppearance.open();});
$('#appearance').prepend(icon('layers'));
if(!nativeRemember){let saved={};try{saved=JSON.parse(localStorage.getItem(appearanceKey)||'{}');}catch{}applyAppearance(saved.appearance);}
if(nativeRemember)window.__TAURI__.event.listen('wouldbag-files-dropped',()=>run(()=>workspace.acceptDropped()));
studio=installStudio({onVisit:visitPage,onEnter:()=>leaveAllHubs('studio'),h,button,request,notice,flushEditor,openVersion:id=>research.version(id),openStages:r=>research.project(r),createProject:()=>editNew({kind:'project',type:'project'}),createNote:()=>editNew(),importFiles:importDialog,welcomeCallout:homeWelcomeCallout,getScope:()=>identity?workspaceCacheKey(windowsLocal?'windows-local':base,identity):'unconnected',getDraftCount:async()=>store?(await store.list('draft')).length:0,canUseBacklog:projectOwner,onContextSync:ctx=>assistant?.syncAppContext(ctx),goKind:async next=>{await flushEditor();libraryViewMode='list';kind=next;$('#query').value='';$('#project-filter').value='';await loadList();},goProjects:()=>projectsHub?.show(),goMatrix:openMatrixView,goIdeas:()=>ideas?.show(),goAiHub:tab=>aiHub?.show(tab),openClassification:()=>classificationReview.dashboard(),captureIdea:()=>ideas?.capture(),openProjectBacklog:async id=>{await flushEditor();libraryViewMode='list';kind='project';$('#query').value='';$('#project-filter').value='';await loadList(cacheOnly,true,null,false);await openRecord(id,undefined,undefined,null,{showBacklog:true});},openProjectTask:async(id,taskId)=>{await flushEditor();libraryViewMode='list';kind='project';$('#query').value='';$('#project-filter').value='';await loadList(cacheOnly,true,null,false);await openRecord(id,undefined,undefined,null,{showBacklog:true,taskId});},openRecord:async id=>{await flushEditor();libraryViewMode='list';kind='';$('#query').value='';$('#project-filter').value='';await loadList(cacheOnly,true,null,false);await openRecord(id);}});
ideas=installIdeas({onVisit:visitPage,h,button,field,selectField,dialog,notice,request,download,flushEditor,leaveStudio:()=>leaveAllHubs('ideas'),getScope:()=>identity?workspaceCacheKey(windowsLocal?'windows-local':base,identity):'unconnected',
  openProject:async (id,taskId)=>{ideas.leave();await loadList(cacheOnly,true,null,false);await openRecord(id,undefined,undefined,null,taskId?{showBacklog:true,taskId}:null);},
  canUseTechnology:()=>windowsLocal&&technologyAvailable&&projectOwner(),canValidate:()=>windowsLocal&&ideaValidationAvailable&&projectOwner()});
const openProjectPackage = installProjectPackage({
  h, button, dialog, notice, request, getBase: () => base, invoke: invokeNative, closeDialog: () => $('#dialog').close(),
  isNativeLibrary: () => windowsLocal, canExport: projectOwner,
});
const openMcpImportSettings = installMcpImportSettings({
  h, button, dialog, invoke: invokeNative,
  canAuthorize: () => windowsLocal && !cacheOnly && identity?.role === 'owner',
});
const openLibraryImport = installLibraryImport({
  h, button, dialog, request, invoke: invokeNative,
  isNativeLibrary: () => windowsLocal, canImport: projectOwner, storeRef: () => store,
  reload: () => { $('#dialog').close(); return loadList(); },
});
const projectBacklog = installProjectBacklog({
  h, button, dialog, request, download, notice,
  closeDialog: () => $('#dialog').close(),
  openProjectPackage,
  openMcpImportSettings,
  openLibraryImport,
  getBase: () => base,
  isLocalOwner: () => windowsLocal && projectOwner(),
  isProjectOwner: projectOwner,
  hasNasBridge: () => !windowsLocal && nasBridgeAvailable && projectOwner(),
  openProject: async id => {
    await flushEditor();
    kind = 'project';
    $('#query').value = '';
    $('#project-filter').value = '';
    await loadList(cacheOnly,true,null,false);
    await openRecord(id, undefined, undefined, null, { showBacklog: true });
  },
  openStages: record => research.project(record),
  openDeliveries: record => deliveries.project(record),
  bindEntryFolder,
  openEvidence: async (ref, projectId, taskId) => {
    if (ref.type === 'version') return research.version(ref.id);
    if (ref.type === 'receipt') return deliveries.receipt(ref.id);
    const reading = { returnProjectId: projectId, taskId };
    if (ref.asset) {
      const { files } = await request('/project-backlog/' + encodeURIComponent(projectId) + '/evidence/' +
        encodeURIComponent(ref.id) + '?revision=' + ref.revision);
      const file = files.find(item => item.hash === ref.asset);
      if (!file) throw Error('固定原件已不可用，请核对关联的资料修订。');
      Object.assign(reading, { linkedAsset: file, paperPage: ref.page, showPaperOriginal: true });
    }
    return openRecord(ref.id, ref.revision, undefined, null, reading);
  },
  loadReferences: async id => {
    const [entries, { versions }, { deliveries: batches }] = await Promise.all([
      allEntries(request, '/entries?projectId=' + encodeURIComponent(id)),
      request('/projects/' + encodeURIComponent(id) + '/research-versions'),
      request('/deliveries?projectId=' + encodeURIComponent(id)),
    ]);
    return [
      ...entries.records.filter(entry => entry.id !== id && !entry.deletedAt).map(entry => ({
        label: entry.title + ' · 修订 ' + entry.revision, ref: { type: 'entry', id: entry.id, revision: entry.revision },
      })),
      ...versions.filter(version => !version.deletedAt).map(version => ({
        label: '研究版本 · ' + version.name, ref: { type: 'version', id: version.id },
      })),
      ...batches.filter(batch => batch.receipt && !batch.requiresReconciliation).map(batch => ({
        label: '交付回执 · ' + batch.sourceDeliveryId, ref: { type: 'receipt', id: batch.id },
      })),
    ];
  },
});
const chatImport=installChatImport({h,button,selectField,dialog,projects:()=>projects,
  currentProject:()=>current?.kind==='project'?current.id:$('#project-filter').value,
  canImport:projectOwner,
  openPlan:async project=>{
    await openRecord(project.id,undefined,undefined,null,{showBacklog:true});
    return projectBacklog.openChatImport(project.id);
  },
  openReceipts:async project=>{
    await openRecord(project.id,undefined,undefined,null,{showBacklog:true});
    return projectBacklog.openChatImport(project.id,await openLibraryImport.lastReceipt(project.id));
  },
  openLibrary:openLibraryImport,newProject:()=>editNew({kind:'project',type:'project'}),
  openChat:nativeRemember?()=>chatGpt.call('open-chat'):null,
  cloudPlan:nativeRemember&&!STANDALONE_RELEASE?(operation,args={})=>{
    if(!windowsLocal||!projectOwner())throw Error('请打开已配对的 Windows 本地库。');
    return invokeNative('local_workspace',{operation:'library.plan.'+operation,args});
  }:null,
  canUseCloudPlan:()=>windowsLocal&&projectOwner(),
  refreshProjects:()=>loadList(),
  installCodex:nativeRemember?()=>invokeNative('open_local_plugin_installer'):null});
projectsHub=installProjectsHub({onVisit:visitPage,
  h,button,request,flushEditor,leaveOthers:leaveAllHubs,
  openProject:async(id,showBacklog=true)=>{await flushEditor();kind='project';$('#query').value='';$('#project-filter').value='';await loadList(cacheOnly,true,null,false);await openRecord(id,undefined,undefined,null,{showBacklog});},
  openStages:record=>research.project(record),
  openDeliveries:record=>deliveries.project(record),
  createProject:()=>editNew({kind:'project',type:'project'}),
  canUseBacklog:projectOwner,
  importProjectTemplate:()=>(!STANDALONE_RELEASE&&windowsLocal&&identity?.role==='owner'?projectBacklog.buttonForImport():null),
  getScope:()=>identity?workspaceCacheKey(windowsLocal?'windows-local':base,identity):'unconnected',
});
aiHub=installAiHub({onVisit:visitPage,
  h,button,dialog,request,notice,flushEditor,leaveOthers:leaveAllHubs,
  openRecord:async(id,rev)=>{await flushEditor();await openRecord(id,rev);},
  openProjectBacklog:async id=>{await flushEditor();kind='project';$('#query').value='';$('#project-filter').value='';await loadList(cacheOnly,true,null,false);await openRecord(id,undefined,undefined,null,{showBacklog:true});},
  openClassification:()=>classificationReview.dashboard(),
  openDrafts:showDrafts,
  openAssistant:askDialog,
  openChatImport:()=>chatImport(),
  openAiSettings:()=>aiSettings(),
  openVault:()=>vaultUi.open(),
  openGeneralAi:()=>vaultUi.general(),
  openMcpSettings:()=>openMcpImportSettings(),
  openPermissionCenter:()=>aiHub.openPermissionCenter(),
  openAutomation:automationSettings,
  openReceipt:id=>deliveries.receipt(id),
  installCodex:()=>invokeNative('open_local_plugin_installer'),
  getProjects:()=>projects,
  getBase:()=>base,
  isNative:()=>nativeRemember,
  isLocal:()=>windowsLocal,
  isOwner:isSignedInOwner,
  getDraftCount:async()=>store?(await store.list('draft')).length:0,
  getScope:()=>identity?workspaceCacheKey(windowsLocal?'windows-local':base,identity):'unconnected',
  onPendingChange:pendingReviews=>assistant?.syncAppContext({pendingReviews}),
});
settingsHub=installSettingsHub({
  h,button,field,dialog,closeDialog:()=>$('#dialog').close(),notice,
  getState:()=>({
    nativeRemember,windowsLocal,isOnline,cacheOnly,identity,rememberedLogin,base,localPreview,
    isOwner:isSignedInOwner(),
    projectOwner:projectOwner(),welcomeAvailable:usableWelcome(),
    serverValue:windowsLocal?localStorage.getItem('wouldbag-server')||DEFAULT_NAS_ORIGIN:base||(nativeRemember?DEFAULT_NAS_ORIGIN:''),
  }),
  onSaveNasServer:async raw=>{
    if(localPreview)throw Error('本机预览不能切换到外部资料库。');
    const u=new URL(raw.trim());if(u.protocol!=='https:'&&!['127.0.0.1','localhost'].includes(u.hostname))throw Error('远程连接请使用 HTTPS 地址');
    if(u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('请输入不含账户或路径的服务地址');
    await flushEditor();
    windowsLocal=false;nasProjectsAvailable=false;identity=null;store=null;current=null;projects=[];projectOptionsKey='';selectedIds.clear();localStorage.removeItem('wouldbag-workspace-mode');base=u.origin;setToken('');nativeBoundInstance='';rememberedLogin=null;localStorage.setItem('wouldbag-server',base);$('#dialog').close();await connect();
  },
  openLocalWorkspace:()=>workspace.openLocal(),
  openLocalSettings:()=>workspace.settings(),
  openDevices:devices,
  openAutomation:automationSettings,
  openLogin:()=>login(false),
  openBackup:backupSettings,openWelcome:()=>welcome.open(),openPractice:openGettingStarted,
  openCloudDrive:cloudDriveUi,
  openLegacyMigration:()=>openLegacyMigration({h,button,dialog,invoke:invokeNative,onDone:async()=>{await loadList();}}),
  openExportData:exportData,
  openAiSettings:()=>aiSettings(),
  openVault:()=>vaultUi.open(),
  openGeneralAi:()=>vaultUi.general(),
  openMcpSettings:()=>openMcpImportSettings(),
  openPermissionCenter:()=>aiHub.openPermissionCenter(),
  openAgentRegistrationCenter:()=>aiHub.openAgentRegistrationCenter(),
  openCostStatisticsCenter:()=>aiHub.openCostStatisticsCenter(),
  openAppearance:()=>nativeRemember?workspace.appearance():browserAppearance.open(),
  openDaily:()=>workspace.daily(),
  openRuntimeStatus:()=>runtimeStatus.open(),
  installCodex:()=>invokeNative('open_local_plugin_installer'),
  onLogout:async()=>{if(nativeRemember)await forgetLogin();if(isOnline)await request('/logout',{method:'POST',data:{}});setToken('');nativeBoundInstance='';connection(false);$('#dialog').close();notice('已退出，下载内容和草稿仍在本机');},
  onForgetLogin:async()=>{await forgetLogin({forgetAccount:true});notice('已清除本机记住的登录，下次启动需要登录。');},
  onExitDesktop:exitDesktop,
});
commandPalette=installCommandPalette({
  h,button,request,
  openRecord:async id=>{await flushEditor();libraryViewMode='list';await openRecord(id);},
  openProjectBacklog:async id=>{await flushEditor();libraryViewMode='list';kind='project';$('#query').value='';$('#project-filter').value='';await loadList(cacheOnly,true,null,false);await openRecord(id,undefined,undefined,null,{showBacklog:true});},
  goStudio:()=>studio?.show(),
  goProjects:()=>projectsHub?.show(),
  goLibrary:async()=>{await flushEditor();libraryViewMode='list';kind='';await loadList(cacheOnly,false);},
  goMatrix:openMatrixView,
  goIdeas:()=>ideas?.show(),
  goAiHub:tab=>aiHub?.show(tab),
  openSettings:()=>settings('connection'),
  accessCommands:()=>isSignedInOwner() ? [
    {title:'统一 AI 权限中心',run:()=>aiHub.openPermissionCenter()},
    {title:'外部 Agent 注册中心',run:()=>aiHub.openAgentRegistrationCenter()},
    ...(windowsLocal ? [{title:'模型密钥库',run:()=>vaultUi.open()},{title:'MCP 默认授权',run:()=>openMcpImportSettings()}] : []),
  ] : [],
  openImport:()=>importDialog(),
  createProject:()=>editNew({kind:'project',type:'project'}),
  createNote:()=>editNew(),
  captureIdea:()=>ideas?.capture(),
  openAssistant:()=>askDialog(),
  toggleTheme:()=>{const next=document.documentElement.dataset.theme==='dark'?'light':'dark';localStorage.setItem(themeKey,next);applyThemeMode(next);},
  filterTopic:async tag=>{await flushEditor();libraryViewMode='list';activeEntryFilters={...activeEntryFilters,tag};kind='';await loadList(cacheOnly,false);},
  getScope:()=>identity?workspaceCacheKey(windowsLocal?'windows-local':base,identity):'unconnected',
});
$('#studio-nav').onclick=()=>run(()=>studio.show());
$('#new').onclick=()=>run(()=>{
 const choices=[['note','note','笔记','记录判断，并保留引用来源。'],['project','project','研究项目','组织阶段、资料与固定版本。'],['resource','reference','资料说明','添加一条资料记录或来源线索。'],['knowledge','concept','知识条目','先保存为候选，再逐步核对。'],['output','output','成果记录','记录交付内容与对应证据。'],['inbox','reference','收件记录','先留下线索，稍后整理。']];
 dialog('新建内容',h('div',{class:'new-content-grid'},...choices.map(([kind,type,title,description])=>{const b=button('',()=>{$('#dialog').close();return editNew({kind,type,projectIds:$('#project-filter').value?[$('#project-filter').value]:[]});},'new-content-choice');b.setAttribute('aria-label',title);if(kind==='note')b.dataset.welcomeNote='';if(kind==='project')b.dataset.welcomeProject='';b.append(icon(kind),h('span',{},h('strong',{},title),h('small',{},description)));return b;})),button('从本机导入资料',importDialog,'secondary'),
    !STANDALONE_RELEASE && windowsLocal && identity?.role === 'owner' && !cacheOnly ? projectBacklog.buttonForImport() : null);
});
let startingWorkspace=false;
const localStartupMessage=h('p',{class:'error',role:'alert'});
const localStartupRetry=button('重试连接',startWorkspace,'primary');
const localStartupHelp=button('查看连接提示',showLocalStartupHelp,'quiet');
localStartupHelp.hidden=true;
if(nativeRemember)$('#connection').after(localStartupHelp);

function showLocalStartupHelp(){
  dialog.protected('无法打开 Windows 本地库',localStartupMessage,
    h('p',{},'如果原窗口已最小化，可从任务栏切回。要在此窗口继续，请先保存并关闭原窗口，再重试。'),
    localStartupRetry);
}

async function startWorkspace(){
  if(startingWorkspace)return;
  startingWorkspace=true;
  localStartupRetry.disabled=true;
  localStartupRetry.textContent='正在重试…';
  try{
    if(nativeRemember){
      // Apply the local appearance, cache preferences, and daily schedule in either library mode.
      try{await workspace.loadSettings();}
      catch(error){
        $('#connection').textContent='本地库未连接';
        localStartupMessage.textContent=typeof error==='string'?error:error?.message||'本地库暂时无法打开。';
        localStartupHelp.hidden=false;
        if(!localStartupMessage.isConnected||!$('#dialog').open)showLocalStartupHelp();
        return;
      }
      if(localStartupMessage.isConnected&&$('#dialog').open)$('#dialog').close();
      localStartupHelp.hidden=true;
      if(localStorage.getItem('wouldbag-workspace-mode')==='local'||!base)return await workspace.openLocal();
    }
    return await connect();
  }finally{
    startingWorkspace=false;
    localStartupRetry.disabled=false;
    localStartupRetry.textContent='重试连接';
  }
}

nav();run(startWorkspace);
