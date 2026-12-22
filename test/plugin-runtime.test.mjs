import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_ENTRY = path.resolve(__dirname, '..', 'dist', 'plugin', 'index.js');

function createMockCtx() {
  const storageMap = new Map([['opened-before', true]]);
  const disposers = [];
  const audioSources = [];
  let webHandler = null;
  let timeUpdateCb = null;
  const netCalls = [];
  const track = {
    id: 't1',
    hash: 'a'.repeat(32),
    name: 'セプテンバー (九月)(札幌 version)',
    title: 'サカナクション - セプテンバー (九月)(札幌 version)',
    artist: 'サカナクション',
    duration: 240,
    coverUrl: '',
  };

  const ctx = {
    id: 'bili-live-requests',
    vue: {
      reactive: obj => obj,
      watch: () => () => {},
      defineComponent: def => def,
      defineAsyncComponent: x => x,
      h: (tag, props, children) => ({tag, props, children}),
      ref: v => ({value: v}),
      onBeforeUnmount: () => {},
    },
    css: {inject() {}},
    router: {push() {}},
    storage: {
      get: async k => storageMap.get(k),
      set: async (k, v) => { storageMap.set(k, v); },
    },
    process: {
      launch: async () => ({ok: false, error: 'disabled in test'}),
      terminate: async () => {},
    },
    net: {
      request: async opts => {
        netCalls.push(opts.url);
        if (opts.url.endsWith('/status')) {
          return {status: 200, data: {ok: true, data: {epoch: 'e1', phase: 'connected', connected: true, running: true, room: 21452505, received: 1}}};
        }
        if (opts.url.includes('/events?after=')) {
          return {status: 200, data: {ok: true, data: {epoch: 'e1', events: []}}};
        }
        if (opts.url.endsWith('/config')) {
          return {status: 200, data: {ok: true, data: {service: '', appId: '', room: '', hasRoom: false, hasIdentity: false}}};
        }
        return {status: 404, data: {ok: false}};
      },
    },
    kugou: {
      search: {
        search: async query => ({
          status: 1,
          error_code: 0,
          data: {
            lists: [{FileHash: 'b'.repeat(32), SongName: query, SingerName: 'Singer', Duration: 180}],
          },
        }),
      },
    },
    lyric: {
      loadedHash: 'a'.repeat(32),
      displayLines: [
        {time: 1, text: 'First Line', translated: '第一句'},
        {time: 8, text: 'Second Line', translated: '第二句'},
      ],
      currentIndex: 0,
      currentTimeOffset: 0,
      isLoading: false,
    },
    player: {
      currentTrack: {value: track},
      currentTime: {value: 2},
      duration: {value: 240},
      isPlaying: {value: true},
      playbackState: {value: 'playing'},
      playbackRate: {value: 1},
      playMode: {value: 'list'},
      volume: {value: 80},
      store: {
        currentSourceQueueId: 'queue:user',
        autoNextSuppressed: false,
        setAutoNextSuppressed(v) { this.autoNextSuppressed = v; },
        playbackClock: {positionMs: 2000, sampledAt: Date.now(), isPlaying: true, isAdvancing: true, playbackRate: 1, durationMs: 240000},
        next() {},
      },
      audioSource: {
        register(def) {
          const rec = {id: def.id, transformStages: def.transformStages, transform: def.transform, resolve: def.resolve, disposed: false};
          audioSources.push(rec);
          return () => { rec.disposed = true; };
        },
      },
      setPlayMode() {},
      playTrack: async () => true,
      stop: async () => {},
      seek() {},
      toggle() {},
      pause() {},
      setVolume() {},
    },
    playlist: {
      replace() {},
      getQueueSongs: () => [track],
      getActiveQueue: () => ({id: 'queue:user'}),
      setActiveQueue() {},
    },
    events: {
      onTrackChange: () => () => {},
      onEnded: () => () => {},
      onError: () => () => {},
      onTimeUpdate: cb => { timeUpdateCb = cb; return () => {}; },
    },
    ui: {
      components: {PageScrollContainer: () => {}},
      addPage() {},
      settings: {define() {}},
    },
    webServer: {
      listen: async handler => { webHandler = handler; return {ok: true}; },
      close: async () => {},
    },
    dispose(fn) { disposers.push(fn); },
  };

  return {
    ctx,
    getWebHandler: () => webHandler,
    getTimeUpdateCb: () => timeUpdateCb,
    disposers,
    audioSources,
    netCalls,
    storageMap,
  };
}

