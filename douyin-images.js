/* ============================================================
 * 抖音图集(图文 / note)支持
 *
 * 视频作品的数据在 aweme.video.play_addr,图集作品则没有可用视频,
 * 图片在 aweme.images[] / aweme.image_post_info.images[] 里,每张可能带
 * 多份镜像地址(url_list 原图 / download_url_list 常带水印 / display_image / 缩略图)。
 *
 * 本模块只做纯逻辑,不依赖 electron:
 *   fromAweme(aweme) -> [[url, url...], ...]   每张图的候选地址(按质量排序)
 *   extOf(ctype,url) / safeName(s) / fetchOne / downloadAll
 * 这样可以直接用假数据 + 本地 HTTP 服务器跑测试,不需要连抖音。
 * ============================================================ */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const IMG_MAX = 200; // 图文最多见过 30 多张,留足余量但防止异常数据刷爆

/* 实测分享页/接口里 download_url_list 指向 tplv-dy-lqen-new-water(带水印),
   url_list 才是干净原图;水印标记可能在文件名中段,不能只匹配前缀。 */
function isWatermarkUrl(u) {
  const p = String(u || '').split('?')[0].toLowerCase();
  return /(?:^|[-_~:.\/])water(?:mark)?(?:[-_~:.\/]|\d|$)/.test(p) || /dy-water|water-?v\d/.test(p);
}

/* 候选地址排序:优先【不带水印】,再看格式。 */
function cmpCandidate(a, b) {
  const jpg = (u) => (/\.jpe?g(\?|$)/i.test(u) ? 1 : 0);
  return (Number(isWatermarkUrl(a)) - Number(isWatermarkUrl(b))) || (jpg(b) - jpg(a));
}

/* 把一个图片节点上的可用地址收集起来,并让 jpeg 排在前面
   (webp/avif 在 Windows 看图工具里兼容性差,优先给通用格式) */
