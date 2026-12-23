/* Gitee Release 云更新:公开仓库只放安装包,客户端不内置任何令牌 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');

const GITEE_OWNER = 'wdagr';
const GITEE_REPO = 'liquid-drop-releases';
const API_BASE = 'https://gitee.com/api/v5';
const UA = 'LiquidDrop-Updater/1.0';

function parseVersion(v) {
  const s = String(v || '').trim().replace(/^v/i, '');
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return { nums: [0, 0, 0], pre: '' };
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' };
}

function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i] ? 1 : -1;
  }
  if (x.pre && !y.pre) return -1;
  if (!x.pre && y.pre) return 1;
  if (x.pre === y.pre) return 0;
  return x.pre > y.pre ? 1 : -1;
}

function repoBase(o) {
  const opts = o || {};
  return API_BASE + '/repos/' + (opts.owner || GITEE_OWNER) + '/' + (opts.repo || GITEE_REPO);
}

function filenameFromUrl(u) {
  try {
    const base = path.posix.basename(new URL(u).pathname);
    return decodeURIComponent(base);
  } catch (e) {
    return '';
  }
}

function normalizeAssets(release, o, fetchImpl) {
  const list = Array.isArray(release && release.assets) ? release.assets : [];
  if (!list.length && release && release.id) {
    return fetchImpl(repoBase(o) + '/releases/' + release.id + '/attach_files', {
      headers: { Accept: 'application/json', 'User-Agent': UA },
      signal: AbortSignal.timeout(15000),
    })
      .then((res) => (res.ok ? res.json() : []))
      .catch(() => []);
  }
  return Promise.resolve(list);
}

function normalizeAsset(a) {
  const url = String((a && (a.browser_download_url || a.download_url || a.url)) || '');
  const name = String((a && (a.name || a.file_name || a.filename)) || filenameFromUrl(url) || '');
  return {
    name: name,
    url: url,
    size: Number((a && (a.size || a.file_size)) || 0),
  };
}

function pickInstallerAsset(assets) {
  const exes = (assets || [])
    .map(normalizeAsset)
    .filter((a) => /^https?:\/\//i.test(a.url) && /\.exe$/i.test(a.name));
  const score = (a) => (/setup/i.test(a.name) ? 4 : 0) +
    (/liquid[ ._-]?drop/i.test(a.name) ? 2 : 0) -
    (/portable|blockmap/i.test(a.name) ? 10 : 0);
  exes.sort((a, b) => score(b) - score(a));
  return exes[0] || null;
}

async function fetchLatestRelease(opts) {
  const o = opts || {};
  const fetchImpl = o.fetchImpl || fetch;
  const res = await fetchImpl(repoBase(o) + '/releases/latest', {
    headers: { Accept: 'application/json', 'User-Agent': UA, 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(o.timeout || 15000),
  });
  if (res.status === 404) throw new Error('Gitee 发布仓库暂无 Release');
  if (!res.ok) throw new Error('Gitee API HTTP ' + res.status);
  const release = await res.json();
  const assets = await normalizeAssets(release, o, fetchImpl);
  return Object.assign({}, release, { assets });
}

async function checkForUpdates(opts) {
  const o = opts || {};
  const current = String(o.currentVersion || '0.0.0').replace(/^v/i, '');
  try {
    const release = await fetchLatestRelease(o);
    const latest = String(release.tag_name || release.name || '').replace(/^v/i, '');
    if (!latest) return { ok: false, message: '最新 Release 缺少版本号' };
    const asset = pickInstallerAsset(release.assets);
    if (!asset) return { ok: false, message: '最新 Release 没有 Windows 安装包', latestVersion: latest };
    return {
      ok: true,
      updateAvailable: compareVersions(latest, current) > 0,
      currentVersion: current,
      latestVersion: latest,
      releaseName: String(release.name || release.tag_name || latest),
      notes: String(release.body || ''),
      htmlUrl: String(release.html_url || ''),
      publishedAt: String(release.created_at || release.released_at || ''),
      asset: asset,
    };
  } catch (e) {
    return { ok: false, message: (e && e.message) || String(e) };
  }
}

async function downloadInstaller(args) {
  const a = args || {};
  const fetchImpl = a.fetchImpl || fetch;
  if (!/^https?:\/\//i.test(String(a.url || ''))) return { ok: false, message: '更新包地址无效' };
  const destDir = String(a.destDir || '');
  if (!destDir) return { ok: false, message: '未指定更新包保存目录' };
  const rawName = String(a.filename || filenameFromUrl(a.url) || 'Liquid-Drop-Setup.exe');
  const filename = path.basename(rawName.replace(/[\\/:*?"<>|]/g, '_')) || 'Liquid-Drop-Setup.exe';
  const dest = path.join(destDir, filename);
  const part = dest + '.part';
  await fsp.mkdir(destDir, { recursive: true });
  try {
    const res = await fetchImpl(a.url, {
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: 'application/octet-stream,*/*' },
      signal: AbortSignal.timeout(a.timeout || 30 * 60 * 1000),
    });
    if (!res.ok || !res.body) return { ok: false, message: '下载失败: HTTP ' + res.status };
    const total = Number(res.headers.get('content-length')) || Number(a.expectedSize) || 0;
    let received = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (typeof a.onProgress === 'function') {
          const percent = total ? Math.min(100, Math.round((received / total) * 100)) : 0;
          try { a.onProgress({ received: received, total: total, percent: percent }); } catch (e) { /* ignore */ }
        }
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(part));
    if (total && received !== total) return { ok: false, message: '更新包不完整（' + received + '/' + total + ' 字节）' };
    const fh = await fsp.open(part, 'r');
    let head = Buffer.alloc(0);
    try {
      head = Buffer.alloc(2);
      await fh.read(head, 0, 2, 0);
    } finally {
      await fh.close();
    }
    if (head.length !== 2 || head[0] !== 0x4d || head[1] !== 0x5a) {
      return { ok: false, message: '下载到的文件不是有效 Windows 安装包' };
    }
    await fsp.rm(dest, { force: true });
    await fsp.rename(part, dest);
    return { ok: true, path: dest, filename: filename, bytes: received };
  } catch (e) {
    return { ok: false, message: (e && e.message) || String(e) };
  } finally {
    try { await fsp.rm(part, { force: true }); } catch (e) { /* ignore */ }
  }
}

