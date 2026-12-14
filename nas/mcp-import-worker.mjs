import { parentPort, workerData } from 'node:worker_threads';
import { copyCheckedFileSync, hashFileSync } from './chunked-files.mjs';

const { operation, root, name, options } = workerData;
try {
  const result = operation === 'hash' ? hashFileSync(root, name, options) :
    copyCheckedFileSync(root, name, options.destination, options.temporary, options.proof);
  parentPort.postMessage({ result });
} catch (error) {
  parentPort.postMessage({ error: error.code || 'FILE_IO_FAILED' });
}
