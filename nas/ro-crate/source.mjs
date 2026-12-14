import { extname } from 'node:path';
import { Fault, must, owner, sha } from '../core.mjs';
import { readConfinedFile } from '../safe-object.mjs';
import { scanForSecrets, SECURITY_LEVELS } from '../secure-storage.mjs';
import { buildCrate, LICENSES } from './adapter.mjs';

export const validId = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const MAX_FILE = 32 * 1024 * 1024;
const MAX_PAYLOAD = 256 * 1024 * 1024;
const FORMATS = {
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.txt': 'text/plain', '.md': 'text/markdown',
  '.py': 'text/x-python', '.r': 'text/x-r-source', '.jl': 'text/x-julia', '.json': 'application/json',
  '.pdf': 'application/pdf', '.png': 'image/png',
};
const SCRIPT = new Set(['.py', '.r', '.jl']);
const PNG = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'pHYs', 'sBIT']);
const ID_LABELS = new Set(['Person', 'Organization', 'SoftwareApplication']);
const SECRET_NAME = /(?:^|[ ._-])(?:credentials?|secrets?|tokens?|env|vault|cert(?:ificate)?s?|passwords?|passphrases?|private[-_ ]?keys?|id_rsa|backup)(?:[ ._-]|$)/i;
const SENSITIVE = [
  /(?:\b[A-Za-z]:[\\/]|\\\\[^\s\\]+\\|file:\/\/|\/(?:home|users|mnt|volumes|etc|var\/lib|private|run\/secrets)\/)/i,
  /\b(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|internal|lan|corp|intranet|private))\b/i,
  /\b(?:10|127|0|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)(?:\.\d{1,3}){2,3}\b|\[?(?:::1|(?:fc|fd)[0-9a-f]{2}:|fe80:)/i,
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /-----BEGIN [A-Z0-9 ]*(?:CERTIFICATE|PRIVATE KEY|PKCS7)-----/i,
  /(?:\b(?:api[_ -]?key|secret[_ -]?key|access[_ -]?token|authorization|password|passwd|passphrase|client[_ -]?secret)\b['"]?\s*[:=]\s*['"]?[^'"\s,;]{4,}|[?&](?:sig|key|token|signature|credential)=)/i,
  /\b(?:ssh-(?:rsa|ed25519)|(?:https?|s?ftp):\/\/[^/\s]+@)/i,
];

function assertShareable(text) {
  const normalized = text.normalize('NFKC');
  must(!scanForSecrets(normalized).hasSecrets && !SENSITIVE.some(rule => rule.test(normalized)),
    'CRATE_SENSITIVE_CONTENT', '发现疑似凭证、个人地址或内部路径，导出已停止。', 403);
}

function label(value, limit = 240) {
  must(typeof value === 'string' && value.trim() && value.length <= limit && !/[\p{Cc}\p{Cf}]/u.test(value),
    'CRATE_METADATA_INVALID', '拟导出元数据包含无法安全表示的字段。', 409);
  assertShareable(value);
  return value.trim();
}

function reference(value) {
  must(value && validId(value.entryId) && Number.isSafeInteger(value.revision) && value.revision > 0,
    'CRATE_PROVENANCE_INVALID', '公开科研来源需引用包内的固定修订。', 409);
  return { entryId: value.entryId, revision: value.revision };
}

function declaredIdentity(value, softwareAllowed = false) {
  must(value && ID_LABELS.has(value.type) && (softwareAllowed || value.type !== 'SoftwareApplication'),
    'CRATE_PROVENANCE_INVALID', '公开科研主体缺少已确认的类型。', 409);
  return value.type === 'SoftwareApplication'
    ? { type: value.type, ...declaredSoftware(value) }
    : { type: value.type, name: label(value.name) };
}

function declaredSoftware(value) {
  const url = label(value.url, 500);
  must(/^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[a-z0-9._~/-]*)?$/i.test(url),
    'CRATE_PROVENANCE_INVALID', '软件参考地址须为可公开分享且无凭据的 HTTPS 链接。', 409);
  return { name: label(value.name), version: label(value.version, 80), url };
}

