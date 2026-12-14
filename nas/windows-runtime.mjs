import {LegacyMigration} from './legacy-migration.mjs';
import {createInterface} from 'node:readline';
import {basename,join,resolve} from 'node:path';
import * as fs from 'node:fs';
import {randomUUID,randomBytes} from 'node:crypto';
import {createApp} from './server.mjs';
import {nativeImportErrorReply} from './web/managed-import-outcome.mjs';
import {ManagedStorage,rootLayout,atomicJSON,planMove,copyVerified} from './local-storage.mjs';
import {sanitizeSettings,runDaily,connectionTest,dailyReportVisible,workspaceAnswer} from './workspace-settings.mjs';
import {commitRemote,proveRemote,editRemote} from './remote-managed.mjs';
import {OfficeEditing,staticPDF,remoteOffice,prepareRemoteOffice} from './office-files.mjs';
import {LibraryChoices,inspectLibrary} from './library-continuity.mjs';
import {ProjectPackages} from './project-package.mjs';
import {LibraryTransfers} from './library-transfer.mjs';
import {NasProjectFiles} from './nas-project-files.mjs';
import {Readable} from 'node:stream';
import {FolderMoves} from './folder-move.mjs';
import {captureFolderSnapshots} from './folder-snapshots.mjs';
import {entryFileLocation} from './asset-download.mjs';
import {CloudDriveSync} from './cloud-drive.mjs';
import {WindowsLibraryBridge} from './windows-library-bridge.mjs';
import {McpProjectOperations} from './mcp-project-operations.mjs';
import {applyMcpAssumptionProposal,runMcpProjectAction} from './mcp-project.mjs';
import {desktopHubAction,desktopProjectAction,hubMcpTools,onlineProjectTools} from './mcp-common-tools.mjs';
import {executeLibraryCommand} from './library-command-relay.mjs';
import {commandId,maxLibraryReceiptBytes} from './library-command-format.mjs';
import {Fault,must,owner} from './core.mjs';
import {RemoteFault} from './nas-bridge.mjs';
import {planDraftAction} from './web/nas-bridge-format.mjs';
import {applyCloudPlanDraft} from './cloud-plan-draft.mjs';
import {ProjectKeyVault} from './project-key-vault.mjs';
import {planReleaseCleanup,readReleaseCleanup,saveReleaseCleanup} from './release-cleanup.mjs';
import {assistantInstructions} from './web/assistant-request.mjs';
import {paperInstructions,paperQuestion} from './web/paper-question.mjs';
import {ExternalCodexTickets} from './external-codex-ticket.mjs';
import {ExternalCodexSubscriptions,createWindowsChatCli} from './external-codex-subscriptions.mjs';
import {WindowsMcpEvents} from './windows-mcp-events.mjs';

import {createHostRuntime} from './host-access-runtime.mjs';
import {hostAction} from './host-access-contract.mjs';
import {ManagedLocalModels} from './managed-local-models.mjs';

