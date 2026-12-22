import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {
  DEFAULTS, LiveController, buildRuleSummary, formatLimitDuration,
  initialState, settingsOf,
} from '../src/core.mjs';

function makeHost(overrides = {}) {
  let playing = false;
  let ownsQueue = false;
  let currentHash = '';
  let mode = 'list';
  const played = [];
  const mirrored = [];
  const host = {
    async search(query) {
      return [{
        id: 'id-' + query,
        hash: createHash('md5').update(query).digest('hex'),
        title: query,
        name: query,
        artist: 'Tester',
        duration: overrides.songDuration ?? 180,
        privilege: 0,
        payType: 0,
        oldCpy: 1,
      }];
    },
    async resolveBV(input) {
      const p2 = input.includes('p=2') || input.includes('p2');
      return {
        bvid: 'BV1GJ411x7h7',
        cid: p2 ? 2002 : 1001,
        page: p2 ? 2 : 1,
        title: p2 ? 'MultiPart P2' : 'MultiPart P1',
        artist: 'BiliUP',
        cover: 'https://i0.hdslb.com/cover.jpg',
        duration: 150,
        audioUrl: 'http://127.0.0.1:29637/media?url=https%3A%2F%2Fa.bilivideo.com%2Fa.m4s&token=x',
      };
    },
    changed() {},
    mirror(songs) { mirrored.push(songs); },
    isPlaying: () => playing,
    setPlaying(v) { playing = v; },
    currentHash: () => currentHash,
    ownsQueue: () => ownsQueue,
    mode: () => mode,
    captureBackground: () => null,
    captureAfterEnd: () => null,
    async play(song) {
      playing = true;
      ownsQueue = true;
      currentHash = song.hash;
      played.push(song);
      return true;
    },
    restoreMode(m) { mode = m; },
    async stopOwned() { playing = false; ownsQueue = false; currentHash = ''; },
    async restoreBackground() {},
    played,
    mirrored,
    ...overrides,
  };
  return host;
}

test('DEFAULTS matches v1.5.1+ out-of-the-box user configuration', () => {
  assert.equal(DEFAULTS.perUser, 5);
  assert.equal(DEFAULTS.cooldown, 0);
  assert.equal(DEFAULTS.maxDuration, 900);
  assert.equal(DEFAULTS.lyricTranslation, true);
  assert.equal(DEFAULTS.songAutoColor, true);
  assert.equal(DEFAULTS.skipPolicy, 'requester');
  assert.equal(DEFAULTS.skipVoteCount, 3);
  assert.equal(DEFAULTS.songRequestNotice, true);
});

test('settingsOf sanitizes custom fonts, commandAliases, and skips invalid values', () => {
  const s = settingsOf({
    lyricFont: 'HarmonyOS Sans SC; color:red',
    commandAliases: '点播, 来一首, bad alias, 点播',
    skipPolicy: 'vote',
    skipVoteCount: 99,
    maxDuration: 45,
  });
  assert.equal(s.lyricFont, 'HarmonyOS Sans SC color:red');
  assert.equal(s.commandAliases, '点播, 来一首');
  assert.equal(s.skipPolicy, 'vote');
  assert.equal(s.skipVoteCount, 20);
  assert.equal(s.maxDuration, 45);
  assert.equal(formatLimitDuration(45), '45 秒');
  assert.equal(formatLimitDuration(90), '1 分 30 秒');
  assert.equal(formatLimitDuration(600), '10 分钟');
});

