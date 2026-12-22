import {playbackTime} from './timing.mjs';

const byId = id => document.getElementById(id);
let songSnapshot = null;
let songBusy = false;
let coverKey = '';
let coverGood = false;
let automaticPalette = null;

const titleWindow = byId('title-window');
const titleText = byId('title');
const songInfo = byId('song-info');
const noticeBox = byId('request-notice');
const noticeWindow = byId('request-title-window');
const noticeTitle = byId('request-title');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
let titleTrackId = '';
let titleOffset = 0;
let titleScroll;

const noticesStartedAt = Date.now();
const seenNotices = new Map();
const pendingNotices = [];
let noticeTimer;
let noticeScroll;

function overflowDistance(view, text) {
  const innerWidthPx = view.classList.contains('is-scrolling') ? view.clientWidth - 36 : view.clientWidth;
  return reducedMotion.matches ? 0 : Math.max(0, text.offsetWidth - innerWidthPx);
}

function scrollBackAndForth(text, distance, travelMs, holdMs, iterations) {
  const cycleMs = 2 * (travelMs + holdMs);
  const end = `translateX(${-distance}px)`;
  return text.animate([
    {transform: 'translateX(0)', offset: 0},
    {transform: 'translateX(0)', offset: holdMs / cycleMs},
    {transform: end, offset: 0.5},
    {transform: end, offset: 0.5 + holdMs / cycleMs},
    {transform: 'translateX(0)', offset: 1},
  ], {duration: cycleMs, iterations});
}

function fitTitle(reset = false) {
  const distance = overflowDistance(titleWindow, titleText);
  titleWindow.classList.toggle('is-scrolling', distance > 0);
  if (!reset && distance === titleOffset) return;
  titleOffset = distance;
  titleScroll?.cancel();
  titleScroll = null;
  if (distance === 0) return;
  titleScroll = scrollBackAndForth(titleText, distance, distance / 38 * 1000, 1200, Infinity);
}

function setSongTitle(track, fallback = '等待播放') {
  const label = track?.title || fallback;
  const id = track?.id || '';
  if (titleText.textContent === label && titleTrackId === id) return;
  titleTrackId = id;
  titleText.textContent = label;
  titleWindow.title = track?.title || '';
  fitTitle(true);
}

function clearNotice() {
  clearTimeout(noticeTimer);
  noticeTimer = undefined;
  noticeScroll?.cancel();
  noticeScroll = null;
  noticeWindow.classList.remove('is-scrolling');
  noticeBox.hidden = true;
  songInfo.hidden = false;
}

function showNextNotice() {
  clearNotice();
  let notice = pendingNotices.shift();
  while (notice && notice.expiresAt <= Date.now()) notice = pendingNotices.shift();
  if (!notice) return;

  noticeTitle.textContent = notice.title;
  noticeWindow.title = notice.title;
  songInfo.hidden = true;
  noticeBox.hidden = false;
  const distance = overflowDistance(noticeWindow, noticeTitle);
  noticeWindow.classList.toggle('is-scrolling', distance > 0);
  let displayMs = 4000;
  if (distance > 0) {
    const holdMs = 850;
    const travelMs = Math.max(1150, Math.min(5150, distance / 60 * 1000));
    noticeScroll = scrollBackAndForth(noticeTitle, distance, travelMs, holdMs, 1);
    displayMs = 2 * (travelMs + holdMs);
  }
  noticeTimer = setTimeout(showNextNotice, displayMs);
}

function receiveNotices(notices, enabled) {
  if (enabled === false) {
    pendingNotices.length = 0;
    clearNotice();
    return;
  }
  if (!Array.isArray(notices)) return;
  const now = Date.now();
  for (const [id, expiresAt] of seenNotices) {
    if (expiresAt <= now) seenNotices.delete(id);
  }
  for (const notice of notices) {
    if (notice.at < noticesStartedAt || notice.expiresAt <= now || seenNotices.has(notice.id)) continue;
    seenNotices.set(notice.id, notice.expiresAt);
    pendingNotices.push(notice);
  }
  if (noticeTimer === undefined && pendingNotices.length) showNextNotice();
}

const observeTitle = new ResizeObserver(() => fitTitle());
observeTitle.observe(titleWindow);
observeTitle.observe(titleText);
reducedMotion.addEventListener('change', () => {
  fitTitle(true);
  if (reducedMotion.matches) noticeScroll?.cancel();
});

function songClock(value) {
  const seconds = Math.max(0, Math.floor(Number(value) || 0));
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}

function fitSong() {
  document.body.style.setProperty('--scale', String(Math.max(0.05, Math.min(innerWidth / 904, innerHeight / 150))));
}
addEventListener('resize', fitSong);
fitSong();

