/* ============================================================
 * 下载队列(Telegram MTProto)
 * ------------------------------------------------------------
 * 账本里只存「原始链接 + 保存路径 + 第几个媒体」，不存解析出来的
 * media 对象 —— Telegram 的 file_reference 会过期，存了迟早失效。
 * 每次执行任务都重新 fetchPost 拿最新 media，再交给现成的自动续传
 * 下载函数；.part 文件本身就是进度存档，所以退出应用也不会丢。
 *
 * 只执行 engine='telegramMt' 的任务；engine='manual' 是图集/视频的下载记录，
 * 由渲染层原有下载流程更新状态，退出后不自动续传，点重下才重新开始。
 * 任务状态:queued(排队) → downloading → done / error
 * 进度不走账本文件(太频繁)，而是用 dl:progress 带 taskId 广播；
 * 账本只在状态变化与每 2 秒节流时落盘。
 * ============================================================ */
'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

function newId() {
  return 'dl_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
}

function engineOf(t) {
  return t && t.engine === 'manual' ? 'manual' : 'telegramMt';
}

class DownloadQueue {
  constructor(opts) {
    const o = opts || {};
    this.file = path.join(String(o.userDataDir || '.'), 'downloads.json');
    this.fetchPost = o.fetchPost;              // ({link}) => { channel, items }
    this.download = o.download;                // (args, { onProgress }) => result
    this.probe = o.probe;                      // (partPath, media) => info
    this.send = o.send || (() => {});
    this.log = o.log || (() => {});
    this.maxParallel = Math.max(1, Number(o.maxParallel) || 3);
    this.tasks = [];
    this.running = new Set();
    this._saveChain = Promise.resolve();
    this._saveTimer = null;
  }

  /* ---------- 持久化 ---------- */
  async load() {
    let raw = '';
    try { raw = await fsp.readFile(this.file, 'utf8'); } catch (_) { /* 首次运行 */ }
    if (raw) {
      try {
        const data = JSON.parse(raw);
        if (data && Array.isArray(data.tasks)) this.tasks = data.tasks;
      } catch (e) {
        this.log('[队列] 账本损坏，已忽略:' + ((e && e.message) || e));
      }
    }
    /* 上次是下载中被关掉的：进程没了，任务不可能还在跑，全部回队列自动续；
       普通视频/图集记录不自动重跑，标成可重下的失败状态 */
    let restored = 0;
    for (const t of this.tasks) {
      t.engine = engineOf(t);
      if (t.engine === 'manual') {
        if (t.status === 'downloading' || t.status === 'queued') {
          t.status = 'error';
          t.error = '上次下载被中断，可重新下载';
        }
        continue;
      }
      if (t.status === 'downloading' || t.status === 'queued') {
        t.status = 'queued';
        t.error = '';
        restored += 1;
      }
      if (t.itemIndex === undefined) t.itemIndex = 0;
    }
    if (restored) this.log('[队列] 恢复 ' + restored + ' 个未完成任务');
    this.broadcast();
    /* 延后一点再开跑：等窗口建好、tdata 就绪，也避免启动瞬间几路并发 */
    setTimeout(() => this.kick(), 1500);
    return this.list();
  }

  /* 串行化写盘，避免节流保存和状态收尾同时写导致文件截断 */
  save() {
    this._saveChain = this._saveChain.then(async () => {
      const tmp = this.file + '.tmp';
      const data = { version: 1, savedAt: Date.now(), tasks: this.tasks };
      await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
      await fsp.rename(tmp, this.file);
    }).catch((e) => {
      this.log('[队列] 写账本失败:' + ((e && e.message) || e));
    });
    return this._saveChain;
  }

