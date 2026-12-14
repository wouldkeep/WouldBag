import {ClassificationFault, need, strict, string} from './classification-contract.mjs';

// Thin serial-merge boundary: host passes its bearer/cookie credential, never an actor.
// Host remains responsible for origin/CSRF checks, raw body size/JSON parsing and transport.
// No listener is created, no core/server/app module is patched.
export function dispatchClassification(service, {method, path, credential, idempotencyKey, body, query = {}}) {
  try {
    const prefix = '/api/v1/classification';
    need(typeof path === 'string' && path.startsWith(prefix + '/'), 'NOT_FOUND', 404);
    const route = path.slice(prefix.length);
    const args = request => ({credential, key: idempotencyKey, request});
    if (method === 'POST') {
      const methods = {'/taxonomy': 'configureTaxonomy', '/proposals': 'propose', '/preview': 'preview', '/apply': 'apply', '/reject': 'reject', '/correct': 'correct', '/locks': 'setLock', '/revert/preview': 'previewRevert', '/revert': 'revert'};
      need(Object.hasOwn(methods, route), 'NOT_FOUND', 404);
      const result = service[methods[route]](args(body));
      return {status: route === '/proposals' || route === '/correct' ? 201 : 200, body: result};
    }
    need(method === 'GET', 'METHOD_NOT_ALLOWED', 405);
    if(route==='/status') {strict(query,[]);return {status:200,body:service.status({credential})};}
    if(route==='/proposals')return {status:200,body:service.listProposals({credential,query})};
    if(route==='/audit')return {status:200,body:service.listAudit({credential,query})};
    if(route==='/applications')return {status:200,body:service.listApplications({credential,query})};
    if(route.startsWith('/context/')) {
      strict(query,[]);let recordId;try{recordId=decodeURIComponent(route.slice(9));}catch{need(false,'INVALID_PATH_ENCODING',400);}
      need(/^[a-zA-Z0-9._:-]{1,180}$/.test(recordId),'INVALID_PATH_ID',400);
      return {status:200,body:service.reviewContext({credential,recordId})};
    }
    const match = route.match(/^\/(records|proposals|applications|operations)\/([^/]{1,540})$/);
    need(match, 'NOT_FOUND', 404);
    const [, kind, encodedId] = match;
    let id; try { id = decodeURIComponent(encodedId); } catch { need(false, 'INVALID_PATH_ENCODING', 400); }
    need(/^[a-zA-Z0-9._:-]{1,180}$/.test(id), 'INVALID_PATH_ID', 400);
    if (kind === 'operations') {
      strict(query, ['workspaceId', 'restoreGeneration']);
      need(string(query.workspaceId) && string(query.restoreGeneration), 'INVALID_PRECONDITION', 400);
      return {status: 200, body: service.getOperation({credential, key: id, ...query})};
    }
    strict(query, []);
    const methods = {records: ['getRecord', 'recordId'], proposals: ['getProposal', 'proposalId'], applications: ['getApplication', 'applicationId']};
    const [name, key] = methods[kind]; return {status: 200, body: service[name]({credential, [key]: id})};
  } catch (error) {
    if (error instanceof ClassificationFault) return {status: error.status, body: {error: {code: error.code}}};
    // Existing Library Faults retain their public code/status without exposing stack or SQL.
    if (error && Number.isInteger(error.status) && typeof error.code === 'string') return {status: error.status, body: {error: {code: error.code}}};
    return {status: 500, body: {error: {code: 'INTERNAL'}}};
  }
}