function declaredProvenance(value) {
  if (value === undefined) return { authors: [] };
  must(value && typeof value === 'object' && !Array.isArray(value)
    && (value.authors === undefined || (Array.isArray(value.authors) && value.authors.length <= 40)),
  'CRATE_PROVENANCE_INVALID', '固定公开来源字段无效。', 409);
  const authors = (value.authors ?? []).map(person => declaredIdentity(person));
  if (value.activity === undefined) return { authors };
  const a = value.activity;
  must(a && Array.isArray(a.inputs) && a.inputs.length > 0 && a.inputs.length <= 40,
    'CRATE_PROVENANCE_INVALID', '科研活动需具有固定输入。', 409);
  return {
    authors,
    activity: {
      name: label(a.name),
      inputs: a.inputs.map(reference),
      instrument: a.instrument ? reference(a.instrument) : null,
      software: a.software ? { ...declaredSoftware(a.software), runtime: a.software.runtime === true } : null,
      agent: a.agent ? declaredIdentity(a.agent, true) : null,
    },
  };
}

export function releaseOptions(input) {
  must(input && typeof input === 'object' && !Array.isArray(input), 'CRATE_RELEASE_INVALID', '需要明确的对外发布选项。');
  const { datePublished, license = 'restricted', allowPrivate = false, mode } = input;
  const validDate = typeof datePublished === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(datePublished)
    && Number.isFinite(Date.parse(datePublished)) && new Date(datePublished).toISOString().slice(0, 10) === datePublished;
  must(validDate && mode === 'local-zip' && Object.hasOwn(LICENSES, license) && typeof allowPrivate === 'boolean',
    'CRATE_RELEASE_INVALID', '请选择有效的分享日期和许可。');
  return { datePublished, license, allowPrivate, mode };
}

function assertAllowed(privacy, policy, allowPrivate) {
  must(['public', 'private'].includes(privacy), 'CRATE_PROTECTED', '固定版本包含受限内容。', 403);
  if (policy) {
    const level = Object.hasOwn(SECURITY_LEVELS, policy.securityLevel) && SECURITY_LEVELS[policy.securityLevel];
    must(level?.defaultExport === 'allow' && !policy.confidential && policy.syncPolicy === 'normal',
      'CRATE_PROTECTED', '固定版本所属项目限制对外分享。', 403);
  }
  must(allowPrivate || privacy === 'public' && policy?.securityLevel !== 'L1',
    'CRATE_PRIVATE_CONFIRMATION_REQUIRED', '此版本包含 L1 资料。请先确认资料具备本次对外分享授权。', 403);
}

function pngMetadata(bytes) {
  must(bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'CRATE_FILE_FORMAT', '图片原件格式与扩展名不符。', 409);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    offset += size + 12;
    must(PNG.has(type) && offset <= bytes.length, 'CRATE_FILE_FORMAT', 'PNG 包含无法安全确认的附加内容。', 409);
    if (type === 'IEND' && size === 0 && offset === bytes.length) return;
  }
  throw new Fault('CRATE_FILE_FORMAT', 'PNG 原件不完整。', 409);
}