test('local-test bypasses cooldown and 3s throttle while honoring blacklist and queue rules', async () => {
  let now = 1_700_000_000_000;
  const host = makeHost({songDuration: 30});
  const state = initialState({settings: {cooldown: 60, blacklist: '禁歌', maxDuration: 45}});
  const ctrl = new LiveController(host, state, () => now);

  const r1 = await ctrl.accept({id: 't1', openId: 'local-test', name: '本机测试', text: '点歌 song1', source: 'local-test'});
  assert.equal(r1.ok, true);
  // Immediately send second request without waiting 3s or 60s cooldown
  const r2 = await ctrl.accept({id: 't2', openId: 'local-test', name: '本机测试', text: '点歌 song2', source: 'local-test'});
  assert.equal(r2.ok, true);
  // Blacklist still enforced
  const r3 = await ctrl.accept({id: 't3', openId: 'local-test', name: '本机测试', text: '点歌 禁歌', source: 'local-test'});
  assert.equal(r3.ok, false);
  // Duration limit formats seconds cleanly (<60s)
  const r4 = await ctrl.accept({id: 't4', openId: 'local-test', name: '本机测试', text: '点歌 BV1GJ411x7h7', source: 'local-test'});
  assert.equal(r4.ok, false);
  assert.match(r4.error, /45 秒/);
});

test('skip permissions enforce requester, admin, vote, and all policies and block stale danmaku', async () => {
  let now = 1_700_000_000_000;
  const host = makeHost();
  const state = initialState({settings: {skipPolicy: 'requester', admins: 'admin-uid'}});
  const ctrl = new LiveController(host, state, () => now);

  await ctrl.accept({id: 'm1', openId: 'u1', name: '观众1', text: '点歌 song1', time: Math.floor(now / 1000)});
  await ctrl.accept({id: 'm2', openId: 'u2', name: '观众2', text: '点歌 song2', time: Math.floor(now / 1000)});

  // Random viewer u2 cannot skip u1's active song under 'requester' policy
  const denied = await ctrl.accept({id: 's1', openId: 'u2', name: '观众2', text: '切歌', time: Math.floor(now / 1000)});
  assert.equal(denied.ok, false);
  assert.match(denied.error, /当前点歌人/);

  // Stale danmaku (>120s old) must be ignored even from anchor
  const stale = await ctrl.accept({id: 's-old', uid: '1', openId: 'anchor', anchor: true, name: '主播', text: '切歌', time: Math.floor((now - 180_000) / 1000)});
  assert.equal(stale.ok, false);
  assert.match(stale.error, /过期/);

  // Current requester u1 CAN skip their own active song
  now += 5000;
  const okReq = await ctrl.accept({id: 's2', openId: 'u1', name: '观众1', text: '切歌', time: Math.floor(now / 1000)});
  assert.equal(okReq.ok, true);
  assert.equal(state.active?.song.title, 'song2');

  // Vote skip mode
  ctrl.updateSettings({skipPolicy: 'vote', skipVoteCount: 2});
  await ctrl.accept({id: 'm3', openId: 'u3', name: '观众3', text: '点歌 song3', time: Math.floor(now / 1000)});
  now += 5000;
  const v1 = await ctrl.accept({id: 'v1', openId: 'u1', name: '观众1', text: '切歌', time: Math.floor(now / 1000)});
  assert.equal(v1.voted, true);
  assert.equal(v1.votes, 1);
  // Duplicate vote by same viewer rejected
  now += 4000;
  const v1Dup = await ctrl.accept({id: 'v1b', openId: 'u1', name: '观众1', text: '切歌', time: Math.floor(now / 1000)});
  assert.equal(v1Dup.ok, false);
  // Second unique voter triggers skip!
  const v2 = await ctrl.accept({id: 'v2', openId: 'u3', name: '观众3', text: '切歌', time: Math.floor(now / 1000)});
  assert.equal(v2.ok, true);
  assert.equal(state.active?.song.title, 'song3');

  // Admin policy allows configured admin UID immediately
  ctrl.updateSettings({skipPolicy: 'admin'});
  const admDenied = await ctrl.accept({id: 'a1', openId: 'u3', name: '观众3', text: '切歌', time: Math.floor(now / 1000)});
  assert.equal(admDenied.ok, false);
  const admOk = await ctrl.accept({id: 'a2', uid: 'admin-uid', openId: 'op-adm', name: '房管', text: '切歌', time: Math.floor(now / 1000)});
  assert.equal(admOk.ok, true);
  assert.equal(state.active, null);
});

