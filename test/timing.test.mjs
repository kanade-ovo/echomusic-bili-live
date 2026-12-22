import assert from 'node:assert/strict';
import {test} from 'node:test';
import {lyricIndexAt, lyricStartMs, playbackTime, timelineKeyOf} from '../src/timing.mjs';

test('lyricStartMs prefers character start time and falls back to seconds', () => {
  assert.equal(lyricStartMs({time: 12.345}), 12345);
  assert.equal(lyricStartMs({time: 12.345, characters: [{startTime: 12410}]}), 12410);
});

test('lyricIndexAt performs binary search with offsetMs', () => {
  const lines = [
    {time: 1, text: 'A'},
    {time: 5, text: 'B'},
    {time: 10, text: 'C'},
  ];
  assert.equal(lyricIndexAt(lines, 0.5, 0), -1);
  assert.equal(lyricIndexAt(lines, 1.0, 0), 0);
  assert.equal(lyricIndexAt(lines, 4.9, 200), 1);
  assert.equal(lyricIndexAt(lines, 15, 0), 2);
});

test('playbackTime respects maxAgeMs grace window and stops when paused or stalled', () => {
  const base = 100_000;
  // Default maxAgeMs is 1000ms
  assert.equal(
    playbackTime({positionMs: 10_000, sampledAt: base, isPlaying: true, isAdvancing: true, playbackRate: 1, durationMs: 60_000}, base + 2500),
    11
  );
  // EchoMusic 2.3.3 3000ms grace window
  assert.equal(
    playbackTime({positionMs: 10_000, sampledAt: base, isPlaying: true, isAdvancing: true, playbackRate: 1, durationMs: 60_000}, base + 2500, 3000),
    12.5
  );
  // Paused freezes position
  assert.equal(
    playbackTime({positionMs: 10_000, sampledAt: base, isPlaying: false, isAdvancing: false, playbackRate: 1, durationMs: 60_000}, base + 500, 3000),
    10
  );
  // Clamped to duration
  assert.equal(
    playbackTime({positionMs: 59_500, sampledAt: base, isPlaying: true, isAdvancing: true, playbackRate: 1, durationMs: 60_000}, base + 2000, 3000),
    60
  );
});

test('timelineKeyOf is stable for identical content and changes when lyrics or offset change', () => {
  const lines = [{time: 1, text: 'hello', translated: '你好'}];
  const k1 = timelineKeyOf('track1', lines, 0);
  const k2 = timelineKeyOf('track1', lines, 0);
  const k3 = timelineKeyOf('track1', lines, 200);
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.equal(timelineKeyOf('track1', [], 0), 'empty');
});
