// 《樱云旮话 2027 Ver.（试阅版）》在线阅读室
// 基于 PDF.js 的流式、按需渲染阅读器：只把屏幕附近的书页绘制到画布，
// 离开阅读区域的书页会释放画布内存，手机与桌面共用同一份页面。
// 以 app.js 自身位置推导站点根路径：既能跑在本机 Node 服务，也能原样部署到
// 对象存储 / Pages 的任意子路径（例如 GitHub Pages 的 /<repo>/）而不需改代码。
import * as pdfjsLib from '../vendor/pdfjs/legacy-build/pdf.min.mjs';

const SITE_ROOT = new URL('../', import.meta.url);
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/legacy-build/pdf.worker.min.mjs', SITE_ROOT).href;

const root = document.documentElement;
const $ = (id) => document.getElementById(id);

const el = {
  topbar: $('topbar'),
  progressBar: $('progressBar'),
  reader: $('reader'),
  bookViewport: $('bookViewport'),
  book: $('book'),
  endNote: $('endNote'),
  dock: $('dock'),
  prevBtn: $('prevBtn'),
  nextBtn: $('nextBtn'),
  pageBtn: $('pageBtn'),
  currentPage: $('currentPage'),
  totalPages: $('totalPages'),
  zoomOutBtn: $('zoomOutBtn'),
  zoomInBtn: $('zoomInBtn'),
  zoomResetBtn: $('zoomResetBtn'),
  thumbsBtn: $('thumbsBtn'),
  shareBtn: $('shareBtn'),
  drawer: $('pageDrawer'),
  drawerBackdrop: $('drawerBackdrop'),
  closeDrawerBtn: $('closeDrawerBtn'),
  thumbs: $('thumbs'),
  jumpDialog: $('jumpDialog'),
  jumpForm: $('jumpForm'),
  pageInput: $('pageInput'),
  pageRange: $('pageRange'),
  jumpMinus: $('jumpMinus'),
  jumpPlus: $('jumpPlus'),
  jumpCancel: $('jumpCancel'),
  jumpTotal: $('jumpTotal'),
  jumpMax: $('jumpMax'),
  loading: $('loading'),
  loadingTrack: $('loadingTrack'),
  loadingFill: $('loadingFill'),
  loadingText: $('loadingText'),
  retryBtn: $('retryBtn'),
  toast: $('toast'),
};

const ZOOM_MIN = 1;
const ZOOM_MAX = 3;
const ZOOM_STEP = 0.1;
const MAX_CANVAS_AREA = 12_000_000;
const MAX_CANVAS_SIDE = 3200;

const state = {
  pdf: null,
  numPages: 0,
  token: null,
  pdfUrl: null,
  base: null,
  pages: new Map(),
  current: 1,
  lastThumbCurrent: null,
  zoom: 1,
  cssWidth: 0,
  scale: 1,
  candidates: new Set(),
  activeJobs: new Map(),
  concurrency: 2,
  visibleSupported: false,
  observer: null,
  renderedOnce: false,
  loadingDone: false,
  loadErrorShown: false,
  drawerOpen: false,
  scrollRaf: 0,
  resizeRaf: 0,
  loadingTask: null,
  coarse: false,
};

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function readToken() {
  const match = window.location.pathname.match(/\/r\/([A-Za-z0-9_-]{16,64})\/?$/);
  return match ? match[1] : null;
}

/* ───────────── 加载与错误状态 ───────────── */

function showLoadError(message) {
  state.loadErrorShown = true;
  state.loadingDone = false;
  root.dataset.state = 'error';
  el.loading.hidden = false;
  el.loading.classList.remove('is-done');
  el.loading.classList.add('is-error');
  el.loading.setAttribute('aria-hidden', 'false');
  el.loadingText.textContent = message;
  el.retryBtn.hidden = false;
}

function finishLoading() {
  if (state.loadingDone) return;
  state.loadingDone = true;
  root.dataset.state = 'reading';
  el.endNote.hidden = false;
  el.loading.classList.add('is-done');
  el.loading.setAttribute('aria-hidden', 'true');
  window.setTimeout(() => {
    if (state.loadingDone) el.loading.hidden = true;
  }, 640);
}

