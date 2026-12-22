import assert from 'node:assert/strict';
import {test} from 'node:test';
import {measureLoudness} from '../src/loudness.mjs';

test('measureLoudness computes ITU-R BS.1770-5 integrated LUFS on 1 kHz stereo sine wave', async () => {
  const sampleRate = 48000;
  const durationSec = 2;
  const length = sampleRate * durationSec;
  const amplitude = 0.5; // -6.02 dBFS peak -> ~ -9.03 dBFS RMS per channel, stereo sum ~ -6.02 LUFS
  const channel = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    channel[i] = amplitude * Math.sin((2 * Math.PI * 1000 * i) / sampleRate);
  }
  const audio = {
    sampleRate,
    numberOfChannels: 2,
    length,
    getChannelData: () => channel,
  };
  const result = await measureLoudness(audio);
  assert.ok(result, 'expected valid loudness measurement');
  // ITU-R BS.1770-5: 1kHz sine at -6.02 dBFS stereo should be around -6.7 LUFS (+K-weighting ~0 dB at 1kHz, stereo +3 dB, -0.691 offset)
  assert.ok(result.lufs > -7.5 && result.lufs < -5.5, `unexpected lufs: ${result.lufs}`);
  // Conservative peak estimate reserves +1 dB over sample peak (-6.02 + 1 = -5.02 dBFS)
  assert.ok(result.peak > -5.2 && result.peak < -4.8, `unexpected peak: ${result.peak}`);
});

test('measureLoudness rejects silence and unsupported sample rates', async () => {
  const silent = new Float32Array(48000);
  assert.equal(await measureLoudness({sampleRate: 48000, numberOfChannels: 1, length: 48000, getChannelData: () => silent}), null);
  assert.equal(await measureLoudness({sampleRate: 44100, numberOfChannels: 2, length: 44100, getChannelData: () => silent}), null);
});
