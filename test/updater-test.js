/* Gitee 云更新模块自检:版本比较、Release 资产选择、检查更新、流式下载与校验 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const updater = require('../updater');

const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass: !!pass });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail !== undefined ? '  →  ' + String(detail).slice(0, 140) : ''));
}
const okFetch = (data) => Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve(data) });

(async function main() {
  check('版本号比较:1.0.2 > 1.0.1', updater.compareVersions('v1.0.2', '1.0.1') === 1);
  check('版本号比较:1.0.1 与 v1.0.1 相等', updater.compareVersions('1.0.1', 'v1.0.1') === 0);
  check('版本号比较:1.10.0 > 1.9.9', updater.compareVersions('1.10.0', '1.9.9') === 1);
  check('版本号比较:正式版 > 预发布', updater.compareVersions('1.0.1', '1.0.1-beta') === 1);

  const assets = [
    { name: 'Liquid Drop Setup 1.0.1.exe.blockmap', browser_download_url: 'https://gitee.com/a.blockmap', size: 10 },
    { name: 'Liquid Drop-1.0.1-win-x64-portable.zip', browser_download_url: 'https://gitee.com/a.zip', size: 10 },
    { name: 'Liquid Drop-1.0.1-portable.exe', browser_download_url: 'https://gitee.com/portable.exe', size: 10 },
    { file_name: 'Liquid Drop Setup 1.0.1.exe', download_url: 'https://gitee.com/setup.exe', file_size: 123 },
  ];
  const picked = updater.pickInstallerAsset(assets);
  check('选择 Setup 安装包并忽略 blockmap/zip/portable',
    !!(picked && picked.name === 'Liquid Drop Setup 1.0.1.exe' && picked.url === 'https://gitee.com/setup.exe' && picked.size === 123),
    JSON.stringify(picked));

  const release = {
    id: 99, tag_name: 'v1.0.2', name: 'Liquid Drop v1.0.2', body: '更新说明',
    created_at: '2026-12-18T10:00:00+08:00', html_url: 'https://gitee.com/wdagr/liquid-drop-releases/releases/tag/v1.0.2',
    assets: [{ name: 'Liquid Drop Setup 1.0.2.exe', browser_download_url: 'https://gitee.com/Setup-1.0.2.exe', size: 2048 }],
  };
  const r1 = await updater.checkForUpdates({ currentVersion: '1.0.1', fetchImpl: () => okFetch(release) });
  check('检查更新:旧版本发现新版本并带资产地址',
    r1.ok && r1.updateAvailable && r1.latestVersion === '1.0.2' && r1.asset.url === 'https://gitee.com/Setup-1.0.2.exe' && r1.notes === '更新说明',
    JSON.stringify(r1));
  const r2 = await updater.checkForUpdates({ currentVersion: '1.0.2', fetchImpl: () => okFetch(release) });
  check('检查更新:同版本不提示更新', r2.ok && r2.updateAvailable === false, JSON.stringify(r2));

  const noAssets = Object.assign({}, release, { assets: [] });
  const fallbackFetch = (url) => {
    if (/\/attach_files/.test(url)) return okFetch([{ file_name: 'Liquid Drop Setup 1.0.2.exe', download_url: 'https://gitee.com/fallback.exe', file_size: 2048 }]);
    return okFetch(noAssets);
  };
  const r3 = await updater.checkForUpdates({ currentVersion: '1.0.0', fetchImpl: fallbackFetch });
  check('Release 不带 assets 时回退查询附件列表',
    r3.ok && r3.updateAvailable && r3.asset.url === 'https://gitee.com/fallback.exe', JSON.stringify(r3));

  const r4 = await updater.checkForUpdates({ currentVersion: '1.0.0', fetchImpl: () => okFetch(Object.assign({}, release, { assets: [{ name: 'readme.txt', browser_download_url: 'https://gitee.com/readme.txt' }] })) });
  check('没有 exe 安装包时返回失败说明', !r4.ok && /安装包/.test(r4.message), r4.message);

  const r5 = await updater.checkForUpdates({
    currentVersion: '1.0.0',
    fetchImpl: () => Promise.resolve({ status: 404, ok: false }),
  });
  check('404 返回暂无 Release', !r5.ok && /暂无 Release/.test(r5.message), r5.message);

  const buf = Buffer.alloc(4096, 0x5a);
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  const server = http.createServer((req, res) => {
    if (req.url === '/setup.exe') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) });
      res.end(buf);
      return;
    }
    if (req.url === '/bad.exe') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not an installer</html>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const dir = path.join(__dirname, '_out', 'updater-test');
  await fsp.rm(dir, { recursive: true, force: true });
  try {
    let lastProgress = null;
    const d1 = await updater.downloadInstaller({
      url: 'http://127.0.0.1:' + port + '/setup.exe',
      destDir: dir,
      filename: 'Liquid Drop Setup 1.0.2.exe',
      onProgress: (p) => { lastProgress = p; },
    });
    check('下载有效安装包成功并保存到临时目录', d1.ok && fs.existsSync(d1.path) && d1.bytes === buf.length, JSON.stringify(d1));
    check('下载过程中回报进度', !!(lastProgress && lastProgress.percent === 100 && lastProgress.received === buf.length), JSON.stringify(lastProgress));
    check('下载完成后不残留 .part 文件', !fs.existsSync(path.join(dir, 'Liquid Drop Setup 1.0.2.exe.part')));

    const d2 = await updater.downloadInstaller({
      url: 'http://127.0.0.1:' + port + '/bad.exe',
      destDir: dir,
      filename: 'bad.exe',
    });
    check('下载到 HTML 假安装包会被拒绝', !d2.ok && /不是有效/.test(d2.message), d2.message);
    check('校验失败后清理 .part 和坏文件',
      !fs.existsSync(path.join(dir, 'bad.exe')) && !fs.existsSync(path.join(dir, 'bad.exe.part')));
    const d3 = await updater.downloadInstaller({ url: 'ftp://bad', destDir: dir });
    check('非法地址直接拒绝', !d3.ok && /无效/.test(d3.message), d3.message);
  } finally {
    server.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }

  const l1 = updater.launchInstaller(path.join(dir, 'not-exist.exe'));
  check('安装包不存在时不启动安装器', !l1.ok && /不存在/.test(l1.message), l1.message);

  const failed = checks.filter((c) => !c.pass).length;
  console.log('\n' + (failed ? failed + ' 项失败' : '全部通过') + '(' + checks.length + ' 项)');
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('自检本身崩了:', (e && e.stack) || e);
  process.exit(2);
});