function onDocumentProgress({ loaded, total }) {
  if (state.loadingDone || state.loadErrorShown || !total) return;
  const ratio = clamp(loaded / total, 0, 1);
  const pct = Math.floor(ratio * 100);
  el.loadingTrack.classList.remove('is-indeterminate');
  el.loadingFill.style.transform = `scaleX(${Math.max(0.035, ratio)})`;
  el.loadingText.textContent = pct >= 100 ? '正在装帧书页…' : `正在展开书页… ${pct}%`;
}

/* ───────────── 构建书页占位 ───────────── */

function buildBook() {
  const fragment = document.createDocumentFragment();
  for (let n = 1; n <= state.numPages; n += 1) {
    const sheet = document.createElement('article');
    sheet.className = 'page-sheet';
    sheet.id = `page-${n}`;
    sheet.dataset.page = String(n);
    sheet.setAttribute('aria-label', `第 ${n} 页`);

    const placeholder = document.createElement('div');
    placeholder.className = 'page-placeholder';
    placeholder.setAttribute('aria-hidden', 'true');

    const ghost = document.createElement('span');
    ghost.className = 'page-ghost';
    ghost.textContent = String(n).padStart(3, '0');

    const error = document.createElement('span');
    error.className = 'page-error';
    error.textContent = '本页暂时没有展开，轻触重试';

    placeholder.append(ghost, error);
    sheet.appendChild(placeholder);
    fragment.appendChild(sheet);
    state.pages.set(n, {
      n,
      el: sheet,
      visible: false,
      rendered: false,
      error: false,
    });
  }
  el.book.replaceChildren(fragment);
}

function buildThumbs() {
  const fragment = document.createDocumentFragment();
  for (let n = 1; n <= state.numPages; n += 1) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'thumb';
    button.dataset.page = String(n);
    button.setAttribute('aria-label', `前往第 ${n} 页`);

    const frame = document.createElement('span');
    frame.className = 'thumb-frame';
    const ghost = document.createElement('span');
    ghost.className = 'thumb-no';
    ghost.textContent = String(n).padStart(2, '0');
    const img = document.createElement('img');
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    frame.append(ghost, img);

    const label = document.createElement('span');
    label.className = 'thumb-label';
    label.textContent = String(n);

    button.append(frame, label);
    fragment.appendChild(button);
    thumbEls.set(n, button);
  }
  el.thumbs.replaceChildren(fragment);
}

/* ───────────── 页面尺寸与缩放 ───────────── */

function computePageWidth(zoom) {
  const vw = root.clientWidth || window.innerWidth;
  let side;
  let cap;
  if (vw <= 700) {
    side = 16;
    cap = Infinity;
  } else if (vw < 1024) {
    side = 48;
    cap = 780;
  } else {
    side = 80;
    cap = 780;
  }
  const baseWidth = Math.min(vw - side, cap);
  return Math.max(180, Math.floor(baseWidth * zoom));
}

function applyCssWidth(width) {
  state.cssWidth = width;
  state.scale = width / state.base.width;
  root.style.setProperty('--page-width', `${width}px`);
  root.style.setProperty('--page-ratio', `${state.base.width} / ${state.base.height}`);
}

function updateZoomUI() {
  const percent = Math.round(state.zoom * 100);
  el.zoomResetBtn.textContent = `${percent}%`;
  el.zoomResetBtn.setAttribute('aria-label', `当前缩放 ${percent}%，点击恢复适宽`);
  el.zoomOutBtn.disabled = !state.pdf || state.zoom <= ZOOM_MIN + 0.001;
  el.zoomInBtn.disabled = !state.pdf || state.zoom >= ZOOM_MAX - 0.001;
  el.zoomResetBtn.disabled = !state.pdf;
}

function captureAnchor() {
  const st = state.pages.get(state.current);
  if (!st) return null;
  const rect = st.el.getBoundingClientRect();
  return {
    n: st.n,
    fracY: (window.innerHeight * 0.5 - rect.top) / rect.height,
    fracX: (window.innerWidth * 0.5 - rect.left) / rect.width,
    anchorY: window.innerHeight * 0.5,
    anchorX: window.innerWidth * 0.5,
  };
}

