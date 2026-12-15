/* 验证 Telegram 图文混帖的关联消息筛选(纯逻辑,不需网络/会话) */
const path = require('path');
const R = path.join(__dirname, '..');
const t = require(path.join(R, 'telegram-dl'));
const { pickRelatedMessages, C } = t;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; console.log('FAIL  ' + name + (detail !== undefined ? '  →  ' + detail : '')); }
}

function msg(id, date, gid, hasMedia) {
  return { tag: C.message, id: id, date: date, grouped_id: gid, media: hasMedia ? { tag: C.mediaPhoto } : undefined };
}

/* 实测那组数据:2473/74/75 同组(3 条连发),2476 是 28 秒后单独发的补充图 */
const base = 1794914400;
const msgs = [
  msg(2470, base - 30, 111, true),   // 30 秒前,无关
  msg(2471, base - 28, 222, true),   // 28 秒前,无关
  msg(2473, base + 18, 333, true),   // 同组 album
  msg(2474, base + 19, 333, true),   // 同组 album
  msg(2475, base + 20, 333, true),   // 同组 album(视频)
  msg(2476, base + 48, 444, true),   // 锚点:28 秒后单独发
  msg(2477, base + 130, 555, true),  // 82 秒后,无关
  msg(2472, base - 29, 666, false),  // 无媒体,应排除
];

const picked = pickRelatedMessages(msgs, 2476, 40);
const ids = picked.map((m) => m.id);

check('锚点自身必选', ids.includes(2476), ids.join(','));
check('同组 album 全收(2473/2474/2475)', [2473, 2474, 2475].every((id) => ids.includes(id)), ids.join(','));
check('时间窗口内的连发消息收进来', ids.includes(2473) && ids.includes(2475), ids.join(','));
check('窗口外的无关消息排除', !ids.includes(2470) && !ids.includes(2477), ids.join(','));
check('无媒体的消息排除', !ids.includes(2472), ids.join(','));
check('结果按消息 id 升序', ids.every((id, i) => i === 0 || ids[i - 1] <= id), ids.join(','));

/* 真实场景回归:链接指向 2476,但这条消息已被删除(服务器返回空)。
   周边实际是 2472(图) + 2473/2474(图) + 2475(视频) 一组连发——3 图 1 视频。
   期望:锚点缺失时退化为「离它最近的那组媒体」,而不是返回空或全收。 */
const realMsgs = [
  msg(2470, base - 30, 111, true),   // 30 秒前,无关
  msg(2471, base - 28, 222, true),   // 28 秒前,无关
  msg(2472, base + 18, 666, true),   // 图(独立分组)
  msg(2473, base + 18, 333, true),   // 图
  msg(2474, base + 19, 333, true),   // 图
  msg(2475, base + 20, 333, true),   // 视频
  msg(2479, base + 50, 777, true),   // 30 秒后,无关
];
const dead = pickRelatedMessages(realMsgs, 2476, 8).map((m) => m.id);
check('锚点已删除时取最近的一组(3 图 1 视频)',
  dead.join(',') === '2472,2473,2474,2475', dead.join(','));
check('锚点已删除时不把几十秒外的帖子卷进来',
  !dead.includes(2470) && !dead.includes(2471) && !dead.includes(2479), dead.join(','));

/* 窗口设为 0:只收锚点 + 同组 */
const narrow = pickRelatedMessages(msgs, 2476, 0).map((m) => m.id);
check('窗口=0 只收锚点自身', narrow.length === 1 && narrow[0] === 2476, narrow.join(','));

console.log('\n' + (fail ? fail + ' 项失败' : '全部通过') + '(' + (pass + fail) + ' 项)');
process.exit(fail ? 1 : 0);