function launchInstaller(installerPath) {
  const p = String(installerPath || '');
  if (!p || !fs.existsSync(p)) return { ok: false, message: '更新包不存在，请重新下载' };
  try {
    const child = spawn(p, ['/S', '--updated'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return { ok: true };
  } catch (e) {
    return { ok: false, message: '启动安装程序失败: ' + ((e && e.message) || e) };
  }
}

/* 更新安装前把更新日志写到 userData，由渲染层在展示后记录版本 */
const PENDING_FILE = 'update-pending.json';
const stripV = (v) => String(v || '').trim().replace(/^v/i, '');

function savePendingUpdate(userDataDir, info) {
  const dir = String(userDataDir || '');
  if (!dir) return false;
  const d = info || {};
  const payload = {
    fromVersion: stripV(d.fromVersion),
    toVersion: stripV(d.toVersion),
    releaseName: String(d.releaseName || ''),
    publishedAt: String(d.publishedAt || ''),
    notes: String(d.notes || ''),
    savedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, PENDING_FILE), JSON.stringify(payload), 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

function readUpdateNotes(userDataDir, currentVersion) {
  const version = stripV(currentVersion);
  const bundled = require('./renderer/release-notes.json')[version] || '';
  const pending = readPendingUpdate(userDataDir, version);
  return {
    ok: true, version, ...pending,
    notes: pending?.notes.trim() || bundled,
  };
}

function readPendingUpdate(userDataDir, currentVersion) {
  const dir = String(userDataDir || '');
  if (!dir) return null;
  const file = path.join(dir, PENDING_FILE);
  try {
    if (!fs.existsSync(file)) return null;
    let d = null;
    try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { d = null; }
    const cur = stripV(currentVersion);
    const to = stripV(d?.toVersion);
    if (!to || compareVersions(cur, to) > 0) fs.rmSync(file, { force: true });
    if (!cur || to !== cur) return null;
    return {
      ok: true,
      version: cur,
      fromVersion: stripV(d.fromVersion),
      releaseName: String(d.releaseName || ''),
      publishedAt: String(d.publishedAt || ''),
      notes: String(d.notes || ''),
    };
  } catch (e) {
    return null;
  }
}

module.exports = {
  GITEE_OWNER,
  GITEE_REPO,
  parseVersion,
  compareVersions,
  pickInstallerAsset,
  fetchLatestRelease,
  checkForUpdates,
  downloadInstaller,
  launchInstaller,
  savePendingUpdate,
  readUpdateNotes,
};
