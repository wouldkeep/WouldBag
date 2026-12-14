// Public build facts, shared by this frontend and server. No library identity or location.
export const BUILD_VERSION='0.2.8-rc16.workspace.2';
export const DEFAULT_NAS_ORIGIN='';
export const STANDALONE_RELEASE=false;
export const EXPECTED_SCHEMA=7;
export const RELEASE_KIND='WouldBag · local source preview';
// A directly opened loopback candidate starts on its own origin, never a saved remote address.
export function initialServerOrigin(page,stored=''){
 const http=page.protocol.startsWith('http');
 if(http&&['127.0.0.1','localhost','[::1]'].includes(page.hostname))return page.origin;
 return stored||(http&&!page.hostname.includes('tauri')?page.origin:'');
}
