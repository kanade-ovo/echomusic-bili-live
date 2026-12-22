import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createBiliSource, extractBiliShortUrl, isBiliQuery, parseBiliVideo, preferStableBiliUrls} from '../src/bv-source.mjs';

const bvid = 'BV1ZRk1znEfz';
const mainAudio = 'https://a.bilivideo.com/audio.m4s';
const backupAudio = 'https://b.bilivideo.com/audio.m4s';
const proxyMedia = (url, route) => new URL(`${route}?url=${encodeURIComponent(url)}`, 'http://127.0.0.1:29637').href;

test('parseBiliVideo extracts BV, av, URLs, and part numbers from noisy danmaku text', () => {
  assert.deepEqual(parseBiliVideo(`听听这个 ${bvid} 超级好听`), {params: {bvid}, page: 1});
  assert.deepEqual(parseBiliVideo(`【${bvid}】 p3 主播听一下`), {params: {bvid}, page: 3});
  assert.deepEqual(parseBiliVideo(`经典老番av170001哈哈哈`), {params: {aid: '170001'}, page: 1});
  assert.deepEqual(parseBiliVideo(`https://www.bilibili.com/video/${bvid}/?p=2&vd_source=abc 推荐！`), {params: {bvid}, page: 2});
  assert.equal(parseBiliVideo('favorite song wav123'), null);
  assert.equal(isBiliQuery('favorite song'), false);
  assert.equal(extractBiliShortUrl('【分享】 https://b23.tv/AbCd123 快听'), 'https://b23.tv/AbCd123');
  assert.equal(isBiliQuery('【分享】 b23.tv/AbCd123 快听'), true);
});

test('a BV with audio-only DASH streams resolves directly via /media without calling helper', async () => {
  const measured = [];
  let cid;
  const source = createBiliSource({
    async request({url}) {
      const request = new URL(url);
      if (request.pathname.endsWith('/view')) {
        assert.equal(request.searchParams.get('bvid'), bvid);
        return {
          status: 200,
          data: {
            code: 0,
            data: {
              bvid,
              title: 'Video',
              pages: [
                {page: 1, cid: 101, duration: 80},
                {page: 2, cid: 102, duration: 160},
              ],
            },
          },
        };
      }
      cid = request.searchParams.get('cid');
      return {
        status: 200,
        data: {
          code: 0,
          data: {
            dash: {
              audio: [
                {
                  mimeType: 'audio/mp4',
                  codecs: 'mp4a.40.2',
                  bandwidth: 192000,
                  baseUrl: mainAudio,
                  backupUrl: [backupAudio, mainAudio],
                },
              ],
            },
          },
        },
      };
    },
    helper() { assert.fail('direct DASH should not call helper'); },
    proxyMedia,
    measure(info) { measured.push(info.proxyUrl); },
  });
  const queued = await source(`主播听这个 https://www.bilibili.com/video/${bvid}/?p=2 很好听`);
  assert.equal(cid, '102');
  assert.equal(queued.duration, 160);
  assert.equal(queued.isDash, true);
  assert.deepEqual(queued.proxyUrls, [mainAudio, backupAudio].map(url => proxyMedia(url, '/media')));
  assert.deepEqual(measured, [queued.audioUrl]);
});

test('b23.tv short link expands and takes fast DASH /media path without FFmpeg', async () => {
  const calls = [];
  const source = createBiliSource({
    async request({url}) {
      const u = new URL(url);
      calls.push(u.pathname);
      if (u.pathname.endsWith('/view')) {
        assert.equal(u.searchParams.get('bvid'), bvid);
        return {status: 200, data: {code: 0, data: {bvid, title: 'Short Video', pages: [{page: 1, cid: 201, duration: 120}, {page: 2, cid: 202, duration: 145}]}}};
      }
      assert.equal(u.searchParams.get('cid'), '202');
      return {status: 200, data: {code: 0, data: {dash: {audio: [{mimeType: 'audio/mp4', codecs: 'mp4a.40.2', bandwidth: 192000, baseUrl: mainAudio}]}}}};
    },
    async helper(route, body) {
      calls.push(route);
      assert.equal(route, '/bv/expand');
      assert.equal(body.input, 'https://b23.tv/example1');
      return {url: `https://www.bilibili.com/video/${bvid}/?p=2`, bvid, page: 2};
    },
    proxyMedia,
    measure() {},
  });
  const song = await source('【推荐】 https://b23.tv/example1 真的好听');
  assert.equal(song.isDash, true);
  assert.equal(song.cid, 202);
  assert.deepEqual(song.proxyUrls, [proxyMedia(mainAudio, '/media')]);
  assert.deepEqual(calls, ['/bv/expand', '/x/web-interface/view', '/x/player/playurl']);
});

test('helper fallback also uses /media when helper returns DASH, and only uses /media.m4a when truly non-DASH', async () => {
  // Helper returns DASH -> /media
  const dashFallback = createBiliSource({
    async request() { throw new Error('direct network failed'); },
    async helper() { return {bvid, cid: 301, isDash: true, audioUrl: mainAudio, audioUrls: [mainAudio]}; },
    proxyMedia,
    measure() {},
  });
  const dashSong = await dashFallback(bvid);
  assert.deepEqual(dashSong.proxyUrls, [proxyMedia(mainAudio, '/media')]);

  // Helper returns progressive only (isDash: false) -> /media.m4a
  const legacyFallback = createBiliSource({
    async request() { throw new Error('no dash'); },
    async helper() { return {bvid, cid: 302, isDash: false, audioUrl: 'https://legacy.bilivideo.com/old.mp4'}; },
    proxyMedia,
    measure() {},
  });
  const legacySong = await legacyFallback(bvid);
  assert.deepEqual(legacySong.proxyUrls, [proxyMedia('https://legacy.bilivideo.com/old.mp4', '/media.m4a')]);
});

test('helper timeout gets a readable Chinese error message', async () => {
  const source = createBiliSource({
    async request() { throw new Error('timeout'); },
    async helper() { throw new Error('timeout of 20000ms exceeded (ETIMEDOUT)'); },
    proxyMedia,
    measure() {},
  });
  await assert.rejects(source('https://b23.tv/slowlink'), /B 站音源响应超时，请稍后重试/);
});

test('preferStableBiliUrls prioritizes official mirror CDN over mountaintoys/mcdn PCDN', () => {
  const pcdn = 'https://xy116x196x140x49xy.edge.mountaintoys.cn:8082/1119131751-1-30280.m4s';
  const mcdn = 'https://xy1x2x3x4xy.mcdn.bilivideo.cn:4483/1119131751-1-30280.m4s';
  const cn = 'https://cn-jsnt-ct-01-02.bilivideo.com/1119131751-1-30280.m4s';
  const upos = 'https://upos-sz-mirrorhw.bilivideo.com/1119131751-1-30280.m4s';
  assert.deepEqual(preferStableBiliUrls([pcdn, mcdn, cn, upos]), [cn, upos, pcdn, mcdn]);
});
