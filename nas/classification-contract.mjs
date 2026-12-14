import {createHash} from 'node:crypto';

export const FIELDS = Object.freeze(['documentRole', 'topicIds', 'tagIds']);
export const LIMITS = Object.freeze({requestBytes: 131072, bodyBytes: 1000000, termsPerField: 20});
export class ClassificationFault extends Error {
  constructor(code, status = 409) { super(code); this.name = 'ClassificationFault'; this.code = code; this.status = status; }
}
export function need(ok, code, status = 409) { if (!ok) throw new ClassificationFault(code, status); }
export function plain(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)); }
export function strict(v, keys, required = keys) {
  need(plain(v), 'INVALID_OBJECT', 400);
  need(Object.keys(v).every(k => keys.includes(k)), 'UNKNOWN_FIELD', 400);
  need(required.every(k => Object.hasOwn(v, k)), 'PRECONDITION_REQUIRED', 428);
}
export const string = (v, max = 240) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
export const integer = v => Number.isSafeInteger(v) && v >= 0;
export const digest = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
export function canonical(v) {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') { need(Number.isFinite(v), 'NONFINITE_JSON', 400); return JSON.stringify(v); }
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  need(plain(v), 'INVALID_JSON_VALUE', 400);
  return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
export const hash = v => createHash('sha256').update(typeof v === 'string' ? v : canonical(v), 'utf8').digest('hex');
export const clone = v => JSON.parse(canonical(v));
export function bounded(v) { need(Buffer.byteLength(canonical(v)) <= LIMITS.requestBytes, 'REQUEST_TOO_LARGE', 413); }
export function fieldValue(field, value) {
  need(FIELDS.includes(field), 'FIELD_FORBIDDEN', 400);
  if (field === 'documentRole') need(value === null || string(value, 80), 'INVALID_VALUE', 400);
  else need(Array.isArray(value) && value.length <= LIMITS.termsPerField && value.every(v => string(v, 80)) && new Set(value).size === value.length, 'INVALID_VALUE', 400);
}
export const CONTEXT_KEYS = ['contractVersion', 'workspaceId', 'restoreGeneration', 'recordId', 'baseRevision', 'recordHash', 'content', 'taxonomy', 'taxonomyRevision', 'allowlistVersion', 'baseClassificationRevision', 'expectedLockRevision'];
export function context(request, extra = [], requiredExtra = extra) {
  bounded(request); strict(request, [...CONTEXT_KEYS, ...extra], [...CONTEXT_KEYS, ...requiredExtra]);
  need(request.contractVersion === 1 && request.allowlistVersion === 1, 'UNSUPPORTED_CONTRACT', 400);
  for (const k of ['workspaceId', 'restoreGeneration', 'recordId']) need(string(request[k]), 'INVALID_PRECONDITION', 400);
  for (const k of ['baseRevision', 'taxonomyRevision', 'baseClassificationRevision', 'expectedLockRevision']) need(integer(request[k]), 'INVALID_PRECONDITION', 400);
  need(request.baseRevision > 0 && digest(request.recordHash), 'INVALID_PRECONDITION', 400);
  strict(request.content, ['bodySha256', 'assetHashes', 'extractionVersion', 'modelInputSha256']);
  need(digest(request.content.bodySha256) && digest(request.content.modelInputSha256) && string(request.content.extractionVersion), 'INVALID_CONTENT_PIN', 400);
  need(Array.isArray(request.content.assetHashes) && request.content.assetHashes.length <= 100 && request.content.assetHashes.every(digest), 'INVALID_CONTENT_PIN', 400);
  if (request.taxonomy !== null) {
    strict(request.taxonomy, ['id', 'version', 'sha256']);
    need(string(request.taxonomy.id, 80) && integer(request.taxonomy.version) && request.taxonomy.version > 0 && digest(request.taxonomy.sha256), 'INVALID_TAXONOMY', 400);
  }
}
export function pin(request) { return Object.fromEntries(CONTEXT_KEYS.map(k => [k, clone(request[k])])); }
export function suggestions(list) {
  need(Array.isArray(list) && list.length > 0 && list.length <= FIELDS.length, 'INVALID_SUGGESTIONS', 400);
  const seen = new Set();
  for (const s of list) {
    strict(s, ['field', 'value', 'status', 'reason', 'evidence'], ['field', 'value', 'status', 'reason']);
    need(FIELDS.includes(s.field) && !seen.has(s.field), 'FIELD_FORBIDDEN', 400); seen.add(s.field);
    need(['suggested', 'deferred'].includes(s.status) && string(s.reason, 2000), 'INVALID_SUGGESTION', 400);
    if (s.status === 'deferred') need(s.value === null, 'DEFERRED_VALUE_FORBIDDEN', 400);
    else fieldValue(s.field, s.value);
    if (s.evidence !== undefined) {
      strict(s.evidence, ['bodySha256', 'quote']);
      need(digest(s.evidence.bodySha256) && string(s.evidence.quote, 2000), 'INVALID_EVIDENCE', 400);
    }
  }
}
export function decisions(list, proposed) {
  need(Array.isArray(list) && list.length === proposed.length, 'INCOMPLETE_DECISIONS', 400);
  const seen = new Set();
  for (const d of list) {
    strict(d, ['field', 'decision', 'value', 'reason'], ['field', 'decision']);
    need(FIELDS.includes(d.field) && !seen.has(d.field) && proposed.some(s => s.field === d.field), 'FIELD_FORBIDDEN', 400); seen.add(d.field);
    need(['accept', 'reject', 'defer', 'correct'].includes(d.decision), 'INVALID_DECISION', 400);
    if (d.decision === 'correct') { need(Object.hasOwn(d, 'value') && string(d.reason, 2000), 'CORRECTION_REASON_REQUIRED', 400); fieldValue(d.field, d.value); }
    else need(!Object.hasOwn(d, 'value'), 'UNEXPECTED_VALUE', 400);
    if (d.reason !== undefined) need(string(d.reason, 2000), 'INVALID_REASON', 400);
  }
}
export function taxonomy(definition) {
  strict(definition, ['id', 'version', 'terms']);
  need(string(definition.id, 80) && integer(definition.version) && definition.version > 0 && Array.isArray(definition.terms) && definition.terms.length > 0 && definition.terms.length <= 1000, 'INVALID_TAXONOMY', 400);
  const seen = new Set();
  for (const term of definition.terms) {
    strict(term, ['id', 'label', 'fields']);
    need(string(term.id, 80) && string(term.label) && !seen.has(term.id), 'INVALID_TERM', 400); seen.add(term.id);
    need(Array.isArray(term.fields) && term.fields.length > 0 && term.fields.every(f => FIELDS.includes(f)) && new Set(term.fields).size === term.fields.length, 'INVALID_TERM', 400);
  }
  return {...clone(definition), sha256: hash(definition)};
}
export function validateTerm(definition, field, value) {
  fieldValue(field, value);
  for (const id of field === 'documentRole' ? (value === null ? [] : [value]) : value) need(definition.terms.some(t => t.id === id && t.fields.includes(field)), 'UNKNOWN_TERM', 422);
}
