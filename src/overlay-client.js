import {lyricIndexAt, playbackTime} from './timing.mjs';

const el = id => document.getElementById(id);
let busy = false;
let timelineBusy = false;
let lastLine = '';
let lastTrack = '';
let connected = true;
let latest = null;
let cachedTimelineKey = 'empty';
let cachedTimeline = null;

function clockTime(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  return Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0');
}

function songTitle(song) {
  return String(song?.title || song?.name || '')
    .replace(/\.(?:mp3|flac|wav|m4a|aac|ogg|opus|wma|ape|aiff?|alac)\s*$/i, '')
    .trim();
}

function safeFont(font) {
  const cleaned = String(font || '').replace(/[\r\n\t;{}'"<>\\]/g, '').trim().slice(0, 64);
  return cleaned || 'Microsoft YaHei';
}

async function syncTimeline(expectedKey) {
  if (!expectedKey || expectedKey === 'empty') {
    cachedTimelineKey = 'empty';
    cachedTimeline = null;
    return;
  }
  if (timelineBusy || cachedTimelineKey === expectedKey) return;
  timelineBusy = true;
  try {
    const response = await fetch('/overlay/timeline', {cache: 'no-store', signal: AbortSignal.timeout(3000)});
    if (!response.ok) return;
    const data = await response.json();
    if (data && typeof data.key === 'string') {
      cachedTimelineKey = data.key;
      cachedTimeline = Array.isArray(data.lines) ? data : null;
    }
  } catch {
    // Keep last valid state; next poll will retry if key still differs.
  } finally {
    timelineBusy = false;
  }
}

function render(s) {
  const p = s.style || {};
  const l = s.lyrics || {};
  const track = s.current;
  const playback = s.playback || {};
  const playing = Boolean(track && playback.playing);
  document.body.classList.toggle('paused', !playing);
  document.body.classList.toggle('transparent', p.overlayTransparent !== false);
  el('title').textContent = songTitle(track) || '等待播放';
  el('artist').textContent = track?.artist || '';
  el('artist').hidden = !track?.artist;
  el('title-separator').hidden = !track?.artist;
  el('song-title').title = [songTitle(track), track?.artist].filter(Boolean).join(' · ');
  const pill = el('live-state');
  pill.hidden = playing;
  pill.textContent = track ? '已暂停' : '等待播放';
  pill.title = playing ? '正在播放' : '已暂停';
  const color = /^#[a-f0-9]{6}$/i.test(p.lyricColor) ? p.lyricColor : '#52dfa9';
  const nextColor = /^#[a-f0-9]{6}$/i.test(p.lyricNextColor) ? p.lyricNextColor : '#b2c2c9';
  document.documentElement.style.setProperty('--accent', color);
  const root = el('lyric-block');
  const main = el('lyric-main');
  const translation = el('lyric-sub');
  const next = el('lyric-next');
  root.hidden = p.showLyrics === false;
  root.style.textAlign = ['left', 'center', 'right'].includes(p.lyricAlign) ? p.lyricAlign : 'center';
  main.style.fontSize = Math.min(72, Math.max(16, Number(p.lyricSize) || 30)) + 'px';
  main.style.fontWeight = p.lyricBold === false ? '400' : '700';
  const shadow = p.lyricShadow === false ? 'none' : '0 2px 10px rgba(0,0,0,.62),0 1px 2px rgba(0,0,0,.8)';
  main.style.textShadow = shadow;
  translation.style.textShadow = p.lyricShadow === false ? 'none' : '0 1px 4px rgba(0,0,0,.56)';
  next.style.textShadow = p.lyricShadow === false ? 'none' : '0 1px 4px rgba(0,0,0,.48)';
  const font = safeFont(p.lyricFont);
  const fontStack = '"' + font + '","Noto Sans JP","Noto Sans SC",sans-serif';
  main.style.fontFamily = fontStack;
  translation.style.fontFamily = fontStack;
  next.style.fontFamily = fontStack;
  translation.style.color = nextColor;
  next.style.color = nextColor;

  if (l.timeline && Array.isArray(l.timeline.lines)) {
    cachedTimelineKey = l.timelineKey || l.timeline.key || 'inline';
    cachedTimeline = l.timeline;
  } else {
    const key = l.timelineKey || 'empty';
    if (key !== cachedTimelineKey) {
      if (key === 'empty') {
        cachedTimelineKey = 'empty';
        cachedTimeline = null;
      } else {
        void syncTimeline(key);
      }
    }
  }

  renderFrame(s, overlayTime(s));
  const queue = Array.isArray(s.queue) ? s.queue : [];
  const total = Math.max(queue.length, Number(s.total) || 0);
  el('queue-text').textContent = total ? '待播 ' + total + ' 首' : '待播队列为空';
  el('queue-dot').classList.toggle('has-queue', total > 0);
  const list = el('queue-list');
  list.hidden = !queue.length;
  const signature = JSON.stringify(queue.slice(0, 4).map(song => [songTitle(song), song.artist]));
  if (list.dataset.signature !== signature) {
    list.dataset.signature = signature;
    list.replaceChildren();
    queue.slice(0, 4).forEach((song, index) => {
      const row = document.createElement('div');
      row.className = 'queue-row';
      const number = document.createElement('span');
      number.className = 'queue-number';
      number.textContent = String(index + 1).padStart(2, '0');
      const title = document.createElement('span');
      title.className = 'queue-song';
      title.textContent = [songTitle(song), song.artist].filter(Boolean).join(' · ');
      title.title = title.textContent;
      row.append(number, title);
      list.append(row);
    });
  }
  connected = true;
}

function renderFrame(s, time) {
  const p = s.style || {};
  const l = s.lyrics || {};
  const track = s.current;
  const playback = s.playback || {};
  const root = el('lyric-block');
  const main = el('lyric-main');
  const translation = el('lyric-sub');
  const next = el('lyric-next');
  const timeline = (l.timelineKey && cachedTimelineKey === l.timelineKey && cachedTimeline) ? cachedTimeline : l.timeline;
  const lines = timeline?.lines;
  const offsetMs = Number(l.offsetMs ?? timeline?.offsetMs ?? 0);
  const index = Array.isArray(lines) ? lyricIndexAt(lines, time, offsetMs) : -1;
  const view = Array.isArray(lines)
    ? {...l, current: lines[index]?.text || '', translation: lines[index]?.translated || '', next: lines[index + 1]?.text || ''}
    : l;
  const text = view.current || (l.loading ? '歌词加载中…' : l.available ? '前奏 / 间奏' : track ? '暂无歌词' : '等待播放');
  const trackKey = [track?.title, track?.artist].join('|');
  if (text !== lastLine || trackKey !== lastTrack) {
    main.textContent = text;
    root.classList.remove('enter');
    void root.offsetWidth;
    root.classList.add('enter');
    lastLine = text;
    lastTrack = trackKey;
  }
  translation.textContent = view.translation || '';
  translation.hidden = p.lyricTranslation !== true || !view.translation;
  next.textContent = view.next || '';
  next.hidden = p.lyricNext === false || !view.next;
  const duration = Math.max(0, Number(playback.duration) || 0);
  const elapsed = duration ? Math.min(duration, Math.max(0, time)) : Math.max(0, time);
  const progress = duration ? elapsed / duration * 100 : 0;
  el('progress-fill').style.width = progress + '%';
  el('progress-track').setAttribute('aria-valuenow', String(Math.round(progress)));
  el('time-text').textContent = clockTime(elapsed) + ' / ' + clockTime(duration);
}

function overlayTime(s) {
  const p = s.playback || {};
  return playbackTime({
    positionMs: Number(p.time || 0) * 1000,
    sampledAt: p.sampledAt,
    isPlaying: p.playing,
    isAdvancing: p.advancing,
    playbackRate: p.rate,
    durationMs: Number(p.duration || 0) * 1000,
  }, Date.now(), 3000);
}

function frame() {
  if (connected && latest) renderFrame(latest, overlayTime(latest));
  requestAnimationFrame(frame);
}

async function update() {
  if (busy) return;
  busy = true;
  try {
    const response = await fetch('/overlay/state', {cache: 'no-store', signal: AbortSignal.timeout(3000)});
    if (!response.ok) throw Error('Unavailable');
    latest = await response.json();
    render(latest);
  } catch {
    if (connected) {
      connected = false;
      lastLine = '';
      cachedTimelineKey = 'empty';
      cachedTimeline = null;
      document.body.classList.add('paused');
      el('lyric-main').textContent = '等待 EchoMusic 连接';
      el('lyric-sub').textContent = '';
      el('lyric-next').textContent = '';
      el('live-state').hidden = false;
      el('live-state').textContent = '等待连接';
    }
  } finally {
    busy = false;
  }
}

update();
setInterval(update, 250);
requestAnimationFrame(frame);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void update();
});
