/* Telegram MTProto 下载的 .part 断点状态
 * ------------------------------------------------------------
 * .part 文件本身存已下载字节；旁边同名的 .meta.json 记这份分片属于哪个媒体。
 * 只有媒体身份和总大小都对得上才续传，避免把 A 视频的尾巴接到 B 视频上。
 * 来源对不上的旧分片不删，挪成 .part.old-* 留底。
 */
const fsp = require('fs/promises');

function metaPath(part) { return part + '.meta.json'; }

function mediaId(media) {
  return [media.docId, media.accessHash, media.kind || '', Number(media.size) || 0].join('|');
}

async function readPart(part, media) {
  const mp = metaPath(part);
  let meta = null;
  let st = null;
  try { meta = JSON.parse(await fsp.readFile(mp, 'utf8')); } catch (_) { /* 没 meta 就当旧文件 */ }
  try { st = await fsp.stat(part); } catch (_) { /* 没分片 */ }
  const total = Number(media.size) || 0;
  const match = !!(st && meta && meta.id === mediaId(media) && meta.total === total);
  const usable = match && st.size > 0 && (!total || st.size <= total);
  return {
    metaPath: mp,
    exists: !!st,
    size: st ? st.size : 0,
    total: total,
    match: match,
    usable: usable,
    resumeFrom: match ? st.size : 0,
  };
}

/* 返回这份分片能安全续传的起点。来源不符的旧分片会被挪走。 */
async function prepare(part, media) {
  const info = await readPart(part, media);
  if (info.exists && info.size > 0 && !info.usable) {
    const old = part + '.old-' + Date.now();
    try { await fsp.rename(part, old); } catch (_) { /* ignore */ }
    try { await fsp.rename(info.metaPath, old + '.meta.json'); } catch (_) { /* ignore */ }
    return { part: part, resumeFrom: 0, movedAside: old };
  }
  if (!info.exists) {
    try { await fsp.rm(info.metaPath, { force: true }); } catch (_) { /* ignore */ }
    return { part: part, resumeFrom: 0, movedAside: '' };
  }
  return { part: part, resumeFrom: info.resumeFrom, movedAside: '' };
}

async function writeMeta(part, media, dest) {
  await fsp.writeFile(metaPath(part), JSON.stringify({
    id: mediaId(media),
    total: Number(media.size) || 0,
    dest: dest,
    updatedAt: Date.now(),
  }), 'utf8');
}

module.exports = { metaPath, mediaId, readPart, prepare, writeMeta };