function restoreAnchor(info) {
  if (!info) return;
  const st = state.pages.get(info.n);
  if (!st) return;
  const rect = st.el.getBoundingClientRect();
  const top = rect.top + window.scrollY + info.fracY * rect.height - info.anchorY;
  // rect.left 已包含书页卷轴当前的横向位移；把相对位移换算回 scrollLeft。
  const deltaLeft = rect.left + info.fracX * rect.width - info.anchorX;
  el.bookViewport.scrollLeft = Math.max(0, el.bookViewport.scrollLeft + deltaLeft);
  window.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
}

function setZoom(nextZoom) {
  if (!state.pdf) return;
  const next = clamp(Math.round(nextZoom * 100) / 100, ZOOM_MIN, ZOOM_MAX);
  if (Math.abs(next - state.zoom) < 0.0001) return;
  const anchor = captureAnchor();
  state.zoom = next;
  root.dataset.zoomed = next > 1.001 ? 'true' : 'false';
  if (next <= 1.001) el.bookViewport.scrollLeft = 0;
  applyCssWidth(computePageWidth(next));
  updateZoomUI();
  restoreAnchor(anchor);
  rerenderAllPages();
  updateScrollTick();
}

function onResize() {
  if (!state.pdf) return;
  const nextWidth = computePageWidth(state.zoom);
  if (Math.abs(nextWidth - state.cssWidth) < 0.5) return;
  const anchor = captureAnchor();
  applyCssWidth(nextWidth);
  restoreAnchor(anchor);
  rerenderAllPages();
  updateScrollTick();
}

/* ───────────── PDF 页面按需渲染 ───────────── */

function releaseCanvas(st) {
  const canvas = st.el.querySelector('canvas.page-canvas');
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
    canvas.remove();
  }
  st.rendered = false;
  st.el.classList.remove('is-ready', 'is-rendering');
}

function cancelJob(n) {
  const job = state.activeJobs.get(n);
  if (!job) return;
  job.canceled = true;
  if (job.task) {
    try {
      job.task.cancel();
    } catch { /* 已完成的任务无需取消 */ }
  }
  state.activeJobs.delete(n);
  const st = state.pages.get(n);
  if (st) st.el.classList.remove('is-rendering');
}

function startJob(st) {
  const n = st.n;
  const job = { n, canceled: false, task: null };
  state.activeJobs.set(n, job);
  st.el.classList.remove('is-error');
  st.el.classList.add('is-rendering');

  (async () => {
    try {
      const page = await state.pdf.getPage(n);
      if (job.canceled || state.activeJobs.get(n) !== job) return;

      const baseViewport = page.getViewport({ scale: 1 });
      if (Math.abs(baseViewport.width / baseViewport.height - state.base.ratio) > 0.002) {
        st.el.style.aspectRatio = `${baseViewport.width} / ${baseViewport.height}`;
      }

      const cssWidth = state.cssWidth;
      const cssHeight = baseViewport.height * state.scale;
      let dpr = Math.min(window.devicePixelRatio || 1, 3);
      dpr = Math.min(dpr, Math.sqrt(MAX_CANVAS_AREA / Math.max(1, cssWidth * cssHeight)));
      dpr = Math.min(dpr, MAX_CANVAS_SIDE / Math.max(1, cssWidth));
      dpr = Math.max(0.5, dpr);

      const renderScale = state.scale * dpr;
      const viewport = page.getViewport({ scale: renderScale });
      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `《樱云旮话》第 ${n} 页`);

      const task = page.render({
        canvas,
        viewport,
        intent: 'display',
        background: '#ffffff',
      });
      job.task = task;
      await task.promise;
      if (job.canceled || state.activeJobs.get(n) !== job) return;

      const old = st.el.querySelector('canvas.page-canvas');
      if (old) {
        old.width = 0;
        old.height = 0;
        old.remove();
      }
      st.el.appendChild(canvas);
      st.rendered = true;
      st.error = false;
      st.el.classList.remove('is-rendering', 'is-error');
      st.el.classList.add('is-ready');

      if (!state.renderedOnce) {
        state.renderedOnce = true;
        if (!state.loadErrorShown) finishLoading();
      }
    } catch (err) {
      if (job.canceled || err?.name === 'RenderingCancelledException' || err?.name === 'AbortException') return;
      console.error(`[reader] 第 ${n} 页渲染失败`, err);
      if (state.activeJobs.get(n) === job) {
        st.error = true;
        st.rendered = false;
        st.el.classList.remove('is-rendering', 'is-ready');
        st.el.classList.add('is-error');
        if (!state.renderedOnce && n === state.current) {
          showLoadError('书页加载失败，请检查网络后重试');
        }
      }
    } finally {
      if (state.activeJobs.get(n) === job) {
        state.activeJobs.delete(n);
        st.el.classList.remove('is-rendering');
        pump();
      }
    }
  })();
}

