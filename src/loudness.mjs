const SAMPLE_RATE = 48000;
const STEP = SAMPLE_RATE / 10;
const MAX_SECONDS = 900;
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const MEASUREMENT_TIMEOUT_MS = 6500;
const ABSOLUTE_GATE = 10 ** ((-70 + 0.691) / 10);

// ITU-R BS.1770-5 Annex 1, K-weighting filters at 48 kHz.
function biquad(b0, b1, b2, a1, a2) {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return x => {
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x;
    y2 = y1; y1 = y;
    return y;
  };
}

export async function measureLoudness(audio, signal) {
  const {sampleRate, numberOfChannels, length} = audio;
  if (sampleRate !== SAMPLE_RATE || numberOfChannels < 1 || numberOfChannels > 2 ||
      length < 4 * STEP || length > MAX_SECONDS * SAMPLE_RATE) return null;

  const blockPower = new Float64Array(Math.floor(length / STEP));
  let samplePeak = 0;
  let nextYield = performance.now() + 8;
  for (let channel = 0; channel < numberOfChannels; channel++) {
    const samples = audio.getChannelData(channel);
    const shelf = biquad(1.53512485958697, -2.69169618940638, 1.19839281085285, -1.69065929318241, 0.73248077421585);
    const highPass = biquad(1, -2, 1, -1.99004745483398, 0.99007225036621);
    for (let start = 0, block = 0; start < length; start += STEP, block++) {
      signal?.throwIfAborted();
      const end = Math.min(start + STEP, length);
      let power = 0;
      for (let i = start; i < end; i++) {
        const x = samples[i];
        samplePeak = Math.max(samplePeak, Math.abs(x));
        const filtered = highPass(shelf(x));
        power += filtered * filtered;
      }
      if (block < blockPower.length) blockPower[block] += power;
      if (performance.now() >= nextYield) {
        await new Promise(resolve => setTimeout(resolve, 0));
        nextYield = performance.now() + 8;
      }
    }
  }

  const audible = [];
  for (let i = 3; i < blockPower.length; i++) {
    const mean = (blockPower[i - 3] + blockPower[i - 2] + blockPower[i - 1] + blockPower[i]) / (4 * STEP);
    if (mean > ABSOLUTE_GATE) audible.push(mean);
  }
  if (!audible.length) return null;
  const relativeGate = audible.reduce((sum, power) => sum + power, 0) / audible.length / 10;
  const gated = audible.filter(power => power > relativeGate);
  const lufs = -0.691 + 10 * Math.log10(gated.reduce((sum, power) => sum + power, 0) / gated.length);
  if (!Number.isFinite(lufs) || !Number.isFinite(samplePeak) || samplePeak <= 0) return null;

  // Supply a conservative peak estimate to EchoMusic's limiter for static gain.
  // Sample peaks can miss inter-sample overshoots, so reserve another 1 dB.
  return {lufs, peak: 20 * Math.log10(samplePeak) + 1, gain: 0};
}

export function sourceLoudness(request) {
  const cache = new Map();
  const pending = new Map();
  const lifetime = new AbortController();
  let tail = Promise.resolve();

  async function measure(url, signal) {
    const response = await request({
      url, responseType: 'arrayBuffer', signal,
      timeoutMs: MEASUREMENT_TIMEOUT_MS, maxResponseBytes: MAX_AUDIO_BYTES,
    });
    signal.throwIfAborted();
    if (response.status !== 200 || !response.data?.byteLength) return null;
    const context = new OfflineAudioContext(2, 1, SAMPLE_RATE);
    const audio = await context.decodeAudioData(response.data);
    return measureLoudness(audio, signal);
  }

  return {
    get(key, url, duration) {
      if (!key || !/^https?:\/\//i.test(url) || !(duration > 0 && duration <= MAX_SECONDS) || lifetime.signal.aborted) {
        return Promise.resolve(null);
      }
      if (cache.has(key)) return Promise.resolve(cache.get(key));
      if (pending.has(key)) return pending.get(key);
      if (pending.size >= 2) return Promise.resolve(null);

      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(MEASUREMENT_TIMEOUT_MS)]);
      const job = tail.then(() => {
        signal.throwIfAborted();
        return measure(url, signal);
      }).then(result => {
        if (result && !signal.aborted) {
          if (cache.size >= 64) cache.delete(cache.keys().next().value);
          cache.set(key, result);
        }
        return result;
      }).catch(() => null).finally(() => pending.delete(key));
      tail = job;

      // Decoding has no abort API. Stop waiting at the deadline, then let the
      // decoder finish before the next measurement uses the PCM memory budget.
      const result = new Promise(resolve => {
        const onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, {once: true});
        job.then(value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        });
      });
      pending.set(key, result);
      return result;
    },
    dispose() {
      lifetime.abort();
      cache.clear();
    },
  };
}
