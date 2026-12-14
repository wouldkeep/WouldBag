// Cached material is scoped by ClientStore to a NAS instance and account.
export function canUseCachedRead(error) {
  return !error?.status || error.status >= 500;
}

// A tagged operational note can be updated by its owner device while the latest revision is open.
// Navigation and edits invalidate the reader identity, including during an in-flight request.
export function followStatusNote({ record, pinned, current, visible, latest, reopen, later = fn => setTimeout(fn, 12000) }) {
  if (pinned || record.kind !== 'note' || record.deletedAt || !record.tags?.includes('实时状态')) return;
  async function poll() {
    if (!current()) return;
    if (visible()) {
      let changed = false;
      try {
        const result = await latest();
        changed = result.id === record.id && (result.revision > record.revision || result.deletedAt);
      } catch (error) {
        // The normal reader handles a revoked or removed item without using an old cached copy.
        changed = [401, 403, 404].includes(error.status);
      }
      if (changed && current() && visible()) {
        await reopen();
        return;
      }
    }
    if (current()) later(poll);
  }
  later(poll);
}

export async function readRecord({ id, revision, store, records = [], cacheOnly, fetchRecord }) {
  const key = id + (revision ? '@' + revision : '');
  if (!cacheOnly) {
    try {
      const record = await fetchRecord();
      await store.put('record', key, record);
      return { record, fromCache: false };
    } catch (error) {
      // A denied online read must not silently turn into an authorized read.
      if (!canUseCachedRead(error)) throw error;
    }
  }
  const matches = r => r?.id === id && typeof r.body === 'string' && (!revision || r.revision === revision);
  let record = await store.get('record', key);
  if (revision && !matches(record)) record = await store.get('record', id);
  for (const candidate of records) {
    if (matches(candidate) && (!matches(record) || candidate.revision > record.revision)) record = candidate;
  }
  if (!matches(record)) throw Error('此版本尚未下载；连接并登录 NAS 后再打开');
  return { record, fromCache: true };
}

export function matchesCachedRecord(record, { q = '', kind = '', projectId = '' }) {
  if (kind === 'trash' ? !record.deletedAt : !!record.deletedAt) return false;
  if (kind && kind !== 'trash' && record.kind !== kind) return false;
  if (projectId && record.id !== projectId && !(record.projectIds || []).includes(projectId)) return false;
  const fold = text => String(text || '').normalize('NFKC').toLowerCase();
  const words = fold(q).trim().split(/\s+/).filter(Boolean);
  const text = fold([record.title, record.body, record.snippet, record.note, record.doi, record.provenance?.originalName,
    ...(record.tags || []), ...(record.attachmentNames || [])].join('\n'));
  return words.every(word => text.includes(word));
}

export function mergeCachedRecords({ exact = [], broader = [], downloaded = [] }, query) {
  const exactRevisions = new Map(exact.map(record => [record.id, record.revision]));
  const latest = new Map();
  const include = record => {
    const previous = latest.get(record.id);
    if (!previous || record.revision > previous.revision) latest.set(record.id, record);
    else if (record.revision === previous.revision) latest.set(record.id, { ...record, ...previous });
  };
  for (const record of exact) include(record);
  for (const records of broader) for (const record of records) include(record);
  for (const { id, value } of downloaded) {
    // Keys ending in @revision are pinned historical reads.
    if (id === value.id) include(value);
  }
  return [...latest.values()].filter(record => {
    // A cached search summary need not contain the original matched text.
    const q = exactRevisions.get(record.id) === record.revision ? '' : query.q;
    return matchesCachedRecord(record, { ...query, q });
  });
}

export function paragraphsForRecord(body) {
  // Match the server's version-bound paragraph validation, including CRLF input.
  return String(body || '').split(/\n\s*\n/).filter(Boolean).map((text, index) => ({ index: index + 1, text: text.trim() }));
}

export function referenceForParagraph(record, value, paragraphs) {
  const raw = String(value ?? '').trim();
  if (!raw) return { id: record.id, revision: record.revision };
  const paragraph = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(paragraph) || !paragraphs.some(p => p.index === paragraph)) {
    throw Error('请输入 1 到 ' + paragraphs.length + ' 之间的段落编号，或留空引用整篇');
  }
  return { id: record.id, revision: record.revision, paragraph };
}