function setSongColors(style) {
  const palette = style?.songAutoColor && automaticPalette
    ? automaticPalette
    : {text: style?.songColor || '#58a1cb', panel: style?.songBackground || '#365f6a', accent: style?.songAccent || '#08649f'};
  for (const key of ['text', 'panel', 'accent']) {
    document.body.style.setProperty('--' + key, palette[key]);
  }
}

function coverPalette(img) {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 24;
    const ctx = canvas.getContext('2d', {willReadFrequently: true});
    ctx.drawImage(img, 0, 0, 24, 24);
    const pixels = ctx.getImageData(0, 0, 24, 24).data;
    let r = 0, g = 0, b = 0, total = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const hi = Math.max(pixels[i], pixels[i + 1], pixels[i + 2]);
      const lo = Math.min(pixels[i], pixels[i + 1], pixels[i + 2]);
      const weight = (hi - lo + 15) * (pixels[i + 3] / 255);
      r += pixels[i] * weight;
      g += pixels[i + 1] * weight;
      b += pixels[i + 2] * weight;
      total += weight;
    }
    if (!total) return null;
    r /= total; g /= total; b /= total;
    const rgb = (factor, lift) => 'rgb(' + [r, g, b].map(v => Math.round(v * factor + lift)).join(',') + ')';
    return {text: rgb(0.42, 145), panel: rgb(0.22, 38), accent: rgb(0.56, 20)};
  } catch {
    return null;
  }
}

function renderSong(s) {
  const track = s.current;
  const p = s.playback || {};
  const style = s.style || {};
  setSongTitle(track);
  byId('artist').textContent = track?.artist || '';
  byId('artist').title = track?.artist || '';
  receiveNotices(s.requestNotices, style.songRequestNotice !== false);
  document.body.classList.toggle('paused', !p.playing);
  byId('equalizer').setAttribute('aria-label', p.playing ? '正在播放' : '已暂停');
  byId('widget').style.visibility = style.songHideOnPause && !p.playing ? 'hidden' : 'visible';
  const key = track?.coverKey || '';
  if (key !== coverKey) {
    coverKey = key;
    coverGood = false;
    automaticPalette = null;
    byId('cover').hidden = true;
    byId('placeholder').hidden = false;
    if (key) {
      const img = new Image();
      img.onload = () => {
        if (key !== coverKey) return;
        byId('cover').src = img.src;
        byId('cover').hidden = false;
        byId('placeholder').hidden = true;
        coverGood = true;
        automaticPalette = coverPalette(img);
        setSongColors(songSnapshot?.style || style);
      };
      img.onerror = () => {
        if (key === coverKey) {
          coverGood = false;
          byId('cover').hidden = true;
          byId('placeholder').hidden = false;
          setTimeout(() => {
            if (key === coverKey && !coverGood) coverKey = '';
          }, 5000);
        }
      };
      img.src = '/song/cover/' + encodeURIComponent(key);
    } else {
      byId('cover').removeAttribute('src');
    }
  }
  setSongColors(style);
  drawSong();
}

function drawSong() {
  if (!songSnapshot) return;
  const p = songSnapshot.playback || {};
  const time = playbackTime({
    positionMs: (p.time || 0) * 1000,
    sampledAt: p.sampledAt,
    isPlaying: p.playing,
    isAdvancing: p.advancing,
    playbackRate: p.rate,
    durationMs: (p.duration || 0) * 1000,
  }, Date.now(), 3000);
  const ratio = p.duration ? Math.max(0, Math.min(100, time / p.duration * 100)) : 0;
  byId('elapsed').textContent = songClock(time);
  byId('duration').textContent = songClock(p.duration);
  byId('fill').style.width = ratio + '%';
  byId('progress').setAttribute('aria-valuenow', String(Math.round(ratio)));
}

async function updateSong() {
  if (songBusy) return;
  songBusy = true;
  try {
    const response = await fetch('/song/state', {cache: 'no-store', signal: AbortSignal.timeout(3000)});
    if (!response.ok) throw Error('Unavailable');
    songSnapshot = await response.json();
    renderSong(songSnapshot);
  } catch {
    songSnapshot = null;
    document.body.classList.add('paused');
    clearNotice();
    pendingNotices.length = 0;
    setSongTitle(null, '等待 EchoMusic 连接');
    byId('artist').textContent = '';
    byId('widget').style.visibility = 'visible';
    coverKey = '';
    automaticPalette = null;
    byId('cover').hidden = true;
    byId('placeholder').hidden = false;
    byId('fill').style.width = '0%';
    byId('progress').setAttribute('aria-valuenow', '0');
    byId('elapsed').textContent = byId('duration').textContent = '00:00';
  } finally {
    songBusy = false;
  }
}

function songFrame() {
  drawSong();
  requestAnimationFrame(songFrame);
}

updateSong();
setInterval(updateSong, 250);
requestAnimationFrame(songFrame);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void updateSong();
});
