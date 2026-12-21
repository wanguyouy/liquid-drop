/* 发布安装包到公开 Gitee Release 仓库:
   GITEE_TOKEN=xxx npm run release:gitee
   令牌只从环境变量读取,不写入仓库或应用。 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OWNER = 'wdagr';
const REPO = 'liquid-drop-releases';
const API = 'https://gitee.com/api/v5';
const token = process.env.GITEE_TOKEN || '';
if (!token) {
  console.error('缺少环境变量 GITEE_TOKEN');
  process.exit(1);
}

function api(pathname, opts) {
  const o = opts || {};
  const url = API + pathname + (pathname.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(token);
  return fetch(url, Object.assign({ headers: { Accept: 'application/json', 'User-Agent': 'LiquidDrop-Release' } }, o)).then(async (res) => {
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
    if (!res.ok) {
      const msg = data && (data.message || data.messages || data.error) ? JSON.stringify(data.message || data.messages || data.error) : String(text).slice(0, 300);
      throw new Error('Gitee API ' + res.status + ': ' + msg);
    }
    return data;
  });
}

function defaultNotes(tag) {
  try {
    const out = execFileSync('git', ['log', '-8', '--pretty=format:- %s'], { cwd: ROOT, encoding: 'utf8' }).trim();
    if (out) return out;
  } catch (e) { /* ignore */ }
  return 'Liquid Drop ' + tag + ' Windows 安装包';
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version;
  const tag = process.argv[2] || ('v' + version);
  const installer = path.join(ROOT, 'dist', 'Liquid Drop Setup ' + version + '.exe');
  if (!fs.existsSync(installer)) {
    console.error('未找到安装包：' + installer + '\n请先运行 npm run dist');
    process.exit(1);
  }
  const notes = process.env.RELEASE_NOTES || defaultNotes(tag);

  let releases = [];
  try { releases = await api('/repos/' + OWNER + '/' + REPO + '/releases?per_page=100'); } catch (e) { releases = []; }
  let release = (releases || []).find((r) => r && r.tag_name === tag);
  if (!release) {
    release = await api('/repos/' + OWNER + '/' + REPO + '/releases', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'LiquidDrop-Release' },
      body: JSON.stringify({ tag_name: tag, name: 'Liquid Drop ' + tag, body: notes, target_commitish: 'master', prerelease: false }),
    });
    console.log('已创建 Release ' + tag + ' (id=' + release.id + ')');
  } else {
    console.log('复用已有 Release ' + tag + ' (id=' + release.id + ')');
  }

  const attachPath = '/repos/' + OWNER + '/' + REPO + '/releases/' + release.id + '/attach_files';
  let existing = [];
  try { existing = await api(attachPath); } catch (e) { existing = []; }
  const fileName = path.basename(installer);
  const dup = (existing || []).find((a) => a && (a.name || a.file_name || a.filename) === fileName);
  if (dup) {
    console.log('安装包已存在，跳过上传：' + fileName);
    console.log('下载地址：' + (dup.browser_download_url || dup.download_url || ''));
    return;
  }

  const blob = await fs.openAsBlob(installer, { type: 'application/octet-stream' });
  const form = new FormData();
  form.append('file', blob, fileName);
  const uploaded = await api(attachPath, { method: 'POST', body: form });
  const url = (uploaded && (uploaded.browser_download_url || uploaded.download_url)) || '';
  console.log('已上传 ' + fileName + ' (' + Math.round(fs.statSync(installer).size / 1048576) + ' MB)');
  if (url) console.log('下载地址：' + url);
}

main().catch((e) => {
  console.error(e.message || String(e));
  process.exit(1);
});
