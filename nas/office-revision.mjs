import { extname } from 'node:path';
import { Fault, must, owner, sha } from './core.mjs';
import { OFFICE_EDIT_MAX_BYTES, officePackage } from './office-safety.mjs';

const digest = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9-]{36}$/;
const mimes = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
};

export function decodeOfficeBytes(encoded) {
  must(typeof encoded === 'string' && encoded.length <= Math.ceil(OFFICE_EDIT_MAX_BYTES / 3) * 4,
    'OFFICE_SIZE', '编辑文件须在 10 MiB 内。', 413);
  const bytes = Buffer.from(encoded, 'base64');
  must(bytes.length > 0 && bytes.length <= OFFICE_EDIT_MAX_BYTES && bytes.toString('base64') === encoded,
    'OFFICE_INVALID_BYTES', '编辑文件内容无效。');
  return bytes;
}

export function officeOperationId(id, baseRevision, baseHash, hash, asCopy) {
  return 'external-office-' + sha(JSON.stringify([id, baseRevision, baseHash, hash, asCopy]));
}

export function officeCheckout(lib, actor, id, revision) {
  owner(actor);
  const record=lib.get(actor,id);
  must(record.kind==='resource'&&!record.deletedAt&&record.assets.length===1&&record.revision===revision,
    'OFFICE_NOT_EDITABLE','请从当前版本打开含单一原件的在库资料。',409);
  const asset=lib.assetMetadata(actor,record.assets[0]);
  must(mimes[extname(asset.name).toLowerCase()], 'OFFICE_EDIT_FORMAT', '此文件类型暂不支持受控编辑。', 422);
  must(asset.size<=OFFICE_EDIT_MAX_BYTES, 'OFFICE_SIZE', '编辑工作副本上限为 10 MiB。', 413);
  return {hash:asset.hash,name:asset.name,size:asset.size,revision:record.revision};
}

export function officeRevision(lib, actor, id, args) {
  owner(actor);
  must(args?.workspaceId === lib.setting('workspaceId') && args?.recoveryGeneration === lib.setting('recoveryGeneration'),
    'OFFICE_WRONG_LIBRARY', '资料库或恢复代际已经变化，工作副本已保留。', 409);
  must(typeof id === 'string' && uuid.test(id) && Number.isSafeInteger(args.baseRevision) && args.baseRevision > 0 &&
    typeof args.baseHash === 'string' && digest.test(args.baseHash) && typeof args.hash === 'string' && digest.test(args.hash) &&
    (args.body===null || typeof args.body === 'string' && args.body.length <= 1000000) && typeof args.asCopy === 'boolean',
  'OFFICE_INVALID_REVISION', '编辑版本的内容或凭证无效。');
  const operation = officeOperationId(id, args.baseRevision, args.baseHash, args.hash, args.asCopy);
  return lib.once(actor, operation, { id, workspaceId:args.workspaceId, recoveryGeneration:args.recoveryGeneration,
    baseRevision:args.baseRevision, baseHash:args.baseHash, hash:args.hash, asCopy:args.asCopy }, () => {
    const latest = lib.get(actor, id);
    must(latest.kind === 'resource' && !latest.deletedAt && latest.assets.length === 1,
      'OFFICE_NOT_EDITABLE', '仅可回存含单一原件的在库资料。', 409);
    if (!args.asCopy) must(latest.revision === args.baseRevision && latest.assets[0] === args.baseHash,
      'OFFICE_EDIT_CONFLICT', '资料库已有其他修改。外部工作副本已保留，可另存为新资料。', 409);
    const source = lib.get(actor, id, args.baseRevision);
    must(source.assets.length === 1 && source.assets[0] === args.baseHash,
      'OFFICE_EDIT_SOURCE', '无法核对外部工作副本的来源。', 409);
    const original = lib.assetMetadata(actor, args.baseHash);
    const extension = extname(original.name).toLowerCase();
    const bytes = decodeOfficeBytes(args.bytes);
    must(sha(bytes) === args.hash && args.hash !== args.baseHash, 'OFFICE_EDIT_HASH', '编辑原件校验失败。', 422);
    try { officePackage(bytes, extension, { sanitize:false }); }
    catch (error) { throw new Fault('OFFICE_EDIT_FORMAT', error.message, 422); }
    const asset = lib.putAsset(actor, bytes, original.name, mimes[extension], args.hash);
    lib.durableAsset(actor, asset.hash);
    const body=args.body??'';
    const patch = { assets:[asset.hash], body, provenance:{ ...latest.provenance, originalName:original.name,
      sourceSha256:asset.hash, bodySha256:sha(body), parseStatus:args.body===null?'pending':'parsed', externalEdit:{ previousHash:args.baseHash, operation } } };
    if (args.asCopy) {
      const record = lib.create(actor, { ...patch, kind:'resource', type:latest.type, lifecycle:'candidate', verification:'unverified',
        title:latest.title.slice(0,220)+'（外部修改副本）', privacy:latest.privacy, projectIds:latest.projectIds,
        tags:latest.tags, sources:[{ id, revision:args.baseRevision }] });
      return { record, copied:true };
    }
    return { record:lib.edit(actor, id, args.baseRevision, patch).record, copied:false };
  }, () => owner(actor));
}