// Only the owning native process can invoke storage operations through this pipe.
// HTTP retains the existing authenticated record API and cannot select source paths.
const bootstrap=resolve(process.argv[2]),pointer=join(bootstrap,'local-root.json');
const workerEndpoint=join(bootstrap,'scoped-cli-endpoint.json');
fs.mkdirSync(bootstrap,{recursive:true});
let root=fs.existsSync(pointer)?JSON.parse(fs.readFileSync(pointer)).root:join(bootstrap,'library');
const choices=new LibraryChoices(bootstrap);
let app,managed,session,actor,movePlan=null,settings,office,legacyMigration,projectPackages,libraryTransfers,folderMoves,cloudDrive;
let libraryBridge,libraryBridgePair,nativeExecutable,mcpOperations,codexTaskWatch,geminiTaskWatch;
let projectVault,localModels;
async function start(){
  const layout=rootLayout(root);fs.mkdirSync(root,{recursive:true});
  const marker=join(root,'.wouldbag-local-library');
  if(!fs.existsSync(marker)){
    if(fs.readdirSync(root).some(name=>name!=='.wouldbag-open.lock'))throw Error('本地根目录未标记为 wouldbag 库，停止打开');
    atomicJSON(marker,{format:'wouldbag-local-library',version:1});
  }
  app=createApp({...layout,runtimeForm:'native-local',host:'127.0.0.1',port:0,mcpImportBootstrap:bootstrap,defaultFullAccessOnFresh:false,allowedHosts:['127.0.0.1'],allowedOrigins:['http://tauri.localhost','https://tauri.localhost','tauri://localhost']});
  if(!app.lib.initialized())app.lib.initialize('Windows local library',randomBytes(32).toString('base64url'),()=>app.workbench.markNativeSetup());
  const user=app.lib.db.prepare('SELECT id FROM users LIMIT 1').get();
  session=app.lib.newSession({id:user.id,role:'owner'},{role:'owner',name:'Windows local runtime'});actor=app.lib.authenticate(session.token);
  managed=new ManagedStorage(app.lib,root,{authorize:app.lib.authenticate.bind(app.lib,session.token)});
  office=new OfficeEditing(app.lib,actor,root);
  legacyMigration=new LegacyMigration({lib:app.lib,authorize:()=>app.lib.authenticate(session.token),backupRoot:join(root,'legacy-migration-backups')});
  projectPackages=new ProjectPackages(app.lib,bootstrap);
  settings=sanitizeSettings(fs.existsSync(join(root,'settings.json'))?JSON.parse(fs.readFileSync(join(root,'settings.json'),'utf8')):{});
  const address=await app.start();
  cloudDrive=new CloudDriveSync({lib:app.lib,bootstrap,root});
  const nativeLibrary=app.lib,nativeToken=session.token;
  const authorize=()=>nativeLibrary.authenticate(nativeToken);
  libraryTransfers=new LibraryTransfers(nativeLibrary,bootstrap,authorize);
  folderMoves=new FolderMoves(nativeLibrary,root,authorize,undefined,join(bootstrap,'folder-history-opened'));
  const nativeManaged=managed,nativeFolders=folderMoves;
  const incoming=new NasProjectFiles(nativeLibrary);
  localModels=new ManagedLocalModels(nativeLibrary,bootstrap);
  projectVault=new ProjectKeyVault(nativeLibrary,bootstrap,{localModels});
  app.collabHub?.setVault(projectVault);
  mcpOperations=new McpProjectOperations(nativeLibrary,{root,packages:projectPackages,office,managed,cloudDrive,vault:projectVault,
    modelGateway:app.collabHub.modelGateway,bootstrap,executable:nativeExecutable});
  const locations={
    reference:(id,revision)=>nativeManaged.locateReference(authorize(),id,revision),
    folder:(id,revision)=>nativeFolders.location(id,revision),
    operations:mcpOperations,
  };
  const mcp=app.mcpImport;
  mcp.attach(address.port,authorize,locations);
  const hostAccess=null; // No host pairing in a source preview.
  app.collabHub.hostAccess=hostAccess;
  app.collabHub.localTaskWorker = null; // No machine-specific automation in this distribution.
  app.collabHub.externalCodexTickets = new ExternalCodexTickets({
    hub: app.collabHub, mcp, bootstrap, baseUrl: 'http://127.0.0.1:' + address.port,
  });
  await app.collabHub.externalCodexTickets.recoverStaleTickets().catch(() => {
    console.error('[wouldbag] EXTERNAL_CODEX_TICKET_CLEANUP_FAILED');
  });
  app.collabHub.externalCodexSubscriptions = new ExternalCodexSubscriptions({
    hub: app.collabHub, tickets: app.collabHub.externalCodexTickets, authorize, bootstrap,
    chatCli: () => createWindowsChatCli(bootstrap),
  });
  // No subscription polling or installation/registration of worker tasks.
  const execute=async(lib,actor,command)=>{
    if(command.action===hostAction){
      return hostAccess?.cloud(authorize(),command)??{ok:false,code:'HOST_NOT_DEPLOYED',message:'本机尚未启用 Host Access。'};
    }
    if(command.action===planDraftAction){
      try {
        const delivery=await libraryBridge.callPlan('library-plan-payload',{operationId:commandId(command.id)});
        return {ok:true,data:applyCloudPlanDraft(lib,authorize(),command,delivery)};
      } catch(error) {
        if(error instanceof Fault)return {ok:false,code:error.code,message:error.message};
        if(error instanceof RemoteFault&&[404,409,422].includes(error.status)){
          return {ok:false,code:'PLAN_DRAFT_UNAVAILABLE',message:'立项请求已失效，或草稿与当前库不匹配。'};
        }
        if(error instanceof RemoteFault||error instanceof TypeError||['AbortError','TimeoutError'].includes(error.name))throw error;
        return {ok:false,code:'PLAN_DRAFT_INVALID',message:String(error.message).slice(0,500)};
      }
    }
    try{
      if(command.action===desktopHubAction){
        must(command.workspaceId===lib.setting('workspaceId')&&command.recoveryGeneration===lib.setting('recoveryGeneration'),
          'WORKSPACE_CHANGED','资料库已经切换。',409);
        const payload=command.payload;
        const hubTool=hubMcpTools.find(([name])=>name===payload?.tool);
        must(hubTool,'HUB_ACTION_UNKNOWN','不支持此 AI Collaboration Hub 操作。',404);
        // Server-side trusted identity: commands relayed via owner-paired ChatGPT Cloud Bridge are strictly bound to 'chatgpt'
        const authorizeProject=projectId=>{
          const project=mcp.activeProject(authorize(),projectId);
          must(!mcp.isExcluded(projectId),'MCP_IMPORT_PROJECT','此项目已关闭 MCP 项目授权。',403);
          const grant=mcp.grantFor(projectId,project,'chatgpt');
          must(grant,'MCP_IMPORT_PROJECT','该项目未获得 MCP 授权。',403);
          return {actor:authorize(),project,grant};
        };
        const data=await app.collabHub.handleMcpAction({
          actor:authorize(),
          agentId:'chatgpt',
          fromChatWindowsBridge:true,
          args:{...(payload.arguments||{}),action:hubTool[1]},
          mcpImport:mcp,
          permissionCenter:app.collabHub.permissionCenter,
          authorizeProject,
        });
        const reply=data?.ok===false?{ok:false,code:data.code,message:data.message,data}:{ok:true,data};
        must(Buffer.byteLength(JSON.stringify(reply))<=maxLibraryReceiptBytes,'LIBRARY_RESULT_TOO_LARGE','结果过大，请缩小请求范围。',413);
        return reply;
      }
      if(command.action!==desktopProjectAction){
        const result=executeLibraryCommand(lib,actor,command);
        return command.action==='propose-assumption-state'&&mcp.grantFor(command.payload?.id)?.automaticOperations===true?
          applyMcpAssumptionProposal(lib,actor,result):result;
      }
      const payload=command.payload;
      const tool=onlineProjectTools.find(([name])=>name===payload?.tool);
      must(tool,'MCP_PROJECT_ACTION','不支持此项目操作。',404);
      const projectId=commandId(payload.arguments?.projectId), operationId=commandId(command.id);
      const guard=()=>{
        must(command.workspaceId===lib.setting('workspaceId')&&command.recoveryGeneration===lib.setting('recoveryGeneration'),
          'WORKSPACE_CHANGED','资料库已经切换。',409);
        const project=mcp.activeProject(authorize(),projectId);
        must(!mcp.isExcluded(projectId),'MCP_IMPORT_PROJECT','此项目已关闭 MCP 项目授权。',403);
        const saved=mcp.grantFor(projectId);
        if(tool[1]==='vault-list'||tool[1]==='vault-ask')must(saved,'MCP_PROJECT_PERMISSION','项目需要 MCP 授权。',403);
        const grant={...mcp.context(),sourceDirectory:saved?.sourceDirectory,sourceDirectories:saved?.sourceDirectories,automaticOperations:saved?.automaticOperations===true,
          permissions:saved?.permissions??{read:true,write:true,propose:true,package:true,manage:true}};
        return {actor,project,grant};
      };
      const remote={...locations,reportApproval:source=>libraryBridge.reportApproval(operationId,basename(source))};
      if(tool[1]==='library-import'){
        const transferId=commandId(payload.arguments.transferId);
        const check=()=>{
          const current=guard();
          must(mcp.grantFor(projectId)?.permissions.write===true,'MCP_PROJECT_PERMISSION','目标项目需要写入权限。',403);
          return current.actor;
        };
        check();
        const response=await libraryBridge.call('library-bundle-download',{workspace:'windows',workspaceId:command.workspaceId,
          recoveryGeneration:command.recoveryGeneration,operationId});
        const size=Number(response.headers.get('X-Wouldbag-Bundle-Bytes'));
        const result=await incoming.importStream(Readable.fromWeb(response.body),size,check,projectId,transferId);
        const ok=result.files.every(file=>file.status==='imported'||file.status==='duplicate');
        return {ok,data:result,...(ok?{}:{code:'LIBRARY_PARTIAL',message:'请按逐文件回执核对未入库的原件。'})};
      }
      const data=await runMcpProjectAction(lib,guard(),{...payload.arguments,action:tool[1]},remote,guard);
      const reply=data?.ok===false?{ok:false,code:data.code,message:data.message,data}:{ok:true,data};
      must(Buffer.byteLength(JSON.stringify(reply))<=maxLibraryReceiptBytes,'LIBRARY_RESULT_TOO_LARGE','结果过大，请缩小请求范围。',413);
      return reply;
    }catch(error){return {ok:false,code:error.code??'MCP_PROJECT_ACTION',message:String(error.message).slice(0,500),
      ...(error instanceof Fault && error.details?.modelCallReceipt?{data:{modelCallReceipt:error.details.modelCallReceipt}}:{})};}
  };
  libraryBridge=new WindowsLibraryBridge(nativeLibrary,libraryBridgePair,{execute,planDrafts:true,hostPresence:hostAccess?.presence,
    onSync:()=>app.collabHub.windowsMcpEvents?.sync()});
  const eventFeedback=new WindowsMcpEvents({hub:app.collabHub,mcp,authorize,bridge:libraryBridge});
  app.collabHub.windowsMcpEvents=eventFeedback;
  app.collabHub.eventBus.onStored=()=>eventFeedback.wake();
  return {base:'http://127.0.0.1:'+address.port,token:session.token,root,instanceId:session.instanceId};
}
async function stopApp(){
  await geminiTaskWatch?.close();geminiTaskWatch=undefined;
  await codexTaskWatch?.close();codexTaskWatch=undefined;
  try {
    if (JSON.parse(fs.readFileSync(workerEndpoint,'utf8')).pid===process.pid) fs.unlinkSync(workerEndpoint);
  } catch (error) { if(error?.code!=='ENOENT') console.error('[wouldbag] WORKER_ENDPOINT_CLEANUP_FAILED'); }
  await libraryBridge?.stop();
  await app?.collabHub.windowsMcpEvents?.close();
  await cloudDrive?.stop();
  await app?.collabHub.localTaskWorker?.close();
  await app?.collabHub.externalCodexSubscriptions?.close();
  await app?.collabHub.externalCodexTickets?.close();
  if(app)await app.stop();
  localModels?.close();localModels=undefined;
  projectVault?.close();projectVault=undefined;
}

