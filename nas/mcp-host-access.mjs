import {isAbsolute} from 'node:path';
import {hostToolName,localHostCatalog} from './host-access-contract.mjs';
export function createHostWorker() {throw Error('Host access is not available in this review.');}
export function createHostAccess(options) {
  if (options.length === 0) return undefined;
  const [flag, ownerDirectory, python, agent, project] = options;
  if (options.length !== 5 || flag !== '--host-access' || !isAbsolute(ownerDirectory) || !isAbsolute(python) ||
      !/^[\w.-]{1,100}$/.test(agent) || !/^[\w.-]{1,100}$/.test(project)) {
    throw Error('Use --host-access <owner-state-directory> <absolute-python> <bound-agent> <bound-project>');
  }
  return { catalog: localHostCatalog, has: hostToolName, ...createHostWorker({ ownerDirectory, python, agent, project }) };
}
