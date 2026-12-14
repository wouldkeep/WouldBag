export function workspaceCacheKey(location, identity) {
  return [location,identity.workspaceId||identity.instanceId,identity.recoveryGeneration||'legacy',identity.principalId||identity.name].join(':');
}