function pump() {
  if (!state.pdf) return;
  while (state.activeJobs.size < state.concurrency && state.candidates.size > 0) {
    let best = null;
    let bestDistance = Infinity;
    for (const n of state.candidates) {
      const st = state.pages.get(n);
      if (!st || !st.visible || st.rendered || st.error || state.activeJobs.has(n)) {
        state.candidates.delete(n);
        continue;
      }
      const distance = Math.abs(n - state.current);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = n;
      }
    }
    if (best === null) break;
    state.candidates.delete(best);
    startJob(state.pages.get(best));
  }
}

function onPageIntersect(entries) {
  for (const entry of entries) {
    const n = Number(entry.target.dataset.page);
    const st = state.pages.get(n);
    if (!st) continue;
    if (entry.isIntersecting) {
      st.visible = true;
      if (!st.rendered && !st.error && !state.activeJobs.has(n)) state.candidates.add(n);
    } else {
      st.visible = false;
      state.candidates.delete(n);
      if (state.activeJobs.has(n)) cancelJob(n);
      if (st.rendered || st.el.classList.contains('is-ready')) releaseCanvas(st);
      if (st.error) {
        st.error = false;
        st.el.classList.remove('is-error');
      }
    }
  }
  pump();
}

function rerenderAllPages() {
  for (const st of state.pages.values()) {
    cancelJob(st.n);
    releaseCanvas(st);
    st.error = false;
    st.el.classList.remove('is-error', 'is-rendering');
  }
  state.candidates.clear();
  for (const st of state.pages.values()) {
    if (st.visible) state.candidates.add(st.n);
  }
  pump();
}

/* ───────────── 页码定位与进度 ───────────── */

function probeLine() {
  const headerBottom = el.topbar.getBoundingClientRect().bottom;
  return headerBottom + Math.max(72, (window.innerHeight - headerBottom) * 0.36);
}

function updateScrollTick() {
  if (!state.pdf || state.pages.size === 0) return;
  const probeY = probeLine();
  let best = 1;
  let bestDistance = Infinity;
  for (const st of state.pages.values()) {
    const rect = st.el.getBoundingClientRect();
    let distance = 0;
    if (probeY < rect.top) distance = rect.top - probeY;
    else if (probeY > rect.bottom) distance = probeY - rect.bottom;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = st.n;
      if (distance === 0) break;
    }
  }
  if (best !== state.current) updatePageUI(best);

  const scrollable = Math.max(1, root.scrollHeight - window.innerHeight);
  const progress = clamp(window.scrollY / scrollable, 0, 1);
  el.progressBar.style.transform = `scaleX(${progress.toFixed(4)})`;
}

function onScroll() {
  if (state.scrollRaf) return;
  state.scrollRaf = window.requestAnimationFrame(() => {
    state.scrollRaf = 0;
    updateScrollTick();
  });
}

