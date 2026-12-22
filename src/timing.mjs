// EchoMusic uses seconds for line.time, milliseconds for character starts and offsets.
export function lyricStartMs(line) {
  return Number(line?.characters?.[0]?.startTime ?? Math.round(Number(line?.time || 0) * 1000));
}

export function lyricIndexAt(lines, seconds, offsetMs = 0) {
  if (!Array.isArray(lines) || !lines.length) return -1;
  const position = Math.round(Number(seconds || 0) * 1000) + Number(offsetMs || 0);
  let low = 0;
  let high = lines.length - 1;
  let index = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (position >= lyricStartMs(lines[middle])) {
      index = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return index;
}

export function playbackTime(clock, now = Date.now(), maxAgeMs = 1000) {
  let position = Math.max(0, Number(clock?.positionMs) || 0);
  const sampledAt = Number(clock?.sampledAt) || 0;
  // Never continue guessing through a stalled renderer, disconnected player, or suspended OBS.
  const limit = Math.max(0, Number(maxAgeMs) || 0);
  const age = sampledAt > 0 ? Math.min(limit, Math.max(0, now - sampledAt)) : 0;
  if (clock?.isPlaying && clock?.isAdvancing !== false) {
    position += age * Math.max(0, Number(clock?.playbackRate) || 1);
  }
  const duration = Math.max(0, Number(clock?.durationMs) || 0);
  return (duration ? Math.min(duration, position) : position) / 1000;
}

export function timelineKeyOf(trackId, lines, offsetMs = 0) {
  if (!trackId || !Array.isArray(lines) || !lines.length) return 'empty';
  let hash = 2166136261;
  const mix = str => {
    for (let i = 0; i < str.length; i++) {
      hash = Math.imul(hash ^ str.charCodeAt(i), 16777619);
    }
  };
  mix(String(trackId));
  mix(':');
  mix(String(Number(offsetMs) || 0));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    mix('\n');
    mix(String(lyricStartMs(line)));
    mix('|');
    mix(String(line?.text || ''));
    mix('|');
    mix(String(line?.translated || ''));
  }
  return `${trackId}:${(hash >>> 0).toString(16)}`;
}