  /* 进度事件很密(每 1MB 一次)，不必每次都写盘 */
  throttleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.save();
    }, 2000);
  }

  flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    return this.save();
  }

  /* ---------- 对外视图 ---------- */
  public(t) {
    return {
      id: t.id,
      engine: engineOf(t),
      platform: t.platform || '',
      kind: t.kind || '',
      link: t.link,
      dest: t.dest,
      title: t.title,
      cover: t.cover || '',
      itemIndex: t.itemIndex || 0,
      status: t.status,
      received: t.received || 0,
      total: t.total || 0,
      error: t.error || '',
      createdAt: t.createdAt || 0,
      updatedAt: t.updatedAt || 0,
    };
  }

  list() { return this.tasks.map((t) => this.public(t)); }

  broadcast() { this.send('queue:update', { tasks: this.list() }); }

  /* ---------- 任务操作 ---------- */
  async add(input) {
    const a = input || {};
    const engine = a.engine === 'manual' ? 'manual' : 'telegramMt';
    const link = String(a.link || '').trim();
    const dest = String(a.dest || '').trim();
    const itemIndex = Math.max(0, Number(a.itemIndex) || 0);
    if (!link || !dest) return { ok: false, message: '缺链接或保存路径' };
    const platform = String(a.platform || '').slice(0, 24);
    const kind = String(a.kind || '').slice(0, 24);

    if (engine === 'manual') {
      /* 同一条链接/同一保存位置的重下：复用旧记录，不堆重复行 */
      const old = this.tasks.find((t) => engineOf(t) === 'manual' && t.link === link &&
        t.dest === dest && (t.kind || '') === kind && t.status !== 'downloading');
      if (old) {
        old.status = 'downloading';
        old.error = '';
        old.received = 0;
        old.total = Number(a.total) || 0;
        old.title = String(a.title || old.title || '').slice(0, 160);
        old.cover = String(a.cover || old.cover || '');
        old.updatedAt = Date.now();
        await this.save();
        this.broadcast();
        return { ok: true, task: this.public(old), reused: true };
      }
      const t = {
        id: newId(),
        engine: 'manual',
        platform: platform,
        kind: kind,
        link: link,
        dest: dest,
        itemIndex: 0,
        title: String(a.title || '未命名').slice(0, 160),
        cover: String(a.cover || ''),
        total: Number(a.total) || 0,
        received: 0,
        status: 'downloading',
        error: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.tasks.unshift(t);
      await this.save();
      this.broadcast();
      this.log('[队列] 记录 ' + t.title + ' → ' + t.dest);
      return { ok: true, task: this.public(t) };
    }

    /* 同一帖子同一个媒体同一个目标文件：已经在队列里就直接复用 */
    const dup = this.tasks.find((t) => engineOf(t) === 'telegramMt' && t.link === link && t.dest === dest &&
      (t.itemIndex || 0) === itemIndex && t.status !== 'done');
    if (dup) return { ok: true, task: this.public(dup), duplicate: true };

    const t = {
      id: newId(),
      engine: 'telegramMt',
      platform: platform || 'telegram',
      kind: kind || 'media',
      link: link,
      dest: dest,
      itemIndex: itemIndex,
      title: String(a.title || 'Telegram').slice(0, 160),
      cover: String(a.cover || ''),
      total: Number(a.total) || 0,
      received: 0,
      status: 'queued',
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.tasks.unshift(t);
    await this.save();
    this.broadcast();
    this.kick();
    this.log('[队列] 加入 ' + t.title + ' → ' + t.dest);
    return { ok: true, task: this.public(t) };
  }

  /* 普通视频/图集任务的状态由渲染层回报；只允许改展示与收尾字段 */
  async update(id, patch) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) return { ok: false, message: '任务不存在' };
    if (engineOf(t) !== 'manual') return { ok: false, message: '只支持更新普通任务记录' };
    const p = patch || {};
    if (p.status && ['downloading', 'done', 'error'].includes(p.status)) t.status = p.status;
    if (p.error !== undefined) t.error = String(p.error || '');
    if (p.dest !== undefined && String(p.dest || '').trim()) t.dest = String(p.dest).trim();
    if (p.received !== undefined) t.received = Number(p.received) || 0;
    if (p.total !== undefined) t.total = Number(p.total) || 0;
    if (p.cover !== undefined) t.cover = String(p.cover || '');
    if (p.title !== undefined && String(p.title || '').trim()) t.title = String(p.title).trim().slice(0, 160);
    t.updatedAt = Date.now();
    await this.save();
    this.broadcast();
    return { ok: true, task: this.public(t) };
  }

  async remove(id) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) return { ok: false, message: '任务不存在' };
    /* 正在下载的任务先不删：半路掐断连接容易留下半截分片，状态对不上 */
    if (t.status === 'downloading') return { ok: false, message: '正在下载，等它停下再移除' };
    this.tasks = this.tasks.filter((x) => x.id !== id);
    await this.save();
    this.broadcast();
    return { ok: true };
  }

  async retry(id) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t || engineOf(t) !== 'telegramMt' || t.status === 'done') return { ok: false, message: '任务不可重试' };
    t.status = 'queued';
    t.error = '';
    t.updatedAt = Date.now();
    await this.save();
    this.broadcast();
    this.kick();
    return { ok: true };
  }

  async clearDone() {
    this.tasks = this.tasks.filter((t) => t.status !== 'done');
    await this.save();
    this.broadcast();
    return { ok: true };
  }

  /* ---------- 调度 ---------- */
  kick() {
    let slots = this.maxParallel - this.running.size;
    if (slots <= 0) return;
    for (const t of this.tasks) {
      if (slots <= 0) break;
      if (engineOf(t) !== 'telegramMt') continue;
      if (t.status !== 'queued' || this.running.has(t.id)) continue;
      this.running.add(t.id);
      slots -= 1;
      this.runTask(t).catch((e) => {
        /* runTask 内部已兜住所有异常，这里只是最后一道保险 */
        this.log('[队列] 任务异常:' + ((e && e.message) || e));
        this.running.delete(t.id);
        this.kick();
      });
    }
  }

  async runTask(t) {
    t.status = 'downloading';
    t.error = '';
    this.broadcast();
    this.log('[队列] 开始 ' + t.title);
    try {
      if (typeof this.fetchPost !== 'function') throw new Error('解析函数未就绪');
      /* 链接才是真相：file_reference 会过期，必须重新解析 */
      const post = await this.fetchPost({ link: t.link });
      const items = (post && post.items) || [];
      const media = items[t.itemIndex || 0];
      if (!media) throw new Error('重新解析后找不到对应媒体（帖子内容可能变了）');

      t.total = Number(media.size) || t.total;
      /* 用真实分片大小修正账本里的旧进度，界面一上来就显示正确断点 */
      if (typeof this.probe === 'function') {
        try {
          const info = await this.probe(t.dest + '.part', media);
          if (info && info.usable) t.received = info.size;
        } catch (_) { /* 探测失败不影响下载 */ }
      }
      this.broadcast();

      const r = await this.download(
        { media: media, dest: t.dest, title: t.title },
        {
          onProgress: (p) => {
            t.received = p.received || 0;
            if (p.total) t.total = p.total;
            this.send('dl:progress', {
              key: 'queue', taskId: t.id, received: t.received, total: t.total,
            });
            this.throttleSave();
          },
        }
      );
      if (!r || !r.ok) throw new Error((r && r.message) || '下载失败');
      t.status = 'done';
      t.received = t.total;
      t.error = '';
      this.log('[队列] 完成 ' + t.title + ' → ' + t.dest);
    } catch (e) {
      t.status = 'error';
      t.error = (e && e.message) || String(e);
      this.log('[队列] 失败 ' + t.title + ': ' + t.error);
    } finally {
      t.updatedAt = Date.now();
      this.running.delete(t.id);
      await this.save();
      this.broadcast();
      this.kick();
    }
  }
}

module.exports = { DownloadQueue };
