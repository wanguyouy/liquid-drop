/* ============================================================
 * 渲染层自检:假 DOM + vm 里跑真的 common.js / app.js / tgl-local.js
 * ------------------------------------------------------------
 * 本机 electron.exe 起不来(GUI 会话被限制,--version 都直接退出),
 * 所以用最小 DOM 实现顶替浏览器,把真脚本原样跑一遍。
 * 只实现被测代码真正用到的那部分 API:
 *   getElementById / createElement / 选择器(后代 + 逗号 + #id/.cls/tag)
 *   classList / dataset / closest / replaceWith / 事件冒泡 / innerHTML 解析
 * 跑法:node test/renderer-test.js
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const R = path.join(__dirname, '..', 'renderer');

/* ---------------- 最小 DOM ---------------- */
const VOID_TAGS = new Set(['img', 'input', 'br', 'hr', 'meta', 'link', 'source', 'col']);

function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttrs(text) {
  const out = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(text))) {
    const v = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    out[m[1].toLowerCase()] = decodeEntities(v);
  }
  return out;
}

class El {
  constructor(tag, doc) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.ownerDocument = doc || null;
    this.attributes = {};
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this._events = {};
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.checked = false;
    this.disabled = false;
    this.value = '';
    this.alt = '';
    this.src = '';
  }

  get id() { return this.attributes.id || ''; }
  set id(v) { this.attributes.id = String(v); }
  get className() { return this.attributes.class || ''; }
  set className(v) { this.attributes.class = String(v); }

  get classList() {
    const self = this;
    const list = () => String(self.attributes.class || '').split(/\s+/).filter(Boolean);
    const save = (arr) => { self.attributes.class = arr.join(' '); };
    return {
      add: (...cs) => { const a = list(); for (const c of cs) if (!a.includes(c)) a.push(c); save(a); },
      remove: (...cs) => save(list().filter((c) => !cs.includes(c))),
      contains: (c) => list().includes(c),
      toggle: (c, force) => {
        const has = list().includes(c);
        const want = force === undefined ? !has : !!force;
        if (want && !has) save(list().concat([c]));
        if (!want && has) save(list().filter((x) => x !== c));
        return want;
      },
    };
  }

  get dataset() {
    const self = this;
    return new Proxy({}, {
      get(_t, k) {
        const key = 'data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        return self.attributes[key];
      },
      set(_t, k, v) {
        const key = 'data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        self.attributes[key] = String(v);
        return true;
      },
    });
  }

  get childElementCount() { return this.children.filter((c) => c instanceof El).length; }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() { return null; }

  get textContent() {
    return this.children.map((c) => (c instanceof El ? c.textContent : String(c.text))).join('');
  }
  set textContent(v) {
    this.children = [];
    this.appendText(String(v));
  }

  get innerHTML() {
    return this.children.map((c) => (c instanceof El ? c.outerHTML : String(c.text))).join('');
  }
  set innerHTML(html) {
    this.children = [];
    const frag = parseHTML(String(html), this.ownerDocument);
    for (const c of frag.children) {
      c.parentNode = this;
      this.children.push(c);
    }
  }

  /* 文本节点用 {text} 表示并留在 children 里,顺序才不会和元素乱掉 */
  appendText(str) {
    if (!str) return;
    const last = this.children[this.children.length - 1];
    if (last && !(last instanceof El)) last.text += str;
    else this.children.push({ text: str });
  }

  get outerHTML() {
    const cls = this.attributes.class ? ' class="' + this.attributes.class + '"' : '';
    const id = this.attributes.id ? ' id="' + this.attributes.id + '"' : '';
    const tag = this.tagName.toLowerCase();
    if (VOID_TAGS.has(tag)) return '<' + tag + id + cls + '>';
    return '<' + tag + id + cls + '>' + this.innerHTML + '</' + tag + '>';
  }

  appendChild(node) {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }
  removeChild(node) {
    const i = this.children.indexOf(node);
    if (i >= 0) this.children.splice(i, 1);
    node.parentNode = null;
    return node;
  }
  replaceWith(node) {
    const p = this.parentNode;
    if (!p) return;
    const i = p.children.indexOf(this);
    if (i < 0) return;
    node.parentNode = p;
    p.children[i] = node;
    this.parentNode = null;
  }

  matches(sel) {
    // 只支持单个复合选择器:tag#id.cls1.cls2
    const m = /^([a-zA-Z][\w-]*)?((?:[#.][\w-]+)*)$/.exec(String(sel).trim());
    if (!m) return false;
    if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
    const rest = m[2] || '';
    const parts = rest.match(/[#.][\w-]+/g) || [];
    for (const p of parts) {
      if (p[0] === '#' && this.id !== p.slice(1)) return false;
      if (p[0] === '.' && !this.classList.contains(p.slice(1))) return false;
    }
    return true;
  }

  querySelectorAll(sel) {
    const groups = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
    const result = [];
    const walk = (node) => {
      for (const c of node.children) {
        if (!(c instanceof El)) continue;
        for (const g of groups) {
          const chain = g.split(/\s+/).filter(Boolean);
          if (matchesChain(c, chain)) { if (!result.includes(c)) result.push(c); break; }
        }
        walk(c);
      }
    };
    walk(this);
    return result;
  }

  querySelector(sel) {
    const all = this.querySelectorAll(sel);
    return all.length ? all[0] : null;
  }

  closest(sel) {
    let n = this;
    while (n) {
      if (n instanceof El && n.matches(sel)) return n;
      n = n.parentNode;
    }
    return null;
  }

  addEventListener(type, fn) {
    (this._events[type] = this._events[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    const a = this._events[type] || [];
    const i = a.indexOf(fn);
    if (i >= 0) a.splice(i, 1);
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    let n = this;
    while (n) {
      const list = n._events && n._events[ev.type];
      if (list) for (const fn of list.slice()) fn(ev);
      n = n.parentNode;
    }
    return true;
  }
  click() {
    this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
  }
}

function matchesChain(el, chain) {
  if (!chain.length) return false;
  if (!el.matches(chain[chain.length - 1])) return false;
  let i = chain.length - 2;
  let n = el.parentNode;
  while (i >= 0) {
    if (!n || !(n instanceof El)) return false;
    if (n.matches(chain[i])) i -= 1;
    n = n.parentNode;
  }
  return true;
}

function parseHTML(html, doc) {
  const root = new El('#fragment', doc);
  const stack = [root];
  let i = 0;
  const addText = (t) => {
    if (!t) return;
    const top = stack[stack.length - 1];
    top.appendText(decodeEntities(t));
  };
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { addText(html.slice(i)); break; }
    if (lt > i) addText(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) {
      const e = html.indexOf('-->', lt);
      i = e < 0 ? html.length : e + 3;
      continue;
    }
    const gt = findTagEnd(html, lt);
    if (gt < 0) { addText(html.slice(lt)); break; }
    const raw = html.slice(lt + 1, gt);
    if (raw[0] === '/') {
      const name = raw.slice(1).trim().toLowerCase();
      for (let k = stack.length - 1; k > 0; k -= 1) {
        if (stack[k].tagName.toLowerCase() === name) { stack.length = k; break; }
      }
      i = gt + 1;
      continue;
    }
    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1) : raw;
    const sp = body.search(/\s/);
    const name = (sp < 0 ? body : body.slice(0, sp)).trim();
    const attrs = parseAttrs(sp < 0 ? '' : body.slice(sp));
    const el = new El(name, doc);
    el.attributes = attrs;
    const top = stack[stack.length - 1];
    el.parentNode = top;
    top.children.push(el);
    if (!selfClose && !VOID_TAGS.has(name.toLowerCase())) stack.push(el);
    i = gt + 1;
  }
  return root;
}

function findTagEnd(html, start) {
  let q = null;
  for (let i = start + 1; i < html.length; i += 1) {
    const c = html[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '>') return i;
  }
  return -1;
}

/* 从真 index.html 里把带 id 的元素建出来(只要 id + class,
   结构对被测代码不重要:列表内容是 renderTglList 现生成的) */
function createDocument(htmlFile) {
  const html = fs.readFileSync(htmlFile, 'utf8');
  const doc = {
    _els: new Map(),
    createElement(tag) { return new El(tag, doc); },
    createTextNode(t) { return { text: String(t) }; },
    getElementById(id) { return doc._els.get(id) || null; },
    querySelector(sel) { return doc.body.querySelector(sel); },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
    addEventListener() {},
  };
  doc.body = new El('body', doc);
  doc.documentElement = new El('html', doc);
  const tagRe = /<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  let m;
  while ((m = tagRe.exec(html))) {
    const attrs = parseAttrs(m[2]);
    if (!attrs.id) continue;
    const el = new El(m[1], doc);
    el.attributes = attrs;
    el.checked = 'checked' in attrs;
    el.parentNode = doc.body;
    doc.body.children.push(el);
    doc._els.set(attrs.id, el);
  }
  return doc;
}

/* ---------------- 假 window.bili ---------------- */
const now = Date.now();
const ITEMS = [
  { id: 'a1', source: 'cache', kind: 'image', ext: 'jpg', size: 210 * 1024, playable: true, complete: true, mtime: now - 3600e3 },
  { id: 'a2', source: 'cache', kind: 'image', ext: 'webp', size: 30 * 1024, playable: true, complete: true, mtime: now - 7200e3 },
  { id: 'a3', source: 'media_cache', kind: 'video', ext: 'mp4', size: 8 * 1024 * 1024, playable: false, complete: false, mtime: now - 600e3 },
  { id: 'a4', source: 'cache', kind: 'video', ext: 'webm', size: 16 * 1024, playable: true, complete: true, mtime: now - 120e3 },
  { id: 'a5', source: 'cache', kind: 'image', ext: 'jpg', size: 5 * 1024, playable: true, complete: true, mtime: now - 900e3 },
  { id: 'a6', source: 'media_cache', kind: 'video', ext: 'mp4', size: 1536 * 1024, playable: true, complete: true, mtime: now - 3600e3 },
];
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const ok = (v) => Promise.resolve(v);
const noop = () => {};

/* 公众号图集的假解析结果:两档(原图 / 压缩图),封面排在第一张,与主进程返回结构一致 */
const WX_ARTICLE = {
  ok: true, platform: 'wechat', kind: 'images',
  title: '初秋偶尔拍一下三次元题材', count: 2, hasCover: true,
  modes: [
    {
      key: 'original', label: '无水印原图', totalText: '83.0 MB', totalBytes: 85026905,
      images: [
        { url: 'https://mmbiz.qpic.cn/cover/0?wx_fmt=jpeg', fallback: '', thumb: 'https://mmbiz.qpic.cn/cover/0?wx_fmt=jpeg', width: 0, height: 0, size: 120000, sizeText: '117 KB', label: '封面' },
        { url: 'https://wxapp.tc.qq.com/orig1?x=1', fallback: 'https://mmbiz.qpic.cn/comp1/0?wx_fmt=jpeg', thumb: 'https://mmbiz.qpic.cn/comp1/0?wx_fmt=jpeg', width: 2560, height: 3840, size: 43436654, sizeText: '41.4 MB' },
        { url: 'https://wxapp.tc.qq.com/orig2?x=2', fallback: 'https://mmbiz.qpic.cn/comp2/0?wx_fmt=jpeg', thumb: 'https://mmbiz.qpic.cn/comp2/0?wx_fmt=jpeg', width: 2560, height: 3840, size: 41590251, sizeText: '39.7 MB' },
      ],
    },
    {
      key: 'compressed', label: '压缩图', totalText: '2.5 MB', totalBytes: 2549831,
      images: [
        { url: 'https://mmbiz.qpic.cn/cover/0?wx_fmt=jpeg', fallback: '', thumb: 'https://mmbiz.qpic.cn/cover/0?wx_fmt=jpeg', width: 0, height: 0, size: 120000, sizeText: '117 KB', label: '封面' },
        { url: 'https://mmbiz.qpic.cn/comp1/0?wx_fmt=jpeg', fallback: '', thumb: 'https://mmbiz.qpic.cn/comp1/0?wx_fmt=jpeg', width: 2560, height: 3840, size: 1385631, sizeText: '1.3 MB' },
        { url: 'https://mmbiz.qpic.cn/comp2/0?wx_fmt=jpeg', fallback: '', thumb: 'https://mmbiz.qpic.cn/comp2/0?wx_fmt=jpeg', width: 2560, height: 3840, size: 1164200, sizeText: '1.1 MB' },
      ],
    },
  ],
};

function makeBili(log) {
  return {
    tglProbe: () => ok({ ok: true, tdata: 'C:\\Users\\test\\AppData\\Roaming\\Telegram Desktop\\tdata', fileCount: 926, bytes: 1093794296, keyOk: true }),
    tglScan: () => ok({
      ok: true, tdata: 'C:\\tdata', items: ITEMS,
      stat: { image: 3, video: 3, audio: 0 }, bytes: 9900000,
      locked: 0, unknown: 474, dupes: 0, fileCount: 926, ms: 2900,
    }),
    tglThumb: (id) => { log.thumb += 1; return ok(id === 'a3' ? { ok: false } : { ok: true, dataUrl: PIXEL }); },
    tglPickDir: () => ok({ ok: true, dir: 'D:\\导出' }),
    tglExport: (args) => { log.export += 1; log.lastExport = args; return ok({ ok: true, dest: 'D:\\导出\\Telegram本地缓存', count: args.ids.length, written: args.ids.length, skipped: 0, bytes: 1234567 }); },
    tglOpen: () => ok({ ok: true }),
    onTglProgress: (cb) => { log.progress = cb; },
    checkLogin: () => ok({ loggedIn: false }),
    ffmpegCheck: () => ok({ ok: true, path: 'ffmpeg' }),
    wxvStatus: () => ok({}),
    wxvCacheInfo: () => { log.wxSteps = (log.wxSteps || []).concat('info'); return ok({ ok: true, running: [], targets: ['a/Code Cache', 'b/Cache'], backups: [], pageSeen: 0 }); },
    wxvCacheClear: () => { log.wxSteps = (log.wxSteps || []).concat('clear'); return ok({ ok: true, message: '已清理 2 个目录' }); },
    wxvStart: () => { log.wxSteps = (log.wxSteps || []).concat('start'); return ok({ ok: true, port: 8899 }); },
    wxvInstallCert: () => { log.wxSteps = (log.wxSteps || []).concat('cert'); return ok({ ok: true }); },
    emojiStatus: () => ok({ tool: { found: true, version: 'x' } }),
    emojiAccounts: () => ok({ ok: true, accounts: [] }),
    pickSave: () => ok(log.pickSavePath || ''),
    resolveVideo: (text) => {
      log.lastBiliResolve = text;
      return ok({
        ok: true, bvid: 'BV1xx411c7mD', aid: 1, title: 'B站测试视频', owner: 'UP主', duration: 125,
        cover: 'https://i0.hdslb.com/test-cover.jpg',
        pages: [{ cid: 11, page: 1, part: '正片', duration: 125 }],
      });
    },
    getPlayurl: () => ok({
      ok: true,
      videos: [{ id: 80, name: '1080P', codecs: 'avc1', sizeMB: 12, urls: ['https://v.test/v.mp4'] }],
      audios: [{ id: 30280, bandwidth: 1, urls: ['https://a.test/a.m4s'] }],
    }),
    downloadStreams: (args) => { log.biliStreams = (log.biliStreams || []).concat([args]); return ok({ ok: true }); },
    mux: (args) => { log.biliMux = (log.biliMux || []).concat([args]); return ok({ ok: true }); },
    cleanup: () => ok({ ok: true }),
    resolveDyVideo: (text) => {
      log.lastDyResolve = text;
      return ok({ ok: true, id: '1234567890123456789', kind: 'note' });
    },
    fetchDyVideo: () => ok(log.dyFetchResult || {
      ok: true, kind: 'images', title: '抖音图集测试',
      images: [['https://p3.douyinpic.com/1.jpg'], ['https://p3.douyinpic.com/2.jpg']],
      cover: 'https://p3.douyinpic.com/1.jpg',
    }),
    downloadDyVideo: (args) => {
      log.lastDyVideo = args;
      if (args.parts) {
        const files = [];
        if (args.parts.image) files.push(args.destDir + '\\p.jpg');
        if (args.parts.mp3) files.push(args.destDir + '\\p.mp3');
        if (args.parts.mp4) files.push(args.destDir + '\\p.mp4');
        return ok({ ok: true, files: files, dir: args.destDir, dest: files.length === 1 ? files[0] : args.destDir });
      }
      return ok({ ok: true, dest: args.dest });
    },
    downloadDyImages: (args) => {
      log.lastDyImages = args;
      return ok({ ok: true, dir: 'D:\\图集\\抖音图集测试', saved: args.images.length, failed: 0 });
    },
    queueList: () => ok(log.queueTasks || []),
    queueAdd: (args) => {
      log.queueAdds = (log.queueAdds || []).concat([args]);
      const manual = args && args.engine === 'manual';
      const task = {
        id: manual ? ('qm' + ((log.manualSeq = (log.manualSeq || 0) + 1))) : 'qnew',
        engine: manual ? 'manual' : 'telegramMt',
        platform: (args && args.platform) || '',
        kind: (args && args.kind) || '',
        link: (args && args.link) || '',
        dest: (args && args.dest) || '',
        title: (args && args.title) || '',
        cover: (args && args.cover) || '',
        itemIndex: (args && args.itemIndex) || 0,
        status: manual ? 'downloading' : 'queued',
        received: 0,
        total: Number(args && args.total) || 0,
        error: '',
      };
      if (manual) {
        const tasks = log.queueTasks || [];
        const old = tasks.find((t) => t.engine === 'manual' && t.link === task.link &&
          t.dest === task.dest && t.kind === task.kind && t.status !== 'downloading');
        if (old) {
          Object.assign(old, task, { id: old.id, status: 'downloading', received: 0, total: task.total, error: '' });
          return ok({ ok: true, task: Object.assign({}, old), reused: true });
        }
        log.queueTasks = [task].concat(tasks);
        if (log.queueUpdate) log.queueUpdate({ tasks: log.queueTasks.map((t) => Object.assign({}, t)) });
      }
      return ok({ ok: true, task: task });
    },
    queueUpdate: (id, patch) => {
      log.queueUpdates = (log.queueUpdates || []).concat([{ id: id, patch: patch }]);
      log.queueTasks = (log.queueTasks || []).map((t) => (t.id === id ? Object.assign({}, t, patch) : t));
      const task = log.queueTasks.find((t) => t.id === id) || Object.assign({ id: id }, patch);
      return ok({ ok: true, task: task });
    },
    queueRemove: (id) => { log.queueRemoved = id; return ok({ ok: true }); },
    queueRetry: (id) => { log.queueRetried = id; return ok({ ok: true }); },
    queueClearDone: () => ok({ ok: true }),
    queueOpen: (p) => { log.queueOpened = p; return ok({ ok: true }); },
    onQueueUpdate: (cb) => { log.queueUpdate = cb; },
    probeTelegramMt: (args) => {
      log.lastMtProbe = args;
      return ok({ ok: true, resumedFrom: 1048576, total: 4194304, canResume: true });
    },
    downloadTelegramMt: (args) => {
      log.mtCalls = (log.mtCalls || []).concat([args]);
      if (log.mtFail) return ok({ ok: false, message: '模拟断网', keepPart: true, dest: args.dest });
      return ok({ ok: true, dest: args.dest, bytes: 4194304, resumedFrom: 1048576 });
    },
    pickDir: () => ok('D:\\图集'),
    fetchWechatArticle: () => ok(WX_ARTICLE),
    downloadWechatImages: (args) => { log.wxDownload += 1; log.lastWx = args; return ok({ ok: true, dir: 'D:\\图集\\初秋偶尔拍一下三次元题材', saved: args.images.length, failed: 0 }); },
    onDlProgress: (cb) => { (log.dlProgressCbs = log.dlProgressCbs || []).push(cb); },
    onLoginSuccess: noop,
    onWxvCaptured: noop, onWxvLog: noop, onWxvStatus: noop, onWxvFeed: noop,
    onEmojiLog: noop, onEmojiProgress: noop, onEmojiDone: noop,
    updateCheck: () => ok({ ok: true, updateAvailable: false, currentVersion: '1.0.1' }),
    updatePendingNotes: () => ok({ ok: false }),
    onUpdateProgress: (cb) => { log.updateProgress = cb; },
    clipboardRead: () => ok(log.clipboardText || ''),
    onClipboardText: (cb) => { log.clipboardCb = cb; },
  };
}

/* ---------------- 断言 ---------------- */
const checks = [];
function check(name, pass, detail) {
  checks.push({ name, pass: !!pass, detail: detail === undefined ? '' : String(detail).replace(/\s+/g, ' ').slice(0, 160) });
  console.log((pass ? 'PASS  ' : 'FAIL  ') + name + (detail !== undefined ? '  →  ' + String(detail).replace(/\s+/g, ' ').slice(0, 120) : ''));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async function main() {
  const doc = createDocument(path.join(R, 'index.html'));
  const log = {
    thumb: 0, export: 0, lastExport: null, progress: null, wxDownload: 0, lastWx: null, wxSteps: [], confirmResult: true,
    clipboardText: 'https://www.bilibili.com/video/BV1xx411c7mD',
  };
  const sandbox = {
    document: doc,
    console,
    confirm: () => log.confirmResult !== false,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Map, Set, Array, Object, JSON, Date, Math, String, Number, Boolean, RegExp, Error,
    Intl,
    IntersectionObserver: undefined, // 走降级路径:全部立即请求缩略图
    Event: function (t) { return { type: t, preventDefault() {} }; },
  };
  sandbox.window = sandbox;
  sandbox.window.bili = makeBili(log);
  const ctx = vm.createContext(sandbox);

  const run = (f) => vm.runInContext(fs.readFileSync(path.join(R, f), 'utf8'), ctx, { filename: f });
  const evalIn = (code) => vm.runInContext(code, ctx);

  let loadError = '';
  try {
    run('common.js');
    run('app.js');
    run('tgl-local.js');
  } catch (e) { loadError = (e && e.stack) || String(e); }
  check('三个脚本能无异常加载', !loadError, loadError.slice(0, 300));

  await wait(60); // 等自动 probe 的 promise 落地

  const st = (id) => evalIn("document.getElementById('" + id + "').textContent");
  const has = (id, cls) => evalIn("document.getElementById('" + id + "').classList.contains('" + cls + "')");

  check('启动时读取剪贴板并自动填入支持链接',
    evalIn("document.getElementById('shareInput').value") === 'https://www.bilibili.com/video/BV1xx411c7mD' &&
    /识别到:哔哩哔哩/.test(st('platformBadge')),
    evalIn("document.getElementById('shareInput').value") + ' / ' + st('platformBadge'));

  /* 1. 进界面自动探测 */
  check('自动探测 tdata 并显示', /已找到数据目录/.test(st('tglStatus')), st('tglStatus').slice(0, 70));

  /* 2. 扫描 */
  evalIn("document.getElementById('tglScanBtn').click()");
  await wait(80);
  const n1 = evalIn("document.querySelectorAll('#tglList .tgl-item').length");
  check('扫描后 6 条全渲染(小文件默认不过滤)', n1 === 6, n1 + ' 条');
  check('统计里带总数 6', /共 6 条/.test(st('tglCount')), st('tglCount'));
  check('筛选行/导出行显示出来', !has('tglFilters', 'hidden') && !has('tglExportRow', 'hidden'), '');
  check('缺索引的视频有 warn 标记', evalIn("document.querySelectorAll('#tglList .tgl-tag.warn').length") === 1, '');
  check('扫描文案含未识别数量', /未识别 474/.test(st('tglStatus')), st('tglStatus').slice(0, 90));

  /* 3. 缩略图(降级路径:全部立即请求) */
  await wait(120);
  const imgs = evalIn("document.querySelectorAll('#tglList img.tgl-media').length");
  const phs = evalIn("document.querySelectorAll('#tglList .tgl-ph').length");
  check('缩略图写回列表', imgs === 5 && phs === 1, 'img ' + imgs + ' / 占位 ' + phs);
  check('抽不出帧的那条降级成类型占位', evalIn("(function(){var e=document.querySelectorAll('#tglList .tgl-item');for(var i=0;i<e.length;i++){if(e[i].dataset.id==='a3'){var p=e[i].querySelector('.tgl-ph');return p?p.textContent:'img'}}return 'missing'})()") === '视频', '');

  /* 4. 点选(事件要冒泡到 #tglList 的委托监听) */
  evalIn("document.querySelector('#tglList .tgl-item').click()");
  await wait(40);
  check('点一下即选中 1 条', /已选 1 条/.test(st('tglCount')), st('tglCount'));
  check('选中态落在 class 上', evalIn("document.querySelectorAll('#tglList .tgl-item.on').length") === 1, '');

  /* 5. 全选 / 清空 */
  evalIn("document.getElementById('tglSelAllBtn').click()");
  await wait(40);
  check('全选 = 当前可见的 6 条', /已选 6 条/.test(st('tglCount')), st('tglCount'));
  evalIn("document.getElementById('tglSelNoneBtn').click()");
  await wait(40);
  check('清空后回到 0 条', !/已选/.test(st('tglCount')), st('tglCount'));

  /* 6. 筛选 */
  evalIn("var v=document.getElementById('tglKVideo'); v.checked=false; v.dispatchEvent({type:'change'})");
  await wait(60);
  check('关掉视频后剩 3 条图片', evalIn("document.querySelectorAll('#tglList .tgl-item').length") === 3, '');
  evalIn("var v=document.getElementById('tglKVideo'); v.checked=true; v.dispatchEvent({type:'change'}); var p=document.getElementById('tglOnlyPlayable'); p.checked=true; p.dispatchEvent({type:'change'})");
  await wait(60);
  check('「只看能播的视频」滤掉缺索引那条', evalIn("document.querySelectorAll('#tglList .tgl-item').length") === 5, '');

  evalIn("var p=document.getElementById('tglOnlyPlayable'); p.checked=false; p.dispatchEvent({type:'change'}); var k=document.getElementById('tglSkipSmall'); k.checked=true; k.dispatchEvent({type:'change'})");
  await wait(60);
  check('「隐藏 ≤20KB」滤掉 5KB 图与 16KB 圆视频', evalIn("document.querySelectorAll('#tglList .tgl-item').length") === 4, '');
  evalIn("var k=document.getElementById('tglSkipSmall'); k.checked=false; k.dispatchEvent({type:'change'})");
  await wait(60);

  /* 7. 导出 */
  evalIn("document.getElementById('tglSelAllBtn').click()");
  await wait(40);
  evalIn("document.getElementById('tglExportBtn').click()");
  await wait(120);
  check('导出成功文案', /已导出/.test(st('tglStatus')), st('tglStatus').slice(0, 80));
  check('导出入参带全部 6 个 id', !!(log.lastExport && log.lastExport.ids && log.lastExport.ids.length === 6), JSON.stringify(log.lastExport));
  check('导出后露出「打开导出目录」', !has('tglOpenBtn', 'hidden'), '');

  /* 8. 进度事件 */
  log.progress({ phase: 'export', done: 2, total: 4 });
  await wait(20);
  check('进度事件推动进度条到 50%', evalIn("document.getElementById('tglBar').style.width") === '50%', evalIn("document.getElementById('tglBar').style.width"));

  /* 9. 自定义路径 + 扫描失败的分支 */
  evalIn("document.getElementById('tglPath').value='D:\\\\no\\\\tdata'");
  sandbox.window.bili.tglProbe = () => ok({ ok: false, message: '这个路径不存在' });
  evalIn("(async function(){ await tglProbe(); })()");
  await wait(40);
  check('路径不对时给出提示', /这个路径不存在/.test(st('tglStatus')), st('tglStatus').slice(0, 60));

  /* 10. 公众号图集:识别 → 解析 → 两档下载 */
  evalIn("var s=document.getElementById('shareInput'); s.value='https://mp.weixin.qq.com/s/OwScMoYsAra3zFF8-sqcfA'; s.dispatchEvent({type:'input'})");
  await wait(20);
  check('公众号链接识别到徽章', st('platformBadge') === '识别到:微信公众号' && evalIn("document.getElementById('platformBadge').classList.contains('badge-wx')"), st('platformBadge'));
  evalIn("document.getElementById('parseBtn').click()");
  await wait(80);
  check('解析后显示标题', st('vTitle') === '初秋偶尔拍一下三次元题材', st('vTitle'));
  check('元信息含张数与体积', /图片消息/.test(st('vMeta')) && /2 张/.test(st('vMeta')) && /83\.0 MB/.test(st('vMeta')), st('vMeta'));
  check('元信息标明含封面', /含封面/.test(st('vMeta')), st('vMeta'));
  check('有封面时显示封面开关且默认勾选',
    !evalIn("document.getElementById('coverWrap').classList.contains('hidden')") && evalIn("document.getElementById('coverChk').checked"), '');
  const wxOpts = evalIn("document.querySelectorAll('#qualitySel option').length");
  check('清晰度下拉 = 原图/压缩图 两档', wxOpts === 2, wxOpts + ' 档');
  check('按钮文案为保存图集', /保存图集/.test(st('downloadBtn')), st('downloadBtn'));
  check('缩略图占位 3 张(封面+2)', evalIn("document.querySelectorAll('#imgStrip img').length") === 3, '');
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(80);
  check('默认下载原图(封面排第一,其余带压缩兜底)', !!(log.lastWx && log.lastWx.images.length === 3 && log.lastWx.images[0].length === 1 && log.lastWx.images[1].length === 2), JSON.stringify(log.lastWx && log.lastWx.images));
  check('封面带固定名 封面', !!(log.lastWx && Array.isArray(log.lastWx.names) && log.lastWx.names[0] === '封面' && log.lastWx.names[1] === ''), JSON.stringify(log.lastWx && log.lastWx.names));
  check('下载入参带目录与标题', !!(log.lastWx && log.lastWx.destDir === 'D:\\图集' && log.lastWx.title === '初秋偶尔拍一下三次元题材'), '');
  check('下载成功文案', /已保存 3 张/.test(st('dlStatus')), st('dlStatus').slice(0, 80));
  evalIn("document.getElementById('qualitySel').value='1'");
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(80);
  check('切到压缩图后不带原图兜底', !!(log.lastWx && log.lastWx.images[0].length === 1 && /^https:\/\/mmbiz/.test(log.lastWx.images[0][0])), JSON.stringify(log.lastWx && log.lastWx.images[0]));
  /* 取消封面勾选:只下正文 2 张，names 也跟着缩短 */
  evalIn("document.getElementById('coverChk').checked=false");
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(80);
  check('取消勾选后只下正文图(不下载封面)',
    !!(log.lastWx && log.lastWx.images.length === 2 && log.lastWx.images.every((g) => !/cover/.test(g[0]))),
    JSON.stringify(log.lastWx && log.lastWx.images));
  check('取消勾选后 names 与图片对齐(无封面)，编号仍从 01 起',
    !!(log.lastWx && log.lastWx.names.length === 2 && log.lastWx.names.every((n) => n === '')),
    JSON.stringify(log.lastWx && log.lastWx.names));
  check('取消勾选后的成功文案报 2 张', /已保存 2 张/.test(st('dlStatus')), st('dlStatus').slice(0, 80));
  /* 重新解析别的平台:封面开关要收起，不能残留在下一份解析结果里 */
  evalIn("document.getElementById('coverChk').checked=true");
  const wxNoCover = JSON.parse(JSON.stringify(WX_ARTICLE));
  wxNoCover.hasCover = false;
  wxNoCover.modes.forEach((m) => { m.images = m.images.filter((it) => it.label !== '封面'); });
  sandbox.window.bili.fetchWechatArticle = () => ok(wxNoCover);
  evalIn("document.getElementById('parseBtn').click()");
  await wait(80);
  check('无封面的图集不显示封面开关',
    evalIn("document.getElementById('coverWrap').classList.contains('hidden')"), '');
  check('无封面图集元信息不写「含封面」', !/含封面/.test(st('vMeta')), st('vMeta'));
  sandbox.window.bili.fetchWechatArticle = () => ok(WX_ARTICLE);

  /* 11. MTProto 断点续传:探测进度 → 失败露重试 → 点重试复用同一路径 */
  const mtArgs = "({media:{docId:'1',accessHash:'2',kind:'document',size:4194304},dest:'D:/movie.mp4',title:'片子'})";
  log.mtFail = true;
  evalIn('runTelegramMtDownload(' + mtArgs + ')');
  await wait(80);
  check('续传探测把进度条定位到 25%', evalIn("document.getElementById('dlPct').textContent") === '25%', evalIn("document.getElementById('dlPct').textContent"));
  check('失败后只留兜底按钮，不再提示手动续传',
    !evalIn("document.getElementById('retryBtn').classList.contains('hidden')") && /进度已保留/.test(st('dlStatus')) && !/点「重试/.test(st('dlStatus')),
    st('dlStatus').slice(0, 80));
  check('探测拿到同一保存路径', !!(log.lastMtProbe && log.lastMtProbe.dest === 'D:/movie.mp4'), JSON.stringify(log.lastMtProbe));
  log.mtFail = false;
  evalIn("document.getElementById('retryBtn').click()");
  await wait(80);
  check('点重试直接复用上次参数，不再选文件',
    (log.mtCalls || []).length === 2 && log.mtCalls[1].dest === 'D:/movie.mp4',
    JSON.stringify((log.mtCalls || []).map((x) => x.dest)));
  check('续传成功后重试按钮收起',
    evalIn("document.getElementById('retryBtn').classList.contains('hidden')") && /已保存/.test(st('dlStatus')),
    st('dlStatus').slice(0, 80));

  /* 12. 下载队列：点下载=入队，解析不锁；任务行按 taskId 更新 */
  log.pickSavePath = 'D:\\队列\\b.mp4';
  log.queueAdds = [];
  evalIn("tgVideo = {mt:true, link:'https://t.me/c/1', title:'测试频道', items:[{docId:'1',size:4194304,filename:'a.mp4'},{docId:'2',size:2048,filename:'b.mp4'}]}");
  evalIn("document.getElementById('qualitySel').innerHTML='<option value=\"0\">a</option><option value=\"1\">b</option>'");
  evalIn("document.getElementById('qualitySel').value='1'");
  evalIn("document.getElementById('shareInput').value='https://t.me/c/1'");
  evalIn("dlPlatform='telegram'");
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(60);
  check('MTProto 下载改为入队，存链接与第几个媒体',
    !!(log.queueAdds && log.queueAdds.length === 1 &&
      log.queueAdds[0].link === 'https://t.me/c/1' && log.queueAdds[0].itemIndex === 1 &&
      log.queueAdds[0].dest === 'D:\\队列\\b.mp4'),
    JSON.stringify(log.queueAdds));
  check('入队后解析/下载按钮都不锁',
    !evalIn("document.getElementById('parseBtn').disabled") && !evalIn("document.getElementById('downloadBtn').disabled"));
  check('入队后清空输入框，可马上粘下一条', evalIn("document.getElementById('shareInput').value") === '');

  /* 12b. 图文混帖:选「全部下载」时选一次目录,整组入队且文件名不重名 */
  log.queueAdds = [];
  evalIn("tgVideo = {mt:true, link:'https://t.me/c/2', title:'图文帖', items:[{docId:'1',msgId:2473,kind:'photo',size:2048},{docId:'2',msgId:2474,kind:'photo',size:3072},{docId:'3',msgId:2475,kind:'document',mime:'video/mp4',size:4096}]}");
  evalIn("document.getElementById('qualitySel').innerHTML='<option value=\"all\">全部</option><option value=\"0\">图1</option>'");
  evalIn("document.getElementById('qualitySel').value='all'");
  evalIn("dlPlatform='telegram'");
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(60);
  check('整组下载:三条媒体全部入队', !!(log.queueAdds && log.queueAdds.length === 3), JSON.stringify(log.queueAdds && log.queueAdds.length));
  check('整组下载:itemIndex 覆盖全部媒体',
    !!(log.queueAdds && log.queueAdds.map((x) => x.itemIndex).join(',') === '0,1,2'),
    JSON.stringify(log.queueAdds && log.queueAdds.map((x) => x.itemIndex)));
  check('整组下载:保存到所选目录且文件名不重名',
    !!(log.queueAdds && log.queueAdds.every((x) => x.dest.indexOf('D:\\图集\\') === 0) &&
      new Set(log.queueAdds.map((x) => x.dest)).size === 3),
    JSON.stringify(log.queueAdds && log.queueAdds.map((x) => x.dest)));

  log.queueUpdate && log.queueUpdate({ tasks: [
    { id: 'qa', link: 'https://t.me/c/1', dest: 'D:\\队列\\a.mp4', title: '任务甲', status: 'downloading', received: 250, total: 1000, error: '' },
    { id: 'qb', link: 'https://t.me/c/2', dest: 'D:\\队列\\b.mp4', title: '任务乙', status: 'error', received: 100, total: 1000, error: '模拟断网' },
  ] });
  const qHtml = () => evalIn("document.getElementById('queueList').innerHTML");
  check('队列渲染出两条任务', /任务甲/.test(qHtml()) && /任务乙/.test(qHtml()), qHtml().slice(0, 120));
  check('失败任务露出重试按钮',
    /♻️/.test(qHtml()) &&
    evalIn("(function(){var row=document.getElementById('queueList').children[1].children[0];for(var i=0;i<row.children.length;i++){if(row.children[i].dataset&&row.children[i].dataset.qact==='retry')return row.children[i].dataset.qact;}return '';})()") === 'retry');
  check('失败原因显示在任务行', /模拟断网/.test(qHtml()));

  const queueNode = selector => evalIn("document.querySelector('#queueList " + selector + "')");
  const stableNodes = ['.qitem', '.bar', '.qbtn'].map(queueNode);
  for (let received = 251; received < 750; received += 5) {
    log.dlProgressCbs[0]({ key: 'queue', taskId: 'qa', received, total: 1000 });
  }
  log.dlProgressCbs[0]({ key: 'queue', taskId: 'qa', received: 750, total: 1000 });
  await wait(20);
  check('连续进度保留任务卡片、进度条和相邻任务按钮',
    ['.qitem', '.bar', '.qbtn'].every((sel, i) => stableNodes[i] && queueNode(sel) === stableNodes[i]));
  check('原进度条更新到 75%', stableNodes[1].style.width === '75%');
  check('进度按 taskId 只更新对应任务', /下载中 75%/.test(qHtml()), qHtml().slice(0, 200));
  check('另一条任务进度未被串改', /失败 10%/.test(qHtml()));

  evalIn("queueAction('qb','retry')");
  await wait(30);
  check('重试按钮走队列重试接口', log.queueRetried === 'qb', String(log.queueRetried));
  evalIn("queueAction('qa','del')");
  await wait(30);
  check('删除按钮走队列移除接口', log.queueRemoved === 'qa', String(log.queueRemoved));

  /* 12c. 普通视频/图集也进队列:带链接/封面,图集不记进度,重下回填并重新解析 */
  log.queueAdds = []; log.queueUpdates = []; log.queueTasks = []; log.manualSeq = 0;
  const wxLink = 'https://mp.weixin.qq.com/s/OwScMoYsAra3zFF8-sqcfA';
  evalIn("var si=document.getElementById('shareInput'); si.value='" + wxLink + "'; si.dispatchEvent({type:'input'})");
  evalIn("document.getElementById('parseBtn').click()");
  await wait(80);
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(100);
  const wxAdd = (log.queueAdds || []).find((a) => a.engine === 'manual');
  check('公众号图集下载记为队列任务(链接/封面/目录)',
    !!(wxAdd && wxAdd.platform === 'wechat' && wxAdd.kind === 'gallery' && wxAdd.link === wxLink &&
      wxAdd.dest === 'D:\\图集' && wxAdd.title === '初秋偶尔拍一下三次元题材' &&
      /^https:\/\/mmbiz\.qpic\.cn\/cover/.test(wxAdd.cover || '')),
    JSON.stringify(wxAdd));
  check('图集完成后任务收尾为 done 并更新目录',
    !!(log.queueUpdates || []).some((u) => u.patch && u.patch.status === 'done' && u.patch.dest === 'D:\\图集\\初秋偶尔拍一下三次元题材'),
    JSON.stringify(log.queueUpdates));
  const coverRowInfo = evalIn("(function(){var row=document.getElementById('queueList').children[0].children[0];var c=row.children[0];var acts=[];for(var i=0;i<row.children.length;i++){if(row.children[i].dataset&&row.children[i].dataset.qact)acts.push(row.children[i].dataset.qact);}return c.dataset.qact+'|'+c.dataset.url+'|'+(c.children[0]&&c.children[0].className)+'|'+acts.join(',')})()");
  check('队列行显示封面与重下按钮',
    coverRowInfo === 'cover|https://mmbiz.qpic.cn/cover/0?wx_fmt=jpeg|qcover-img|cover,open,redownload,del',
    coverRowInfo);
  check('图集任务行没有百分比和进度条',
    evalIn("document.getElementById('queueList').children[0].children.length") === 2 &&
    !/%/.test(st('queueList')),
    st('queueList').slice(0, 120));
  const wxTaskId = evalIn("queueTasks.find(function(t){return t.engine==='manual'&&t.platform==='wechat'}).id");
  evalIn("queueAction('" + wxTaskId + "','cover','https://mmbiz.qpic.cn/cover/0?wx_fmt=jpeg')");
  await wait(20);
  check('点封面打开大图预览',
    !has('coverModal', 'hidden') && evalIn("document.getElementById('coverModalImg').src") === 'https://mmbiz.qpic.cn/cover/0?wx_fmt=jpeg');
  evalIn("document.getElementById('coverModalImg').dispatchEvent({type:'error'})");
  await wait(20);
  check('封面加载失败关闭预览并气泡提示过期',
    has('coverModal', 'hidden') && !has('toast', 'hidden') && /封面加载失败/.test(st('toast')),
    st('toast'));
  evalIn("document.getElementById('shareInput').value=''");
  evalIn("queueAction('" + wxTaskId + "','redownload')");
  await wait(100);
  check('点重下回填原始链接并重新解析',
    evalIn("document.getElementById('shareInput').value") === wxLink && st('vTitle') === '初秋偶尔拍一下三次元题材',
    evalIn("document.getElementById('shareInput').value") + ' / ' + st('vTitle'));

  /* 12d. B站视频照旧走清晰度选项,下载行带封面且视频有进度 */
  log.queueAdds = []; log.queueUpdates = []; log.queueTasks = []; log.manualSeq = 0;
  log.pickSavePath = 'D:\\B站\\测试视频.mp4';
  evalIn("var si=document.getElementById('shareInput'); si.value='https://www.bilibili.com/video/BV1xx411c7mD'; si.dispatchEvent({type:'input'})");
  evalIn("document.getElementById('parseBtn').click()");
  await wait(100);
  check('B站解析后保留清晰度选项', /1080P/.test(st('qualitySel')), st('qualitySel'));
  sandbox.window.bili.downloadStreams = (args) => {
    log.biliStreams = (log.biliStreams || []).concat([args]);
    log.dlProgressCbs[0]({ key: 'cur:v', received: 500, total: 1000 });
    log.biliRowAtProgress = evalIn("document.getElementById('queueList').textContent");
    return ok({ ok: true });
  };
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(120);
  const bAdd = (log.queueAdds || []).find((a) => a.engine === 'manual');
  check('B站视频下载记为队列任务并带封面',
    !!(bAdd && bAdd.platform === 'bilibili' && bAdd.kind === 'video' &&
      bAdd.link === 'https://www.bilibili.com/video/BV1xx411c7mD' &&
      bAdd.cover === 'https://i0.hdslb.com/test-cover.jpg' && bAdd.dest === 'D:\\B站\\测试视频.mp4'),
    JSON.stringify(bAdd));
  check('B站视频下载进度同步到队列行', /下载中 50%/.test(log.biliRowAtProgress || ''), log.biliRowAtProgress);
  check('B站下载完成记录收尾为 done',
    !!(log.queueUpdates || []).some((u) => u.patch && u.patch.status === 'done' && u.patch.dest === 'D:\\B站\\测试视频.mp4'),
    JSON.stringify(log.queueUpdates));

  /* 12e. 抖音图集下载记队列,封面取首图 */
  log.queueAdds = []; log.queueUpdates = []; log.queueTasks = []; log.manualSeq = 0;
  const dyLink = 'https://v.douyin.com/XkRPD9RYKG4/';
  evalIn("var si=document.getElementById('shareInput'); si.value='" + dyLink + "'; si.dispatchEvent({type:'input'})");
  evalIn("document.getElementById('parseBtn').click()");
  await wait(100);
  check('抖音图集解析出张数', /2 张/.test(st('vMeta')), st('vMeta'));
  check('普通图集不显示 图/MP3/MP4 选项', has('dyPartsWrap', 'hidden'), '');
  evalIn("document.getElementById('downloadBtn').click()");
  await wait(100);
  const dyAdd = (log.queueAdds || []).find((a) => a.engine === 'manual');
  check('抖音图集下载记为队列任务(链接/封面/目录)',
    !!(dyAdd && dyAdd.platform === 'douyin' && dyAdd.kind === 'gallery' && dyAdd.link === dyLink &&
      dyAdd.cover === 'https://p3.douyinpic.com/1.jpg' && dyAdd.dest === 'D:\\图集' && dyAdd.title === '抖音图集测试'),
    JSON.stringify(dyAdd));
  check('抖音图集完成后目录收尾为实际子目录',
    !!(log.queueUpdates || []).some((u) => u.patch && u.patch.status === 'done' && u.patch.dest === 'D:\\图集\\抖音图集测试'),
    JSON.stringify(log.queueUpdates));

  /* 12f. 抖音单图配乐:显示 图/MP3/MP4 三个复选框,按勾选保存 */
  log.dyFetchResult = {
    ok: true, kind: 'video', title: '单图配乐测试', videoUrls: [],
    audioUrls: ['https://sf6-cdn-tos.douyinstatic.com/obj/ies-music/123.mp3'],
    imageUrls: ['https://p26-sign.douyinpic.com/a.jpg'],
    cover: 'https://p26-sign.douyinpic.com/a.jpg',
  };
  log.queueAdds = []; log.queueUpdates = []; log.queueTasks = []; log.manualSeq = 0;
  log.lastDyVideo = null;
  const slideLink = 'https://v.douyin.com/6XmJcYg2al4/';
  evalIn("var si=document.getElementById('shareInput'); si.value='" + slideLink + "'; si.dispatchEvent({type:'input'})");
  evalIn("document.getElementById('parseBtn').click()");
  await wait(100);
  check('抖音单图配乐显示图/MP3/MP4选项',
    !has('dyPartsWrap', 'hidden') &&
      evalIn("document.getElementById('dyPartImg').checked") === false &&
      evalIn("document.getElementById('dyPartMp3').checked") === false &&
      evalIn("document.getElementById('dyPartMp4').checked") === true,
    st('vMeta'));
  evalIn("document.getElementById('dyPartMp4').checked=false; document.getElementById('downloadBtn').click()");
  await wait(30);
  check('单图配乐全不勾选时提示至少选一项', /请至少勾选/.test(st('dlStatus')), st('dlStatus'));
  evalIn("document.getElementById('dyPartImg').checked=true; document.getElementById('dyPartMp3').checked=true; document.getElementById('dyPartMp4').checked=true; document.getElementById('downloadBtn').click()");
  await wait(100);
  const slideArgs = log.lastDyVideo || {};
  check('单图配乐下载传目录与三项勾选',
    slideArgs.destDir === 'D:\\图集' && slideArgs.dest === '' &&
      slideArgs.parts && slideArgs.parts.image === true && slideArgs.parts.mp3 === true && slideArgs.parts.mp4 === true &&
      Array.isArray(slideArgs.imageUrls) && slideArgs.imageUrls.length === 1 &&
      Array.isArray(slideArgs.audioUrls) && slideArgs.audioUrls.length === 1,
    JSON.stringify(slideArgs));
  check('单图配乐保存结果显示文件数', /已保存 3 个文件到:D:\\图集/.test(st('dlStatus')), st('dlStatus'));
  const slideAdd = (log.queueAdds || []).find((a) => a.engine === 'manual');
  check('单图配乐记为视频队列任务',
    !!(slideAdd && slideAdd.platform === 'douyin' && slideAdd.kind === 'video' && slideAdd.link === slideLink),
    JSON.stringify(slideAdd));
  log.dyFetchResult = null;
  log.lastDyVideo = null;

  /* 13. 侧栏导航：切模块只显示对应视图，自动展开其中的折叠卡
     （假 DOM 不支持属性选择器，用 .cls 遍历代替） */
  const viewIds = { download: 'viewDownload', wx: 'viewWx' };
  const navIds = { download: 'navDownload', wx: 'navWx' };
  const viewShown = (name) => evalIn("!document.getElementById('" + viewIds[name] + "').classList.contains('hidden')");
  const navActive = (name) => evalIn("document.getElementById('" + navIds[name] + "').classList.contains('active')");
  const clickNav = (name) => evalIn("document.getElementById('" + navIds[name] + "').click()");
  check('默认停在视频下载视图', viewShown('download') && !viewShown('wx'));
  clickNav('wx');
  await wait(20);
  check('点侧栏切到微信视频号', viewShown('wx') && navActive('wx') && !viewShown('download'));
  check('进入模块自动展开折叠卡', evalIn("document.getElementById('wxCard').open === true"));
  clickNav('download');
  await wait(20);
  check('能切回下载视图', viewShown('download') && !viewShown('wx'));

  /* 14. 视频号一键启动:微信未运行时清缓存 → 启动捕获 → 自动装证书 */
  evalIn("document.getElementById('navWx').click()");
  await wait(20);
  evalIn("document.getElementById('wxStartBtn').click()");
  await wait(40);
  check('一键启动串起清缓存+捕获+装证书',
    log.wxSteps.join('>') === 'info>clear>start>cert', log.wxSteps.join('>'));
  check('微信未运行时提示重开微信播放',
    /重开微信/.test(st('wxStatus')), st('wxStatus').slice(0, 100));
  check('高级工具默认收起',
    evalIn("!document.getElementById('wxAdvanced').open"));

  /* 15. 微信运行中也能一键启动:不清缓存,直接启动捕获并装证书 */
  sandbox.window.bili.wxvCacheInfo = () => {
    log.wxSteps = (log.wxSteps || []).concat('info');
    return ok({ ok: true, running: ['Weixin.exe', 'WeChatAppEx.exe'], targets: ['a/Code Cache'], backups: [], pageSeen: 0 });
  };
  log.wxSteps = [];
  evalIn("document.getElementById('wxStartBtn').click()");
  await wait(40);
  check('微信运行中一键启动不拒绝、跳过清缓存',
    log.wxSteps.join('>') === 'info>start>cert', log.wxSteps.join('>'));
  check('运行中启动成功并说明已跳过缓存清理',
    /一键启动完成/.test(st('wxStatus')) && /跳过缓存清理/.test(st('wxStatus')) && !/失败/.test(st('wxStatus')), st('wxStatus').slice(0, 140));

  /* 16. 云更新:检查到新版本 → 下载 → 确认后安装 */
  sandbox.window.bili.updateCheck = () => ok({
    ok: true, updateAvailable: true, currentVersion: '1.0.1', latestVersion: '1.0.2',
    releaseName: 'Liquid Drop v1.0.2', asset: { name: 'Liquid Drop Setup 1.0.2.exe', url: 'https://gitee.com/x.exe', size: 100 },
  });
  evalIn("document.getElementById('checkUpdateBtn').click()");
  await wait(40);
  check('检查到新版本后显示安装按钮',
    !has('installUpdateBtn', 'hidden') && /发现新版本 v1\.0\.2/.test(st('updateStatus')) && /下载并安装 v1\.0\.2/.test(st('installUpdateBtn')),
    st('updateStatus'));
  sandbox.window.bili.updateDownload = (v) => { log.updateDownloadVersion = v; return ok({ ok: true, path: 'C:/tmp/setup.exe', bytes: 100 }); };
  sandbox.window.bili.updateInstall = () => { log.updateInstalled = true; return ok({ ok: true, version: '1.0.2' }); };
  evalIn("document.getElementById('installUpdateBtn').click()");
  await wait(50);
  check('点击安装会下载并确认后调用安装接口',
    log.updateDownloadVersion === '1.0.2' && log.updateInstalled === true && /启动安装程序/.test(st('updateStatus')),
    st('updateStatus'));
  sandbox.window.bili.updateCheck = () => ok({ ok: true, updateAvailable: false, currentVersion: '1.0.2' });
  evalIn("document.getElementById('checkUpdateBtn').click()");
  await wait(40);
  check('已是最新版本时隐藏安装按钮并提示',
    has('installUpdateBtn', 'hidden') && /已是最新版本 v1\.0\.2/.test(st('updateStatus')),
    st('updateStatus'));

  const seenNotes = new Map();
  sandbox.window.localStorage = { getItem: k => seenNotes.get(k), setItem: (k,v) => seenNotes.set(k,v) };
  sandbox.window.bili.updatePendingNotes = () => ok({ ok: true, version: '1.0.1', notes: '首次安装' });
  await evalIn('maybeShowUpdateNotes()');
  check('全新安装不弹出日志', has('updateNotesModal', 'hidden') && seenNotes.get('lastRunVersion') === '1.0.1');
  seenNotes.clear();
  /* 16b. 更新完成后首次启动:弹出更新日志,正文按纯文本渲染 */
  sandbox.window.bili.updatePendingNotes = () => ok({
    ok: true, version: '1.0.2', fromVersion: '1.0.1',
    publishedAt: '2026-12-21T12:00:00Z',
    notes: '- 新增单图配乐导出\r\n- 修复图集原图下载',
  });
  evalIn('maybeShowUpdateNotes()');
  await wait(30);
  check('启动时读取待展示更新日志并弹窗',
    !has('updateNotesModal', 'hidden') && st('updateNotesTitle') === '已更新至 v1.0.2' &&
      /v1\.0\.1 → v1\.0\.2/.test(st('updateNotesMeta')) && /2026-12-21/.test(st('updateNotesMeta')) &&
      st('updateNotesBody') === '- 新增单图配乐导出\n- 修复图集原图下载',
    st('updateNotesTitle') + ' | ' + st('updateNotesMeta') + ' | ' + st('updateNotesBody'));
  evalIn("document.getElementById('updateNotesClose').click()");
  check('点关闭按钮隐藏更新日志弹窗', has('updateNotesModal', 'hidden'));
  await evalIn('maybeShowUpdateNotes()');
  check('同版本不重复弹出日志', has('updateNotesModal', 'hidden'));

  sandbox.window.bili.updatePendingNotes = () => ok({
    ok: true, version: '1.0.3',
    notes: '<img src=x onerror=alert(1)>',
  });
  evalIn('maybeShowUpdateNotes()');
  await wait(30);
  check('更新日志里的 HTML 只当纯文本显示',
    !has('updateNotesModal', 'hidden') && st('updateNotesBody') === '<img src=x onerror=alert(1)>' &&
      evalIn("document.getElementById('updateNotesBody').querySelector('img') === null"),
    st('updateNotesBody'));
  evalIn("document.getElementById('updateNotesModal').click()");
  check('点遮罩关闭更新日志弹窗', has('updateNotesModal', 'hidden'));

  /* 17. 剪贴板识别:只填支持的链接,不覆盖用户输入/聚焦内容/下载中内容 */
  const sendClip = (t) => log.clipboardCb(t);
  evalIn("var s=document.getElementById('shareInput'); s.value=''; s.dispatchEvent({type:'input'});");
  sendClip('今天天气不错，没有链接');
  check('剪贴板里不支持的文本不填入', evalIn("document.getElementById('shareInput').value") === '', evalIn("document.getElementById('shareInput').value"));
  const clipShare = '复制打开抖音，看看【测试】 https://v.douyin.com/abc123/ 其他文字';
  sendClip(clipShare);
  check('剪贴板里的支持链接自动填入并更新平台徽章',
    evalIn("document.getElementById('shareInput').value") === clipShare && /识别到:抖音/.test(st('platformBadge')),
    evalIn("document.getElementById('shareInput').value"));

  evalIn("var s=document.getElementById('shareInput'); s.value='https://mp.weixin.qq.com/s/OwScMoYsAra3zFF8-sqcfA'; s.dispatchEvent({type:'input'});");
  sendClip('https://www.bilibili.com/video/BV1yy411c7mE');
  check('用户自己改过输入框后不被剪贴板覆盖',
    evalIn("document.getElementById('shareInput').value") === 'https://mp.weixin.qq.com/s/OwScMoYsAra3zFF8-sqcfA',
    evalIn("document.getElementById('shareInput').value"));

  evalIn("var s=document.getElementById('shareInput'); s.value=''; s.dispatchEvent({type:'input'}); document.activeElement=s;");
  sendClip('https://www.bilibili.com/video/BV1zz411c7mF');
  check('输入框聚焦时不覆盖', evalIn("document.getElementById('shareInput').value") === '', evalIn("document.getElementById('shareInput').value"));
  evalIn("document.activeElement=null");
  sendClip('https://www.bilibili.com/video/BV1aa411c7mG');
  check('取消聚焦后新剪贴板链接可正常填入',
    evalIn("document.getElementById('shareInput').value") === 'https://www.bilibili.com/video/BV1aa411c7mG' && /识别到:哔哩哔哩/.test(st('platformBadge')),
    evalIn("document.getElementById('shareInput').value"));

  evalIn("var s=document.getElementById('shareInput'); s.value=''; s.dispatchEvent({type:'input'}); dlRunning=true;");
  sendClip('https://v.douyin.com/guard123/');
  check('下载中不覆盖输入框', evalIn("document.getElementById('shareInput').value") === '', evalIn("document.getElementById('shareInput').value"));
  evalIn("dlRunning=false; parsing=true;");
  sendClip('https://v.douyin.com/guard456/');
  check('解析中不覆盖输入框', evalIn("document.getElementById('shareInput').value") === '', evalIn("document.getElementById('shareInput').value"));
  evalIn("parsing=false");

  const failed = checks.filter((c) => !c.pass).length;
  const out = path.join(__dirname, 'result.json');
  fs.writeFileSync(out, JSON.stringify({ time: new Date().toISOString(), total: checks.length, failed, checks }, null, 2), 'utf8');
  console.log('\n' + (failed ? failed + ' 项失败' : '全部通过') + '(' + checks.length + ' 项) → ' + out);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('自检本身崩了:', (e && e.stack) || e);
  process.exit(2);
});