test('built dist/plugin/index.js activates cleanly, serves optimized OBS routes, supports 2.3.3 hooks, and disposes audio sources', async () => {
  assert.ok(fs.existsSync(DIST_ENTRY), 'dist/plugin/index.js must be built before running runtime tests');
  const mod = await import(pathToFileURL(DIST_ENTRY).href);
  const env = createMockCtx();
  await mod.activate(env.ctx);
  try {
    const handler = env.getWebHandler();
    assert.ok(handler, 'web server handler should be registered');

    // 1. /overlay/state omits heavy timeline.lines array, returns timelineKey + live ctx.lyric line
    const stateResp = await handler({method: 'GET', path: '/overlay/state', headers: {}});
    assert.equal(stateResp.status, 200);
    const stateJson = JSON.parse(stateResp.body);
    assert.equal(stateJson.lyrics.current, 'First Line');
    assert.equal(stateJson.lyrics.translation, '第一句');
    assert.equal(stateJson.lyrics.timeline, undefined, 'overlay/state should omit full timeline lines');
    assert.ok(stateJson.lyrics.timelineKey && stateJson.lyrics.timelineKey !== 'empty');

    // 2. /overlay/timeline serves the full cached timeline on demand
    const tlResp = await handler({method: 'GET', path: '/overlay/timeline', headers: {}});
    assert.equal(tlResp.status, 200);
    const tlJson = JSON.parse(tlResp.body);
    assert.equal(tlJson.key, stateJson.lyrics.timelineKey);
    assert.equal(tlJson.lines.length, 2);

    // 3. /song/state cleans title via songWidgetTitle and omits removed requestNotices
    const token = env.storageMap.get('control-token');
    assert.match(token, /^[a-f0-9]{64}$/);
    const simResp = await handler({
      method: 'POST',
      path: '/api/action',
      headers: {'x-echo-live-token': token},
      body: new TextEncoder().encode(JSON.stringify({action: 'simulate', text: '点歌 七里香'})),
    });
    assert.equal(simResp.status, 200);

    const songResp = await handler({method: 'GET', path: '/song/state', headers: {}});
    const songJson = JSON.parse(songResp.body);
    assert.equal(songJson.current.title, 'セプテンバー (札幌 version)');
    assert.equal(songJson.requestNotices, undefined);
    assert.equal(songJson.style.songRequestNotice, undefined);

    // 4. EchoMusic 2.3.3 onTimeUpdate kickPoll hook is wired
    assert.equal(typeof env.getTimeUpdateCb(), 'function');

    // 5. HTML routes render cleanly (250ms polling, no redundant request-notice banner)
    const songPage = await handler({method: 'GET', path: '/song', headers: {}});
    assert.doesNotMatch(songPage.body, /id="request-notice"|点歌成功/);
    assert.match(songPage.body, /setInterval\(updateSong,\s*250\)/);
    const lyricPage = await handler({method: 'GET', path: '/desktop-lyrics', headers: {}});
    assert.match(lyricPage.body, /\/overlay\/timeline/);
    assert.match(lyricPage.body, /setInterval\(update,\s*250\)/);

    // 6. Both bilibili-bv and track-loudness audioSource registrations cover catalog+cloud and are disposed on unload
    assert.deepEqual(env.audioSources.map(a => a.id), ['bilibili-bv', 'track-loudness']);
    const trackLoudness = env.audioSources.find(a => a.id === 'track-loudness');
    assert.ok(trackLoudness.transformStages.includes('catalog'), 'track-loudness must cover catalog tracks missing native loudness');
    assert.ok(trackLoudness.transformStages.includes('cloud'), 'track-loudness must cover cloud tracks');
    // Track that already has native loudness skips immediately
    const skipped = await trackLoudness.transform({
      track: {hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', duration: 240},
      source: {url: 'https://cdn.example.com/song.mp3', sourceKind: 'catalog', quality: '320', effect: 'none', loudness: {lufs: -8.5, peak: 1.0, gain: 0}},
      stage: 'catalog',
    });
    assert.equal(skipped, undefined);
  } finally {
    for (const d of env.disposers) await d();
  }
  assert.equal(env.audioSources.every(a => a.disposed), true);
});
