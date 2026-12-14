import {must,VERSION} from './core.mjs';
import {DELIVERY_LIMITS} from './delivery-manifest.mjs';
import {BUILD_VERSION} from './web/build-info.mjs';
export function runtimeStatus(lib,actor,config){
 must(actor?.role==='owner'||actor?.role==='agent','FORBIDDEN','Owner or scoped project agent required',403);
 // Match existing /workspace owner-only paths and authenticated /me identity permissions.
 const library=actor.role==='owner'?{...lib.research.identity(actor),locationAllowed:true}:{workspaceId:lib.setting('workspaceId'),recoveryGeneration:lib.setting('recoveryGeneration'),schema:VERSION,locationAllowed:false};
 const form=['node-web','native-local'].includes(config.runtimeForm)?config.runtimeForm:'node-service';
 const binding = form==='native-local' ? 'windows' : config.nasProjects===true ? 'nas' : 'other';
 const configuredRole = lib.setting('workspaceRole') || null;
 const workspace = {
   binding, name: lib.setting('workspaceName') || ({ windows:'Windows 本地库', nas:'NAS 资料库', other:'当前资料库' })[binding],
   configuredRole, writeTargetId: library.workspaceId,
   channel: { localApi: 'observed', bridgeHeartbeat: null, commandCompletion: null,
     lastBackup: lib.setting('lastBackup') || null, lastRestoreCheck: lib.setting('lastRestoreCheck') || null },
 };
 return {format:'WOULDBAG_RUNTIME_STATUS_V1',build:{version:BUILD_VERSION,schema:VERSION},service:{form,dataPurpose:config.dataPurpose==='isolated-candidate-directory'?'isolated-candidate-directory':'not-declared'},viewer:{role:actor.role},library,workspace,capabilities:{localFixedHandoff:'read-only-available',laya:'synthetic-test-gated-no-public-entry',largeFileStreaming:'not-mounted',g02FileBytes:DELIVERY_LIMITS.fileBytes,g02TotalBytes:DELIVERY_LIMITS.totalBytes},capabilityBasis:'This build route/config facts; no external model or controller probe.'};
}
