import { createHash } from 'node:crypto';
import { join, resolve, dirname, basename } from 'node:path';
import { readConfinedFile } from './safe-object.mjs';

export function connectionPath(bootstrap, localData = process.env.LOCALAPPDATA) {
  if (!localData) throw Error('Windows 本机用户资料目录不可用。');
  const profile = resolve(bootstrap);
  const identity = process.platform === 'win32' ? profile.toLowerCase() : profile;
  return join(resolve(localData), 'WouldBagMcp', createHash('sha256').update(identity).digest('hex') + '.json');
}

export function readImportConnection(bootstrap) {
  const file = connectionPath(bootstrap);
  let connection;
  try { connection = JSON.parse(readConfinedFile(dirname(file), basename(file), { maxBytes: 4096 })); }
  catch { throw Error('请打开 WouldBag，并在目标项目中启用「MCP 项目授权」。'); }
  if (!Number.isInteger(connection.port) || connection.port < 1 || connection.port > 65535 ||
      typeof connection.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(connection.token)) {
    throw Error('本机连接无效，请重新打开 WouldBag。');
  }
  return connection;
}
