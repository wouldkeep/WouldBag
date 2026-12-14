// Fetch complete metadata before presenting totals or allowing a member selection.
// Each page remains bounded; no partial result is returned after a failed scan.
function incomplete(message) {
  const error = Error(message); error.status = 409; error.code = 'INCOMPLETE_LIST'; return error;
}
export async function allEntries(request, path = '/entries', { pageSize = 500, onProgress = () => {}, retries = 2 } = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) throw incomplete('分页数量无效');
  const [pathname, search = ''] = path.split('?'), filters = new URLSearchParams(search);
  filters.delete('offset'); filters.delete('snapshot'); filters.set('limit', String(pageSize));
  for (let attempt = 0; ; attempt++) {
    let offset = 0, snapshot, total, records = [], seen = new Set();
    try {
      while (true) {
        const params = new URLSearchParams(filters); params.set('offset', String(offset));
        if (snapshot !== undefined) params.set('snapshot', snapshot);
        const page = await request(pathname + '?' + params);
        if (!Array.isArray(page?.records)) throw incomplete('列表响应无效，尚未读取完整内容');
        // Older servers returned at most 500 with no continuation information.
        if (page.total === undefined) {
          if (offset || page.records.length >= 500) throw incomplete('服务未提供完整分页，请升级资料库服务后重试');
          return { ...page, total: page.records.length, complete: true };
        }
        if (!Number.isSafeInteger(page.total) || page.total < 0 || page.offset !== offset || !Number.isInteger(page.limit) || page.limit < 1 || page.limit > 500 || page.records.length > page.limit || typeof page.snapshot !== 'string' || typeof page.hasMore !== 'boolean') throw incomplete('列表分页信息无效，请重试');
        if (snapshot === undefined) { snapshot = page.snapshot; total = page.total; }
        if (snapshot !== page.snapshot || total !== page.total) throw incomplete('列表分页不一致，请重新读取');
        for (const record of page.records) {
          if (!record?.id || seen.has(record.id)) throw incomplete('列表分页出现重复或无效条目，请重新读取');
          seen.add(record.id); records.push(record);
        }
        if (records.length > total) throw incomplete('列表数量不一致，请重新读取');
        onProgress({ loaded: records.length, total });
        if (!page.hasMore) {
          if (page.nextOffset !== null || records.length !== total) throw incomplete('列表尚未完整读取，请重试');
          return { records, total, snapshot, complete: true };
        }
        if (!page.records.length || page.nextOffset !== offset + page.records.length || page.nextOffset >= total) throw incomplete('列表继续位置无效，请重试');
        offset = page.nextOffset;
      }
    } catch (error) {
      if (error.code === 'SEARCH_CHANGED' && attempt < retries) continue;
      throw error;
    }
  }
}