function updatePageUI(n) {
  state.current = n;
  el.currentPage.textContent = String(n);
  el.totalPages.textContent = String(state.numPages);
  el.pageBtn.setAttribute('aria-label', `当前第 ${n} 页，共 ${state.numPages} 页，点击跳转`);
  el.prevBtn.disabled = n <= 1;
  el.nextBtn.disabled = n >= state.numPages;

  if (state.lastThumbCurrent !== null) {
    const prev = thumbEls.get(state.lastThumbCurrent);
    if (prev) {
      prev.classList.remove('is-current');
      prev.removeAttribute('aria-current');
    }
  }
  const current = thumbEls.get(n);
  if (current) {
    current.classList.add('is-current');
    current.setAttribute('aria-current', 'page');
  }
  state.lastThumbCurrent = n;

  try {
    window.history.replaceState(null, '', `#p=${n}`);
  } catch { /* 某些内嵌浏览器禁止改写地址，不影响阅读 */ }
}

function goToPage(value, { resetHorizontal = false } = {}) {
  if (!state.pdf) return;
  const n = clamp(Math.round(Number(value)), 1, state.numPages);
  const st = state.pages.get(n);
  if (!st) return;
  const headerHeight = el.topbar.getBoundingClientRect().height;
  const gap = window.innerWidth <= 700 ? 12 : 22;
  const top = st.el.getBoundingClientRect().top + window.scrollY - headerHeight - gap;
  if (resetHorizontal) el.bookViewport.scrollLeft = 0;
  window.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
  updateScrollTick();
}

