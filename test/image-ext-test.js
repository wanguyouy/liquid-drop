/* 验证图片扩展名判定:字节头优先,content-type 只作兜底。
   背景:微信公众号原图接口(320.wxapp.tc.qq.com/stodownload)把 GIF 一律
   谎报成 image/jpeg,导致动图被存成 .jpg,打不开也不动。 */
const path = require('path');
const R = path.join(__dirname, '..');
const { sniffExt, extOf } = require(path.join(R, 'douyin-images'));

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; console.log('FAIL  ' + name + (detail !== undefined ? '  →  ' + detail : '')); }
}

/* 造一个带指定文件头、长度足够的假 buffer */
function head(bytes, len) {
  const b = Buffer.alloc(len || 64, 0);
  bytes.forEach((v, i) => { b[i] = v; });
  return b;
}
const pad = (s, len) => {
  const b = Buffer.alloc(len || 64, 0);
  Buffer.from(s, 'ascii').copy(b);
  return b;
};

check('GIF87a/89a → .gif', sniffExt(pad('GIF89a')) === '.gif', sniffExt(pad('GIF89a')));
check('JPEG(FF D8 FF) → .jpg', sniffExt(head([0xFF, 0xD8, 0xFF, 0xE0])) === '.jpg', sniffExt(head([0xFF, 0xD8, 0xFF, 0xE0])));
check('PNG(89 50 4E 47) → .png', sniffExt(head([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A])) === '.png', sniffExt(head([0x89, 0x50, 0x4E, 0x47])));
check('BMP(BM) → .bmp', sniffExt(pad('BM')) === '.bmp', sniffExt(pad('BM')));
{
  const b = Buffer.alloc(64, 0);
  Buffer.from('RIFF', 'ascii').copy(b, 0);
  Buffer.from('WEBP', 'ascii').copy(b, 8);
  check('WebP(RIFF....WEBP) → .webp', sniffExt(b) === '.webp', sniffExt(b));
}
{
  const b = Buffer.alloc(64, 0);
  Buffer.from('ftyp', 'ascii').copy(b, 4);
  Buffer.from('avif', 'ascii').copy(b, 8);
  check('AVIF(ftypavif) → .avif', sniffExt(b) === '.avif', sniffExt(b));
}
check('太短的 buffer 不瞎猜', sniffExt(Buffer.alloc(4, 0)) === '', sniffExt(Buffer.alloc(4, 0)));
check('未知字节头返回空(交给 extOf 兜底)', sniffExt(head([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])) === '', sniffExt(head([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])));

/* extOf 仍然按 content-type / URL 工作(嗅探识别不出时的兜底) */
check('extOf 认 image/gif', extOf('image/gif', '') === '.gif', extOf('image/gif', ''));
check('extOf 认 image/jpeg', extOf('image/jpeg', '') === '.jpg', extOf('image/jpeg', ''));
check('extOf 无类型时看 URL 后缀', extOf('', 'https://x/y/mmbiz_gif/abc') === '.jpg' || extOf('', 'https://x/y/a.GIF') === '.gif', extOf('', 'https://x/y/a.GIF'));
check('extOf 认不出时默认 .jpg', extOf('', 'https://x/y/stodownload?m=1') === '.jpg', extOf('', 'https://x/y/stodownload?m=1'));

/* 关键回归:公众号原图接口的「谎报」组合 —— content-type 说 jpeg,字节是 GIF。
   修复后必须由字节头胜出。 */
{
  const gifBytes = pad('GIF89a', 1024);
  const decided = sniffExt(gifBytes) || extOf('image/jpg', 'http://320.wxapp.tc.qq.com/320/20304/stodownload?m=x');
  check('谎报 image/jpg 的 GIF 仍判为 .gif', decided === '.gif', decided);
}
/* 反向:content-type 说 gif 但字节是 JPEG,应以字节为准 */
{
  const jpgBytes = head([0xFF, 0xD8, 0xFF, 0xE0], 1024);
  const decided = sniffExt(jpgBytes) || extOf('image/gif', 'https://x/y.gif');
  check('谎报 image/gif 的 JPEG 仍判为 .jpg', decided === '.jpg', decided);
}

console.log('\n' + (fail ? fail + ' 项失败' : '全部通过') + '(' + (pass + fail) + ' 项)');
process.exit(fail ? 1 : 0);
