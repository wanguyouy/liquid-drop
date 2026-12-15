/* 断点续传自检:
 *  1) .meta.json 身份对得上才续传,对不上把旧分片挪走而不是删掉/串进新文件
 *  2) telegram-dl.downloadMedia 能从 .part 的字节位置继续拉,且不重新请求前面的块
 * 跑法:node test/resume-test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const Module = require('module');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
function stub(rel, exports) {
  const file = require.resolve(rel, { paths: [ROOT] });
  const m = new Module(file);
  m.filename = file;
  m.loaded = true;
  m.exports = exports;
  require.cache[file] = m;
}

const tlInt = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v | 0, 0); return b; };
const tlUInt = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
const tlBytes = (buf) => {
  const head = buf.length <= 253 ? Buffer.from([buf.length]) : (() => {
    const h = Buffer.alloc(4); h[0] = 254; h.writeUIntLE(buf.length, 1, 3); return h;
  })();
  const pad = (4 - ((head.length + buf.length) % 4)) % 4;
  return Buffer.concat([head, buf, Buffer.alloc(pad)]);
};

class FakeSession {
  constructor(opts) {
    this.proxy = opts && opts.proxy;
    this.socket = global.__tgProxyDown ? null : true;
    this.calls = [];
    FakeSession.last = this;
    (FakeSession.created = FakeSession.created || []).push(this);
  }
  close() { this.socket = null; }
  async connect() {
    if (global.__tgProxyDown && this.proxy) {
      throw new Error('connect ECONNREFUSED 127.0.0.1:1');
    }
  }
  async send(body) {
    const off = Number(body.readBigInt64LE(body.length - 12));
    this.calls.push(off);
    if (global.__tgFailAt === off) throw new Error('模拟断网');
    const chunk = global.__tgData.subarray(off, Math.min(global.__tgData.length, off + global.__tgChunk));
    return Buffer.concat([
      tlUInt(0x96a18d5), // upload.file
      tlUInt(0x40bc6f52), // storage.filePartial
      tlInt(0),
      tlBytes(chunk),
    ]);
  }
}

stub('./telegram-mtproto', {
  tlInt,
  tlUInt,
  tlLong: (v) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v), 0); return b; },
  tlBytes,
  tlString: (s) => tlBytes(Buffer.from(String(s || ''), 'utf8')),
  MtpSession: FakeSession,
  TL: { invokeWithLayer: (q) => q, initConnection: (q) => q },
});
stub('./telegram-fetch', { resolveProxy: () => global.__tgProxy || null });
stub('./telegram-session', {
  readSession: () => ({
    ok: true,
    mainDcId: 2,
    keys: [{ dcId: 2, key: Buffer.alloc(256) }, { dcId: 77, key: Buffer.alloc(256) }],
  }),
});

const tgPart = require(path.join(ROOT, 'telegram-part'));
const dl = require(path.join(ROOT, 'telegram-dl'));

(async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'tg-resume-'));
  const media = {
    docId: '12345', accessHash: '123456789', fileReference: '00',
    size: 2 * 1048576 + 12345, dcId: 2, kind: 'document', bestType: 'x', mime: 'video/mp4',
  };

  /* --- 1. 分片身份校验 --- */
  const part = path.join(dir, 'same.mp4.part');
  await fsp.writeFile(part, Buffer.alloc(123456, 7));
  await tgPart.writeMeta(part, media, path.join(dir, 'same.mp4'));
  let info = await tgPart.readPart(part, media);
  assert.strictEqual(info.resumeFrom, 123456, '同身份应识别为可续传');
  assert.ok(info.usable, '同身份分片应可用');
  assert.strictEqual((await tgPart.prepare(part, media)).resumeFrom, 123456, 'prepare 应返回断点');

  const other = Object.assign({}, media, { docId: '99999' });
  const moved = await tgPart.prepare(part, other);
  assert.strictEqual(moved.resumeFrom, 0, '换了媒体必须从 0 开始');
  assert.ok(moved.movedAside && fs.existsSync(moved.movedAside), '旧分片应挪走留底，不能直接删');
  assert.strictEqual((await tgPart.readPart(part, other)).exists, false, '新下载不应看到旧分片');
  console.log('PASS  .meta.json 身份不符时旧分片挪走留底，不串文件');

  /* --- 2. 真实分块链路:中断 → 续传 --- */
  const data = crypto.randomBytes(media.size);
  global.__tgData = data;
  global.__tgChunk = 1048576;
  global.__tgFailAt = global.__tgChunk; // 第二块开始时断网
  const part2 = path.join(dir, 'movie.mp4.part');
  await assert.rejects(
    dl.downloadMedia({ media, dest: part2, startOffset: 0, chunkRetries: 0 }),
    /模拟断网/,
  );
  assert.strictEqual(fs.statSync(part2).size, global.__tgChunk, '失败时第一块必须留在磁盘上');

  global.__tgFailAt = undefined;
  const before = FakeSession.last.calls.length;
  const r = await dl.downloadMedia({ media, dest: part2, startOffset: global.__tgChunk, chunkRetries: 0 });
  assert.strictEqual(r.resumedFrom, global.__tgChunk, '返回值应带上续传起点');
  assert.strictEqual(r.bytes, data.length, '总字节数应是完整文件大小');
  assert.ok(fs.readFileSync(part2).equals(data), '续传后的文件内容必须和原文件一致');
  const resumedCalls = FakeSession.last.calls.slice(before);
  assert.ok(!resumedCalls.includes(0), '续传不应重新请求第 0 字节');
  assert.deepStrictEqual(resumedCalls, [global.__tgChunk, global.__tgChunk * 2], '应从断点开始逐块拉');
  console.log('PASS  中断后保留分片，续传只请求剩余块且文件完整 (' + resumedCalls.length + ' 块)');

  /* --- 3. 代理没开时自动退直连，不再反复敲 ECONNREFUSED 的死门 --- */
  global.__tgProxy = { host: '127.0.0.1', port: 1 };
  global.__tgProxyDown = true;
  const media2 = Object.assign({}, media, { dcId: 77, size: 2 * 1048576 + 77 });
  global.__tgData = crypto.randomBytes(media2.size);
  global.__tgFailAt = undefined;
  const logs = [];
  const dest3 = path.join(dir, 'viaproxy.mp4');
  const r2 = await dl.downloadMedia({
    media: media2,
    dest: dest3,
    chunkRetries: 0,
    onLog: (m) => logs.push(m),
  });
  assert.strictEqual(r2.bytes, media2.size, '代理不通时也应把文件下完');
  assert.ok(fs.readFileSync(dest3).equals(global.__tgData), '直连兜底后内容应一致');
  assert.ok(logs.some((m) => /直连/.test(m)), '应记录线路切换');
  const used = FakeSession.created.slice(-2).map((s) => !!s.proxy);
  assert.deepStrictEqual(used, [true, false], '先用代理，失败后改用直连');
  global.__tgProxy = null;
  global.__tgProxyDown = false;
  console.log('PASS  代理连不上自动退直连，下载照常完成');

  await fsp.rm(dir, { recursive: true, force: true });
})().catch((e) => {
  console.error('FAIL', (e && e.stack) || e);
  process.exit(1);
});