function initialPageFromHash() {
  const match = window.location.hash.match(/^#p=(\d+)$/);
  if (!match) return 1;
  return clamp(Number(match[1]), 1, state.numPages);
}

/* ───────────── 页览抽屉与缩略图 ───────────── */

const thumbEls = new Map();
const thumbCache = new Map();
const thumbCandidates = new Set();
let thumbObserver = null;
let thumbActive = null;

function onThumbIntersect(entries) {
  for (const entry of entries) {
    const n = Number(entry.target.dataset.page);
    if (entry.isIntersecting) {
      if (!thumbCache.has(n)) thumbCandidates.add(n);
    } else {
      thumbCandidates.delete(n);
    }
  }
  pumpThumbs();
}

function pumpThumbs() {
  if (thumbActive || !state.drawerOpen || !state.pdf) return;
  // 优先绘制当前页附近的缩略图，其次向两侧展开，打开页览即可快速定位。
  let best = null;
  let bestDistance = Infinity;
  for (const n of thumbCandidates) {
    if (thumbCache.has(n)) continue;
    const distance = Math.abs(n - state.current);
    if (distance < bestDistance || (distance === bestDistance && n < best)) {
      bestDistance = distance;
      best = n;
    }
  }
  if (best === null) {
    thumbCandidates.clear();
    return;
  }
  thumbCandidates.delete(best);
  renderThumb(best);
}

async function renderThumb(n) {
  if (thumbActive || !state.drawerOpen || !state.pdf) return;
  const job = { n, canceled: false, task: null };
  thumbActive = job;
  let canvas = null;
  try {
    const page = await state.pdf.getPage(n);
    if (job.canceled || !state.drawerOpen) return;
    const baseViewport = page.getViewport({ scale: 1 });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = (164 * dpr) / baseViewport.width;
    const viewport = page.getViewport({ scale });
    canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    job.task = page.render({ canvas, viewport, intent: 'display', background: '#ffffff' });
    await job.task.promise;
    if (job.canceled || !state.drawerOpen) return;
    const url = canvas.toDataURL('image/jpeg', 0.82);
    thumbCache.set(n, url);
    const button = thumbEls.get(n);
    if (!button) return;
    const img = button.querySelector('img');
    img.src = url;
    button.classList.add('is-loaded');
    button.classList.remove('is-error');
  } catch (err) {
    if (!job.canceled && err?.name !== 'RenderingCancelledException' && err?.name !== 'AbortException') {
      console.warn(`[reader] 第 ${n} 页缩略图生成失败`, err);
    }
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    if (thumbActive === job) {
      thumbActive = null;
      pumpThumbs();
    }
  }
}

function cancelThumbs() {
  if (thumbObserver) {
    thumbObserver.disconnect();
    thumbObserver = null;
  }
  thumbCandidates.clear();
  if (thumbActive) {
    const job = thumbActive;
    job.canceled = true;
    if (job.task) {
      try { job.task.cancel(); } catch { /* ignore */ }
    }
    thumbActive = null;
  }
}

function ensureThumbObserver() {
  if (thumbObserver) thumbObserver.disconnect();
  thumbObserver = new IntersectionObserver(onThumbIntersect, {
    root: el.thumbs,
    rootMargin: '260px 0px 260px 0px',
    threshold: 0,
  });
  for (const [n, button] of thumbEls) {
    if (!thumbCache.has(n)) thumbObserver.observe(button);
  }
}

function openDrawer() {
  if (!state.pdf || state.drawerOpen) return;
  state.drawerOpen = true;
  el.drawer.removeAttribute('inert');
  el.drawer.classList.add('is-open');
  el.drawer.setAttribute('aria-hidden', 'false');
  el.drawerBackdrop.classList.add('is-visible');
  root.classList.add('drawer-open');
  el.thumbsBtn.setAttribute('aria-expanded', 'true');
  el.thumbsBtn.setAttribute('aria-label', '关闭页面缩略图');
  el.topbar.inert = true;
  el.reader.inert = true;
  el.dock.inert = true;
  el.closeDrawerBtn.focus({ preventScroll: true });
  const current = thumbEls.get(state.current);
  if (current) current.scrollIntoView({ block: 'center', inline: 'nearest' });
  ensureThumbObserver();
}

function closeDrawer({ restoreFocus = true } = {}) {
  if (!state.drawerOpen) return;
  state.drawerOpen = false;
  cancelThumbs();
  el.drawer.classList.remove('is-open');
  el.drawer.setAttribute('aria-hidden', 'true');
  el.drawer.setAttribute('inert', '');
  el.drawerBackdrop.classList.remove('is-visible');
  root.classList.remove('drawer-open');
  el.thumbsBtn.setAttribute('aria-expanded', 'false');
  el.thumbsBtn.setAttribute('aria-label', '打开页面缩略图');
  el.topbar.inert = false;
  el.reader.inert = false;
  el.dock.inert = false;
  if (restoreFocus) el.thumbsBtn.focus({ preventScroll: true });
}

/* ───────────── 跳页弹窗 ───────────── */

function syncJumpFromInput() {
  const value = Number.parseInt(el.pageInput.value, 10);
  if (Number.isFinite(value)) {
    el.pageRange.value = String(clamp(value, 1, state.numPages));
  }
}

function stepJump(delta) {
  let value = Number.parseInt(el.pageInput.value, 10);
  if (!Number.isFinite(value)) value = state.current;
  const next = clamp(value + delta, 1, state.numPages);
  el.pageInput.value = String(next);
  el.pageRange.value = String(next);
  el.pageInput.setCustomValidity('');
}

function openJumpDialog() {
  if (!state.pdf || el.jumpDialog.open || state.drawerOpen) return;
  el.pageInput.max = String(state.numPages);
  el.pageRange.max = String(state.numPages);
  el.jumpTotal.textContent = String(state.numPages);
  el.jumpMax.textContent = String(state.numPages);
  el.pageInput.value = String(state.current);
  el.pageRange.value = String(state.current);
  el.pageInput.setCustomValidity('');
  el.jumpDialog.showModal();
  window.requestAnimationFrame(() => {
    el.pageInput.focus({ preventScroll: true });
    el.pageInput.select();
  });
}

function closeJumpDialog() {
  if (el.jumpDialog.open) el.jumpDialog.close('cancel');
}

/* ───────────── 分享与轻提示 ───────────── */

let toastTimer = 0;

function showToast(message) {
  window.clearTimeout(toastTimer);
  el.toast.textContent = message;
  el.toast.classList.add('is-visible');
  toastTimer = window.setTimeout(() => el.toast.classList.remove('is-visible'), 2800);
}

function buildShareUrl() {
  return `${window.location.origin}${window.location.pathname}#p=${state.current}`;
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* 降级到 execCommand */ }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    area.remove();
  }
  if (!ok) throw new Error('copy failed');
}

