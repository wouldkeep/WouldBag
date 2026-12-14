import {BUILD_VERSION,EXPECTED_SCHEMA} from './build-info.mjs';
import { dialogPage } from './navigation-history.mjs';
export function runtimeCompatibility({serverVersion,schema,nativeVersion=null}){
 const warnings=[];
 if(serverVersion!==BUILD_VERSION)warnings.push('界面与后端构建版本不一致');
 if(schema!==EXPECTED_SCHEMA)warnings.push('当前库结构与界面预期不一致');
 if(nativeVersion&&nativeVersion!==BUILD_VERSION)warnings.push('原生壳与界面构建版本不一致');
 return {matches:warnings.length===0,warnings};
}
export function installRuntimeStatus({h,button,dialog,request,getScope=()=>'',getMcpAccess=()=>null}){
 let state=null,nativeVersion=null,unavailable=false,epoch=0;
 const native=!!window.__TAURI__?.core?.invoke;
 const badge=button(BUILD_VERSION+' · 未核对',()=>open(),'quiet runtime-build-badge');badge.id='runtime-build-badge';badge.setAttribute('aria-label','运行与资料库');
 document.querySelector('#connection').after(badge);
 function showBadge(){
  const check=state?runtimeCompatibility({serverVersion:state.build.version,schema:state.build.schema,nativeVersion}):null;
  badge.textContent=check&&!check.matches?'版本不一致':state?BUILD_VERSION+' · '+(native?'原生界面':'Node/Web'):BUILD_VERSION+' · 未核对';
  badge.classList.toggle('runtime-mismatch',!!check&&!check.matches);badge.title=check&&!check.matches?check.warnings.join('；'):unavailable?'后端身份尚未核对':'查看运行版本、能力与当前资料库';
 }
 async function refresh(){
  const ticket=++epoch,scope=getScope();
  state=null;unavailable=false;
  try{
   const value=await request('/runtime-status');
   if(value?.format!=='WOULDBAG_RUNTIME_STATUS_V1'||!value.build||!value.library||!value.capabilities||!value.service)throw Error('运行身份响应无效');
   if(native&&window.__TAURI__?.app?.getVersion){try{nativeVersion=await window.__TAURI__.app.getVersion();}catch{nativeVersion=null;}}
   if(ticket!==epoch||scope!==getScope())throw Error('运行身份读取已过期');
   state=value;
  }catch(error){if(ticket===epoch){state=null;unavailable=true;showBadge();}throw error;}
  showBadge();return state;
 }
 function reset(){epoch++;state=null;nativeVersion=null;unavailable=false;showBadge();}
 async function open(){
  reset();const loading=h('p',{role:'status'},'正在核对当前服务与权限…');dialogPage(dialog,'runtime','运行与资料库',open,loading);
  const visible=()=>loading.isConnected&&document.querySelector('#dialog')?.open;
  let value,mcp;
  try{[value,mcp]=await Promise.all([refresh(),Promise.resolve().then(getMcpAccess).catch(()=>({error:true}))]);}catch{
   if(!visible())return;
   dialogPage(dialog,'runtime','运行与资料库',open,h('p',{},'界面构建 '+BUILD_VERSION),h('p',{class:'error',role:'alert'},'当前服务身份未核对，或账号没有查看权限。未显示缓存的库位置或身份。'),h('p',{class:'muted'},'请从本候选唯一推荐的启动文件重新打开，再登录核对。'));return;
  }
  if(!visible())return;
  const check=runtimeCompatibility({serverVersion:value.build.version,schema:value.build.schema,nativeVersion}),i=value.library;
  const mcpPermissions = mcp?.enabled ? [mcp.permissions?.read && '读取资料', mcp.permissions?.write && '保存产出',
    mcp.permissions?.propose && '任务提案'].filter(Boolean) : [];
  dialogPage(dialog,'runtime','运行与资料库',open,
   ...(!check.matches?[h('p',{class:'error',role:'alert','data-runtime-mismatch':''},check.warnings.join('；')+'。请使用同一候选的启动文件，核对后再继续。')]:[]),
   h('h3',{},'当前运行'),h('p',{},'界面构建 '+BUILD_VERSION),h('p',{},'后端构建 '+value.build.version),h('p',{},'界面形式 '+(native?'原生壳'+(nativeVersion?' '+nativeVersion:'（版本未读取）'):'Node/Web')),h('p',{},'服务形式 '+({ 'node-web':'Node/Web 本地服务','native-local':'原生本地运行时','node-service':'Node 服务（未声明启动形式）'}[value.service.form])),h('p',{},'库结构 schema '+value.build.schema),
   h('h3',{},'当前资料库'),h('p',{},value.workspace?.name || '当前资料库'),
   h('p',{},'启动目录 '+(value.service.dataPurpose==='isolated-candidate-directory'?'独立候选目录':'启动器未声明专用候选目录')),
   h('p',{},'配置角色 '+(value.workspace?.configuredRole || '未登记')),
   h('p',{},'当前连接的写入目标 '+(value.workspace?.writeTargetId || i.workspaceId)),
   h('p',{},'恢复代次 '+i.recoveryGeneration),
   h('p',{},'最近备份 '+(value.workspace?.channel?.lastBackup || '无记录')),
   h('p',{},'最近恢复验证 '+(value.workspace?.channel?.lastRestoreCheck || '无记录')),
   ...(i.locationAllowed?[h('p',{class:'muted runtime-location'},'状态目录 '+i.stateDir),h('p',{class:'muted runtime-location'},'原件目录 '+i.objectsDir)]:[h('p',{class:'muted'},'库位置仅所有者可查看。')]),
   ...(mcp ? [h('h3',{},'本机 AI'),h('p',{},mcp.error ? '暂时无法读取本机 MCP 状态。' : mcp.defaultPolicy?.enabled ?
     '本库已启用项目默认 MCP 授权。' : mcp.enabled ?
     (mcp.title || mcp.projectId) + ' · ' + ['文件导入', ...mcpPermissions].join('、') : '当前未授权本机项目。')] : []),
   h('h3',{},'本候选入口状态'),h('p',{},'本地固定版本交接：'+(value.capabilities.localFixedHandoff==='read-only-available'?'只读可用':'状态未核对')),h('p',{},'Laya：'+(value.capabilities.laya==='synthetic-test-gated-no-public-entry'?'独立适配仍有合成测试门控，公共入口未接通':'状态未核对')),h('p',{},'专业大文件流式入口：'+(value.capabilities.largeFileStreaming==='not-mounted'?'未启用':'状态未核对')+'；G02 '+value.capabilities.g02FileBytes/1024**2+' MiB/件、'+value.capabilities.g02TotalBytes/1024**2+' MiB/批'),h('p',{class:'muted'},'以上来自本构建的路由与配置，不代表外部模型已就绪或科研验收通过。'));
 }
 return {open,refresh,reset};
}
