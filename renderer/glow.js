/*!
 * Liquid Drop — 鼠标跟随高光
 * 只做一件事：把指针在控件内的相对坐标写成 CSS 变量 --mx / --my，
 * 真正的折射光由 style.css 里的 radial-gradient 画。独立脚本，删掉也能用。
 */
(function () {
  'use strict';

  var SELECTOR = '.btn, .nav-item, .qbtn, .cover-toggle, .more > summary';

  function paint(el, x, y) {
    var r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    /* 写像素偏移而非百分比：::after 用 transform 跟随，只触发合成不触发重绘 */
    el.style.setProperty('--mx', Math.round(x - r.left) + 'px');
    el.style.setProperty('--my', Math.round(y - r.top) + 'px');
  }

  /* 直接写、不排队：pointermove 已被浏览器按帧合并，
     两个 CSS 变量的写入开销远小于延迟一帧带来的迟滞感。 */
  function track(e) {
    var t = e.target;
    var el = t && t.closest ? t.closest(SELECTOR) : null;
    if (!el || el.disabled) return;
    paint(el, e.clientX, e.clientY);
  }

  /* pointerover 补第一帧：鼠标刚进入按钮、还没移动时也能点亮正确位置 */
  window.addEventListener('pointermove', track, { passive: true });
  window.addEventListener('pointerover', track, { passive: true });

  /* 键盘聚焦给一束居中光，鼠标 / 键盘体验一致 */
  window.addEventListener('focusin', function (e) {
    var t = e.target;
    var el = t && t.closest ? t.closest(SELECTOR) : null;
    if (!el) return;
    var r = el.getBoundingClientRect();
    paint(el, r.left + r.width / 2, r.top + r.height / 2);
  });
})();