async function handleShare() {
  if (!state.pdf) return;
  const url = buildShareUrl();
  const title = '樱云旮话 · 在线阅读';
  if (window.matchMedia('(pointer: coarse)').matches && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title,
        text: `《樱云旮话》2027 Ver.（试阅版）在线阅读 · 第 ${state.current} 页`,
        url,
      });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  try {
    await copyText(url);
    showToast('阅读链接已复制，可以分享啦');
  } catch {
    showToast('复制失败，请手动复制地址栏链接');
  }
}

/* ───────────── 交互事件 ───────────── */

function bindEvents() {
  el.prevBtn.addEventListener('click', () => {
    if (state.pdf && state.current > 1) goToPage(state.current - 1);
  });
  el.nextBtn.addEventListener('click', () => {
    if (state.pdf && state.current < state.numPages) goToPage(state.current + 1);
  });
  el.pageBtn.addEventListener('click', openJumpDialog);
  el.zoomOutBtn.addEventListener('click', () => setZoom(state.zoom - ZOOM_STEP));
  el.zoomInBtn.addEventListener('click', () => setZoom(state.zoom + ZOOM_STEP));
  el.zoomResetBtn.addEventListener('click', () => setZoom(1));
  el.shareBtn.addEventListener('click', handleShare);
  el.thumbsBtn.addEventListener('click', () => {
    if (state.drawerOpen) closeDrawer();
    else openDrawer();
  });
  el.closeDrawerBtn.addEventListener('click', () => closeDrawer());
  el.drawerBackdrop.addEventListener('click', () => closeDrawer());
  el.thumbs.addEventListener('click', (event) => {
    const button = event.target.closest('.thumb');
    if (!button || !state.pdf) return;
    const n = Number(button.dataset.page);
    closeDrawer();
    goToPage(n, { resetHorizontal: true });
  });

  // 桌面端放大后，用鼠标按住纸页左右拖动即可平移查看细节（触屏使用原生滑动）。
  let drag = null;
  el.bookViewport.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    if (state.zoom <= 1.001 || el.bookViewport.scrollWidth <= el.bookViewport.clientWidth + 1) return;
    drag = { pointerId: event.pointerId, startX: event.clientX, startLeft: el.bookViewport.scrollLeft };
    el.bookViewport.classList.add('is-dragging');
    try { el.bookViewport.setPointerCapture(event.pointerId); } catch { /* ignore */ }
    event.preventDefault();
  });
  el.bookViewport.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    el.bookViewport.scrollLeft = drag.startLeft - (event.clientX - drag.startX);
  });
  const endDrag = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    try { el.bookViewport.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    drag = null;
    el.bookViewport.classList.remove('is-dragging');
  };
  el.bookViewport.addEventListener('pointerup', endDrag);
  el.bookViewport.addEventListener('pointercancel', endDrag);

  el.book.addEventListener('click', (event) => {
    const sheet = event.target.closest('.page-sheet.is-error');
    if (!sheet) return;
    const n = Number(sheet.dataset.page);
    const st = state.pages.get(n);
    if (!st || state.activeJobs.has(n)) return;
    st.error = false;
    st.el.classList.remove('is-error');
    state.candidates.add(n);
    pump();
  });

  el.pageInput.addEventListener('input', () => {
    el.pageInput.setCustomValidity('');
    if (el.pageInput.value !== '') syncJumpFromInput();
  });
  el.pageRange.addEventListener('input', () => {
    el.pageInput.value = el.pageRange.value;
    el.pageInput.setCustomValidity('');
  });
  el.jumpMinus.addEventListener('click', () => stepJump(-1));
  el.jumpPlus.addEventListener('click', () => stepJump(1));
  el.jumpCancel.addEventListener('click', closeJumpDialog);
  el.jumpForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = el.pageInput.value.trim();
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(value) || value < 1 || value > state.numPages) {
      el.pageInput.setCustomValidity(`请输入 1 到 ${state.numPages} 之间的整数页码`);
      el.pageInput.reportValidity();
      return;
    }
    el.pageInput.setCustomValidity('');
    el.jumpDialog.close('go');
    goToPage(value, { resetHorizontal: true });
  });
  el.jumpDialog.addEventListener('click', (event) => {
    if (event.target === el.jumpDialog) closeJumpDialog();
  });
  el.retryBtn.addEventListener('click', () => window.location.reload());

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', () => {
    if (state.resizeRaf) return;
    state.resizeRaf = window.requestAnimationFrame(() => {
      state.resizeRaf = 0;
      onResize();
    });
  }, { passive: true });

  window.addEventListener('keydown', (event) => {
    if (!state.pdf) return;
    if (el.jumpDialog.open) return;
    if (state.drawerOpen) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeDrawer();
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const tag = event.target && event.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    let handled = true;
    switch (event.key) {
      case 'ArrowRight':
      case 'PageDown':
        if (state.current < state.numPages) goToPage(state.current + 1);
        break;
      case 'ArrowLeft':
      case 'PageUp':
        if (state.current > 1) goToPage(state.current - 1);
        break;
      case 'Home':
        goToPage(1);
        break;
      case 'End':
        goToPage(state.numPages);
        break;
      case '+':
      case '=':
        setZoom(state.zoom + ZOOM_STEP);
        break;
      case '-':
      case '_':
        setZoom(state.zoom - ZOOM_STEP);
        break;
      case '0':
        setZoom(1);
        break;
      default:
        handled = false;
    }
    if (handled) event.preventDefault();
  });
}