function assertPayload(bytes, extension) {
  if (extension === '.png') {
    pngMetadata(bytes);
    return;
  }
  if (extension === '.pdf') {
    const text = bytes.toString('latin1');
    must(/^%PDF-\d\.\d/.test(text) && /%%EOF\s*$/.test(text)
      && !/\/(?:EmbeddedFile|Filespec|Launch|JavaScript|Encrypt|RichMedia|OpenAction|XFA|AcroForm)\b/i.test(text.replace(/#([a-f0-9]{2})/gi, (_, char) => String.fromCharCode(Number.parseInt(char, 16)))),
    'CRATE_FILE_FORMAT', 'PDF 包含加密、活动或嵌入内容，无法打包。', 409);
    assertShareable(text);
    return;
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\u0000')) throw Error();
  } catch {
    throw new Fault('CRATE_FILE_FORMAT', '该原件须为可检查的 UTF-8 文本。', 409);
  }
  assertShareable(text);
}

function attachmentFile(lib, ref, record, asset, index, scan) {
  const name = label(asset.name);
  const extension = extname(name).toLowerCase();
  must(!SECRET_NAME.test(name) && !/[\\/]/.test(name), 'CRATE_FILE_NAME', '原件名称无法安全对外发布。', 403);
  must(Object.hasOwn(FORMATS, extension), 'CRATE_FILE_FORMAT', '所选原件格式未纳入此版本的安全导出范围。', 409);
  must(Number.isSafeInteger(asset.size) && asset.size >= 0 && asset.size <= MAX_FILE,
    'CRATE_FILE_SIZE', '单个原件超过此导出器的 32 MiB 审查限制。', 409);
  if (scan) {
    let bytes;
    try {
      bytes = readConfinedFile(lib.objectsDir, asset.hash, { code: 'SOURCE_OBJECT_UNSAFE', maxBytes: MAX_FILE });
    } catch (error) {
      const missing = error.code === 'ENOENT';
      throw new Fault(missing ? 'SOURCE_OBJECT_MISSING' : 'SOURCE_OBJECT_UNSAFE',
        missing ? '固定原件缺失。' : '固定原件路径、类型或文件句柄不安全。', 409);
    }
    must(bytes.length === asset.size && sha(bytes) === asset.hash, 'SOURCE_OBJECT_CORRUPT', '固定原件未通过 SHA-256 校验。', 409);
    assertPayload(bytes, extension);
  }
  const script = SCRIPT.has(extension);
  const directory = script ? 'code' : record.evidenceKind === 'literature' ? 'literature'
    : record.kind === 'output' || ref.role === 'documentation' ? 'reports' : 'data';
  const stem = name.slice(0, -extension.length).normalize('NFKD').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40);
  return {
    path: directory + '/' + String(index).padStart(5, '0') + '-' + (stem || 'file') + extension,
    name, description: 'Original bytes from a sealed WouldBag entry revision.',
    hash: asset.hash, sha256: asset.hash, size: asset.size, encodingFormat: FORMATS[extension], script,
  };
}

const key = ref => ref.entryId + ':' + ref.revision;

export function prepareCrate(lib, secureStorage, actor, versionId, pin, release, { scan = false } = {}) {
  owner(actor);
  must(validId(versionId) && validId(pin?.projectId) && validId(pin.workspaceId) && validId(pin.recoveryGeneration)
    && digest(pin.manifestSha256) && Number.isSafeInteger(pin.revision) && pin.revision > 0,
  'CRATE_VERSION_PIN_REQUIRED', '请重新打开封存版本并核对资料库身份。', 428);
  must(pin.workspaceId === lib.setting('workspaceId') && pin.recoveryGeneration === lib.setting('recoveryGeneration'),
    'CRATE_WORKSPACE_CHANGED', '资料库身份或恢复代次变化。', 409);
  const base = lib.research.base(actor, versionId);
  must(base.state === 'sealed' && base.manifest && !base.deletedAt, 'CRATE_VERSION_NOT_SEALED', '只能导出在用的已封存版本。', 409);
  must(base.projectId === pin.projectId && base.revision === pin.revision
    && base.manifestHash === pin.manifestSha256 && base.manifest.workspaceId === pin.workspaceId,
    'CRATE_VERSION_CHANGED', '封存版本或其校验值已变化。', 409);
  const stage = lib.research.stage(actor, base.stageId);
  must(!stage.deletedAt && stage.projectId === base.projectId, 'CRATE_STAGE_WITHDRAWN', '封存版本所属阶段不可用。', 409);
  const { projectPolicies } = secureStorage.getPolicy();
  const project = lib.get(actor, base.projectId);
  assertAllowed(project.privacy, projectPolicies[project.id], release.allowPrivate);

  // VersionMetadata checks the canonical tables against the manifest and resolves both historical and current ACLs.
  const v = lib.research.versionMetadata(actor, versionId);
  const version = { id: v.id, projectId: v.projectId, stageId: v.stageId, revision: v.revision,
    name: label(v.name), sealedAt: v.sealedAt, manifestSha256: v.manifestHash };
  must(typeof v.sealedAt === 'string' && Number.isFinite(Date.parse(v.sealedAt)),
    'CRATE_METADATA_INVALID', '封存时间记录无效。', 409);
  const protectedRecord = lib.db.prepare('SELECT 1 FROM secure_storage_files WHERE workspace_id=? AND record_id=? AND (security_level NOT IN (\'L0\',\'L1\') OR encrypted<>0 OR quarantined<>0 OR hide_metadata<>0 OR export_policy<>\'allow\') LIMIT 1');
  const protectedAsset = lib.db.prepare('SELECT 1 FROM secure_storage_files WHERE workspace_id=? AND ciphertext_sha256=? LIMIT 1');
  const assetRow = lib.db.prepare('SELECT hash,size,name FROM assets WHERE hash=?');
  const records = new Map();
  let bytes = 0;
  let fileNumber = 0;
  for (const [section, refs] of [['member', v.members], ['input', v.inputs]]) {
    for (const ref of refs) {
      must(validId(ref.entryId) && digest(ref.recordHash) && Array.isArray(ref.assetHashes) && ref.assetHashes.every(digest),
        'CRATE_REFERENCE_INCOMPLETE', '封存记录缺少固定修订与哈希。', 409);
      const existing = records.get(key(ref));
      if (existing) {
        if (section === 'input') existing.input = true;
        continue;
      }
      const r = lib.research.checkedMetadata(actor, ref);
      const current = lib.get(actor, ref.entryId);
      assertAllowed(r.privacy, null, release.allowPrivate);
      assertAllowed(current.privacy, null, release.allowPrivate);
      for (const id of new Set([...r.projectIds, ...current.projectIds])) {
        const linked = lib.get(actor, id);
        must(!linked.deletedAt, 'CRATE_PROTECTED', '关联项目已撤回。', 403);
        assertAllowed(linked.privacy, projectPolicies[id], release.allowPrivate);
      }
      must(!protectedRecord.get(pin.workspaceId, ref.entryId), 'CRATE_PROTECTED', '固定版本包含安全存储保护的条目。', 403);
      must(!r.provenance?.folderArchive && (r.assets.length || (!r.provenance?.localOriginal && !r.provenance?.missingOriginal)),
        'SOURCE_OBJECT_MISSING', '固定条目含未纳入封存对象清单的原件。', 409);
      const { authors, activity } = declaredProvenance(r.provenance?.roCrate);
      const record = {
        ...reference(ref), input: section === 'input', title: label(r.title), recordHash: ref.recordHash,
        credit: r.author ? label(r.author, 1000) : null, authors, activity,
        literature: r.evidenceKind === 'literature',
        doi: /^10\.\d{4,9}\/[-._;()/:A-Z0-9]+$/i.test(r.doi) ? 'https://doi.org/' + r.doi : null,
        sources: [...new Map(r.sources.filter(s => validId(s.id)).map(s => {
          const source = { entryId: s.id, revision: s.revision };
          return [key(source), source];
        })).values()],
        files: [],
      };
      for (const hash of ref.assetHashes) {
        must(!protectedAsset.get(pin.workspaceId, hash), 'CRATE_PROTECTED', '固定版本包含安全存储对象。', 403);
        const asset = assetRow.get(hash);
        must(asset, 'SOURCE_OBJECT_MISSING', '固定原件索引缺失。', 409);
        bytes += asset.size;
        must(bytes <= MAX_PAYLOAD, 'CRATE_SIZE_LIMIT', '固定原件总量超过 256 MiB 审查限制。', 409);
        record.files.push(attachmentFile(lib, ref, r, asset, ++fileNumber, scan));
      }
      if (!record.files.length && r.body && ['note', 'knowledge', 'output'].includes(r.kind)) {
        assertShareable(r.body);
        const size = Buffer.byteLength(r.body);
        bytes += size;
        must(bytes <= MAX_PAYLOAD, 'CRATE_SIZE_LIMIT', '文件总量超过 256 MiB 审查限制。', 409);
        record.files.push({
          path: 'reports/' + String(++fileNumber).padStart(5, '0') + '-entry.txt',
          name: record.title, description: 'UTF-8 text rendered from the fixed entry body.',
          text: r.body, size, sha256: sha(r.body), encodingFormat: 'text/plain',
        });
      }
      records.set(key(ref), record);
    }
  }
  for (const record of records.values()) {
    const activity = record.activity;
    if (!activity) continue;
    const inputKeys = activity.inputs.map(key);
    must(record.files.length && new Set(inputKeys).size === inputKeys.length
      && inputKeys.every(input => input !== key(record) && records.has(input))
      && (!activity.instrument || records.get(key(activity.instrument))?.files.some(file => file.script)),
    'CRATE_PROVENANCE_INVALID', '科研活动的输入、结果或脚本未在固定清单中。', 409);
  }
  const crate = buildCrate(version, [...records.values()], release);
  return { ...crate, version, projectId: v.projectId };
}
