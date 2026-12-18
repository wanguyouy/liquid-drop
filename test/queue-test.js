/* 下载队列自检：并行调度 / 进度分身份 / 账本落盘 / 重启恢复 / 失败重试
   跑法：node test/queue-test.js */
'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { DownloadQueue } = require('../download-queue');

const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass: !!pass });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  →  ' + detail : ''));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async function main() {
  const dir = path.join(__dirname, '_out', 'queue-' + Date.now());
  await fsp.mkdir(dir, { recursive: true });

  const events = [];
  const fetchCalls = [];
  const downloadCalls = [];
  const gates = [];
  let fetchCount = 0;

  const fetchPost = async ({ link }) => {
    fetchCalls.push(link);
    fetchCount += 1;
    return { items: [{ docId: link + '-m', size: 1000, filename: 'a.mp4' }] };
  };
  const download = (args, opts) => new Promise((resolve) => {
    downloadCalls.push(args);
    gates.push(() => {
      opts.onProgress({ received: 500, total: args.media.size });
      resolve({ ok: true, dest: args.dest, bytes: args.media.size });
    });
  });
  const opts = {
    userDataDir: dir,
    fetchPost: fetchPost,
    download: download,
    probe: async () => ({ usable: false, size: 0 }),
    send: (ch, p) => events.push({ ch, p }),
    log: () => {},
    maxParallel: 2,
  };

  const q = new DownloadQueue(opts);
  await q.add({ link: 'L1', dest: path.join(dir, '1.mp4'), title: '任务一', total: 1000 });
  await q.add({ link: 'L2', dest: path.join(dir, '2.mp4'), title: '任务二', total: 1000 });
  await q.add({ link: 'L3', dest: path.join(dir, '3.mp4'), title: '任务三', total: 1000 });
  await wait(20);

  check('两个任务同时开跑', q.running.size === 2 &&
    q.tasks.filter((t) => t.status === 'downloading').length === 2, 'running=' + q.running.size);
  check('超出并发上限的任务排队', q.tasks.find((t) => t.link === 'L3').status === 'queued',
    q.tasks.find((t) => t.link === 'L3').status);

  gates[0]();
  await wait(40);
  check('一个完成后队列自动补位', q.running.size === 2 &&
    q.tasks.find((t) => t.link === 'L3').status === 'downloading', 'running=' + q.running.size);
  gates[1](); gates[2]();
  await wait(40);
  check('三个任务都能完成', q.tasks.every((t) => t.status === 'done'),
    q.tasks.map((t) => t.status).join(','));

  const prog = events.filter((e) => e.ch === 'dl:progress');
  check('进度事件按 taskId 分发（不串线）', prog.length === 3 &&
    prog.every((e) => e.p.key === 'queue' && e.p.taskId && e.p.total === 1000),
    JSON.stringify(prog.map((e) => e.p.taskId)));
  const ids = new Set(prog.map((e) => e.p.taskId));
  check('三个任务各有独立身份证', ids.size === 3, 'ids=' + ids.size);

  check('每次执行都重新解析链接（不信旧 media）', fetchCount >= 3, 'fetch=' + fetchCount);
  check('账本只存链接和路径，不存 media', (() => {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'downloads.json'), 'utf8'));
    return raw.tasks.length === 3 && raw.tasks.some((t) => t.link === 'L1') &&
      raw.tasks.every((t) => !('media' in t) && !!t.link && !!t.dest);
  })());

  /* 模拟退出应用：未完成的任务应回队列并自动恢复 */
  const opts2 = Object.assign({}, opts, {
    download: async (args, o) => { o.onProgress({ received: 100, total: 1000 }); return { ok: true, dest: args.dest }; },
    fetchPost: fetchPost,
  });
  /* 重启必须先 load 继承旧账本，再加一条“退出时正在下载”的任务 */
  const q2 = new DownloadQueue(opts);
  await q2.load();
  await q2.add({ link: 'L4', dest: path.join(dir, '4.mp4'), title: '任务四' });
  await wait(20);
  await q2.flush();
  const before = JSON.parse(fs.readFileSync(path.join(dir, 'downloads.json'), 'utf8'));
  check('退出前进度已落盘', before.tasks.find((t) => t.link === 'L4').status === 'downloading',
    before.tasks.map((t) => t.link + ':' + t.status).join(','));

  const q3 = new DownloadQueue(opts2);
  const restored = await q3.load();
  check('重启后链接和任务都还在', restored.length === 4, 'tasks=' + restored.length);
  check('中断的任务回到队列等续传', q3.tasks.find((t) => t.link === 'L4').status === 'queued',
    q3.tasks.find((t) => t.link === 'L4').status);

  /* 失败 → 重试成功 */
  let shouldFail = true;
  const q4 = new DownloadQueue(Object.assign({}, opts, {
    download: async () => {
      if (shouldFail) { shouldFail = false; throw new Error('模拟断网'); }
      return { ok: true };
    },
  }));
  await q4.add({ link: 'L5', dest: path.join(dir, '5.mp4'), title: '任务五' });
  await wait(40);
  check('失败时状态与原因都记下来', q4.tasks[0].status === 'error' && /断网/.test(q4.tasks[0].error),
    q4.tasks[0].error);
  await q4.retry(q4.tasks[0].id);
  await wait(40);
  check('重试后能成功且清掉错误', q4.tasks[0].status === 'done' && !q4.tasks[0].error,
    q4.tasks[0].status);

  /* 手动任务（普通视频/图集）：只记账不调度，可更新状态/目录，不看旧账自动重跑 */
  const callsBeforeManual = { fetch: fetchCount, download: downloadCalls.length };
  const m1 = await q4.add({
    engine: 'manual', platform: 'wechat', kind: 'gallery', link: 'https://mp.weixin.qq.com/s/x',
    dest: path.join(dir, '图集'), title: '公众号图集', cover: 'https://mmbiz.qpic.cn/c.jpg',
  });
  await wait(20);
  check('手动任务入账但不自动下载',
    !!(m1 && m1.ok && m1.task && m1.task.engine === 'manual' && m1.task.status === 'downloading') &&
    fetchCount === callsBeforeManual.fetch && downloadCalls.length === callsBeforeManual.download,
    JSON.stringify(m1));
  check('手动任务保留平台/类型/封面',
    q4.public(q4.tasks.find((t) => t.id === m1.task.id)).platform === 'wechat' &&
    q4.public(q4.tasks.find((t) => t.id === m1.task.id)).kind === 'gallery' &&
    q4.public(q4.tasks.find((t) => t.id === m1.task.id)).cover === 'https://mmbiz.qpic.cn/c.jpg',
    JSON.stringify(q4.public(q4.tasks.find((t) => t.id === m1.task.id))));
  await q4.update(m1.task.id, { status: 'done', dest: path.join(dir, '图集', '子目录') });
  check('手动任务可更新为完成并改实际目录',
    q4.tasks.find((t) => t.id === m1.task.id).status === 'done' &&
    q4.tasks.find((t) => t.id === m1.task.id).dest === path.join(dir, '图集', '子目录'),
    q4.tasks.find((t) => t.id === m1.task.id).dest);
  const m2 = await q4.add({
    engine: 'manual', platform: 'bilibili', kind: 'video', link: 'https://bilibili.com/video/BV1',
    dest: path.join(dir, 'v.mp4'), title: '视频', cover: 'https://i0.hdslb.com/c.jpg', total: 100,
  });
  await q4.update(m2.task.id, { status: 'error', error: '模拟失败' });
  const m2Again = await q4.add({
    engine: 'manual', platform: 'bilibili', kind: 'video', link: 'https://bilibili.com/video/BV1',
    dest: path.join(dir, 'v.mp4'), title: '视频', cover: 'https://i0.hdslb.com/c.jpg', total: 100,
  });
  check('同链接同路径重下复用旧记录',
    !!(m2Again && m2Again.ok && m2Again.reused && m2Again.task.id === m2.task.id &&
      q4.tasks.find((t) => t.id === m2.task.id).status === 'downloading' &&
      !q4.tasks.find((t) => t.id === m2.task.id).error),
    JSON.stringify(m2Again));
  const retryManual = await q4.retry(m2.task.id);
  check('手动任务不能走后端重试(由渲染层重下)', retryManual && retryManual.ok === false,
    JSON.stringify(retryManual));

  await q4.flush();
  const q5 = new DownloadQueue(opts);
  const q5Restored = await q5.load();
  check('重启后手动任务标记为中断可重下(不自动跑)',
    q5Restored.find((t) => t.id === m2.task.id).status === 'error' &&
    /上次下载被中断/.test(q5Restored.find((t) => t.id === m2.task.id).error) &&
    q5.running.size === 0 && downloadCalls.length === callsBeforeManual.download,
    JSON.stringify(q5Restored.map((t) => [t.id, t.engine, t.status, t.error])));

  await fsp.rm(dir, { recursive: true, force: true });
  const failed = checks.filter((c) => !c.pass).length;
  console.log('\n' + (failed ? failed + ' 项失败' : '全部通过') + '(' + checks.length + ' 项)');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('自检崩了:', (e && e.stack) || e);
  process.exit(2);
});
