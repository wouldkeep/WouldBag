import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { Fault, must } from './core.mjs';

// Optional installation-owned data, read only after an explicit path is supplied.
export function readProjectSeed(path) {
  if (!path) return null;
  const config = resolve(path);
  let seed;
  try {
    seed = JSON.parse(readFileSync(config, 'utf8'));
  } catch {
    throw new Fault('INVALID_PROJECT_SEED', '无法读取项目种子配置文件。', 400);
  }
  must(seed && typeof seed === 'object' &&
    ['key', 'title', 'filename', 'sourceFile', 'mime', 'sha256', 'goal'].every(field =>
      typeof seed[field] === 'string' && seed[field].trim()) &&
    seed.filename === basename(seed.filename) && !/[\\/]/.test(seed.filename) &&
    /^[a-f0-9]{64}$/.test(seed.sha256) && seed.plan && typeof seed.plan === 'object' &&
    (seed.aliases === undefined || Array.isArray(seed.aliases) && seed.aliases.every(alias => typeof alias === 'string')),
  'INVALID_PROJECT_SEED', '项目种子配置不完整。');
  return {
    ...seed,
    aliases: seed.aliases ?? [seed.title],
    bytes: () => {
      try {
        return readFileSync(resolve(dirname(config), seed.sourceFile));
      } catch {
        throw new Fault('PROJECT_SEED_SOURCE_MISSING', '无法读取项目种子原件。', 404);
      }
    },
    planFor: reference => JSON.parse(JSON.stringify(seed.plan), (key, value) =>
      key === 'ref' && value?.type === 'seed-source' ? reference : value),
  };
}
