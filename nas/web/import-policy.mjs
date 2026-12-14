// Byte deduplication and import context are separate decisions.
export function importContext(value = {}) {
  return JSON.stringify({
    projectIds: [...new Set(value.projectIds || [])].sort(),
    purpose: String(value.provenance?.importPurpose || '').trim()
  });
}
export function sameImportContext(record, input) {
  return !!record && importContext(record) === importContext(input);
}
export function importFailure(error, { safetyValidated = false } = {}) {
  const code = String(error?.code || 'EXTRACTION_FAILED');
  // Rejected containers, encryption and unsafe paths are never "successful extraction".
  const rejected = /^(?:IMPORT_SAFETY_REJECTED|BAD_ZIP|ZIP_|ENCRYPTED_ZIP|XML_DTD|DOCX_(?:MACRO|ENCRYPTED|TYPE)|EPUB_(?:DRM|REMOTE|PATH|TYPE)|PDF_(?:ENCRYPTED|XFA|TYPE)|BINARY_TEXT|UNSUPPORTED_FORMAT|EMPTY_FILE|FILE_LIMIT|ABORTED|DATA_IMPORT_)/.test(code)
    || code === 'IMPORT_SAFETY_UNVERIFIED' && !safetyValidated;
  return { rejected, code, reason: String(error?.message || '正文提取失败').slice(0, 2000) };
}
export function extractionProvenance(failure, dataPreview) {
  if (dataPreview?.originalOnly) return { parseStatus: 'original_only', dataPreview };
  return { parseStatus: failure ? 'not_extracted' : 'parsed', parseFailure: failure?.reason || null,
    parseFailureCode: failure?.code || null, extractionState: failure ? 'pending' : dataPreview?.truncated ? 'partial' : 'complete',
    ...(dataPreview ? { dataPreview } : {}) };
}