/* ───────────── 启动 ───────────── */

async function startReader() {
  bindEvents();
  state.coarse = window.matchMedia('(pointer: coarse)').matches;
  state.concurrency = state.coarse ? 1 : 2;
  state.token = readToken();
  if (!state.token) {
    showLoadError('访问链接无效，请重新打开完整的分享链接');
    return;
  }
  state.pdfUrl = new URL(`r/${encodeURIComponent(state.token)}/document.pdf`, SITE_ROOT).href;

  try {
    state.loadingTask = pdfjsLib.getDocument({
      url: state.pdfUrl,
      cMapUrl: new URL('vendor/pdfjs/cmaps/', SITE_ROOT).href,
      cMapPacked: true,
      standardFontDataUrl: new URL('vendor/pdfjs/standard_fonts/', SITE_ROOT).href,
      wasmUrl: new URL('vendor/pdfjs/wasm/', SITE_ROOT).href,
      iccUrl: new URL('vendor/pdfjs/iccs/', SITE_ROOT).href,
      rangeChunkSize: 131072,
      // 只按需读取当前页附近的字节区间，不把整本 36 MB 的 PDF 一次性抢占带宽。
      disableAutoFetch: true,
      disableStream: false,
    });
    state.loadingTask.onProgress = onDocumentProgress;

    const pdf = await state.loadingTask.promise;
    state.pdf = pdf;
    state.numPages = pdf.numPages;

    const firstPage = await pdf.getPage(1);
    const viewport = firstPage.getViewport({ scale: 1 });
    state.base = {
      width: viewport.width,
      height: viewport.height,
      ratio: viewport.width / viewport.height,
    };

    buildBook();
    buildThumbs();
    applyCssWidth(computePageWidth(state.zoom));
    updateZoomUI();
    updatePageUI(initialPageFromHash());
    goToPage(state.current, { resetHorizontal: true });

    el.shareBtn.disabled = false;
    el.pageBtn.disabled = false;
    el.zoomResetBtn.disabled = false;
    el.zoomInBtn.disabled = false;
    el.zoomOutBtn.disabled = true;
    el.thumbsBtn.disabled = false;
    el.nextBtn.disabled = state.current >= state.numPages;
    el.prevBtn.disabled = state.current <= 1;

    state.observer = new IntersectionObserver(onPageIntersect, {
      root: null,
      rootMargin: '100% 0px 100% 0px',
      threshold: 0,
    });
    for (const st of state.pages.values()) state.observer.observe(st.el);

    updateScrollTick();
  } catch (err) {
    console.error('[reader] 文档加载失败', err);
    if (!state.loadErrorShown) showLoadError('书页加载失败，请检查网络后重试');
  }
}

startReader();
