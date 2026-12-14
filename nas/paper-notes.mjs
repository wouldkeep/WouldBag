import { must, owner, rank } from './core.mjs';

const replyId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const blockPattern = /<!-- wouldbag-paper-reply:([a-f0-9-]{36}) -->\n[\s\S]*?\n<!-- \/wouldbag-paper-reply:\1 -->/gi;
const noteOrigin = 'paper-ai-note-v1';

function findNote(lib, actor, sourceId) {
  const row = lib.db.prepare(`SELECT id FROM entries WHERE kind='note' AND
    json_extract(record,'$.provenance.paperNote.format')=? AND json_extract(record,'$.provenance.paperNote.sourceId')=?
    ORDER BY deleted, rowid LIMIT 1`).get(noteOrigin, sourceId);
  return row ? lib.get(actor, row.id) : null;
}

function summary(record) {
  return record ? {id:record.id,revision:record.revision,deletedAt:record.deletedAt??null,
    preferred:record.provenance.paperNote.preferred===true} : null;
}

function text(value, max, label) {
  must(typeof value==='string'&&value.trim()&&value.length<=max,'INVALID_PAPER_REPLY',`${label}格式无效或超过长度限制。`);
  return value.trim().replace(/<!--\s*\/?wouldbag-paper-reply:/gi, '&lt;!-- wouldbag-paper-reply:');
}

function block(reply) {
  const question=reply.question.replace(/\s+/g,' ');
  const selection=reply.selection.split(/\r?\n/).map(line=>'> '+line).join('\n');
  return `<!-- wouldbag-paper-reply:${reply.id} -->\n\n## ${question}\n\n原论文修订 ${reply.revision} · 第 ${reply.page} 页\n\n${selection}\n\n${reply.answer}\n\n<!-- /wouldbag-paper-reply:${reply.id} -->`;
}

export function paperNoteInfo(lib, actor, sourceId) {
  owner(actor);
  lib.get(actor, sourceId);
  return {note:summary(findNote(lib, actor, sourceId))};
}

// Called through the entry mutation transaction. A reopened tab or a retry targets the same note.
export function savePaperNote(lib, actor, sourceId, input) {
  owner(actor);
  must(input&&typeof input==='object'&&!Array.isArray(input),'INVALID_PAPER_REPLY','请求须为对象。');
  const source=lib.get(actor, sourceId);
  must(!source.deletedAt&&!source.provenance?.paperNote,'INVALID_PAPER_SOURCE','请从在用的原论文进入。',409);
  const previous=findNote(lib, actor, sourceId);
  must(!previous?.deletedAt,'PAPER_NOTE_TRASHED','论文笔记在回收站，请恢复后再保存。',409);

  if(input.mode==='prefer') {
    must(previous&&typeof input.preferred==='boolean','PAPER_NOTE_MISSING','没有可设为阅读入口的论文笔记。',409);
    if(summary(previous).preferred===input.preferred)return {note:summary(previous)};
    const provenance={...previous.provenance,paperNote:{...previous.provenance.paperNote,preferred:input.preferred}};
    return {note:summary(lib.edit(actor,previous.id,previous.revision,{provenance}).record)};
  }
  must(input.mode==='merge'&&Array.isArray(input.replies)&&input.replies.length>0&&input.replies.length<=10,
    'INVALID_PAPER_REPLY','每次可保存 1 至 10 条回复。');
  const assets=new Set(previous?.assets??[]), references=new Map((previous?.sources??[]).map(ref=>[JSON.stringify(ref),ref]));
  const pages=new Map((previous?.provenance.paperNote.pages??[]).map(page=>[JSON.stringify(page),page]));
  const replyBlocks=new Map();
  let privacy=rank[previous?.privacy]>rank.private?previous.privacy:'private';
  if(rank[source.privacy]>rank[privacy])privacy=source.privacy;
  for(const reply of input.replies){
    must(reply&&typeof reply.id==='string'&&replyId.test(reply.id)&&!replyBlocks.has(reply.id)&&
      Number.isSafeInteger(reply.revision)&&reply.revision>0&&Number.isSafeInteger(reply.page)&&reply.page>0&&reply.page<=100000&&
      typeof reply.asset==='string'&&/^[a-f0-9]{64}$/.test(reply.asset),'INVALID_PAPER_REPLY','回复缺少有效的原论文版本或页码。');
    const fixed=lib.get(actor,sourceId,reply.revision);
    must(fixed.assets.includes(reply.asset),'INVALID_PAPER_SOURCE','引用的 PDF 不属于该论文修订。',409);
    const asset=lib.assetMetadata(actor,reply.asset);
    must(asset.mime==='application/pdf'||/\.pdf$/i.test(asset.name),'INVALID_PAPER_SOURCE','请引用 PDF 原件。',409);
    if(rank[fixed.privacy]>rank[privacy])privacy=fixed.privacy;
    assets.add(reply.asset);
    const ref={id:sourceId,revision:reply.revision,page:null,paragraph:null};
    references.set(JSON.stringify(ref),ref);
    const page={revision:reply.revision,asset:reply.asset,page:reply.page};
    pages.set(JSON.stringify(page),page);
    replyBlocks.set(reply.id,block({...reply,question:text(reply.question,1200,'问题'),
      selection:text(reply.selection,2500,'原文选段'),answer:text(reply.answer,12000,'回复')}));
  }
  const body=(previous?.body??'').replace(blockPattern,(match,id)=>{
    if(!replyBlocks.has(id))return match;
    const replacement=replyBlocks.get(id);
    replyBlocks.delete(id);
    return replacement;
  });
  const merged=[body,...replyBlocks.values()].filter(Boolean).join('\n\n');
  const patch={body:merged,assets:[...assets],sources:[...references.values()],privacy,
    projectIds:[...new Set([...(previous?.projectIds??[]),...source.projectIds])],
    provenance:{...previous?.provenance,paperNote:{format:noteOrigin,sourceId,pages:[...pages.values()],preferred:summary(previous)?.preferred??false}}};
  if(previous&&Object.keys(patch).every(field=>JSON.stringify(patch[field])===JSON.stringify(previous[field])))return {note:summary(previous)};
  const record=previous ? lib.edit(actor,previous.id,previous.revision,patch).record :
    lib.create(actor,{...patch,title:`${source.title.slice(0,228)} · AI 阅读笔记`,kind:'note',type:'note'});
  return {note:summary(record)};
}
