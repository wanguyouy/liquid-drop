/* 传输层自检:请求超时必须把半死的 socket 作废,让下一次重试真的重连。
 * 跑法:node test/mtp-timeout-test.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const M = require(path.join(__dirname, '..', 'telegram-mtproto'));

(async () => {
  const s = new M.MtpSession({ authKey: Buffer.alloc(256), dcId: 2 });
  s.requestTimeout = 80;
  let destroyed = 0;
  let written = 0;
  s.socket = {
    destroy() { destroyed += 1; },
    write() { written += 1; },
  };

  await assert.rejects(s.send(Buffer.alloc(16)), /请求超时/);
  assert.strictEqual(s.socket, null, '超时后必须把 socket 置空，ensureConnected 才会重连');
  assert.strictEqual(destroyed, 1, '旧连接要被销毁');
  assert.strictEqual(written, 1, '请求确实发出去了');
  assert.strictEqual(s.props.size, 0, '超时请求要从 pending 表清掉');

  /* 迟到的 close 事件再进来也不该炸 */
  s.onFatal(new Error('连接已断开(迟到)'));
  assert.strictEqual(s.socket, null, '重复 onFatal 不应改变状态');
  console.log('PASS  请求超时作废连接并清理 pending，重试可以真重连');
})().catch((e) => {
  console.error('FAIL', (e && e.stack) || e);
  process.exit(1);
});
