import {consoleCss} from './console-style.mjs';
import {playbackTime} from './timing.mjs';
import {
  QUEUE_ID, DEFAULTS, PRESET_LYRIC_FONTS, SKIP_POLICIES,
  buildRuleSummary, displayTitle, songWidgetTitle, searchRows,
  initialState, lyricTimeline, lyricView, LiveController,
} from './core.mjs';
import {idleEndHandoff} from './handoff.mjs';
import {sourceLoudness} from './loudness.mjs';
import {createBiliSource} from './bv-source.mjs';
import {overlayHtml} from './overlay.mjs';
import {songHtml} from './song-page.mjs';

const BUILT_TOKEN = '__LIVE_TOKEN__';
const HELPER = 'http://127.0.0.1:29637';
const PANEL_PORT = 29638;
let liveRuntime;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => JSON.parse(JSON.stringify(value));
const valueOf = value => value && typeof value === 'object' && 'value' in value ? value.value : value;
const durationText = seconds => `${Math.floor(Number(seconds || 0) / 60)}:${String(Math.floor(Number(seconds || 0) % 60)).padStart(2, '0')}`;
const clock = timestamp => new Date(timestamp).toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit', second: '2-digit'});

export async function resolveControlToken(storage, builtToken = BUILT_TOKEN) {
  const existing = await storage.get('control-token');
  if (typeof existing === 'string' && /^[a-f0-9]{64}$/.test(existing)) return existing;
  const token = /^[a-f0-9]{64}$/.test(builtToken)
    ? builtToken
    : Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, '0')).join('');
  await storage.set('control-token', token);
  return token;
}

export async function copyObsAddress(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {}
  const input = document.createElement('textarea');
  input.value = text;
  input.style.cssText = 'position:fixed;top:0;left:-10000px;user-select:text';
  document.body.append(input);
  input.focus();
  input.select();
  try {
    if (!document.execCommand('copy')) throw Error('请点击地址框全选后按 Ctrl+C 复制');
  } finally {
    input.remove();
  }
}

