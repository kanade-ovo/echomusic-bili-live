import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LiveController, QUEUE_ID, initialState} from '../src/core.mjs';
import {idleEndHandoff} from '../src/handoff.mjs';

test('idleEndHandoff suppresses native auto-next on ALL non-request playlists and releases cleanly', () => {
  const store = {
    currentSourceQueueId: 'queue:user-favorites',
    autoNextSuppressed: false,
    calls: [],
    setAutoNextSuppressed(v) {
      this.autoNextSuppressed = v;
      this.calls.push(v);
    },
  };
  const handoff = idleEndHandoff(store);
  const state = initialState();

  // No pending request -> no suppression
  handoff.sync(state);
  assert.equal(store.autoNextSuppressed, false);

  // Pending request while playing user playlist -> suppress!
  state.pending.push({id: 'r1', song: {hash: 'a'.repeat(32)}, viewer: {id: 'u1', name: 'A'}});
  handoff.sync(state);
  assert.equal(store.autoNextSuppressed, true);

  // Switching to request queue -> release!
  store.currentSourceQueueId = QUEUE_ID;
  handoff.sync(state);
  assert.equal(store.autoNextSuppressed, false);

  // Back to cloud playlist -> suppress again, then dispose releases
  store.currentSourceQueueId = 'queue:cloud-drive';
  handoff.sync(state);
  assert.equal(store.autoNextSuppressed, true);
  handoff.dispose();
  assert.equal(store.autoNextSuppressed, false);
});

test('non-plugin playlist ends -> hands off to pending request -> restores original playlist cleanly', async () => {
  const bgSongs = [
    {id: 'bg1', hash: '1'.repeat(32), title: 'BG1'},
    {id: 'bg2', hash: '2'.repeat(32), title: 'BG2'},
  ];
  let sourceQueue = 'queue:my-playlist';
  let currentTrack = bgSongs[0];
  let playing = true;
  let playMode = 'list';
  const restored = [];

  const host = {
    search: async () => [{id: 'req1', hash: 'a'.repeat(32), title: 'ReqSong', artist: 'Singer', duration: 180, privilege: 0, payType: 0, oldCpy: 1}],
    resolveBV: async () => null,
    changed() {},
    mirror() {},
    isPlaying: () => playing,
    currentHash: () => currentTrack?.hash || '',
    ownsQueue: () => sourceQueue === QUEUE_ID,
    mode: () => playMode,
    captureBackground: () => ({queueId: sourceQueue, songs: bgSongs, trackId: currentTrack.id, time: 0, mode: playMode, playing}),
    captureAfterEnd: track => {
      const i = bgSongs.findIndex(s => s.id === track?.id);
      return {queueId: sourceQueue, songs: bgSongs, trackId: bgSongs[(i + 1) % bgSongs.length].id, time: 0, mode: playMode, playing: true};
    },
    async play(song) {
      sourceQueue = QUEUE_ID;
      currentTrack = song;
      playing = true;
      return true;
    },
    restoreMode(m) { playMode = m; },
    async stopOwned() { playing = false; },
    async restoreBackground(snapshot) {
      restored.push(snapshot);
      sourceQueue = snapshot.queueId;
      currentTrack = snapshot.songs.find(s => s.id === snapshot.trackId);
    },
  };

  const state = initialState();
  const ctrl = new LiveController(host, state);

  // Enqueue while BG1 is playing -> stays pending without interrupting BG1
  await ctrl.accept({id: 'm1', openId: 'u1', name: 'Viewer', text: '点歌 ReqSong'});
  assert.equal(state.active, null);
  assert.equal(state.pending.length, 1);

  // BG1 finishes -> hands off to ReqSong
  playing = false;
  await ctrl.ended(bgSongs[0]);
  assert.equal(state.active?.song.title, 'ReqSong');
  assert.equal(sourceQueue, QUEUE_ID);

  // ReqSong finishes -> restores BG2 in original playlist
  playing = false;
  await ctrl.ended(state.active.song);
  assert.equal(state.active, null);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].trackId, 'bg2');
  assert.equal(sourceQueue, 'queue:my-playlist');
});

test('180ms ended delay does not hijack if user manually switched track during the delay', async () => {
  const host = {
    search: async () => [{id: 'req1', hash: 'a'.repeat(32), title: 'ReqSong', artist: 'Singer', duration: 180, privilege: 0, payType: 0, oldCpy: 1}],
    resolveBV: async () => null,
    changed() {},
    mirror() {},
    isPlaying: () => true,
    currentHash: () => '9'.repeat(32), // user manually started a different song!
    ownsQueue: () => false,
    mode: () => 'list',
    captureBackground: () => null,
    captureAfterEnd: () => null,
    play: async () => { assert.fail('must not hijack manual switch'); },
    restoreMode() {},
    stopOwned: async () => {},
    restoreBackground: async () => {},
  };
  const state = initialState();
  const ctrl = new LiveController(host, state);
  await ctrl.accept({id: 'm1', openId: 'u1', name: 'Viewer', text: '点歌 ReqSong'});
  // Stale onEnded from old track hash '1'.repeat(32) while '9'.repeat(32) is playing
  await ctrl.ended({hash: '1'.repeat(32)});
  assert.equal(state.active, null);
  assert.equal(state.pending.length, 1);
});

test('handlesPlayerNext intercepts bottom Next button on non-request playlist when request is pending', async () => {
  let sourceQueue = 'queue:user-custom';
  let currentTrack = {id: 'bg1', hash: '1'.repeat(32)};
  let fallbackCalled = false;
  const played = [];

  const host = {
    search: async () => [{id: 'req1', hash: 'a'.repeat(32), title: 'ReqSong', artist: 'Singer', duration: 180, privilege: 0, payType: 0, oldCpy: 1}],
    resolveBV: async () => null,
    changed() {},
    mirror() {},
    isPlaying: () => true,
    currentHash: () => currentTrack.hash,
    ownsQueue: () => sourceQueue === QUEUE_ID,
    mode: () => 'random',
    captureBackground: () => ({queueId: sourceQueue, songs: [currentTrack], trackId: currentTrack.id, time: 0, mode: 'random', playing: true}),
    captureAfterEnd: () => ({queueId: sourceQueue, songs: [currentTrack], trackId: currentTrack.id, time: 0, mode: 'random', playing: true}),
    async play(song) { sourceQueue = QUEUE_ID; currentTrack = song; played.push(song.title); return true; },
    restoreMode() {},
    stopOwned: async () => {},
    restoreBackground: async () => {},
  };
  const state = initialState();
  const ctrl = new LiveController(host, state);

  // Without pending request -> hands back to native player
  assert.equal(ctrl.handlesPlayerNext(), false);
  await ctrl.skipFromPlayer(() => { fallbackCalled = true; });
  assert.equal(fallbackCalled, true);

  // With pending request -> intercepts and plays request!
  await ctrl.accept({id: 'm1', openId: 'u1', name: 'Viewer', text: '点歌 ReqSong'});
  assert.equal(ctrl.handlesPlayerNext(), true);
  await ctrl.skipFromPlayer(() => { assert.fail('should not call fallback'); });
  assert.deepEqual(played, ['ReqSong']);
});
