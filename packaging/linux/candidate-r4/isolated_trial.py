"""Shared presentation and capability signals for isolated WouldBag Linux and Windows trials."""
import re

SELECT={'build-info.mjs','server.mjs','app.mjs','backup-status-ui.mjs','paper-reader.mjs','index.html',
        'assistant-ui.mjs','ai-hub-ui.mjs','settings-hub-ui.mjs','chat-import-ui.mjs','backlog-ui.mjs',
        'backlog-tools-ui.mjs','studio-ui.mjs','welcome-guide.mjs','welcome-model.mjs','command-palette-ui.mjs','workbench-tools-ui.mjs','backup.mjs'}
def transform(path,b,platform):
 assert platform in ('linux','windows')
 n=path.rsplit('/',1)[-1]
 if n not in SELECT:return b
 s=b.decode('utf8')
 def one(a,c):
  nonlocal s
  assert s.count(a)==1,(n,a,s.count(a))
  s=s.replace(a,c)
 place='Linux 本机试用库' if platform=='linux' else 'Windows 本机试用库'
 if n=='build-info.mjs':
  s+=f"\nexport const TRIAL_PLATFORM='{platform}';\n"
  one("export const BUILD_VERSION='0.2.9-review.3';","export const BUILD_VERSION='0.2.9-review.4';")
 if n=='server.mjs':
  one("const backup = createBackupRunner(lib, config.backupRoot);","const backup = createBackupRunner(lib, config.backupRoot,{isolatedTrial:Boolean(TRIAL_PLATFORM&&config.localPreview===true)});")
  one("import { BUILD_VERSION } from './web/build-info.mjs';","import { BUILD_VERSION, TRIAL_PLATFORM } from './web/build-info.mjs';")
  one("lastRestoreCheck: lib.setting('lastRestoreCheck') || null });","lastRestoreCheck: lib.setting('lastRestoreCheck') || null, ...(config.localPreview===true&&TRIAL_PLATFORM&&typeof config.backupRoot==='string'?{trialBackupDirectory:config.backupRoot}:{}) });")
 if n=='app.mjs':
  s="import {TRIAL_PLATFORM} from './build-info.mjs';\n"+s
  one("let workbenchAvailable=false;","let workbenchAvailable=false,trialBacklogAvailable=false;")
  one("const projectOwner=()=>!cacheOnly && identity?.role==='owner' && (windowsLocal || nasProjectsAvailable);",
      "const projectOwner=()=>!cacheOnly && identity?.role==='owner' && (windowsLocal || nasProjectsAvailable);\nconst canUseProjectBacklog=()=>projectOwner()||Boolean(TRIAL_PLATFORM&&localPreview&&trialBacklogAvailable&&isOnline&&!cacheOnly&&identity?.role==='owner');")
  one("workbenchAvailable=health.features?.includes('local-workbench-tools-v1')===true;",
      "workbenchAvailable=health.features?.includes('local-workbench-tools-v1')===true;\n    trialBacklogAvailable=health.features?.includes('project-backlog-v1')===true;")
  one("name.input.autocomplete='username';$('#connection').textContent='NAS 可用 · 等待登录';","name.input.autocomplete='username';$('#connection').textContent=TRIAL_PLATFORM?'本机试用库可用 · 等待登录':'NAS 可用 · 等待登录';")
  one("const name=field(localSignup?'本机账号名称':'账户'","const name=field((localSignup||TRIAL_PLATFORM)?'本机账号名称':'账户'")
  one("device:nativeRemember?'Windows 客户端':navigator.userAgent.includes('Android')?'Android':'Windows / 网页'","device:TRIAL_PLATFORM?"+repr(place)+":nativeRemember?'Windows 客户端':navigator.userAgent.includes('Android')?'Android':'网页'")
  one("return openBackupSettings({h,button,dialog,request,local:windowsLocal});","return openBackupSettings({h,button,dialog,request,local:windowsLocal,trialPlatform:TRIAL_PLATFORM});")
  one("!fromCache && projectOwner();","!fromCache && canUseProjectBacklog();")
  one("if(backlogEligible)toolbar.append(button('打包项目 ZIP'","if(backlogEligible&&projectOwner())toolbar.append(button('打包项目 ZIP'")
  one("浏览器导入上传副本，保留电脑源文件。要在入库后移入系统回收站，请使用 Windows 本地库的托管导入。相同项目与用途的重复项不再新建；新项目或用途保留独立记录，底层原件复用。","从本机选择文件会复制到试用资料库，不会移动或删除源文件。相同项目与用途的重复项不再新建；新项目或用途会保留独立记录，底层原件复用。")
  one("askRecords:askDialog,","askRecords:TRIAL_PLATFORM?null:askDialog,")
  one("const assistant=installAssistant({h,button,scope:assistantScope","const assistant=installAssistant({h,button,offlineOnly:Boolean(TRIAL_PLATFORM),scope:assistantScope")
  one("native:()=>nativeRemember,historyStore:()=>store","native:()=>nativeRemember,offlineOnly:Boolean(TRIAL_PLATFORM),historyStore:()=>store")
  one("canUseBacklog:projectOwner,onContextSync","canUseBacklog:canUseProjectBacklog,trialLocal:Boolean(TRIAL_PLATFORM),onContextSync")
  one("canUseBacklog:projectOwner,\n  importProjectTemplate:","canUseBacklog:canUseProjectBacklog,\n  importProjectTemplate:")
  one("  isProjectOwner: projectOwner,","  isProjectOwner: canUseProjectBacklog,\n  isolatedTrial:Boolean(TRIAL_PLATFORM),\n  workspaceLabel:TRIAL_PLATFORM?"+repr(place)+":null,")
  one("  canImport:projectOwner,\n  openPlan:","  canImport:TRIAL_PLATFORM?canUseProjectBacklog:projectOwner,\n  isolatedTrial:Boolean(TRIAL_PLATFORM),\n  openPlan:")
  one("return projectBacklog.openChatImport(project.id,await openLibraryImport.lastReceipt(project.id));","return projectBacklog.openChatImport(project.id,TRIAL_PLATFORM?null:await openLibraryImport.lastReceipt(project.id));")
  one("aiHub=installAiHub({onVisit:visitPage,","aiHub=installAiHub({onVisit:visitPage,isolatedTrial:Boolean(TRIAL_PLATFORM),")
  one("projectOwner:projectOwner(),welcomeAvailable:usableWelcome(),","projectOwner:projectOwner(),welcomeAvailable:usableWelcome(),trialPlatform:TRIAL_PLATFORM,")
  one("nav();run(startWorkspace);","if(TRIAL_PLATFORM){$('#ask')?.remove();$('#access-settings')?.remove();}\nnav();run(startWorkspace);")
  s=s.replace("'登录后读取 NAS 正式资料；本机草稿会继续保留。'","(TRIAL_PLATFORM?'登录后继续使用隔离的本机试用库。':'登录后读取 NAS 正式资料；本机草稿会继续保留。')")
  s=s.replace("accessCommands:()=>isSignedInOwner() ? [","accessCommands:()=>isSignedInOwner()&&!TRIAL_PLATFORM ? [")
  one("commandPalette=installCommandPalette({","commandPalette=installCommandPalette({isolatedTrial:Boolean(TRIAL_PLATFORM),")
  one("const workbench=installWorkbenchTools({","const workbench=installWorkbenchTools({offlineOnly:Boolean(TRIAL_PLATFORM),")
  s=s.replace("const hubTitles={studio:'工作台',projects:'项目',ai:'AI 协同中心'","const hubTitles={studio:'工作台',projects:'项目',ai:TRIAL_PLATFORM?'本机审核与草稿':'AI 协同中心'")
 if n=='backup-status-ui.mjs':
  one("export function backupCheckText(state,local,outcome){\n  const place=local?'Windows 本地库':'NAS',","function placeText(local,platform){return platform==='linux'?'Linux 本机试用库':platform==='windows'?'Windows 本机试用库':local?'Windows 本地库':'NAS';}\nexport function backupCheckText(state,local,outcome,trialPlatform){\n  const place=placeText(local,trialPlatform),")
  one("export async function openBackupSettings({h,button,dialog,request,local}){\n  const reopen=()=>openBackupSettings({h,button,dialog,request,local});","export async function openBackupSettings({h,button,dialog,request,local,trialPlatform}){\n  const reopen=()=>openBackupSettings({h,button,dialog,request,local,trialPlatform});")
  one("const place=local?'Windows 本地库':'NAS',last","const place=placeText(local,trialPlatform),last")
  one("backupCheckText(state,local));","backupCheckText(state,local,undefined,trialPlatform));")
  one("backupCheckText(null,local,outcome);","backupCheckText(null,local,outcome,trialPlatform);")
  one("backupCheckText(state,local,outcome);}","backupCheckText(state,local,outcome,trialPlatform);}")
  one("backupCheckText(state,local)+'。本次检查结果未确认。';","backupCheckText(state,local,undefined,trialPlatform)+'。本次检查结果未确认。';")
  one("dialogPage(dialog,'backup','备份与恢复状态',reopen,result,restore,","dialogPage(dialog,'backup','备份与恢复状态',reopen,result,restore,\n    trialPlatform?h('p',{class:'muted'},'保存位置：',h('code',{},state?.trialBackupDirectory||'本机试用数据目录下的 backups 文件夹'),'。不自动同步到 NAS 或网盘。'):null,")
  one("if(outcome?.restoreChecked===false)return","if(outcome?.restoreCheckFailed===true)return '备份已写入，但本次内建隔离恢复检查失败。请保留快照，勿把它当成已经验证的恢复副本。'+latest;\n  if(outcome?.restoreChecked===false)return")
 if n=='paper-reader.mjs':
  one("openNote,canWrite,chatGpt,openAiSettings})","openNote,canWrite,chatGpt,openAiSettings,offlineOnly=false})")
  one("h('div',{class:'paper-layout'},pdfColumn,side);","h('div',{class:'paper-layout'},pdfColumn,offlineOnly?null:side);")
  one("readingMode,zoom,ask,aiToggle,fullButton","readingMode,zoom,offlineOnly?null:ask,offlineOnly?null:aiToggle,fullButton")
  one("message=native()?'可在页面原文中划选文字。':'请在 Windows 客户端使用划选问答。'","message=offlineOnly?'可以划选和复制有文本层的原文；本机试用不发送 PDF 问答。':native()?'可在页面原文中划选文字。':'请在 Windows 客户端使用划选问答。'")
  one("const selectionStatus=h('p',{class:'muted'},'可在页面原文中划选文字。');","const selectionStatus=h('p',{class:'muted'},offlineOnly?'可划选并复制有文本层的原文。':'可在页面原文中划选文字。');")
 if n=='assistant-ui.mjs':
  key=re.search(r"export function installAssistant\(\{",s);assert key
  s=s[:key.end()]+"offlineOnly=false,"+s[key.end():]
  one("controls.append(settings, shrink, expand);","controls.append(...(offlineOnly?[shrink,expand]:[settings,shrink,expand]));")
  one("compose.append(workspaceTools,queryLabel, query, actions);","compose.append(workspaceTools,...(offlineOnly?[]:[queryLabel,query,actions]));")
  one("else query.focus({ preventScroll: true });","else if(offlineOnly)workspaceTools.focus({preventScroll:true});else query.focus({ preventScroll: true });")
  one("const route = mode || assistantMode(native);","if(offlineOnly){context.replaceChildren(h('p',{class:'muted'},'本机试用只提供工作区工具，不发送对话或资料。选择「管理工作区」后，可读取你选定的项目。'));starters.hidden=true;transcript.hidden=true;return;}\n    const route = mode || assistantMode(native);")
  one("    if (busy) return;\n    if (library !== scope())","    if (offlineOnly||busy) return;\n    if (library !== scope())")
  one("    event.preventDefault();\n    const value = query.value.trim();","    event.preventDefault();\n    if(offlineOnly)return;\n    const value = query.value.trim();")
  key=re.search(r'function renderPopover\([^)]*\) \{',s)
  if key:s=s[:key.end()]+"\n    if(offlineOnly){popoverActions.replaceChildren(button('打开本机助手',()=>open(),'avatar-quick-btn'));return;}\n"+s[key.end():]
 if n=='index.html':
  s=s.replace('AI 协同中心','本机审核与草稿').replace('资料 · 项目 · AI 协同','资料 · 项目 · 本机助手').replace('使用手册 · MCP 接入','使用手册')
 if n=='settings-hub-ui.mjs':
  one("['storage', '存储、备份与同步']","['storage', s.trialPlatform?'备份与导出':'存储、备份与同步']")
  one("['ai', 'AI、模型与授权']","['ai', s.trialPlatform?'本机助手':'AI、模型与授权']")
  one("h('h3', {}, '备份与云盘同步')","h('h3', {}, s.trialPlatform?'本机备份与导出':'备份与云盘同步')")
  one("s.windowsLocal ? 'Windows 本地库' : s.isOnline ? '已连接资料库' : '离线缓存'","s.trialPlatform&&s.isOnline?(s.trialPlatform==='linux'?'Linux 本机试用库':'Windows 本机试用库'):s.windowsLocal?'Windows 本地库':s.isOnline?'已连接资料库':'离线缓存'")
  if "if (activeTab === 'ai' && s.linuxTrial)" in s:
   one("if (activeTab === 'ai' && s.linuxTrial)","if (activeTab === 'ai' && s.trialPlatform)")
   one("if (activeTab === 'ai' && !s.linuxTrial)","if (activeTab === 'ai' && !s.trialPlatform)")
   one("Linux 试用：仅本机助手","试用版：仅本机助手")
  else:
   one("if (activeTab === 'ai') {","""if (activeTab === 'ai' && s.trialPlatform) {
      addNodes(h('section',{class:'wb-settings-group'},h('h3',{},'试用版：仅本机助手'),
        h('p',{},'选择「管理工作区」或「助手信任模式」。外部模型、Agent、MCP 与 NAS 不在本版。')));
    }
    if (activeTab === 'ai' && !s.trialPlatform) {""")
 if n=='ai-hub-ui.mjs':
  one("installCodex, getProjects, getBase, isNative, isLocal, isOwner, getDraftCount, getScope, onPendingChange,","installCodex, getProjects, getBase, isNative, isLocal, isOwner, getDraftCount, getScope, onPendingChange, isolatedTrial=false,")
  one("    activeTab = tab;\n    onVisit?.('ai:'+tab, 'AI 协同中心',","    if(isolatedTrial&&!['reviews','deliveries'].includes(tab))tab='reviews';\n    activeTab = tab;\n    const title=isolatedTrial?'本机审核与草稿':'AI 协同中心';\n    onVisit?.('ai:'+tab, title,")
  one("document.querySelector('#view-title').textContent = 'AI 协同中心';","document.querySelector('#view-title').textContent = title;")
  one("const tabs = [","const tabs = isolatedTrial?[['reviews','待审与草稿'],['deliveries','本机成果与回执']]:[")
  one("'正在同步 AI 协同状态…'","isolatedTrial?'正在读取本机审核状态…':'正在同步 AI 协同状态…'")
  one("h('h1', {}, 'AI 协同中心'),\n          h('p', {}, '集中查看 AI 写入审核、Agent Outbox 交付回执、对话任务与模型密钥授权。')","h('h1', {}, title),\n          h('p', {}, isolatedTrial?'查看本机草稿、计划审核和入库回执。不连接外部 Agent、ChatGPT 或云模型。':'集中查看 AI 写入审核、Agent Outbox 交付回执、对话任务与模型密钥授权。')")
  one("button('从 ChatGPT 导入', openChatImport, 'secondary'),\n          button('向资料提问', () => openAssistant(), 'primary')","button(isolatedTrial?'导入本机项目计划':'从 ChatGPT 导入', openChatImport, 'secondary'),\n          isolatedTrial?null:button('向资料提问', () => openAssistant(), 'primary')")
  one("      pipelineBanner(),","      isolatedTrial?null:pipelineBanner(),")
  one("h('h3', {}, '项目脉络 AI 建议与云端草稿')","h('h3', {}, isolatedTrial?'项目计划待审':'项目脉络 AI 建议与云端草稿')")
  one("h('p', {}, '审核 Agent / Chat 提交的阶段、工作包与任务改动建议，或应用云端立项草稿。')","h('p', {}, isolatedTrial?'预览并审核本机计划文件对阶段、工作包和任务的改动。':'审核 Agent / Chat 提交的阶段、工作包与任务改动建议，或应用云端立项草稿。')")
  one("button('云端草稿 / Chat 导入', openChatImport, 'quiet')","button(isolatedTrial?'导入本机项目计划':'云端草稿 / Chat 导入', openChatImport, 'quiet')")
 if n=='chat-import-ui.mjs':
  one("canUseCloudPlan, refreshProjects })","canUseCloudPlan, refreshProjects, isolatedTrial=false })")
  one("    dialog('从 ChatGPT 导入',","""    if(isolatedTrial){
      dialog('导入本机项目计划',
        h('p',{},'选择目标项目后，可从电脑选择 JSON、Markdown、TXT 或粘贴计划文本。预览、提交和批准均在本机完成；不连接 ChatGPT，不导入 .wblibrary。'),
        target.el,canImport()?button('新建项目',newProject,'quiet'):null,
        button('选择或粘贴计划',withProject(openPlan),'primary'));
      return;
    }
    dialog('从 ChatGPT 导入',""")
 if n=='backlog-ui.mjs':
  one("openStages, openDeliveries, openEvidence, bindEntryFolder, loadReferences, hasNasBridge = () => false,","openStages, openDeliveries, openEvidence, bindEntryFolder, loadReferences, hasNasBridge = () => false, isolatedTrial=false, workspaceLabel=null,")
  one("openProjectPackage: () => openProjectPackage(record.id),","openProjectPackage: isolatedTrial?null:() => openProjectPackage(record.id),")
  one("openLibraryImport: () => openLibraryImport(record),","openLibraryImport: isolatedTrial?null:() => openLibraryImport(record),")
  one("showNasBridge: hasNasBridge,","showNasBridge: hasNasBridge, isolatedTrial,")
  one("text(isLocalOwner() ? 'Windows 本地库' : 'NAS 主库')","text(workspaceLabel||(isLocalOwner() ? 'Windows 本地库' : 'NAS 主库'))")
  one("dialog('预览 Chat 计划',","dialog(isolatedTrial?'预览本机项目计划':'预览 Chat 计划',")
  one("dialog('粘贴 Chat 计划', text('支持插件生成的计划文件、已有的修订建议 JSON，以及用二级标题分阶段的 Markdown。'),","dialog(isolatedTrial?'选择或粘贴本机计划':'粘贴 Chat 计划', text(isolatedTrial?'选择本机的 JSON、Markdown 或 TXT，或粘贴文字计划。使用 Markdown 时用二级标题划分阶段。无需登录外部平台。':'支持插件生成的计划文件、已有的修订建议 JSON，以及用二级标题分阶段的 Markdown。'),")
  one("control('AI 写入建议', reviewList),","control(isolatedTrial?'本机计划与待审建议':'AI 写入建议', reviewList),")
 if n=='backlog-tools-ui.mjs':
  one("openLibraryImport, openPlanImport, showNasBridge,","openLibraryImport, openPlanImport, showNasBridge, isolatedTrial=false,")
  for v in ('openProjectPackage','openLibraryImport'):
   s=re.sub(r"(button\('[^']+', "+v+r", '[^']+'\))",r"("+v+r"?\1:null)",s)
  one("button('导入交接计划', openPlanImport","button(isolatedTrial?'导入本机项目计划':'导入交接计划', openPlanImport")
 if n=='studio-ui.mjs':
  key=re.search(r"export function installStudio\(\{",s);assert key
  s=s[:key.end()]+"trialLocal=false,"+s[key.end():]
  s=s.replace('AI 协同与待审（','待审与草稿（').replace('审核候选晋级、分类建议、脉络提案与 Outbox 回执','审核候选晋级、分类建议和本机项目计划')
  s=s.replace("'从当前研究项目、多维资料库与 AI 协同队列继续上次的工作。'","trialLocal?'从当前项目、资料库和待审草稿继续上次的工作。':'从当前研究项目、多维资料库与 AI 协同队列继续上次的工作。'")
 if n=='welcome-guide.mjs':
  s=s.replace("权限中心另有项目例外和撤回。","本机助手的权限也可以在这里撤回。").replace("手册与 MCP 合成演练","手册与试用边界")
  s=s.replace("点「使用手册 · MCP 接入」。","点「使用手册」。").replace("MCP 合成演练不连接真实库","本机功能不用配外部连接").replace("本机正常使用无需 MCP，也不需要联网。手册里的演练只用固定的只读工具；客户端看到入口或 Connected 不能证明真实调用成功。到这里即可结束。","项目、资料、任务、备份和本机助手不需要外部账号。此试用版不连 NAS、外部 Agent、云模型或真实 MCP。到这里即可结束。")
 if n=='welcome-model.mjs':
  s=s.replace("手册与 MCP 合成演练","手册与试用边界")
 if n=='command-palette-ui.mjs':
  one("getScope, accessCommands,","getScope, accessCommands, isolatedTrial=false,")
  one("'打开 AI 助手对话', desc: '围绕当前资料或项目上下文提问'","isolatedTrial?'打开本机助手':'打开 AI 助手对话', desc: isolatedTrial?'打开当前项目的本机工作区工具':'围绕当前资料或项目上下文提问'")
  one("'进入 AI 协同与待审队列', desc: '处理知识晋级、分类审核、脉络提案与 Outbox 回执'","isolatedTrial?'进入本机审核与草稿':'进入 AI 协同与待审队列', desc: isolatedTrial?'审核待审条目、分类和本机项目计划':'处理知识晋级、分类审核、脉络提案与 Outbox 回执'")
  one("'资料库连接、备份同步、密钥库与外观'","isolatedTrial?'本机资料库、备份导出与外观':'资料库连接、备份同步、密钥库与外观'")
 if n=='workbench-tools-ui.mjs':
  one("export function installWorkbenchTools({","export function installWorkbenchTools({offlineOnly=false,")
  s=re.sub(r"(?<=,)\s*promptBlock(?=[,)])",r" offlineOnly?null:promptBlock",s)
 if n=='backup.mjs':
  one("export function createBackupRunner(lib, configuredRoot) {","export function createBackupRunner(lib, configuredRoot,{isolatedTrial=false}={}) {")
  one("'NAS 尚未配置备份导出目录'","isolatedTrial?'本机试用库尚未设置备份目录':'NAS 尚未配置备份导出目录'")
  one("        restoreBackup(target, join(root, 'restore-checks', snapshot));","""        try{restoreBackup(target, join(root, 'restore-checks', snapshot));}
        catch(error){
          if(!isolatedTrial)throw error;
          return {snapshot,files:result.files,manifestSha256:result.manifestSha256,restoreChecked:false,restoreCheckFailed:true,independentCopyVerified:false};
        }""")
 return s.encode('utf8')