test('multi-part BV deduplication distinguishes P1 and P2 and populates EchoMusic 2.3.3 pluginSource', async () => {
  let now = 1_700_000_000_000;
  const host = makeHost();
  const state = initialState();
  const ctrl = new LiveController(host, state, () => now);

  const p1 = await ctrl.accept({id: 'b1', openId: 'u1', name: '观众1', text: '点歌 听一下 BV1GJ411x7h7'});
  assert.equal(p1.ok, true);
  assert.equal(state.active.song.pluginSource, 'bili-live-requests/bilibili');
  assert.equal(state.active.song.sourceId, 'BV1GJ411x7h7');

  // Same P1 rejected as duplicate
  now += 4000;
  const p1Dup = await ctrl.accept({id: 'b2', openId: 'u2', name: '观众2', text: '点歌 BV1GJ411x7h7'});
  assert.equal(p1Dup.ok, false);

  // Different part P2 is accepted!
  now += 4000;
  const p2 = await ctrl.accept({id: 'b3', openId: 'u2', name: '观众2', text: '点歌 BV1GJ411x7h7 p2'});
  assert.equal(p2.ok, true);
  assert.equal(state.pending.length, 1);
  assert.equal(state.pending[0].song.cid, 2002);
  assert.equal(state.pending[0].song.biliPage, 2);
});

test('viewer cancel request, blocked users, commandAliases, queue move/playNow, and requestNotices', async () => {
  let now = 1_700_000_000_000;
  const host = makeHost();
  const state = initialState({settings: {commandAliases: '点播', blockedUsers: 'bad-user'}});
  const ctrl = new LiveController(host, state, () => now);

  // Blocked user rejected
  const blocked = await ctrl.accept({id: 'x1', openId: 'bad-user', name: '捣乱者', text: '点歌 晴天'});
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /黑名单/);

  // Hardcoded old '点e歌' alias is gone; custom alias '点播' works
  const oldAlias = await ctrl.accept({id: 'x2', openId: 'u1', name: '观众1', text: '点e歌 晴天'});
  assert.equal(oldAlias.ignored, true);

  await ctrl.accept({id: 'x3', openId: 'u1', name: '观众1', text: '点播 songA'});
  now += 4000;
  await ctrl.accept({id: 'x4', openId: 'u1', name: '观众1', text: '点播 songB'});
  now += 4000;
  await ctrl.accept({id: 'x5', openId: 'u1', name: '观众1', text: '点播 songC'});
  assert.equal(state.requestNotices.length, 3);
  assert.deepEqual(state.pending.map(r => r.song.title), ['songB', 'songC']);

  // Move down / up
  const idB = state.pending[0].id;
  const idC = state.pending[1].id;
  await ctrl.move(idB, 1);
  assert.deepEqual(state.pending.map(r => r.song.title), ['songC', 'songB']);
  await ctrl.move(idB, -1);
  assert.deepEqual(state.pending.map(r => r.song.title), ['songB', 'songC']);

  // Cancel latest pending song (songC)
  now += 4000;
  const cancelOne = await ctrl.accept({id: 'c1', openId: 'u1', name: '观众1', text: '取消点歌'});
  assert.equal(cancelOne.ok, true);
  assert.equal(cancelOne.canceled, 1);
  assert.deepEqual(state.pending.map(r => r.song.title), ['songB']);

  // PlayNow jumps directly to songB
  await ctrl.playNow(idB);
  assert.equal(state.active.song.title, 'songB');
  assert.equal(state.pending.length, 0);

  // Rule summary includes key fields
  const summary = buildRuleSummary(state.settings);
  assert.match(summary, /点播/);
  assert.match(summary, /取消点歌/);
});