export async function activate(ctx) {
  const TOKEN = await resolveControlToken(ctx.storage);
  const {reactive, watch} = ctx.vue;
  let saved = {};
  try { saved = await ctx.storage.get('runtime') || {}; } catch {}
  let savedConnection = null;
  try { savedConnection = await ctx.storage.get('connection-private') || null; } catch {}
  const state = reactive(initialState(saved));
  if (savedConnection) {
    state.connection = {
      service: savedConnection.service || '',
      appId: savedConnection.appId || '',
      room: String(savedConnection.room || ''),
      mode: savedConnection.mode || '',
      hasRoom: Boolean(savedConnection.room),
      hasIdentity: Boolean(savedConnection.identity),
    };
  }

  let controller, saveTimer, pollTimer, helperPid = 0, stopped = false, polling = false, cursor = 0, epoch = '', helperFailures = 0;
  const timers = new Set();
  const later = (fn, ms) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped) void fn();
    }, ms);
    timers.add(timer);
    return timer;
  };
  const persist = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (controller) void ctx.storage.set('runtime', clone(controller.save())).catch(() => {});
    }, 200);
  };
  const queueOptions = {queueId: QUEUE_ID, title: '直播点歌', subtitle: 'B站观众点歌队列', type: 'manual', dynamic: false, activate: false};
  const current = () => valueOf(ctx.player.currentTrack);
  const owns = () => String(ctx.player.store?.currentSourceQueueId || '') === QUEUE_ID;
  const capture = () => {
    if (owns()) return null;
    const track = current();
    if (!track) return null;
    const id = ctx.player.store?.currentSourceQueueId || ctx.playlist.getActiveQueue?.()?.id;
    const raw = id ? ctx.playlist.getQueueSongs(id) : ctx.playlist.getQueueSongs();
    const songs = Array.isArray(raw) && raw.length
      ? raw
      : (Array.isArray(ctx.player.store?.currentPlaylist) && ctx.player.store.currentPlaylist.length ? ctx.player.store.currentPlaylist : [track]);
    return {
      queueId: id || null,
      songs: clone(songs),
      trackId: String(track.id),
      time: Number(valueOf(ctx.player.currentTime) || 0),
      mode: String(valueOf(ctx.player.playMode) || 'list'),
      playing: Boolean(valueOf(ctx.player.isPlaying)),
    };
  };

  // Reclaim a saved request only when EchoMusic still has that exact native track.
  const upgrade = await ctx.storage.get('upgrade-recovery');
  const recovery = upgrade || saved;
  if (recovery?.active?.song?.hash && recovery.active.song.hash === current()?.hash && recovery.active.viewer && owns()) {
    state.active = recovery.active;
    state.background = recovery.background || null;
    state.savedMode = recovery.savedMode || String(valueOf(ctx.player.playMode) || 'list');
  }
  if (upgrade) await ctx.storage.set('upgrade-recovery', null);

  const playerStore = ctx.player.store;
  const nativeNext = playerStore?.next;
  const proxyMedia = (url, route) => `${HELPER}${route}?url=${encodeURIComponent(url)}&token=${TOKEN}`;
  const loudness = sourceLoudness(options => ctx.net.request(options));
  ctx.dispose(() => loudness.dispose());
  const normalizationEnabled = () => valueOf(ctx.stores?.settings?.volumeNormalization) !== false;
  const measureBV = info => {
    const candidates = [...new Set([...(Array.isArray(info?.proxyUrls) ? info.proxyUrls : []), info?.proxyUrl].filter(Boolean))];
    if (!normalizationEnabled() || !info?.bvid || !info.cid || !candidates.length) return null;
    let rendition = String(info.cid);
    try {
      rendition = new URL(info.directUrl).pathname.split('/').pop() || rendition;
    } catch {}
    return loudness.get(`bv:${info.bvid}:${info.cid}:${rendition}`, candidates, Number(info.duration));
  };

  const extractKugouUrls = payload => {
    const body = payload?.body || payload;
    const data = body?.data || body || {};
    if (Number(data.is_free_part) === 1 || Number(body?.is_free_part) === 1) return [];
    const out = [];
    const push = val => {
      if (typeof val === 'string' && /^https?:\/\//i.test(val.trim())) out.push(val.trim());
    };
    push(data.url);
    if (Array.isArray(data.url)) data.url.forEach(push);
    const backup = data.backup_url ?? data.backupUrl;
    if (Array.isArray(backup)) backup.forEach(push);
    else push(backup);
    return [...new Set(out)];
  };

  const fetchLightCatalogUrls = async track => {
    const getSongUrl = ctx.kugou?.song?.getSongUrl;
    if (typeof getSongUrl !== 'function' || !track?.hash) return [];
    const meta = {
      ...(track.albumId ? {albumId: track.albumId} : {}),
      ...(track.albumAudioId || track.mixSongId ? {albumAudioId: track.albumAudioId || track.mixSongId} : {}),
    };
    try {
      const res = await Promise.race([
        getSongUrl(track.hash, '128', undefined, meta),
        sleep(2500).then(() => null),
      ]);
      return res ? extractKugouUrls(res) : [];
    } catch {
      return [];
    }
  };

  const host = {
    search: async query => searchRows(await ctx.kugou.search.search(query, 'song', 1, 10)),
    resolveBV: createBiliSource({
      request: options => ctx.net.request(options),
      helper,
      proxyMedia,
      measure: measureBV,
    }),
    changed: persist,
    mirror: songs => ctx.playlist.replace(clone(songs), queueOptions),
    isPlaying: () => Boolean(valueOf(ctx.player.isPlaying)),
    currentHash: () => String(current()?.hash || '').toLowerCase(),
    ownsQueue: owns,
    mode: () => String(valueOf(ctx.player.playMode) || 'list'),
    captureBackground: capture,
    captureAfterEnd: track => {
      const snapshot = capture();
      if (!snapshot) return null;
      const endedId = String(track?.id ?? snapshot.trackId);
      const songs = snapshot.songs;
      if (songs.length) {
        let next;
        if (snapshot.mode === 'single') {
          next = songs.find(s => String(s.id) === endedId) || songs[0];
        } else if (snapshot.mode === 'random' && songs.length > 1) {
          const pool = songs.filter(s => String(s.id) !== endedId);
          next = pool.length ? pool[Math.floor(Math.random() * pool.length)] : songs[0];
        } else {
          const i = songs.findIndex(s => String(s.id) === endedId);
          next = songs[(i + 1) % songs.length];
        }
        if (next) snapshot.trackId = String(next.id);
      }
      snapshot.time = 0;
      snapshot.playing = true;
      return snapshot;
    },
    play: async (song, songs) => {
      ctx.player.setPlayMode('sequential');
      ctx.playlist.replace(clone(songs), {...queueOptions, activate: true});
      return ctx.player.playTrack(song.id, {playlist: clone(songs), sourceQueueId: QUEUE_ID, autoPlay: true});
    },
    restoreMode: mode => ctx.player.setPlayMode(mode),
    stopOwned: async () => {
      if (owns()) {
        try { await ctx.player.stop(); } catch {}
      }
    },
    restoreBackground: async snapshot => {
      if (!snapshot.songs.length) return;
      if (snapshot.queueId) ctx.playlist.setActiveQueue(snapshot.queueId);
      await ctx.player.playTrack(snapshot.trackId, {
        playlist: clone(snapshot.songs),
        sourceQueueId: snapshot.queueId,
        autoPlay: snapshot.playing,
      });
      if (snapshot.time > 0) {
        later(() => {
          if (String(current()?.id) === snapshot.trackId) ctx.player.seek(snapshot.time);
        }, 400);
      }
    },
  };

  controller = new LiveController(host, state);

  // The built-in player bar reads this Pinia action. Automatic transitions
  // and unrelated playback still use EchoMusic's original implementation.
  if (typeof nativeNext === 'function') {
    let enabled = true;
    const next = (...args) => {
      const fallback = () => nativeNext.apply(playerStore, args);
      const options = args[0];
      if (!enabled || options?.automatic || options?.gaplessTransition || options?.preserveFailureChain ||
          !controller.handlesPlayerNext()) {
        return fallback();
      }
      return controller.skipFromPlayer(fallback);
    };
    playerStore.next = next;
    ctx.dispose(() => {
      enabled = false;
      if (playerStore.next === next) playerStore.next = nativeNext;
    });
  }

  try {
    const disposeAudio = ctx.player.audioSource?.register?.({
      id: 'bilibili-bv', position: 'before-catalog', order: 10,
      match: ({track}) => track?.source === 'bilibili' || String(track?.id || '').startsWith('bili:') || String(track?.audioUrl || '').includes('/media?'),
      resolve: async ({track}) => {
        const bvid = String(track?.bvid || String(track?.id || '').replace(/^bili:/, '').split(':')[0]).trim();
        if (!bvid) return null;
        try {
          const input = track.biliPage > 1 ? `https://www.bilibili.com/video/${bvid}/?p=${track.biliPage}` : bvid;
          const info = await host.resolveBV(input, track.cid);
          const urls = [...new Set([info?.proxyUrl, ...(info?.proxyUrls || []), info?.directUrl].filter(Boolean))];
          if (!urls.length) return null;
          const measured = await measureBV(info);
          if (!measured && normalizationEnabled()) controller.log('warning', 'BV 响度未能测得，本首按原音量播放');
          return {url: urls[0], urls, quality: '320', effect: 'none', sourceKind: 'plugin', loudness: measured};
        } catch (e) {
          controller.log('error', 'B站音频解析失败：' + (e?.message || e));
          return null;
        }
      },
    });
    if (disposeAudio) ctx.dispose(disposeAudio);

    // Keep native loudness metadata whenever available. When catalog, cloud, or
    // fallback tracks lack server-side loudness (e.g., newly released tracks),
    // measure real integrated LUFS with lightweight 128k probe for lossless/MKV.
    const disposeTrackLoudness = ctx.player.audioSource?.register?.({
      id: 'track-loudness', transformStages: ['catalog', 'cloud', 'after-catalog', 'final-fallback'],
      transform: async ({track, source, stage}) => {
        if (!normalizationEnabled() || Number.isFinite(source?.loudness?.lufs)) return;
        const heavyCatalog = stage === 'catalog' && Boolean(
          source.audioTrackId ||
          ['flac', 'high', 'viper_tape', 'viper_clear', 'viper_atmos'].includes(source.quality) ||
          /\.(?:flac|wav|ape)(?:\?|$)/i.test(String(source.url || ''))
        );
        const candidates = [];
        if (heavyCatalog) {
          candidates.push(...await fetchLightCatalogUrls(track));
        }
        if (!source.audioTrackId) {
          if (Array.isArray(source.urls)) candidates.push(...source.urls);
          if (source.url) candidates.push(source.url);
        }
        const uniqueUrls = [...new Set(candidates.filter(u => /^https?:\/\//i.test(String(u || ''))))];
        if (!uniqueUrls.length) return;
        const trackKey = String(track?.hash || track?.id || String(source.url || '').split('?')[0]);
        if (!trackKey) return;
        const key = `track:${trackKey}:${source.sourceKind || stage}:${source.quality || ''}:${source.effect || ''}`;
        const measured = await loudness.get(key, uniqueUrls, Number(track?.duration));
        if (measured) return {loudness: measured};
      },
    });
    if (disposeTrackLoudness) ctx.dispose(disposeTrackLoudness);
  } catch (e) {
    controller.log('error', 'B站音源接入失败：' + (e?.message || e));
  }

  // Restored requests become visible but do not interrupt current music on activation.
  if (state.active || state.pending.length) controller.mirror();

  async function helper(path, body, timeoutMs = 20000) {
    const response = await ctx.net.request({
      url: HELPER + path,
      method: body === undefined ? 'GET' : 'POST',
      headers: {'X-Echo-Live-Token': TOKEN},
      ...(body === undefined ? {} : {body}),
      responseType: 'json',
      timeoutMs,
    });
    const data = response.data;
    if (response.status !== 200 || !data?.ok) throw new Error(data?.error || '后台组件暂未就绪');
    return data.data;
  }

  const mergeConnection = remote => ({
    ...state.connection,
    ...remote,
    room: String(remote.room || savedConnection?.room || '').trim(),
    mode: String(remote.mode || savedConnection?.mode || ''),
    hasRoom: Boolean(remote.hasRoom || remote.room || savedConnection?.room),
    hasIdentity: Boolean(remote.hasIdentity),
  });

  async function refreshConnection() {
    state.connection = mergeConnection(await helper('/config'));
    return state.connection;
  }

  async function syncSavedConnection() {
    if (!savedConnection) return false;
    let remote;
    try { remote = await helper('/config'); } catch { return false; }
    const needsRoom = Boolean(savedConnection.room) && !remote.hasRoom;
    const needsIdentity = Boolean(savedConnection.identity) && !remote.hasIdentity;
    const needsMode = Boolean(savedConnection.mode) && remote.mode !== savedConnection.mode;
    if (!needsRoom && !needsIdentity && !needsMode) return false;
    if (state.helper?.running) {
      try { state.helper = await helper('/disconnect', {}); } catch {}
    }
    try {
      const merged = await helper('/config', {
        service: savedConnection.service || remote.service || '',
        appId: savedConnection.appId || remote.appId || '',
        identity: savedConnection.identity || '',
        room: savedConnection.room || '',
        mode: savedConnection.mode || '',
      });
      state.connection = mergeConnection(merged);
      return true;
    } catch (e) {
      state.error = '已保存在本机，但同步到后台组件失败：' + e.message;
      return false;
    }
  }

  async function ensureHelper() {
    try {
      state.helper = await helper('/status');
      state.ready = true;
      await refreshConnection();
      await syncSavedConnection();
      return true;
    } catch {}
    state.componentBusy = true;
    state.error = '';
    try {
      const result = await ctx.process.launch({
        executable: 'bin/echo-live-helper.exe',
        args: ['--config', 'connection.json', '--port', '29637'],
        env: {ECHO_LIVE_TOKEN: TOKEN, ECHO_LIVE_PARENT_WATCH: '1'},
      });
      if (!result.ok) {
        state.error = result.canceled
          ? '后台组件未获准启动，请在 EchoMusic 的提示中点击「允许并记住」，然后点「启动组件」重试'
          : result.error || '无法启动后台组件';
        return false;
      }
      helperPid = result.pid;
      for (let i = 0; i < 25; i++) {
        await sleep(200);
        try {
          state.helper = await helper('/status');
          state.ready = true;
          await refreshConnection();
          await syncSavedConnection();
          return true;
        } catch {}
      }
      throw new Error('后台组件启动超时，请检查端口 29637 是否被占用');
    } catch (e) {
      state.error = e?.message || '后台组件启动失败';
      return false;
    } finally {
      state.componentBusy = false;
    }
  }

  async function connect() {
    if (!state.ready && !await ensureHelper()) return;
    await syncSavedConnection();
    if (!state.connection.hasRoom && !state.connection.hasIdentity) {
      state.error = '请先填写直播间房间号（或主播身份码）并保存连接设置';
      return;
    }
    try {
      state.helper = await helper('/connect', {});
      state.error = '';
      controller.log('connection', '正在连接直播间');
    } catch (e) {
      state.error = e.message;
      controller.log('error', e.message);
    }
  }

  async function disconnect() {
    try {
      state.helper = await helper('/disconnect', {});
      controller.log('connection', '已断开直播间，已有点歌继续保留');
    } catch (e) {
      state.error = e.message;
    }
  }

  const actions = {
    startHelper: ensureHelper,
    connect,
    disconnect,
    settings: values => controller.updateSettings(values),
    saveConnection: async values => {
      const room = String(values.room || '').trim();
      const clearIdentity = Boolean(values.clearIdentity);
      const identity = clearIdentity ? '' : String(values.identity || savedConnection?.identity || '').trim();
      const service = String(values.service || savedConnection?.service || state.connection.service || '').trim();
      const appId = String(values.appId || savedConnection?.appId || state.connection.appId || '').trim();
      const mode = ['room', 'open'].includes(values.mode) ? values.mode : '';
      if (room && !/^\d{1,20}$/.test(room)) throw new Error('直播间房间号应为数字');
      if (mode === 'room' && !room) throw new Error('房间号直连模式下请填写直播间房间号');
      if (mode === 'open' && !identity) throw new Error('主播身份码模式下请填写主播身份码');
      if (!room && !identity) throw new Error('请填写直播间房间号，或填写主播身份码');
      savedConnection = {service, appId, identity, room, mode};
      try {
        await ctx.storage.set('connection-private', savedConnection);
      } catch (e) {
        throw new Error('无法保存到本机插件存储：' + (e?.message || e));
      }
      state.connection = {service, appId, room, mode, hasRoom: Boolean(room), hasIdentity: Boolean(identity)};
      state.error = '';
      if (!state.ready) await ensureHelper();
      if (state.ready) {
        if (state.helper?.running) {
          try {
            state.helper = await helper('/disconnect', {});
            controller.log('connection', '已断开旧连接以保存新设置');
          } catch {}
        }
        try {
          state.connection = mergeConnection(await helper('/config', {...savedConnection, clearIdentity}));
        } catch (e) {
          state.error = '已保存到本机，但同步到后台组件失败：' + e.message;
        }
      } else if (!state.error) {
        state.error = '已保存到本机；启动弹幕组件后会自动同步';
      }
      return state.connection;
    },
    next: () => controller.skip(),
    start: () => controller.start(),
    remove: id => controller.remove(id),
    top: id => controller.top(id),
    move: (id, delta) => controller.move(id, delta),
    playNow: id => controller.playNow(id),
    clear: () => controller.clear(),
    seek: seconds => ctx.player.seek(Math.max(0, Number(seconds) || 0)),
    simulate: (text, name = '本机测试') => controller.accept({
      id: 'local-' + Date.now() + '-' + Math.random().toString(36).slice(2),
      openId: 'local-test',
      name,
      text,
      time: Math.floor(Date.now() / 1000),
      source: 'local-test',
    }),
    toggleReceive: () => controller.updateSettings({accepting: !state.settings.accepting}),
    pause: () => ctx.player.toggle(),
  };

  let lastPollAt = 0;
  async function poll() {
    if (stopped || polling) return;
    polling = true;
    lastPollAt = Date.now();
    try {
      state.helper = await helper('/status');
      state.ready = true;
      helperFailures = 0;
      if (epoch !== state.helper.epoch) {
        epoch = state.helper.epoch;
        cursor = 0;
      }
      const batch = await helper('/events?after=' + cursor);
      if (batch.epoch !== epoch) {
        epoch = batch.epoch;
        cursor = 0;
      }
      if (batch.overflow) controller.log('warning', '弹幕积压较多，部分较早消息已过期');
      for (const event of batch.events || []) {
        cursor = Math.max(cursor, event.seq);
        void controller.accept(event.message).catch(e => controller.log('error', e.message));
      }
    } catch {
      helperFailures++;
      if (helperFailures >= 2) {
        state.ready = false;
        state.helper = {...state.helper, connected: false, phase: 'offline'};
      }
    } finally {
      polling = false;
    }
  }

  // EchoMusic 2.3.3 enables Chromium backgroundThrottling when minimized/hidden,
  // which can clamp setInterval to 60s. Drive polling from unthrottled IPC too.
  const kickPoll = () => {
    if (!stopped && !polling && Date.now() - lastPollAt >= 750) void poll();
  };

  const eventDisposers = [];
  const idleHandoff = idleEndHandoff(ctx.player.store);
  eventDisposers.push(watch(() => [
    state.pending.length, state.active, state.settings.autoPlay,
    ctx.player.store?.currentSourceQueueId, ctx.player.store?.autoNextSuppressed,
  ], () => idleHandoff.sync(state), {immediate: true, flush: 'sync'}));
  eventDisposers.push(() => idleHandoff.dispose());

  const receiveLyric = snapshot => {
    if (!snapshot) return;
    const same = snapshot.trackId === state.lyric.trackId;
    state.lyric = {...snapshot, lines: Array.isArray(snapshot.lines) ? snapshot.lines : (same ? state.lyric.lines : [])};
  };
  const refreshLyric = () => {
    try { void ctx.lyrics?.getSnapshot?.().then(receiveLyric).catch(() => {}); } catch {}
  };

  if (ctx.lyrics?.onSnapshot) eventDisposers.push(ctx.lyrics.onSnapshot(receiveLyric));
  refreshLyric();
  eventDisposers.push(ctx.events.onTrackChange(payload => {
    state.lyric = {trackId: null, lines: [], currentIndex: -1};
    refreshLyric();
    void controller.observeTrack(payload?.track ?? payload).catch(() => {});
  }));
  eventDisposers.push(ctx.events.onEnded(payload => later(() => controller.ended(payload?.track ?? (payload?.hash || payload?.id ? payload : undefined)).catch(() => {}), 180)));
  eventDisposers.push(ctx.events.onError(payload => later(() => controller.failed(payload?.track).catch(() => {}), 900)));
  if (typeof ctx.events.onTimeUpdate === 'function') eventDisposers.push(ctx.events.onTimeUpdate(kickPoll));
  eventDisposers.push(watch(ctx.player.playMode, mode => {
    if (state.active && mode !== 'sequential') ctx.player.setPlayMode('sequential');
  }));

  const CLOCK_GRACE_MS = 3000;
  const readPlayback = () => {
    const sampledAt = Date.now();
    const store = ctx.player.store;
    const native = valueOf(store?.playbackClock);
    const playing = Boolean(valueOf(ctx.player.isPlaying));
    const duration = Number(valueOf(ctx.player.duration) || current()?.duration || 0);
    const clk = native || {
      positionMs: Number(valueOf(ctx.player.currentTime) || 0) * 1000,
      sampledAt: Number(store?.currentTimeUpdatedAt) || 0,
      isPlaying: playing,
      isAdvancing: valueOf(ctx.player.playbackState) === 'playing',
      playbackRate: Number(valueOf(ctx.player.playbackRate)) || 1,
      durationMs: duration * 1000,
    };
    const age = Number(clk.sampledAt) > 0 ? sampledAt - Number(clk.sampledAt) : Infinity;
    const advancing = playing && clk.isAdvancing !== false && age >= -500 && age < CLOCK_GRACE_MS;
    return {
      playing,
      advancing,
      time: playbackTime(clk, sampledAt, CLOCK_GRACE_MS),
      duration,
      sampledAt,
      rate: Number(clk.playbackRate) || 1,
    };
  };

  const liveLyric = (track = current()) => {
    const store = ctx.lyric || ctx.stores?.lyric;
    const id = String(store?.loadedHash || '');
    if (!id || ![track?.hash, track?.id].filter(Boolean).map(String).includes(id)) return null;
    const lines = Array.isArray(store.displayLines) && store.displayLines.length
      ? store.displayLines
      : (Array.isArray(store.lines) ? store.lines : []);
    if (!lines.length && !store.isLoading) return null;
    return {
      trackId: id,
      lines,
      currentIndex: Number(store.currentIndex ?? -1),
      timeOffset: Number(store.currentTimeOffset ?? 0),
      isLoading: Boolean(store.isLoading),
    };
  };
  const resolvedLyric = (track = current()) => liveLyric(track) || state.lyric;
  const currentLyric = (opts) => {
    const track = current();
    return lyricView(resolvedLyric(track), track, readPlayback().time, opts);
  };

  let cachedTimelineObj = null;
  let cachedTimelineLines = null;
  let cachedTimelineId = '';
  let cachedTimelineOffset = 0;
  const getOverlayTimeline = () => {
    const track = current();
    const snap = resolvedLyric(track);
    const id = String(track?.hash || track?.id || '') + ':' + String(snap?.trackId || '');
    const offset = Number(snap?.timeOffset) || 0;
    if (!cachedTimelineObj || cachedTimelineLines !== snap?.lines || cachedTimelineId !== id || cachedTimelineOffset !== offset) {
      cachedTimelineObj = lyricTimeline(snap, track);
      cachedTimelineLines = snap?.lines || null;
      cachedTimelineId = id;
      cachedTimelineOffset = offset;
    }
    return cachedTimelineObj;
  };

  const Page = createPage(ctx, state, actions, current, {readPlayback, resolvedLyric});
  ctx.ui.addPage({id: 'live', title: '直播点歌', icon: 'tabler:broadcast', component: Page, sidebar: {section: 'plugins', sectionTitle: '插件', order: 0}});
  ctx.ui.settings.define({title: 'B站直播点歌', component: Page});

  const publicState = () => {
    const track = current();
    const settings = state.settings;
    const playback = readPlayback();
    return {
      connected: Boolean(state.helper.connected),
      accepting: settings.accepting,
      current: track ? {
        title: displayTitle(track),
        artist: track.artist,
        viewer: state.active?.viewer.name || '',
        kind: state.active ? 'request' : 'background',
      } : null,
      playback,
      lyrics: lyricView(resolvedLyric(track), track, playback.time, {includeTimeline: false}),
      style: Object.fromEntries([
        'showLyrics', 'lyricSize', 'lyricColor', 'lyricNextColor', 'lyricAlign',
        'lyricBold', 'lyricShadow', 'lyricNext', 'lyricTranslation', 'lyricFont', 'overlayTransparent',
      ].map(k => [k, settings[k]])),
      queue: state.pending.slice(0, 5).map(r => ({title: displayTitle(r.song), artist: r.song.artist, viewer: r.viewer.name})),
      total: state.pending.length,
    };
  };

  const coverIdentity = track => {
    const url = String(track?.coverUrl || track?.cover || '');
    if (!url) return '';
    let hash = 0;
    for (let i = 0; i < url.length; i++) hash = Math.imul(hash, 31) + url.charCodeAt(i) | 0;
    return String(track.hash || track.id || 'current') + ':' + (hash >>> 0).toString(16);
  };

  const songState = () => {
    const track = current();
    return {
      current: track ? {
        id: String(track.hash || track.id || ''),
        title: songWidgetTitle(track),
        artist: track.artist || track.embeddedMetadata?.artist || '',
        coverKey: coverIdentity(track),
      } : null,
      playback: readPlayback(),
      style: Object.fromEntries([
        'songColor', 'songBackground', 'songAccent', 'songAutoColor', 'songHideOnPause',
      ].map(k => [k, state.settings[k]])),
    };
  };

  const coverCache = new Map();
  const songCover = async key => {
    if (coverCache.has(key)) return coverCache.get(key);
    const track = current();
    if (!track || key !== coverIdentity(track)) return {status: 404, body: ''};
    const url = String(track.coverUrl || track.cover || '');
    const pending = (async () => {
      try {
        let body, type;
        if (/^https?:/i.test(url)) {
          const result = await ctx.net.request({url, responseType: 'arrayBuffer', timeoutMs: 6000, maxResponseBytes: 5 * 1024 * 1024});
          if (result.status !== 200) throw Error('cover');
          body = new Uint8Array(result.data);
          type = result.headers?.['content-type'] || 'image/jpeg';
        } else if (/^(echo-player-cover:|data:image\/)/i.test(url)) {
          const response = await fetch(url);
          if (!response.ok) throw Error('cover');
          type = response.headers.get('content-type') || 'image/jpeg';
          body = new Uint8Array(await response.arrayBuffer());
        } else {
          throw Error('cover');
        }
        if (!type.startsWith('image/') || body.length > 5 * 1024 * 1024) throw Error('cover');
        return {headers: {'content-type': type, 'cache-control': 'public, max-age=3600'}, body};
      } catch {
        return {status: 404, body: ''};
      }
    })();
    coverCache.set(key, pending);
    while (coverCache.size > 3) coverCache.delete(coverCache.keys().next().value);
    void pending.then(result => {
      if (result.status === 404 && coverCache.get(key) === pending) coverCache.delete(key);
    });
    return pending;
  };

  const fullState = () => ({
    helper: clone(state.helper),
    ready: state.ready,
    error: state.error,
    settings: clone(state.settings),
    active: clone(state.active),
    pending: clone(state.pending),
    logs: clone(state.logs),
    history: clone(state.history.slice(0, 15)),
    current: clone(current() || null),
    playing: Boolean(valueOf(ctx.player.isPlaying)),
    time: Number(valueOf(ctx.player.currentTime) || 0),
    volume: Number(valueOf(ctx.player.volume) || 0),
    playMode: valueOf(ctx.player.playMode),
    playbackState: valueOf(ctx.player.playbackState),
    sourceQueueId: ctx.player.store?.currentSourceQueueId,
    lyrics: currentLyric({includeTimeline: false}),
    capabilities: {nativeQueue: true},
  });

  const json = (status, body) => ({
    status,
    headers: {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'},
    body: JSON.stringify(body),
  });

  const server = await ctx.webServer.listen(async request => {
    if (request.method === 'GET' && request.path === '/song') {
      return {headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}, body: songHtml()};
    }
    if (request.method === 'GET' && request.path === '/song/state') {
      kickPoll();
      return json(200, songState());
    }
    if (request.method === 'GET' && request.path.startsWith('/song/cover/')) {
      try {
        return await songCover(decodeURIComponent(request.path.slice('/song/cover/'.length)));
      } catch {
        return {status: 400, body: ''};
      }
    }
    if (request.method === 'GET' && request.path === '/desktop-lyrics') {
      return {headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}, body: overlayHtml(true)};
    }
    if (request.method === 'GET' && request.path === '/overlay') {
      return {headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}, body: overlayHtml()};
    }
    if (request.method === 'GET' && request.path === '/lyrics') {
      return {headers: {'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'}, body: overlayHtml(true)};
    }
    if (request.method === 'GET' && request.path === '/overlay/state') {
      kickPoll();
      return json(200, publicState());
    }
    if (request.method === 'GET' && request.path === '/overlay/timeline') {
      return json(200, getOverlayTimeline());
    }
    if (request.headers?.['x-echo-live-token'] !== TOKEN) return json(403, {ok: false, error: 'Unauthorized'});
    if (request.method === 'GET' && request.path === '/api/state') return json(200, {ok: true, data: fullState()});
    if (request.method === 'POST' && request.path === '/api/action') {
      try {
        const body = JSON.parse(new TextDecoder().decode(request.body) || '{}');
        let result;
        switch (body.action) {
          case 'simulate': result = await actions.simulate(String(body.text || ''), String(body.name || '本机测试')); break;
          case 'next': result = await actions.next(); break;
          case 'start': result = await actions.start(); break;
          case 'remove': result = await actions.remove(body.id); break;
          case 'top': result = await actions.top(body.id); break;
          case 'move': result = await actions.move(body.id, body.delta); break;
          case 'playNow': result = await actions.playNow(body.id); break;
          case 'clear': result = await actions.clear(); break;
          case 'settings': result = actions.settings(body.settings || {}); break;
          case 'connect': result = await connect(); break;
          case 'disconnect': result = await disconnect(); break;
          case 'saveConnection': result = await actions.saveConnection(body.config || {}); break;
          case 'volume': ctx.player.setVolume(Math.max(0, Math.min(100, Number(body.value) || 0))); break;
          case 'seek': ctx.player.seek(Math.max(0, Number(body.value) || 0)); break;
          case 'pause': ctx.player.pause(); break;
          default: return json(400, {ok: false, error: '未知操作'});
        }
        return json(200, {ok: true, data: result ?? null});
      } catch (e) {
        return json(400, {ok: false, error: e?.message || '操作失败'});
      }
    }
    return json(404, {ok: false, error: 'Not found'});
  }, {port: PANEL_PORT});

  if (!server.ok) controller.log('error', 'OBS 展示服务启动失败：' + server.error);
  pollTimer = setInterval(() => void poll(), 800);
  liveRuntime = {ctx, state, controller, actions};
  ctx.dispose(async () => {
    stopped = true;
    clearInterval(pollTimer);
    clearTimeout(saveTimer);
    for (const timer of timers) clearTimeout(timer);
    for (const dispose of eventDisposers) {
      try { dispose?.(); } catch {}
    }
    try { await helper('/disconnect', {}); } catch {}
    controller.disposed = true;
    try { await ctx.storage.set('runtime', clone(controller.save())); } catch {}
    if (helperPid) {
      try { await ctx.process.terminate(helperPid); } catch {}
    }
    if (state.savedMode) ctx.player.setPlayMode(state.savedMode);
    await ctx.webServer.close();
  });

  // Register the page before asking EchoMusic for first-run helper authorization.
  if (!await ctx.storage.get('opened-before')) {
    later(() => ctx.router.push(`/main/plugin/${encodeURIComponent(ctx.id)}/live`), 200);
    await ctx.storage.set('opened-before', true);
  }
  later(async () => {
    if (await ensureHelper() && (state.connection.hasRoom || state.connection.hasIdentity)) await connect();
  }, 500);
}

export function createPage(ctx, state, actions, current, helpers = {}) {
  const {defineComponent, defineAsyncComponent, h, ref, watch, onBeforeUnmount} = ctx.vue;
  const native = name => defineAsyncComponent(ctx.ui.components[name]);
  const NativeScroll = native('PageScrollContainer');
  ctx.css.inject(consoleCss, {id: 'bili-live-console'});

  const svgIcon = (children, fill = 'none') => h('svg', {
    class: 'em-svg', viewBox: '0 0 24 24', fill, stroke: fill === 'none' ? 'currentColor' : 'none',
    'stroke-width': 1.85, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, children);
  const iconPlay = () => svgIcon([h('path', {d: 'M7 4.8v14.4a.8.8 0 0 0 1.22.68l11.2-7.2a.8.8 0 0 0 0-1.36L8.22 4.12A.8.8 0 0 0 7 4.8Z'})], 'currentColor');
  const iconPause = () => svgIcon([h('rect', {x: 6, y: 5, width: 4, height: 14, rx: 1}), h('rect', {x: 14, y: 5, width: 4, height: 14, rx: 1})], 'currentColor');
  const iconNext = () => svgIcon([h('path', {d: 'M5 5v14l10-7z'}), h('path', {d: 'M19 5v14'})]);

  const presetFontValues = new Set(PRESET_LYRIC_FONTS.map(([v]) => v));

  return defineComponent({
    name: 'BiliLiveConsole',
    setup() {
      const view = ref('console');
      const streamTab = ref('queue');
      const logsExpanded = ref(false);
      const connConfigOpen = ref(!state.helper.connected);
      const songStyleOpen = ref(false);
      const form = ref({...state.settings});
      const customFontMode = ref(!presetFontValues.has(state.settings.lyricFont));
      const connection = ref({service: '', appId: '', identity: '', room: '', mode: 'room'});
      const notice = ref(null);
      const noticeFading = ref(false);
      const testText = ref('点歌 晴天 周杰伦');
      const busy = ref(false);
      const obsTick = ref(0);

      watch(() => state.connection, c => {
        connection.value.service = c.service || '';
        connection.value.appId = c.appId || '';
        connection.value.room = c.room || '';
        connection.value.mode = c.mode === 'open' || c.mode === 'room'
          ? c.mode
          : (c.hasIdentity && !c.hasRoom ? 'open' : 'room');
      }, {immediate: true});
      watch(() => state.settings.accepting, value => { form.value.accepting = value; });
      watch(() => state.helper.connected, connected => { connConfigOpen.value = !connected; });

      let obsTimer = null;
      const stopObsTicker = () => {
        if (obsTimer) {
          clearInterval(obsTimer);
          obsTimer = null;
        }
      };
      watch(view, nextView => {
        stopObsTicker();
        if (nextView === 'obs') {
          obsTimer = setInterval(() => { obsTick.value++; }, 250);
        }
      }, {immediate: true});

      let hideNoticeTimer, removeNoticeTimer, unmounted = false;
      const clearNotice = () => {
        clearTimeout(hideNoticeTimer);
        clearTimeout(removeNoticeTimer);
        notice.value = null;
        noticeFading.value = false;
      };
      const showNotice = (text, error = false) => {
        if (unmounted) return;
        clearNotice();
        notice.value = {text, error};
        hideNoticeTimer = setTimeout(() => {
          noticeFading.value = true;
          removeNoticeTimer = setTimeout(clearNotice, 240);
        }, error ? 5000 : 3500);
      };
      onBeforeUnmount(() => {
        unmounted = true;
        clearNotice();
        stopObsTicker();
      });

      const work = async fn => {
        if (busy.value) return;
        busy.value = true;
        clearNotice();
        try {
          await fn();
        } catch (e) {
          showNotice(e?.message || '操作失败', true);
        } finally {
          busy.value = false;
        }
      };

      const button = (label, fn, extra = '', disabled = false, attrs = {}) => h('button', {
        type: 'button',
        class: ('em-btn ' + extra).trim(),
        onClick: () => work(fn),
        disabled: disabled || busy.value,
        ...attrs,
      }, label);

      const field = (label, key, {numeric = false, rows = false, object = form, type = 'text', placeholder = '', extra = ''} = {}) => h('label', {class: ('em-field ' + extra).trim()}, [
        h('span', {class: 'em-label'}, label),
        h(rows ? 'textarea' : 'input', {
          class: rows ? 'em-textarea' : 'em-input',
          type: rows ? undefined : (numeric ? 'number' : type),
          value: object.value[key],
          placeholder,
          onInput: e => { object.value[key] = numeric ? Number(e.target.value) : e.target.value; },
        }),
      ]);

      const toggleSwitch = (label, checked, onChange) => h('label', {class: 'em-switch' + (checked ? ' is-on' : '')}, [
        h('input', {type: 'checkbox', checked, onChange: e => onChange(e.target.checked)}),
        h('span', {class: 'em-switch-track', 'aria-hidden': 'true'}),
        label ? h('span', {class: 'em-switch-label'}, label) : null,
      ]);

      const colorField = (label, key) => h('label', {class: 'em-field'}, [
        h('span', {class: 'em-label'}, label),
        h('span', {class: 'em-swatch'}, [
          h('input', {type: 'color', value: form.value[key], onInput: e => { form.value[key] = e.target.value; }}),
          h('span', {class: 'em-hex'}, String(form.value[key] || '').toUpperCase()),
        ]),
      ]);

      const phase = () => ({connected: '直播中', connecting: '连接中', reconnecting: '重连中', idle: '未连接', offline: '组件未启动'}[state.helper.phase] || '未连接');
      const phaseDot = () => state.helper.connected ? 'ok' : (state.helper.phase === 'connecting' || state.helper.phase === 'reconnecting') ? 'warn' : '';
      const runTest = async () => {
        const result = await actions.simulate(testText.value);
        if (result?.voted) {
          showNotice(`已投出切歌票（${result.votes}/${result.needed}）`);
        } else if (result?.canceled) {
          showNotice(`已撤回 ${result.canceled} 首测试点歌`);
        } else {
          showNotice(result?.ok ? '测试指令已执行' : result?.error || '测试已处理', Boolean(result?.error));
        }
      };
      const saveConn = async () => {
        await actions.saveConnection(connection.value);
        connection.value.identity = '';
        showNotice(
          connection.value.mode === 'open'
            ? '已保存：将通过主播身份码连接'
            : (state.connection.hasRoom ? '已保存：将直连房间 ' + state.connection.room : '连接设置已保存')
        );
      };
      const clearSavedIdentity = async () => {
        connection.value.identity = '';
        connection.value.mode = 'room';
        await actions.saveConnection({...connection.value, clearIdentity: true});
        showNotice('已清除本机保存的主播身份码');
      };

      const resetLyricStyle = () => {
        const keys = ['showLyrics', 'lyricSize', 'lyricColor', 'lyricNextColor', 'lyricAlign', 'lyricBold', 'lyricShadow', 'lyricNext', 'lyricTranslation', 'lyricFont'];
        const patch = Object.fromEntries(keys.map(k => [k, DEFAULTS[k]]));
        Object.assign(form.value, patch);
        customFontMode.value = false;
        actions.settings(patch);
        Object.assign(form.value, state.settings);
        showNotice('歌词样式已恢复默认');
      };

      const resetSongStyle = () => {
        const keys = ['songColor', 'songBackground', 'songAccent', 'songAutoColor', 'songHideOnPause'];
        const patch = Object.fromEntries(keys.map(k => [k, DEFAULTS[k]]));
        Object.assign(form.value, patch);
        actions.settings(patch);
        Object.assign(form.value, state.settings);
        showNotice('歌曲组件样式已恢复默认');
      };

      return () => {
        const track = state.active?.song || current();
        const elapsed = Math.max(0, Number(valueOf(ctx.player.currentTime)) || 0);
        const totalDuration = Math.max(0, Number(valueOf(ctx.player.duration)) || Number(track?.duration) || 0);
        const pct = totalDuration > 0 ? Math.min(100, Math.max(0, elapsed / totalDuration * 100)) : 0;
        const isPlaying = Boolean(valueOf(ctx.player.isPlaying));
        const canSeek = Boolean(track && totalDuration > 0 && typeof actions.seek === 'function');
        const historyLogs = state.history.map(r => ({
          at: r.finishedAt,
          kind: r.result === 'failed' ? 'error' : 'history',
          text: displayTitle(r.song) + ' · ' + r.song.artist,
          viewer: r.viewer.name + ' · ' + ({played: '已播放', skipped: '已切歌', failed: '播放失败', removed: '已移除', interrupted: '手动切换'}[r.result] || r.result),
        }));

        const onScrubClick = e => {
          if (!canSeek) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          void actions.seek(ratio * totalDuration);
        };

        // Reusable Qobuz-style Elevated Connection Dock
        const connectionDock = (alwaysOpen = false) => {
          const expanded = alwaysOpen || connConfigOpen.value;
          const roomSummary = state.helper.connected
            ? `房间 ${state.helper.room} · ${state.helper.anchor || '已连接'}`
            : connection.value.mode === 'open' && state.connection.hasIdentity
              ? '主播身份码模式（已保存）'
              : state.connection.hasRoom
                ? `目标房间 ${state.connection.room}`
                : state.connection.hasIdentity
                  ? '已保存本机主播身份码'
                  : '尚未配置直播间';
          return h('section', {class: 'em-dock', 'aria-label': '直播间连接'}, [
            h('div', {class: 'em-dock-top'}, [
              h('div', {class: 'em-dock-meta'}, [
                h('div', {class: 'em-dock-title'}, [h('i', {class: 'em-dot ' + phaseDot()}), h('span', roomSummary)]),
                h('div', {class: 'em-dock-sub'}, `${phase()} · 接收弹幕 ${state.helper.received || 0} 条`),
              ]),
              h('div', {class: 'em-row-flex'}, [
                state.ready
                  ? button(state.helper.running ? '断开' : '连接直播间', state.helper.running ? actions.disconnect : actions.connect, state.helper.running ? 'sm' : 'solid sm')
                  : button('启动组件', actions.startHelper, 'solid sm', state.componentBusy),
                !alwaysOpen ? button(expanded ? '收起' : '配置', () => { connConfigOpen.value = !connConfigOpen.value; }, 'text sm') : null,
              ]),
            ]),
            state.error || state.helper.error ? h('div', {class: 'em-warning'}, state.error || state.helper.error) : null,
            expanded ? h('div', {class: 'em-dock-form'}, [
              h('div', {class: 'em-row-flex', style: 'justify-content:space-between'}, [
                h('div', {class: 'em-seg-inline', role: 'group', 'aria-label': '连接方式'}, [
                  h('button', {type: 'button', class: connection.value.mode !== 'open' ? 'active' : '', onClick: () => { connection.value.mode = 'room'; }}, '房间号直连'),
                  h('button', {type: 'button', class: connection.value.mode === 'open' ? 'active' : '', onClick: () => { connection.value.mode = 'open'; }}, '主播身份码'),
                ]),
                button('保存连接', saveConn, 'solid sm'),
              ]),
              connection.value.mode !== 'open'
                ? h('div', {class: 'em-field'}, [
                  field('直播间房间号', 'room', {object: connection, placeholder: '例如 21452505'}),
                  h('p', {class: 'em-hint'}, '填写 B站直播间房间号即可直连；若未登录状态被 B站限流收不到弹幕，可切换至「主播身份码」。'),
                ])
                : h('div', {class: 'em-fold-body', style: 'margin-top:0'}, [
                  field('主播身份码', 'identity', {object: connection, type: 'password', placeholder: state.connection.hasIdentity ? '已保存，留空保持不变' : '填写对应接入服务的主播身份码'}),
                  field('接入服务地址', 'service', {object: connection, placeholder: 'https://…'}),
                  field('应用 ID', 'appId', {object: connection}),
                  state.connection.hasIdentity && state.connection.hasRoom
                    ? h('div', {class: 'em-row-flex'}, [button('清除已保存身份码', clearSavedIdentity, 'danger-text')])
                    : null,
                ]),
            ]) : null,
          ]);
        };

        // View 1: Editorial Split Gallery Console
        const consoleView = () => {
          const activeLogs = streamTab.value === 'history' ? historyLogs : state.logs;
          const visibleLogs = logsExpanded.value ? activeLogs : activeLogs.slice(0, 12);
          return h('div', {class: 'em-gallery'}, [
            // Left Album Stage
            h('section', {class: 'em-stage-left', 'aria-label': '正在播放'}, [
              h('div', {class: 'em-now-head'}, [
                h('div', {class: 'em-cover-frame'}, track?.coverUrl ? [
                  h('img', {class: 'em-cover-aura', src: track.coverUrl, alt: '', referrerpolicy: 'no-referrer', 'aria-hidden': 'true'}),
                  h('img', {class: 'em-cover-img', src: track.coverUrl, alt: '歌曲封面', referrerpolicy: 'no-referrer'}),
                ] : [
                  h('div', {class: 'em-cover-empty', 'aria-hidden': 'true'}, [h('div', {class: 'em-disc-ring'}, [h('div', {class: 'em-disc-core'})])]),
                ]),
                h('div', {class: 'em-now-meta'}, [
                  h('h2', {class: 'em-now-title', title: displayTitle(track) || '等待第一首点歌'}, displayTitle(track) || '等待第一首点歌'),
                  h('div', {class: 'em-now-sub'}, [
                    h('span', track?.artist || '连接直播间后即可接收观众点歌'),
                    track ? h('span', '·') : null,
                    state.active
                      ? h('span', {class: 'em-now-requester'}, '点播：' + state.active.viewer.name)
                      : track ? h('span', '当前播放') : null,
                  ]),
                ]),
              ]),
              h('div', {class: 'em-scrubber'}, [
                h('div', {
                  class: 'em-track-hit' + (canSeek ? ' is-seekable' : ''),
                  role: 'slider',
                  'aria-label': '播放进度',
                  'aria-valuemin': 0,
                  'aria-valuemax': Math.round(totalDuration),
                  'aria-valuenow': Math.round(elapsed),
                  title: canSeek ? '点击跳转播放进度' : undefined,
                  onClick: onScrubClick,
                }, [
                  h('div', {class: 'em-track-bar'}, [h('div', {class: 'em-track-fill', style: {width: pct + '%'}})]),
                ]),
                h('div', {class: 'em-time-pair'}, [h('span', durationText(elapsed)), h('span', durationText(totalDuration))]),
              ]),
              h('div', {class: 'em-transport'}, [
                h('div', {class: 'em-transport-left'}, [
                  h('button', {
                    type: 'button', class: 'em-play-btn',
                    'aria-label': isPlaying ? '暂停' : '播放', title: isPlaying ? '暂停' : '播放',
                    disabled: busy.value, onClick: () => work(actions.pause),
                  }, [isPlaying ? iconPause() : iconPlay()]),
                  h('button', {
                    type: 'button', class: 'em-icon-btn',
                    disabled: busy.value || (!state.active && !state.pending.length),
                    onClick: () => work(actions.next),
                  }, [iconNext(), h('span', '下一首')]),
                ]),
                toggleSwitch(state.settings.accepting ? '接收点歌' : '已暂停接收', state.settings.accepting, () => work(actions.toggleReceive)),
              ]),
            ]),

            // Right Open Editorial Stream + Connection Dock
            h('div', {class: 'em-stage-right'}, [
              h('section', {'aria-label': '队列与动态'}, [
                h('div', {class: 'em-stream-head'}, [
                  h('div', {class: 'em-stream-tabs', role: 'tablist'}, [
                    h('button', {
                      type: 'button', role: 'tab', 'aria-selected': streamTab.value === 'queue',
                      class: 'em-stream-tab' + (streamTab.value === 'queue' ? ' active' : ''),
                      onClick: () => { streamTab.value = 'queue'; },
                    }, ['待播队列', h('span', {class: 'em-stream-count'}, state.pending.length + '/' + state.settings.maxQueue)]),
                    h('button', {
                      type: 'button', role: 'tab', 'aria-selected': streamTab.value === 'events',
                      class: 'em-stream-tab' + (streamTab.value === 'events' ? ' active' : ''),
                      onClick: () => { streamTab.value = 'events'; logsExpanded.value = false; },
                    }, '实时动态'),
                    h('button', {
                      type: 'button', role: 'tab', 'aria-selected': streamTab.value === 'history',
                      class: 'em-stream-tab' + (streamTab.value === 'history' ? ' active' : ''),
                      onClick: () => { streamTab.value = 'history'; logsExpanded.value = false; },
                    }, '播放记录'),
                  ]),
                  streamTab.value === 'queue' ? h('div', {class: 'em-row-flex'}, [
                    button('开始播点歌', actions.start, (!state.active && state.pending.length) ? 'solid sm' : 'sm', Boolean(state.active) || !state.pending.length),
                    button('清空', actions.clear, 'text sm', !state.pending.length),
                  ]) : null,
                ]),
                state.searching ? h('div', {class: 'em-searching'}, [h('i', {class: 'em-dot warn'}), '正在搜索：' + state.searching]) : null,
                streamTab.value === 'queue'
                  ? (state.pending.length
                    ? h('div', {class: 'em-tracklist', style: 'margin-top:12px'}, state.pending.map((r, i) => {
                      const thumb = r.song.coverUrl || r.song.cover;
                      return h('div', {class: 'em-track-row', key: r.id}, [
                        h('span', {class: 'em-t-num'}, String(i + 1).padStart(2, '0')),
                        thumb
                          ? h('img', {class: 'em-t-thumb', src: thumb, alt: '', referrerpolicy: 'no-referrer'})
                          : h('div', {class: 'em-t-thumb-empty', 'aria-hidden': 'true'}, String(i + 1).padStart(2, '0')),
                        h('div', {class: 'em-t-main'}, [
                          h('div', {class: 'em-t-title', title: displayTitle(r.song)}, displayTitle(r.song)),
                          h('div', {class: 'em-t-sub', title: `${r.song.artist} · ${r.viewer.name}`}, `${r.song.artist} · 点歌：${r.viewer.name}`),
                        ]),
                        h('div', {class: 'em-t-right'}, [
                          h('span', {class: 'em-t-dur'}, durationText(r.song.duration)),
                          h('div', {class: 'em-t-actions'}, [
                            button('播放', () => actions.playNow(r.id), 'text sm', false, {title: '立即插播此曲'}),
                            button('↑', () => actions.move(r.id, -1), 'icon-xs em-t-move', i === 0, {'aria-label': '上移', title: '上移'}),
                            button('↓', () => actions.move(r.id, 1), 'icon-xs em-t-move', i === state.pending.length - 1, {'aria-label': '下移', title: '下移'}),
                            button('置顶', () => actions.top(r.id), 'text sm', i === 0),
                            button('移除', () => actions.remove(r.id), 'danger-text'),
                          ]),
                        ]),
                      ]);
                    }))
                    : h('div', {class: 'em-empty', style: 'margin-top:14px'}, [
                      h('strong', '待播队列为空'),
                      `观众发送「${state.settings.command} 歌名 歌手」或「${state.settings.command} BV号 / 短链」即可点歌`,
                    ]))
                  : (activeLogs.length
                    ? h('div', {style: 'margin-top:10px'}, [
                      h('div', {class: 'em-logs'}, visibleLogs.map((log, i) => h('div', {class: 'em-log-row ' + log.kind, key: i}, [
                        h('time', clock(log.at)),
                        h('i', {class: 'em-log-dot', 'aria-hidden': 'true'}),
                        h('span', {class: 'em-log-text'}, log.text),
                        log.viewer ? h('span', {class: 'em-log-viewer'}, log.viewer) : null,
                      ]))),
                      activeLogs.length > 12 ? h('div', {class: 'em-logs-more'}, [
                        button(
                          logsExpanded.value ? '收起记录' : `展开全部（共 ${activeLogs.length} 条）`,
                          () => { logsExpanded.value = !logsExpanded.value; },
                          'text sm'
                        ),
                      ]) : null,
                    ])
                    : h('div', {class: 'em-empty', style: 'margin-top:14px'}, '点歌记录与播放动态会显示在这里')),
              ]),

              // Minimal Editorial Quick Simulator
              h('div', {class: 'em-cmd-bar'}, [
                h('span', {class: 'em-cmd-label'}, '本机试点歌'),
                h('input', {
                  class: 'em-cmd-input',
                  value: testText.value,
                  placeholder: '输入「点歌 歌名」「点歌 BV号」或「取消点歌」',
                  'aria-label': '本机试点歌指令',
                  onInput: e => { testText.value = e.target.value; },
                  onKeydown: e => { if (e.key === 'Enter') work(runTest); },
                }),
                button('测试', runTest, 'sm'),
              ]),

              // Elevated Live Room Connection Dock
              connectionDock(false),
            ]),
          ]);
        };

        // View 2: OBS Live Stage & Open Directory Index (2 sources: Song Widget + Pure Lyrics)
        const obsView = () => {
          void obsTick.value; // subscribe to 250ms live preview tick
          const curTrack = current();
          const liveTime = typeof helpers.readPlayback === 'function' ? helpers.readPlayback().time : elapsed;
          const snap = typeof helpers.resolvedLyric === 'function' ? helpers.resolvedLyric(curTrack) : state.lyric;
          const previewLyric = lyricView(snap, curTrack, liveTime, {includeTimeline: false});
          const previewTitle = songWidgetTitle(curTrack) || '示例歌曲名称';
          const previewArtist = curTrack?.artist || '歌手名';
          const previewFont = form.value.lyricFont || DEFAULTS.lyricFont;
          const selectFontVal = customFontMode.value ? '__custom__' : (presetFontValues.has(previewFont) ? previewFont : '__custom__');

          return h('div', {class: 'em-obs-page'}, [
            // Top Live Lyric Stage & Inspector
            h('section', [
              h('div', {class: 'em-section-head'}, [
                h('h2', '歌词样式预览与配置'),
                h('div', {class: 'em-row-flex', style: 'gap:12px'}, [
                  toggleSwitch('显示同步歌词', form.value.showLyrics, v => { form.value.showLyrics = v; }),
                  button('恢复默认', resetLyricStyle, 'text sm'),
                  button('保存样式', () => {
                    actions.settings(form.value);
                    Object.assign(form.value, state.settings);
                    showNotice('歌词样式已保存，OBS 自动更新');
                  }, 'solid'),
                ]),
              ]),
              h('div', {class: 'em-lyric-stage'}, form.value.showLyrics ? [
                h('div', {
                  class: 'em-lyric-main',
                  style: {
                    fontSize: Math.max(16, Math.min(72, Number(form.value.lyricSize) || 30)) + 'px',
                    fontFamily: `"${previewFont}","Microsoft YaHei",sans-serif`,
                    color: form.value.lyricColor,
                    textAlign: form.value.lyricAlign,
                    fontWeight: form.value.lyricBold ? '700' : '400',
                    textShadow: form.value.lyricShadow ? '0 2px 10px rgba(0,0,0,.62),0 1px 2px rgba(0,0,0,.8)' : 'none',
                  },
                }, previewLyric.current || '歌词样式预览'),
                form.value.lyricTranslation ? h('div', {
                  class: 'em-lyric-sub',
                  style: {color: form.value.lyricNextColor, textAlign: form.value.lyricAlign, fontFamily: `"${previewFont}","Microsoft YaHei",sans-serif`},
                }, previewLyric.translation || 'Translation preview line') : null,
                form.value.lyricNext ? h('div', {
                  class: 'em-lyric-next',
                  style: {color: form.value.lyricNextColor, textAlign: form.value.lyricAlign, fontFamily: `"${previewFont}","Microsoft YaHei",sans-serif`},
                }, previewLyric.next || '下一句歌词预览') : null,
              ] : [h('div', {class: 'em-lyric-off'}, '已关闭同步歌词显示')]),
              h('div', {class: 'em-inspector'}, [
                field('字号 (16–72)', 'lyricSize', {numeric: true, extra: 'em-w-num'}),
                h('div', {class: 'em-field'}, [
                  h('span', {class: 'em-label'}, '对齐'),
                  h('div', {class: 'em-seg-inline', role: 'group', 'aria-label': '对齐方式'}, [['left', '左'], ['center', '中'], ['right', '右']].map(([val, txt]) =>
                    h('button', {type: 'button', class: form.value.lyricAlign === val ? 'active' : '', onClick: () => { form.value.lyricAlign = val; }}, txt)
                  )),
                ]),
                h('label', {class: 'em-field em-w-sel'}, [
                  h('span', {class: 'em-label'}, '字体'),
                  h('select', {
                    class: 'em-select',
                    value: selectFontVal,
                    onChange: e => {
                      if (e.target.value === '__custom__') {
                        customFontMode.value = true;
                      } else {
                        customFontMode.value = false;
                        form.value.lyricFont = e.target.value;
                      }
                    },
                  }, [
                    ...PRESET_LYRIC_FONTS.map(([v, t]) => h('option', {value: v}, t)),
                    h('option', {value: '__custom__'}, '自定义系统字体…'),
                  ]),
                ]),
                customFontMode.value ? field('自定义字体名', 'lyricFont', {placeholder: '如 霞鹜文楷 / PingFang SC', extra: 'em-w-font'}) : null,
                colorField('当前歌词', 'lyricColor'),
                colorField('下一句 / 翻译', 'lyricNextColor'),
              ]),
              h('div', {class: 'em-toggles-strip'}, [
                toggleSwitch('粗体', form.value.lyricBold, v => { form.value.lyricBold = v; }),
                toggleSwitch('文字阴影', form.value.lyricShadow, v => { form.value.lyricShadow = v; }),
                toggleSwitch('显示下一句', form.value.lyricNext, v => { form.value.lyricNext = v; }),
                toggleSwitch('显示翻译（歌曲提供时）', form.value.lyricTranslation, v => { form.value.lyricTranslation = v; }),
              ]),
            ]),

            // Bottom Open Editorial Index of OBS Browser Sources (strictly 2 sources)
            h('section', [
              h('div', {class: 'em-section-head'}, [
                h('h2', 'OBS 浏览器来源地址'),
                h('span', {class: 'em-hint'}, '在 OBS 添加「浏览器」来源，粘贴地址后即可自动同步'),
              ]),
              h('div', {class: 'em-index-list'}, [
                // Source 1: Song Widget
                h('div', {class: 'em-index-item'}, [
                  h('div', {class: 'em-index-row'}, [
                    h('div', [h('div', {class: 'em-index-name'}, '歌曲组件'), h('div', {class: 'em-index-spec'}, '960 × 160 · 封面、进度条与点歌提示')]),
                    h('input', {class: 'em-url-input', value: 'http://127.0.0.1:29638/song', readonly: true, 'aria-label': '歌曲组件地址', onClick: e => e.target.select(), onFocus: e => e.target.select()}),
                    h('div', {class: 'em-row-flex'}, [
                      button('复制地址', async () => { await copyObsAddress('http://127.0.0.1:29638/song'); showNotice('歌曲组件地址已复制'); }),
                      button(songStyleOpen.value ? '收起样式' : '组件样式', () => { songStyleOpen.value = !songStyleOpen.value; }, 'text'),
                    ]),
                  ]),
                  songStyleOpen.value ? h('div', {class: 'em-index-subpanel'}, [
                    h('div', {class: 'em-song-preview'}, [
                      h('div', {class: 'em-song-preview-grid', style: {color: form.value.songColor}}, [
                        h('div', {class: 'em-sp-art', style: {background: form.value.songBackground}}, curTrack?.coverUrl
                          ? [h('img', {src: curTrack.coverUrl, alt: '', referrerpolicy: 'no-referrer'})]
                          : '♫'),
                        h('div', {class: 'em-sp-card', style: {background: form.value.songBackground}}, [
                          h('div', {class: 'em-sp-title'}, previewTitle),
                          h('div', {class: 'em-sp-artist'}, previewArtist),
                        ]),
                        h('div', {class: 'em-sp-card', style: {background: form.value.songBackground}}, [
                          h('div', {class: 'em-sp-time'}, [h('span', durationText(elapsed)), h('span', durationText(totalDuration || 215))]),
                          h('div', {class: 'em-sp-bar'}, [h('div', {class: 'em-sp-fill', style: {background: form.value.songAccent, width: (pct || 46) + '%'}})]),
                        ]),
                      ]),
                    ]),
                    h('div', {class: 'em-subpanel-controls'}, [
                      toggleSwitch('跟随封面配色', form.value.songAutoColor, v => { form.value.songAutoColor = v; }),
                      toggleSwitch('暂停时隐藏', form.value.songHideOnPause, v => { form.value.songHideOnPause = v; }),
                      colorField('文字', 'songColor'),
                      colorField('底色', 'songBackground'),
                      colorField('进度条', 'songAccent'),
                      button('恢复默认', resetSongStyle, 'text sm'),
                      button('保存样式', () => {
                        actions.settings(form.value);
                        Object.assign(form.value, state.settings);
                        showNotice('歌曲组件样式已保存，OBS 自动更新');
                      }, 'solid'),
                    ]),
                  ]) : null,
                ]),
                // Source 2: Desktop Lyrics
                h('div', {class: 'em-index-item'}, [
                  h('div', {class: 'em-index-row'}, [
                    h('div', [h('div', {class: 'em-index-name'}, '纯歌词'), h('div', {class: 'em-index-spec'}, '960 × 200 · 透明背景 · 兼容 /lyrics')]),
                    h('input', {class: 'em-url-input', value: 'http://127.0.0.1:29638/desktop-lyrics', readonly: true, 'aria-label': '纯歌词地址', onClick: e => e.target.select(), onFocus: e => e.target.select()}),
                    h('div', {class: 'em-row-flex'}, [
                      button('复制地址', async () => { await copyObsAddress('http://127.0.0.1:29638/desktop-lyrics'); showNotice('纯歌词地址已复制'); }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
          ]);
        };

        // View 3: Editorial Specification Manual Settings
        const settingsView = () => h('div', {class: 'em-settings-grid'}, [
          h('section', [
            h('div', {class: 'em-section-head'}, [
              h('h2', '点歌规则'),
              h('div', {class: 'em-row-flex'}, [
                button('复制点歌说明', async () => {
                  await copyObsAddress(buildRuleSummary(form.value));
                  showNotice('直播间点歌说明已复制，可直接粘贴到公告');
                }, 'sm'),
                button('保存规则', () => {
                  actions.settings(form.value);
                  Object.assign(form.value, state.settings);
                  showNotice('点歌规则已保存');
                }, 'solid'),
              ]),
            ]),
            h('div', {class: 'em-spec-list'}, [
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '点歌指令'), h('div', {class: 'em-spec-note'}, '支持「指令 歌名」「指令 BV号 / 短链」，观众发「取消点歌」可撤回')]),
                h('div', {class: 'em-spec-val text-val'}, [h('input', {class: 'em-input', value: form.value.command, 'aria-label': '点歌指令', onInput: e => { form.value.command = e.target.value; }})]),
              ]),
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '指令别名（可选）'), h('div', {class: 'em-spec-note'}, '额外触发词，用逗号分隔，例如：点播, 来一首')]),
                h('div', {class: 'em-spec-val text-val'}, [h('input', {class: 'em-input', value: form.value.commandAliases, placeholder: '可选，逗号分隔', 'aria-label': '指令别名', onInput: e => { form.value.commandAliases = e.target.value; }})]),
              ]),
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '切歌权限'), h('div', {class: 'em-spec-note'}, '控制弹幕发送「切歌 / 下一首 / 跳过」的触发权限')]),
                h('div', {class: 'em-spec-val select-val'}, [
                  h('select', {
                    class: 'em-select', 'aria-label': '切歌权限',
                    value: form.value.skipPolicy,
                    onChange: e => { form.value.skipPolicy = e.target.value; },
                  }, SKIP_POLICIES.map(([val, label]) => h('option', {value: val}, label))),
                ]),
              ]),
              form.value.skipPolicy === 'vote' ? h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '投票切歌所需人数'), h('div', {class: 'em-spec-note'}, '同一首歌曲达到该独立观众人数后自动切歌（主播与管理员可直切）')]),
                h('div', {class: 'em-spec-val'}, [
                  h('input', {class: 'em-input', type: 'number', value: form.value.skipVoteCount, 'aria-label': '投票切歌人数', onInput: e => { form.value.skipVoteCount = Number(e.target.value); }}),
                  h('span', {class: 'em-label'}, '人'),
                ]),
              ]) : null,
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '每人待播上限'), h('div', {class: 'em-spec-note'}, '单名观众同时在队列中的最大曲目数')]),
                h('div', {class: 'em-spec-val'}, [h('input', {class: 'em-input', type: 'number', value: form.value.perUser, 'aria-label': '每人待播上限', onInput: e => { form.value.perUser = Number(e.target.value); }}), h('span', {class: 'em-label'}, '首')]),
              ]),
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '点歌冷却'), h('div', {class: 'em-spec-note'}, '同一观众连续点歌的最小间隔（0 为不冷却）')]),
                h('div', {class: 'em-spec-val'}, [h('input', {class: 'em-input', type: 'number', value: form.value.cooldown, 'aria-label': '点歌冷却', onInput: e => { form.value.cooldown = Number(e.target.value); }}), h('span', {class: 'em-label'}, '秒')]),
              ]),
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '队列容量上限'), h('div', {class: 'em-spec-note'}, '待播队列允许容纳的最大歌曲数')]),
                h('div', {class: 'em-spec-val'}, [h('input', {class: 'em-input', type: 'number', value: form.value.maxQueue, 'aria-label': '队列上限', onInput: e => { form.value.maxQueue = Number(e.target.value); }}), h('span', {class: 'em-label'}, '首')]),
              ]),
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '单曲最长时长'), h('div', {class: 'em-spec-note'}, '超过该时长的歌曲与 B站视频将被自动拒绝')]),
                h('div', {class: 'em-spec-val'}, [h('input', {class: 'em-input', type: 'number', value: form.value.maxDuration, 'aria-label': '最长时长', onInput: e => { form.value.maxDuration = Number(e.target.value); }}), h('span', {class: 'em-label'}, '秒')]),
              ]),
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '空闲时自动播放点歌')]),
                toggleSwitch('', form.value.autoPlay, v => { form.value.autoPlay = v; }),
              ]),
              h('div', {class: 'em-spec-row'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '点歌播完后恢复原播放歌单')]),
                toggleSwitch('', form.value.resumeBackground, v => { form.value.resumeBackground = v; }),
              ]),
              h('div', {class: 'em-spec-block'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '管理员名单'), h('div', {class: 'em-spec-note'}, '填写 B站 UID 或 OpenID（逗号/换行分隔），享有直接切歌与豁免冷却权限')]),
                h('textarea', {
                  class: 'em-textarea', value: form.value.admins,
                  placeholder: '输入管理员 UID 或 OpenID，以逗号或换行分隔', 'aria-label': '管理员名单',
                  onInput: e => { form.value.admins = e.target.value; },
                }),
              ]),
              h('div', {class: 'em-spec-block'}, [
                h('div', [h('div', {class: 'em-spec-key'}, '观众黑名单'), h('div', {class: 'em-spec-note'}, '屏蔽指定 UID 或 OpenID 的点歌与切歌请求')]),
                h('textarea', {
                  class: 'em-textarea', value: form.value.blockedUsers,
                  placeholder: '输入需屏蔽观众的 UID 或 OpenID，以逗号或换行分隔', 'aria-label': '观众黑名单',
                  onInput: e => { form.value.blockedUsers = e.target.value; },
                }),
              ]),
              h('div', {class: 'em-spec-block'}, [
                h('div', {class: 'em-spec-key'}, '歌曲屏蔽词'),
                h('textarea', {
                  class: 'em-textarea', value: form.value.blacklist,
                  placeholder: '输入屏蔽关键词，以逗号或换行分隔', 'aria-label': '屏蔽词',
                  onInput: e => { form.value.blacklist = e.target.value; },
                }),
              ]),
            ]),
          ]),
          h('aside', [
            h('div', {class: 'em-section-head'}, [h('h2', '直播间接入')]),
            connectionDock(true),
          ]),
        ]);

        return h(NativeScroll, {class: 'blive-scroll'}, {
          default: () => h('div', {class: 'blive'}, [h('div', {class: 'blive-inner'}, [
            h('header', {class: 'em-masthead'}, [
              h('div', {class: 'em-mast-left'}, [
                h('h1', {class: 'em-brand'}, '直播点歌'),
                h('nav', {class: 'em-nav', 'aria-label': '直播点歌视图'}, [
                  h('button', {type: 'button', class: 'em-nav-btn' + (view.value === 'console' ? ' active' : ''), onClick: () => { view.value = 'console'; }}, '控制台'),
                  h('button', {type: 'button', class: 'em-nav-btn' + (view.value === 'obs' ? ' active' : ''), onClick: () => { view.value = 'obs'; }}, 'OBS 展示'),
                  h('button', {type: 'button', class: 'em-nav-btn' + (view.value === 'settings' ? ' active' : ''), onClick: () => { view.value = 'settings'; }}, '规则设置'),
                ]),
              ]),
              h('div', {class: 'em-mast-status'}, [
                h('span', {class: 'em-status-item'}, [
                  h('i', {class: 'em-dot ' + phaseDot()}),
                  h('span', state.helper.connected ? `房间 ${state.helper.room}` : phase()),
                ]),
                h('span', {class: 'em-status-item'}, [
                  h('i', {class: 'em-dot ' + (state.settings.accepting ? 'ok' : '')}),
                  h('span', state.settings.accepting ? '接收中' : '已暂停'),
                ]),
              ]),
            ]),
            view.value === 'obs' ? obsView() : view.value === 'settings' ? settingsView() : consoleView(),
            notice.value ? h('div', {class: ['em-notice', {'is-fading': noticeFading.value}], role: 'status'}, [
              h('i', {class: notice.value.error ? 'em-dot warn' : 'em-dot ok'}),
              h('span', notice.value.text),
            ]) : null,
          ])]),
        });
      };
    },
  });
}
