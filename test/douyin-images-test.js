/* 抖音图集原图选择:必须跳过 tplv-...-water 水印地址,合并 images / image_post_info */
const http = require('http');
const path = require('path');
const R = path.join(__dirname, '..');
const img = require(path.join(R, 'douyin-images'));
const dyFetch = require(path.join(R, 'douyin-fetch'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; console.log('FAIL  ' + name + (detail !== undefined ? '  → ' + detail : '')); }
}

const q = '?lk3s=138a59ce&x-expires=1800176400&x-signature=abc&biz_tag=aweme_images';
const cleanWebp = 'https://p11-sign.douyinpic.com/tos-cn-i-0813/ABC~tplv-dy-lqen-new:1440:1954:q80.webp' + q;
const cleanJpg = 'https://p11-sign.douyinpic.com/tos-cn-i-0813/ABC~tplv-dy-lqen-new:1440:1954:q80.jpeg' + q;
const waterWebp = 'https://p11-sign.douyinpic.com/tos-cn-i-0813/ABC~tplv-dy-lqen-new-water:1440:1954:5oqW6Z-z5Y-377yaOTMzMjExNDY2:q80.webp' + q;
const waterJpg = 'https://p11-sign.douyinpic.com/tos-cn-i-0813/ABC~tplv-dy-lqen-new-water:1440:1954:5oqW6Z-z5Y-377yaOTMzMjExNDY2:q80.jpeg' + q;
const olderWater = 'https://p3-sign.douyinpic.com/tos-cn-i-0813/ABC~tplv-dy-water-v2:1080:1920' + q;
const ownerWater = 'https://p3-sign.douyinpic.com/owner_watermark_image/ABC' + q;

check('识别 -water: 水印后缀', img.isWatermarkUrl(waterWebp) === true && img.isWatermarkUrl(waterJpg) === true);
check('识别 dy-water-v2 / owner_watermark', img.isWatermarkUrl(olderWater) === true && img.isWatermarkUrl(ownerWater) === true);
check('不误判干净原图', img.isWatermarkUrl(cleanJpg) === false && img.isWatermarkUrl(cleanWebp) === false);

/* 真实分享页结构:url_list 干净,download_url_list 带水印 */
const realItem = { uri: 'tos-cn-i-0813/ABC', width: 1440, height: 1954, url_list: [cleanWebp, cleanJpg], download_url_list: [waterWebp, waterJpg] };
const got = img.fromAweme({ aweme_id: '1', aweme_type: 2, images: [realItem] });
check('每张图输出一组候选', got.length === 1 && got[0].length === 4, JSON.stringify(got));
check('首选干净 jpeg 原图', got[0][0] === cleanJpg, got[0][0]);
{
  const firstWater = got[0].findIndex((u) => img.isWatermarkUrl(u));
  const lastClean = got[0].map((u) => !img.isWatermarkUrl(u)).lastIndexOf(true);
  check('所有干净地址排在水印地址之前', firstWater > lastClean && firstWater >= 2 && lastClean >= 0, JSON.stringify(got[0]));
}

/* images 里只有水印字段时,要从 image_post_info.images 同一 uri 合并出干净地址 */
const merged = img.fromAweme({
  images: [{ uri: 'tos-cn-i-0813/ABC', download_url_list: [waterJpg] }],
  image_post_info: { images: [{ uri: 'tos-cn-i-0813/ABC', url_list: [cleanWebp, cleanJpg] }] },
});
check('合并后仍是一张且首选干净原图', merged.length === 1 && merged[0][0] === cleanJpg, JSON.stringify(merged));
check('image_post_info 独有图片也保留', img.fromAweme({
  images: [{ uri: 'U1', url_list: [cleanJpg] }],
  image_post_info: { images: [{ uri: 'U2', url_list: [cleanWebp] }] },
}).length === 2);
check('视频封面取 origin_cover',
  dyFetch.coverOf({ video: { origin_cover: { url_list: ['https://p3.douyinpic.com/cover.jpg'] } } }) === 'https://p3.douyinpic.com/cover.jpg');
check('图集封面回退到首张干净图', dyFetch.coverOf({ images: [realItem] }) === cleanJpg);

/* 单图配乐图文:video.play_addr 里是 playwm 包着的 ies-music mp3,要还原成直链 */
const musicMp3 = 'https://sf6-cdn-tos.douyinstatic.com/obj/ies-music/7453000189339585334.mp3';
const musicHtml = '<script>window._ROUTER_DATA = ' + JSON.stringify({
  loaderData: {
    'note_(1)/page': {
      videoInfoRes: {
        item_list: [{
          aweme_id: '9000000000000000001', aweme_type: 2, desc: '单图配乐测试',
          images: [realItem],
          video: {
            duration: 0, bit_rate: null,
            play_addr: {
              uri: musicMp3,
              url_list: ['https://aweme.snssdk.com/aweme/v1/playwm/?video_id=' + musicMp3 + '&ratio=720p&line=0'],
            },
          },
        }],
      },
    },
  },
}) + ';</script>';
const musicParsed = dyFetch.parseShareHtml(musicHtml, '9000000000000000001', 'note');
check('单图配乐仍识别为图集并提取直链 mp3',
  musicParsed.ok && musicParsed.kind === 'images' && musicParsed.images.length === 1 &&
    musicParsed.audioUrls.length === 1 && musicParsed.audioUrls[0] === musicMp3,
  JSON.stringify({ kind: musicParsed.kind, audioUrls: musicParsed.audioUrls }));

(async () => {
  const hits = [];
  const jpg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(1024, 1)]);
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/clean-fail.jpg') { res.writeHead(404); res.end(); return; }
    if (req.url === '/clean-ok.jpg' || req.url === '/water-mark.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(jpg);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const r = await img.fetchOne([base + '/clean-fail.jpg', base + '/water-mark.jpg', base + '/clean-ok.jpg'], { timeout: 5000 });
    check('干净地址失败时继续试下一个干净地址,不碰水印地址', r.ok && r.ext === '.jpg' && !hits.includes('/water-mark.jpg'), JSON.stringify({ ok: r.ok, hits: hits }));
    hits.length = 0;
    const w = await img.fetchOne([base + '/water-mark.jpg'], { timeout: 5000 });
    check('只有水印地址时直接失败并说明原因', !w.ok && /水印/.test(w.message) && hits.length === 0, JSON.stringify({ w: w, hits: hits }));
  } finally {
    srv.close();
  }
  console.log('\n' + (fail ? fail + ' 项失败' : '全部通过') + '(' + (pass + fail) + ' 项)');
  process.exit(fail ? 1 : 0);
})();
