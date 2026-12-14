import { must, now, owner } from './core.mjs';

const time = /^(?:(\d{2,}):)?(\d{2}):(\d{2})[.,](\d{3})$/;
const timing = /^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/;

function milliseconds(value) {
  const match = time.exec(value);
  must(match && Number(match[2]) < 60 && Number(match[3]) < 60, 'INVALID_CAPTION_TIMESTAMP', '字幕时间无效');
  const [, hours, minutes, seconds, ms] = match;
  const total = ((Number(hours ?? 0) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000 + Number(ms);
  must(Number.isSafeInteger(total), 'INVALID_CAPTION_TIMESTAMP', '字幕时间超出范围');
  return total;
}

export function parseCaptions(source) {
  must(typeof source === 'string' && source.length && source.length <= 2000000, 'INVALID_CAPTIONS', '字幕须为 2 MiB 以内的文本');
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n\n');
  const cues = [];
  for (const block of lines.map(line => line.trim()).filter(Boolean)) {
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(block)) continue;
    const rows = block.split('\n');
    const index = timing.test(rows[0]) ? 0 : 1;
    const match = timing.exec(rows[index] ?? '');
    must(match, 'INVALID_CAPTION_CUE', '无法读取字幕段 ' + (cues.length+1));
    const startMs = milliseconds(match[1]), endMs = milliseconds(match[2]);
    must(endMs > startMs && (cues.length===0 || startMs >= cues.at(-1).startMs),
      'INVALID_CAPTION_ORDER', '字幕结束时间或起始顺序无效');
    const text = rows.slice(index+1).join('\n').trim();
    must(text, 'INVALID_CAPTION_CUE', '字幕段缺少文本');
    cues.push({ index: cues.length + 1, startMs, endMs, text });
  }
  must(cues.length > 0 && cues.length <= 20000, 'INVALID_CAPTIONS', '字幕段数量无效');
  return cues;
}

export function associateCaptions(lib, actor, id, body) {
  owner(actor);
  const record = lib.get(actor,id);
  must(record.kind === 'resource' && !record.deletedAt, 'MEDIA_ENTRY_REQUIRED', '请选择在用音视频资料');
  must(Number.isSafeInteger(body?.baseRevision) && body.baseRevision > 0, 'PRECONDITION_REQUIRED', '需要当前修订', 428);
  const media = lib.assetMetadata(actor,body.mediaHash);
  must(record.assets.includes(media.hash) && (/^(audio|video)\//.test(media.mime) ||
    /\.(?:mp3|wav|m4a|mp4|webm|mov|mkv)$/i.test(media.name)), 'MEDIA_ASSET_REQUIRED', '原件须为此资料的音视频文件');
  const source = lib.get(actor,body.captionId,body.captionRevision);
  must(source.id !== id && !source.deletedAt && !lib.get(actor,source.id).deletedAt &&
    source.revision === body.captionRevision && source.assets.includes(body.captionHash),
  'MEDIA_CAPTION_REFERENCE', '请选择当前可读的固定字幕修订');
  const caption = lib.assetMetadata(actor,body.captionHash);
  must(/\.(?:srt|vtt)$/i.test(caption.name) && caption.size <= 2 * 1024 * 1024,
    'INVALID_CAPTIONS', '请选择 2 MiB 以内的 SRT 或 WebVTT 原件');
  must(['provided','exported','reviewed'].includes(body.acquisition) &&
    typeof body.quality === 'string' && body.quality.length > 0 && body.quality.length <= 1000,
  'INVALID_CAPTION_SOURCE', '登记字幕的获取方式与质量');
  const cues = parseCaptions(new TextDecoder('utf-8',{fatal:true}).decode(lib.asset(actor,caption.hash).bytes));
  const association = { mediaHash: media.hash, caption: { id: source.id, revision: source.revision, asset: caption.hash },
    acquisition: body.acquisition, quality: body.quality, cueCount: cues.length, verifiedAt: now() };
  const sources = record.sources.some(row => row.id===source.id && row.revision===source.revision) ? record.sources :
    [...record.sources,{id:source.id,revision:source.revision}];
  const saved = lib.edit(actor,id,body.baseRevision,{sources,provenance:{...record.provenance,mediaCaptions:association}});
  if (saved.status !== 200) return saved;
  return { entryId:id, revision:saved.record.revision, association };
}

export function mediaCues(lib, actor, id, revision) {
  owner(actor);
  const record = lib.get(actor,id,revision);
  const association = record.provenance.mediaCaptions;
  must(association, 'MEDIA_CAPTIONS_NOT_FOUND', '此修订尚未关联字幕', 404);
  const reference = association.caption;
  const source = lib.get(actor,reference.id,reference.revision);
  must(source.assets.includes(reference.asset) && !lib.get(actor,source.id).deletedAt,
    'MEDIA_CAPTION_REFERENCE', '固定字幕已不可用', 409);
  const data = lib.asset(actor,reference.asset);
  return { entryId:id, revision:record.revision, association,
    cues:parseCaptions(new TextDecoder('utf-8',{fatal:true}).decode(data.bytes)) };
}