function pickUrls(node) {
  if (!node) return [];
  const lists = [];
  if (Array.isArray(node)) lists.push(node);
  else {
    if (Array.isArray(node.download_url_list)) lists.push(node.download_url_list);
    if (Array.isArray(node.url_list)) lists.push(node.url_list);
    if (Array.isArray(node.urlList)) lists.push(node.urlList);
  }
  const out = [];
  for (const list of lists) {
    for (const u of list) {
      if (typeof u === 'string' && /^https?:\/\//i.test(u) && !out.includes(u)) out.push(u);
    }
  }
  return out.sort(cmpCandidate);
}

/* 从单个图片条目里按「无水印优先」取候选地址 */
function urlsOfItem(it) {
  if (!it) return [];
  const groups = [
    it.url_list, // 干净原图
    it.download_url_list, // 名字叫下载,实际经常带水印
    it.display_image && it.display_image.url_list,
    it.owner_watermark_image && it.owner_watermark_image.url_list,
    it.thumbnail && it.thumbnail.url_list,
  ];
  const out = [];
  for (const g of groups) {
    if (!Array.isArray(g)) continue;
    for (const u of g) {
      if (typeof u === 'string' && /^https?:\/\//i.test(u) && !out.includes(u)) out.push(u);
    }
  }
  return out.sort(cmpCandidate); // sort 稳定,去水印的排最前
}

/* 从 aweme 详情里取出所有图片;视频作品返回空数组。
   aweme.images 与 image_post_info.images 可能各缺一部分字段,按 uri 合并候选地址。 */
function fromAweme(aweme) {
  if (!aweme) return [];
  const primary = Array.isArray(aweme.images) ? aweme.images : [];
  const post = aweme.image_post_info && aweme.image_post_info.images;
  const secondary = Array.isArray(post) ? post : [];
  const order = [];
  const byKey = new Map();
  const add = (it) => {
    if (!it || typeof it !== 'object') return;
    const own = urlsOfItem(it);
    if (!own.length) return;
    const key = String(it.uri || own[0].split('?')[0].split('~')[0]);
    let entry = byKey.get(key);
    if (!entry) {
      if (order.length >= IMG_MAX) return;
      entry = [];
      byKey.set(key, entry);
      order.push(entry);
    }
    for (const u of own) if (!entry.includes(u)) entry.push(u);
    entry.sort(cmpCandidate);
  };
  primary.forEach(add);
  secondary.forEach(add);
  return order;
}

/* 文件头嗅探:CDN 的 content-type 经常骗人 —— 微信公众号图片的原图接口
   (320.wxapp.tc.qq.com/stodownload)把 GIF 动图一律标成 image/jpeg,
   18 张动图全被存成 .jpg,双击打不开也动不了。字节头才是唯一真相。 */
function sniffExt(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';      // GIF87a / GIF89a
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return '.jpg';      // JPEG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return '.png'; // PNG / APNG
  if (buf[0] === 0x42 && buf[1] === 0x4D) return '.bmp';                         // BM
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buf.slice(4, 8).toString('ascii') === 'ftyp' && /avif|avis/.test(buf.slice(8, 12).toString('ascii'))) return '.avif';
  return '';
}

/* 扩展名:先看字节头(最可靠),再看响应类型,最后看 URL 后缀。抖音常用 .~tplv-xxx.jpeg?x-expires=... */
function extOf(ctype, url) {
  const c = String(ctype || '').toLowerCase();
  if (/png/.test(c)) return '.png';
  if (/gif/.test(c)) return '.gif';
  if (/webp/.test(c)) return '.webp';
  if (/avif/.test(c)) return '.avif';
  if (/bmp/.test(c)) return '.bmp';
  if (/jpe?g/.test(c)) return '.jpg';
  const m = String(url || '').match(/\.(jpe?g|png|gif|webp|avif|bmp)(?:\?|$)/i);
  if (!m) return '.jpg';
  const e = m[1].toLowerCase();
  return e === 'jpeg' ? '.jpg' : '.' + e;
}

/* Windows 文件名安全化(抖音标题常带 emoji、#话题、/、换行) */
function safeName(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(/[\u0000-\u001f\u007f]/g, ' ');
  t = t.replace(/[\\/:*?"<>|]/g, '_');
  t = t.replace(/\s+/g, ' ').trim();
  t = t.replace(/^[.\s]+|[.\s]+$/g, '');
  if (!t) t = '抖音图集';
  if (t.length > 60) t = t.slice(0, 60).trim();
  return t;
}

/* 依次尝试候选地址,返回 { ok, buf, ext };带水印地址一律跳过,宁缺毋滥 */
async function fetchOne(urls, opts) {
  const o = opts || {};
  const ua = o.ua || 'Mozilla/5.0';
  const all = (urls || []).filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
  const list = all.filter((u) => !isWatermarkUrl(u));
  if (!list.length) return { ok: false, message: all.length ? '仅有带水印地址，已跳过' : '没有可用地址' };
  let lastErr = null;
  for (const u of list) {
    try {
      const res = await fetch(u, {
        headers: {
          'User-Agent': ua,
          Referer: o.referer || 'https://www.douyin.com/',
          Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(o.timeout || 30000),
      });
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      const ctype = String(res.headers.get('content-type') || '');
      if (ctype && !/^image\//i.test(ctype) && !/octet-?stream/i.test(ctype)) {
        throw new Error('返回的不是图片(' + ctype + ')');
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 512) throw new Error('图片过小(' + buf.length + 'B)');
      /* 字节头优先:content-type 可能把 GIF 谎报成 jpeg(公众号原图接口就这样) */
      return { ok: true, buf: buf, ext: sniffExt(buf) || extOf(ctype, u) };
    } catch (e) {
      lastErr = e;
    }
  }
  return { ok: false, message: '干净原图地址均不可用（' + ((lastErr && lastErr.message) || '未知错误') + '）' };
}

/* 顺序下载到 outDir,默认命名为 01.jpg / 02.jpg...
   names[i] 非空时用该名(公众号封面存成 封面.jpg,且不占编号);
   onProgress({ index, total, ok }) 每张回调一次 */
async function downloadAll(args) {
  const a = args || {};
  const images = Array.isArray(a.images) ? a.images.slice(0, IMG_MAX) : [];
  const names = Array.isArray(a.names) ? a.names : [];
  const outDir = String(a.outDir || '');
  if (!images.length) return { ok: false, saved: 0, failed: 0, files: [], message: '没有可下载的图片' };
  if (!outDir) return { ok: false, saved: 0, failed: 0, files: [], message: '未指定保存目录' };

  await fsp.mkdir(outDir, { recursive: true });
  const files = [];
  const fails = [];
  const width = Math.max(2, String(images.length).length);
  let seq = 0;
  for (let i = 0; i < images.length; i += 1) {
    const r = await fetchOne(images[i], { ua: a.ua, timeout: a.timeout, referer: a.referer });
    if (r.ok) {
      // 固定名(如「封面」)不占编号;其余按成功顺序连续编号(失败的不占号),避免出现 01、03 这种空号
      const rawName = String(names[i] || '').trim();
      const base = rawName ? safeName(rawName) : String(++seq).padStart(width, '0');
      const f = path.join(outDir, base + r.ext);
      await fsp.writeFile(f, r.buf);
      files.push(f);
    } else {
      fails.push('第 ' + (i + 1) + ' 张: ' + r.message);
    }
    if (typeof a.onProgress === 'function') {
      try { a.onProgress({ index: i + 1, total: images.length, ok: r.ok, file: r.ok ? files[files.length - 1] : '' }); } catch (e) { /* ignore */ }
    }
  }
  return {
    ok: files.length > 0,
    saved: files.length,
    failed: fails.length,
    files: files,
    message: fails.length ? '失败 ' + fails.length + ' 张（' + fails.slice(0, 3).join('; ') + '）' : '',
  };
}

module.exports = { IMG_MAX, isWatermarkUrl, pickUrls, urlsOfItem, fromAweme, extOf, sniffExt, safeName, fetchOne, downloadAll };
