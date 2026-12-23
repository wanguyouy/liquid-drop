/* 更新日志按版本读取，保留当前和待安装版本 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = path.join(__dirname, '..');
const updater = require(path.join(R, 'updater'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; console.log('FAIL  ' + name + (detail !== undefined ? '  → ' + detail : '')); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-update-notes-'));
const pendingFile = path.join(dir, 'update-pending.json');

try {
  const saved = updater.savePendingUpdate(dir, {
    fromVersion: 'v1.0.3',
    toVersion: 'v1.0.4',
    releaseName: 'Liquid Drop v1.0.4',
    publishedAt: '2026-12-21T12:00:00Z',
    notes: '- 新增单图配乐',
  });
  check('保存待展示更新日志', saved === true && fs.existsSync(pendingFile));

  const wrong = updater.readUpdateNotes(dir, '1.0.3');
  check('旧版本启动保留新版日志', !wrong.notes && fs.existsSync(pendingFile));
  const got = updater.readUpdateNotes(dir, 'v1.0.4');
  check('新版本启动读到更新日志',
    !!(got && got.ok && got.version === '1.0.4' && got.fromVersion === '1.0.3' &&
      got.releaseName === 'Liquid Drop v1.0.4' && got.notes === '- 新增单图配乐' && fs.existsSync(pendingFile)),
    JSON.stringify(got));
  check('可重复查看日志', updater.readUpdateNotes(dir, '1.0.4').notes === got.notes);
  check('手动安装读取内置日志并清理旧记录', updater.readUpdateNotes(dir, '1.0.5').notes.includes('工作台') && !fs.existsSync(pendingFile));

  fs.writeFileSync(pendingFile, '{broken', 'utf8');
  check('损坏的待展示文件返回空并清理', !updater.readUpdateNotes(dir, '1.0.4').notes && !fs.existsSync(pendingFile));
  check('没有待展示文件时返回空', !updater.readUpdateNotes(dir, '1.0.4').notes);
  check('未指定目录不落盘', updater.savePendingUpdate('', { toVersion: '1.0.4' }) === false);
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

console.log('\n' + (fail ? fail + ' 项失败' : '全部通过') + '(' + (pass + fail) + ' 项)');
process.exit(fail ? 1 : 0);
