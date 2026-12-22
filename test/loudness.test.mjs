import assert from 'node:assert/strict';
import {test} from 'node:test';
import {measureLoudness, sourceLoudness} from '../src/loudness.mjs';

function makeSineAudio(amplitude = 0.5, channels = 2, durationSec = 2) {
  const sampleRate = 48000;
  const length = sampleRate * durationSec;
  const channel = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    channel[i] = amplitude * Math.sin((2 * Math.PI * 1000 * i) / sampleRate);
  }
  return {
    sampleRate,
    numberOfChannels: channels,
    length,
    getChannelData: () => channel,
  };
}

test('measureLoudness computes ITU-R BS.1770-5 integrated LUFS on 1 kHz stereo sine wave', async () => {
  const result = await measureLoudness(makeSineAudio(0.5, 2, 2));
  assert.ok(result, 'expected valid loudness measurement');
  // ITU-R BS.1770-5: 1kHz sine at -6.02 dBFS stereo should be around -6.7 LUFS (+K-weighting ~0 dB at 1kHz, stereo +3 dB, -0.691 offset)
  assert.ok(result.lufs > -7.5 && result.lufs < -5.5, `unexpected lufs: ${result.lufs}`);
  // Conservative peak estimate reserves +1 dB over sample peak (-6.02 + 1 = -5.02 dBFS)
  assert.ok(result.peak > -5.2 && result.peak < -4.8, `unexpected peak: ${result.peak}`);
});

test('measureLoudness supports multichannel (5.1) and rejects silence or unsupported sample rates', async () => {
  const surround = await measureLoudness(makeSineAudio(0.25, 6, 2));
  assert.ok(surround && Number.isFinite(surround.lufs));
  const silent = new Float32Array(48000);
  assert.equal(await measureLoudness({sampleRate: 48000, numberOfChannels: 1, length: 48000, getChannelData: () => silent}), null);
  assert.equal(await measureLoudness({sampleRate: 44100, numberOfChannels: 2, length: 44100, getChannelData: () => silent}), null);
});

test('sourceLoudness falls back across candidate URLs on 403/502 and allows omitted duration', async () => {
  const attempted = [];
  const fakeBuf = new Uint8Array([1, 2, 3, 4]).buffer;
  const meter = sourceLoudness(
    async ({url}) => {
      attempted.push(url);
      if (url.includes('pcdn')) return {status: 403, data: null};
      if (url.includes('bad502')) return {status: 502, data: null};
      return {status: 200, data: fakeBuf};
    },
    async () => makeSineAudio(0.5, 2, 1)
  );
  const res = await meter.get('bv:BV1bV4y1k7tF:111', [
    'http://127.0.0.1:29637/media?url=pcdn',
    'http://127.0.0.1:29637/media?url=bad502',
    'http://127.0.0.1:29637/media?url=upos-ok',
  ], 0);
  assert.ok(res && res.lufs > -7.5 && res.lufs < -5.5);
  assert.deepEqual(attempted, [
    'http://127.0.0.1:29637/media?url=pcdn',
    'http://127.0.0.1:29637/media?url=bad502',
    'http://127.0.0.1:29637/media?url=upos-ok',
  ]);
  // Second call hits cache without re-fetching
  const cached = await meter.get('bv:BV1bV4y1k7tF:111', ['http://127.0.0.1:29637/media?url=pcdn'], 260);
  assert.deepEqual(cached, res);
  assert.equal(attempted.length, 3);
  meter.dispose();
});
