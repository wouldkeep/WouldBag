import { must, now, owner } from './core.mjs';

export const researchCardTemplates = {
  literature: ['DOI','首次在线日期','研究问题','方法','主要结果','样本规模','评价标准'],
  conditions: ['研究对象','分组','变量定义','样本来源','自变量','因变量','观测条件','输入设置','输出指标','处理方法','记录周期','环境条件','原始输入','处理版本','结果版本'],
  conclusion: ['结论','成立条件','适用范围','限制','反例'],
  media: ['获取方式','审校状态','质量','失败续接'],
};
const states = ['candidate','checked','conflict','missing-fulltext','unknown','not-applicable'];

function text(value, max, label) {
  must(typeof value === 'string' && value.length <= max, 'INVALID_RESEARCH_CARD', '无效字段 ' + label);
  return value.trim();
}

function refKey(ref) {
  return JSON.stringify([ref.id, ref.revision, ref.asset ?? null, ref.page ?? null, ref.locator]);
}

function sourceReference(lib, actor, input, checkedAssets) {
  must(input && input.type === 'entry' && typeof input.id === 'string' &&
    Number.isSafeInteger(input.revision) && input.revision > 0, 'INVALID_RESEARCH_REFERENCE', '使用固定资料修订');
  const record = lib.get(actor, input.id, input.revision);
  const head = lib.get(actor, input.id);
  must(!head.deletedAt && !record.deletedAt, 'SOURCE_WITHDRAWN', '来源已回收，先处理来源');
  const ref = { type: 'entry', id: record.id, revision: record.revision,
    locator: text(input.locator ?? '', 1000, '来源位置') };
  if (input.asset != null) {
    must(record.assets.includes(input.asset), 'INVALID_RESEARCH_ASSET', '附件须属于固定修订');
    if (!checkedAssets.has(input.asset)) checkedAssets.set(input.asset, lib.asset(actor, input.asset).mime);
    ref.asset = input.asset;
    if (input.page != null) {
      must(Number.isSafeInteger(input.page) && input.page > 0 && checkedAssets.get(input.asset) === 'application/pdf',
        'INVALID_PAGE', '页码须指向固定 PDF 原件');
      ref.page = input.page;
    }
  }
  must(input.page == null || ref.page, 'INVALID_PAGE', '页码缺少 PDF 原件');
  return ref;
}

export function readResearchCards(lib, actor, id, revision) {
  owner(actor);
  const record = lib.get(actor, id, revision);
  return { entryId: record.id, revision: record.revision, cards: (record.provenance.researchCards ?? []).map(card => ({
    ...card, sourceUpdates: card.fields.flatMap(field => field.references.map(reference => {
      try {
        const head = lib.get(actor, reference.id);
        const expected = reference.id === record.id ? record.revision : reference.revision;
        return head.revision === expected && !head.deletedAt ? null : { field: field.label, ...reference,
          currentRevision: head.revision, state: head.deletedAt ? 'withdrawn' : 'updated' };
      } catch (error) {
        if (error.status !== 404) throw error;
        return { field: field.label, ...reference, state: 'unavailable' };
      }
    }).filter(Boolean)),
  })) };
}

export function saveResearchCard(lib, actor, id, input) {
  owner(actor);
  const record = lib.get(actor, id);
  must(record.kind !== 'idea' && !record.deletedAt, 'INVALID_RESEARCH_ENTRY', '请选择在用项目资料、笔记或成果');
  must(Number.isSafeInteger(input?.baseRevision) && input.baseRevision > 0, 'PRECONDITION_REQUIRED', '请输入当前修订', 428);
  const card = input.card;
  must(card && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(card.id) && Object.hasOwn(researchCardTemplates, card.template),
    'INVALID_RESEARCH_CARD', '请选择证据模板及稳定编号');
  must(Array.isArray(card.fields) && card.fields.length > 0 && card.fields.length <= 40,
    'INVALID_RESEARCH_CARD', '每个结构化记录须有 1–40 个字段');
  const allowed = researchCardTemplates[card.template];
  const previous = record.provenance.researchCards ?? [];
  const prior = previous.find(item => item.id === card.id);
  must(!prior || prior.template === card.template, 'RESEARCH_CARD_TEMPLATE_CHANGED', '请为新模板使用不同编号', 409);
  must(input.confirmed === true || !prior?.fields.some(field => field.status === 'checked'),
    'RESEARCH_REVIEW_REQUIRED', '已有核对值，请用另一个编号保存候选，或经人工复核后更新', 409);
  const checkedAssets = new Map();
  const fields = card.fields.map(field => {
    must(field && allowed.includes(field.label) && states.includes(field.status),
      'INVALID_RESEARCH_CARD', '字段或证据状态与模板不符');
    const refs = field.references ?? [];
    must(Array.isArray(refs) && refs.length <= 8, 'INVALID_RESEARCH_REFERENCE', '每个字段最多八个固定来源');
    const references = refs.map(ref => sourceReference(lib, actor, ref, checkedAssets));
    const value = text(field.value ?? '', 2400, field.label);
    if (field.status === 'checked') {
      must(input.confirmed === true && value && references.length, 'RESEARCH_REVIEW_REQUIRED', '核对值须由用户确认并附固定来源', 409);
      if (card.template === 'literature') must(references.some(ref => ref.asset && ref.page && ref.locator),
        'RESEARCH_PDF_REFERENCE_REQUIRED', '文献核对值须固定 PDF 修订、页码及位置');
    }
    if (field.status === 'conflict') must(new Set(references.map(refKey)).size > 1,
      'RESEARCH_CONFLICT_REFERENCES', '冲突字段须记录双方来源');
    return { label: field.label, value, unit: text(field.unit ?? '', 100, '原单位'),
      status: field.status, references, note: text(field.note ?? '', 2000, '说明') };
  });
  must(new Set(fields.map(field => field.label)).size === fields.length, 'INVALID_RESEARCH_CARD', '同一字段请只登记一次');
  const normalized = { id: card.id, template: card.template, title: text(card.title ?? '', 240, '名称'),
    fields, lastReviewedAt: input.confirmed === true ? now() : prior?.lastReviewedAt ?? null };
  const old = previous.filter(item => item.id !== card.id);
  must(old.length < 20, 'RESEARCH_CARD_LIMIT', '每个条目最多 20 条结构化记录');
  const sources = new Map(record.sources.map(source => [JSON.stringify([source.id,source.revision]), source]));
  for (const { references } of fields) for (const ref of references) if (ref.id !== id) {
    const key = JSON.stringify([ref.id,ref.revision]);
    if (!sources.has(key)) sources.set(key,{ id: ref.id, revision: ref.revision });
  }
  return lib.edit(actor,id,input.baseRevision,{ provenance: { ...record.provenance, researchCards: [...old, normalized] },
    sources: [...sources.values()] });
}
