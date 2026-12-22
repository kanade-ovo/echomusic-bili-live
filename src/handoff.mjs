import {QUEUE_ID} from './core.mjs';

// Gapless/crossfade transitions skip onEnded in EchoMusic 2.3.x, and native
// auto-next advances immediately on song end. While a request waits on any
// non-request source (user playlists, favorites, cloud, etc.), suppress native
// auto-next so the current song's real end reaches us cleanly.
export function idleEndHandoff(store) {
  let held = false;
  const release = () => {
    if (!held) return;
    held = false;
    store?.setAutoNextSuppressed?.(false);
  };
  return {
    sync(state) {
      const source = String(store?.currentSourceQueueId || '');
      const waiting = !state.active && state.pending.length > 0 && state.settings.autoPlay &&
        source !== QUEUE_ID;
      if (!waiting) {
        release();
        return;
      }
      if (!store.autoNextSuppressed && typeof store.setAutoNextSuppressed === 'function') {
        held = true;
        store.setAutoNextSuppressed(true);
      }
    },
    dispose: release,
  };
}