async function dispatch(request){
  const {op,args={}}=request;
  if(op==='start'){libraryBridgePair=null;nativeExecutable=args.executable;return start();}
  if(!app)throw Error('本地库尚未打开');
  if(op==='library.bridge.status')return libraryBridge.status();
  if(op?.startsWith('vault.')){
    const localOwner=app.lib.authenticate(session.token);
    if(op==='vault.credential.save')return projectVault.saveCredential(localOwner,args);
    if(op==='vault.credential.read')return projectVault.readCredential(localOwner,args);
    if(op==='vault.credential.remove')return projectVault.removeCredential(localOwner,args);
    if(op==='vault.list')return projectVault.list(localOwner);
    if(op==='vault.logs')return projectVault.logs(localOwner,args);
    if(op==='vault.quota')return projectVault.setQuota(localOwner,args);
    if(op==='vault.general.models')return projectVault.availableGeneral(localOwner);
    if(op==='vault.settings.ask'){
      const paper=args.surface==='paper';
      must(paper||args.surface==='assistant','VAULT_INPUT','请选择有效的 AI 设置调用入口。');
      const keyId=(paper && settings.ai.paperVaultKeyId) || settings.ai.vaultKeyId;
      must(keyId&&args.keyId===keyId,'VAULT_SETTINGS_CHANGED','请在 AI 设置核对当前选中的密钥库模型。',409);
      const input=paper?paperQuestion(args,16000):{prompt:args.prompt};
      const result=await app.collabHub.modelGateway.callModel(localOwner,{
        keyId,prompt:input.prompt,requestId:args.requestId,scope:'general',agentId:'windows-owner',maxRetries:0,
      },{entrypoint:paper?'desktop-paper-vault':'desktop-assistant-vault',trustedVaultGrant:true,
        systemInstructions:paper?paperInstructions:assistantInstructions});
      return paper?{...result,answer:result.answer.slice(0,12000),pages:input.pageNumbers}:result;
    }
    if(op==='vault.project.models')return projectVault.available(localOwner,args.projectId);
    if(op==='vault.project.ask'){
      const guard = () => {
        const actor = app.lib.authenticate(session.token);
        projectVault.project(actor,args.projectId);
        return {actor,grant:{permissions:{write:true}}};
      };
      const {actor} = guard();
      return app.collabHub.modelGateway.callModel(actor,{
        keyId:args.keyId,projectId:args.projectId,prompt:args.prompt,requestId:args.requestId,
        scope:'project',agentId:'windows-owner',maxRetries:0,
        projectGrantContext:{project:app.lib.get(actor,args.projectId),guard},
      },{entrypoint:'desktop-project',trustedVaultGrant:true});
    }
    if(op==='vault.general.ask'){
      must(args.projectId===undefined&&args.projectIds===undefined,'VAULT_INPUT','通用 AI 任务只接受独立问题。');
      return app.collabHub.modelGateway.callModel(localOwner,{
        keyId:args.keyId,prompt:args.prompt,requestId:args.requestId,scope:'general',agentId:'windows-owner',maxRetries:0,
      },{entrypoint:'desktop-general',trustedVaultGrant:true});
    }
    if(op==='vault.add')return projectVault.add(localOwner,args);
    if(op==='vault.workspace-grants')return projectVault.setWorkspaceGrants(localOwner,args);
    if(op==='vault.grant')return projectVault.grant(localOwner,args);
    if(op==='vault.revoke')return projectVault.revoke(localOwner,args);
    if(op==='vault.remove')return projectVault.remove(localOwner,args);
  }
  if(op?.startsWith('library.plan.')){
    owner(app.lib.authenticate(session.token));
    if(op==='library.plan.list')return libraryBridge.callPlan('library-plan-list');
    if(op==='library.plan.status')return libraryBridge.callPlan('library-plan-status',{operationIds:args.operationIds});
    if(op==='library.plan.apply'){
      must(args.confirmed===true,'PLAN_DRAFT_APPROVAL','请审核选中的草稿后再应用。');
      return libraryBridge.callPlan('library-plan-apply',{draftIds:args.draftIds,confirmed:true});
    }
  }
  if(op==='cloud.drive.status')return cloudDrive.status();
  if(op==='cloud.drive.configure')return cloudDrive.configure(args.provider,args.path);
  if(op==='cloud.drive.auto')return cloudDrive.setAuto(args.provider,args.enabled);
  if(op==='cloud.drive.list')return cloudDrive.list(args.provider);
  if(op==='cloud.drive.preview')return cloudDrive.preview(args.provider,args.name);
  if(op==='cloud.drive.publish')return cloudDrive.start(args.provider,'publish');
  if(op==='cloud.drive.restore')return cloudDrive.start(args.provider,'restore',args.name);
  if(op==='cloud.drive.openRestored'){
    const job=cloudDrive.job;
    if(job?.id!==args.jobId||job.action!=='restore'||job.state!=='completed')throw Error('请先完成云盘恢复。');
    return choices.plan(job.result.bootstrap);
  }
  if(op==='library.files.inspect')return libraryTransfers.inspect(args.path,args.projectId);
  if(op==='library.files.commit')return libraryTransfers.commit(args.ticket,args.projectId);
  if(op==='mcp.import.status')return app.mcpImport.status(app.lib.authenticate(session.token),args.projectId);
  if(op==='mcp.import.source.validate')return {path:mcpOperations.validateSourceRoot(args.path)};
  if(op==='mcp.import.enable')return app.mcpImport.enable(app.lib.authenticate(session.token),args.projectId,args.permissions,args.sourceDirectory,
    {automaticOperations:args.automaticOperations,sourceDirectories:args.sourceDirectories});
  if(op==='mcp.import.disable')return app.mcpImport.disable(app.lib.authenticate(session.token),args.projectId);
  if(op==='mcp.import.defaults')return app.mcpImport.configureDefaults(app.lib.authenticate(session.token),args);
  if(op==='mcp.import.inherit')return app.mcpImport.setProjectDefault(app.lib.authenticate(session.token),args.projectId,false);
  if(op?.startsWith('release.cleanup.')){
    owner(app.lib.authenticate(session.token));
    if(op==='release.cleanup.get')return readReleaseCleanup(app.lib);
    if(op==='release.cleanup.save')return saveReleaseCleanup(app.lib,args,root);
    const context={libraryRoot:root,lib:app.lib};
    if(op==='release.cleanup.preview')return planReleaseCleanup(args.rules,context);
    if(op==='release.cleanup.plan'){
      const settings=readReleaseCleanup(app.lib);
      return planReleaseCleanup(settings.enabled?settings.rules:[],{...context,hash:true});
    }
  }
  if(op?.startsWith('project.package.')){
    const localOwner=app.lib.authenticate(session.token);
    if(op==='project.package.preview')return projectPackages.preview(localOwner,args.projectId);
    if(op==='project.package.start')return projectPackages.start(localOwner,args.id);
    if(op==='project.package.status')return projectPackages.status(localOwner,args.id);
    if(op==='project.package.cancel')return projectPackages.cancel(localOwner,args.id);
  }
  if(op==='library.discover')return {current:inspectLibrary(bootstrap),items:choices.discover(root)};
  if(op==='library.open.plan')return choices.plan(args.selection);
  if(op==='library.open.discovered')return choices.fromDiscovered(args.id);
  if(op==='library.open.lockinfo')return choices.get(args.id);
  if(op==='library.open.commit'){
    if(libraryTransfers.busy)throw Error('请等待 Library 资料包导入完成。');
    if(app.mcpImport.busy)throw Error('请等待本机 MCP 导入完成。');
    if(projectPackages.job?.progress.state==='writing')throw Error('请先完成或取消正在进行的项目打包。');
    if(folderMoves.pending().length)throw Error('请先恢复未完成的原件搬迁。');
    if(args.backupConfirmed!==true||args.closedConfirmed!==true)throw Error('请先关闭旧版并完成含原件/历史的完整备份，再明确确认打开');
    const info=choices.get(args.id);if(info.missingAssets)throw Error('附件不完整，未切换；请保留现状并核对备份');
    if(info.root===resolve(root))return {...await dispatch({op:'connection'}),unchanged:true};
    const previousRoot=root,previousPointer=fs.existsSync(pointer)?fs.readFileSync(pointer):null;
    cloudDrive.guardIdle();
    managed.busy=true;await stopApp();root=info.root;
    try{const result=await start();atomicJSON(pointer,{root,sourceBootstrap:info.bootstrap,previousRoot,openedAt:new Date().toISOString(),action:'open-existing'});choices.consume(args.id);return {...result,previousRoot,openedExisting:true};}
    catch(error){try{await stopApp();}catch{}root=previousRoot;if(previousPointer)fs.writeFileSync(pointer,previousPointer);else if(fs.existsSync(pointer))fs.unlinkSync(pointer);const recovered=await start();return {...recovered,rolledBack:true,error:'打开未切换，原库继续使用：'+error.message};}
  }
  if(op==='office.edit.prepare')return args.remote ? prepareRemoteOffice(remoteOffice(bootstrap,args.remote.scope),args.id,args.remote.source) : office.prepare(args.id,args.revision);
  if(op==='office.edit.status')return office.status(args.id);
  if(op==='office.edit.list')return args.scope ? remoteOffice(bootstrap,args.scope).list() : office.list();
  if(op==='office.edit.remoteStatus')return remoteOffice(bootstrap,args.scope).status(args.id);
  if(op==='office.edit.remoteSaved'){remoteOffice(bootstrap,args.scope).finish(args.id,args.receipt);return {saved:true};}
  if(op==='office.edit.commit')return office.commit(args.id,args.hash,args.body,args.asCopy===true);
  if(op==='office.preview'){
    const record=app.lib.get(actor,args.id);const belongs=record.assets.includes(args.hash)||app.lib.db.prepare('SELECT record FROM revisions WHERE entry_id=?').all(record.id).some(row=>JSON.parse(row.record).assets.includes(args.hash));if(!belongs)throw Error('原件不属于此资料的当前或历史版本');
    const asset=app.lib.asset(actor,args.hash),extension=asset.name.toLowerCase().endsWith('.pptx')?'.pptx':asset.name.toLowerCase().endsWith('.xlsx')?'.xlsx':'';
    return staticPDF(asset.bytes,extension,join(bootstrap,'office-preview-jobs'));
  }
  if(op==='connection')return {base:'http://127.0.0.1:'+app.server.address().port,token:session.token,root,instanceId:session.instanceId};
  if(op==='legacy.preview')return legacyMigration.preview(args.text);
  if(op==='legacy.apply')return legacyMigration.apply(args);
  if(op==='legacy.cancel')return legacyMigration.cancel(args.id);
  if(op==='settings.get')return {settings,root,mode:'windows-local',keyStored:!!args.keyStored};
  if(op==='settings.save'){settings=sanitizeSettings(args.settings);atomicJSON(join(root,'settings.json'),settings);return settings;}
  if(op==='import.prepare')return managed.prepare(args.paths);
  if(op==='file.archive.plan')return folderMoves.planFile(args.path,args.projectId);
  if(op==='file.archive.begin')return folderMoves.beginFileMove(args.id);
  if(op==='file.archive.finish')return folderMoves.finishFileMove(args.id);
  if(op==='folder.archive.plan')return folderMoves.plan(args.path,args.projectId);
  if(op==='folder.archive.move')return folderMoves.move(args.id);
  if(op==='folder.archive.pending')return folderMoves.pending();
  if(op==='folder.archive.recover')return folderMoves.recover(args.id);
  if(op==='folder.archive.pendingCleanup')return folderMoves.pendingCleanup();
  if(op==='folder.archive.cleanup')return folderMoves.cleanup(args.id);
  if(op==='folder.archive.location')return folderMoves.location(args.id,args.revision);
  if(op==='folder.archive.snapshot'){
    const current=app.lib.get(app.lib.authenticate(session.token),args.id);
    if(!current.provenance?.folderArchive||current.deletedAt)throw Error('请选择有效的归档工作区。');
    return captureFolderSnapshots(app.lib,{actor:app.lib.authenticate(session.token),entryId:args.id});
  }
  if(op==='import.commit')return managed.commit(actor,args.ticket,args.input,args.mode);
  if(op==='import.reference.locate')return managed.locateReference(actor,args.id,args.revision);
  if(op==='file.location'){
    if(args.workspaceId!==app.lib.setting('workspaceId')||args.recoveryGeneration!==app.lib.setting('recoveryGeneration'))
      throw Error('资料库已切换，请重新选择该文件');
    return entryFileLocation(app.lib,actor,args,{
      reference:(id,revision)=>managed.locateReference(actor,id,revision),
      folder:(id,revision)=>folderMoves.location(id,revision),
    });
  }
  if(op==='import.reference.markdown')return managed.readMarkdownReference(actor,args.id,args.revision);
  if(op==='import.reference.relink')return managed.relinkReference(actor,args.id,args.revision,args.path);
  if(op==='import.remoteCommit'){
    const mode=args.mode??'move';
    if(!['copy','move'].includes(mode))throw Error('NAS 导入请选择复制或搬迁');
    const t=managed.selectMode(args.ticket,mode);
    managed.verify(args.ticket);
    if(t.committed&&!t.remote)throw Error('此文件先前已提交到本地库，请重新选择文件');
    if(t.remote){const confirmed=await proveRemote(t.remote,t.remoteReceipt,args.ticket,t.hash);return {record:confirmed.record,receipt:confirmed.receipt,duplicate:false,sourceRetained:!!t.sourceRetained};}
    const result=await commitRemote(args.context,args.ticket,t.hash,fs.readFileSync(t.path),t.path.split(/[\\/]/).at(-1),args.input);
    const sourceRetained=mode==='copy'||!!result.sourceRetained;
    if(!result.duplicate){t.committed=true;t.recordId=result.record.id;t.remote=result.remote;t.remoteReceipt=result.receipt;t.sourceRetained=sourceRetained;}
    const {remote,...publicResult}=result;return {...publicResult,sourceRetained};
  }
  if(op==='import.original'){
    const t=managed.tickets.get(args.ticket);if(!t?.committed)throw Error('没有本次导入记录');
    if(t.remote){const proof=await proveRemote(t.remote,t.remoteReceipt,args.ticket,t.hash);return {record:proof.record,name:proof.record.provenance.originalName||proof.record.title,bytes:proof.bytes.toString('base64')};}
    const record=app.lib.raw(t.recordId),asset=app.lib.asset(actor,t.hash);return {record,name:asset.name,bytes:asset.bytes.toString('base64')};
  }
  if(op==='import.body'){
    const t=managed.tickets.get(args.ticket);if(!t?.committed)throw Error('没有本次导入记录');
    if(t.remote){const {record}=await proveRemote(t.remote,t.remoteReceipt,args.ticket,t.hash);return editRemote(t.remote,t.recordId,args.baseRevision,{body:args.body,provenance:{...record.provenance,parseStatus:'parsed',parseFailure:null,parseFailureCode:null,extractionState:'complete'}});}
    const record=app.lib.raw(t.recordId);
    return app.lib.edit(actor,t.recordId,args.baseRevision,{body:args.body,provenance:{...record.provenance,parseStatus:'parsed',parseFailure:null,parseFailureCode:null,extractionState:'complete'}});
  }
  if(op==='import.receipt'){
    const t=managed.verify(args.ticket);if(t.remote){if(t.mode!=='move'||t.recycled||t.sourceRetained)throw Error('没有待回收的本次入库凭证');await proveRemote(t.remote,t.remoteReceipt,args.ticket,t.hash);return {path:t.path,hash:t.hash};}
    return managed.recyclingReceipt(actor,args.ticket);
  }
  if(op==='import.ack'){managed.acknowledge(args.ticket);return {recycled:true};}
  if(op==='move.lockinfo'){if(!movePlan||movePlan.id!==args.id)throw Error('搬迁预览已过期');return {root:movePlan.target};}
  if(op==='move.plan'){
    if(managed.busy)throw Error('已有迁移任务');
    if(folderMoves.pending().length)throw Error('请先恢复未完成的原件搬迁。');
    app.lib.db.exec('PRAGMA wal_checkpoint(FULL)');movePlan={...planMove(root,args.target),id:randomUUID()};
    return {id:movePlan.id,source:root,target:movePlan.target,bytes:movePlan.bytes,free:movePlan.free};
  }
  if(op==='move.commit'){
    if(libraryTransfers.busy)throw Error('请等待 Library 资料包导入完成。');
    if(app.mcpImport.busy)throw Error('请等待本机 MCP 导入完成。');
    if(projectPackages.job?.progress.state==='writing')throw Error('请先完成或取消正在进行的项目打包。');
    if(!movePlan||movePlan.id!==args.id)throw Error('迁移预检已过期');
    managed.busy=true;const oldRoot=root,target=movePlan.target;let stopped=false;
    try{
      // Closing the HTTP listener stops writes before final snapshot, including idle WAL files.
      cloudDrive.guardIdle();
      await stopApp();stopped=true;
      copyVerified(planMove(oldRoot,target));root=target;
      const boot=await start(); // Open and validate the destination before switching the pointer.
      atomicJSON(pointer,{root,previousRoot:oldRoot,switchedAt:new Date().toISOString()});movePlan=null;
      return {...boot,previousRoot:oldRoot,oldRootRetained:true};
    }catch(e){if(stopped){try{if(root!==oldRoot)await stopApp();}catch{}root=oldRoot;const recovered=await start();return {...recovered,rolledBack:true,error:'迁移未切换，原库继续使用；'+e.message};}else managed.busy=false;throw Error('迁移未切换，原库继续使用；'+e.message);}
  }
  if(op==='ai.test')return connectionTest(settings.ai,args.key);
  if(op==='ai.chat')return workspaceAnswer(settings.ai,args.key,args);
  if(op==='daily.run'){
    const stateFile=join(root,'daily-state.json'),previous=fs.existsSync(stateFile)?JSON.parse(fs.readFileSync(stateFile,'utf8')):{};
    const daily=await runDaily(settings.daily,settings.ai,args.key,{previous});
    const capture=daily.createdAt.replace(/[:.]/g,'-')+'-'+randomUUID();
    atomicJSON(join(root,'daily',capture+'.json'),daily);atomicJSON(stateFile,daily.state);return daily;
  }
  if(op==='daily.latest'){
    const dir=join(root,'daily');const files=fs.existsSync(dir)?fs.readdirSync(dir).filter(n=>/^\d{4}-\d\d-\d\d(?:T[\w-]+)?\.json$/.test(n)).sort():[];
    for(const name of files.reverse()){
     try{
      const report=JSON.parse(fs.readFileSync(join(dir,name),'utf8'));
      if(dailyReportVisible(report))return report;
     }catch{ /* An interrupted report must not prevent opening another saved report. */ }
    }
    return null;
  }
  throw Error('未知本地操作');
}
let chain=Promise.resolve();
createInterface({input:process.stdin}).on('line',line=>{chain=chain.then(async()=>{
  let request;try{request=JSON.parse(line);const result=await dispatch(request);process.stdout.write(JSON.stringify({ok:true,result})+'\n');}
  catch(e){process.stdout.write(JSON.stringify(nativeImportErrorReply(request,e))+'\n');}
});}).on('close',()=>{chain.finally(async()=>{
  projectPackages?.job?.abort.abort();
  await projectPackages?.job?.done;
  await stopApp();process.exitCode=0;
});});
